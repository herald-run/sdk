"""Team chat cards: signed heads, per-member recipients, the shared vectors and a keyed client (the TypeScript `chat-card.test.ts` and `team-chat.test.ts`)."""
import json
import unittest
import uuid
from contextlib import contextmanager
from pathlib import Path
from types import SimpleNamespace
from unittest import mock

import httpx
from herald import Herald, e2ee
from herald.e2ee import E2eeError, b64u_decode

V = json.loads((Path(__file__).parents[2] / "sdk/fixtures/e2ee-vectors.json").read_text())
W, C = V["workspace"], V["chat"]
ACCOUNT, TEAM, ID = "ws_team", "tm_red", "11111111-2222-4333-8444-555555555555"
CARD = {"id": ID, "owner": "h:own", "team": TEAM}
PEOPLE = ("h:own", "h:ann", "h:ben", "h:boss", "a:bot", "a:far", "team")
SETS = {p: e2ee.key_set() for p in PEOPLE}


def key(p):
    return {"kid": SETS[p].kid, "box": SETS[p].box_pub}


class Directory:
    """People and agents on the roster in `TEAM` (`a:far` and `h:ben` are not); `h:boss` holds keys."""

    account = ACCOUNT

    def __init__(self, admin_read=False, on=PEOPLE):
        self.admin_read, self.on = admin_read, on

    def verifier(self, p):
        return {"kid": SETS[p].kid, "sign": SETS[p].sign_pub} if p in self.on else None

    def recipient(self, p, team):
        return key(p) if p in self.on and team == TEAM and p not in ("a:far", "h:ben") else None

    def observers(self):
        return [key("h:boss"), key("h:own")] if self.admin_read else []


def sign(by, head, as_=None):
    return e2ee.sign_chat_head(account=ACCOUNT, principal=by, signer=SETS[as_ or by], head=head)


V1 = e2ee.first_chat_head(CARD, ["h:ann", "h:ben", "a:bot", "a:far"])


def chain_of(*steps):
    chain = [sign("h:own", V1)]
    for by, members in steps:
        chain.append(sign(by, e2ee.next_chat_head(chain[-1]["head"], members)))
    return chain


def verify(chain, directory=None, **trust):
    return e2ee.verify_chat_card(directory or Directory(), CARD, chain, **trust)


def kids(keys):
    return sorted(k["kid"] for k in keys)


@contextmanager
def draws(values):
    queue = [b64u_decode(v) for v in values]
    with mock.patch.object(e2ee, "_random", lambda n: queue.pop(0)), mock.patch.object(e2ee, "_now", lambda: V["now"]):
        yield
    assert not queue, "unused draws"


class ChatVectorTests(unittest.TestCase):
    def setUp(self):
        self.ws = e2ee.verify_workspace({"chain": W["chain"], "roster": W["roster"]}, W["fingerprint"])
        agents = {c["name"]: e2ee.verify_workspace_certificate(c["certificate"], self.ws) for c in W["certificates"]}
        self.dir = e2ee.chat_directory(self.ws, agents)
        self.integration = e2ee.key_set(next(s["seed"] for s in V["keySets"] if s["name"] == "integration"))

    def test_verifies_the_chain_reproduces_the_item_and_refuses_the_negative_chains(self):
        tip, head, _ = e2ee.verify_chat_card(self.dir, C["card"], C["chain"])
        self.assertEqual([e2ee.head_hash(link["head"]) for link in C["chain"]], C["hashes"])
        self.assertEqual(tip, C["hashes"][-1])
        to = e2ee.chat_recipients(self.dir, head, [C["card"]["owner"], "a:integration"])
        self.assertEqual([k["kid"] for k in to], C["expectedRecipients"])
        self.assertEqual(C["recipients"], C["expectedRecipients"])
        ana_member = self.ws.members["user-ana"]
        signer = SimpleNamespace(kid=ana_member["kid"], sign_priv=e2ee.keyring_keys(W["keyrings"]["ana"]).identity.sign_priv)
        with draws(C["random"]):
            item = e2ee.seal(payload={"text": "hello"}, ctx=C["item"]["ctx"], signer=signer, to=to)
        self.assertEqual(item, C["item"])
        opened = e2ee.open(C["item"], recipients=[self.integration], signers=lambda kid: ana_member["identity"] if kid == ana_member["kid"] else None, expect={"t": "chatitem", "account": W["workspace"], "head": tip, "team": "team-ops"})
        self.assertEqual(opened["text"], "hello")
        for n in C["negative"]:
            with self.assertRaises(E2eeError, msg=n["name"]):
                e2ee.verify_chat_card(self.dir, C["card"], n["chain"])


