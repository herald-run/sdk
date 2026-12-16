import { afterEach, expect, it, vi } from 'vitest';
import { sealedContracts } from '../fixtures/contracts';
import * as e2ee from './e2ee/index';
import * as sealed from '../fixtures/sealed';
import { E2eeError, Herald, type KeyDirectory } from './index';
import type { CardCreate } from './schema/index';
import { KeyedSession } from './keyed';
afterEach(() => vi.restoreAllMocks());
const { token, keyring, steps } = sealedContracts;
const directory = steps.find((s) => s.name === 'keys')!.response.body as KeyDirectory;
const url = 'https://herald.test';
/** Routes fetches by `METHOD path` prefix and records every request; POST /cards echoes. */
function serve(routes: Record<string, unknown> = {}, keys: unknown = directory) {
  const seen: { route: string; auth: string | null; body?: string }[] = [];
  vi.spyOn(globalThis, 'fetch').mockImplementation(async (input, init) => {
    const route = `${init?.method || 'GET'} ${new URL(String(input)).pathname}`;
    const auth = new Headers(init?.headers).get('Authorization');
    const body = init?.body ? String(init.body) : undefined;
    seen.push({ route, auth, body });
    if (route === 'GET /api/v1/keys') return Response.json(keys);
    if (route === 'POST /api/v1/cards')
      return Response.json(sealed.stored(JSON.parse(body!) as CardCreate));
    const key = Object.keys(routes).find((r) => route.startsWith(r));
    if (!key) return Response.json({ error: 'Not found.' }, { status: 404 });
    const value = routes[key];
    if (typeof value === 'function') return Response.json(value());
    return value instanceof Response ? value : Response.json(value);
  });
  return seen;
}
const body = (seen: { body?: string }[]) => JSON.parse(seen.at(-1)!.body!);
const approval = {
  title: 'Deploy?',
  round: 'round-1',
  actions: [
    { id: 'approve', label: 'Approve', values: {} },
    { id: 'reject', label: 'Reject', values: {} },
  ],
};

