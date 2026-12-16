import { describe, expect, it } from 'vitest';
import { regionFilterSchema } from './board';
import {
  cardRouteSchema,
  claimSchema,
  memberPrefsSchema,
  routingPolicySchema,
  workingHoursSchema,
} from './team';

const ok = (schema: { safeParse: (v: unknown) => { success: boolean } }, v: unknown) =>
  schema.safeParse(v).success;
const level = { ask: 'all', how: 'turns', wait: 600 };

describe('routing policy', () => {
  it('fills defaults and takes the Everyone policy', () => {
    expect(routingPolicySchema.parse({ levels: [] })).toEqual({
      levels: [],
      repeat: 0,
      finally: 'everyone',
    });
    expect(routingPolicySchema.parse({ levels: [level] }).levels[0].then).toBe('level');
  });
  it('takes every old policy shape, field by field', () => {
    const old = {
      levels: [
        { ask: ['h:a', 'h:b'], how: 'all', then: 'level', wait: 180, release: 900 },
        { ask: 'all', how: 'turns', then: 'person', wait: 60 },
        { ask: ['h:a'], how: 'least', then: 'level', wait: 3600 },
      ],
      repeat: 0,
      finally: 'stop',
    };
    expect(routingPolicySchema.parse(old)).toEqual(old);
  });
  it('enforces the limits', () => {
    const policy = (p: object) => ({ levels: [level], ...p });
    expect(ok(routingPolicySchema, policy({ levels: Array(6).fill(level) }))).toBe(false);
    expect(ok(routingPolicySchema, policy({ repeat: 10 }))).toBe(false);
    expect(ok(routingPolicySchema, policy({ finally: 'later' }))).toBe(false);
    expect(ok(routingPolicySchema, policy({ levels: [{ ...level, wait: 59 }] }))).toBe(false);
    expect(ok(routingPolicySchema, policy({ levels: [{ ...level, release: 86_401 }] }))).toBe(
      false,
    );
    expect(ok(routingPolicySchema, policy({ levels: [{ ...level, ask: [] }] }))).toBe(false);
    expect(
      ok(routingPolicySchema, policy({ levels: [{ ...level, then: 'person', how: 'all' }] })),
    ).toBe(false);
    const long = { ...level, wait: 50_000 };
    expect(ok(routingPolicySchema, policy({ levels: [long, long] }))).toBe(false);
  });
});

describe('members and claims', () => {
  const hours = { zone: 'Europe/Berlin', windows: [{ days: [1, 2], from: '22:00', to: '06:00' }] };
  it('checks working hours', () => {
    expect(workingHoursSchema.parse(hours)).toEqual(hours);
    expect(ok(workingHoursSchema, { ...hours, zone: 'Mars/Base' })).toBe(false);
    expect(ok(workingHoursSchema, { zone: 'UTC', windows: [] })).toBe(false);
    expect(
      ok(workingHoursSchema, { zone: 'UTC', windows: [{ days: [7], from: '09:00', to: '17:00' }] }),
    ).toBe(false);
    expect(
      ok(workingHoursSchema, { zone: 'UTC', windows: [{ days: [1], from: '09:00', to: '09:00' }] }),
    ).toBe(false);
  });
  it('takes partial member prefs, with hours cleared by null', () => {
    expect(memberPrefsSchema.parse({ hours: null })).toEqual({ hours: null });
    expect(
      ok(memberPrefsSchema, { away: true, until: '2030-01-01T00:00:00Z', notify: 'mine' }),
    ).toBe(true);
    expect(ok(memberPrefsSchema, {})).toBe(false);
    expect(ok(memberPrefsSchema, { notify: 'some' })).toBe(false);
  });
  it('round-trips claims and routes', () => {
    const claim = {
      by: 'h:a',
      at: '2030-01-01T00:00:00.000Z',
      from: 'h:b',
      until: '2030-01-01T01:00:00.000Z',
    };
    expect(claimSchema.parse(claim)).toEqual(claim);
    const route = {
      asking: ['h:a'],
      turn: 'h:a',
      next: '2030-01-01T00:10:00.000Z',
      everyone: true,
      waiting: true,
    };
    expect(cardRouteSchema.parse(route)).toEqual(route);
    expect(ok(cardRouteSchema, { asking: [], everyone: false })).toBe(false);
    expect(ok(claimSchema, { at: claim.at })).toBe(false);
  });
});

describe('workspace filter', () => {
  it('takes 1 to 20 workspace IDs', () => {
    expect(regionFilterSchema.parse({ workspace: ['w1'] })).toEqual({ workspace: ['w1'] });
    expect(ok(regionFilterSchema, { workspace: [] })).toBe(false);
    expect(
      ok(regionFilterSchema, { workspace: Array.from({ length: 21 }, (_, i) => `w${i}`) }),
    ).toBe(false);
  });
});
