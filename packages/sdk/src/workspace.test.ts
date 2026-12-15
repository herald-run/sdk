import { readFileSync } from 'node:fs';
import { afterEach, expect, it, vi } from 'vitest';
import * as e2ee from './e2ee/index';
import { Herald, HeraldError, version, type KeyDirectory, type PanelRecord } from './index';
import { KeyedSession } from './keyed';
import type { PanelCreate } from './schema/index';
afterEach(() => {
  vi.restoreAllMocks();
  vi.unstubAllEnvs();
});
// Team workspace behaviour of a keyed client, on the shared workspace vectors.
const V = JSON.parse(
  readFileSync(new URL('../fixtures/e2ee-vectors.json', import.meta.url), 'utf8'),
);
const W = V.workspace;
const integration = V.keySets.find((s: { name: string }) => s.name === 'integration');
const token = e2ee.formatToken('hdr_ws-test', integration.seed, W.fingerprint);
const url = 'https://herald.test';
const directory: KeyDirectory = {
  account: null,
  certificates: W.certificates.map((c: { name: string; certificate: e2ee.Certificate }) => ({
    ...c.certificate,
    integrationId: c.name,
  })),
  workspace: { chain: W.chain, roster: W.roster },
};
const at = new Date().toISOString();
/** What a server stores for a `POST /panels` body. */
const stored = (body: PanelCreate, extra: Partial<PanelRecord> = {}): PanelRecord => ({
  ...{ id: body.id, type: body.type, owner: 'a:integration', team: body.team, state: body.sealed },
  ...{ members: ['a:integration'], notify: true, stateRev: 1, itemsSeq: 0, lastSeq: 0, alert: 0 },
  ...{ read: 0, archived: false, muted: false, rev: 1, createdAt: at, lastAt: at },
  ...(body.status && { status: body.status }),
  ...extra,
});
type Seen = { route: string; headers: Headers; body?: string };
function serve(routes: Record<string, unknown | ((body?: string) => unknown)>) {
  const seen: Seen[] = [];
  vi.spyOn(globalThis, 'fetch').mockImplementation(async (input, init) => {
    const route = `${init?.method || 'GET'} ${new URL(String(input)).pathname}`;
    const body = init?.body ? String(init.body) : undefined;
    seen.push({ route, headers: new Headers(init?.headers), body });
    const key = Object.keys(routes).find((r) => route.startsWith(r));
    const value = key && routes[key];
    if (!key) return Response.json({ error: 'Not found.' }, { status: 404 });
    const out = typeof value === 'function' ? value(body) : value;
    return out instanceof Response ? out : Response.json(out);
  });
  return seen;
}
const echo = (body?: string) => stored(JSON.parse(body!));

it('seals to the default team key, sends client headers and stores the pin', async () => {
  const pins: e2ee.WorkspacePin[] = [];
  const herald = new Herald({
    apiKey: token,
    url,
    workspace: W.workspace,
    onPin: (p) => pins.push(p),
  });
  const seen = serve({ 'GET /api/v1/keys': directory, 'POST /api/v1/panels': echo });
  await herald.send({ title: 'Restart?' });
  const body = JSON.parse(seen[1].body!);
  expect(body.team).toBe('team-ops');
  expect(body.sealed.ctx).toMatchObject({ t: 'panel', account: W.workspace, team: 'team-ops' });
  expect(body.sealed.to.map((t: { kid: string }) => t.kid)).toEqual([
    W.teams.ops[1],
    integration.kid,
  ]);
  expect(seen[1].headers.get('X-Herald-Client')).toBe(`sdk/${version}`);
  expect(seen[1].headers.get('Herald-Workspace')).toBe(W.workspace);
  expect(pins).toEqual([W.pin]);
  expect(await herald.workspace()).toMatchObject({
    id: W.workspace,
    epoch: 2,
    teams: [{ id: 'team-ops', slug: 'ops' }],
  });
  await expect(herald.send({ title: 'x', team: 'all' })).rejects.toThrow(
    'may not address team all',
  );
  await expect(herald.send({ title: 'x', team: 'nope' })).rejects.toThrow('Unknown team nope');
});

