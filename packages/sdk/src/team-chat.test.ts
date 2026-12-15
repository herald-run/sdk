import { readFileSync } from 'node:fs';
import { afterEach, expect, it, vi } from 'vitest';
import * as e2ee from './e2ee/index';
import { Herald, type CardRecord, type ItemRecord, type KeyDirectory } from './index';

// Team chat cards from a keyed connection, on the shared workspace vectors.
afterEach(() => vi.restoreAllMocks());
const V = JSON.parse(
  readFileSync(new URL('../fixtures/e2ee-vectors.json', import.meta.url), 'utf8'),
);
const W = V.workspace;
const seedOf = (name: string) => V.keySets.find((s: { name: string }) => s.name === name).seed;
const integration = await e2ee.keySet(seedOf('integration'));
const destination = await e2ee.keySet(seedOf('destination'));
const ana = await e2ee.keyringKeys(W.keyrings.ana);
const token = e2ee.formatToken('hdr_ws-test', seedOf('integration'), W.fingerprint);
const directory: KeyDirectory = {
  account: null,
  certificates: W.certificates.map((c: { name: string; certificate: e2ee.Certificate }) => ({
    ...c.certificate,
    integrationId: c.name,
  })),
  workspace: { chain: W.chain, roster: W.roster },
};
const ws = await e2ee.verifyWorkspace(directory.workspace!, W.fingerprint);
const head1 = await e2ee.workspaceIdentity(W.seeds.identity1);
const at = new Date().toISOString();
const kids = (env: e2ee.SealedEnvelope) => env.to.map((t) => t.kid);
/** A fake server holding one chat card, its items and the chat policy. */
function server(policy: e2ee.SignedChatPolicy | null = null) {
  let card: CardRecord | undefined;
  let items: ItemRecord[] = [];
  const seen: { route: string; body?: any }[] = []; // eslint-disable-line @typescript-eslint/no-explicit-any
  let stale = 0;
  vi.spyOn(globalThis, 'fetch').mockImplementation(async (input, init) => {
    const route = `${init?.method || 'GET'} ${new URL(String(input)).pathname}`;
    const body = init?.body ? JSON.parse(String(init.body)) : undefined;
    seen.push({ route, body });
    if (route === 'GET /api/v1/keys') return Response.json(directory);
    if (route === 'GET /api/v1/chats/policy') return Response.json({ policy });
    if (route === 'POST /api/v1/cards') {
      const members = body.head.head.members.slice(1);
      card = {
        ...{ id: body.id, kind: 'chat', owner: 'a:integration', team: body.team, members },
        ...{ state: body.sealed, chain: [body.head], joined: 0, notify: true, stateRev: 1 },
        ...{ itemsSeq: 0, lastSeq: 0, alert: 0, read: 0, archived: false, muted: false, rev: 1 },
        ...{ createdAt: at, lastAt: at },
      };
      return Response.json(card, { status: 201 });
    }
    if (route.startsWith('GET') && route.endsWith('/items')) return Response.json({ items });
    if (route.startsWith('GET /api/v1/cards/')) return Response.json(card);
    if (route.endsWith('/items')) {
      if (stale-- > 0)
        return Response.json({ error: 'Stale.', code: 'CHAT_STALE' }, { status: 409 });
      return Response.json({ seq: 1, at }, { status: 201 });
    }
    if (route.endsWith('/members')) {
      const members = body.head.head.members.filter((m: string) => m !== card!.owner);
      card = { ...card!, members, chain: [...card!.chain!, body.head], state: body.state };
      return Response.json(card);
    }
    return Response.json({ error: 'Not found.' }, { status: 404 });
  });
  return {
    seen,
    get card() {
      return card!;
    },
    set card(c: CardRecord) {
      card = c;
    },
    set items(list: ItemRecord[]) {
      items = list;
    },
    staleOnce: () => void (stale = 1),
  };
}
const herald = () => new Herald({ apiKey: token, url: 'https://herald.test' });

