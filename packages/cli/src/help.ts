/** Every command: arguments, summary and the options it accepts besides the global ones. */
export type Spec = { args?: string; summary: string; options?: string[]; detail?: string };
const content = [
  'input',
  'title',
  'body',
  'body-file',
  'field',
  'action',
  'choice',
  'multiple',
].concat(['block', 'file', 'annotate', 'review', 'deadline', 'team', 'tag', 'size', 'as']);
const compose = `Fields: ID[?]:TYPE[:LABEL[:CHOICES]], required unless ID ends with ?. TYPE: text, textarea,
number, boolean, select, multiselect, date, secret, file or secret-file (one file for this
connection only). LABEL (no colons) defaults to the ID; select and multiselect need CHOICES: a,b or
a=Label,b. Actions: ID[:LABEL] answers in one tap; every field must be optional, none secret or file.
--choice TEXT (repeatable) asks one choice; --multiple allows several. Blocks: code, diff, json and
table (CSV) read PATH (- for stdin); image attaches the file.
--annotate PDF attaches the PDF and adds an optional field "comments" (annotations): the answer
lists the user's comments, each on a page, selected text or an image, with text; once per card.
--out [FIELD=]PATH writes a secret or file answer to a new 0600 file (several files: a 0700
directory); every secret needs one, and values are never printed. PATH alone fits a single field.
With -i, flags win for title, body and size and add fields, actions, blocks and files. An image
block there may give "file": PATH instead of attachmentId, as may an annotations field (a PDF).
-i input may give "questions": [{question, header?, options: [{label, description?, preview?}],
multiSelect?}], answered as q1, q2… (each also accepts Other text). --size WxH is a hint in grid
cells (4x2); --as KEY sends as one of your agents (its card must exist).`;
const target = 'KEY is a card key of this connection, or a card ID.';
export const commands: Record<string, Spec> = {
  login: {
    summary: 'Connect this device in the browser and store a token',
    options: ['name', 'scopes', 'no-browser', 'safety-code', 'workspace'],
    detail:
      'Default scopes: messages:send, messages:read, events:read, files:write.\nThe approval also certifies an end-to-end key stored with the token. Confirm that the safety code matches the approval page, or pass it with --safety-code when not in a terminal.',
  },
  logout: { summary: 'Revoke the stored token and delete it locally' },
  whoami: { summary: 'Show the token, its scopes, the account or workspace and its safety code' },
  status: { summary: 'Check the server and the stored token' },
  send: {
    summary: 'Put a card on the board',
    options: [...content, 'secret-file', 'timeout'],
    detail:
      compose +
      '\nWith fields, actions or choices it is a request: it prints the card ID and does not wait (herald wait ID).' +
      '\n--secret-file offers a secret from a private file (≤16,000 bytes), prints the card ID and waits for its delivery.',
  },
  ask: {
    summary: 'Ask the person and wait for the answer',
    options: [...content, 'timeout', 'out'],
    detail: compose + '\nWithout fields, actions or choices, it asks for a free-text reply.',
  },
  wait: {
    args: '<card-id>',
    summary: 'Wait for a request to finish',
    options: ['timeout', 'out'],
    detail: 'Secret answers are shown as not collected unless --out FIELD=PATH stores them.',
  },
  card: {
    args: 'set|update|live|append|events|close|rm|get|list KEY [..]',
    summary: 'Keep a card: create, change, stream into and end it',
    options: [
      'input',
      'title',
      'body',
      'kind',
      'size',
      'data',
      'tag',
      'log',
      'row',
      'message',
      'wait',
      'timeout',
      'after',
      'sub',
    ],
    detail:
      target +
      " set KEY -i card.json upserts the card (kind: message, chat, agent, list, stat or custom; flags win over the file). update replaces title, body, size or tags and merges --data (or -i) JSON into data; live shows a data patch without storing it; append adds --log TEXT, --row JSON or --message TEXT; events prints the person's items as they arrive (--wait exits after the first; --sub KEY reads as that agent); close withdraws a request; rm deletes the card; get shows one; list shows the newest page (--after REV continues).",
  },
  chat: {
    args: 'read|send|wait|react|edit|pin|settings|members|leave TARGET [..]',
    summary: 'Read and write a chat card',
    options: [
      'as',
      'after',
      'limit',
      'timeout',
      'remove',
      'title',
      'member',
      'reply-to',
      'attach',
      'summary',
    ],
    detail:
      "TARGET is a card ID, a card key of this connection (an agent card is agent:KEY), or with --title a chat card the call creates. read TARGET [--after SEQ] [--limit N]; send TARGET TEXT [--as KEY] [--reply-to SEQ] [--attach PATH] [--summary LINE]; wait TARGET takes the next message and exits 1 on timeout; react TARGET ID EMOJI; edit TARGET ID TEXT; pin TARGET ID, each with --remove to undo. ID is the message ID read prints. settings TARGET shows the context (messages to read before replying) and loop limit (agent messages in a row after a person's, then stay quiet); read defaults --limit to the context. members TARGET lists the members, or as the owner adds --member P (a:CONNECTION or h:PERSON), with --remove removes them; leave TARGET leaves a chat.",
  },
  agents: {
    args: 'list|register|status|rm [KEY] [..]',
    summary: 'Keep the agents of this connection',
    options: ['name', 'about', 'chat', 'type', 'status', 'task', 'input'],
    detail:
      'Each agent is one agent card, shown to the owner. register KEY --name NAME [--about TEXT] [--chat] [--type ID[:LABEL]] ... sets it (--chat lets people chat with it; a LABEL is a Title Case action, and -i types add a one-line description of what happens); status KEY STATE [TEXT] sets idle, working, busy, blocked, error or offline (and the task); rm KEY deletes it; list shows them.',
  },
  listen: {
    summary: "Print or handle what people do on this connection's cards",
    options: ['exec', 'sub', 'timeout'],
    detail:
      "Prints each new item as a JSON line. With --exec CMD it runs the shell command once per wake under a lease, with the wake as JSON on stdin ({card, sub, reason, items}) and HERALD_CARD, HERALD_SUB and HERALD_REASON in its environment; a wake is acknowledged when the command exits 0, otherwise it fires again. A person's Stop ends the running command with SIGTERM. --sub KEY handles only that agent's wakes.",
  },
  download: {
    args: '<file-id>',
    summary: 'Download an attachment (--out - writes stdout)',
    options: ['out', 'card'],
    detail: 'Files are end-to-end encrypted: --card names the card that carries the file.',
  },
  account: { summary: 'Show the account holder, this connection, plan and usage' },
  completion: { args: 'bash|zsh|fish', summary: 'Print a shell completion script' },
  help: { args: '[command]', summary: 'Show help for a command' },
};
export const aliases: Record<string, string> = {};
const describe: Record<string, string> = {
  input: '-i, --input FILE   JSON input (card, request or agent)',
  title: '--title TEXT',
  body: '--body TEXT        Markdown body',
  'body-file': '--body-file PATH   Markdown body from a file (- for stdin)',
  kind: '--kind KIND        message, chat, agent, list, stat or custom',
  field: '--field SPEC       Add a form field; repeatable (see above)',
  action: '--action ID[:LABEL] Add a one-tap answer; repeatable',
  choice: '--choice TEXT      Add an option to one choice; repeatable',
  multiple: '--multiple         Allow several choices',
  block: '--block TYPE=PATH  Add a code, diff, json, table or image block; repeatable',
  review: '--review           Mark the request as needing review',
  'secret-file': '--secret-file PATH Offer the secret in a private file instead',
  file: '--file PATH        Attach a file; repeatable',
  annotate: '--annotate PDF      Attach a PDF for the user to comment on; once',
  deadline: '--deadline 10m     Server deadline for the request',
  size: '--size WxH         Size hint in grid cells, such as 4x2',
  tag: '--tag NAME         A tag boards filter on; repeatable (4)',
  as: '--as KEY          Send as this agent of yours',
  timeout: '--timeout 1h       How long to wait (default 3600 s)',
  name: '--name NAME        Connection or agent name',
  scopes: '--scopes LIST      all, or comma-separated scopes',
  'no-browser': '--no-browser       Print the approval link only',
  'safety-code': '--safety-code CODE Expected 30-digit account safety code (end-to-end encryption)',
  workspace: '--workspace SLUG   Connect to a team workspace instead of your personal account',
  team: '--team SLUG        Team inside the workspace (workspaces with several teams)',
  after: '--after N          Revision or item sequence to start after',
  out: '-o, --out [FIELD=]PATH New output file (must not exist); repeatable for answers',
  card: '--card ID          Card with the attachment (decrypts it)',
  data: '--data JSON        JSON merge patch for the card data',
  log: '--log TEXT         Append a log line',
  row: '--row JSON         Append a list row',
  message: '--message TEXT     Append a message',
  wait: '--wait             Exit after the first event',
  sub: '--sub KEY          Act as this agent of yours',
  limit: '--limit N          Messages to read (default 50)',
  remove: '--remove           Take the reaction or pin back',
  member: '--member ID        Another member principal (h:… or a:…); repeatable',
  'reply-to': '--reply-to SEQ     The message this answers',
  attach: '--attach PATH      Attach a file; repeatable',
  summary: '--summary LINE     A line that stands for a long message',
  about: '--about TEXT       What the agent does',
  chat: '--chat             People can chat with the agent',
  type: '--type ID[:LABEL]  A request type people can start; repeatable',
  status: '--status STATE     idle, working, busy, blocked, error or offline',
  task: '--task TEXT        What it is working on',
  exec: '--exec CMD         Shell command to run per wake',
};
const globals = `Global options:
  --json             Machine-readable JSON output
  --profile NAME     Use a named profile (or HERALD_PROFILE)
  --url ORIGIN       Server (or HERALD_URL; default https://app.herald.run)
  --pin-file FILE    Team workspace pin for env tokens, kept current (or HERALD_PIN, read only)
  -h, --help         Show help
  --version          Print the version`;
