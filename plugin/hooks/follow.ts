// Following: the commits the session's commands sent to CI and those it asks
// to follow, checked with `gh` and `az` while a run of them is under way, and
// each run that ends told to this session alone, in a prompt. The session is
// told once that it need not watch the CI itself, once a check works, and
// again after a compaction.
//
// Checks and follows go through `serial`: two at once would each see a run
// end, and tell it twice. Nothing in it waits on the session: the prompt that
// tells a run waits for the session to be idle, so it is sent once the check
// is done, and a tool call of the running turn never waits on it. What a check
// writes is merged into what stands then: a follow stopped, or a conversation
// forgotten, while it read the forges stays so.

import type { EngineInterface } from 'claude-code'

import type { CiFollow, CiRun, EndedRun, Repo } from '../types'
import { exec, run } from './cli'
import type { Ran } from './cli'
import {
  azBranchSha,
  azBuildTarget,
  azFailedJobs,
  azFirstPr,
  azOrg,
  azPr,
  azRun,
  azRuns,
  GH_RUN_FIELDS,
  ghFailedJobs,
  ghPr,
  ghRepo,
  ghRuns,
  ghRunTarget,
  githubRepo,
  parsed,
  printedPage,
  printedPr,
  repoName,
  repoOfRemote,
} from './forge'
import type { Target } from './forge'
import {
  addFollow,
  describeFollow,
  EMPTY_WATCH,
  ended,
  endsMessage,
  FIRST_MS,
  followKey,
  followOf,
  INSTRUCTION,
  isFinal,
  isOver,
  isStopped,
  keepLatest,
  LONGEST_MS,
  noticeRuns,
  toldKeys,
} from './runs'
import type { Stop } from './runs'
import { resolveDir } from './shell'
import { readFollows, readLatest, readWatch, updateFollows, updateLatest, updateWatch } from './state'
import { commandOf, parseRefs, pushed, triggersOf } from './triggers'
import type { Refs, Trigger } from './triggers'

type $ = EngineInterface

let queue: Promise<unknown> = Promise.resolve()

/** Runs `job` once the jobs before it are done. */
function serial<T>(job: () => Promise<T>): Promise<T> {
  const done = queue.then(job)
  queue = done.catch(() => undefined)
  return done
}

// The next check, and how long the last wait was: it doubles while nothing changes.
let timer: { cancel: () => void } | null = null
let wait = FIRST_MS

function schedule($: $, ms: number) {
  timer?.cancel()
  timer = $.clock.after(ms, () => {
    timer = null
    void serial(() => check($)).then(
      told => (told === null ? undefined : submit($, told)),
      // A check that failed is tried again later: what is followed is not dropped for it.
      () => schedule($, LONGEST_MS),
    )
  })
}

/** Wakes the session with the runs that ended, unless the conversation changed since the check began. */
async function submit($: $, told: { text: string; conversation: string }) {
  if ((await $.session.id()) !== told.conversation) return
  await $.prompt.submit({ text: told.text }).catch(() => undefined)
}

/** Stops checking: nothing is followed any more, or the conversation changed. */
export function stopChecking() {
  timer?.cancel()
  timer = null
  wait = FIRST_MS
}

/** Follows nothing any more: `conversation` was bound, the runs followed were the other one's to hear. */
export async function forget($: $, conversation: string) {
  stopChecking()
  await updateFollows($, () => [])
  await updateLatest($, () => [])
  await updateWatch($, w => ({ ...EMPTY_WATCH, issues: w.issues, conversation }))
}

/** The main conversation's oldest row one read gives: an anchor a compaction takes away. */
export async function headOf($: $): Promise<string | null> {
  const rows = await $.session.messages({ last: 4096 })
  return Array.isArray(rows) ? (rows[0]?.uuid ?? null) : null
}

/** Whether the row `head` is gone: the engine refuses to read on from a row a compaction or a rewind took away. */
export async function isGone($: $, head: string): Promise<boolean> {
  return !Array.isArray(await $.session.messages({ after: head }))
}

