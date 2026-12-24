import { createHmac } from 'node:crypto';
import { inspect } from 'node:util';
import { describe, expect, it } from 'vitest';
import { type FetchLike, RazorpayClient } from '../src/providers/razorpay/client.js';
import { isTestKey, loadRazorpayConfig, RazorpayConfigError } from '../src/providers/razorpay/config.js';
import { PaymentError, type PaymentErrorCode } from '../src/providers/razorpay/errors.js';

const config = loadRazorpayConfig({ RAZORPAY_KEY_ID: 'rzp_test_1234567890', RAZORPAY_KEY_SECRET: 'secret', RAZORPAY_WEBHOOK_SECRET: 'whsec' });
const inr = (amountMinor: number) => ({ amountMinor, currency: 'INR' });
const RECEIPT = 'pay-00000000-0000-4000-8000-000000000001';

interface Call {
  url: string;
  method: string;
  headers: Record<string, string>;
  body: unknown;
}

type Reply = Response | Error;

const json = (status: number, body: unknown) =>
  new Response(JSON.stringify(body), { status, headers: { 'Content-Type': 'application/json' } });

const order = (overrides: Record<string, unknown> = {}) => ({
  id: 'order_ABC123',
  status: 'created',
  amount: 199900,
  currency: 'INR',
  receipt: RECEIPT,
  ...overrides,
});

const payment = (overrides: Record<string, unknown> = {}) => ({
  id: 'pay_PAY123',
  status: 'captured',
  amount: 199900,
  currency: 'INR',
  order_id: 'order_ABC123',
  ...overrides,
});

function harness(replies: Reply[]) {
  const calls: Call[] = [];
  const fetch: FetchLike = (url, init) => {
    calls.push({
      url,
      method: init.method ?? 'GET',
      headers: init.headers as Record<string, string>,
      body: typeof init.body === 'string' && init.body.startsWith('{') ? JSON.parse(init.body) : init.body,
    });
    const reply = replies.shift();
    if (reply === undefined) throw new Error('unexpected call');
    return reply instanceof Error ? Promise.reject(reply) : Promise.resolve(reply);
  };
  return { calls, client: new RazorpayClient({ config, fetch }) };
}

async function expectCode(promise: Promise<unknown>, code: PaymentErrorCode): Promise<PaymentError> {
  const error = await promise.then(
    () => undefined,
    (reason: unknown) => reason,
  );
  expect(error).toBeInstanceOf(PaymentError);
  expect((error as PaymentError).code).toBe(code);
  return error as PaymentError;
}

