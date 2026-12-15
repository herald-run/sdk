import type { KeyedSession } from './keyed.js';
import { HeraldError } from './http.js';
import type { LiveSocket } from './socket.js';
import {
  diffPatch,
  mergePatch,
  panelErrors,
  panelLimits,
  type Answers,
  type ItemPage,
  type ItemRecord,
  type ItemView,
  type PanelCreate,
  type PanelRecord,
  type PanelEvent,
  type PanelState,
  type PanelStateInput,
  type PanelType,
  type PanelView,
  type PanelWriteResult,
  type WakeLease,
} from './schema/index.js';

/** State writes closer together than this become live frames plus one stored write. */
export const COALESCE_MS = 10_000;
/** Log lines are stored in batches this far apart. */
export const LOG_BATCH_MS = 10_000;
const LIVE_GAP = 1000 / panelLimits.liveRate;
type Request = <T>(
  path: string,
  body?: unknown,
  options?: { method?: string; idempotencyKey?: string; signal?: AbortSignal },
) => Promise<T>;
/** What a panel handle needs from its client. */
export interface PanelContext {
  request: Request;
  keys: () => KeyedSession;
  live: () => LiveSocket;
}
/** Clear metadata a panel is created with; the rest of a `PanelInit` is its state. */
export type PanelMeta = {
  type: PanelType;
  status?: 'open';
  deadline?: string;
  notify?: boolean;
  parent?: string;
  members?: string[];
  team?: string;
  secret?: true;
};
export type PanelInit = PanelMeta & PanelStateInput;
/** A partial state: `data` is merged as a JSON merge patch, other fields replace. */
export type PanelPatch = Partial<PanelStateInput>;
export type AppendInput =
  | { log: string | string[]; stream?: 'stdout' | 'stderr' }
  | { row: unknown }
  | { message: string; files?: { id: string }[] };
/** A request's answer: the action and the values, or the form values alone. */
export type Answer<T extends Answers = Answers> = { action?: string; values: T; item: ItemView };
export type EventOptions = { signal?: AbortSignal; sub?: string };
const META = ['type', 'status', 'deadline', 'notify', 'parent', 'members', 'team', 'secret'];
const path = (id: string) => '/panels/' + encodeURIComponent(id);
const json = (v: unknown) => JSON.stringify(v);
const bytes = (v: unknown) => new TextEncoder().encode(json(v)).length;
const sameShape = (a: PanelState, b: PanelState) =>
  json({ ...a, data: undefined }) === json({ ...b, data: undefined });

/**
 * Coalesces state writes: the first in a 10 s window is stored at once; later ones show as live
 * patches of `data` (when only `data` changed) and the newest is stored when the window ends.
 */
export class Coalescer {
  #stored?: PanelState;
  #storedAt = -Infinity;
  #pending?: PanelState;
  #shown: unknown;
  #timer?: ReturnType<typeof setTimeout>;
  #liveAt = -Infinity;
  #liveTimer?: ReturnType<typeof setTimeout>;
  #error?: unknown;
  constructor(
    private io: {
      store: (state: PanelState) => Promise<void>;
      live: (patch: unknown) => Promise<void>;
    },
    private now: () => number = Date.now,
  ) {}
  /** Marks `state` as stored now, as when a panel was just created. */
  stored(state: PanelState) {
    this.#stored = state;
    this.#shown = state.data;
    this.#storedAt = this.now();
  }
  /** The newest state: pending, else stored. */
  get state(): PanelState | undefined {
    return this.#pending ?? this.#stored;
  }
  async set(state: PanelState): Promise<void> {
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
  /** Drops pending work, as when the panel is removed. */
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
  async #store(state: PanelState) {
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
    if (!Object.keys(patch as object).length || bytes({ patch }) > panelLimits.liveBytes - 256)
      return;
    this.#liveAt = this.now();
    this.#shown = data;
    await this.io.live(patch).catch(() => {});
  }
}

