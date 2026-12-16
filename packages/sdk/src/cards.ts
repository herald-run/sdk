import { CHAT_CUT, type KeyedSession } from './keyed.js';
import { HeraldError } from './http.js';
import { E2eeError, UNVOUCHED } from './e2ee/index.js';
import type { LiveSocket } from './socket.js';
import {
  diffPatch,
  mergePatch,
  cardErrors,
  cardLimits,
  type Answers,
  type ItemKind,
  type ItemPage,
  type ItemRecord,
  type ItemView,
  type CardCreate,
  type CardRecord,
  type CardEvent,
  type CardState,
  type CardStateInput,
  type CardKind,
  type CardView,
  type CardWriteResult,
  type WakeLease,
} from './schema/index.js';

/** State writes closer together than this become live frames plus one stored write. */
export const COALESCE_MS = 10_000;
/** Log lines are stored in batches this far apart. */
export const LOG_BATCH_MS = 10_000;
const LIVE_GAP = 1000 / cardLimits.liveRate;
type Request = <T>(
  path: string,
  body?: unknown,
  options?: { method?: string; idempotencyKey?: string; signal?: AbortSignal },
) => Promise<T>;
/** What a card handle needs from its client. */
export interface CardContext {
  request: Request;
  keys: () => KeyedSession;
  live: () => LiveSocket;
  /** The agent this client acts as: cards and items it creates carry it as `sub`. */
  agent?: string;
}
/** Clear metadata a card is created with; the rest of a `CardInit` is its state. */
export type CardMeta = {
  kind: CardKind;
  status?: 'open';
  deadline?: string;
  notify?: boolean;
  parent?: string;
  /** The agent people's items wake; defaults to the client's agent. */
  sub?: string;
  members?: string[];
  /** Agent cards: people may chat with it. */
  chat?: true;
  team?: string;
  secret?: true;
};
export type CardInit = CardMeta & CardStateInput;
/** A partial state: `data` is merged as a JSON merge patch, other fields replace. */
export type CardPatch = Partial<CardStateInput>;
export type AppendInput =
  | { log: string | string[]; stream?: 'stdout' | 'stderr' }
  | { row: unknown }
  | {
      message: string;
      files?: { id: string }[];
      as?: { key: string; name: string };
      /** A line that stands for a long message. */
      summary?: string;
      replyTo?: number;
      mentions?: string[];
    };
/** A request's answer: the action and the values, or the form values alone. */
export type Answer<T extends Answers = Answers> = { action?: string; values: T; item: ItemView };
export type EventOptions = { signal?: AbortSignal; sub?: string };
const META = [
  'kind',
  'status',
  'deadline',
  'notify',
  'parent',
  'sub',
  'members',
  'chat',
  'team',
  'secret',
];
const path = (id: string) => '/cards/' + encodeURIComponent(id);
const json = (v: unknown) => JSON.stringify(v);
const bytes = (v: unknown) => new TextEncoder().encode(json(v)).length;
const sameShape = (a: CardState, b: CardState) =>
  json({ ...a, data: undefined }) === json({ ...b, data: undefined });
/** A team chat write that rereading the card and keys may fix. */
const chatRetry = (e: unknown) =>
  (e instanceof HeraldError && e.code === cardErrors.chatStale) ||
  (e instanceof E2eeError && [UNVOUCHED, CHAT_CUT].includes(e.message));

/**
 * Coalesces state writes: the first in a 10 s window is stored at once; later ones show as live
 * patches of `data` (when only `data` changed) and the newest is stored when the window ends.
 */
