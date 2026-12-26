import { z } from 'zod';
import { actionSchema } from './actions';
import { recipientSchema, sealedEnvelopeSchema } from './e2ee';
import { elementTreeSchema, listRowSchema, tableColumnsSchema, textTones } from './elements';
import { fieldsSchema, validateAnswers, type Field } from './forms';
import { reviewBlockSchema, reviewImageTypes, type ReviewBlock } from './review';
import { requestTypeSchema } from './session';
import type { CardRoute, Claim } from './team';

/** A card is the only thing on the board; its kind picks the template. A message that asks is a request. */
export const cardKinds = ['message', 'chat', 'agent', 'list', 'stat', 'custom'] as const;
export type CardKind = (typeof cardKinds)[number];
/** `open` cards need the person; a request leaves `open` once answered, declined, closed or expired. */
export const cardStatuses = ['open', 'answered', 'declined', 'closed', 'expired'] as const;
export type CardStatus = (typeof cardStatuses)[number];
export const cardLimits = {
  /** Plaintext JSON of a card's state. */
  stateBytes: 131_072,
  /** Plaintext JSON of an item. */
  itemBytes: 65_536,
  /** Plaintext JSON of a live frame. */
  liveBytes: 4096,
  /** Live frames per second per card. */
  liveRate: 10,
  tags: 4,
  /** Cards per page of `GET /cards`. */
  page: 100,
};
/** Card errors: a state write against an old revision, an answer to a closed request, a stale board. */
export const cardErrors = {
  stale: 'CARD_STALE',
  closed: 'CARD_CLOSED',
  boardStale: 'BOARD_STALE',
  /** A team chat write sealed to an old head, recipient set or policy: refresh and reseal. */
  chatStale: 'CHAT_STALE',
} as const;

/** Grids are 2 to 16 cells each way. */
export const gridLimits = { min: 2, max: 16 };
/** A size in grid cells. */
export const sizeSchema = z
  .object({
    w: z.number().int().min(1).max(gridLimits.max),
    h: z.number().int().min(1).max(gridLimits.max),
  })
  .strict();
export type Size = z.infer<typeof sizeSchema>;
export const requestTemplates = ['actions', 'choice', 'media', 'form'] as const;
export type RequestTemplate = (typeof requestTemplates)[number];
/** What sizes a card: a request's template, else its kind. */
export type SizeClass = CardKind | RequestTemplate;
const wh = (w: number, h: number): Size => ({ w, h });
/** The smallest size per kind and request template; custom cards may declare their own `min`. */
export const MIN_SIZE: Record<SizeClass, Size> = {
  agent: wh(1, 1),
  chat: wh(1, 1),
  stat: wh(1, 1),
  message: wh(2, 1),
  list: wh(2, 2),
  custom: wh(1, 1),
  actions: wh(2, 1),
  choice: wh(2, 2),
  media: wh(2, 2),
  form: wh(2, 2),
};
/** The size when neither the person nor the agent set one (see `defaultSize` for exceptions). */
export const DEFAULT_SIZE: Record<SizeClass, Size> = {
  agent: wh(2, 1),
  chat: wh(2, 2),
  stat: wh(2, 2),
  message: wh(4, 2),
  list: wh(4, 2),
  custom: wh(4, 2),
  actions: wh(4, 2),
  choice: wh(4, 2),
  media: wh(4, 4),
  form: wh(4, 2),
};

