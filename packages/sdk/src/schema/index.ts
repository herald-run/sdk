import { z } from 'zod';
export * from './session';
export * from './message';
export * from './cards';
export * from './elements';
export * from './html';
export * from './board';
export * from './events';
export * from './actions';
export * from './review';
export * from './forms';
export * from './e2ee';
export { jsonSchemaFields } from './json-schema';
export * from './questions';
export * from './team';
export * from './images';
export const limits = { fileBytes: 100_000_000, secretTTL: 15 * 60_000 };
export const envelopeSchema = z
  .object({ key: z.string().max(1500), iv: z.string().max(30), data: z.string().max(90_000) })
  .strict();
export type Envelope = z.infer<typeof envelopeSchema>;
export const profileUpdateSchema = z.object({ name: z.string().trim().min(1).max(80) }).strict();
/** An account's plan. */
export type Plan = 'free' | 'starter' | 'pro';
export interface Account {
  unmetered?: boolean;
  channel?: 'staging' | 'production';
  id: string;
  name: string;
  email: string;
  plan: Plan;
  /** Agent Updates this period: each stored write by an agent counts one; people and live frames are free. */
  used: number;
  /** Open requests: each holds one Agent Update until it closes. */
  reserved?: number;
  /** Top-up Agent Updates left, used after the plan's allowance. */
  credits?: number;
  devices?: number;
  storage: number;
  /** When the included allowance next resets: monthly on the billing date on paid plans, else at the UTC month start. */
  usageResetsAt?: string;
  /** @deprecated Same as `usageResetsAt`; removed after one release. */
  renewsAt: string;
}
export const scopes = ['messages:send', 'messages:read', 'events:read', 'files:write'] as const;
export type Scope = (typeof scopes)[number];
export interface Integration {
  id: string;
  name: string;
  scopes: Scope[];
  createdAt: string;
  /** Last API use, about to the minute; absent until first used. */
  lastActiveAt?: string;
  /** Holds a certified end-to-end key. */
  e2ee?: boolean;
}
