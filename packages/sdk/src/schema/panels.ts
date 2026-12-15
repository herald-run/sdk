import { z } from 'zod';
import { actionSchema } from './actions';
import { sealedEnvelopeSchema } from './e2ee';
import {
  checkItemSchema,
  elementTreeSchema,
  listRowSchema,
  tableColumnsSchema,
  tableRowsSchema,
} from './elements';
import { fieldsSchema, validateAnswers } from './forms';
import { reviewBlockSchema, reviewImageTypes } from './review';
import { requestTypeSchema } from './session';

/** A panel is one item on the canvas: its type picks the template that renders it. */
export const panelTypes = [
  'message',
  'request',
  'chat',
  'agent',
  'list',
  'checklist',
  'table',
  'metric',
  'progress',
  'launcher',
  'custom',
] as const;
export type PanelType = (typeof panelTypes)[number];
/** `open` panels need the person; a request leaves `open` once answered, declined, closed or expired. */
export const panelStatuses = ['open', 'answered', 'declined', 'closed', 'expired'] as const;
export type PanelStatus = (typeof panelStatuses)[number];
export const panelLimits = {
  /** Plaintext JSON of a panel's state. */
  stateBytes: 131_072,
  /** Plaintext JSON of an item. */
  itemBytes: 65_536,
  /** Plaintext JSON of a live frame. */
  liveBytes: 4096,
  /** Live frames per second per panel. */
  liveRate: 10,
  cssBytes: 16_384,
  tags: 4,
  /** Panels per page of `GET /panels`. */
  page: 100,
};
/** Panel errors: a state write against an old revision, or an answer to a closed request. */
export const panelErrors = {
  stale: 'PANEL_STALE',
  closed: 'PANEL_CLOSED',
  layoutStale: 'LAYOUT_STALE',
} as const;

/** Sizes are in units: one unit is a default grid cell, about 88 px on any device. */
export const sizeSchema = z
  .object({ w: z.number().int().min(1).max(12), h: z.number().int().min(1).max(12) })
  .strict();
export type Size = z.infer<typeof sizeSchema>;
export type SizeRange = { min: Size; default: Size; max: Size };
export const sizeHints = ['s', 'm', 'l', 'wide'] as const;
export type SizeHint = (typeof sizeHints)[number];
const range = (min: string, def: string, max: string): SizeRange => {
  const size = (s: string) => ({ w: Number(s.split('x')[0]), h: Number(s.split('x')[1]) });
  return { min: size(min), default: size(def), max: size(max) };
};
/** Allowed sizes per type; requests depend on their template, custom panels declare theirs. */
export const panelSizes: Record<Exclude<PanelType, 'request'>, SizeRange> = {
  message: range('2x1', '4x2', '8x5'),
  chat: range('2x1', '4x1', '8x6'),
  agent: range('1x1', '1x1', '4x2'),
  list: range('2x2', '4x2', '8x6'),
  checklist: range('2x2', '4x2', '8x6'),
  table: range('4x2', '4x3', '12x6'),
  metric: range('2x1', '2x1', '4x2'),
  progress: range('2x1', '4x1', '8x2'),
  launcher: range('2x1', '4x1', '8x3'),
  custom: range('1x1', '4x2', '12x12'),
};
export const requestTemplates = ['actions', 'choice', 'media', 'form'] as const;
export type RequestTemplate = (typeof requestTemplates)[number];
export const requestSizes: Record<RequestTemplate, SizeRange> = {
  actions: range('3x2', '4x2', '8x3'),
  choice: range('3x2', '4x3', '8x5'),
  media: range('3x3', '4x4', '8x6'),
  form: range('3x2', '4x2', '8x3'),
};

