import { z } from 'zod';
import { actionIdSchema, matchesAction } from './actions';
import { elementIdSchema } from './elements';
import { answersSchema, validateAnswers } from './forms';
import {
  fileSchema,
  itemPayloadSchemas,
  type ItemKind,
  type ItemRecord,
  type CardState,
} from './cards';

/**
 * What a person did in a card, sealed as the payload of an `event` item (or an `answer` or
 * `decline` item, which end an open request). `el` names the element it came from.
 */
export const cardEventSchema = z.discriminatedUnion('type', [
  /** A button. */
  z.object({
    type: z.literal('action'),
    el: elementIdSchema.optional(),
    action: actionIdSchema,
    /** The card this request type follows, from "Follow Up". */
    follows: z.string().uuid().optional(),
  }),
  /** An input's new value; a checkable list sends `{row, checked}`. */
  z.object({ type: z.literal('set'), el: elementIdSchema, value: z.unknown() }),
  /** Form values, with the action that sent them; `files` carries uploaded files' keys. */
  z.object({
    type: z.literal('submit'),
    el: elementIdSchema.optional(),
    value: answersSchema,
    action: actionIdSchema.optional(),
    files: z.array(fileSchema).max(30).optional(),
    /** Secret fields answered: their values went to the owner alone (`collectSecrets`). */
    secrets: z.array(z.string().max(64)).max(30).optional(),
    /** The `round` of the request it answers. */
    request: z.string().max(64).optional(),
    /** The card this request type follows, from "Follow Up". */
    follows: z.string().uuid().optional(),
  }),
  /** Declines a request, with an optional note. */
  z.object({
    type: z.literal('decline'),
    el: elementIdSchema.optional(),
    value: z.string().max(1000).optional(),
    /** The `round` of the request it declines. */
    request: z.string().max(64).optional(),
  }),
  /** A list or table row. */
  z.object({ type: z.literal('select'), el: elementIdSchema, value: z.string().max(64) }),
  /** A composer's message. */
  z.object({
    type: z.literal('message'),
    el: elementIdSchema.optional(),
    value: z.string().max(50_000),
    files: z.array(fileSchema).max(10).optional(),
  }),
]);
export type CardEvent = z.infer<typeof cardEventSchema>;
export type CardEventType = CardEvent['type'];
/** The item kind an event is appended as: a request's submit and decline end it. */
export const eventItemKind = (event: CardEvent, request: boolean): ItemKind =>
  request && event.type === 'submit'
    ? 'answer'
    : request && event.type === 'decline'
      ? 'decline'
      : 'event';

/** Why a connection is woken for a card. */
export const wakeReasons = ['event', 'answer', 'message', 'mention'] as const;
export type CardWakeReason = (typeof wakeReasons)[number];
/** `GET /wakes`: cards with items this connection (or one of its agents, `sub`) has not acked. */
export interface Wake {
  card: string;
  sub?: string;
  firstSeq: number;
  lastSeq: number;
  reason: CardWakeReason;
  leasedUntil?: string;
}
/** `POST /wakes/:card/lease`: holds the card's pending items for `seconds` (default 60). */
export const wakeLeaseSchema = z
  .object({
    sub: z
      .string()
      .regex(/^[\w.-]{1,64}$/)
      .optional(),
    seconds: z.number().int().min(10).max(600).optional(),
  })
  .strict();
/** The lease and the items it covers; `lease` is null when nothing is pending. */
export interface WakeLease {
  lease: string | null;
  until?: string;
  items: ItemRecord[];
}
/** `POST /wakes/:card/ack`: the items up to `seq` were handled. */
export const wakeAckSchema = z
  .object({ lease: z.string().min(1).max(200), seq: z.number().int().nonnegative() })
  .strict();
/** `PUT /connections/me/hook`: one signed webhook per connection; `url: null` removes it. */
export const hookSchema = z
  .object({
    url: z
      .string()
      .url()
      .max(2048)
      .regex(/^https:\/\//)
      .nullable(),
  })
  .strict();
/** The body of a signed `card.event` webhook: a wake; lease the card to read its items. */
export interface CardEventDelivery extends Wake {
  id: string;
  type: 'card.event';
}

/** Frames on the live socket (`GET /stream`). */
export type StreamFrame =
  /** Cards changed up to `rev`: read `GET /cards?after`. */
  | { type: 'rev'; rev: number }
  | { type: 'item'; card: string; seq: number; kind: ItemKind; sender: string; deleted?: true }
  /** A live frame: `sealed` holds a data patch (`kind: patch`) or presence. */
  | {
      type: 'live';
      card: string;
      from: string;
      kind: 'patch' | 'presence';
      rev?: number;
      sealed: import('./e2ee').SealedEnvelope;
    }
  /** These cards were read on another device. */
  | { type: 'read'; ids: string[] }
  /** The person's board changed. */
  | { type: 'board'; revision: number }
  | { type: 'typing'; card: string; from: string }
  | { type: 'stop'; card: string; from: string }
  /** A person asks the agent (`sub`) of a connection to stop its current work. */
  | { type: 'halt'; card: string; from: string; sub?: string };
export type StreamFrameType = StreamFrame['type'];
const frameTypes: StreamFrameType[] = [
  'rev',
  'item',
  'live',
  'read',
  'board',
  'typing',
  'stop',
  'halt',
];
/** A frame from socket text, or null when it is not one this client understands. */
export function parseFrame(text: string): StreamFrame | null {
  try {
    const frame = JSON.parse(text) as StreamFrame | null;
    return frame && frameTypes.includes(frame.type) ? frame : null;
  } catch {
    return null;
  }
}

type Payloads = typeof itemPayloadSchemas;
/** An opened item's payload: an event for `event`, `answer` and `decline` items. */
export type ItemPayload = CardEvent | z.infer<Payloads[keyof Payloads]>;
/** The payload schema of an item kind. */
export function itemSchema(kind: ItemKind): z.ZodType<ItemPayload> {
  if (kind === 'answer')
    return cardEventSchema.refine((e) => e.type === 'submit', 'An answer submits.');
  if (kind === 'decline')
    return cardEventSchema.refine((e) => e.type === 'decline', 'Not a decline.');
  if (kind === 'event') return cardEventSchema;
  return itemPayloadSchemas[kind];
}
/** Whether a submit answers a request: a declared action's values, or valid form values. */
export function answerFits(state: CardState | undefined, event: CardEvent): boolean {
  if (event.type !== 'submit' || !state) return false;
  if (event.action) return matchesAction(state.actions, event.action, event.value);
  const fields = state.fields || [];
  if (state.actions?.length && !fields.length) return false;
  return !Object.keys(validateAnswers(fields, event.value, event.secrets)).length;
}
/** An item as a client sees it: the payload opened and checked, or flagged when it could not be. */
export type ItemView = Omit<ItemRecord, 'sealed'> & {
  payload?: ItemPayload;
  e2ee?: boolean;
  locked?: boolean;
  unverified?: boolean;
  /** An answer or decline to an earlier round of the request: authentic, but not this round's. */
  earlier?: boolean;
};