it('reloads the keys and reseals once after a stale team key', async () => {
  let posts = 0;
  const stale = (body?: string) =>
    ++posts === 1
      ? Response.json({ error: 'Stale.', code: 'E2EE_STALE_KEY' }, { status: 409 })
      : echo(body);
  const seen = serve({ 'GET /api/v1/keys': directory, 'POST /api/v1/panels': stale });
  await new Herald({ apiKey: token, url }).send({ title: 'Restart?' });
  expect(seen.map((s) => s.route)).toEqual([
    'GET /api/v1/keys',
    'POST /api/v1/panels',
    'GET /api/v1/keys',
    'POST /api/v1/panels',
  ]);
  const always = () => Response.json({ error: 'Stale.', code: 'E2EE_STALE_KEY' }, { status: 409 });
  vi.restoreAllMocks();
  serve({ 'GET /api/v1/keys': directory, 'POST /api/v1/panels': always });
  await expect(new Herald({ apiKey: token, url }).send({ title: 'x' })).rejects.toThrow(
    HeraldError,
  );
});

it('opens answers only from members of the panel team', async () => {
  const ws = await e2ee.verifyWorkspace({ chain: W.chain, roster: W.roster }, W.fingerprint);
  let record: PanelRecord | undefined;
  serve({
    'GET /api/v1/keys': directory,
    'POST /api/v1/panels': (body?: string) => (record = echo(body)),
  });
  const herald = new Herald({ apiKey: token, url });
  const panel = await herald.askPanel({ title: 'Restart?', actions: ['Yes', 'No'] });
  const answer = async (user: 'ana' | 'ben', team = 'team-ops') => {
    const keys = await e2ee.keyringKeys(W.keyrings[user]);
    const id = crypto.randomUUID();
    const signer = { kid: ws.members.get('user-' + user)!.kid, signPriv: keys.identity.signPriv };
    const ctx = { t: 'item', account: W.workspace, team, panel: panel.id, id, kind: 'answer' };
    const payload = { type: 'submit', action: 'yes', value: {} };
    const to = [{ kid: integration.kid, box: integration.boxPub }];
    const sealed = await e2ee.seal({ payload, ctx, signer, to });
    return { panel: panel.id, seq: 1, id, kind: 'answer', sender: 'h:user-' + user, at, sealed };
  };
  const items = [await answer('ana'), await answer('ben'), await answer('ana', 'team-all')];
  vi.restoreAllMocks();
  serve({
    'GET /api/v1/keys': directory,
    [`GET /api/v1/panels/${panel.id}/items`]: { items },
    [`GET /api/v1/panels/${panel.id}`]: () => record,
  });
  const [ana, ben, moved] = await (await herald.getPanel(panel.id)).items();
  expect(ana.payload).toMatchObject({ action: 'yes' });
  // Ben is not in the ops team; an envelope for another team does not match the panel.
  expect(ben.unverified).toBe(true);
  expect(moved.unverified).toBe(true);
  // A record moved to another team no longer matches its envelope.
  record = { ...record!, team: 'team-all' };
  expect((await new Herald({ apiKey: token, url }).getPanel(panel.id)).view.unverified).toBe(true);
});

it('fails closed on rolled-back rosters and personal directories', async () => {
  const cases: [Partial<e2ee.WorkspacePin>, KeyDirectory][] = [
    [{ epoch: 3 }, directory],
    [{}, { ...directory, workspace: undefined }],
  ];
  for (const [change, keys] of cases) {
    serve({ 'GET /api/v1/keys': keys, 'POST /api/v1/panels': echo });
    const herald = new Herald({ apiKey: token, url, pin: { ...W.pin, ...change } });
    await expect(herald.send({ title: 'x' })).rejects.toThrow(e2ee.E2eeError);
    vi.restoreAllMocks();
  }
});

it('takes a panel team only from a verified envelope or its own send', async () => {
  const keyed = () => new KeyedSession(integration.seed, W.fingerprint, async () => directory);
  const k = keyed();
  const id = crypto.randomUUID();
  const own = await k.sealPanel({ id, type: 'message' }, { title: 'x' });
  expect(await k.teamOf(id)).toBe('team-ops');
  const record = stored({ id, type: 'message', team: own.team, sealed: own.sealed, files: [] });
  expect((await keyed().openPanel(record)).state?.title).toBe('x');
  // A team this connection is not certified for, or a wrong owner, records nothing.
  for (const bad of [
    { ...record, team: 'team-all' },
    { ...record, owner: 'h:user-ana' },
  ]) {
    const s = keyed();
    expect((await s.openPanel(bad)).unverified).toBe(true);
    await expect(s.teamOf(bad.id)).rejects.toThrow('The record has no team');
  }
  // Secret receivers must be members of the panel's verified team.
  const { claim, sig } = W.receiver;
  const receiver = {
    claimId: claim.claimId,
    publicKey: claim.publicKey,
    sig,
    member: claim.member,
  };
  const r = keyed();
  const panel = { ...record, id: claim.message };
  const other = await r.sealPanel({ id: claim.message, type: 'message' }, { title: 'x' });
  const sealedPanel = { ...panel, state: other.sealed };
  const fresh = keyed();
  expect(await fresh.checkReceiver(claim.message, receiver, async () => sealedPanel)).toBe(
    receiver,
  );
  await expect(
    fresh.checkReceiver(
      claim.message,
      { ...receiver, member: 'user-ben' },
      async () => sealedPanel,
    ),
  ).rejects.toThrow('Not a member of the team');
});

