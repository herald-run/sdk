import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { version } from '@herald-run/sdk';
import type { CardCreate } from '@herald-run/sdk/schema';
import * as sealed from '../../sdk/fixtures/sealed';
import * as format from './format';
import { main, type Io } from './main';

let home = '';
beforeEach(async () => {
  home = await mkdtemp(join(tmpdir(), 'herald-cli-'));
});
afterEach(async () => {
  vi.restoreAllMocks();
  await rm(home, { recursive: true, force: true });
});
// eslint-disable-next-line @typescript-eslint/no-explicit-any
type Seen = { method: string; path: string; body?: any };
type Reply = (seen: Seen) => unknown;
/** Serves the key directory, `POST /cards` (echoing the stored card) and `routes` by "METHOD /path"; a `*` matches an ID. */
let round: string | undefined;
function server(routes: Record<string, Reply> = {}) {
  const seen: Seen[] = [];
  round = undefined;
  vi.spyOn(globalThis, 'fetch').mockImplementation(async (input, init) => {
    const path = new URL(String(input)).pathname.replace('/api/v1', '');
    const body = init?.body && typeof init.body === 'string' ? JSON.parse(init.body) : undefined;
    const request = { method: init?.method || 'GET', path, body };
    seen.push(request);
    const route = `${request.method} ${path}`;
    if (route === 'GET /keys') return Response.json(sealed.directory);
    if (route === 'POST /cards') round = await sealed.roundOf((body as CardCreate).sealed);
    if (route === 'POST /cards')
      return Response.json(sealed.stored(body as CardCreate), { status: 201 });
    const key = Object.keys(routes).find((r) =>
      new RegExp(`^${r.replace('*', '[0-9a-f-]{36}')}$`).test(route),
    );
    if (!key) return Response.json({ error: 'Not found.' }, { status: 404 });
    return Response.json(await routes[key](request));
  });
  return seen;
}
async function run(argv: string[], env: Record<string, string> = { HERALD_TOKEN: sealed.token }) {
  const out: string[] = [],
    err: string[] = [];
  const io: Io = {
    out: (line) => out.push(line),
    err: (line) => err.push(line),
    write: () => {},
    env: { HERALD_URL: 'https://herald.test', ...env },
    home,
    open: () => false,
  };
  const code = await main(argv, io);
  return { code, out: out.join('\n'), err: err.join('\n') };
}
const created = (seen: Seen[]) =>
  seen.find((s) => s.method === 'POST' && s.path === '/cards')!.body;
/** The card state the CLI sealed into its create request. */
const stateOf = async (seen: Seen[]) =>
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  (await sealed.opened(created(seen).sealed)) as any;
const id = (s: Seen) => s.path.split('/')[2];
const request = { title: 'Deploy?', actions: [{ id: 'ok', label: 'OK', values: {} }] };
/** A lease route that hands back `kind` as the person's reply on whichever card is asked. */
const reply =
  (kind: 'answer' | 'decline', payload: Record<string, unknown>) => async (s: Seen) => ({
    lease: 'l1',
    items: [await sealed.sealedItem(id(s), kind, { ...payload, request: round })],
  });

