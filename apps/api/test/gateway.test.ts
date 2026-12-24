import { PaymentError, type OrderSummary, type PaypalClient } from '@mandate/payments';
import { describe, expect, it } from 'vitest';
import { PaypalGateway } from '../src/modules/payments/gateway.js';
import { GatewayError } from '../src/modules/purchases/ports.js';

const amount = { amountMinor: 1000, currency: 'USD' };

function gateway(result: OrderSummary | Error) {
  const calls: unknown[] = [];
  const respond = () => (result instanceof Error ? Promise.reject(result) : Promise.resolve(result));
  const client: Pick<PaypalClient, 'createOrder' | 'captureOrder' | 'getOrder' | 'verifyWebhookSignature'> = {
    createOrder: (input: unknown) => {
      calls.push(input);
      return respond();
    },
    captureOrder: (...args: unknown[]) => {
      calls.push(args);
      return respond();
    },
    getOrder: (id: string) => {
      calls.push(id);
      return respond();
    },
    verifyWebhookSignature: (headers: unknown, event: unknown) => {
      calls.push([headers, event]);
      return result instanceof Error ? Promise.reject(result) : Promise.resolve(true);
    },
  };
  return { gw: new PaypalGateway(client), calls };
}

describe('PaypalGateway', () => {
  it('translates a completed PayPal order into the neutral vocabulary', async () => {
    const { gw, calls } = gateway({
      id: 'PP1',
      status: 'COMPLETED',
      captures: [
        { id: 'C1', status: 'COMPLETED', amount: { amountMinor: 600, currency: 'USD' } },
        { id: 'C2', status: 'COMPLETED', amount: { amountMinor: 400, currency: 'USD' } },
        { id: 'C3', status: 'DECLINED', amount: { amountMinor: 999, currency: 'USD' } },
      ],
    });
    expect(await gw.reconcile('PP1')).toEqual({
      providerOrderId: 'PP1',
      status: 'paid',
      providerStatus: 'COMPLETED',
      capturedAmount: amount,
    });
    expect(calls[0]).toBe('PP1');
  });

  it('maps the order statuses a provider may report while waiting for the buyer', async () => {
    const created = await gateway({ id: 'PP1', status: 'CREATED', captures: [] }).gw.reconcile('PP1');
    const action = await gateway({ id: 'PP1', status: 'PAYER_ACTION_REQUIRED', captures: [] }).gw.reconcile('PP1');
    const approved = await gateway({ id: 'PP1', status: 'APPROVED', captures: [] }).gw.reconcile('PP1');
    expect(created.status).toBe('created');
    expect(action.status).toBe('attempted');
    expect(approved.status).toBe('attempted');
  });

  it('leaves capturedAmount unset when captures are in mixed currencies', async () => {
    const { gw } = gateway({
      id: 'PP1',
      status: 'COMPLETED',
      captures: [
        { id: 'C1', status: 'COMPLETED', amount: { amountMinor: 600, currency: 'USD' } },
        { id: 'C2', status: 'COMPLETED', amount: { amountMinor: 400, currency: 'EUR' } },
      ],
    });
    expect((await gw.reconcile('PP1')).capturedAmount).toBeUndefined();
  });

  it('delegates webhook verification, parsing the raw body for the client', async () => {
    const { gw, calls } = gateway({ id: 'PP1', status: 'COMPLETED', captures: [] });
    expect(await gw.verifyWebhook({ a: 'b' }, '{"id":"WH-1"}')).toBe(true);
    expect(calls[0]).toEqual([{ a: 'b' }, { id: 'WH-1' }]);
    expect(await gw.verifyWebhook({ a: 'b' }, 'not json')).toBe(false);
  });

  it('creates buyer-approval orders, passing the notes through, and maps the summary', async () => {
    const { gw, calls } = gateway({ id: 'PP1', status: 'PAYER_ACTION_REQUIRED', approveUrl: 'https://paypal.example/a', captures: [] });
    const notes = { requestId: 'r1', quoteId: 'q1', policyDecisionId: 'd1' };
    const result = await gw.createOrder({ amount, idempotencyKey: 'pay-123456789', reference: 'ref', description: 'd', notes });
    expect(result).toEqual({ providerOrderId: 'PP1', status: 'attempted', providerStatus: 'PAYER_ACTION_REQUIRED', approveUrl: 'https://paypal.example/a' });
    expect(calls[0]).toMatchObject({ paymentSource: { kind: 'buyer-approval' }, notes });
  });

  it('settles through the client capture and omits a missing approve link', async () => {
    const { gw, calls } = gateway({ id: 'PP1', status: 'COMPLETED', captures: [] });
    expect(await gw.captureOrSettle({ providerOrderId: 'PP1', idempotencyKey: 'settle-123456789', expected: amount })).toEqual({
      providerOrderId: 'PP1',
      status: 'paid',
      providerStatus: 'COMPLETED',
    });
    expect(calls[0]).toEqual(['PP1', 'settle-123456789', amount]);
  });

  it('is a typed stub: refunds are refused until they are wired into the flow', async () => {
    const { gw } = gateway({ id: 'PP1', status: 'COMPLETED', captures: [] });
    const failure = await gw
      .refund({ providerOrderId: 'PP1', providerPaymentId: 'C1', amount, idempotencyKey: 'ref-123456789' })
      .catch((error: unknown) => error);
    expect(failure).toBeInstanceOf(GatewayError);
    expect(failure).toMatchObject({ kind: 'REJECTED', code: 'REFUND_NOT_IMPLEMENTED' });
  });

  it('flags a PENDING capture: the provider holds the money but has not settled it', async () => {
    const { gw } = gateway({
      id: 'PP1',
      status: 'COMPLETED',
      captures: [{ id: 'C1', status: 'PENDING', amount }],
    });
    expect(await gw.captureOrSettle({ providerOrderId: 'PP1', idempotencyKey: 'settle-123456789', expected: amount })).toEqual({
      providerOrderId: 'PP1',
      status: 'paid',
      providerStatus: 'COMPLETED',
      capturePending: true,
    });
  });

  it.each([
    [new PaymentError('UNKNOWN_OUTCOME'), 'UNKNOWN_OUTCOME', 'UNKNOWN_OUTCOME'],
    [new PaymentError('PAYPAL_UNPROCESSABLE', { status: 422 }), 'REJECTED', 'PAYPAL_UNPROCESSABLE'],
    // Money moved, but not the amount we approved: a human must reconcile it, never treat it as "not captured".
    [new PaymentError('AMOUNT_MISMATCH'), 'UNKNOWN_OUTCOME', 'AMOUNT_MISMATCH'],
    [new Error('socket hang up'), 'UNKNOWN_OUTCOME', 'UNCLASSIFIED'],
  ])('classifies %s', async (error, kind, code) => {
    const { gw } = gateway(error);
    const failure = await gw.captureOrSettle({ providerOrderId: 'PP1', idempotencyKey: 'settle-123456789', expected: amount }).catch((e: unknown) => e);
    expect(failure).toBeInstanceOf(GatewayError);
    expect(failure).toMatchObject({ kind, code });
  });
});
