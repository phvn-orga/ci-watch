// The followed commits and their runs: which run just ended and is to be
// told, when a commit stops being followed, and the texts the session and the
// person read. Pure.

import type { CiFollow, CiRun, CiWatch, EndedRun } from '../types'
import { repoName, SKEW_MS } from './forge'
import type { Target } from './forge'

export const EMPTY_WATCH: CiWatch = { isTold: false, mustTell: false, conversation: null, head: null, issues: [] }

/** How long a commit is followed while no run of it shows up. */
export const APPEAR_MS = 5 * 60_000
/** How long a commit whose runs all ended is still followed, for a run another one starts. */
export const SETTLE_MS = 60_000
/**
 * How long a commit is followed at most while nothing of its runs changes: a
 * job may take 6 h on GitHub's own runners, and a run chains several.
 */
export const MAX_MS = 24 * 3600_000
/** The first wait between two checks, and the longest one it grows to. */
export const FIRST_MS = 10_000
export const LONGEST_MS = 120_000
/** The runs told kept, for the command and so that one is told once. */
const LATEST_KEPT = 50

const TOLD = new Set(['pass', 'fail', 'cancelled'])

export const isFinal = (r: { state: string }) => r.state !== 'queued' && r.state !== 'running'

/** A repository as compared: GitHub and Azure DevOps names are the same whatever their case. */
const repoKey = (repo: string) => repo.toLowerCase()

/** One run of one repository, ended at one time: Azure DevOps reruns a build under its id. */
export const runKey = (repo: string, r: { id: string; attempt: number; endedAt: string | null }) => `${repoKey(repo)} ${r.id}#${r.attempt}@${r.endedAt ?? ''}`

/** The runs told, by key. */
export const toldKeys = (latest: readonly EndedRun[]) => new Set(latest.map(e => runKey(e.repo, e)))

/** One follow: a commit of a repository, or one run of it. */
export const followKey = (f: { repo: CiFollow['repo']; sha: string; run: string | null }) => `${repoKey(repoName(f.repo))} ${f.sha.toLowerCase()} ${f.run ?? ''}`

/**
 * A follow's runs as the forge gives them now, and those of them that just
 * ended and are to be told. A run is told when it ends after the following
 * started (a run that ended before is the commit's history, not the session's
 * doing), once. `isQuiet`: the runs are only recorded, as when the person asks
 * to follow a commit and is answered what its runs stand at.
 */
export function noticeRuns(
  f: CiFollow,
  runs: readonly CiRun[],
  now: number,
  told: ReadonlySet<string>,
  isQuiet = false,
): { follow: CiFollow; ends: CiRun[] } {
  const repo = repoName(f.repo)
  const ends: CiRun[] = []
  let isChanged = false
  for (const run of runs) {
    const prev = f.runs.find(r => r.id === run.id)
    const isNew = prev === undefined || prev.attempt !== run.attempt
    if (isNew || prev.state !== run.state) isChanged = true
    if (!isFinal(run) || (!isNew && isFinal(prev))) continue
    const ended = Date.parse(run.endedAt ?? '')
    // Without a date, only a run seen under way is known to have ended since.
    const isSince = Number.isNaN(ended) ? !isNew : ended >= f.since - SKEW_MS
    if (!isQuiet && isSince && TOLD.has(run.state) && !told.has(runKey(repo, run))) ends.push(run)
  }
  // A run the forge no longer lists stays as it was.
  const kept = f.runs.filter(r => !runs.some(x => x.id === r.id))
  return { follow: { ...f, runs: [...kept, ...runs], changedAt: isChanged ? now : f.changedAt }, ends }
}

/** Whether a follow is over: its runs all ended a while ago, none showed up in time, or nothing changed for too long. */
export function isOver(f: CiFollow, now: number): boolean {
  const still = now - f.changedAt
  if (still >= MAX_MS) return true
  if (f.runs.length === 0) return still >= APPEAR_MS
  return f.runs.every(isFinal) && still >= SETTLE_MS
}

/** Where `t` is followed already: its commit as a whole, the same run of it, or a run of the commit `t` names whole; -1 when not. */
export function followOf(follows: readonly CiFollow[], t: Target): number {
  const sameCommit = (f: CiFollow) => repoKey(repoName(f.repo)) === repoKey(repoName(t.repo)) && f.sha.toLowerCase() === t.sha.toLowerCase()
  return follows.findIndex(f => sameCommit(f) && (f.run === null || f.run === t.run || t.run === null))
}

/**
 * The follows with `t` added, last. A commit already followed is followed
 * once: a run of it adds nothing, and following the whole commit widens a
 * run's following. What it learns of the branch or the PR is kept, and the time
 * it may last starts over: what triggered it again may start runs again.
 */
export function addFollow(follows: readonly CiFollow[], t: Target, by: string, now: number): CiFollow[] {
  const at = followOf(follows, t)
  if (at === -1) return [...follows, { ...t, by, since: now, changedAt: now, runs: [] }]
  const f = follows[at] as CiFollow
  const merged: CiFollow = { ...f, run: t.run === null ? null : f.run, branch: f.branch ?? t.branch, pr: f.pr ?? t.pr, changedAt: now }
  return follows.map((x, i) => (i === at ? merged : x))
}

