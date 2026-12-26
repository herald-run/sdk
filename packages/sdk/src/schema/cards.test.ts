import { describe, expect, it } from 'vitest';
import {
  answerFits,
  boardSchema,
  cardSize,
  clampSize,
  defaultBoard,
  defaultSize,
  diffPatch,
  elementTreeSchema,
  eventItemKind,
  htmlPage,
  itemSchema,
  minSize,
  MIN_SIZE,
  liveFrameSchema,
  regionFilterSchema,
  mergePatch,
  messageDraft,
  cardStateSchemaFor,
  parseFrame,
  parseCardState,
  requestDraft,
  requestTemplate,
  type ElementNode,
} from './index';
const ok = (kind: Parameters<typeof cardStateSchemaFor>[0], state: object) =>
  cardStateSchemaFor(kind).safeParse({ title: 'T', ...state }).success;
describe('element trees', () => {
  const text = (id?: string): ElementNode => ({ el: 'text', md: 'x', ...(id && { id }) });
  const deep = (n: number): ElementNode =>
    n <= 1 ? text() : { el: 'stack', children: [deep(n - 1)] };
  it('bounds depth and node count and needs unique IDs', () => {
    expect(elementTreeSchema.safeParse(deep(8)).success).toBe(true);
    expect(elementTreeSchema.safeParse(deep(9)).success).toBe(false);
    const wide = (n: number) => ({
      el: 'stack',
      children: Array.from({ length: n }, () => text()),
    });
    expect(elementTreeSchema.safeParse(wide(499)).success).toBe(true);
    expect(elementTreeSchema.safeParse(wide(500)).success).toBe(false);
    expect(
      elementTreeSchema.safeParse({ el: 'stack', children: [text('a'), text('a')] }).success,
    ).toBe(false);
    const table = { el: 'table', columns: ['A', 'B'], rows: [['1']] };
    expect(elementTreeSchema.safeParse(table).success).toBe(false);
    expect(elementTreeSchema.safeParse({ el: 'grid' }).success).toBe(false);
  });
  it('takes an html drawing, inline or bound, with its description', () => {
    const drawing = (node: object) =>
      elementTreeSchema.safeParse({ el: 'html', alt: 'A plan', ...node }).success;
    expect(drawing({ html: '<svg></svg>' })).toBe(true);
    expect(drawing({ bind: '/drawing' })).toBe(true);
    expect(drawing({ html: 'x', alt: undefined })).toBe(false);
    expect(drawing({ html: 'x'.repeat(60_001) })).toBe(false);
  });
  it('writes the page of a drawing: its policy first, the theme, the font only if given', () => {
    const plain = htmlPage('<b>Drawn</b>');
    expect(plain).toMatch(
      /<head>\s*<meta http-equiv="Content-Security-Policy" content="default-src 'none'/,
    );
    expect(plain).toContain('<body><b>Drawn</b></body>');
    expect(plain).not.toContain('font-src');
    expect(plain).toContain('data-theme="light"');
    const font = 'https://example.com/inter.woff2';
    const page = htmlPage('', { dark: true, font });
    expect(page).toContain('data-theme="dark"');
    expect(page).toContain(`font-src ${font};`);
  });
});
describe('card state', () => {
  // Apps from before a prop drop it and show the rest; an unknown element fails the whole card.
  it('ignores unknown props', () => {
    const face = { el: 'text', md: 'x', later: 1 };
    expect(ok('custom', { face, later: 1, as: { key: 'a', name: 'A', later: 1 } })).toBe(true);
    expect(ok('custom', { face: { el: 'later' } })).toBe(false);
  });
  it('checks each kind: data shapes, custom faces and min, message-only forms', () => {
    expect(ok('stat', { data: { value: 3, label: 'Builds', meter: 0.4 } })).toBe(true);
    expect(ok('stat', { data: { value: {} } })).toBe(false);
    expect(ok('stat', { data: { meter: 2 } })).toBe(false);
    expect(parseCardState('list', { title: 'T' }).data).toEqual({});
    expect(
      ok('list', { data: { rows: [{ id: 'a', title: 'A', checked: true }], check: true } }),
    ).toBe(true);
    expect(ok('custom', {})).toBe(false);
    const face = { el: 'text', md: 'x', style: 'headline', tone: 'secondary', lines: 2, hide: 1 };
    expect(ok('custom', { face, min: { w: 1, h: 1 }, size: { w: 2, h: 2 } })).toBe(true);
    expect(ok('custom', { face, min: { w: 2, h: 2 }, size: { w: 1, h: 2 } })).toBe(false);
    expect(ok('custom', { face: { el: 'text', style: 'small' } })).toBe(false);
    expect(ok('message', { min: { w: 1, h: 1 } })).toBe(false);
    expect(ok('message', { size: { w: 17, h: 1 } })).toBe(false);
    expect(ok('message', { fields: [{ id: 'a', label: 'A', type: 'text' }] })).toBe(true);
    expect(ok('stat', { fields: [{ id: 'a', label: 'A', type: 'text' }] })).toBe(false);
    expect(ok('message', { css: 'x' })).toBe(true); // Unknown keys are stripped.
    expect(parseCardState('message', { title: 'T', css: 'x' })).not.toHaveProperty('css');
    expect(ok('message', { tags: ['a', 'b', 'c', 'd', 'e'] })).toBe(false);
  });
});
describe('sizes', () => {
  const act = (n: number) => ({
    actions: Array.from({ length: n }, (_, i) => ({ id: 'a' + i, label: 'A', values: {} })),
  });
  const choice = (n: number) => ({
    fields: [
      {
        id: 'c',
        label: 'C',
        type: 'select' as const,
        required: true,
        options: Array.from({ length: n }, (_, i) => ({ value: 'v' + i, label: 'V' })),
      },
    ],
  });
  const code = (lines: number) => ({
    ...act(1),
    media: [
      { type: 'code' as const, language: 'text' as const, text: 'x\n'.repeat(lines - 1) + 'x' },
    ],
  });
  it('picks request templates', () => {
    expect(requestTemplate(act(3))).toBe('actions');
    expect(requestTemplate(act(4))).toBe('form');
    expect(requestTemplate(choice(6))).toBe('choice');
    expect(requestTemplate(choice(7))).toBe('form');
    expect(requestTemplate({ ...choice(2), ...act(1) })).toBe('form');
    expect(requestTemplate(code(6))).toBe('media');
    expect(requestTemplate(code(7))).toBe('form');
    expect(requestTemplate({ ...act(1), requiresReview: true })).toBe('form');
  });
  it('has a minimum and a default per kind and template', () => {
    expect(minSize('agent')).toEqual({ w: 1, h: 1 });
    expect(minSize('message')).toEqual({ w: 2, h: 1 });
    expect(minSize('message', act(1))).toEqual({ w: 2, h: 1 });
    expect(minSize('list')).toEqual(MIN_SIZE.list);
    expect(minSize('custom', { min: { w: 3, h: 2 } })).toEqual({ w: 3, h: 2 });
    expect(defaultSize('agent')).toEqual({ w: 2, h: 1 });
    expect(defaultSize('message')).toEqual({ w: 4, h: 2 });
    expect(defaultSize('message', choice(3))).toEqual({ w: 4, h: 2 });
    expect(defaultSize('message', choice(4))).toEqual({ w: 4, h: 3 });
    expect(defaultSize('message', code(2))).toEqual({ w: 4, h: 4 });
    expect(defaultSize('stat', { data: { value: 3 } })).toEqual({ w: 2, h: 1 });
    expect(defaultSize('stat', { data: { value: 3, meter: 0.5 } })).toEqual({ w: 2, h: 2 });
  });
  it('takes the person, then the hint, then the default, clamped to min and bounds', () => {
    const bounds = { w: 8, h: 6 };
    expect(cardSize('message', {}, bounds)).toEqual({ w: 4, h: 2 });
    expect(cardSize('message', { size: { w: 6, h: 3 } }, bounds)).toEqual({ w: 6, h: 3 });
    expect(cardSize('message', { size: { w: 6, h: 3 } }, bounds, { w: 2, h: 1 })).toEqual({
      w: 2,
      h: 1,
    });
    expect(cardSize('message', { size: { w: 1, h: 1 } }, bounds)).toEqual({ w: 2, h: 1 });
    expect(cardSize('message', act(1), bounds, { w: 2, h: 1 })).toEqual({ w: 2, h: 1 });
    expect(cardSize('message', act(1), bounds, { w: 1, h: 1 })).toEqual({ w: 2, h: 1 });
    expect(cardSize('message', { size: { w: 12, h: 9 } }, bounds)).toEqual({ w: 8, h: 6 });
    // The region's width wins over the minimum.
    expect(clampSize({ w: 4, h: 2 }, { w: 3, h: 2 }, { w: 2, h: 8 })).toEqual({ w: 2, h: 2 });
  });
});
describe('drafts', () => {
  it('drafts send and ask input into card states', () => {
    expect(messageDraft({ title: 'Hi', media: { type: 'code', text: 'x' } })).toMatchObject({
      kind: 'message',
      state: { title: 'Hi', media: [{ type: 'code' }], data: {} },
    });
    const draft = requestDraft({ title: 'Ship?', actions: ['Ship it', 'Ship it', '42'] }, 0);
    expect(draft.state.actions?.map((a) => a.id)).toEqual(['ship-it', 'ship-it-2', 'a-42']);
    expect(draft).toMatchObject({ kind: 'message', status: 'open' });
    const choice = requestDraft({ title: 'Pick', choices: ['a', 'b'], deadline: 60 }, 0);
    expect(choice.deadline).toBe('1970-01-01T00:01:00.000Z');
    expect(choice.state.fields?.[0]).toMatchObject({
      id: 'choice',
      type: 'select',
      required: true,
    });
    expect(() => requestDraft({ title: 'x', multiple: true })).toThrow('multiple');
    expect(() => requestDraft({ title: 'x', deadline: 8 * 86400 })).toThrow();
  });
});
describe('items, events and frames', () => {
  const request = parseCardState('message', {
    title: 'Ship?',
    fields: [{ id: 'n', label: 'N', type: 'number', required: true }],
    actions: [{ id: 'one', label: 'One', values: { n: 1 } }],
  });
  it('fits answers to the request and maps events to item kinds', () => {
    expect(answerFits(request, { type: 'submit', action: 'one', value: { n: 1 } })).toBe(true);
    expect(answerFits(request, { type: 'submit', action: 'one', value: { n: 2 } })).toBe(false);
    expect(answerFits(request, { type: 'submit', value: { n: 5 } })).toBe(true);
    expect(answerFits(request, { type: 'submit', value: {} })).toBe(false);
    expect(answerFits(request, { type: 'decline' })).toBe(false);
    expect(eventItemKind({ type: 'submit', value: {} }, true)).toBe('answer');
    expect(eventItemKind({ type: 'decline' }, true)).toBe('decline');
    expect(eventItemKind({ type: 'submit', value: {} }, false)).toBe('event');
    expect(itemSchema('answer').safeParse({ type: 'decline' }).success).toBe(false);
    expect(
      itemSchema('row').safeParse({ row: { id: 'a', title: 'A', cells: ['a', 1] } }).success,
    ).toBe(true);
    expect(itemSchema('row').safeParse({ row: ['a', 1] }).success).toBe(false);
  });
  it('needs sealed patches and parses only known stream frames', () => {
    expect(liveFrameSchema.safeParse({ kind: 'patch' }).success).toBe(false);
    expect(liveFrameSchema.safeParse({ kind: 'typing' }).success).toBe(true);
    expect(parseFrame('{"type":"rev","rev":3}')).toEqual({ type: 'rev', rev: 3 });
    expect(parseFrame('{"type":"board","revision":2}')).toEqual({ type: 'board', revision: 2 });
    expect(parseFrame('{"type":"layout","revision":2}')).toBeNull();
    expect(parseFrame('nope')).toBeNull();
  });
  it('merges and diffs JSON merge patches', () => {
    const a = { x: 1, y: { z: 2, w: 3 }, list: [1] };
    const b = { x: 1, y: { z: 4 }, list: [1, 2], n: null };
    const patch = diffPatch(a, b);
    expect(patch).toEqual({ y: { z: 4, w: null }, list: [1, 2], n: null });
    expect(mergePatch(a, patch)).toEqual({ x: 1, y: { z: 4 }, list: [1, 2] });
  });
});
describe('board', () => {
  const id = '00000000-0000-4000-8000-000000000001';
  const rest = { id: 'rest', filter: { rest: true }, rect: { x: 0, y: 0, w: 4, h: 1 } };
  const layout = (more: object = {}) => ({ cols: 4, rows: 8, regions: [rest], ...more });
  it('parses the default board and fills region defaults', () => {
    const board = boardSchema.parse(defaultBoard());
    expect(board.wide?.regions.map((r) => r.id)).toEqual(['agents', 'open', 'rest']);
    const parsed = boardSchema.parse({ v: 1, phone: layout() });
    expect(parsed.phone?.regions[0]).toMatchObject({ sort: 'recent', fit: 'grow' });
    expect(parsed.phone?.sizes).toEqual({});
  });
  it('keeps regions and sizes within the columns, with one rest region', () => {
    const ok = (l: object) => boardSchema.safeParse({ v: 1, phone: l }).success;
    expect(ok(layout({ sizes: { [id]: [4, 2] } }))).toBe(true);
    expect(ok(layout({ sizes: { [id]: [5, 2] } }))).toBe(false);
    expect(ok(layout({ sizes: { [id]: [0, 2] } }))).toBe(false);
    expect(ok(layout({ regions: [{ ...rest, rect: { x: 1, y: 0, w: 4, h: 1 } }] }))).toBe(false);
    expect(ok(layout({ regions: [] }))).toBe(false);
    expect(ok(layout({ cols: 17 }))).toBe(false);
    expect(ok(layout({ regions: [rest, { ...rest, id: 'b', filter: { open: true } }] }))).toBe(
      true,
    );
    expect(ok(layout({ regions: [rest, { ...rest, filter: { open: true } }] }))).toBe(false);
  });
});
describe('chat message extras', () => {
  it('bounds a summary and a quiet flag', () => {
    expect(itemSchema('message').safeParse({ text: 'x', summary: 's'.repeat(500) }).success).toBe(
      true,
    );
    expect(itemSchema('message').safeParse({ text: 'x', summary: 's'.repeat(501) }).success).toBe(
      false,
    );
    expect(itemSchema('message').safeParse({ text: 'x', quiet: false }).success).toBe(false);
  });
  it('names the connection a halt stops', () => {
    expect(liveFrameSchema.safeParse({ kind: 'halt', to: 'a:one' }).success).toBe(true);
    expect(liveFrameSchema.safeParse({ kind: 'halt' }).success).toBe(false);
    expect(parseFrame('{"type":"halt","card":"c","from":"h:x"}')?.type).toBe('halt');
  });
});

it('filters regions to observed chats', () => {
  expect(regionFilterSchema.safeParse({ observer: true }).success).toBe(true);
  expect(regionFilterSchema.safeParse({ observer: false }).success).toBe(false);
});