it('reads HERALD_PIN and fails closed on a newer pin', async () => {
  vi.stubEnv('HERALD_PIN', JSON.stringify({ ...W.pin, epoch: 3 }));
  serve({ 'GET /api/v1/keys': directory, 'POST /api/v1/panels': echo });
  await expect(new Herald({ apiKey: token, url }).send({ title: 'x' })).rejects.toThrow(
    'Stale roster epoch',
  );
  vi.stubEnv('HERALD_PIN', '{"workspace":"ws_x"}');
  expect(() => new Herald({ apiKey: token, url })).toThrow('Malformed workspace pin');
});

it('keeps keyring anchors: no root swap, no pin downgrade', async () => {
  const keyring = e2ee.createKeyring('user-ana');
  const anchor = { workspace: W.workspace, fingerprint: W.fingerprint, pin: W.pin };
  const pinned = e2ee.keyringPin(keyring, anchor);
  expect(pinned.workspaces).toEqual([anchor]);
  expect(e2ee.parseWorkspacePin(JSON.stringify(W.pin))).toEqual(W.pin);
  const newer = { ...W.pin, epoch: 3, roster: W.pin.link };
  expect(e2ee.keyringPin(pinned, { ...anchor, pin: newer }).workspaces).toEqual([
    { ...anchor, pin: newer },
  ]);
  expect(e2ee.keyringPin(pinned, { ...anchor, pin: undefined }).workspaces).toEqual([anchor]);
  expect(() => e2ee.keyringPin(e2ee.keyringPin(pinned, { ...anchor, pin: newer }), anchor)).toThrow(
    'Stale roster epoch',
  );
  const other = await e2ee.fingerprint(W.identities[1].signPub);
  expect(() => e2ee.keyringPin(pinned, { ...anchor, fingerprint: other })).toThrow(
    'Workspace fingerprint mismatch',
  );
});

it('re-certifies only certificates verified under the previous roster, teams intersected', async () => {
  const previous = await e2ee.verifyWorkspace({ chain: W.chain, roster: W.roster }, W.fingerprint);
  const head = await e2ee.workspaceIdentity(W.identities[1].seed);
  const r = W.roster.roster;
  const ana = { ...r.members[0], teams: ['team-all'] };
  const next = await e2ee.signRoster(
    { epoch: 3, members: [ana], teams: r.teams, head: W.chain[1] },
    head,
  );
  const current = await e2ee.verifyWorkspace({ chain: W.chain, roster: next }, W.fingerprint);
  // Ana's connection keeps only the teams she had when she certified it, not her new ones.
  const cert = W.certificates[0].certificate;
  const again = await e2ee.recertifyWorkspace(cert, { previous, current, identity: head });
  expect(again.certificate).toMatchObject({ teams: ['team-ops'], epoch: 3 });
  expect(again.certificate.by).toBeUndefined();
  expect((await e2ee.verifyWorkspaceCertificate(again, current)).teams).toEqual(['team-ops']);
  const failing = W.negative.find(
    (c: { name: string }) => c.name === 'member without connect',
  ).certificate;
  await expect(
    e2ee.recertifyWorkspace(failing, { previous, current, identity: head }),
  ).rejects.toThrow('may not connect');
  const old = await e2ee.workspaceIdentity(W.identities[0].seed);
  await expect(e2ee.recertifyWorkspace(cert, { previous, current, identity: old })).rejects.toThrow(
    're-signed by the head',
  );
  await expect(
    e2ee.recertifyWorkspace(cert, { previous: current, current, identity: head }),
  ).rejects.toThrow('Not the previous roster');
});