export const attachmentSchema = z.object({
  id: z.string().uuid(),
  name: z.string().max(200),
  size: z.number().int().nonnegative(),
  type: z.string().max(120),
});
export type Attachment = z.infer<typeof attachmentSchema>;
/** The agent a panel or message is sent as: its key and the name it had when sent. */
export const messageSenderSchema = z.object({
  key: z.string().regex(/^[\w.-]{1,64}$/),
  name: z
    .string()
    .max(60)
    .refine((name) => !!name.trim(), 'A name is 1 to 60 characters.'),
});
export type MessageSender = z.infer<typeof messageSenderSchema>;
const b64u = (n: number) => z.string().regex(new RegExp(`^[A-Za-z0-9_-]{${n}}$`));
/** An attachment with its file key, as sealed content carries it. */
export const fileSchema = attachmentSchema.extend({ key: b64u(43) });
export type PanelFile = z.infer<typeof fileSchema>;
export const tagSchema = z.string().regex(/^[\w.-]{1,40}$/);
/** A panel's sealed state. Only the owner writes it, as a whole, guarded by its revision. */
export const panelStateSchema = z.object({
  title: z.string().trim().min(1).max(180),
  /** Markdown. */
  body: z.string().max(50_000).optional(),
  /** The agent's size hint; a size the person sets wins. */
  size: z.enum(sizeHints).optional(),
  /** Custom panels: the allowed sizes, within 1×1 to 12×12. */
  sizes: z.object({ min: sizeSchema, default: sizeSchema, max: sizeSchema }).strict().optional(),
  /** Template data; built-in types use the shapes in `panelDataSchemas`. */
  data: z.record(z.string(), z.unknown()).default({}),
  compact: elementTreeSchema.optional(),
  detail: elementTreeSchema.optional(),
  css: z.string().max(panelLimits.cssBytes).optional(),
  /** Images, tables and code shown with a request; the first shows in its compact view. */
  media: z.array(reviewBlockSchema).max(10).optional(),
  fields: fieldsSchema.optional(),
  actions: z.array(actionSchema).min(1).max(8).optional(),
  requiresReview: z.boolean().optional(),
  files: z.array(fileSchema).max(10).optional(),
  /** Agent tags; areas filter on them. */
  tags: z.array(tagSchema).max(panelLimits.tags).optional(),
  /** The agent of the owning connection that sent it, with its name then. */
  as: messageSenderSchema.optional(),
});
export type PanelState = z.infer<typeof panelStateSchema>;
export type PanelStateInput = z.input<typeof panelStateSchema>;

const loose = <T extends z.ZodRawShape>(shape: T) => z.looseObject(shape);
/** `data` of the built-in types; templates bind to these keys. Extra keys are kept. */
export const panelDataSchemas: Partial<Record<PanelType, z.ZodType>> = {
  agent: loose({
    name: z.string().max(80).optional(),
    status: z.enum(['idle', 'working', 'busy', 'blocked', 'error', 'offline']).optional(),
    task: z.string().max(300).optional(),
    about: z.string().max(2000).optional(),
    section: z.string().max(60).optional(),
  }),
  list: loose({ rows: z.array(listRowSchema).max(500).default([]) }),
  checklist: loose({ items: z.array(checkItemSchema).max(200).default([]) }),
  table: loose({ columns: tableColumnsSchema.default([]), rows: tableRowsSchema.default([]) }),
  metric: loose({
    value: z.union([z.number().finite(), z.string().max(40)]),
    label: z.string().max(120).optional(),
    delta: z.string().max(20).optional(),
    tone: z.enum(['neutral', 'success', 'warning', 'danger']).optional(),
    spark: z.array(z.number().finite()).max(200).optional(),
  }),
  progress: loose({
    value: z.number().min(0).max(1).nullable().default(null),
    status: z.enum(['running', 'completed', 'failed', 'cancelled']).default('running'),
    label: z.string().max(120).optional(),
  }),
  launcher: loose({
    runner: z.string().max(80).optional(),
    types: z.array(requestTypeSchema).min(1).max(20),
  }),
};
const only = (types: PanelType[], type: PanelType) => types.includes(type);
/** The state schema for one type: its data shape plus the rules that tie fields to files. */
export function panelStateSchemaFor(type: PanelType) {
  return panelStateSchema.superRefine((s, ctx) => {
    const issue = (message: string) => ctx.addIssue({ code: 'custom', message });
    const data = panelDataSchemas[type]?.safeParse(s.data);
    if (data && !data.success) issue(`Invalid ${type} data: ${data.error.issues[0]?.message}`);
    if (type === 'custom' && !s.compact) issue('Custom panels need a compact tree.');
    if (s.sizes && type !== 'custom') issue('Only custom panels declare sizes.');
    if ((s.fields || s.actions || s.requiresReview) && !only(['request'], type))
      issue('Only requests carry fields and actions.');
    const files = s.files || [];
    for (const block of s.media || []) {
      if (block.type === 'json') {
        try {
          JSON.parse(block.text);
        } catch {
          issue('JSON blocks must contain valid JSON.');
        }
      }
      if (block.type === 'image') {
        const file = files.find((f) => f.id === block.attachmentId);
        if (!file || !reviewImageTypes.some((t) => t === file.type))
          issue('Image blocks require an attached PNG, JPEG, GIF or WebP file.');
      }
    }
    for (const field of s.fields || [])
      if (
        field.type === 'annotations' &&
        files.find((f) => f.id === field.attachmentId)?.type !== 'application/pdf'
      )
        issue('Annotations fields require an attached PDF.');
    if (s.actions) {
      if (new Set(s.actions.map((a) => a.id)).size !== s.actions.length)
        issue('Action IDs must be unique.');
      const fields = s.fields || [];
      for (const action of s.actions)
        if (
          fields.some((f) => f.type === 'secret' || f.type === 'file') ||
          Object.keys(validateAnswers(fields, action.values)).length
        )
          issue('Actions must completely answer a form without secrets or files.');
    }
  });
}
/** Parses a state for a type, or throws with the first problem. */
export function parsePanelState(type: PanelType, state: unknown): PanelState {
  const parsed = panelStateSchemaFor(type).safeParse(state);
  if (!parsed.success) throw new Error(z.prettifyError(parsed.error));
  return parsed.data;
}

