import { expect, mock, test } from 'claude-code/testing'

import type { CiFollow, EndedRun } from '../types'
import { INSTRUCTION } from '../hooks/runs'
import { AZ_PR_BUILD, AZ_TIMELINE, azBuild, azPrJson, GH_JOBS, GH_RUN_VIEW, ghPrView, ghRun, MERGE_SHA, SHA } from './fixtures'

const T0 = Date.parse('2026-12-23T10:00:00Z')
const CWD = '/w/shop'
const OLD = 'f0f0f0f0f0f0f0f0f0f0f0f0f0f0f0f0f0f0f0f0'

type Answer = { exitCode: number; stdout: string; stderr?: string } | 'missing'

/**
 * Stands for the engine and the machine: a repository `/w/shop` on branch
 * `feat` at SHA whose `origin` is `remote`, `gh` and `az` answering what
 * `world.gh` and `world.az` say (after `world.slow` ms when set, then refused
 * as a command that outran its time), a Bash tool whose `git push` moves
 * `origin/feat` to SHA, and a main conversation whose first row is
 * `world.head`, in session `world.session`.
 */
const engine = (on: any, opts: { remote?: string } = {}) => {
  const clock = mock.clock(on, { now: T0 })
  const session = mock.session(on)
  // A row for a subagent whose loop has ended is refused.
  on('session.append', { door: 'note' }, (_: any, e: any, next: any) => (e.agentId !== undefined && world.ended.includes(e.agentId) ? { deny: `${e.agentId} names no running loop` } : next(e)))
  const world = {
    ended: [] as string[],
    pushed: OLD,
    bash: { stdout: '', isError: false, background: false },
    gh: (_args: string[]): Answer => ({ exitCode: 0, stdout: '[]' }),
    az: (_args: string[]): Answer => ({ exitCode: 0, stdout: '[]' }),
    // `github-work` is an alias of github.com in the SSH config; any other host is its own.
    ssh: (args: string[]): Answer => ({ exitCode: 0, stdout: `host x\nuser git\nhostname ${args.at(-1)?.replace(/^.*@/, '').replace('github-work', 'github.com')}\nport 22\n` }),
    calls: [] as string[],
    prompts: [] as string[],
    toasts: [] as string[],
    remotes: { 'origin/main': OLD } as Record<string, string>,
    heads: { feat: SHA } as Record<string, string>,
    slow: 0,
    session: 's1',
    head: 'u1',
    // Released by the test: a prompt submitted while the session is busy waits for its turn.
    busy: null as Promise<void> | null,
  }
  const answer = (argv: string[], cwd: string): Answer => {
    const [cli, ...args] = argv
    if (cli === 'gh') return world.gh(args)
    if (cli === 'az' || cli === 'az.cmd') return world.az(args)
    if (cli === 'ssh') return world.ssh(args)
    const line = args.join(' ')
    if (line.startsWith('for-each-ref')) {
      const heads = Object.entries(world.heads).map(([b, sha]) => `${b === 'feat' ? '*' : ' '} ${sha} refs/heads/${b}`)
      const remotes = Object.entries({ ...world.remotes, 'origin/feat': world.pushed }).map(([r, sha]) => `  ${sha} refs/remotes/${r}`)
      return { exitCode: 0, stdout: [...heads, ...remotes].join('\n') }
    }
    if (line === 'rev-parse --abbrev-ref @{push}') return { exitCode: 0, stdout: 'origin/feat\n' }
    if (line === 'remote get-url --push origin') return { exitCode: 0, stdout: `${opts.remote ?? 'git@github.com:acme/shop.git'}\n` }
    if (line === 'rev-parse --show-toplevel' && cwd === CWD) return { exitCode: 0, stdout: `${CWD}\n` }
    if (line === 'symbolic-ref --short HEAD') return { exitCode: 0, stdout: 'feat\n' }
    return { exitCode: 128, stdout: '', stderr: 'fatal' }
  }
  on('process.run', async (_: any, e: any) => {
    const argv = [...e.argv] as string[]
    world.calls.push(argv.join(' '))
    if (world.slow > 0 && argv[0] !== 'git') {
      await clock.sleep(world.slow)
      return { deny: `${argv[0]}: timed out` }
    }
    const a = answer(argv, e.init?.cwd ?? CWD)
    if (a === 'missing') return { deny: `${argv[0]}: not found` }
    return { value: { exitCode: a.exitCode, stdout: a.stdout, stderr: a.stderr ?? '', isStdoutTruncated: false, isStderrTruncated: false } }
  })
  on('tool.run', { tool: 'Bash' }, (_: any, e: any) => {
    world.calls.push('ran')
    if (world.bash.isError) return { isError: true, result: 'Exit code 1', text: 'Exit code 1' }
    if (/git push(?! --dry-run)/.test(e.command)) world.pushed = SHA
    return { result: { stdout: world.bash.stdout, stderr: '', interrupted: false, ...(world.bash.background ? { backgroundTaskId: 'b1' } : {}) } }
  })
  on('session.start', (_: any, e: any) => ({ cwd: e.cwd }))
  on('session.cwd', () => ({ value: CWD }))
  on('session.id', () => ({ value: world.session }))
  // Read on from a row: refused once a compaction took it away.
  on('session.messages', (_: any, e: any) => {
    const rows = [{ role: 'user', text: 'first', toolUses: [], uuid: world.head }, { role: 'assistant', text: 'ok', toolUses: [], uuid: `${world.head}-2` }]
    if (e.after === undefined) return { value: rows }
    return { value: rows.some(r => r.uuid === e.after) ? rows.filter(r => r.uuid !== e.after) : { deny: `${e.after} is not in this conversation` } }
  })
  on('agent.list', () => ({ value: [{ id: 'sub1' }] }))
  on('command.register', () => ({ value: undefined }))
  on('tool.register', () => ({ value: undefined }))
  on('ui.toast', (_: any, e: any) => (world.toasts.push(String(e.text)), { value: undefined }))
  on('prompt.submit', async (_: any, e: any) => {
    world.prompts.push(e.text)
    if (world.busy !== null && /^\d* ?CI pipeline/.test(e.text)) await world.busy
    return { text: e.text }
  })
  // What the mod wrote last, by key: the test reads its state here.
  const state: Record<string, unknown> = {}
  on('state.set', { plugin: 'ci-watch' }, (_: any, e: any, next: any) => ((state[e.key] = e.value?.value), next(e)))
  const told = () => session.appended().filter((r: any) => r.message.content[0]?.text === INSTRUCTION).length
  const rows = () => session.appended().map((r: any) => ({ text: String(r.message.content[0]?.text), agentId: r.agentId }))
  const follows = () => (state.follows ?? []) as CiFollow[]
  const latest = () => (state.latest ?? []) as EndedRun[]
  return { clock, world, told, rows, follows, latest }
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

test('a push through an SSH host alias is followed', async ($, on) => {
  const { clock, world, follows } = engine(on, { remote: 'git@github-work:acme/shop.git' })
  world.gh = ghWith(() => [])
  await start($)
  await bash($, clock, 'git push')
  expect(world.calls).toContain('ssh -G -- git@github-work')
  expect(follows()).toMatchObject([{ repo: { forge: 'github', owner: 'acme', name: 'shop' }, sha: SHA, branch: 'feat', by: 'git push' }])
  expect(world.toasts).toEqual([])
})

test('a push to a remote that is not recognised is told to the session with its result, to the person once', async ($, on) => {
  const opts = { remote: 'https://me:secret@gitlab.com/acme/shop.git' }
  const { clock, world, rows, follows } = engine(on, opts)
  world.gh = ghWith(() => [])
  await start($)
  // What was told by the time the push answered: the session reads it before it goes on.
  const push = async (agentId?: string) => {
    const before = rows().length
    world.pushed = OLD
    await $.tool.call({ tool: 'Bash', command: 'git push', ...(agentId ? { agentId } : {}) })
    const told = rows().slice(before)
    await clock.settle()
    return told
  }
  const issue = 'Pushes to origin from /w/shop are not followed: https://gitlab.com/acme/shop.git is not recognised as a GitHub or Azure DevOps repository.'
  expect(await push()).toMatchObject([{ text: expect.stringContaining(issue) }])
  expect(await push('sub1')).toMatchObject([{ text: expect.stringContaining(issue), agentId: 'sub1' }])
  expect(follows()).toEqual([])
  expect(world.toasts).toEqual([`ci-watch: ${issue}`])
  const said = async () => JSON.stringify(await $.command.run({ command: 'ci-watch' } as any))
  expect(await said()).toContain(issue)

  // An alias ssh does not resolve is not recognised either.
  opts.remote = 'git@github-work:acme/shop.git'
  const { ssh } = world
  world.ssh = () => 'missing'
  expect(await push()).toMatchObject([{ text: expect.stringContaining('git@github-work:acme/shop.git is not recognised') }])

  // Once it is, nothing is left to say.
  world.ssh = ssh
  expect(await push()).toEqual([])
  expect(follows()).toHaveLength(1)
  expect(await said()).not.toContain('not recognised')
})

test('follow_ci finds the repository through an SSH host alias, of the folder or of a URL', async ($, on) => {
  const { world, follows } = engine(on, { remote: 'git@github-work:acme/shop.git' })
  world.gh = ghWith(() => [ghRun(51, 'in_progress', '')])
  await start($)
  await $.tool.call({ tool: 'mcp__ci-watch__follow_ci' } as any)
  await $.tool.call({ tool: 'mcp__ci-watch__follow_ci', repo: 'ssh://git@github-work/acme/cart.git', branch: 'main' } as any)
  expect(follows()).toMatchObject([{ repo: { owner: 'acme', name: 'shop' } }, { repo: { owner: 'acme', name: 'cart' } }])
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

/** gh whose runs last started as `starts` says, given how many times it was read since the command ran. */
const ghStarting = (world: { calls: string[] }, starts: (reads: number) => Record<number, string>) => (args: string[]): Answer => {
  if (!args.includes('databaseId,startedAt')) return ghWith(() => [])(args)
  const ran = world.calls.indexOf('ran')
  const reads = ran === -1 ? 0 : world.calls.slice(ran).filter(c => c.includes('databaseId,startedAt')).length
  return { exitCode: 0, stdout: JSON.stringify(Object.entries(starts(reads)).map(([id, startedAt]) => ({ databaseId: Number(id), startedAt }))) }
}

test('gh run rerun of a run named by a variable follows the run it started again', async ($, on) => {
  const { clock, world, rows, follows } = engine(on)
  // A run started again keeps its id and starts anew, here seen at the second read alone.
  world.gh = ghStarting(world, reads => ({ 60: '09:50', 51: reads < 2 ? '09:00' : '10:00' }))
  await start($)
  await bash($, clock, 'gh run rerun "$run" --failed')
  await clock.advance(3000)
  expect(follows()).toMatchObject([{ sha: SHA, run: '51', by: 'gh run rerun' }])
  expect(rows()).toEqual([])
})

test('when several runs started again during a rerun by variable, the session is told and none is followed', async ($, on) => {
  const { clock, world, rows, follows } = engine(on)
  // The second run shows at the second read only: the first read is not enough to tell.
  world.gh = ghStarting(world, reads => ({ 60: reads < 2 ? '09:50' : '10:00', 51: reads < 1 ? '09:00' : '10:00' }))
  await start($)
  await bash($, clock, 'gh run rerun "$run"')
  await clock.advance(3000)
  expect(follows()).toEqual([])
  expect(rows()).toMatchObject([{ text: expect.stringMatching(/51.*60.*follow_ci with `run`|60.*51.*follow_ci with `run`/) }])
})

test('gh run rerun --job follows the run of that job, whatever else started again', async ($, on) => {
  const { clock, world, rows, follows } = engine(on)
  world.gh = ghStarting(world, reads => ({ 60: reads < 1 ? '09:50' : '10:00', 51: reads < 1 ? '09:00' : '10:00' }))
  await start($)
  await bash($, clock, 'gh run rerun --job 3 -R acme/shop')
  await clock.advance(3000)
  expect(world.calls).toContain('gh run view --job 3 -R acme/shop --json databaseId,headSha,headBranch,url')
  expect(follows()).toMatchObject([{ sha: SHA, run: '51', by: 'gh run rerun' }])
  expect(rows()).toEqual([])
})

test('gh run rerun of a run that is not found is told to who ran it, without saying that a run started', async ($, on) => {
  const { clock, world, rows, follows } = engine(on)
  world.gh = ghWith(() => [])
  await start($)
  await bash($, clock, 'gh run rerun "$run" || true', 'sub1')
  await clock.advance(3000)
  expect(follows()).toEqual([])
  expect(rows()).toMatchObject([{ text: expect.stringMatching(/^If `gh run rerun` started a run again.*follow_ci with `run`/), agentId: 'sub1' }])
})

test('what a subagent that ended can no longer read is told to the main conversation', async ($, on) => {
  const { clock, world, rows } = engine(on)
  world.gh = ghStarting(world, () => ({ 51: '09:00' }))
  await start($)
  await bash($, clock, 'gh run rerun "$run"', 'sub1')
  world.ended = ['sub1']
  await clock.advance(3000)
  const told = rows().filter(r => r.agentId === undefined)
  expect(told).toMatchObject([{ text: expect.stringContaining('follow_ci with `run`') }])
  expect(told[0]?.text).toContain('subagent')
})

test("a run cancelled by GitHub's 6 h limit is told, and so is the rerun that follows it", async ($, on) => {
  const { clock, world, follows } = engine(on)
  const HOUR = 3600_000
  let runs = [ghRun(51, 'in_progress', '')]
  world.gh = ghWith(() => runs)
  await start($)
  await bash($, clock, 'git push')
  await clock.advance(6 * HOUR + 60_000)
  runs = [ghRun(51, 'completed', 'cancelled', { updatedAt: '2026-12-23T16:01:00Z' })]
  await clock.advance(2 * 60_000)
  expect(world.prompts.map(p => p.split('\n')[0])).toEqual(['CI pipeline cancelled.'])
  runs = [ghRun(51, 'in_progress', '', { attempt: 2 })]
  await bash($, clock, 'gh run rerun 51')
  await clock.advance(6 * HOUR + 60_000)
  runs = [ghRun(51, 'completed', 'cancelled', { attempt: 2, updatedAt: '2026-12-23T22:04:00Z' })]
  await clock.advance(2 * 60_000)
  expect(world.prompts).toHaveLength(2)
  await clock.advance(10 * 60_000)
  expect(follows()).toEqual([])
})

/** az answering `builds` for the project's builds, and the pull requests of the branch. */
const azWith = (builds: () => unknown[], isOpen: () => boolean) => (args: string[]): Answer => {
  const line = args.join(' ')
  if (line.startsWith('repos pr list')) return { exitCode: 0, stdout: isOpen() ? `[${azPrJson('active')}]` : '[]' }
  if (line.startsWith('repos pr show')) return { exitCode: 0, stdout: azPrJson('active') }
  if (line.startsWith('pipelines runs list')) return { exitCode: 0, stdout: JSON.stringify(builds()) }
  if (line.startsWith('devops invoke')) return { exitCode: 0, stdout: AZ_TIMELINE }
  return { exitCode: 1, stdout: '' }
}
const AZURE_REMOTE = 'https://acme@dev.azure.com/acme/Shop/_git/shop'

test('Azure DevOps: a push follows its commit and the builds of its PR', async ($, on) => {
  const { clock, world, follows } = engine(on, { remote: AZURE_REMOTE })
  const build = { sourceBranch: 'refs/pull/7/merge', sourceVersion: 'merged', reason: 'pullRequest', head: SHA, queueTime: '2026-12-23T10:00:20Z' }
  let builds = [azBuild(40, 'inProgress', null, build)]
  world.az = azWith(() => builds, () => true)
  await start($)
  await bash($, clock, 'git push')
  expect(follows()).toMatchObject([{ repo: { forge: 'azure', org: 'acme', project: 'Shop', name: 'shop' }, sha: SHA, pr: 7 }])
  expect(world.calls).toContain('az repos pr list --org https://dev.azure.com/acme --project Shop --repository shop --source-branch feat --status active -o json')
  await clock.advance(10_000)
  builds = [azBuild(40, 'completed', 'failed', { ...build, finishTime: '2026-12-23T10:08:00Z' })]
  await clock.advance(60_000)
  expect(world.prompts).toHaveLength(1)
  expect(world.prompts[0]).toContain('"pipeline": "shop-ci"')
  expect(world.prompts[0]).toContain('Unit tests')
  expect(world.prompts[0]).toContain('/_build/results?buildId=40&view=logs&j=j1')
})

test('Azure DevOps: a push is told the build of a pull request opened after it, by another tool than az', async ($, on) => {
  const { clock, world, follows } = engine(on, { remote: AZURE_REMOTE })
  let builds: unknown[] = []
  world.az = azWith(() => builds, () => false)
  await start($)
  await bash($, clock, 'git push -u origin feat')
  expect(follows()).toMatchObject([{ sha: SHA, pr: null }])
  await clock.advance(60_000)
  builds = [{ ...AZ_PR_BUILD, status: 'inProgress', result: null, queueTime: '2026-12-23T10:01:10Z', finishTime: null }]
  await clock.advance(2 * 60_000)
  expect(follows()).toMatchObject([{ runs: [{ id: '1890', state: 'running' }] }])
  builds = [{ ...AZ_PR_BUILD, queueTime: '2026-12-23T10:01:10Z', finishTime: '2026-12-23T10:04:00Z' }]
  await clock.advance(2 * 60_000)
  expect(world.prompts).toHaveLength(1)
  expect(world.prompts[0]).toContain('CI pipeline passed.')
})

test('Azure DevOps: a build followed by its commit and by its id is told once', async ($, on) => {
  const { clock, world, follows } = engine(on, { remote: AZURE_REMOTE })
  const running = { ...AZ_PR_BUILD, status: 'inProgress', result: null, queueTime: '2026-12-23T10:00:20Z', finishTime: null }
  let builds: unknown[] = [running]
  const listed = azWith(() => builds, () => false)
  world.az = args => (args.join(' ').startsWith('pipelines runs show') ? { exitCode: 0, stdout: JSON.stringify(builds[0]) } : listed(args))
  await start($)
  await bash($, clock, 'git push -u origin feat')
  await $.tool.call({ tool: 'mcp__ci-watch__follow_ci', run: '1890' } as any)
  expect(follows()).toHaveLength(2)
  await clock.advance(60_000)
  builds = [{ ...AZ_PR_BUILD, queueTime: '2026-12-23T10:00:20Z', finishTime: '2026-12-23T10:04:00Z' }]
  await clock.advance(4 * 60_000)
  expect(world.prompts).toHaveLength(1)
  expect(world.prompts[0]).toContain('CI pipeline passed.')
})

test('Azure DevOps: follow_ci finds the build of a pull request queued before the call', async ($, on) => {
  const { clock, world } = engine(on, { remote: AZURE_REMOTE })
  let builds = [{ ...AZ_PR_BUILD, status: 'inProgress', result: null as string | null, queueTime: '2026-12-23T09:50:00Z', finishTime: null as string | null }]
  world.az = azWith(() => builds, () => true)
  await start($)
  const r: any = await $.tool.call({ tool: 'mcp__ci-watch__follow_ci', pr: 7 } as any)
  expect(JSON.stringify(r)).toContain('running: shop-pr (pullRequest)')
  builds = [{ ...AZ_PR_BUILD, queueTime: '2026-12-23T09:50:00Z', finishTime: '2026-12-23T10:02:00Z' }]
  await clock.advance(3 * 60_000)
  expect(world.prompts).toHaveLength(1)
  expect(world.prompts[0]).toContain('CI pipeline passed.')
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

test('follow_ci says why the runs could not be read, not which pushes are not followed', async ($, on) => {
  const { clock, world } = engine(on, { remote: 'https://gitlab.com/acme/shop.git' })
  world.gh = ghWith(() => [])
  await start($)
  await bash($, clock, 'git push')
  const ask = async () => JSON.stringify(await $.tool.call({ tool: 'mcp__ci-watch__follow_ci', repo: 'acme/shop', commit: SHA } as any))
  world.gh = () => ({ exitCode: 4, stdout: '', stderr: 'gh auth login' })
  const said = await ask()
  expect(said).toContain('could not be read. gh is not signed in')
  expect(said).not.toContain('are not followed')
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

test('after a compaction the session is told again, once, whether the engine reports it or the first message is gone', async ($, on) => {
  const { clock, world, told } = engine(on)
  world.gh = ghWith(() => [ghRun(51, 'in_progress', '')])
  on('session.compact', (_: any, e: any) => ({ messages: e.messages }))
  on('turn.complete', (_: any, e: any) => ({ text: e.answer }))
  await start($)
  await bash($, clock, 'git push')
  await clock.advance(10_000)
  expect(told()).toBe(1)
  // The engine reports the compaction, which also replaced the first message: told once.
  await $.session.compact({ trigger: 'manual', messages: [{ role: 'user', text: 'summary', toolUses: [] }] } as any)
  world.head = 'u-summary'
  await $.prompt.submit({ text: 'go on' } as any)
  expect(told()).toBe(2)
  await $.prompt.submit({ text: 'and on' } as any)
  expect(told()).toBe(2)
  // No event: the first message is gone all the same, seen at the end of a turn.
  world.head = 'u-summary-2'
  await $.turn.complete({ answer: 'done', durationMs: 1000, isAborted: false, turnId: 't1', reason: 'answer', category: null, explanation: null, text: 'done' } as any)
  expect(told()).toBe(3)
  await $.prompt.submit({ text: 'more' } as any)
  expect(told()).toBe(3)
})

test('another conversation, seen by its session id, starts with nothing followed and is not told again', async ($, on) => {
  const { clock, world, told, follows } = engine(on)
  world.gh = ghWith(() => [ghRun(51, 'in_progress', '')])
  await start($)
  await bash($, clock, 'git push')
  await clock.advance(10_000)
  expect(told()).toBe(1)
  // A /clear: another session id, another first message.
  world.session = 's2'
  world.head = 'v1'
  await $.prompt.submit({ text: 'new topic' } as any)
  expect(follows()).toEqual([])
  expect(told()).toBe(1)
})

test('a check under way when the conversation changes tells the new one nothing', async ($, on) => {
  const { clock, world, follows } = engine(on)
  let runs = [ghRun(51, 'in_progress', '')]
  world.gh = args => {
    // The person clears the conversation while gh answers.
    if (args[1] === 'list' && runs[0]?.status === 'completed') world.session = 's2'
    return ghWith(() => runs)(args)
  }
  await start($)
  await bash($, clock, 'git push')
  await clock.advance(10_000)
  runs = [ghRun(51, 'completed', 'failure', { updatedAt: '2026-12-23T10:05:00Z' })]
  await clock.advance(20_000)
  expect(world.prompts).toEqual([])
  expect(follows()).toHaveLength(1)
})

test('a follow_ci call made while a prompt waits for the turn to end does not wait on it', async ($, on) => {
  const { clock, world } = engine(on)
  let runs = [ghRun(51, 'in_progress', '')]
  world.gh = ghWith(() => runs)
  let release = () => {}
  world.busy = new Promise<void>(r => (release = r))
  await start($)
  await bash($, clock, 'git push')
  await clock.advance(10_000)
  runs = [ghRun(51, 'completed', 'failure', { updatedAt: '2026-12-23T10:05:00Z' })]
  await clock.advance(20_000)
  // The run's prompt waits for the session to be idle; the turn goes on meanwhile.
  expect(world.prompts).toHaveLength(1)
  const r: any = await $.tool.call({ tool: 'mcp__ci-watch__follow_ci', run: '51' } as any)
  expect(JSON.stringify(r)).toContain('51')
  release()
})

test('a timeout is no missing CLI: the commit stays followed and is checked again later', async ($, on) => {
  const { clock, world, follows } = engine(on)
  let runs = [ghRun(51, 'in_progress', '')]
  world.gh = ghWith(() => runs)
  await start($)
  await bash($, clock, 'git push')
  world.slow = 30_000
  await clock.advance(10_000)
  await clock.advance(30_000)
  expect(world.toasts).toEqual([])
  expect(follows()).toHaveLength(1)
  world.slow = 0
  runs = [ghRun(51, 'completed', 'success', { updatedAt: '2026-12-23T10:05:00Z' })]
  await clock.advance(30_000)
  expect(world.prompts).toHaveLength(1)
})

test('a push reads its refs once allowed to run, and with --all follows only what moved to a local branch head', async ($, on) => {
  const { clock, world, follows } = engine(on)
  world.gh = ghWith(() => [])
  world.heads = { feat: SHA, other: OLD }
  world.remotes = { 'origin/main': OLD, 'origin/other': OLD }
  // While the person is asked to allow the push, another worktree fetches.
  on('tool.check', { tool: 'Bash' }, (_: any, e: any, next: any) => {
    world.calls.push('asked')
    world.remotes = { ...world.remotes, 'origin/other': 'fetched' }
    return next(e)
  })
  await start($)
  await bash($, clock, 'git push --all origin')
  const reads = world.calls.filter(c => c === 'asked' || c === 'ran' || c.includes('for-each-ref'))
  expect(reads).toEqual(['asked', expect.stringContaining('for-each-ref'), 'ran', expect.stringContaining('for-each-ref')])
  expect(follows().map(f => [f.branch, f.sha])).toEqual([['feat', SHA]])
})

test('a push sent to the background is not followed', async ($, on) => {
  const { clock, world, follows } = engine(on)
  await start($)
  world.bash.background = true
  await bash($, clock, 'git push')
  expect(follows()).toEqual([])
})
