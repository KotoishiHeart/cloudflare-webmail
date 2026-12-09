// LLM spam classification for inbound mail, via Workers AI.
//
// The classifier is a thin seam over Cloudflare's Clef-Flash decision
// model: callers pass a `SpamDecisionCall` (a mail state in, the spam
// probability out), so the decision call can be faked in tests and the
// state building, validation and thresholds stay testable without a
// Worker. `createWorkersAiCall` adapts the real Workers AI binding to
// that seam.
//
// Clef-Flash is not a chat model: it takes a state plus one typed
// question and returns a probability per option in a single forward
// pass. There is no free-form text to parse, so a verdict is either a
// number in [0, 1] or null ("could not classify": no AI binding, a
// failed call, or an unexpected reply). Callers must leave the message
// unclassified in that case (the backfill retries it later) rather
// than guessing. There is also no reason text: the stored reason is
// empty for model verdicts.
export type SpamDecisionCall = (state: string) => Promise<number | null>;

export type SpamClassificationInput = {
  sender: string;
  subject: string;
  bodyText: string;
};

export const SPAM_MODEL = '@cf/cloudflare/clef-flash';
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
export function createWorkersAiCall(ai: unknown): SpamDecisionCall | undefined {
  if (ai === null || typeof ai !== 'object') {
    console.log(JSON.stringify({ event: 'spam.ai_binding_missing' }));
    return undefined;
  }
  const run = (ai as { run?: unknown }).run;
  if (typeof run !== 'function') {
    console.log(JSON.stringify({ event: 'spam.ai_binding_missing' }));
    return undefined;
  }
  // The binding's run is a method that touches private fields, so it
  // must stay bound to the binding: calling the detached function fails
  // with "Cannot set properties of undefined (setting '#options')".
  const call = (
    run as (model: string, input: unknown) => Promise<unknown>
  ).bind(ai);
  return async (state: string): Promise<number | null> => {
    let output: unknown;
    try {
      output = await call(SPAM_MODEL, {
        model: 'clef-flash',
        state,
        questions: {
          spam: { type: 'noul', instructions: SPAM_QUESTION },
        },
      });
    } catch (error) {
      console.log(JSON.stringify({
        event: 'spam.ai_call_failed',
        error: error instanceof Error ? error.message : String(error),
      }));
      return null;
    }
    const score = parseSpamProbability(output);
    if (score === null) {
      console.log(JSON.stringify({
        event: 'spam.ai_unparseable',
        shape: describeOutputShape(output),
      }));
    }
    return score;
  };
}

export async function classifySpamMail(
  call: SpamDecisionCall | undefined,
  input: SpamClassificationInput,
): Promise<number | null> {
  if (call === undefined) return null;
  const score = await call(buildSpamState(input));
  if (score === null) return null;
  return isValidSpamScore(score) ? score : null;
}

export function buildSpamState(input: SpamClassificationInput): string {
  const body = (input.bodyText ?? '').slice(0, SPAM_BODY_LIMIT);
  return [
    `From: ${input.sender}`,
    `Subject: ${input.subject}`,
    'Body:',
    body === '' ? '(empty)' : body,
  ].join('\n');
}

export function parseSpamProbability(output: unknown): number | null {
  if (output === null || typeof output !== 'object') return null;
  const answers = (output as { answers?: unknown }).answers;
  if (answers === null || typeof answers !== 'object') return null;
  const spam = (answers as { spam?: unknown }).spam;
  if (typeof spam === 'number') return isValidSpamScore(spam) ? spam : null;
  if (spam !== null && typeof spam === 'object') {
    // The SystemOne API returns a noul answer as an object holding the
    // probability under the `noul` key (`response.answers.spam.noul`).
    // Also accept a bare `probability` field for tolerance.
    const record = spam as { noul?: unknown; probability?: unknown };
    for (const key of ['noul', 'probability'] as const) {
      const value = record[key];
      if (typeof value === 'number' && isValidSpamScore(value)) return value;
    }
  }
  return null;
}

// Describe only the shape of a decision-model reply (key names and
// value types) for diagnostics; never log the reply content itself,
// which may quote the mail being judged.
function describeOutputShape(output: unknown): string {
  if (output === null || typeof output !== 'object') return typeof output;
  const answers = (output as { answers?: unknown }).answers;
  if (answers === null || typeof answers !== 'object') {
    return `object keys=${Object.keys(output).join(',')}`;
  }
  const spam = (answers as { spam?: unknown }).spam;
  return `answers.spam=${spam === null ? 'null' : typeof spam}`
    + (spam !== null && typeof spam === 'object'
      ? ` keys=${Object.keys(spam).join(',')}`
      : '');
}

function isValidSpamScore(score: number): boolean {
  return Number.isFinite(score) && score >= 0 && score <= 1;
}

const SPAM_QUESTION = [
  'Is this mail spam (unsolicited advertising, phishing, a scam, or a malware lure)',
  'rather than legitimate mail? Consider the sender, subject and body together:',
  'threats of account suspension, urgent payment or prize claims, mismatched sender',
  'and content, and suspicious links point to spam; personal correspondence, receipts,',
  'and notifications the user likely signed up for point to legitimate mail.',
].join(' ');
