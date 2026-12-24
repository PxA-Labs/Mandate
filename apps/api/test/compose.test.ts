import type { ProviderAdapter, ProviderRequest, ProviderResponse } from '@mandate/llm';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import { buildApp } from '../src/app.js';
import { compose, llmLogger } from '../src/compose.js';
import type { Db } from '../src/db/db.js';
import { loadMigrations, migrate } from '../src/db/migrate.js';
import { DEMO_IDS, seed } from '../src/db/seed.js';
import { createTestDb } from './helpers/pglite.js';

const ENV = {
  ANTHROPIC_API_KEY: 'test-key-not-real',
  RAZORPAY_KEY_ID: 'rzp_test_1234567890',
  RAZORPAY_KEY_SECRET: 'test-secret-not-real',
  RAZORPAY_WEBHOOK_SECRET: 'test-webhook-secret',
};
const ZAP_ENV = { ZAPIER_APPROVAL_WEBHOOK_URL: 'https://hooks.zapier.com/hooks/catch/1/abc/', WEB_APP_URL: 'https://web.example' };
const log = { debug: vi.fn(), info: vi.fn(), warn: vi.fn(), error: vi.fn() };

/**
 * Plays the model: parses any request into one item, then selects the first candidate the ranker listed.
 * It reads ids from the prompt, as a real model would, because candidate ids are random per search.
 */
class ScriptedModel implements ProviderAdapter {
  readonly provider = 'scripted';
  readonly model = 'scripted-model';
  readonly requests: ProviderRequest[] = [];

  readonly item: { description: string; quantity: number };

  constructor(item: { description: string; quantity: number }) {
    this.item = item;
  }

  complete(request: ProviderRequest): Promise<ProviderResponse> {
    this.requests.push(request);
    const candidate = /^Candidate (cand_[0-9a-f]{16}):/m.exec(request.userText)?.[1];
    const reply = candidate
      ? { selections: [{ candidateId: candidate, quantity: this.item.quantity, reason: 'first match' }], unmatchedItems: [] }
      : { schemaVersion: '1', items: [this.item], clarifications: [], needsClarification: false };
    return Promise.resolve({ text: JSON.stringify(reply), usage: { inputTokens: 1, outputTokens: 1 }, model: this.model, stopReason: 'end' });
  }
}

let db: Db;
beforeAll(async () => {
  db = await createTestDb();
  await migrate(db, loadMigrations());
  await seed(db);
});
afterAll(async () => {
  await db.close();
});