class ChatCardTests(unittest.TestCase):
    def test_seals_to_head_members_the_server_lists_and_the_team_holds_plus_observers(self):
        head = verify(chain_of()).head
        listed = ["h:own", "h:ann", "h:ben", "a:bot", "a:far", "h:boss"]
        self.assertEqual(kids(e2ee.chat_recipients(Directory(), head, listed)), kids(key(p) for p in ("h:own", "h:ann", "a:bot")))
        # The server's list only narrows; observers join once, never a team key.
        self.assertEqual(kids(e2ee.chat_recipients(Directory(True), head, ["h:own", "h:boss"])), kids([key("h:own"), key("h:boss")]))
        self.assertNotIn(SETS["team"].kid, kids(e2ee.chat_recipients(Directory(True), head, listed)))

    def test_accepts_owner_changes_and_self_removals_and_refuses_every_other_link(self):
        good = chain_of(("h:own", ["h:own", "h:ann", "a:bot"]), ("h:ann", ["h:own", "a:bot"]))
        r = verify(good)
        self.assertEqual(r.heads[r.tip], ["h:own", "a:bot"])
        bad = {
            "non-owner adds": chain_of(("h:ann", [*V1["members"], "h:boss"])),
            "removes someone else": chain_of(("h:ann", ["h:own", "h:ann", "a:bot", "a:far"])),
            "agent member removes another": chain_of(("a:bot", ["h:own", "h:ann", "h:ben", "a:bot"])),
            "owner leaves": chain_of(("h:own", ["h:ann", "h:ben", "a:bot", "a:far"])),
        }
        for name, chain in bad.items():
            with self.assertRaises(E2eeError, msg=name):
                verify(chain)
        nxt = e2ee.next_chat_head(good[0]["head"], ["h:own", "h:ann"])
        for head in ({**nxt, "owners": ["h:ann"]}, {**nxt, "team": "tm_blue"}, {**nxt, "version": 3}, {**nxt, "prev": "x" * 43}):
            with self.assertRaises(E2eeError):
                verify([good[0], sign("h:own", head)])
        # v1 by someone else, or for another card.
        with self.assertRaises(E2eeError):
            verify([sign("h:ann", V1)])
        with self.assertRaises(E2eeError):
            verify([sign("h:own", {**V1, "room": str(uuid.uuid4())})])
        with self.assertRaisesRegex(E2eeError, "signature"):
            verify([{**good[0], "sig": good[1]["sig"]}])

    def test_needs_a_voucher_for_a_stale_signer_never_an_agent_and_refuses_rollback_and_forks(self):
        chain = chain_of(("h:own", ["h:own", "h:ann", "a:bot"]))
        # The owner left the roster: v2 cannot be checked.
        away = Directory(False, ("h:ann", "a:bot"))
        with self.assertRaisesRegex(E2eeError, e2ee.UNVOUCHED):
            verify(chain, away)
        tip = verify(chain).tip
        verify(chain, away, vouched=lambda h, by: h == tip)
        verify(chain, away, pin={"version": 2, "hash": tip})
        # With v1 stale too, no head lists people before it: only the owner may vouch, not Ann's leave.
        with self.assertRaisesRegex(E2eeError, e2ee.UNVOUCHED):
            verify([*chain, sign("h:ann", e2ee.next_chat_head(chain[1]["head"], ["h:own", "a:bot"]))], away)
        with self.assertRaisesRegex(E2eeError, e2ee.UNVOUCHED):
            verify([*chain, sign("a:bot", e2ee.next_chat_head(chain[1]["head"], ["h:own", "h:ann"]))], away)
        # Items vouch only from a person on the head they name.
        heads = verify(chain).heads
        self.assertEqual([e2ee.vouches(heads, tip, "h:ann"), e2ee.vouches(heads, tip, "a:bot")], [True, False])
        self.assertTrue(e2ee.vouches(heads, "cut", "a:bot"))
        # Pins: a shorter chain or another head at the pinned version is refused.
        pins = {}
        e2ee.check_pin(pins, ID, chain, tip)
        with self.assertRaisesRegex(E2eeError, "rolled back"):
            e2ee.check_pin(pins, ID, chain[:1], "x")
        fork = chain_of(("h:own", ["h:own", "h:ben"]))
        with self.assertRaisesRegex(E2eeError, "forked"):
            e2ee.check_pin(pins, ID, fork, verify(fork).tip)

    def test_vouches_only_at_or_past_the_last_stale_link_and_only_by_people_on_the_head_before_it(self):
        # v2: Ben leaves, then leaves the workspace. v3 is forged under the owner's name, adding Boss.
        chain = chain_of(("h:ben", ["h:own", "h:ann", "a:bot", "a:far"]))
        forged = e2ee.next_chat_head(chain[1]["head"], [*chain[1]["head"]["members"], "h:boss"])
        bad = [*chain, sign("h:own", forged, "h:boss")]
        away = Directory(False, tuple(p for p in PEOPLE if p != "h:ben"))
        tip2, tip3 = e2ee.head_hash(chain[1]["head"]), e2ee.head_hash(forged)
        pin = {"version": 2, "hash": tip2}
        verify(chain, away, pin=pin)
        for trust in ({"pin": pin}, {"vouched": lambda h, by: h == tip2}, {"vouched": lambda h, by: h == tip3 and "h:boss" in by}):
            with self.assertRaisesRegex(E2eeError, e2ee.UNVOUCHED):
                verify(bad, away, **trust)
        verify(bad, away, vouched=lambda h, by: h == tip3 and "h:ann" in by)
        # Boss cannot vouch by leaving again; Ann, on v2, can; an agent never.
        def after(by):
            return sign(by, e2ee.next_chat_head(forged, [m for m in forged["members"] if m != by]))
        for by in ("h:boss", "a:bot"):
            with self.assertRaisesRegex(E2eeError, e2ee.UNVOUCHED):
                verify([*bad, after(by)], away)
        verify([*bad, after("h:ann")], away)

    def test_binds_chat_contexts_to_team_workspaces_and_their_record_kind(self):
        tip = verify(chain_of()).tip
        ctx = {"t": "chatitem", "account": ACCOUNT, "card": ID, "id": ID, "kind": "message", "head": tip, "team": TEAM, "policy": 0}
        own, ann = SETS["h:own"], SETS["h:ann"]
        sealed = e2ee.seal(payload={"text": "hi"}, ctx=ctx, signer=own, to=[key("h:ann")])

        def opener(expect, recipients=(ann,)):
            return e2ee.open(sealed, recipients=list(recipients), signers=lambda _: own.sign_pub, expect=expect)
        self.assertEqual(opener({"t": "chatitem", "account": ACCOUNT, "card": ID})["text"], "hi")
        # Read as a plain item, the chat item is refused; a team-key holder outside the chat gets no entry.
        with self.assertRaisesRegex(E2eeError, "Context mismatch"):
            opener({"t": "item", "account": ACCOUNT, "card": ID})
        with self.assertRaisesRegex(E2eeError, "No recipient entry"):
            opener({"t": "chatitem", "account": ACCOUNT}, [SETS["team"]])
        # Personal accounts have no chat types; a plain item never carries a head.
        with self.assertRaises(E2eeError):
            e2ee._check_ctx({**ctx, "account": "acct"})
        with self.assertRaisesRegex(E2eeError, "Unexpected ctx.head"):
            e2ee._check_ctx({"t": "item", "account": ACCOUNT, "card": ID, "id": ID, "kind": "message", "team": TEAM, "head": tip})
        # Up to 128 recipients.
        with self.assertRaisesRegex(E2eeError, "1 to 128"):
            e2ee.seal(payload={}, ctx=ctx, signer=own, to=[key("h:ann")] * 129)

    def test_shares_only_items_within_the_join_range_rewrapped_to_the_member(self):
        tip = verify(chain_of()).tip
        ann = SETS["h:ann"]
        ctx = {"t": "chatitem", "account": ACCOUNT, "card": ID, "id": ID, "kind": "message", "head": tip, "team": TEAM, "policy": 0}
        items = [{"seq": n, "sealed": e2ee.seal(payload={"seq": n}, ctx=ctx, signer=ann, to=[key("h:ann")])} for n in (1, 2, 3, 4)]
        grants = e2ee.share_history([ann], key("h:ben"), items, after=1, until=3)
        self.assertEqual([(g["seq"], g["wrap"]["kid"]) for g in grants], [(s, SETS["h:ben"].kid) for s in (3, 2)])
        shared = {**items[1]["sealed"], "to": [*items[1]["sealed"]["to"], grants[1]["wrap"]]}
        opened = e2ee.open(shared, recipients=[SETS["h:ben"]], signers=lambda _: ann.sign_pub, expect={"t": "chatitem", "account": ACCOUNT})
        self.assertEqual(opened["seq"], 2)
        with self.assertRaisesRegex(E2eeError, "Nothing to share"):
            e2ee.share_history([ann], key("h:ben"), items, after=3, until=3)

    def test_accepts_only_a_policy_the_current_chain_head_signed_never_below_the_floor(self):
        head = e2ee.workspace_identity()
        chain = SimpleNamespace(workspace=ACCOUNT, root=head.sign_pub, head={"n": 2, "link": "L" * 43, "identity": head.sign_pub})
        on = e2ee.sign_chat_policy(chain, head, version=3, admin_read=True)
        self.assertTrue(e2ee.verify_chat_policy(chain, on)["adminRead"])
        # Unsigned, altered or signed by an older head reads as off; below the floor is refused.
        later = SimpleNamespace(**{**vars(chain), "head": {**chain.head, "n": 3}})
        self.assertIsNone(e2ee.verify_chat_policy(chain, {"policy": dict(on["policy"]), "sig": ""}))
        self.assertIsNone(e2ee.verify_chat_policy(chain, {**on, "policy": {**on["policy"], "version": 4}}))
        self.assertIsNone(e2ee.verify_chat_policy(later, on))
        self.assertIsNone(e2ee.verify_chat_policy(chain, None))
        with self.assertRaisesRegex(E2eeError, "rolled back"):
            e2ee.verify_chat_policy(chain, on, 4)

    def test_opens_a_chat_item_with_up_to_3_shared_history_wraps_past_the_seal_cap(self):
        tip = verify(chain_of()).tip
        ctx = {"t": "chatitem", "account": ACCOUNT, "card": ID, "id": ID, "kind": "message", "head": tip, "team": TEAM, "policy": 0}
        own, ann = SETS["h:own"], SETS["h:ann"]
        sealed = e2ee.seal(payload={"n": 1}, ctx=ctx, signer=own, to=[*[key("h:own")] * 127, key("h:ann")])

        def opener(n):
            env = {**sealed, "to": [*sealed["to"], *sealed["to"][:n]]}
            return e2ee.open(env, recipients=[ann], signers=lambda _: own.sign_pub, expect={"t": "chatitem", "account": ACCOUNT})
        self.assertEqual(opener(3)["n"], 1)
        with self.assertRaisesRegex(E2eeError, "Too many recipients"):
            opener(4)


