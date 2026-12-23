import { expect, mock, test } from 'claude-code/testing'

import type { CiFollow, EndedRun } from '../types'
import { INSTRUCTION } from '../hooks/runs'
import { AZ_TIMELINE, azBuild, azPrJson, GH_JOBS, GH_RUN_VIEW, ghPrView, ghRun, MERGE_SHA, SHA } from './fixtures'

const T0 = Date.parse('2026-12-23T10:00:00Z')
const CWD = '/w/shop'
const OLD = 'f0f0f0f0f0f0f0f0f0f0f0f0f0f0f0f0f0f0f0f0'

type Answer = { exitCode: number; stdout: string; stderr?: string } | 'missing'

/**
 * Stands for the engine and the machine: a repository `/w/shop` on branch
 * `feat` whose `origin` is `remote`, `gh` and `az` answering what `world.gh`
 * and `world.az` say, and a Bash tool whose `git push` moves `origin/feat`.
 */
const engine = (on: any, opts: { remote?: string } = {}) => {
  const clock = mock.clock(on, { now: T0 })
  const session = mock.session(on)
  const world = {
    pushed: OLD,
    bash: { stdout: '', isError: false },
    gh: (_args: string[]): Answer => ({ exitCode: 0, stdout: '[]' }),
    az: (_args: string[]): Answer => ({ exitCode: 0, stdout: '[]' }),
    calls: [] as string[],
    prompts: [] as string[],
    toasts: [] as string[],
    messages: 10,
  }
  const answer = (argv: string[]): Answer => {
    const [cli, ...args] = argv
    if (cli === 'gh') return world.gh(args)
    if (cli === 'az' || cli === 'az.cmd') return world.az(args)
    const line = args.join(' ')
    if (line.startsWith('for-each-ref')) return { exitCode: 0, stdout: `* ${OLD} refs/heads/feat\n  ${world.pushed} refs/remotes/origin/feat\n  ${OLD} refs/remotes/origin/main\n` }
    if (line === 'rev-parse --abbrev-ref @{push}') return { exitCode: 0, stdout: 'origin/feat\n' }
    if (line === 'remote get-url --push origin') return { exitCode: 0, stdout: `${opts.remote ?? 'git@github.com:acme/shop.git'}\n` }
    if (line === 'rev-parse --show-toplevel') return { exitCode: 0, stdout: `${CWD}\n` }
    if (line === 'symbolic-ref --short HEAD') return { exitCode: 0, stdout: 'feat\n' }
    return { exitCode: 128, stdout: '', stderr: 'fatal' }
  }
  on('process.run', (_: any, e: any) => {
    const argv = [...e.argv] as string[]
    world.calls.push(argv.join(' '))
    const a = answer(argv)
    if (a === 'missing') return { deny: `${argv[0]}: not found` }
    return { value: { exitCode: a.exitCode, stdout: a.stdout, stderr: a.stderr ?? '', isStdoutTruncated: false, isStderrTruncated: false } }
  })
  on('tool.call', { tool: 'Bash' }, (_: any, e: any) => {
    if (world.bash.isError) return { isError: true, result: 'Exit code 1', text: 'Exit code 1' }
    if (/git push(?! --dry-run)/.test(e.command)) world.pushed = SHA
    return { result: { stdout: world.bash.stdout, stderr: '', interrupted: false } }
  })
  on('session.start', (_: any, e: any) => ({ cwd: e.cwd }))
  on('session.cwd', () => ({ value: CWD }))
  on('session.id', () => ({ value: 's1' }))
  on('session.messages', () => ({ value: Array.from({ length: world.messages }, () => ({ role: 'user', content: 'x' })) }))
  on('agent.list', () => ({ value: [{ id: 'sub1' }] }))
  on('command.register', () => ({ value: undefined }))
  on('tool.register', () => ({ value: undefined }))
  on('ui.toast', (_: any, e: any) => (world.toasts.push(String(e.text)), { value: undefined }))
  on('prompt.submit', (_: any, e: any) => (world.prompts.push(e.text), { text: e.text }))
  // What the mod wrote last, by key: the test reads its state here.
  const state: Record<string, unknown> = {}
  on('state.set', { plugin: 'ci-watch' }, (_: any, e: any, next: any) => ((state[e.key] = e.value?.value), next(e)))
  const told = () => session.appended().filter((r: any) => r.message.content[0]?.text === INSTRUCTION).length
  const follows = () => (state.follows ?? []) as CiFollow[]
  const latest = () => (state.latest ?? []) as EndedRun[]
  return { clock, world, told, follows, latest }
}

