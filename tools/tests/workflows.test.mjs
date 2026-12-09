import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';

describe('GitHub workflow safety boundaries', () => {
  it('runs the complete verification suite on pushes and pull requests', async () => {
    const workflow = await readFile('.github/workflows/ci.yml', 'utf8');
    assert.match(workflow, /push:/u);
    assert.match(workflow, /pull_request:/u);
    assert.match(workflow, /actions\/checkout@v6/u);
    assert.match(workflow, /actions\/setup-node@v6/u);
    assert.match(workflow, /npm run audit:prod/u);
    assert.match(workflow, /npm run typecheck/u);
    assert.match(workflow, /npm run test:node/u);
    assert.match(workflow, /npm run test:workers/u);
    assert.match(workflow, /npm run build:dry/u);
  });

  it('keeps the GitHub production workflow read-only and protected', async () => {
    const workflow = await readFile('.github/workflows/production-preflight.yml', 'utf8');
    assert.match(workflow, /workflow_dispatch:/u);
    assert.match(workflow, /environment: production-readonly/u);
    assert.match(workflow, /CLOUDFLARE_API_TOKEN:.*secrets\.CLOUDFLARE_API_TOKEN/u);
    assert.match(workflow, /DEPLOYMENT_MANIFEST_JSON:.*secrets\.DEPLOYMENT_MANIFEST_JSON/u);
    assert.match(workflow, /manifest accountId does not match the protected account/u);
    assert.match(workflow, /npm run deploy -- preflight/u);
    assert.doesNotMatch(workflow, /npm run deploy -- deploy/u);
    assert.doesNotMatch(workflow, /npm run backup/u);
  });

  it('deploys only to staging, automatically on push to main and manually, with staging-scoped secrets', async () => {
    const workflow = await readFile('.github/workflows/staging-deploy.yml', 'utf8');
    assert.match(workflow, /workflow_dispatch:/u);
    assert.match(workflow, /push:/u);
    assert.match(workflow, /branches: \[main\]/u);
    assert.match(workflow, /concurrency:/u);
    assert.match(workflow, /group: staging-deploy/u);
    assert.match(workflow, /cancel-in-progress: false/u);
    assert.match(workflow, /environment: staging/u);
    assert.doesNotMatch(workflow, /environment: production/u);
    assert.match(workflow, /STAGING_DEPLOYMENT_MANIFEST_JSON:.*secrets\.STAGING_DEPLOYMENT_MANIFEST_JSON/u);
    assert.match(workflow, /STAGING_DEPLOYMENT_SECRETS_JSON:.*secrets\.STAGING_DEPLOYMENT_SECRETS_JSON/u);
    assert.doesNotMatch(workflow, /secrets\.DEPLOYMENT_MANIFEST_JSON/u);
    assert.match(workflow, /staging manifest environment must be staging/u);
    assert.match(workflow, /npm run deploy -- plan/u);
    assert.match(workflow, /npm run deploy -- verify/u);
    assert.match(workflow, /npm run deploy -- preflight/u);
    assert.match(workflow, /npm run deploy -- deploy/u);
    assert.match(workflow, /npm run deploy -- postflight/u);
    assert.match(workflow, /npm run backup -- create --output/u);
    assert.match(workflow, /--database cf-webmail-staging --bucket cf-webmail-staging-raw/u);
    assert.match(workflow, /npm run backup -- verify --backup/u);
    assert.match(workflow, /if: env\.STAGING_MODE == 'upgrade'/u);
    assert.match(workflow, /--backup "\$RUNNER_TEMP\/cf-webmail-backup-staging"/u);
    const artifactSection = workflow.slice(workflow.indexOf('Preserve staging deploy evidence'));
    assert.doesNotMatch(artifactSection, /backup/u);
    assert.match(workflow, /CF_ACCESS_CLIENT_ID:.*secrets\.CF_ACCESS_CLIENT_ID/u);
    assert.match(workflow, /CF_ACCESS_CLIENT_SECRET:.*secrets\.CF_ACCESS_CLIENT_SECRET/u);
  });
});
