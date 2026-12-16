import { z } from 'zod';
import * as e2ee from './e2ee/index.js';
import {
  E2eeError,
  type ChatDirectory,
  type SignedChatHead,
  type SignedChatPolicy,
  type CheckedCertificate,
  type KeySet,
  type RecipientKey,
  type SealedEnvelope,
  type VerifiedWorkspace,
  type WorkspacePin,
} from './e2ee/index.js';
import {
  answerFits as fits,
  fileSchema,
  itemSchema,
  ownerItemKinds,
  cardLimits,
  cardStateSchemaFor,
  parseCardState,
  personItemKinds,
  type Attachment,
  type ItemKind,
  type ItemPayload,
  type ItemRecord,
  type ItemView,
  type KeyDirectory,
  type CardEvent,
  type CardFile,
  type CardRecord,
  type CardState,
  type CardKind,
  type CardView,
} from './schema/index.js';
import { HeraldError } from './http.js';
import { canon } from './e2ee/canon.js';
import { hkdf, hmac } from './e2ee/hash.js';
import { bytesOf, utf8 } from './e2ee/bytes.js';
/** An attachment with its file key; keyed uploads return one and opened cards carry them. */
export type FileAttachment = Attachment & { key?: string };
type State = {
  directory: KeyDirectory;
  account: string;
  me: KeySet;
  identity: string;
  identityKid: string;
  inbox: RecipientKey;
  /** Certified integration kids → signing keys, and integration IDs → kids. */
  signers: Map<string, string>;
  kids: Map<string, string>;
  /** Certified kid → X25519 key, for sealing to a connection directly. */
  boxes: Map<string, string>;
  /** Team workspaces: the verified chain and roster, certificates by kid, and this token's. */
  ws?: VerifiedWorkspace;
  certs: Map<string, CheckedCertificate>;
  mine?: CheckedCertificate;
  /** This connection's principal, `a:<connection>`. */
  self?: string;
  /** Verified certificates by connection ID. */
  agents: Map<string, CheckedCertificate>;
};
/** What a team chat write or read needs of its card. */
type ChatCard = {
  id: string;
  kind?: CardKind;
  owner?: string;
  team?: string;
  members?: string[];
  chain?: SignedChatHead[];
  /** A chain with a head the server has not accepted yet: verified, never pinned. */
  draft?: true;
  /** The verified state; in a team workspace only a card with one is sealed into. */
  state?: unknown;
};
/** A team workspace as this token sees it. */
export type WorkspaceInfo = {
  id: string;
  /** The workspace safety code's fingerprint (its root identity). */
  fingerprint: string;
  epoch: number;
  /** Teams this connection may address, its default first. */
  teams: { id: string; slug: string }[];
  /** Every team in the workspace. */
  allTeams: { id: string; slug: string }[];
  /** The verified roster: member IDs and their signed names. */
  members: { id: string; name: string }[];
};
export type KeyedOptions = {
  /** The newest workspace chain head and roster this token verified; older ones are refused. */
  pin?: WorkspacePin;
  /** Called when a newer pin was verified, to store it with the token. */
  onPin?: (pin: WorkspacePin) => void;
  /** Fetches `GET /chats/policy`; without it team chats seal as if `adminRead` were off. */
  policy?: () => Promise<{ policy: SignedChatPolicy | null }>;
};
type Payload = Record<string, unknown>;
/** Picks the one kid allowed to sign an envelope, from the verified directory. */
type SignerOf = (s: State, env?: SealedEnvelope) => string | undefined;
const NO_ENTRY = 'No recipient entry for these keys.';
/** An item named a head the served chain lacks: the chain may have been cut back. */
export const CHAT_CUT = 'The chat names a head its chain lacks.';
const fileList = z.array(fileSchema).max(30).optional();
const fail = (message: string): never => {
  throw new E2eeError(message);
};
/** End-to-end encryption for one keyed token: seals what it sends, opens what it reads. */
export class KeyedSession {
  readonly seed: string;
  readonly fingerprint: string;
  /** File keys learned from uploads and opened records, by file ID. */
  readonly files = new Map<string, FileAttachment>();
  #directory: () => Promise<KeyDirectory>;
  #state?: Promise<State>;
  #loaded = 0;
  #options: KeyedOptions;
  /** Record IDs → their team: set at send time or from a verified envelope's `ctx.team` only. */
  #teams = new Map<string, string>();
  /** Team chats: heads verified per card, heads verified people's items vouched for, and heads items named that the chain lacked. */
  #pins = new Map<string, { version: number; hash: string }>();
  #vouched = new Set<string>();
  /** The newest chat policy version a verified item named; it is refetched, never trusted. */
  #policySeen = 0;
  #unknown = new Map<string, Set<string>>();
  constructor(
    seed: string,
    fingerprint: string,
    directory: () => Promise<KeyDirectory>,
    options: KeyedOptions = {},
  ) {
    this.seed = seed;
    this.fingerprint = fingerprint;
    this.#directory = directory;
    this.#options = { ...options };
  }
  /** The workspace pin this session holds, if its token belongs to a team workspace. */
  get pin(): WorkspacePin | undefined {
    return this.#options.pin;
  }
  /**
   * The verified key directory, fetched once; `refresh` refetches at most every 10 s, `force`
   * at once (after `409 E2EE_STALE_KEY`).
   */
  state(refresh: boolean | 'force' = false): Promise<State> {
    const due = refresh === 'force' || (refresh && Date.now() - this.#loaded > 10_000);
    if (!this.#state || due) {
      this.#loaded = Date.now();
      const next = this.#load();
      this.#state = next;
      next.catch(() => {
        if (this.#state === next) this.#state = undefined;
      });
    }
    return this.#state;
  }
  async #load(): Promise<State> {
    const [directory, me] = await Promise.all([this.#directory(), e2ee.keySet(this.seed)]);
    if (directory.workspace) return this.#loadWorkspace(directory, me);
    if (this.#options.pin)
      fail('This token belongs to a team workspace, but the server sent none.');
    if (!directory.account)
      fail(
        'End-to-end encryption is not set up for this account yet. Open Herald on a signed-in device first.',
      );
    const info = await e2ee.verifyAccount(directory.account!, this.fingerprint);
    const account = directory.account!.statement.account;
    const signers = new Map<string, string>(),
      kids = new Map<string, string>(),
      boxes = new Map<string, string>();
    for (const cert of directory.certificates) {
      const checked = await e2ee.verifyCertificate(cert, info.identity, account).catch(() => {});
      if (!checked) continue;
      signers.set(checked.kid, checked.sign);
      boxes.set(checked.kid, checked.box);
      kids.set(cert.integrationId, checked.kid);
    }
    if (signers.get(me.kid) !== me.signPub)
      fail("This token's key is not certified for the account.");
    return {
      directory,
      account,
      me,
      identity: info.identity,
      identityKid: info.signerKid,
      inbox: { kid: info.inboxKid, box: info.inbox },
      signers,
      kids,
      boxes,
      certs: new Map(),
      agents: new Map(),
    };
  }
  /** A team workspace: chain and roster under the pinned root, member-certified integrations. */
  async #loadWorkspace(directory: KeyDirectory, me: KeySet): Promise<State> {
    const ws = await e2ee.verifyWorkspace(directory.workspace!, this.fingerprint, {
      pin: this.#options.pin,
    });
    const signers = new Map<string, string>(),
      kids = new Map<string, string>(),
      boxes = new Map<string, string>(),
      certs = new Map<string, CheckedCertificate>(),
      agents = new Map<string, CheckedCertificate>();
    for (const cert of directory.certificates) {
      const checked = await e2ee.verifyWorkspaceCertificate(cert, ws).catch(() => {});
      if (!checked) continue;
      signers.set(checked.kid, checked.sign);
      boxes.set(checked.kid, checked.box);
      kids.set(cert.integrationId, checked.kid);
      certs.set(checked.kid, checked);
      agents.set(cert.integrationId, checked);
    }
    // A certificate newer than the roster fails above, so a server cannot roll this token back.
    const mine = certs.get(me.kid);
    if (mine?.sign !== me.signPub) fail("This token's key is not certified for the workspace.");
    const pin = this.#options.pin;
    if (!pin || pin.epoch !== ws.pin.epoch || pin.n !== ws.pin.n)
      this.#setPin({ ...ws.pin, ...(pin?.policy !== undefined && { policy: pin.policy }) });
    const self = [...kids].find(([, kid]) => kid === me.kid)?.[0];
    return {
      directory,
      account: ws.workspace,
      me,
      identity: ws.head.identity,
      identityKid: ws.head.signerKid,
      inbox: { kid: ws.head.boxKid, box: ws.head.box },
      signers,
      kids,
      boxes,
      ws,
      certs,
      mine,
      ...(self && { self: 'a:' + self }),
      agents,
    };
  }
  #setPin(pin: WorkspacePin) {
    this.#options.pin = pin;
    this.#options.onPin?.(pin);
  }
  /** The team workspace this token belongs to, or undefined for a personal account. */
  async workspace(): Promise<WorkspaceInfo | undefined> {
    const { ws, mine } = await this.state();
    if (!ws || !mine) return undefined;
    const team = (id: string) => ({ id, slug: ws.teams.get(id)!.slug });
    return {
      id: ws.workspace,
      fingerprint: this.fingerprint,
      epoch: ws.epoch,
      teams: mine.teams.map(team),
      allTeams: [...ws.teams.keys()].map(team),
      members: [...ws.members.values()].map((m) => ({ id: m.user, name: m.name })),
    };
  }
  /** A team id from an id or slug, among this connection's teams; its default when omitted. */
  #team(s: State, wanted?: string): string | undefined {
    if (!s.ws) return wanted === undefined ? undefined : fail('Teams need a team workspace token.');
    if (wanted === undefined) return s.mine!.teams[0];
    const id = s.ws.teams.has(wanted)
      ? wanted
      : [...s.ws.teams.values()].find((t) => t.slug === wanted)?.id;
    if (!id) return fail(`Unknown team ${wanted}.`);
    if (!s.mine!.teams.includes(id)) return fail(`This connection may not address team ${wanted}.`);
    return id;
  }
  /** Team records seal to the team's current key; personal ones to the account inbox. */
  #to = (s: State, team?: string): RecipientKey[] => {
    const me = { kid: s.me.kid, box: s.me.boxPub };
    if (!s.ws) return [s.inbox, me];
    const t = (team && s.ws.teams.get(team)) || fail('Unknown team.');
    if (!s.mine!.teams.includes(team!)) fail('This connection may not address the team.');
    return [{ kid: t.kid, box: t.box }, me];
  };
  /** A record's team; `record` loads it when this session has not opened it yet. */
  async teamOf(id: string, record?: () => Promise<CardRecord>): Promise<string | undefined> {
    const s = await this.state();
    if (!s.ws) return undefined;
    if (!this.#teams.has(id) && record) await this.openCard(await record());
    return this.#teams.get(id) ?? fail('The record has no team.');
  }
  /** Opens `env` if exactly the kid `signer` picks signed it; a new certificate triggers a refetch. */
  async #open<T extends Payload>(
    env: SealedEnvelope,
    expect: Record<string, string | number | undefined> & { t: string },
    signer: SignerOf,
  ): Promise<T> {
    let s = await this.state();
    if (signer(s, env) !== env.from) s = await this.state(true);
    const kid = signer(s, env);
    const ws = s.ws;
    if (ws && typeof expect.team !== 'string') fail('The record has no team.');
    const key = ws
      ? kid === env.from && kid
        ? e2ee.workspaceSigner(ws, s.certs, env.ctx, kid)
        : undefined
      : kid === s.identityKid
        ? s.identity
        : kid && s.signers.get(kid);
    if (!ws) delete expect.team;
    return e2ee.open<T>(env, {
      recipients: [s.me],
      signers: (from) => (from === kid && key) || undefined,
      expect: { ...expect, account: s.account },
    });
  }
  /** The account identity, or in a team workspace the member named by `ctx.member`. */
  static #identity: SignerOf = (s, env) =>
    s.ws ? s.ws.members.get(String(env?.ctx.member))?.kid : s.identityKid;
  #learn(files: FileAttachment[] = []) {
    for (const file of files) if (file.key) this.files.set(file.id, file);
  }
  /** A card key's keyed digest, which the server stores, and the card ID derived from it. */
  async cardKey(key: string): Promise<{ key: string; id: string }> {
    if (typeof key !== 'string' || !key || key.length > 200)
      fail('A card key is 1 to 200 characters.');
    const secret = await hkdf(bytesOf(this.seed, 32), 'herald/e2ee/v1 card');
    const digest = await hmac(secret, utf8(canon({ key })));
    const raw = (await hmac(secret, utf8('id'), digest)).slice(0, 16);
    raw[6] = (raw[6]! & 0x0f) | 0x80; // UUID version 8
    raw[8] = (raw[8]! & 0x3f) | 0x80;
    const hex = [...raw].map((b) => b.toString(16).padStart(2, '0')).join('');
    const id = [0, 8, 12, 16, 20, 32].reduce<string[]>(
      (parts, at, i, all) => (i ? [...parts, hex.slice(all[i - 1], at)] : parts),
      [],
    );
    return { key: e2ee.b64u.encode(digest), id: id.join('-') };
  }
  /** The signing key of a card member principal, if it may sign for the envelope's team. */
  #signKey(
    s: State,
    principal: string,
    env: SealedEnvelope,
  ): { kid: string; sign: string } | undefined {
    const id = principal.slice(2);
    const team = env.ctx.team;
    if (principal.startsWith('a:')) {
      const kid = s.kids.get(id);
      if (!kid) return undefined;
      if (!s.ws) return { kid, sign: s.signers.get(kid)! };
      const cert = s.certs.get(kid);
      return cert?.teams.includes(team as string) ? { kid, sign: cert.sign } : undefined;
    }
    if (!principal.startsWith('h:')) return undefined;
    if (!s.ws) return id === s.account ? { kid: s.identityKid, sign: s.identity } : undefined;
    const member = s.ws.members.get(id);
    return member?.teams.includes(team as string)
      ? { kid: member.kid, sign: member.identity }
      : undefined;
  }
  /** Opens `env` if the card member `principal` signed it; a new key triggers one refetch. */
  async #openFrom<T extends Payload>(
    env: SealedEnvelope,
    expect: Record<string, string | number | undefined> & { t: string },
    principal: string,
  ): Promise<T> {
    let s = await this.state();
    if (this.#signKey(s, principal, env)?.kid !== env.from) s = await this.state(true);
    const key = this.#signKey(s, principal, env);
    if (s.ws && typeof expect.team !== 'string') fail('The record has no team.');
    if (!s.ws) delete expect.team;
    return e2ee.open<T>(env, {
      recipients: [s.me],
      signers: (from) => (key && from === key.kid ? key.sign : undefined),
      expect: { ...(expect as Record<string, string | number>), t: expect.t, account: s.account },
    });
  }
  /** Files with their keys: given keys, else keys this session uploaded or opened. */
  fileKeys(files: FileAttachment[] = []): CardFile[] {
    return files.map((file) => {
      const known = { ...this.files.get(file.id), ...file };
      if (!known.key) fail(`File ${file.id} was not uploaded by this keyed client.`);
      return fileSchema.parse(known);
    });
  }
  #seal = async (
    s: State,
    payload: Payload,
    ctx: Record<string, string | number> & { t: string },
    team: string | undefined,
    limit: number,
    chat?: ChatCard,
  ) => {
    if (utf8(JSON.stringify(payload)).length > limit)
      throw new HeraldError(`Content is larger than ${limit} bytes.`, 413);
    let to: RecipientKey[];
    if (chat) {
      // Team chats seal to the verified head's members and observers, never to a team key.
      const dir = await this.#chats(s);
      const c = await this.#chain(s, chat);
      if (!c.listed.includes(s.self!)) fail('This connection is not a member of the chat.');
      for (const h of this.#unknown.get(chat.id) ?? []) if (!c.heads.has(h)) fail(CHAT_CUT);
      ctx = { ...ctx, head: c.tip, ...(ctx.t !== 'chatlive' && { policy: this.pin?.policy ?? 0 }) };
      to = e2ee.chatRecipients(dir, c.head, c.listed);
    } else to = this.#to(s, team);
    return e2ee.seal({
      payload,
      ctx: { ...ctx, account: s.account, ...(team ? { team } : {}) },
      signer: s.me,
      to,
    });
  };
  /**
   * A team chat's verified chain, and the members the server lists (within its head). `read`
   * skips vouching, which only sending needs; rollback, fork and signatures are always checked.
   */
  async #chain(s: State, card: ChatCard, read = false) {
    const chain = card.chain ?? fail('The chat has no head.');
    const ref = {
      id: card.id,
      owner: card.owner ?? fail('The chat has no owner.'),
      team: card.team ?? fail('The record has no team.'),
    };
    const c = await e2ee.verifyChatCard(e2ee.chatDirectory(s.ws!, s.agents), ref, chain, {
      pin: this.#pins.get(card.id),
      vouched: (h, by) => read || by.some((p) => this.#vouched.has(`${card.id} ${h} ${p}`)),
    });
    const pins = {
      get: (id: string) => this.#pins.get(id),
      set: (id: string, pin: { version: number; hash: string }) =>
        !read && !card.draft && this.#pins.set(id, pin),
    };
    await e2ee.checkPin(pins, card.id, chain, c.tip);
    const listed = [ref.owner, ...(card.members ?? [])];
    if (listed.some((p) => !c.head.members.includes(p)))
      fail('The server lists a chat member its head does not.');
    return { ...c, listed };
  }
  #policies = new WeakMap<State, Promise<ChatDirectory>>();
  /**
   * Team chat recipients under the chat policy in force, fetched once per key load: signed by the
   * current head, never below the pinned floor (which it raises).
   */
  #chats(s: State): Promise<ChatDirectory> {
    let dir = this.#policies.get(s);
    if (!dir) {
      dir = (async () => {
        const pin = this.#options.pin;
        const signed = await this.#options.policy?.().catch(() => null);
        const policy = await e2ee.verifyChatPolicy(s.ws!, signed?.policy, pin?.policy ?? 0);
        if (pin && policy && policy.version > (pin.policy ?? 0))
          this.#setPin({ ...pin, policy: policy.version });
        return e2ee.chatDirectory(s.ws!, s.agents, policy);
      })();
      this.#policies.set(s, dir);
      dir.catch(() => this.#policies.delete(s));
    }
    return dir;
  }
  #teamChat = (s: State, card: { kind?: CardKind }) => !!s.ws && card.kind === 'chat';
  /**
   * `card` with its team when it is a team chat. Otherwise a team card must have a verified state,
   * which binds its kind: a server serving a chat as another kind cannot get it sealed to a team key.
   */
  #chatOf(s: State, card: ChatCard, team: string | undefined) {
    if (this.#teamChat(s, card)) return { ...card, team };
    if (s.ws && !card.draft && !card.state)
      fail('The card state is not verified, so its kind is not either.');
  }
  /** Checks a team chat envelope's signer is on the head it names, which the chain must hold. */
  #onHead(card: ChatCard, heads: Map<string, string[]>, env: SealedEnvelope, sender: string) {
    const head = String(env.ctx.head);
    const members = heads.get(head);
    if (!members) {
      this.#unknown.set(card.id, (this.#unknown.get(card.id) ?? new Set()).add(head));
      fail(CHAT_CUT);
    }
    if (!members!.includes(sender)) fail('The sender is not on that chat head.');
  }
  /**
   * Signs a team chat's next head listing `members`, or this connection's removal (`leave`): on
   * a card without a chain, its first head with this connection as owner.
   */
  async signHead(card: ChatCard, members: string[] | 'leave'): Promise<SignedChatHead> {
    const s = await this.state();
    if (!s.ws || !s.self) fail('Signed heads are for team chats.');
    let head: e2ee.ChatHead;
    if (card.chain?.length) {
      const tip = (await this.#chain(s, card)).head;
      const next = members === 'leave' ? tip.members.filter((m) => m !== s.self) : members;
      head = await e2ee.nextChatHead(tip, next);
    } else if (members === 'leave') return fail('The chat has no head.');
    else {
      const team = this.#teams.get(card.id) ?? this.#team(s, card.team)!;
      this.#teams.set(card.id, team);
      head = e2ee.firstChatHead({ id: card.id, owner: s.self!, team }, members);
    }
    return e2ee.signChatHead({ account: s.account, principal: s.self!, signer: s.me }, head);
  }
  /** Whether `card` is a team chat, sealed per member under signed heads. */
  async teamChat(card: { kind?: CardKind }): Promise<boolean> {
    return this.#teamChat(await this.state(), card);
  }
  /** Rereads the key directory and chat policy now, as after 409 `CHAT_STALE`. */
  async refresh(): Promise<void> {
    await this.state('force');
  }
  /** Checks a state against its kind and adds the keys of its files; 400 when it does not fit. */
  cardState(kind: CardKind, input: unknown): CardState {
    try {
      const raw = input as CardState;
      return parseCardState(kind, raw?.files ? { ...raw, files: this.fileKeys(raw.files) } : raw);
    } catch (error) {
      if (error instanceof E2eeError) throw error;
      throw new HeraldError((error as Error).message, 400);
    }
  }
  /**
   * Seals a card's state (`ctx.t = "card"`) after checking it against its kind. `team` is an ID
   * or slug; a new card takes the connection's default team.
   */
  async sealCard(
    card: ChatCard & { kind: CardKind },
    input: unknown,
  ): Promise<{ sealed: SealedEnvelope; files: string[]; team?: string; state: CardState }> {
    const s = await this.state();
    const state = this.cardState(card.kind, input);
    const team = this.#teams.get(card.id) ?? this.#team(s, card.team);
    if (team) this.#teams.set(card.id, team);
    const chat = this.#chatOf(s, card, team);
    const ctx: Record<string, string> & { t: string } = chat
      ? { t: 'chatcard', id: card.id }
      : { t: 'card', id: card.id, kind: card.kind };
    const sealed = await this.#seal(s, state, ctx, team, cardLimits.stateBytes, chat);
    return { sealed, files: (state.files || []).map((f) => f.id), team, state };
  }
  /**
   * Opens a card record: its state is checked against the kind and its owner's signature.
   * Failures leave `state` out and flag the view `locked` or `unverified`.
   */
  async openCard(record: CardRecord): Promise<CardView> {
    const { state, ...meta } = record;
    const view: CardView = { ...meta, e2ee: true };
    try {
      const { ws, mine } = await this.state();
      if (!state) fail('The card has no sealed state.');
      if (ws && !mine!.teams.includes(record.team as string))
        fail('The card is outside the teams this connection is certified for.');
      const chat = ws && record.kind === 'chat';
      if (chat) {
        const { heads } = await this.#chain(await this.state(), record, true);
        if (!heads.has(String(state!.ctx.head))) fail(CHAT_CUT);
      }
      const expect = chat
        ? { t: 'chatcard', id: record.id, team: record.team }
        : { t: 'card', id: record.id, kind: record.kind, team: record.team };
      const opened = await this.#openFrom(state!, expect, record.owner);
      const parsed = cardStateSchemaFor(record.kind).safeParse(opened);
      if (!parsed.success) fail('Malformed card state.');
      this.#learn(parsed.data!.files);
      if (ws) this.#teams.set(record.id, record.team!);
      return { ...view, state: parsed.data };
    } catch (error) {
      if (!(error instanceof E2eeError)) throw error;
      return { ...view, [error.message === NO_ENTRY ? 'locked' : 'unverified']: true };
    }
  }
  /** Seals an item for a card this session opened or created (`ctx.t = "item"`). */
  async sealItem(
    card: ChatCard & { kind: CardKind },
    kind: ItemKind,
    payload: Payload,
    id: string = crypto.randomUUID(),
  ): Promise<{ id: string; kind: ItemKind; sealed: SealedEnvelope; files: string[] }> {
    const s = await this.state();
    const schema = itemSchema(kind);
    const withFiles = payload.files
      ? { ...payload, files: this.fileKeys(payload.files as FileAttachment[]) }
      : payload;
    const parsed = schema.safeParse(withFiles);
    if (!parsed.success) throw new HeraldError(z.prettifyError(parsed.error), 400);
    const team = this.#teams.get(card.id) ?? (s.ws ? this.#team(s, card.team) : undefined);
    const chat = this.#chatOf(s, card, team);
    const ctx = { t: chat ? 'chatitem' : 'item', card: card.id, id, kind };
    const data = parsed.data as Payload;
    const sealed = await this.#seal(s, data, ctx, team, cardLimits.itemBytes, chat);
    const files = ((parsed.data as { files?: CardFile[] }).files || []).map((f) => f.id);
    return { id, kind, sealed, files };
  }
  /**
   * Opens an item of an opened card. Events, answers and declines must come from a person, logs
   * and rows from the card's owner. Answers and declines name the request's `round`: one to an
   * earlier round opens flagged `earlier`; one to this round must fit the request.
   */
  async openItem(card: CardView, record: ItemRecord): Promise<ItemView> {
    const { sealed, ...meta } = record;
    const view: ItemView = { ...meta, e2ee: true };
    if (!sealed) return view;
    try {
      if (record.card !== card.id) fail('The item belongs to another card.');
      if (personItemKinds.includes(record.kind) && !record.sender.startsWith('h:'))
        fail('Only a person sends this item.');
      if (ownerItemKinds.includes(record.kind) && record.sender !== card.owner)
        fail("Only the card's owner sends this item.");
      const s = await this.state();
      const chat = this.#teamChat(s, card) ? await this.#chain(s, card, true) : undefined;
      const expect = {
        t: chat ? 'chatitem' : 'item',
        card: card.id,
        id: record.id,
        kind: record.kind,
        team: card.team,
      };
      const opened = await this.#openFrom(sealed, expect, record.sender);
      if (chat) {
        this.#onHead(card, chat.heads, sealed, record.sender);
        // A person's verified item vouches for its head. A newer policy it names is refetched;
        // only that policy's verified signature raises the floor.
        if (record.sender.startsWith('h:')) {
          this.#vouched.add(`${card.id} ${String(sealed.ctx.head)} ${record.sender}`);
          const seen = Number(sealed.ctx.policy);
          if (seen > Math.max(this.pin?.policy ?? 0, this.#policySeen)) {
            this.#policySeen = seen;
            this.#state = undefined;
          }
        }
      }
      const parsed = itemSchema(record.kind).safeParse(opened);
      if (!parsed.success) fail('Malformed item.');
      const payload = parsed.data as ItemPayload;
      const answers = record.kind === 'answer' || record.kind === 'decline';
      const earlier = answers && (payload as { request?: string }).request !== card.state?.round;
      if (record.kind === 'answer' && !earlier && !fits(card.state, payload as CardEvent))
        fail('The answer does not match the request.');
      this.#learn((payload as { files?: CardFile[] }).files);
      return { ...view, payload, ...(earlier && { earlier: true }) };
    } catch (error) {
      if (!(error instanceof E2eeError)) throw error;
      return { ...view, [error.message === NO_ENTRY ? 'locked' : 'unverified']: true };
    }
  }
  /** Seals a live frame's payload: a data patch on state revision `rev`, or presence. */
  async sealLive(card: ChatCard, rev: number, payload: Payload) {
    const s = await this.state();
    const team = this.#teams.get(card.id) ?? (s.ws ? this.#team(s, card.team) : undefined);
    const chat = this.#chatOf(s, card, team);
    const ctx = { t: chat ? 'chatlive' : 'live', card: card.id, rev };
    return this.#seal(s, payload, ctx, team, cardLimits.liveBytes, chat);
  }
  /** Opens a live frame from card member `from`. */
  async openLive(card: CardView, frame: { from: string; rev?: number; sealed: SealedEnvelope }) {
    const s = await this.state();
    const chat = this.#teamChat(s, card) ? await this.#chain(s, card, true) : undefined;
    const t = chat ? 'chatlive' : 'live';
    const expect = { t, card: card.id, rev: frame.rev ?? 0, team: card.team };
    const opened = await this.#openFrom(frame.sealed, expect, frame.from);
    if (chat) this.#onHead(card, chat.heads, frame.sealed, frame.from);
    return opened;
  }
  /** A secret field's text, or a secret file field's attachments (their keys are learned). */
  async openSecret(
    message: string,
    field: string,
    env: SealedEnvelope,
    record?: () => Promise<CardRecord>,
  ): Promise<string | FileAttachment[]> {
    const expect = { t: 'secret', message, field, team: await this.teamOf(message, record) };
    const { value, files } = await this.#open(env, expect, KeyedSession.#identity);
    if (typeof value === 'string') return value;
    const list = fileList.safeParse(files);
    if (!files || !list.success || !list.data!.length) fail('Malformed secret.');
    this.#learn(list.data);
    return list.data!;
  }
  /** Checks that the account identity signed a claimed secret receiver's one-time key. */
  async checkReceiver<
    R extends { claimId?: string; publicKey?: unknown; sig?: string; member?: string },
  >(message: string, receiver: R, record?: () => Promise<CardRecord>): Promise<R> {
    if (!receiver.claimId || !receiver.publicKey) return receiver;
    if (!receiver.sig) fail('The secret receiver is not signed by the account.');
    const { identity, ws } = await this.state();
    const { claimId, publicKey, member } = receiver;
    if (!ws) {
      await e2ee.verifyReceiver(receiver.sig!, identity, { message, claimId, publicKey });
      return receiver;
    }
    // A team member of the request's team claims it, signing with their personal identity.
    const signer = e2ee.teamMember(ws, member, await this.teamOf(message, record));
    await e2ee.verifyReceiver(receiver.sig!, signer.identity, {
      message,
      claimId,
      publicKey,
      member,
    });
    return receiver;
  }
}