/** Checks soon, as after a follow or a reload. */
export function checkSoon($: $) {
  wait = FIRST_MS
  schedule($, FIRST_MS)
}

/** A row the session reads and the person does not see. */
export function tell($: $, text: string) {
  return $.session.append({ message: { type: 'user', content: [{ type: 'text', text }] } })
}

// ---------------------------------------------------------------------------
// Reading the runs

/** The runs of each follow, null where they could not be read, `broken` where the forge's CLI cannot work. */
async function fetchAll($: $, list: readonly CiFollow[]): Promise<(CiRun[] | null | 'broken')[]> {
  const found: (CiRun[] | null | 'broken')[] = []
  // Azure DevOps lists a project's builds at once: one listing per project.
  const listings = new Map<string, Ran>()
  for (const f of list) {
    let runs: CiRun[] | null = null
    let out: Ran
    if (f.repo.forge === 'github') {
      out = await exec($, 'gh', ['run', 'list', '-R', ghRepo(f.repo), '--commit', f.sha, '--json', GH_RUN_FIELDS, '--limit', '50'])
      runs = 'failure' in out ? null : ghRuns(out.stdout)
      if (runs !== null && f.run !== null) runs = runs.filter(r => r.id === f.run)
    } else {
      const repo = f.repo
      const project = ['--org', azOrg(repo), '--project', repo.project]
      const key = `${repo.org}/${repo.project}`.toLowerCase()
      out = listings.get(key) ?? (await exec($, 'az', ['pipelines', 'runs', 'list', ...project, '--top', '50', '--query-order', 'QueueTimeDesc', '-o', 'json']))
      listings.set(key, out)
      runs = 'failure' in out ? null : azRuns(out.stdout, f)
      // A build under way that left the listing, or the one run followed, is read by its id.
      const missing = runs === null ? [] : [...f.runs.filter(r => !isFinal(r)).map(r => r.id), ...(f.run === null ? [] : [f.run])].filter(id => !runs?.some(r => r.id === id))
      for (const id of new Set(missing)) {
        const shown = await run($, 'az', ['pipelines', 'runs', 'show', '--id', id, ...project, '-o', 'json'])
        const one = shown === null ? null : azRun(parsed(shown.stdout))
        if (one !== null) runs?.push(one)
      }
    }
    found.push('failure' in out && out.failure === 'broken' ? 'broken' : runs)
  }
  return found
}

/** The jobs that failed in a run that failed or was cancelled. */
async function failedJobs($: $, f: CiFollow, r: CiRun) {
  if (f.repo.forge === 'github') {
    const out = await run($, 'gh', ['run', 'view', r.id, '-R', ghRepo(f.repo), '--json', 'jobs'])
    return out === null ? [] : ghFailedJobs(out.stdout)
  }
  const route = ['--route-parameters', `project=${f.repo.project}`, `buildId=${r.id}`]
  const out = await run($, 'az', ['devops', 'invoke', '--area', 'build', '--resource', 'timeline', ...route, '--org', azOrg(f.repo), '-o', 'json'])
  return out === null ? [] : azFailedJobs(out.stdout, r.url)
}

/**
 * One check: reads the runs of every follow, records the runs that ended,
 * and lets go of the follows that are over. Runs inside `serial`; answers the
 * prompt to send once out of it, with the conversation it is for.
 */
