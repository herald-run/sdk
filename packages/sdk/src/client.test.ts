import { afterEach, expect, it, vi } from 'vitest';
import { createHmac } from 'node:crypto';
import { keyedClient } from '../fixtures/client';
import { E2eeError, Herald, Panel, verifyWebhook } from './index';
afterEach(() => vi.restoreAllMocks());
const record = (body: { id: string; type: string }) => ({ ...body, stateRev: 1, rev: 1 });
const sent = (fetch: { mock: { calls: unknown[][] } }, n = 0) =>
  JSON.parse(String((fetch.mock.calls[n][1] as RequestInit).body));
it('retries a lost creation response with the same key and body', async () => {
  const client = await keyedClient();
  const fetch = vi
    .spyOn(globalThis, 'fetch')
    .mockRejectedValueOnce(new TypeError('Connection closed'))
    .mockImplementationOnce(async (_, init) =>
      Response.json(record(JSON.parse(String(init?.body)))),
    );
  const panel = await client.send('Hello');
  expect(panel.state?.title).toBe('Hello');
  expect(fetch.mock.calls).toHaveLength(2);
  expect(fetch.mock.calls[0][1]?.body).toBe(fetch.mock.calls[1][1]?.body);
  expect(new Headers(fetch.mock.calls[1][1]?.headers).get('Idempotency-Key')).toBe(panel.id);
  expect(sent(fetch)).toMatchObject({ id: panel.id, type: 'message', files: [] });
});
it('refuses tokens without a key and content calls without one', async () => {
  expect(() => new Herald({ apiKey: 'hdr_legacy' })).toThrow(E2eeError);
  const session = new Herald({ apiKey: 'session-token' });
  await expect(session.send({ title: 'Hello' })).rejects.toThrow('no end-to-end key');
  await expect(session.upload('a', new Uint8Array(1))).rejects.toThrow(E2eeError);
});
it('asks with a deadline and answers text actions with their label', async () => {
  const client = await keyedClient();
  const fetch = vi
    .spyOn(globalThis, 'fetch')
    .mockImplementation(async (_, init) => Response.json(record(JSON.parse(String(init?.body)))));
  const wait = vi
    .spyOn(Panel.prototype, 'wait')
    .mockResolvedValue({ action: 'approve', values: {}, item: {} as never });
  const before = Date.now();
  const answer = await client.ask('Deploy?', { actions: ['Approve', 'Reject'], deadline: 600 });
  expect(answer.action).toBe('Approve');
  expect(wait).toHaveBeenCalledWith({ timeout: undefined, signal: undefined });
  const body = sent(fetch);
  expect(body).toMatchObject({ type: 'request', status: 'open' });
  expect(Date.parse(body.deadline) - before).toBeGreaterThanOrEqual(600_000);
  wait.mockResolvedValue({ values: { ok: true }, item: {} as never });
  const form = { fields: [{ id: 'ok', label: 'OK', type: 'boolean' as const, required: true }] };
  expect(await client.ask<{ ok: boolean }>('Proceed?', form)).toMatchObject({
    values: { ok: true },
  });
  await expect(client.ask('Bad', { fields: form.fields, choices: ['a'] })).rejects.toThrow(
    'one of fields',
  );
});
it('verifies exact webhook bytes and rejects stale or tampered deliveries', () => {
  const body = JSON.stringify({
      id: 'one',
      type: 'panel.event',
      panel: '00000000-0000-4000-8000-000000000001',
      firstSeq: 1,
      lastSeq: 1,
      reason: 'answer',
    }),
    timestamp = String(Math.floor(Date.now() / 1000)),
    secret = 'test-only';
  const signature = createHmac('sha256', secret)
    .update(timestamp + '.' + body)
    .digest('hex');
  expect(verifyWebhook(body, timestamp, signature, secret).panel).toBe(
    '00000000-0000-4000-8000-000000000001',
  );
  expect(() => verifyWebhook(body + ' ', timestamp, signature, secret)).toThrow();
  expect(() => verifyWebhook(body, '1', signature, secret)).toThrow();
});
it('exposes Retry-After seconds when the wait exceeds maxRetryAfter', async () => {
  vi.spyOn(globalThis, 'fetch').mockImplementation(async () =>
    Response.json({ error: 'Slow down.' }, { status: 429, headers: { 'Retry-After': '7' } }),
  );
  await expect(new Herald({ maxRetryAfter: 5 }).request('/panels')).rejects.toMatchObject({
    status: 429,
    retryAfter: 7,
  });
  vi.spyOn(globalThis, 'fetch').mockResolvedValue(Response.json({}, { status: 403 }));
  await expect(new Herald().request('/panels')).rejects.toMatchObject({ retryAfter: undefined });
});
