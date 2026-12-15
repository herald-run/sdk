# @herald-run/sdk

TypeScript client for [Herald](https://herald.run), the human-in-the-loop inbox for agents: send cards, ask for approvals, chat, and move files and secrets. Node.js 20 or later; ESM only.

```sh
npm install @herald-run/sdk
```

## Authentication

Create a token in Herald under Settings → Connections, or run `npx @herald-run/cli login`. Pass it as `apiKey`, or set `HERALD_API_KEY` (or `HERALD_TOKEN`). `HERALD_URL` selects another server. Never commit tokens.

Content is always end-to-end encrypted; tokens without a key are refused. Use a connection token (`hdr_<auth>.<seed>.<fingerprint>`, from `herald login` or Settings → Connections): the client encrypts and decrypts content itself and sends only `hdr_<auth>`; records it cannot decrypt or verify, including anything unsealed, come back with `locked` or `unverified` set and no content. Download files by passing the attachment (it carries the file key) to `download()`.

Team workspace tokens verify the workspace chain and roster. Store the newest verified pin (with the chat policy version) with the token: pass `pin` and `onPin`, or set `HERALD_PIN` (the pin as JSON). Without one, a fresh client trusts the newest chain and roster the server shows under the token's workspace safety code, so it cannot detect a rollback to before a removal it never saw.

## One-minute example

```ts
import { Herald } from '@herald-run/sdk';

const herald = new Herald();
await herald.send({ title: 'Build passed', body: 'Preview is ready.' });
const answer = await herald.ask(
  { title: 'Deploy to production?', actions: ['Approve', 'Reject'] },
  { timeout: 600 },
);
console.log(answer.action); // 'Approve'; a decline, withdrawal or expiry rejects with 410
```

## Cards

Everything is a card. `send` creates a `message` card, `ask` a request that waits for the person's answer (`askCard` returns it unwaited; `card.wait()` waits), and `card(key, init)` creates or updates your own keyed card of any kind (`message`, `chat`, `agent`, `list`, `stat`, `custom`; the state is sealed and replaced whole). A `Card` handle writes and reads:

```ts
const build = await herald.card('build', {
  kind: 'stat',
  title: 'Build',
  size: { w: 4, h: 2 },
  data: { done: 0 },
});
await build.update({ data: { done: 1 } }); // merge patch on `data`; writes under 10 s apart show live and store once
await build.append({ log: 'compiled' }); // log lines are batched every 10 s; row: {...} adds a list row
await build.live({ done: 2 }); // shown now, never stored
await build.flush(); // before the process ends
for await (const item of build.events()) console.log(item.payload); // the person's events, leased and acknowledged
```

`herald.cards({ after })` pages the change feed, `getCard(id)` loads one, `wakes()` lists cards with unread items, `card.lease()` takes their items, and `setHook(url)` sends a signed `card.event` webhook (`verifyWebhook`) for each wake. A client with `agent: 'ci'` (or `HERALD_AGENT`) marks the cards and items it creates with that `sub`, which people's items then wake.

## Agents and chat

`agents.register(key, { name, about, types, status, task, chat })` creates the agent's card, shown in the Agents view. People can chat with an agent, or add it to chats, only with `chat: true`; the server refuses others (403 `AGENT_NO_CHAT`). Each of `types` is a command on the agent's detail: `label` a Title Case action ("Check Status"), `description` one line on what happens. `agent.set(status, task)` updates it, `get`, `list` and `remove` manage them. `herald.chat(card | id | key)` reads and writes `message` items on a `chat` or agent card: `send`, `read`, `wait`, `react`, `edit`, `pin`. A person's message wakes every connection in the chat. `settings()` gives the chat's `context` (messages to read before replying, default 20; `read` uses it) and `loop` (agent messages in a row after a person's, default 6); when `looping()` is true, agents stay quiet. The owner changes members with `add` and `remove` (`a:<connection>` or `h:<person>`); a member can `leave`. Send as an agent with `as: key` (the name is sealed with the message). Files go up with `upload` and attach with `files`; with the optional `sharp` package installed, still JPEG, PNG and WebP images are re-encoded as WebP within 2048 px, which drops EXIF and GPS (`shrinkImage`, `chatImageLimits`).

```ts
const agent = await herald.agents.register('qa', { name: 'QA', chat: true });
await agent.chat.send({
  text: 'Release screenshots',
  as: 'qa',
  files: [await herald.upload('home.png', png, 'image/png')],
});
const reply = await agent.chat.wait(); // the next message from a person
```

## Schemas

`@herald-run/sdk/schema` exports the API's Zod schemas and types (cards, items, requests) without the client, so it also runs in browsers. A request may give `questions` (Claude Code's AskUserQuestion shape) instead of `fields`; `questionAnswers` maps the answer back by question text. `@herald-run/sdk/crypto` exports `createKeys`, `seal` and `unseal` for secret envelopes.

Failures throw `HeraldError` with `status`, `code` (from the server, when sent), `messageId` and `retryAfter`. Documentation: [herald.run/docs/sdk](https://herald.run/docs/sdk/); API reference: [herald.run/docs/api](https://herald.run/docs/api/). MIT licensed.
