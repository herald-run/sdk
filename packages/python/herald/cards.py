"""Cards: what `send` and `ask` create, and the handle that writes a card's state and items."""
import asyncio
import contextlib
import re
import uuid
from datetime import datetime, timedelta, timezone
from urllib.parse import quote

from .e2ee import UNVOUCHED, E2eeError
from .http import HeraldError
from .keyed import CHAT_CUT, json_schema_fields, merge_patch, question_fields

META = ("kind", "status", "deadline", "notify", "parent", "sub", "members", "chat", "team", "secret")
COMMON = ("title", "body", "files", "media", "tags", "size", "as", "notify", "team")
ASK = ("actions", "choices", "multiple", "fields", "questions", "schema", "requiresReview", "deadline")


def path(card_id):
    return "/cards/" + quote(card_id, safe="")


def action_id(label, taken):
    """An action ID from a label: lowercase words joined by dashes, unique among `taken`."""
    base = re.sub(r"[^a-z0-9]+", "-", label.lower()).strip("-")[:56]
    base = re.sub(r"-+$", "", base if re.match(r"[a-z]", base) else "a-" + base)
    out, n = base, 2
    while out in taken:
        out, n = f"{base}-{n}", n + 1
    taken.add(out)
    return out


def _input(given, allowed):
    given = {("as" if k == "as_" else k): v for k, v in given.items() if v is not None}
    extra = set(given) - set(allowed)
    if extra:
        raise ValueError(f"Unknown fields: {', '.join(sorted(extra))}.")
    return given


def _chat_retry(error):
    """A team chat write that rereading the card and keys may fix."""
    return (isinstance(error, HeraldError) and error.code == "CHAT_STALE") or (isinstance(error, E2eeError) and str(error) in (UNVOUCHED, CHAT_CUT))


def message_draft(**given):
    """The metadata and state of a `message` card (`send`)."""
    i = _input(given, (*COMMON, "secret"))
    state = {k: i[k] for k in ("title", "body", "files", "tags", "size", "as") if k in i}
    if "media" in i:
        state["media"] = i["media"] if isinstance(i["media"], list) else [i["media"]]
    return {"kind": "message", **{k: i[k] for k in ("notify", "team", "secret") if k in i}, **state}


def request_draft(**given):
    """A message card that asks (`ask`): one of fields, questions, schema or choices, and/or actions."""
    i = _input(given, (*COMMON, *ASK))
    if len([k for k in ("fields", "questions", "schema", "choices") if k in i]) > 1:
        raise ValueError("Use one of fields, questions, schema or choices.")
    fields = i.get("fields") or []
    if "questions" in i:
        fields = question_fields(i["questions"])
    if "schema" in i:
        fields = json_schema_fields(i["schema"])
    if "choices" in i:
        title = i["title"]
        fields = [{"id": "choice", "label": title if len(title) <= 120 else title[:119] + "…", "type": "multiselect" if i.get("multiple") else "select", "required": True, "options": [{"value": c, "label": c} if isinstance(c, str) else c for c in i["choices"]]}]
    elif "multiple" in i:
        raise ValueError("multiple applies to choices.")
    taken = {a["id"] for a in i.get("actions", []) if isinstance(a, dict)}
    actions = [{"id": action_id(a, taken), "label": a, "values": {}} if isinstance(a, str) else a for a in i["actions"]] if "actions" in i else None
    deadline = i.get("deadline")
    if isinstance(deadline, (int, float)):
        deadline = (datetime.now(timezone.utc) + timedelta(seconds=deadline)).isoformat(timespec="milliseconds").replace("+00:00", "Z")
    draft = message_draft(**{k: v for k, v in i.items() if k in COMMON})
    return {**draft, "status": "open", **({"deadline": deadline} if deadline else {}), **({"fields": fields} if fields else {}), **({"actions": actions} if actions else {}), **({"requiresReview": True} if i.get("requiresReview") else {})}


