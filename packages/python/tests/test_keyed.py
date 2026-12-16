"""Keyed tokens: only the auth part is sent, content is sealed, and anything unverifiable fails closed."""
import json
import unittest
import uuid

import httpx
from herald import Herald, HeraldError, SyncHerald, e2ee, keyed
from fixtures import ASK, DIRECTORY, ITEMS, SCENARIO, TOKEN, card_view

ACCOUNT = SCENARIO["keyring"]["account"]


def client(routes, seen, cls=Herald):
    def handle(request):
        seen.append(request)
        for route, reply in routes.items():
            if f"{request.method} {request.url.path}".startswith(route):
                return reply if isinstance(reply, httpx.Response) else httpx.Response(200, json=reply)
        return httpx.Response(404, json={"error": "Not found."})
    return cls(api_key=TOKEN, url="https://herald.test", transport=httpx.MockTransport(handle))


CREATED = {"owner": "a:1", "members": [], "stateRev": 1}


def item(seq, kind, payload):
    """An item on the asked card, sealed by its person to the runner."""
    owner, runner = e2ee.keyring_keys(SCENARIO["keyring"]), DIRECTORY["certificates"][0]["certificate"]
    item_id = str(uuid.uuid4())
    ctx = {"t": "item", "account": ACCOUNT, "card": ASK["id"], "id": item_id, "kind": kind}
    sealed = e2ee.seal(payload={"v": 1, **payload}, ctx=ctx, signer=owner.identity, to=[{"kid": runner["kid"], "box": runner["box"]}])
    return {"card": ASK["id"], "seq": seq, "id": item_id, "kind": kind, "sender": ITEMS[0]["sender"], "at": "t", "sealed": sealed}