const start = ($: any) => $.session.start({ cwd: CWD, surface: 'terminal', isInteractive: true })
const bash = async ($: any, clock: any, command: string, agentId?: string) => {
  await $.tool.call({ tool: 'Bash', command, ...(agentId ? { agentId } : {}) })
  await clock.settle()
}

/** gh answering `runs` for `gh run list`, and the jobs of a failed run. */
const ghWith = (runs: () => unknown[]) => (args: string[]): Answer => {
  if (args[0] === 'run' && args[1] === 'list') return { exitCode: 0, stdout: JSON.stringify(runs()) }
  if (args[0] === 'run' && args[1] === 'view' && args.includes('jobs')) return { exitCode: 0, stdout: GH_JOBS }
  if (args[0] === 'run' && args[1] === 'view') return { exitCode: 0, stdout: GH_RUN_VIEW }
  if (args[0] === 'pr' && args[1] === 'view') return { exitCode: 0, stdout: ghPrView('MERGED') }
  if (args[0] === 'api') return { exitCode: 0, stdout: `${SHA}\n` }
  return { exitCode: 1, stdout: '' }
}

test('a push follows the commit it sent; each run that ends wakes the session, a failure with its failed jobs', async ($, on) => {
  const { clock, world, told, follows, latest } = engine(on)
  let runs = [ghRun(51, 'in_progress', ''), ghRun(52, 'queued', '', { name: 'Lint' })]
  world.gh = ghWith(() => runs)
  await start($)
  await bash($, clock, 'git push -u origin feat')
  expect(follows()).toMatchObject([{ repo: { forge: 'github', owner: 'acme', name: 'shop' }, sha: SHA, branch: 'feat', by: 'git push' }])

  await clock.advance(10_000)
  expect(world.calls).toContain(`gh run list -R acme/shop --commit ${SHA} --json databaseId,attempt,name,workflowName,event,status,conclusion,url,updatedAt --limit 50`)
  expect(world.prompts).toEqual([])
  // The first check that works tells the session, once, not to watch the CI itself.
  expect(told()).toBe(1)

  runs = [ghRun(51, 'completed', 'failure', { updatedAt: '2026-12-23T10:05:00Z' }), ghRun(52, 'in_progress', '', { name: 'Lint' })]
  await clock.advance(60_000)
  expect(world.prompts).toHaveLength(1)
  expect(world.prompts[0]?.split('\n')[0]).toBe('CI pipeline failed.')
  expect(world.prompts[0]).toContain('"failed_jobs"')
  expect(world.prompts[0]).toContain('test (ubuntu-latest)')

  runs = [ghRun(51, 'completed', 'failure', { updatedAt: '2026-12-23T10:05:00Z' }), ghRun(52, 'completed', 'success', { name: 'Lint', updatedAt: '2026-12-23T10:06:00Z' })]
  await clock.advance(60_000)
  expect(world.prompts).toHaveLength(2)
  expect(world.prompts[1]?.split('\n')[0]).toBe('CI pipeline passed.')
  expect(told()).toBe(1)
  expect((latest()).map(e => [e.id, e.state])).toEqual([['51', 'fail'], ['52', 'pass']])

  // All ended: the commit is let go after a while, and nothing is checked any more.
  await clock.advance(10 * 60_000)
  expect(follows()).toEqual([])
  const checks = world.calls.length
  await clock.advance(10 * 60_000)
  expect(world.calls.length).toBe(checks)
})

test('a push that failed, or sent nothing, follows nothing', async ($, on) => {
  const { clock, world, follows, latest } = engine(on)
  await start($)
  world.bash.isError = true
  await bash($, clock, 'git push')
  expect(follows()).toEqual([])
  world.bash.isError = false
  await bash($, clock, 'git push --dry-run')
  expect(follows()).toEqual([])
  expect(world.calls.filter(c => c.includes('for-each-ref'))).toHaveLength(1)
  // Up to date: no remote-tracking branch moved.
  world.pushed = SHA
  await bash($, clock, 'git status && git log')
  await bash($, clock, 'git push')
  expect(follows()).toEqual([])
})

