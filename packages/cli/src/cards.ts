import { readFile } from 'node:fs/promises';
import { Herald, duration, type Card, type CardInit } from '@herald-run/sdk';
import type { Io } from './main';
import { UsageError, sizeSpec } from './compose';
import * as format from './format';

export type CardFlags = {
  json?: boolean;
  input?: string;
  title?: string;
  body?: string;
  kind?: string;
  size?: string;
  data?: string;
  tag?: string[];
  log?: string;
  row?: string;
  message?: string;
  wait?: boolean;
  timeout?: string;
  after?: number;
  sub?: string;
  signal?: AbortSignal;
};
type Json = Record<string, unknown>;
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
/** A card by ID, or by a key of this connection. */
export async function cardOf(client: Herald, ref: string): Promise<Card> {
  return client.getCard(UUID.test(ref) ? ref : await client.cardId(ref));
}
const json = (text: string, name: string): Json => {
  try {
    const value = JSON.parse(text);
    if (value && typeof value === 'object' && !Array.isArray(value)) return value;
  } catch {
    /* Reported below. */
  }
  throw new UsageError(`${name} must be a JSON object.`);
};
/** State fields the flags set on top of `-i` input. */
function fromFlags(flags: CardFlags, base: Json): Json {
  const out = { ...base };
  if (flags.title !== undefined) out.title = flags.title;
  if (flags.body !== undefined) out.body = flags.body;
  if (flags.size) out.size = sizeSpec(flags.size);
  if (flags.tag?.length) out.tags = flags.tag;
  if (flags.data !== undefined) out.data = json(flags.data, '--data');
  return out;
}
/** `herald card set|update|live|append|events|close|rm|get|list`. */
export async function card(
  client: Herald,
  args: string[],
  flags: CardFlags,
  io: Io,
): Promise<number> {
  const [action, ref] = args;
  const print = (human: string, value: unknown) =>
    io.out(flags.json ? JSON.stringify(value) : human);
  const need = () => {
    if (!ref) throw new UsageError(`Usage: herald card ${action} KEY|ID`);
    return ref;
  };
  const base = async () => (flags.input ? json(await readFile(flags.input, 'utf8'), '-i') : {});
  switch (action) {
    case 'set': {
      const input = fromFlags(flags, await base());
      if (flags.kind) input.kind = flags.kind;
      if (!input.kind) throw new UsageError('Give the card a kind: --kind or "kind" in -i input.');
      const created = await client.card(need(), input as CardInit);
      print(created.id, { id: created.id });
      return 0;
    }
    case 'update': {
      const target = await cardOf(client, need());
      const patch = fromFlags(flags, await base());
      if (!Object.keys(patch).length) throw new UsageError('Nothing to update: use -i or flags.');
      await target.update(patch);
      await target.flush();
      print(target.id, { id: target.id });
      return 0;
    }
    case 'live': {
      const target = await cardOf(client, need());
      const patch = flags.data !== undefined ? json(flags.data, '--data') : await base();
      await target.live(patch);
      print(target.id, { id: target.id });
      return 0;
    }
    case 'append': {
      const given = [flags.log, flags.row, flags.message].filter((v) => v !== undefined);
      if (given.length !== 1) throw new UsageError('Give one of --log, --row or --message.');
      const target = await cardOf(client, need());
      if (flags.log !== undefined) await target.append({ log: flags.log });
      else if (flags.row !== undefined) await target.append({ row: json(flags.row, '--row') });
      else await target.append({ message: flags.message! });
      await target.flush();
      print(target.id, { id: target.id });
      return 0;
    }
    case 'events': {
      const target = await cardOf(client, need());
      const timeout = flags.wait
        ? AbortSignal.timeout(duration(flags.timeout || 3600) * 1000)
        : undefined;
      const signal = AbortSignal.any([
        ...(timeout ? [timeout] : []),
        ...(flags.signal ? [flags.signal] : []),
      ]);
      for await (const item of target.events({ sub: flags.sub, signal })) {
        print(format.itemLine(item), item);
        if (flags.wait) return 0;
      }
      return timeout?.aborted ? 1 : 0;
    }
    case 'close': {
      const target = await cardOf(client, need());
      await target.close();
      print(target.id, { id: target.id, status: 'closed' });
      return 0;
    }
    case 'rm': {
      const target = await cardOf(client, need());
      await target.remove();
      print(target.id, { id: target.id, deleted: true });
      return 0;
    }
    case 'get': {
      const { view } = await cardOf(client, need());
      const roster = view.claim ? (await client.workspace())?.members : undefined;
      const claimer = roster?.find((m) => m.id === view.claim?.by)?.name;
      print(format.cardDetail(view, claimer), view);
      return 0;
    }
    case 'list': {
      const list = (await client.cards({ after: flags.after })).flatMap((c) =>
        'deleted' in c ? [] : [c],
      );
      print(list.map(format.cardLine).join('\n') || 'No cards.', list);
      return 0;
    }
  }
  throw new UsageError('Usage: herald card set|update|live|append|events|close|rm|get|list KEY');
}