async function check($: $): Promise<{ text: string; conversation: string } | null> {
  const conversation = await $.session.id()
  const list = await readFollows($)
  if (list.length === 0) {
    stopChecking()
    return null
  }
  const fetched = await fetchAll($, list)
  const now = await $.clock.now()
  const told = toldKeys(await readLatest($))
  // Each follow read, by key: its new value, or null when it is over.
  const done = new Map<string, CiFollow | null>()
  const ends: { key: string; run: EndedRun }[] = []
  let isChanged = false
  let isWorking = false
  for (const [i, f] of list.entries()) {
    const runs = fetched[i]
    const key = followKey(f)
    if (runs === 'broken') done.set(key, null)
    else if (runs === null || runs === undefined) done.set(key, isOver(f, now) ? null : f)
    else {
      isWorking = true
      const r = noticeRuns(f, runs, now, told)
      if (r.follow.changedAt === now) isChanged = true
      for (const one of r.ends) ends.push({ key, run: ended(r.follow, one, one.state === 'pass' ? undefined : await failedJobs($, r.follow, one)) })
      done.set(key, isOver(r.follow, now) ? null : r.follow)
    }
  }
  let present = new Set<string>()
  let left = 0
  await updateFollows($, current => {
    present = new Set(current.map(followKey))
    const next = current.flatMap(f => {
      const d = done.get(followKey(f))
      return d === undefined ? [f] : d === null ? [] : [d]
    })
    left = next.length
    return next
  })
  // A follow stopped or forgotten meanwhile tells nothing.
  const toTell = ends.filter(e => present.has(e.key)).map(e => e.run)
  if (toTell.length > 0) await updateLatest($, l => keepLatest(l, toTell))
  if (isWorking && present.size > 0 && !(await readWatch($)).isTold) await tellInstruction($)
  if (left === 0) stopChecking()
  else {
    wait = isChanged ? FIRST_MS : Math.min(wait * 2, LONGEST_MS)
    schedule($, wait)
  }
  return toTell.length === 0 ? null : { text: endsMessage(toTell), conversation }
}

/** Tells the session the mod follows its CI, unless the engine refuses the row: the next check tries again. */
async function tellInstruction($: $) {
  const r = await tell($, INSTRUCTION).catch(() => ({ deny: 'failed' }))
  if (r.deny !== undefined) return
  const head = await headOf($).catch(() => null)
  const conversation = await $.session.id()
  await updateWatch($, w => ({ ...w, isTold: true, mustTell: false, head, conversation }))
}

/** Follows each target, and checks soon. */
async function followAll($: $, targets: readonly Target[], by: string) {
  if (targets.length === 0) return
  const now = await $.clock.now()
  await updateFollows($, list => targets.reduce((acc, t) => addFollow(acc, t, by, now), list))
  checkSoon($)
}

// ---------------------------------------------------------------------------
// The commands that trigger runs

/** The repository a local folder pushes to: its branch's push remote, `origin` otherwise. */
async function remoteRepo($: $, dir: string, remote?: string): Promise<Repo | null> {
  let name = remote
  if (name === undefined) {
    const push = await run($, 'git', ['rev-parse', '--abbrev-ref', '@{push}'], dir)
    name = push?.stdout.trim().split('/')[0] || 'origin'
  }
  const url = await run($, 'git', ['remote', 'get-url', '--push', name], dir)
  return url === null ? null : repoOfRemote(url.stdout)
}

/** The active pull request of an Azure DevOps branch: its builds run on the PR's merge, not on the branch. */
async function azActivePr($: $, repo: Repo & { forge: 'azure' }, branch: string): Promise<number | null> {
  const where = ['--org', azOrg(repo), '--project', repo.project, '--repository', repo.name]
  const out = await run($, 'az', ['repos', 'pr', 'list', ...where, '--source-branch', branch, '--status', 'active', '-o', 'json'])
  return out === null ? null : (azFirstPr(out.stdout)?.id ?? null)
}

/** What a Bash call that triggers runs needs from before it ran: its triggers, and the branches a push may move. */
export type Pending = { triggers: Trigger[]; refs: Map<string, Refs> }

/** The branches each folder a push runs in has, before the push. */
async function readRefs($: $, dir: string): Promise<Refs | null> {
  const out = await run($, 'git', ['for-each-ref', '--format=%(HEAD) %(objectname) %(refname)', 'refs/heads/', 'refs/remotes/'], dir)
  return out === null ? null : parseRefs(out.stdout)
}

