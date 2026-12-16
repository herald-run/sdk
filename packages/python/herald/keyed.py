"""End-to-end encryption for keyed tokens: seals what the client sends and opens what it reads."""
import json
import re
import time
import uuid
from datetime import date

from . import e2ee
from .e2ee import E2eeError
from .http import HeraldError

NO_ENTRY = "No recipient entry for these keys."
# An item named a head the served chain lacks: the chain may have been cut back.
CHAT_CUT = "The chat names a head its chain lacks."
FIELD_TYPES = ("text", "textarea", "number", "select", "multiselect", "boolean", "date", "secret", "file", "annotations")
FIELD_KEYS = ("id", "label", "type", "default", "nullable", "uniqueItems", "integer", "minimum", "maximum", "exclusiveMinimum", "exclusiveMaximum", "minLength", "maxLength", "minItems", "maxItems", "required", "attachmentId", "secret", "help", "placeholder", "options", "header", "other")
FIELD_ID = re.compile(r"[a-zA-Z][a-zA-Z0-9_-]{0,63}")
FILE_KEY = re.compile(r"[A-Za-z0-9_-]{43}")


def _invalid(message):
    raise HeraldError(message, 400)


def _uuid(value):
    try:
        return isinstance(value, str) and str(uuid.UUID(value)) == value.lower()
    except ValueError:
        return False


def _number(value):
    return isinstance(value, (int, float)) and not isinstance(value, bool)


# What JavaScript's trim() removes; Python's strip() differs (keeps U+FEFF, drops \x1c-\x1f and U+0085).
JS_SPACE = "".join(map(chr, (*range(9, 14), 32, 0xA0, 0x1680, *range(0x2000, 0x200B), 0x2028, 0x2029, 0x202F, 0x205F, 0x3000, 0xFEFF)))


def _trim(value):
    return value.strip(JS_SPACE)


def _fits(value, most):
    # Lengths are code points, as zod 4.6 counts them, not JavaScript's UTF-16 units.
    return isinstance(value, str) and len(value) <= most


def check_fields(fields):
    """Form fields with defaults filled, as the TypeScript SDK's `fieldsSchema` reads them."""
    if not isinstance(fields, list) or len(fields) > 30:
        _invalid("Use at most 30 fields.")
    out = []
    for field in fields:
        if not isinstance(field, dict) or not FIELD_ID.fullmatch(str(field.get("id"))) or field.get("type") not in FIELD_TYPES:
            _invalid("Fields need an id and a known type.")
        if not isinstance(field.get("label"), str) or not 0 < len(field["label"]) <= 120:
            _invalid("Field labels hold 1 to 120 characters.")
        if not _fits(field.get("help", ""), 300) or not _fits(field.get("placeholder", ""), 120):
            _invalid("Help holds up to 300 characters and placeholders 120.")
        options = field.get("options") or []
        if not isinstance(options, list) or len(options) > 50 or not all(
            isinstance(o, dict) and _fits(o.get("value"), 100) and _fits(o.get("label"), 120) and _fits(o.get("description", ""), 300) and _fits(o.get("preview", ""), 4000)
            for o in options
        ):
            _invalid("Use up to 50 options with a value and label; descriptions hold up to 300 characters and previews 4,000.")
        if not isinstance(field.get("other", False), bool):
            _invalid("Other is true or false.")
        if field["type"] in ("select", "multiselect") and not field.get("options"):
            _invalid(f"{field['label']} needs choices.")
        if field.get("secret") and (field["type"] != "file" or "default" in field):
            _invalid("Only file fields without defaults can be secret.")
        if field.get("other") and field["type"] not in ("select", "multiselect"):
            _invalid("Only choice fields can offer Other.")
        if "header" in field and not (isinstance(field["header"], str) and 0 < len(field["header"]) <= 24):
            _invalid("Field headers hold 1 to 24 characters.")
        if (field["type"] == "annotations") != bool(field.get("attachmentId")) or (field["type"] == "annotations" and ("default" in field or not _uuid(field["attachmentId"]))):
            _invalid("Only annotations fields name a PDF, and must; they have no defaults.")
        out.append({"required": False, **{k: v for k, v in field.items() if k in FIELD_KEYS and v is not None}})
    if len({f["id"] for f in out}) != len(out):
        _invalid("Field IDs must be unique.")
    return out


