import { z } from 'zod';
import { actionSchema, type RequestAction } from './actions';
import { fieldsSchema, optionSchema, type Field } from './forms';
import { jsonSchemaFields } from './json-schema';
import { questionFields, questionsSchema } from './questions';
import { reviewBlockSchema } from './review';
import {
  attachmentSchema,
  messageSenderSchema,
  parseCardState,
  sizeSchema,
  tagSchema,
  type CardState,
} from './cards';

/** A chat room ID: 1 to 64 base64url characters. */
export const roomIdSchema = z.string().regex(/^[A-Za-z0-9_-]{1,64}$/);
const common = {
  title: z.string().trim().min(1).max(180),
  /** Markdown. */
  body: z.string().max(50_000).optional(),
  /** Uploaded files; keyed clients add each file's key. */
  files: z
    .array(attachmentSchema.extend({ key: z.string().optional() }))
    .max(10)
    .optional(),
  /** Images (attached files), tables or code. */
  media: z.union([reviewBlockSchema, z.array(reviewBlockSchema).max(10)]).optional(),
  tags: z.array(tagSchema).max(4).optional(),
  /** A size hint in cells, such as `{w: 4, h: 2}`. */
  size: sizeSchema.optional(),
  as: messageSenderSchema.optional(),
  /** Push it; on by default. */
  notify: z.boolean().optional(),
  /** Team workspaces: the team (ID or slug); the connection's default when omitted. */
  team: z.string().min(1).max(200).optional(),
};
/** `send`: a message card. `secret` offers a secret delivered through the secret routes. */
export const sendInputSchema = z.object({ ...common, secret: z.literal(true).optional() }).strict();
export type MessageInput = z.input<typeof sendInputSchema>;
/**
 * `ask`: a message card that asks (a request). Use one of `fields`, `questions`, `schema` or `choices` (with
 * `multiple`), and/or `actions`: labels, or `{id, label, values}` that answer the form.
 * `deadline` is an ISO time or seconds from now.
 */
export const askInputSchema = z
  .object({
    ...common,
    actions: z
      .array(z.union([z.string().trim().min(1).max(80), actionSchema]))
      .min(1)
      .max(8)
      .optional(),
    choices: z
      .array(z.union([z.string().min(1).max(100), optionSchema]))
      .min(1)
      .max(50)
      .optional(),
    multiple: z.boolean().optional(),
    fields: fieldsSchema.optional(),
    questions: questionsSchema.optional(),
    schema: z.record(z.string(), z.unknown()).optional(),
    requiresReview: z.boolean().optional(),
    deadline: z
      .union([
        z.string().datetime(),
        z
          .number()
          .positive()
          .max(7 * 86400),
      ])
      .optional(),
  })
  .strict();
export type AskInput = z.input<typeof askInputSchema>;
/** What `send` and `ask` create: the card's clear metadata and its state. */
export interface CardDraft {
  kind: 'message';
  state: CardState;
  status?: 'open';
  deadline?: string;
  notify?: boolean;
  team?: string;
  secret?: true;
}
const parse = <T extends z.ZodType>(schema: T, input: unknown): z.output<T> => {
  const parsed = schema.safeParse(input);
  if (!parsed.success) throw new Error(z.prettifyError(parsed.error));
  return parsed.data;
};
const base = (i: z.output<typeof sendInputSchema> | z.output<typeof askInputSchema>) => ({
  title: i.title,
  ...(i.body !== undefined && { body: i.body }),
  ...(i.files && { files: i.files }),
  ...(i.media && { media: Array.isArray(i.media) ? i.media : [i.media] }),
  ...(i.tags && { tags: i.tags }),
  ...(i.size && { size: i.size }),
  ...(i.as && { as: i.as }),
});
export function messageDraft(input: MessageInput): CardDraft {
  const i = parse(sendInputSchema, input);
  return {
    kind: 'message',
    state: parseCardState('message', base(i)),
    ...(i.notify !== undefined && { notify: i.notify }),
    ...(i.team && { team: i.team }),
    ...(i.secret && { secret: true }),
  };
}
/** An action ID from a label: lowercase words joined by dashes, unique among `taken`. */
export function actionId(label: string, taken: Set<string>): string {
  let id = label
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, '-')
    .replace(/^-+|-+$/g, '')
    .slice(0, 56);
  if (!/^[a-z]/.test(id)) id = 'a-' + id;
  id = id.replace(/-+$/, '');
  let out = id;
  for (let n = 2; taken.has(out); n++) out = `${id}-${n}`;
  taken.add(out);
  return out;
}
export function requestDraft(input: AskInput, now = Date.now()): CardDraft {
  const i = parse(askInputSchema, input);
  const sources = [i.fields, i.questions, i.schema, i.choices].filter(Boolean).length;
  if (sources > 1) throw new Error('Use one of fields, questions, schema or choices.');
  let fields: Field[] = i.fields || [];
  if (i.questions) fields = questionFields(i.questions);
  if (i.schema) fields = jsonSchemaFields(i.schema);
  if (i.choices)
    fields = [
      {
        id: 'choice',
        label: [...i.title].length > 120 ? [...i.title].slice(0, 119).join('') + '…' : i.title,
        type: i.multiple ? 'multiselect' : 'select',
        required: true,
        options: i.choices.map((c) => (typeof c === 'string' ? { value: c, label: c } : c)),
      },
    ];
  else if (i.multiple !== undefined) throw new Error('multiple applies to choices.');
  const taken = new Set(i.actions?.flatMap((a) => (typeof a === 'string' ? [] : [a.id])));
  const actions: RequestAction[] | undefined = i.actions?.map((a) =>
    typeof a === 'string' ? { id: actionId(a, taken), label: a, values: {} } : a,
  );
  const state = parseCardState('message', {
    ...base(i),
    ...(fields.length && { fields }),
    ...(actions && { actions }),
    ...(i.requiresReview && { requiresReview: true }),
  });
  const deadline =
    typeof i.deadline === 'number' ? new Date(now + i.deadline * 1000).toISOString() : i.deadline;
  return {
    kind: 'message',
    state,
    status: 'open',
    ...(deadline && { deadline }),
    ...(i.notify !== undefined && { notify: i.notify }),
    ...(i.team && { team: i.team }),
  };
}
