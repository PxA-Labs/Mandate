import { createHmac, randomUUID } from 'node:crypto';
import { PaymentError } from '../src/providers/razorpay/errors.js';
import { type RazorpayOrderSummary, RazorpayClient } from '../src/providers/razorpay/client.js';
import { RazorpayConfigError, loadRazorpayConfig } from '../src/providers/razorpay/config.js';

// Test-mode spike against the real Razorpay API. Never runs in CI.
// Usage (from packages/payments, with RAZORPAY_KEY_ID / RAZORPAY_KEY_SECRET in the repo .env):
//   pnpm spike create <amountPaise>   create an INR order; pay it in a browser with a test card or UPI
//   pnpm spike get <orderId>          read the order back (paid only after checkout)
//   pnpm spike verify <orderId> <paymentId> <signature>   check a checkout callback signature

const USAGE = 'Usage: spike create <amountPaise> | get <orderId> | verify <orderId> <paymentId> <signature>';

function paise(raw: string | undefined) {
  const amountMinor = Number(raw);
  if (!Number.isSafeInteger(amountMinor) || amountMinor <= 0 || amountMinor > 100_000_000) {
    throw new Error('amountPaise must be an integer between 1 and 100000000 (INR paise)');
  }
  return { amountMinor, currency: 'INR' };
}

const key = (step: string) => `spike-${step}-${randomUUID()}`;

function report(step: string, order: RazorpayOrderSummary): void {
  console.info(JSON.stringify({ step, ...order }, null, 2));
}

async function main(argv: string[]): Promise<void> {
  if (process.env['CI']) throw new Error('The spike never runs in CI');
  const config = loadRazorpayConfig(process.env);
  const client = new RazorpayClient({ config });
  const [command, first, second, third] = argv;

  switch (command) {
    case 'create': {
      const order = await client.createOrder({
        amount: paise(first),
        idempotencyKey: key('create').slice(0, 40),
        reference: `spike-${Date.now()}`,
        description: 'Mandate test-mode spike',
        notes: { requestId: 'spike', quoteId: 'spike', policyDecisionId: 'spike' },
      });
      report('create', order);
      console.info(`\nNext: pay order ${order.id} in checkout (test card 4111 1111 1111 1111 or test UPI), then: pnpm spike get ${order.id}`);
      return;
    }
    case 'get': {
      if (!first) throw new Error(USAGE);
      report('get', await client.reconcile(first));
      return;
    }
    case 'verify': {
      // checkout.js signs `${orderId}|${paymentId}` with the key secret; the same secret recomputes it here.
      if (!first || !second || !third) throw new Error(USAGE);
      const expected = createHmac('sha256', config.keySecret.reveal()).update(`${first}|${second}`).digest('hex');
      console.info(JSON.stringify({ checkoutSignatureValid: expected === third }, null, 2));
      return;
    }
    default:
      throw new Error(USAGE);
  }
}

main(process.argv.slice(2)).catch((error: unknown) => {
  if (error instanceof RazorpayConfigError) {
    console.error(`Missing configuration: ${error.variables.join(', ')}`);
  } else if (error instanceof PaymentError) {
    console.error(`${error.code}: ${error.message}`);
  } else {
    console.error(error);
  }
  process.exitCode = 1;
});
