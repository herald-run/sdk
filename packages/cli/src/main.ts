import { createWriteStream } from 'node:fs';
import { readFile, stat, unlink, writeFile } from 'node:fs/promises';
import { Readable } from 'node:stream';
import { pipeline } from 'node:stream/promises';
import { parseArgs } from 'node:util';
import * as e2ee from '@herald-run/sdk/e2ee';
import { Herald, HeraldError, duration, version, type Answer, type Card } from '@herald-run/sdk';
import { configDirectory, defaultUrl, profileName, readProfiles, readSaved } from './config';
import { savedToken } from './config';
import { removeLogin, saveLogin, tokenPath } from './config';
import { composeCard, outputs, UsageError } from './compose';
import * as format from './format';
import { aliases, commands, completion, usage } from './help';
import { agents } from './agents';
import { card as cardCommand, cardOf } from './cards';
import { chat } from './chat';
import { listen } from './listen';
import { encryptionLine, login, userAgent } from './login';
import { collect, fileFailure, isSecret, sendSecret, secretFailure } from './secrets';
import type { Field } from '@herald-run/sdk/schema';

/** The token's verified account safety code. */
async function safetyCode(client: Herald) {
  await client.keys();
  return client.fingerprint!;
}
export type Io = {
  out: (line: string) => void;
  err: (line: string) => void;
  /** Raw stdout bytes (logs, downloads to `-`). */
  write: (chunk: string | Uint8Array) => void;
  env: Record<string, string | undefined>;
  home: string;
  /** Interactive prompt; absent when stdin is not a terminal. */
  ask?: (question: string) => Promise<string>;
  open: (url: string) => boolean;
  /** All of stdin, for `-` paths. */
  stdin?: () => Promise<string>;
  /** Ends `watch` and `listen`; SIGINT otherwise. */
  signal?: AbortSignal;
};
const options = {
  help: { type: 'boolean', short: 'h' },
  version: { type: 'boolean' },
  json: { type: 'boolean' },
  profile: { type: 'string' },
  url: { type: 'string' },
  'pin-file': { type: 'string' },
  input: { type: 'string', short: 'i' },
  out: { type: 'string', short: 'o', multiple: true },
  file: { type: 'string', multiple: true },
  annotate: { type: 'string', multiple: true },
  'body-file': { type: 'string' },
  kind: { type: 'string' },
  field: { type: 'string', multiple: true },
  action: { type: 'string', multiple: true },
  choice: { type: 'string', multiple: true },
  multiple: { type: 'boolean' },
  block: { type: 'string', multiple: true },
  review: { type: 'boolean' },
  'secret-file': { type: 'string' },
  type: { type: 'string', multiple: true },
  title: { type: 'string' },
  body: { type: 'string' },
  deadline: { type: 'string' },
  wait: { type: 'boolean' },
  timeout: { type: 'string' },
  after: { type: 'string' },
  message: { type: 'string' },
  status: { type: 'string' },
  name: { type: 'string' },
  scopes: { type: 'string' },
  'no-browser': { type: 'boolean' },
  'safety-code': { type: 'string' },
  workspace: { type: 'string' },
  team: { type: 'string' },
  exec: { type: 'string' },
  as: { type: 'string' },
  attach: { type: 'string', multiple: true },
  summary: { type: 'string' },
  remove: { type: 'boolean' },
  limit: { type: 'string' },
  tag: { type: 'string', multiple: true },
  size: { type: 'string' },
  data: { type: 'string' },
  log: { type: 'string' },
  row: { type: 'string' },
  sub: { type: 'string' },
  card: { type: 'string' },
  member: { type: 'string', multiple: true },
  'reply-to': { type: 'string' },
  about: { type: 'string' },
  chat: { type: 'boolean' },
  task: { type: 'string' },
} as const;
const globalOptions = ['help', 'version', 'json', 'profile', 'url', 'pin-file'];
/** A team workspace pin file: absent means no pin yet; anything else must be a valid pin. */
async function readPin(path: string) {
  const text = await readFile(path, 'utf8').catch((error: NodeJS.ErrnoException) => {
    if (error.code === 'ENOENT') return undefined;
    throw error;
  });
  return text === undefined ? undefined : e2ee.parseWorkspacePin(text);
}
const integer = (value: string | undefined, name: string) => {
  if (value === undefined) return undefined;
  if (!/^\d{1,15}$/.test(value)) throw new UsageError(`${name} must be a nonnegative integer.`);
  return Number(value);
};

/** Fixed failure text once secrets are involved: errors may carry untrusted values. */
const failureFor = (fields: Field[]) =>
  fields.some((f) => f.type === 'secret')
    ? secretFailure
    : fields.some(isSecret)
      ? fileFailure
      : undefined;
