import asyncio
import os
import re
from urllib.parse import quote, urlencode, urlparse

import httpx
from pydantic import BaseModel
from websockets.asyncio.client import connect

from ._version import __version__
from . import e2ee
from .http import HeraldError, chunks, idle_body, parse_retry_after, raise_error, read_json, retry_delay
from .cards import Card, message_draft, request_draft
from .chat import Agents, Chat
from .keyed import KeyedSession
from .live import LiveSocket
from .models import Account, Attachment, CreatedIntegration, Envelope, FileDownload, Integration, Ping, SecretReceiver, TokenInfo

RETRIES = 2
UNKEYED = "This token has no end-to-end key. Create a new token in Herald (Settings → Connections) or run herald login."
# Seconds between HTTP checks while the live socket is down, and while it is up.
POLL = 30
LIVE_POLL = 300
UUID = re.compile(r"[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}", re.I)


class OriginConnection(connect):
    # Some supported websockets versions resend additional_headers on redirect.
    # Herald event streams must stay on the configured origin on every version.
    def process_redirect(self, error):
        return error


def path(value):
    return quote(value, safe="")


def wire(value):
    """Request JSON: models nested anywhere become their camelCase records."""
    if isinstance(value, BaseModel):
        return value.wire()
    if isinstance(value, dict):
        return {key: wire(item) for key, item in value.items()}
    if isinstance(value, (list, tuple)):
        return [wire(item) for item in value]
    return value


