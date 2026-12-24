import { PaymentError, type RazorpayClient, type RazorpayOrderSummary } from '@mandate/payments';
import { describe, expect, it } from 'vitest';
import { RazorpayGateway, razorpayGatewayFromEnv } from '../src/modules/payments/gateway.js';
import { GatewayError } from '../src/modules/purchases/ports.js';

const amount = { amountMinor: 100_000, currency: 'INR' };

function summary(overrides: Partial<RazorpayOrderSummary> = {}): RazorpayOrderSummary {
  return { id: 'order_PP1', status: 'created', amount, ...overrides };
}

function gateway(result: RazorpayOrderSummary | Error) {
  const calls: unknown[] = [];
  const respond = () => (result instanceof Error ? Promise.reject(result) : Promise.resolve(result));
  const client: Pick<RazorpayClient, 'createOrder' | 'captureOrSettle' | 'reconcile' | 'refund' | 'verifyWebhookSignature'> = {
    createOrder: (input: unknown) => {
      calls.push(input);
      return respond();
    },
    captureOrSettle: (input: unknown) => {
      calls.push(input);
      return respond();
    },
    reconcile: (id: string) => {
      calls.push(id);
      return respond();
    },
    refund: () => Promise.reject(new PaymentError('RAZORPAY_REFUND_NOT_WIRED')),
    verifyWebhookSignature: (rawBody: string, signature: string) => {
      calls.push([rawBody, signature]);
      return !(result instanceof Error);
    },
  };
  return { gw: new RazorpayGateway(client), calls };
}

describe('RazorpayGateway', () => {
  it('maps a created order into the neutral vocabulary', async () => {
    const { gw, calls } = gateway(summary());
    expect(await gw.createOrder({ amount, idempotencyKey: 'pay-123456789', reference: 'ref', description: 'd' })).toEqual({
      providerOrderId: 'order_PP1',
      status: 'created',
      providerStatus: 'created',
    });
    expect(calls[0]).toMatchObject({ idempotencyKey: 'pay-123456789', reference: 'ref' });
  });

  it('maps a settled order with its captured payment', async () => {
    const { gw, calls } = gateway(summary({ status: 'paid', payment: { id: 'pay_C1', status: 'captured', amount } }));
    expect(
      await gw.captureOrSettle({ providerOrderId: 'order_PP1', idempotencyKey: 'settle-123456789', expected: amount }),
    ).toEqual({
      providerOrderId: 'order_PP1',
      status: 'paid',
      providerStatus: 'paid',
      providerPaymentId: 'pay_C1',
      capturedAmount: amount,
    });
    expect(calls[0]).toMatchObject({ providerOrderId: 'order_PP1', idempotencyKey: 'settle-123456789', expected: amount });
  });

  it('reconciles read-only: a paid order carries the captured amount, an attempted one does not', async () => {
    const paid = gateway(summary({ status: 'paid', payment: { id: 'pay_C1', status: 'captured', amount } }));
    expect(await paid.gw.reconcile('order_PP1')).toMatchObject({ status: 'paid', capturedAmount: amount });
    const pending = gateway(summary({ status: 'attempted' }));
    expect(await pending.gw.reconcile('order_PP1')).toEqual({ providerOrderId: 'order_PP1', status: 'attempted', providerStatus: 'attempted' });
  });

  it('never reports an authorized-but-uncaptured payment as taken', async () => {
    const { gw } = gateway(summary({ status: 'paid', payment: { id: 'pay_C1', status: 'authorized', amount } }));
    expect(await gw.reconcile('order_PP1')).toEqual({ providerOrderId: 'order_PP1', status: 'paid', providerStatus: 'paid', providerPaymentId: 'pay_C1' });
  });

  it('passes the raw body and the signature header to the client', async () => {
    const { gw, calls } = gateway(summary());
    expect(await gw.verifyWebhook({ 'x-razorpay-signature': 'abc' }, '{"event":"order.paid"}')).toBe(true);
    expect(calls[0]).toEqual(['{"event":"order.paid"}', 'abc']);
    expect(await gw.verifyWebhook({ 'X-Razorpay-Signature': 'def' }, '{}')).toBe(true);
    expect(calls[1]).toEqual(['{}', 'def']);
    expect(await gw.verifyWebhook({}, '{}')).toBe(true);
    expect(calls[2]).toEqual(['{}', '']);
  });

  it.each([
    [new PaymentError('UNKNOWN_OUTCOME'), 'UNKNOWN_OUTCOME', 'UNKNOWN_OUTCOME'],
    [new PaymentError('RAZORPAY_BAD_REQUEST', { status: 400 }), 'REJECTED', 'RAZORPAY_BAD_REQUEST'],
    [new PaymentError('RAZORPAY_PAYMENT_NOT_CAPTURED'), 'REJECTED', 'RAZORPAY_PAYMENT_NOT_CAPTURED'],
    // Money moved, but not the amount we approved: a human must reconcile it, never treat it as "not captured".
    [new PaymentError('AMOUNT_MISMATCH'), 'UNKNOWN_OUTCOME', 'AMOUNT_MISMATCH'],
    [new Error('socket hang up'), 'UNKNOWN_OUTCOME', 'UNCLASSIFIED'],
  ] as const)('classifies %s', async (error, kind, code) => {
    const { gw } = gateway(error);
    const failure = await gw.captureOrSettle({ providerOrderId: 'order_PP1', idempotencyKey: 'settle-123456789', expected: amount }).catch((e: unknown) => e);
    expect(failure).toBeInstanceOf(GatewayError);
    expect(failure).toMatchObject({ kind, code });
  });

  it('classifies a refusal from the typed refund stub as REJECTED', async () => {
    const { gw } = gateway(summary());
    const failure = await gw
      .refund({ providerOrderId: 'order_PP1', providerPaymentId: 'pay_C1', amount, idempotencyKey: 'ref-123456789' })
      .catch((error: unknown) => error);
    expect(failure).toBeInstanceOf(GatewayError);
    expect(failure).toMatchObject({ kind: 'REJECTED', code: 'RAZORPAY_REFUND_NOT_WIRED' });
  });
});

describe('razorpayGatewayFromEnv', () => {
  it('wires the gateway when test-mode keys are configured', () => {
    const result = razorpayGatewayFromEnv({ RAZORPAY_KEY_ID: 'rzp_test_1234567890', RAZORPAY_KEY_SECRET: 'secret', RAZORPAY_WEBHOOK_SECRET: 'whsec' });
    expect(result.ok).toBe(true);
    if (result.ok) expect(result.webhooksEnabled).toBe(true);
  });

  it('names missing variables without values, and keeps webhooks off without a secret', () => {
    expect(razorpayGatewayFromEnv({ RAZORPAY_KEY_ID: 'rzp_live_123', RAZORPAY_KEY_SECRET: 's' })).toEqual({ ok: false, variables: ['RAZORPAY_KEY_ID'] });
    expect(razorpayGatewayFromEnv({ RAZORPAY_KEY_ID: '', RAZORPAY_KEY_SECRET: undefined })).toEqual({
      ok: false,
      variables: ['RAZORPAY_KEY_ID', 'RAZORPAY_KEY_SECRET'],
    });
    const noWebhook = razorpayGatewayFromEnv({ RAZORPAY_KEY_ID: 'rzp_test_1', RAZORPAY_KEY_SECRET: 's' });
    expect(noWebhook.ok && noWebhook.webhooksEnabled).toBe(false);
  });
});