/** A command's triggers, read before it runs; null when it has none. Never throws. */
export async function beforeBash($: $, command: string, cwd: string): Promise<Pending | null> {
  try {
    const triggers = triggersOf(command, cwd)
    if (triggers.length === 0) return null
    const refs = new Map<string, Refs>()
    for (const t of triggers) {
      if (t.kind !== 'push' || t.dir === undefined || refs.has(t.dir)) continue
      const before = await readRefs($, t.dir)
      if (before !== null) refs.set(t.dir, before)
    }
    return { triggers, refs }
  } catch {
    return null
  }
}

/** What a trigger concerns, once the command succeeded: the commits to follow. */
async function targetsOf($: $, t: Trigger, pending: Pending, output: string): Promise<Target[]> {
  switch (t.kind) {
    case 'push': {
      const before = t.dir === undefined ? undefined : pending.refs.get(t.dir)
      const after = t.dir === undefined ? null : await readRefs($, t.dir)
      if (t.dir === undefined || before === undefined || after === null) return []
      const targets: Target[] = []
      for (const p of pushed(t, before, after)) {
        const repo = await remoteRepo($, t.dir, p.remote)
        if (repo === null) continue
        const pr = repo.forge === 'azure' ? await azActivePr($, repo, p.branch) : null
        targets.push({ repo, sha: p.sha, branch: p.branch, pr, run: null })
      }
      return targets
    }
    case 'gh-pr': {
      const said = printedPr(output)
      const subject = said === null ? t.subject?.replace(/^#/, '') : String(said.number)
      const repo = said?.repo ? ghRepo(said.repo) : t.repo
      const args = ['pr', 'view', ...(subject ? [subject] : []), ...(repo ? ['-R', repo] : [])]
      const out = await run($, 'gh', [...args, '--json', 'number,url,headRefOid,headRefName,baseRefName,state,mergeCommit'], t.dir)
      const pr = out === null ? null : ghPr(out.stdout)
      const where = pr?.url ? githubRepo(pr.url) : null
      if (pr === null || where === null) return []
      if (t.verb !== 'merge') return [{ repo: where, sha: pr.sha, branch: pr.branch, pr: pr.pr, run: null }]
      // Not merged yet (auto-merge, a merge queue): nothing ran on the base.
      return pr.isMerged && pr.mergeSha ? [{ repo: where, sha: pr.mergeSha, branch: pr.base, pr: pr.pr, run: null }] : []
    }
    case 'gh-workflow': {
      // `gh` prints the run it created where GitHub says it.
      const page = printedPage(output, 'actions/runs')
      return page === null ? [] : ghRunOf($, page.id, ghRepo(page.repo), t.dir)
    }
    case 'gh-rerun':
      return ghRunOf($, t.run, t.repo, t.dir)
    case 'az-run': {
      const target = azBuildTarget(output)
      return target === null ? [] : [target]
    }
    case 'az-pr-create': {
      const pr = azPr(output)
      return pr?.head ? [{ repo: pr.repo, sha: pr.head, branch: pr.branch, pr: pr.id, run: null }] : []
    }
    case 'az-pr-complete': {
      let pr = azPr(output)
      // The completion may still be under way as `az` answers: read once more a little later.
      if (pr === null || !pr.isCompleted) {
        await $.clock.sleep(3000)
        const org = pr === null ? [] : ['--org', azOrg(pr.repo)]
        const out = await run($, 'az', ['repos', 'pr', 'show', '--id', t.id, ...org, '-o', 'json'], t.dir)
        pr = out === null ? null : azPr(out.stdout)
      }
      return pr?.isCompleted && pr.mergeSha ? [{ repo: pr.repo, sha: pr.mergeSha, branch: pr.target, pr: pr.id, run: null }] : []
    }
  }
}

async function ghRunOf($: $, id: string, repo: string | null, dir: string | undefined): Promise<Target[]> {
  const out = await run($, 'gh', ['run', 'view', id, ...(repo ? ['-R', repo] : []), '--json', 'databaseId,headSha,headBranch,url'], dir)
  const target = out === null ? null : ghRunTarget(out.stdout)
  return target === null ? [] : [target]
}

/**
 * After a Bash call that succeeded: follows what its triggers concern, found
 * out of `serial`, which they would hold up (a completion read again later).
 * Never throws.
 */
export function afterBash($: $, pending: Pending, output: string) {
  void (async () => {
    for (const t of pending.triggers) {
      const targets = await targetsOf($, t, pending, output).catch(() => [])
      await serial(() => followAll($, targets, commandOf(t)))
    }
  })().catch(() => undefined)
}

// ---------------------------------------------------------------------------
// The follow_ci tool

export type FollowInput = { repo?: string; branch?: string; pr?: number; commit?: string; run?: string; stop?: boolean }

/** The repository `repo` names, and its local folder when it is one; the session's folder when not given. */
async function repoOf($: $, given: string | undefined, cwd: string): Promise<{ repo: Repo; dir: string | null } | null> {
  const path = resolveDir(cwd, given ?? '.')
  if (path !== undefined && (await run($, 'git', ['rev-parse', '--show-toplevel'], path)) !== null) {
    const repo = await remoteRepo($, path)
    return repo === null ? null : { repo, dir: path }
  }
  const repo = given === undefined ? null : (repoOfRemote(given) ?? githubRepo(given))
  return repo === null ? null : { repo, dir: null }
}

/** The commit `input` names in `repo`; a text saying why when there is none. */
async function targetOf($: $, input: FollowInput, repo: Repo, dir: string | null): Promise<Target | string> {
  const gh = repo.forge === 'github' ? ['-R', ghRepo(repo)] : []
  const az = repo.forge === 'azure' ? ['--org', azOrg(repo), '--project', repo.project] : []
  if (input.run !== undefined) {
    const out = repo.forge === 'github' ? await run($, 'gh', ['run', 'view', input.run, ...gh, '--json', 'databaseId,headSha,headBranch,url']) : await run($, 'az', ['pipelines', 'runs', 'show', '--id', input.run, ...az, '-o', 'json'])
    const t = out === null ? null : repo.forge === 'github' ? ghRunTarget(out.stdout) : azBuildTarget(out.stdout)
    return t ?? `Run ${input.run} was not found.`
  }
  if (input.pr !== undefined) {
    if (repo.forge === 'github') {
      const out = await run($, 'gh', ['pr', 'view', String(input.pr), ...gh, '--json', 'number,url,headRefOid,headRefName,baseRefName,state,mergeCommit'])
      const pr = out === null ? null : ghPr(out.stdout)
      return pr === null ? `Pull request ${input.pr} was not found.` : { repo, sha: pr.sha, branch: pr.branch, pr: input.pr, run: null }
    }
    const out = await run($, 'az', ['repos', 'pr', 'show', '--id', String(input.pr), '--org', azOrg(repo), '-o', 'json'])
    const pr = out === null ? null : azPr(out.stdout)
    return pr?.head ? { repo, sha: pr.head, branch: pr.branch, pr: input.pr, run: null } : `Pull request ${input.pr} was not found.`
  }
  if (input.commit !== undefined) {
    const local = dir === null ? null : await run($, 'git', ['rev-parse', '--verify', `${input.commit}^{commit}`], dir)
    let sha = local?.stdout.trim() || null
    if (sha === null && repo.forge === 'github') sha = (await run($, 'gh', ['api', `repos/${ghRepo(repo)}/commits/${encodeURIComponent(input.commit)}`, '--jq', '.sha']))?.stdout.trim() || null
    if (sha === null && /^[0-9a-f]{40}$/i.test(input.commit)) sha = input.commit.toLowerCase()
    return sha === null ? `Commit ${input.commit} was not found.` : { repo, sha, branch: null, pr: null, run: null }
  }
  const branch = input.branch ?? (dir === null ? null : (await run($, 'git', ['symbolic-ref', '--short', 'HEAD'], dir))?.stdout.trim() || null)
  if (branch === null) return 'Name a branch, a pull request, a commit or a run to follow.'
  if (repo.forge === 'github') {
    const out = await run($, 'gh', ['api', `repos/${ghRepo(repo)}/commits/${encodeURIComponent(branch)}`, '--jq', '.sha'])
    const sha = out?.stdout.trim() || null
    return sha === null ? `Branch ${branch} was not found on GitHub.` : { repo, sha, branch, pr: null, run: null }
  }
  const out = await run($, 'az', ['repos', 'ref', 'list', ...az, '--repository', repo.name, '--filter', `heads/${branch}`, '-o', 'json'])
  const sha = out === null ? null : azBranchSha(out.stdout, branch)
  if (sha === null) return `Branch ${branch} was not found on Azure DevOps.`
  return { repo, sha, branch, pr: await azActivePr($, repo, branch), run: null }
}

/** What the tool answers: whether the runs are followed, and where they stand. */
export async function followCi($: $, input: FollowInput, cwd: string): Promise<string> {
  if (input.stop === true) {
    const stop: Stop = {}
    if (input.repo !== undefined) {
      const found = await repoOf($, input.repo, cwd)
      if (found === null) return 'Nothing followed matches.'
      stop.repo = repoName(found.repo)
    }
    if (input.branch !== undefined) stop.branch = input.branch
    if (input.pr !== undefined) stop.pr = input.pr
    if (input.commit !== undefined) stop.commit = input.commit
    if (input.run !== undefined) stop.run = input.run
    let n = 0
    let left = 0
    await updateFollows($, list => {
      const kept = list.filter(f => !isStopped(f, stop))
      n = list.length - kept.length
      left = kept.length
      return kept
    })
    if (left === 0) stopChecking()
    return n === 0 ? 'Nothing followed matches.' : `Stopped following ${n === 1 ? 'one commit' : `${n} commits`}.`
  }
  const where = await repoOf($, input.repo, cwd)
  if (where === null) return `No GitHub or Azure DevOps repository found for ${input.repo ?? cwd}.`
  const target = await targetOf($, input, where.repo, where.dir)
  if (typeof target === 'string') return target
  return serial(async () => {
    const now = await $.clock.now()
    const before = await readFollows($)
    const at = followOf(before, target)
    if (at !== -1) {
      const list = addFollow(before, target, 'follow_ci', now)
      await updateFollows($, () => list)
      return ['Already followed: each run that ends will arrive as a prompt.', ...describeFollow(list[at] as CiFollow, now)].join('\n')
    }
    const f: CiFollow = { ...target, by: 'follow_ci', since: now, changedAt: now, runs: [] }
    const [runs] = await fetchAll($, [f])
    if (runs === 'broken' || runs === null || runs === undefined) {
      return `The runs of ${target.sha.slice(0, 8)} could not be read. ${(await readWatch($)).issues.join(' ')}`.trim()
    }
    // The answer says what its runs stand at: only what ends from now on is told.
    const r = noticeRuns(f, runs, now, new Set(), true)
    const lines = describeFollow(r.follow, now)
    if (r.follow.runs.length > 0 && r.follow.runs.every(isFinal)) return ['All the runs of this commit have ended: nothing to follow.', ...lines].join('\n')
    await updateFollows($, list => [...list, r.follow])
    if (!(await readWatch($)).isTold) await tellInstruction($)
    checkSoon($)
    const head =
      r.follow.runs.length === 0
        ? 'Following: no run has started yet; if none starts within 5 minutes, the following stops.'
        : 'Following: each run that ends will arrive as a prompt. Do not watch it yourself.'
    return [head, ...lines].join('\n')
  })
}
