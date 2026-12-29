// What in a shell command starts CI runs: a `git push`, a `gh` command that
// opens, readies or merges a PR, runs a workflow or reruns a run, and their
// `az` counterparts. Read from the command line alone, before or after it
// ran: follow.ts finds the commit each one concerns. Pure.

import { gitCommand, programs } from './shell'

/**
 * A command that starts CI runs, and where it ran (`dir`, undefined when a
 * `cd` could not be followed).
 * - `push`: `remote` the remote named, or null for the branch's own;
 *   `branches` the branches named (`HEAD` the current one), `current` for
 *   none named, `all` for `--all`, `--branches` or `--mirror`.
 * - `gh-pr`: `repo` as `-R` gave it, `subject` the PR as named, if at all.
 * - `gh-rerun`: `run` the run's id, or `job` the id of one of its jobs; both
 *   null when the line does not say them (a variable).
 */
export type Trigger =
  | { kind: 'push'; dir: string | undefined; remote: string | null; branches: string[] | 'current' | 'all' }
  | { kind: 'gh-pr'; verb: 'create' | 'ready' | 'merge'; dir: string | undefined; repo: string | null; subject: string | null }
  | { kind: 'gh-workflow'; dir: string | undefined; repo: string | null }
  | { kind: 'gh-rerun'; dir: string | undefined; repo: string | null; run: string | null; job: string | null }
  | { kind: 'az-run'; dir: string | undefined }
  | { kind: 'az-pr-create'; dir: string | undefined }
  | { kind: 'az-pr-complete'; dir: string | undefined; id: string }

/** The command a trigger is, as `/ci-watch` says what started a following. */
export function commandOf(t: Trigger): string {
  switch (t.kind) {
    case 'push':
      return 'git push'
    case 'gh-pr':
      return `gh pr ${t.verb}`
    case 'gh-workflow':
      return 'gh workflow run'
    case 'gh-rerun':
      return 'gh run rerun'
    case 'az-run':
      return 'az pipelines run'
    case 'az-pr-create':
      return 'az repos pr create'
    case 'az-pr-complete':
      return 'az repos pr update'
  }
}

/** Whether a command line may name a trigger: the rest is not parsed. */
export const mayTrigger = (command: string) => /\b(git|gh|az)\b/.test(command)

/** The triggers of a command line run in `cwd`, in the order it runs them. */
export function triggersOf(command: string, cwd: string | undefined): Trigger[] {
  if (!mayTrigger(command)) return []
  const found: Trigger[] = []
  for (const { program, args, dir } of programs(command, cwd)) {
    const t = program === 'git' ? push(args.slice(1), dir) : program === 'gh' ? gh(args.slice(1), dir) : program === 'az' ? az(args.slice(1), dir) : null
    if (t !== null) found.push(t)
  }
  return found
}

// The `git push` options that take a value, written apart.
const PUSH_VALUED = ['-o', '--push-option', '--receive-pack', '--exec', '--repo']

