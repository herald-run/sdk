import { z } from 'zod';
// Team workspaces: routing policies, member preferences and request claims.

const member = z.string().min(1).max(200);
export const routingHows = ['all', 'turns', 'least'] as const;
/**
 * One escalation level. `ask` is everyone or chosen members; `how` asks them all at once, the one
 * asked longest ago (`turns`) or the one with the fewest open claims (`least`). With `then:
 * 'person'`, a level tries each of its members once before moving on. `wait` is the seconds
 * before the next step; `release` the seconds after which a claim made at this level is released.
 */
export const routingLevelSchema = z
  .object({
    ask: z.union([z.literal('all'), z.array(member).min(1).max(100)]),
    how: z.enum(routingHows),
    then: z.enum(['level', 'person']).default('level'),
    wait: z.number().int().min(60).max(86_400),
    release: z.number().int().min(60).max(86_400).optional(),
  })
  .strict()
  .refine(
    (l) => l.then === 'level' || l.how !== 'all',
    "`then: 'person'` needs how `turns` or `least`.",
  );
export type RoutingLevel = z.infer<typeof routingLevelSchema>;
/** A workspace's escalation policy; requests copy it when they are created. No levels asks everyone. */
export const routingPolicySchema = z
  .object({
    levels: z.array(routingLevelSchema).max(5),
    /** Times the levels run again after the last one. */
    repeat: z.number().int().min(0).max(9).default(0),
    /** After the last level: ask every available member once, or stop. */
    finally: z.enum(['everyone', 'stop']).default('everyone'),
  })
  .strict()
  .refine(
    (p) => p.levels.reduce((sum, l) => sum + l.wait, 0) <= 86_400,
    'One pass runs for at most 24 hours.',
  );
export type RoutingPolicy = z.infer<typeof routingPolicySchema>;
export type RoutingPolicyInput = z.input<typeof routingPolicySchema>;
/** `GET`/`PUT /workspaces/:id/routing`: the policy, and levels that would ask no one. */
export interface RoutingPolicyView extends RoutingPolicy {
  warnings: { level: number; code: 'NO_TARGETS' }[];
}
const clock = z.string().regex(/^([01]\d|2[0-3]):[0-5]\d$/, 'Use HH:MM times.');
const zone = (tz: string) => {
  try {
    new Intl.DateTimeFormat('en-US', { timeZone: tz });
    return true;
  } catch {
    return false;
  }
};
/** Weekly windows in an IANA zone; `to` before `from` runs past midnight. Days: 0 = Sunday. */
export const workingHoursSchema = z
  .object({
    zone: z.string().min(1).max(64).refine(zone, 'Unknown time zone.'),
    windows: z
      .array(
        z
          .object({
            days: z.array(z.number().int().min(0).max(6)).min(1).max(7),
            from: clock,
            to: clock,
          })
          .strict()
          .refine((w) => w.from !== w.to, 'A window needs different from and to times.'),
      )
      .min(1)
      .max(14),
  })
  .strict();
export type WorkingHours = z.infer<typeof workingHoursSchema>;
/** Which cards in a team workspace notify a member: all, only those that reach them, or none. */
export const notifyLevels = ['all', 'mine', 'off'] as const;
export type NotifyLevel = (typeof notifyLevels)[number];
export const memberStatuses = ['available', 'away', 'off_hours'] as const;
export type MemberStatus = (typeof memberStatuses)[number];
/** `PATCH /members/me`: any of away (until a time, else until turned off), hours (`null` clears) and notify. */
export const memberPrefsSchema = z
  .object({
    away: z.boolean(),
    until: z.string().datetime(),
    hours: workingHoursSchema.nullable(),
    notify: z.enum(notifyLevels),
  })
  .partial()
  .strict()
  .refine((v) => Object.keys(v).length > 0, 'Provide away, until, hours or notify.');
export type MemberPrefsInput = z.infer<typeof memberPrefsSchema>;
/** `GET`/`PATCH /members/me`. */
export interface MemberPrefs {
  away: boolean;
  until?: string;
  hours: WorkingHours | null;
  notify: NotifyLevel;
  status: MemberStatus;
}
/** Who is on a request: set by `POST /cards/:id/claim`; `from` is who assigned it. */
export const claimSchema = z
  .object({
    by: member,
    at: z.string().datetime(),
    from: member.optional(),
    /** When the claim is released if it is still open. */
    until: z.string().datetime().optional(),
  })
  .strict();
export type Claim = z.infer<typeof claimSchema>;
/** `POST /cards/:id/claim`: a permitted member names who gets it; omitted, the caller claims it. */
export const claimInputSchema = z.object({ user: member.optional() }).strict();
export type ClaimInput = z.infer<typeof claimInputSchema>;
/** Where a routed request stands: who was asked, whose turn it is, and the next step. */
export const cardRouteSchema = z
  .object({
    asking: z.array(member),
    turn: member.optional(),
    next: z.string().datetime().optional(),
    /** The step at `next` asks every available person ("Everyone at 14:20"), not one. */
    everyone: z.literal(true).optional(),
    /** Nobody is available; the request waits for the first member who will be. */
    waiting: z.literal(true).optional(),
  })
  .strict();
export type CardRoute = z.infer<typeof cardRouteSchema>;
/** @deprecated The removed `PUT /members/me/availability` (410 `GONE`); use `memberPrefsSchema`. */
export const memberAvailabilitySchema = z
  .object({ away: z.boolean(), until: z.string().datetime().optional() })
  .strict();
export type MemberAvailability = z.infer<typeof memberAvailabilitySchema>;
