import { expect, it } from 'vitest';
import * as e2ee from './index';
import type { KeySet } from './keys';
import { itemEnvelopeSchema, servedItemEnvelopeSchema } from '../schema/cards';

// Team chat cards: signed heads, per-member recipients and chat contexts.
const account = 'ws_team';
const team = 'tm_red';
const id = '11111111-2222-4333-8444-555555555555';
const sets = Object.fromEntries(
  await Promise.all(
    ['h:own', 'h:ann', 'h:ben', 'h:boss', 'a:bot', 'a:far', 'team'].map(
      async (p) => [p, await e2ee.keySet()] as const,
    ),
  ),
) as Record<string, KeySet>;
const key = (p: string) => ({ kid: sets[p]!.kid, box: sets[p]!.boxPub });
const card = { id, owner: 'h:own', team };
/** People and agents on the roster in `team` (`a:far` and `h:ben` are not); `h:boss` holds keys. */
function directory(adminRead = false, on = Object.keys(sets)): e2ee.ChatDirectory {
  return {
    account,
    verifier: (p) => (on.includes(p) ? { kid: sets[p]!.kid, sign: sets[p]!.signPub } : undefined),
    recipient: (p, t) =>
      on.includes(p) && t === team && !['a:far', 'h:ben'].includes(p) ? key(p) : undefined,
    observers: () => (adminRead ? [key('h:boss'), key('h:own')] : []),
  };
}
const sign = (by: string, head: e2ee.ChatHead, as = by) =>
  e2ee.signChatHead(
    { account, principal: by, signer: { kid: sets[as]!.kid, signPriv: sets[as]!.signPriv } },
    head,
  );
const v1 = e2ee.firstChatHead(card, ['h:ann', 'h:ben', 'a:bot', 'a:far']);
const chainOf = async (...steps: [string, string[]][]) => {
  const chain = [await sign('h:own', v1)];
  for (const [by, members] of steps)
    chain.push(await sign(by, await e2ee.nextChatHead(chain.at(-1)!.head, members)));
  return chain;
};
const verify = (chain: e2ee.SignedChatHead[], dir = directory(), trust = {}) =>
  e2ee.verifyChatCard(dir, card, chain, trust);

it('seals to head members the server lists and the team holds, plus observers under the policy', async () => {
  const { head } = await verify(await chainOf());
  const kids = (keys: e2ee.RecipientKey[]) => keys.map((k) => k.kid).sort();
  const listed = ['h:own', 'h:ann', 'h:ben', 'a:bot', 'a:far', 'h:boss'];
  expect(kids(e2ee.chatRecipients(directory(), head, listed))).toEqual(
    kids(['h:own', 'h:ann', 'a:bot'].map(key)),
  );
  // The server's list only narrows; observers join once, never a team key.
  expect(kids(e2ee.chatRecipients(directory(true), head, ['h:own', 'h:boss']))).toEqual(
    kids([key('h:own'), key('h:boss')]),
  );
  expect(kids(e2ee.chatRecipients(directory(true), head, listed))).not.toContain(sets.team!.kid);
});

it('accepts owner changes and self-removals and refuses every other link', async () => {
  const good = await chainOf(['h:own', ['h:own', 'h:ann', 'a:bot']], ['h:ann', ['h:own', 'a:bot']]);
  const { tip, heads } = await verify(good);
  expect(heads.get(tip)).toEqual(['h:own', 'a:bot']);
  const tip1 = good[0]!.head;
  const bad: [string, Promise<e2ee.SignedChatHead[]>][] = [
    ['non-owner adds', chainOf(['h:ann', [...v1.members, 'h:boss']])],
    ['removes someone else', chainOf(['h:ann', ['h:own', 'h:ann', 'a:bot', 'a:far']])],
    ['agent member removes another', chainOf(['a:bot', ['h:own', 'h:ann', 'h:ben', 'a:bot']])],
    ['owner leaves', chainOf(['h:own', ['h:ann', 'h:ben', 'a:bot', 'a:far']])],
  ];
  for (const [, chain] of bad) await expect(verify(await chain)).rejects.toThrow();
  const next = await e2ee.nextChatHead(tip1, ['h:own', 'h:ann']);
  for (const head of [
    { ...next, owners: ['h:ann'] },
    { ...next, team: 'tm_blue' },
    { ...next, version: 3 },
    { ...next, prev: 'x'.repeat(43) },
  ])
    await expect(verify([good[0]!, await sign('h:own', head)])).rejects.toThrow();
  // v1 by someone else, or for another card.
  await expect(verify([await sign('h:ann', v1)])).rejects.toThrow();
  await expect(
    verify([await sign('h:own', { ...v1, room: crypto.randomUUID() })]),
  ).rejects.toThrow();
  await expect(verify([{ ...good[0]!, sig: good[1]!.sig }])).rejects.toThrow('signature');
});