export class Coalescer {
  #stored?: CardState;
  #storedAt = -Infinity;
  #pending?: CardState;
  #shown: unknown;
  #timer?: ReturnType<typeof setTimeout>;
  #liveAt = -Infinity;
  #liveTimer?: ReturnType<typeof setTimeout>;
  #error?: unknown;
  constructor(
    private io: {
      store: (state: CardState) => Promise<void>;
      live: (patch: unknown) => Promise<void>;
    },
    private now: () => number = Date.now,
  ) {}
  /** Marks `state` as stored now, as when a card was just created. */
  stored(state: CardState) {
    this.#stored = state;
    this.#shown = state.data;
    this.#storedAt = this.now();
  }
  /** The newest state: pending, else stored. */
  get state(): CardState | undefined {
    return this.#pending ?? this.#stored;
  }
  async set(state: CardState): Promise<void> {
    this.#raise();
    if (!this.#timer && this.now() - this.#storedAt >= COALESCE_MS) return this.#store(state);
    const before = this.state;
    this.#pending = state;
    this.#timer ??= setTimeout(
      () => void this.flush().catch((e) => (this.#error = e)),
      Math.max(0, this.#storedAt + COALESCE_MS - this.now()),
    );
    if (before && sameShape(before, state)) await this.#live();
  }
  /** Stores the pending state now. */
  async flush(): Promise<void> {
    clearTimeout(this.#timer);
    clearTimeout(this.#liveTimer);
    this.#timer = this.#liveTimer = undefined;
    const state = this.#pending;
    this.#pending = undefined;
    if (state) await this.#store(state);
    this.#raise();
  }
  /** Drops pending work, as when the card is removed. */
  cancel() {
    clearTimeout(this.#timer);
    clearTimeout(this.#liveTimer);
    this.#timer = this.#liveTimer = this.#pending = undefined;
  }
  #raise() {
    const error = this.#error;
    this.#error = undefined;
    if (error) throw error;
  }
  async #store(state: CardState) {
    this.#storedAt = this.now();
    await this.io.store(state);
    this.#stored = state;
    this.#shown = state.data;
  }
  /** Sends the pending data as a patch, at most `liveRate` frames a second. */
  async #live() {
    const wait = this.#liveAt + LIVE_GAP - this.now();
    if (wait > 0) {
      this.#liveTimer ??= setTimeout(() => {
        this.#liveTimer = undefined;
        void this.#live().catch(() => {});
      }, wait);
      return;
    }
    const data = this.#pending?.data;
    if (data === undefined) return;
    const patch = diffPatch(this.#shown, data);
    // A patch too large for a live frame waits for the stored write.
    if (!Object.keys(patch as object).length || bytes({ patch }) > cardLimits.liveBytes - 256)
      return;
    this.#liveAt = this.now();
    this.#shown = data;
    await this.io.live(patch).catch(() => {});
  }
}

/** A card this client created or loaded: write its state and items, and read its events. */
export class Card {
  #ctx: CardContext;
  #view: CardView;
  #writes: Coalescer;
  #logs: { lines: string[]; stream?: 'stdout' | 'stderr'; timer?: ReturnType<typeof setTimeout> } =
    { lines: [] };
  constructor(ctx: CardContext, view: CardView) {
    this.#ctx = ctx;
    this.#view = view;
    this.#writes = new Coalescer({
      store: (state) => this.#resealing(() => this.#store(state)),
      live: (patch) => this.live(patch),
    });
    if (view.state) this.#writes.stored(view.state);
  }
  get id(): string {
    return this.#view.id;
  }
  get kind(): CardKind {
    return this.#view.kind;
  }
  /** The card as last read or written. */
  get view(): CardView {
    return this.#view;
  }
  /** The newest state, including a write not yet stored. */
  get state(): CardState | undefined {
    return this.#writes.state ?? this.#view.state;
  }
  /** Creates or upserts a card; `key` makes the call idempotent per connection. */
  static async create(ctx: CardContext, init: CardInit, key?: string): Promise<Card> {
    const keys = ctx.keys();
    const meta = Object.fromEntries(Object.entries(init).filter(([k]) => META.includes(k)));
    const state = Object.fromEntries(Object.entries(init).filter(([k]) => !META.includes(k)));
    if (init.status === 'open') state.round ??= crypto.randomUUID();
    const { kind, team: wanted, sub, ...rest } = meta as CardMeta;
    const agent = sub ?? ctx.agent;
    const keyed = key ? await keys.cardKey(key) : undefined;
    const id = keyed?.id ?? crypto.randomUUID();
    // A team chat starts with head v1: this connection as owner, then the members.
    const head = (await keys.teamChat({ kind }))
      ? await keys.signHead({ id, team: wanted }, rest.members ?? [])
      : undefined;
    const target = head
      ? { owner: head.head.owners[0], members: head.head.members.slice(1), chain: [head] }
      : {};
    const sealed = await keys.sealCard({ id, kind, team: wanted, ...target, draft: true }, state);
    const body: CardCreate = {
      id,
      ...(keyed && { key: keyed.key }),
      kind,
      ...rest,
      ...(agent && { sub: agent }),
      ...(sealed.team && { team: sealed.team }),
      files: sealed.files,
      sealed: sealed.sealed,
      ...(head && { head }),
    };
    let record: CardRecord;
    try {
      record = await ctx.request<CardRecord>('/cards', body, { idempotencyKey: id });
    } catch (error) {
      if (!head || !keyed || !chatRetry(error)) throw error;
      // This key's chat exists under a later head: store the state under that one.
      const card = new Card(ctx, await keys.openCard(await ctx.request(path(id))));
      await card.#resealing(() => card.#store(sealed.state));
      return card;
    }
    const view: CardView = { ...record, state: sealed.state, e2ee: true };
    return new Card(ctx, view);
  }
  /**
   * Runs a write; for a team chat whose head, members, keys or policy moved (409 `CHAT_STALE`),
   * rereads the card and keys, and the newest items (they vouch for heads), then runs it once more.
   */
  async #resealing<T>(write: () => Promise<T>): Promise<T> {
    try {
      return await write();
    } catch (error) {
      if (this.kind !== 'chat' || !chatRetry(error)) throw error;
      await this.#ctx.keys().refresh();
      await this.refresh();
      if ((error as Error).message === UNVOUCHED)
        await this.items({ before: Number.MAX_SAFE_INTEGER });
      return write();
    }
  }
  /** Rereads the card from the server. */
  async refresh(): Promise<CardView> {
    const keys = this.#ctx.keys();
    this.#view = await keys.openCard(await this.#ctx.request(path(this.id)));
    return this.#view;
  }
  /** Replaces the state, keeping a request's round; writes under 10 s apart are coalesced. */
  async set(state: CardStateInput): Promise<void> {
    const round = state.round ?? this.state?.round;
    await this.#writes.set(this.#ctx.keys().cardState(this.kind, { ...state, round }));
  }
  /** Changes part of the state: `data` merges as a JSON merge patch, other fields replace. */
  async update(patch: CardPatch): Promise<void> {
    const current = this.state;
    if (!current) throw new HeraldError('The card state is not readable here.', 409, this.id);
    const data = patch.data ? mergePatch(current.data, patch.data) : current.data;
    await this.set({ ...current, ...patch, data: data as CardState['data'] });
  }
  /** Shows a JSON merge patch on `data` to viewers now, without storing it. Free. */
  async live(patch: unknown): Promise<void> {
    await this.#resealing(async () => {
      const rev = this.#view.stateRev;
      const sealed = await this.#ctx.keys().sealLive(this.#view, rev, { patch });
      await this.#ctx.request(path(this.id) + '/live', { kind: 'patch', rev, sealed });
    });
  }
  /** Stores pending state and log lines now. */
  async flush(): Promise<void> {
    await this.#writes.flush();
    await this.#flushLogs();
  }
  async #store(state: CardState, retried = false): Promise<void> {
    const keys = this.#ctx.keys();
    const { sealed, files } = await keys.sealCard(this.#view, state);
    try {
      const result = await this.#ctx.request<CardWriteResult>(
        path(this.id) + '/state',
        { sealed, rev: this.#view.stateRev, files },
        { method: 'PUT' },
      );
      this.#view = { ...this.#view, state, stateRev: result.stateRev, rev: result.rev };
    } catch (error) {
      // Only the owner writes state, so a stale revision means another copy of this client.
      if (retried || !(error instanceof HeraldError) || error.code !== cardErrors.stale)
        throw error;
      const fresh = await this.#ctx.request<CardRecord>(path(this.id));
      this.#view = {
        ...this.#view,
        stateRev: fresh.stateRev,
        ...(fresh.chain && { chain: fresh.chain, members: fresh.members }),
      };
      await this.#store(state, true);
    }
  }
  /** Appends an item. Log lines are batched and stored every 10 s (or on `flush`). */
  async append(input: AppendInput): Promise<void> {
    if ('log' in input) {
      const lines = Array.isArray(input.log) ? input.log : [input.log];
      if (this.#logs.lines.length && input.stream !== this.#logs.stream) await this.#flushLogs();
      this.#logs.lines.push(...lines.map((l) => l.slice(0, 4096)));
      this.#logs.stream = input.stream;
      if (this.#logs.lines.length >= 1000 || bytes(this.#logs.lines) > cardLimits.itemBytes / 2)
        return this.#flushLogs();
      this.#logs.timer ??= setTimeout(() => void this.#flushLogs().catch(() => {}), LOG_BATCH_MS);
      return;
    }
    if ('row' in input) return void (await this.appendItem('row', { row: input.row }));
    await this.appendItem(
      'message',
      {
        text: input.message,
        ...(input.files && { files: input.files }),
        ...(input.as && { as: input.as }),
        ...(input.summary && { summary: input.summary }),
      },
      input,
    );
  }
  async #flushLogs() {
    clearTimeout(this.#logs.timer);
    const { lines, stream } = this.#logs;
    this.#logs = { lines: [] };
    if (lines.length) await this.appendItem('log', { lines, ...(stream && { stream }) });
  }
  /** Seals and appends one item of any kind; `sub` defaults to the client's agent. */
  async appendItem(
    kind: ItemKind,
    payload: Record<string, unknown>,
    extra: { replyTo?: number; mentions?: string[]; sub?: string } = {},
  ): Promise<{ id: string; seq: number; at: string }> {
    return this.#resealing(async () => {
      const item = await this.#ctx.keys().sealItem(this.#view, kind, payload);
      const sub = extra.sub ?? this.#ctx.agent;
      const body = {
        ...item,
        ...(sub && { sub }),
        ...(extra.replyTo && { replyTo: extra.replyTo }),
        ...(extra.mentions?.length && { mentions: extra.mentions }),
      };
      const sent = await this.#ctx.request<{ seq: number; at: string }>(
        path(this.id) + '/items',
        body,
        { idempotencyKey: item.id },
      );
      return { id: item.id, ...sent };
    });
  }
  /** Tells viewers this agent is typing. Free, never stored. */
  async typing(): Promise<void> {
    await this.#ctx.request(path(this.id) + '/live', { kind: 'typing' });
  }
  /** Reads items after (or before) a sequence number, opened. */
  async items(options: { after?: number; before?: number } = {}): Promise<ItemView[]> {
    const query =
      options.before !== undefined ? `before=${options.before}` : `after=${options.after ?? 0}`;
    const page = await this.#ctx.request<ItemPage>(`${path(this.id)}/items?${query}`);
    const keys = this.#ctx.keys();
    return Promise.all(page.items.map((item) => keys.openItem(this.#view, item)));
  }
  /**
   * The person's events, opened, as they arrive: each is leased and acknowledged after the
   * loop body asks for the next one, so an interrupted consumer sees it again.
   */
  async *events(options: EventOptions = {}): AsyncGenerator<ItemView> {
    yield* this.#pump(options);
  }
  /**
   * The next item `accept` takes from the others on this card, acknowledged as read. Waits until
   * `timeout` seconds (default 3600; 408) or the signal ends.
   */
  async next(
    accept: (item: ItemView) => boolean,
    options: EventOptions & { timeout?: number } = {},
  ): Promise<ItemView> {
    const timeout = AbortSignal.timeout((options.timeout ?? 3600) * 1000);
    const signal = AbortSignal.any([timeout, ...(options.signal ? [options.signal] : [])]);
    try {
      for await (const item of this.#pump({ ...options, signal }, undefined, true))
        if (accept(item)) return item;
    } catch (error) {
      if (!signal.aborted) throw error;
    }
    if (timeout.aborted) throw new HeraldError('Wait timed out.', 408, this.id);
    throw options.signal?.reason ?? new Error('Aborted.');
  }
  /**
   * Leases the items waiting for this connection on the card (for the agent `sub`, default the
   * card's own), opened; undefined when none are free. Call `ack` once they are handled.
   */
  async lease(
    options: { sub?: string; seconds?: number; signal?: AbortSignal } = {},
  ): Promise<{ items: ItemView[]; ack: (seq?: number) => Promise<void> } | undefined> {
    const sub = options.sub ?? this.#view.sub;
    const body = { ...(sub && { sub }), ...(options.seconds && { seconds: options.seconds }) };
    const leased = await this.#ctx.request<WakeLease>(
      `/wakes/${encodeURIComponent(this.id)}/lease`,
      body,
      { signal: options.signal },
    );
    if (!leased.lease || !leased.items.length) return undefined;
    const keys = this.#ctx.keys();
    const items = await Promise.all(leased.items.map((i) => keys.openItem(this.#view, i)));
    const last = Math.max(...leased.items.map((i: ItemRecord) => i.seq));
    return {
      items,
      ack: async (seq = last) => {
        await this.#ctx.request(`/wakes/${encodeURIComponent(this.id)}/ack`, {
          lease: leased.lease,
          seq,
        });
      },
    };
  }
  /** `eager` acknowledges what was yielded even when the consumer stops (waits take one item). */
  async *#pump(
    options: EventOptions,
    idle?: () => Promise<void>,
    eager = false,
  ): AsyncGenerator<ItemView> {
    const live = this.#ctx.live();
    const { signal } = options;
    let wake: (() => void) | undefined;
    // A frame between a lease and the wait must not be lost.
    let kicked = false; // eslint-disable-line no-useless-assignment
    const kick = () => {
      kicked = true;
      wake?.();
    };
    const unsubscribe = live.subscribe((event) => {
      if (event.type === 'open' || ('card' in event && event.card === this.id)) kick();
    });
    const abort = () => kick();
    signal?.addEventListener('abort', abort);
    try {
      while (!signal?.aborted) {
        kicked = false;
        const lease = await this.lease({ sub: options.sub, signal });
        if (lease) {
          let seen = 0;
          try {
            for (const item of lease.items) {
              seen = item.seq;
              yield item;
            }
          } finally {
            if (eager && seen) await lease.ack(seen).catch(() => {});
          }
          if (!eager) await lease.ack();
          continue;
        }
        await idle?.();
        if (signal?.aborted) break;
        if (kicked) continue;
        await new Promise<void>((resolve) => {
          const timer = setTimeout(() => wake?.(), live.connected ? 300_000 : 30_000);
          wake = () => {
            clearTimeout(timer);
            wake = undefined;
            resolve();
          };
        });
      }
    } finally {
      unsubscribe();
      signal?.removeEventListener('abort', abort);
    }
  }
  /**
   * Waits for a request's answer: one naming the round this instance set, so a server serving an
   * earlier state cannot pass that round's answer. A decline, withdrawal or expiry rejects with 410;
   * `timeout` (seconds, default 3600) rejects with 408 and leaves the request open.
   */
  async wait<T extends Answers = Answers>(
    options: { signal?: AbortSignal; timeout?: number } = {},
  ): Promise<Answer<T>> {
    const timeout = AbortSignal.timeout((options.timeout ?? 3600) * 1000);
    const stop = new AbortController();
    const signals = [timeout, stop.signal, ...(options.signal ? [options.signal] : [])];
    const signal = AbortSignal.any(signals);
    let found: ItemView | undefined;
    const answer = (item: ItemView): Answer<T> => {
      if (item.locked || item.unverified)
        throw new HeraldError('The answer could not be verified.', 502, this.id);
      if (item.kind === 'decline') throw new HeraldError('Request declined.', 410, this.id);
      const event = item.payload as CardEvent;
      if (event.type !== 'submit') throw new HeraldError('Malformed answer.', 502, this.id);
      return { ...(event.action && { action: event.action }), values: event.value as T, item };
    };
    // Only this round's answers, by the round this instance set, never the served state's.
    const round = this.state?.round;
    const mine = (i: ItemView) =>
      round ? (i.payload as { request?: string } | undefined)?.request === round : !i.earlier;
    const ends = (i: ItemView) =>
      (i.kind === 'answer' || i.kind === 'decline') && (!!i.locked || !!i.unverified || mine(i));
    // A request answered while another consumer held the lease: its newest answer.
    const idle = async () => {
      const view = await this.refresh();
      if (view.status === 'open' || view.status === undefined) return;
      found = (await this.items({ before: Number.MAX_SAFE_INTEGER })).filter(ends).at(-1);
      if (!found) throw new HeraldError(`Request ${view.status}.`, 410, this.id);
      stop.abort();
    };
    try {
      for await (const item of this.#pump({ signal }, idle, true))
        if (ends(item)) return answer(item);
    } catch (error) {
      if (!signal.aborted) throw error;
    }
    if (found) return answer(found);
    if (timeout.aborted)
      throw new HeraldError('Wait timed out; the request stays open.', 408, this.id);
    throw options.signal?.reason ?? new Error('Aborted.');
  }
  /** Withdraws a request (status `closed`) after storing pending writes. */
  async close(): Promise<void> {
    await this.flush();
    await this.#ctx.request(path(this.id) + '/close', {});
  }
  /**
   * A chat's owner adds or removes members (`a:<connection>` or `h:<person>`). A team chat's owner
   * signs the next head and reseals the state under it.
   */
  async members(change: { add?: string[]; remove?: string[] }): Promise<string[]> {
    const keys = this.#ctx.keys();
    if (!(await keys.teamChat(this.#view))) {
      const record = await this.#ctx.request<CardRecord>(path(this.id) + '/members', change);
      this.#view = { ...this.#view, members: record.members };
      return record.members;
    }
    await this.#writes.flush();
    return this.#resealing(async () => {
      const view = this.#view;
      const state = this.state;
      if (!state) throw new HeraldError('The card state is not readable here.', 409, this.id);
      const listed = [view.owner, ...view.members].filter((m) => !change.remove?.includes(m));
      const head = await keys.signHead(view, [...listed, ...(change.add ?? [])]);
      const members = head.head.members.filter((m) => m !== view.owner);
      const chain = [...(view.chain ?? []), head];
      const { sealed } = await keys.sealCard({ ...view, members, chain, draft: true }, state);
      const record = await this.#ctx.request<CardRecord>(path(this.id) + '/members', {
        ...change,
        head,
        state: sealed,
      });
      this.#view = { ...this.#view, ...record, state };
      this.#writes.stored(state);
      return record.members;
    });
  }
  /** Leaves a chat this client is a member of (a team chat: signing its removal); its owner deletes it instead. */
  async leave(): Promise<void> {
    const keys = this.#ctx.keys();
    const team = await keys.teamChat(this.#view);
    await this.#resealing(async () => {
      const body = team ? { head: await keys.signHead(this.#view, 'leave') } : undefined;
      await this.#ctx.request(path(this.id) + '/members/me', body, { method: 'DELETE' });
    });
  }
  /** Deletes the card; pending writes are dropped. */
  async remove(): Promise<void> {
    this.#writes.cancel();
    clearTimeout(this.#logs.timer);
    this.#logs = { lines: [] };
    await this.#ctx.request(path(this.id), undefined, { method: 'DELETE' });
  }
}