test("a subagent's push is followed; a workflow agent's is the workflow's", async ($, on) => {
  const { clock, world, follows, latest } = engine(on)
  world.gh = ghWith(() => [])
  await start($)
  await bash($, clock, 'git push', 'wf-agent')
  expect(follows()).toEqual([])
  world.pushed = OLD
  await bash($, clock, 'git push', 'sub1')
  expect(follows()).toHaveLength(1)
})

test('gh pr create follows the head of the PR it opened; gh pr merge the commit it merged', async ($, on) => {
  const { clock, world, follows, latest } = engine(on)
  world.gh = ghWith(() => [])
  await start($)
  world.bash.stdout = 'https://github.com/acme/shop/pull/7\n'
  await bash($, clock, 'gh pr create --fill')
  expect(world.calls).toContain('gh pr view 7 -R acme/shop --json number,url,headRefOid,headRefName,baseRefName,state,mergeCommit')
  expect(follows()).toMatchObject([{ sha: SHA, branch: 'feat', pr: 7, by: 'gh pr create' }])
  world.bash.stdout = '✓ Squashed and merged pull request acme/shop#7 (Add cart)\n'
  await bash($, clock, 'gh pr merge 7 --squash')
  expect((follows())[1]).toMatchObject({ sha: MERGE_SHA, branch: 'main', pr: 7, by: 'gh pr merge' })
})

test('gh run rerun follows that run alone', async ($, on) => {
  const { clock, world, follows, latest } = engine(on)
  world.gh = ghWith(() => [ghRun(51, 'queued', '', { attempt: 2 }), ghRun(60, 'in_progress', '')])
  await start($)
  await bash($, clock, 'gh run rerun 51 --failed')
  expect(follows()).toMatchObject([{ sha: SHA, run: '51', by: 'gh run rerun' }])
  await clock.advance(10_000)
  expect((follows())[0]?.runs.map(r => r.id)).toEqual(['51'])
})

test('Azure DevOps: a push follows its commit and the builds of its PR', async ($, on) => {
  const { clock, world, follows, latest } = engine(on, { remote: 'https://acme@dev.azure.com/acme/Shop/_git/shop' })
  let builds = [azBuild(40, 'inProgress', null, { sourceBranch: 'refs/pull/7/merge', sourceVersion: 'merge0', reason: 'pullRequest', queueTime: '2026-12-23T10:00:20Z' })]
  world.az = args => {
    const line = args.join(' ')
    if (line.startsWith('repos pr list')) return { exitCode: 0, stdout: `[${azPrJson('active')}]` }
    if (line.startsWith('pipelines runs list')) return { exitCode: 0, stdout: JSON.stringify(builds) }
    if (line.startsWith('devops invoke')) return { exitCode: 0, stdout: AZ_TIMELINE }
    return { exitCode: 1, stdout: '' }
  }
  await start($)
  await bash($, clock, 'git push')
  expect(follows()).toMatchObject([{ repo: { forge: 'azure', org: 'acme', project: 'Shop', name: 'shop' }, sha: SHA, pr: 7 }])
  expect(world.calls).toContain('az repos pr list --org https://dev.azure.com/acme --project Shop --repository shop --source-branch feat --status active -o json')
  await clock.advance(10_000)
  builds = [azBuild(40, 'completed', 'failed', { sourceBranch: 'refs/pull/7/merge', sourceVersion: 'merge0', reason: 'pullRequest', queueTime: '2026-12-23T10:00:20Z', finishTime: '2026-12-23T10:08:00Z' })]
  await clock.advance(60_000)
  expect(world.prompts).toHaveLength(1)
  expect(world.prompts[0]).toContain('"pipeline": "shop-ci"')
  expect(world.prompts[0]).toContain('Unit tests')
})

test('az repos pr update --status completed follows the commit it merged', async ($, on) => {
  const { clock, world, follows, latest } = engine(on)
  await start($)
  world.bash.stdout = azPrJson('completed')
  await bash($, clock, 'az repos pr update --id 7 --status completed')
  expect(follows()).toMatchObject([{ repo: { forge: 'azure' }, sha: MERGE_SHA, branch: 'main', pr: 7, by: 'az repos pr update' }])
})

