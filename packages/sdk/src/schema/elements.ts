import { z } from 'zod';
import { actionIdSchema } from './actions';
import { fieldSchema, fieldsSchema } from './forms';
import { sessionOptionsSchema } from './session';

/**
 * Element trees render custom panels and the built-in panel templates. A node is
 * `{el, id?, class?, bind?, ...props}`; `bind` is a JSON pointer into the panel's `data` that
 * supplies the element's main value (`md`, `text`, `value`, `rows`, `items`…).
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
  /** Space-separated class names for the panel's CSS. */
  class: z
    .string()
    .regex(/^-?[_a-zA-Z][\w-]*( -?[_a-zA-Z][\w-]*)*$/)
    .max(120)
    .optional(),
  bind: pointerSchema.optional(),
};
export const tones = ['neutral', 'success', 'warning', 'danger'] as const;
const tone = z.enum(tones);
const label = z.string().min(1).max(80);
const short = z.string().max(120);
export const buttonSchema = z.object({
  label,
  action: actionIdSchema,
  style: z.enum(['filled', 'outlined', 'plain', 'danger']).default('outlined'),
  /** Asks before sending the action. */
  confirm: z.boolean().optional(),
});
export type Button = z.infer<typeof buttonSchema>;
export const listRowSchema = z.object({
  id: z.string().min(1).max(64),
  title: z.string().max(300),
  sub: z.string().max(300).optional(),
  trailing: short.optional(),
  chip: z.object({ text: z.string().max(40), tone: tone.default('neutral') }).optional(),
});
export type ListRow = z.infer<typeof listRowSchema>;
export const checkItemSchema = z.object({
  id: z.string().min(1).max(64),
  label: z.string().max(300),
  checked: z.boolean().default(false),
});
export type CheckItem = z.infer<typeof checkItemSchema>;
const cell = z.union([z.string().max(2000), z.number().finite(), z.null()]);
export const tableLimits = { columns: 12, rows: 100 };
export const tableColumnsSchema = z.array(z.string().max(120)).max(tableLimits.columns);
export const tableRowsSchema = z
  .array(z.array(cell).max(tableLimits.columns))
  .max(tableLimits.rows);

const leaves = [
  z.object({
    ...base,
    el: z.literal('text'),
    /** Markdown; remote images are not loaded. */
    md: z.string().max(20_000).optional(),
    size: z.enum(['body', 'small', 'title']).optional(),
    tone: z.enum(['muted', 'danger']).optional(),
    /** Clamps to this many lines. */
    lines: z.number().int().min(1).max(50).optional(),
  }),
  z.object({
    ...base,
    el: z.literal('chip'),
    text: z.string().max(40).optional(),
    tone: tone.optional(),
  }),
  z.object({
    ...base,
    el: z.literal('image'),
    /** An attachment ID from the panel's files. */
    file: z.string().uuid().optional(),
    alt: z.string().max(500).optional(),
    fit: z.enum(['cover', 'contain']).optional(),
  }),
  z.object({
    ...base,
    el: z.literal('table'),
    columns: tableColumnsSchema.optional(),
    rows: tableRowsSchema.optional(),
    /** Rows shown before the detail view. */
    show: z.number().int().min(1).max(100).optional(),
  }),
  z.object({ ...base, el: z.literal('list'), rows: z.array(listRowSchema).max(500).optional() }),
  z.object({
    ...base,
    id: elementIdSchema,
    el: z.literal('checklist'),
    items: z.array(checkItemSchema).max(200).optional(),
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
  z.object({
    ...base,
    el: z.literal('progress'),
    /** 0 to 1, or null for an indeterminate bar. */
    value: z.number().min(0).max(1).nullable().optional(),
    label: short.optional(),
  }),
  z.object({
    ...base,
    el: z.literal('metric'),
    value: z.union([z.number().finite(), z.string().max(40)]).optional(),
    label: short.optional(),
    delta: z.string().max(20).optional(),
    tone: tone.optional(),
    spark: z.array(z.number().finite()).max(200).optional(),
  }),
  z.object({
    ...base,
    el: z.literal('code'),
    text: z.string().max(50_000).optional(),
    lang: z.string().max(20).optional(),
    diff: z.boolean().optional(),
  }),
  /** The panel's last `log` items. */
  z.object({ ...base, el: z.literal('log'), tail: z.number().int().min(1).max(500).optional() }),
  /** The panel's `message` items, with a composer when `composer` is set. */
  z.object({
    ...base,
    el: z.literal('messages'),
    composer: z.union([z.boolean(), sessionOptionsSchema]).optional(),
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
  z.object({ ...base, el: z.literal('divider') }),
] as const;
type Leaf = z.infer<(typeof leaves)[number]>;
export type StackElement = {
  el: 'stack';
  id?: string;
  class?: string;
  bind?: string;
  dir?: 'row' | 'col';
  gap?: 's' | 'm' | 'l';
  align?: 'start' | 'center' | 'end' | 'stretch' | 'between';
  wrap?: boolean;
  children: ElementNode[];
};
export type ElementNode = Leaf | StackElement;
export type ElementName = ElementNode['el'];
const children = (): z.ZodType<ElementNode[]> => z.array(elementSchema).max(elementLimits.nodes);
const stack = z.object({
  ...base,
  el: z.literal('stack'),
  dir: z.enum(['row', 'col']).optional(),
  gap: z.enum(['s', 'm', 'l']).optional(),
  align: z.enum(['start', 'center', 'end', 'stretch', 'between']).optional(),
  wrap: z.boolean().optional(),
  get children() {
    return children();
  },
});
/** One node; parse whole trees with `elementTreeSchema`, which also checks the limits. */
export const elementSchema: z.ZodType<ElementNode> = z.discriminatedUnion('el', [
  ...leaves,
  stack,
]) as never;
/** Events each element sends; elements not listed send none. */
export const elementEvents = {
  table: ['select'],
  list: ['select'],
  checklist: ['set'],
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
    if (node.el === 'stack') for (const c of node.children) go(c, depth + 1);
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
