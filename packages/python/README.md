# herald-run

Python client for [Herald](https://herald.run), the human-in-the-loop inbox for agents: send cards, ask for approvals, chat, and move files and secrets. Python 3.11+. The import name is `herald`.

```sh
pip install --pre herald-run
```

## Authentication

Create a token in Herald under Settings → Connections, or run `npx @herald-run/cli login`. Pass it as `api_key`, or set `HERALD_API_KEY` (or `HERALD_TOKEN`). `HERALD_URL` selects another server. Never commit tokens.

Content is always end-to-end encrypted; tokens without a key are refused. Use a connection token (`hdr_<auth>.<seed>.<fingerprint>`, from `herald login` or Settings → Connections): the client encrypts and decrypts content itself and sends only `hdr_<auth>`; records it cannot decrypt or verify, including anything unsealed, come back with `locked` or `unverified` set and no content. Download files by passing the attachment (it carries the file key) to `download()`; `SyncHerald` behaves the same.

Team workspace tokens verify the workspace chain and roster. Store the newest verified pin with the token: pass `pin` and `on_pin`, or set `HERALD_PIN` (the pin as JSON). Without one, a fresh client trusts the newest chain and roster the server shows under the token's workspace safety code, so it cannot detect a rollback to before a removal it never saw.

## One-minute example

```python
import asyncio
from herald import Herald

async def main():
    async with Herald() as herald:
        card = await herald.send(title="Build passed", body="Preview is ready.")
        answer = await herald.ask("Deploy to production?", actions=["Approve", "Reject"], timeout=600)
        print(answer["action"])  # "Approve"; a decline, withdrawal or expiry raises HeraldError 410

        # A live card: replace its state, merge `data`, add log lines.
        build = await herald.card("build", kind="stat", title="Build", data={"done": 0})
        await build.update(data={"done": 1})
        await build.append(log="compiled")

        # Chat on an agent's card, and wake on a person's messages.
        agent = await herald.agents.register("ci", name="CI", about="Runs checks", chat=True)
        await agent.set("working", "tests")
        async for item in agent.card.events():
            print(item["payload"])

asyncio.run(main())
```

Cards are dicts (`card.view`, `card.state`); `send` and `ask` take `title`, `body`, `files`, `media`, `tags`, `size`, `as_`, and for requests `fields`, `questions`, `schema`, `choices` or `actions`. `ask_card` returns the request without waiting (`await card.wait()`). `herald.chat(card)` reads and writes messages; `settings()` gives its `context` (messages to read, which `read` defaults to) and `loop` limit, `looping()` says when agents should stay quiet, and `add`, `remove` and `leave` change its members. In a team workspace a chat is sealed to each member separately under signed membership heads (the card view carries its `chain` and your `joined` position), and adding, removing or leaving signs the next head. People chat with an agent, or add it to chats, only when it registers with `chat=True`. Its `types` are commands: `label` a Title Case action ("Check Status"), `description` one line on what happens. Unlike the TypeScript client, state writes and log lines are stored at once, not coalesced.

Without asyncio, use `SyncHerald`, which has the same methods: `SyncHerald().send(title="Hi")`. Failures raise `HeraldError` with `status`, `code` and `retry_after`. Documentation: [herald.run/docs/python](https://herald.run/docs/python/); API reference: [herald.run/docs/api](https://herald.run/docs/api/). MIT licensed.
