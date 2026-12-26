import { z } from 'zod';
import { sealedEnvelopeSchema } from './e2ee';
import { cardKinds, gridLimits, tagSchema } from './cards';

/**
 * The person's board: one sealed document (`ctx.t = "board"`) with a layout per form factor.
 * Regions are invisible rectangles that fill with the cards their filter matches; `sizes` holds
 * the sizes the person set. A missing layout is derived once from the other.
 */
export const formFactors = ['phone', 'wide'] as const;
export type FormFactor = (typeof formFactors)[number];
export const boardLimits = {
  /** Plaintext JSON; it seals into one envelope. */
  bytes: 131_072,
  regions: 40,
  /** Phone pages, side by side. */
  pages: 5,
  sizes: 2000,
  /** Wide layouts start at this width in CSS px. */
  wideFrom: 700,
  /** The editor refuses grids whose cells would be smaller. */
  minCellPx: 56,
};
export const defaultGrids: Record<FormFactor, { cols: number; rows: number }> = {
  phone: { cols: 4, rows: 8 },
  wide: { cols: 8, rows: 6 },
};
const span = z.number().int().min(gridLimits.min).max(gridLimits.max);
const cells = z.number().int().min(1).max(gridLimits.max);
/** A rectangle in cells; `y` may pass the visible rows, since the board scrolls. */
export const rectSchema = z
  .object({
    x: z
      .number()
      .int()
      .min(0)
      .max(gridLimits.max - 1),
    y: z.number().int().min(0).max(1000),
    w: cells,
    h: cells,
  })
  .strict();
export type Rect = z.infer<typeof rectSchema>;
/** Which cards a region shows. Fields combine with AND, list values with OR. */
export const regionFilterSchema = z
  .object({
    /** Needs the person: status `open`. */
    open: z.literal(true),
    kind: z.array(z.enum(cardKinds)).min(1).max(cardKinds.length),
    /** A connection ID, or `connection/agent`. */
    from: z.array(z.string().min(1).max(120)).min(1).max(50),
    tag: z.array(tagSchema).min(1).max(20),
    unread: z.literal(true),
    /** Only team chats the person observes, not a member of; without it, only their own cards. */
    observer: z.literal(true),
    /** Team workspace IDs; a personal account's ID is the user ID. */
    workspace: z.array(z.string().min(1).max(120)).min(1).max(20),
    /** Chosen cards, in this order. */
    ids: z.array(z.string().uuid()).min(1).max(500),
    /** One pinned card. */
    card: z.string().uuid(),
    /** The cards no other region shows; exactly one region per layout. */
    rest: z.literal(true),
  })
  .partial()
  .strict();
export type RegionFilter = z.infer<typeof regionFilterSchema>;
/**
 * `deadline` sorts open deadlines first, then recent; `needs` puts cards that need the person
 * first, then oldest first, so updates never move a card; `manual` follows `ids`.
 */
export const regionSorts = ['needs', 'deadline', 'recent', 'name', 'manual'] as const;
export type RegionSort = (typeof regionSorts)[number];
/** `grow`: the height follows the content (`rect.h` is ignored). `fixed`: scrolls inside its rect. */
export const regionFits = ['grow', 'fixed'] as const;
export const regionSchema = z
  .object({
    id: z.string().regex(/^[\w-]{1,40}$/),
    /** The screen reader label and edit mode title; never shown on the board. */
    name: z.string().max(60).optional(),
    filter: regionFilterSchema,
    sort: z.enum(regionSorts).default('recent'),
    fit: z.enum(regionFits).default('grow'),
    rect: rectSchema,
    /** Phone layouts: the page it sits on, a swipe to the side each; `rect.y` counts per page. */
    page: z.number().int().min(1).max(boardLimits.pages).optional(),
  })
  .strict();
export type Region = z.infer<typeof regionSchema>;
export type RegionInput = z.input<typeof regionSchema>;
/** A size the person set, as `[w, h]` in cells. */
export const sizePairSchema = z.tuple([cells, cells]);
export const boardLayoutSchema = z
  .object({
    cols: span,
    rows: span,
    regions: z.array(regionSchema).max(boardLimits.regions),
    /** Sizes the person set, by card ID. */
    sizes: z.record(z.string().uuid(), sizePairSchema).default({}),
  })
  .strict()
  .superRefine((l, ctx) => {
    const issue = (message: string) => ctx.addIssue({ code: 'custom', message });
    if (new Set(l.regions.map((r) => r.id)).size !== l.regions.length)
      issue('Region IDs must be unique.');
    if (l.regions.filter((r) => r.filter.rest).length !== 1)
      issue('A layout has exactly one rest region.');
    if (l.regions.some((r) => r.rect.x + r.rect.w > l.cols)) issue('Regions must fit the columns.');
    if (Object.values(l.sizes).some(([w]) => w > l.cols)) issue('Sizes must fit the columns.');
    if (Object.keys(l.sizes).length > boardLimits.sizes) issue('Too many sizes.');
  });
export type BoardLayout = z.infer<typeof boardLayoutSchema>;
export type BoardLayoutInput = z.input<typeof boardLayoutSchema>;
/** Low-saturation tints a person may give an agent's cards; none is the neutral default. */
export const agentColors = [
  'red',
  'orange',
  'amber',
  'green',
  'teal',
  'blue',
  'violet',
  'pink',
] as const;
export type AgentColor = (typeof agentColors)[number];
export const boardSchema = z
  .object({
    v: z.literal(1),
    /** 2 once the one-time sort migration ran; set on the synced board so no device repeats it. */
    layoutV: z.literal(2).optional(),
    phone: boardLayoutSchema.optional(),
    wide: boardLayoutSchema.optional(),
    /** Tints by card owner (`a:<connection>`); absent means neutral. */
    colors: z.record(z.string().max(80), z.enum(agentColors)).optional(),
  })
  .strict();
export type Board = z.infer<typeof boardSchema>;
export type BoardInput = z.input<typeof boardSchema>;

const region = (
  id: string,
  name: string,
  filter: RegionFilter,
  sort: RegionSort,
  rect: Rect,
  fit: Region['fit'] = 'grow',
): Region => ({ id, name, filter, sort, fit, rect });
const layout = (f: FormFactor, rest: Rect, open: Rect): BoardLayout => ({
  ...defaultGrids[f],
  regions: [
    region(
      'agents',
      'Agents',
      { kind: ['agent'] },
      'manual',
      { x: 0, y: 0, w: defaultGrids[f].cols, h: 1 },
      'fixed',
    ),
    region('open', 'Needs you', { open: true }, 'recent', open),
    region('rest', 'Everything else', { rest: true }, 'recent', rest),
  ],
  sizes: {},
});
/** A new person's board: agents in a row, then what needs them, then the rest, newest first. */
export const defaultBoard = (): Board => ({
  v: 1,
  layoutV: 2,
  phone: layout('phone', { x: 0, y: 2, w: 4, h: 1 }, { x: 0, y: 1, w: 4, h: 1 }),
  wide: layout('wide', { x: 4, y: 1, w: 4, h: 1 }, { x: 0, y: 1, w: 4, h: 1 }),
});

/** `GET /board`; `sealed` is null until the person first saves one. */
export interface BoardRecord {
  sealed: z.infer<typeof sealedEnvelopeSchema> | null;
  revision: number;
}
/** `PUT /board`: `revision` is the one read; an older one fails with 409 `BOARD_STALE`. */
export const boardWriteSchema = z
  .object({ sealed: sealedEnvelopeSchema, revision: z.number().int().nonnegative() })
  .strict();
export type BoardWrite = z.input<typeof boardWriteSchema>;
