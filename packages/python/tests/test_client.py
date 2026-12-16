import asyncio
import json
import unittest
from unittest.mock import AsyncMock, patch

import httpx
from herald import Herald, HeraldError, LiveSocket, backoff, e2ee
from herald.chat import Chat, fold_messages
from herald.client import LIVE_POLL, POLL
from websockets.exceptions import InvalidStatus
from fixtures import ASK, ITEMS, keyed, card_view


class FakeSocket:
    """A live connection that delivers `events` and then stays open until closed."""

    def __init__(self, opened, events=()):
        self.opened, self.events, self.closed = opened, list(events), asyncio.Event()

    async def __aenter__(self):
        self.opened.append(self)
        return self

    async def __aexit__(self, *_):
        pass

    def __aiter__(self):
        return self

    async def __anext__(self):
        if self.events:
            return self.events.pop(0)
        await self.closed.wait()
        raise StopAsyncIteration


class ClientTests(unittest.IsolatedAsyncioTestCase):
    async def test_websocket_redirect_cannot_forward_the_token(self):
        received = []
        async def collect(reader, writer):
            received.append(await reader.readuntil(b"\r\n\r\n"))
            writer.close()
            await writer.wait_closed()
        sink = await asyncio.start_server(collect, "127.0.0.1", 0)
        port = sink.sockets[0].getsockname()[1]
        async def redirect(reader, writer):
            await reader.readuntil(b"\r\n\r\n")
            writer.write(f"HTTP/1.1 307 Temporary Redirect\r\nLocation: ws://127.0.0.1:{port}/collect\r\nContent-Length: 0\r\n\r\n".encode())
            await writer.drain()
            writer.close()
            await writer.wait_closed()
        source = await asyncio.start_server(redirect, "127.0.0.1", 0)
        try:
            async with Herald(api_key="test-only-token", url=f"http://127.0.0.1:{source.sockets[0].getsockname()[1]}") as client:
                with self.assertRaises(InvalidStatus):
                    await client.socket()
            self.assertEqual(received, [])
        finally:
            source.close()
            sink.close()
            await source.wait_closed()
            await sink.wait_closed()

    async def test_redirects_are_not_success_or_followed(self):
        requests = []
        def handle(request):
            requests.append(request)
            if request.url.path == "/api/v1/files" and request.method == "POST":
                return httpx.Response(201, json={"id": "reserved", "name": "private", "size": 7, "type": "text/plain"})
            return httpx.Response(307, headers={"Location": "https://other.example/collect"}, json={"id": "not-success"})
        async with keyed(handle) as client:
            with self.assertRaises(HeraldError) as caught:
                await client.send(title="Private")
            self.assertEqual(caught.exception.status, 307)
            with self.assertRaises(HeraldError):
                await client.upload("private", b"private")
        self.assertEqual(len(requests), 3)
        self.assertTrue(all(request.url.host == "herald.test" for request in requests))

    async def test_retry_preserves_creation_key_and_payload(self):
        requests = []
        def handle(request):
            requests.append(request)
            if len(requests) == 1:
                raise httpx.ConnectError("Connection lost", request=request)
            return httpx.Response(201, json={"owner": "a:1", "members": [], "stateRev": 1})
        with patch("herald.client.asyncio.sleep", new_callable=AsyncMock):
            async with keyed(handle) as client:
                card = await client.send(title="Hello")
        self.assertEqual(len(requests), 2)
        self.assertEqual(requests[0].content, requests[1].content)
        self.assertEqual(requests[1].headers["Idempotency-Key"], card.id)

    async def test_waits_out_retry_after_even_for_unkeyed_writes(self):
        replies = [httpx.Response(429, headers={"Retry-After": "2"}, json={"error": "Slow down."}), httpx.Response(200, json={"ok": True})]
        sleep = AsyncMock()
        with patch("herald.client.asyncio.sleep", sleep):
            async with keyed(lambda _: replies.pop(0)) as client:
                self.assertEqual(await client.request("/cards/c/close", {}), {"ok": True})
        sleep.assert_awaited_once_with(2)
        replies[:] = [httpx.Response(429, headers={"Retry-After": "120"}, json={"error": "Slow down."})]
        async with keyed(lambda _: replies.pop(0)) as client:
            with self.assertRaises(HeraldError) as caught:
                await client.request("/cards/c/close", {})
        self.assertEqual((caught.exception.status, caught.exception.retry_after), (429, 120))

    async def test_unkeyed_writes_never_retry_server_errors(self):
        calls = []
        def handle(request):
            calls.append(request)
            return httpx.Response(502, text="<html>Bad gateway</html>", headers={"Content-Type": "text/html"})
        async with keyed(handle) as client:
            with self.assertRaises(HeraldError) as caught:
                await client.request("/cards/m/close", {})
        self.assertEqual((str(caught.exception), caught.exception.status, len(calls)), ("Herald request failed (502).", 502, 1))

    async def test_checks_content_type_before_parsing(self):
        replies = [httpx.Response(200, text="<html>Portal</html>", headers={"Content-Type": "text/html"}), httpx.Response(204)]
        async with keyed(lambda _: replies.pop(0)) as client:
            with self.assertRaises(HeraldError):
                await client.request("/cards")
            self.assertIsNone(await client.request("/cards/m", method="DELETE"))

    async def test_upload_seals_with_an_idle_timeout_and_attaches(self):
        file_id = "00000000-0000-4000-8000-000000000001"
        bodies, posts = [], []
        async def handle(request):
            if request.method == "POST":
                posts.append(json.loads(await request.aread()))
                if request.url.path.endswith("/cards"):
                    return httpx.Response(201, json={"owner": "a:1", "members": [], "stateRev": 1})
                return httpx.Response(201, json={**posts[-1], "id": file_id, "owner": "internal"})
            bodies.append((request.headers["Content-Length"], await request.aread()))
            return httpx.Response(200, json={"ok": True})
        async def source():
            yield b"abc"
            yield b"def"
        async with keyed(handle) as client:
            file = await client.upload("log", source(), "text/plain")
            self.assertEqual({**file.wire(), "key": None}, {"id": file_id, "name": "log", "size": 6, "type": "text/plain", "key": None})
            size = e2ee.sealed_size(6)
            self.assertEqual(posts[0], {"name": "encrypted", "type": "application/octet-stream", "size": size})
            self.assertEqual(bodies[0][0], str(size))
            self.assertEqual(b"".join(e2ee.open_file(file.key, bodies[0][1])), b"abcdef")
            await client.send(title="Log", files=[file.wire()])
            self.assertEqual(posts[1]["files"], [file_id])
            self.assertNotIn("log", json.dumps({k: v for k, v in posts[1].items() if k != "sealed"}))
            async def stalled():
                yield b"abc"
                await asyncio.sleep(1)
                yield b"def"
            with self.assertRaises(HeraldError) as caught:
                await client.upload("log", stalled(), "text/plain", idle_timeout=0.05)
            self.assertEqual(caught.exception.status, 408)

    async def test_wait_reads_the_answer_from_a_lease_and_acks_it(self):
        calls = []
        def handle(request):
            calls.append((request.method, request.url.path))
            if request.url.path.endswith("/lease"):
                return httpx.Response(200, json={"lease": "l1", "items": ITEMS})
            return httpx.Response(200, json={"ok": True})
        async with keyed(handle) as client:
            client.live = LiveSocket(lambda: FakeSocket([]))
            card = await card_view(client, ASK)
            answer = await card.wait(timeout=2)
        self.assertEqual(answer["values"], {"approve": True})
        self.assertEqual(calls[-1], ("POST", f"/api/v1/wakes/{card.id}/ack"))

    async def test_wait_times_out_and_stays_open_or_finds_a_closed_request(self):
        status = ["open"]
        def handle(request):
            if request.url.path.endswith("/lease"):
                return httpx.Response(200, json={"lease": None, "items": []})
            if request.url.path.endswith("/items"):
                return httpx.Response(200, json={"items": []})
            return httpx.Response(200, json={**ASK, "status": status[0]})
        async with keyed(handle) as client:
            client.live = LiveSocket(lambda: FakeSocket([]))
            card = await card_view(client, ASK)
            with patch("herald.client.LIVE_POLL", 0.01):
                with self.assertRaises(HeraldError) as caught:
                    await card.wait(timeout=0.1)
                self.assertEqual(caught.exception.status, 408)
                status[0] = "closed"
                with self.assertRaises(HeraldError) as caught:
                    await card.wait(timeout=1)
            self.assertEqual(caught.exception.status, 410)
            self.assertEqual(client.live._events, set())

    async def test_card_writes_replace_state_and_merge_data(self):
        sent = []
        def handle(request):
            sent.append((request.method, request.url.path, json.loads(request.content) if request.content else None))
            return httpx.Response(200, json={"stateRev": 2, "rev": 9, "owner": "a:1", "members": []})
        async with keyed(handle) as client:
            card = await client.card("board", kind="stat", title="Build", data={"done": 1, "keep": 1})
            await card.update(data={"done": 2, "keep": None})
            self.assertEqual(card.state["data"], {"done": 2})
            await card.append(log="hi")
            await card.append(message="done", as_={"key": "ci", "name": "CI"})
        self.assertEqual([(m, p.rsplit("/", 1)[-1]) for m, p, _ in sent], [("POST", "cards"), ("PUT", "state"), ("POST", "items"), ("POST", "items")])
        self.assertEqual(sent[1][2]["rev"], 2)
        self.assertEqual({k for k in sent[0][2]}, {"id", "key", "kind", "files", "sealed"})

    async def test_agents_are_cards_keyed_by_the_agent_key(self):
        sent = []
        def handle(request):
            sent.append(json.loads(request.content))
            return httpx.Response(201, json={"owner": "a:1", "members": [], "stateRev": 1, "rev": 2})
        async with keyed(handle) as client:
            agent = await client.agents.register("ci", name="CI", about="Runs checks", chat=True)
            await agent.set("working", "tests")
            self.assertEqual(agent.card.state["data"], {"key": "ci", "name": "CI", "about": "Runs checks", "status": "working", "task": "tests", "chat": True})
            self.assertEqual(await client.agents.resolve_name("ci"), "CI")
            self.assertEqual(agent.card.id, client.card_id("agent:ci"))
        self.assertEqual((sent[0]["kind"], sent[0]["sub"], sent[0]["chat"]), ("agent", "ci", True))

    def test_messages_fold_edits_reactions_and_pins(self):
        def item(seq, kind, sender, payload, id=None):
            return {"id": id or f"i{seq}", "seq": seq, "kind": kind, "sender": sender, "at": "t", "payload": payload}
        folded = fold_messages([
            item(1, "message", "h:p", {"text": "hi"}, "m1"),
            item(2, "edit", "h:p", {"item": "m1", "text": "hello"}),
            item(3, "edit", "a:x", {"item": "m1", "text": "forged"}),
            item(4, "reaction", "a:x", {"item": "m1", "emoji": "+1"}),
            item(5, "pin", "a:x", {"item": "m1"}),
        ])
        self.assertEqual([(m["text"], m["edited"], m["reactions"], m["pinned"]) for m in folded], [("hello", True, {"+1": ["a:x"]}, True)])

    async def test_chat_settings_loop_and_members(self):
        def said(seq, sender):
            return {"id": f"m{seq}", "seq": seq, "kind": "message", "sender": sender, "at": "t", "payload": {"text": str(seq)}}
        card = AsyncMock(state={"title": "Launch", "data": {"context": 2, "loop": 2}})
        card.items.return_value = [said(1, "h:p"), said(2, "a:x"), said(3, "a:y")]
        card.members.return_value = ["a:x"]
        chat = Chat(AsyncMock(return_value=card))
        self.assertEqual(await chat.settings(), {"context": 2, "loop": 2})
        self.assertEqual([m["text"] for m in await chat.read()], ["2", "3"])
        self.assertTrue(await chat.looping())
        self.assertEqual(await chat.add("a:x"), ["a:x"])
        card.members.assert_awaited_with(add=["a:x"])
        await chat.leave()
        card.leave.assert_awaited()

    async def test_poll_slows_only_while_the_socket_is_up(self):
        opened = []
        async with Herald() as client:
            client.live = LiveSocket(lambda: FakeSocket(opened), delay=lambda _: 60)
            self.assertEqual(client._poll(), POLL)
            event = client.live.subscribe()
            await asyncio.wait_for(event.wait(), 1)
            self.assertEqual(client._poll(), LIVE_POLL)
            event.clear()
            opened[0].closed.set()
            # A drop wakes waiters so they return to the faster poll.
            await asyncio.wait_for(event.wait(), 1)
            self.assertEqual(client._poll(), POLL)
            client.live.unsubscribe(event)

    async def test_socket_reconnects_with_jittered_backoff(self):
        self.assertEqual([backoff(n, lambda: 1) for n in (0, 1, 5, 9)], [1, 2, 30, 30])
        self.assertEqual(backoff(3, lambda: 0), 4)
        delays, opened = [], []
        def connect():
            if len(opened) < 3:
                opened.append(None)
                raise OSError("Disconnected")
            return FakeSocket(opened)
        live = LiveSocket(connect, delay=lambda attempt: delays.append(attempt) or 0)
        event = live.subscribe()
        await asyncio.wait_for(event.wait(), 1)
        live.unsubscribe(event)
        self.assertEqual(delays, [0, 1, 2])
