import { env } from 'cloudflare:test';
import { beforeAll, describe, expect, it } from 'vitest';
import {
  bulkUpdateWebMessageFlags,
  isTrustedSender,
  listTrustedSenders,
  provisionMailboxWithOwner,
  provisionUserWithIdentity,
  recordTrustedSender,
  removeTrustedSender,
  setMailboxMembership,
  updateWebMessageFlags,
} from '@cf-webmail/database';
import type { AccessIdentity } from '../apps/web/src/access-auth.js';
import { handleWebRequest } from '../apps/web/src/app.js';
import { parseAuthPass } from '../apps/jobs/src/auth-results.js';
import { applySpamClassificationSafely } from '../apps/jobs/src/spam-classification.js';

const ORIGIN = 'https://webmail.example.com';
const ISSUER = 'https://team.cloudflareaccess.com';
const NOW = Date.UTC(2026, 6, 16, 15);
const OWNER_ID = '019c315c-1f20-7000-8000-000000000401';
const VIEWER_ID = '019c315c-1f20-7000-8000-000000000402';
const MAILBOX_ID = '019c315c-1f20-7000-8000-000000000403';
const ACCOUNT_EMAIL = 'trusted-inbox@example.com';

const OWNER: AccessIdentity = {
  issuer: ISSUER,
  subject: 'trusted-owner',
  email: 'trusted-owner@example.com',
};
const VIEWER: AccessIdentity = {
  issuer: ISSUER,
  subject: 'trusted-viewer',
  email: 'trusted-viewer@example.com',
};

let shaCounter = 0;

async function insertInbound(
  id: string,
  sender: string,
  authPass: number | null,
  isSpam = 0,
): Promise<void> {
  shaCounter += 1;
  const sha = shaCounter.toString(16).padStart(64, 'a');
  await env.DB.prepare(`
    INSERT INTO messages (id, mailbox_id, direction, status, delivered_to,
      sender, received_at, raw_key, raw_sha256, raw_etag, raw_size,
      auth_pass, is_spam, created_at, updated_at)
    VALUES (?, ?, 'inbound', 'ready', ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
  `).bind(
    id, MAILBOX_ID, ACCOUNT_EMAIL, sender, NOW,
    `raw/${id.slice(-4)}`, sha, `etag-${id.slice(-4)}`, 100,
    authPass, isSpam, NOW, NOW,
  ).run();
}

async function spamVerdict(messageId: string) {
  return env.DB.prepare(`
    SELECT is_spam, spam_score, spam_reason FROM messages WHERE id = ?
  `).bind(messageId).first<Record<string, number | string | null>>();
}

function webRequest(path: string, init: RequestInit, identity: AccessIdentity) {
  return handleWebRequest(new Request(`${ORIGIN}${path}`, init), env, {
    authenticate: async () => ({ ok: true, identity }),
    now: () => NOW + 10,
  });
}

describe('Authentication-Results parsing', () => {
  const header = (value: string) => [{ key: 'authentication-results', value }];

  it('passes when SPF passes for the From domain', () => {
    expect(parseAuthPass(
      header('mx.example.net; spf=pass smtp.mailfrom=bizocean.jp'),
      'mailmag@bizocean.jp',
    )).toBe(true);
  });

  it('passes when DKIM passes for the From domain', () => {
    expect(parseAuthPass(
      header('mx.example.net; dkim=pass header.d=bizocean.jp header.s=sel'),
      'mailmag@bizocean.jp',
    )).toBe(true);
  });

  it('fails when SPF passes for another domain', () => {
    expect(parseAuthPass(
      header('mx.example.net; spf=pass smtp.mailfrom=other.example'),
      'mailmag@bizocean.jp',
    )).toBe(false);
  });

  it('fails when DKIM passes for another domain', () => {
    expect(parseAuthPass(
      header('mx.example.net; dkim=pass header.d=other.example'),
      'mailmag@bizocean.jp',
    )).toBe(false);
  });

  it('fails when the aligned result is a fail', () => {
    expect(parseAuthPass(
      header('mx.example.net; spf=fail smtp.mailfrom=bizocean.jp'),
      'mailmag@bizocean.jp',
    )).toBe(false);
  });

  it('passes when any DKIM signature passes for the From domain', () => {
    expect(parseAuthPass(
      header('mx.example.net; dkim=fail header.d=other.example; dkim=pass header.d=bizocean.jp'),
      'mailmag@bizocean.jp',
    )).toBe(true);
  });

  it('returns null when the header is absent', () => {
    expect(parseAuthPass([], 'mailmag@bizocean.jp')).toBe(null);
  });

  it('returns null when the header carries no SPF/DKIM result', () => {
    expect(parseAuthPass(
      header('mx.example.net; dmarc=pass'),
      'mailmag@bizocean.jp',
    )).toBe(null);
  });

  it('returns null when the From address has no domain', () => {
    expect(parseAuthPass(
      header('mx.example.net; spf=pass smtp.mailfrom=bizocean.jp'),
      'not-an-address',
    )).toBe(null);
  });
});

