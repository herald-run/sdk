import { createWriteStream } from 'node:fs';
import { stat, unlink } from 'node:fs/promises';
import { Readable } from 'node:stream';
import { pipeline } from 'node:stream/promises';
import { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import { z } from 'zod';
import {
  duration,
  HeraldError,
  version,
  type AskRequest,
  type Card,
  type CardInit,
  type Herald,
  type ItemView,
} from '@herald-run/sdk';
import {
  agentStatuses,
  cardKinds,
  fieldAnswers,
  questionsSchema,
  type Answers,
} from '@herald-run/sdk/schema';
import { uploadPath } from '@herald-run/cli/files';
import {
  fileFailure,
  requestFile,
  requestSecret,
  secretFailure,
  sendSecret,
} from '@herald-run/cli/secrets';

type Result = { content: { type: 'text'; text: string }[]; isError?: boolean };
const json = (value: unknown): Result => ({
  content: [{ type: 'text', text: JSON.stringify(value, null, 2) }],
});
const failure = (text: string): Result => ({ content: [{ type: 'text', text }], isError: true });
const time = z
  .string()
  .regex(/^\d+(\.\d+)?(s|m|h)?$/)
  .describe('Duration such as 90s, 10m or 2h (up to 24h)');
const id = z.string().min(1).max(100);
const files = z.array(z.string()).max(10).describe('Local file paths to attach (each ≤100 MB)');
const as = z
  .string()
  .regex(/^[\w.-]{1,64}$/)
  .optional()
  .describe('Act as this agent key (see agent_register)');
const size = z
  .object({ w: z.number().int().min(1).max(12), h: z.number().int().min(1).max(12) })
  .optional()
  .describe('Grid cells on the board, such as {w: 4, h: 2}');
const target = z
  .string()
  .min(1)
  .max(200)
  .describe('A card ID, or the key of a card this connection owns; an agent card is agent:KEY');
const pendingNote = 'Still pending. Call wait with this id to keep waiting.';

/** An opened item, trimmed to what an agent reads. */
const itemView = (i: ItemView) => ({
  seq: i.seq,
  id: i.id,
  kind: i.kind,
  sender: i.sender,
  ...(i.sub && { sub: i.sub }),
  at: i.at,
  ...(i.locked || i.unverified
    ? { note: 'Unreadable: not encrypted for this connection or failed verification.' }
    : { payload: i.payload }),
});
/** A card, trimmed to what an agent reads. */
const cardView = (c: Card['view']) => ({
  id: c.id,
  ...(c.key && { key: c.key }),
  kind: c.kind,
  status: c.status,
  deadline: c.deadline,
  lastSeq: c.lastSeq,
  state: c.state,
});
/** The request's outcome: its answer, or the status it ended in. */
async function settle(card: Card, seconds: number) {
  try {
    const answer = await card.wait({ timeout: seconds });
    const { actions, fields } = card.state || {};
    return {
      id: card.id,
      status: 'answered',
      ...(answer.action && {
        action: answer.action,
        actionLabel: actions?.find((a) => a.id === answer.action)?.label,
      }),
      values: answer.values,
      answers: fields?.length ? fieldAnswers(fields, answer.values as Answers) : undefined,
    };
  } catch (error) {
    if (error instanceof HeraldError && error.status === 408)
      return { id: card.id, status: 'pending', note: pendingNote };
    if (error instanceof HeraldError && error.status === 410)
      return { id: card.id, status: (await card.refresh()).status ?? 'closed' };
    throw error;
  }
}

/** The Herald tools; `client` resolves credentials per call. */
export function createServer(client: () => Promise<Herald>) {
  const server = new McpServer({ name: 'herald', version });
  const tool = <Shape extends z.ZodRawShape>(
    name: string,
    description: string,
    inputSchema: Shape,
    run: (args: z.infer<z.ZodObject<Shape>>, herald: Herald) => Promise<Result>,
    readOnly = false,
  ) =>
    server.registerTool(
      name,
      { description, inputSchema, annotations: { readOnlyHint: readOnly, openWorldHint: true } },
      // eslint-disable-next-line @typescript-eslint/no-explicit-any -- the SDK's generic callback type.
      (async (args: any) => {
        try {
          return await run(args, await client());
        } catch (error) {
          return failure((error as Error).message);
        }
      }) as never,
    );
  const attach = async (herald: Herald, paths: string[] = []) => {
    const out = [];
    for (const path of paths) out.push(await uploadPath(herald, path));
    return out;
  };
  /** A card by ID, or by the key of one of this connection's cards. */
  const find = async (herald: Herald, ref: string) =>
    herald.getCard(/^[0-9a-f-]{36}$/i.test(ref) ? ref : await herald.cardId(ref));

  tool(
    'send',
    'Send a message card to the human in Herald (their inbox and board on web, macOS and Android). The body is Markdown. Attach local files (reports, logs, images, PDFs) by path. Returns the card ID; does not wait for a reply.',
    {
      title: z.string().min(1).max(180),
      body: z.string().max(50_000).optional().describe('Markdown'),
      files: files.optional(),
      tags: z.array(z.string().min(1).max(40)).max(8).optional(),
      size,
      as,
    },
    async ({ files: paths, ...input }, herald) => {
      const card = await herald.send({ ...input, files: await attach(herald, paths) });
      return json({ id: card.id });
    },
  );

  tool(
    'ask',
    'Ask the human a question in Herald and wait for the answer. Use approval for yes/no, choices for one of a few options (multiple for several), questions for multiple-choice questions (each with an Other answer), fields or schema (JSON Schema) for a form, actions for custom buttons, or nothing for a free-text reply. Returns {status, action, values}, plus answers by question text for questions; status is answered, declined, expired or closed, or "pending" if wait elapsed first (use the wait tool with the id).',
    {
      title: z.string().min(1).max(180),
      body: z.string().max(50_000).optional().describe('Markdown context for the decision'),
      approval: z.boolean().optional().describe('Approve/Reject buttons; answer has approved'),
      choices: z.array(z.string().min(1).max(100)).min(2).max(50).optional(),
      multiple: z.boolean().optional().describe('With choices: allow several'),
      actions: z.array(z.string().min(1).max(80)).max(8).optional().describe('Button labels'),
      fields: z
        .array(z.record(z.string(), z.unknown()))
        .max(30)
        .optional()
        .describe(
          'Herald form fields: {id, label, type: text|textarea|number|select|multiselect|boolean|date, required?, options?}',
        ),
      schema: z
        .record(z.string(), z.unknown())
        .optional()
        .describe('Flat JSON Schema object for the form, instead of fields'),
      questions: questionsSchema
        .optional()
        .describe(
          'Multiple-choice questions: [{question, header?, options: [{label, description?, preview? (Markdown)}], multiSelect?}]',
        ),
      files: files.optional(),
      tags: z.array(z.string().min(1).max(40)).max(8).optional(),
      size,
      as,
      deadline: time.optional().describe('When the request expires for the human (default 1h)'),
      wait: time.optional().describe('How long this call blocks (default 10m)'),
    },
    async (input, herald) => {
      const { approval, wait, files: paths, ...rest } = input;
      const modes = [approval, rest.choices, rest.questions, rest.fields || rest.schema];
      if (modes.filter(Boolean).length > 1)
        return failure('Use one of approval, choices, questions, or fields/schema.');
      const deadline = duration(rest.deadline || '1h');
      const request = {
        ...rest,
        deadline,
        files: await attach(herald, paths),
      } as AskRequest;
      if (approval) request.actions = ['Approve', 'Reject'];
      else if (
        !request.choices &&
        !request.questions &&
        !request.schema &&
        !request.fields &&
        !request.actions
      )
        request.fields = [{ id: 'reply', type: 'textarea', label: 'Your reply', required: true }];
      const card = await herald.askCard(request);
      const result: Record<string, unknown> = await settle(
        card,
        Math.min(duration(wait || '10m'), deadline),
      );
      if (approval && result.status === 'answered')
        result.approved = result.actionLabel === 'Approve';
      return json(result);
    },
  );

  tool(
    'wait',
    'Wait for a pending Herald request to be answered, expire or be withdrawn. Returns its status and answer (with answers by question text for questions); status "pending" means wait elapsed first.',
    { id, wait: time.optional().describe('How long to block (default 10m)') },
    async (input, herald) =>
      json(await settle(await herald.getCard(input.id), duration(input.wait || '10m'))),
    true,
  );

  const content = {
    title: z.string().min(1).max(180).optional(),
    body: z.string().max(50_000).optional().describe('Markdown'),
    size,
    tags: z.array(z.string().min(1).max(40)).max(8).optional(),
    data: z
      .record(z.string(), z.unknown())
      .optional()
      .describe('Free JSON the card shows (a stat has value, a list has rows); a patch on update'),
  };
  tool(
    'card_set',
    "Create or replace this connection's keyed card (a list, stat or custom card on the board, or a message). The key is yours; repeating it replaces the card's state.",
    {
      key: z.string().min(1).max(200),
      kind: z.enum(cardKinds).describe('list, stat, custom, message, chat or agent'),
      ...content,
      as,
    },
    async ({ key, ...init }, herald) => {
      const card = await herald.card(key, init as unknown as CardInit);
      return json({ id: card.id });
    },
  );

  tool(
    'card_update',
    'Update a card of this connection: the given fields replace, data merges as a JSON merge patch (null deletes). Use live to skip storing a frequent change (shown to viewers now, stored with the next stored write).',
    { target, ...content, live: z.boolean().optional().describe('Show only data now') },
    async ({ target: ref, live, ...patch }, herald) => {
      const card = await find(herald, ref);
      if (live) await card.live(patch.data ?? {});
      else {
        await card.update(patch);
        await card.flush();
      }
      return json({ id: card.id });
    },
  );

  tool(
    'card_append',
    'Append to a card: a log line, a list row or a chat message.',
    {
      target,
      log: z.string().max(4000).optional(),
      row: z.record(z.string(), z.unknown()).optional(),
      message: z.string().max(10_000).optional(),
    },
    async ({ target: ref, log, row, message }, herald) => {
      const given = [log, row, message].filter((v) => v !== undefined);
      if (given.length !== 1) return failure('Give exactly one of log, row or message.');
      const card = await find(herald, ref);
      if (log !== undefined) await card.append({ log });
      else if (row) await card.append({ row });
      else await card.append({ message: message! });
      await card.flush();
      return json({ id: card.id });
    },
  );

  tool(
    'card_events',
    "Wait for the person's next events on a card (answers, events, chat messages) and return them. Each call returns what is waiting, or after wait elapses an empty list.",
    { target, wait: time.optional().describe('How long to block (default 1m)') },
    async ({ target: ref, wait }, herald) => {
      const card = await find(herald, ref);
      const signal = AbortSignal.timeout(duration(wait || '1m') * 1000);
      const items: ItemView[] = [];
      try {
        for await (const item of card.events({ signal })) {
          items.push(item);
          break;
        }
      } catch (error) {
        if (!signal.aborted) throw error;
      }
      return json({ id: card.id, items: items.map(itemView) });
    },
    true,
  );

  tool(
    'card_close',
    'Close a card: a pending request is withdrawn, so the human no longer sees it as open. With remove, delete the card instead.',
    { target, remove: z.boolean().optional() },
    async ({ target: ref, remove }, herald) => {
      const card = await find(herald, ref);
      if (remove) await card.remove();
      else await card.close();
      return json({ id: card.id, ...(remove ? { deleted: true } : { status: 'closed' }) });
    },
  );

  tool(
    'cards_list',
    "List this connection's cards, changed after the revision `after` (a page of up to 100).",
    { after: z.number().int().min(0).optional() },
    async ({ after }, herald) =>
      json(
        (await herald.cards({ after })).flatMap((c) => ('deleted' in c ? [] : [c])).map(cardView),
      ),
    true,
  );

  tool(
    'card_get',
    'Get one card with its state, and optionally its items (answers, events, messages, log lines).',
    { target, items: z.boolean().optional() },
    async ({ target: ref, items }, herald) => {
      const card = await find(herald, ref);
      return json({
        ...cardView(card.view),
        ...(items && { items: (await card.items()).map(itemView) }),
      });
    },
    true,
  );

  const chatInit = {
    title: z.string().min(1).max(180).optional().describe('Creates the chat card if it is new'),
    members: z.array(z.string()).max(30).optional().describe('Other members (principals)'),
  };
  tool(
    'chat_send',
    'Send a message in a chat card; with title and a key as target it creates the chat first. Returns the message ID.',
    {
      target,
      text: z.string().min(1).max(10_000),
      as,
      replyTo: z.number().int().optional().describe('Seq of the message it answers'),
      summary: z
        .string()
        .max(500)
        .optional()
        .describe('One line that stands for a long message; people read the text under it'),
      files: files.optional(),
      ...chatInit,
    },
    async (
      { target: ref, text, as: sender, replyTo, summary, files: paths, title, members },
      herald,
    ) => {
      const chat = herald.chat(ref, title ? { title, members } : {});
      const sent = await chat.send({
        text,
        as: sender,
        replyTo,
        summary,
        files: await attach(herald, paths),
      });
      return json(sent);
    },
  );
  tool(
    'chat_read',
    "Read messages of a chat card, oldest first, with edits, reactions and pins applied. Pass after (a seq) to read only newer ones; limit defaults to the chat's context setting.",
    {
      target,
      after: z.number().int().min(0).optional(),
      limit: z.number().int().min(1).max(200).optional(),
    },
    async ({ target: ref, after, limit }, herald) =>
      json(await herald.chat(ref).read({ after, limit })),
    true,
  );
  tool(
    'chat_wait',
    'Wait for the next message from a person in a chat card. Returns the message, or status "pending" if wait elapsed first.',
    { target, wait: time.optional().describe('How long to block (default 10m)') },
    async ({ target: ref, wait }, herald) => {
      try {
        return json(await herald.chat(ref).wait({ timeout: duration(wait || '10m') }));
      } catch (error) {
        if (error instanceof HeraldError && error.status === 408)
          return json({ status: 'pending' });
        throw error;
      }
    },
    true,
  );
  const message = id.describe('Message ID, as chat_read returns it');
  tool(
    'chat_react',
    'React to a message with an emoji (remove: take it back).',
    { target, message, emoji: z.string().min(1).max(32), remove: z.boolean().optional() },
    async ({ target: ref, message: item, emoji, remove }, herald) => {
      await herald.chat(ref).react(item, emoji, remove);
      return json({ message: item, emoji, ...(remove && { removed: true }) });
    },
  );
  tool(
    'chat_edit',
    'Edit a message this connection sent.',
    { target, message, text: z.string().min(1).max(10_000) },
    async ({ target: ref, message: item, text }, herald) => {
      await herald.chat(ref).edit(item, text);
      return json({ message: item });
    },
  );
  tool(
    'chat_pin',
    'Pin a message in a chat card (remove: unpin).',
    { target, message, remove: z.boolean().optional() },
    async ({ target: ref, message: item, remove }, herald) => {
      await herald.chat(ref).pin(item, remove);
      return json({ message: item, ...(remove && { unpinned: true }) });
    },
  );

  const agentKey = z.string().regex(/^[\w.-]{1,64}$/);
  tool(
    'agent_register',
    'Register an agent of this connection for the account owner: an agent card people can see and start requests from, and chat with when `chat` is true. Registering again updates it. Use the key as `as` on other tools.',
    {
      key: agentKey,
      name: z.string().min(1).max(60),
      about: z.string().max(500).optional().describe('What it does'),
      types: z
        .array(z.object({ id: z.string(), label: z.string() }).passthrough())
        .max(10)
        .optional()
        .describe(
          'Request types people can start from its detail: {id, label, description?, ...}; label a Title Case action ("Check Status"), description one line on what happens',
        ),
      chat: z.boolean().optional().describe('People can chat with it and add it to chats'),
    },
    async ({ key, ...profile }, herald) => {
      const agent = await herald.agents.register(key, profile);
      return json({ key, id: agent.card.id });
    },
  );
  tool(
    'presence_set',
    "Show the account owner an agent's status (idle, working, blocked, error or offline) and what it is doing, on its agent card.",
    {
      key: agentKey,
      status: z.enum(agentStatuses),
      task: z.string().max(120).optional().describe('What it is doing now'),
    },
    async ({ key, status, task }, herald) => {
      const agent = await herald.agents.get(key);
      await agent.set(status, task);
      await agent.flush();
      return json({ key, status });
    },
  );

  tool(
    'download_file',
    'Download a Herald attachment to a new local file (the path must not exist yet).',
    {
      id,
      path: z.string().min(1),
      card: id.describe('Card carrying the attachment, which holds its key'),
    },
    async (input, herald) => {
      await herald.getCard(input.card);
      const file = await herald.download(input.id);
      const body = Readable.fromWeb(file.body as import('node:stream/web').ReadableStream);
      try {
        await pipeline(body, createWriteStream(input.path, { flags: 'wx', mode: 0o600 }));
      } catch (error) {
        if ((error as NodeJS.ErrnoException).code !== 'EEXIST')
          await unlink(input.path).catch(() => {});
        throw error;
      }
      return json({
        id: input.id,
        name: file.name,
        path: input.path,
        size: (await stat(input.path)).size,
      });
    },
  );

  tool(
    'request_secret',
    'Ask the human for a secret (API key, token, password) through an end-to-end encrypted Herald form and write the decrypted value to a new file at path (mode 0600). The value is never returned; read the file where it is needed and never print it.',
    {
      path: z.string().min(1).describe('New file to create; must not exist'),
      label: z.string().max(120).optional().describe('Field label, such as "GitHub token"'),
      title: z.string().max(180).optional(),
      wait: time.optional().describe('How long to wait for the human (default 10m)'),
    },
    async (input, herald) => {
      try {
        const timeout = duration(input.wait || '10m');
        const { title, label } = input;
        const settings = { title, label, deadline: timeout, timeout };
        const result = await requestSecret(herald, input.path, settings);
        return json({ ...result, path: input.path });
      } catch {
        // Fixed text only: errors may carry untrusted values.
        return failure(secretFailure);
      }
    },
  );

  tool(
    'request_file',
    'Ask the human for a file (key file, certificate, document) through an end-to-end encrypted Herald form and write it to a new file at path (mode 0600). Only this connection can decrypt it and Herald deletes it 15 minutes after the answer. The content is never returned; never print the file.',
    {
      path: z.string().min(1).describe('New file to create; must not exist'),
      label: z.string().max(120).optional().describe('Field label, such as "Kubeconfig"'),
      title: z.string().max(180).optional(),
      body: z.string().max(50000).optional().describe('Markdown: which file and why'),
      wait: time.optional().describe('How long to wait for the human (default 10m)'),
    },
    async (input, herald) => {
      try {
        const timeout = duration(input.wait || '10m');
        const { title, label, body } = input;
        const settings = { title, label, body, deadline: timeout, timeout };
        const result = await requestFile(herald, input.path, settings);
        return json({ ...result, path: input.path });
      } catch {
        return failure(fileFailure);
      }
    },
  );

  tool(
    'send_secret',
    'Offer the human a secret read from a local file (≤16,000 bytes, UTF-8) through encrypted Herald delivery. Returns only the status, never the value.',
    {
      path: z.string().min(1).describe('File holding the secret'),
      title: z
        .string()
        .max(180)
        .optional()
        .describe('What the secret is, such as "Staging API key"'),
      wait: time.optional().describe('How long to wait for the human to receive it (default 10m)'),
    },
    async (input, herald) => {
      try {
        const timeout = duration(input.wait || '10m');
        const result = await sendSecret(herald, input.path, {
          title: input.title,
          deadline: timeout,
          timeout,
        });
        return json(result);
      } catch {
        return failure(secretFailure);
      }
    },
  );
  return server;
}
