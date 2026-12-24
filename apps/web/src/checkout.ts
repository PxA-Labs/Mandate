/**
 * Razorpay Checkout (checkout.js). The script is loaded on demand, only when a request actually needs paying.
 * The key id is public by design; the key secret never leaves the API, and Checkout's success callback is
 * only a hint - the API verifies the payment against Razorpay's own records before anything is fulfilled.
 */

const CHECKOUT_SRC = 'https://checkout.razorpay.com/v1/checkout.js';

/** What checkout.js gives back on a successful payment. Treated as a hint, never as money state. */
export interface CheckoutSuccess {
  razorpay_payment_id: string;
  razorpay_order_id: string;
  razorpay_signature: string;
}

interface CheckoutOptions {
  key: string;
  order_id: string;
  /** Integer paise. */
  amount: number;
  currency: string;
  name: string;
  description?: string;
  handler: (response: CheckoutSuccess) => void;
  modal?: { ondismiss?: () => void };
}

interface CheckoutInstance {
  open(): void;
}

type CheckoutConstructor = new (options: CheckoutOptions) => CheckoutInstance;

let loading: Promise<CheckoutConstructor> | undefined;

/** Injects checkout.js once and resolves its global constructor. */
export function loadRazorpayCheckout(): Promise<CheckoutConstructor> {
  loading ??= new Promise((resolve, reject) => {
    const existing = (globalThis as { Razorpay?: CheckoutConstructor }).Razorpay;
    if (existing) {
      resolve(existing);
      return;
    }
    const script = document.createElement('script');
    script.src = CHECKOUT_SRC;
    script.async = true;
    script.onload = () => {
      const ctor = (globalThis as { Razorpay?: CheckoutConstructor }).Razorpay;
      if (ctor) resolve(ctor);
      else reject(new Error('Razorpay Checkout did not load'));
    };
    script.onerror = () => reject(new Error('Razorpay Checkout failed to load'));
    document.head.appendChild(script);
  });
  return loading;
}

/** Opens Checkout for one provider order; onPaid receives the payment id to confirm with the API. */
export async function openRazorpayCheckout(input: {
  keyId: string;
  providerOrderId: string;
  amountMinor: number;
  currency: string;
  description?: string;
  onPaid: (razorpayPaymentId: string) => void;
  onDismissed?: () => void;
}): Promise<void> {
  const Checkout = await loadRazorpayCheckout();
  new Checkout({
    key: input.keyId,
    order_id: input.providerOrderId,
    amount: input.amountMinor,
    currency: input.currency,
    name: 'Mandate',
    ...(input.description === undefined ? {} : { description: input.description }),
    handler: (response) => input.onPaid(response.razorpay_payment_id),
    ...(input.onDismissed === undefined ? {} : { modal: { ondismiss: input.onDismissed } }),
  }).open();
}
