import { z } from 'zod';
import { actionIdSchema, matchesAction } from './actions';
import { elementIdSchema } from './elements';
import { answersSchema, validateAnswers } from './forms';
import {
  fileSchema,
  itemPayloadSchemas,
  type ItemKind,
  type ItemRecord,
  type PanelState,
} from './panels';

/**
 * What a person did in a panel, sealed as the payload of an `event` item (or an `answer` or
 * `decline` item, which end an open request). `el` names the element it came from.
 */
export const panelEventSchema = z.discriminatedUnion('type', [
  /** A button. */
  z.object({ type: z.literal('action'), el: elementIdSchema.optional(), action: actionIdSchema }),
  /** An input's new value; a checklist sends `{item, checked}`. */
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
  }),
  /** Declines a request, with an optional note. */
  z.object({
    type: z.literal('decline'),
    el: elementIdSchema.optional(),
    value: z.string().max(1000).optional(),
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
export type PanelEvent = z.infer<typeof panelEventSchema>;
export type PanelEventType = PanelEvent['type'];
/** The item kind an event is appended as: a request's submit and decline end it. */
export const eventItemKind = (event: PanelEvent, request: boolean): ItemKind =>
  request && event.type === 'submit'
    ? 'answer'
    : request && event.type === 'decline'
      ? 'decline'
      : 'event';

/** Why a connection is woken for a panel. */
export const wakeReasons = ['event', 'answer', 'message', 'mention'] as const;
export type PanelWakeReason = (typeof wakeReasons)[number];
/** `GET /wakes`: panels with items this connection (or one of its agents, `sub`) has not acked. */
export interface Wake {
  panel: string;
  sub?: string;
  firstSeq: number;
  lastSeq: number;
  reason: PanelWakeReason;
  leasedUntil?: string;
}
/** `POST /wakes/:panel/lease`: holds the panel's pending items for `seconds` (default 60). */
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
/** `POST /wakes/:panel/ack`: the items up to `seq` were handled. */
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
/** The body of a signed `panel.event` webhook: a wake; lease the panel to read its items. */
export interface PanelEventDelivery extends Wake {
  id: string;
  type: 'panel.event';
}

/** Frames on the live socket (`GET /stream`). */
export type StreamFrame =
  /** Panels changed up to `rev`: read `GET /panels?after`. */
  | { type: 'rev'; rev: number }
  | { type: 'item'; panel: string; seq: number; kind: ItemKind; sender: string }
  /** A live frame: `sealed` holds a data patch (`kind: patch`) or presence. */
  | {
      type: 'live';
      panel: string;
      from: string;
      kind: 'patch' | 'presence';
      rev?: number;
      sealed: import('./e2ee').SealedEnvelope;
    }
  /** These panels were read on another device. */
  | { type: 'read'; ids: string[] }
  /** The person's canvas layout changed. */
  | { type: 'layout'; revision: number }
  | { type: 'typing'; panel: string; from: string }
  | { type: 'stop'; panel: string; from: string };
export type StreamFrameType = StreamFrame['type'];
const frameTypes: StreamFrameType[] = ['rev', 'item', 'live', 'read', 'layout', 'typing', 'stop'];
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
export type ItemPayload = PanelEvent | z.infer<Payloads[keyof Payloads]>;
/** The payload schema of an item kind. */
export function itemSchema(kind: ItemKind): z.ZodType<ItemPayload> {
  if (kind === 'answer')
    return panelEventSchema.refine((e) => e.type === 'submit', 'An answer submits.');
  if (kind === 'decline')
    return panelEventSchema.refine((e) => e.type === 'decline', 'Not a decline.');
  if (kind === 'event') return panelEventSchema;
  return itemPayloadSchemas[kind];
}
/** Whether a submit answers a request: a declared action's values, or valid form values. */
export function answerFits(state: PanelState | undefined, event: PanelEvent): boolean {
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
};
