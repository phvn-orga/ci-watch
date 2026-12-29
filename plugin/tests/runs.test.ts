import { expect, test } from 'claude-code/testing'

import type { CiFollow, CiRun, EndedRun } from '../types'
import { addFollow, APPEAR_MS, describeWatch, ended, endsMessage, isOver, isStopped, MAX_MS, noticeRuns, SETTLE_MS, toldKeys } from '../hooks/runs'

const T0 = Date.parse('2026-12-23T10:00:00Z')
const GITHUB = { forge: 'github', owner: 'acme', name: 'shop' } as const

const run = (id: string, state: CiRun['state'], o: Partial<CiRun> = {}): CiRun => ({
  id,
  attempt: 1,
  name: `pipeline ${id}`,
  trigger: 'push',
  state,
  url: `https://ci/${id}`,
  endedAt: state === 'queued' || state === 'running' ? null : '2026-12-23T10:05:00Z',
  ...o,
})
const follow = (o: Partial<CiFollow> = {}): CiFollow => ({ repo: GITHUB, sha: 'abc123', branch: 'feat', pr: 7, run: null, by: 'git push', since: T0, changedAt: T0, runs: [], ...o })
const none = new Set<string>()
const look = (f: CiFollow, runs: CiRun[], at = T0 + 60_000, told = none) => noticeRuns(f, runs, at, told)

test('the runs that ended before the following started are recorded, and wake nothing', () => {
  const r = look(follow(), [run('1', 'pass', { endedAt: '2026-12-23T09:30:00Z' }), run('2', 'running')])
  expect(r.ends).toEqual([])
  expect(r.follow.runs).toHaveLength(2)
  // The same runs read again stay told.
  expect(look(r.follow, [run('1', 'pass', { endedAt: '2026-12-23T09:30:00Z' }), run('2', 'running')]).ends).toEqual([])
})

test('a run that ended before the first check, after the push, is told', () => {
  expect(look(follow(), [run('1', 'fail', { endedAt: '2026-12-23T10:00:40Z' })]).ends.map(e => e.id)).toEqual(['1'])
})

test('each pipeline is told when it ends, not once every check is done', () => {
  let f = look(follow(), [run('1', 'running'), run('2', 'running')]).follow
  const first = look(f, [run('1', 'pass'), run('2', 'running')])
  expect(first.ends.map(e => e.name)).toEqual(['pipeline 1'])
  f = first.follow
  // A deployment started on the same commit is one more pipeline, told on its own.
  const second = look(f, [run('1', 'pass'), run('2', 'fail'), run('3', 'running', { name: 'deploy' })])
  expect(second.ends.map(e => e.name)).toEqual(['pipeline 2'])
  const third = look(second.follow, [run('1', 'pass'), run('2', 'fail'), run('3', 'pass', { name: 'deploy' })])
  expect(third.ends.map(e => e.name)).toEqual(['deploy'])
})

test('a rerun is a new attempt, told again when it ends', () => {
  const f = look(follow(), [run('1', 'fail')]).follow
  const rerun = look(f, [run('1', 'running', { attempt: 2 })])
  expect(rerun.ends).toEqual([])
  expect(look(rerun.follow, [run('1', 'pass', { attempt: 2, endedAt: '2026-12-23T10:20:00Z' })]).ends).toHaveLength(1)
  // Azure DevOps reruns a build under its id and attempt: a build that ends again is told again.
  const again = look(rerun.follow, [run('1', 'running')])
  expect(look(again.follow, [run('1', 'pass', { endedAt: '2026-12-23T10:30:00Z' })]).ends).toHaveLength(1)
})

test('a run already told is not told again, by a later follow of its commit', () => {
  const told = look(follow(), [run('1', 'pass', { endedAt: '2026-12-23T10:00:30Z' })])
  expect(told.ends).toHaveLength(1)
  const latest: EndedRun[] = told.ends.map(e => ended(told.follow, e))
  // `gh pr create` follows the pushed commit again, a few seconds later.
  const later = follow({ since: T0 + 40_000, changedAt: T0 + 40_000, by: 'gh pr create' })
  expect(look(later, [run('1', 'pass', { endedAt: '2026-12-23T10:00:30Z' })], T0 + 50_000, toldKeys(latest)).ends).toEqual([])
})

test('a skipped run ends without being told; a quiet look only records', () => {
  expect(look(follow(), [run('1', 'skipped')]).ends).toEqual([])
  const quiet = noticeRuns(follow(), [run('1', 'fail', { endedAt: '2026-12-23T10:00:30Z' })], T0 + 60_000, none, true)
  expect(quiet.ends).toEqual([])
  expect(quiet.follow.runs).toHaveLength(1)
})

test('a run the forge no longer lists stays as it was', () => {
  const f = look(follow(), [run('1', 'running'), run('2', 'running')]).follow
  expect(look(f, [run('2', 'pass')]).follow.runs.map(r => [r.id, r.state])).toEqual([['1', 'running'], ['2', 'pass']])
})

test('a failure carries its failed jobs, a success none', () => {
  const f = follow()
  expect(ended(f, run('1', 'fail'), [{ name: 'tests', url: 'https://ci/job/tests' }])).toEqual({
    repo: 'github.com/acme/shop',
    branch: 'feat',
    pr: 7,
    sha: 'abc123',
    id: '1',
    attempt: 1,
    pipeline: 'pipeline 1',
    trigger: 'push',
    state: 'fail',
    url: 'https://ci/1',
    endedAt: '2026-12-23T10:05:00Z',
    failed_jobs: [{ name: 'tests', url: 'https://ci/job/tests' }],
  })
  expect(ended(f, run('2', 'pass'))).not.toHaveProperty('failed_jobs')
  expect(ended(follow({ pr: null }), run('2', 'pass'))).not.toHaveProperty('pr')
})

