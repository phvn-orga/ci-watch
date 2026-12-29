// The forges as their CLIs answer: where a remote points, and the runs, jobs
// and pull requests `gh` and `az` print as JSON, read into the mod's own
// shape. Pure: cli.ts and follow.ts run the commands.

import type { CiFollow, CiRun, Repo, RunState } from '../types'

const isObject = (v: unknown): v is Record<string, unknown> => typeof v === 'object' && v !== null
const text = (v: unknown): string | null => (typeof v === 'string' && v !== '' ? v : null)

/** JSON a CLI printed, or null when it printed something else. */
export function parsed(out: string): unknown {
  try {
    return JSON.parse(out)
  } catch {
    return null
  }
}

/** How the session is told a repository: `github.com/owner/name`, `dev.azure.com/org/project/name`. */
export function repoName(repo: Repo): string {
  return repo.forge === 'github' ? `github.com/${repo.owner}/${repo.name}` : `dev.azure.com/${repo.org}/${repo.project}/${repo.name}`
}

/** `owner/name` as `gh -R` takes it. */
export const ghRepo = (repo: Repo & { forge: 'github' }) => `${repo.owner}/${repo.name}`

/** The organization's URL, as `az --org` takes it. */
export const azOrg = (repo: { org: string }) => `https://dev.azure.com/${encodeURIComponent(repo.org)}`

function decode(segment: string): string {
  try {
    return decodeURIComponent(segment)
  } catch {
    return segment
  }
}

/**
 * The repository a remote URL points to: GitHub's (`https://github.com/o/r`,
 * `git@github.com:o/r.git`) or Azure DevOps's (`https://[user@]dev.azure.com/
 * org/project/_git/repo`, `git@ssh.dev.azure.com:v3/org/project/repo` and the
 * older `visualstudio.com` forms); null for any other host. An SSH alias is
 * one: `sshRemote` reads it, for its host to be resolved.
 */
export function repoOfRemote(remote: string): Repo | null {
  const url = remote.trim()
  const github = /^(?:https?:\/\/(?:[^@/]+@)?|ssh:\/\/[^@/]+@|[^@/]+@)(?:ssh\.)?github\.com[:/]([\w.-]+)\/([\w.-]+?)(?:\.git)?\/?$/i.exec(url)
  if (github !== null) return { forge: 'github', owner: github[1] as string, name: github[2] as string }
  const ssh = /^(?:ssh:\/\/)?[^@/]+@(?:ssh\.dev\.azure\.com|vs-ssh\.visualstudio\.com)[:/]v3\/([^/]+)\/([^/]+)\/([^/]+?)\/?$/i.exec(url)
  if (ssh !== null) return { forge: 'azure', org: decode(ssh[1] as string), project: decode(ssh[2] as string), name: decode(ssh[3] as string) }
  const https = /^https?:\/\/(?:[^@/]+@)?([^/]+)\/(.*?)\/?$/.exec(url)
  if (https === null) return null
  const host = (https[1] as string).toLowerCase()
  let segments = (https[2] as string).split('/')
  let org: string
  if (host === 'dev.azure.com') {
    org = segments[0] ?? ''
    segments = segments.slice(1)
  } else if (host.endsWith('.visualstudio.com')) {
    org = host.slice(0, -'.visualstudio.com'.length)
    if (segments[0]?.toLowerCase() === 'defaultcollection') segments = segments.slice(1)
  } else {
    return null
  }
  const [a, b, c] = segments
  // `project/_git/repo`, or `_git/repo` for a repository named after its project.
  if (segments.length === 3 && b === '_git') return { forge: 'azure', org: decode(org), project: decode(a as string), name: decode(c as string) }
  if (segments.length === 2 && a === '_git') return { forge: 'azure', org: decode(org), project: decode(b as string), name: decode(b as string) }
  return null
}

/**
 * An SSH remote, `[user@]host:path` or `ssh://[user@]host[:port]/path`: its
 * destination as `ssh` takes it, and its path there. Null for any other URL
 * and for a local path, `C:/x` included.
 */
export function sshRemote(remote: string): { destination: string; path: string } | null {
  const url = remote.trim()
  const m = /^ssh:\/\/([^/:]+)(?::\d+)?\/(.+)$/i.exec(url) ?? /^(?![A-Za-z]:)((?:[^@/:]+@)?[^@/:]+):(?!\/\/)\/?(.+)$/.exec(url)
  return m === null ? null : { destination: m[1] as string, path: m[2] as string }
}