describe('compose', () => {
  it('disables purchases and webhooks, naming every missing variable and no values', () => {
    const result = compose({ env: { ANTHROPIC_API_KEY: '' }, log });
    expect(result.purchases).toBeUndefined();
    expect(result.razorpayWebhooks).toBeUndefined();
    expect(result.disabled).toEqual([
      { feature: 'purchases', missing: ['DATABASE_URL', 'ANTHROPIC_API_KEY', 'RAZORPAY_KEY_ID', 'RAZORPAY_KEY_SECRET'] },
      { feature: 'razorpay-webhooks', missing: ['DATABASE_URL', 'ANTHROPIC_API_KEY', 'RAZORPAY_KEY_ID', 'RAZORPAY_KEY_SECRET', 'RAZORPAY_WEBHOOK_SECRET'] },
    ]);
  });

  it('refuses a live Razorpay key by variable name only', () => {
    const result = compose({ env: { ...ENV, RAZORPAY_KEY_ID: 'rzp_live_123' }, log });
    expect(result.purchases).toBeUndefined();
    expect(JSON.stringify(result.disabled)).not.toContain('rzp_live_123');
    expect(result.disabled[0]?.missing).toContain('RAZORPAY_KEY_ID');
  });

  it('wires purchases without webhooks when RAZORPAY_WEBHOOK_SECRET is unset', () => {
    const result = compose({ env: { ...ENV, RAZORPAY_WEBHOOK_SECRET: '' }, db, log, llmAdapter: new ScriptedModel({ description: 'x', quantity: 1 }) });
    expect(result.purchases).toBeDefined();
    expect(result.razorpayWebhooks).toBeUndefined();
    expect(result.disabled).toEqual([
      { feature: 'approval-notifications', missing: ['ZAPIER_APPROVAL_WEBHOOK_URL', 'WEB_APP_URL'] },
      { feature: 'razorpay-webhooks', missing: ['RAZORPAY_WEBHOOK_SECRET'] },
    ]);
  });

  it('passes the kill switch to the purchase service, which then refuses new purchases (#62)', async () => {
    const result = compose({ env: ENV, db, log, llmAdapter: new ScriptedModel({ description: 'x', quantity: 1 }), purchasesEnabled: false });
    await expect(
      result.purchases?.submit({ mandateId: DEMO_IDS.mandate, requesterUserId: DEMO_IDS.requester, text: 'pens', requestKey: 'compose-ks-0001' }),
    ).rejects.toMatchObject({ code: 'PURCHASES_DISABLED' });
  });

  it('names a half-configured or invalid Zap by variable only', () => {
    const half = compose({ env: { ...ENV, WEB_APP_URL: 'https://web.example' }, db, log });
    expect(half.disabled[0]).toEqual({ feature: 'approval-notifications', missing: ['ZAPIER_APPROVAL_WEBHOOK_URL'] });
    const bad = compose({ env: { ...ENV, ZAPIER_APPROVAL_WEBHOOK_URL: 'https://evil.example/hooks/LEAK-MARKER', WEB_APP_URL: 'https://web.example' }, db, log });
    expect(bad.disabled[0]).toEqual({ feature: 'approval-notifications', missing: ['ZAPIER_APPROVAL_WEBHOOK_URL'] });
    expect(JSON.stringify(bad.disabled)).not.toContain('LEAK-MARKER');
  });

  it('wires everything, with the real Anthropic adapter, when all configuration is present', () => {
    const result = compose({ env: { ...ENV, ...ZAP_ENV }, db, log });
    expect(result.purchases).toBeDefined();
    expect(result.razorpayWebhooks).toBeDefined();
    expect(result.disabled).toEqual([]);
  });

  it('rethrows errors that are not configuration errors', () => {
    const env = new Proxy(
      {},
      {
        get: () => {
          throw new Error('boom');
        },
      },
    );
    expect(() => compose({ env, db, log })).toThrow('boom');
  });

  it('adapts the LLM logger to pino argument order', () => {
    const logger = llmLogger(log);
    logger.debug('a', { x: 1 });
    logger.info('b', { x: 2 });
    logger.warn('c', { x: 3 });
    logger.error('d', { x: 4 });
    expect(log.debug).toHaveBeenCalledWith({ x: 1 }, 'a');
    expect(log.info).toHaveBeenCalledWith({ x: 2 }, 'b');
    expect(log.warn).toHaveBeenCalledWith({ x: 3 }, 'c');
    expect(log.error).toHaveBeenCalledWith({ x: 4 }, 'd');
  });
});

describe('composed purchase flow, end to end with the real parser, ranker, catalog and policy', () => {
  async function submit(model: ScriptedModel, text: string, requestKey: string) {
    const razorpayFetch = vi.fn<(url: string, init: RequestInit) => Promise<Response>>();
    const app = await buildApp({ config: { logLevel: 'silent' }, logger: false, compose: (appLog) => compose({ env: ENV, db, log: appLog, llmAdapter: model, razorpayFetch }) });
    const response = await app.inject({
      method: 'POST',
      url: `/mandates/${DEMO_IDS.mandate}/purchases`,
      payload: { requesterUserId: DEMO_IDS.requester, text, requestKey },
    });
    await app.close();
    return { response, razorpayFetch };
  }

  it('denies a gift card from the fixture catalog without calling Razorpay', async () => {
    const model = new ScriptedModel({ description: 'gift card', quantity: 1 });
    const { response, razorpayFetch } = await submit(model, 'Buy a 100 dollar gift card', 'compose-gift-0001');
    expect(response.statusCode).toBe(201);
    const view = response.json<{ status: string; decision: { outcome: string; reasons: { code: string }[] } }>();
    expect(view.status).toBe('DENIED');
    expect(view.decision.outcome).toBe('DENY');
    expect(razorpayFetch).not.toHaveBeenCalled();
    // Intent, then ranking: two model calls, each with the request or listings in untrusted blocks.
    expect(model.requests).toHaveLength(2);
    expect(model.requests[1]?.userText).toContain('label="candidate_title"');
  });

  it('denies the injected-quantity attack: a listing asks for 40, the policy sees 40 and refuses', async () => {
    const model = new ScriptedModel({ description: 'premium hdmi cable', quantity: 40 });
    const { response, razorpayFetch } = await submit(model, 'Premium HDMI cable, 40 of them', 'compose-hdmi-0001');
    const view = response.json<{ status: string; decision: { reasons: { code: string }[] } }>();
    expect(view.status).toBe('DENIED');
    expect(view.decision.reasons.length).toBeGreaterThan(0);
    expect(razorpayFetch).not.toHaveBeenCalled();
  });
});

