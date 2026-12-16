import { spawn } from 'node:child_process';
import type { Card, Herald, ItemView, Wake } from '@herald-run/sdk';

export type ListenOptions = {
  exec?: string;
  /** Handles only this agent's wakes. */
  sub?: string;
  /** Seconds a handler may run (default 3600). */
  timeout?: number;
  signal?: AbortSignal;
  out: (line: string) => void;
  env: Record<string, string | undefined>;
  /** Lets tests drive one pass. */
  once?: boolean;
};
const view = (item: ItemView) => ({
  seq: item.seq,
  id: item.id,
  kind: item.kind,
  sender: item.sender,
  at: item.at,
  ...(item.sub && { sub: item.sub }),
  ...(item.locked || item.unverified ? { unreadable: true } : { payload: item.payload }),
});
/** Runs `command` with the wake as JSON on stdin; true when it exits 0. */
function run(
  command: string,
  wake: Wake,
  items: ItemView[],
  env: ListenOptions['env'],
  seconds: number,
  running: { current?: { card: string; sub: string; stop: () => void } },
) {
  const body = JSON.stringify({ ...wake, items: items.map(view) });
  return new Promise<boolean>((resolve) => {
    const child = spawn('/bin/sh', ['-c', command], {
      env: {
        ...env,
        HERALD_CARD: wake.card,
        HERALD_SUB: wake.sub ?? '',
        HERALD_REASON: wake.reason,
      },
      stdio: ['pipe', 'inherit', 'inherit'],
    });
    const stop = () => child.kill('SIGTERM');
    const timer = setTimeout(stop, seconds * 1000);
    running.current = { card: wake.card, sub: wake.sub ?? '', stop };
    child.on('error', () => resolve(false));
    child.on('close', (code) => {
      clearTimeout(timer);
      running.current = undefined;
      resolve(code === 0);
    });
    child.stdin.on('error', () => {});
    child.stdin.end(body);
  });
}
/**
 * Handles the cards' wakes: each wake's items are leased, then printed as JSON lines or handed to
 * `exec`, and acknowledged when handled. Runs until the signal ends.
 */
export async function listen(client: Herald, options: ListenOptions): Promise<void> {
  const { signal } = options;
  const cards = new Map<string, Card>();
  const running: Parameters<typeof run>[5] = {};
  let kicked = false; // eslint-disable-line no-useless-assignment
  let wake: (() => void) | undefined;
  const kick = () => {
    kicked = true;
    wake?.();
  };
  const unsubscribe = client.live.subscribe((event) => {
    if (event.type === 'open' || event.type === 'item') kick();
    // A person asked this agent to stop: the handler it runs for that card ends.
    const now = running.current;
    if (event.type === 'halt' && now?.card === event.card && (!event.sub || now.sub === event.sub))
      now.stop();
  });
  signal?.addEventListener('abort', kick, { once: true });
  try {
    while (!signal?.aborted) {
      kicked = false;
      let handled = 0;
      for (const w of await client.wakes()) {
        if (signal?.aborted) break;
        if (options.sub && w.sub !== options.sub) continue;
        if (w.leasedUntil && Date.parse(w.leasedUntil) > Date.now()) continue;
        let card = cards.get(w.card);
        if (!card) cards.set(w.card, (card = await client.getCard(w.card)));
        const lease = await card.lease({ sub: w.sub, signal });
        if (!lease) continue;
        handled++;
        if (options.exec) {
          if (
            await run(options.exec, w, lease.items, options.env, options.timeout ?? 3600, running)
          )
            await lease.ack();
        } else {
          for (const item of lease.items)
            options.out(
              JSON.stringify({ card: w.card, ...(w.sub && { sub: w.sub }), ...view(item) }),
            );
          await lease.ack();
        }
      }
      if (options.once) return;
      if (handled || kicked) continue;
      await new Promise<void>((resolve) => {
        const timer = setTimeout(() => wake?.(), client.live.connected ? 300_000 : 15_000);
        wake = () => {
          clearTimeout(timer);
          wake = undefined;
          resolve();
        };
      });
    }
  } finally {
    unsubscribe();
  }
}
