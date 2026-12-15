/**
 * Generates the `e2ee` section of `contracts.json`: a keyed integration's scenario with fixed
 * randomness, so every envelope is reproducible. Regenerate with `pnpm contracts:e2ee`.
 */
import { createHash } from 'node:crypto';
import { b64u } from '../src/e2ee/bytes';
import * as e2ee from '../src/e2ee/index';
import { setTestHooks } from '../src/e2ee/random';
import {
  parseCardState,
  requestDraft,
  type AskInput,
  type CardState,
  type CardKind,
} from '../src/schema/index';
import contracts from './contracts.json';
export const NOW = '2030-01-01T00:00:00.000Z';
const ACCOUNT = 'acct-contracts';
const id = (n: number) => `00000000-0000-4000-8000-${String(n).padStart(12, '0')}`;
const [RUNNER, MAILER, FILE, MESSAGE, TAMPERED, LOCKED, SECRET, REQUEST, OFFER] = [
  1, 2, 3, 4, 5, 6, 7, 8, 10,
].map(id);
const [REPLAYED, PLAIN, ANSWER, FORGED, LOG] = [12, 13, 15, 16, 17].map(id);
const octet = 'application/octet-stream';
const PERSON = 'h:' + ACCOUNT;
/** A stored card record, as the server returns it. */
const record = (fields: Record<string, unknown>) => ({
  owner: 'a:' + RUNNER,
  members: [PERSON, 'a:' + RUNNER],
  notify: true,
  stateRev: 1,
  itemsSeq: 0,
  lastSeq: 0,
  alert: 1,
  read: 0,
  archived: false,
  muted: false,
  rev: 1,
  createdAt: NOW,
  lastAt: NOW,
  ...fields,
});
function flip(text: string) {
  const bytes = b64u.decode(text);
  bytes[0] ^= 1;
  return b64u.encode(bytes);
}
export async function generateSealedContracts() {
  let counter = 0;
  const random = (length: number) => {
    const out = new Uint8Array(length);
    for (let i = 0; i < length; i += 32)
      out.set(
        createHash('sha256')
          .update(`herald e2ee contracts ${counter++}`)
          .digest()
          .subarray(0, length - i),
        i,
      );
    return out;
  };
  setTestHooks({ random, now: () => NOW });
  try {
    const keyring = e2ee.createKeyring(ACCOUNT);
    const owner = await e2ee.keyringKeys(keyring);
    const [runner, mailer] = [await e2ee.keySet(), await e2ee.keySet()];
    const cert = async (set: e2ee.KeySet, integrationId: string) => ({
      integrationId,
      ...(await e2ee.certify(keyring, { sign: set.signPub, box: set.boxPub })),
    });
    const statement = await e2ee.accountStatement(keyring);
    const directory = {
      account: statement,
      certificates: [await cert(runner, RUNNER), await cert(mailer, MAILER)],
    };
    const fp = await e2ee.fingerprint(owner.identity.signPub);
    const inbox = { kid: owner.inboxKid, box: owner.inbox[0].boxPub };
    const self = { kid: runner.kid, box: runner.boxPub };
    const identity = { kid: owner.signerKid, signPriv: owner.identity.signPriv };
    const seal = (
      payload: Record<string, unknown>,
      ctx: Record<string, string | number> & { t: string },
      signer: e2ee.Signer = runner,
      to = [inbox, self],
    ) => e2ee.seal({ payload, ctx: { ...ctx, account: ACCOUNT }, signer, to });
    /** A card's state, sealed by `signer`, with the record the server stores for it. */
    const card = async (
      pid: string,
      kind: CardKind,
      state: CardState,
      fields: Record<string, unknown> = {},
      signer: e2ee.Signer = runner,
      to = [inbox, self],
    ) => {
      const sealed = await seal(state, { t: 'card', id: pid, kind }, signer, to);
      return { sealed, record: record({ id: pid, kind, state: sealed, ...fields }) };
    };
    /** A card as opened; one the SDK sealed itself (`mine`) has its own state's digest. */
    const view = async (r: Record<string, unknown>, state?: CardState, mine = false) => {
      const meta: Record<string, unknown> = { ...r, e2ee: true };
      delete meta.state;
      const digest = state && (await e2ee.envelopeDigest(r.state as e2ee.SealedEnvelope));
      return { ...meta, ...(state && { state, stateDigest: mine ? '<string>' : digest }) };
    };

    const fileKey = e2ee.fileKey();
    const notes = { id: FILE, name: 'notes.txt', size: 5, type: 'text/plain' };
    const opaque = { id: FILE, name: 'encrypted', type: octet, size: e2ee.sealedSize(5) };
    const note = {
      title: 'Report',
      body: 'See the **notes**.',
      files: [{ ...notes, key: fileKey }],
    };
    const noteState = parseCardState('message', note);
    const sent = await card(MESSAGE, 'message', noteState);
    const deadline = '2030-01-01T00:10:00.000Z';
    const ask = {
      title: 'Deploy v2?',
      fields: [{ id: 'approve', label: 'Approve', type: 'boolean', required: true }],
      deadline,
    };
    const { state: askState } = requestDraft(ask as AskInput);
    const asked = await card(REQUEST, 'message', askState, { status: 'open', deadline });
    const answered = { ...asked.record, status: 'answered', itemsSeq: 1, lastSeq: 1, rev: 2 };
    const request = await e2ee.envelopeDigest(asked.sealed);
    const answer = { type: 'submit', value: { approve: true }, request };
    const item = (iid: string, kind: string, sealed: unknown, sender: string, seq = 1) => ({
      card: REQUEST,
      seq,
      id: iid,
      kind,
      sender,
      at: NOW,
      sealed,
    });
    const answerItem = item(
      ANSWER,
      'answer',
      await seal(answer, { t: 'item', card: REQUEST, id: ANSWER, kind: 'answer' }, identity),
      PERSON,
    );
    // Signed by the connection, which may not answer for the person.
    const forgedItem = item(
      FORGED,
      'answer',
      await seal(answer, { t: 'item', card: REQUEST, id: FORGED, kind: 'answer' }),
      'a:' + RUNNER,
      2,
    );
    const itemView = (i: Record<string, unknown>, more: object) => ({
      ...Object.fromEntries(Object.entries(i).filter(([k]) => k !== 'sealed')),
      e2ee: true,
      ...more,
    });
    const forged = await card(TAMPERED, 'message', noteState);
    const tampered = {
      ...forged.record,
      state: { ...forged.sealed, ct: flip(forged.sealed.ct) },
    };
    const locked = (
      await card(LOCKED, 'message', noteState, { owner: 'a:' + MAILER }, mailer, [
        inbox,
        { kid: mailer.kid, box: mailer.boxPub },
      ])
    ).record;
    const replayed = { ...asked.record, id: REPLAYED };
    const plain = { ...sent.record, id: PLAIN, state: undefined };
    const secretAsk = {
      title: 'Token needed',
      fields: [{ id: 'secret', label: 'Token', type: 'secret', required: true }],
    };
    const { state: secretState } = requestDraft(secretAsk as AskInput);
    const secretCard = await card(SECRET, 'message', secretState, { status: 'open' });
    const secretValue = await seal(
      { value: 'test-only-token' },
      { t: 'secret', message: SECRET, field: 'secret' },
      identity,
      [self],
    );
    const log = { lines: ['hello'], stream: 'stdout' };
    const logEnv = await seal(log, { t: 'item', card: MESSAGE, id: LOG, kind: 'log' });
    const update = { ...note, title: 'Report v2' };
    const updated = await seal(parseCardState('message', update), {
      t: 'card',
      id: MESSAGE,
      kind: 'message',
    });
    const liveEnv = await seal({ patch: { done: 1 } }, { t: 'live', card: MESSAGE, rev: 2 });
    const bytes = new Uint8Array(
      await new Response(e2ee.sealFile(fileKey, new TextEncoder().encode('hello'))).arrayBuffer(),
    );
    const publicKey = contracts.values.publicKey;
    const claim = { message: OFFER, claimId: id(11), publicKey };
    const receiver = {
      claimId: claim.claimId,
      publicKey,
      sig: await e2ee.signReceiver(keyring, claim),
    };
    const forgedReceiver = {
      ...receiver,
      sig: await e2ee.signReceiver(e2ee.createKeyring(ACCOUNT), claim),
    };
    const offer = { title: 'Staging key', secret: true };
    const offerState = parseCardState('message', { title: 'Staging key' });
    const offered = await card(OFFER, 'message', offerState, {
      secret: true,
      secretDelivery: 'offered',
    });
    const cards = '/api/v1/cards';
    return {
      token: e2ee.formatToken('hdr_test-only', runner.seed, fp),
      keyring,
      steps: [
        {
          name: 'keys',
          request: { method: 'GET', path: '/api/v1/keys' },
          response: { status: 200, body: directory },
          result: directory,
        },
        {
          name: 'upload',
          request: {
            method: 'POST',
            path: '/api/v1/files',
            body: { name: 'encrypted', type: octet, size: opaque.size },
          },
          response: { status: 201, body: opaque },
          upload: {
            path: `/api/v1/files/${FILE}`,
            plain: 'hello',
            response: { status: 200, body: { ok: true } },
          },
          result: { ...notes, key: '<string>' },
        },
        {
          name: 'send',
          input: note,
          request: {
            method: 'POST',
            path: cards,
            body: { id: MESSAGE, kind: 'message', files: [FILE], sealed: sent.sealed },
          },
          sealed: { sealed: { v: 1, ...noteState } },
          response: { status: 201, body: sent.record },
          result: await view(sent.record, noteState, true),
        },
        {
          name: 'ask',
          input: ask,
          request: {
            method: 'POST',
            path: cards,
            body: {
              id: REQUEST,
              kind: 'message',
              status: 'open',
              deadline,
              files: [],
              sealed: asked.sealed,
            },
          },
          sealed: { sealed: { v: 1, ...askState } },
          response: { status: 201, body: asked.record },
          result: await view(asked.record, askState, true),
        },
        {
          name: 'get',
          request: { method: 'GET', path: `${cards}/${REQUEST}` },
          response: { status: 200, body: answered },
          result: await view(answered, askState),
        },
        {
          name: 'items',
          request: { method: 'GET', path: `${cards}/${REQUEST}/items?after=0` },
          response: { status: 200, body: { items: [answerItem, forgedItem] } },
          result: [
            itemView(answerItem, { payload: answer }),
            itemView(forgedItem, { unverified: true }),
          ],
        },
        {
          name: 'get-tampered',
          request: { method: 'GET', path: `${cards}/${TAMPERED}` },
          response: { status: 200, body: tampered },
          result: { ...(await view(tampered)), unverified: true },
        },
        {
          name: 'get-locked',
          request: { method: 'GET', path: `${cards}/${LOCKED}` },
          response: { status: 200, body: locked },
          result: { ...(await view(locked)), locked: true },
        },
        {
          name: 'get-replayed',
          request: { method: 'GET', path: `${cards}/${REPLAYED}` },
          response: { status: 200, body: replayed },
          result: { ...(await view(replayed)), unverified: true },
        },
        {
          name: 'get-unsealed',
          request: { method: 'GET', path: `${cards}/${PLAIN}` },
          response: { status: 200, body: plain },
          result: { ...(await view(plain)), unverified: true },
        },
        {
          name: 'send-secret-form',
          input: secretAsk,
          request: {
            method: 'POST',
            path: cards,
            body: {
              id: SECRET,
              kind: 'message',
              status: 'open',
              files: [],
              sealed: secretCard.sealed,
            },
          },
          sealed: { sealed: { v: 1, ...secretState } },
          response: { status: 201, body: secretCard.record },
          result: await view(secretCard.record, secretState, true),
        },
        {
          name: 'collect-secrets',
          request: { method: 'POST', path: `${cards}/${SECRET}/secrets`, body: {} },
          response: { status: 200, body: { secret: secretValue } },
          result: { secret: 'test-only-token' },
        },
        {
          name: 'append-log',
          input: { log: log.lines, stream: log.stream },
          request: {
            method: 'POST',
            path: `${cards}/${MESSAGE}/items`,
            body: { id: LOG, kind: 'log', sealed: logEnv, files: [] },
          },
          sealed: { sealed: { v: 1, ...log } },
          response: { status: 201, body: { seq: 1, at: NOW } },
        },
        {
          name: 'set-state',
          input: update,
          request: {
            method: 'PUT',
            path: `${cards}/${MESSAGE}/state`,
            body: { sealed: updated, rev: 1, files: [FILE] },
          },
          sealed: { sealed: { v: 1, ...parseCardState('message', update) } },
          response: { status: 200, body: { id: MESSAGE, rev: 2, stateRev: 2 } },
        },
        {
          name: 'live',
          input: { done: 1 },
          request: {
            method: 'POST',
            path: `${cards}/${MESSAGE}/live`,
            body: { kind: 'patch', rev: 2, sealed: liveEnv },
          },
          sealed: { sealed: { v: 1, patch: { done: 1 } } },
          response: { status: 202, body: { ok: true } },
        },
        {
          name: 'download',
          input: { ...notes, key: fileKey },
          request: { method: 'GET', path: `/api/v1/files/${FILE}` },
          response: { status: 200, body: b64u.encode(bytes) },
          bytes: true,
          result: 'hello',
        },
        {
          name: 'offer-secret',
          input: offer,
          request: {
            method: 'POST',
            path: cards,
            body: { id: OFFER, kind: 'message', secret: true, files: [], sealed: offered.sealed },
          },
          sealed: { sealed: { v: 1, ...offerState } },
          response: { status: 201, body: offered.record },
          result: await view(offered.record, offerState, true),
        },
        {
          name: 'secret-receiver',
          request: { method: 'GET', path: `${cards}/${OFFER}/secret-receiver` },
          response: { status: 200, body: receiver },
          result: receiver,
        },
        {
          name: 'secret-receiver-forged',
          request: { method: 'GET', path: `${cards}/${OFFER}/secret-receiver` },
          response: { status: 200, body: forgedReceiver },
          error: 'Bad receiver signature.',
        },
      ],
    };
  } finally {
    setTestHooks();
  }
}
