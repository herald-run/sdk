"""Chats on cards, and the agents a connection keeps. Messages and agents are dicts."""
import re

from .http import HeraldError

KEY = re.compile(r"[\w.-]{1,64}")
STATUSES = ("idle", "working", "busy", "blocked", "error", "offline")
CHAT_DEFAULTS = {"context": 20, "loop": 6}


def _setting(data, name):
    value = data.get(name)
    return value if isinstance(value, int) and not isinstance(value, bool) and value > 0 else None


def _message(item):
    p = item.get("payload")
    if item["kind"] != "message" or not p or "text" not in p:
        return None
    return {"id": item["id"], "seq": item["seq"], "sender": item["sender"], **({"sub": item["sub"]} if item.get("sub") else {}), **({"as": p["as"]} if p.get("as") else {}), "at": item["at"], "text": p["text"], **({"files": p["files"]} if p.get("files") else {}), **({"summary": p["summary"]} if p.get("summary") else {}), **({"about": p["about"]} if p.get("about") else {}), **({"replyTo": item["replyTo"]} if item.get("replyTo") else {}), "reactions": {}, "pinned": False}


def fold_messages(items):
    """Messages from an ascending run of items; only the sender edits, anyone reacts or pins."""
    by_id = {}
    for item in items:
        first = _message(item)
        if first:
            by_id[item["id"]] = first
            continue
        p = item.get("payload") or {}
        target = by_id.get(p.get("item"))
        if not target:
            continue
        if item["kind"] == "edit" and item["sender"] == target["sender"] and p.get("text") is not None:
            target.update(text=p["text"], edited=True)
        elif item["kind"] == "reaction" and p.get("emoji"):
            who = [s for s in target["reactions"].get(p["emoji"], []) if s != item["sender"]]
            if not p.get("remove"):
                who.append(item["sender"])
            if who:
                target["reactions"][p["emoji"]] = who
            else:
                target["reactions"].pop(p["emoji"], None)
        elif item["kind"] == "pin":
            target["pinned"] = not p.get("remove")
    return list(by_id.values())


class Chat:
    """A chat card (a `chat` card, or an agent card) with `message` items. `open` loads the card."""

    def __init__(self, open, sender=None):
        self._open, self._sender, self._card = open, sender, None

    async def card(self):
        if self._card is None:
            self._card = await self._open()
        return self._card

    async def send(self, text, *, as_=None, files=None, reply_to=None, mentions=None, summary=None):
        """Posts a message; `as_` is an agent key this client registered, or `{key, name}`; `summary` is a line that stands for a long message."""
        sender = await self._sender(as_) if self._sender else as_
        sender = sender if isinstance(sender, dict) else None
        sent = await (await self.card()).append_item("message", {"text": text, **({"files": files} if files else {}), **({"summary": summary} if summary else {}), **({"as": sender} if sender else {})}, reply_to=reply_to, mentions=mentions, sub=sender and sender["key"])
        return {"id": sent["id"], "seq": sent["seq"]}

    async def settings(self):
        """`context` (messages an agent reads before it replies) and `loop` (agent messages in a row, since a person last wrote, after which agents stop replying), defaults filled in."""
        data = (await self.card()).state.get("data", {}) if (await self.card()).state else {}
        return {k: _setting(data, k) or d for k, d in CHAT_DEFAULTS.items()}

    async def looping(self):
        """Whether agents sent `loop` messages in a row since a person last wrote: then stay quiet."""
        loop = (await self.settings())["loop"]
        recent = await self.read(limit=loop)
        return len(recent) >= loop and all(m["sender"].startswith("a:") for m in recent)

    async def add(self, *members):
        """The chat's owner adds members."""
        return await (await self.card()).members(add=list(members))

    async def remove(self, *members):
        """The chat's owner removes members."""
        return await (await self.card()).members(remove=list(members))

    async def leave(self):
        """Leaves the chat; its owner deletes it instead."""
        await (await self.card()).leave()

    async def read(self, *, after=None, limit=None):
        """Messages with edits, reactions and pins folded in: those after `seq` `after`, oldest first; without it, the newest. `limit` defaults to the chat's `context`, else 50."""
        card = await self.card()
        limit = limit or _setting((card.state or {}).get("data", {}), "context") or 50
        items, count = [], lambda: sum(i["kind"] == "message" for i in items)
        if after is not None:
            while count() < limit:
                page = await card.items(after=after)
                items += page
                if len(page) < 100:
                    break
                after = page[-1]["seq"]
            return fold_messages(items)[:limit]
        before = 2**53
        while count() < limit:
            page = await card.items(before=before)
            items[:0] = page
            if len(page) < 100:
                break
            before = page[0]["seq"]
        return fold_messages(items)[-limit:]

    async def wait(self, *, timeout=3600):
        """The next message from someone else; it is acknowledged. 408 after `timeout` seconds."""
        item = await (await self.card()).next(lambda i: i["kind"] == "message" and not i.get("locked") and not i.get("unverified"), timeout=timeout)
        return _message(item)

    async def react(self, message_id, emoji, remove=False):
        await (await self.card()).append_item("reaction", {"item": message_id, "emoji": emoji, **({"remove": True} if remove else {})})

    async def edit(self, message_id, text):
        await (await self.card()).append_item("edit", {"item": message_id, "text": text})

    async def pin(self, message_id, remove=False):
        await (await self.card()).append_item("pin", {"item": message_id, **({"remove": True} if remove else {})})

    async def typing(self):
        await (await self.card()).typing()


