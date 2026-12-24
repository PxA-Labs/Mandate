-- 0006: Mandate for Razorpay. Money was already stored as integer minor units; the unit is now the paisa
-- (INR) everywhere, which is a data change (seed, fixture, evals), not a column-type change.
-- Order columns:
--   * razorpay_order_id lives in provider_order_id; the receipt (Razorpay's idempotency key) in idempotency_key.
--   * provider_payment_id stores the Razorpay payment id (pay_...) once a payment exists.
--   * approve_url was PayPal's hosted approval page; Razorpay Checkout opens client-side from the order id.
--   * capture_deferred_at existed for PayPal's manual capture behind the kill switch. Razorpay auto-captures,
--     so there is no capture of ours to defer.
ALTER TABLE payment_order
  ADD COLUMN provider_payment_id text,
  DROP COLUMN approve_url,
  DROP COLUMN capture_deferred_at;

ALTER TABLE payment_order
  ALTER COLUMN provider SET DEFAULT 'razorpay';

-- Quote supersession: when a price change re-quotes an approved request, the new policy decision points at
-- the one it supersedes. Old rows are never mutated, so the audit trail keeps the full chain.
ALTER TABLE policy_decision
  ADD COLUMN supersedes_decision_id uuid REFERENCES policy_decision (id);

-- A request can now hold more than one quote over its lifetime (the stale one is superseded, not edited),
-- so the latest cart (by quote_no) is the current quote, and "the latest decision" needs an insertion-order
-- tiebreaker that a paused clock cannot defeat.
ALTER TABLE cart DROP CONSTRAINT cart_purchase_request_id_key;

CREATE SEQUENCE cart_quote_no_seq;
ALTER TABLE cart ADD COLUMN quote_no bigint;
ALTER TABLE cart ALTER COLUMN quote_no SET DEFAULT nextval('cart_quote_no_seq');
UPDATE cart SET quote_no = nextval('cart_quote_no_seq') WHERE quote_no IS NULL;

CREATE SEQUENCE policy_decision_no_seq;
ALTER TABLE policy_decision ADD COLUMN decision_no bigint;
ALTER TABLE policy_decision ALTER COLUMN decision_no SET DEFAULT nextval('policy_decision_no_seq');
UPDATE policy_decision SET decision_no = nextval('policy_decision_no_seq') WHERE decision_no IS NULL;
