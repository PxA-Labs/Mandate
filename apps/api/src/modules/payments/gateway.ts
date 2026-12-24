import { type FetchLike, loadRazorpayConfig, PaymentError, RazorpayClient, RazorpayConfigError, type RazorpayOrderSummary } from '@mandate/payments';
import {
  GatewayError,
  type CaptureOrSettleInput,
  type CreateOrderInput,
  type GatewayOrder,
  type PaymentGateway,
  type RefundInput,
} from '../purchases/ports.js';

type ClientSurface = Pick<RazorpayClient, 'createOrder' | 'captureOrSettle' | 'reconcile' | 'refund' | 'verifyWebhookSignature'>;

/**
 * The purchase flow's view of Razorpay, in the provider-neutral PaymentGateway vocabulary. The only file in
 * the API that imports @mandate/payments (hard rule 1, enforced by test/boundary.test.ts). Razorpay orders
 * are INR-only, auto-captured and immutable: the amounts come from the policy decision, and settle means
 * reading the provider's own records, never trusting a checkout callback.
 */
export class RazorpayGateway implements PaymentGateway {
  readonly #client: ClientSurface;

  constructor(client: ClientSurface) {
    this.#client = client;
  }

  async createOrder(input: CreateOrderInput): Promise<GatewayOrder> {
    return mapErrors(async () => toGatewayOrder(await this.#client.createOrder(input)));
  }

  async captureOrSettle(input: CaptureOrSettleInput): Promise<GatewayOrder> {
    return mapErrors(async () => toGatewayOrder(await this.#client.captureOrSettle(input)));
  }

  async reconcile(providerOrderId: string): Promise<GatewayOrder> {
    return mapErrors(async () => toGatewayOrder(await this.#client.reconcile(providerOrderId)));
  }

  async refund(input: RefundInput): Promise<{ providerRefundId: string }> {
    return mapErrors(async () => this.#client.refund(input));
  }

  verifyWebhook(headers: Readonly<Record<string, string | string[] | undefined>>, rawBody: string): Promise<boolean> {
    const signature = headerOf(headers, 'x-razorpay-signature');
    return Promise.resolve(this.#client.verifyWebhookSignature(rawBody, signature));
  }
}

function toGatewayOrder(order: RazorpayOrderSummary): GatewayOrder {
  // Only a captured payment counts as taken; anything else keeps the order pending.
  const captured = order.payment !== undefined && order.payment.status === 'captured' ? order.payment.amount : undefined;
  return {
    providerOrderId: order.id,
    status: order.status,
    providerStatus: order.status,
    ...(order.payment === undefined ? {} : { providerPaymentId: order.payment.id }),
    ...(captured === undefined ? {} : { capturedAmount: captured }),
  };
}

/** Reads one header however the platform casing came through. */
function headerOf(headers: Readonly<Record<string, string | string[] | undefined>>, name: string): string {
  const value = headers[name] ?? headers[name.toUpperCase()] ?? Object.entries(headers).find(([key]) => key.toLowerCase() === name)?.[1];
  return Array.isArray(value) ? (value[0] ?? '') : (value ?? '');
}

/**
 * AMOUNT_MISMATCH comes after money moved, so like a timeout it needs reconciling, never "not captured".
 * A capture that simply has not happened yet is a plain rejection: the order stays open.
 */
const NEEDS_RECONCILE = new Set(['UNKNOWN_OUTCOME', 'AMOUNT_MISMATCH']);

async function mapErrors<T>(run: () => Promise<T>): Promise<T> {
  try {
    return await run();
  } catch (error) {
    if (error instanceof PaymentError) {
      throw new GatewayError(NEEDS_RECONCILE.has(error.code) ? 'UNKNOWN_OUTCOME' : 'REJECTED', error.code);
    }
    // Anything unclassified after a money-moving call could have reached the provider: treat it as unknown.
    throw new GatewayError('UNKNOWN_OUTCOME', 'UNCLASSIFIED');
  }
}

export type RazorpayGatewayFromEnv =
  | { ok: true; gateway: RazorpayGateway; webhooksEnabled: boolean }
  | { ok: false; variables: readonly string[] };

/**
 * Builds the gateway from the environment. Lives here because only this module may import @mandate/payments.
 * Invalid or missing configuration returns the variable names only, never their values. Test keys only:
 * a live key is a configuration error.
 */
export function razorpayGatewayFromEnv(env: Readonly<Record<string, string | undefined>>, fetchImpl?: FetchLike): RazorpayGatewayFromEnv {
  let config;
  try {
    config = loadRazorpayConfig(env);
  } catch (error) {
    if (error instanceof RazorpayConfigError) return { ok: false, variables: error.variables };
    throw error;
  }
  const client = new RazorpayClient({ config, ...(fetchImpl ? { fetch: fetchImpl } : {}) });
  return { ok: true, gateway: new RazorpayGateway(client), webhooksEnabled: config.webhookSecret !== undefined };
}
