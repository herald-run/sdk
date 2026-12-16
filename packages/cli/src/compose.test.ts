import { expect, it } from 'vitest';
import {
  actionSpec,
  composeCard,
  fieldSpec,
  outputs,
  parseCsv,
  sizeSpec,
  titleCase,
} from './compose';

it('parses CSV with quotes, doubled quotes, CRLF and embedded newlines', () => {
  expect(parseCsv('a,"b, c"\r\n"say ""hi""","two\nlines"\n\n')).toEqual([
    ['a', 'b, c'],
    ['say "hi"', 'two\nlines'],
  ]);
  expect(parseCsv('x\ny')).toEqual([['x'], ['y']]);
  expect(() => parseCsv('"open')).toThrow('unterminated');
});
it('parses field and action specs', () => {
  expect(titleCase('api_key')).toBe('Api Key');
  expect(titleCase('githubToken')).toBe('Github Token');
  expect(fieldSpec('token:secret:GitHub token')).toMatchObject({
    id: 'token',
    type: 'secret',
    label: 'GitHub token',
    required: true,
    maxLength: 16000,
  });
  expect(fieldSpec('kube?:secret-file')).toMatchObject({
    id: 'kube',
    type: 'file',
    secret: true,
    maxItems: 1,
    label: 'Kube',
    required: false,
  });
  expect(fieldSpec('env:multiselect:Env:a, b=Bee').options).toEqual([
    { value: 'a', label: 'a' },
    { value: 'b', label: 'Bee' },
  ]);
  for (const bad of ['x', 'x:bogus', 'x:select', 'x:text:X:a', '1x:text'])
    expect(() => fieldSpec(bad)).toThrow(`--field ${bad}:`);
  expect(actionSpec('ship:Ship it')).toEqual({ id: 'ship', label: 'Ship it', values: {} });
  expect(actionSpec('skip_it').label).toBe('Skip It');
});
it('maps --out to secret and file fields', () => {
  const one = [fieldSpec('note:text'), fieldSpec('token:secret')];
  expect(outputs(['/tmp/t'], one, true)).toEqual([{ field: 'token', path: '/tmp/t' }]);
  const two = [...one, fieldSpec('logs?:file')];
  expect(() => outputs(['/tmp/t'], two, false)).toThrow('exactly one');
  expect(() => outputs(['note=/tmp/n'], two, false)).toThrow('no secret or file field');
  expect(() => outputs(['logs=/tmp/l'], two, true)).toThrow('Secret fields need --out: token');
  expect(() => outputs(['token=/a', 'token=/b'], two, true)).toThrow('one --out');
  expect(outputs(['logs=/tmp/l', 'token=/tmp/t'], two, true)).toHaveLength(2);
});
const stdin = async () => '';
it('refuses flag actions with a required field', async () => {
  const flags = { field: ['env:select:Env:a,b'], action: ['ship'] };
  await expect(composeCard(flags, undefined, true, stdin)).rejects.toThrow('every field optional');
  const ok = await composeCard(
    { ...flags, field: ['env?:select:Env:a,b'] },
    undefined,
    true,
    stdin,
  );
  expect(ok.input.actions).toHaveLength(1);
});
it('composes a message, or a request when asked or given choices', async () => {
  const note = await composeCard(
    { title: 'Hi', size: '4x2', tag: ['ops'] },
    undefined,
    false,
    stdin,
  );
  expect(note).toMatchObject({
    request: false,
    input: { title: 'Hi', size: { w: 4, h: 2 }, tags: ['ops'] },
  });
  const ask = await composeCard({ title: 'Ship?' }, undefined, true, stdin);
  expect(ask.request).toBe(true);
  expect(ask.fields.map((f) => f.id)).toEqual(['reply']);
  const pick = await composeCard({ choice: ['a', 'b'], deadline: '1h' }, undefined, false, stdin);
  expect(pick).toMatchObject({ request: true, input: { choices: ['a', 'b'], deadline: 3600 } });
  expect(() => sizeSpec('big')).toThrow('4x2');
});
it('adds a comments field for --annotate and uploads a shared PDF once', async () => {
  const draft = await composeCard(
    { annotate: ['/tmp/plan.pdf'], file: ['/tmp/plan.pdf'], action: ['ok'] },
    undefined,
    true,
    stdin,
  );
  const [pdf, ...rest] = draft.input.files!;
  expect(rest).toEqual([]);
  expect(pdf).toMatchObject({ name: 'plan.pdf', type: 'application/pdf' });
  expect(draft.fields.map((f) => [f.id, f.type])).toEqual([['comments', 'annotations']]);
  for (const annotate of [['/tmp/a.png'], ['/tmp/a.pdf', '/tmp/b.pdf']])
    await expect(composeCard({ annotate }, undefined, false, stdin)).rejects.toThrow(/PDF|once/);
});
