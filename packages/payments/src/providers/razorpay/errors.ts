export type PaymentErrorCode =
  | 'RAZORPAY_AUTH'
  | 'RAZORPAY_BAD_REQUEST'
  | 'RAZORPAY_NOT_FOUND'
  | 'RAZORPAY_RATE_LIMITED'
  | 'RAZORPAY_UNAVAILABLE'
  | 'RAZORPAY_BAD_RESPONSE'
  | 'RAZORPAY_PAYMENT_NOT_CAPTURED'
  | 'RAZORPAY_REFUND_NOT_WIRED'
  | 'AMOUNT_MISMATCH'
  | 'UNKNOWN_OUTCOME';

// Fixed, safe messages: never request bodies, tokens or provider payloads.
const MESSAGES: Record<PaymentErrorCode, string> = {
  RAZORPAY_AUTH: 'Razorpay rejected the credentials',
  RAZORPAY_BAD_REQUEST: 'Razorpay rejected the request',
  RAZORPAY_NOT_FOUND: 'Razorpay resource not found',
  RAZORPAY_RATE_LIMITED: 'Razorpay rate limit reached',
  RAZORPAY_UNAVAILABLE: 'Razorpay unavailable',
  RAZORPAY_BAD_RESPONSE: 'Razorpay response failed schema validation',
  RAZORPAY_PAYMENT_NOT_CAPTURED: 'The payment is not captured yet',
  RAZORPAY_REFUND_NOT_WIRED: 'Refunds are not wired into the purchase flow',
  AMOUNT_MISMATCH: 'Captured amount differs from the expected amount',
  UNKNOWN_OUTCOME: 'Money-moving call outcome unknown; reconcile before retrying',
};

export interface PaymentErrorDetails {
  status?: number;
  /** Razorpay's error code, e.g. BAD_REQUEST_ERROR. Codes only, never descriptions. */
  code?: string;
}

/** The only error RazorpayClient raises. */
export class PaymentError extends Error {
  readonly code: PaymentErrorCode;
  readonly details: PaymentErrorDetails;

  constructor(code: PaymentErrorCode, details: PaymentErrorDetails = {}) {
    super(MESSAGES[code]);
    this.name = 'PaymentError';
    this.code = code;
    this.details = details;
  }
}

export function codeForStatus(status: number): PaymentErrorCode {
  if (status === 401 || status === 403) return 'RAZORPAY_AUTH';
  if (status === 404) return 'RAZORPAY_NOT_FOUND';
  if (status === 429) return 'RAZORPAY_RATE_LIMITED';
  if (status >= 500) return 'RAZORPAY_UNAVAILABLE';
  return 'RAZORPAY_BAD_REQUEST';
}