/** A panel this client created or loaded: write its state and items, and read its events. */
export class Panel {
  #ctx: PanelContext;
  #view: PanelView;
  #writes: Coalescer;
  #logs: { lines: string[]; stream?: 'stdout' | 'stderr'; timer?: ReturnType<typeof setTimeout> } =
    { lines: [] };
  constructor(ctx: PanelContext, view: PanelView) {
    this.#ctx = ctx;
    this.#view = view;
    this.#writes = new Coalescer({
      store: (state) => this.#store(state),
      live: (patch) => this.live(patch),
    });
    if (view.state) this.#writes.stored(view.state);
  }
  get id(): string {
    return this.#view.id;
  }
  get type(): PanelType {
    return this.#view.type;
  }
  /** The panel as last read or written. */
  get view(): PanelView {
    return this.#view;
  }
  /** The newest state, including a write not yet stored. */
  get state(): PanelState | undefined {
    return this.#writes.state ?? this.#view.state;
  }
  /** Creates or upserts a panel; `key` makes the call idempotent per connection. */
  static async create(ctx: PanelContext, init: PanelInit, key?: string): Promise<Panel> {
    const keys = ctx.keys();
    const meta = Object.fromEntries(Object.entries(init).filter(([k]) => META.includes(k)));
    const state = Object.fromEntries(Object.entries(init).filter(([k]) => !META.includes(k)));
    const { type, team: wanted, ...rest } = meta as PanelMeta;
    const keyed = key ? await keys.panelKey(key) : undefined;
    const id = keyed?.id ?? crypto.randomUUID();
    const sealed = await keys.sealPanel({ id, type, team: wanted }, state);
    const body: PanelCreate = {
      id,
      ...(keyed && { key: keyed.key }),
      type,
      ...rest,
      ...(sealed.team && { team: sealed.team }),
      files: sealed.files,
      sealed: sealed.sealed,
    };
    const record = await ctx.request<PanelRecord>('/panels', body, { idempotencyKey: id });
    const view: PanelView = { ...record, state: sealed.state, e2ee: true };
    return new Panel(ctx, view);
  }
  /** Rereads the panel from the server. */
  async refresh(): Promise<PanelView> {
    const keys = this.#ctx.keys();
    this.#view = await keys.openPanel(await this.#ctx.request(path(this.id)));
    return this.#view;
  }
  /** Replaces the state; writes under 10 s apart are coalesced (see `Coalescer`). */
  async set(state: PanelStateInput): Promise<void> {
    await this.#writes.set(this.#ctx.keys().panelState(this.type, state));
  }
  /** Changes part of the state: `data` merges as a JSON merge patch, other fields replace. */
  async update(patch: PanelPatch): Promise<void> {
    const current = this.state;
    if (!current) throw new HeraldError('The panel state is not readable here.', 409, this.id);
    const data = patch.data ? mergePatch(current.data, patch.data) : current.data;
    await this.set({ ...current, ...patch, data: data as PanelState['data'] });
  }
  /** Shows a JSON merge patch on `data` to viewers now, without storing it. Free. */
  async live(patch: unknown): Promise<void> {
    const keys = this.#ctx.keys();
    const rev = this.#view.stateRev;
    const sealed = await keys.sealLive(this.#view, rev, { patch });
    await this.#ctx.request(path(this.id) + '/live', { kind: 'patch', rev, sealed });
  }
  /** Stores pending state and log lines now. */
  async flush(): Promise<void> {
    await this.#writes.flush();
    await this.#flushLogs();
  }
  async #store(state: PanelState, retried = false): Promise<void> {
    const keys = this.#ctx.keys();
    const { sealed, files } = await keys.sealPanel(this.#view, state);
    try {
      const result = await this.#ctx.request<PanelWriteResult>(
        path(this.id) + '/state',
        { sealed, rev: this.#view.stateRev, files },
        { method: 'PUT' },
      );
      this.#view = { ...this.#view, state, stateRev: result.stateRev, rev: result.rev };
    } catch (error) {
      // Only the owner writes state, so a stale revision means another copy of this client.
      if (retried || !(error instanceof HeraldError) || error.code !== panelErrors.stale)
        throw error;
      const fresh = await this.#ctx.request<{ stateRev: number }>(path(this.id));
      this.#view = { ...this.#view, stateRev: fresh.stateRev };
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
      if (this.#logs.lines.length >= 1000 || bytes(this.#logs.lines) > panelLimits.itemBytes / 2)
        return this.#flushLogs();
      this.#logs.timer ??= setTimeout(() => void this.#flushLogs().catch(() => {}), LOG_BATCH_MS);
      return;
    }
    if ('row' in input) return void (await this.#append('row', { row: input.row }));
    await this.#append('message', {
      text: input.message,
      ...(input.files && { files: input.files }),
    });
  }
  async #flushLogs() {
    clearTimeout(this.#logs.timer);
    const { lines, stream } = this.#logs;
    this.#logs = { lines: [] };
    if (lines.length) await this.#append('log', { lines, ...(stream && { stream }) });
  }
  async #append(kind: 'log' | 'row' | 'message', payload: Record<string, unknown>) {
    const item = await this.#ctx.keys().sealItem(this.#view, kind, payload);
    return this.#ctx.request<{ seq: number; at: string }>(path(this.id) + '/items', item, {
      idempotencyKey: item.id,
    });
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
  async *#pump(options: EventOptions, idle?: () => Promise<void>): AsyncGenerator<ItemView> {
    const live = this.#ctx.live();
    const { signal } = options;
    let wake: (() => void) | undefined;
    const unsubscribe = live.subscribe((event) => {
      if (event.type === 'open' || ('panel' in event && event.panel === this.id)) wake?.();
    });
    const abort = () => wake?.();
    signal?.addEventListener('abort', abort);
    try {
      while (!signal?.aborted) {
        const lease = await this.#ctx.request<WakeLease>(
          `/wakes/${encodeURIComponent(this.id)}/lease`,
          options.sub ? { sub: options.sub } : {},
          { signal },
        );
        if (lease.lease && lease.items.length) {
          const keys = this.#ctx.keys();
          for (const item of lease.items) yield await keys.openItem(this.#view, item);
          const seq = Math.max(...lease.items.map((i: ItemRecord) => i.seq));
          await this.#ctx.request(`/wakes/${encodeURIComponent(this.id)}/ack`, {
            lease: lease.lease,
            seq,
          });
          continue;
        }
        await idle?.();
        if (signal?.aborted) break;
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
   * Waits for a request's answer. A decline, withdrawal or expiry rejects with 410; `timeout`
   * (seconds, default 3600) rejects with 408 and leaves the request open.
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
      const event = item.payload as PanelEvent;
      if (event.type !== 'submit') throw new HeraldError('Malformed answer.', 502, this.id);
      return { ...(event.action && { action: event.action }), values: event.value as T, item };
    };
    // A request answered while another consumer held the lease: find the answer in its items.
    const idle = async () => {
      const view = await this.refresh();
      if (view.status === 'open' || view.status === undefined) return;
      found = (await this.items()).find((i) => i.kind === 'answer' || i.kind === 'decline');
      if (!found) throw new HeraldError(`Request ${view.status}.`, 410, this.id);
      stop.abort();
    };
    try {
      for await (const item of this.#pump({ signal }, idle))
        if (item.kind === 'answer' || item.kind === 'decline') return answer(item);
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
  /** Deletes the panel; pending writes are dropped. */
  async remove(): Promise<void> {
    this.#writes.cancel();
    clearTimeout(this.#logs.timer);
    this.#logs = { lines: [] };
    await this.#ctx.request(path(this.id), undefined, { method: 'DELETE' });
  }
}
