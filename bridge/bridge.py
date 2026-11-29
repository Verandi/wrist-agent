"""Wrist Agent bridge: Zepp OS watch <-> Telegram bot, through your own Telegram account.

The watch app (via the Zepp phone app's side service) calls this HTTP API:
  POST /ask          {"audio_b64": "...", "fmt": "opus"} or {"text": "..."}  -> {"job": id}
  GET  /result/{id}  -> {"status": "pending|done|error|cancelled", "stage", "transcript", "reply", "error"}
  POST /cancel/{id}
  GET  /media/{file}  images (PNG, resized for the watch) and audio (MP3) attached to replies
  GET  /health
Every route is also served under /watch (handy behind a path-based reverse proxy).
Authentication: header X-Token must equal WATCH_TOKEN.

Pipeline: watch audio (Zepp raw opus) -> Ogg/Opus -> faster-whisper (local) -> Telethon sends the text
to the bot from the user's account -> waits until the bot stops typing/editing -> returns the last message.
"""
import asyncio
import base64
import hmac
import logging
import os
import re
import subprocess
import time
import uuid
from pathlib import Path

from aiohttp import web
from telethon import TelegramClient, events

import zepp_opus

BASE = Path(__file__).resolve().parent
SECRETS = Path(os.environ.get("BRIDGE_SECRETS_DIR", BASE / "secrets"))
REC = Path(os.environ.get("BRIDGE_RECORDINGS_DIR", BASE / "recordings"))


def load_env(path: Path):
    if path.exists():
        for line in path.read_text().splitlines():
            line = line.strip()
            if line and not line.startswith("#") and "=" in line:
                k, v = line.split("=", 1)
                os.environ.setdefault(k.strip(), v.strip().strip('"').strip("'"))


load_env(SECRETS / "bridge.env")
API_ID = int(os.environ.get("TG_API_ID") or 0)
API_HASH = os.environ.get("TG_API_HASH", "")
BOT = os.environ.get("TG_BOT") or os.environ.get("HERMES_BOT", "")  # @username of the bot
TOKEN = os.environ.get("WATCH_TOKEN", "")
HOST = os.environ.get("BRIDGE_HOST", "127.0.0.1")
PORT = int(os.environ.get("BRIDGE_PORT", "8790"))
IDLE_S = float(os.environ.get("REPLY_IDLE_S", "8"))  # reply is complete after this much silence
MAX_S = float(os.environ.get("REPLY_MAX_S", "180"))
FIRST_S = float(os.environ.get("REPLY_FIRST_S", "120"))  # give up if nothing arrives
WHISPER_MODEL = os.environ.get("WHISPER_MODEL", "small")
WHISPER_LANG = os.environ.get("WHISPER_LANG", "") or None  # empty = auto-detect
KEEP_RECORDINGS = os.environ.get("KEEP_RECORDINGS", "0") == "1"
LAST_MESSAGE_ONLY = os.environ.get("LAST_MESSAGE_ONLY", "1") == "1"
MEDIA_DIR = Path(os.environ.get("BRIDGE_MEDIA_DIR", BASE / "media"))
IMAGE_MAX_W = int(os.environ.get("IMAGE_MAX_W", "360"))
IMAGE_MAX_H = int(os.environ.get("IMAGE_MAX_H", "420"))
AUDIO_MAX_S = int(os.environ.get("AUDIO_MAX_S", "120"))
MEDIA_TTL_S = 3600
# keep = leave emoji as they are; text = replace common ones with ASCII (e.g. :) <3); strip = remove them
EMOJI_MODE = os.environ.get("EMOJI_MODE", "keep")

logging.basicConfig(level=logging.INFO, format="%(asctime)s %(levelname)s %(message)s")
log = logging.getLogger("bridge")

client: TelegramClient | None = None
jobs: dict[str, dict] = {}
lock = asyncio.Lock()
_whisper = None


class BridgeError(Exception):
    """Error with a stable code the watch app can translate."""

    def __init__(self, code: str):
        super().__init__(code)
        self.code = code


def make_client() -> TelegramClient:
    global client
    if client is None:
        SECRETS.mkdir(parents=True, exist_ok=True)
        client = TelegramClient(str(SECRETS / "telegram"), API_ID, API_HASH)
    return client


def whisper():
    global _whisper
    if _whisper is None:
        from faster_whisper import WhisperModel
        _whisper = WhisperModel(WHISPER_MODEL, device="cpu", compute_type="int8")
    return _whisper