describe('trusted senders', () => {
  beforeAll(async () => {
    await provisionUserWithIdentity(env.DB, {
      userId: OWNER_ID,
      email: OWNER.email,
      identity: OWNER,
      now: NOW,
    });
    await provisionUserWithIdentity(env.DB, {
      userId: VIEWER_ID,
      email: VIEWER.email,
      identity: VIEWER,
      now: NOW,
    });
    await provisionMailboxWithOwner(env.DB, {
      mailboxId: MAILBOX_ID,
      ownerUserId: OWNER_ID,
      address: ACCOUNT_EMAIL,
      now: NOW,
    });
    await setMailboxMembership(env.DB, {
      mailboxId: MAILBOX_ID,
      userId: VIEWER_ID,
      role: 'viewer',
      now: NOW + 1,
    });
  });

  it('records and looks up a trusted sender case-insensitively', async () => {
    await recordTrustedSender(env.DB, MAILBOX_ID, 'MailMag@Bizocean.Example', NOW);
    expect(await isTrustedSender(env.DB, MAILBOX_ID, 'mailmag@bizocean.example')).toBe(true);
    expect(await isTrustedSender(env.DB, MAILBOX_ID, 'other@example.net')).toBe(false);
    expect(await isTrustedSender(env.DB, MAILBOX_ID, '')).toBe(false);
  });

  it('lists trusted senders sorted by address and removes them', async () => {
    await recordTrustedSender(env.DB, MAILBOX_ID, 'zzz@example.net', NOW);
    await recordTrustedSender(env.DB, MAILBOX_ID, 'aaa@example.net', NOW);
    const listed = await listTrustedSenders(env.DB, MAILBOX_ID);
    const addresses = listed.map((sender) => sender.senderAddress);
    expect(addresses).toContain('aaa@example.net');
    expect(addresses).toContain('zzz@example.net');
    expect([...addresses].sort()).toEqual(addresses);
    expect(await removeTrustedSender(env.DB, MAILBOX_ID, 'aaa@example.net')).toBe(true);
    expect(await removeTrustedSender(env.DB, MAILBOX_ID, 'aaa@example.net')).toBe(false);
    expect(await isTrustedSender(env.DB, MAILBOX_ID, 'aaa@example.net')).toBe(false);
  });

  it('skips the model for a trusted sender whose message authenticated', async () => {
    const messageId = '019c315c-1f20-7000-8000-000000000410';
    await insertInbound(messageId, 'Bizocean <mailmag@bizocean.example>', 1);
    await recordTrustedSender(env.DB, MAILBOX_ID, 'mailmag@bizocean.example', NOW);
    const calls: string[] = [];
    const result = await applySpamClassificationSafely(env.DB, async () => {
      calls.push('called');
      return 0.95;
    }, {
      mailboxId: MAILBOX_ID,
      messageId,
      senderAddress: 'mailmag@bizocean.example',
      sender: 'Bizocean <mailmag@bizocean.example>',
      subject: 'Newsletter',
      bodyText: 'Buy now, limited offer!',
      authPass: true,
    }, NOW, 'inbound');
    expect(calls).toEqual([]);
    expect(result).toEqual({ classified: true, markedSpam: false });
    await expect(spamVerdict(messageId)).resolves.toMatchObject({
      is_spam: 0,
      spam_score: 0,
      spam_reason: 'trusted-sender',
    });
  });

  it('calls the model when the trusted sender’s message failed authentication', async () => {
    const messageId = '019c315c-1f20-7000-8000-000000000411';
    await insertInbound(messageId, 'Bizocean <mailmag@bizocean.example>', 0);
    await recordTrustedSender(env.DB, MAILBOX_ID, 'mailmag@bizocean.example', NOW);
    const calls: string[] = [];
    const result = await applySpamClassificationSafely(env.DB, async () => {
      calls.push('called');
      return 0.95;
    }, {
      mailboxId: MAILBOX_ID,
      messageId,
      senderAddress: 'mailmag@bizocean.example',
      sender: 'Bizocean <mailmag@bizocean.example>',
      subject: 'Newsletter',
      bodyText: 'Buy now, limited offer!',
      authPass: false,
    }, NOW, 'inbound');
    expect(calls).toEqual(['called']);
    expect(result).toEqual({ classified: true, markedSpam: true });
    await expect(spamVerdict(messageId)).resolves.toMatchObject({ is_spam: 1 });
  });

  it('calls the model when authentication is unknown', async () => {
    const messageId = '019c315c-1f20-7000-8000-000000000412';
    await insertInbound(messageId, 'Bizocean <mailmag@bizocean.example>', null);
    await recordTrustedSender(env.DB, MAILBOX_ID, 'mailmag@bizocean.example', NOW);
    const calls: string[] = [];
    await applySpamClassificationSafely(env.DB, async () => {
      calls.push('called');
      return 0.1;
    }, {
      mailboxId: MAILBOX_ID,
      messageId,
      senderAddress: 'mailmag@bizocean.example',
      sender: 'Bizocean <mailmag@bizocean.example>',
      subject: 'Newsletter',
      bodyText: 'Regular update.',
      authPass: null,
    }, NOW, 'inbound');
    expect(calls).toEqual(['called']);
  });

  it('calls the model for an authenticated sender who is not trusted', async () => {
    const messageId = '019c315c-1f20-7000-8000-000000000413';
    await insertInbound(messageId, 'Stranger <stranger@example.net>', 1);
    const calls: string[] = [];
    await applySpamClassificationSafely(env.DB, async () => {
      calls.push('called');
      return 0.1;
    }, {
      mailboxId: MAILBOX_ID,
      messageId,
      senderAddress: 'stranger@example.net',
      sender: 'Stranger <stranger@example.net>',
      subject: 'Hello',
      bodyText: 'Hello there.',
      authPass: true,
    }, NOW, 'inbound');
    expect(calls).toEqual(['called']);
  });

  it('records trust when a message is marked as not spam', async () => {
    const messageId = '019c315c-1f20-7000-8000-000000000414';
    await insertInbound(messageId, 'Bizocean <unmark@bizocean.example>', null, 1);
    await updateWebMessageFlags(env.DB, messageId, MAILBOX_ID, { isSpam: false }, NOW);
    expect(await isTrustedSender(env.DB, MAILBOX_ID, 'unmark@bizocean.example')).toBe(true);
  });

  it('does not record trust when a message is marked as spam', async () => {
    const messageId = '019c315c-1f20-7000-8000-000000000415';
    await insertInbound(messageId, 'Spammer <spammer@example.net>', null, 0);
    await updateWebMessageFlags(env.DB, messageId, MAILBOX_ID, { isSpam: true }, NOW);
    expect(await isTrustedSender(env.DB, MAILBOX_ID, 'spammer@example.net')).toBe(false);
  });

  it('records trust for every message in a bulk unmark', async () => {
    const first = '019c315c-1f20-7000-8000-000000000416';
    const second = '019c315c-1f20-7000-8000-000000000417';
    await insertInbound(first, 'Bulk One <bulk1@example.net>', null, 1);
    await insertInbound(second, 'Bulk Two <bulk2@example.net>', null, 1);
    const count = await bulkUpdateWebMessageFlags(
      env.DB, [first, second], MAILBOX_ID, { isSpam: false }, NOW,
    );
    expect(count).toBe(2);
    expect(await isTrustedSender(env.DB, MAILBOX_ID, 'bulk1@example.net')).toBe(true);
    expect(await isTrustedSender(env.DB, MAILBOX_ID, 'bulk2@example.net')).toBe(true);
  });

  it('lists and removes trusted senders through the API', async () => {
    const messageId = '019c315c-1f20-7000-8000-000000000418';
    await insertInbound(messageId, 'API Sender <api-sender@example.net>', null, 1);
    const unmarked = await webRequest(`/api/messages/${messageId}`, {
      method: 'PATCH',
      headers: { 'content-type': 'application/json', origin: ORIGIN },
      body: JSON.stringify({ isSpam: false }),
    }, OWNER);
    expect(unmarked.status).toBe(200);
    const listed = await webRequest(
      `/api/mailboxes/${MAILBOX_ID}/trusted-senders`, {}, OWNER,
    );
    await expect(listed.json()).resolves.toMatchObject({
      data: { trustedSenders: expect.arrayContaining([
        expect.objectContaining({ senderAddress: 'api-sender@example.net' }),
      ]) },
    });
    const viewerList = await webRequest(
      `/api/mailboxes/${MAILBOX_ID}/trusted-senders`, {}, VIEWER,
    );
    expect(viewerList.status).toBe(200);
    const viewerDelete = await webRequest(
      `/api/mailboxes/${MAILBOX_ID}/trusted-senders/${encodeURIComponent('api-sender@example.net')}`,
      { method: 'DELETE', headers: { origin: ORIGIN } },
      VIEWER,
    );
    expect(viewerDelete.status).toBe(403);
    const deleted = await webRequest(
      `/api/mailboxes/${MAILBOX_ID}/trusted-senders/${encodeURIComponent('api-sender@example.net')}`,
      { method: 'DELETE', headers: { origin: ORIGIN } },
      OWNER,
    );
    expect(deleted.status).toBe(200);
    expect(await isTrustedSender(env.DB, MAILBOX_ID, 'api-sender@example.net')).toBe(false);
    const deletedAgain = await webRequest(
      `/api/mailboxes/${MAILBOX_ID}/trusted-senders/${encodeURIComponent('api-sender@example.net')}`,
      { method: 'DELETE', headers: { origin: ORIGIN } },
      OWNER,
    );
    expect(deletedAgain.status).toBe(404);
  });
});
