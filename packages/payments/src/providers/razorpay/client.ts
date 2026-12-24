import { createHmac, timingSafeEqual } from 'node:crypto';
import { type Money, MoneySchema } from '@mandate/shared';
import { z } from 'zod';
import { type RazorpayConfig, RazorpayConfigError } from './config.js';
import { PaymentError, codeForStatus } from './errors.js';
import {
  ErrorBodySchema,
  type OrderResponse,
  OrderListResponseSchema,
  OrderResponseSchema,
  type PaymentResponse,
  PaymentListResponseSchema,
  PaymentResponseSchema,
} from './schemas.js';

export type FetchLike = (url: string, init: RequestInit) => Promise<Response>;

export interface RazorpayClientOptions {
  config: RazorpayConfig;
  fetch?: FetchLike;
}

/** The receipt is our idempotency key: 1-40 chars of [A-Za-z0-9_-]. */
const ReceiptSchema = z.string().regex(/^[A-Za-z0-9_-]{1,40}$/);
const OrderIdSchema = z.string().regex(/^order_[A-Za-z0-9]{1,64}$/);
const PaymentIdSchema = z.string().regex(/^pay_[A-Za-z0-9]{1,64}$/);

export interface CreateOrderInput {
  /** Integer paise, INR only. */
  amount: Money;
  /** The receipt: unique per merchant. A repeat with the same receipt reuses the order, never double-creates. */
  idempotencyKey: string;
  /** The policy decision (or its approval) that authorizes this order. */
  reference: string;
  description?: string;
  /** Carried on the order for reconciliation and audit: {requestId, quoteId, policyDecisionId}. */
  notes?: Readonly<Record<string, string>>;
}

export interface CaptureOrSettleInput {
  providerOrderId: string;
  /** The payment the caller knows about (e.g. from a checkout callback), when it knows one. */
  providerPaymentId?: string;
  idempotencyKey: string;
  expected: Money;
}

export interface RefundInput {
  providerOrderId: string;
  providerPaymentId: string;
  amount: Money;
  idempotencyKey: string;
}

export interface RazorpayOrderSummary {
  id: string;
  status: OrderResponse['status'];
  amount: Money;
  receipt?: string;
  /** The captured payment, when one exists. */
  payment?: { id: string; status: PaymentResponse['status']; amount: Money };
}

interface SendOptions {
  body?: unknown;
  /** A transport failure or 5xx here leaves the outcome unknown: the caller must reconcile, never blindly retry. */
  movesMoney: boolean;
  /** A 400 that only means "this receipt already has an order" returns undefined instead of throwing. */
  tolerateDuplicateReceipt?: boolean;
}

/**
 * Thin REST client for the Razorpay Orders API. The only code in the repo that holds Razorpay credentials.
 * Test mode only. Payments auto-capture, so no capture call exists: settling means reading the provider's
 * own records and verifying order.status === 'paid' with payment.status === 'captured' for the exact amount.
 */
export class RazorpayClient {
  readonly #config: RazorpayConfig;
  readonly #fetch: FetchLike;

  constructor(options: RazorpayClientOptions) {
    this.#config = options.config;
    this.#fetch = options.fetch ?? ((url, init) => fetch(url, init));
  }