/** A remote URL as it may be shown: without the credentials it may hold. */
export const shownRemote = (remote: string) => remote.trim().replace(/^(\w+:\/\/)[^/]*@/, '$1')

/** A GitHub repository as `gh -R` or a page names it: `owner/name`, `github.com/owner/name`, its URL. */
export function githubRepo(value: string): (Repo & { forge: 'github' }) | null {
  const m = /^(?:https?:\/\/)?(?:(?:www\.)?github\.com\/)?([\w.-]+)\/([\w.-]+?)(?:\.git)?(?:\/.*)?$/i.exec(value.trim())
  return m === null ? null : { forge: 'github', owner: m[1] as string, name: m[2] as string }
}

/** A GitHub page of `kind` printed in `out` (`https://github.com/o/r/pull/12`): its repository and number. */
export function printedPage(out: string, kind: 'pull' | 'actions/runs'): { repo: Repo & { forge: 'github' }; id: string } | null {
  const m = new RegExp(`https://github\\.com/([\\w.-]+)/([\\w.-]+)/${kind}/(\\d+)`).exec(out)
  if (m === null) return null
  return { repo: { forge: 'github', owner: m[1] as string, name: m[2] as string }, id: m[3] as string }
}

/** The PR `gh` says it acted on (`Merged pull request o/r#12`, `Pull request o/r#12 is marked as ready`). */
export function printedPr(out: string): { repo: (Repo & { forge: 'github' }) | null; number: number } | null {
  const page = printedPage(out, 'pull')
  if (page !== null) return { repo: page.repo, number: Number(page.id) }
  const said = /pull request (?:([\w.-]+)\/([\w.-]+))?#(\d+)/i.exec(out)
  if (said === null) return null
  const repo = said[1] === undefined ? null : ({ forge: 'github', owner: said[1], name: said[2] as string } as const)
  return { repo, number: Number(said[3]) }
}

