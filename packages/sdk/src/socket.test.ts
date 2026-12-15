import { afterEach, expect, it, vi } from 'vitest';
import { EventEmitter } from 'node:events';
const sockets = vi.hoisted(() => [] as Array<{ url: string; close: () => void }>);
vi.mock('ws', async () => {
  const { EventEmitter } = await import('node:events');
  return {
    default: class extends EventEmitter {
      constructor(public url: string) {
        super();
        sockets.push(this);
      }
      // Answers keepalive pings as the server does.
      send(data: string) {
        if (data === 'ping') queueMicrotask(() => this.emit('message', Buffer.from('pong')));
      }
      close() {}
    },
  };
});
import { backoff, Herald, LiveSocket, Panel, type PanelView } from './index';
class FakeSocket extends EventEmitter {
  closed = false;
  terminated = false;
  sent: string[] = [];
  send(data: string) {
    this.sent.push(data);
  }
  close() {
    this.closed = true;
  }
  terminate() {
    this.terminated = true;
  }
}
afterEach(() => {
  vi.useRealTimers();
  vi.restoreAllMocks();
  sockets.length = 0;
});
it('backs off exponentially with jitter, capped at 30 s', () => {
  expect(backoff(0, () => 0)).toBe(500);
  expect(backoff(0, () => 1)).toBe(1000);
  expect(backoff(3, () => 1)).toBe(8000);
  expect(backoff(20, () => 1)).toBe(30_000);
  expect(backoff(20, () => 0)).toBe(15_000);
});
it('shares one socket, wakes every subscriber and reconnects with growing delays', () => {
  vi.useFakeTimers();
  const opened: FakeSocket[] = [];
  const delays: number[] = [];
  const live = new LiveSocket(
    () => {
      opened.push(new FakeSocket());
      return opened.at(-1)!;
    },
    (attempt) => {
      delays.push(attempt);
      return 1000 * 2 ** attempt;
    },
  );
  const a = vi.fn(),
    b = vi.fn();
  const stopA = live.subscribe(a);
  const stopB = live.subscribe(b);
  expect(opened).toHaveLength(1);
  opened[0].emit('open');
  opened[0].emit('message');
  expect([a.mock.calls.length, b.mock.calls.length]).toEqual([2, 2]);
  opened[0].emit('close');
  vi.advanceTimersByTime(999);
  expect(opened).toHaveLength(1);
  vi.advanceTimersByTime(1);
  expect(opened).toHaveLength(2);
  opened[1].emit('close');
  vi.advanceTimersByTime(2000);
  expect(opened).toHaveLength(3);
  expect(delays).toEqual([0, 1]);
  // A socket that stayed up resets the backoff.
  opened[2].emit('open');
  vi.advanceTimersByTime(30_000);
  opened[2].emit('close');
  expect(delays).toEqual([0, 1, 0]);
  vi.advanceTimersByTime(1000);
  stopA();
  expect(opened[3].closed).toBe(false);
  stopB();
  expect(opened[3].closed).toBe(true);
  opened[3].emit('close');
  vi.advanceTimersByTime(60_000);
  expect(opened).toHaveLength(4);
});
it('pings every 30 s and drops a socket that misses a pong', () => {
  vi.useFakeTimers();
  const opened: FakeSocket[] = [];
  const live = new LiveSocket(
    () => {
      opened.push(new FakeSocket());
      return opened.at(-1)!;
    },
    () => 1000,
  );
  const events: string[] = [];
  live.subscribe((event) => events.push(event.type));
  opened[0].emit('open');
  vi.advanceTimersByTime(30_000);
  expect(opened[0].sent).toEqual(['ping']);
  // A pong wakes no one.
  opened[0].emit('message', Buffer.from('pong'));
  vi.advanceTimersByTime(30_000);
  expect(opened[0].sent).toEqual(['ping', 'ping']);
  expect(events).toEqual(['open']);
  // No answer: the half-open socket is dropped at once and a new one follows.
  vi.advanceTimersByTime(30_000);
  expect(opened[0].terminated).toBe(true);
  expect(live.connected).toBe(false);
  expect(events).toEqual(['open', 'close']);
  opened[0].emit('close');
  expect(events).toEqual(['open', 'close']);
  vi.advanceTimersByTime(1000);
  expect(opened).toHaveLength(2);
  expect(opened[0].sent).toHaveLength(2);
});
it('leases panel events on matching frames, polls slowly while the socket is up and shares it', async () => {
  vi.useFakeTimers();
  const client = new Herald({ apiKey: 'test-only', url: 'https://herald.test' });
  const request = vi.fn(async () => ({ lease: null, items: [] }));
  const ctx = { request: request as never, keys: () => ({}) as never, live: () => client.live };
  const view = (id: string) => ({ id, type: 'agent', stateRev: 1, rev: 1 }) as PanelView;
  const controller = new AbortController();
  const { signal } = controller;
  const drain = (id: string) =>
    (async () => {
      for await (const item of new Panel(ctx, view(id)).events({ signal })) void item;
    })();
  const runs = [drain('one'), drain('two')];
  expect(sockets).toHaveLength(1);
  expect(sockets[0].url).toBe('wss://herald.test/api/v1/stream');
  expect(client.live.size).toBe(2);
  const socket = sockets[0] as unknown as EventEmitter;
  const leases = async () => {
    await vi.advanceTimersByTimeAsync(0);
    return request.mock.calls.filter((c: unknown[]) => String(c[0]).includes('/one/')).length;
  };
  expect(await leases()).toBe(1);
  socket.emit('open');
  expect(await leases()).toBe(2);
  const frame = (data: object | string) =>
    socket.emit('message', Buffer.from(typeof data === 'string' ? data : JSON.stringify(data)));
  frame({ type: 'item', panel: 'one', seq: 2, kind: 'event', sender: 'h:x' });
  expect(await leases()).toBe(3);
  frame({ type: 'item', panel: 'two', seq: 2, kind: 'event', sender: 'h:x' });
  frame('not json');
  expect(await leases()).toBe(3);
  await vi.advanceTimersByTimeAsync(299_999);
  expect(await leases()).toBe(3);
  await vi.advanceTimersByTimeAsync(1);
  expect(await leases()).toBe(4);
  // While the socket is down, the poll returns to 30 s.
  socket.emit('close');
  await vi.advanceTimersByTimeAsync(300_000);
  expect(await leases()).toBe(5);
  await vi.advanceTimersByTimeAsync(30_000);
  expect(await leases()).toBe(6);
  controller.abort();
  await Promise.all(runs);
  expect(client.live.size).toBe(0);
});
