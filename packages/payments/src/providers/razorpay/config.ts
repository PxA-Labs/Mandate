import { inspect } from 'node:util';
import { z } from 'zod';

const REDACTED = '[REDACTED]';

/** Holds a credential. Every serialization path prints [REDACTED]; only reveal() returns the value. */
export class Secret {
  readonly #value: string;

  constructor(value: string) {
    this.#value = value;
  }

  reveal(): string {
    return this.#value;
  }

  toJSON(): string {
    return REDACTED;
  }

  toString(): string {
    return REDACTED;
  }

  [inspect.custom](): string {
    return REDACTED;
  }
}

/** Test mode only (hard rule 6). There is deliberately no setting that selects the live API or live keys. */
export const RAZORPAY_TEST_BASE_URL = 'https://api.razorpay.com';

/**
 * Razorpay keys identify the mode they belong to: test keys are rzp_test_*. Anything else would be a live
 * key, which this build refuses by design.
 */
export function isTestKey(keyId: string): boolean {
  return keyId.startsWith('rzp_test_');
}

export interface RazorpayConfig {
  baseUrl: typeof RAZORPAY_TEST_BASE_URL;
  keyId: string;
  keySecret: Secret;
  timeoutMs: number;
  /** Secret for verifying webhook signatures. Without it the webhook route is not served. */
  webhookSecret?: Secret;
}

/** Names only, never values: a value could be the secret itself. */
export class RazorpayConfigError extends Error {
  readonly variables: readonly string[];

  constructor(variables: readonly string[]) {
    super(`Invalid Razorpay configuration: ${variables.join(', ')}`);
    this.name = 'RazorpayConfigError';
    this.variables = variables;
  }
}

const emptyAsUnset = (value: unknown) => (value === '' ? undefined : value);

const EnvSchema = z.object({
  RAZORPAY_KEY_ID: z.preprocess(emptyAsUnset, z.string().min(1)),
  RAZORPAY_KEY_SECRET: z.preprocess(emptyAsUnset, z.string().min(1)),
  RAZORPAY_TIMEOUT_MS: z.preprocess(emptyAsUnset, z.coerce.number().int().min(1_000).max(60_000).default(20_000)),
  RAZORPAY_WEBHOOK_SECRET: z.preprocess(emptyAsUnset, z.string().min(1).optional()),
});

/**
 * The only place the payments module reads configuration or credentials. Reads the given env object only,
 * so callers and tests control exactly what is visible. Refuses any key that is not a test key.
 */
export function loadRazorpayConfig(env: Readonly<Record<string, string | undefined>> = process.env): RazorpayConfig {
  const parsed = EnvSchema.safeParse(env);
  if (!parsed.success) {
    const variables = [...new Set(parsed.error.issues.map((issue) => String(issue.path[0] ?? 'env')))].sort();
    throw new RazorpayConfigError(variables);
  }
  if (!isTestKey(parsed.data.RAZORPAY_KEY_ID)) {
    throw new RazorpayConfigError(['RAZORPAY_KEY_ID']);
  }
  return {
    baseUrl: RAZORPAY_TEST_BASE_URL,
    keyId: parsed.data.RAZORPAY_KEY_ID,
    keySecret: new Secret(parsed.data.RAZORPAY_KEY_SECRET),
    timeoutMs: parsed.data.RAZORPAY_TIMEOUT_MS,
    ...(parsed.data.RAZORPAY_WEBHOOK_SECRET === undefined
      ? {}
      : { webhookSecret: new Secret(parsed.data.RAZORPAY_WEBHOOK_SECRET) }),
  };
}