describe('createOrder (idempotent on the receipt)', () => {
  it('creates an INR order in paise with the receipt and the audit notes', async () => {
    const { calls, client } = harness([json(200, { items: [] }), json(200, order())]);
    const created = await client.createOrder({
      amount: inr(199_900),
      idempotencyKey: RECEIPT,
      reference: 'decision-1',
      description: 'Mandate purchase r-1',
      notes: { requestId: 'r-1', quoteId: 'q-1', policyDecisionId: 'd-1' },
    });

    expect(created).toEqual({
      id: 'order_ABC123',
      status: 'created',
      amount: { amountMinor: 199_900, currency: 'INR' },
      receipt: RECEIPT,
    });
    expect(calls[0]?.url).toBe(`https://api.razorpay.com/v1/orders?receipt=${RECEIPT}&count=1`);
    expect(calls[1]).toMatchObject({
      url: 'https://api.razorpay.com/v1/orders',
      method: 'POST',
      headers: { Authorization: `Basic ${Buffer.from('rzp_test_1234567890:secret').toString('base64')}` },
      body: {
        amount: 199_900,
        currency: 'INR',
        receipt: RECEIPT,
        notes: {
          reference: 'decision-1',
          description: 'Mandate purchase r-1',
          requestId: 'r-1',
          quoteId: 'q-1',
          policyDecisionId: 'd-1',
        },
      },
    });
  });

  it('reuses the existing order for a known receipt and never POSTs (same receipt twice = one order)', async () => {
    const { calls, client } = harness([json(200, { items: [order()] }), json(200, { items: [order()] })]);
    const first = await client.createOrder({ amount: inr(199_900), idempotencyKey: RECEIPT, reference: 'decision-1' });
    const second = await client.createOrder({ amount: inr(199_900), idempotencyKey: RECEIPT, reference: 'decision-1' });
    expect(second).toEqual(first);
    expect(calls).toHaveLength(2);
    expect(calls.every((call) => call.method === 'GET')).toBe(true);
  });

  it('treats a duplicate-receipt refusal as "reuse the winner", not as a failure', async () => {
    const { calls, client } = harness([
      json(200, { items: [] }),
      json(400, { error: { code: 'BAD_REQUEST_ERROR', description: 'An order with the same receipt value has already been created' } }),
      json(200, { items: [order()] }),
    ]);
    const created = await client.createOrder({ amount: inr(199_900), idempotencyKey: RECEIPT, reference: 'decision-1' });
    expect(created.id).toBe('order_ABC123');
    expect(calls.filter((call) => call.method === 'POST')).toHaveLength(1);
    expect(calls[2]?.url).toContain('receipt=');
  });

  it('refuses a receipt that already names a different amount, before anything is created', async () => {
    const { client } = harness([json(200, { items: [order({ amount: 1 })] })]);
    await expectCode(client.createOrder({ amount: inr(199_900), idempotencyKey: RECEIPT, reference: 'd' }), 'AMOUNT_MISMATCH');
  });

  it.each([
    ['a receipt with spaces', { idempotencyKey: 'has spaces in it' }],
    ['a receipt over 40 chars', { idempotencyKey: `pay-${'x'.repeat(40)}` }],
    ['a non-INR amount', { amount: { amountMinor: 1999, currency: 'USD' } }],
    ['a float amount', { amount: inr(1.5) }],
  ])('validates input before any network call: %s', async (_label, override) => {
    const { calls, client } = harness([]);
    await expect(
      client.createOrder({ amount: inr(199_900), idempotencyKey: RECEIPT, reference: 'decision-1', ...override }),
    ).rejects.toThrow();
    expect(calls).toHaveLength(0);
  });

  it('treats a network failure while creating as an unknown outcome', async () => {
    const { client } = harness([new TypeError('socket hang up')]);
    await expectCode(client.createOrder({ amount: inr(199_900), idempotencyKey: RECEIPT, reference: 'd' }), 'UNKNOWN_OUTCOME');
  });

  it('treats a 5xx on create as an unknown outcome and keeps the provider error code', async () => {
    const { client } = harness([json(200, { items: [] }), json(503, { error: { code: 'SERVER_ERROR' } })]);
    const error = await expectCode(client.createOrder({ amount: inr(199_900), idempotencyKey: RECEIPT, reference: 'd' }), 'UNKNOWN_OUTCOME');
    expect(error.details).toEqual({ status: 503, code: 'SERVER_ERROR' });
  });

  it.each([
    [400, 'RAZORPAY_BAD_REQUEST'],
    [401, 'RAZORPAY_AUTH'],
    [404, 'RAZORPAY_NOT_FOUND'],
    [429, 'RAZORPAY_RATE_LIMITED'],
  ] as const)('maps a %i on create to %s without retrying', async (status, code) => {
    const { calls, client } = harness([json(200, { items: [] }), json(status, { error: { code: 'X' } })]);
    await expectCode(client.createOrder({ amount: inr(199_900), idempotencyKey: RECEIPT, reference: 'd' }), code);
    expect(calls).toHaveLength(2);
  });

  it('rejects an order response that fails the schema', async () => {
    const { client } = harness([json(200, { items: [] }), json(200, { id: 'not an order id', status: 'created', amount: 1, currency: 'INR' })]);
    await expectCode(client.createOrder({ amount: inr(100), idempotencyKey: RECEIPT, reference: 'd' }), 'RAZORPAY_BAD_RESPONSE');
  });
});