class Card:
    """A card this client created or loaded: write its state and items, and read its events. The
    view is a dict (`id`, `kind`, `state`, ...); writes are stored at once, not coalesced."""

    def __init__(self, client, view):
        self.client, self.view = client, view

    @property
    def id(self):
        return self.view["id"]

    @property
    def kind(self):
        return self.view["kind"]

    @property
    def state(self):
        return self.view.get("state")

    @classmethod
    async def create(cls, client, init, key=None):
        """Creates or upserts a card; `key` makes the call idempotent per connection."""
        keys = client._keys
        meta = {k: v for k, v in init.items() if k in META}
        state = {k: v for k, v in init.items() if k not in META}
        if meta.get("status") == "open":
            state.setdefault("round", str(uuid.uuid4()))
        keyed = keys.card_key(key) if key else None
        card_id = keyed["id"] if keyed else str(uuid.uuid4())
        # A team chat starts with head v1: this connection as owner, then the members.
        head = await keys.sign_head({"id": card_id, "team": meta.get("team")}, meta.get("members") or []) if await keys.team_chat({"kind": meta["kind"]}) else None
        target = {"owner": head["head"]["owners"][0], "members": head["head"]["members"][1:], "chain": [head]} if head else {}
        sealed = await keys.seal_card({"id": card_id, "kind": meta["kind"], "team": meta.get("team"), **target, "draft": True}, state)
        sub = meta.get("sub") or client.agent
        rest = {k: v for k, v in meta.items() if k not in ("kind", "team", "sub")}
        body = {"id": card_id, **({"key": keyed["key"]} if keyed else {}), "kind": meta["kind"], **rest, **({"sub": sub} if sub else {}), **({"team": sealed["team"]} if sealed["team"] else {}), "files": sealed["files"], "sealed": sealed["sealed"], **({"head": head} if head else {})}
        try:
            record = await client.request("/cards", body, idempotency_key=card_id)
        except (HeraldError, E2eeError) as error:
            if not head or not keyed or not _chat_retry(error):
                raise
            # This key's chat exists under a later head: store the state under that one.
            card = cls(client, await keys.open_card(await client.request(path(card_id))))
            await card._resealing(lambda: card._store(sealed["state"]))
            return card
        return cls(client, {"id": card_id, "kind": meta["kind"], **record, "state": sealed["state"], "e2ee": True})

    async def _resealing(self, write):
        """Runs a write; for a team chat whose head, members, keys or policy moved (409 `CHAT_STALE`),
        rereads the card and keys, and the newest items (they vouch for heads), then runs it once more."""
        try:
            return await write()
        except (HeraldError, E2eeError) as error:
            if self.kind != "chat" or not _chat_retry(error):
                raise
            await self.client._keys.refresh()
            await self.refresh()
            if isinstance(error, E2eeError) and str(error) == UNVOUCHED:
                await self.items(before=2**53)
            return await write()

    async def refresh(self):
        """Rereads the card from the server."""
        self.view = await self.client._keys.open_card(await self.client.request(path(self.id)))
        return self.view

    async def set(self, state):
        """Replaces the state, keeping a request's round."""
        state = self.client._keys.card_state(self.kind, {**state, "round": state.get("round") or (self.state or {}).get("round")})
        await self._resealing(lambda: self._store(state))

    async def update(self, **patch):
        """Changes part of the state: `data` merges as a JSON merge patch, other fields replace."""
        current = self.state
        if not current:
            raise HeraldError("The card state is not readable here.", 409, self.id)
        data = merge_patch(current.get("data", {}), patch["data"]) if patch.get("data") is not None else current.get("data", {})
        await self.set({**current, **{k: v for k, v in patch.items() if k != "data"}, "data": data})

    async def _store(self, state, retried=False):
        sealed = await self.client._keys.seal_card(self.view, state)
        try:
            result = await self.client.request(path(self.id) + "/state", {"sealed": sealed["sealed"], "rev": self.view["stateRev"], "files": sealed["files"]}, method="PUT")
        except HeraldError as error:
            # Only the owner writes state, so a stale revision means another copy of this client.
            if retried or error.code != "CARD_STALE":
                raise
            fresh = await self.client.request(path(self.id))
            self.view = {**self.view, "stateRev": fresh["stateRev"], **({"chain": fresh["chain"], "members": fresh["members"]} if fresh.get("chain") else {})}
            return await self._store(state, True)
        self.view = {**self.view, "state": sealed["state"], "stateRev": result["stateRev"], "rev": result["rev"]}

    async def live(self, patch):
        """Shows a JSON merge patch on `data` to viewers now, without storing it. Free."""
        async def write():
            rev = self.view["stateRev"]
            sealed = await self.client._keys.seal_live(self.view, rev, {"patch": patch})
            await self.client.request(path(self.id) + "/live", {"kind": "patch", "rev": rev, "sealed": sealed})

        await self._resealing(write)

    async def flush(self):
        """Nothing is held back in Python."""

    async def append(self, *, log=None, stream=None, row=None, message=None, files=None, as_=None, reply_to=None, mentions=None):
        """Appends a log line (or lines), a table row or a message."""
        if log is not None:
            lines = [log] if isinstance(log, str) else list(log)
            return await self.append_item("log", {"lines": [x[:4096] for x in lines], **({"stream": stream} if stream else {})})
        if row is not None:
            return await self.append_item("row", {"row": row})
        return await self.append_item("message", {"text": message, **({"files": files} if files else {}), **({"as": as_} if as_ else {})}, reply_to=reply_to, mentions=mentions)

    async def append_item(self, kind, payload, *, reply_to=None, mentions=None, sub=None):
        """Seals and appends one item of any kind; `sub` defaults to the client's agent."""
        async def write():
            item = await self.client._keys.seal_item(self.view, kind, payload)
            body = {**item, **({"sub": sub} if sub else {}), **({"replyTo": reply_to} if reply_to else {}), **({"mentions": mentions} if mentions else {})}
            sent = await self.client.request(path(self.id) + "/items", body, idempotency_key=item["id"])
            return {"id": item["id"], **sent}

        sub = sub or self.client.agent
        return await self._resealing(write)

    async def typing(self):
        """Tells viewers this agent is typing. Free, never stored."""
        await self.client.request(path(self.id) + "/live", {"kind": "typing"})

    async def items(self, *, after=None, before=None):
        """Items after (or before) a sequence number, opened."""
        query = f"before={before}" if before is not None else f"after={after or 0}"
        page = await self.client.request(f"{path(self.id)}/items?{query}")
        return [await self.client._keys.open_item(self.view, i) for i in page["items"]]

    async def lease(self, *, sub=None, seconds=None):
        """Leases the items waiting for this connection (for the agent `sub`, default the card's
        own), opened, as `(items, ack)`; None when none are free. Call `await ack()` once handled."""
        sub = sub or self.view.get("sub")
        base = f"/wakes/{quote(self.id, safe='')}"
        leased = await self.client.request(base + "/lease", {**({"sub": sub} if sub else {}), **({"seconds": seconds} if seconds else {})})
        if not leased.get("lease") or not leased["items"]:
            return None
        items = [await self.client._keys.open_item(self.view, i) for i in leased["items"]]
        last = max(i["seq"] for i in leased["items"])

        async def ack(seq=last):
            await self.client.request(base + "/ack", {"lease": leased["lease"], "seq": seq})

        return items, ack

    async def _pump(self, *, sub=None, idle=None, eager=False):
        """Leased items as they arrive. `eager` acknowledges what was yielded even when the consumer
        stops; otherwise each lease is acknowledged after its items were handled."""
        live = self.client.live
        event = live.subscribe()
        try:
            while True:
                event.clear()
                leased = await self.lease(sub=sub)
                if leased:
                    items, ack = leased
                    seen = 0
                    try:
                        for item in items:
                            seen = item["seq"]
                            yield item
                    finally:
                        if eager and seen:
                            with contextlib.suppress(Exception):
                                await ack(seen)
                    if not eager:
                        await ack()
                    continue
                if idle and await idle():
                    return
                with contextlib.suppress(TimeoutError):
                    await asyncio.wait_for(event.wait(), self.client._poll())
        finally:
            live.unsubscribe(event)

    async def events(self, *, sub=None):
        """The person's items, opened, as they arrive; each lease is acknowledged after the loop
        body asks for the next one, so an interrupted consumer sees it again."""
        async with contextlib.aclosing(self._pump(sub=sub)) as items:
            async for item in items:
                yield item

    async def next(self, accept, *, timeout=3600):
        """The next item `accept` takes, acknowledged as read; 408 after `timeout` seconds."""
        try:
            async with asyncio.timeout(timeout), contextlib.aclosing(self._pump(eager=True)) as items:
                async for item in items:
                    if accept(item):
                        return item
        except TimeoutError:
            raise HeraldError("Wait timed out.", 408, self.id) from None

    async def wait(self, *, timeout=3600):
        """Waits for a request's answer: `{"action", "values", "item"}`, one naming the round this
        instance set, so a server serving an earlier state cannot pass that round's answer. A decline,
        withdrawal or expiry raises 410; `timeout` seconds (default 3600) raises 408 and leaves the request open."""
        found = []
        # Only this round's answers, by the round this instance set, never the served state's.
        round_ = (self.state or {}).get("round")

        def ends(item):
            if item["kind"] not in ("answer", "decline"):
                return False
            if item.get("locked") or item.get("unverified"):
                return True
            return (item.get("payload") or {}).get("request") == round_ if round_ else not item.get("earlier")

        async def idle():
            view = await self.refresh()
            if view.get("status") in (None, "open"):
                return False
            item = next((i for i in reversed(await self.items(before=2**53)) if ends(i)), None)
            if not item:
                raise HeraldError(f"Request {view['status']}.", 410, self.id)
            found.append(item)
            return True

        try:
            async with asyncio.timeout(timeout), contextlib.aclosing(self._pump(idle=idle, eager=True)) as items:
                async for item in items:
                    if ends(item):
                        found.append(item)
                        break
        except TimeoutError:
            raise HeraldError("Wait timed out; the request stays open.", 408, self.id) from None
        item = found[0]
        if item.get("locked") or item.get("unverified"):
            raise HeraldError("The answer could not be verified.", 502, self.id)
        if item["kind"] == "decline":
            raise HeraldError("Request declined.", 410, self.id)
        event = item["payload"]
        return {**({"action": event["action"]} if event.get("action") else {}), "values": event["value"], "item": item}

    async def close(self):
        """Withdraws a request (status `closed`)."""
        await self.client.request(path(self.id) + "/close", {})

    async def members(self, *, add=None, remove=None):
        """A chat's owner adds or removes members (`a:<connection>` or `h:<person>`); returns them. A team
        chat's owner signs the next head and reseals the state under it."""
        change = {**({"add": add} if add else {}), **({"remove": remove} if remove else {})}
        keys = self.client._keys
        if not await keys.team_chat(self.view):
            record = await self.client.request(path(self.id) + "/members", change)
            self.view = {**self.view, "members": record["members"]}
            return record["members"]

        async def write():
            view, state = self.view, self.state
            if not state:
                raise HeraldError("The card state is not readable here.", 409, self.id)
            listed = [m for m in [view["owner"], *view.get("members", [])] if m not in (remove or [])]
            head = await keys.sign_head(view, [*listed, *(add or [])])
            members = [m for m in head["head"]["members"] if m != view["owner"]]
            sealed = await keys.seal_card({**view, "members": members, "chain": [*(view.get("chain") or []), head], "draft": True}, state)
            record = await self.client.request(path(self.id) + "/members", {**change, "head": head, "state": sealed["sealed"]})
            self.view = {**self.view, **record, "state": state}
            return record["members"]

        return await self._resealing(write)

    async def leave(self):
        """Leaves a chat this client is a member of (a team chat: signing its removal); its owner deletes it instead."""
        keys = self.client._keys
        team = await keys.team_chat(self.view)

        async def write():
            body = {"head": await keys.sign_head(self.view, "leave")} if team else None
            await self.client.request(path(self.id) + "/members/me", body, method="DELETE")

        await self._resealing(write)

    async def remove(self):
        """Deletes the card."""
        await self.client.request(path(self.id), method="DELETE")