  /**
   * Creates an order with `receipt` as the idempotency key. Razorpay rejects a second order with the same
   * receipt, so the create is read-first: an order already created for this receipt is reused (amount checked),
   * and only a genuinely unseen receipt is POSTed. A failure between the two leaves the outcome unknown, and
   * the next attempt starts from the same receipt, so exactly one order can ever exist per key.
   */
  async createOrder(input: CreateOrderInput): Promise<RazorpayOrderSummary> {
    const receipt = ReceiptSchema.parse(input.idempotencyKey);
    const amount = expectInr(input.amount);

    const existing = await this.#orderByReceipt(receipt);
    if (existing) {
      assertSameAmount(existing, amount);
      return summarize(existing);
    }

    const raw = await this.#send('POST', '/v1/orders', {
      body: {
        amount: amount.amountMinor,
        currency: 'INR',
        receipt,
        notes: {
          reference: z.string().max(127).parse(input.reference),
          ...(input.description === undefined ? {} : { description: input.description.slice(0, 200) }),
          ...(input.notes ?? {}),
        },
      },
      movesMoney: true,
      tolerateDuplicateReceipt: true,
    });
    if (raw === undefined) {
      // Lost a race with a concurrent create using the same receipt: reuse the winner's order.
      const winner = await this.#orderByReceipt(receipt);
      if (winner) {
        assertSameAmount(winner, amount);
        return summarize(winner);
      }
      throw new PaymentError('UNKNOWN_OUTCOME');
    }
    const created = parseOrder(raw);
    assertSameAmount(created, amount);
    return summarize(created);
  }

  /**
   * Verifies the auto-captured payment and settles. Read-only: Razorpay captured the money when the buyer
   * paid, so this never charges anything. The provider's records alone decide; the caller's payment id is a
   * lookup hint, never money state.
   */
  async captureOrSettle(input: CaptureOrSettleInput): Promise<RazorpayOrderSummary> {
    const orderId = OrderIdSchema.parse(input.providerOrderId);
    const expected = expectInr(input.expected);
    const order = await this.#getOrder(orderId);
    if (order.status !== 'paid') throw new PaymentError('RAZORPAY_PAYMENT_NOT_CAPTURED', { code: order.status });
    const payment = await this.#capturedPayment(
      order,
      input.providerPaymentId === undefined ? undefined : PaymentIdSchema.parse(input.providerPaymentId),
    );
    if (payment === undefined) throw new PaymentError('RAZORPAY_PAYMENT_NOT_CAPTURED', { code: 'no_captured_payment' });
    assertCaptured(payment, order, expected);
    return summarize(order, payment);
  }

  /** Read-only and authoritative: the order plus its captured payment, when one exists. */
  async reconcile(providerOrderId: string): Promise<RazorpayOrderSummary> {
    const order = await this.#getOrder(OrderIdSchema.parse(providerOrderId));
    if (order.status !== 'paid') return summarize(order);
    const payment = await this.#capturedPayment(order);
    return summarize(order, payment);
  }

  /**
   * A deliberate stub: refunds must go through the policy engine and the audit trail before they are wired
   * here. Failing loudly beats silently wiring a money-moving call nothing audits.
   */
  refund(_input: RefundInput): Promise<{ providerRefundId: string }> {
    void _input;
    return Promise.reject(new PaymentError('RAZORPAY_REFUND_NOT_WIRED'));
  }

  /**
   * Webhook verification: HMAC-SHA256 over the exact raw body with RAZORPAY_WEBHOOK_SECRET, compared in
   * constant time. Throws when no secret is configured, so the caller answers non-2xx and Razorpay redelivers.
   */
  verifyWebhookSignature(rawBody: string, signature: string): boolean {
    const secret = this.#config.webhookSecret;
    if (secret === undefined) throw new RazorpayConfigError(['RAZORPAY_WEBHOOK_SECRET']);
    const expected = createHmac('sha256', secret.reveal()).update(rawBody, 'utf8').digest('hex');
    const given = /^[0-9a-f]{64}$/.test(signature) ? signature : '';
    return given !== '' && given.length === expected.length && timingSafeEqual(Buffer.from(expected, 'hex'), Buffer.from(given, 'hex'));
  }

  /** The order already created for this receipt, if any. The read is part of a money-moving sequence. */
  async #orderByReceipt(receipt: string): Promise<OrderResponse | undefined> {
    const raw = await this.#send('GET', `/v1/orders?receipt=${encodeURIComponent(receipt)}&count=1`, { movesMoney: true });
    const parsed = OrderListResponseSchema.safeParse(raw);
    if (!parsed.success) throw new PaymentError('RAZORPAY_BAD_RESPONSE');
    return parsed.data.items[0];
  }

  async #getOrder(orderId: string): Promise<OrderResponse> {
    const raw = await this.#send('GET', `/v1/orders/${orderId}`, { movesMoney: false });
    return parseOrder(raw);
  }

  /** The captured payment of a paid order: the one the caller named, or the captured attempt found by order id. */
  async #capturedPayment(order: OrderResponse, paymentId?: string): Promise<PaymentResponse | undefined> {
    if (paymentId !== undefined) {
      const raw = await this.#send('GET', `/v1/payments/${paymentId}`, { movesMoney: false });
      const parsed = PaymentResponseSchema.safeParse(raw);
      if (!parsed.success) throw new PaymentError('RAZORPAY_BAD_RESPONSE');
      const payment = parsed.data;
      if (payment.order_id !== undefined && payment.order_id !== order.id) throw new PaymentError('RAZORPAY_BAD_REQUEST', { code: 'payment_belongs_to_other_order' });
      return payment.status === 'captured' ? payment : undefined;
    }
    const raw = await this.#send('GET', `/v1/payments?order_id=${order.id}&count=100`, { movesMoney: false });
    const parsed = PaymentListResponseSchema.safeParse(raw);
    if (!parsed.success) throw new PaymentError('RAZORPAY_BAD_RESPONSE');
    return parsed.data.items.find((payment) => payment.status === 'captured');
  }

  /** Razorpay rejects a second create with the same receipt; that specific refusal means "reuse, do not create". */
  #isDuplicateReceipt(raw: unknown): boolean {
    const parsed = ErrorBodySchema.safeParse(raw);
    if (!parsed.success) return false;
    const text = `${parsed.data.error?.code ?? ''} ${parsed.data.error?.description ?? ''}`.toLowerCase();
    return text.includes('receipt');
  }

  async #send(method: 'GET' | 'POST', path: string, options: SendOptions): Promise<unknown> {
    const basic = Buffer.from(`${this.#config.keyId}:${this.#config.keySecret.reveal()}`).toString('base64');
    const headers: Record<string, string> = { Authorization: `Basic ${basic}`, 'Content-Type': 'application/json' };
    const init: RequestInit = { method, headers };
    if (options.body !== undefined) init.body = JSON.stringify(options.body);

    const response = await this.#request(`${this.#config.baseUrl}${path}`, init, options.movesMoney);
    if (!response.ok) {
      if (options.tolerateDuplicateReceipt && response.status === 400 && this.#isDuplicateReceipt(await readJson(response))) {
        return undefined;
      }
      const error = await toError(response);
      if (options.movesMoney && error.code === 'RAZORPAY_UNAVAILABLE') {
        throw new PaymentError('UNKNOWN_OUTCOME', error.details);
      }
      throw error;
    }
    return readJson(response);
  }

  async #request(url: string, init: RequestInit, movesMoney: boolean): Promise<Response> {
    try {
      return await this.#fetch(url, { ...init, signal: AbortSignal.timeout(this.#config.timeoutMs) });
    } catch {
      // Timeouts and network failures: the request may or may not have reached Razorpay.
      throw new PaymentError(movesMoney ? 'UNKNOWN_OUTCOME' : 'RAZORPAY_UNAVAILABLE');
    }
  }
}