export function usage(name?: string) {
  const spec = name && commands[name];
  if (!spec) {
    const width = Math.max(...Object.keys(commands).map((c) => c.length));
    return `Herald\n\nUsage: herald <command> [options]\n\nCommands:\n${Object.entries(commands)
      .map(([c, s]) => `  ${c.padEnd(width)}  ${s.summary}`)
      .join('\n')}\n\n${globals}

Exit codes: 0 success or answered, 1 error, 2 usage, 3 expired, 4 declined or withdrawn.
HERALD_API_KEY or HERALD_TOKEN supplies a token. Run herald help <command> for details.`;
  }
  const options = (spec.options || []).map((o) => '  ' + describe[o]);
  return [
    `Usage: herald ${name}${spec.args ? ' ' + spec.args : ''}${options.length ? ' [options]' : ''}`,
    '\n' + spec.summary + '.',
    spec.detail,
    options.length ? '\nOptions:\n' + options.join('\n') : undefined,
    '\n' + globals,
  ]
    .filter((line) => line !== undefined)
    .join('\n');
}
export function completion(shell: string) {
  const names = Object.keys(commands).join(' ');
  if (shell === 'bash')
    return `_herald() {
  local cur=\${COMP_WORDS[COMP_CWORD]}
  if [ "$COMP_CWORD" -eq 1 ]; then COMPREPLY=($(compgen -W "${names}" -- "$cur"));
  else COMPREPLY=($(compgen -f -W "--help --json --profile --url --pin-file" -- "$cur")); fi
}
complete -o default -F _herald herald`;
  if (shell === 'zsh')
    return `#compdef herald
_herald() {
  if (( CURRENT == 2 )); then compadd ${names}; else _files; fi
}
compdef _herald herald`;
  if (shell === 'fish')
    return Object.entries(commands)
      .map(
        ([c, s]) =>
          `complete -c herald -n __fish_use_subcommand -f -a ${c} -d ${JSON.stringify(s.summary)}`,
      )
      .join('\n');
  return undefined;
}
