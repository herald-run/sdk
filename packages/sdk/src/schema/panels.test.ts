import { describe, expect, it } from 'vitest';
import {
  answerFits,
  canvasLayoutSchema,
  diffPatch,
  elementTreeSchema,
  eventItemKind,
  hintedSize,
  itemSchema,
  liveFrameSchema,
  mergePatch,
  messageDraft,
  panelStateSchemaFor,
  parseFrame,
  parsePanelState,
  requestDraft,
  sizeRange,
  type ElementNode,
} from './index';
const ok = (type: Parameters<typeof panelStateSchemaFor>[0], state: object) =>
  panelStateSchemaFor(type).safeParse({ title: 'T', ...state }).success;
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
});
describe('panel state', () => {
  it('checks each type: data shapes, custom trees and sizes, request-only forms', () => {
    expect(ok('metric', { data: { value: 3, label: 'Builds' } })).toBe(true);
    expect(ok('metric', { data: { value: {} } })).toBe(false);
    expect(parsePanelState('progress', { title: 'T' }).data).toEqual({});
    expect(ok('progress', { data: { value: 2 } })).toBe(false);
    expect(ok('custom', {})).toBe(false);
    const sizes = { min: { w: 1, h: 1 }, default: { w: 2, h: 2 }, max: { w: 4, h: 4 } };
    expect(ok('custom', { compact: { el: 'text', md: 'x' }, sizes })).toBe(true);
    expect(ok('message', { sizes })).toBe(false);
    expect(ok('message', { fields: [{ id: 'a', label: 'A', type: 'text' }] })).toBe(false);
    expect(ok('message', { css: 'x'.repeat(16_385) })).toBe(false);
    expect(ok('message', { tags: ['a', 'b', 'c', 'd', 'e'] })).toBe(false);
  });
  it('sizes requests by template and hints within the range', () => {
    const actions = { actions: [{ id: 'ok', label: 'OK', values: {} }] };
    const range = sizeRange('request', actions);
    const media = {
      ...actions,
      media: [{ type: 'code' as const, language: 'text' as const, text: 'x' }],
    };
    expect(sizeRange('request', media).default).toEqual({ w: 4, h: 4 });
    expect(hintedSize(range, 's')).toEqual(range.min);
    expect(hintedSize(range)).toEqual(range.default);
    expect(hintedSize(range, 'wide')).toEqual({ w: range.max.w, h: range.default.h });
  });
  it('drafts send and ask input into panel states', () => {
    expect(messageDraft({ title: 'Hi', media: { type: 'code', text: 'x' } })).toMatchObject({
      type: 'message',
      state: { title: 'Hi', media: [{ type: 'code' }], data: {} },
    });
    const draft = requestDraft({ title: 'Ship?', actions: ['Ship it', 'Ship it', '42'] }, 0);
    expect(draft.state.actions?.map((a) => a.id)).toEqual(['ship-it', 'ship-it-2', 'a-42']);
    expect(draft.status).toBe('open');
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
  const request = parsePanelState('request', {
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
    expect(itemSchema('row').safeParse({ row: ['a', 1] }).success).toBe(true);
  });
  it('needs sealed patches and parses only known stream frames', () => {
    expect(liveFrameSchema.safeParse({ kind: 'patch' }).success).toBe(false);
    expect(liveFrameSchema.safeParse({ kind: 'typing' }).success).toBe(true);
    expect(parseFrame('{"type":"rev","rev":3}')).toEqual({ type: 'rev', rev: 3 });
    expect(parseFrame('{"type":"sync"}')).toBeNull();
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
describe('canvas layout', () => {
  const card = (x: number, w: number) => ({ phone: { x, y: 0, w, h: 1 } });
  const page = (cards: object, regions: object[] = []) => ({ id: 'home', cards, regions });
  const id = '00000000-0000-4000-8000-000000000001';
  it('keeps cards and regions within each form factor columns', () => {
    const at = { phone: { x: 0, y: 1, w: 4, h: 4 } };
    const region = { id: 'open', at, source: { open: true } };
    const layout = { v: 1, pages: [page({ [id]: card(0, 4) }, [region])] };
    expect(canvasLayoutSchema.parse(layout).pages[0].regions[0].sort).toBe('recent');
    expect(
      canvasLayoutSchema.safeParse({ v: 1, pages: [page({ [id]: card(1, 4) })] }).success,
    ).toBe(false);
    const wider = {
      v: 1,
      grid: { phone: { cols: 6, rows: 8 } },
      pages: [page({ [id]: card(1, 4) })],
    };
    expect(canvasLayoutSchema.safeParse(wider).success).toBe(true);
    expect(canvasLayoutSchema.safeParse({ v: 1, pages: [page({}), page({})] }).success).toBe(false);
    const named = { ...region, name: 'Inbox' };
    expect(canvasLayoutSchema.safeParse({ v: 1, pages: [page({}, [named])] }).success).toBe(false);
  });
});