const choiceTypes = ['select', 'multiselect', 'boolean'];
/** The request template that renders a request's state. */
export function requestTemplate(
  s: Pick<PanelState, 'fields' | 'actions' | 'media' | 'requiresReview'>,
): RequestTemplate {
  const fields = s.fields || [];
  const actions = s.actions?.length || 0;
  const choice = (f: NonNullable<PanelState['fields']>[number]) =>
    choiceTypes.includes(f.type) && (f.type === 'boolean' || (f.options?.length || 0) <= 5);
  const review = s.requiresReview || s.media?.some((b) => b.requiresReview);
  if (review) return 'form';
  if (
    s.media?.length &&
    actions <= 3 &&
    (!fields.length || (fields.length === 1 && choice(fields[0]!)))
  )
    return 'media';
  if (!fields.length && actions >= 1 && actions <= 3) return 'actions';
  if (
    fields.length &&
    fields.every((f) => choiceTypes.includes(f.type)) &&
    (fields.length > 1 || choice(fields[0]!))
  )
    return 'choice';
  return 'form';
}
/** The sizes a panel may take. */
export function sizeRange(type: PanelType, s: Partial<PanelState> = {}): SizeRange {
  if (type === 'request') return requestSizes[requestTemplate(s)];
  if (type === 'custom' && s.sizes) return s.sizes;
  return panelSizes[type];
}
/** The size for a hint: `s` the minimum, `m` the default, `l` the maximum, `wide` the widest default. */
export function hintedSize(r: SizeRange, hint?: SizeHint): Size {
  if (hint === 's') return r.min;
  if (hint === 'l') return r.max;
  if (hint === 'wide') return { w: r.max.w, h: r.default.h };
  return r.default;
}

/** Items: an append-only, sealed stream per panel. `answer` and `decline` end an open request. */
export const itemKinds = [
  'message',
  'log',
  'event',
  'answer',
  'decline',
  'edit',
  'reaction',
  'pin',
  'row',
] as const;
export type ItemKind = (typeof itemKinds)[number];
/** Item kinds only the person sends. */
export const personItemKinds: ItemKind[] = ['event', 'answer', 'decline'];
/** Item kinds only the panel's owner sends. */
export const ownerItemKinds: ItemKind[] = ['log', 'row'];
export const logLineSchema = z.string().max(4096);
/** Sealed payloads of the kinds that are not events (see `panelEventSchema`). */
export const itemPayloadSchemas = {
  message: z.object({
    text: z.string().max(50_000),
    files: z.array(fileSchema).max(10).optional(),
    as: messageSenderSchema.optional(),
  }),
  log: z.object({
    lines: z.array(logLineSchema).min(1).max(1000),
    stream: z.enum(['stdout', 'stderr']).optional(),
  }),
  edit: z.object({ item: z.string().uuid(), text: z.string().max(50_000) }),
  reaction: z.object({
    item: z.string().uuid(),
    emoji: z.string().min(1).max(32),
    remove: z.boolean().optional(),
  }),
  pin: z.object({ item: z.string().uuid(), remove: z.boolean().optional() }),
  /** A list row, or a table row's cells. */
  row: z.object({ row: z.union([listRowSchema, tableRowsSchema.element]) }),
};