const shortBranch = (ref: unknown): string | null => text(ref)?.replace(/^refs\/heads\//, '') ?? null

// ---------------------------------------------------------------------------
// GitHub

/** The fields `gh run list` and `gh run view` are asked for. */
export const GH_RUN_FIELDS = 'databaseId,attempt,name,workflowName,event,status,conclusion,url,updatedAt'

/** A workflow run's state: its `status` while it is not over, then its `conclusion`. */
export function ghState(status: unknown, conclusion: unknown): RunState {
  if (status !== 'completed') return status === 'in_progress' ? 'running' : 'queued'
  switch (conclusion) {
    case 'success':
      return 'pass'
    case 'cancelled':
    case 'stale':
      return 'cancelled'
    case 'skipped':
    case 'neutral':
      return 'skipped'
    // failure, timed_out, startup_failure, and action_required, which waits on a person.
    default:
      return 'fail'
  }
}

/** One run of `gh run list` or `gh run view` in the mod's shape. */
export function ghRun(r: unknown): CiRun | null {
  if (!isObject(r) || (typeof r.databaseId !== 'number' && typeof r.databaseId !== 'string')) return null
  const state = ghState(r.status, r.conclusion)
  const isOver = state !== 'queued' && state !== 'running'
  return {
    id: String(r.databaseId),
    attempt: typeof r.attempt === 'number' ? r.attempt : 1,
    name: text(r.workflowName) ?? text(r.name) ?? '',
    trigger: text(r.event) ?? '',
    state,
    url: text(r.url),
    endedAt: isOver ? text(r.updatedAt) : null,
  }
}

/**
 * The runs `gh run list --commit` printed, or null when it printed no list. A
 * scheduled run is left out: it runs on the commit, the session started nothing.
 */
export function ghRuns(out: string): CiRun[] | null {
  const list = parsed(out)
  if (!Array.isArray(list)) return null
  return list.filter(r => !(isObject(r) && r.event === 'schedule')).flatMap(r => ghRun(r) ?? [])
}

/** When each run last started, by id, from `gh run list --json databaseId,startedAt`: a rerun keeps the id and starts anew. */
export function ghStarts(out: string): Map<string, string> {
  const list = parsed(out)
  return new Map((Array.isArray(list) ? list : []).filter(isObject).map(r => [String(r.databaseId), String(r.startedAt)]))
}

/** The jobs that failed or were cancelled, from `gh run view --json jobs`. */
export function ghFailedJobs(out: string): { name: string; url: string | null }[] {
  const view = parsed(out)
  const jobs = isObject(view) && Array.isArray(view.jobs) ? view.jobs : []
  return jobs
    .filter(j => isObject(j) && j.status === 'completed' && ['failure', 'timed_out', 'cancelled', 'startup_failure'].includes(String(j.conclusion)))
    .map(j => ({ name: String((j as Record<string, unknown>).name ?? ''), url: text((j as Record<string, unknown>).url) }))
}

/** The commit `gh pr view` or `gh run view` names: the head of a PR, its merge commit once merged, a run's. */
export type GhCommit = { sha: string; branch: string | null; pr: number | null; url: string | null; isMerged: boolean; mergeSha: string | null; base: string | null }

/** `gh pr view --json number,url,headRefOid,headRefName,baseRefName,state,mergeCommit`. */
export function ghPr(out: string): GhCommit | null {
  const pr = parsed(out)
  if (!isObject(pr) || text(pr.headRefOid) === null) return null
  return {
    sha: pr.headRefOid as string,
    branch: text(pr.headRefName),
    pr: typeof pr.number === 'number' ? pr.number : null,
    url: text(pr.url),
    isMerged: pr.state === 'MERGED',
    mergeSha: isObject(pr.mergeCommit) ? text(pr.mergeCommit.oid) : null,
    base: text(pr.baseRefName),
  }
}

/** The run `gh run view --json databaseId,headSha,headBranch,url` printed, as the run to follow. */
export function ghRunTarget(out: string): Target | null {
  const r = parsed(out)
  if (!isObject(r) || text(r.headSha) === null || r.databaseId === undefined) return null
  const repo = githubRepo(text(r.url) ?? '')
  if (repo === null) return null
  return { repo, sha: r.headSha as string, branch: text(r.headBranch), pr: null, run: String(r.databaseId) }
}

// ---------------------------------------------------------------------------
// Azure DevOps

/** How far apart the forge's clock and this machine's may be, in ms. */
export const SKEW_MS = 60_000

/** A build's state: its `status` while it is not over, then its `result`. */
export function azState(status: unknown, result: unknown): RunState {
  if (status !== 'completed') return status === 'inProgress' || status === 'cancelling' ? 'running' : 'queued'
  switch (result) {
    case 'succeeded':
    case 'partiallySucceeded':
      return 'pass'
    case 'failed':
      return 'fail'
    case 'canceled':
      return 'cancelled'
    default:
      return 'skipped'
  }
}

/** One build of `az pipelines runs list|show` in the mod's shape. */
export function azRun(b: unknown): CiRun | null {
  if (!isObject(b) || typeof b.id !== 'number') return null
  const state = azState(b.status, b.result)
  // Its page, from its API address: `az` prints no field whose name starts with `_`, so no `_links`.
  const api = /^(.+)\/_apis\/build\/builds\/\d+$/i.exec(text(b.url) ?? '')
  return {
    id: String(b.id),
    // A rerun of failed jobs keeps the build: its finish time tells it apart.
    attempt: 1,
    name: isObject(b.definition) ? (text(b.definition.name) ?? '') : '',
    trigger: text(b.reason) ?? '',
    state,
    url: api === null ? null : `${api[1]}/_build/results?buildId=${b.id}`,
    endedAt: state === 'queued' || state === 'running' ? null : text(b.finishTime),
  }
}

/**
 * The builds of `az pipelines runs list` that belong to a followed commit, or
 * null when it printed no list. A build ran the commit (`sourceVersion`), or
 * a pull request's merge of it: Azure DevOps builds a PR on
 * `refs/pull/<id>/merge`, a commit of its own, and says in the build's
 * parameters which commit it was queued for. One that does not say it, such as
 * a run started by hand on that merge, counts for the followed PR when queued
 * since the following started. A scheduled build is left out.
 */
export function azRuns(out: string, f: CiFollow): CiRun[] | null {
  const list = parsed(out)
  if (!Array.isArray(list)) return null
  return list.filter(b => azBelongs(b, f)).flatMap(b => azRun(b) ?? [])
}

function azBelongs(b: unknown, f: CiFollow): boolean {
  if (!isObject(b) || b.reason === 'schedule' || f.repo.forge !== 'azure') return false
  if (f.run !== null) return String(b.id) === f.run
  const repo = isObject(b.repository) ? text(b.repository.name) : null
  if (repo !== null && repo.toLowerCase() !== f.repo.name.toLowerCase()) return false
  if (b.sourceVersion === f.sha) return true
  const parameters = parsed(text(b.parameters) ?? '')
  const head = isObject(parameters) ? text(parameters['system.pullRequest.sourceCommitId']) : null
  if (head !== null) return head === f.sha
  const queued = Date.parse(text(b.queueTime) ?? '')
  return f.pr !== null && b.sourceBranch === `refs/pull/${f.pr}/merge` && queued >= f.since - SKEW_MS
}

/** The jobs that failed or were cancelled, from a build's timeline (`az devops invoke --resource timeline`). */
export function azFailedJobs(out: string, buildUrl: string | null): { name: string; url: string | null }[] {
  const timeline = parsed(out)
  const records = isObject(timeline) && Array.isArray(timeline.records) ? timeline.records : []
  return records
    .filter(r => isObject(r) && r.type === 'Job' && (r.result === 'failed' || r.result === 'canceled'))
    .map(r => {
      const job = r as Record<string, unknown>
      return { name: String(job.name ?? ''), url: buildUrl === null ? null : `${buildUrl}&view=logs&j=${String(job.id)}` }
    })
}

/** The organization an Azure DevOps API URL names (`https://dev.azure.com/org/...`, `https://org.visualstudio.com/...`). */
function azOrgOf(url: unknown): string | null {
  const m = /^https?:\/\/(?:[^@/]+@)?([^/]+)\/([^/?#]*)/.exec(text(url) ?? '')
  if (m === null) return null
  const host = (m[1] as string).toLowerCase()
  if (host === 'dev.azure.com') return m[2] === '' ? null : decode(m[2] as string)
  return host.endsWith('.visualstudio.com') ? host.slice(0, -'.visualstudio.com'.length) : null
}

/** What a follow needs of a commit: where it is, and what names it. */
export type Target = { repo: Repo; sha: string; branch: string | null; pr: number | null; run: string | null }

/** The build `az pipelines run` or `az pipelines runs show` printed, as the run to follow. */
export function azBuildTarget(out: string): Target | null {
  const b = parsed(out)
  if (!isObject(b) || typeof b.id !== 'number' || text(b.sourceVersion) === null) return null
  const org = azOrgOf(b.url)
  const project = isObject(b.project) ? text(b.project.name) : null
  const name = isObject(b.repository) ? text(b.repository.name) : null
  if (org === null || project === null || name === null) return null
  return { repo: { forge: 'azure', org, project, name }, sha: b.sourceVersion as string, branch: shortBranch(b.sourceBranch), pr: null, run: String(b.id) }
}

/** A pull request `az repos pr create|update|show` printed: its head, and the commit it merged once completed. */
export type AzPr = { repo: Repo & { forge: 'azure' }; id: number; head: string | null; branch: string | null; isCompleted: boolean; mergeSha: string | null; target: string | null }

export function azPr(out: string): AzPr | null {
  return azPrOf(parsed(out))
}

/** The first pull request `az repos pr list` printed: the active one of a branch. */
export function azFirstPr(out: string): AzPr | null {
  const list = parsed(out)
  return Array.isArray(list) ? azPrOf(list[0]) : null
}

/** The commit `az repos ref list --filter heads/<branch>` printed for `branch`. */
export function azBranchSha(out: string, branch: string): string | null {
  const list = parsed(out)
  const ref = Array.isArray(list) ? list.find(r => isObject(r) && r.name === `refs/heads/${branch}`) : undefined
  return isObject(ref) ? text(ref.objectId) : null
}

function azPrOf(pr: unknown): AzPr | null {
  if (!isObject(pr) || typeof pr.pullRequestId !== 'number' || !isObject(pr.repository)) return null
  const org = azOrgOf(pr.url) ?? azOrgOf(pr.repository.url)
  const project = isObject(pr.repository.project) ? text(pr.repository.project.name) : null
  const name = text(pr.repository.name)
  if (org === null || project === null || name === null) return null
  return {
    repo: { forge: 'azure', org, project, name },
    id: pr.pullRequestId,
    head: isObject(pr.lastMergeSourceCommit) ? text(pr.lastMergeSourceCommit.commitId) : null,
    branch: shortBranch(pr.sourceRefName),
    isCompleted: pr.status === 'completed',
    mergeSha: isObject(pr.lastMergeCommit) ? text(pr.lastMergeCommit.commitId) : null,
    target: shortBranch(pr.targetRefName),
  }
}