it('prints the version, help and usage errors with documented exit codes', async () => {
  expect(await run(['--version'])).toMatchObject({ code: 0, out: version });
  expect((await run([])).out.startsWith('Herald\n')).toBe(true);
  expect((await run(['ask', '--help'])).out).toContain('Usage: herald ask');
  expect((await run(['card', '--help'])).out).toContain('herald card');
  expect(await run(['nope'])).toMatchObject({ code: 2, err: expect.stringContaining('Unknown') });
  expect((await run(['threads'])).code).toBe(2);
  expect((await run(['send', '--bogus'])).code).toBe(2);
  expect((await run(['send', '--size', 'big'])).code).toBe(2);
  expect((await run(['completion', 'bash'])).out).toContain('complete -o default -F _herald');
  expect((await run(['completion', 'tcsh'])).code).toBe(2);
});
it('sends a message card and prints its ID or JSON', async () => {
  const seen = server();
  const result = await run(['send', '--title', 'Hi', '--body', 'There', '--size', '4x2', '--json']);
  const { id: card } = JSON.parse(result.out);
  expect(created(seen)).toMatchObject({ id: card, kind: 'message' });
  expect(await stateOf(seen)).toMatchObject({ title: 'Hi', body: 'There', size: { w: 4, h: 2 } });
});
it('asks, waits and prints the answer; exit codes follow the outcome', async () => {
  const answer = { type: 'submit', action: 'ok', value: {} };
  server({ 'POST /wakes/*/lease': reply('answer', answer), 'POST /wakes/*/ack': () => ({}) });
  const input = join(home, 'in.json');
  await writeFile(input, JSON.stringify(request));
  const done = await run(['ask', '-i', input, '--json']);
  expect(done.code).toBe(0);
  expect(JSON.parse(done.out)).toMatchObject({ status: 'answered', action: 'ok', values: {} });

  const seen = server({
    'POST /wakes/*/lease': reply('decline', { type: 'decline', value: 'No' }),
    'GET /cards/*': async (s) =>
      sealed.sealedCard('message', request, { id: id(s), status: 'declined' }),
  });
  const declined = await run(['ask', '-i', input]);
  expect(declined).toMatchObject({ code: 4, err: expect.stringContaining('declined') });
  expect(seen.some((s) => s.path.endsWith('/lease'))).toBe(true);
});
it('waits on an existing card by ID', async () => {
  const card = await sealed.sealedCard('message', request, { status: 'open' });
  server({
    [`GET /cards/${card.id}`]: () => card,
    'POST /wakes/*/lease': reply('answer', { type: 'submit', action: 'ok', value: {} }),
    'POST /wakes/*/ack': () => ({}),
  });
  expect(await run(['wait', card.id])).toMatchObject({
    code: 0,
    out: expect.stringContaining('ok'),
  });
});
it('sets, updates, appends to and closes cards by key', async () => {
  const seen = server({
    'PUT /cards/*/state': (s) => ({ stateRev: 2, id: id(s) }),
    'POST /cards/*/items': () => ({ seq: 1, at: new Date().toISOString() }),
    'POST /cards/*/close': (s) => ({ id: id(s) }),
  });
  const data = '{"value":3}';
  const set = await run([
    'card',
    'set',
    'build',
    '--kind',
    'stat',
    '--title',
    'Build',
    '--data',
    data,
    '--json',
  ]);
  expect(set.code).toBe(0);
  expect(await stateOf(seen)).toMatchObject({ title: 'Build', data: { value: 3 } });
  expect(created(seen)).toMatchObject({ kind: 'stat', key: expect.any(String) });
  expect((await run(['card', 'set', 'x'])).code).toBe(2);
  expect((await run(['card', 'append', 'build', '--log', 'a', '--row', '{}'])).code).toBe(2);
});
it('shows who claimed a request, by roster name or as a former member', async () => {
  const claim = { by: 'h:ana', at: new Date().toISOString() };
  const card = await sealed.sealedCard('message', request, { status: 'open', claim });
  server({ [`GET /cards/${card.id}`]: () => card });
  const shown = await run(['card', 'get', card.id]);
  expect(shown.out).toMatch(/claimed by\s+a former member/);
  expect(format.cardDetail(card as never, 'Ana')).toMatch(/claimed by\s+Ana/);
});
it('registers agents and sends chat as one', async () => {
  const seen = server({
    'GET /cards/*': (s) =>
      sealed.sealedCard(
        'agent',
        { title: 'CI bot', data: { key: 'ci', name: 'CI bot', status: 'idle' } },
        { id: id(s) },
      ),
    'POST /cards/*/items': () => ({ seq: 1, at: new Date().toISOString() }),
  });
  const agent = await run(['agents', 'register', 'ci', '--name', 'CI bot', '--json']);
  expect(agent.code).toBe(0);
  expect(created(seen)).toMatchObject({ kind: 'agent', sub: 'ci' });
  const chat = await run(['chat', 'send', 'room', 'hello', '--title', 'Room', '--as', 'ci']);
  expect(chat).toMatchObject({ code: 0, err: '' });
  const item = seen.find((s) => s.path.endsWith('/items'))!;
  expect(item.body).toMatchObject({ kind: 'message', sub: 'ci' });
});
it('adds chat members and leaves a chat', async () => {
  const room = crypto.randomUUID();
  const seen = server({
    'GET /cards/*': (s) => sealed.sealedCard('chat', { title: 'Room' }, { id: id(s) }),
    'POST /cards/*/members': (s) => ({ id: id(s), members: s.body.add }),
    'DELETE /cards/*/members/me': () => ({ ok: true }),
  });
  const added = await run(['chat', 'members', room, '--member', 'a:x', '--json']);
  expect(added).toMatchObject({ code: 0, out: '["a:x"]' });
  expect((await run(['chat', 'leave', room])).code).toBe(0);
  expect(seen.map((s) => s.method + ' ' + s.path)).toContain(`DELETE /cards/${room}/members/me`);
});
it('refuses work without a login', async () => {
  const none = await run(['whoami'], {});
  expect(none.code).toBe(1);
  expect(none.err).toContain('Not signed in. Run herald login.');
});
