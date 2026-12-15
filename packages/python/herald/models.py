"""Herald API records. Attributes are snake_case; the wire format stays camelCase."""
from typing import Any

from pydantic import BaseModel, ConfigDict
from pydantic.alias_generators import to_camel


class Model(BaseModel):
    # Fields added by newer servers are kept, so records round-trip unchanged.
    model_config = ConfigDict(alias_generator=to_camel, populate_by_name=True, extra="allow")

    def wire(self):
        """The record as the API sent it."""
        return self.model_dump(mode="json", by_alias=True, exclude_unset=True)


class Attachment(Model):
    """`key` is the file key of an end-to-end encrypted file."""
    id: str
    name: str
    size: int
    type: str
    key: str | None = None


class Envelope(Model):
    key: str
    iv: str
    data: str


class SecretReceiver(Model):
    """`claim_id` and `public_key` once a device claims the offer; `received` after delivery."""
    claim_id: str | None = None
    public_key: dict[str, Any] | None = None
    received: bool | None = None
    sig: str | None = None
    # The team member who claimed it, in a team workspace.
    member: str | None = None


class Integration(Model):
    id: str
    name: str
    scopes: list[str]
    created_at: str | None = None


class CreatedIntegration(Model):
    token: str
    integration: Integration


class Ping(Model):
    ok: bool
    channel: str
    version: str


class TokenAccount(Model):
    email: str
    name: str | None = None


class TokenInfo(Model):
    """The calling integration token (`GET /token`)."""
    id: str
    name: str
    scopes: list[str]
    created_at: str | None = None
    last_used_at: str | None = None
    account: TokenAccount


class Account(Model):
    """Plan and usage of the token's account; newer fields are kept as extras."""
    id: str
    email: str
    name: str | None = None
    plan: str
    unmetered: bool | None = None
    used: int
    reserved: int | None = None
    credits: int | None = None
    storage: int
    devices: int | None = None
    usage_resets_at: str | None = None


class FileDownload(Model):
    name: str
    type: str
    data: bytes
