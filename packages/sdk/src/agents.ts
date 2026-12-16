import type { z } from 'zod';
import type { Card, CardInit } from './cards.js';
import type { Chat } from './chat.js';
import { HeraldError } from './http.js';
import {
  agentStatuses,
  requestTypeSchema,
  type CardTombstone,
  type CardView,
} from './schema/index.js';

export type AgentStatus = (typeof agentStatuses)[number];
/** What an agent card shows: its name, what it does and the requests a person can start. */
export type AgentProfile = {
  name: string;
  about?: string;
  /**
   * Request types the person can start from the agent's detail: `label` a Title Case action
   * ("Check Status"), `description` one line on what happens.
   */
  types?: z.input<typeof requestTypeSchema>[];
  /** People can chat with it and add it to chats; off by default. */
  chat?: boolean;
  status?: AgentStatus;
  task?: string;
};
export type AgentInfo = AgentProfile & { key: string; id: string };
/** The parts of a client the agents use. */
export interface AgentsHost {
  card(key: string, init: CardInit): Promise<Card>;
  getCard(id: string): Promise<Card>;
  cardId(key: string): Promise<string>;
  cards(query?: { after?: number; tombstones?: 1 }): Promise<(CardView | CardTombstone)[]>;
  chat(target: string | Card): Chat;
}
const cardKey = (key: string) => 'agent:' + key;
const keyPattern = /^[\w.-]{1,64}$/;

/** An agent's card: its profile, status and chat. */
export class Agent {
  constructor(
    readonly key: string,
    readonly card: Card,
    private host: AgentsHost,
  ) {}
  /** The agent card as a chat: people message the agent here. */
  get chat(): Chat {
    return this.host.chat(this.card);
  }
  /**
   * Sets the status and task. Status changes under 10 s apart show live and store once; call
   * `flush` before a process ends.
   */
  async set(status: AgentStatus, task?: string): Promise<void> {
    await this.card.update({ data: { status, task: task ?? null } });
  }
  flush(): Promise<void> {
    return this.card.flush();
  }
}
/**
 * The agents this connection keeps for its owner: one `agent` card each, keyed by the agent key,
 * which also names the `sub` that people's messages wake.
 */
export class AgentsClient {
  #names = new Map<string, string>();
  constructor(private host: AgentsHost) {}
  /** Creates or updates the agent's card; its state is replaced, so a status is part of the call. */
  async register(key: string, profile: AgentProfile): Promise<Agent> {
    if (!keyPattern.test(key))
      throw new Error('An agent key is 1 to 64 letters, digits, . _ or -.');
    const { name, about, types, status, task, chat } = profile;
    const card = await this.host.card(cardKey(key), {
      kind: 'agent',
      sub: key,
      title: name,
      ...(about && { body: about }),
      ...(chat && { chat: true as const }),
      data: {
        key,
        name,
        ...(about && { about }),
        ...(types && { types }),
        status: status ?? 'idle',
        ...(task && { task }),
        ...(chat && { chat: true }),
      },
    });
    this.#names.set(key, name);
    return new Agent(key, card, this.host);
  }
  /** An agent registered earlier, even by another process; 404 when there is none. */
  async get(key: string): Promise<Agent> {
    const card = await this.host.getCard(await this.host.cardId(cardKey(key)));
    if (!card.state) throw new HeraldError(`Agent ${key} is not readable here.`, 404);
    this.#names.set(key, card.state.title);
    return new Agent(key, card, this.host);
  }
  /** This connection's agents. */
  async list(): Promise<AgentInfo[]> {
    const found = new Map<string, AgentInfo>();
    for (let after = 0; ;) {
      const page = await this.host.cards({ after, tombstones: 1 });
      for (const c of page) {
        if ('deleted' in c) found.delete(c.id);
        else if (c.kind === 'agent' && c.key && c.state) {
          const d = c.state.data as Partial<AgentInfo>;
          found.set(c.id, {
            ...d,
            key: d.key ?? c.sub ?? c.id,
            id: c.id,
            name: d.name ?? c.state.title,
          });
        }
      }
      if (page.length < 100) return [...found.values()];
      after = Math.max(...page.map((c) => c.rev));
    }
  }
  /** Deletes an agent's card. */
  async remove(key: string): Promise<void> {
    await (await this.get(key)).card.remove();
    this.#names.delete(key);
  }
  /** The name this client registered or loaded for an agent key. */
  agentName(key: string): string | undefined {
    return this.#names.get(key);
  }
  /** `agentName`, loading the agent's card when this client has not seen it. */
  async resolveName(key: string): Promise<string> {
    return this.#names.get(key) ?? (await this.get(key)).card.state!.title;
  }
}
