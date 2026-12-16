import { readFile } from 'node:fs/promises';
import { Herald, type AgentProfile, type AgentStatus } from '@herald-run/sdk';
import { agentStatuses } from '@herald-run/sdk/schema';
import type { Io } from './main';
import { UsageError, titleCase } from './compose';
import * as format from './format';

export type AgentFlags = {
  json?: boolean;
  name?: string;
  about?: string;
  chat?: boolean;
  type?: string[];
  status?: string;
  task?: string;
  input?: string;
};
/** `herald agents list|register|status|rm`. */
export async function agents(
  client: Herald,
  args: string[],
  flags: AgentFlags,
  io: Io,
): Promise<number> {
  const [action = 'list', key, ...rest] = args;
  const print = (human: string, value: unknown) =>
    io.out(flags.json ? JSON.stringify(value) : human);
  const need = () => {
    if (!key) throw new UsageError(`Usage: herald agents ${action} KEY`);
    return key;
  };
  switch (action) {
    case 'list': {
      const list = await client.agents.list();
      print(list.map(format.agentLine).join('\n') || 'No agents.', list);
      return 0;
    }
    case 'register': {
      const base = flags.input ? JSON.parse(await readFile(flags.input, 'utf8')) : {};
      const profile: AgentProfile = {
        ...base,
        ...(flags.name !== undefined && { name: flags.name }),
        ...(flags.about !== undefined && { about: flags.about }),
        ...(flags.chat && { chat: true }),
        ...(flags.status && { status: state(flags.status) }),
        ...(flags.task !== undefined && { task: flags.task }),
      };
      if (flags.type?.length)
        profile.types = [
          ...(base.types || []),
          ...flags.type.map((t) => {
            const [id = '', ...label] = t.split(':');
            return { id, label: label.join(':') || titleCase(id) };
          }),
        ];
      if (!profile.name) throw new UsageError('Usage: herald agents register KEY --name NAME');
      const agent = await client.agents.register(need(), profile);
      print(agent.card.id, { key: agent.key, id: agent.card.id });
      return 0;
    }
    case 'status': {
      const status = state(rest[0]);
      const agent = await client.agents.get(need());
      await agent.set(status, rest.slice(1).join(' ') || flags.task);
      await agent.flush();
      print(`${agent.key}  ${status}`, { key: agent.key, status });
      return 0;
    }
    case 'rm': {
      await client.agents.remove(need());
      print(key!, { key, removed: true });
      return 0;
    }
  }
  throw new UsageError('Usage: herald agents list|register|status|rm [KEY]');
}
const state = (value?: string): AgentStatus => {
  if (!agentStatuses.some((s) => s === value))
    throw new UsageError(`State is one of ${agentStatuses.join(', ')}.`);
  return value as AgentStatus;
};
