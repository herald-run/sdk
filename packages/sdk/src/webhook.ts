import { createHmac, timingSafeEqual } from 'node:crypto';
import type { PanelEventDelivery } from './schema/index.js';
/** Checks a signed `panel.event` webhook (a wake) and returns its body; lease the panel next. */
export function verifyWebhook(
  body: string,
  timestamp: string,
  signature: string,
  secret: string,
  tolerance = 300,
): PanelEventDelivery {
  if (
    !/^\d+$/.test(timestamp) ||
    Math.abs(Date.now() / 1000 - Number(timestamp)) > tolerance ||
    !Number.isFinite(tolerance) ||
    tolerance < 0 ||
    !/^[a-f0-9]{64}$/i.test(signature)
  )
    throw new Error('Invalid or stale webhook.');
  const expected = createHmac('sha256', secret)
    .update(timestamp + '.' + body)
    .digest();
  const actual = Buffer.from(signature, 'hex');
  if (actual.length !== expected.length || !timingSafeEqual(actual, expected))
    throw new Error('Invalid webhook signature.');
  const event = JSON.parse(body);
  if (
    event?.type !== 'panel.event' ||
    typeof event.id !== 'string' ||
    typeof event.panel !== 'string'
  )
    throw new Error('Invalid webhook event.');
  return event;
}
