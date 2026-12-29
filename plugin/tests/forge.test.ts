import { expect, test } from 'claude-code/testing'

import type { CiFollow } from '../types'
import {
  azBranchSha,
  azBuildTarget,
  azFailedJobs,
  azPr,
  azRuns,
  ghFailedJobs,
  ghPr,
  ghRuns,
  ghRunTarget,
  githubRepo,
  printedPage,
  printedPr,
  repoName,
  repoOfRemote,
  shownRemote,
  sshRemote,
} from '../hooks/forge'
import { AZ_PR_BUILD, AZ_TIMELINE, azBuild, azPrJson, GH_JOBS, GH_RUN_VIEW, ghPrView, ghRun, MERGE_SHA, SHA } from './fixtures'

const AZURE = { forge: 'azure', org: 'acme', project: 'Shop', name: 'shop' } as const
const azFollow = (o: Partial<CiFollow> = {}): CiFollow => ({
  repo: AZURE,
  sha: SHA,
  branch: 'feat',
  pr: null,
  run: null,
  by: 'git push',
  since: Date.parse('2026-12-23T10:00:00Z'),
  changedAt: Date.parse('2026-12-23T10:00:00Z'),
  runs: [],
  ...o,
})

test('a remote URL names its repository on GitHub or Azure DevOps, any other host none', () => {
  const github = { forge: 'github', owner: 'acme', name: 'shop' }
  expect(repoOfRemote('https://github.com/acme/shop.git')).toEqual(github)
  expect(repoOfRemote('git@github.com:acme/shop.git')).toEqual(github)
  expect(repoOfRemote('ssh://git@github.com/acme/shop')).toEqual(github)
  expect(repoOfRemote('https://acme@dev.azure.com/acme/Shop/_git/shop\n')).toEqual(AZURE)
  expect(repoOfRemote('git@ssh.dev.azure.com:v3/acme/Shop/shop')).toEqual(AZURE)
  expect(repoOfRemote('https://acme.visualstudio.com/DefaultCollection/Shop/_git/shop')).toEqual(AZURE)
  // A repository named after its project.
  expect(repoOfRemote('https://dev.azure.com/acme/_git/Shop')).toEqual({ forge: 'azure', org: 'acme', project: 'Shop', name: 'Shop' })
  expect(repoOfRemote('https://dev.azure.com/acme/My%20Project/_git/shop')).toEqual({ forge: 'azure', org: 'acme', project: 'My Project', name: 'shop' })
  expect(repoOfRemote('git@gitlab.com:acme/shop.git')).toBeNull()
  expect(repoName(AZURE)).toBe('dev.azure.com/acme/Shop/shop')
  expect(githubRepo('acme/shop')).toEqual(github)
  expect(githubRepo('https://github.com/acme/shop/actions/runs/51')).toEqual(github)
})

test('an SSH remote names its destination, for an alias to be resolved', () => {
  const alias = { destination: 'git@github-work', path: 'acme/shop.git' }
  expect(sshRemote('git@github-work:acme/shop.git\n')).toEqual(alias)
  expect(sshRemote('git@github-work:/acme/shop.git')).toEqual(alias)
  expect(sshRemote('ssh://git@github-work:443/acme/shop.git')).toEqual(alias)
  expect(sshRemote('github-work:acme/shop.git')).toEqual({ ...alias, destination: 'github-work' })
  for (const other of ['https://example.com/acme/shop.git', 'file:///srv/shop.git', '/srv/git/shop.git', '../shop.git', 'C:/work/shop.git', 'C:\\work\\shop.git']) expect(sshRemote(other)).toBeNull()
  // GitHub's SSH over the HTTPS port.
  expect(repoOfRemote('git@ssh.github.com:acme/shop.git')).toEqual({ forge: 'github', owner: 'acme', name: 'shop' })
})

test('a remote is shown without the credentials it holds', () => {
  expect(shownRemote('https://me:se@cret@example.com/acme/shop.git\n')).toBe('https://example.com/acme/shop.git')
  expect(shownRemote('https://token@example.com/acme/shop.git')).toBe('https://example.com/acme/shop.git')
  expect(shownRemote('git@github-work:acme/shop.git')).toBe('git@github-work:acme/shop.git')
})

test('what gh prints names the PR or the run it acted on', () => {
  expect(printedPage('https://github.com/acme/shop/pull/7\n', 'pull')).toEqual({ repo: { forge: 'github', owner: 'acme', name: 'shop' }, id: '7' })
  expect(printedPr('✓ Squashed and merged pull request acme/shop#7 (Add cart)')).toEqual({ repo: { forge: 'github', owner: 'acme', name: 'shop' }, number: 7 })
  expect(printedPr('✓ Pull request #7 is marked as "ready for review"')).toEqual({ repo: null, number: 7 })
  expect(printedPage('✓ Created workflow_dispatch event for ci.yml at main\nhttps://github.com/acme/shop/actions/runs/51', 'actions/runs')?.id).toBe('51')
  expect(printedPr('nothing here')).toBeNull()
})

test("gh's runs read with their state, a scheduled one left out", () => {
  const out = JSON.stringify([
    ghRun(1, 'in_progress', ''),
    ghRun(2, 'completed', 'success'),
    ghRun(3, 'completed', 'failure', { attempt: 2 }),
    ghRun(4, 'completed', 'cancelled'),
    ghRun(5, 'completed', 'skipped'),
    ghRun(6, 'queued', ''),
    ghRun(7, 'completed', 'success', { event: 'schedule' }),
    ghRun(8, 'completed', 'timed_out'),
  ])
  const runs = ghRuns(out) ?? []
  expect(runs.map(r => [r.id, r.state])).toEqual([['1', 'running'], ['2', 'pass'], ['3', 'fail'], ['4', 'cancelled'], ['5', 'skipped'], ['6', 'queued'], ['8', 'fail']])
  expect(runs[0]).toEqual({ id: '1', attempt: 1, name: 'CI', trigger: 'push', state: 'running', url: 'https://github.com/acme/shop/actions/runs/1', endedAt: null })
  expect(runs[2]?.attempt).toBe(2)
  expect(runs[1]?.endedAt).toBe('2026-12-23T10:06:40Z')
  expect(ghRuns('could not find any workflow')).toBeNull()
})