def json_schema_fields(schema):
    """Form fields for a flat JSON Schema object (such as a Pydantic model's), like the TypeScript SDK."""
    if not isinstance(schema, dict) or schema.get("type") != "object" or schema.get("additionalProperties", False) is not False:
        _invalid("The form schema must be an object without additional properties.")
    props, required, defs = schema.get("properties") or {}, schema.get("required") or [], schema.get("$defs") or {}
    if any(k not in props for k in required):
        _invalid("Required fields must exist in properties.")

    def resolve(s):
        ref = s.get("$ref") if isinstance(s, dict) else None
        if ref is None:
            return s
        name = ref.removeprefix("#/$defs/")
        if name not in defs:
            _invalid("Only local $defs references are supported.")
        base = {k: v for k, v in defs[name].items() if k not in ("title", "description")}
        return {**base, **{k: v for k, v in s.items() if k != "$ref"}}

    fields = []
    for key, value in props.items():
        s, nullable = resolve(value), False
        if "anyOf" in s:
            variants = [resolve(v) for v in s["anyOf"]]
            scalar = [v for v in variants if v.get("type") != "null"]
            if len(variants) != 2 or len(scalar) != 1:
                _invalid("Only nullable scalar anyOf is supported.")
            s, nullable = {**{k: v for k, v in s.items() if k != "anyOf"}, **scalar[0]}, True
        kind, items, options = s.get("type"), resolve(s.get("items") or {}), None
        if isinstance(kind, list):
            if len(kind) != 2 or "null" not in kind:
                _invalid("Only nullable type unions are supported.")
            kind, nullable = next(t for t in kind if t != "null"), True
        if kind == "string" and "enum" in s:
            field_type, options = "select", s["enum"]
        elif kind == "string":
            field_type = {None: "text", "date": "date"}.get(s.get("format")) or _invalid("Unsupported string format.")
        elif kind in ("boolean", "number", "integer"):
            field_type = "boolean" if kind == "boolean" else "number"
        elif kind == "array" and s.get("x-herald-type") in ("file", "secret-file") and items.get("format") == "uuid":
            field_type = "file"
        elif kind == "array" and items.get("type") == "string" and isinstance(items.get("enum"), list):
            field_type, options = "multiselect", items["enum"]
        else:
            _invalid("Nested objects and this property type are not supported.")
        custom = s.get("x-herald-type")
        if custom in ("textarea", "secret") and field_type == "text":
            field_type = custom
        elif custom is not None and not (custom in ("file", "secret-file") and field_type == "file"):
            _invalid("Invalid x-herald-type.")
        names = {"title": "label", "description": "help"}
        extra = {names.get(k, k): s[k] for k in ("title", "description", "default", "minimum", "maximum", "exclusiveMinimum", "exclusiveMaximum", "minLength", "maxLength", "minItems", "maxItems", "uniqueItems") if k in s}
        if custom == "secret-file":
            extra["secret"] = True
        fields.append({"id": key, "label": key, **extra, "type": field_type, "required": key in required, "nullable": nullable, "integer": kind == "integer", **({"options": [{"value": v, "label": v} for v in options]} if options else {})})
    return check_fields(fields)


def _text(value, most, name):
    if not isinstance(value, str) or not 0 < len(_trim(value)) <= most:
        _invalid(f"{name} hold 1 to {most} characters.")
    return _trim(value)


def question_fields(questions):
    """Required choice fields `q1`…`qN` with Other for agent-style questions, like the TypeScript SDK."""
    if not isinstance(questions, list) or not 0 < len(questions) <= 30:
        _invalid("Ask 1 to 30 questions.")
    fields = []
    for i, q in enumerate(questions, 1):
        q = q if isinstance(q, dict) else {}
        text, options, multi = _text(q.get("question"), 300, "Questions"), q.get("options"), q.get("multiSelect", False)
        if not isinstance(options, list) or not 0 < len(options) <= 50 or not all(isinstance(o, dict) for o in options) or not isinstance(multi, bool):
            _invalid("Questions have 1 to 50 options.")
        labels = [_text(o.get("label"), 100, "Option labels") for o in options]
        if len(set(labels)) != len(labels):
            _invalid("Option labels must be unique.")
        if any(not _fits(o.get(k, ""), n) for o in options for k, n in (("description", 300), ("preview", 4000))):
            _invalid("Option descriptions hold up to 300 characters and previews 4,000.")
        fields.append({
            "id": f"q{i}", "label": text if len(text) <= 120 else text[:119] + "…", **({"help": text} if len(text) > 120 else {}),
            **({"header": _text(q["header"], 24, "Headers")} if "header" in q else {}),
            "type": "multiselect" if multi else "select", "required": True, "other": True,
            "options": [{"value": label, "label": label, **{k: o[k] for k in ("description", "preview") if o.get(k)}} for label, o in zip(labels, options)],
        })
    if len({f.get("help", f["label"]) for f in fields}) != len(fields):
        _invalid("Each question must be unique.")
    return fields


def question_answers(questions, values):
    """Answers keyed by question text: chosen labels joined by ", ", or the Other text."""
    out = {}
    for i, q in enumerate(questions, 1):
        v = values.get(f"q{i}")
        out[_trim(q["question"])] = ", ".join(v) if isinstance(v, list) else "" if v is None else str(v)
    return out


def _annotation(a):
    share = lambda n: _number(n) and 0 <= n <= 1
    box = lambda b: isinstance(b, dict) and set(b) == {"x", "y", "w", "h"} and all(share(v) for v in b.values())
    if not (
        isinstance(a, dict) and set(a) <= {"page", "anchor", "quote", "boxes", "text"} and {"page", "anchor", "text"} <= set(a)
        and isinstance(a["page"], int) and not isinstance(a["page"], bool) and 1 <= a["page"] <= 10000
        and a["anchor"] in ("page", "text", "image")
        and isinstance(a["text"], str) and 0 < len(_trim(a["text"])) <= 4000
    ):
        return False
    quote, boxes = a.get("quote"), a.get("boxes")
    if (a["anchor"] == "text") != ("quote" in a) or (a["anchor"] == "page") != ("boxes" not in a):
        return False
    if "quote" in a and not (isinstance(quote, str) and 0 < len(_trim(quote)) <= 2000):
        return False
    if "boxes" in a and not (isinstance(boxes, list) and 1 <= len(boxes) <= 100 and all(box(b) for b in boxes)):
        return False
    return a["anchor"] != "image" or len(boxes) == 1


