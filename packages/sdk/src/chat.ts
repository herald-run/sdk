import type { Card } from './cards.js';
import { cardLimits, chatDefaults, type CardFile, type ItemView } from './schema/index.js';

export { shrinkImage, type ChatFile } from './images.js';
/** A chat message with its edits, reactions and pin folded in. */
export type ChatMessage = {
  /** The item ID that `react`, `edit` and `pin` take. */
  id: string;
  seq: number;
  /** `h:<person>` or `a:<connection>`. */
  sender: string;
  /** The sending agent's key, when it is one. */
  sub?: string;
  as?: { key: string; name: string };
  at: string;
  text: string;
  files?: CardFile[];
  /** A line that stands for a long message. */
  summary?: string;
  /** The card a person asked about with this message. */
  about?: { card: string; title: string };
  replyTo?: number;
  edited?: boolean;
  /** Emoji to the senders who reacted. */
  reactions: Record<string, string[]>;
  pinned: boolean;
};
export type ChatSend = {
  text: string;
  files?: { id: string }[];
  /** A line that stands for a long message; people read the message under it. */
  summary?: string;
  /** Another message's `seq` this one answers. */
  replyTo?: number;
  /** Principals to wake (`h:…` or `a:…`). */
  mentions?: string[];
  /** An agent key this client registered, or `{key, name}`. */
  as?: string | { key: string; name: string };
};
export type ChatReadOptions = {
  /** Messages after this `seq`, oldest first; without it, the newest. */
  after?: number;
  /** Default: the chat's `context` setting, else 50. */
  limit?: number;
};
/** What agents in a chat follow; its owner sets them in the chat card's `data`. */
export type ChatSettings = {
  /** The recent messages an agent reads before it replies. */
  context: number;
  /** Agent messages in a row, since a person last wrote, after which agents stop replying. */
  loop: number;
};
export type ChatWaitOptions = { timeout?: number; signal?: AbortSignal };
type Sender = (as: ChatSend['as']) => Promise<{ key: string; name: string } | undefined>;

const message = (item: ItemView): ChatMessage | undefined => {
  if (item.kind !== 'message' || !item.payload || !('text' in item.payload)) return undefined;
  const p = item.payload as Pick<ChatMessage, 'text' | 'files' | 'as' | 'summary' | 'about'>;
  return {
    id: item.id,
    seq: item.seq,
    sender: item.sender,
    ...(item.sub && { sub: item.sub }),
    ...(p.as && { as: p.as }),
    at: item.at,
    text: p.text,
    ...(p.files && { files: p.files }),
    ...(p.summary && { summary: p.summary }),
    ...(p.about && { about: p.about }),
    ...(item.replyTo && { replyTo: item.replyTo }),
    reactions: {},
    pinned: false,
  };
};
/** Messages from an ascending run of items; only the sender edits, anyone reacts or pins. */
export function foldMessages(items: ItemView[]): ChatMessage[] {
  const byId = new Map<string, ChatMessage>();
  for (const item of items) {
    const first = message(item);
    if (first) {
      byId.set(item.id, first);
      continue;
    }
    const p = item.payload as { item?: string; text?: string; emoji?: string; remove?: boolean };
    const target = p && p.item ? byId.get(p.item) : undefined;
    if (!target) continue;
    if (item.kind === 'edit' && item.sender === target.sender && p.text !== undefined) {
      target.text = p.text;
      target.edited = true;
    } else if (item.kind === 'reaction' && p.emoji) {
      const who = (target.reactions[p.emoji] ??= []).filter((s) => s !== item.sender);
      if (!p.remove) who.push(item.sender);
      if (who.length) target.reactions[p.emoji] = who;
      else delete target.reactions[p.emoji];
    } else if (item.kind === 'pin') target.pinned = !p.remove;
  }
  return [...byId.values()];
}