it('sends only the auth part of a keyed token', async () => {
  const herald = new Herald({ apiKey: token, url });
  const seed = e2ee.parseToken(token).seed!;
  expect(herald.apiKey).toBe('hdr_test-only');
  const seen = serve();
  await herald.send({ title: 'Hello', body: 'World' });
  expect(seen.map((s) => s.auth)).toEqual(['Bearer hdr_test-only', 'Bearer hdr_test-only']);
  expect(JSON.stringify(seen)).not.toContain(seed);
  expect(JSON.stringify(seen)).not.toContain('World');
  expect(() => new Herald({ apiKey: 'hdr_x.short.fp', url })).toThrow(E2eeError);
  expect(() => new Herald({ apiKey: 'hdr_legacy', url })).toThrow('no end-to-end key');
  // Surrounding whitespace or a missing prefix never sends the seed.
  expect(new Herald({ apiKey: `  ${token}\n`, url }).apiKey).toBe('hdr_test-only');
  expect(new Herald({ apiKey: token.slice(4), url }).apiKey).toBe('test-only');
  expect(new Herald({ apiKey: 'a.b.c', url }).fingerprint).toBeUndefined();
});
it('fails closed without a matching account statement or certificate', async () => {
  const record = await sealed.sealedCard('message', { title: 'Hi' });
  for (const keys of [
    { account: null, certificates: [] },
    { ...directory, certificates: [] },
    { ...directory, account: await e2ee.accountStatement(e2ee.createKeyring('acct-contracts')) },
  ]) {
    const seen = serve({ 'GET /api/v1/cards/': record }, keys);
    const herald = new Herald({ apiKey: token, url });
    await expect(herald.send({ title: 'Hello' })).rejects.toThrow(E2eeError);
    expect((await herald.getCard(record.id)).state).toBeUndefined();
    expect(seen.some((s) => s.route === 'POST /api/v1/cards')).toBe(false);
    vi.restoreAllMocks();
  }
});
it('validates state before sealing and seals only the state', async () => {
  const seen = serve();
  const herald = new Herald({ apiKey: token, url });
  await expect(herald.send({ title: '' })).rejects.toThrow();
  const file = { id: crypto.randomUUID(), name: 'a', size: 1, type: 'text/plain' };
  await expect(herald.send({ title: 'File', files: [file] })).rejects.toThrow(
    'was not uploaded by this keyed client',
  );
  await expect(
    herald.createCard({ kind: 'message', title: 'Big', body: '中'.repeat(50_000) }),
  ).rejects.toMatchObject({ status: 413 });
  await expect(
    herald.createCard({ kind: 'stat', title: 'M', data: { value: {} } }),
  ).rejects.toMatchObject({
    status: 400,
  });
  const card = await herald.send({ title: 'Key', secret: true });
  const sent = body(seen);
  expect(sent).toMatchObject({ id: card.id, kind: 'message', secret: true, files: [] });
  expect(JSON.stringify(sent)).not.toContain('Key');
  expect(sent.sealed.ctx).toEqual({
    t: 'card',
    account: keyring.account,
    id: card.id,
    kind: 'message',
  });
  expect(await sealed.opened(sent.sealed)).toMatchObject({ title: 'Key', data: {} });
});
it('derives keyed card IDs per connection seed and upserts by them', async () => {
  const seen = serve();
  const herald = new Herald({ apiKey: token, url });
  const a = await herald.card('build', { kind: 'stat', title: 'Build', data: { meter: 0.5 } });
  const b = await herald.card('build', { kind: 'stat', title: 'Build', data: { meter: 1 } });
  const c = await herald.card('other', { kind: 'stat', title: 'Other', data: { meter: 0 } });
  expect(a.id).toBe(b.id);
  expect(c.id).not.toBe(a.id);
  expect(a.id).toMatch(/^[0-9a-f]{8}-[0-9a-f]{4}-8[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/);
  const key = body(seen).key;
  expect(key).toMatch(/^[\w-]{43}$/);
  expect(JSON.stringify(seen)).not.toContain('"build"');
});
it('opens cards signed by their owner and flags any other', async () => {
  const record = await sealed.sealedCard('message', { title: 'Mine' });
  const get = async (r: object) => {
    serve({ 'GET /api/v1/cards/': r });
    return (await new Herald({ apiKey: token, url }).getCard(record.id)).view;
  };
  expect((await get(record)).state?.title).toBe('Mine');
  // Signed by the person, yet the owner is this connection: refused.
  expect(await get({ ...record, owner: sealed.person })).toMatchObject({ unverified: true });
  expect(await get({ ...record, kind: 'list' })).toMatchObject({ unverified: true });
  expect(await get({ ...record, id: crypto.randomUUID() })).toMatchObject({ unverified: true });
  const plain = { ...record, state: undefined };
  expect(await get(plain)).toMatchObject({ unverified: true });
  expect((await get(plain)).state).toBeUndefined();
  const bad = await sealed.sealedCard('stat', { title: 'M', data: { value: {} } });
  expect(await get(bad)).toMatchObject({ unverified: true });
});
it('opens items only from the senders their kind allows, and answers that fit', async () => {
  const record = await sealed.sealedCard('message', approval, { status: 'open' });
  const open = async (items: object[]) => {
    serve({ [`GET /api/v1/cards/${record.id}/items`]: { items }, 'GET /api/v1/cards/': record });
    const card = await new Herald({ apiKey: token, url }).getCard(record.id);
    return card.items();
  };
  const submit = { type: 'submit', action: 'approve', value: {}, request: approval.round };
  const [ok, wrong, log, forged, other, replayed, unbound] = await open([
    await sealed.sealedItem(record.id, 'answer', submit),
    await sealed.sealedItem(record.id, 'answer', { ...submit, action: 'nope' }, { seq: 2 }),
    await sealed.sealedItem(record.id, 'log', { lines: ['a'] }, { by: 'runner', seq: 3 }),
    { ...(await sealed.sealedItem(record.id, 'event', submit, { seq: 4 })), sender: sealed.runner },
    {
      ...(await sealed.sealedItem(record.id, 'event', submit, { seq: 5 })),
      card: crypto.randomUUID(),
    },
    // An earlier round's answer, which need not fit this one, and a decline naming no round.
    await sealed.sealedItem(
      record.id,
      'answer',
      { ...submit, action: 'nope', request: 'round-0' },
      { seq: 6 },
    ),
    await sealed.sealedItem(record.id, 'decline', { type: 'decline' }, { seq: 7 }),
  ]);
  expect(ok.payload).toEqual(submit);
  expect(wrong).toMatchObject({ unverified: true });
  expect(log.payload).toEqual({ lines: ['a'] });
  expect(forged).toMatchObject({ unverified: true });
  expect(other).toMatchObject({ unverified: true });
  expect([replayed, unbound]).toMatchObject([{ earlier: true }, { earlier: true }]);
  expect(ok.earlier).toBeUndefined();
  // The ID and kind are bound: a person's event relabelled as an answer fails.
  const event = await sealed.sealedItem(record.id, 'event', submit);
  expect((await open([{ ...event, kind: 'answer' }]))[0]).toMatchObject({ unverified: true });
});
it('waits for the answer through a wake lease and acknowledges what it read', async () => {
  const record = await sealed.sealedCard('message', approval, { status: 'open' });
  const { round: request } = approval;
  const answer = await sealed.sealedItem(record.id, 'answer', {
    type: 'submit',
    action: 'approve',
    value: {},
    request,
  });
  const seen = serve({
    'GET /api/v1/cards/': record,
    [`POST /api/v1/wakes/${record.id}/lease`]: { lease: 'l1', items: [answer] },
  });
  const herald = new Herald({ apiKey: token, url });
  const card = await herald.getCard(record.id);
  expect(await card.wait()).toMatchObject({ action: 'approve', values: {} });
  const decline = await sealed.sealedItem(record.id, 'decline', {
    type: 'decline',
    value: 'No',
    request,
  });
  serve({
    'GET /api/v1/cards/': record,
    [`POST /api/v1/wakes/${record.id}/lease`]: { lease: 'l2', items: [decline] },
  });
  await expect(card.wait()).rejects.toMatchObject({ status: 410 });
  expect(seen.some((s) => s.route.includes('/lease'))).toBe(true);
});
it('takes the newest answer to this round, ignoring earlier rounds', async () => {
  const record = await sealed.sealedCard('message', approval, { status: 'answered' });
  const submit = { type: 'submit', action: 'approve', value: {} };
  const item = (request: string, seq: number) =>
    sealed.sealedItem(record.id, 'answer', { ...submit, request }, { seq });
  let leased = 0;
  const [old, answer, earlier] = [
    await item('round-1', 1),
    await item('round-1', 2),
    await item('round-0', 3),
  ];
  serve({
    [`GET /api/v1/cards/${record.id}/items`]: { items: [old, answer, earlier] },
    'GET /api/v1/cards/': record,
    [`POST /api/v1/wakes/${record.id}/lease`]: () =>
      leased++ ? {} : { lease: 'l', items: [earlier] },
    [`POST /api/v1/wakes/${record.id}/ack`]: {},
  });
  const card = await new Herald({ apiKey: token, url }).getCard(record.id);
  expect((await card.wait()).item.id).toBe(answer.id);
});
it("ignores an earlier round's answer when the server rolls the state back to that round", async () => {
  const current = await sealed.sealedCard('message', { ...approval, round: 'round-2' });
  const rolled = await sealed.sealedCard('message', approval, {
    id: current.id,
    status: 'answered',
  });
  const old = await sealed.sealedItem(current.id, 'answer', {
    ...{ type: 'submit', action: 'approve', value: {}, request: 'round-1' },
  });
  serve({ 'GET /api/v1/cards/': current });
  const card = await new Herald({ apiKey: token, url }).getCard(current.id);
  let leased = 0;
  serve({
    [`GET /api/v1/cards/${current.id}/items`]: { items: [old] },
    'GET /api/v1/cards/': rolled,
    [`POST /api/v1/wakes/${current.id}/lease`]: () =>
      leased++ ? {} : { lease: 'l', items: [old] },
    [`POST /api/v1/wakes/${current.id}/ack`]: {},
  });
  await expect(card.wait()).rejects.toMatchObject({ status: 410 });
});
it('opens each request in a new round, which state writes keep', async () => {
  serve({ 'PUT /api/v1/cards/': { stateRev: 2, rev: 2 } });
  const herald = new Herald({ apiKey: token, url });
  const card = await herald.askCard({ title: 'Ship?', actions: ['Yes'] });
  const round = card.state!.round;
  expect(round).toEqual(expect.any(String));
  await card.set({ title: 'Shipped' });
  await card.flush();
  expect(card.state!.round).toBe(round);
  expect((await herald.askCard({ title: 'Again?', actions: ['Yes'] })).state!.round).not.toBe(
    round,
  );
});
it('reveals secret file fields as downloadable attachments, refusing malformed ones', async () => {
  const id = crypto.randomUUID();
  const key = e2ee.fileKey();
  const file = { id: crypto.randomUUID(), name: 'id_ed25519', type: 'text/plain', size: 4, key };
  const bytes = new Uint8Array(
    await new Response(e2ee.sealFile(key, new Uint8Array(4))).arrayBuffer(),
  );
  serve({
    [`POST /api/v1/cards/${id}/secrets`]: {
      token: await sealed.sealedSecret(id, 'token', 'test-only'),
      cert: await sealed.sealedSecret(id, 'cert', [file]),
    },
    [`GET /api/v1/files/${file.id}`]: new Response(bytes),
  });
  const herald = new Herald({ apiKey: token, url });
  expect(await herald.revealSecrets(id)).toEqual({ token: 'test-only', cert: [file] });
  expect((await (await herald.download(file.id)).bytes()).length).toBe(4);
  serve({
    [`POST /api/v1/cards/${id}/secrets`]: { cert: await sealed.sealedSecret(id, 'cert', []) },
  });
  await expect(herald.revealSecrets(id)).rejects.toThrow('Malformed secret');
  await expect(herald.download(crypto.randomUUID())).rejects.toThrow('attachment of an opened');
});
it('sends as a registered agent with its name sealed and its key as sub', async () => {
  const seen = serve();
  const herald = new Herald({ apiKey: token, url });
  await expect(herald.send({ title: 'Hi', as: 'lead' })).rejects.toMatchObject({ status: 404 });
  await herald.agents.register('lead', { name: 'Lead Agent', status: 'busy' });
  expect(body(seen)).toMatchObject({ kind: 'agent', sub: 'lead' });
  await herald.send({ title: 'Hi', as: 'lead' });
  expect(seen.at(-1)!.body).not.toContain('Lead Agent');
  expect(body(seen)).toMatchObject({ kind: 'message', sub: 'lead' });
  expect(await sealed.opened(body(seen).sealed)).toMatchObject({
    as: { key: 'lead', name: 'Lead Agent' },
  });
  await expect(herald.send({ title: 'Hi', as: { key: 'x', name: ' ' } })).rejects.toThrow();
  // A client's own agent is the sub of what it creates.
  await new Herald({ apiKey: token, url, agent: 'me' }).send('Hello');
  expect(body(seen)).toMatchObject({ sub: 'me' });
});
it('binds live frames to the card and its state revision', async () => {
  const { seed, fingerprint } = e2ee.parseToken(token);
  const keys = new KeyedSession(seed!, fingerprint!, async () => directory);
  const record = await sealed.sealedCard('stat', { title: 'Build' });
  const view = await keys.openCard(record);
  const frame = {
    from: sealed.runner,
    rev: 1,
    sealed: await keys.sealLive(view, 1, { patch: { value: 0.5 } }),
  };
  expect(await keys.openLive(view, frame)).toMatchObject({ patch: { value: 0.5 } });
  await expect(keys.openLive(view, { ...frame, rev: 2 })).rejects.toThrow(E2eeError);
  await expect(keys.openLive({ ...view, id: crypto.randomUUID() }, frame)).rejects.toThrow(
    E2eeError,
  );
  await expect(keys.openLive(view, { ...frame, from: sealed.person })).rejects.toThrow(E2eeError);
  await expect(keys.sealLive(view, 1, { patch: 'x'.repeat(5000) })).rejects.toMatchObject({
    status: 413,
  });
});
