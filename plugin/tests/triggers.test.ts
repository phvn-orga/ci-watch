import { expect, test } from 'claude-code/testing'

import { parseRefs, pushed, triggersOf } from '../hooks/triggers'
import type { Trigger } from '../hooks/triggers'

const CWD = '/w/shop'
const one = (command: string) => triggersOf(command, CWD)

test('a git push triggers, with the remote and the branches it names', () => {
  expect(one('git push')).toEqual([{ kind: 'push', dir: CWD, remote: null, branches: 'current' }])
  expect(one('git push -u origin feat')).toEqual([{ kind: 'push', dir: CWD, remote: 'origin', branches: ['feat'] }])
  expect(one('git push --force-with-lease origin HEAD')).toEqual([{ kind: 'push', dir: CWD, remote: 'origin', branches: ['HEAD'] }])
  expect(one('git push origin +feat:refs/heads/release a:b')).toEqual([{ kind: 'push', dir: CWD, remote: 'origin', branches: ['release', 'b'] }])
  expect(one('git push --all origin')).toEqual([{ kind: 'push', dir: CWD, remote: 'origin', branches: 'all' }])
  expect(one('git push -o ci.skip origin feat')[0]).toMatchObject({ remote: 'origin', branches: ['feat'] })
})

test('a push runs where a cd or git -C takes it', () => {
  expect(one('cd ../api && git push')[0]?.dir).toBe('/w/api')
  expect(one('git -C /w/web push origin main')[0]).toMatchObject({ dir: '/w/web', branches: ['main'] })
  expect(one('(cd sub && git push) && git push')).toMatchObject([{ dir: '/w/shop/sub' }, { dir: CWD }])
  expect(triggersOf('cd /c/Users/me/shop && git push', 'C:/Users/me')[0]?.dir).toBe('C:/Users/me/shop')
})

test('a push that sends nothing a CI runs on is no trigger', () => {
  for (const command of [
    'git push --dry-run',
    'git push -n origin feat',
    'git push origin --delete feat',
    'git push origin :feat',
    'git push --tags',
    'git push https://github.com/acme/shop.git feat',
    'git push ../mirror main',
    'git status && git log',
    'echo "git push"',
    'git pull',
  ]) {
    expect({ command, found: one(command) }).toEqual({ command, found: [] })
  }
})

test('gh: a PR created, made ready or merged, a workflow run, a run rerun', () => {
  expect(one('gh pr create --title "Add cart" --body "x" --base main')).toEqual([{ kind: 'gh-pr', verb: 'create', dir: CWD, repo: null, subject: null }])
  expect(one('gh pr ready 7 -R acme/shop')).toEqual([{ kind: 'gh-pr', verb: 'ready', dir: CWD, repo: 'acme/shop', subject: '7' }])
  // `-m` and `-r` of `gh pr merge` are switches, not values.
  expect(one('gh pr merge -m 7 --delete-branch')).toEqual([{ kind: 'gh-pr', verb: 'merge', dir: CWD, repo: null, subject: '7' }])
  expect(one('gh pr merge --squash --repo=acme/shop https://github.com/acme/shop/pull/7')[0]).toMatchObject({ repo: 'acme/shop', subject: 'https://github.com/acme/shop/pull/7' })
  expect(one('gh workflow run deploy.yml --ref feat -f env=staging')).toEqual([{ kind: 'gh-workflow', dir: CWD, repo: null }])
  expect(one('gh run rerun 51 --failed')).toEqual([{ kind: 'gh-rerun', dir: CWD, repo: null, run: '51', job: null }])
  // `gh` takes the job over the run when both are named.
  for (const command of ['gh run rerun --job 3', 'gh run rerun -j 3', 'gh run rerun --job=3', 'gh run rerun -j3', 'gh run rerun 51 --job 3']) {
    expect({ command, found: one(command) }).toEqual({ command, found: [{ kind: 'gh-rerun', dir: CWD, repo: null, run: null, job: '3' }] })
  }
  // A run or a job named by a variable: what the command line says is not enough to find it.
  for (const command of ['run=$(gh run list -L 1 --json databaseId -q ".[0].databaseId"); gh run rerun "$run" --failed', 'gh run rerun $(cat id)', 'gh run rerun --job "$job"']) {
    expect({ command, found: one(command) }).toEqual({ command, found: [{ kind: 'gh-rerun', dir: CWD, repo: null, run: null, job: null }] })
  }
})