class Server:
    """A fake server holding one chat card, its items and the chat policy."""

    def __init__(self, directory, policy=None):
        self.directory, self.policy, self.card, self.seen, self.stale, self.items = directory, policy, None, [], 0, []

    def __call__(self, request):
        route, body = f"{request.method} {request.url.path}", json.loads(request.content) if request.content else None
        self.seen.append((route, body))
        if route == "GET /api/v1/keys":
            return httpx.Response(200, json=self.directory)
        if route == "GET /api/v1/chats/policy":
            return httpx.Response(200, json={"policy": self.policy})
        if route == "POST /api/v1/cards":
            at = "2030-01-01T00:00:00.000Z"
            self.card = {"id": body["id"], "kind": "chat", "owner": "a:integration", "team": body["team"], "members": body["head"]["head"]["members"][1:], "state": body["sealed"], "chain": [body["head"]], "joined": 0, "notify": True, "stateRev": 1, "itemsSeq": 0, "lastSeq": 0, "alert": 0, "read": 0, "archived": False, "muted": False, "rev": 1, "createdAt": at, "lastAt": at}
            return httpx.Response(201, json=self.card)
        if route.startswith("GET") and route.endswith("/items"):
            return httpx.Response(200, json={"items": self.items})
        if route.startswith("GET /api/v1/cards/"):
            return httpx.Response(200, json=self.card)
        if route.endswith("/items"):
            if self.stale > 0:
                self.stale -= 1
                return httpx.Response(409, json={"error": "Stale.", "code": "CHAT_STALE"})
            return httpx.Response(201, json={"seq": 1, "at": "2030-01-01T00:00:00.000Z"})
        if route.endswith("/members"):
            members = [m for m in body["head"]["head"]["members"] if m != self.card["owner"]]
            self.card = {**self.card, "members": members, "chain": [*self.card["chain"], body["head"]], "state": body["state"]}
            return httpx.Response(200, json=self.card)
        if route.endswith("/members/me"):
            return httpx.Response(204)
        return httpx.Response(404, json={"error": "Not found."})

    def bodies(self, suffix):
        return [b for r, b in self.seen if r.endswith(suffix)]