/** Runs one CLI invocation and returns its exit code. */
export async function main(argv: string[], io: Io): Promise<number> {
  // Secret transfers print fixed failures only: errors may carry untrusted values.
  let quiet = argv.some((v) => v === '--secret-file' || v.startsWith('--secret-file='))
    ? secretFailure
    : undefined;
  let values: ReturnType<typeof parse>['values'], positionals: string[];
  const parse = () => parseArgs({ args: argv, allowPositionals: true, options, strict: true });
  try {
    ({ values, positionals } = parse());
  } catch (error) {
    io.err(quiet ?? (error as Error).message + ' Run herald help.');
    return 2;
  }
  if (values.version) {
    io.out(version);
    return 0;
  }
  let command = positionals[0] || 'help';
  command = aliases[command] || command;
  if (values.help || command === 'help') {
    const topic = command === 'help' ? positionals[1] : command;
    const name = topic && (aliases[topic] || topic);
    if (name && !commands[name]) {
      io.err(`Unknown command ${topic}. Run herald help.`);
      return 2;
    }
    io.out(usage(name));
    return 0;
  }
  const spec = commands[command];
  if (!spec) {
    io.err(`Unknown command ${command}. Run herald help.`);
    return 2;
  }
  const allowed = new Set([...globalOptions, ...(spec.options || [])]);
  const extra = Object.keys(values).find((name) => !allowed.has(name));
  if (extra) {
    io.err(quiet ?? `herald ${command} does not take --${extra}. Run herald help ${command}.`);
    return 2;
  }
  // A newer workspace pin being stored; awaited before exiting.
  let saving: Promise<void> | undefined;
  const print = (human: string, json: unknown) => {
    if (values.json) io.out(JSON.stringify(json));
    else if (human) io.out(human);
  };
  try {
    const profile = profileName(values.profile || io.env.HERALD_PROFILE);
    const directory = configDirectory(io.home);
    const stored = profile === 'default' ? undefined : (await readProfiles(directory))[profile];
    const base = (values.url || io.env.HERALD_URL || stored?.url || defaultUrl).replace(/\/$/, '');
    let host: string;
    try {
      // The SDK validates the origin; never echo a malformed credential-bearing URL.
      host = new URL(new Herald({ url: base, apiKey: 'x' }).base).hostname;
    } catch {
      throw new Error(quiet ?? 'Use a valid Herald HTTPS server origin.');
    }
    const savedPath = tokenPath(directory, profile, host);
    const saved = await readSaved(savedPath);
    // Login and logout work from an outdated login; everything else needs a keyed token.
    const keyless = ['login', 'logout'].includes(command);
    const env = io.env.HERALD_API_KEY || io.env.HERALD_TOKEN;
    const token = (keyless ? '' : env || savedToken(saved)) || '';
    // A saved team workspace login keeps its pin current, so a server cannot roll it back.
    const pinned = !keyless && !env && saved.workspace;
    // Env tokens: `--pin-file` is read and kept current; `HERALD_PIN` is read only.
    const pinFile = keyless ? undefined : values['pin-file'];
    const envPin = !keyless && !pinned && io.env.HERALD_PIN;
    const client = new Herald({
      url: base,
      apiKey: token,
      userAgent,
      ...(pinned && {
        workspace: saved.workspace,
        pin: saved.pin,
        onPin: (pin: e2ee.WorkspacePin) => {
          saving = saveLogin(directory, profile, host, base, { ...saved, pin }).catch(() => {});
        },
      }),
      ...(envPin && { pin: e2ee.parseWorkspacePin(envPin) }),
      ...(pinFile && {
        pin: await readPin(pinFile),
        onPin: (pin: e2ee.WorkspacePin) => {
          saving = writeFile(pinFile, JSON.stringify(pin) + '\n').catch(() => {});
        },
      }),
    });
    const arg = (index: number, name: string) => {
      const value = positionals[index];
      if (!value) throw new UsageError(`Usage: herald ${command} ${spec.args || name}`);
      return value;
    };
    if (
      !['card', 'chat', 'agents'].includes(command) &&
      positionals.length > (spec.args?.split(' ').length ?? 0) + 1
    )
      throw new UsageError(`Too many arguments. Usage: herald ${command} ${spec.args || ''}`);
    const readInput = async () => JSON.parse(await readFile(values.input!, 'utf8'));
    const timeout = duration(values.timeout || 3600);
    /** Prints a request's outcome and returns its exit code: 3 expired, 4 declined or withdrawn. */
    const report = (id: string, answer: Answer, stored: Record<string, string> = {}) => {
      const event = answer.item.payload as { secrets?: string[] } | undefined;
      if (values.json)
        io.out(
          JSON.stringify({
            id,
            status: 'answered',
            ...(answer.action && { action: answer.action }),
            values: Object.fromEntries([
              ...Object.entries(answer.values),
              ...Object.entries(stored).map(([f, path]) => [f, { stored: path }]),
            ]),
            ...(event?.secrets?.length && { secretFields: event.secrets }),
          }),
        );
      else io.out(format.answer(answer, stored) || 'Answered.');
      return 0;
    };
    const ended = async (card: Card, error: unknown) => {
      if (!(error instanceof HeraldError && error.status === 410)) throw error;
      const status = (await card.refresh()).status ?? 'closed';
      if (values.json) io.out(JSON.stringify({ id: card.id, status }));
      else io.err(`Request ${status}. Card ID: ${card.id}`);
      return status === 'expired' ? 3 : 4;
    };
    const waitFor = async (card: Card) => {
      try {
        return report(card.id, await card.wait({ timeout }));
      } catch (error) {
        return ended(card, error);
      }
    };
    /** Waits with `--out` files for secret or file answers. */
    const collectFor = async (
      outs: ReturnType<typeof outputs>,
      start: () => Promise<Card>,
      resume = false,
    ) => {
      let card: Card | undefined;
      try {
        const done = await collect(
          client,
          outs,
          async () => (card = await start()),
          timeout,
          quiet ?? fileFailure,
          resume,
        );
        return report(done.card.id, done.answer, done.stored);
      } catch (error) {
        if (!quiet && card) return ended(card, error);
        throw error;
      }
    };
    switch (command) {
      case 'login': {
        const options = {
          name: values.name,
          scopes: values.scopes,
          safetyCode: values['safety-code'],
          workspace: values.workspace,
        };
        const result = await login(base, options, saved, {
          log: io.err,
          ask: io.ask,
          open: values['no-browser'] ? undefined : io.open,
        });
        await saveLogin(directory, profile, host, base, result.saved);
        io.err(
          result.reused
            ? `Connected. Reusing the stored token for ${result.saved.name}.`
            : `Connected to ${host}${profile === 'default' ? '' : ` as profile ${profile}`}. The token is stored locally.`,
        );
        io.err(encryptionLine(result.saved.fingerprint!));
        return 0;
      }
      case 'logout': {
        if (!saved.token) {
          io.err(`No stored token for ${host}.`);
          return 0;
        }
        try {
          if (!saved.seed) throw new Error('it has no end-to-end key');
          await new Herald({ url: base, apiKey: savedToken(saved), userAgent }).revokeToken();
          io.err('Token revoked.');
        } catch (error) {
          if (!(error instanceof HeraldError && error.status === 401))
            io.err(
              `Could not revoke the token (${(error as Error).message}). Revoke the connection in Settings.`,
            );
        }
        await removeLogin(savedPath);
        io.err('Local credentials removed.');
        return 0;
      }
      case 'whoami': {
        if (!token) throw new Error('Not signed in. Run herald login.');
        const [info, account, fingerprint, workspace] = await Promise.all([
          client.token(),
          client.account(),
          safetyCode(client),
          client.workspace(),
        ]);
        const lines = [format.tokenSummary(info, account), encryptionLine(fingerprint)];
        if (workspace) lines.splice(1, 0, format.workspaceSummary(workspace));
        print(lines.join('\n'), {
          token: info,
          account,
          ...(workspace && { workspace }),
          e2ee: { enabled: true, safetyCode: e2ee.safetyCode(fingerprint) },
        });
        return 0;
      }
      case 'status': {
        const lines = [`server   ${base} (profile ${profile})`];
        let ping, info, problem;
        try {
          ping = await client.ping();
          lines.push(`version  ${ping.version} (${ping.channel})`);
        } catch (error) {
          problem = `unreachable: ${(error as Error).message}`;
        }
        if (ping && !token) problem = 'not signed in; run herald login';
        else if (ping) {
          try {
            info = await client.token();
            lines.push(`token    ${info.name} for ${info.account.email}`);
            const code = await safetyCode(client);
            lines.push(`e2ee     on (safety code ${e2ee.safetyCode(code)})`);
          } catch (error) {
            problem = `token rejected: ${(error as Error).message}`;
          }
        }
        if (problem) lines.push(`problem  ${problem}`);
        print(lines.join('\n'), { server: base, profile, ping, token: info, problem });
        return problem ? 1 : 0;
      }
      case 'send':
      case 'ask': {
        if (values['secret-file']) {
          const used = ['input', 'body-file', 'field', 'action', 'choice', 'multiple', 'block']
            .concat(['file', 'annotate', 'review', 'out', 'tag', 'size', 'as'])
            .find((name) => values[name as keyof typeof values] !== undefined);
          if (used) throw new UsageError(`--secret-file does not take --${used}.`);
          const result = await sendSecret(client, values['secret-file'], {
            title: values.title,
            body: values.body,
            team: values.team,
            deadline: duration(values.deadline || values.timeout || 3600),
            timeout,
            // Like send, the ID prints at once; the exit code reports the delivery.
            created: (id) => print(`${id}  open`, { id, status: 'open' }),
          });
          if (!values.json) io.err(`Secret ${result.status}.`);
          return 0;
        }
        const asking = command === 'ask';
        const stdin = io.stdin || (() => Promise.reject(new UsageError('stdin is unavailable.')));
        const draft = await composeCard(
          values,
          values.input ? await readInput() : undefined,
          asking,
          stdin,
        );
        if (values.out && !asking) throw new UsageError('--out needs ask.');
        const outs = outputs(values.out || [], draft.fields, asking);
        quiet = failureFor(draft.fields);
        const start = async () => {
          await draft.attach(client);
          const card = draft.request
            ? await client.askCard(draft.input)
            : await client.send(draft.input);
          if (asking) io.err(`Waiting for an answer to ${card.id}…`);
          return card;
        };
        if (!asking) {
          const card = await start();
          print(card.id, { id: card.id });
          return 0;
        }
        if (!outs.length) return await waitFor(await start());
        return await collectFor(outs, start);
      }
      case 'wait': {
        const card = await client.getCard(arg(1, '<card-id>'));
        if (!values.out) return await waitFor(card);
        const fields = card.state?.fields || [];
        const outs = outputs(values.out, fields, true);
        quiet = failureFor(fields);
        return await collectFor(outs, async () => card, true).catch((error) => {
          if (error instanceof HeraldError && error.status === 408)
            quiet = `Timed out; ${card.id} is still pending.`;
          throw error;
        });
      }
      case 'card':
        return await cardCommand(
          client,
          positionals.slice(1),
          {
            json: values.json,
            input: values.input,
            title: values.title,
            body: values.body,
            kind: values.kind,
            size: values.size,
            data: values.data,
            tag: values.tag,
            log: values.log,
            row: values.row,
            message: values.message,
            wait: values.wait,
            timeout: values.timeout,
            after: integer(values.after, '--after'),
            sub: values.sub,
            signal: io.signal,
          },
          io,
        );
      case 'download': {
        const id = arg(1, '<file-id>');
        if (!values.card) throw new UsageError('Usage: herald download <file-id> --card <id>');
        // Opening the card teaches the client its attachments' keys.
        await cardOf(client, values.card);
        const file = await client.download(id);
        const name = [...file.name]
          .filter((c) => c >= ' ' && c !== '\x7f')
          .join('')
          .trim();
        if ((values.out?.length ?? 0) > 1) throw new UsageError('download takes one --out.');
        const path = values.out?.[0] || (['', '.', '..'].includes(name) ? id : name);
        const body = Readable.fromWeb(file.body as import('node:stream/web').ReadableStream);
        if (path === '-') {
          for await (const chunk of body) io.write(chunk);
          return 0;
        }
        try {
          await pipeline(body, createWriteStream(path, { flags: 'wx', mode: 0o600 }));
        } catch (error) {
          if ((error as NodeJS.ErrnoException).code !== 'EEXIST')
            await unlink(path).catch(() => {});
          throw error;
        }
        const { size } = await stat(path);
        print(`Saved ${path} (${size} bytes).`, { id, name: file.name, path, size });
        return 0;
      }
      case 'listen':
        await listen(client, {
          exec: values.exec,
          sub: values.sub,
          timeout: values.timeout ? timeout : undefined,
          signal: io.signal,
          out: io.out,
          env: io.env,
        });
        return 0;
      case 'agents':
        return await agents(
          client,
          positionals.slice(1),
          {
            json: values.json,
            name: values.name,
            about: values.about,
            chat: values.chat,
            type: values.type,
            status: values.status,
            task: values.task,
            input: values.input,
          },
          io,
        );
      case 'chat':
        return await chat(
          client,
          positionals.slice(1),
          {
            json: values.json,
            as: values.as,
            after: integer(values.after, '--after'),
            limit: integer(values.limit, '--limit'),
            timeout,
            remove: values.remove,
            title: values.title,
            member: values.member,
            replyTo: integer(values['reply-to'], '--reply-to'),
            attach: values.attach,
            summary: values.summary,
          },
          io,
        );
      case 'account': {
        const [account, info] = await Promise.all([client.account(), client.token()]);
        print(format.accountSummary(account, info.account), account);
        return 0;
      }
      case 'completion': {
        const script = completion(arg(1, 'bash|zsh|fish'));
        if (!script) throw new UsageError('Usage: herald completion bash|zsh|fish');
        io.out(script);
        return 0;
      }
    }
    throw new UsageError(`Unknown command ${command}.`);
  } catch (error) {
    if (quiet) {
      io.err(quiet);
      return error instanceof UsageError ? 2 : 1;
    }
    io.err((error as Error).message);
    return error instanceof UsageError ? 2 : 1;
  } finally {
    await saving;
  }
}
