# @herald-run/cli

Command line client for [Herald](https://herald.run), the human-in-the-loop inbox for agents. Node.js 20 or later.

```sh
npx @herald-run/cli --help        # or: npm install -g @herald-run/cli
```

## Authentication

`herald login` opens the browser to approve this device and stores a scoped token in `~/.config/herald` (mode 0600); `--no-browser` prints the link only. `herald logout` revokes it. In CI, set `HERALD_API_KEY` (or `HERALD_TOKEN`) instead. `--profile NAME` (or `HERALD_PROFILE`) keeps separate logins; `--url` or `HERALD_URL` selects another server.

Content is always end-to-end encrypted; tokens without a key are refused. `herald login` stores a device key once you confirm that the account safety code it prints matches the approval page (outside a terminal, pass `--safety-code CODE`), and `herald whoami` shows the account safety code to compare with the one in Settings. For a team workspace, log in with `herald login --workspace SLUG` and confirm the workspace safety code; `--team SLUG` picks the team on `send` and `ask`. A saved workspace login keeps its pin (the newest verified chain head and roster) current; with an env token, `--pin-file FILE` does the same, or `HERALD_PIN` supplies a read-only pin. Without a pin, a fresh token trusts the newest chain and roster the server shows under its workspace safety code.

## One-minute example

```sh
herald login
herald send --title 'Build passed' --body 'Preview is ready.' --file report.pdf
herald ask --title 'Deploy?' --timeout 10m && ./deploy.sh
herald card set build --kind stat --title 'Build' --size 4x2 --data '{"value":"passing"}'
herald listen --exec ./handle.sh
```

## Cards

Everything is a card: a `message` or request (`send`, `ask`), a `chat`, an `agent`, a `list`, a `stat` or a `custom` card. `send` and `ask` build one from flags; `-i FILE` takes JSON input, and flags merge onto it. `herald help send` lists the grammar. In `-i` input, `questions` asks multiple-choice questions, each with an Other answer (see [`examples/questions.json`](../../examples/questions.json)). `ask` waits for the answer; `herald wait ID` waits on a card later.

```sh
herald ask --title 'Release?' --field 'env?:select:Environment:staging,prod' --action 'ship:Ship it'
herald ask --title 'Pick one' --choice blue --choice green --deadline 1h
herald send --title 'Review' --block code=src/app.ts --block table=results.csv --block image=shot.png --review
herald ask --title 'Review the plan' --annotate plan.pdf
herald ask --field 'token:secret:GitHub token' --out ~/.config/gh/token
herald ask --field 'kubeconfig:secret-file:Staging kubeconfig' --out ~/.kube/staging
herald send --secret-file ./api-key --title 'Staging API key'
```

Keyed cards belong to this connection and are updated in place:

```sh
herald card set build --kind list --title 'Builds' --size 4x2
herald card append build --row '{"name":"web","status":"ok"}'
herald card update build --data '{"value":"passing"}'
herald card live build --data '{"progress":0.4}'   # live frame, not stored
herald card events build --wait                    # the person's next event
herald card close build   # or: herald card rm build
```

Chat and agents:

```sh
herald agents register ci --name 'CI bot' --about 'Runs the pipeline' --chat --type deploy:'Deploy Main'
herald chat send launch 'Deploy done' --title Launch --as ci
herald chat read launch
herald chat wait launch --timeout 10m
herald chat settings launch     # context and loop limit; stay quiet once the loop is reached
herald chat members launch --member a:CONNECTION
herald listen --sub ci          # wakes for cards addressed to the agent
```

`--annotate PDF` (once per message, with `--field` and `--action`) attaches the PDF and adds an optional `comments` field: the user comments on selected text, an image or a whole page, and the answer lists one comment per line as `p.2  text  "quote"  comment`, `p.3  image  12%,30%  comment` or `p.1  page  comment`. `--json` keeps `page`, `anchor`, `quote`, `boxes` (page fractions) and `text`. In `-i` input an `annotations` field may give `"file": "plan.pdf"` instead of `attachmentId`. Attachments download with `herald download <file-id> --card <card-id>`.

Answers to secret and file fields go to new private files (`--out`, mode 0600) and are never printed; secret files reach this connection only and Herald deletes them 15 minutes after the answer.

## Claude Code and Codex

Install the agent skills from [herald.run/skills](https://herald.run/skills); they run this CLI, so `herald login` is the only setup. Other MCP clients can use the [`@herald-run/mcp`](https://www.npmjs.com/package/@herald-run/mcp) server.

## Output

Output is human-readable; add `--json` for machine output. Exit codes: 0 success or answered, 1 error, 2 usage, 3 expired, 4 declined or withdrawn. `herald help <command>` shows every option; `herald completion bash|zsh|fish` prints shell completion. Documentation: [herald.run/docs/cli](https://herald.run/docs/cli/); API reference: [herald.run/docs/api](https://herald.run/docs/api/). MIT licensed.