// Wire shapes. The server stores sealed parts opaquely and sees only these fields.
const uuid = z.string().uuid();
const iso = z.string().datetime();
/** `a:<connection>` for a connection, `h:<account or member>` for a person. */
export const principalSchema = z.string().regex(/^[ah]:[\w.@-]{1,200}$/);
const sealedWithin = (bytes: number, recipients = 16) =>
  sealedEnvelopeSchema.extend({
    to: sealedEnvelopeSchema.shape.to.max(recipients),
    // Base64url of the plaintext plus the AEAD tag, with room for the payload version.
    ct: sealedEnvelopeSchema.shape.ct.max(Math.ceil(((bytes + 64) * 4) / 3)),
  });
export const panelEnvelopeSchema = sealedWithin(panelLimits.stateBytes);
export const itemEnvelopeSchema = sealedWithin(panelLimits.itemBytes, 64);
export const liveEnvelopeSchema = sealedWithin(panelLimits.liveBytes, 64);
const fileIds = z.array(uuid).max(30).default([]);
/**
 * `POST /panels`: creates a panel, or replaces the state of the caller's panel with the same `key`
 * (its ID is derived from the key, so a repeat is idempotent). Sealed as `ctx.t = "panel"`.
 * Returns the owner's `PanelRecord`.
 */
export const panelCreateSchema = z
  .object({
    id: uuid,
    /** Keyed digest of the caller's panel key. */
    key: b64u(43).optional(),
    type: z.enum(panelTypes),
    status: z.literal('open').optional(),
    deadline: iso.optional(),
    /** Push on create; the default for `message` and `request`. */
    notify: z.boolean().optional(),
    parent: uuid.optional(),
    /** Extra members beyond the person and the owner, for group chats. */
    members: z.array(principalSchema).max(64).optional(),
    /** Team workspaces: the team, bound as `ctx.team`. */
    team: z.string().min(1).max(200).optional(),
    /** A secret offer: its value goes to a claiming device through the secret delivery routes. */
    secret: z.literal(true).optional(),
    /** Uploaded files the sealed state references. */
    files: fileIds,
    sealed: panelEnvelopeSchema,
  })
  .strict();
export type PanelCreate = z.input<typeof panelCreateSchema>;
/**
 * `PUT /panels/:id/state`: a full replace. `rev` is the state revision the writer read; an older
 * one fails with 409 `PANEL_STALE`. `itemsSeq` is the last item the new state folds in.
 */
export const stateWriteSchema = z
  .object({
    sealed: panelEnvelopeSchema,
    rev: z.number().int().nonnegative(),
    itemsSeq: z.number().int().nonnegative().optional(),
    files: fileIds,
  })
  .strict();
export type StateWrite = z.input<typeof stateWriteSchema>;
/** What a panel write returns: the panel's change revision and its state revision. */
export interface PanelWriteResult {
  id: string;
  rev: number;
  stateRev: number;
}
/**
 * `POST /panels/:id/items` (with `Idempotency-Key`). Sealed as `ctx.t = "item"`. An `answer` may
 * carry `secrets` sealed to the owner only, which it collects once.
 */
export const itemAppendSchema = z
  .object({
    id: uuid,
    kind: z.enum(itemKinds),
    sealed: itemEnvelopeSchema,
    /** The agent of the sending connection. */
    sub: z
      .string()
      .regex(/^[\w.-]{1,64}$/)
      .optional(),
    replyTo: z.number().int().positive().optional(),
    mentions: z.array(principalSchema).max(64).optional(),
    files: fileIds,
    secrets: z.record(z.string().max(64), sealedEnvelopeSchema).optional(),
    secretFiles: z.array(uuid).max(30).optional(),
  })
  .strict()
  .refine(
    (i) => i.kind === 'answer' || (!i.secrets && !i.secretFiles),
    'Only answers carry secrets.',
  );