it('needs a voucher for a stale signer, never an agent, and refuses rollback and forks', async () => {
  const chain = await chainOf(['h:own', ['h:own', 'h:ann', 'a:bot']]);
  // The owner left the roster: v2 cannot be checked.
  const away = directory(false, ['h:ann', 'a:bot']);
  await expect(verify(chain, away)).rejects.toThrow(e2ee.UNVOUCHED);
  const { tip } = await verify(chain);
  await expect(verify(chain, away, { vouched: (h: string) => h === tip })).resolves.toBeTruthy();
  await expect(verify(chain, away, { pin: { version: 2, hash: tip } })).resolves.toBeTruthy();
  // With v1 stale too, no head lists people before it: only the owner may vouch, not Ann's leave.
  const ann = [
    ...chain,
    await sign('h:ann', await e2ee.nextChatHead(chain[1]!.head, ['h:own', 'a:bot'])),
  ];
  await expect(verify(ann, away)).rejects.toThrow(e2ee.UNVOUCHED);
  const bot = [
    ...chain,
    await sign('a:bot', await e2ee.nextChatHead(chain[1]!.head, ['h:own', 'h:ann'])),
  ];
  await expect(verify(bot, away)).rejects.toThrow(e2ee.UNVOUCHED);
  // Items vouch only from a person on the head they name.
  const heads = (await verify(chain)).heads;
  expect([e2ee.vouches(heads, tip, 'h:ann'), e2ee.vouches(heads, tip, 'a:bot')]).toEqual([
    true,
    false,
  ]);
  expect(e2ee.vouches(heads, 'cut', 'a:bot')).toBe(true);
  // Pins: a shorter chain or another head at the pinned version is refused.
  const pins = new Map<string, { version: number; hash: string }>();
  const store = {
    get: (c: string) => pins.get(c),
    set: (c: string, p: { version: number; hash: string }) => void pins.set(c, p),
  };
  await e2ee.checkPin(store, id, chain, tip);
  await expect(e2ee.checkPin(store, id, chain.slice(0, 1), 'x')).rejects.toThrow('rolled back');
  const fork = await chainOf(['h:own', ['h:own', 'h:ben']]);
  await expect(e2ee.checkPin(store, id, fork, (await verify(fork)).tip)).rejects.toThrow('forked');
});

it('vouches only at or past the last stale link, and only by people on the head before it', async () => {
  // v2: Ben leaves, then leaves the workspace. v3 is forged under the owner's name, adding Boss.
  const chain = await chainOf(['h:ben', ['h:own', 'h:ann', 'a:bot', 'a:far']]);
  const forged = await e2ee.nextChatHead(chain[1]!.head, [...chain[1]!.head.members, 'h:boss']);
  const bad = [...chain, await sign('h:own', forged, 'h:boss')];
  const away = directory(
    false,
    Object.keys(sets).filter((p) => p !== 'h:ben'),
  );
  const [tip2, tip3] = [await e2ee.headHash(chain[1]!.head), await e2ee.headHash(forged)];
  const pin = { version: 2, hash: tip2 };
  await expect(verify(chain, away, { pin })).resolves.toBeTruthy();
  await expect(verify(bad, away, { pin })).rejects.toThrow(e2ee.UNVOUCHED);
  await expect(verify(bad, away, { vouched: (h: string) => h === tip2 })).rejects.toThrow(
    e2ee.UNVOUCHED,
  );
  // Boss, whom the forged link added, cannot vouch for it, by an item or by leaving again.
  const by = (who: string) => (h: string, from: readonly string[]) =>
    h === tip3 && from.includes(who);
  await expect(verify(bad, away, { vouched: by('h:boss') })).rejects.toThrow(e2ee.UNVOUCHED);
  await expect(verify(bad, away, { vouched: by('h:ann') })).resolves.toBeTruthy();
  const left = await sign('h:boss', await e2ee.nextChatHead(forged, chain[1]!.head.members));
  await expect(verify([...bad, left], away)).rejects.toThrow(e2ee.UNVOUCHED);
  // A later person's link vouches when they were on v2; an agent's does not.
  const after = (by: string) =>
    e2ee
      .nextChatHead(
        forged,
        forged.members.filter((m) => m !== by),
      )
      .then((h) => sign(by, h));
  await expect(verify([...bad, await after('h:ann')], away)).resolves.toBeTruthy();
  await expect(verify([...bad, await after('a:bot')], away)).rejects.toThrow(e2ee.UNVOUCHED);
});

