import { afterEach, expect, it, vi } from 'vitest';
import * as sealed from '../fixtures/sealed';
import { Herald, type CardRecord } from './index';
afterEach(() => vi.restoreAllMocks());
const url = 'https://herald.test';
type Route = (init: RequestInit | undefined, url: URL) => unknown;
/** Serves the key directory plus `routes` by `METHOD /path`; records the requests. */
function serve(routes: Record<string, Route>) {
  const seen: { route: string; body: Record<string, unknown> }[] = [];
  vi.spyOn(globalThis, 'fetch').mockImplementation(async (input, init) => {
    const target = new URL(String(input));
    const route = `${init?.method || 'GET'} ${target.pathname}`;
    seen.push({ route, body: init?.body ? JSON.parse(String(init.body)) : undefined });
    if (route === 'GET /api/v1/keys') return Response.json(sealed.directory);
    const handler = routes[route];
    return handler ? Response.json(handler(init, target)) : Response.json({}, { status: 404 });
  });
  return seen;
}
const chatCard = async () => sealed.sealedCard('chat', { title: 'Launch' });

it('reads messages with edits, reactions and pins folded in, and ignores edits by others', async () => {
  const card = await chatCard();
  const a = await sealed.sealedItem(card.id, 'message', { text: 'one' }, { seq: 1 });
  const b = await sealed.sealedItem(card.id, 'message', { text: 'two' }, { by: 'runner', seq: 2 });
  const items = [
    a,
    b,
    await sealed.sealedItem(card.id, 'edit', { item: a.id, text: 'one!' }, { seq: 3 }),
    await sealed.sealedItem(card.id, 'edit', { item: b.id, text: 'hijack' }, { seq: 4 }),
    await sealed.sealedItem(
      card.id,
      'reaction',
      { item: a.id, emoji: '👍' },
      { by: 'runner', seq: 5 },
    ),
    await sealed.sealedItem(card.id, 'pin', { item: b.id }, { seq: 6 }),
  ];
  const seen = serve({
    [`GET /api/v1/cards/${card.id}`]: () => card,
    [`GET /api/v1/cards/${card.id}/items`]: () => ({ items }),
  });
  const herald = new Herald({ apiKey: sealed.token, url });
  const messages = await herald.chat(card.id).read();
  expect(messages.map((m) => [m.text, m.edited ?? false, m.pinned])).toEqual([
    ['one!', true, false],
    ['two', false, true],
  ]);
  expect(messages[0]!.reactions).toEqual({ '👍': [sealed.runner] });
  expect(seen.some((s) => s.route.endsWith('/items'))).toBe(true);
});

it('sends a message as an agent, with its key as sub, and edits and reacts by item ID', async () => {
  const card = await chatCard();
  const seen = serve({
    [`GET /api/v1/cards/${card.id}`]: () => card,
    [`POST /api/v1/cards/${card.id}/items`]: () => ({ seq: 1, at: new Date().toISOString() }),
  });
  const herald = new Herald({ apiKey: sealed.token, url });
  const chat = herald.chat(card.id);
  const { id } = await chat.send({ text: 'hi', replyTo: 3, as: { key: 'lead', name: 'Lead' } });
  await chat.edit(id, 'hello');
  await chat.react(id, '🎉');
  await chat.pin(id, true);
  const posts = seen.filter((s) => s.route.endsWith('/items')).map((s) => s.body);
  expect(posts.map((p) => p.kind)).toEqual(['message', 'edit', 'reaction', 'pin']);
  expect(posts[0]).toMatchObject({ id, sub: 'lead', replyTo: 3 });
  expect(posts[1].sub).toBeUndefined();
  expect(JSON.stringify(posts)).not.toContain('Lead');
});

it('waits for the next message: leases the card, then acknowledges it', async () => {
  const card = await chatCard();
  const item = await sealed.sealedItem(card.id, 'message', { text: 'ping' }, { seq: 4 });
  let leased = false;
  const seen = serve({
    [`GET /api/v1/cards/${card.id}`]: () => card,
    [`POST /api/v1/wakes/${card.id}/lease`]: () =>
      leased ? { lease: null, items: [] } : ((leased = true), { lease: 'l1', items: [item] }),
    [`POST /api/v1/wakes/${card.id}/ack`]: () => ({ ok: true }),
  });
  vi.spyOn(Herald.prototype, 'live', 'get').mockReturnValue({
    subscribe: () => () => {},
    connected: false,
  } as never);
  const herald = new Herald({ apiKey: sealed.token, url });
  const message = await herald.chat(card.id).wait({ timeout: 5 });
  expect(message).toMatchObject({ text: 'ping', seq: 4, sender: sealed.person });
  expect(seen.find((s) => s.route.endsWith('/ack'))!.body).toEqual({ lease: 'l1', seq: 4 });
});

