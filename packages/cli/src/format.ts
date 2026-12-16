import type {
  Account,
  AgentInfo,
  Answer,
  ChatMessage,
  ItemView,
  CardView,
  TokenInfo,
  WorkspaceInfo,
} from '@herald-run/sdk';
// Human-readable output; `--json` prints the API records instead.
// Choice lists read as "A, B", including an Other answer; PDF comments one per line.
const percent = (n: number) => `${Math.round(n * 100)}%`;
const flat = (v: unknown) => String(v).replace(/\s+/g, ' ').trim();
const comment = (c: Record<string, unknown>) => {
  const [box] = (c.boxes as { x: number; y: number }[] | undefined) || [];
  const quote = flat(c.quote);
  return [
    `p.${c.page}`,
    c.anchor,
    ...(c.anchor === 'text'
      ? [`"${quote.length > 60 ? quote.slice(0, 59).trimEnd() + '\u2026' : quote}"`]
      : []),
    ...(c.anchor === 'image' && box ? [`${percent(box.x)},${percent(box.y)}`] : []),
    flat(c.text),
  ].join('  ');
};
// Reading order: page, then the first box top to bottom and left to right; whole pages lead.
const order = (c: Record<string, unknown>) => {
  const [box] = (c.boxes as { x: number; y: number }[] | undefined) || [];
  return [c.page as number, box ? box.y : -1, box ? box.x : -1];
};
const byReading = (a: Record<string, unknown>, b: Record<string, unknown>) => {
  const [p, q] = [order(a), order(b)];
  return p[0] - q[0] || p[1] - q[1] || p[2] - q[2];
};
const isComment = (x: unknown) =>
  typeof x === 'object' &&
  x !== null &&
  typeof (x as { page?: unknown }).page === 'number' &&
  typeof (x as { anchor?: unknown }).anchor === 'string' &&
  typeof (x as { text?: unknown }).text === 'string';
const value = (v: unknown) =>
  typeof v === 'string'
    ? v
    : Array.isArray(v) && v.length && v.every((x) => typeof x === 'string')
      ? v.join(', ')
      : Array.isArray(v) && v.length && v.every(isComment)
        ? [...v].sort(byReading).map(comment).join('\n')
        : JSON.stringify(v);
const pairs = (rows: [string, unknown][]) => {
  const shown = rows.filter(([, v]) => v !== undefined && v !== null && v !== '');
  const width = Math.max(0, ...shown.map(([k]) => k.length));
  // Only lists span lines (comments); continuation lines align under the first.
  const text = (v: unknown) =>
    Array.isArray(v) ? value(v).replaceAll('\n', '\n' + ' '.repeat(width + 2)) : value(v);
  return shown.map(([k, v]) => `${k.padEnd(width)}  ${text(v)}`).join('\n');
};
const day = (iso?: string | null) => iso?.slice(0, 10);
const title = (v: CardView) => v.state?.title ?? (v.locked ? '(locked)' : '(unreadable)');
export const cardLine = (v: CardView) => [v.id, v.status ?? '-', v.kind, title(v)].join('  ');
/** Answer values; stored fields show their path, uncollected secrets never a value. */
export function answer(
  a: Pick<Answer, 'action' | 'values' | 'item'>,
  stored: Record<string, string> = {},
) {
  const values = { ...a.values } as Record<string, unknown>;
  const event = a.item.payload as { secrets?: string[] } | undefined;
  for (const id of event?.secrets || []) values[id] = 'not collected';
  for (const [id, path] of Object.entries(stored)) values[id] = `stored ${path}`;
  for (const [id, v] of Object.entries(values))
    if (Array.isArray(v) && !v.length) values[id] = 'none';
  return pairs([['action', a.action], ...Object.entries(values)]);
}
/** `claimer` is the claim's roster name; none means they left the workspace. */
export function cardDetail(v: CardView, claimer?: string) {
  const s = v.state;
  return [
    pairs([
      ['id', v.id],
      ['title', s?.title],
      ['kind', v.kind],
      ['status', v.status],
      ['owner', v.owner],
      ['size', s?.size && `${s.size.w}x${s.size.h}`],
      ['deadline', v.deadline],
      ['created', v.createdAt],
      ['team', v.team],
      ['claimed by', v.claim && (claimer ?? 'a former member')],
      ['tags', s?.tags?.join(', ')],
      ['files', s?.files?.map((a) => `${a.name} (${a.id})`).join(', ')],
    ]),
    s?.body,
    s?.data && Object.keys(s.data).length ? JSON.stringify(s.data, null, 2) : undefined,
  ]
    .filter(Boolean)
    .join('\n\n');
}
export const itemLine = (i: ItemView) => {
  const p = i.payload as Record<string, unknown> | undefined;
  const text = i.locked || i.unverified ? '(unreadable)' : shortText(p);
  return [i.seq, i.kind, i.sender, text].join('  ');
};
const shortText = (p?: Record<string, unknown>) => {
  if (!p) return '';
  const text = p.text ?? p.value ?? p.action ?? p.lines ?? p.row ?? p.emoji ?? '';
  return flat(typeof text === 'string' ? text : JSON.stringify(text));
};
export const chatLine = (m: ChatMessage) =>
  [
    `#${m.seq}`,
    m.id,
    m.as?.name ?? m.sender,
    flat(m.text) + (m.edited ? ' (edited)' : ''),
    ...Object.entries(m.reactions).map(([e, who]) => `${e}${who.length}`),
    m.pinned ? 'pinned' : '',
  ]
    .filter(Boolean)
    .join('  ');
export const agentLine = (a: AgentInfo) =>
  [a.key, a.status ?? '-', a.name, a.task ?? ''].filter((x) => x !== '').join('  ');
const person = (p: { name?: string; email: string }) =>
  p.name ? `${p.name} <${p.email}>` : p.email;
const usage = (a: Account): [string, unknown][] => [
  ['plan', a.unmetered ? `${a.plan} (unmetered)` : a.plan],
  ['used', a.used],
  ['credits', a.credits],
  ['storage', a.storage],
  ['devices', a.devices],
  ['resets', day(a.usageResetsAt || a.renewsAt)],
  ['channel', a.channel],
];
/** The verified team workspace and the teams this connection may address, its default first. */
export const workspaceSummary = (w: WorkspaceInfo) =>
  pairs([
    ['workspace', `${w.id} (roster epoch ${w.epoch})`],
    ['teams', w.teams.map((t) => t.slug).join(', ')],
  ]);
/** The token and its account holder, with the account's plan and usage when given. */
export const tokenSummary = (t: TokenInfo, a?: Account) =>
  pairs([
    ['token', `${t.name} (${t.id})`],
    ['scopes', t.scopes.join(', ')],
    ['account', person(t.account)],
    ['last used', t.lastUsedAt],
    ...(a ? usage(a) : []),
  ]);
/** For token callers the account record's `name` is the connection's name. */
export const accountSummary = (a: Account, holder: TokenInfo['account']) =>
  pairs([['account', person(holder)], ['connection', a.name], ...usage(a)]);
