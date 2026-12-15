import { describe, expect, it } from 'vitest';
import { fieldsSchema, messageDraft, requestDraft, validateAnswers, type Field } from './index';
import { createKeys, seal, unseal } from './crypto';
describe('form boundaries', () => {
  const choice: Field = {
    id: 'environment',
    label: 'Environment',
    type: 'select',
    required: true,
    options: [{ value: 'staging', label: 'Staging' }],
  };
  it('rejects undeclared fields and forged choice values', () => {
    expect(
      validateAnswers([choice], { environment: 'production', injected: 'yes' }),
    ).toHaveProperty('environment');
    expect(validateAnswers([choice], { injected: 'yes' })).toHaveProperty('injected');
    expect(validateAnswers([choice], { environment: 'staging' })).toEqual({});
  });
  it('rejects duplicate fields and takes secret fields without a requester key', () => {
    expect(fieldsSchema.safeParse([choice, choice]).success).toBe(false);
    expect(
      requestDraft({ title: 'Key', fields: [{ id: 'key', label: 'Key', type: 'secret' }] }).state
        .fields,
    ).toHaveLength(1);
  });
  it('encrypts long secrets for only the requesting key', async () => {
    const a = await createKeys();
    const b = await createKeys();
    const text = 'a secret credential '.repeat(1000);
    const envelope = await seal(text, a.publicKey);
    expect(JSON.stringify(envelope)).not.toContain('credential');
    expect(await unseal(envelope, a.privateKey)).toBe(text);
    await expect(unseal(envelope, b.privateKey)).rejects.toThrow();
  });
  it('keeps secret offers to a title and body', () => {
    expect(messageDraft({ title: 'Key', secret: true })).toMatchObject({
      type: 'message',
      secret: true,
    });
    for (const extra of [
      { fields: [{ id: 'a', label: 'A', type: 'text' }] },
      { actions: [{ id: 'ok', label: 'OK', values: {} }] },
    ])
      expect(() => messageDraft({ title: 'Key', secret: true, ...extra } as never)).toThrow();
  });
});