describe('captureOrSettle (auto-capture: verify, then settle)', () => {
  const input = { providerOrderId: 'order_ABC123', idempotencyKey: `settle-${RECEIPT}`, expected: inr(199_900) };

  it('settles when the order is paid and the payment is captured for the exact amount', async () => {
    const { calls, client } = harness([json(200, order({ status: 'paid' })), json(200, { items: [payment()] })]);
    const settled = await client.captureOrSettle(input);
    expect(settled).toEqual({
      id: 'order_ABC123',
      status: 'paid',
      amount: { amountMinor: 199_900, currency: 'INR' },
      receipt: RECEIPT,
      payment: { id: 'pay_PAY123', status: 'captured', amount: { amountMinor: 199_900, currency: 'INR' } },
    });
    expect(calls[0]?.url).toBe('https://api.razorpay.com/v1/orders/order_ABC123');
    expect(calls[1]?.url).toBe('https://api.razorpay.com/v1/payments?order_id=order_ABC123&count=100');
  });

  it('reads the named payment instead of listing, and refuses one from another order', async () => {
    const withId = { ...input, providerPaymentId: 'pay_PAY123' };
    const { client } = harness([json(200, order({ status: 'paid' })), json(200, payment({ order_id: 'order_OTHER' }))]);
    await expectCode(client.captureOrSettle(withId), 'RAZORPAY_BAD_REQUEST');
    const ok = harness([json(200, order({ status: 'paid' })), json(200, payment())]);
    await expect(ok.client.captureOrSettle(withId)).resolves.toMatchObject({ status: 'paid' });
  });

  it('refuses to settle an order that is not paid yet', async () => {
    const { client } = harness([json(200, order({ status: 'attempted' }))]);
    await expectCode(client.captureOrSettle(input), 'RAZORPAY_PAYMENT_NOT_CAPTURED');
  });

  it('ignores failed attempts and refuses when no payment is captured', async () => {
    const { client } = harness([
      json(200, order({ status: 'paid' })),
      json(200, { items: [payment({ id: 'pay_FAIL1', status: 'failed' })] }),
    ]);
    await expectCode(client.captureOrSettle(input), 'RAZORPAY_PAYMENT_NOT_CAPTURED');
  });

  it('raises AMOUNT_MISMATCH when the captured amount differs from the approved one', async () => {
    const { client } = harness([json(200, order({ status: 'paid' })), json(200, { items: [payment({ amount: 100 })] })]);
    await expectCode(client.captureOrSettle(input), 'AMOUNT_MISMATCH');
  });

  it('refuses an order id that could change the request path', async () => {
    const { calls, client } = harness([]);
    await expect(client.captureOrSettle({ ...input, providerOrderId: '../order_ABC123' })).rejects.toThrow();
    expect(calls).toHaveLength(0);
  });

  it('maps a network failure on a read to UNAVAILABLE, not UNKNOWN_OUTCOME', async () => {
    const { client } = harness([new TypeError('fetch failed')]);
    await expectCode(client.captureOrSettle(input), 'RAZORPAY_UNAVAILABLE');
  });
});

describe('reconcile (read-only and authoritative)', () => {
  it('reports an unpaid order without fetching payments', async () => {
    const { calls, client } = harness([json(200, order({ status: 'attempted' }))]);
    expect(await client.reconcile('order_ABC123')).toEqual({
      id: 'order_ABC123',
      status: 'attempted',
      amount: { amountMinor: 199_900, currency: 'INR' },
      receipt: RECEIPT,
    });
    expect(calls).toHaveLength(1);
  });

  it('includes the captured payment of a paid order', async () => {
    const { client } = harness([json(200, order({ status: 'paid' })), json(200, { items: [payment()] })]);
    await expect(client.reconcile('order_ABC123')).resolves.toMatchObject({ payment: { id: 'pay_PAY123' } });
  });

  it('maps HTTP errors on reads', async () => {
    const { client } = harness([json(401, { error: { code: 'AUTH_ERROR' } })]);
    await expectCode(client.reconcile('order_ABC123'), 'RAZORPAY_AUTH');
  });
});

