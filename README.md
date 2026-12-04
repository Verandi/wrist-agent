# Wrist Agent

Talk to your AI agent on Telegram from a Zepp OS smartwatch.

You speak into the watch. The audio is transcribed on your own server, sent to a Telegram bot **from your own Telegram account**, and the bot's text reply is shown on the watch. It works with any Telegram bot. It was built for [Hermes Agent](https://github.com/NousResearch/hermes-agent), which is used as the example below.

![Wrist Agent on an Amazfit Active 2: chat in a topic, an approval request, the topic list, listening](docs/screenshots.png)

<sub>Screens recreated from the app layout with example content.</sub>

```
 Watch (Zepp OS app)        Phone (Zepp app)          Your server                       Telegram
 ┌────────────────┐  BLE   ┌───────────────┐  HTTPS  ┌──────────────────────────┐       ┌──────────┐
 │ record (Opus)  │ ─────▶ │ side service  │ ──────▶ │ bridge.py                │ ────▶ │ your bot │
 │ silence detect │        │ (fetch)       │         │  Zepp Opus → Ogg         │       │ (Hermes) │
 │ chat UI        │ ◀───── │               │ ◀────── │  faster-whisper (local)  │ ◀──── │          │
 └────────────────┘        └───────────────┘         │  Telethon (your account) │       └──────────┘
                                                     └──────────────────────────┘
```

## Features

