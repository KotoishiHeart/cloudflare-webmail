// Parses the Authentication-Results header (RFC 8601) that the receiving
// mail server adds, and decides whether the sender domain authenticated.
// The result gates the trusted-sender shortcut: a message may only skip
// the spam model as "trusted" when it really came from the trusted
// sender's domain, so a spoofed From address alone never earns trust.
//
// Returns true when SPF or DKIM passed for the From domain, false when
// results exist but neither passed for that domain, and null when the
// header is absent or carries no usable SPF/DKIM result (unknown).
export type AuthHeader = {
  key: string;
  value: string;
};

export function parseAuthPass(
  headers: AuthHeader[],
  fromAddress: string,
): boolean | null {
  const fromDomain = domainOf(fromAddress);
  if (fromDomain === null) return null;
  const header = headers.find((item) => item.key === 'authentication-results');
  if (header === undefined) return null;
  let sawResult = false;
  let passed = false;
  for (const segment of header.value.split(';')) {
    const spf = /spf=([a-z]+)/iu.exec(segment)?.[1]?.toLowerCase();
    if (spf !== undefined) {
      sawResult = true;
      const mailFrom = /smtp\.mailfrom=([^\s;]+)/iu.exec(segment)?.[1];
      if (spf === 'pass' && cleanDomain(mailFrom) === fromDomain) passed = true;
    }
    const dkim = /dkim=([a-z]+)/iu.exec(segment)?.[1]?.toLowerCase();
    if (dkim !== undefined) {
      sawResult = true;
      const dkimDomain = /header\.d=([^\s;]+)/iu.exec(segment)?.[1];
      if (dkim === 'pass' && cleanDomain(dkimDomain) === fromDomain) passed = true;
    }
  }
  if (!sawResult) return null;
  return passed;
}

function domainOf(address: string): string | null {
  const at = address.trim().toLowerCase().lastIndexOf('@');
  if (at <= 0 || at === address.trim().length - 1) return null;
  return address.trim().toLowerCase().slice(at + 1);
}

function cleanDomain(value: string | undefined): string | null {
  if (value === undefined) return null;
  const cleaned = value.trim().toLowerCase().replace(/^"+|"+$/gu, '');
  return cleaned === '' ? null : cleaned;
}