it('chat fetches the signed policy, pins its version and verifies a member-signed one', async () => {
  const ws = await e2ee.verifyWorkspace({ chain: W.chain, roster: W.roster }, W.fingerprint);
  const head = await e2ee.workspaceIdentity(W.seeds.identity1);
  const policy = (version: number) => e2ee.signChatPolicy(ws, head, { version, adminRead: true });
  const [ana, ben] = ['user-ana', 'user-ben'].map((u) => ws.members.get(u)!);
  const [human, me, nonce] = ['h:user-ben', 'a:integration', 'n'.repeat(22)];
  const room: e2ee.ChatRoom = {
    ...{ id: await e2ee.roomId([human, me], nonce), kind: 'dm', nonce, head: 'head-1' },
    ...{ headVersion: 1, lastSeq: 1, lastAt: 1, readSeq: 0, unread: 0 },
    members: [
      { principal: human, type: 'human', kid: ben.inboxKid, readSeq: 0 },
      { principal: me, type: 'agent', kid: integration.kid, readSeq: 0 },
    ],
  };
  const keys = await e2ee.keyringKeys(W.keyrings.ben);
  const benSigns = async (version: number) => {
    const benKeys: e2ee.ChatKeys = {
      ...{ account: W.workspace, principal: human, openers: [], policy: version },
      signer: { kid: ben.kid, signPriv: keys.identity.signPriv },
      recipient: (p) =>
        p === human
          ? { kid: ben.inboxKid, box: ben.inbox }
          : { kid: integration.kid, box: integration.boxPub },
      verifier: () => undefined,
    };
    const id = crypto.randomUUID();
    const envelope = await e2ee.sealChat(benKeys, room, { id, text: 'v' + version });
    return {
      seq: 1,
      id,
      sender: human,
      sub: '',
      at: 1,
      kind: 'message',
      audience: 'all',
      envelope,
    };
  };
  let [served, signed] = [await policy(2), await benSigns(3)];
  const seen = serve({
    'GET /api/v1/keys': directory,
    'GET /api/v1/chats/policy': () => ({ policy: served }),
    [`GET /api/v1/chats/${room.id}/messages`]: () => ({ messages: [signed], more: false }),
    [`GET /api/v1/chats/${room.id}`]: room,
    [`POST /api/v1/chats/${room.id}/messages`]: { seq: 2, id: 'x' },
  });
  const pins: e2ee.WorkspacePin[] = [];
  const chat = new Herald({
    apiKey: token,
    url,
    workspace: W.workspace,
    onPin: (p) => pins.push(p),
  }).chat;
  const fetches = () => seen.filter((s) => s.route === 'GET /api/v1/chats/policy').length;
  const sent = async () => {
    await chat.send(room.id, 'hi');
    const posts = seen.filter((s) => s.route.startsWith('POST'));
    const { envelope } = JSON.parse(posts.at(-1)!.body!);
    return { kids: envelope.to.map((r: { kid: string }) => r.kid).sort(), ctx: envelope.ctx };
  };
  const all = [ben.inboxKid, integration.kid, ana.inboxKid].sort();
  expect(await sent()).toMatchObject({ kids: all, ctx: { member: me, policy: 2 } });
  expect(pins.at(-1)).toEqual({ ...W.pin, policy: 2 });
  // Ben signed 3, which the server cannot show: one refetch, then `adminRead` is off, not an error.
  expect((await chat.read(room.id)).messages[0]).toMatchObject({ text: 'v3' });
  expect(await sent()).toMatchObject({ kids: [ben.inboxKid, integration.kid].sort() });
  expect(fetches()).toBe(2);
  // A hostile member's huge version is ignored the same way.
  signed = await benSigns(Number.MAX_SAFE_INTEGER);
  await chat.read(room.id);
  expect(await sent()).toMatchObject({ ctx: { policy: 2 } });
  expect(fetches()).toBe(3);
  // A claim the server can show raises the pinned floor.
  [served, signed] = [await policy(4), await benSigns(4)];
  const fresh = new Herald({
    ...{ apiKey: token, url, workspace: W.workspace },
    ...{ pin: pins.at(-1), onPin: (p: e2ee.WorkspacePin) => pins.push(p) },
  }).chat;
  await fresh.read(room.id);
  await fresh.send(room.id, 'hi');
  expect(pins.at(-1)).toEqual({ ...W.pin, policy: 4 });
  // After a restart the pin keeps the floor, so the server cannot replay an older policy.
  served = await policy(3);
  const pinned = new Herald({
    apiKey: token,
    url,
    workspace: W.workspace,
    pin: { ...W.pin, policy: 4 },
  });
  await expect(pinned.chat.send(room.id, 'again')).rejects.toThrow('rolled back');
});
