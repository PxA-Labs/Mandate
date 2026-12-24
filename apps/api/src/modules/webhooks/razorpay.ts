import { createHash } from 'node:crypto';
import type { FastifyInstance } from 'fastify';
import { z } from 'zod';
import type { Db } from '../../db/db.js';
import type { PaymentGateway } from '../purchases/ports.js';
import type { PurchaseService } from '../purchases/service.js';

const OrderIdSchema = z.string().regex(/^order_[A-Za-z0-9]{1,64}$/);
const PaymentIdSchema = z.string().regex(/^pay_[A-Za-z0-9]{1,64}$/);

/** The fields we read. Everything else in the event is stored for forensics but never trusted. */
const WebhookBodySchema = z.object({
  event: z.string().regex(/^[a-z][a-z0-9_.]{2,63}$/),
  payload: z.record(z.string(), z.unknown()),
});

interface Entity {
  id: string;
  order_id?: string;
}

function entityOf(payload: Record<string, unknown>, kind: 'payment' | 'order'): Entity | undefined {
  const raw = payload[kind];
  if (typeof raw !== 'object' || raw === null) return undefined;
  const entity = (raw as Record<string, unknown>)['entity'];
  if (typeof entity !== 'object' || entity === null) return undefined;
  const id = (entity as Record<string, unknown>)['id'];
  const orderId = (entity as Record<string, unknown>)['order_id'];
  if (typeof id !== 'string') return undefined;
  return { id, ...(typeof orderId === 'string' ? { order_id: orderId } : {}) };
}

/**
 * Which Razorpay order an event is about: order.paid carries payload.order.entity.id; payment.* events carry
 * payload.payment.entity.order_id. The event's own status or amount is never read for money state.
 */
export function providerOrderIdOf(eventType: string, payload: Record<string, unknown>): string | undefined {
  if (eventType === 'order.paid') return OrderIdSchema.safeParse(entityOf(payload, 'order')?.id).data;
  if (eventType.startsWith('payment.')) {
    const order = entityOf(payload, 'payment')?.order_id;
    return OrderIdSchema.safeParse(order).data;
  }
  return undefined;
}

/**
 * The stable identity of a delivery. Razorpay's x-razorpay-event-id header differs per delivery attempt, so
 * the dedupe key is derived from the event itself: "event type : entity id". A replayed payment.captured for
 * the same payment is the same key, whatever header it arrives with.
 */
export function providerEventIdOf(eventType: string, payload: Record<string, unknown>): string | undefined {
  if (eventType === 'order.paid') {
    const id = OrderIdSchema.safeParse(entityOf(payload, 'order')?.id).data;
    return id === undefined ? undefined : `${eventType}:${id}`;
  }
  if (eventType.startsWith('payment.')) {
    const id = PaymentIdSchema.safeParse(entityOf(payload, 'payment')?.id).data;
    return id === undefined ? undefined : `${eventType}:${id}`;
  }
  return undefined;
}

export type WebhookOutcome =
  | { status: 200; result: 'processed' | 'duplicate' | 'ignored' }
  | { status: 400; result: 'malformed' }
  | { status: 401; result: 'unverified' }
  | { status: 503; result: 'verification_unavailable' | 'processing_failed' };

/**
 * Razorpay webhooks. The order of checks matters:
 * 1. Verify the HMAC-SHA256 signature over the raw body BEFORE parsing it (hard rule: the exact bytes decide).
 *    If the secret is missing, answer 503 so Razorpay redelivers later.
 * 2. Store the delivery; a redelivery of a known event is acknowledged without reprocessing (idempotent:
 *    a replayed event must never double-fulfill).
 * 3. Unverified deliveries are stored for forensics, keyed by the hash of their raw body, and never acted on.
 * 4. A verified event only triggers reconcile(), which reads the order from Razorpay. The webhook is the
 *    source of truth over UI callbacks; the event's own payload is never trusted for money state.
 */
export class RazorpayWebhookHandler {
  readonly #db: Db;
  readonly #payments: PaymentGateway;
  readonly #purchases: PurchaseService;

  constructor(deps: { db: Db; payments: PaymentGateway; purchases: PurchaseService }) {
    this.#db = deps.db;
    this.#payments = deps.payments;
    this.#purchases = deps.purchases;
  }