test('follow_ci follows a branch, says where its runs stand, and stops following', async ($, on) => {
  const { clock, world, told, follows, latest } = engine(on)
  world.gh = ghWith(() => [ghRun(51, 'in_progress', ''), ghRun(50, 'completed', 'success', { updatedAt: '2026-12-23T09:00:00Z' })])
  await start($)
  const r: any = await $.tool.call({ tool: 'mcp__ci-watch__follow_ci', branch: 'feat' } as any)
  const text = JSON.stringify(r)
  expect(text).toContain('Following: each run that ends will arrive as a prompt.')
  expect(text).toContain('running: CI (push)')
  expect(world.calls).toContain('gh api repos/acme/shop/commits/feat --jq .sha')
  expect(follows()).toMatchObject([{ sha: SHA, branch: 'feat', by: 'follow_ci' }])
  expect(told()).toBe(1)
  // Asked again: already followed.
  expect(JSON.stringify(await $.tool.call({ tool: 'mcp__ci-watch__follow_ci' } as any))).toContain('Already followed')
  const stopped: any = await $.tool.call({ tool: 'mcp__ci-watch__follow_ci', stop: true, branch: 'feat' } as any)
  expect(JSON.stringify(stopped)).toContain('Stopped following one commit.')
  expect(follows()).toEqual([])
  await clock.advance(60_000)
  expect(world.prompts).toEqual([])
})

test('follow_ci on a commit whose runs all ended follows nothing', async ($, on) => {
  const { world, follows, latest } = engine(on)
  world.gh = ghWith(() => [ghRun(50, 'completed', 'failure', { updatedAt: '2026-12-23T09:00:00Z' })])
  await start($)
  const r: any = await $.tool.call({ tool: 'mcp__ci-watch__follow_ci', repo: 'acme/shop', commit: SHA } as any)
  expect(JSON.stringify(r)).toContain('All the runs of this commit have ended')
  expect(follows()).toEqual([])
})

test('a missing gh is said once, in a toast and in /ci-watch, and the commit is let go', async ($, on) => {
  const { clock, world, told, follows, latest } = engine(on)
  world.gh = () => 'missing'
  await start($)
  await bash($, clock, 'git push')
  await clock.advance(10_000)
  expect(world.toasts).toEqual(['ci-watch: gh is not installed or not on the PATH: ci-watch cannot follow GitHub runs.'])
  expect(follows()).toEqual([])
  expect(told()).toBe(0)
  const shown: any = await $.command.run({ command: 'ci-watch', args: '' } as any)
  expect(shown.text).toContain('gh is not installed')
  // Signed out later, after it worked: said again.
  world.gh = ghWith(() => [])
  world.pushed = OLD
  await bash($, clock, 'git push')
  await clock.advance(10_000)
  world.gh = () => ({ exitCode: 4, stdout: '', stderr: 'To get started with GitHub CLI, please run:  gh auth login' })
  await clock.advance(20_000)
  expect(world.toasts).toHaveLength(2)
  expect(world.toasts[1]).toContain('gh auth login')
})

test('after a compaction the session is told again, once; a drop in its messages counts as one', async ($, on) => {
  const { clock, world, told, follows, latest } = engine(on)
  world.gh = ghWith(() => [ghRun(51, 'in_progress', '')])
  on('session.compact', (_: any, e: any) => ({ messages: e.messages }))
  await start($)
  await bash($, clock, 'git push')
  await clock.advance(10_000)
  expect(told()).toBe(1)
  // The engine reports the compaction.
  await $.session.compact({ trigger: 'manual', messages: [{ role: 'user', text: 'summary', toolUses: [] }] } as any)
  await $.prompt.submit({ text: 'go on' } as any)
  expect(told()).toBe(2)
  await $.prompt.submit({ text: 'and on' } as any)
  expect(told()).toBe(2)
  // No event: the main thread's messages fell.
  world.messages = 3
  await $.prompt.submit({ text: 'again' } as any)
  expect(told()).toBe(3)
  await $.prompt.submit({ text: 'more' } as any)
  expect(told()).toBe(3)
})