export const attachmentSchema = z.object({
  id: z.string().uuid(),
  name: z.string().max(200),
  size: z.number().int().nonnegative(),
  type: z.string().max(120),
});
export type Attachment = z.infer<typeof attachmentSchema>;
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
/** The agent a card or message is sent as: its key and the name it had when sent. */
export const messageSenderSchema = z.object({
  key: z.string().regex(/^[\w.-]{1,64}$/),
  name: z
    .string()
    .max(60)
    .refine((name) => !!name.trim(), 'A name is 1 to 60 characters.'),
  /** Tints its monogram, so one connection's agents tell apart at a glance. */
  color: z.enum(agentColors).optional(),
});
export type MessageSender = z.infer<typeof messageSenderSchema>;
const b64u = (n: number) => z.string().regex(new RegExp(`^[A-Za-z0-9_-]{${n}}$`));
/** An attachment with its file key, as sealed content carries it. */
export const fileSchema = attachmentSchema.extend({ key: b64u(43) });
export type CardFile = z.infer<typeof fileSchema>;
export const tagSchema = z.string().regex(/^[\w.-]{1,40}$/);
/** A card's sealed state. Only the owner writes it, as a whole, guarded by its revision. */
export const cardStateSchema = z.object({
  title: z.string().trim().min(1).max(180),
  /** Markdown. */
  body: z.string().max(50_000).optional(),
  /** The agent's size hint; a size the person sets wins. */
  size: sizeSchema.optional(),
  /** The hint on wide boards, where a cell is larger; absent means `size`. */
  wide: sizeSchema.optional(),
  /** Custom cards: the smallest size their face fits. */
  min: sizeSchema.optional(),
  /** Template data; built-in kinds use the shapes in `cardDataSchemas`. */
  data: z.record(z.string(), z.unknown()).default({}),
  /** Custom cards: the face, and optionally the detail (else the face at full width). */
  face: elementTreeSchema.optional(),
  detail: elementTreeSchema.optional(),
  /** Images, tables and code shown with a request; the first shows on its face. */
  media: z.array(reviewBlockSchema).max(10).optional(),
  fields: fieldsSchema.optional(),
  actions: z.array(actionSchema).min(1).max(8).optional(),
  requiresReview: z.boolean().optional(),
  files: z.array(fileSchema).max(10).optional(),
  /** Agent tags; regions filter on them. */
  tags: z.array(tagSchema).max(cardLimits.tags).optional(),
  /** The agent of the owning connection that sent it, with its name then. */
  as: messageSenderSchema.optional(),
  /** A request's round, new each time it opens; its answers and declines name it as `request`. */
  round: z.string().max(64).optional(),
});
export type CardState = z.infer<typeof cardStateSchema>;
export type CardStateInput = z.input<typeof cardStateSchema>;

const loose = <T extends z.ZodRawShape>(shape: T) => z.looseObject(shape);
/** A chat's agent settings when its `data` leaves them out. */
export const chatDefaults = { context: 20, loop: 6 } as const;
export const agentStatuses = ['idle', 'working', 'busy', 'blocked', 'error', 'offline'] as const;
/** `data` of the built-in kinds; templates bind to these keys. Extra keys are kept. */
export const cardDataSchemas: Partial<Record<CardKind, z.ZodType>> = {
  agent: loose({
    name: z.string().max(80).optional(),
    status: z.enum(agentStatuses).optional(),
    task: z.string().max(300).optional(),
    about: z.string().max(2000).optional(),
    /**
     * Request types the person can start from the agent's detail: `label` a Title Case action
     * ("Check Status"), `description` one line on what happens.
     */
    types: z.array(requestTypeSchema).max(20).optional(),
    /** People can chat with it and add it to chats; set with the card's `chat` (default false). */
    chat: z.boolean().optional(),
  }),
  /**
   * `context`: the recent messages an agent reads before it replies. `loop`: agent messages in a
   * row, since a person last wrote, after which agents stop replying.
   */
  chat: loose({
    context: z.number().int().min(1).max(200).optional(),
    loop: z.number().int().min(1).max(50).optional(),
  }),
  /** Rows; `check` makes them checkable, `columns` a table (rows then carry `cells`). */
  list: loose({
    rows: z.array(listRowSchema).max(500).default([]),
    check: z.boolean().optional(),
    columns: tableColumnsSchema.optional(),
  }),
  /** A value with a meter (0 to 1, null while indeterminate) or a comparison line. */
  stat: loose({
    value: z.union([z.number().finite(), z.string().max(40)]).optional(),
    label: z.string().max(120).optional(),
    unit: z.string().max(20).optional(),
    meter: z.number().min(0).max(1).nullable().optional(),
    compare: z.string().max(80).optional(),
    tone: z.enum(textTones).optional(),
    spark: z.array(z.number().finite()).max(200).optional(),
    status: z.enum(['running', 'completed', 'failed', 'cancelled']).optional(),
  }),
};
/** A message with fields or actions asks the person: it is a request. */
export const isRequest = (s: Pick<CardState, 'fields' | 'actions'>) =>
  !!(s.fields?.length || s.actions?.length);