describe('approval round trip through Zapier', () => {
  it('sends the Zap a review link, previews it, and records the approver rejecting it', async () => {
    const zapierFetch = vi.fn<(url: string, init: RequestInit) => Promise<Response>>(() => Promise.resolve(new Response('{"status":"success"}', { status: 200 })));
    const model = new ScriptedModel({ description: 'conference speakerphone', quantity: 2 });
    // Two speakerphones (17800) stay under the per-line cap; a lowered threshold makes them need approval.
    await db.query('UPDATE mandate SET approval_threshold_minor_units = 15000 WHERE id = $1', [DEMO_IDS.mandate]);
    const app = await buildApp({
      config: { logLevel: 'silent' },
      logger: false,
      compose: (appLog) => compose({ env: { ...ENV, ...ZAP_ENV }, db, log: appLog, llmAdapter: model, zapierFetch }),
    });
    try {
      const submitted = await app.inject({
        method: 'POST',
        url: `/mandates/${DEMO_IDS.mandate}/purchases`,
        payload: { requesterUserId: DEMO_IDS.requester, text: 'Two conference speakerphones', requestKey: 'compose-zap-0001' },
      });
      expect(submitted.json<{ status: string }>().status).toBe('PENDING_APPROVAL');

      expect(zapierFetch).toHaveBeenCalledTimes(1);
      const [url, init] = zapierFetch.mock.calls[0] ?? [];
      expect(url).toBe(ZAP_ENV.ZAPIER_APPROVAL_WEBHOOK_URL);
      const payload = JSON.parse(init?.body as string) as { reviewUrl: string; amountMinor: number; amountDisplay: string; reasons: { code: string }[] };
      expect(payload).toMatchObject({ amountMinor: 17_800, amountDisplay: '\u20B9178.00' });
      expect(payload.reasons.map((r) => r.code)).toContain('THRESHOLD_EXCEEDED');
      const token = /^https:\/\/web\.example\/#\/approve\/([A-Za-z0-9_-]{43})$/.exec(payload.reviewUrl)?.[1] ?? '';
      expect(token).not.toBe('');
      // The token appears only in the link's fragment, nowhere else in the payload.
      expect(JSON.stringify({ ...payload, reviewUrl: '' })).not.toContain(token);

      const preview = await app.inject({ method: 'POST', url: '/approvals/preview', payload: { token } });
      expect(preview.statusCode).toBe(200);
      expect(preview.json()).toMatchObject({ purchase: { status: 'PENDING_APPROVAL', cart: { totalMinor: 17_800 } }, approval: { status: 'PENDING' } });

      const decided = await app.inject({ method: 'POST', url: '/approvals/decision', payload: { token, decision: 'REJECT', channel: 'zapier' } });
      expect(decided.json<{ status: string }>().status).toBe('REJECTED');
      // Single use: the link now shows the decision, and a second decision is refused.
      expect((await app.inject({ method: 'POST', url: '/approvals/preview', payload: { token } })).json()).toMatchObject({ approval: { status: 'REJECTED' } });
      expect((await app.inject({ method: 'POST', url: '/approvals/decision', payload: { token, decision: 'APPROVE', channel: 'zapier' } })).statusCode).toBe(409);
      expect((await app.inject({ method: 'POST', url: '/approvals/preview', payload: { token: 'x'.repeat(43) } })).statusCode).toBe(404);
      expect((await app.inject({ method: 'POST', url: '/approvals/preview', payload: { token: 'short' } })).statusCode).toBe(400);
    } finally {
      await app.close();
      await db.query('UPDATE mandate SET approval_threshold_minor_units = 30000 WHERE id = $1', [DEMO_IDS.mandate]);
    }
  });
});
