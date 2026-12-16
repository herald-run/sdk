import { b64u, E2eeError, utf8 } from './bytes';
import { canon } from './canon';
import { H } from './hash';
import { sign, verify } from './keys';
import type { Signer } from './envelope';

/** One version of a team chat card's membership. Lists principals, never keys. */
export interface ChatHead {
  /** The card ID. */
  room: string;
  version: number;
  /** Hash of the previous head; empty on the first. */
  prev: string;
  /** Always `[card.owner]`. */
  owners: string[];
  /** The owner first on v1; join order after. */
  members: string[];
  /** The card's team; never changes. */
  team: string;
}
export interface SignedChatHead {
  head: ChatHead;
  /** The principal that signed: the owner, or a member leaving. */
  by: string;
  /** The kid of the signing key. */
  from: string;
  sig: string;
}
/** A client's memory of the newest head it verified per card, so a server cannot roll it back. */
export interface HeadPins {
  get(card: string): { version: number; hash: string } | undefined;
  set(card: string, pin: { version: number; hash: string }): void;
}
/** The verified signing keys head verification needs. */
export interface HeadKeys {
  account: string;
  verifier(principal: string): { kid: string; sign: string } | undefined;
}
/** The card a chain belongs to. */
export interface ChatCardRef {
  id: string;
  owner: string;
  team: string;
}
export interface VerifiedChatChain {
  /** The tip's hash, which `ctx.head` names. */
  tip: string;
  head: ChatHead;
  /** Every head's hash to its members. */
  heads: Map<string, string[]>;
}
export const MAX_HEAD_MEMBERS = 64;
export const MAX_HEAD_LINKS = 100;
/** Thrown when a link's signer cannot be checked and nothing vouches for it. */
export const UNVOUCHED = 'The chat head signer is not verified.';
const fail = (message: string): never => {
  throw new E2eeError(message);
};
const human = (p: string) => p.startsWith('h:');
const same = (a: string[], b: string[]) => a.length === b.length && a.every((x, i) => x === b[i]);
export const headHash = async (head: ChatHead) =>
  b64u.encode(await H('chat-head', canon({ ...head })));
const signingInput = async (account: string, head: ChatHead) =>
  H('chat-head-sig', utf8(canon({ account, head: { ...head } })));
export async function signChatHead(
  input: { account: string; principal: string; signer: Signer },
  head: ChatHead,
): Promise<SignedChatHead> {
  return {
    head,
    by: input.principal,
    from: input.signer.kid,
    sig: await sign(input.signer.signPriv, await signingInput(input.account, head)),
  };
}
/** A new chat's first head: the owner, then the other members. */
export const firstChatHead = (card: ChatCardRef, members: string[]): ChatHead => ({
  room: card.id,
  version: 1,
  prev: '',
  owners: [card.owner],
  members: [...new Set([card.owner, ...members])],
  team: card.team,
});
/** The head after `prev` with `members`. */
export const nextChatHead = async (prev: ChatHead, members: string[]): Promise<ChatHead> => ({
  ...prev,
  version: prev.version + 1,
  prev: await headHash(prev),
  members: [...new Set(members)],
});
function checkShape(head: ChatHead, card: ChatCardRef) {
  const { members } = head;
  if (
    !same(head.owners, [card.owner]) ||
    head.team !== card.team ||
    !members.length ||
    members.length > MAX_HEAD_MEMBERS ||
    new Set(members).size !== members.length ||
    !members.includes(card.owner) ||
    members.some((m) => typeof m !== 'string' || !/^[ha]:/.test(m))
  )
    fail('The chat head is malformed.');
}
/**
 * Verifies a chat card's chain. v1 is the owner's; later the owner signs any member change, or a
 * member signs the previous head minus themselves. A link whose signer left the roster or changed
 * keys cannot be checked, so something at or past the last such link must vouch for it: a later
 * verified link signed by a person, this client's `pin`, or `vouched` (a verified item naming the
 * head from one of `by`). Only people on the head before the first unchecked link vouch, so a link
 * cannot vouch for the forged link that added its signer. Agent links never vouch.
 */
export async function verifyChatCard(
  keys: HeadKeys,
  card: ChatCardRef,
  chain: SignedChatHead[],
  trust: {
    pin?: { version: number; hash: string };
    vouched?: (hash: string, by: readonly string[]) => boolean;
  } = {},
): Promise<VerifiedChatChain> {
  if (!chain.length || chain.length > MAX_HEAD_LINKS) fail('The chat has no valid head chain.');
  let prev: ChatHead | undefined;
  let prevHash = '';
  let unchecked = 0;
  let trusted: string[] = [];
  const hashes: string[] = [];
  const heads = new Map<string, string[]>();
  for (const [i, link] of chain.entries()) {
    const { head, by } = link;
    if (head.room !== card.id || head.version !== i + 1 || head.prev !== prevHash)
      fail('The chat head chain is broken.');
    checkShape(head, card);
    if (
      by !== card.owner &&
      (!prev ||
        !prev.members.includes(by) ||
        !same(
          head.members,
          prev.members.filter((m) => m !== by),
        ))
    )
      fail("Only the owner changes a chat's members; a member only leaves.");
    const who = keys.verifier(by);
    if (who && who.kid === link.from) {
      if (!(await verify(who.sign, link.sig, await signingInput(keys.account, head))))
        fail('Bad chat head signature.');
      if (human(by) && trusted.includes(by)) unchecked = 0;
    } else {
      if (!unchecked) trusted = prev?.members ?? [card.owner];
      unchecked = i + 1;
    }
    prev = head;
    prevHash = await headHash(head);
    hashes.push(prevHash);
    heads.set(prevHash, head.members);
  }
  if (unchecked) {
    const { pin, vouched } = trust;
    const pinned = pin && pin.version >= unchecked && hashes[pin.version - 1] === pin.hash;
    if (!pinned && !hashes.slice(unchecked - 1).some((h) => vouched?.(h, trusted))) fail(UNVOUCHED);
  }
  return { tip: prevHash, head: prev!, heads };
}
/** Rejects a chain older than, or forked from, what this client has already seen; then pins it. */
export async function checkPin(
  pins: HeadPins | undefined,
  card: string,
  chain: SignedChatHead[],
  tip: string,
) {
  const pin = pins?.get(card);
  if (pin) {
    if (chain.length < pin.version) fail('The chat head was rolled back.');
    if ((await headHash(chain[pin.version - 1]!.head)) !== pin.hash) fail('The chat head forked.');
  }
  pins?.set(card, { version: chain.length, hash: tip });
}
