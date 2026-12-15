import { describe, expect, it } from 'vitest';
import {
  defaultAnswers,
  requestTypeSchema,
  panelStateSchemaFor,
  requestTypeFields,
  sessionRequest,
  validateRequestValues,
} from './index';
import example from '../../fixtures/session-destination.json';

describe('registered session requests', () => {
  const type = requestTypeSchema.parse(example.types[0]);
  const launcher = (t: unknown) =>
    panelStateSchemaFor('launcher').safeParse({ title: 'Runner', data: { types: [t] } }).success;
  it('supports prompt-only registrations and validates prompts on the same contract', () => {
    const simple = requestTypeSchema.parse({ id: 'new', label: 'New Session', kind: 'session' });
    expect(requestTypeFields(simple).map((field) => field.id)).toEqual(['prompt']);
    expect(validateRequestValues(simple, { prompt: '   ' })).toHaveProperty('prompt');
    expect(
      validateRequestValues(simple, { prompt: 'Investigate a bug', model: 'unregistered' }),
    ).toHaveProperty('model');
    expect(validateRequestValues(simple, { prompt: 'Investigate a bug' })).toEqual({});
  });
  it('delivers declared mode, model, effort and selected command arguments without shell interpolation', () => {
    const values = {
      ...defaultAnswers(requestTypeFields(type)),
      prompt: 'Review the changes',
      model: 'balanced',
      effort: 'high',
      command: 'review',
      argument_base: 'main; echo untrusted',
      argument_focus: ['tests'],
      workspace: 'repo-a',
    };
    expect(validateRequestValues(type, values)).toEqual({});
    expect(sessionRequest(type, values)).toEqual({
      prompt: 'Review the changes',
      modes: { permission: 'ask' },
      model: 'balanced',
      effort: 'high',
      command: { id: 'review', arguments: { base: 'main; echo untrusted', focus: ['tests'] } },
    });
    expect(validateRequestValues(type, { ...values, command: 'investigate' })).toHaveProperty(
      'argument_base',
    );
    expect(
      validateRequestValues(type, { ...values, mode_permission: 'unregistered' }),
    ).toHaveProperty('mode_permission');
    expect(validateRequestValues(type, { ...values, command: 'unknown' })).toHaveProperty(
      'command',
    );
  });
  it('rejects conflicting registrations, invalid defaults and out-of-bounds attachments', () => {
    const wrap = (session: unknown, fields: unknown[] = []) => ({
      id: 'new',
      label: 'New',
      kind: 'session',
      session,
      fields,
    });
    expect(launcher(wrap({}))).toBe(true);
    expect(launcher(wrap({}, [{ id: 'prompt', label: 'Override', type: 'text' }]))).toBe(false);
    expect(
      launcher(
        wrap({ model: { label: 'Model', default: 'x', options: [{ value: 'y', label: 'Y' }] } }),
      ),
    ).toBe(false);
    expect(
      launcher(
        wrap({
          commands: [
            {
              id: 'secret',
              label: 'Secret',
              arguments: [{ id: 'token', label: 'Token', type: 'secret' }],
            },
          ],
        }),
      ),
    ).toBe(false);
    expect(
      validateRequestValues(type, {
        prompt: 'Hello',
        attachments: Array.from({ length: 6 }, () => crypto.randomUUID()),
      }),
    ).toHaveProperty('attachments');
    expect(
      validateRequestValues(type, { prompt: 'Hello', attachments: ['file:///private/token'] }),
    ).toHaveProperty('attachments');
  });
});
