import { z } from 'zod';
import { actionIdSchema } from './actions';
import { fieldSchema, fieldsSchema } from './forms';
import { sessionOptionsSchema } from './session';

/**
 * Element trees render custom cards and the built-in templates. A node is `{el, id?, bind?, ...props}`;
 * `bind` is a JSON pointer into the card's `data` that supplies the element's main value (`md`,
 * `value`, `rows`…). There is no custom CSS outside an `html` drawing: the elements and the five
 * text styles are the vocabulary.
 */
export const elementLimits = { nodes: 500, depth: 8 };
export const elementIdSchema = z.string().regex(/^[a-zA-Z][\w-]{0,63}$/);
/** A JSON pointer (RFC 6901). */
export const pointerSchema = z
  .string()
  .max(200)
  .regex(/^(\/([^~/]|~[01])*)*$/);
const base = {
  id: elementIdSchema.optional(),
  bind: pointerSchema.optional(),
  /** In a stack short of space, children hide in ascending `hide` order; others stay. */
  hide: z.number().int().min(1).max(99).optional(),
};
export const textStyles = ['title', 'headline', 'body', 'subhead', 'footnote'] as const;
export type TextStyle = (typeof textStyles)[number];
export const textTones = ['default', 'secondary', 'danger'] as const;
export type TextTone = (typeof textTones)[number];
/** What a step, row or line is at: an icon leads it, moving while `active`. */
export const elementStates = ['pending', 'active', 'waiting', 'done', 'failed', 'stopped'] as const;
export type ElementState = (typeof elementStates)[number];
export const chipTones = ['neutral', 'danger'] as const;
const label = z.string().min(1).max(80);
const short = z.string().max(120);
const style = z.enum(textStyles).optional();
const tone = z.enum(textTones).optional();
const state = z.enum(elementStates).optional();
export const buttonSchema = z.object({
  label,
  action: actionIdSchema,
  /** Unset: plain, with the last of a row solid. */
  style: z.enum(['solid', 'plain', 'danger']).optional(),
  /** Asks before sending the action. */
  confirm: z.boolean().optional(),
});
export type Button = z.infer<typeof buttonSchema>;
const cell = z.union([z.string().max(2000), z.number().finite(), z.null()]);
export const tableLimits = { columns: 12, rows: 100 };
export const tableColumnsSchema = z.array(z.string().max(120)).max(tableLimits.columns);
export const tableRowsSchema = z
  .array(z.array(cell).max(tableLimits.columns))
  .max(tableLimits.rows);
/** A list row: checkable with `checked`, a table row with `cells`. */
export const listRowSchema = z.object({
  id: z.string().min(1).max(64),
  title: z.string().max(300),
  sub: z.string().max(300).optional(),
  trailing: short.optional(),
  chip: z.object({ text: z.string().max(40), tone: z.enum(chipTones).optional() }).optional(),
  checked: z.boolean().optional(),
  /** A list whose rows have states is a timeline. */
  state,
  /** Belongs to the row above, as a subtask does. */
  nested: z.boolean().optional(),
  cells: z.array(cell).max(tableLimits.columns).optional(),
});
export type ListRow = z.infer<typeof listRowSchema>;