def check_answers(values):
    ok = isinstance(values, dict) and all(
        isinstance(k, str) and len(k) <= 64 and (v is None or isinstance(v, bool) or _number(v) or (isinstance(v, str) and len(v) <= 16000) or (isinstance(v, list) and len(v) <= 50 and all(isinstance(x, str) and len(x) <= 100 for x in v)) or (isinstance(v, list) and len(v) <= 500 and all(_annotation(x) for x in v)))
        for k, v in values.items()
    )
    return values if ok else e2ee._fail("Malformed answer.")


def validate_answers(fields, values, secret_ids=()):
    """Field errors for `values`, like the TypeScript SDK's `validateAnswers`."""
    errors, ids = {}, {f["id"] for f in fields}
    for key in [*values, *secret_ids]:
        if key not in ids:
            errors[key] = "Unknown field."
    for f in fields:
        v, kind, options = values.get(f["id"]), f["type"], [o["value"] for o in f.get("options") or []]
        if (kind == "secret" or f.get("secret")) and f["id"] in secret_ids:
            continue
        if f["id"] not in values or v is None:
            if (v is None and f["id"] in values and not f.get("nullable")) or (f["id"] not in values and f.get("required")):
                errors[f["id"]] = "Invalid value."
            continue
        bad = f.get("required") and v in ("", [])
        if _number(v):
            bad |= (f.get("integer") and v != int(v)) or v < f.get("minimum", v) or v > f.get("maximum", v)
            bad |= ("exclusiveMinimum" in f and v <= f["exclusiveMinimum"]) or ("exclusiveMaximum" in f and v >= f["exclusiveMaximum"])
        if isinstance(v, str):
            bad |= not f.get("minLength", 0) <= len(v) <= f.get("maxLength", len(v))
        if isinstance(v, list):
            bad |= not f.get("minItems", 0) <= len(v) <= f.get("maxItems", len(v)) or (bool(f.get("uniqueItems")) and kind != "annotations" and len(set(v)) != len(v))
        if kind == "file":
            bad |= not isinstance(v, list) or len(v) > 10 or not all(_uuid(x) for x in v)
        elif kind == "annotations":
            bad |= not isinstance(v, list) or len(v) > 500 or not all(_annotation(x) for x in v)
        elif kind == "number":
            bad |= not _number(v)
        elif kind == "boolean":
            bad |= not isinstance(v, bool)
        elif kind == "multiselect":
            # Other adds at most one non-blank free-text item.
            custom = [x for x in v if x not in options] if isinstance(v, list) else []
            bad |= not isinstance(v, list) or len(custom) > (1 if f.get("other") else 0) or any(not _trim(str(x)) for x in custom)
        elif kind == "select":
            bad |= v not in options and not (f.get("other") and isinstance(v, str) and _trim(v))
        elif kind in ("text", "textarea", "date", "secret"):
            bad |= not isinstance(v, str)
            if kind == "date" and not bad:
                try:
                    bad |= date.fromisoformat(v).isoformat() != v
                except ValueError:
                    bad = True
        if bad:
            errors[f["id"]] = "Invalid value."
    return errors


def check_files(files):
    if files is None:
        return []
    ok = isinstance(files, list) and len(files) <= 30 and all(
        isinstance(f, dict) and _uuid(f.get("id")) and isinstance(f.get("name"), str) and isinstance(f.get("type"), str) and isinstance(f.get("size"), int) and FILE_KEY.fullmatch(str(f.get("key")))
        for f in files
    )
    return [{k: f[k] for k in ("id", "name", "type", "size", "key")} for f in files] if ok else e2ee._fail("Malformed attachments.")


def _omit(value, *keys):
    return {k: v for k, v in value.items() if v is not None and k not in keys}



CARD_BYTES, ITEM_BYTES, LIVE_BYTES = 131_072, 65_536, 4096
CARD_KINDS = ("message", "chat", "agent", "list", "stat", "custom")
STATE_KEYS = ("title", "body", "size", "min", "data", "face", "detail", "media", "fields", "actions", "requiresReview", "files", "tags", "as", "round")
PERSON_ITEMS, OWNER_ITEMS = ("event", "answer", "decline"), ("log", "row")
AGENT_KEY = re.compile(r"[\w.-]{1,64}")
TAG = re.compile(r"[\w.-]{1,40}")


def _size(value, name):
    ok = isinstance(value, dict) and set(value) == {"w", "h"} and all(isinstance(v, int) and not isinstance(v, bool) and 1 <= v <= 16 for v in value.values())
    return value if ok else _invalid(f"{name} is {{w, h}} in 1 to 16 grid cells.")


def check_sender(sender):
    ok = isinstance(sender, dict) and isinstance(sender.get("key"), str) and AGENT_KEY.fullmatch(sender["key"]) and isinstance(sender.get("name"), str) and 0 < len(_trim(sender["name"])) <= 60
    return {"key": sender["key"], "name": sender["name"]} if ok else _invalid("An agent sender needs a key and a 1 to 60 character name.")