test('gh commands that start no run are no trigger', () => {
  for (const command of ['gh pr view 7', 'gh pr ready 7 --undo', 'gh pr merge 7 --disable-auto', 'gh pr create --web', 'gh run view 51', 'gh run rerun', 'gh run watch 51', 'gh pr checks']) {
    expect({ command, found: one(command) }).toEqual({ command, found: [] })
  }
})

test('az: a pipeline run, a PR created, a PR completed', () => {
  expect(one('az pipelines run --name shop-ci --branch feat')).toEqual([{ kind: 'az-run', dir: CWD }])
  expect(one('az repos pr create --source-branch feat --target-branch main -o json')).toEqual([{ kind: 'az-pr-create', dir: CWD }])
  expect(one('az repos pr update --id 7 --status completed')).toEqual([{ kind: 'az-pr-complete', dir: CWD, id: '7' }])
  expect(one('az repos pr update --id=7 --status=completed')).toEqual([{ kind: 'az-pr-complete', dir: CWD, id: '7' }])
  for (const command of ['az repos pr update --id 7 --status abandoned', 'az pipelines runs list', 'az repos pr list', 'az repos pr show --id 7']) {
    expect({ command, found: one(command) }).toEqual({ command, found: [] })
  }
})

test('several triggers in one line come in order', () => {
  expect(one('git push -u origin feat && gh pr create --fill').map(t => t.kind)).toEqual(['push', 'gh-pr'])
})

const refs = (current: string, remotes: Record<string, string>, heads: Record<string, string> = {}) =>
  [
    `* ${remotes[`origin/${current}`] ?? 'aaa'} refs/heads/${current}`,
    ...Object.entries(heads).map(([b, sha]) => `  ${sha} refs/heads/${b}`),
    ...Object.entries(remotes).map(([ref, sha]) => `  ${sha} refs/remotes/${ref}`),
  ].join('\n')

test('what a push sent: the remote-tracking branches it moved among those it named', () => {
  const before = parseRefs(refs('feat', { 'origin/HEAD': 'm0', 'origin/main': 'm0', 'origin/feat': 'f0', 'origin/other': 'o0' }))
  expect(before.current).toBe('feat')
  // Local branches stand where the push sends them; `other` moved by another worktree's fetch.
  const after = parseRefs(refs('feat', { 'origin/HEAD': 'm0', 'origin/main': 'm0', 'origin/feat': 'f1', 'origin/other': 'o1', 'origin/new': 'n1' }, { new: 'n1', other: 'o0' }))
  const push = (branches: (Trigger & { kind: 'push' })['branches'], remote: string | null = null) => pushed({ kind: 'push', dir: CWD, remote, branches }, before, after)
  expect(push('current')).toEqual([{ remote: 'origin', branch: 'feat', sha: 'f1' }])
  expect(push(['HEAD'], 'origin')).toEqual([{ remote: 'origin', branch: 'feat', sha: 'f1' }])
  expect(push(['new'])).toEqual([{ remote: 'origin', branch: 'new', sha: 'n1' }])
  // `--all` names no branch: only what moved to a local branch's head is its doing.
  expect(push('all').map(p => p.branch)).toEqual(['feat', 'new'])
  expect(push('current', 'upstream')).toEqual([])
  // Nothing moved: everything was up to date.
  expect(pushed({ kind: 'push', dir: CWD, remote: null, branches: 'current' }, before, before)).toEqual([])
})

test('a push naming no branch follows the current one only where it moved to its head', () => {
  const before = parseRefs(refs('feat', { 'origin/feat': 'f0' }))
  // Another worktree fetched someone's push of `feat` meanwhile: not this one's.
  const fetched = parseRefs(['* f1 refs/heads/feat', '  x9 refs/remotes/origin/feat'].join('\n'))
  expect(pushed({ kind: 'push', dir: CWD, remote: null, branches: 'current' }, before, fetched)).toEqual([])
})