test("a failed GitHub run's failed jobs, and the commits gh names", () => {
  expect(ghFailedJobs(GH_JOBS)).toEqual([{ name: 'test (ubuntu-latest)', url: 'https://github.com/acme/shop/actions/runs/51/job/502' }])
  expect(ghPr(ghPrView('OPEN'))).toEqual({ sha: SHA, branch: 'feat', pr: 7, url: 'https://github.com/acme/shop/pull/7', isMerged: false, mergeSha: null, base: 'main' })
  expect(ghPr(ghPrView('MERGED'))?.mergeSha).toBe(MERGE_SHA)
  expect(ghRunTarget(GH_RUN_VIEW)).toEqual({ repo: { forge: 'github', owner: 'acme', name: 'shop' }, sha: SHA, branch: 'feat', pr: null, run: '51' })
})

test("an Azure DevOps project's builds: those of the followed commit, never a schedule's", () => {
  const prBuild = (head: string) => ({ sourceBranch: 'refs/pull/7/merge', sourceVersion: 'merged', reason: 'pullRequest', head })
  const out = JSON.stringify([
    azBuild(1, 'completed', 'succeeded'),
    azBuild(2, 'inProgress', null, prBuild(SHA)),
    // The same pull request's build for another push.
    azBuild(3, 'completed', 'failed', prBuild('other')),
    azBuild(4, 'completed', 'succeeded', { reason: 'schedule' }),
    azBuild(5, 'completed', 'succeeded', { repo: 'other' }),
    azBuild(7, 'completed', 'canceled', { sourceVersion: 'unrelated' }),
  ])
  const runs = azRuns(out, azFollow({ pr: 7 })) ?? []
  expect(runs.map(r => [r.id, r.state])).toEqual([['1', 'pass'], ['2', 'running']])
  // The pull request is not known when the push came before it.
  expect(azRuns(out, azFollow())).toEqual(runs)
  expect(runs[0]).toEqual({
    id: '1',
    attempt: 1,
    name: 'shop-ci',
    trigger: 'individualCI',
    state: 'pass',
    url: 'https://dev.azure.com/acme/6ce954b1-ce1f-45d1-b94d-e6bf2464ba2c/_build/results?buildId=1',
    endedAt: '2026-12-23T10:06:40.123456+00:00',
  })
  // One run followed: that build alone.
  expect(azRuns(out, azFollow({ run: '7' }))?.map(r => [r.id, r.state])).toEqual([['7', 'cancelled']])
  expect(azRuns('ERROR: TF400813', azFollow())).toBeNull()
})

test("a real pull request's build is found by the commit it was queued for", () => {
  const out = JSON.stringify([AZ_PR_BUILD])
  expect(azRuns(out, azFollow())).toEqual([
    {
      id: '1890',
      attempt: 1,
      name: 'shop-pr',
      trigger: 'pullRequest',
      state: 'pass',
      url: 'https://acme.visualstudio.com/6ce954b1-ce1f-45d1-b94d-e6bf2464ba2c/_build/results?buildId=1890',
      endedAt: '2026-12-23T20:30:04.760137+00:00',
    },
  ])
  expect(azRuns(out, azFollow({ sha: 'other', pr: 7 }))).toEqual([])
})

test("a build on a pull request's merge that names no commit counts when queued since the following started", () => {
  const manual = (id: number, queueTime: string) => azBuild(id, 'inProgress', null, { sourceBranch: 'refs/pull/7/merge', sourceVersion: 'merged', reason: 'manual', queueTime })
  const out = JSON.stringify([manual(1, '2026-12-23T10:00:30Z'), manual(2, '2026-12-23T08:00:00Z')])
  expect(azRuns(out, azFollow({ pr: 7 }))?.map(r => r.id)).toEqual(['1'])
  expect(azRuns(out, azFollow())).toEqual([])
})

test("a failed build's failed jobs, from its timeline", () => {
  expect(azFailedJobs(AZ_TIMELINE, 'https://dev.azure.com/acme/p/_build/results?buildId=1')).toEqual([
    { name: 'Unit tests', url: 'https://dev.azure.com/acme/p/_build/results?buildId=1&view=logs&j=j1' },
  ])
})

test('what az prints when it starts a pipeline, opens or completes a PR, lists a branch', () => {
  expect(azBuildTarget(JSON.stringify(azBuild(42, 'notStarted', null)))).toEqual({ repo: AZURE, sha: SHA, branch: 'feat', pr: null, run: '42' })
  expect(azBuildTarget('Table output')).toBeNull()
  const open = azPr(azPrJson('active'))
  expect(open).toEqual({ repo: AZURE, id: 7, head: SHA, branch: 'feat', isCompleted: false, mergeSha: MERGE_SHA, target: 'main' })
  expect(azPr(azPrJson('completed'))?.isCompleted).toBe(true)
  const refs = JSON.stringify([{ name: 'refs/heads/feat-2', objectId: 'x' }, { name: 'refs/heads/feat', objectId: SHA }])
  expect(azBranchSha(refs, 'feat')).toBe(SHA)
  expect(azBranchSha('[]', 'feat')).toBeNull()
})
