// Asks for an approval and exits 0 only when approved.
import { Herald } from '@herald-run/sdk';

const herald = new Herald();
const answer = await herald.ask(
  { title: 'Deploy to production?', body: 'The checks passed.', actions: ['Approve', 'Reject'] },
  { timeout: 600 },
);
console.log(answer.action);
process.exit(answer.action === 'Approve' ? 0 : 1);