describe('refund', () => {
  it('is a typed stub: nothing refunds until it is wired into the audited flow', async () => {
    const { client } = harness([]);
    await expectCode(
      client.refund({ providerOrderId: 'order_ABC123', providerPaymentId: 'pay_PAY123', amount: inr(100), idempotencyKey: 'ref-1' }),
      'RAZORPAY_REFUND_NOT_WIRED',
    );
  });
});

describe('verifyWebhookSignature (HMAC-SHA256 over the raw body)', () => {
  const secretConfig = loadRazorpayConfig({
    RAZORPAY_KEY_ID: 'rzp_test_1234567890',
    RAZORPAY_KEY_SECRET: 'secret',
    RAZORPAY_WEBHOOK_SECRET: 'whsec_very_secret',
  });
  const rawBody = JSON.stringify({ event: 'payment.captured', payload: { payment: { entity: { id: 'pay_PAY123' } } } });
  const sign = (body: string, secret = 'whsec_very_secret') => createHmac('sha256', secret).update(body, 'utf8').digest('hex');
  const client = new RazorpayClient({ config: secretConfig });

  it('accepts a delivery signed over the exact raw bytes', () => {
    expect(client.verifyWebhookSignature(rawBody, sign(rawBody))).toBe(true);
  });

  it('rejects a bad signature, a different body and a non-hex signature', () => {
    expect(client.verifyWebhookSignature(rawBody, sign('something else'))).toBe(false);
    expect(client.verifyWebhookSignature('{"event":"payment.captured"}', sign(rawBody))).toBe(false);
    expect(client.verifyWebhookSignature(rawBody, 'not-hex')).toBe(false);
    expect(client.verifyWebhookSignature(rawBody, '')).toBe(false);
  });

  it('rejects a signature made with the wrong secret', () => {
    expect(client.verifyWebhookSignature(rawBody, sign(rawBody, 'whsec_wrong'))).toBe(false);
  });

  it('throws without a configured secret so the delivery is retried, not silently trusted', () => {
    const noSecret = new RazorpayClient({
      config: loadRazorpayConfig({ RAZORPAY_KEY_ID: 'rzp_test_1234567890', RAZORPAY_KEY_SECRET: 'secret' }),
    });
    expect(() => noSecret.verifyWebhookSignature(rawBody, sign(rawBody, ''))).toThrow('RAZORPAY_WEBHOOK_SECRET');
  });
});