/** The state schema for one kind: its data shape plus the rules that tie fields to files. */
export function cardStateSchemaFor(kind: CardKind) {
  return cardStateSchema.superRefine((s, ctx) => {
    const issue = (message: string) => ctx.addIssue({ code: 'custom', message });
    const data = cardDataSchemas[kind]?.safeParse(s.data);
    if (data && !data.success) issue(`Invalid ${kind} data: ${data.error.issues[0]?.message}`);
    if (kind === 'custom' && !s.face) issue('Custom cards need a face.');
    if (kind !== 'custom' && (s.min || s.face || s.detail))
      issue('Only custom cards declare min, face and detail.');
    if (s.min && s.size && (s.size.w < s.min.w || s.size.h < s.min.h))
      issue('The size must be at least min.');
    if ((s.fields || s.actions || s.requiresReview) && kind !== 'message')
      issue('Only messages carry fields and actions.');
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
/** Parses a state for a kind, or throws with the first problem. */
export function parseCardState(kind: CardKind, state: unknown): CardState {
  const parsed = cardStateSchemaFor(kind).safeParse(state);
  if (!parsed.success) throw new Error(z.prettifyError(parsed.error));
  return parsed.data;
}

const choiceTypes = ['select', 'multiselect', 'boolean'];
const options = (f: Field) => (f.type === 'boolean' ? 2 : (f.options?.length ?? 0));
/** One single, multiple or boolean choice with at most 6 options. */
const oneChoice = (fields: Field[]) =>
  fields.length === 1 && choiceTypes.includes(fields[0]!.type) && options(fields[0]!) <= 6;
/** An image, a table of at most 4 rows, or at most 6 lines of code. */
const smallMedia = (b: ReviewBlock) =>
  b.type === 'image' || (b.type === 'table' ? b.rows.length <= 4 : b.text.split('\n').length <= 6);
type Asks = Pick<CardState, 'fields' | 'actions' | 'media' | 'requiresReview'>;
/** The request template that renders a request's state. */
export function requestTemplate(s: Asks): RequestTemplate {
  const fields = s.fields || [];
  const actions = s.actions?.length || 0;
  if (s.requiresReview || s.media?.some((b) => b.requiresReview)) return 'form';
  if (s.media?.length)
    return s.media.length === 1 &&
      smallMedia(s.media[0]!) &&
      actions <= 3 &&
      (!fields.length || oneChoice(fields))
      ? 'media'
      : 'form';
  if (!fields.length && actions >= 1 && actions <= 3) return 'actions';
  if (!actions && oneChoice(fields)) return 'choice';
  return 'form';
}
type Sized = Partial<Asks & Pick<CardState, 'data' | 'size' | 'min'>>;
/** A request's template, else the card's kind. */
export const sizeClass = (kind: CardKind, s: Sized = {}): SizeClass =>
  kind === 'message' && isRequest(s) ? requestTemplate(s) : kind;
/** The smallest size a card takes. */
export const minSize = (kind: CardKind, s: Sized = {}): Size =>
  (kind === 'custom' && s.min) || MIN_SIZE[sizeClass(kind, s)];
/** The kind's default: choices with 4 to 6 options are 4×3, a stat with only a value 2×1. */
export function defaultSize(kind: CardKind, s: Sized = {}): Size {
  const c = sizeClass(kind, s);
  if (c === 'choice' && options(s.fields![0]!) > 3) return wh(4, 3);
  const d = s.data || {};
  if (c === 'stat' && d.meter === undefined && !d.compare && !d.spark) return wh(2, 1);
  return DEFAULT_SIZE[c];
}
/** At least `min`, then at most `bounds` (the region's width and the grid's rows), which win. */
export const clampSize = (size: Size, min: Size, bounds: Size): Size => ({
  w: Math.max(1, Math.min(Math.max(size.w, min.w), bounds.w)),
  h: Math.max(1, Math.min(Math.max(size.h, min.h), bounds.h)),
});
/** The size a card shows at: the person's, else the agent's hint, else the default, clamped. */
export const cardSize = (kind: CardKind, s: Sized, bounds: Size, person?: Size): Size =>
  clampSize(person ?? s.size ?? defaultSize(kind, s), minSize(kind, s), bounds);

/**
 * Items: an append-only, sealed stream per card. `answer` and `decline` end an open request; they
 * are separate kinds so the server can set the status without opening the payload.
 */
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
/** Item kinds only the card's owner sends. */
export const ownerItemKinds: ItemKind[] = ['log', 'row'];
export const logLineSchema = z.string().max(4096);
/** Sealed payloads of the kinds that are not events (see `cardEventSchema`). */
export const itemPayloadSchemas = {
  message: z.object({
    text: z.string().max(50_000),
    files: z.array(fileSchema).max(10).optional(),
    as: messageSenderSchema.optional(),
    /** A line that stands for a long message; readers show the message under it. */
    summary: z.string().max(500).optional(),
    /** A person's note that wakes no agent; readers honour it only on a person's message. */
    quiet: z.literal(true).optional(),
    /** The card this message is about, from "Chat About This". */
    about: z.object({ card: z.string().uuid(), title: z.string().max(200) }).optional(),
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
  /** A list row; table rows carry `cells`. */
  row: z.object({ row: listRowSchema }),
};

// Wire shapes. The server stores sealed parts opaquely and sees only these fields.
const uuid = z.string().uuid();
const iso = z.string().datetime();
/** An agent of a connection (`sub`), as in `messageSenderSchema.key`. */
const agentKey = z.string().regex(/^[\w.-]{1,64}$/);
/** `a:<connection>` for a connection, `h:<account or member>` for a person. */
export const principalSchema = z.string().regex(/^[ah]:[\w.@-]{1,200}$/);
const sealedWithin = (bytes: number, recipients = 16) =>
  sealedEnvelopeSchema.extend({
    to: z.array(recipientSchema).min(1).max(recipients),
    // Base64url of the plaintext plus the AEAD tag, with room for the payload version.
    ct: sealedEnvelopeSchema.shape.ct.max(Math.ceil(((bytes + 64) * 4) / 3)),
  });
// Team chats seal to up to 128 keys; the server holds other contexts to their own caps.
export const cardEnvelopeSchema = sealedWithin(cardLimits.stateBytes, 128);
export const itemEnvelopeSchema = sealedWithin(cardLimits.itemBytes, 128);
export const liveEnvelopeSchema = sealedWithin(cardLimits.liveBytes, 128);
/** A served item: a team chat item carries up to 3 shared-history wraps past the seal cap. */
export const servedItemEnvelopeSchema = sealedWithin(cardLimits.itemBytes, 128 + 3);
/** A team chat's membership version (`ChatHead` in the e2ee module), signed by the owner or a leaver. */
export const signedChatHeadSchema = z
  .object({
    head: z
      .object({
        room: uuid,
        version: z.number().int().min(1).max(100),
        prev: z.union([z.literal(''), b64u(43)]),
        owners: z.array(principalSchema).length(1),
        members: z.array(principalSchema).min(1).max(64),
        team: z.string().min(1).max(200),
      })
      .strict(),
    by: principalSchema,
    from: b64u(22),
    sig: b64u(86),
  })
  .strict();
export type SignedChatHeadInput = z.infer<typeof signedChatHeadSchema>;
const fileIds = z.array(uuid).max(30).default([]);
/**
 * `POST /cards`: creates a card, or replaces the state of the caller's card with the same `key`
 * (its ID is derived from the key, so a repeat is idempotent). Sealed as `ctx.t = "card"`.
 * Returns the owner's `CardRecord`.
 */
export const cardCreateSchema = z
  .object({
    id: uuid,
    /** Keyed digest of the caller's card key. */
    key: b64u(43).optional(),
    kind: z.enum(cardKinds),
    status: z.literal('open').optional(),
    deadline: iso.optional(),
    /** Push on create; the default for messages. */
    notify: z.boolean().optional(),
    parent: uuid.optional(),
    /** The creating connection's agent; people's items on the card wake it. */
    sub: agentKey.optional(),
    /** Extra members beyond the person and the owner, for group chats. */
    members: z.array(principalSchema).max(64).optional(),
    /** Agent cards: people may chat with it and add its connection to chats. */
    chat: z.literal(true).optional(),
    /** Team workspaces: the team, bound as `ctx.team`. */
    team: z.string().min(1).max(200).optional(),
    /** A secret offer: its value goes to a claiming device through the secret delivery routes. */
    secret: z.literal(true).optional(),
    /** Uploaded files the sealed state references. */
    files: fileIds,
    sealed: cardEnvelopeSchema,
    /** Team chats: head v1, signed by the creator, listing it and `members`. */
    head: signedChatHeadSchema.optional(),
  })
  .strict();
export type CardCreate = z.input<typeof cardCreateSchema>;
/**
 * `PUT /cards/:id/state`: a full replace. `rev` is the state revision the writer read; an older
 * one fails with 409 `CARD_STALE`. `itemsSeq` is the last item the new state folds in.
 */
export const stateWriteSchema = z
  .object({
    sealed: cardEnvelopeSchema,
    rev: z.number().int().nonnegative(),
    itemsSeq: z.number().int().nonnegative().optional(),
    files: fileIds,
  })
  .strict();
export type StateWrite = z.input<typeof stateWriteSchema>;
/** What a card write returns: the card's change revision and its state revision. */
export interface CardWriteResult {
  id: string;
  rev: number;
  stateRev: number;
}
/**
 * `POST /cards/:id/items` (with `Idempotency-Key`). Sealed as `ctx.t = "item"`. An `answer` may
 * carry `secrets` sealed to the owner only, which it collects once.
 */
export const itemAppendSchema = z
  .object({
    id: uuid,
    kind: z.enum(itemKinds),
    sealed: itemEnvelopeSchema,
    /** The agent of the sending connection. */
    sub: agentKey.optional(),
    replyTo: z.number().int().positive().optional(),
    mentions: z.array(principalSchema).max(64).optional(),
    /** A person's message that wakes no agent and that connections never read. */
    quiet: z.literal(true).optional(),
    files: fileIds,
    secrets: z.record(z.string().max(64), sealedEnvelopeSchema).optional(),
    secretFiles: z.array(uuid).max(30).optional(),
  })
  .strict()
  .refine(
    (i) => i.kind === 'answer' || (!i.secrets && !i.secretFiles),
    'Only answers carry secrets.',
  )
  .refine((i) => !i.quiet || i.kind === 'message', 'Only messages are quiet.');
export type ItemAppend = z.input<typeof itemAppendSchema>;
/** `POST /cards/:id/live`: never stored. `patch` and `presence` are sealed as `ctx.t = "live"`. */
export const liveFrameSchema = z
  .object({
    kind: z.enum(['patch', 'presence', 'typing', 'stop', 'halt']),
    /** The state revision a patch applies on; patches on an older one are dropped. */
    rev: z.number().int().nonnegative().optional(),
    sealed: liveEnvelopeSchema.optional(),
    /** `halt`: the connection to stop, and its agent when it has several. */
    to: principalSchema.optional(),
    sub: agentKey.optional(),
  })
  .strict()
  .refine(
    (f) => (f.kind === 'patch' || f.kind === 'presence') === !!f.sealed,
    'Patch and presence frames are sealed; the others are not.',
  )
  .refine((f) => (f.kind === 'halt') === !!f.to, 'Halt names the connection to stop.');
export type LiveFrame = z.input<typeof liveFrameSchema>;
/** `PATCH /cards/:id`: the person's own flags; `archived` hides a card from the board. */
export const cardFlagsSchema = z
  .object({ archived: z.boolean(), muted: z.boolean(), pinned: z.boolean() })
  .partial()
  .strict();
/**
 * `POST /cards/:id/members`: the owner adds or removes a chat's members. Team chats send the next
 * signed `head`, whose members replace the list, and the `state` resealed under it; 409
 * `CHAT_STALE` when the head moved meanwhile.
 */
export const chatMembersSchema = z
  .object({
    add: z.array(principalSchema).min(1).max(64),
    remove: z.array(principalSchema).min(1).max(64),
    head: signedChatHeadSchema,
    state: cardEnvelopeSchema,
  })
  .partial()
  .strict()
  .refine((v) => v.add || v.remove || v.head, 'Add or remove a member.')
  .refine((v) => !v.head === !v.state, 'A head comes with the resealed state.');
/** `DELETE /cards/:id/members/me`: team chats send the leaver's signed self-removal head. */
export const chatLeaveSchema = z.object({ head: signedChatHeadSchema }).strict();
/**
 * `POST /cards/:id/history`: a person member shares items they were sealed directly (after their
 * own `joined`) up to `member`'s `joined`, each re-wrapped to that member's key.
 */
export const chatHistorySchema = z
  .object({
    member: principalSchema,
    grants: z
      .array(z.object({ seq: z.number().int().positive(), wrap: recipientSchema }).strict())
      .min(1)
      .max(500),
  })
  .strict();
export type ChatHistory = z.infer<typeof chatHistorySchema>;
/** `POST /cards/read`. */
export const readMarksSchema = z.object({ ids: z.array(uuid).min(1).max(500) }).strict();

/** `GET /cards`, `GET /cards/:id`: metadata in the clear, state sealed, the caller's flags. */
export interface CardRecord {
  id: string;
  /** Present on the owner's view only. */
  key?: string;
  kind: CardKind;
  owner: string;
  members: string[];
  status?: CardStatus;
  deadline?: string;
  notify: boolean;
  parent?: string;
  /** The owner's agent that people's items wake. */
  sub?: string;
  /** An agent card that takes chat. */
  chat?: true;
  team?: string;
  /** A team request someone is on: a hint, never proof of who answers. */
  claim?: Claim;
  /** A team request's routing, while people are being asked. */
  route?: CardRoute;
  /** Team chats: every signed head, oldest first. */
  chain?: SignedChatHeadInput[];
  /** Team chats: the caller's join; earlier items are served only when shared. */
  joined?: number;
  secret?: boolean;
  secretDelivery?: 'offered' | 'claimed' | 'ready' | 'received';
  state: z.infer<typeof cardEnvelopeSchema> | null;
  stateRev: number;
  /** The last item the state folds in. */
  itemsSeq: number;
  lastSeq: number;
  /** Bumped by notifying writes; the card is unread while `alert > read`. */
  alert: number;
  read: number;
  archived: boolean;
  muted: boolean;
  pinnedAt?: string;
  /** A chat's agents the people set off the default (`all`): who wakes on what. */
  notifies?: Record<string, AgentNotify>;
  /** The change feed position (`GET /cards?after=rev`). */
  rev: number;
  createdAt: string;
  lastAt: string;
  expiresAt?: string;
}
/** When an agent in a chat wakes: on every message, on tags, on tags and replies to it, or never. */
export const agentNotifies = ['all', 'tagged', 'replies', 'never'] as const;
export type AgentNotify = (typeof agentNotifies)[number];
/** `PUT /cards/:id/notify`: a person in the chat sets one agent's mode. */
export const agentNotifySchema = z
  .object({ agent: principalSchema, mode: z.enum(agentNotifies) })
  .strict();
export interface CardTombstone {
  id: string;
  rev: number;
  deleted: true;
}
/** `GET /cards/:id/items?after=seq|before=seq`. */
export interface ItemRecord {
  card: string;
  seq: number;
  id: string;
  kind: ItemKind;
  sender: string;
  sub?: string;
  at: string;
  /** Absent once the sender deleted the item. */
  sealed?: z.infer<typeof servedItemEnvelopeSchema>;
  /** The sender deleted it: the server dropped its content and files. */
  deleted?: true;
  /** A person's message that woke no agent. */
  quiet?: true;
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
/** A card as a client sees it: state opened and checked, or flagged when it could not be. */
export type CardView = Omit<CardRecord, 'state'> & {
  state?: CardState;
  e2ee?: boolean;
  /** This client holds no key for the state. */
  locked?: boolean;
  /** A signature, context or shape check failed; the state is withheld. */
  unverified?: boolean;
};
