import type { Recipient, SealedEnvelope } from '../schema/e2ee';
import { E2eeError } from './bytes';
import type { ChatPolicy } from './chat-policy';
import type { ChatHead, HeadKeys } from './chat-head';
import { grant, openKey, type Opener, type RecipientKey } from './envelope';
import type { CheckedCertificate, VerifiedWorkspace } from './workspace';

/** Verified keys a team chat seals to and checks signatures against. */
export interface ChatDirectory extends HeadKeys {
  /** A member's key if they may be in `team`: people on its roster (inbox), agents certified for it. */
  recipient(principal: string, team: string): RecipientKey | undefined;
  /** Key holders' inbox keys, only while a verified policy has `adminRead` on. */
  observers(): RecipientKey[];
}
/**
 * A directory from a verified workspace, its verified certificates by connection ID, and the
 * policy in force (`verifyChatPolicy` against the floor), if any.
 */
export function chatDirectory(
  ws: VerifiedWorkspace,
  agents: ReadonlyMap<string, CheckedCertificate>,
  policy?: ChatPolicy,
): ChatDirectory {
  const person = (p: string) => (p.startsWith('h:') ? ws.members.get(p.slice(2)) : undefined);
  const agent = (p: string) => (p.startsWith('a:') ? agents.get(p.slice(2)) : undefined);
  return {
    account: ws.workspace,
    verifier(p) {
      const m = person(p),
        c = agent(p);
      return m ? { kid: m.kid, sign: m.identity } : c && { kid: c.kid, sign: c.sign };
    },
    recipient(p, team) {
      const m = person(p),
        c = agent(p);
      if (m) return m.teams.includes(team) ? { kid: m.inboxKid, box: m.inbox } : undefined;
      return c?.teams.includes(team) ? { kid: c.kid, box: c.box } : undefined;
    },
    observers: () =>
      policy?.adminRead
        ? [...ws.members.values()]
            .filter((m) => m.caps.includes('keys'))
            .map((m) => ({ kid: m.inboxKid, box: m.inbox }))
        : [],
  };
}
/**
 * Who a team chat seals to: members of the verified head that the server still lists, on the
 * roster in the head's team (agents certified for it), plus observers. Never a team key.
 */
export function chatRecipients(dir: ChatDirectory, head: ChatHead, listed: string[]) {
  const out: RecipientKey[] = [];
  const kids = new Set<string>();
  const add = (key: RecipientKey | undefined) => {
    if (!key || kids.has(key.kid)) return;
    out.push(key);
    kids.add(key.kid);
  };
  for (const p of head.members) if (listed.includes(p)) add(dir.recipient(p, head.team));
  for (const key of dir.observers()) add(key);
  return out;
}
/**
 * Whether a verified item vouches for the head it names: only from a person on that head. A head
 * missing from the chain counts, so a caller can see the chain was cut back.
 */
export const vouches = (heads: ReadonlyMap<string, string[]>, head: string, sender: string) => {
  const members = heads.get(head);
  return !members || (sender.startsWith('h:') && members.includes(sender));
};
/**
 * Shared history: re-wraps items with `seq` in (`after`, `until`] (the sharer's own join, the
 * member's) to the member's verified key `to`, newest first, up to `limit`. Items this key cannot
 * open are skipped. The result is `POST /cards/:id/history`'s `grants`.
 */
export async function shareHistory(
  openers: Opener[],
  to: RecipientKey,
  items: { seq: number; sealed: SealedEnvelope }[],
  range: { after: number; until: number },
  limit = 500,
): Promise<{ seq: number; wrap: Recipient }[]> {
  if (range.until <= range.after) throw new E2eeError('Nothing to share.');
  const picked = items
    .filter((i) => i.seq > range.after && i.seq <= range.until)
    .sort((a, b) => b.seq - a.seq)
    .slice(0, limit);
  const out: { seq: number; wrap: Recipient }[] = [];
  for (const item of picked)
    for (const entry of item.sealed.to.filter((e) => openers.some((o) => o.kid === e.kid))) {
      const env = { ...item.sealed, to: [entry] };
      const cek = await openKey(env, openers).catch(() => undefined);
      if (!cek) continue;
      out.push({ seq: item.seq, wrap: await grant(env, cek, to) });
      break;
    }
  return out;
}
