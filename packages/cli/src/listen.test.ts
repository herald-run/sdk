import { afterEach, expect, it, vi } from 'vitest';
import { Herald } from '@herald-run/sdk';
import * as sealed from '../../sdk/fixtures/sealed';
import { listen } from './listen';

afterEach(() => vi.restoreAllMocks());

it('prints each woken card item and acknowledges it, honoring the sub filter', async () => {
  const card = await sealed.sealedCard('chat', { title: 'Room' });
  const item = await sealed.sealedItem(card.id, 'message', { text: 'hi' });
  const calls: string[] = [];
  vi.spyOn(globalThis, 'fetch').mockImplementation(async (input, init) => {
    const route = `${init?.method || 'GET'} ${new URL(String(input)).pathname}`;
    calls.push(route);
    if (route === 'GET /api/v1/keys') return Response.json(sealed.directory);
    if (route === 'GET /api/v1/wakes')
      return Response.json([
        { card: card.id, sub: 'other', reason: 'item', seq: 1 },
        { card: card.id, sub: 'ci', reason: 'item', seq: 1 },
      ]);
    if (route === `GET /api/v1/cards/${card.id}`) return Response.json(card);
    if (route === `POST /api/v1/wakes/${card.id}/lease`)
      return Response.json({ lease: 'l', items: [item] });
    return Response.json({});
  });
  const out: string[] = [];
  const client = new Herald({ apiKey: sealed.token, url: 'https://herald.test' });
  await listen(client, { sub: 'ci', once: true, out: (l) => out.push(l), env: {} });
  expect(out.map((l) => JSON.parse(l))).toMatchObject([
    { card: card.id, sub: 'ci', kind: 'message', payload: { text: 'hi' } },
  ]);
  expect(calls.filter((c) => c.endsWith('/lease'))).toHaveLength(1);
  expect(calls).toContain(`POST /api/v1/wakes/${card.id}/ack`);
});
