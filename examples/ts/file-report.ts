// Sends a file as a report: upload it, then attach it to a message card.
import { readFile } from 'node:fs/promises';
import { basename } from 'node:path';
import { Herald } from '@herald-run/sdk';

const path = process.argv[2];
if (!path) throw new Error('Usage: node file-report.ts <file>');
const herald = new Herald();
const file = await herald.upload(basename(path), await readFile(path), 'application/pdf');
const card = await herald.send({
  title: 'Nightly report',
  body: 'The report is attached.',
  files: [file],
});
console.log(card.id);