def transcribe(path: Path) -> str:
    """Decode any audio with ffmpeg to 16 kHz mono PCM and transcribe it."""
    import numpy as np
    pcm = subprocess.run(
        ["ffmpeg", "-loglevel", "error", "-i", str(path), "-f", "f32le", "-ac", "1", "-ar", "16000", "-"],
        check=True, capture_output=True,
    ).stdout
    audio = np.frombuffer(pcm, dtype=np.float32)
    segs, _ = whisper().transcribe(audio, language=WHISPER_LANG, vad_filter=True)
    return " ".join(s.text.strip() for s in segs).strip()


EMOJI_TEXT = {
    "😀": ":D", "😃": ":D", "😄": ":D", "😁": ":D", "😆": "XD", "😂": "XD", "🤣": "XD", "🙂": ":)", "😊": ":)",
    "☺": ":)", "😉": ";)", "😍": "<3", "🥰": "<3", "😘": ":*", "😛": ":P", "😜": ";P", "😎": "B)", "🤔": "(?)",
    "😐": ":|", "😕": ":/", "🙁": ":(", "☹": ":(", "😢": ":'(", "😭": ":'(", "😮": ":O", "😱": ":O", "😡": ">:(",
    "👍": "(+1)", "👎": "(-1)", "👌": "(ok)", "🙏": "(grazie)", "👏": "(applausi)", "💪": "(forza)", "👋": "(ciao)",
    "❤": "<3", "💔": "</3", "🔥": "(fuoco)", "⭐": "*", "✨": "*", "🎉": "(festa)", "✅": "[ok]", "✔": "[ok]",
    "❌": "[x]", "⚠": "(!)", "❗": "!", "❓": "?", "➡": "->", "⬅": "<-", "💡": "(idea)",
}
_EMOJI_RE = re.compile(
    "[\U0001F000-\U0001FAFF\U00002600-\U000027BF\U0001F1E6-\U0001F1FF\u2B00-\u2BFF\u2190-\u21FF\u2300-\u23FF]"
    "[\uFE0F\u200D\U0001F3FB-\U0001F3FF]*"
)


def convert_emoji(t: str) -> str:
    if EMOJI_MODE == "keep":
        return t

    def sub(m):
        base = m.group(0)[0]
        return EMOJI_TEXT.get(base, "") if EMOJI_MODE == "text" else ""

    t = _EMOJI_RE.sub(sub, t)
    t = re.sub(r"[\uFE0F\u200D]", "", t)
    return re.sub(r"[ \t]{2,}", " ", t)


def clean_markdown(t: str) -> str:
    """Strip Markdown that would show up as raw symbols on the watch."""
    t = re.sub(r"```[a-zA-Z0-9_-]*\n?", "", t)
    t = re.sub(r"`([^`]*)`", r"\1", t)
    t = re.sub(r"!\[([^\]]*)\]\([^)]*\)", r"\1", t)
    t = re.sub(r"\[([^\]]+)\]\([^)]*\)", r"\1", t)
    t = re.sub(r"(\*\*|__)(.+?)\1", r"\2", t)
    t = re.sub(r"(?<![\w*])\*(?!\s)(.+?)(?<!\s)\*(?!\w)", r"\1", t)
    t = re.sub(r"(?<!\w)_(?!\s)(.+?)(?<!\s)_(?!\w)", r"\1", t)
    t = re.sub(r"~~(.+?)~~", r"\1", t)
    t = re.sub(r"^[ \t]{0,3}#{1,6}[ \t]*", "", t, flags=re.M)
    t = re.sub(r"^[ \t]{0,3}>[ \t]?", "", t, flags=re.M)
    t = re.sub(r"^([ \t]*)[-*+][ \t]+", r"\1• ", t, flags=re.M)
    t = re.sub(r"^[ \t]*([-*_][ \t]*){3,}$", "", t, flags=re.M)
    t = re.sub(r"\n{3,}", "\n\n", t)
    return t.strip()


