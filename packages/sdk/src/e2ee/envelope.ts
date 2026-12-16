import type { Recipient, SealedEnvelope } from '../schema/e2ee';
import { b64u, bytesOf, fail, fromUtf8, utf8, type Bytes } from './bytes';
import { canon } from './canon';
import { H, aesDecrypt, aesEncrypt, hkdf, hmac, sha256 } from './hash';
import { hpkeOpen, hpkeSeal } from './hpke';
import { sign, verify } from './keys';
import { randomBytes } from './random';
export type Ctx = SealedEnvelope['ctx'];
export type Payload = Record<string, unknown>;
export interface Signer {
  kid: string;
  signPriv: CryptoKey;
}
/** A public recipient key: a key set's or certificate's kid and X25519 key (base64url). */
export interface RecipientKey {
  kid: string;
  box: string;
}
/** A private recipient key; a `KeySet` or `TransferKey` fits. */
export interface Opener {
  kid: string;
  boxPub: string;
  boxPriv: CryptoKey;
}
export type Expect = { t: string; account: string } & Record<string, string | number>;
/** Extra context fields per type; `t` and `account` are always present. */
const CTX: Record<string, Record<string, 'string' | 'number' | 'uuid' | 'text'>> = {
  message: { id: 'uuid' },
  response: { message: 'string', request: 'string' },
  decline: { message: 'string', request: 'string' },
  task: { id: 'uuid', destination: 'string', type: 'string' },
  log: { task: 'string', seq: 'number' },
  result: { task: 'string' },
  secret: { message: 'string', field: 'string' },
  keyring: { device: 'string' },
  teamkey: {},
  wskey: {},
  chat: { room: 'string', id: 'uuid', audience: 'string', sub: 'text', head: 'string' },
  presence: { principal: 'string' },
  subagent: { principal: 'string', key: 'string' },
  layout: { principal: 'string' },
  // Cards: state, items and live frames, bound to the card (and item) they belong to; the board.
  card: { id: 'uuid', kind: 'string' },
  item: { card: 'uuid', id: 'uuid', kind: 'string' },
  live: { card: 'uuid', rev: 'number' },
  board: { principal: 'string' },
  // Team chats: workspace only, bound to the card's signed head (see `chat-head.ts`).
  chatcard: {},
  chatitem: {},
  chatlive: {},
};
/** Fields a `ws_` (team workspace) account's contexts add; forbidden elsewhere. */
const WORKSPACE: Record<string, Record<string, 'string' | 'number' | 'uuid'>> = {
  message: { team: 'string' },
  log: { team: 'string' },
  result: { team: 'string' },
  response: { team: 'string', member: 'string' },
  decline: { team: 'string', member: 'string' },
  task: { team: 'string', member: 'string' },
  secret: { team: 'string', member: 'string' },
  teamkey: { team: 'string', kv: 'number', member: 'string' },
  wskey: { n: 'number', member: 'string' },
  chat: { member: 'string', policy: 'number' },
  // Cards bind the team; the author is the signer, checked against the record's principal.
  card: { team: 'string' },
  item: { team: 'string' },
  live: { team: 'string' },
  // `board` adds nothing: it is the member's own, bound by `principal`.
  chatcard: { id: 'uuid', head: 'string', team: 'string', policy: 'number' },
  chatitem: {
    card: 'uuid',
    id: 'uuid',
    kind: 'string',
    head: 'string',
    team: 'string',
    policy: 'number',
  },
  chatlive: { card: 'uuid', rev: 'number', head: 'string', team: 'string' },
};
/** Team workspace ids start with `ws_`; personal account ids never do. */
export const isWorkspace = (account: unknown) =>
  typeof account === 'string' && account.startsWith('ws_');
const KEY_INFO = utf8('herald/e2ee/v1 key');
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;
/** Largest payload JSON, in UTF-8 bytes, whose ciphertext fits the envelope schema. */
export const MAX_PAYLOAD_BYTES = 134_984;
/**
 * Recipient caps: chat rooms, card items and live frames reach every member; the rest 16. Team
 * chats seal to each member and observer: 64 members plus observers.
 */
export const MAX_RECIPIENTS = 16;
export const MAX_CHAT_RECIPIENTS = 64;
export const MAX_TEAM_CHAT_RECIPIENTS = 128;
const WIDE = ['chat', 'item', 'live'];
/** Context types of team chat cards, their items and live frames. */
export const TEAM_CHAT_CTX = ['chatcard', 'chatitem', 'chatlive'];
/** The most recipients an envelope of context type `t` takes. */
export const recipientCap = (t: string) =>
  TEAM_CHAT_CTX.includes(t)
    ? MAX_TEAM_CHAT_RECIPIENTS
    : WIDE.includes(t)
      ? MAX_CHAT_RECIPIENTS
      : MAX_RECIPIENTS;