it('binds chat contexts to team workspaces and their record kind', async () => {
  const { tip } = await verify(await chainOf());
  const ctx = { t: 'chatitem', account, card: id, id, kind: 'message', head: tip, team, policy: 0 };
  const own = sets['h:own']!;
  const sealed = await e2ee.seal({ payload: { text: 'hi' }, ctx, signer: own, to: [key('h:ann')] });
  const ann = sets['h:ann']!;
  const opener = (expect: e2ee.Expect, recipients = [ann]) =>
    e2ee.open(sealed, { recipients, signers: () => own.signPub, expect });
  await expect(opener({ t: 'chatitem', account, card: id })).resolves.toMatchObject({ text: 'hi' });
  // Read as a plain item, the chat item is refused; a team-key holder outside the chat gets no entry.
  await expect(opener({ t: 'item', account, card: id })).rejects.toThrow('Context mismatch');
  await expect(opener({ t: 'chatitem', account }, [sets.team!])).rejects.toThrow(
    'No recipient entry',
  );
  // Personal accounts have no chat types; a plain item never carries a head.
  expect(() => e2ee.checkCtx({ ...ctx, account: 'acct' })).toThrow();
  expect(() =>
    e2ee.checkCtx({ t: 'item', account, card: id, id, kind: 'message', team, head: tip }),
  ).toThrow('Unexpected ctx.head');
  // Up to 128 recipients.
  const many = Array.from({ length: 129 }, () => key('h:ann'));
  await expect(e2ee.seal({ payload: {}, ctx, signer: own, to: many })).rejects.toThrow('1 to 128');
});

it('shares only items within the join range, re-wrapped to the member', async () => {
  const { tip } = await verify(await chainOf());
  const ann = sets['h:ann']!;
  const item = async (seq: number) => {
    const ctx = {
      t: 'chatitem',
      account,
      card: id,
      id,
      kind: 'message',
      head: tip,
      team,
      policy: 0,
    };
    return {
      seq,
      sealed: await e2ee.seal({ payload: { seq }, ctx, signer: ann, to: [key('h:ann')] }),
    };
  };
  const items = await Promise.all([1, 2, 3, 4].map(item));
  const grants = await e2ee.shareHistory([ann], key('h:ben'), items, { after: 1, until: 3 });
  expect(grants.map((g) => [g.seq, g.wrap.kid])).toEqual(
    [3, 2].map((s) => [s, sets['h:ben']!.kid]),
  );
  const shared = { ...items[1]!.sealed, to: [...items[1]!.sealed.to, grants[1]!.wrap] };
  const opened = await e2ee.open(shared, {
    recipients: [sets['h:ben']!],
    signers: () => ann.signPub,
    expect: { t: 'chatitem', account },
  });
  expect(opened).toMatchObject({ seq: 2 });
});

it('accepts only a policy the current chain head signed, never below the floor', async () => {
  const head = await e2ee.workspaceIdentity();
  const chain = {
    workspace: account,
    root: head.signPub,
    head: { n: 2, link: 'L'.repeat(43), identity: head.signPub },
    identities: new Map(),
  } as unknown as e2ee.VerifiedChain;
  const on = await e2ee.signChatPolicy(chain, head, { version: 3, adminRead: true });
  expect((await e2ee.verifyChatPolicy(chain, on))?.adminRead).toBe(true);
  // Unsigned, altered or signed by an older head reads as off; below the floor is refused.
  const unsigned = { policy: { ...on.policy }, sig: '' };
  const altered = { ...on, policy: { ...on.policy, version: 4 } };
  const later = { ...chain, head: { ...chain.head, n: 3 } };
  expect(await e2ee.verifyChatPolicy(chain, unsigned)).toBeUndefined();
  expect(await e2ee.verifyChatPolicy(chain, altered)).toBeUndefined();
  expect(await e2ee.verifyChatPolicy(later, on)).toBeUndefined();
  await expect(e2ee.verifyChatPolicy(chain, on, 4)).rejects.toThrow('rolled back');
});

it('opens a chat item with up to 3 shared-history wraps past the seal cap', async () => {
  const { tip } = await verify(await chainOf());
  const ctx = { t: 'chatitem', account, card: id, id, kind: 'message', head: tip, team, policy: 0 };
  const own = sets['h:own']!,
    ann = sets['h:ann']!;
  const fill = Array.from({ length: 127 }, () => key('h:own'));
  const sealed = await e2ee.seal({
    payload: { n: 1 },
    ctx,
    signer: own,
    to: [...fill, key('h:ann')],
  });
  const extra = (n: number) => ({ ...sealed, to: [...sealed.to, ...sealed.to.slice(0, n)] });
  const opener = (env: e2ee.SealedEnvelope) =>
    e2ee.open(env, {
      recipients: [ann],
      signers: () => own.signPub,
      expect: { t: 'chatitem', account },
    });
  await expect(opener(extra(3))).resolves.toMatchObject({ n: 1 });
  await expect(opener(extra(4))).rejects.toThrow('Too many recipients');
  expect(servedItemEnvelopeSchema.safeParse(extra(3)).success).toBe(true);
  expect(servedItemEnvelopeSchema.safeParse(extra(4)).success).toBe(false);
  expect(itemEnvelopeSchema.safeParse(extra(3)).success).toBe(false);
});
