"""Wrist Agent bridge: Zepp OS watch <-> Telegram bot, through your own Telegram account.

The watch app (via the Zepp phone app's side service) calls this HTTP API:
  POST /ask          {"audio_b64": "...", "fmt": "opus"} or {"text": "..."}  -> {"job": id}
  GET  /result/{id}  -> {"status": "pending|done|error|cancelled", "stage", "transcript", "reply", "error"}
  POST /cancel/{id}
  GET  /topics                 forum topics of the bot chat (pinned first, then most recent)
  GET  /topics/{id}/messages    last messages of a topic
  POST /topics                  {"title": "..."} create a topic
  POST /topics/{id}/pin         {"pinned": true|false} pin or unpin a topic
  POST /ask also accepts "topic": id to write inside that topic
  POST /press        {"msg": id, "index": n, "topic": id}  tap button n of a bot message (approvals, choices) -> {"job": id}
  A reply that asks something with inline buttons comes back with "choices": {"msg", "buttons", "free"}.
  GET  /media/{file}  images (PNG, resized for the watch) and audio (MP3) attached to replies
  GET  /events?boot=&after=&wait=  long poll: every bot message once final (used by the Android Auto app)
  POST /send         {"text": "...", "topic": id}  write into a topic; a spoken answer to a pending
                     question with buttons ("one", "uno", "deny", "approva") taps the matching button
  GET  /download/{file}.apk  public, no token: files in bridge/downloads/ (the Android Auto app)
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
from telethon.tl import functions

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
# Bot messages starting with one of these are status/tool-progress notes, not answers (defaults fit Hermes Agent)
SKIP_PREFIXES = tuple(
    p for p in os.environ.get(
        "SKIP_PREFIXES", "🐍 💾 ⚙ 📚 💻 ♻ ⚠ ⏳ ℹ ✅ ↪ ⚡ 🎙 🔊 🧠 🔎 🔍 👁 🔗 ✍ 📖 🌐 🛠 🧩 📝"
    ).split() if p
)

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


def topic_of(m) -> int | None:
    """Forum topic id of a message in a bot chat with topics (None = no topic)."""
    r = getattr(m, "reply_to", None)
    if not r:
        return None
    if getattr(r, "forum_topic", False):
        return r.reply_to_top_id or r.reply_to_msg_id
    return r.reply_to_top_id or None


_SYMBOLS = re.compile("[\u2190-\u21ff\u2300-\u27bf\u2b00-\u2bff\ufe0f\u200d\U0001f000-\U0001ffff]")
FREE_ANSWER = re.compile(r"other|type|altro|scrivi", re.I)


def buttons_of(m) -> list[str]:
    """Labels of the inline (callback) buttons of a bot message, flattened row by row."""
    rows = getattr(getattr(m, "reply_markup", None), "rows", None) or []
    out = []
    for r in rows:
        for b in r.buttons:
            out.append(_SYMBOLS.sub("", getattr(b, "text", "") or "").strip())
    return out


def choices_of(m) -> dict | None:
    """Buttons the watch can show: free-text buttons ("Other (type answer)") become "free": the user just speaks."""
    labels = buttons_of(m)
    if not labels:
        return None
    # numbered buttons ("1", "2"...) get the matching "1. ..." line of the question as label
    options = dict(re.findall(r"(?m)^\s*(\d+)[.)]\s+(.+?)\s*$", clean_markdown(m.message or "")))
    btns = [{"i": i, "label": f"{l}. {options[l]}" if l in options else l} for i, l in enumerate(labels) if l and not FREE_ANSWER.search(l)]
    free = any(FREE_ANSWER.search(l) for l in labels)
    if not btns:
        return None
    return {"msg": m.id, "buttons": btns, "free": free}


async def ask_bot(text: str, job: dict, topic: int | None = None, press: tuple[int, int] | None = None) -> str:
    bot = await client.get_input_entity(BOT)
    bot_id = await client.get_peer_id(bot)
    msgs: dict[int, object] = {}
    last = time.monotonic()
    state = {"sent_id": None}

    async def on_msg(ev):
        nonlocal last
        m = ev.message
        if state["sent_id"] is None or m.id <= state["sent_id"] or m.out:
            return
        t = topic_of(m)
        want = topic or job.get("topic")
        if want and t and t != want:
            return  # reply in another topic: not ours
        if t and not job.get("topic"):
            job["topic"] = t
        msgs[m.id] = m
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
        if press:
            target = await client.get_messages(bot, ids=press[0])
            if not target or not target.reply_markup:
                raise BridgeError("expired")
            state["sent_id"] = target.id
            job["topic"] = topic or topic_of(target)
            try:
                await target.click(press[1])
            except Exception as e:  # the bot may answer the callback late; the follow-up messages still arrive
                log.info("button click: %s", e.__class__.__name__)
        else:
            sent = await client.send_message(bot, text, reply_to=topic) if topic else await client.send_message(bot, text)
            state["sent_id"] = sent.id
            job["topic"] = topic or topic_of(sent)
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
            # the agent is waiting for an answer (approval or multiple choice): stop waiting right away
            if msgs and now - last > 1.5 and any(choices_of(m) for m in msgs.values()):
                break
    finally:
        for h in handlers:
            client.remove_event_handler(*h)
    if not msgs:
        raise BridgeError("timeout")
    ordered = [m for _, m in sorted(msgs.items())]
    asking = [m for m in ordered if choices_of(m)]
    if asking:
        q = asking[-1]
        job["choices"] = choices_of(q)
        job["media"] = []
        return convert_emoji(clean_markdown(q.message or ""))
    media = []
    for m in ordered:
        try:
            item = await save_media(m)
        except Exception:
            log.exception("could not convert media of message %s", m.id)
            item = None
        if item:
            media.append(item)
    all_texts = [(m.message or "") for m in ordered if (m.message or "").strip() and not m.media]
    texts = [t for t in all_texts if not t.lstrip().startswith(SKIP_PREFIXES)] or all_texts[-1:]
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
            press = payload.get("press")
            if press:
                job["stage"] = "sent"
                topic = payload.get("topic")
                job["reply"] = await ask_bot("", job, int(topic) if topic else None,
                                             press=(int(press["msg"]), int(press["index"])))
                job["status"] = "done"
            elif not text:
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
            if not press:
                job["transcript"] = text
                if not text:
                    raise BridgeError("no_speech")
                if job.get("cancel"):
                    raise asyncio.CancelledError()
                job["stage"] = "sent"
                topic = payload.get("topic")
                job["reply"] = await ask_bot(text, job, int(topic) if topic else None)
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
    _topics_cache["t"] = 0.0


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


async def h_press(req):
    if not authorized(req):
        return deny()
    p = await req.json()
    try:
        press = {"msg": int(p["msg"]), "index": int(p["index"])}
    except (KeyError, TypeError, ValueError):
        return web.json_response({"status": "error", "error": "missing_input"}, status=400)
    jid = uuid.uuid4().hex[:12]
    jobs[jid] = {"status": "pending", "stage": "queued", "t": time.time()}
    asyncio.create_task(run_job(jid, {"press": press, "topic": p.get("topic")}))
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


_topics_cache = {"t": 0.0, "data": []}


async def list_topics(limit: int = 100) -> list[dict]:
    if time.time() - _topics_cache["t"] < 20:
        return _topics_cache["data"][:limit]
    bot = await client.get_input_entity(BOT)
    r = await client(functions.messages.GetForumTopicsRequest(
        peer=bot, offset_date=None, offset_id=0, offset_topic=0, limit=100))
    out = []
    for t in r.topics:
        if not getattr(t, "title", None):
            continue  # deleted topic
        out.append({
            "id": t.id, "title": convert_emoji(t.title), "pinned": bool(getattr(t, "pinned", False)),
            "last": getattr(t, "top_message", 0) or 0,  # id of the latest message = recency
        })
    out.sort(key=lambda x: (not x["pinned"], -x["last"]))
    _topics_cache.update(t=time.time(), data=out)
    return out[:limit]


async def h_topics(req):
    if not authorized(req):
        return deny()
    try:
        limit = max(1, min(100, int(req.query.get("limit", "40"))))
        return web.json_response({"topics": await list_topics(limit)})
    except Exception:
        log.exception("topics failed")
        return web.json_response({"status": "error", "error": "internal"}, status=500)


async def h_topic_messages(req):
    if not authorized(req):
        return deny()
    try:
        tid = int(req.match_info["tid"])
        limit = max(1, min(40, int(req.query.get("limit", "12"))))
        fetch = min(100, limit * 3)  # status notes are dropped below
        bot = await client.get_input_entity(BOT)
        items = []
        async for m in client.iter_messages(bot, limit=fetch, reply_to=tid):
            if len(items) >= limit:
                break
            text = convert_emoji(clean_markdown(m.message or ""))
            kind = "image" if m.photo else ("audio" if (m.voice or m.audio) else None)
            if not text and not kind:
                continue
            if not m.out and not kind and text.lstrip().startswith(SKIP_PREFIXES):
                continue  # Hermes tool-progress notes
            item = {"id": m.id, "out": bool(m.out), "text": text, "media": kind, "date": int(m.date.timestamp())}
            if not items and not m.out:
                c = choices_of(m)  # newest message still waiting for a tap
                if c:
                    item["choices"] = c
            items.append(item)
        items.reverse()
        return web.json_response({"messages": items})
    except Exception:
        log.exception("topic messages failed")
        return web.json_response({"status": "error", "error": "internal"}, status=500)


async def h_topic_pin(req):
    if not authorized(req):
        return deny()
    try:
        tid = int(req.match_info["tid"])
        body = await req.json() if req.can_read_body else {}
        pinned = bool(body.get("pinned", True))
        bot = await client.get_input_entity(BOT)
        await client(functions.messages.UpdatePinnedForumTopicRequest(peer=bot, topic_id=tid, pinned=pinned))
        _topics_cache["t"] = 0.0
        return web.json_response({"ok": True, "id": tid, "pinned": pinned})
    except Exception:
        log.exception("topic pin failed")
        return web.json_response({"status": "error", "error": "internal"}, status=500)


async def h_topic_create(req):
    if not authorized(req):
        return deny()
    try:
        body = await req.json()
        title = (body.get("title") or "").strip()[:128]
        if not title:
            return web.json_response({"status": "error", "error": "missing_input"}, status=400)
        bot = await client.get_input_entity(BOT)
        r = await client(functions.messages.CreateForumTopicRequest(
            peer=bot, title=title, random_id=int.from_bytes(os.urandom(8), "big", signed=True)))
        tid = None
        for u in getattr(r, "updates", []):
            msg = getattr(u, "message", None)
            if msg is not None and getattr(msg, "id", None):
                tid = msg.id
                break
        _topics_cache["t"] = 0.0
        return web.json_response({"ok": True, "id": tid, "title": title})
    except Exception:
        log.exception("topic create failed")
        return web.json_response({"status": "error", "error": "internal"}, status=500)


# ---------------------------------------------------------------- live feed (Android Auto app)
# Every bot message, once it stops changing, becomes an event that GET /events hands out (long poll).
# POST /send writes into a topic; if the topic has a pending question with buttons, a spoken answer
# ("one", "uno", "deny", "approva"...) taps the matching button instead.
FEED_QUIET_S = float(os.environ.get("FEED_QUIET_S", "5"))  # a message is final after this much silence
FEED_MAX = 300
BOOT = uuid.uuid4().hex[:8]
feed: list[dict] = []
feed_state = {"seq": 0}
feed_cond = asyncio.Condition()
_feed_pending: dict[int, asyncio.Task] = {}
_feed_emitted: dict[int, str] = {}
_open_choices: dict[int, dict] = {}  # topic id (0 = no topic) -> choices of the question waiting for an answer


async def topic_title(tid: int) -> str:
    if not tid:
        return ""
    for refresh in (False, True):
        if refresh:
            _topics_cache["t"] = 0.0
        try:
            for t in await list_topics(100):
                if t["id"] == tid:
                    return t["title"]
        except Exception:
            log.exception("topic title lookup failed")
            return ""
    return ""


async def feed_on_message(ev):
    m = ev.message
    tid = topic_of(m) or 0
    if m.out:  # the user wrote (watch, car or Telegram): any open question in that topic is answered
        _open_choices.pop(tid, None)
        return
    old = _feed_pending.pop(m.id, None)
    if old:
        old.cancel()
    _feed_pending[m.id] = asyncio.create_task(_feed_later(m))


async def _feed_later(m):
    try:
        await asyncio.sleep(1.5 if choices_of(m) else FEED_QUIET_S)
    except asyncio.CancelledError:
        return
    _feed_pending.pop(m.id, None)
    try:
        await feed_publish(m)
    except Exception:
        log.exception("feed publish failed")


async def feed_publish(m):
    tid = topic_of(m) or 0
    c = choices_of(m)
    oc = _open_choices.get(tid)
    if c:
        _open_choices[tid] = c
    elif oc and m.id >= oc["msg"]:
        _open_choices.pop(tid, None)  # buttons removed or a newer message: the question is over
    raw = m.message or ""
    kind = "image" if m.photo else ("audio" if (m.voice or m.audio) else None)
    if not c and not kind and raw.lstrip().startswith(SKIP_PREFIXES):
        return  # tool-progress notes
    text = convert_emoji(clean_markdown(raw))
    if not text and not kind:
        return
    key = text + "|" + repr(c)
    if _feed_emitted.get(m.id) == key:
        return
    edit = m.id in _feed_emitted
    _feed_emitted[m.id] = key
    if len(_feed_emitted) > 2000:
        for k in sorted(_feed_emitted)[:1000]:
            _feed_emitted.pop(k, None)
    item = {"id": m.id, "topic": tid or None, "title": await topic_title(tid), "text": text, "media": kind,
            "choices": c, "edit": edit, "date": int(m.date.timestamp())}
    async with feed_cond:
        feed_state["seq"] += 1
        item["seq"] = feed_state["seq"]
        feed.append(item)
        del feed[:-FEED_MAX]
        feed_cond.notify_all()


async def h_events(req):
    """GET /events?boot=&after=&wait= -> {"boot", "seq", "events": [...]}. No boot = start now, no backlog."""
    if not authorized(req):
        return deny()
    boot = req.query.get("boot", "")
    try:
        after = int(req.query.get("after", "0"))
        wait = max(0.0, min(55.0, float(req.query.get("wait", "25"))))
    except ValueError:
        return web.json_response({"status": "error", "error": "missing_input"}, status=400)
    if not boot:
        return web.json_response({"boot": BOOT, "seq": feed_state["seq"], "events": []})
    if boot != BOOT:
        after = 0  # the bridge restarted: everything it has is new to the client
    async with feed_cond:
        if feed_state["seq"] <= after and wait:
            try:
                await asyncio.wait_for(feed_cond.wait_for(lambda: feed_state["seq"] > after), wait)
            except asyncio.TimeoutError:
                pass
        evs = [e for e in feed if e["seq"] > after]
    return web.json_response({"boot": BOOT, "seq": feed_state["seq"], "events": evs})


_NUMBERS = {
    1: "1 uno una primo prima one first", 2: "2 due secondo seconda two second", 3: "3 tre terzo terza three third",
    4: "4 quattro quarto quarta four fourth", 5: "5 cinque quinto quinta five fifth", 6: "6 sei sesto sesta six sixth",
}
# spoken intent -> words that may appear in the button label (Hermes approval buttons and common variants)
_INTENTS = [
    ("solo questa volta una volta approva approvo consenti autorizza autorizzo procedi vai si ok va bene once yes allow approve",
     "once una volta"),
    ("sessione per la sessione session", "session sessione"),
    ("sempre always", "always sempre"),
    ("nega rifiuta no non annulla blocca stop deny reject cancel", "deny nega rifiuta"),
]


def _norm(s: str) -> str:
    import unicodedata
    s = unicodedata.normalize("NFKD", s.lower())
    s = "".join(ch for ch in s if not unicodedata.combining(ch))
    return re.sub(r"\s+", " ", re.sub(r"[^\w\s]", " ", s)).strip()


def match_choice(text: str, c: dict) -> int | None:
    """Index (for /press) of the button a spoken answer refers to, or None."""
    t = _norm(text)
    if not t:
        return None
    btns = c["buttons"]
    words = t.split()
    w = words[-1] if len(words) == 2 and words[0] in ("opzione", "numero", "option", "number") else t
    for n, names in _NUMBERS.items():
        if w in names.split() and n <= len(btns):
            return btns[n - 1]["i"]
    labels = [(b["i"], _norm(b["label"])) for b in btns]
    for i, l in labels:
        if t == l or (len(t) > 3 and t in l):
            return i
    scored = [(len(set(words) & set(spoken.split())), -k, label_words) for k, (spoken, label_words) in enumerate(_INTENTS)]
    hits, _, label_words = max(scored)
    if hits:
        for i, l in labels:
            if any(x in l for x in label_words.split()):
                return i
    import difflib
    best = max(labels, key=lambda x: difflib.SequenceMatcher(None, t, x[1]).ratio(), default=None)
    if best and difflib.SequenceMatcher(None, t, best[1]).ratio() > 0.75:
        return best[0]
    return None


async def h_send(req):
    """POST /send {"text", "topic"} -> {"ok": true, "pressed"?: label} or {"ok": false, "error": "no_match", "choices"}."""
    if not authorized(req):
        return deny()
    try:
        body = await req.json()
        text = (body.get("text") or "").strip()
        tid = int(body.get("topic") or 0)
    except (ValueError, TypeError):
        return web.json_response({"status": "error", "error": "missing_input"}, status=400)
    if not text:
        return web.json_response({"status": "error", "error": "missing_input"}, status=400)
    try:
        bot = await client.get_input_entity(BOT)
        c = _open_choices.get(tid)
        if c:
            idx = match_choice(text, c)
            if idx is not None:
                target = await client.get_messages(bot, ids=c["msg"])
                if target and target.reply_markup:
                    _open_choices.pop(tid, None)
                    try:
                        await asyncio.wait_for(target.click(idx), 10)
                    except Exception as e:  # the bot may answer the callback late
                        log.info("button click: %s", e.__class__.__name__)
                    label = next((b["label"] for b in c["buttons"] if b["i"] == idx), "")
                    return web.json_response({"ok": True, "pressed": label})
                _open_choices.pop(tid, None)
            elif not c.get("free"):
                return web.json_response({"ok": False, "error": "no_match", "choices": c})
        if tid:
            await client.send_message(bot, text, reply_to=tid)
        else:
            await client.send_message(bot, text)
        return web.json_response({"ok": True})
    except Exception:
        log.exception("send failed")
        return web.json_response({"status": "error", "error": "internal"}, status=500)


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


DOWNLOADS = Path(os.environ.get("BRIDGE_DOWNLOADS_DIR", BASE / "downloads"))


async def h_download(req):
    """Public (no token): app packages to install on the phone, e.g. the Android Auto APK."""
    name = req.match_info["name"]
    f = DOWNLOADS / name
    if not re.fullmatch(r"[\w.-]+\.apk", name) or not f.is_file():
        return web.json_response({"error": "not_found"}, status=404)
    return web.FileResponse(f, headers={"Content-Type": "application/vnd.android.package-archive",
                                        "Content-Disposition": f'attachment; filename="{name}"'})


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
    bot_id = await client.get_peer_id(await client.get_input_entity(BOT))
    client.add_event_handler(feed_on_message, events.NewMessage(chats=bot_id))
    client.add_event_handler(feed_on_message, events.MessageEdited(chats=bot_id))
    await asyncio.to_thread(whisper)
    log.info("Whisper model '%s' loaded", WHISPER_MODEL)
    app = web.Application(client_max_size=8 * 1024 * 1024)
    for prefix in ("", "/watch"):
        app.router.add_post(prefix + "/ask", h_ask)
        app.router.add_post(prefix + "/press", h_press)
        app.router.add_get(prefix + "/result/{jid}", h_result)
        app.router.add_post(prefix + "/cancel/{jid}", h_cancel)
        app.router.add_get(prefix + "/media/{name}", h_media)
        app.router.add_get(prefix + "/topics", h_topics)
        app.router.add_get(prefix + "/topics/{tid}/messages", h_topic_messages)
        app.router.add_post(prefix + "/topics", h_topic_create)
        app.router.add_post(prefix + "/topics/{tid}/pin", h_topic_pin)
        app.router.add_get(prefix + "/health", h_health)
        app.router.add_get(prefix + "/events", h_events)
        app.router.add_post(prefix + "/send", h_send)
        app.router.add_get(prefix + "/download/{name}", h_download)
    runner = web.AppRunner(app)
    await runner.setup()
    await web.TCPSite(runner, HOST, PORT).start()
    log.info("Listening on %s:%d", HOST, PORT)
    await client.run_until_disconnected()


if __name__ == "__main__":
    asyncio.run(main())
