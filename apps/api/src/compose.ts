import { createServingAdapter, LlmClient, LlmConfigError, LlmIntentParser, LlmRanker, loadLlmConfig, type Logger, type ProviderAdapter } from '@mandate/llm';
import type { FastifyBaseLogger } from 'fastify';
import type { Db } from './db/db.js';
import { loadZapierConfig, ZapierApprovalNotifier, ZapierConfigError } from './modules/approvals/zapier.js';
import { FixtureCatalog } from './modules/catalog/fixture.js';
import { MandateService } from './modules/mandates/service.js';
import { razorpayGatewayFromEnv } from './modules/payments/gateway.js';
import { PurchaseService } from './modules/purchases/service.js';
import { RazorpayWebhookHandler } from './modules/webhooks/razorpay.js';
import { purchaseRequestsToday } from './http/protection.js';

export type Env = Readonly<Record<string, string | undefined>>;

export interface ComposeOptions {
  env: Env;
  db?: Db;
  log: Pick<FastifyBaseLogger, 'debug' | 'info' | 'warn' | 'error'>;
  /** Tests inject a scripted provider; production builds the adapter LLM_PROVIDER names. */
  llmAdapter?: ProviderAdapter;
  /** Tests inject a fake fetch for Razorpay. */
  razorpayFetch?: (url: string, init: RequestInit) => Promise<Response>;
  /** Tests inject a fake fetch for the Zapier webhook. */
  zapierFetch?: (url: string, init: RequestInit) => Promise<Response>;
  /** PURCHASES_ENABLED (#62). Default true. Off: the purchase service refuses every money-moving and LLM path. */
  purchasesEnabled?: boolean;
}

/** A feature that is off, and the variable names (never values) that would turn it on. */
export interface Disabled {
  feature: 'purchases' | 'razorpay-webhooks' | 'approval-notifications';
  missing: readonly string[];
}

export interface Composition {
  /** Needs only the database. */
  mandates?: MandateService;
  purchases?: PurchaseService;
  razorpayWebhooks?: RazorpayWebhookHandler;
  /** Today's LLM-consuming requests, for the daily cap (#62). Set whenever purchases are. */
  countLlmRequestsToday?: () => Promise<number>;
  disabled: Disabled[];
}

/** pino takes (fields, message); the LLM layer's Logger takes (message, fields). Fields are metadata only. */
export function llmLogger(log: ComposeOptions['log']): Logger {
  return {
    debug: (message, fields) => log.debug(fields, message),
    info: (message, fields) => log.info(fields, message),
    warn: (message, fields) => log.warn(fields, message),
    error: (message, fields) => log.error(fields, message),
  };
}

/**
 * The composition root. Each feature is wired only when all of its configuration is present, so the API
 * still starts (health, readiness) on a partial setup and says exactly what is missing. The catalog is the
 * offline fixture until Channel3 is verified (#16).
 */
export function compose(options: ComposeOptions): Composition {
  const { env, db, log } = options;
  const missing: string[] = db ? [] : ['DATABASE_URL'];

  let client: LlmClient | undefined;
  try {
    const config = loadLlmConfig(env);
    const logger = llmLogger(log);
    client = new LlmClient({
      adapter: options.llmAdapter ?? createServingAdapter(config, logger),
      timeoutMs: config.timeoutMs,
      maxOutputTokens: config.maxOutputTokens,
      logger,
    });
  } catch (error) {
    if (!(error instanceof LlmConfigError)) throw error;
    missing.push(...error.variables);
  }

  const razorpay = razorpayGatewayFromEnv(env, options.razorpayFetch);
  if (!razorpay.ok) missing.push(...razorpay.variables);

  const mandates = db ? { mandates: new MandateService(db) } : {};
  if (!db || !client || !razorpay.ok) {
    return {
      ...mandates,
      disabled: [
        { feature: 'purchases', missing },
        { feature: 'razorpay-webhooks', missing: [...missing, 'RAZORPAY_WEBHOOK_SECRET'] },
      ],
    };
  }

  // Approval messages are optional: without them, approvals wait for the expiry sweep.
  const disabled: Disabled[] = [];
  let approvalNotifier: ZapierApprovalNotifier | undefined;
  try {
    const zapier = loadZapierConfig(env);
    if (zapier) approvalNotifier = new ZapierApprovalNotifier(zapier, options.zapierFetch);
    else disabled.push({ feature: 'approval-notifications', missing: ['ZAPIER_APPROVAL_WEBHOOK_URL', 'WEB_APP_URL'] });
  } catch (error) {
    if (!(error instanceof ZapierConfigError)) throw error;
    disabled.push({ feature: 'approval-notifications', missing: error.variables });
  }

  const purchases = new PurchaseService({
    db,
    intentParser: new LlmIntentParser(client),
    catalog: new FixtureCatalog({ onDropped: (count) => log.warn({ count }, 'catalog.dropped') }),
    ranker: new LlmRanker(client),
    payments: razorpay.gateway,
    ...(approvalNotifier ? { approvalNotifier } : {}),
    ...(options.purchasesEnabled === undefined ? {} : { paymentsEnabled: options.purchasesEnabled }),
  });
  const countLlmRequestsToday = () => purchaseRequestsToday(db, new Date());
  if (!razorpay.webhooksEnabled) {
    return { ...mandates, purchases, countLlmRequestsToday, disabled: [...disabled, { feature: 'razorpay-webhooks', missing: ['RAZORPAY_WEBHOOK_SECRET'] }] };
  }
  return { ...mandates, purchases, countLlmRequestsToday, razorpayWebhooks: new RazorpayWebhookHandler({ db, payments: razorpay.gateway, purchases }), disabled };
}