/** Wraps a server adds to a served chat item per member: one per history sharer. */
export const MAX_SHARED_WRAPS = 3;
/** The most recipients a reader accepts: the seal cap, plus shared-history wraps on chat items. */
export const openCap = (t: string) =>
  recipientCap(t) + (t === 'chat' || t === 'chatitem' ? MAX_SHARED_WRAPS : 0);
export function checkCtx(ctx: Ctx, expect?: Expect) {
  if (!ctx || typeof ctx !== 'object' || !Object.hasOwn(CTX, ctx.t)) fail('Unknown context type.');
  const ws = isWorkspace(ctx.account);
  if (!ws && !Object.keys(CTX[ctx.t]).length) fail('Unknown context type.');
  const extra = ws ? (WORKSPACE[ctx.t] ?? {}) : {};
  const want: Record<string, string> = { t: 'string', account: 'string', ...CTX[ctx.t], ...extra };
  // `id` is the record's UUID, chosen by the sender, so the server cannot replay content elsewhere.
  for (const key of Object.keys(ctx)) if (!Object.hasOwn(want, key)) fail(`Unexpected ctx.${key}.`);
  for (const [key, type] of Object.entries(want)) {
    const value = ctx[key];
    const ok =
      type === 'number'
        ? Number.isSafeInteger(value) && (value as number) >= 0
        : type === 'uuid'
          ? typeof value === 'string' && UUID.test(value)
          : typeof value === 'string' && (type === 'text' || value !== '');
    if (!ok) fail(`Invalid ctx.${key}.`);
  }
  if (!expect) return;
  if (typeof expect.t !== 'string' || typeof expect.account !== 'string')
    fail('Expected ctx needs t and account.');
  for (const [key, value] of Object.entries(expect))
    if (ctx[key] !== value) fail(`Context mismatch: ${key}.`);
}
export function withVersion(payload: Payload): Payload {
  if (!payload || typeof payload !== 'object' || Array.isArray(payload))
    fail('Payload must be an object.');
  if ('v' in payload && payload.v !== 1) fail('Unsupported payload version.');
  return 'v' in payload ? payload : { v: 1, ...payload };
}
export const headOf = (env: Pick<SealedEnvelope, 'v' | 'ctx' | 'from'>) =>
  H('head', canon({ v: env.v, ctx: env.ctx, from: env.from }));
const sigInput = async (head: Bytes, env: SealedEnvelope) =>
  H('sig', head, await sha256(b64u.decode(env.iv), b64u.decode(env.ct)));
/** Checks the version and field encodings; returns the head. */
export async function checkEnvelope(env: SealedEnvelope): Promise<Bytes> {
  if (!env || env.v !== 1) fail('Unsupported envelope version.');
  if (typeof env.from !== 'string' || !Array.isArray(env.to) || !env.to.length)
    fail('Malformed envelope.');
  bytesOf(env.iv, 12);
  bytesOf(env.sig, 64);
  if (b64u.decode(env.ct).length < 16) fail('Malformed envelope.');
  return headOf(env);
}
export async function verifySig(env: SealedEnvelope, head: Bytes, signPub: Uint8Array | string) {
  if (!(await verify(signPub, env.sig, await sigInput(head, env)))) fail('Bad signature.');
}
export async function unwrapKey(
  env: SealedEnvelope,
  head: Bytes,
  recipients: Opener[],
): Promise<Bytes> {
  for (const entry of env.to) {
    const me = recipients.find((r) => r.kid === entry.kid);
    if (!me) continue;
    const aad = await H('key', head, entry.kid);
    const cek = await hpkeOpen(
      me.boxPriv,
      bytesOf(me.boxPub, 32),
      bytesOf(entry.enc, 32),
      KEY_INFO,
      aad,
      b64u.decode(entry.key),
    );
    return cek.length === 32 ? cek : fail('Malformed content key.');
  }
  return fail('No recipient entry for these keys.');
}
export async function decryptPayload(
  env: SealedEnvelope,
  head: Bytes,
  cek: Uint8Array,
): Promise<Payload> {
  const plain = await aesDecrypt(
    cek,
    b64u.decode(env.iv),
    await H('content', head),
    b64u.decode(env.ct),
  );
  const payload = JSON.parse(fromUtf8(plain));
  if (!payload || typeof payload !== 'object' || Array.isArray(payload) || payload.v !== 1)
    fail('Unsupported payload version.');
  return payload;
}
async function wrapKey(head: Bytes, cek: Uint8Array, to: RecipientKey): Promise<Recipient> {
  const aad = await H('key', head, to.kid);
  const { enc, ct } = await hpkeSeal(bytesOf(to.box, 32), KEY_INFO, aad, cek);
  return { kid: to.kid, enc: b64u.encode(enc), key: b64u.encode(ct) };
}
/** Encrypts and signs `payload`. `message` and `task` contexts carry the record's `id`. */
export async function seal(input: {
  payload: Payload;
  ctx: Ctx;
  signer: Signer;
  to: RecipientKey[];
}): Promise<SealedEnvelope> {
  const { signer, to } = input;
  const { ctx } = input;
  const cap = recipientCap(ctx?.t);
  if (!to.length || to.length > cap) fail(`Seal to 1 to ${cap} recipients.`);
  checkCtx(ctx);
  const payload = withVersion(input.payload);
  const plain = utf8(JSON.stringify(payload));
  if (plain.length > MAX_PAYLOAD_BYTES)
    fail(`Content is too large to encrypt: ${plain.length} bytes, at most ${MAX_PAYLOAD_BYTES}.`);
  const base = { v: 1 as const, ctx, from: signer.kid };
  const head = await headOf(base);
  const cek = randomBytes(32);
  const iv = randomBytes(12);
  const ct = await aesEncrypt(cek, iv, await H('content', head), plain);
  const recipients: Recipient[] = [];
  for (const recipient of to) recipients.push(await wrapKey(head, cek, recipient));
  const env = { ...base, to: recipients, iv: b64u.encode(iv), ct: b64u.encode(ct), sig: '' };
  env.sig = await sign(signer.signPriv, await sigInput(head, env));
  return env;
}
/**
 * Verifies the signature against a trusted signer, checks the context, then decrypts.
 * `signers` maps a kid to its trusted Ed25519 public key (the pinned identity or a certified integration).
 */