  async handle(headers: Readonly<Record<string, string | string[] | undefined>>, rawBody: string): Promise<WebhookOutcome> {
    let verified: boolean;
    try {
      verified = await this.#payments.verifyWebhook(headers, rawBody);
    } catch {
      return { status: 503, result: 'verification_unavailable' };
    }

    // Best-effort parse: the event identity comes from the payload, but it is only a dedupe key, never money
    // state. A forged payload can at worst collide with a real event's key, which ignores a payment (safe),
    // never creates one.
    let body: unknown;
    try {
      body = JSON.parse(rawBody);
    } catch {
      body = undefined;
    }
    const parsedBody = body === undefined ? undefined : WebhookBodySchema.safeParse(body);
    const parsed = parsedBody?.success ? parsedBody.data : undefined;
    const providerEventId = parsed === undefined ? undefined : providerEventIdOf(parsed.event, parsed.payload);
    const storeKey = providerEventId ?? `unverified:${createHash('sha256').update(rawBody).digest('hex')}`;

    if (!verified) {
      // Forensics only. Keyed by the event identity when it can be read, so a later genuine delivery of the
      // same event can never be "upgraded" into a processed one by redelivering it with a valid signature.
      await this.#store(storeKey, parsed?.event ?? 'unknown', body ?? { unparsed: true }, false, 'IGNORED');
      return { status: 401, result: 'unverified' };
    }
    if (body === undefined || parsed === undefined) return { status: 400, result: 'malformed' };
    const event = parsed;

    if (providerEventId === undefined) {
      // A verified event whose shape we do not read: acknowledge it so Razorpay stops redelivering.
      await this.#store(storeKey, event.event, body, true, 'IGNORED');
      return { status: 200, result: 'ignored' };
    }

    const inserted = await this.#store(providerEventId, event.event, body, true, 'RECEIVED');
    let webhookEventId = inserted;
    if (!webhookEventId) {
      // A redelivery. Only a verified event whose processing failed or never finished is worth another try.
      const existing = await this.#db.query<{ id: string; processing_state: string; signature_verified: boolean }>(
        "SELECT id, processing_state, signature_verified FROM webhook_event WHERE provider = 'razorpay' AND provider_event_id = $1",
        [providerEventId],
      );
      const row = existing.rows[0];
      if (!row?.signature_verified || !verified || (row.processing_state !== 'FAILED' && row.processing_state !== 'RECEIVED')) {
        return { status: 200, result: 'duplicate' };
      }
      webhookEventId = row.id;
    }

    const providerOrderId = providerOrderIdOf(event.event, event.payload);
    const requestId = providerOrderId === undefined ? undefined : await this.#purchases.requestForProviderOrder(providerOrderId);
    if (requestId === undefined) {
      await this.#setState(webhookEventId, 'IGNORED');
      return { status: 200, result: 'ignored' };
    }

    try {
      await this.#purchases.reconcile(requestId);
    } catch {
      // Stored as FAILED; Razorpay redelivers on 5xx and the redelivery is processed again.
      // reconcileUnknown() is the backstop if Razorpay gives up.
      await this.#setState(webhookEventId, 'FAILED');
      return { status: 503, result: 'processing_failed' };
    }
    await this.#setState(webhookEventId, 'PROCESSED');
    return { status: 200, result: 'processed' };
  }

  /** Returns the row id when the delivery was new, undefined when it was a duplicate. */
  async #store(
    providerEventId: string,
    eventType: string,
    payload: unknown,
    signatureVerified: boolean,
    state: 'RECEIVED' | 'IGNORED',
  ): Promise<string | undefined> {
    const inserted = await this.#db.query<{ id: string }>(
      `INSERT INTO webhook_event (provider, provider_event_id, event_type, payload, signature_verified, processing_state)
       VALUES ('razorpay', $1, $2, $3, $4, $5)
       ON CONFLICT (provider, provider_event_id) DO NOTHING RETURNING id`,
      [providerEventId, eventType, JSON.stringify(payload), signatureVerified, state],
    );
    return inserted.rows[0]?.id;
  }

  async #setState(id: string, state: 'PROCESSED' | 'FAILED' | 'IGNORED'): Promise<void> {
    await this.#db.query('UPDATE webhook_event SET processing_state = $2 WHERE id = $1', [id, state]);
  }
}

export function razorpayWebhookRoutes(handler: RazorpayWebhookHandler) {
  return (app: FastifyInstance): void => {
    // Signature verification needs the exact bytes Razorpay signed, so this route parses its own body as a
    // string. The handler verifies the signature against it before parsing.
    app.addContentTypeParser('application/json', { parseAs: 'string' }, (_request, body, done) => done(null, body));
    app.post('/webhooks/razorpay', async (request, reply) => {
      const outcome = await handler.handle(request.headers, typeof request.body === 'string' ? request.body : '');
      if (outcome.status !== 200) request.log.warn({ result: outcome.result }, 'razorpay webhook not processed');
      return reply.status(outcome.status).send({ result: outcome.result });
    });
  };
}