/** `git [options] push [options] [<repository> [<refspec>...]]`, unless it pushes nothing. */
function push(args: string[], cwd: string | undefined): Trigger | null {
  const { sub, rest, dir } = gitCommand(args, cwd)
  if (sub !== 'push') return null
  const positional: string[] = []
  let isAll = false
  let isTags = false
  for (let i = 0; i < rest.length; i++) {
    const arg = rest[i] as string
    if (['-n', '--dry-run', '-h', '--help', '-d', '--delete', '--prune'].includes(arg)) return null
    if (['--all', '--branches', '--mirror'].includes(arg)) isAll = true
    if (arg === '--tags') isTags = true
    if (arg.startsWith('--repo=')) positional.unshift(arg.slice('--repo='.length))
    else if (arg === '--repo') positional.unshift(rest[i + 1] ?? '')
    if (PUSH_VALUED.includes(arg)) i++
    else if (!arg.startsWith('-')) positional.push(arg)
  }
  const [remote, ...refspecs] = positional
  // A URL or a local path: no remote-tracking branch says what moved.
  if (remote !== undefined && (remote.includes('://') || /^[^/]*@[^/:]+:/.test(remote) || /^[./~]/.test(remote))) return null
  if (isAll) return { kind: 'push', dir, remote: remote ?? null, branches: 'all' }
  if (refspecs.length === 0) return isTags ? null : { kind: 'push', dir, remote: remote ?? null, branches: 'current' }
  // `src:dst` pushes to dst, `:dst` deletes it; `+` forces.
  const branches = refspecs.flatMap(spec => {
    const [src, dst] = spec.replace(/^\+/, '').split(':') as [string, string | undefined]
    if (dst === undefined) return [src]
    return src === '' ? [] : [dst]
  })
  const named = branches.map(b => b.replace(/^refs\/heads\//, ''))
  return named.length === 0 ? null : { kind: 'push', dir, remote: remote ?? null, branches: named }
}

// The `gh` options that take a value, written apart: enough to find the
// positional words of the commands read here.
const GH_VALUED = new Set([
  '-R', '--repo', '-t', '--title', '-b', '--body', '-F', '--body-file', '-B', '--base', '-H', '--head',
  '-l', '--label', '-a', '--assignee', '-m', '--milestone', '-r', '--reviewer', '-p', '--project',
  '-T', '--template', '--subject', '--match-head-commit', '--author-email', '-f', '--raw-field',
  '--field', '--ref', '-j', '--job', '--recover',
])
// The short options of GH_VALUED that `gh pr merge` reads as switches: `--merge`, `--rebase`.
const MERGE_SWITCHES = ['-m', '-r']

/** `gh pr create|ready|merge`, `gh workflow run`, `gh run rerun <id>|--job <id>`. */
function gh(args: string[], dir: string | undefined): Trigger | null {
  let repo: string | null = null
  const words: string[] = []
  const flags: string[] = []
  let job: string | null = null
  for (let i = 0; i < args.length; i++) {
    const arg = args[i] as string
    if (arg === '-j' || arg === '--job') job = args[i + 1] ?? null
    else if (/^(-j|--job=)/.test(arg)) job = arg.replace(/^(-j|--job)=?/, '')
    if (arg === '-R' || arg === '--repo') repo = args[i + 1] ?? null
    else if (arg.startsWith('--repo=')) repo = arg.slice('--repo='.length)
    if (arg.startsWith('-')) flags.push(arg)
    const isSwitch = words[0] === 'pr' && words[1] === 'merge' && MERGE_SWITCHES.includes(arg)
    if (GH_VALUED.has(arg) && !isSwitch) i++
    else if (!arg.startsWith('-')) words.push(arg)
  }
  const [group, verb, subject] = words
  if (group === 'pr' && (verb === 'create' || verb === 'ready' || verb === 'merge')) {
    // `--undo` makes the PR a draft again, `--disable-auto` turns auto-merge off: neither starts a run.
    if (flags.includes('--undo') || flags.includes('--disable-auto') || flags.includes('--web') || flags.includes('-w')) return null
    return { kind: 'gh-pr', verb, dir, repo, subject: subject ?? null }
  }
  if (group === 'workflow' && verb === 'run') return { kind: 'gh-workflow', dir, repo }
  if (group === 'run' && verb === 'rerun') {
    // `gh` takes the job over the run when both are named, and neither is no rerun.
    const id = (value: string) => (/^\d+$/.test(value) ? value : null)
    if (job !== null) return { kind: 'gh-rerun', dir, repo, run: null, job: id(job) }
    if (subject !== undefined) return { kind: 'gh-rerun', dir, repo, run: id(subject), job: null }
  }
  return null
}

/** `az pipelines run`, `az repos pr create`, `az repos pr update --status completed`. */
function az(args: string[], dir: string | undefined): Trigger | null {
  const groups: string[] = []
  let at = 0
  while (at < args.length && !(args[at] as string).startsWith('-')) groups.push(args[at++] as string)
  const options: Record<string, string> = {}
  for (; at < args.length; at++) {
    const arg = args[at] as string
    if (!arg.startsWith('-')) continue
    const equals = arg.indexOf('=')
    if (equals !== -1) options[arg.slice(0, equals)] = arg.slice(equals + 1)
    else if (args[at + 1] !== undefined && !(args[at + 1] as string).startsWith('-')) options[arg] = args[++at] as string
  }
  const said = groups.join(' ')
  if (said === 'pipelines run') return { kind: 'az-run', dir }
  if (said === 'repos pr create') return { kind: 'az-pr-create', dir }
  const id = options['--id']
  if (said === 'repos pr update' && options['--status'] === 'completed' && id !== undefined) return { kind: 'az-pr-complete', dir, id }
  return null
}

/** A repository's branches as `git for-each-ref --format='%(HEAD) %(objectname) %(refname)'` lists them. */
export type Refs = { current: string | null; heads: Map<string, string>; remotes: Map<string, string> }

export function parseRefs(out: string): Refs {
  let current: string | null = null
  const heads = new Map<string, string>()
  const remotes = new Map<string, string>()
  for (const line of out.split('\n')) {
    const m = /^([* ]) (\S+) (\S+)\s*$/.exec(line)
    if (m === null) continue
    const [, head, sha, ref] = m as unknown as [string, string, string, string]
    if (ref.startsWith('refs/heads/')) {
      heads.set(ref.slice('refs/heads/'.length), sha)
      if (head === '*') current = ref.slice('refs/heads/'.length)
    }
    if (ref.startsWith('refs/remotes/')) remotes.set(ref, sha)
  }
  return { current, heads, remotes }
}

/**
 * What a push sent: the remote-tracking branches it moved, between the refs
 * read just before it ran and after, among those it named. Worktrees share
 * their remote-tracking branches, and another one's push or fetch may move
 * them meanwhile: a push that names no branch (the current one, `--all`)
 * counts only a branch that moved to where a local branch stands.
 */
export function pushed(t: Trigger & { kind: 'push' }, before: Refs, after: Refs): { remote: string; branch: string; sha: string }[] {
  const named = t.branches === 'current' ? [before.current] : t.branches === 'all' ? null : t.branches.map(b => (b === 'HEAD' ? before.current : b))
  const locals = new Set(t.branches === 'current' ? [after.heads.get(before.current ?? '')] : after.heads.values())
  const moved: { remote: string; branch: string; sha: string }[] = []
  for (const [ref, sha] of after.remotes) {
    if (before.remotes.get(ref) === sha) continue
    const path = ref.slice('refs/remotes/'.length)
    const prefix = t.remote === null ? path.slice(0, path.indexOf('/') + 1) : `${t.remote}/`
    if (prefix === '' || !path.startsWith(prefix)) continue
    const branch = path.slice(prefix.length)
    if (branch === 'HEAD' || (named !== null && !named.includes(branch))) continue
    if ((t.branches === 'current' || t.branches === 'all') && !locals.has(sha)) continue
    moved.push({ remote: prefix.slice(0, -1), branch, sha })
  }
  return moved
}
