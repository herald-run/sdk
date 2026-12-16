// A minimal agent: it shows in the Agents view and replies to each message people send it.
import { Herald } from '@herald-run/sdk';

const herald = new Herald();
const agent = await herald.agents.register('example', {
  name: 'Example agent',
  about: 'Repeats what it is told.',
  chat: true,
});
console.log('Listening for messages (Ctrl+C stops)');
for (;;) {
  const message = await agent.chat.wait();
  await agent.set('working');
  await agent.chat.send({ text: `You said: ${message.text}`, as: 'example' });
  await agent.set('idle');
}
