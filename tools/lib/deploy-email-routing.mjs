// `wrangler email routing settings` looks the zone up by exact name
// (`GET /zones?name=<domain>`), so a routing subdomain such as
// `staging.webmail.danceylove.net` never matches a zone: the zone is
// `danceylove.net`. Try the domain, then each parent suffix, until a
// zone answers. `spawn` and `failure` are the wrangler invocation
// helpers owned by the deploy runner.
export function checkEmailRouting(runner, domain, config, options, checks, spawn, failure) {
  let lastFailure = null;
  for (const candidate of zoneCandidates(domain)) {
    const result = spawn(
      runner,
      ['email', 'routing', 'settings', candidate, '--config', config],
      options,
      'pipe',
    );
    if (result.status === 0) {
      checks.push(`email-routing:${domain}`);
      return String(result.stdout ?? '');
    }
    lastFailure = failure(`email-routing:${domain}`, result);
  }
  throw lastFailure
    ?? new Error(`email-routing:${domain} failed: no Cloudflare zone found for ${domain}`);
}

export function zoneCandidates(domain) {
  const labels = String(domain).split('.').filter(Boolean);
  return labels.slice(0, -1).map((_, index) => labels.slice(index).join('.'));
}