export type ItemAppend = z.input<typeof itemAppendSchema>;
/** `POST /panels/:id/live`: never stored. `patch` and `presence` are sealed as `ctx.t = "live"`. */
export const liveFrameSchema = z
  .object({
    kind: z.enum(['patch', 'presence', 'typing', 'stop']),
    /** The state revision a patch applies on; patches on an older one are dropped. */
    rev: z.number().int().nonnegative().optional(),
    sealed: liveEnvelopeSchema.optional(),
  })
  .strict()
  .refine(
    (f) => (f.kind === 'patch' || f.kind === 'presence') === !!f.sealed,
    'Patch and presence frames are sealed; typing and stop are not.',
  );
export type LiveFrame = z.input<typeof liveFrameSchema>;
/** `PATCH /panels/:id`: the person's own flags. */
export const panelFlagsSchema = z
  .object({ archived: z.boolean(), muted: z.boolean(), pinned: z.boolean() })
  .partial()
  .strict();
/** `POST /panels/read`. */
export const readMarksSchema = z.object({ ids: z.array(uuid).min(1).max(500) }).strict();

/** `GET /panels`, `GET /panels/:id`: metadata in the clear, state sealed, the caller's flags. */
export interface PanelRecord {
  id: string;
  /** Present on the owner's view only. */
  key?: string;
  type: PanelType;
  owner: string;
  members: string[];
  status?: PanelStatus;
  deadline?: string;
  notify: boolean;
  parent?: string;
  team?: string;
  secret?: boolean;
  secretDelivery?: 'offered' | 'claimed' | 'ready' | 'received';
  state: z.infer<typeof panelEnvelopeSchema> | null;
  stateRev: number;
  /** The last item the state folds in. */
  itemsSeq: number;
  lastSeq: number;
  /** Bumped by notifying writes; the panel is unread while `alert > read`. */
  alert: number;
  read: number;
  archived: boolean;
  muted: boolean;
  pinnedAt?: string;
  /** The change feed position (`GET /panels?after=rev`). */
  rev: number;
  createdAt: string;
  lastAt: string;
  expiresAt?: string;
}
export interface PanelTombstone {
  id: string;
  rev: number;
  deleted: true;
}
/** `GET /panels/:id/items?after=seq|before=seq`. */
export interface ItemRecord {
  panel: string;
  seq: number;
  id: string;
  kind: ItemKind;
  sender: string;
  sub?: string;
  at: string;
  sealed: z.infer<typeof itemEnvelopeSchema>;
  replyTo?: number;
  mentions?: string[];
}
export interface ItemPage {
  items: ItemRecord[];
  /** Pass as `after` (or `before` when paging back) for more. */
  next?: number;
}

/**
 * JSON merge patch (RFC 7396): `null` removes a key, objects merge, anything else replaces. A key
 * set to `null` and a missing key read the same.
 */
export function mergePatch(target: unknown, patch: unknown): unknown {
  if (!patch || typeof patch !== 'object' || Array.isArray(patch)) return patch;
  const out: Record<string, unknown> =
    target && typeof target === 'object' && !Array.isArray(target) ? { ...target } : {};
  for (const [key, value] of Object.entries(patch)) {
    if (value === null) delete out[key];
    else out[key] = mergePatch(out[key], value);
  }
  return out;
}
/** The merge patch that turns `from` into `to`. */
export function diffPatch(from: unknown, to: unknown): unknown {
  const object = (v: unknown): v is Record<string, unknown> =>
    !!v && typeof v === 'object' && !Array.isArray(v);
  if (!object(from) || !object(to)) return to;
  const patch: Record<string, unknown> = {};
  for (const key of Object.keys(from)) if (!(key in to)) patch[key] = null;
  for (const [key, value] of Object.entries(to)) {
    if (JSON.stringify(from[key]) === JSON.stringify(value)) continue;
    patch[key] = diffPatch(from[key], value);
  }
  return patch;
}
/** A panel as a client sees it: state opened and checked, or flagged when it could not be. */
export type PanelView = Omit<PanelRecord, 'state'> & {
  state?: PanelState;
  e2ee?: boolean;
  /** This client holds no key for the state. */
  locked?: boolean;
  /** A signature, context or shape check failed; the state is withheld. */
  unverified?: boolean;
};
