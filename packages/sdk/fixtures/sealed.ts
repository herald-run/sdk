/**
 * Sealed records for client tests, keyed to the contract fixtures' token: what a server returns
 * for that connection's cards, and the owner's items and secrets for them.
 */
import * as e2ee from '../src/e2ee/index';
import type {
  ItemKind,
  ItemRecord,
  KeyDirectory,
  CardCreate,
  CardRecord,
  CardKind,
  SealedEnvelope,
} from '../src/schema/index';
import { sealedContracts } from './contracts';
const { token, keyring, steps } = sealedContracts;
export { token };
export const auth = token.split('.')[0];
export const directory = steps.find((s) => s.name === 'keys')!.response.body as KeyDirectory;
/** The token's own connection. */
export const runnerId = directory.certificates[0].integrationId;
type Ctx = Record<string, string | number> & { t: string };
type Payload = Record<string, unknown>;
async function keys() {
  const owner = await e2ee.keyringKeys(keyring);
  const me = await e2ee.keySet(e2ee.parseToken(token).seed);
  return {
    owner,
    me,
    to: [
      { kid: owner.inboxKid, box: owner.inbox[0].boxPub },
      { kid: me.kid, box: me.boxPub },
    ],
    identity: { kid: owner.signerKid, signPriv: owner.identity.signPriv },
  };
}
async function seal(payload: Payload, ctx: Ctx, by: 'owner' | 'runner') {
  const k = await keys();
  const signer = by === 'owner' ? k.identity : k.me;
  return e2ee.seal({ payload, ctx: { ...ctx, account: keyring.account }, signer, to: k.to });
}
/** This connection's principal; the person's is `h:<account>`. */
export const runner = 'a:' + runnerId;
export const person = 'h:' + keyring.account;
const now = () => new Date().toISOString();
/** The record a server stores for a `POST /cards` body. */
export const stored = (body: CardCreate, record: Partial<CardRecord> = {}): CardRecord => ({
  id: body.id,
  ...(body.key && { key: body.key }),
  kind: body.kind,
  owner: runner,
  members: [person, runner],
  ...(body.status && { status: body.status }),
  ...(body.deadline && { deadline: body.deadline }),
  notify: body.notify ?? body.kind === 'message',
  ...(body.secret && { secret: true, secretDelivery: 'offered' as const }),
  state: body.sealed,
  stateRev: 1,
  itemsSeq: 0,
  lastSeq: 0,
  alert: 1,
  read: 0,
  archived: false,
  muted: false,
  rev: 1,
  createdAt: now(),
  lastAt: now(),
  ...record,
});
/** A card of this connection as stored, with `state` sealed. */
export async function sealedCard(
  kind: CardKind,
  state: Payload,
  record: Partial<CardRecord> = {},
): Promise<CardRecord> {
  const id = record.id || crypto.randomUUID();
  const sealed = await seal({ v: 1, data: {}, ...state }, { t: 'card', id, kind }, 'runner');
  return stored({ id, kind, sealed, files: [] }, record);
}
/** An item on `card`, sealed by the owner (the person) or this connection. */
export async function sealedItem(
  card: string,
  kind: ItemKind,
  payload: Payload,
  { by = 'owner', seq = 1 }: { by?: 'owner' | 'runner'; seq?: number } = {},
): Promise<ItemRecord> {
  const id = crypto.randomUUID();
  const sealed = await seal({ v: 1, ...payload }, { t: 'item', card, id, kind }, by);
  return { card, seq, id, kind, sender: by === 'owner' ? person : runner, at: now(), sealed };
}
/** A secret answer the owner sealed to this connection only: text, or a secret file field's files. */
export async function sealedSecret(message: string, field: string, value: string | Payload[]) {
  const k = await keys();
  const ctx = { t: 'secret', account: keyring.account, message, field };
  const payload = { v: 1, ...(typeof value === 'string' ? { value } : { files: value }) };
  return e2ee.seal({ payload, ctx, signer: k.identity, to: [k.to[1]] });
}
/** A secret receiver claimed by an owner device, signed by the account. */
export const signedReceiver = async (message: string, publicKey: JsonWebKey) => {
  const claimId = crypto.randomUUID();
  const sig = await e2ee.signReceiver(keyring, { message, claimId, publicKey });
  return { claimId, publicKey, sig };
};
/** Opens what this connection sealed, as the owner. */
/** The round a request's sealed state names; its answers carry it as `request`. */
export const roundOf = async (state: SealedEnvelope) =>
  (await opened(state)).round as string | undefined;
export async function opened(envelope: SealedEnvelope): Promise<Payload> {
  const k = await keys();
  return e2ee.open(envelope, {
    recipients: [k.owner.inbox[0]],
    signers: (kid) => (kid === k.me.kid ? k.me.signPub : undefined),
    expect: { t: envelope.ctx.t, account: keyring.account },
  });
}
/** What this connection sealed to its owner, opened with the owner's keys. */
export async function openForOwner(envelope: SealedEnvelope, ctx: Ctx) {
  const owner = await e2ee.keyringKeys(keyring);
  const cert = directory.certificates[0].certificate;
  return e2ee.open(envelope, {
    recipients: [
      { kid: owner.inboxKid, boxPub: owner.inbox[0].boxPub, boxPriv: owner.inbox[0].boxPriv },
    ],
    signers: (kid) => (kid === cert.kid ? cert.sign : undefined),
    expect: { ...ctx, account: keyring.account },
  });
}
