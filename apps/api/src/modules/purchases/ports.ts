import type { Reason } from '@mandate/policy';
import type { Candidate, Money, Proposal, PurchaseIntent } from '@mandate/shared';

/**
 * The purchase flow depends on these interfaces, not on the LLM or PayPal directly. Real implementations:
 * intent parser (#17), catalog (#16) and ranker (#18) from packages/llm; the payment gateway from
 * modules/payments (the only module allowed to import @mandate/payments, hard rule 1).
 */

export interface IntentParser {
  parse(text: string): Promise<PurchaseIntent>;
}

/** A normalized, quarantined candidate plus what the policy engine needs that the model never sees. */
export interface CatalogProduct {
  candidate: Candidate;
  /** Category slug set by catalog normalization (docs/llm-layer.md section 3). */
  category: string;
  provider: string;
  /** The raw catalog response for this product, kept for eval replay and disputes. */
  raw: unknown;
}

export interface Catalog {
  search(intent: PurchaseIntent): Promise<CatalogProduct[]>;
  /**
   * Current unit prices by source product id, for the re-quote before paying an approved order.
   * Optional: a catalog without it skips the price-drift check (VERIFY with #16 that Channel3 supports it).
   */
  requote?(sourceProductIds: readonly string[]): Promise<ReadonlyMap<string, Money>>;
}

export interface ApprovalRequest {
  approvalId: string;
  purchaseId: string;
  /** Single-use secret for the approve/reject link. Never log or store it. */
  token: string;
  expiresAt: Date;
  amount: Money;
  reasons: readonly Reason[];
}

export interface ApprovalNotifier {
  notify(request: ApprovalRequest): Promise<void>;
}

export interface Ranker {
  /** Returns candidate ids and quantities only. Prices in the proposal, if any, are never read. */
  rank(intent: PurchaseIntent, candidates: readonly Candidate[]): Promise<Proposal>;
}

export interface GatewayOrder {
  providerOrderId: string;
  /**
   * The provider's order status in Mandate's neutral vocabulary, which providers translate their own
   * statuses into: `created` (no payment attempt yet), `attempted` (a checkout is open / payment in
   * progress), `paid` (the payment is captured and settled).
   */
  status: 'created' | 'attempted' | 'paid';
  /** The provider's own status string, kept for the audit trail. */
  providerStatus?: string;
  /** The provider's payment id once one exists (Razorpay `pay_...`, a PayPal capture id). */
  providerPaymentId?: string;
  /** Where the buyer approves the order, when the provider needs a hosted page. */
  approveUrl?: string;
  /** The amount the provider reports as taken, when it reports any. */
  capturedAmount?: Money;
  /** A capture is in flight but not settled yet: committed, not paid; the budget stays held. */
  capturePending?: true;
}

/** Provider-neutral notes carried on a provider order for reconciliation and audit. */
export interface OrderNotes {
  requestId: string;
  quoteId: string;
  policyDecisionId: string;
}

export type GatewayFailureKind = 'UNKNOWN_OUTCOME' | 'REJECTED';

/** A payment failure with the outcome classified. UNKNOWN_OUTCOME must be reconciled, never retried blindly. */
export class GatewayError extends Error {
  readonly kind: GatewayFailureKind;
  readonly code: string;

  constructor(kind: GatewayFailureKind, code: string) {
    super(`Payment ${kind === 'UNKNOWN_OUTCOME' ? 'outcome unknown' : 'rejected'}: ${code}`);
    this.name = 'GatewayError';
    this.kind = kind;
    this.code = code;
  }
}

export interface CreateOrderInput {
  amount: Money;
  /** Unique per provider: replays must reuse the existing order, never double-create (hard rule 5). */
  idempotencyKey: string;
  /** The policy decision (or its approval) that authorizes this order. */
  reference: string;
  description?: string;
  /** Free-form provider notes: {requestId, quoteId, policyDecisionId} link the order back to Mandate. */
  notes?: Readonly<OrderNotes>;
}

export interface CaptureOrSettleInput {
  providerOrderId: string;
  /** The provider's payment id, when the caller knows one (e.g. a checkout callback). */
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

export interface PaymentGateway {
  createOrder(input: CreateOrderInput): Promise<GatewayOrder>;
  /**
   * Finishes a payment from the provider's own records. A manual-capture provider captures here; an
   * auto-capture provider (Razorpay) verifies the captured payment and settles. The caller never
   * trusts a client callback for money state: the provider's response decides.
   */
  captureOrSettle(input: CaptureOrSettleInput): Promise<GatewayOrder>;
  /** Read-only and authoritative: reconciliation trusts this, never a webhook payload. */
  reconcile(providerOrderId: string): Promise<GatewayOrder>;
  /**
   * Not wired into the purchase flow yet. Providers implement a typed stub so the contract is
   * explicit: refunding through any other path would skip the audit trail.
   */
  refund(input: RefundInput): Promise<{ providerRefundId: string }>;
  /**
   * Verifies a webhook delivery against its raw body. Throws when verification cannot be performed,
   * so the caller answers non-2xx and the provider redelivers.
   */
  verifyWebhook(headers: Readonly<Record<string, string | string[] | undefined>>, rawBody: string): Promise<boolean>;
}
