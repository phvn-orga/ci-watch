// What `gh` and `az` print, shaped after their real JSON answers, for a
// made-up repository: `acme/shop` on GitHub, `acme/Shop/shop` on Azure DevOps.

export const SHA = '1f2e3d4c5b6a79881f2e3d4c5b6a79881f2e3d4c'
export const MERGE_SHA = '9a8b7c6d5e4f30219a8b7c6d5e4f30219a8b7c6d'
const PROJECT_ID = '6ce954b1-ce1f-45d1-b94d-e6bf2464ba2c'
const REPO_ID = '2f1a0b9c-8d7e-4f6a-9b5c-1d2e3f4a5b6c'

/** One run as `gh run list --json databaseId,attempt,name,workflowName,event,status,conclusion,url,updatedAt` prints it. */
export const ghRun = (id: number, status: string, conclusion: string, opts: { attempt?: number; event?: string; name?: string; updatedAt?: string } = {}) => ({
  attempt: opts.attempt ?? 1,
  conclusion,
  databaseId: id,
  event: opts.event ?? 'push',
  name: opts.name ?? 'CI',
  status,
  updatedAt: opts.updatedAt ?? '2026-12-23T10:06:40Z',
  url: `https://github.com/acme/shop/actions/runs/${id}`,
  workflowName: opts.name ?? 'CI',
})

/** `gh run view <id> --json jobs`. */
export const GH_JOBS = JSON.stringify({
  jobs: [
    { completedAt: '2026-12-23T10:03:00Z', conclusion: 'success', databaseId: 501, name: 'lint', startedAt: '2026-12-23T10:01:00Z', status: 'completed', url: 'https://github.com/acme/shop/actions/runs/51/job/501' },
    { completedAt: '2026-12-23T10:06:30Z', conclusion: 'failure', databaseId: 502, name: 'test (ubuntu-latest)', startedAt: '2026-12-23T10:01:00Z', status: 'completed', url: 'https://github.com/acme/shop/actions/runs/51/job/502' },
    { completedAt: '2026-12-23T10:02:00Z', conclusion: 'skipped', databaseId: 503, name: 'deploy', startedAt: '2026-12-23T10:02:00Z', status: 'completed', url: 'https://github.com/acme/shop/actions/runs/51/job/503' },
  ],
})

/** `gh pr view --json number,url,headRefOid,headRefName,baseRefName,state,mergeCommit`. */
export const ghPrView = (state: 'OPEN' | 'MERGED') =>
  JSON.stringify({
    baseRefName: 'main',
    headRefName: 'feat',
    headRefOid: SHA,
    mergeCommit: state === 'MERGED' ? { oid: MERGE_SHA } : null,
    number: 7,
    state,
    url: 'https://github.com/acme/shop/pull/7',
  })

/** `gh run view <id> --json databaseId,headSha,headBranch,url`. */
export const GH_RUN_VIEW = JSON.stringify({ databaseId: 51, headBranch: 'feat', headSha: SHA, url: 'https://github.com/acme/shop/actions/runs/51' })

/** One build as `az pipelines runs list|show -o json` prints it. */
export const azBuild = (
  id: number,
  status: string,
  result: string | null,
  opts: { sourceVersion?: string; sourceBranch?: string; reason?: string; queueTime?: string; finishTime?: string; repo?: string; triggerInfo?: Record<string, string> } = {},
) => ({
  _links: { web: { href: `https://dev.azure.com/acme/${PROJECT_ID}/_build/results?buildId=${id}` } },
  buildNumber: `20261223.${id}`,
  definition: { id: 12, name: 'shop-ci' },
  finishTime: status === 'completed' ? (opts.finishTime ?? '2026-12-23T10:06:40.123Z') : null,
  id,
  project: { id: PROJECT_ID, name: 'Shop' },
  queueTime: opts.queueTime ?? '2026-12-23T10:00:05.000Z',
  reason: opts.reason ?? 'individualCI',
  repository: { id: REPO_ID, name: opts.repo ?? 'shop', type: 'TfsGit', url: 'https://dev.azure.com/acme/Shop/_git/shop' },
  result,
  sourceBranch: opts.sourceBranch ?? 'refs/heads/feat',
  sourceVersion: opts.sourceVersion ?? SHA,
  status,
  triggerInfo: opts.triggerInfo ?? {},
  url: `https://dev.azure.com/acme/${PROJECT_ID}/_apis/build/Builds/${id}`,
})

/** A build's timeline, `az devops invoke --area build --resource timeline`. */
export const AZ_TIMELINE = JSON.stringify({
  id: 'timeline',
  records: [
    { id: 's1', parentId: null, type: 'Stage', name: 'Build', state: 'completed', result: 'failed' },
    { id: 'p1', parentId: 's1', type: 'Phase', name: 'Tests', state: 'completed', result: 'failed' },
    { id: 'j1', parentId: 'p1', type: 'Job', name: 'Unit tests', state: 'completed', result: 'failed' },
    { id: 't1', parentId: 'j1', type: 'Task', name: 'npm test', state: 'completed', result: 'failed' },
    { id: 'j2', parentId: 'p1', type: 'Job', name: 'Lint', state: 'completed', result: 'succeeded' },
  ],
})

/** A pull request as `az repos pr create|update|show -o json` prints it. */
export const azPrJson = (status: 'active' | 'completed') =>
  JSON.stringify({
    pullRequestId: 7,
    status,
    sourceRefName: 'refs/heads/feat',
    targetRefName: 'refs/heads/main',
    lastMergeSourceCommit: { commitId: SHA, url: '' },
    lastMergeCommit: { commitId: MERGE_SHA, url: '' },
    repository: { id: REPO_ID, name: 'shop', project: { id: PROJECT_ID, name: 'Shop' }, url: `https://dev.azure.com/acme/${PROJECT_ID}/_apis/git/repositories/${REPO_ID}` },
    url: `https://dev.azure.com/acme/${PROJECT_ID}/_apis/git/repositories/${REPO_ID}/pullRequests/7`,
  })