class Herald:
    def __init__(self, api_key=None, url=None, *, max_retry_after=60, transport=None, user_agent=None, workspace=None, pin=None, on_pin=None, agent=None):
        self.url = (url or os.getenv("HERALD_URL", "https://app.herald.run")).rstrip("/")
        origin = urlparse(self.url)
        if origin.scheme != "https" and not (origin.scheme == "http" and origin.hostname in ("localhost", "127.0.0.1")):
            raise ValueError("Use HTTPS for Herald.")
        if origin.username or origin.password or origin.query or origin.fragment or origin.path not in ("", "/"):
            raise ValueError("Use a server URL without credentials, path, query or fragment.")
        token = (api_key or os.getenv("HERALD_API_KEY") or os.getenv("HERALD_TOKEN", "")).strip()
        # Connection tokens are `hdr_<auth>.<seed>.<fingerprint>`; only `hdr_<auth>` is sent.
        # Human session tokens carry no key and reach only account, key and connection routes.
        keyed = token.startswith("hdr_") or re.search(r"\.[\w-]{43}\.[\w-]{22}$", token, re.ASCII)
        parsed = e2ee.parse_token(token) if keyed else {"auth": token}
        if keyed and "seed" not in parsed:
            raise e2ee.E2eeError(UNKEYED)
        self.key = parsed["auth"]
        # `pin`: the newest workspace chain head and roster verified in earlier runs; defaults to `HERALD_PIN` (JSON).
        if pin is None and os.getenv("HERALD_PIN") and "seed" in parsed:
            pin = e2ee.parse_workspace_pin(os.getenv("HERALD_PIN"))
        self._keyed = KeyedSession(parsed["seed"], parsed["fingerprint"], lambda: self.request("/keys"), pin, on_pin, lambda: self.request("/chats/policy")) if "seed" in parsed else None
        # Longest server Retry-After, in seconds, that a request waits out before failing.
        self.max_retry_after = max_retry_after
        # `transport` replaces the network, e.g. with `httpx.MockTransport` in tests.
        self.user_agent = user_agent or "herald-python/" + __version__
        # `workspace` picks a team workspace for human session tokens (`Herald-Workspace`).
        self.workspace_id = workspace
        self._headers = {"Authorization": "Bearer " + self.key, "X-Herald-Client": "sdk/" + __version__, **({"Herald-Workspace": workspace} if workspace else {})}
        self.http = httpx.AsyncClient(timeout=15, follow_redirects=False, headers={**self._headers, "User-Agent": self.user_agent}, transport=transport)
        # Cards and items this client creates carry `agent` as their `sub`, which people's items wake.
        self.agent = agent or os.getenv("HERALD_AGENT") or None
        # One socket shared by every wait and event loop on this client.
        self.live = LiveSocket(self.socket)
        self._agents = None

    async def __aenter__(self):
        return self

    async def __aexit__(self, *_):
        await self.close()

    async def close(self):
        await self.http.aclose()

    async def request(self, path, body=None, *, method=None, idempotency_key=None, retry=True):
        """Calls `/api/v1` + `path`. Reads and keyed writes retry network errors and 5xx; any request
        retries a rate limit that sends Retry-After, since the server rejected it unprocessed."""
        response = await self._fetch("/api/v1" + path, body, method=method, idempotency_key=idempotency_key, retry=retry)
        return read_json(response, parse_retry_after(response.headers.get("Retry-After")))

    async def _fetch(self, path, body=None, *, method=None, idempotency_key=None, retry=True, stream=False):
        safe = body is None or bool(idempotency_key)
        retries = RETRIES if retry else 0
        headers = {"Idempotency-Key": idempotency_key} if idempotency_key else {}
        attempt = 0
        while True:
            try:
                request = self.http.build_request(method or ("GET" if body is None else "POST"), self.url + path, json=wire(body), headers=headers)
                response = await self.http.send(request, stream=stream)
            except httpx.TransportError:
                if attempt >= retries or not safe:
                    raise
                await asyncio.sleep(retry_delay(attempt))
                attempt += 1
                continue
            if 300 <= response.status_code < 400:
                await response.aclose()
                raise HeraldError("Herald does not accept API redirects.", response.status_code)
            retry_after = parse_retry_after(response.headers.get("Retry-After"))
            status = response.status_code
            again = (safe or retry_after is not None) if status == 429 else (status >= 500 and safe)
            if again and attempt < retries and (retry_after or 0) <= self.max_retry_after:
                await response.aclose()
                await asyncio.sleep(retry_delay(attempt) if retry_after is None else retry_after)
                attempt += 1
                continue
            return response

    async def ping(self):
        """Public liveness check; needs no token."""
        return Ping.model_validate(read_json(await self._fetch("/api/ping")))

    async def token(self):
        """The calling token's name, scopes and account."""
        return TokenInfo.model_validate(await self.request("/token"))

    async def revoke_token(self):
        """Revokes the calling token; later requests with it fail with 401."""
        await self.request("/token", method="DELETE")

    async def account(self):
        """Plan, usage and limits of the token's account."""
        return Account.model_validate(await self.request("/account"))

    @property
    def fingerprint(self):
        """The account safety code the token is pinned to."""
        return self._keyed and self._keyed.fingerprint

    @property
    def _keys(self):
        """Content is end-to-end encrypted, so content calls need a connection token's key."""
        if not self._keyed:
            raise e2ee.E2eeError(UNKEYED)
        return self._keyed

    async def _sealed(self, post):
        """Posts a sealed body; a team key rotated meanwhile (409 E2EE_STALE_KEY) reloads keys and reseals once."""
        try:
            return await post()
        except HeraldError as error:
            if error.status != 409 or error.code != "E2EE_STALE_KEY":
                raise
            await self._keys.state("force")
            return await post()

    async def workspace(self):
        """The verified team workspace of this connection, or None for a personal account."""
        return await self._keys.workspace()

    async def send(self, **message):
        """Sends a `message` card: `title`, and optionally `body`, `files`, `media`, `tags`, `size`, `as_`,
        `notify`, `team` or `secret` (a secret offer). `as_` may be an agent key registered here."""
        return await self._create(message_draft(**await self._sender(message)))

    async def ask_card(self, **request):
        """Creates a request (a message card that asks) without waiting; `await card.wait()` waits for its answer.
        Use one of `fields`, `questions`, `schema` or `choices` (with `multiple`), and/or `actions`."""
        return await self._create(request_draft(**await self._sender(request)))

    async def ask(self, title=None, *, timeout=3600, **request):
        """Asks the person and waits for the answer: `{"action", "values", "item"}`. Text actions answer with
        their label as `action`. A decline, withdrawal or expiry raises 410, `timeout` seconds 408."""
        card = await self.ask_card(**({"title": title} if title else {}), **request)
        answer = await card.wait(timeout=timeout)
        label = next((a["label"] for a in card.state.get("actions", []) if a["id"] == answer.get("action")), None)
        if label is not None and label in request.get("actions", []):
            answer["action"] = label
        return answer

    async def _create(self, draft):
        sub = draft.get("as", {}).get("key")
        return await self._sealed(lambda: Card.create(self, {**draft, **({"sub": sub} if sub else {})}))

    async def _sender(self, given):
        """File keys added, and an agent key in `as` resolved to its name (loading its card if needed)."""
        given = {("as" if k == "as_" else k): v for k, v in given.items()}
        if given.get("files"):
            given["files"] = self._keys.file_keys(given["files"])
        if isinstance(given.get("as"), str):
            given["as"] = {"key": given["as"], "name": await self.agents.resolve_name(given["as"])}
        return given

    async def card(self, key, **init):
        """Creates or updates this connection's card with `key`; its state is replaced. `init` is the
        card's `kind` (and optional `sub`, `members`, `deadline`, ...) and its state."""
        return await self._sealed(lambda: Card.create(self, init, key))

    async def create_card(self, **init):
        """Creates a card without a key."""
        return await self._sealed(lambda: Card.create(self, init))

    async def get_card(self, card_id):
        """Loads a card by ID, opened."""
        record = await self.request("/cards/" + path(card_id))
        return Card(self, await self._keys.open_card(record))

    async def cards(self, *, after=None, tombstones=None):
        """One page of the change feed: cards this connection is a member of, opened (tombstones are `{"id", "deleted"}`)."""
        search = urlencode({k: v for k, v in {"after": after, "tombstones": tombstones}.items() if v is not None})
        page = await self.request("/cards" + ("?" + search if search else ""))
        return [p if "deleted" in p else await self._keys.open_card(p) for p in page]

    async def wakes(self):
        """Cards with items this connection has not acknowledged."""
        return await self.request("/wakes")

    async def set_hook(self, url):
        """Sets (or with None removes) this connection's signed webhook for wakes; the secret is returned once."""
        return await self.request("/connections/me/hook", {"url": url}, method="PUT")

    def card_id(self, key):
        """The ID of this connection's card with `key`."""
        return self._keys.card_key(key)["id"]

    def chat(self, target, **init):
        """A chat on a card: a card ID, a `Card`, or a key of this connection's (an agent card is
        `agent:<key>`). With a `title` the keyed card is created as a `chat` card, or updated."""
        async def open():
            if isinstance(target, Card):
                return target
            if UUID.fullmatch(target):
                return await self.get_card(target)
            if init.get("title"):
                return await self.card(target, **{"data": {}, **init, "kind": "chat"})
            return await self.get_card(self.card_id(target))

        async def sender(as_):
            return {"key": as_, "name": await self.agents.resolve_name(as_)} if isinstance(as_, str) else as_

        return Chat(open, sender)

    @property
    def agents(self):
        """The agents this connection keeps, each an `agent` card shown to its owner."""
        if self._agents is None:
            self._agents = Agents(self)
        return self._agents

    async def download(self, file):
        """An attachment's name and decrypted bytes, from its ID or attachment; the key comes from
        an upload or an opened message."""
        given = {} if isinstance(file, str) else {k: v for k, v in wire(file).items() if v is not None}
        file_id = file if isinstance(file, str) else given["id"]
        known = {**self._keys.files.get(file_id, {}), **given}
        key = known.get("key")
        if not key:
            raise e2ee.E2eeError("Download a file through an attachment of an opened record.")
        response = await self._fetch("/api/v1/files/" + path(file_id), stream=True)
        try:
            if response.is_error:
                await response.aread()
                raise_error(response, "File download failed.")
            data = await response.aread()
        finally:
            await response.aclose()
        return FileDownload(name=known["name"], type=known["type"], data=b"".join(e2ee.open_file(key, data)))

    async def collect_secrets(self, card_id):
        """Consumes the encrypted envelopes of an answered request's secret fields."""
        envelopes = await self.request(f"/cards/{path(card_id)}/secrets", {})
        # End-to-end envelopes (sealed to a keyed client) stay dicts.
        return {field: envelope if "ct" in envelope else Envelope.model_validate(envelope) for field, envelope in envelopes.items()}

    async def reveal_secrets(self, card_id):
        """`collect_secrets`, decrypted with this client's key: text for secret fields, attachments for
        secret file fields. `download` those within 15 minutes of the answer; then they are deleted."""
        keys, values = self._keys, {}
        for field, envelope in (await self.collect_secrets(card_id)).items():
            if not isinstance(envelope, dict):
                raise e2ee.E2eeError("This secret is not end-to-end encrypted.")
            values[field] = await keys.open_secret(card_id, field, envelope, lambda: self.request("/cards/" + path(card_id)))
        return values

    async def secret_receiver(self, card_id):
        """For a `kind="secret"` offer: the receiver's claim and public key once a device claims it.
        Only a key the account identity signed is accepted."""
        keys = self._keys
        receiver = await self.request(f"/cards/{path(card_id)}/secret-receiver")
        return SecretReceiver.model_validate(await keys.check_receiver(card_id, receiver, lambda: self.request("/cards/" + path(card_id))))

    async def deliver_secret(self, card_id, *, claim_id, envelope):
        """Deposits the value sealed to the claimed receiver's key; repeating the same deposit is safe."""
        await self.request(f"/cards/{path(card_id)}/secret-delivery", {"claimId": claim_id, "envelope": envelope})

    async def integrations(self):
        """Human sessions only: the account's connections."""
        return [Integration.model_validate(i) for i in await self.request("/integrations")]

    async def create_integration(self, *, name, scopes, certificate):
        """Human sessions only; the token is returned once. Not retried, so it never creates two.
        `certificate` certifies the connection's end-to-end key."""
        body = {"name": name, "scopes": scopes, "certificate": certificate}
        return CreatedIntegration.model_validate(await self.request("/integrations", body))

    async def keys(self):
        """The account statement and integration certificates; a connection token returns them verified."""
        return (await self._keyed.state())["directory"] if self._keyed else await self.request("/keys")

    async def device_certificate(self, user_code):
        """Human sessions only: the certificate an owner approved for a device login, once."""
        return await self.request("/keys/device-code/" + path(user_code))

    async def delete_integration(self, integration_id):
        """Human sessions only: revokes the token and removes the connection's destinations."""
        await self.request("/integrations/" + path(integration_id), method="DELETE")

    def socket(self):
        return OriginConnection(self.url.replace("http", "ws", 1) + "/api/v1/stream", additional_headers=self._headers, user_agent_header=self.user_agent, open_timeout=15)

    def _poll(self):
        return LIVE_POLL if self.live.connected else POLL

    async def upload(self, name, data, content_type="application/octet-stream", *, size=None, idle_timeout=60):
        """Encrypts (in memory), reserves and uploads bytes or an async iterable of bytes; aborts
        after `idle_timeout` seconds without progress. The server sees only the sealed size, so
        `size` is unused."""
        keys = self._keys
        plain = bytes(data) if isinstance(data, (bytes, bytearray)) else b"".join([bytes(c) async for c in idle_body(data, idle_timeout)])
        key, size = e2ee.file_key(), len(plain)
        sealed = b"".join(e2ee.seal_file(key, plain))
        reserve = {"name": "encrypted", "type": "application/octet-stream", "size": len(sealed)}
        file = Attachment.model_validate(await self.request("/files", reserve))
        response = await self.http.put(self.url + "/api/v1/files/" + path(file.id), content=idle_body(chunks(sealed), idle_timeout), headers={"Content-Length": str(len(sealed))}, timeout=idle_timeout)
        if not response.is_success:
            raise_error(response, "File upload failed.")
        keys.files[file.id] = {"id": file.id, "name": name, "type": content_type, "size": size, "key": key}
        return Attachment(id=file.id, name=name, size=size, type=content_type, key=key)
