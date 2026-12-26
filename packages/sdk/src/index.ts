import WebSocket from 'ws';
import type {
  Account,
  Answers,
  AskInput,
  Attachment,
  Envelope,
  Certificate,
  Integration,
  KeyDirectory,
  MessageSender,
  CardRecord,
  CardTombstone,
  CardView,
  Scope,
  SealedEnvelope,
  MessageInput,
  Wake,
} from './schema/index.js';
import { messageDraft, requestDraft } from './schema/index.js';
import {
  E2eeError,
  fileKey,
  openFile,
  parseToken,
  parseWorkspacePin,
  sealedSize,
  sealFile,
  type WorkspacePin,
} from './e2ee/index.js';
import { AgentsClient } from './agents.js';
import { Chat, type ChatSend } from './chat.js';
import { KeyedSession, type FileAttachment, type WorkspaceInfo } from './keyed.js';
import { HeraldError, parseRetryAfter, readError, readJson, retryDelay, sleep } from './http.js';
import { version } from './version.js';
import { LiveSocket } from './socket.js';
import { Card, type Answer, type CardContext, type CardInit } from './cards.js';
import { idleBody, type UploadData } from './upload.js';
export type {
  Account,
  Answers,
  Attachment,
  Envelope,
  Field,
  Integration,
  ItemKind,
  ItemRecord,
  ItemView,
  KeyDirectory,
  MessageSender,
  CardEvent,
  CardRecord,
  CardState,
  CardStateInput,
  CardStatus,
  CardTombstone,
  CardKind,
  CardView,
  RequestType,
  Scope,
  SessionOptions,
  SessionRequest,
  Size,
  Wake,
} from './schema/index.js';
export { Coalescer, COALESCE_MS, LOG_BATCH_MS, Card } from './cards.js';
export type { Answer, AppendInput, EventOptions, CardInit, CardMeta, CardPatch } from './cards.js';
export { createKeys, seal, unseal } from './schema/crypto.js';
export { chatFileLimits, chatImageLimits, fileTypeOf, htmlPage } from './schema/index.js';
export { HeraldError, parseRetryAfter } from './http.js';
export { E2eeError } from './e2ee/index.js';
export type { FileAttachment, WorkspaceInfo } from './keyed.js';
export type { WorkspacePin } from './e2ee/index.js';
export { Agent, AgentsClient } from './agents.js';
export type { AgentInfo, AgentProfile, AgentStatus } from './agents.js';
export { Chat, foldMessages, shrinkImage } from './chat.js';
export type {
  ChatFile,
  ChatMessage,
  ChatReadOptions,
  ChatSend,
  ChatSettings,
  ChatWaitOptions,
} from './chat.js';
export { backoff, LiveSocket } from './socket.js';
export type { LiveEvent } from './socket.js';
export type { UploadData } from './upload.js';
export { version } from './version.js';
/** `GET /api/ping`: a public liveness check. */
export type Ping = { ok: true; channel: string; version: string };
/** The calling integration token (`GET /token`). */
export type TokenInfo = {
  id: string;
  name: string;
  scopes: Scope[];
  createdAt: string;
  lastUsedAt: string | null;
  account: { email: string; name: string };
};
/** A streamed file download; read `body` once, or call `bytes()`. */
export type FileDownload = {
  name: string;
  type: string;
  size?: number;
  body: ReadableStream<Uint8Array>;
  bytes(): Promise<Uint8Array>;
};
type WithSender<T> = Omit<T, 'as'> & {
  /**
   * Sends as one of this connection's agents: its key, named from `agents.register`, or
   * `{ key, name }`. The name is sealed, so it stays after the agent is unregistered.
   */
  as?: string | MessageSender;
};
/** A message card to send; `as` may name an agent key this client registered. */
export type SendInput = WithSender<MessageInput>;
/** A request card; see `askInputSchema`. */
export type AskRequest = WithSender<AskInput>;
export type WaitOptions = {
  /** Seconds to wait for the answer (default 3600); the request stays open after. */
  timeout?: number;
  signal?: AbortSignal;
};
export type CardQuery = {
  /** Change feed: cards changed after this revision, ascending, 100 per page. */
  after?: number;
  tombstones?: 1;
};
/** Creates a keyed chat card: its title and the other members' principals. */
export type ChatInit = Partial<Pick<CardInit, 'title' | 'data' | 'members' | 'notify'>>;
export type RequestOptions = {
  method?: string;
  idempotencyKey?: string;
  /** @deprecated Use `idempotencyKey`. */
  key?: string;
  signal?: AbortSignal;
  /** `false` returns the first failure, for callers with their own retry policy. */
  retry?: boolean;
  /** Times out only the response headers, so callers can stream long bodies. */
  stream?: boolean;
};
export type UploadOptions = {
  /** Required for streams; arrays and blobs know their size. */
  size?: number;
  /** Seconds without upload progress before aborting (default 60). */
  idleTimeout?: number;
  signal?: AbortSignal;
};
export type SecretReceiver = {
  claimId?: string;
  publicKey?: JsonWebKey;
  received?: boolean;
  /** The account identity's signature over the claim, checked by the client. */
  sig?: string;
  /** Team workspaces: the claiming member, whose personal identity signed. */
  member?: string;
};
export type HeraldOptions = {
  apiKey?: string;
  url?: string;
  maxRetryAfter?: number;
  userAgent?: string;
  /** Sent as `Herald-Workspace`; tokens are bound to one workspace, so this is optional. */
  workspace?: string;
  /**
   * The agent this client acts as (default `HERALD_AGENT`): cards and items it creates carry its
   * key as `sub`, so people's items wake that agent.
   */
  agent?: string;
  /**
   * The newest workspace chain head and roster this token verified, from earlier runs; defaults to
   * `HERALD_PIN` (the pin as JSON). Without one, a fresh client trusts the newest chain and roster
   * the server shows under the token's root (see the e2ee spec's limitations).
   */
  pin?: WorkspacePin;
  /** Called with a newer verified pin, to store it with the token (and in `HERALD_PIN`). */
  onPin?: (pin: WorkspacePin) => void;
};
export function duration(value: number | string): number {
  const match = String(value).match(/^(\d+(?:\.\d+)?)(ms|s|m|h)?$/);
  if (!match) throw new Error('Use seconds or a duration such as 10m.');
  const seconds = Number(match[1]) * { ms: 0.001, s: 1, m: 60, h: 3600 }[match[2] || 's']!;
  if (!Number.isFinite(seconds) || seconds <= 0 || seconds > 86400)
    throw new Error('Duration must be between zero and 24 hours.');
  return seconds;
}
const RETRIES = 2;
const UNKEYED =
  'This token has no end-to-end key. Create a new token in Herald (Settings → Connections) or run herald login.';