async def ask_bot(text: str, job: dict) -> str:
    bot = await client.get_input_entity(BOT)
    bot_id = await client.get_peer_id(bot)
    msgs: dict[int, object] = {}
    last = time.monotonic()
    state = {"sent_id": None}

    async def on_msg(ev):
        nonlocal last
        if state["sent_id"] is not None and ev.message.id > state["sent_id"] and not ev.message.out:
            msgs[ev.message.id] = ev.message
            last = time.monotonic()
            job["stage"] = "writing"

    async def on_user(ev):
        nonlocal last
        if ev.typing and state["sent_id"] is not None:
            last = time.monotonic()
            job["stage"] = "writing"

    handlers = [
        (on_msg, events.NewMessage(chats=bot_id)),
        (on_msg, events.MessageEdited(chats=bot_id)),  # streaming bots edit their message
        (on_user, events.UserUpdate(chats=bot_id)),  # typing indicator keeps the wait alive
    ]
    for h in handlers:
        client.add_event_handler(*h)
    try:
        sent = await client.send_message(bot, text)
        state["sent_id"] = sent.id
        start = last = time.monotonic()
        while True:
            await asyncio.sleep(0.5)
            now = time.monotonic()
            if job.get("cancel"):
                raise asyncio.CancelledError()
            if now - start > MAX_S:
                break
            if not msgs and now - start > FIRST_S:
                break
            if msgs and now - last > IDLE_S:
                break
    finally:
        for h in handlers:
            client.remove_event_handler(*h)
    if not msgs:
        raise BridgeError("timeout")
    ordered = [m for _, m in sorted(msgs.items())]
    media = []
    for m in ordered:
        try:
            item = await save_media(m)
        except Exception:
            log.exception("could not convert media of message %s", m.id)
            item = None
        if item:
            media.append(item)
    texts = [(m.message or "") for m in ordered if (m.message or "").strip() and not m.media]
    captions = [(m.message or "") for m in ordered if (m.message or "").strip() and m.media]
    if not texts and not media:
        raise BridgeError("empty_reply")
    # Agents like Hermes post tool-progress messages before the answer: keep only the final one.
    if texts:
        reply = texts[-1] if LAST_MESSAGE_ONLY else "\n\n".join(texts)
    else:
        reply = "\n\n".join(captions)
    job["media"] = media
    return convert_emoji(clean_markdown(reply))


async def save_media(m) -> dict | None:
    """Download a photo or audio from a bot message and convert it for the watch."""
    kind = None
    if m.photo or (m.document and (m.file.mime_type or "").startswith("image/")):
        kind = "image"
    elif m.voice or m.audio or (m.document and (m.file.mime_type or "").startswith("audio/")):
        kind = "audio"
    if not kind:
        return None
    MEDIA_DIR.mkdir(parents=True, exist_ok=True)
    mid = uuid.uuid4().hex[:12]
    raw = await m.download_media(file=bytes)
    if kind == "image":
        out = MEDIA_DIR / f"{mid}.png"
        w, h = await asyncio.to_thread(convert_image, raw, out)
        return {"id": out.name, "kind": "image", "w": w, "h": h, "size": out.stat().st_size}
    out = MEDIA_DIR / f"{mid}.mp3"
    dur = await asyncio.to_thread(convert_audio, raw, out)
    return {"id": out.name, "kind": "audio", "dur": dur, "size": out.stat().st_size}


def convert_image(raw: bytes, out: Path) -> tuple[int, int]:
    import io
    from PIL import Image
    im = Image.open(io.BytesIO(raw))
    im = im.convert("RGBA") if im.mode in ("RGBA", "LA", "P") else im.convert("RGB")
    im.thumbnail((IMAGE_MAX_W, IMAGE_MAX_H))
    im.save(out, "PNG", optimize=True)
    return im.size


def convert_audio(raw: bytes, out: Path) -> float:
    """Any audio -> mono MP3 (22.05 kHz, 32 kbit/s): small and playable by the Zepp OS player."""
    src = out.with_suffix(".src")
    src.write_bytes(raw)
    try:
        subprocess.run(
            ["ffmpeg", "-loglevel", "error", "-y", "-i", str(src), "-t", str(AUDIO_MAX_S),
             "-ac", "1", "-ar", "22050", "-b:a", "32k", "-c:a", "libmp3lame", str(out)],
            check=True,
        )
    finally:
        src.unlink(missing_ok=True)
    probe = subprocess.run(
        ["ffprobe", "-v", "error", "-show_entries", "format=duration", "-of", "csv=p=0", str(out)],
        capture_output=True, text=True,
    ).stdout.strip()
    return round(float(probe or 0), 1)


def cleanup_media():
    if not MEDIA_DIR.exists():
        return
    cutoff = time.time() - MEDIA_TTL_S
    for f in MEDIA_DIR.iterdir():
        if f.stat().st_mtime < cutoff:
            f.unlink(missing_ok=True)


