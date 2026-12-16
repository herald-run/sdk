import { Herald } from '@herald-run/sdk';
import type { Io } from './main';
import { UsageError } from './compose';
import { uploadPath } from './files';
import * as format from './format';

export type ChatFlags = {
  json?: boolean;
  as?: string;
  after?: number;
  limit?: number;
  timeout: number;
  remove?: boolean;
  title?: string;
  member?: string[];
  replyTo?: number;
  attach?: string[];
  summary?: string;
};
/** `herald chat read|send|wait|react|edit|pin|settings|members|leave TARGET ...`. */
export async function chat(
  client: Herald,
  args: string[],
  flags: ChatFlags,
  io: Io,
): Promise<number> {
  const [action, target, ...rest] = args;
  const usage = {
    read: 'read TARGET',
    send: 'send TARGET TEXT',
    wait: 'wait TARGET',
    react: 'react TARGET ID EMOJI',
    edit: 'edit TARGET ID TEXT',
    pin: 'pin TARGET ID',
    settings: 'settings TARGET',
    members: 'members TARGET',
    leave: 'leave TARGET',
  };
  const form = usage[action as keyof typeof usage];
  const arity = form ? form.split(' ').length - 2 : 0;
  if (!form || !target || rest.length < arity || (action !== 'send' && rest.length > arity))
    throw new UsageError(`Usage: herald chat ${form ?? Object.values(usage).join(' | ')}`);
  const room = client.chat(
    target,
    flags.title ? { title: flags.title, members: flags.member } : {},
  );
  const print = (human: string, value: unknown) =>
    io.out(flags.json ? JSON.stringify(value) : human);
  switch (action) {
    case 'read': {
      const messages = await room.read({ after: flags.after, limit: flags.limit });
      print(messages.map(format.chatLine).join('\n') || 'No messages.', messages);
      return 0;
    }
    case 'send': {
      const text = rest.join(' ');
      const files = [];
      for (const path of flags.attach || []) files.push(await uploadPath(client, path));
      const sent = await room.send({
        text,
        as: flags.as,
        replyTo: flags.replyTo,
        files,
        summary: flags.summary,
      });
      print(sent.id, sent);
      return 0;
    }
    case 'wait': {
      const message = await room.wait({ timeout: flags.timeout });
      print(format.chatLine(message), message);
      return 0;
    }
    case 'react':
      await room.react(rest[0]!, rest[1]!, flags.remove);
      break;
    case 'edit':
      await room.edit(rest[0]!, rest.slice(1).join(' '));
      break;
    case 'pin':
      await room.pin(rest[0]!, flags.remove);
      break;
    case 'settings': {
      const settings = { ...(await room.settings()), looping: await room.looping() };
      print(
        `context  ${settings.context} messages\nloop     ${settings.loop}${settings.looping ? ' (reached: stay quiet)' : ''}`,
        settings,
      );
      return 0;
    }
    case 'members': {
      const change = flags.member ?? [];
      const members = change.length
        ? await (flags.remove ? room.remove(...change) : room.add(...change))
        : (await room.card()).view.members;
      print(members.join('\n') || 'No members.', members);
      return 0;
    }
    case 'leave':
      await room.leave();
      print('Left the chat.', { ok: true });
      return 0;
  }
  print(rest[0]!, { id: rest[0] });
  return 0;
}