it('keeps agents as keyed agent cards and lists this connection’s own', async () => {
  const seen = serve({});
  const herald = new Herald({ apiKey: sealed.token, url });
  vi.spyOn(globalThis, 'fetch').mockImplementation(async (input, init) => {
    const target = new URL(String(input));
    const route = `${init?.method || 'GET'} ${target.pathname}`;
    seen.push({ route, body: init?.body ? JSON.parse(String(init.body)) : undefined });
    if (route === 'GET /api/v1/keys') return Response.json(sealed.directory);
    if (route === 'POST /api/v1/cards')
      return Response.json(sealed.stored(JSON.parse(String(init!.body))));
    return Response.json([], { status: 200 });
  });
  const agent = await herald.agents.register('lead', {
    name: 'Lead',
    about: 'Reviews',
    types: [{ id: 'approval', label: 'Approval' }],
    chat: true,
  });
  const body = seen.find((s) => s.route === 'POST /api/v1/cards')!.body;
  expect(body).toMatchObject({ kind: 'agent', sub: 'lead', chat: true });
  expect(body.key).toMatch(/^[\w-]{43}$/);
  expect(agent.card.state?.data).toMatchObject({ key: 'lead', name: 'Lead', chat: true });
  expect(herald.agents.agentName('lead')).toBe('Lead');
  expect(herald.chat(agent.card)).toBeTruthy();
  await expect(herald.agents.register('bad key', { name: 'X' })).rejects.toThrow('agent key');
  const own: CardRecord = await sealed.sealedCard(
    'agent',
    { title: 'Lead', data: { key: 'lead' } },
    { key: 'k' },
  );
  vi.mocked(fetch).mockImplementation(async (input) =>
    String(input).endsWith('/keys')
      ? Response.json(sealed.directory)
      : Response.json([own, await sealed.sealedCard('agent', { title: 'Other' })]),
  );
  expect((await herald.agents.list()).map((a) => a.key)).toEqual(['lead']);
});

it('reads the chat settings, stops a loop and changes members', async () => {
  const card = await sealed.sealedCard('chat', { title: 'Launch', data: { context: 2, loop: 2 } });
  const said = (by: 'owner' | 'runner', seq: number) =>
    sealed.sealedItem(card.id, 'message', { text: String(seq) }, { by, seq });
  const items = [await said('owner', 1), await said('runner', 2), await said('runner', 3)];
  const seen = serve({
    [`GET /api/v1/cards/${card.id}`]: () => card,
    [`GET /api/v1/cards/${card.id}/items`]: () => ({ items }),
    [`POST /api/v1/cards/${card.id}/members`]: () => ({ ...card, members: ['a:x'] }),
    [`DELETE /api/v1/cards/${card.id}/members/me`]: () => ({ ok: true }),
  });
  const chat = new Herald({ apiKey: sealed.token, url }).chat(card.id);
  expect(await chat.settings()).toEqual({ context: 2, loop: 2 });
  expect((await chat.read()).map((m) => m.text)).toEqual(['2', '3']);
  expect(await chat.looping()).toBe(true);
  expect(await chat.add('a:x')).toEqual(['a:x']);
  await chat.leave();
  expect(seen.find((s) => s.route.endsWith('/members'))!.body).toEqual({ add: ['a:x'] });
  expect(seen.some((s) => s.route.startsWith('DELETE'))).toBe(true);
});

it('reads summaries and what a message is about, and skips deleted messages', async () => {
  const card = await chatCard();
  const about = { card: crypto.randomUUID(), title: 'Deploy?' };
  const gone = await sealed.sealedItem(card.id, 'message', { text: 'x' }, { seq: 2 });
  const items = [
    await sealed.sealedItem(
      card.id,
      'message',
      { text: 'long', summary: 'Short', about },
      { seq: 1 },
    ),
    { ...gone, sealed: undefined, deleted: true },
  ];
  serve({
    [`GET /api/v1/cards/${card.id}`]: () => card,
    [`GET /api/v1/cards/${card.id}/items`]: () => ({ items }),
  });
  const messages = await new Herald({ apiKey: sealed.token, url }).chat(card.id).read();
  expect(messages).toMatchObject([{ text: 'long', summary: 'Short', about }]);
});