describe('malformed provider responses (defense in depth)', () => {
  it('falls back to the global fetch when none is injected', () => {
    expect(() => new RazorpayClient({ config })).not.toThrow();
  });

  it('refuses a receipt lookup whose list response is not an order list', async () => {
    const { client } = harness([json(200, { items: 'nope' })]);
    await expectCode(
      client.createOrder({ amount: inr(199_900), idempotencyKey: RECEIPT, reference: 'decision-1' }),
      'RAZORPAY_BAD_RESPONSE',
    );
  });

  it('refuses a settle whose named payment response is not a payment', async () => {
    const { client } = harness([json(200, order({ status: 'paid' })), json(200, { nonsense: true })]);
    await expectCode(
      client.captureOrSettle({ providerOrderId: 'order_ABC123', providerPaymentId: 'pay_PAY123', idempotencyKey: 'settle-1', expected: inr(199_900) }),
      'RAZORPAY_BAD_RESPONSE',
    );
  });

  it('refuses to settle when the named payment exists but is not captured', async () => {
    const { client } = harness([json(200, order({ status: 'paid' })), json(200, payment({ status: 'authorized' }))]);
    await expectCode(
      client.captureOrSettle({ providerOrderId: 'order_ABC123', providerPaymentId: 'pay_PAY123', idempotencyKey: 'settle-1', expected: inr(199_900) }),
      'RAZORPAY_PAYMENT_NOT_CAPTURED',
    );
  });

  it('refuses a reconcile whose payments list is malformed', async () => {
    const { client } = harness([json(200, order({ status: 'paid' })), json(200, { items: 5 })]);
    await expectCode(client.reconcile('order_ABC123'), 'RAZORPAY_BAD_RESPONSE');
  });

  it('reports an order that names no receipt without inventing one', async () => {
    const { receipt: receiptField, ...noReceipt } = order({ status: 'attempted' });
    void receiptField;
    const { client } = harness([json(200, noReceipt)]);
    expect(await client.reconcile('order_ABC123')).toEqual({
      id: 'order_ABC123',
      status: 'attempted',
      amount: { amountMinor: 199_900, currency: 'INR' },
    });
  });

  it('treats a duplicate-receipt refusal that names no error code the same way: reuse, never re-create', async () => {
    const { calls, client } = harness([
      json(200, { items: [] }),
      json(400, { error: { description: 'The receipt value has already been used' } }),
      json(200, { items: [order()] }),
    ]);
    const created = await client.createOrder({ amount: inr(199_900), idempotencyKey: RECEIPT, reference: 'decision-1' });
    expect(created.id).toBe('order_ABC123');
    expect(calls.filter((call) => call.method === 'POST')).toHaveLength(1);
  });
});

describe('loadRazorpayConfig', () => {
  const valid = { RAZORPAY_KEY_ID: 'rzp_test_1234567890', RAZORPAY_KEY_SECRET: 'super-secret-value' };

  it('loads test credentials with no live setting anywhere', () => {
    const config = loadRazorpayConfig(valid);
    expect(config).toMatchObject({ baseUrl: 'https://api.razorpay.com', keyId: 'rzp_test_1234567890', timeoutMs: 20_000 });
    expect(config.keySecret.reveal()).toBe('super-secret-value');
    expect(config.webhookSecret).toBeUndefined();
  });

  it('refuses any key that is not a test key, naming the variable only', () => {
    expect(() => loadRazorpayConfig({ ...valid, RAZORPAY_KEY_ID: 'rzp_live_1234567890' })).toThrow(RazorpayConfigError);
    try {
      loadRazorpayConfig({ ...valid, RAZORPAY_KEY_ID: 'rzp_live_1234567890' });
      expect.unreachable();
    } catch (error) {
      expect((error as { variables: string[] }).variables).toEqual(['RAZORPAY_KEY_ID']);
    }
  });

  it('accepts a webhook secret without printing it', () => {
    const config = loadRazorpayConfig({ ...valid, RAZORPAY_WEBHOOK_SECRET: 'whsec-value' });
    expect(config.webhookSecret?.reveal()).toBe('whsec-value');
    expect(String(config.webhookSecret)).not.toContain('whsec-value');
  });

  it('never prints the secret through any serialization path', () => {
    const { keySecret } = loadRazorpayConfig(valid);
    for (const text of [String(keySecret), JSON.stringify({ keySecret }), inspect(keySecret)]) {
      expect(text).not.toContain('super-secret-value');
    }
  });

  it('names missing or empty variables without echoing values', () => {
    try {
      loadRazorpayConfig({ RAZORPAY_KEY_ID: '', RAZORPAY_KEY_SECRET: undefined, RAZORPAY_TIMEOUT_MS: '5' });
      expect.unreachable();
    } catch (error) {
      expect(error).toBeInstanceOf(RazorpayConfigError);
      expect((error as { variables: string[] }).variables).toEqual(['RAZORPAY_KEY_ID', 'RAZORPAY_KEY_SECRET', 'RAZORPAY_TIMEOUT_MS']);
    }
  });

  it('identifies test keys', () => {
    expect(isTestKey('rzp_test_ABC123')).toBe(true);
    expect(isTestKey('rzp_live_ABC123')).toBe(false);
  });
});