test('the prompt says how it ended, then the data as JSON', () => {
  const f = follow()
  const one = [ended(f, run('1', 'pass'))]
  expect(endsMessage(one)).toBe(`CI pipeline passed.\n\n\`\`\`json\n${JSON.stringify(one[0], null, 2)}\n\`\`\``)
  const two = [ended(f, run('1', 'pass')), ended(f, run('2', 'fail'), [])]
  expect(endsMessage(two).split('\n')[0]).toBe('2 CI pipelines ended: 1 passed, 1 failed.')
})

test('a follow is over once its runs ended a while ago, none showed up in time, or it lasted too long', () => {
  expect(isOver(follow(), T0 + APPEAR_MS - 1)).toBe(false)
  expect(isOver(follow(), T0 + APPEAR_MS)).toBe(true)
  const done = follow({ runs: [run('1', 'pass')], changedAt: T0 + 60_000 })
  expect(isOver(done, T0 + 60_000 + SETTLE_MS - 1)).toBe(false)
  expect(isOver(done, T0 + 60_000 + SETTLE_MS)).toBe(true)
  expect(isOver(follow({ runs: [run('1', 'running')] }), T0 + MAX_MS - 1)).toBe(false)
  expect(isOver(follow({ runs: [run('1', 'running')] }), T0 + MAX_MS)).toBe(true)
  // The time counts from the last change: a run that goes on changing is not let go.
  expect(isOver(follow({ runs: [run('1', 'running')], changedAt: T0 + 1 }), T0 + MAX_MS)).toBe(false)
})

test('a commit is followed once: a run of it adds nothing, the whole commit widens a run', () => {
  const target = { repo: GITHUB, sha: 'abc123', branch: 'feat', pr: null, run: null }
  const list = addFollow([], target, 'git push', T0)
  expect(list).toHaveLength(1)
  expect(list[0]).toMatchObject({ by: 'git push', since: T0, changedAt: T0, runs: [] })
  // The PR learnt later is kept.
  expect(addFollow(list, { ...target, pr: 7 }, 'gh pr create', T0 + 1)).toEqual([{ ...(list[0] as CiFollow), pr: 7, changedAt: T0 + 1 }])
  expect(addFollow(list, { ...target, run: '51' }, 'gh run rerun', T0 + 1)).toHaveLength(1)
  const runOnly = addFollow([], { ...target, run: '51' }, 'gh run rerun', T0)
  expect(addFollow(runOnly, { ...target, run: '52' }, 'gh run rerun', T0)).toHaveLength(2)
  expect(addFollow(runOnly, target, 'git push', T0)[0]?.run).toBeNull()
  expect(addFollow(list, { ...target, sha: 'def456' }, 'git push', T0)).toHaveLength(2)
})

test('stop names follows by what it gives, all of them when it gives nothing', () => {
  const f = follow({ runs: [run('51', 'running')] })
  expect(isStopped(f, {})).toBe(true)
  expect(isStopped(f, { branch: 'feat' })).toBe(true)
  expect(isStopped(f, { branch: 'main' })).toBe(false)
  expect(isStopped(f, { pr: 7, commit: 'ABC' })).toBe(true)
  expect(isStopped(f, { run: '51' })).toBe(true)
  expect(isStopped(f, { run: '52' })).toBe(false)
  expect(isStopped(f, { repo: 'github.com/acme/shop' })).toBe(true)
  expect(isStopped(f, { repo: 'github.com/acme/other' })).toBe(false)
})

test('/ci-watch prints what is followed, the latest runs and the issues', () => {
  expect(describeWatch([], [], [], T0)).toBe('Nothing is followed: the runs this session triggers will be, as it triggers them.')
  const f = follow({ runs: [run('1', 'running'), run('2', 'fail')] })
  const text = describeWatch([f], [ended(f, run('2', 'fail'), [])], ['gh is not signed in (`gh auth login`): ci-watch cannot follow GitHub runs.'], T0 + 180_000)
  expect(text).toBe(
    [
      'Following one commit:',
      'github.com/acme/shop feat PR 7 abc123 (git push, 3 min ago)',
      '  running: pipeline 1 (push) https://ci/1',
      '  failed: pipeline 2 (push) https://ci/2',
      '',
      'Latest runs told:',
      '  failed: pipeline 2 on github.com/acme/shop feat https://ci/2',
      '',
      'gh is not signed in (`gh auth login`): ci-watch cannot follow GitHub runs.',
    ].join('\n'),
  )
})

test('a repository is one whatever the case of its names', () => {
  const target = { repo: GITHUB, sha: 'abc123', branch: 'feat', pr: null, run: null }
  const list = addFollow([], target, 'git push', T0)
  expect(addFollow(list, { ...target, repo: { forge: 'github', owner: 'Acme', name: 'Shop' } }, 'gh pr create', T0)).toHaveLength(1)
  const azure = { forge: 'azure', org: 'acme', project: 'Shop', name: 'shop' } as const
  const az = addFollow([], { ...target, repo: azure }, 'git push', T0)
  expect(addFollow(az, { ...target, repo: { forge: 'azure', org: 'ACME', project: 'shop', name: 'Shop' } }, 'az repos pr create', T0)).toHaveLength(1)
  // A run told under one case is told under the other.
  const told = look(follow(), [run('1', 'pass', { endedAt: '2026-12-23T10:00:30Z' })])
  const latest = told.ends.map(e => ended(told.follow, e))
  const other = follow({ repo: { forge: 'github', owner: 'ACME', name: 'shop' } })
  expect(look(other, [run('1', 'pass', { endedAt: '2026-12-23T10:00:30Z' })], T0 + 60_000, toldKeys(latest)).ends).toEqual([])
})
