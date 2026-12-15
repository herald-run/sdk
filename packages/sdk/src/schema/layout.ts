import { z } from 'zod';
import { sealedEnvelopeSchema } from './e2ee';
import { panelTypes, sizeSchema, tagSchema, type Size } from './panels';

/**
 * The person's canvas: one grid of cards, sealed to the person (`ctx.t = "canvas"`). Phone
 * (< 600 px) and wide (≥ 600 px) screens keep their own grid size and card positions. Cards the
 * person placed stay put; invisible regions fill themselves from a query; every other card flows
 * into the free cells after them. A canvas has one page unless the person adds more.
 */
export const formFactors = ['phone', 'wide'] as const;
export type FormFactor = (typeof formFactors)[number];
export const layoutLimits = {
  /** Plaintext JSON; it seals into one envelope. */
  bytes: 131_072,
  pages: 20,
  regions: 40,
  cards: 2000,
  grid: { min: 2, max: 24 },
  /** Wide layouts start at this width. */
  wideFrom: 600,
  /** Default cells are about this size; one size unit is one default cell. */
  unitPx: 88,
  minCellPx: 40,
};
export const defaultGrids: Record<FormFactor, { cols: number; rows: number }> = {
  phone: { cols: 4, rows: 8 },
  wide: { cols: 12, rows: 8 },
};
const id = z.string().regex(/^[\w-]{1,40}$/);
const span = z.number().int().min(layoutLimits.grid.min).max(layoutLimits.grid.max);
const cell = z.number().int().min(0).max(1000);
/** A rectangle in cells; `y` may pass the visible rows, since the grid scrolls. */
export const rectSchema = z
  .object({
    x: cell,
    y: cell,
    w: z.number().int().min(1).max(24),
    h: z.number().int().min(1).max(100),
  })
  .strict();
export type Rect = z.infer<typeof rectSchema>;
const perFactor = <T extends z.ZodType>(t: T) => z.object({ phone: t, wide: t }).partial().strict();
/** A card the person placed or resized: a rectangle per form factor, or just a size. */
export const cardPlacementSchema = perFactor(z.union([rectSchema, sizeSchema]));
/** Which panels a region fills with. Fields combine with AND, list values with OR. */
export const regionSourceSchema = z
  .object({
    /** Needs the person: an open request, or any panel with status `open`. */
    open: z.literal(true),
    type: z.array(z.enum(panelTypes)).min(1).max(panelTypes.length),
    /** A connection ID, or `connection/agent`. */
    from: z.array(z.string().min(1).max(120)).min(1).max(50),
    tag: z.array(tagSchema).min(1).max(20),
    workspace: z.array(z.string().min(1).max(200)).min(1).max(20),
    unread: z.literal(true),
  })
  .partial()
  .strict();
export type RegionSource = z.infer<typeof regionSourceSchema>;
/** `pinned` lists pinned panels first, then by recent activity. */
export const regionSorts = ['recent', 'deadline', 'created', 'name', 'pinned'] as const;
/** An invisible rectangle that fills with the panels its query matches; a panel may match several. */
export const regionSchema = z
  .object({
    id,
    at: perFactor(rectSchema),
    source: regionSourceSchema,
    sort: z.enum(regionSorts).default('recent'),
    limit: z.number().int().min(1).max(500).optional(),
  })
  .strict();
export type Region = z.infer<typeof regionSchema>;
export const pageSchema = z
  .object({
    id,
    /** Placed cards by panel ID. */
    cards: z.record(z.string().uuid(), cardPlacementSchema).default({}),
    regions: z.array(regionSchema).max(layoutLimits.regions).default([]),
  })
  .strict()
  .refine((p) => Object.keys(p.cards).length <= layoutLimits.cards, 'Too many placed cards.');
export type Page = z.infer<typeof pageSchema>;
export const canvasLayoutSchema = z
  .object({
    v: z.literal(1),
    grid: perFactor(z.object({ cols: span, rows: span }).strict()).default({}),
    pages: z.array(pageSchema).min(1).max(layoutLimits.pages),
  })
  .strict()
  .superRefine((layout, ctx) => {
    const issue = (message: string) => ctx.addIssue({ code: 'custom', message });
    if (new Set(layout.pages.map((p) => p.id)).size !== layout.pages.length)
      issue('Page IDs must be unique.');
    for (const factor of formFactors) {
      const cols = (layout.grid[factor] ?? defaultGrids[factor]).cols;
      for (const page of layout.pages) {
        const rects = [
          ...Object.values(page.cards).map((c) => c[factor]),
          ...page.regions.map((r) => r.at[factor]),
        ] as (Rect | Size | undefined)[];
        if (rects.some((r) => r && 'x' in r && r.x + r.w > cols))
          issue(`Cards and regions must fit the ${factor} columns.`);
      }
    }
  });
export type CanvasLayout = z.infer<typeof canvasLayoutSchema>;
/** `GET /layout`; `sealed` is null until the person first saves one. */
export interface LayoutRecord {
  sealed: z.infer<typeof sealedEnvelopeSchema> | null;
  revision: number;
}
/** `PUT /layout`: `revision` is the one read; an older one fails with 409 `LAYOUT_STALE`. */
export const layoutWriteSchema = z
  .object({ sealed: sealedEnvelopeSchema, revision: z.number().int().nonnegative() })
  .strict();