class KeyedTests(unittest.IsolatedAsyncioTestCase):
    async def test_sends_only_the_auth_part_and_seals_content(self):
        seen = []
        async with client({"GET /api/v1/keys": DIRECTORY, "POST /api/v1/cards": CREATED}, seen) as herald:
            self.assertEqual((herald.key, herald.fingerprint), ("hdr_test-only", TOKEN.split(".")[2]))
            await herald.send(title="Hello", body="World")
            await herald.ask_card(title="Pick", choices=["a", "b"])
        self.assertEqual({r.headers["Authorization"] for r in seen}, {"Bearer hdr_test-only"})
        self.assertFalse(any(b"World" in r.content or TOKEN.split(".")[1].encode() in r.content for r in seen))
        self.assertEqual(json.loads(seen[-1].content)["status"], "open")
        with self.assertRaises(e2ee.E2eeError):
            Herald(api_key="hdr_x.short.fp")
        with self.assertRaisesRegex(e2ee.E2eeError, "no end-to-end key"):
            Herald(api_key="hdr_legacy")
        # Surrounding whitespace or a missing prefix never sends the seed.
        self.assertEqual(Herald(api_key=f"  {TOKEN}\n").key, "hdr_test-only")
        self.assertEqual(Herald(api_key=TOKEN[4:]).key, "test-only")
        self.assertEqual(Herald(api_key="a.b.c").key, "a.b.c")

    async def test_fails_closed(self):
        for keys in [{"account": None, "certificates": []}, {**DIRECTORY, "certificates": []}, {**DIRECTORY, "account": e2ee.account_statement(e2ee.create_keyring("acct-contracts"))}]:
            seen = []
            async with client({"GET /api/v1/keys": keys, "POST /api/v1/cards": CREATED}, seen) as herald:
                with self.assertRaises(e2ee.E2eeError):
                    await herald.send(title="Hello")
            self.assertEqual([r.method for r in seen], ["GET"])

    async def test_validates_input(self):
        seen = []
        async with client({"GET /api/v1/keys": DIRECTORY, "POST /api/v1/cards": CREATED}, seen) as herald:
            review = {"id": "c", "type": "annotations", "label": "C", "attachmentId": "00000000-0000-4000-8000-000000000001"}
            for bad in [{"title": ""}, {"title": "x", "fields": [{"id": "a", "type": "select", "label": "A"}]}, {"title": "x", "fields": [review]}, {"title": "x", "size": {"w": 0, "h": 1}}]:
                with self.assertRaises(HeraldError):
                    await herald.ask_card(**bad)
            for bad in [{"title": "x", "room": "r"}, {"title": "x", "choices": ["a"], "fields": []}, {"title": "x", "choices": ["a"], "schema": {"type": "object", "properties": {}}}]:
                with self.assertRaises((ValueError, HeraldError)):
                    await herald.ask_card(**bad)
            with self.assertRaises(ValueError):
                await herald.ask_card(title="x", multiple=True)
            with self.assertRaisesRegex(HeraldError, "larger than"):
                await herald.send(title="Big", body="\u4e2d" * 50000)
            self.assertEqual([r for r in seen if r.method == "POST"], [])
            await herald.send(title="Key", secret=True)
            posted = json.loads([r for r in seen if r.method == "POST"][-1].content)
            self.assertEqual((posted["kind"], posted["secret"], posted["files"]), ("message", True, []))
            self.assertNotIn("Key", json.dumps(posted))
            self.assertEqual(posted["sealed"]["ctx"], {"t": "card", "account": ACCOUNT, "id": posted["id"], "kind": "message"})

    async def test_refuses_encrypted_downloads_without_a_key(self):
        async with client({"GET /api/v1/keys": DIRECTORY, "GET /api/v1/files/": httpx.Response(200, content=b"x")}, []) as herald:
            with self.assertRaisesRegex(e2ee.E2eeError, "attachment of an opened record"):
                await herald.download("00000000-0000-4000-8000-0000000000ff")

    async def test_reveals_secret_file_fields_as_downloadable_attachments(self):
        owner = e2ee.keyring_keys(SCENARIO["keyring"])
        runner = DIRECTORY["certificates"][0]["certificate"]
        key, file_id = e2ee.file_key(), "00000000-0000-4000-8000-0000000000fe"
        file = {"id": file_id, "name": "id_ed25519", "type": "text/plain", "size": 4, "key": key}

        def secret(field, payload):
            ctx = {"t": "secret", "account": ACCOUNT, "message": ASK["id"], "field": field}
            return e2ee.seal(payload={"v": 1, **payload}, ctx=ctx, signer=owner.identity, to=[{"kid": runner["kid"], "box": runner["box"]}])
        routes = {
            "GET /api/v1/keys": DIRECTORY,
            f"POST /api/v1/cards/{ASK['id']}/secrets": {"token": secret("token", {"value": "test-only"}), "cert": secret("cert", {"files": [file]})},
            f"GET /api/v1/files/{file_id}": httpx.Response(200, content=b"".join(e2ee.seal_file(key, b"pem!"))),
        }
        async with client(routes, []) as herald:
            self.assertEqual(await herald.reveal_secrets(ASK["id"]), {"token": "test-only", "cert": [file]})
            self.assertEqual((await herald.download(file_id)).data, b"pem!")
        fields = [{"id": "cert", "label": "Cert", "type": "file", "secret": True, "required": True}]
        self.assertEqual(keyed.validate_answers(keyed.check_fields(fields), {}, ["cert"]), {})
        with self.assertRaises(HeraldError):
            keyed.check_fields([{**fields[0], "type": "text"}])

    async def test_cards_keep_claim_and_route(self):
        claim = {"by": "h:ana", "at": "2030-01-01T00:00:00.000Z", "until": "2030-01-01T01:00:00.000Z"}
        route = {"asking": ["h:ana"], "turn": "h:ana", "next": "2030-01-01T00:10:00.000Z", "everyone": True, "waiting": True}
        routes = {"GET /api/v1/keys": DIRECTORY, "GET /api/v1/cards/": {**ASK, "claim": claim, "route": route}}
        async with client(routes, []) as herald:
            card = await herald.get_card(ASK["id"])
            self.assertEqual((card.view["claim"], card.view["route"]), (claim, route))

    async def test_items_from_the_wrong_sender_are_unverified(self):
        async with client({"GET /api/v1/keys": DIRECTORY}, []) as herald:
            card = await card_view(herald, ASK)
            item = {"card": card.id, "id": "i", "seq": 1, "sender": "a:00000000-0000-4000-8000-000000000001", "at": "t", "sealed": {}}
            opened = [await herald._keys.open_item(card.view, {**item, "kind": kind, **({"sender": "h:other"} if kind == "log" else {})}) for kind in ("answer", "log")]
            self.assertEqual([i.get("unverified") for i in opened], [True, True])
            gone = await herald._keys.open_item(card.view, {"card": card.id, "id": "d", "seq": 2, "kind": "message", "sender": "h:other", "at": "t", "deleted": True})
            self.assertTrue(gone["deleted"])

    async def test_answers_name_their_round_and_wait_takes_the_newest_of_this_one(self):
        submit = {"type": "submit", "value": {"approve": True}, "request": "round-1"}
        # This round's answers, a decline naming no round, then an earlier round's answer that need not fit.
        old, new = item(1, "answer", submit), item(2, "answer", submit)
        unbound, earlier = item(3, "decline", {"type": "decline"}), item(4, "answer", {**submit, "value": {}, "request": "round-0"})
        routes = {
            "GET /api/v1/keys": DIRECTORY,
            f"GET /api/v1/cards/{ASK['id']}/items": {"items": [old, new, unbound, earlier]},
            "GET /api/v1/cards/": ASK,
            f"POST /api/v1/wakes/{ASK['id']}/lease": {"items": []},
        }
        async with client(routes, []) as herald:
            card = await herald.get_card(ASK["id"])
            opened = await card.items()
            self.assertEqual([(i.get("earlier"), i.get("unverified")) for i in opened], [(None, None), (None, None), (True, None), (True, None)])
            self.assertEqual((await card.wait())["item"]["id"], new["id"])

    async def test_wait_ignores_an_earlier_rounds_answer_on_a_rolled_back_state(self):
        old = item(1, "answer", {"type": "submit", "value": {"approve": True}, "request": "round-1"})
        routes = {"GET /api/v1/keys": DIRECTORY, "GET /api/v1/cards/": ASK}
        async with client(routes, []) as herald:
            card = await herald.get_card(ASK["id"])
            sealed = await herald._keys.seal_card({"id": ASK["id"], "kind": "message", "draft": True}, {**card.state, "round": "round-2"})
            card.view = await herald._keys.open_card({**ASK, "status": "open", "state": sealed["sealed"]})
            # The server serves round 1's signed state again, with round 1's approve.
            routes.update({f"GET /api/v1/cards/{ASK['id']}/items": {"items": [old]}, f"POST /api/v1/wakes/{ASK['id']}/lease": {"items": []}})
            routes["GET /api/v1/cards/"] = routes.pop("GET /api/v1/cards/")
            with self.assertRaisesRegex(HeraldError, "Request answered"):
                await card.wait()

    async def test_each_request_opens_a_new_round_that_state_writes_keep(self):
        routes = {"GET /api/v1/keys": DIRECTORY, "POST /api/v1/cards": CREATED, "PUT /api/v1/cards/": {"stateRev": 2, "rev": 2}}
        async with client(routes, []) as herald:
            card = await herald.ask_card(title="Ship?", actions=["Yes"])
            first = card.state["round"]
            await card.set({"title": "Shipped"})
            self.assertEqual(card.state["round"], first)
            self.assertNotEqual((await herald.ask_card(title="Again?", actions=["Yes"])).state["round"], first)

    def test_sync_wrapper(self):
        with client({"GET /api/v1/keys": DIRECTORY, "GET /api/v1/cards/": ASK}, [], SyncHerald) as herald:
            card = herald.get_card(ASK["id"])
            self.assertEqual(card.state["title"], "Deploy v2?")
