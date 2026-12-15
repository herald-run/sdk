import { afterEach, expect, it, vi } from 'vitest';
import { Coalescer, COALESCE_MS, LOG_BATCH_MS, Panel, type PanelState } from './index';
afterEach(() => vi.useRealTimers());
const state = (data: object, title = 'T') => ({ title, data }) as PanelState;
function coalescer() {
  const io = {
    store: vi.fn<(s: PanelState) => Promise<void>>(async () => {}),
    live: vi.fn<(patch: unknown) => Promise<void>>(async () => {}),
  };
  return { io, c: new Coalescer(io) };
}
it('stores the first write, shows later data as live patches and stores the newest at the end', async () => {
  vi.useFakeTimers();
  const { io, c } = coalescer();
  await c.set(state({ n: 0 }));
  expect(io.store).toHaveBeenCalledTimes(1);
  for (let n = 1; n <= 20; n++) {
    await vi.advanceTimersByTimeAsync(10);
    await c.set(state({ n }));
  }
  // At most ten frames a second; the newest data always goes out.
  await vi.advanceTimersByTimeAsync(100);
  expect(io.live.mock.calls.length).toBeLessThanOrEqual(4);
  expect(io.live.mock.calls.at(-1)).toEqual([{ n: 20 }]);
  expect(io.store).toHaveBeenCalledTimes(1);
  expect(c.state?.data).toEqual({ n: 20 });
  await vi.advanceTimersByTimeAsync(COALESCE_MS);
  expect(io.store).toHaveBeenCalledTimes(2);
  expect(io.store.mock.calls[1][0].data).toEqual({ n: 20 });
});
it('sends no patch when more than data changed, and flushes or cancels on demand', async () => {
  vi.useFakeTimers();
  const { io, c } = coalescer();
  c.stored(state({ n: 0 }));
  await c.set(state({ n: 1 }, 'Renamed'));
  expect(io.live).not.toHaveBeenCalled();
  expect(io.store).not.toHaveBeenCalled();
  await c.flush();
  expect(io.store).toHaveBeenCalledTimes(1);
  await c.set(state({ n: 2 }));
  c.cancel();
  await vi.advanceTimersByTimeAsync(COALESCE_MS * 2);
  expect(io.store).toHaveBeenCalledTimes(1);
});
it('raises a failed background store on the next write', async () => {
  vi.useFakeTimers();
  const { io, c } = coalescer();
  c.stored(state({}));
  io.store.mockRejectedValueOnce(new Error('offline'));
  await c.set(state({ n: 1 }));
  await vi.advanceTimersByTimeAsync(COALESCE_MS);
  await expect(c.set(state({ n: 2 }))).rejects.toThrow('offline');
});
it('batches log lines every 10 s, at 1000 lines or on a stream change', async () => {
  vi.useFakeTimers();
  const request = vi.fn<(path: string, body?: unknown) => Promise<unknown>>(async () => ({
    seq: 1,
  }));
  const keys = {
    sealItem: async (...[, kind, payload]: unknown[]) => ({ kind, sealed: payload }),
  };
  const ctx = { request: request as never, keys: () => keys as never, live: () => ({}) as never };
  const panel = new Panel(ctx, { id: 'p', type: 'agent', stateRev: 1, rev: 1 } as never);
  const sent = () => request.mock.calls.map((c) => (c[1] as { sealed: unknown }).sealed);
  await panel.append({ log: 'a' });
  await panel.append({ log: ['b', 'c'] });
  expect(request).not.toHaveBeenCalled();
  await vi.advanceTimersByTimeAsync(LOG_BATCH_MS);
  expect(sent()).toEqual([{ lines: ['a', 'b', 'c'] }]);
  await panel.append({ log: 'out', stream: 'stdout' });
  await panel.append({ log: 'err', stream: 'stderr' });
  expect(sent()[1]).toEqual({ lines: ['out'], stream: 'stdout' });
  await panel.append({ log: Array(1000).fill('x'), stream: 'stderr' });
  expect((sent()[2] as { lines: string[] }).lines).toHaveLength(1001);
  await panel.append({ row: { id: 'r', title: 'Row' } });
  expect(sent()[3]).toEqual({ row: { id: 'r', title: 'Row' } });
});