async def run_job(jid: str, payload: dict):
    job = jobs[jid]
    files = []
    try:
        async with lock:
            if job.get("cancel"):
                raise asyncio.CancelledError()
            text = (payload.get("text") or "").strip()
            if not text:
                job["stage"] = "stt"
                raw = base64.b64decode(payload["audio_b64"])
                try:
                    ogg = zepp_opus.to_ogg(raw)
                except ValueError:
                    raise BridgeError("bad_audio")
                REC.mkdir(parents=True, exist_ok=True)
                f = REC / f"{jid}.ogg"
                f.write_bytes(ogg)
                files.append(f)
                log.info("job %s: %d bytes of audio", jid, len(raw))
                text = await asyncio.to_thread(transcribe, f)
            job["transcript"] = text
            if not text:
                raise BridgeError("no_speech")
            if job.get("cancel"):
                raise asyncio.CancelledError()
            job["stage"] = "sent"
            job["reply"] = await ask_bot(text, job)
            job["status"] = "done"
    except asyncio.CancelledError:
        job.update(status="cancelled")
    except BridgeError as e:
        log.warning("job %s: %s", jid, e.code)
        job.update(status="error", error=e.code)
    except Exception:
        log.exception("job %s failed", jid)
        job.update(status="error", error="internal")
    finally:
        if not KEEP_RECORDINGS:
            for f in files:
                f.unlink(missing_ok=True)
    cutoff = time.time() - 3600
    for k in [k for k, v in jobs.items() if v["t"] < cutoff]:
        jobs.pop(k, None)
    cleanup_media()


def authorized(req) -> bool:
    return bool(TOKEN) and hmac.compare_digest(req.headers.get("X-Token", ""), TOKEN)


def deny():
    return web.json_response({"status": "error", "error": "unauthorized"}, status=401)


async def h_ask(req):
    if not authorized(req):
        return deny()
    payload = await req.json()
    if not payload.get("text") and not payload.get("audio_b64"):
        return web.json_response({"status": "error", "error": "missing_input"}, status=400)
    jid = uuid.uuid4().hex[:12]
    jobs[jid] = {"status": "pending", "stage": "queued", "t": time.time()}
    asyncio.create_task(run_job(jid, payload))
    return web.json_response({"job": jid})


async def h_result(req):
    if not authorized(req):
        return deny()
    job = jobs.get(req.match_info["jid"])
    if not job:
        return web.json_response({"status": "error", "error": "unknown_job"}, status=404)
    return web.json_response({k: v for k, v in job.items() if k not in ("t", "cancel")})


async def h_cancel(req):
    if not authorized(req):
        return deny()
    job = jobs.get(req.match_info["jid"])
    if job and job["status"] == "pending":
        job["cancel"] = True
    return web.json_response({"ok": True})


async def h_media(req):
    if not authorized(req):
        return deny()
    name = req.match_info["name"]
    if not re.fullmatch(r"[0-9a-f]{12}\.(png|mp3)", name):
        return web.json_response({"error": "not_found"}, status=404)
    f = MEDIA_DIR / name
    if not f.exists():
        return web.json_response({"error": "not_found"}, status=404)
    return web.FileResponse(f)


async def h_health(req):
    return web.json_response({"ok": True, "telegram": bool(client and client.is_connected())})


async def main():
    if not (API_ID and API_HASH and BOT and TOKEN):
        raise SystemExit("Missing TG_API_ID, TG_API_HASH, TG_BOT or WATCH_TOKEN in secrets/bridge.env")
    make_client()
    await client.connect()
    if not await client.is_user_authorized():
        raise SystemExit("Telegram session not authorized: run login.py first")
    me = await client.get_me()
    log.info("Telegram connected as user id %s", me.id)
    await asyncio.to_thread(whisper)
    log.info("Whisper model '%s' loaded", WHISPER_MODEL)
    app = web.Application(client_max_size=8 * 1024 * 1024)
    for prefix in ("", "/watch"):
        app.router.add_post(prefix + "/ask", h_ask)
        app.router.add_get(prefix + "/result/{jid}", h_result)
        app.router.add_post(prefix + "/cancel/{jid}", h_cancel)
        app.router.add_get(prefix + "/media/{name}", h_media)
        app.router.add_get(prefix + "/health", h_health)
    runner = web.AppRunner(app)
    await runner.setup()
    await web.TCPSite(runner, HOST, PORT).start()
    log.info("Listening on %s:%d", HOST, PORT)
    await client.run_until_disconnected()


if __name__ == "__main__":
    asyncio.run(main())