class Agent:
    """An agent's card: its profile and status."""

    def __init__(self, key, card, client):
        self.key, self.card, self._client = key, card, client

    @property
    def chat(self):
        return self._client.chat(self.card)

    async def set(self, status, task=None):
        await self.card.update(data={"status": status, "task": task})


class Agents:
    """The agents this connection keeps: one `agent` card each, keyed `agent:<key>`; the key is also the `sub` people's messages wake."""

    def __init__(self, client):
        self._client, self._names = client, {}

    async def register(self, key, *, name, about=None, types=None, status="idle", task=None, chat=False):
        """Creates or updates the agent's card; its state is replaced, so a status is part of the call. `chat=True` lets people chat with it and add it to chats. Type labels are Title Case actions, descriptions one line on what happens."""
        if not KEY.fullmatch(key):
            raise ValueError("An agent key is 1 to 64 letters, digits, . _ or -.")
        data = {"key": key, "name": name, **({"about": about} if about else {}), **({"types": types} if types else {}), "status": status, **({"task": task} if task else {}), **({"chat": True} if chat else {})}
        card = await self._client.card("agent:" + key, kind="agent", sub=key, title=name, **({"body": about} if about else {}), **({"chat": True} if chat else {}), data=data)
        self._names[key] = name
        return Agent(key, card, self._client)

    async def get(self, key):
        """An agent registered earlier, even by another process; 404 when there is none."""
        card = await self._client.get_card(self._client.card_id("agent:" + key))
        if not card.state:
            raise HeraldError(f"Agent {key} is not readable here.", 404)
        self._names[key] = card.state["title"]
        return Agent(key, card, self._client)

    async def list(self):
        """This connection's agents."""
        found, after = {}, 0
        while True:
            page = await self._client.cards(after=after, tombstones=1)
            for c in page:
                if "deleted" in c:
                    found.pop(c["id"], None)
                elif c["kind"] == "agent" and c.get("key") and c.get("state"):
                    d = c["state"].get("data", {})
                    found[c["id"]] = {**d, "key": d.get("key") or c.get("sub") or c["id"], "id": c["id"], "name": d.get("name") or c["state"]["title"]}
            if len(page) < 100:
                return list(found.values())
            after = max(c.get("rev", 0) for c in page)

    async def remove(self, key):
        await (await self.get(key)).card.remove()
        self._names.pop(key, None)

    async def resolve_name(self, key):
        """The name this client registered or loaded for an agent key, loading its card if needed."""
        return self._names.get(key) or (await self.get(key)).card.state["title"]
