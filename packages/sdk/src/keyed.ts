import { z } from 'zod';
import * as e2ee from './e2ee/index.js';
import {
  E2eeError,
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
  panelLimits,
  panelStateSchemaFor,
  parsePanelState,
  personItemKinds,
  type Attachment,
  type ItemKind,
  type ItemPayload,
  type ItemRecord,
  type ItemView,
  type KeyDirectory,
  type PanelEvent,
  type PanelFile,
  type PanelRecord,
  type PanelState,
  type PanelType,
  type PanelView,
} from './schema/index.js';
import { HeraldError } from './http.js';
import { canon } from './e2ee/canon.js';
import { hkdf, hmac } from './e2ee/hash.js';
import { bytesOf, utf8 } from './e2ee/bytes.js';
/** An attachment with its file key; keyed uploads return one and opened panels carry them. */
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
};
export type KeyedOptions = {
  /** The newest workspace chain head and roster this token verified; older ones are refused. */
  pin?: WorkspacePin;
  /** Called when a newer pin was verified, to store it with the token. */
  onPin?: (pin: WorkspacePin) => void;
};
type Payload = Record<string, unknown>;
/** Picks the one kid allowed to sign an envelope, from the verified directory. */
type SignerOf = (s: State, env?: SealedEnvelope) => string | undefined;
const NO_ENTRY = 'No recipient entry for these keys.';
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
  /** The newest chat policy version verified, kept in the pin so a server cannot roll it back. */
  #policyVersion: number;
  /** The newest version a human member signed into a message; trusted only once verified. */
  #policyClaim = 0;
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
    this.#policyVersion = options.pin?.policy ?? 0;
  }
  /** A version a member signed that no verified policy reaches yet, or 0: refetch the policy. */
  get policyClaim(): number {
    return this.#policyClaim > this.#policyVersion ? this.#policyClaim : 0;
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
      certs = new Map<string, CheckedCertificate>();
    for (const cert of directory.certificates) {
      const checked = await e2ee.verifyWorkspaceCertificate(cert, ws).catch(() => {});
      if (!checked) continue;
      signers.set(checked.kid, checked.sign);
      boxes.set(checked.kid, checked.box);
      kids.set(cert.integrationId, checked.kid);
      certs.set(checked.kid, checked);
    }
    // A certificate newer than the roster fails above, so a server cannot roll this token back.
    const mine = certs.get(me.kid);
    if (mine?.sign !== me.signPub) fail("This token's key is not certified for the workspace.");
    const pin = this.#options.pin;
    if (!pin || pin.epoch !== ws.pin.epoch || pin.n !== ws.pin.n)
      this.#setPin({ ...ws.pin, ...(pin?.policy !== undefined && { policy: pin.policy }) });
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
    };
  }
  #setPin(pin: WorkspacePin) {
    this.#options.pin = pin;
    this.#options.onPin?.(pin);
  }
  /**
   * This connection's verified view of chat principals, for sealing and opening rooms. `policy`
   * is the team's signed chat policy; while its read setting is on, rooms also seal to key holders.
   */
  async chatKeys(
    refresh: boolean | 'force' = false,
    policy?: e2ee.SignedChatPolicy | null,
  ): Promise<e2ee.ChatKeys> {
    const s = await this.state(refresh);
    const ws = s.ws;
    const verified = ws && (await e2ee.verifyChatPolicy(ws, policy, this.#policyVersion));
    if (verified && verified.version > this.#policyVersion) {
      this.#policyVersion = verified.version;
      if (this.#options.pin) this.#setPin({ ...this.#options.pin, policy: verified.version });
    }
    // A member signed a newer version than the server can show: `adminRead` is off till it can.
    const observers =
      verified?.adminRead && verified.version >= this.#policyClaim
        ? [...ws!.members.values()]
            .filter((m) => m.caps.includes('keys'))
            .map((m) => ({ kid: m.inboxKid, box: m.inbox }))
        : [];
    const id = [...s.kids].find(([, kid]) => kid === s.me.kid)?.[0];
    if (!id) fail("This token's key is not certified.");
    const user = (p: string) => (s.ws ? s.ws.members.get(p.slice(2)) : undefined);
    const owner = (p: string) => !s.ws && p === 'h:' + s.account;
    const agent = (p: string) => (p.startsWith('a:') ? s.kids.get(p.slice(2)) : undefined);
    return {
      account: s.account,
      principal: 'a:' + id,
      signer: s.me,
      openers: [s.me],
      observers: () => observers,
      policy: this.#policyVersion,
      sawPolicy: (v: number) => {
        this.#policyClaim = Math.max(this.#policyClaim, v);
      },
      ...(ws && { teamsOf: (p: string) => s.certs.get(agent(p) ?? '')?.teams }),
      recipient: (p) => {
        const kid = agent(p);
        if (kid) return s.boxes.has(kid) ? { kid, box: s.boxes.get(kid)! } : undefined;
        const member = user(p);
        return member
          ? { kid: member.inboxKid, box: member.inbox }
          : owner(p)
            ? s.inbox
            : undefined;
      },
      verifier: (p) => {
        const kid = agent(p);
        if (kid) return { kid, sign: s.signers.get(kid)! };
        const member = user(p);
        return member
          ? { kid: member.kid, sign: member.identity }
          : owner(p)
            ? { kid: s.identityKid, sign: s.identity }
            : undefined;
      },
    };
  }
  /** Who sees this connection's presence: the account's person, or the member who certified it. */
  async owner(): Promise<string> {
    const s = await this.state();
    if (!s.ws) return 'h:' + s.account;
    return s.mine?.by ? 'h:' + s.mine.by : fail('This connection has no certifying member.');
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
  async teamOf(id: string, record?: () => Promise<PanelRecord>): Promise<string | undefined> {
    const s = await this.state();
    if (!s.ws) return undefined;
    if (!this.#teams.has(id) && record) await this.openPanel(await record());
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
  /** A panel key's keyed digest, which the server stores, and the panel ID derived from it. */
  async panelKey(key: string): Promise<{ key: string; id: string }> {
    if (typeof key !== 'string' || !key || key.length > 200)
      fail('A panel key is 1 to 200 characters.');
    const secret = await hkdf(bytesOf(this.seed, 32), 'herald/e2ee/v1 panel');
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
  /** The signing key of a panel member principal, if it may sign for the envelope's team. */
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
  /** Opens `env` if the panel member `principal` signed it; a new key triggers one refetch. */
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
  fileKeys(files: FileAttachment[] = []): PanelFile[] {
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
  ) => {
    if (utf8(JSON.stringify(payload)).length > limit)
      throw new HeraldError(`Content is larger than ${limit} bytes.`, 413);
    return e2ee.seal({
      payload,
      ctx: { ...ctx, account: s.account, ...(team ? { team } : {}) },
      signer: s.me,
      to: this.#to(s, team),
    });
  };
  /** Checks a state against its type and adds the keys of its files; 400 when it does not fit. */
  panelState(type: PanelType, input: unknown): PanelState {
    try {
      const raw = input as PanelState;
      return parsePanelState(type, raw?.files ? { ...raw, files: this.fileKeys(raw.files) } : raw);
    } catch (error) {
      if (error instanceof E2eeError) throw error;
      throw new HeraldError((error as Error).message, 400);
    }
  }
  /**
   * Seals a panel's state (`ctx.t = "panel"`) after checking it against its type. `team` is an ID
   * or slug; a new panel takes the connection's default team.
   */
  async sealPanel(
    panel: { id: string; type: PanelType; team?: string },
    input: unknown,
  ): Promise<{ sealed: SealedEnvelope; files: string[]; team?: string; state: PanelState }> {
    const s = await this.state();
    const state = this.panelState(panel.type, input);
    const team = this.#teams.get(panel.id) ?? this.#team(s, panel.team);
    if (team) this.#teams.set(panel.id, team);
    const ctx = { t: 'panel', id: panel.id, type: panel.type };
    const sealed = await this.#seal(s, state, ctx, team, panelLimits.stateBytes);
    return { sealed, files: (state.files || []).map((f) => f.id), team, state };
  }
  /**
   * Opens a panel record: its state is checked against the type and its owner's signature.
   * Failures leave `state` out and flag the view `locked` or `unverified`.
   */
  async openPanel(record: PanelRecord): Promise<PanelView> {
    const { state, ...meta } = record;
    const view: PanelView = { ...meta, e2ee: true };
    try {
      const { ws, mine } = await this.state();
      if (!state) fail('The panel has no sealed state.');
      if (ws && !mine!.teams.includes(record.team as string))
        fail('The panel is outside the teams this connection is certified for.');
      const expect = { t: 'panel', id: record.id, type: record.type, team: record.team };
      const opened = await this.#openFrom(state!, expect, record.owner);
      const parsed = panelStateSchemaFor(record.type).safeParse(opened);
      if (!parsed.success) fail('Malformed panel state.');
      this.#learn(parsed.data!.files);
      if (ws) this.#teams.set(record.id, record.team!);
      return { ...view, state: parsed.data };
    } catch (error) {
      if (!(error instanceof E2eeError)) throw error;
      return { ...view, [error.message === NO_ENTRY ? 'locked' : 'unverified']: true };
    }
  }
  /** Seals an item for a panel this session opened or created (`ctx.t = "item"`). */
  async sealItem(
    panel: { id: string; type: PanelType; team?: string },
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
    const team = this.#teams.get(panel.id) ?? (s.ws ? this.#team(s, panel.team) : undefined);
    const ctx = { t: 'item', panel: panel.id, id, kind };
    const sealed = await this.#seal(s, parsed.data as Payload, ctx, team, panelLimits.itemBytes);
    const files = ((parsed.data as { files?: PanelFile[] }).files || []).map((f) => f.id);
    return { id, kind, sealed, files };
  }
  /**
   * Opens an item of an opened panel. Events, answers and declines must come from a person, logs
   * and rows from the panel's owner; an answer must fit the request it answers.
   */
  async openItem(panel: PanelView, record: ItemRecord): Promise<ItemView> {
    const { sealed, ...meta } = record;
    const view: ItemView = { ...meta, e2ee: true };
    try {
      if (record.panel !== panel.id) fail('The item belongs to another panel.');
      if (personItemKinds.includes(record.kind) && !record.sender.startsWith('h:'))
        fail('Only a person sends this item.');
      if (ownerItemKinds.includes(record.kind) && record.sender !== panel.owner)
        fail("Only the panel's owner sends this item.");
      const expect = {
        t: 'item',
        panel: panel.id,
        id: record.id,
        kind: record.kind,
        team: panel.team,
      };
      const opened = await this.#openFrom(sealed, expect, record.sender);
      const parsed = itemSchema(record.kind).safeParse(opened);
      if (!parsed.success) fail('Malformed item.');
      const payload = parsed.data as ItemPayload;
      if (record.kind === 'answer' && !fits(panel.state, payload as PanelEvent))
        fail('The answer does not match the request.');
      this.#learn((payload as { files?: PanelFile[] }).files);
      return { ...view, payload };
    } catch (error) {
      if (!(error instanceof E2eeError)) throw error;
      return { ...view, [error.message === NO_ENTRY ? 'locked' : 'unverified']: true };
    }
  }
  /** Seals a live frame's payload: a data patch on state revision `rev`, or presence. */
  async sealLive(panel: { id: string; team?: string }, rev: number, payload: Payload) {
    const s = await this.state();
    const team = this.#teams.get(panel.id) ?? (s.ws ? this.#team(s, panel.team) : undefined);
    return this.#seal(s, payload, { t: 'live', panel: panel.id, rev }, team, panelLimits.liveBytes);
  }
  /** Opens a live frame from panel member `from`. */
  openLive(panel: PanelView, frame: { from: string; rev?: number; sealed: SealedEnvelope }) {
    const expect = { t: 'live', panel: panel.id, rev: frame.rev ?? 0, team: panel.team };
    return this.#openFrom(frame.sealed, expect, frame.from);
  }
  /** A secret field's text, or a secret file field's attachments (their keys are learned). */
  async openSecret(
    message: string,
    field: string,
    env: SealedEnvelope,
    record?: () => Promise<PanelRecord>,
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
  >(message: string, receiver: R, record?: () => Promise<PanelRecord>): Promise<R> {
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
