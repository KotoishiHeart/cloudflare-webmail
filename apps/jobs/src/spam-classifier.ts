// LLM spam classification for inbound mail, via Workers AI.
//
// The classifier is deliberately a thin seam: callers pass a
// `SpamLlmCall` (a prompt in, the model's raw reply out), so the model
// call can be faked in tests and the prompt, parsing and thresholds
// stay testable without a Worker. `createWorkersAiCall` adapts the
// real Workers AI binding to that seam.
//
// A verdict of null means "could not classify": no AI binding, a
// failed call, or an unparsable reply. Callers must leave the message
// unclassified in that case (the backfill retries it later) rather
// than guessing.
export type SpamLlmCall = (prompt: string) => Promise<string | null>;

export type SpamClassificationInput = {
  sender: string;
  subject: string;
  bodyText: string;
};

export type SpamVerdict = {
  isSpam: boolean;
  score: number;
  reason: string;
};

export const SPAM_MODEL = '@cf/meta/llama-3.1-8b-instruct';
export const SPAM_BODY_LIMIT = 4000;
export const SPAM_INBOUND_THRESHOLD = 0.7;
// The backfill moves old mail, so it only acts when the model is more
// sure than for fresh inbound mail.
export const SPAM_BACKFILL_THRESHOLD = 0.85;

export function spamThresholdFor(source: 'inbound' | 'backfill'): number {
  return source === 'backfill' ? SPAM_BACKFILL_THRESHOLD : SPAM_INBOUND_THRESHOLD;
}

// The binding's static type differs between the generated worker
// configuration and the workers-types package, so the seam is typed
// structurally: anything with a `run(model, input)` method works.
export function createWorkersAiCall(ai: unknown): SpamLlmCall | undefined {
  if (ai === null || typeof ai !== 'object') return undefined;
  const run = (ai as { run?: unknown }).run;
  if (typeof run !== 'function') return undefined;
  const call = run as (
    model: string,
    input: unknown,
  ) => Promise<unknown>;
  return async (prompt: string): Promise<string | null> => {
    try {
      const output = await call(SPAM_MODEL, {
        messages: [
          { role: 'system', content: SPAM_SYSTEM_PROMPT },
          { role: 'user', content: prompt },
        ],
      });
      const response = (output as { response?: unknown } | null)?.response;
      return typeof response === 'string' ? response : null;
    } catch {
      return null;
    }
  };
}

export async function classifySpamMail(
  call: SpamLlmCall | undefined,
  input: SpamClassificationInput,
): Promise<SpamVerdict | null> {
  if (call === undefined) return null;
  const reply = await call(buildSpamPrompt(input));
  if (reply === null) return null;
  return parseSpamVerdict(reply);
}

export function buildSpamPrompt(input: SpamClassificationInput): string {
  const body = input.bodyText.slice(0, SPAM_BODY_LIMIT);
  return [
    `From: ${input.sender}`,
    `Subject: ${input.subject}`,
    'Body:',
    body === '' ? '(empty)' : body,
  ].join('\n');
}

export function parseSpamVerdict(reply: string): SpamVerdict | null {
  const start = reply.indexOf('{');
  const end = reply.lastIndexOf('}');
  if (start < 0 || end <= start) return null;
  let parsed: unknown;
  try {
    parsed = JSON.parse(reply.slice(start, end + 1));
  } catch {
    return null;
  }
  if (typeof parsed !== 'object' || parsed === null) return null;
  const { spam, score, reason } = parsed as Record<string, unknown>;
  if (typeof spam !== 'boolean' || typeof score !== 'number' || typeof reason !== 'string') {
    return null;
  }
  if (!Number.isFinite(score) || score < 0 || score > 1) return null;
  return { isSpam: spam, score, reason: reason.slice(0, 512) };
}

const SPAM_SYSTEM_PROMPT = [
  'You are a spam filter for a personal mailbox. Judge whether the mail below is spam',
  '(unsolicited advertising, phishing, scams, or malware lures) or legitimate mail.',
  'Consider the sender, the subject, and the body together: threats of account',
  'suspension, urgent payment or prize claims, mismatched sender and content,',
  'and suspicious links point to spam; personal correspondence, receipts, and',
  'notifications the user likely signed up for point to legitimate mail.',
  'Reply with JSON only, no other text:',
  '{"spam": true or false, "score": 0.0 to 1.0, "reason": "one short sentence in Japanese"}',
  'Score 0 means certainly legitimate, 1 means certainly spam.',
].join('\n');