const path = (id: string) => encodeURIComponent(id);
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const stale = (error: unknown) =>
  error instanceof HeraldError && error.status === 409 && error.code === 'E2EE_STALE_KEY';
export class Herald {
  readonly base: string;
  readonly apiKey: string;
  /** Longest server Retry-After, in seconds, that a request waits out before failing. */
  readonly maxRetryAfter: number;
  /** Sent as `User-Agent`; defaults to `herald-sdk-ts/<version>`. */
  readonly userAgent: string;
  /** Sent as `Herald-Workspace` when set. */
  readonly workspaceId?: string;
  /** The agent key this client acts as. */
  readonly agent?: string;
  #live?: LiveSocket;
  #keyed?: KeyedSession;
  #agents?: AgentsClient;
  constructor(options: HeraldOptions = {}) {
    this.base = (options.url || process.env.HERALD_URL || 'https://app.herald.run').replace(
      /\/$/,
      '',
    );
    const url = new URL(this.base);
    if (
      url.protocol !== 'https:' &&
      !(url.protocol === 'http:' && ['localhost', '127.0.0.1'].includes(url.hostname))
    )
      throw new Error('Use HTTPS for Herald.');
    if (url.username || url.password || url.search || url.hash || url.pathname !== '/')
      throw new Error('Use a server origin without credentials, path, query or fragment.');
    const token = (
      options.apiKey ||
      process.env.HERALD_API_KEY ||
      process.env.HERALD_TOKEN ||
      ''
    ).trim();
    // Connection tokens are `hdr_<auth>.<seed>.<fingerprint>`; only `hdr_<auth>` leaves the process.
    // Human session tokens carry no key and reach only account, key and connection routes.
    const keyed = token.startsWith('hdr_') || /\.[\w-]{43}\.[\w-]{22}$/.test(token);
    const parsed = keyed ? parseToken(token) : undefined;
    if (parsed && !parsed.seed) throw new E2eeError(UNKEYED);
    this.apiKey = parsed?.auth ?? token;
    if (parsed?.seed)
      this.#keyed = new KeyedSession(
        parsed.seed,
        parsed.fingerprint!,
        () => this.request('/keys'),
        {
          pin:
            options.pin ??
            (process.env.HERALD_PIN ? parseWorkspacePin(process.env.HERALD_PIN) : undefined),
          onPin: options.onPin,
          policy: () => this.request('/chats/policy'),
        },
      );
    this.workspaceId = options.workspace;
    this.agent = options.agent ?? (process.env.HERALD_AGENT || undefined);
    this.maxRetryAfter = options.maxRetryAfter ?? 60;
    this.userAgent = options.userAgent || `herald-sdk-ts/${version}`;
  }
  /** The account safety code the token is pinned to. */
  get fingerprint(): string | undefined {
    return this.#keyed?.fingerprint;
  }
  /** Content is end-to-end encrypted, so content calls need a connection token's key. */
  get #keys(): KeyedSession {
    if (!this.#keyed) throw new E2eeError(UNKEYED);
    return this.#keyed;
  }
  /** What a card handle uses of this client. */
  get #cards(): CardContext {
    return {
      request: (path, body, options) => this.request(path, body, options),
      keys: () => this.#keys,
      live: () => this.live,
      agent: this.agent,
    };
  }
  #headers(extra: Record<string, string> = {}) {
    return {
      Authorization: 'Bearer ' + this.apiKey,
      'User-Agent': this.userAgent,
      'X-Herald-Client': `sdk/${version}`,
      ...(this.workspaceId ? { 'Herald-Workspace': this.workspaceId } : {}),
      ...extra,
    };
  }
  /**
   * The team workspace this token belongs to (id, epoch, the teams it may address), or
   * undefined for a personal account.
   */
  async workspace(): Promise<WorkspaceInfo | undefined> {
    return this.#keys.workspace();
  }
  /** Seals and posts; after `409 E2EE_STALE_KEY` reloads the keys and reseals once. */
  async #sealed<T>(post: () => Promise<T>): Promise<T> {
    try {
      return await post();
    } catch (error) {
      if (!stale(error)) throw error;
      await this.#keys.state('force');
      return post();
    }
  }
  /**
   * Calls `/api/v1` + `path`. Reads and keyed writes retry network errors and 5xx; any request
   * retries a rate limit that sends Retry-After, since the server rejected it unprocessed.
   */
  async request<T>(path: string, body?: unknown, options: RequestOptions = {}): Promise<T> {
    const response = await this.#fetch('/api/v1' + path, body, options);
    return readJson<T>(response, parseRetryAfter(response.headers.get('Retry-After')));
  }
  async #fetch(path: string, body: unknown, options: RequestOptions): Promise<Response> {
    const key = options.idempotencyKey ?? options.key;
    const safe = body === undefined || !!key;
    const retries = options.retry === false ? 0 : RETRIES;
    for (let attempt = 0; ; attempt++) {
      let response: Response;
      const headers = new AbortController();
      const timer = options.stream
        ? setTimeout(() => headers.abort(new Error('Herald request timed out.')), 15000)
        : undefined;
      try {
        response = await fetch(this.base + path, {
          method: options.method || (body === undefined ? 'GET' : 'POST'),
          headers: this.#headers({
            'Content-Type': 'application/json',
            ...(key ? { 'Idempotency-Key': key } : {}),
          }),
          body: body === undefined ? undefined : JSON.stringify(body),
          signal: options.signal ?? (options.stream ? headers.signal : AbortSignal.timeout(15000)),
          redirect: 'manual',
        });
      } catch (error) {
        if (attempt >= retries || options.signal?.aborted || !safe) throw error;
        await sleep(retryDelay(attempt), options.signal);
        continue;
      } finally {
        clearTimeout(timer);
      }
      if (response.status >= 300 && response.status < 400) {
        await response.body?.cancel();
        throw new HeraldError('Herald does not accept API redirects.', response.status);
      }
      const retryAfter = parseRetryAfter(response.headers.get('Retry-After'));
      const retryable =
        response.status === 429 ? safe || retryAfter !== undefined : response.status >= 500 && safe;
      if (retryable && attempt < retries && (retryAfter ?? 0) <= this.maxRetryAfter) {
        await response.body?.cancel();
        await sleep(
          retryAfter === undefined ? retryDelay(attempt) : retryAfter * 1000,
          options.signal,
        );
        continue;
      }
      return response;
    }
  }
  /** Public liveness check: `{ok, channel, version}`; needs no token. */
  async ping(): Promise<Ping> {
    const response = await this.#fetch('/api/ping', undefined, {});
    return readJson<Ping>(response);
  }
  /** The calling token's name, scopes and account. */
  token(): Promise<TokenInfo> {
    return this.request('/token');
  }
  /** Revokes the calling token; later requests with it fail with 401. */
  revokeToken(): Promise<void> {
    return this.request('/token', undefined, { method: 'DELETE' });
  }
  /** Plan, usage and limits of the token's account. */
  account(): Promise<Account> {
    return this.request('/account');
  }
  /** Sends a `message` card: text, or `{title, body, files, media, tags, size}`. */
  async send(input: string | SendInput): Promise<Card> {
    const draft = messageDraft(
      await this.#sender(typeof input === 'string' ? { title: input } : input),
    );
    return this.#create(draft);
  }
  /**
   * Asks the person and waits for the answer: `{action, values}`. Text actions answer with
   * their label as `action`. A decline, withdrawal or expiry rejects with 410.
   */
  async ask<T extends Answers = Answers>(
    input: string | AskRequest,
    options: Omit<AskRequest, 'title'> & WaitOptions = {},
  ): Promise<Answer<T>> {
    const { timeout, signal, ...rest } = options;
    const request = typeof input === 'string' ? { ...rest, title: input } : { ...input, ...rest };
    const card = await this.askCard(request);
    const answer = await card.wait<T>({ timeout, signal });
    const label = card.state?.actions?.find((a) => a.id === answer.action)?.label;
    const text = label !== undefined && request.actions?.some((a) => a === label);
    return text ? { ...answer, action: label } : answer;
  }
  /** Creates a request (a message card that asks) without waiting; `card.wait()` waits for its answer. */
  async askCard(input: AskRequest): Promise<Card> {
    return this.#create(requestDraft((await this.#sender(input)) as AskInput));
  }
  async #create(draft: ReturnType<typeof messageDraft> & { sub?: string }): Promise<Card> {
    const { state, ...meta } = draft;
    return this.#sealed(() =>
      Card.create(this.#cards, { ...meta, ...(state.as && { sub: state.as.key }), ...state }),
    );
  }
  /** Adds file keys and resolves an agent key in `as` to its name (loading its card if needed). */
  async #sender<T extends { as?: string | MessageSender; files?: FileAttachment[] }>(
    raw: T,
  ): Promise<T & { as?: MessageSender }> {
    const input = raw.files ? { ...raw, files: this.#keys.fileKeys(raw.files) } : raw;
    if (typeof input.as !== 'string') return input as T & { as?: MessageSender };
    return { ...input, as: { key: input.as, name: await this.agents.resolveName(input.as) } };
  }
  /** Creates or updates this connection's card with `key`; its state is replaced. */
  card(key: string, init: CardInit): Promise<Card> {
    return this.#sealed(() => Card.create(this.#cards, init, key));
  }
  /** Creates a card without a key. */
  createCard(init: CardInit): Promise<Card> {
    return this.#sealed(() => Card.create(this.#cards, init));
  }
  /** Loads a card by ID, opened. */
  async getCard(id: string): Promise<Card> {
    const record = await this.request<CardRecord>('/cards/' + path(id));
    return new Card(this.#cards, await this.#keys.openCard(record));
  }
  /** One page of the change feed: cards this connection is a member of, opened. */
  async cards(query: CardQuery = {}): Promise<(CardView | CardTombstone)[]> {
    const search = new URLSearchParams(
      Object.entries(query).flatMap(([k, v]) => (v === undefined ? [] : [[k, String(v)]])),
    ).toString();
    const page = await this.request<(CardRecord | CardTombstone)[]>(
      '/cards' + (search ? '?' + search : ''),
    );
    const keys = this.#keys;
    return Promise.all(page.map((p) => ('deleted' in p ? p : keys.openCard(p))));
  }
  /** Cards with items this connection has not acknowledged. */
  wakes(): Promise<Wake[]> {
    return this.request('/wakes');
  }
  /** Sets (or with null removes) this connection's signed webhook for wakes; the secret is returned once. */
  setHook(url: string | null): Promise<{ url: string | null; secret?: string }> {
    return this.request('/connections/me/hook', { url }, { method: 'PUT' });
  }
  /**
   * Streams and decrypts an attachment's bytes. Pass the attachment from an opened record, or its
   * ID once this client has seen it.
   */
  async download(
    file: string | FileAttachment,
    options: { signal?: AbortSignal } = {},
  ): Promise<FileDownload> {
    const id = typeof file === 'string' ? file : file.id;
    const known = typeof file === 'string' ? this.#keys.files.get(file) : file;
    if (!known?.key)
      throw new E2eeError('Download a file through an attachment of an opened record.');
    const response = await this.#fetch('/api/v1/files/' + path(id), undefined, {
      ...options,
      stream: true,
    });
    if (!response.ok) await readError(response, 'File download failed.');
    if (!response.body) throw new HeraldError('Herald returned no file body.', response.status);
    const body = openFile(known.key, response.body);
    return {
      name: known.name,
      type: known.type,
      size: known.size,
      body,
      bytes: async () => new Uint8Array(await new Response(body).arrayBuffer()),
    };
  }
  /** Human sessions only: the account's connections. */
  integrations(): Promise<Integration[]> {
    return this.request('/integrations');
  }
  /** Human sessions only; the token is returned once. Not retried, so it never creates two. */
  createIntegration(input: {
    name: string;
    scopes: Scope[];
    /** Certifies the connection's end-to-end key. */
    certificate: Certificate;
  }): Promise<{ token: string; integration: Integration }> {
    return this.request('/integrations', input);
  }
  /** Human sessions only; `certificate` re-signs the connection's key for the new name. */
  renameIntegration(id: string, name: string, certificate?: Certificate): Promise<{ ok: true }> {
    return this.request('/integrations/' + path(id), { name, certificate }, { method: 'PATCH' });
  }
  /**
   * The account's end-to-end key directory: signed statement and connection certificates. A
   * connection token loads it once and verifies it against its safety code before any sealed call.
   */
  async keys(): Promise<KeyDirectory> {
    return this.#keyed ? (await this.#keyed.state()).directory : this.request('/keys');
  }
  /** Human sessions only: the certificate an owner approved for a device login, once. */
  deviceCertificate(userCode: string): Promise<Certificate> {
    return this.request('/keys/device-code/' + path(userCode));
  }
  /** Human sessions only: revokes the token and removes the connection's hook. */
  deleteIntegration(id: string): Promise<{ ok: true }> {
    return this.request('/integrations/' + path(id), undefined, { method: 'DELETE' });
  }
  /** Consumes the encrypted envelopes of an answered request's secret fields. */
  collectSecrets(id: string): Promise<Record<string, Envelope | SealedEnvelope>> {
    return this.request(`/cards/${path(id)}/secrets`, {});
  }
  /**
   * `collectSecrets`, decrypted with this client's key: text for secret fields, attachments for
   * secret file fields. `download` those within 15 minutes of the answer; then they are deleted.
   */
  async revealSecrets(id: string): Promise<Record<string, string | FileAttachment[]>> {
    const keys = this.#keys;
    const envelopes = await this.collectSecrets(id);
    const values: Record<string, string | FileAttachment[]> = {};
    for (const [field, envelope] of Object.entries(envelopes)) {
      if (!('ct' in envelope)) throw new E2eeError('This secret is not end-to-end encrypted.');
      values[field] = await keys.openSecret(id, field, envelope, () =>
        this.request<CardRecord>('/cards/' + path(id)),
      );
    }
    return values;
  }
  /**
   * For a `kind: 'secret'` offer: the receiver's claim and public key once a device claims it.
   * Only a key the account identity signed is accepted.
   */
  async secretReceiver(
    id: string,
    options: { signal?: AbortSignal } = {},
  ): Promise<SecretReceiver> {
    const keys = this.#keys;
    const receiver = await this.request<SecretReceiver>(
      `/cards/${path(id)}/secret-receiver`,
      undefined,
      options,
    );
    return keys.checkReceiver(id, receiver, () => this.request<CardRecord>('/cards/' + path(id)));
  }
  /** Deposits the value sealed to the claimed receiver's key; repeating the same deposit is safe. */
  deliverSecret(
    id: string,
    input: { claimId: string; envelope: Envelope },
    options: { signal?: AbortSignal } = {},
  ): Promise<unknown> {
    return this.request(`/cards/${path(id)}/secret-delivery`, input, options);
  }
  /** The ID of this connection's card with `key`. */
  async cardId(key: string): Promise<string> {
    return (await this.#keys.cardKey(key)).id;
  }
  /**
   * A chat on a card: a card ID, a `Card`, or a key of this connection's (an agent card is
   * `agent:<key>`). With `init` the keyed card is created as a `chat` card, or updated.
   */
  chat(target: string | Card, init: ChatInit = {}): Chat {
    const as = (a: ChatSend['as']) =>
      typeof a === 'string'
        ? this.agents.resolveName(a).then((name) => ({ key: a, name }))
        : Promise.resolve(a);
    return new Chat(async () => {
      if (typeof target !== 'string') return target;
      if (UUID.test(target)) return this.getCard(target);
      if (init.title)
        return this.card(target, {
          ...init,
          kind: 'chat',
          title: init.title,
          data: init.data ?? {},
        });
      return this.getCard(await this.cardId(target));
    }, as);
  }
  /** The agents this connection keeps, each an `agent` card shown to its owner. */
  get agents(): AgentsClient {
    return (this.#agents ??= new AgentsClient(this));
  }
  /** The shared live socket; card `events` and `wait` subscribe to it. */
  get live(): LiveSocket {
    return (this.#live ??= new LiveSocket(
      () =>
        new WebSocket(this.base.replace(/^http/, 'ws') + '/api/v1/stream', {
          headers: this.#headers(),
          followRedirects: false,
        }),
    ));
  }
  /**
   * Encrypts, reserves and uploads a file; streams abort only after `idleTimeout` without
   * progress. Returns the attachment with its `key`, which `send` seals in.
   */
  async upload(
    name: string,
    data: UploadData,
    type = 'application/octet-stream',
    options: UploadOptions = {},
  ): Promise<FileAttachment> {
    const size =
      data instanceof Uint8Array
        ? data.byteLength
        : data instanceof Blob
          ? data.size
          : options.size;
    if (size === undefined || !Number.isSafeInteger(size) || size < 0)
      throw new Error('Pass the byte size for streamed uploads.');
    const keys = this.#keys;
    const key = fileKey();
    const sent = sealedSize(size);
    const reserve = { name: 'encrypted', type: 'application/octet-stream', size: sent };
    const file = await this.request<Attachment>('/files', reserve);
    const controller = new AbortController();
    const abort = () => controller.abort(options.signal!.reason);
    options.signal?.addEventListener('abort', abort, { once: true });
    const source = sealFile(key, plainStream(data));
    const { body, done } = idleBody(source, (options.idleTimeout ?? 60) * 1000, controller);
    try {
      const response = await fetch(this.base + '/api/v1/files/' + path(file.id), {
        method: 'PUT',
        headers: this.#headers({ 'Content-Length': String(sent) }),
        body,
        duplex: 'half',
        redirect: 'manual',
        signal: controller.signal,
      } as RequestInit);
      if (!response.ok) await readError(response, 'File upload failed.');
      await response.body?.cancel();
      const attachment = { id: file.id, name, size, type, key };
      keys.files.set(file.id, attachment);
      return attachment;
    } finally {
      done();
      options.signal?.removeEventListener('abort', abort);
    }
  }
}
/** Upload data as a stream for `sealFile`. */
const plainStream = (data: UploadData): Uint8Array | ReadableStream<Uint8Array> =>
  data instanceof Uint8Array
    ? data
    : data instanceof Blob
      ? data.stream()
      : iterableStream(data[Symbol.asyncIterator]());
const iterableStream = (iterator: AsyncIterator<Uint8Array>) =>
  new ReadableStream<Uint8Array>({
    async pull(stream) {
      const next = await iterator.next();
      if (next.done) stream.close();
      else stream.enqueue(next.value);
    },
    cancel: () => void iterator.return?.(),
  });
export { verifyWebhook } from './webhook.js';