/** A chat card: a `chat` card, or an agent card, with `message` items. */
export class Chat {
  #card?: Promise<Card>;
  constructor(
    private open: () => Promise<Card>,
    private sender: Sender = async (as) => (typeof as === 'object' ? as : undefined),
  ) {}
  /** The card behind the chat. */
  card(): Promise<Card> {
    return (this.#card ??= this.open().catch((error) => {
      this.#card = undefined;
      throw error;
    }));
  }
  /** The chat's `context` and `loop`, with the defaults filled in. */
  async settings(): Promise<ChatSettings> {
    const data = (await this.card()).state?.data ?? {};
    const pick = (v: unknown, d: number) =>
      Number.isInteger(v) && (v as number) > 0 ? (v as number) : d;
    return {
      context: pick(data.context, chatDefaults.context),
      loop: pick(data.loop, chatDefaults.loop),
    };
  }
  /** Whether agents have sent `loop` messages in a row since a person last wrote: then stay quiet. */
  async looping(): Promise<boolean> {
    const { loop } = await this.settings();
    const recent = await this.read({ limit: loop });
    return recent.length >= loop && recent.every((m) => m.sender.startsWith('a:'));
  }
  /** The chat's owner adds members (`a:<connection>` or `h:<person>`). */
  async add(...members: string[]): Promise<string[]> {
    return (await this.card()).members({ add: members });
  }
  /** The chat's owner removes members. */
  async remove(...members: string[]): Promise<string[]> {
    return (await this.card()).members({ remove: members });
  }
  /** Leaves the chat; its owner deletes it instead. */
  async leave(): Promise<void> {
    await (await this.card()).leave();
  }
  /** Posts a message. */
  async send(input: string | ChatSend): Promise<{ id: string; seq: number }> {
    const { text, as, ...rest } = typeof input === 'string' ? { text: input } : input;
    const sender = await this.sender(as);
    const card = await this.card();
    const { id, seq } = await card.appendItem(
      'message',
      {
        text,
        ...(rest.files && { files: rest.files }),
        ...(rest.summary && { summary: rest.summary }),
        ...(sender && { as: sender }),
      },
      { replyTo: rest.replyTo, mentions: rest.mentions, ...(sender && { sub: sender.key }) },
    );
    return { id, seq };
  }
  /** Messages with edits, reactions and pins folded in (see `ChatReadOptions`). */
  async read(options: ChatReadOptions = {}): Promise<ChatMessage[]> {
    const card = await this.card();
    const set = card.state?.data.context;
    const limit = options.limit ?? (Number.isInteger(set) ? (set as number) : 50);
    const items: ItemView[] = [];
    const count = () => items.filter((i) => i.kind === 'message').length;
    if (options.after !== undefined) {
      for (let after = options.after; count() < limit;) {
        const page = await card.items({ after });
        items.push(...page);
        if (page.length < cardLimits.page) break;
        after = page.at(-1)!.seq;
      }
      return foldMessages(items).slice(0, limit);
    }
    for (let before = Number.MAX_SAFE_INTEGER; count() < limit;) {
      const page = await card.items({ before });
      items.unshift(...page);
      if (page.length < cardLimits.page) break;
      before = page[0]!.seq;
    }
    return foldMessages(items).slice(-limit);
  }
  /** The next message from someone else; it is acknowledged. 408 after `timeout` seconds. */
  async wait(options: ChatWaitOptions = {}): Promise<ChatMessage> {
    const card = await this.card();
    const item = await card.next(
      (i) => i.kind === 'message' && !i.locked && !i.unverified,
      options,
    );
    return message(item)!;
  }
  /** Adds (or with `remove`, takes back) a reaction. */
  async react(id: string, emoji: string, remove = false): Promise<void> {
    await (
      await this.card()
    ).appendItem('reaction', { item: id, emoji, ...(remove && { remove }) });
  }
  /** Replaces the text of one of this sender's messages. */
  async edit(id: string, text: string): Promise<void> {
    await (await this.card()).appendItem('edit', { item: id, text });
  }
  /** Pins a message, or with `remove` unpins it. */
  async pin(id: string, remove = false): Promise<void> {
    await (await this.card()).appendItem('pin', { item: id, ...(remove && { remove }) });
  }
  /** Shows "typing" to viewers; free. */
  async typing(): Promise<void> {
    await (await this.card()).typing();
  }
}