export async function open<T extends Payload = Payload>(
  env: SealedEnvelope,
  options: {
    recipients: Opener[];
    signers: (kid: string) => Uint8Array | string | undefined;
    expect: Expect;
  },
): Promise<T> {
  const head = await checkEnvelope(env);
  const signPub = options.signers(env.from) ?? fail('Untrusted signer.');
  await verifySig(env, head, signPub);
  checkCtx(env.ctx, options.expect);
  if (env.to.length > openCap(env.ctx.t)) fail('Too many recipients.');
  // Shared history can carry one wrap per sharer for the same key: try each until one decrypts.
  const mine = env.to.filter((e) => options.recipients.some((r) => r.kid === e.kid));
  for (const [i, entry] of mine.entries())
    try {
      const cek = await unwrapKey({ ...env, to: [entry] }, head, options.recipients);
      return (await decryptPayload(env, head, cek)) as T;
    } catch (e) {
      if (i === mine.length - 1) throw e;
    }
  return fail('No recipient entry for these keys.');
}
/** Recovers the content key without verifying; open the envelope first. */
export async function openKey(env: SealedEnvelope, recipients: Opener[]): Promise<Bytes> {
  return unwrapKey(env, await checkEnvelope(env), recipients);
}
/** A recipient entry giving another key access to an existing envelope. */
export async function grant(
  env: SealedEnvelope,
  cek: Uint8Array,
  to: RecipientKey,
): Promise<Recipient> {
  return wrapKey(await checkEnvelope(env), bytesOf(cek, 32), to);
}
/** `b64u(SHA-256(iv || ct))`; binds a response to its request. */
export const envelopeDigest = async (env: SealedEnvelope) =>
  b64u.encode(await sha256(b64u.decode(env.iv), b64u.decode(env.ct)));
/**
 * Keyed digest of a thread name. The server maps equal digests from one integration to one
 * thread and never learns the name.
 */
export async function threadDigest(seed: Uint8Array | string, threadKey: string) {
  if (typeof threadKey !== 'string' || !threadKey) fail('Missing thread key.');
  const key = await hkdf(bytesOf(seed, 32), 'herald/e2ee/v1 thread');
  return b64u.encode(await hmac(key, utf8(canon({ threadKey }))));
}
/**
 * A retry-stable digest of a payload and its idempotency key, keyed by the integration seed.
 * Binding the key keeps equal content under different keys unlinkable.
 */
export async function idempotencyDigest(
  seed: Uint8Array | string,
  payload: Payload,
  idempotencyKey: string,
) {
  if (typeof idempotencyKey !== 'string' || !idempotencyKey) fail('Missing idempotency key.');
  const key = await hkdf(bytesOf(seed, 32), 'herald/e2ee/v1 idem');
  const input = canon({ key: idempotencyKey, payload: withVersion(payload) });
  return b64u.encode(await hmac(key, utf8(input)));
}