/** What `follow_ci` names to stop: any field left out matches every follow. */
export type Stop = { repo?: string; branch?: string; pr?: number; commit?: string; run?: string }

/** Whether a follow is one `stop` names; an empty `stop` names them all. */
export function isStopped(f: CiFollow, stop: Stop): boolean {
  if (stop.repo !== undefined && repoKey(repoName(f.repo)) !== repoKey(stop.repo)) return false
  if (stop.branch !== undefined && f.branch !== stop.branch) return false
  if (stop.pr !== undefined && f.pr !== stop.pr) return false
  if (stop.commit !== undefined && !f.sha.startsWith(stop.commit.toLowerCase())) return false
  if (stop.run !== undefined && !f.runs.some(r => r.id === stop.run) && f.run !== stop.run) return false
  return true
}

/** A run that ended, as the session is told it. */
export function ended(f: CiFollow, run: CiRun, failedJobs?: { name: string; url: string | null }[]): EndedRun {
  return {
    repo: repoName(f.repo),
    branch: f.branch,
    ...(f.pr === null ? {} : { pr: f.pr }),
    sha: f.sha,
    id: run.id,
    attempt: run.attempt,
    pipeline: run.name,
    trigger: run.trigger,
    state: run.state as EndedRun['state'],
    url: run.url,
    endedAt: run.endedAt,
    ...(run.state === 'pass' ? {} : { failed_jobs: failedJobs ?? [] }),
  }
}

/** The runs told kept: the latest, newest last. */
export const keepLatest = (latest: readonly EndedRun[], added: readonly EndedRun[]) => [...latest, ...added].slice(-LATEST_KEPT)

const VERB: Record<string, string> = { pass: 'passed', fail: 'failed', cancelled: 'cancelled' }

/** The prompt for the runs that ended: one line saying how, then their data as JSON. */
export function endsMessage(ends: readonly EndedRun[]): string {
  const [only] = ends
  if (ends.length === 1 && only) return `CI pipeline ${VERB[only.state] ?? only.state}.\n\n\`\`\`json\n${JSON.stringify(only, null, 2)}\n\`\`\``
  const counts = Object.entries(VERB)
    .map(([state, verb]) => [ends.filter(e => e.state === state).length, verb] as const)
    .filter(([n]) => n > 0)
    .map(([n, verb]) => `${n} ${verb}`)
  return `${ends.length} CI pipelines ended: ${counts.join(', ')}.\n\n\`\`\`json\n${JSON.stringify(ends, null, 2)}\n\`\`\``
}

/** What the session is told once, and again after a compaction. */
export const INSTRUCTION =
  'The ci-watch plugin follows the CI runs this session triggers (a push, a pull request created, made ready or merged, a workflow or pipeline run, a rerun, on GitHub or Azure DevOps): each run that ends, passed, failed or cancelled, arrives as a prompt with its data. Do not watch the CI yourself (no Monitor, no sleep or polling loop, no `gh run watch`, no repeated status checks): after a push, go on with the work or end the turn. To follow anything else, use the follow_ci tool.'

const STATE_WORD: Record<string, string> = { queued: 'queued', running: 'running', pass: 'passed', fail: 'failed', cancelled: 'cancelled', skipped: 'skipped' }

const ago = (ms: number) => (ms < 90_000 ? `${Math.max(0, Math.round(ms / 1000))} s ago` : ms < 5_400_000 ? `${Math.round(ms / 60_000)} min ago` : `${Math.round(ms / 3_600_000)} h ago`)

/** One follow on one line, then a line per run. */
export function describeFollow(f: CiFollow, now: number): string[] {
  const what = [repoName(f.repo), f.branch, f.pr === null ? null : `PR ${f.pr}`, f.sha.slice(0, 8), f.run === null ? null : `run ${f.run}`]
  const head = `${what.filter(Boolean).join(' ')} (${f.by}, ${ago(now - f.since)})`
  if (f.runs.length === 0) return [head, '  no run yet']
  return [head, ...f.runs.map(r => `  ${STATE_WORD[r.state] ?? r.state}: ${r.name || r.id}${r.trigger ? ` (${r.trigger})` : ''}${r.url ? ` ${r.url}` : ''}`)]
}

/** What `/ci-watch` prints: what is followed, the latest runs told, and what keeps a CLI from working. */
export function describeWatch(follows: readonly CiFollow[], latest: readonly EndedRun[], issues: readonly string[], now: number): string {
  const lines: string[] = []
  if (follows.length === 0) lines.push('Nothing is followed: the runs this session triggers will be, as it triggers them.')
  else lines.push(`Following ${follows.length === 1 ? 'one commit' : `${follows.length} commits`}:`, ...follows.flatMap(f => describeFollow(f, now)))
  if (latest.length > 0) {
    lines.push('', 'Latest runs told:')
    for (const e of latest.slice(-10).reverse()) lines.push(`  ${VERB[e.state] ?? e.state}: ${e.pipeline || e.id} on ${e.repo} ${e.branch ?? e.sha.slice(0, 8)}${e.url ? ` ${e.url}` : ''}`)
  }
  if (issues.length > 0) lines.push('', ...issues)
  return lines.join('\n')
}