def check_state(kind, state):
    """A card state as the TypeScript SDK's `parseCardState` reads it: unknown keys dropped, defaults filled."""
    if kind not in CARD_KINDS:
        _invalid("Unknown card kind.")
    if not isinstance(state, dict):
        _invalid("A card state is an object.")
    s = {k: v for k, v in state.items() if k in STATE_KEYS and v is not None}
    if not isinstance(s.get("title"), str) or not 0 < len(_trim(s["title"])) <= 180:
        _invalid("Titles hold 1 to 180 characters.")
    s["title"] = _trim(s["title"])
    if "body" in s and not _fits(s["body"], 50000):
        _invalid("Bodies hold at most 50,000 characters.")
    for name in ("size", "min"):
        if name in s:
            _size(s[name], name)
    s.setdefault("data", {})
    if not isinstance(s["data"], dict):
        _invalid("Card data is an object.")
    if "media" in s and not (isinstance(s["media"], list) and len(s["media"]) <= 10 and all(isinstance(b, dict) for b in s["media"])):
        _invalid("Use at most 10 media blocks.")
    if "fields" in s:
        s["fields"] = check_fields(s["fields"])
    if "files" in s:
        if len(s["files"]) > 10:
            _invalid("Use at most 10 files.")
        s["files"] = check_files(s["files"])
    if "tags" in s and not (isinstance(s["tags"], list) and len(s["tags"]) <= 4 and all(isinstance(t, str) and TAG.fullmatch(t) for t in s["tags"])):
        _invalid("Use at most 4 tags of letters, digits, dots, dashes or underscores.")
    if "as" in s:
        s["as"] = check_sender(s["as"])
    if "round" in s and not _fits(s["round"], 64):
        _invalid("Malformed request round.")
    actions = s.get("actions")
    if actions is not None:
        if not isinstance(actions, list) or not 0 < len(actions) <= 8 or not all(isinstance(a, dict) and isinstance(a.get("id"), str) for a in actions) or len({a["id"] for a in actions}) != len(actions):
            _invalid("Use 1 to 8 actions with unique IDs.")
        fields = s.get("fields", [])
        for action in actions:
            if any(f["type"] in ("secret", "file") for f in fields) or validate_answers(fields, action.get("values") or {}):
                _invalid("Actions must completely answer a form without secrets or files.")
    if kind == "custom" and "face" not in s:
        _invalid("Custom cards need a face.")
    if kind != "custom" and any(k in s for k in ("min", "face", "detail")):
        _invalid("Only custom cards declare min, face and detail.")
    if kind != "message" and any(k in s for k in ("fields", "actions", "requiresReview")):
        _invalid("Only messages carry fields and actions.")
    pdfs = {f["id"] for f in s.get("files", []) if f["type"] == "application/pdf"}
    if any(f["type"] == "annotations" and f.get("attachmentId") not in pdfs for f in s.get("fields", [])):
        _invalid("Annotations fields require an attached PDF.")
    return s


def check_item(kind, payload):
    """An item payload of its kind; `answer` and `decline` are events."""
    p = {k: v for k, v in payload.items() if v is not None}
    if kind == "message":
        if not _fits(p.get("text"), 50000):
            _invalid("A message holds at most 50,000 characters.")
        if "summary" in p and not _fits(p["summary"], 500):
            _invalid("A summary holds at most 500 characters.")
        return {**p, **({"files": check_files(p["files"])} if "files" in p else {}), **({"as": check_sender(p["as"])} if "as" in p else {})}
    if kind == "log":
        lines = p.get("lines")
        if not (isinstance(lines, list) and 0 < len(lines) <= 1000 and all(_fits(x, 4096) for x in lines)) or p.get("stream", "stdout") not in ("stdout", "stderr"):
            _invalid("Log lines are 1 to 1000 strings of at most 4,096 characters.")
        return p
    if kind in ("edit", "reaction", "pin"):
        if not _uuid(p.get("item")) or (kind == "edit" and not _fits(p.get("text"), 50000)) or (kind == "reaction" and not (isinstance(p.get("emoji"), str) and 0 < len(p["emoji"]) <= 32)):
            _invalid(f"Malformed {kind}.")
        return p
    if kind == "row":
        return p if isinstance(p.get("row"), dict) else _invalid("A row is an object.")
    kind_ok = {"answer": ("submit",), "decline": ("decline",)}.get(kind)
    if kind not in ("event", "answer", "decline") or (kind_ok and p.get("type") not in kind_ok):
        _invalid("Unknown item kind.")
    if p.get("type") == "submit":
        p["value"] = check_answers(p.get("value"))
        if "files" in p:
            p["files"] = check_files(p["files"])
        if "secrets" in p and not (isinstance(p["secrets"], list) and len(p["secrets"]) <= 30 and all(_fits(x, 64) for x in p["secrets"])):
            _invalid("Malformed secrets.")
    elif p.get("type") == "decline":
        if "value" in p and not _fits(p["value"], 1000):
            _invalid("A decline note holds at most 1,000 characters.")
    elif p.get("type") not in ("action", "set", "select", "message"):
        _invalid("Unknown event type.")
    if p.get("type") in ("submit", "decline") and "request" in p and not _fits(p["request"], 64):
        _invalid("Malformed request round.")
    return p


def answer_fits(state, event):
    """Whether a submit answers a request: a declared action's values, or valid form values."""
    if event.get("type") != "submit" or not state:
        return False
    actions = state.get("actions") or []
    if event.get("action"):
        match = next((a for a in actions if a["id"] == event["action"]), None)
        return match is not None and (match.get("values") or {}) == event.get("value")
    fields = state.get("fields") or []
    if actions and not fields:
        return False
    return not validate_answers(fields, event["value"], event.get("secrets") or [])


def merge_patch(target, patch):
    """RFC 7396 JSON merge patch."""
    if not isinstance(patch, dict):
        return patch
    out = dict(target) if isinstance(target, dict) else {}
    for key, value in patch.items():
        if value is None:
            out.pop(key, None)
        else:
            out[key] = merge_patch(out.get(key), value)
    return out


