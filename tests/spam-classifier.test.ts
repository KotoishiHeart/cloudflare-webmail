import { describe, expect, it } from 'vitest';
import {
  SPAM_BACKFILL_THRESHOLD,
  SPAM_INBOUND_THRESHOLD,
  buildSpamPrompt,
  classifySpamMail,
  parseSpamVerdict,
  spamThresholdFor,
} from '../apps/jobs/src/spam-classifier.js';

describe('spam classifier', () => {
  it('parses a JSON verdict and rejects malformed replies', () => {
    expect(parseSpamVerdict('{"spam": true, "score": 0.92, "reason": "フィッシングのため"}')).toEqual({
      isSpam: true,
      score: 0.92,
      reason: 'フィッシングのため',
    });
    expect(parseSpamVerdict('判定結果:\n{"spam": false, "score": 0.05, "reason": "通常の連絡"}')).toEqual({
      isSpam: false,
      score: 0.05,
      reason: '通常の連絡',
    });
    expect(parseSpamVerdict('not json')).toBeNull();
    expect(parseSpamVerdict('{"spam": true, "score": 1.5, "reason": "x"}')).toBeNull();
    expect(parseSpamVerdict('{"spam": "yes", "score": 0.9, "reason": "x"}')).toBeNull();
    expect(parseSpamVerdict('{"spam": true, "score": 0.9}')).toBeNull();
  });

  it('uses a higher threshold for the backfill than for fresh inbound mail', () => {
    expect(spamThresholdFor('inbound')).toBe(SPAM_INBOUND_THRESHOLD);
    expect(spamThresholdFor('backfill')).toBe(SPAM_BACKFILL_THRESHOLD);
    expect(SPAM_BACKFILL_THRESHOLD).toBeGreaterThan(SPAM_INBOUND_THRESHOLD);
  });

  it('builds a prompt from sender, subject and body text', () => {
    const prompt = buildSpamPrompt({
      sender: '怪しい送信者 <scam@example.net>',
      subject: 'アカウント停止のお知らせ',
      bodyText: '今すぐ確認してください。',
    });
    expect(prompt).toContain('scam@example.net');
    expect(prompt).toContain('アカウント停止のお知らせ');
    expect(prompt).toContain('今すぐ確認してください。');
  });

  it('returns null without an LLM call and on a failed call', async () => {
    const input = { sender: 'a@example.net', subject: 'hi', bodyText: 'hello' };
    expect(await classifySpamMail(undefined, input)).toBeNull();
    expect(await classifySpamMail(async () => null, input)).toBeNull();
    expect(await classifySpamMail(async () => 'garbage', input)).toBeNull();
  });

  it('returns the parsed verdict from the model reply', async () => {
    const verdict = await classifySpamMail(
      async () => '{"spam": true, "score": 0.88, "reason": "賞金詐欺のため"}',
      { sender: 'a@example.net', subject: '当選', bodyText: 'おめでとうございます' },
    );
    expect(verdict).toEqual({ isSpam: true, score: 0.88, reason: '賞金詐欺のため' });
  });
});
