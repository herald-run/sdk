import { afterAll, beforeAll, beforeEach, expect, it } from 'vitest';
import { createServer as http } from 'node:http';
import { mkdir, mkdtemp, readFile, rm, stat, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { InMemoryTransport } from '@modelcontextprotocol/sdk/inMemory.js';
import contracts from '@herald-run/sdk/fixtures/contracts.json';
import type { CardRecord } from '@herald-run/sdk/schema';
import * as sealed from '../../sdk/fixtures/sealed';
import { connect } from './auth';
import { createServer } from './server';

const canary = 'test-only-secret-value';
type Seen = { method: string; url: string; auth?: string; body: string };
type Reply = { status: 'answered' | 'declined' | 'expired' | 'none'; payload?: object };
let seen: Seen[] = [];
let reply: Reply = { status: 'answered', payload: { type: 'submit', value: { reply: 'ok' } } };
/** The last card this connection created. */
let request: CardRecord;
let chat: CardRecord;
const cards = new Map<string, CardRecord>();
const server = http(async (req, res) => {
  let body = '';
  for await (const chunk of req) body += chunk;
  seen.push({ method: req.method!, url: req.url!, auth: req.headers.authorization, body });
  const input = body && req.headers['content-type']?.includes('json') ? JSON.parse(body) : {};
  res.setHeader('Content-Type', 'application/json');
  const url = req.url!.replace('/api/v1', '').split('?')[0]!;
  let result: unknown = {};
  if (url === '/keys') result = sealed.directory;
  else if (url === '/files' && req.method === 'POST')
    result = { ...input, id: '00000000-0000-4000-8000-000000000001' };
  else if (url === '/cards' && req.method === 'POST') {
    const card = sealed.stored(input);
    cards.set(card.id, card);
    if (input.kind === 'message') request = card;
    result = card;
  } else if (url === '/cards') result = [];
  else if (/^\/cards\/[^/]+\/items$/.test(url) && req.method === 'GET') result = { items: [] };
  else if (url === `/cards/${request?.id}`)
    result = {
      ...request,
      status: reply.status === 'answered' || reply.status === 'none' ? 'open' : reply.status,
    };
  else if (cards.has(url.split('/')[2]!) && /^\/cards\/[^/]+$/.test(url))
    result = cards.get(url.split('/')[2]!);
  else if (url === `/wakes/${request?.id}/lease`)
    result =
      reply.payload && reply.status !== 'none'
        ? {
            lease: 'l',
            items: [
              await sealed.sealedItem(
                request.id,
                reply.status === 'declined' ? 'decline' : 'answer',
                { ...reply.payload, request: await sealed.roundOf(request.state!) } as never,
              ),
            ],
          }
        : {};
  else if (url === `/cards/${request?.id}/secrets`)
    result = { secret: await sealed.sealedSecret(request.id, 'secret', canary) };
  else if (/^\/cards\/[^/]+\/state$/.test(url)) result = { stateRev: 2 };
  else if (/^\/cards\/[^/]+\/items$/.test(url) && req.method === 'POST')
    result = { seq: 1, at: new Date().toISOString() };
  res.end(JSON.stringify(result));
});
let folder: string, base: string, client: Client;
beforeAll(async () => {
  folder = await mkdtemp(join(tmpdir(), 'herald-mcp-'));
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  base = 'http://127.0.0.1:' + (server.address() as { port: number }).port;
  chat = await sealed.sealedCard('chat', { title: 'Launch' });
  cards.set(chat.id, chat);
  const env = { HERALD_URL: base, HERALD_API_KEY: sealed.token };
  const [a, b] = InMemoryTransport.createLinkedPair();
  await createServer(() => connect(env, folder)).connect(a);
  client = new Client({ name: 'test', version: '1' });
  await client.connect(b);
});
afterAll(async () => {
  await client.close();
  server.closeAllConnections();
  await new Promise<void>((resolve) => server.close(() => resolve()));
  await rm(folder, { recursive: true, force: true });
});
beforeEach(() => {
  seen = [];
  reply = { status: 'answered', payload: { type: 'submit', value: { reply: 'ok' } } };
});
const last = (match: (s: Seen) => boolean) => seen.filter(match).at(-1);
const call = async (name: string, args: Record<string, unknown>) => {
  const result = (await client.callTool({ name, arguments: args })) as {
    content: { text: string }[];
    isError?: boolean;
  };
  const text = result.content[0].text;
  return { text, error: !!result.isError, data: result.isError ? undefined : JSON.parse(text) };
};
/** The state of the last card created. */
const posted = async () =>
  sealed.opened(
    JSON.parse(last((s) => s.method === 'POST' && s.url === '/api/v1/cards')!.body).sealed,
  );

it('lists every tool with a description', async () => {
  const { tools } = await client.listTools();
  expect(tools.map((t) => t.name).sort()).toEqual(
    [
      'agent_register',
      'ask',
      'card_append',
      'card_close',
      'card_events',
      'card_get',
      'card_set',
      'card_update',
      'cards_list',
      'chat_edit',
      'chat_pin',
      'chat_react',
      'chat_read',
      'chat_send',
      'chat_wait',
      'download_file',
      'presence_set',
      'request_file',
      'request_secret',
      'send',
      'send_secret',
      'wait',
    ].sort(),
  );
  for (const tool of tools) expect(tool.description!.length).toBeGreaterThan(30);
});

it('sends markdown with uploaded files', async () => {
  const path = join(folder, 'report.md');
  await writeFile(path, '# Report');
  const result = await call('send', {
    title: 'Done',
    body: '**ok**',
    files: [path],
    size: { w: 4, h: 2 },
  });
  expect(result.data).toEqual({ id: request.id });
  expect(seen.every((s) => s.auth === `Bearer ${sealed.auth}`)).toBe(true);
  expect(seen.map((s) => s.method + ' ' + s.url).filter((s) => s.includes('files'))).toEqual([
    'POST /api/v1/files',
    'PUT /api/v1/files/00000000-0000-4000-8000-000000000001',
  ]);
  const state = await posted();
  expect(state).toMatchObject({ title: 'Done', body: '**ok**', size: { w: 4, h: 2 } });
  expect((state.files as object[])[0]).toMatchObject({ name: 'report.md', type: 'text/markdown' });
});

it('asks approval, choices and free-text questions', async () => {
  reply = { status: 'answered', payload: { type: 'submit', action: 'approve', value: {} } };
  const approved = await call('ask', { title: 'Deploy?', approval: true });
  expect(approved.data).toMatchObject({
    status: 'answered',
    actionLabel: 'Approve',
    approved: true,
  });
  expect(await posted()).toMatchObject({ actions: [{ label: 'Approve' }, { label: 'Reject' }] });

  reply = { status: 'answered', payload: { type: 'submit', value: { choice: 'b' } } };
  const chosen = await call('ask', { title: 'Which?', choices: ['a', 'b'] });
  expect(chosen.data).toMatchObject({ status: 'answered', values: { choice: 'b' } });

  reply = { status: 'answered', payload: { type: 'submit', value: { reply: 'ok' } } };
  const free = await call('ask', { title: 'Why?' });
  expect(free.data.values).toEqual({ reply: 'ok' });
  expect(await posted()).toMatchObject({ fields: [{ id: 'reply', type: 'textarea' }] });
  expect((await call('ask', { title: 'x', approval: true, choices: ['a', 'b'] })).error).toBe(true);
});

it('reports declined, expired and pending requests', async () => {
  reply = { status: 'declined', payload: { type: 'decline', value: 'No' } };
  expect((await call('ask', { title: 'Q' })).data).toMatchObject({ status: 'declined' });
  reply = { status: 'expired' };
  const expired = await call('ask', { title: 'Q' });
  expect(expired.data).toMatchObject({ id: request.id, status: 'expired' });
  reply = { status: 'none' };
  const pending = await call('ask', { title: 'Q', wait: '1s' });
  expect(pending.data).toMatchObject({ id: request.id, status: 'pending' });
  reply = { status: 'answered', payload: { type: 'submit', value: { reply: 'late' } } };
  expect((await call('wait', { id: request.id })).data).toMatchObject({
    values: { reply: 'late' },
  });
});

it('sets, updates, appends to and closes cards', async () => {
  const set = await call('card_set', {
    key: 'build',
    kind: 'stat',
    title: 'Build',
    data: { value: 3 },
  });
  expect(await posted()).toMatchObject({ title: 'Build', data: { value: 3 } });
  const id = set.data.id;
  expect(JSON.parse(last((s) => s.url === '/api/v1/cards')!.body)).toMatchObject({
    kind: 'stat',
    key: expect.any(String),
  });
  seen = [];
  expect((await call('card_update', { target: id, data: { value: 4 } })).error).toBe(false);
  expect(seen.some((s) => s.method === 'PUT' && s.url.endsWith('/state'))).toBe(true);
  expect((await call('card_append', { target: id, log: 'a', row: {} })).error).toBe(true);
  await call('card_append', { target: id, log: 'built' });
  await call('card_close', { target: id });
  expect(last((s) => s.url.endsWith('/items'))).toBeDefined();
  expect(seen.some((s) => s.url === `/api/v1/cards/${id}/close`)).toBe(true);
});

it('creates a chat and reads it back', async () => {
  const sent = await call('chat_send', { target: chat.id, text: 'hello' });
  expect(sent.data).toMatchObject({ seq: 1 });
  expect(JSON.parse(last((s) => s.url.endsWith('/items'))!.body)).toMatchObject({
    kind: 'message',
  });
  await call('chat_read', { target: chat.id });
  expect(seen.some((s) => s.url.includes(`/cards/${chat.id}/items`) && s.method === 'GET')).toBe(
    true,
  );
});

it('registers an agent and sets its status', async () => {
  const agent = await call('agent_register', { key: 'ci', name: 'CI bot', about: 'Builds' });
  expect(agent.data).toMatchObject({ key: 'ci' });
  expect(await posted()).toMatchObject({ title: 'CI bot', data: { key: 'ci', name: 'CI bot' } });
  expect(JSON.parse(last((s) => s.url === '/api/v1/cards')!.body)).toMatchObject({ kind: 'agent' });
  expect((await call('presence_set', { key: 'ci', status: 'bogus' })).error).toBe(true);
});

it('stores a requested secret in a 0600 file without returning it', async () => {
  reply = { status: 'answered', payload: { type: 'submit', value: {}, secrets: ['secret'] } };
  const path = join(folder, 'token');
  const result = await call('request_secret', { path, label: 'API token' });
  expect(result.data).toMatchObject({ id: request.id, status: 'stored', path });
  expect(await readFile(path, 'utf8')).toBe(canary);
  expect((await stat(path)).mode & 0o777).toBe(0o600);
  expect(result.text).not.toContain(canary);
  const again = await call('request_secret', { path });
  expect(again.error).toBe(true);
  expect(again.text).not.toContain(canary);
});

it('fails a file request with fixed text and leaves no file', async () => {
  reply = { status: 'answered', payload: { type: 'submit', value: {} } };
  const path = join(folder, 'requested');
  const result = await call('request_file', { path, label: 'Kubeconfig' });
  expect(result).toMatchObject({ error: true, text: expect.stringContaining('File transfer') });
  expect(await stat(path).catch(() => null)).toBeNull();
});

it('uses the CLI login when no token is set, and explains when there is none', async () => {
  const home = join(folder, 'home');
  const empty = createServer(() => connect({ HERALD_URL: base }, home));
  const [a, b] = InMemoryTransport.createLinkedPair();
  await empty.connect(a);
  const other = new Client({ name: 'test', version: '1' });
  await other.connect(b);
  const text = async () =>
    (
      (await other.callTool({ name: 'cards_list', arguments: {} })) as {
        content: { text: string }[];
      }
    ).content[0].text;
  expect(await text()).toContain('herald-run/cli login');
  await mkdir(join(home, '.config', 'herald'), { recursive: true });
  // A saved login without an end-to-end key is refused before any request.
  await writeFile(join(home, '.config', 'herald', '127.0.0.1.json'), '{"token":"hdr_saved"}');
  seen = [];
  expect(await text()).toContain('Run herald login again');
  expect(seen).toEqual([]);
  // A keyed login works.
  const [auth, seed, fingerprint] = contracts.e2ee.token.split('.');
  const saved = JSON.stringify({ token: auth, seed, fingerprint });
  await writeFile(join(home, '.config', 'herald', '127.0.0.1.json'), saved);
  expect(JSON.parse(await text())).toEqual([]);
  expect(seen.every((s) => s.auth === `Bearer ${auth}`)).toBe(true);
  await other.close();
});