class KeyedSession:
    def __init__(self, seed, fingerprint, directory, pin=None, on_pin=None, policy=None):
        self.seed, self.fingerprint, self._directory = seed, fingerprint, directory
        # Team workspaces: the newest verified chain head and roster (and chat policy floor); `on_pin` stores newer ones.
        self.pin, self._on_pin = pin, on_pin
        # Fetches `GET /chats/policy`; without it team chats seal as if `adminRead` were off.
        self._policy = policy
        # Team chats: heads verified per card, `card head sender` of verified people's items (vouches), and heads items named that the chain lacked.
        self._pins, self._vouched, self._unknown = {}, set(), {}
        # The newest chat policy version a verified item named; it is refetched, never trusted.
        self._policy_seen = 0
        # File keys learned from uploads and opened records, by file ID.
        self.files = {}
        # Record IDs -> their team: set at send time or from a verified envelope's `ctx.team` only.
        self._teams = {}
        self._state, self._loaded = None, 0.0

    async def state(self, refresh=False):
        """The verified key directory, fetched once; `refresh` refetches at most every 10 s, `"force"` at once."""
        if self._state is None or refresh == "force" or (refresh and time.monotonic() - self._loaded > 10):
            self._loaded = time.monotonic()
            self._state = await self._load()
        return self._state

    async def _load_workspace(self, directory, me):
        ws = e2ee.verify_workspace(directory["workspace"], self.fingerprint, pin=self.pin)
        signers, kids, certs, agents = {}, {}, {}, {}
        for cert in directory.get("certificates") or []:
            try:
                checked = e2ee.verify_workspace_certificate(cert, ws)
            except (E2eeError, KeyError, TypeError):
                continue
            signers[checked["kid"]], kids[cert.get("integrationId")], certs[checked["kid"]] = checked["sign"], checked["kid"], checked
            agents[cert.get("integrationId")] = checked
        # A certificate newer than the roster fails above, so a server cannot roll this token back.
        mine = certs.get(me.kid)
        if not mine or mine["sign"] != me.sign_pub:
            e2ee._fail("This token's key is not certified for the workspace.")
        if not self.pin or (self.pin["epoch"], self.pin["n"]) != (ws.pin["epoch"], ws.pin["n"]):
            self._set_pin({**ws.pin, **({"policy": self.pin["policy"]} if self.pin and "policy" in self.pin else {})})
        head = ws.head
        # This connection's principal, `a:<connection>`.
        me_id = next((i for i, kid in kids.items() if kid == me.kid), None)
        return {"directory": directory, "account": ws.workspace, "me": me, "identity": head["identity"], "identity_kid": head["signerKid"], "inbox": {"kid": head["boxKid"], "box": head["box"]}, "signers": signers, "kids": kids, "ws": ws, "certs": certs, "mine": mine, "agents": agents, "self": "a:" + me_id if me_id else None}

    def _set_pin(self, pin):
        self.pin = pin
        if self._on_pin:
            self._on_pin(pin)

    async def workspace(self):
        """The team workspace this token belongs to (id, epoch, the teams it may address), or None."""
        s = await self.state()
        ws = s.get("ws")
        if ws is None:
            return None
        team = lambda i: {"id": i, "slug": ws.teams[i]["slug"]}  # noqa: E731
        return {"id": ws.workspace, "fingerprint": self.fingerprint, "epoch": ws.epoch, "teams": [team(i) for i in s["mine"]["teams"]], "allTeams": [team(i) for i in ws.teams], "members": [{"id": m["user"], "name": m["name"]} for m in ws.members.values()]}

    def _team(self, s, wanted=None):
        ws = s.get("ws")
        if ws is None:
            return None if wanted is None else e2ee._fail("Teams need a team workspace token.")
        if wanted is None:
            return s["mine"]["teams"][0]
        team = wanted if wanted in ws.teams else next((t["id"] for t in ws.teams.values() if t["slug"] == wanted), None)
        if team is None:
            e2ee._fail(f"Unknown team {wanted}.")
        if team not in s["mine"]["teams"]:
            e2ee._fail(f"This connection may not address team {wanted}.")
        return team

    async def team_of(self, record_id, record=None):
        """A record's team; `record` loads it when this session has not opened it."""
        s = await self.state()
        if s.get("ws") is None:
            return None
        if record_id not in self._teams and record is not None:
            await self.open_card(await record())
        return self._teams.get(record_id) or e2ee._fail("The record has no team.")

    async def _load(self):
        directory = await self._directory()
        me = e2ee.key_set(self.seed)
        if directory.get("workspace"):
            return await self._load_workspace(directory, me)
        if self.pin:
            e2ee._fail("This token belongs to a team workspace, but the server sent none.")
        if not directory.get("account"):
            e2ee._fail("End-to-end encryption is not set up for this account yet. Open Herald on a signed-in device first.")
        info = e2ee.verify_account(directory["account"], self.fingerprint)
        account = directory["account"]["statement"]["account"]
        signers, kids = {}, {}
        for cert in directory.get("certificates") or []:
            try:
                checked = e2ee.verify_certificate(cert, info.identity, account)
            except (E2eeError, KeyError, TypeError):
                continue
            signers[checked["kid"]] = checked["sign"]
            kids[cert.get("integrationId")] = checked["kid"]
        if signers.get(me.kid) != me.sign_pub:
            e2ee._fail("This token's key is not certified for the account.")
        return {"directory": directory, "account": account, "me": me, "identity": info.identity, "identity_kid": info.signer_kid, "inbox": {"kid": info.inbox_kid, "box": info.inbox}, "signers": signers, "kids": kids, "certs": {}}

    def _to(self, s, team=None):
        me = {"kid": s["me"].kid, "box": s["me"].box_pub}
        if s.get("ws") is None:
            return [s["inbox"], me]
        t = s["ws"].teams.get(team) if team else None
        if not t:
            e2ee._fail("Unknown team.")
        if team not in s["mine"]["teams"]:
            e2ee._fail("This connection may not address the team.")
        return [{"kid": t["kid"], "box": t["box"]}, me]

    async def _open(self, env, expect, signer):
        """Opens `env` if exactly the kid `signer(state, env)` picks signed it; a new certificate triggers a refetch."""
        s = await self.state()
        if signer(s, env) != env.get("from"):
            s = await self.state(True)
        kid, ws, expect = signer(s, env), s.get("ws"), dict(expect)
        if ws is None:
            expect.pop("team", None)
            key = s["identity"] if kid == s["identity_kid"] else s["signers"].get(kid)
        elif not isinstance(expect.get("team"), str):
            return e2ee._fail("The record has no team.")
        else:
            key = e2ee.workspace_signer(ws, s["certs"], env.get("ctx"), kid) if kid and kid == env.get("from") else None
        return e2ee.open(env, recipients=[s["me"]], signers=lambda k: key if k == kid else None, expect={**expect, "account": s["account"]})

    @staticmethod
    def _identity(s, env=None):
        """The account identity, or in a team workspace the member named by `ctx.member`."""
        if s.get("ws") is None:
            return s["identity_kid"]
        member = s["ws"].members.get(((env or {}).get("ctx") or {}).get("member"))
        return member["kid"] if member else None

    def _learn(self, files):
        for f in files:
            self.files[f["id"]] = f

    async def _seal(self, payload, ctx, team=None, limit=None, chat=None):
        s = await self.state()
        if limit is not None and len(json.dumps(payload, separators=(",", ":"), ensure_ascii=False).encode()) > limit:
            raise HeraldError(f"Content is larger than {limit} bytes.", 413)
        if chat:
            # Team chats seal to the verified head's members and observers, never to a team key.
            directory = await self._chats(s)
            c = await self._chain(s, chat)
            if s["self"] not in c["listed"]:
                e2ee._fail("This connection is not a member of the chat.")
            if any(h not in c["heads"] for h in self._unknown.get(chat["id"], ())):
                e2ee._fail(CHAT_CUT)
            ctx = {**ctx, "head": c["tip"], **({"policy": (self.pin or {}).get("policy", 0)} if ctx["t"] != "chatlive" else {})}
            to = e2ee.chat_recipients(directory, c["head"], c["listed"])
        else:
            to = self._to(s, team)
        return e2ee.seal(payload=payload, ctx={**ctx, "account": s["account"], **({"team": team} if team else {})}, signer=s["me"], to=to)

    async def _chain(self, s, card, read=False):
        """A team chat's verified chain, and the members the server lists (within its head). `read` skips
        vouching, which only sending needs; rollback, fork and signatures are always checked."""
        chain = card.get("chain")
        if chain is None:
            e2ee._fail("The chat has no head.")
        ref = {"id": card["id"], "owner": card.get("owner") or e2ee._fail("The chat has no owner."), "team": card.get("team") or e2ee._fail("The record has no team.")}
        c = e2ee.verify_chat_card(e2ee.ChatDirectory(s["ws"], s["agents"]), ref, chain, pin=self._pins.get(card["id"]), vouched=lambda h, by: read or any(f"{card['id']} {h} {p}" in self._vouched for p in by))
        # A read, or a chain with a head the server has not accepted yet (a draft), is verified but never pinned.
        e2ee.check_pin(self._pins if not (read or card.get("draft")) else dict(self._pins), card["id"], chain, c.tip)
        listed = [ref["owner"], *(card.get("members") or [])]
        if any(p not in c.head["members"] for p in listed):
            e2ee._fail("The server lists a chat member its head does not.")
        return {"tip": c.tip, "head": c.head, "heads": c.heads, "listed": listed}

    async def _chats(self, s):
        """Team chat recipients under the chat policy in force, fetched once per key load: signed by the
        current head, never below the pinned floor (which it raises)."""
        if "chats" not in s:
            pin = self.pin
            try:
                signed = await self._policy() if self._policy else None
            except Exception:
                signed = None
            policy = e2ee.verify_chat_policy(s["ws"], (signed or {}).get("policy"), (pin or {}).get("policy", 0))
            if pin and policy and policy["version"] > pin.get("policy", 0):
                self._set_pin({**pin, "policy": policy["version"]})
            s["chats"] = e2ee.chat_directory(s["ws"], s["agents"], policy)
        return s["chats"]

    @staticmethod
    def _team_chat(s, card):
        return s.get("ws") is not None and card.get("kind") == "chat"

    def _chat_of(self, s, card, team):
        """`card` with its team when it is a team chat. Otherwise a team card must have a verified state,
        which binds its kind: a server serving a chat as another kind cannot get it sealed to a team key."""
        if self._team_chat(s, card):
            return {**card, "team": team}
        if s.get("ws") is not None and not card.get("draft") and not card.get("state"):
            e2ee._fail("The card state is not verified, so its kind is not either.")
        return None

    def _on_head(self, card, heads, env, sender):
        """Checks a team chat envelope's signer is on the head it names, which the chain must hold."""
        head = str(env["ctx"].get("head"))
        members = heads.get(head)
        if members is None:
            self._unknown.setdefault(card["id"], set()).add(head)
            e2ee._fail(CHAT_CUT)
        if sender not in members:
            e2ee._fail("The sender is not on that chat head.")

    async def sign_head(self, card, members):
        """Signs a team chat's next head listing `members`, or this connection's removal (`"leave"`): on
        a card without a chain, its first head with this connection as owner."""
        s = await self.state()
        if s.get("ws") is None or not s.get("self"):
            e2ee._fail("Signed heads are for team chats.")
        if card.get("chain"):
            tip = (await self._chain(s, card))["head"]
            head = e2ee.next_chat_head(tip, [m for m in tip["members"] if m != s["self"]] if members == "leave" else members)
        elif members == "leave":
            return e2ee._fail("The chat has no head.")
        else:
            team = self._teams.get(card["id"]) or self._team(s, card.get("team"))
            self._teams[card["id"]] = team
            head = e2ee.first_chat_head({"id": card["id"], "owner": s["self"], "team": team}, members)
        return e2ee.sign_chat_head(account=s["account"], principal=s["self"], signer=s["me"], head=head)

    async def team_chat(self, card):
        """Whether `card` is a team chat, sealed per member under signed heads."""
        return self._team_chat(await self.state(), card)

    async def refresh(self):
        """Rereads the key directory and chat policy now, as after 409 `CHAT_STALE`."""
        await self.state("force")

    def card_key(self, key):
        """A card key's keyed digest, which the server stores, and the card ID derived from it."""
        if not isinstance(key, str) or not 0 < len(key) <= 200:
            e2ee._fail("A card key is 1 to 200 characters.")
        secret = e2ee._hkdf(e2ee._bytes(self.seed, 32), "herald/e2ee/v1 card")
        digest = e2ee._hmac(secret, e2ee.canon({"key": key}).encode())
        raw = bytearray(e2ee._hmac(secret, b"id", digest)[:16])
        raw[6] = (raw[6] & 0x0F) | 0x80
        raw[8] = (raw[8] & 0x3F) | 0x80
        return {"key": e2ee.b64u_encode(digest), "id": str(uuid.UUID(bytes=bytes(raw)))}

    def file_keys(self, files):
        """Files with their keys: given keys, else keys this session uploaded or opened."""
        out = []
        for file in files or []:
            known = {**self.files.get(file["id"], {}), **file}
            if not known.get("key"):
                e2ee._fail(f"File {file['id']} was not uploaded by this keyed client.")
            out.append(known)
        return check_files(out)

    def card_state(self, kind, state):
        """A state checked against its kind, with the keys of its files; 400 when it does not fit."""
        state = dict(state)
        if state.get("files"):
            state["files"] = self.file_keys(state["files"])
        return check_state(kind, state)

    async def seal_card(self, card, state):
        """Seals a card's state (`ctx.t = "card"`); `card` has `id`, `kind` and optionally `team`."""
        s = await self.state()
        state = self.card_state(card["kind"], state)
        team = self._teams.get(card["id"]) or self._team(s, card.get("team"))
        if team:
            self._teams[card["id"]] = team
        chat = self._chat_of(s, card, team)
        ctx = {"t": "chatcard", "id": card["id"]} if chat else {"t": "card", "id": card["id"], "kind": card["kind"]}
        sealed = await self._seal(state, ctx, team, CARD_BYTES, chat)
        return {"sealed": sealed, "files": [f["id"] for f in state.get("files", [])], "team": team, "state": state}

    def _sign_key(self, s, principal, env):
        """The signing key of a card member, if it may sign for the envelope's team."""
        pid, team = principal[2:], (env.get("ctx") or {}).get("team")
        if principal.startswith("a:"):
            kid = s["kids"].get(pid)
            if not kid:
                return None
            if s.get("ws") is None:
                return {"kid": kid, "sign": s["signers"][kid]}
            cert = s["certs"].get(kid)
            return {"kid": kid, "sign": cert["sign"]} if cert and team in cert["teams"] else None
        if not principal.startswith("h:"):
            return None
        if s.get("ws") is None:
            return {"kid": s["identity_kid"], "sign": s["identity"]} if pid == s["account"] else None
        member = s["ws"].members.get(pid)
        return {"kid": member["kid"], "sign": member["identity"]} if member and team in member["teams"] else None

    async def _open_from(self, env, expect, principal):
        """Opens `env` if the card member `principal` signed it; a new key triggers one refetch."""
        s = await self.state()
        key = self._sign_key(s, principal, env)
        if (key or {}).get("kid") != env.get("from"):
            s = await self.state(True)
            key = self._sign_key(s, principal, env)
        expect = dict(expect)
        if s.get("ws") is not None and not isinstance(expect.get("team"), str):
            e2ee._fail("The record has no team.")
        if s.get("ws") is None:
            expect.pop("team", None)
        return e2ee.open(env, recipients=[s["me"]], signers=lambda k: key["sign"] if key and k == key["kid"] else None, expect={**expect, "account": s["account"]})

    async def open_card(self, record):
        """A card record with its state opened and checked; failures flag the view `locked` or `unverified`."""
        record = dict(record)
        state = record.pop("state", None)
        view = {**record, "e2ee": True}
        try:
            s = await self.state()
            if not state:
                e2ee._fail("The card has no sealed state.")
            if s.get("ws") is not None and record.get("team") not in s["mine"]["teams"]:
                e2ee._fail("The card is outside the teams this connection is certified for.")
            chat = s.get("ws") is not None and record["kind"] == "chat"
            if chat and (state.get("ctx") or {}).get("head") not in (await self._chain(s, record, True))["heads"]:
                e2ee._fail(CHAT_CUT)
            expect = {"t": "chatcard", "id": record["id"], "team": record.get("team")} if chat else {"t": "card", "id": record["id"], "kind": record["kind"], "team": record.get("team")}
            opened = await self._open_from(state, expect, record["owner"])
            try:
                checked = check_state(record["kind"], {k: v for k, v in opened.items() if k != "v"})
            except HeraldError:
                e2ee._fail("Malformed card state.")
            self._learn(checked.get("files", []))
            if s.get("ws") is not None:
                self._teams[record["id"]] = record["team"]
            return {**view, "state": checked}
        except E2eeError as error:
            return {**view, ("locked" if str(error) == NO_ENTRY else "unverified"): True}

    async def seal_item(self, card, kind, payload, item_id=None):
        """Seals an item for a card this session opened or created (`ctx.t = "item"`)."""
        s = await self.state()
        payload = dict(payload)
        if payload.get("files"):
            payload["files"] = self.file_keys(payload["files"])
        payload = check_item(kind, payload)
        item_id = item_id or str(uuid.uuid4())
        team = self._teams.get(card["id"]) or (self._team(s, card.get("team")) if s.get("ws") is not None else None)
        chat = self._chat_of(s, card, team)
        sealed = await self._seal(payload, {"t": "chatitem" if chat else "item", "card": card["id"], "id": item_id, "kind": kind}, team, ITEM_BYTES, chat)
        return {"id": item_id, "kind": kind, "sealed": sealed, "files": [f["id"] for f in payload.get("files", [])]}

    async def open_item(self, card, record):
        """An opened item of an opened card; events, answers and declines must come from a person, logs and rows from the owner.
        Answers and declines name the request's `round`: one to an earlier round opens flagged `earlier`;
        one to this round must fit the request."""
        record = dict(record)
        sealed = record.pop("sealed", None)
        view = {**record, "e2ee": True}
        if sealed is None:
            return view  # a deleted item has nothing sealed
        try:
            if record["card"] != card["id"]:
                e2ee._fail("The item belongs to another card.")
            if record["kind"] in PERSON_ITEMS and not record["sender"].startswith("h:"):
                e2ee._fail("Only a person sends this item.")
            if record["kind"] in OWNER_ITEMS and record["sender"] != card.get("owner"):
                e2ee._fail("Only the card's owner sends this item.")
            s = await self.state()
            chat = await self._chain(s, card, True) if self._team_chat(s, card) else None
            opened = await self._open_from(sealed, {"t": "chatitem" if chat else "item", "card": card["id"], "id": record["id"], "kind": record["kind"], "team": card.get("team")}, record["sender"])
            if chat:
                self._on_head(card, chat["heads"], sealed, record["sender"])
                # A person's verified item vouches for its head. A newer policy it names is refetched;
                # only that policy's verified signature raises the floor.
                if record["sender"].startswith("h:"):
                    self._vouched.add(f"{card['id']} {sealed['ctx']['head']} {record['sender']}")
                    seen = sealed["ctx"]["policy"]
                    if seen > max((self.pin or {}).get("policy", 0), self._policy_seen):
                        self._policy_seen = seen
                        self._state = None
            try:
                payload = check_item(record["kind"], {k: v for k, v in opened.items() if k != "v"})
            except HeraldError:
                e2ee._fail("Malformed item.")
            earlier = record["kind"] in ("answer", "decline") and payload.get("request") != (card.get("state") or {}).get("round")
            if record["kind"] == "answer" and not earlier and not answer_fits(card.get("state"), payload):
                e2ee._fail("The answer does not match the request.")
            self._learn(payload.get("files", []))
            return {**view, "payload": payload, **({"earlier": True} if earlier else {})}
        except E2eeError as error:
            return {**view, ("locked" if str(error) == NO_ENTRY else "unverified"): True}

    async def seal_live(self, card, rev, payload):
        """Seals a live frame's payload: a data patch on state revision `rev`."""
        s = await self.state()
        team = self._teams.get(card["id"]) or (self._team(s, card.get("team")) if s.get("ws") is not None else None)
        chat = self._chat_of(s, card, team)
        return await self._seal(payload, {"t": "chatlive" if chat else "live", "card": card["id"], "rev": rev}, team, LIVE_BYTES, chat)

    async def open_secret(self, message, field, env, record=None):
        """A secret field's text, or a secret file field's attachments (their keys are learned)."""
        payload = await self._open(env, {"t": "secret", "message": message, "field": field, "team": await self.team_of(message, record)}, self._identity)
        if isinstance(payload.get("value"), str):
            return payload["value"]
        files = check_files(payload.get("files")) if payload.get("files") else e2ee._fail("Malformed secret.")
        self._learn(files)
        return files

    async def check_receiver(self, message, receiver, record=None):
        """Accepts a claimed receiver's one-time key only when the account identity signed it; in a team workspace, a member of the request's team."""
        if not receiver.get("claimId") or not receiver.get("publicKey"):
            return receiver
        if not receiver.get("sig"):
            e2ee._fail("The secret receiver is not signed by the account.")
        s = await self.state()
        if s.get("ws") is None:
            e2ee.verify_receiver(receiver["sig"], s["identity"], message=message, claim_id=receiver["claimId"], public_key=receiver["publicKey"])
            return receiver
        member = e2ee.team_member(s["ws"], receiver.get("member"), await self.team_of(message, record))
        e2ee.verify_receiver(receiver["sig"], member["identity"], message=message, claim_id=receiver["claimId"], public_key=receiver["publicKey"], member=receiver["member"])
        return receiver
