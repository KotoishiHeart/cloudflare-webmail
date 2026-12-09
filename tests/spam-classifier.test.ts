import { describe, expect, it } from 'vitest';
import {
  SPAM_BACKFILL_THRESHOLD,
  SPAM_INBOUND_THRESHOLD,
  buildSpamState,
  classifySpamMail,
  createWorkersAiCall,
  parseSpamProbability,
  spamThresholdFor,
} from '../apps/jobs/src/spam-classifier.js';

// The Workers AI binding's run is a method that touches private fields,
// so it breaks when called detached from its binding (the live error is
// "Cannot set properties of undefined (setting '#options')"). The fake
// reproduces that: its run writes a private field, so a detached call
// throws the same way the real binding does.
class FakeAiWithOptions {
  #options: Record<string, unknown> = {};

  constructor(private probability: number) {}

  async run(): Promise<{ answers: { spam: { noul: number } } }> {
    this.#options = { called: true };
    return { answers: { spam: { noul: this.probability } } };
  }
}

describe('spam classifier', () => {
  it('reads the spam probability from a decision-model reply', () => {
    expect(parseSpamProbability({ answers: { spam: 0.92 } })).toBe(0.92);
    expect(parseSpamProbability({ answers: { spam: { noul: 0.92 } } })).toBe(0.92);
    expect(parseSpamProbability({ answers: { spam: { probability: 0.31 } } })).toBe(0.31);
    expect(parseSpamProbability({ answers: { spam: 1.5 } })).toBeNull();
    expect(parseSpamProbability({ answers: { spam: 'high' } })).toBeNull();
    expect(parseSpamProbability({ answers: {} })).toBeNull();
    expect(parseSpamProbability({})).toBeNull();
    expect(parseSpamProbability(null)).toBeNull();
  });

  it('uses a higher threshold for the backfill than for fresh inbound mail', () => {
    expect(spamThresholdFor('inbound')).toBe(SPAM_INBOUND_THRESHOLD);
    expect(spamThresholdFor('backfill')).toBe(SPAM_BACKFILL_THRESHOLD);
    expect(SPAM_BACKFILL_THRESHOLD).toBeGreaterThan(SPAM_INBOUND_THRESHOLD);
  });

  it('builds a state from sender, subject and body text', () => {
    const state = buildSpamState({
      sender: '怪しい送信者 <scam@example.net>',
      subject: 'アカウント停止のお知らせ',
      bodyText: '今すぐ確認してください。',
    });
    expect(state).toContain('scam@example.net');
    expect(state).toContain('アカウント停止のお知らせ');
    expect(state).toContain('今すぐ確認してください。');
  });

  it('returns null without a decision call and on a failed call', async () => {
    const input = { sender: 'a@example.net', subject: 'hi', bodyText: 'hello' };
    expect(await classifySpamMail(undefined, input)).toBeNull();
    expect(await classifySpamMail(async () => null, input)).toBeNull();
    expect(await classifySpamMail(async () => 1.5, input)).toBeNull();
  });

  it('returns the spam probability from the decision call', async () => {
    const score = await classifySpamMail(
      async () => 0.88,
      { sender: 'a@example.net', subject: '当選', bodyText: 'おめでとうございます' },
    );
    expect(score).toBe(0.88);
  });

  it('reads the probability through the Workers AI adapter', async () => {
    const call = createWorkersAiCall(new FakeAiWithOptions(0.93));
    expect(call).toBeDefined();
    const score = await classifySpamMail(
      call,
      { sender: 'a@example.net', subject: '当選', bodyText: 'おめでとうございます' },
    );
    expect(score).toBe(0.93);
  });

  it('returns undefined from the adapter without an AI binding', () => {
    expect(createWorkersAiCall(undefined)).toBeUndefined();
    expect(createWorkersAiCall(null)).toBeUndefined();
    expect(createWorkersAiCall({})).toBeUndefined();
  });
});