- Push-to-talk, or hands-free: recording starts when the app opens and stops after 1.5 s of silence, even with music or a TV in the background.
- Local speech-to-text with [faster-whisper](https://github.com/SYSTRAN/faster-whisper). No audio leaves your server.
- Messages are sent from your own account, so the bot sees you exactly as in the Telegram app.
- Supports streaming bots: the bridge waits until the bot stops typing or editing before it returns the reply.
- Progress on the watch: transcribing, sent, typing.
- Cancel at any point. Quick replies (Yes / No / Go on). Haptic feedback.
- Chat history is kept on the watch (last 20 exchanges).
- Markdown is stripped from replies so they read cleanly on a small screen.
- Images and voice/audio replies from the bot are shown and playable on the watch (images resized and converted, audio as MP3).
- **Telegram topics.** If the bot chat uses topics (threads), swipe left/right to move between them: the agent's active chat, your pinned topics, then the most recent ones. Each screen shows that topic's latest messages from Telegram, and what you say goes into that topic.
- Full topic list on the watch: tap to open, long press to pin/unpin (pins sync with Telegram), or create a new topic.
- **Questions from the agent.** Approval requests and multiple-choice questions sent with inline buttons appear as buttons on the watch; tapping one presses the Telegram button for you. When the question also accepts a free answer, just speak.
- **Shortcut card** for the screen to the right of the watch face: one tap opens the app already listening.
- Tool-progress notes from the agent (lines starting with emoji such as 🐍 💾 ⚙) are filtered out (`SKIP_PREFIXES`).
- Optional emoji handling for watch fonts without emoji (`EMOJI_MODE`).
- English and Italian UI, following the watch language.

## Supported devices

| Device | Status |
| --- | --- |
| Amazfit Active 2 NFC (Round) | Tested |
| Amazfit Active 2 (Round) | Should work (same hardware family, not tested) |
| Amazfit Active 2 / Active 2 NFC (Square) | Should work (layout adapts to the 390×450 screen, not tested) |

Requirements on the watch: Zepp OS with API level 3.0 or newer, a microphone, and the `@zos/media` recorder. The Active 2 reports API level 4.2. Other Zepp OS 3+ watches with a microphone may work if you add them as build targets. See [Other watches](#other-watches).

## What you need

- A Telegram account and the bot you want to talk to (for example a Hermes Agent instance with its Telegram gateway enabled).
- A Linux server that is always on (a home server or a VPS) with Python 3.10+, `ffmpeg` and about 1 GB of free RAM for the `small` Whisper model.
- A way to reach the server over **public HTTPS** from your phone, for example [Tailscale Funnel](https://tailscale.com/kb/1223/funnel), [Cloudflare Tunnel](https://developers.cloudflare.com/cloudflare-one/connections/connect-networks/), or a reverse proxy with a certificate.
- Node.js 18+ and the Zeus CLI to build the watch app: `npm i -g @zeppos/zeus-cli`.
- A free Zepp developer account at [console.zepp.com](https://console.zepp.com), and the Zepp app on your phone, paired with the watch.

## Setup

### 1. Prepare Telegram

1. Make sure your bot works: open a chat with it from your account and send a message. With Hermes Agent, configure the Telegram gateway and add your user ID to the allowed users, as described in the Hermes docs.
2. Write down the bot's username (for example `@MyHermesBot`).
3. Create Telegram API credentials for the bridge. Go to [my.telegram.org](https://my.telegram.org), open **API development tools**, create an app (any name), and note the `api_id` and `api_hash`.

> **Note:** the bridge logs in as **you** (a "userbot" session). The session file in `bridge/secrets/` gives full access to your account. Keep it private, and never commit it.

### 2. Install the bridge

```bash
git clone https://github.com/<you>/wrist-agent.git
cd wrist-agent/bridge
python3 -m venv .venv
.venv/bin/pip install -r requirements.txt

mkdir -p secrets && chmod 700 secrets
cp bridge.env.example secrets/bridge.env && chmod 600 secrets/bridge.env
python3 -c 'import secrets; print(secrets.token_urlsafe(32))'   # use this as WATCH_TOKEN
nano secrets/bridge.env   # set TG_API_ID, TG_API_HASH, TG_BOT, WATCH_TOKEN, WHISPER_LANG
```

Log in to Telegram once. It asks for your phone number, the code Telegram sends you and, if you have one, your 2FA password:

```bash
.venv/bin/python login.py
.venv/bin/python login.py bots   # lists the bots you chat with, if you need the username
```

Start the bridge and check it:

```bash
.venv/bin/python bridge.py
curl http://127.0.0.1:8790/health
```

To run it as a service, copy `deploy/wrist-agent-bridge.service` to `/etc/systemd/system/`, edit the user and paths, then run `sudo systemctl enable --now wrist-agent-bridge`.

### 3. Expose the bridge over HTTPS

The bridge listens on `127.0.0.1:8790`. Publish it at a public HTTPS URL. With Tailscale Funnel:

```bash
sudo tailscale funnel --bg --set-path /watch http://127.0.0.1:8790
# -> https://<machine>.<tailnet>.ts.net/watch
```

Every endpoint is protected by `WATCH_TOKEN`. The phone does **not** need to be on your tailnet or home network.

Test it from outside:

```bash
curl -s -X POST https://<your-url>/watch/ask -H "X-Token: <WATCH_TOKEN>" \
     -H 'Content-Type: application/json' -d '{"text":"ping"}'
# -> {"job": "..."}; then GET /watch/result/<job> with the same header
```

### 4. Configure and build the watch app

```bash
cd ../watch-app
npm install
cp app-side/config.example.js app-side/config.js
nano app-side/config.js   # BRIDGE_URL, WATCH_TOKEN, TITLE (e.g. "Hermes")
zeus build
```

### 5. Install it on the watch

1. **Enable developer mode in the Zepp app:** Profile → Settings → About, then tap the Zepp logo 7 times.
2. **Log in to Zeus:** run `zeus login`. On a headless server, use `zeus login --no-browser`, open the printed URL on any device, log in, and paste back the `http://localhost:…/login/callback?...` URL your browser ends up on (the page itself won't load, which is expected).
3. **Generate the install QR code** for your exact model:
   ```bash
   zeus preview -t "Amazfit Active 2 NFC (Round)"
   # other targets: "Amazfit Active 2 (Round)", "Amazfit Active 2 (Square)", "Amazfit Active 2 NFC (Square)"
   ```
   If the Zepp app says **download failed**, the QR was built for a different variant (NFC or non-NFC, round or square). Pick the right target and try again.
4. **Scan the QR:** in the Zepp app, open Profile → your watch → Developer Mode → Scan.

Preview installs stay on the watch, and each QR code expires after 7 days.

## Usage

- Open **Wrist Agent**. Recording starts automatically ("Listening…").
- Speak. After 1.5 s of silence the message is sent. You can also tap **Send** or press the side button, or tap **Cancel** to discard. Recording stops after 45 s at most.
- If you say nothing for 8 s, recording stops without sending.
- While waiting, the status shows *Transcribing… → Sent → Typing…*, and the big button becomes **Cancel**.
- When the reply arrives the watch vibrates and scrolls to it. Scroll down to reach the button and the quick replies.
- **New chat** clears the history stored on the watch for the active chat. It doesn't touch Telegram.
- **Topics:** swipe left for the next topic and right for the previous one (on the first screen, swiping right leaves the app as usual). The title shows the topic and its position, e.g. `< 2/8 >`. Tap the title, or the **Topics** button, for the full list. A recording that hasn't picked up your voice yet is cancelled when you swipe.
- **Questions:** when the agent asks for approval or offers options, tap the answer. If there is also a free-answer option, speaking answers the question with your words.
- **Shortcut card:** swipe right from the watch face, scroll to the bottom, tap the settings icon, then **+** and pick **Wrist Agent**.

## Configuration

Bridge (`bridge/secrets/bridge.env`):

| Variable | Default | Description |
| --- | --- | --- |
| `TG_API_ID`, `TG_API_HASH` | | Telegram API credentials |
| `TG_BOT` | | Bot username, e.g. `@MyHermesBot` |
| `WATCH_TOKEN` | | Shared secret with the watch app |
| `BRIDGE_HOST`, `BRIDGE_PORT` | `127.0.0.1`, `8790` | Listen address |
| `WHISPER_MODEL` | `small` | faster-whisper model (`tiny`, `base`, `small`, `medium`, …) |
| `WHISPER_LANG` | auto | Language code such as `en` or `it`. Setting it improves accuracy |
| `REPLY_IDLE_S` | `8` | Reply is complete after this many seconds without new messages, edits or typing |
| `REPLY_FIRST_S` / `REPLY_MAX_S` | `120` / `180` | Give up if nothing arrives / hard limit |
| `LAST_MESSAGE_ONLY` | `1` | Return only the bot's last message (skips tool-progress messages) |
| `KEEP_RECORDINGS` | `0` | Keep converted audio in `bridge/recordings/` for debugging |
| `EMOJI_MODE` | `keep` | `keep`, `text` (common emoji become `:)`, `<3`, `(+1)`…) or `strip` |
| `IMAGE_MAX_W` / `IMAGE_MAX_H` | `360` / `420` | Max size of images sent to the watch |
| `SKIP_PREFIXES` | `🐍 💾 ⚙ …` | Space-separated prefixes of tool-progress messages to ignore |
| `AUDIO_MAX_S` | `120` | Audio replies are cut to this length |

Watch app: `app-side/config.js` sets the URL, the token and the title. To change timings such as silence length or auto-start, edit the constants at the top of `watch-app/page/index.js` (`SILENCE_MS`, `NO_VOICE_MS`, `AUTO_START`, …).

## How it works

- **Recording.** The Zepp OS recorder writes Opus in a raw container: for each 20 ms frame, a 4-byte big-endian length, 4 flag bytes, then the Opus packet. The bridge rewraps it as standard Ogg/Opus (`bridge/zepp_opus.py`) and decodes it with ffmpeg.
- **Silence detection on the watch.** The recorder encodes in SILK mode. While recording, the app reads the file as it grows and decodes only the first symbols of each frame with a tiny range decoder (`watch-app/utils/silk.js`): the encoder's voice-activity flag and the frame gain. The encoder flags background music or TV as voice too, so a frame counts as speech only if it is also within ~17 dB of the loudest recent frame. Your voice close to the watch is louder than the room, and the background then reads as silence. No audio is decoded on the watch.
- **Transport.** The watch sends the audio over BLE (base64) to the Zepp app's side service. The side service talks HTTPS to the bridge and polls it for progress.
- **Attachments.** Photos and voice/audio messages from the bot are downloaded by the bridge, resized/converted (PNG, MP3) and listed in `media`. The side service downloads each one, converts images to the watch's native format (`image.convert`) and pushes them with `TransferFile`. The watch shows images inline and a Play button for audio (Zepp OS player).
- **Waiting for the bot.** Telethon listens for new messages, edits and typing events from the bot. The reply is complete after `REPLY_IDLE_S` seconds of quiet.

### Bridge API

| Method | Path | Body / response |
| --- | --- | --- |
| `POST` | `/ask` | `{"audio_b64": "...", "fmt": "opus"}` or `{"text": "..."}`, optional `"topic": id` → `{"job": "id"}` |
| `GET` | `/result/{id}` | `{"status": "pending\|done\|error\|cancelled", "stage": "queued\|stt\|sent\|writing", "transcript", "reply", "media": [{"id", "kind": "image\|audio", "w", "h", "dur"}], "topic", "choices": {"msg", "buttons": [{"i", "label"}], "free"}, "error"}` |
| `GET` | `/media/{id}` | The attachment (PNG or MP3), kept for 1 hour |
| `POST` | `/cancel/{id}` | `{"ok": true}` |
| `POST` | `/press` | `{"msg": id, "index": n, "topic": id}` taps button `n` of a bot message → `{"job": "id"}` |
| `GET` | `/topics?limit=40` | `{"topics": [{"id", "title", "pinned", "last"}]}`, pinned first, then most recent |
| `GET` | `/topics/{id}/messages?limit=12` | `{"messages": [{"id", "out", "text", "media", "date", "choices"?}]}` |
| `POST` | `/topics` | `{"title": "..."}` → `{"ok": true, "id"}` |
| `POST` | `/topics/{id}/pin` | `{"pinned": true\|false}` |
| `GET` | `/events?boot=&after=&wait=25` | Long poll. Without `boot` it returns `{"boot", "seq", "events": []}` right away; with it, waits up to `wait` s for bot messages after `seq`: `{"events": [{"seq", "id", "topic", "title", "text", "media", "choices", "edit", "date"}]}` |
| `POST` | `/send` | `{"text": "...", "topic": id}` writes into a topic. If the topic has an open question with buttons, a spoken answer ("one", "uno", "deny", "approva") taps the matching button → `{"ok": true, "pressed": "label"}`; no match → `{"ok": false, "error": "no_match", "choices"}` |
| `GET` | `/download/{file}.apk` | Public, no token: files placed in `bridge/downloads/` (the Android Auto app) |
| `GET` | `/health` | `{"ok": true, "telegram": true}` |

Every route is also available under `/watch/…`, and all of them except `/health` and `/download` require the `X-Token` header. Error codes: `timeout`, `empty_reply`, `no_speech`, `bad_audio`, `internal`, `unauthorized`, `unknown_job`, `missing_input`.

## Android Auto (experimental)

`android-auto/` is a small Android app that brings the same agent to the car. It does not record audio itself: Android Auto reads the agent's messages aloud and dictates your replies.

- Every Telegram topic becomes its own conversation in Android Auto ("Hermes · Topic").
- Replies are written into that topic. Approvals and multiple-choice questions are read out with numbered options; answer with the number ("one", "uno") or the option ("once", "always", "deny", "una volta", "sempre", "nega") and the bridge taps the matching button.
- By default it only notifies while the phone is connected to Android Auto, so you do not get every message twice on the phone.

Build it on any Linux box with JDK 21 and the Android command-line tools (no Android Studio needed):

```sh
cd android-auto
echo "sdk.dir=$ANDROID_HOME" > local.properties
./gradlew assembleDebug        # app/build/outputs/apk/debug/app-debug.apk
```

To install it, copy the APK to `bridge/downloads/` and open `https://<host>/watch/download/<file>.apk` on the phone, or use `adb install`. In the app, enter the bridge URL and token, or open a `wristagent://setup?url=<url-encoded bridge URL>&token=<token>&agent=Hermes` link (for example from a QR code). Then enable Android Auto's developer mode (tap the version in its settings 10 times) and turn on **Developer settings → Unknown sources**, otherwise Android Auto ignores sideloaded apps.

Updates must be signed with the same key: keep `~/.android/debug.keystore`, or set up `android-auto/keystore.properties` for release builds.

## Other watches

Builds are generated for every device that matches the `platforms` in `watch-app/app.json` (round and square shapes). To try another Zepp OS 3+ watch with a microphone, run `zeus preview -t "<product name>"`. Product names are in Zeus's device list. Please open an issue or PR if it works for you.

## Troubleshooting

- **Download failed when scanning:** wrong device variant, see step 5.
- **Nothing happens when tapping Speak:** the microphone permissions (`data:os.mic.record`, `device:os.mic`) must be in `app.json`, and they are already included. Reinstall the app after you change permissions.
- **"Phone unreachable":** the Zepp app must be running in the background with Bluetooth on.
- **"Wrong token" / "Bridge unavailable":** check `BRIDGE_URL` and `WATCH_TOKEN`, and test the URL with `curl` from your phone's network.
- **Logs:** run `journalctl -u wrist-agent-bridge -f` on the server. On the watch side, use the Zepp app's Developer Mode log collection.

## Security and privacy

- Audio is processed only on your server. Only the transcribed text is sent to Telegram.
- The Telegram session in `bridge/secrets/` is equivalent to being logged in to your account. Protect the server and the file.
- Automating a user account is subject to Telegram's terms. The bridge only sends messages you dictate, to one bot you choose.
- `WATCH_TOKEN` is compiled into your watch build. Don't share your `.zab` files or QR codes publicly.

## Acknowledgements

- The Zepp OS Opus container format was documented by [danielemarsico/amazfit_audio_recorder](https://github.com/danielemarsico/amazfit_audio_recorder).
- Built with [ZML](https://github.com/zepp-health/zml), [Telethon](https://github.com/LonamiWebs/Telethon) and [faster-whisper](https://github.com/SYSTRAN/faster-whisper).

## License

MIT
