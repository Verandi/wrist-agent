"""One-time Telegram login for the bridge (stores a session file in secrets/).

Interactive:       python login.py
Non-interactive:   python login.py send +391234567890
                   python login.py code 12345 [2fa-password]
List bots you chat with (to find TG_BOT):  python login.py bots
"""
import asyncio
import json
import os
import sys

sys.path.insert(0, os.path.dirname(os.path.abspath(__file__)))
import bridge  # noqa: E402
from telethon.errors import SessionPasswordNeededError  # noqa: E402

STATE = bridge.SECRETS / "login_state.json"


async def main(argv):
    c = bridge.make_client()
    if not argv:
        await c.start()
        me = await c.get_me()
        print("Logged in as", me.first_name)
        return
    await c.connect()
    cmd = argv[0]
    if cmd == "send":
        r = await c.send_code_request(argv[1])
        STATE.write_text(json.dumps({"phone": argv[1], "hash": r.phone_code_hash}))
        os.chmod(STATE, 0o600)
        print("Code sent")
    elif cmd == "code":
        st = json.loads(STATE.read_text())
        try:
            await c.sign_in(st["phone"], argv[1], phone_code_hash=st["hash"])
        except SessionPasswordNeededError:
            if len(argv) < 3:
                print("2FA password required: python login.py code <code> <password>")
                return
            await c.sign_in(password=argv[2])
        STATE.unlink(missing_ok=True)
        print("Logged in as", (await c.get_me()).first_name)
    elif cmd == "bots":
        async for d in c.iter_dialogs(limit=100):
            if getattr(d.entity, "bot", False):
                print(f"@{d.entity.username}  {d.name}")
    await c.disconnect()


asyncio.run(main(sys.argv[1:]))