it('creates a team chat with head v1 and seals state and messages to its members only', async () => {
  const s = server();
  const chat = herald().chat('room', {
    title: 'Ops',
    members: ['h:user-ana', 'h:user-ben', 'a:destination'],
  } as never);
  const { seq } = await chat.send('hello');
  expect(seq).toBe(1);
  const create = s.seen.find((r) => r.route === 'POST /api/v1/cards')!.body;
  const { head, by } = create.head;
  expect([by, head.version, head.prev, head.owners, head.team]).toEqual([
    'a:integration',
    1,
    '',
    ['a:integration'],
    'team-ops',
  ]);
  expect(head.members).toEqual(['a:integration', 'h:user-ana', 'h:user-ben', 'a:destination']);
  // Ben is not in the chat's team: he gets no wrap, and nothing goes to a team key.
  const want = [integration.kid, ana.inboxKid, destination.kid];
  const tip = await e2ee.headHash(head);
  expect(create.sealed.ctx).toMatchObject({ t: 'chatcard', head: tip, team: 'team-ops' });
  expect(kids(create.sealed)).toEqual(want);
  const item = s.seen.find((r) => r.route.endsWith('/items'))!.body.sealed;
  expect(item.ctx).toMatchObject({ t: 'chatitem', head: tip, policy: 0, kind: 'message' });
  expect(kids(item)).toEqual(want);
  expect(kids(item)).not.toContain(W.teams.ops[1]);
});

it('adds key holders under a verified policy, signs member changes and reseals once when stale', async () => {
  const policy = await e2ee.signChatPolicy(ws, head1, { version: 2, adminRead: true });
  const s = server(policy);
  const client = herald();
  const chat = client.chat('room', { title: 'Ops', members: ['a:destination'] } as never);
  await chat.send('hi');
  const first = s.seen.filter((r) => r.route.endsWith('/items'))[0]!.body.sealed;
  expect(kids(first)).toEqual([integration.kid, destination.kid, ana.inboxKid]);
  expect(first.ctx.policy).toBe(2);
  // Removing the destination: head v2 by the owner and the state resealed under it, without it.
  await chat.remove('a:destination');
  const change = s.seen.find((r) => r.route.endsWith('/members'))!.body;
  expect(change.head.head).toMatchObject({ version: 2, members: ['a:integration'] });
  const tip = await e2ee.headHash(change.head.head);
  expect(change.state.ctx).toMatchObject({ t: 'chatcard', head: tip });
  expect(kids(change.state)).toEqual([integration.kid, ana.inboxKid]);
  // A stale write rereads the card and keys, then reseals once.
  s.staleOnce();
  await chat.send('again');
  const items = s.seen.filter((r) => r.route.endsWith('/items'));
  expect(items).toHaveLength(3);
  expect(kids(items[2]!.body.sealed)).toEqual([integration.kid, ana.inboxKid]);
  expect(items[2]!.body.sealed.ctx.head).toBe(tip);
});