/** Razorpay is INR-only here: amounts are integer paise. */
function expectInr(money: Money): Money {
  const parsed = MoneySchema.parse(money);
  if (parsed.currency !== 'INR') throw new PaymentError('RAZORPAY_BAD_REQUEST', { code: 'currency_not_inr' });
  return parsed;
}

function assertSameAmount(order: OrderResponse, expected: Money): Money {
  // The receipt must always name the same amount; a mismatch is a caller bug, caught before anything moves.
  if (order.amount !== expected.amountMinor || order.currency !== expected.currency) {
    throw new PaymentError('AMOUNT_MISMATCH', { code: 'receipt_reused_for_other_amount' });
  }
  return expected;
}

function assertCaptured(payment: PaymentResponse, order: OrderResponse, expected: Money): void {
  if (payment.status !== 'captured' || payment.order_id !== order.id) throw new PaymentError('RAZORPAY_PAYMENT_NOT_CAPTURED');
  if (payment.amount !== expected.amountMinor || payment.currency !== expected.currency) {
    throw new PaymentError('AMOUNT_MISMATCH', { code: 'captured_amount_differs' });
  }
}

function parseOrder(raw: unknown): OrderResponse {
  const parsed = OrderResponseSchema.safeParse(raw);
  if (!parsed.success) throw new PaymentError('RAZORPAY_BAD_RESPONSE');
  return parsed.data;
}

function summarize(order: OrderResponse, payment?: PaymentResponse): RazorpayOrderSummary {
  return {
    id: order.id,
    status: order.status,
    amount: { amountMinor: order.amount, currency: order.currency },
    ...(order.receipt === undefined ? {} : { receipt: order.receipt }),
    ...(payment === undefined
      ? {}
      : {
          payment: {
            id: payment.id,
            status: payment.status,
            amount: { amountMinor: payment.amount, currency: payment.currency },
          },
        }),
  };
}

async function readJson(response: Response): Promise<unknown> {
  try {
    return await response.json();
  } catch {
    throw new PaymentError('RAZORPAY_BAD_RESPONSE', { status: response.status });
  }
}

async function toError(response: Response): Promise<PaymentError> {
  let code: string | undefined;
  try {
    const parsed = ErrorBodySchema.safeParse(await response.json());
    if (parsed.success) code = parsed.data.error?.code;
  } catch {
    // Error bodies are best-effort; the status code alone decides the error code.
  }
  return new PaymentError(codeForStatus(response.status), {
    status: response.status,
    ...(code === undefined ? {} : { code }),
  });
}
