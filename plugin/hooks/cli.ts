// The CLIs the mod reads the forges with, `git`, `gh` and `az`, each run by
// its argument vector, never through a shell. A CLI missing or signed out is
// said once, in a toast and in the command's text, and said again only after
// it worked in between; a call that fails otherwise (a timeout, the network)
// is tried again at the next check.

import type { EngineInterface } from 'claude-code'

import { updateWatch } from './state'

type $ = EngineInterface

export type Cli = 'git' | 'gh' | 'az'

/** What a command printed when it exited 0; null when it failed, an issue of its CLI recorded. */
export type Out = { stdout: string; stderr: string } | null

// What `gh` and `az` print when nobody is signed in, and when az has no
// azure-devops extension.
const SIGNED_OUT: Record<Cli, RegExp | null> = {
  git: null,
  gh: /gh auth login|not logged in|authentication required|HTTP 401/i,
  az: /az login|az devops login|TF400813|not authorized|HTTP 401|expired/i,
}
const NO_DEVOPS = /'(?:pipelines|repos|devops)' is (?:not in|misspelled)|azure-devops extension/i

const ISSUES: Record<Cli, { missing: string; signedOut: string }> = {
  git: { missing: 'git is not installed or not on the PATH: ci-watch follows nothing.', signedOut: '' },
  gh: {
    missing: 'gh is not installed or not on the PATH: ci-watch cannot follow GitHub runs.',
    signedOut: 'gh is not signed in (`gh auth login`): ci-watch cannot follow GitHub runs.',
  },
  az: {
    missing: 'az is not installed or not on the PATH: ci-watch cannot follow Azure DevOps runs.',
    signedOut: 'az is not signed in (`az login`): ci-watch cannot follow Azure DevOps runs.',
  },
}
const AZ_DEVOPS = 'az has no azure-devops extension (`az extension add --name azure-devops`): ci-watch cannot follow Azure DevOps runs.'

/** Whether `issue` is a forge's CLI that does not work. */
export const isCliIssue = (issue: string) => [...Object.values(ISSUES).flatMap(i => [i.missing, i.signedOut]), AZ_DEVOPS].includes(issue)

/** Records `issue` of `cli` (null: it worked), and toasts an issue new to the list. */
async function noteIssue($: $, cli: Cli, issue: string | null) {
  const own = new Set([ISSUES[cli].missing, ISSUES[cli].signedOut, ...(cli === 'az' ? [AZ_DEVOPS] : [])])
  await replaceIssue($, i => own.has(i), issue)
}

/** Puts `issue` in place of those `isOwn` tells (null: none is left), and toasts it when new to the list. */
export async function replaceIssue($: $, isOwn: (issue: string) => boolean, issue: string | null) {
  let isNew = false
  await updateWatch($, w => {
    const others = w.issues.filter(i => !isOwn(i))
    isNew = issue !== null && !w.issues.includes(issue)
    const issues = issue === null ? others : [...others, issue]
    return issues.length === w.issues.length && issues.every((x, i) => x === w.issues[i]) ? w : { ...w, issues }
  })
  if (isNew && issue !== null) $.ui.toast(`ci-watch: ${issue}`, { timeoutMs: 8000 })
}

const TIMEOUT_MS = 30_000

/** One start of a command: what it answered, or why it gave none. */
async function attempt($: $, argv: readonly string[], init: { timeoutMs: number; cwd?: string }) {
  const at = await $.clock.now()
  try {
    return await $.process.run(argv, init)
  } catch {
    // The engine rejects both a command that cannot start and one that outran
    // its time: only the time tells them apart.
    return (await $.clock.now()) - at >= init.timeoutMs - 1000 ? 'timeout' : 'unstarted'
  }
}

/** The real host of an SSH destination, an alias of the SSH config resolved; null when `ssh` did not say. */
export async function sshHost($: $, destination: string): Promise<string | null> {
  const r = await attempt($, ['ssh', '-G', '--', destination], { timeoutMs: 10_000 })
  return typeof r === 'string' || r.exitCode !== 0 ? null : (/^hostname (\S+)/m.exec(r.stdout)?.[1] ?? null)
}

/**
 * What a command printed when it exited 0, or why not: `broken` when its CLI
 * cannot work (missing, signed out), `transient` for anything a later try may
 * get past (a timeout, a network error, a failure of its own).
 */
export type Ran = { stdout: string; stderr: string } | { failure: 'broken' | 'transient' }

/**
 * Runs `cli` with `args` in `cwd`. On Windows `az` is a batch file, which a
 * process started without a shell may not find under its bare name: it is
 * tried as `az.cmd` too. A command that cannot start is said missing only when
 * its CLI cannot start alone either (`--version`, from the session's folder):
 * a folder gone is no missing CLI.
 */
export async function exec($: $, cli: Cli, args: readonly string[], cwd?: string): Promise<Ran> {
  const names = cli === 'az' ? ['az', 'az.cmd'] : [cli]
  const init = { timeoutMs: TIMEOUT_MS, ...(cwd === undefined ? {} : { cwd }) }
  let r: Awaited<ReturnType<typeof attempt>> = 'unstarted'
  for (const name of names) {
    r = await attempt($, [name, ...args], init)
    if (r !== 'unstarted') break
  }
  if (r === 'timeout') return { failure: 'transient' }
  if (r === 'unstarted') {
    for (const name of names) {
      if ((await attempt($, [name, '--version'], { timeoutMs: 10_000 })) !== 'unstarted') return { failure: 'transient' }
    }
    // git missing says nothing of the forges: only a forge's CLI is an issue to tell.
    if (cli !== 'git') await noteIssue($, cli, ISSUES[cli].missing)
    return { failure: 'broken' }
  }
  if (r.exitCode === 0) {
    if (cli !== 'git') await noteIssue($, cli, null)
    return { stdout: r.stdout, stderr: r.stderr }
  }
  const said = `${r.stderr}\n${r.stdout}`
  if (cli === 'az' && NO_DEVOPS.test(said)) await noteIssue($, cli, AZ_DEVOPS)
  else if (SIGNED_OUT[cli]?.test(said) || (cli === 'gh' && r.exitCode === 4)) await noteIssue($, cli, ISSUES[cli].signedOut)
  else return { failure: 'transient' }
  return { failure: 'broken' }
}

/** What a command printed when it exited 0; null when it failed, an issue of its CLI recorded. */
export async function run($: $, cli: Cli, args: readonly string[], cwd?: string): Promise<Out> {
  const r = await exec($, cli, args, cwd)
  return 'failure' in r ? null : r
}