const leaves = [
  z.object({
    ...base,
    el: z.literal('text'),
    /** Markdown; remote images are not loaded. */
    md: z.string().max(20_000).optional(),
    style,
    tone,
    state,
    /** Clamps to this many lines. */
    lines: z.number().int().min(1).max(50).optional(),
  }),
  z.object({
    ...base,
    el: z.literal('chip'),
    text: z.string().max(40).optional(),
    tone: z.enum(chipTones).optional(),
  }),
  z.object({
    ...base,
    el: z.literal('image'),
    /** An attachment ID from the card's files. */
    file: z.string().uuid().optional(),
    alt: z.string().max(500).optional(),
    fit: z.enum(['cover', 'contain']).optional(),
  }),
  /**
   * A drawing in the sender's own HTML, CSS and inline SVG, shown in the detail only: a picture
   * read as `alt`, where nothing runs, loads, links or takes input. See `htmlPage`.
   */
  z.object({
    ...base,
    el: z.literal('html'),
    html: z.string().max(60_000).optional(),
    alt: z.string().min(1).max(500),
  }),
  z.object({
    ...base,
    el: z.literal('table'),
    columns: tableColumnsSchema.optional(),
    rows: tableRowsSchema.optional(),
  }),
  z.object({
    ...base,
    el: z.literal('list'),
    rows: z.array(listRowSchema).max(500).optional(),
    check: z.boolean().optional(),
    columns: tableColumnsSchema.optional(),
  }),
  z.object({ ...base, id: elementIdSchema, el: z.literal('field'), field: fieldSchema }),
  z.object({
    ...base,
    el: z.literal('form'),
    fields: fieldsSchema,
    submit: z.string().min(1).max(40).optional(),
    actions: z.array(buttonSchema).max(3).optional(),
  }),
  z.object({ ...base, el: z.literal('button'), ...buttonSchema.shape }),
  z.object({ ...base, el: z.literal('actions'), buttons: z.array(buttonSchema).min(1).max(4) }),
  /**
   * A meter: 0 to 1, or null while indeterminate. `steps` draws one segment each instead; set
   * `value` too, for apps from before them.
   */
  z.object({
    ...base,
    el: z.literal('bar'),
    value: z.number().min(0).max(1).nullable().optional(),
    steps: z.array(z.enum(elementStates)).min(1).max(50).optional(),
    label: short.optional(),
  }),
  z.object({
    ...base,
    el: z.literal('value'),
    value: z.union([z.number().finite(), z.string().max(40)]).optional(),
    label: short.optional(),
    unit: z.string().max(20).optional(),
    style,
    tone,
  }),
  z.object({
    ...base,
    el: z.literal('code'),
    text: z.string().max(50_000).optional(),
    lang: z.string().max(20).optional(),
    diff: z.boolean().optional(),
  }),
  /** The card's last `log` items. */
  z.object({ ...base, el: z.literal('log'), tail: z.number().int().min(1).max(500).optional() }),
  /** The card's `message` items, with a composer when `composer` is set. */
  z.object({
    ...base,
    el: z.literal('messages'),
    composer: z.union([z.boolean(), sessionOptionsSchema]).optional(),
  }),
  /**
   * A monogram of `name`, or an image file. With neither it is the card's sender, and placed
   * first on a face, without `hide`, stands in for the From line, so small cards keep the space.
   */
  z.object({
    ...base,
    el: z.literal('avatar'),
    name: z.string().max(80).optional(),
    file: z.string().uuid().optional(),
  }),
  z.object({
    ...base,
    el: z.literal('link'),
    href: z
      .string()
      .url()
      .max(2048)
      .regex(/^https:\/\//)
      .optional(),
    label: label.optional(),
  }),
  /** Takes the free space in a stack. */
  z.object({ ...base, el: z.literal('spacer') }),
] as const;
type Leaf = z.infer<(typeof leaves)[number]>;
type Container = { id?: string; bind?: string; hide?: number; children: ElementNode[] };
export type StackElement = Container & {
  el: 'stack';
  dir?: 'row' | 'col';
  gap?: 's' | 'm' | 'l';
  align?: 'start' | 'center' | 'end' | 'stretch' | 'between';
};
/** Equal columns that wrap into rows. */
export type GridElement = Container & { el: 'grid'; cols?: number; gap?: 's' | 'm' | 'l' };
export type ElementNode = Leaf | StackElement | GridElement;
export type ElementName = ElementNode['el'];
const children = (): z.ZodType<ElementNode[]> => z.array(elementSchema).max(elementLimits.nodes);
const gap = z.enum(['s', 'm', 'l']).optional();
const stack = z.object({
  ...base,
  el: z.literal('stack'),
  dir: z.enum(['row', 'col']).optional(),
  gap,
  align: z.enum(['start', 'center', 'end', 'stretch', 'between']).optional(),
  get children() {
    return children();
  },
});
const grid = z.object({
  ...base,
  el: z.literal('grid'),
  cols: z.number().int().min(1).max(6).optional(),
  gap,
  get children() {
    return children();
  },
});
/** One node; parse whole trees with `elementTreeSchema`, which also checks the limits. */
export const elementSchema: z.ZodType<ElementNode> = z.discriminatedUnion('el', [
  ...leaves,
  stack,
  grid,
]) as never;
/** Events each element sends; elements not listed send none. A checkable list sends `set`. */
export const elementEvents = {
  table: ['select'],
  list: ['select', 'set'],
  field: ['set'],
  form: ['submit', 'decline'],
  button: ['action'],
  actions: ['action'],
  messages: ['message'],
} as const satisfies Partial<Record<ElementName, readonly string[]>>;

/** Walks a tree depth first; `visit` gets each node and its depth (the root is 1). */
export function walkElements(root: ElementNode, visit: (node: ElementNode, depth: number) => void) {
  const go = (node: ElementNode, depth: number) => {
    visit(node, depth);
    if (node.el === 'stack' || node.el === 'grid') for (const c of node.children) go(c, depth + 1);
  };
  go(root, 1);
}
/** A whole tree: at most 500 nodes, 8 levels deep, with unique element IDs. */
export const elementTreeSchema = elementSchema.superRefine((root, ctx) => {
  let nodes = 0,
    depth = 0;
  const ids = new Set<string>();
  walkElements(root, (node, d) => {
    nodes++;
    depth = Math.max(depth, d);
    if (node.id && ids.has(node.id))
      ctx.addIssue({ code: 'custom', message: `Element ID ${node.id} is not unique.` });
    if (node.id) ids.add(node.id);
    if (
      node.el === 'table' &&
      node.columns &&
      node.rows?.some((r) => r.length !== node.columns!.length)
    )
      ctx.addIssue({ code: 'custom', message: 'Table rows must match the columns.' });
  });
  if (nodes > elementLimits.nodes)
    ctx.addIssue({ code: 'custom', message: `A tree holds at most ${elementLimits.nodes} nodes.` });
  if (depth > elementLimits.depth)
    ctx.addIssue({
      code: 'custom',
      message: `A tree is at most ${elementLimits.depth} levels deep.`,
    });
});