it('refuses to send once removed, or when the server lists more than the head', async () => {
  const s = server();
  const id = crypto.randomUUID();
  const card = { id, owner: 'h:user-ana', team: 'team-ops' };
  const signer = { kid: ana.identity.kid, signPriv: ana.identity.signPriv };
  const sign = (head: e2ee.ChatHead) =>
    e2ee.signChatHead({ account: W.workspace, principal: 'h:user-ana', signer }, head);
  const v1 = e2ee.firstChatHead(card, ['a:integration']);
  const tip1 = await e2ee.headHash(v1);
  const ctx = { t: 'chatcard', account: W.workspace, id, head: tip1, team: 'team-ops', policy: 0 };
  const to = [{ kid: integration.kid, box: integration.boxPub }];
  const state = await e2ee.seal({ payload: { title: 'Ana', data: {} }, ctx, signer, to });
  const record = (chain: e2ee.SignedChatHead[], members: string[]): CardRecord => ({
    ...{ id, kind: 'chat', owner: card.owner, team: card.team, members, state, chain },
    ...{ notify: true, stateRev: 1, itemsSeq: 0, lastSeq: 0, alert: 0, read: 0, rev: 1 },
    ...{ archived: false, muted: false, createdAt: at, lastAt: at },
  });
  s.card = record([await sign(v1)], ['a:integration', 'h:user-ben']);
  await expect(herald().chat(id).send('x')).rejects.toThrow('head does not');
  s.card = record([await sign(v1)], ['a:integration']);
  const client = herald();
  expect((await client.getCard(id)).view.state?.title).toBe('Ana');
  await expect(client.chat(id).send('in')).resolves.toMatchObject({ seq: 1 });
  const v2 = await e2ee.nextChatHead(v1, ['h:user-ana']);
  s.card = record([await sign(v1), await sign(v2)], []);
  await expect(herald().chat(id).send('out')).rejects.toThrow('not a member');
});

/** Ana's chat with this connection: head v1, its state, and items sealed by Ana under it. */
async function anaChat() {
  const id = crypto.randomUUID();
  const signer = { kid: ana.identity.kid, signPriv: ana.identity.signPriv };
  const v1 = e2ee.firstChatHead({ id, owner: 'h:user-ana', team: 'team-ops' }, ['a:integration']);
  const chain = [
    await e2ee.signChatHead({ account: W.workspace, principal: 'h:user-ana', signer }, v1),
  ];
  const base = { account: W.workspace, head: await e2ee.headHash(v1), team: 'team-ops' };
  const to = [{ kid: integration.kid, box: integration.boxPub }];
  const seal = (payload: Record<string, unknown>, ctx: object) =>
    e2ee.seal({ payload, ctx: { ...base, ...ctx } as never, signer, to });
  const state = await seal({ title: 'Ana', data: {} }, { t: 'chatcard', id, policy: 0 });
  const record: CardRecord = {
    ...{ id, kind: 'chat', owner: 'h:user-ana', team: 'team-ops', members: ['a:integration'] },
    ...{ state, chain, notify: true, stateRev: 1, itemsSeq: 0, lastSeq: 1, alert: 0, read: 0 },
    ...{ rev: 1, archived: false, muted: false, createdAt: at, lastAt: at },
  };
  const item = async (policy: number) => {
    const iid = crypto.randomUUID();
    const ctx = { t: 'chatitem', card: id, id: iid, kind: 'message', policy };
    const sealed = await seal({ text: 'hi' }, ctx);
    return {
      card: id,
      seq: 1,
      id: iid,
      kind: 'message' as const,
      sender: 'h:user-ana',
      at,
      sealed,
    };
  };
  return { record, item };
}

it('never seals into a team card whose state does not verify, as a chat served as another kind', async () => {
  const s = server();
  const { record } = await anaChat();
  s.card = { ...record, kind: 'agent' };
  const card = await herald().getCard(record.id);
  expect(card.view).toMatchObject({ unverified: true });
  await expect(card.append({ message: 'x' })).rejects.toThrow('not verified');
  await expect(card.live({ n: 1 })).rejects.toThrow('not verified');
  expect(s.seen.filter((r) => r.route.startsWith('POST /api/v1/cards/'))).toEqual([]);
});

it('refetches a newer policy an item names, but only a verified policy raises the floor', async () => {
  const policy = await e2ee.signChatPolicy(ws, head1, { version: 2, adminRead: false });
  const s = server(policy);
  const { record, item } = await anaChat();
  s.card = record;
  s.items = [await item(99)];
  const card = await herald().getCard(record.id);
  expect((await card.items())[0]!.payload).toEqual({ text: 'hi' });
  await card.append({ message: 'x' });
  const sent = s.seen.filter((r) => r.route.endsWith('/items') && r.body)[0]!.body.sealed;
  expect(sent.ctx.policy).toBe(2);
});