class TeamChatClientTests(unittest.IsolatedAsyncioTestCase):
    def setUp(self):
        seed = next(s["seed"] for s in V["keySets"] if s["name"] == "integration")
        self.integration = e2ee.key_set(seed)
        self.destination = e2ee.key_set(next(s["seed"] for s in V["keySets"] if s["name"] == "destination"))
        self.token = e2ee.format_token("hdr_ws-test", seed, W["fingerprint"])
        self.directory = {"account": None, "certificates": [{**c["certificate"], "integrationId": c["name"]} for c in W["certificates"]], "workspace": {"chain": W["chain"], "roster": W["roster"]}}
        self.ws = e2ee.verify_workspace(self.directory["workspace"], W["fingerprint"])
        self.ana = e2ee.keyring_keys(W["keyrings"]["ana"])
        self.ana_inbox = self.ws.members["user-ana"]["inboxKid"]

    def herald(self, server):
        return Herald(api_key=self.token, url="https://herald.test", transport=httpx.MockTransport(server))

    async def test_creates_a_team_chat_with_head_v1_and_seals_state_and_messages_to_its_members_only(self):
        s = Server(self.directory)
        chat = self.herald(s).chat("room", title="Ops", members=["h:user-ana", "h:user-ben", "a:destination"])
        self.assertEqual((await chat.send("hello"))["seq"], 1)
        create = s.bodies("/api/v1/cards")[0]
        head, by = create["head"]["head"], create["head"]["by"]
        self.assertEqual([by, head["version"], head["prev"], head["owners"], head["team"]], ["a:integration", 1, "", ["a:integration"], "team-ops"])
        self.assertEqual(head["members"], ["a:integration", "h:user-ana", "h:user-ben", "a:destination"])
        # Ben is not in the chat's team: he gets no wrap, and nothing goes to a team key.
        want = [self.integration.kid, self.ana_inbox, self.destination.kid]
        tip = e2ee.head_hash(head)
        self.assertEqual({k: create["sealed"]["ctx"][k] for k in ("t", "head", "team")}, {"t": "chatcard", "head": tip, "team": "team-ops"})
        self.assertEqual([t["kid"] for t in create["sealed"]["to"]], want)
        item = s.bodies("/items")[0]["sealed"]
        self.assertEqual({k: item["ctx"][k] for k in ("t", "head", "policy", "kind")}, {"t": "chatitem", "head": tip, "policy": 0, "kind": "message"})
        self.assertEqual([t["kid"] for t in item["to"]], want)
        self.assertNotIn(W["teams"]["ops"][1], [t["kid"] for t in item["to"]])

    async def test_adds_key_holders_under_a_verified_policy_signs_member_changes_and_reseals_once_when_stale(self):
        policy = e2ee.sign_chat_policy(self.ws, e2ee.workspace_identity(W["seeds"]["identity1"]), version=2, admin_read=True)
        s = Server(self.directory, policy)
        chat = self.herald(s).chat("room", title="Ops", members=["a:destination"])
        await chat.send("hi")
        first = s.bodies("/items")[0]["sealed"]
        self.assertEqual([t["kid"] for t in first["to"]], [self.integration.kid, self.destination.kid, self.ana_inbox])
        self.assertEqual(first["ctx"]["policy"], 2)
        # Removing the destination: head v2 by the owner and the state resealed under it, without it.
        await chat.remove("a:destination")
        change = s.bodies("/members")[0]
        self.assertEqual({k: change["head"]["head"][k] for k in ("version", "members")}, {"version": 2, "members": ["a:integration"]})
        tip = e2ee.head_hash(change["head"]["head"])
        self.assertEqual((change["state"]["ctx"]["t"], change["state"]["ctx"]["head"]), ("chatcard", tip))
        self.assertEqual([t["kid"] for t in change["state"]["to"]], [self.integration.kid, self.ana_inbox])
        # A stale write rereads the card and keys, then reseals once.
        s.stale = 1
        await chat.send("again")
        items = s.bodies("/items")
        self.assertEqual(len(items), 3)
        self.assertEqual([t["kid"] for t in items[2]["sealed"]["to"]], [self.integration.kid, self.ana_inbox])
        self.assertEqual(items[2]["sealed"]["ctx"]["head"], tip)

    async def test_leaves_a_team_chat_with_a_signed_self_removal(self):
        s = Server(self.directory)
        s.card = self.foreign_card([], ["a:integration"])
        chat = self.herald(s).chat(s.card["id"])
        await chat.leave()
        left = s.bodies("/members/me")[0]["head"]
        self.assertEqual((left["by"], left["head"]["version"], left["head"]["members"]), ("a:integration", 2, ["h:user-ana"]))
        self.assertEqual(left["from"], self.integration.kid)

    def foreign_card(self, steps, members, card_id=None):
        """Ana's chat with this connection on it: `steps` are the members of her heads after v1; returns its record."""
        card_id = card_id or str(uuid.uuid4())
        card = {"id": card_id, "owner": "h:user-ana", "team": "team-ops"}
        ana = self.ws.members["user-ana"]
        signer = SimpleNamespace(kid=ana["kid"], sign_priv=self.ana.identity.sign_priv)
        head = e2ee.first_chat_head(card, ["a:integration"])
        chain = [e2ee.sign_chat_head(account=W["workspace"], principal="h:user-ana", signer=signer, head=head)]
        for listed in steps:
            head = e2ee.next_chat_head(head, listed)
            chain.append(e2ee.sign_chat_head(account=W["workspace"], principal="h:user-ana", signer=signer, head=head))
        first = chain[0]["head"]
        ctx = {"t": "chatcard", "account": W["workspace"], "id": card_id, "head": e2ee.head_hash(first), "team": "team-ops", "policy": 0}
        state = e2ee.seal(payload={"title": "Ana", "data": {}}, ctx=ctx, signer=signer, to=[{"kid": self.integration.kid, "box": self.integration.box_pub}])
        at = "2030-01-01T00:00:00.000Z"
        record = {**card, "kind": "chat", "members": members, "state": state, "chain": chain, "notify": True, "stateRev": 1, "itemsSeq": 0, "lastSeq": 0, "alert": 0, "read": 0, "rev": 1, "archived": False, "muted": False, "createdAt": at, "lastAt": at}
        return record

    async def test_refuses_to_send_once_removed_or_when_the_server_lists_more_than_the_head(self):
        s = Server(self.directory)
        record = self.foreign_card([], ["a:integration"])
        card_id = record["id"]
        s.card = {**record, "members": ["a:integration", "h:user-ben"]}
        with self.assertRaisesRegex(E2eeError, "head does not"):
            await self.herald(s).chat(card_id).send("x")
        s.card = record
        client = self.herald(s)
        self.assertEqual((await client.get_card(card_id)).view["state"]["title"], "Ana")
        self.assertEqual((await client.chat(card_id).send("in"))["seq"], 1)
        s.card = self.foreign_card([["h:user-ana"]], [], card_id)
        with self.assertRaisesRegex(E2eeError, "not a member"):
            await self.herald(s).chat(card_id).send("out")

    async def test_never_seals_into_a_team_card_whose_state_does_not_verify_as_a_chat_served_as_another_kind(self):
        s = Server(self.directory)
        s.card = {**self.foreign_card([], ["a:integration"]), "kind": "agent"}
        card = await self.herald(s).get_card(s.card["id"])
        self.assertTrue(card.view.get("unverified"))
        for write in (lambda: card.append(message="x"), lambda: card.live({"n": 1})):
            with self.assertRaisesRegex(E2eeError, "not verified"):
                await write()
        self.assertEqual([r for r, _ in s.seen if r.startswith("POST /api/v1/cards/")], [])

    async def test_refetches_a_newer_policy_an_item_names_but_only_a_verified_policy_raises_the_floor(self):
        policy = e2ee.sign_chat_policy(self.ws, e2ee.workspace_identity(W["seeds"]["identity1"]), version=2, admin_read=False)
        s = Server(self.directory, policy)
        s.card = self.foreign_card([], ["a:integration"])
        ana = self.ws.members["user-ana"]
        signer = SimpleNamespace(kid=ana["kid"], sign_priv=self.ana.identity.sign_priv)
        item_id, head = str(uuid.uuid4()), e2ee.head_hash(s.card["chain"][0]["head"])
        ctx = {"t": "chatitem", "account": W["workspace"], "card": s.card["id"], "id": item_id, "kind": "message", "head": head, "team": "team-ops", "policy": 99}
        sealed = e2ee.seal(payload={"text": "hi"}, ctx=ctx, signer=signer, to=[{"kid": self.integration.kid, "box": self.integration.box_pub}])
        s.items = [{"card": s.card["id"], "seq": 1, "id": item_id, "kind": "message", "sender": "h:user-ana", "at": "t", "sealed": sealed}]
        card = await self.herald(s).get_card(s.card["id"])
        self.assertEqual((await card.items())[0]["payload"], {"text": "hi"})
        await card.append(message="x")
        self.assertEqual([b for b in s.bodies("/items") if b][0]["sealed"]["ctx"]["policy"], 2)


if __name__ == "__main__":
    unittest.main()
