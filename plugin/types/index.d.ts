// The mod's contract: what it keeps in its state. Only the mod writes it; its
// command reads it.

/** A repository whose CI runs are followed, on GitHub or on Azure DevOps. */
export type Repo =
  | { forge: 'github'; owner: string; name: string }
  | { forge: 'azure'; org: string; project: string; name: string }

/** A run's state: queued or running until it ends. A skipped run ends and is never told. */
export type RunState = 'queued' | 'running' | 'pass' | 'fail' | 'cancelled' | 'skipped'

/** One pipeline run, as the forge last gave it. */
export type CiRun = {
  /** GitHub's run id, Azure DevOps's build id. */
  id: string
  /** A rerun keeps the id and counts one more attempt. */
  attempt: number
  name: string
  /** What started it, in the forge's words (`push`, `pull_request`, `individualCI`). */
  trigger: string
  state: RunState
  url: string | null
  /** When it ended, as the forge dates it; null while it runs. */
  endedAt: string | null
}

/** A commit, or one run of it, whose runs the session follows. */
export type CiFollow = {
  repo: Repo
  sha: string
  branch: string | null
  pr: number | null
  /** Only this run when set: a rerun, a workflow or a pipeline run started by hand. */
  run: string | null
  /** What started the following: the command run, or `follow_ci`. */
  by: string
  /** When the following started, and when its runs last changed or it was last triggered again, in ms since the epoch. */
  since: number
  changedAt: number
  runs: CiRun[]
}

/** A run that ended, as the session is told it. */
export type EndedRun = {
  repo: string
  branch: string | null
  pr?: number
  sha: string
  id: string
  attempt: number
  pipeline: string
  trigger: string
  state: 'pass' | 'fail' | 'cancelled'
  url: string | null
  endedAt: string | null
  failed_jobs?: { name: string; url: string | null }[]
}

export type CiWatch = {
  /** The session was told this conversation that the mod follows its CI, so not to watch it itself. */
  isTold: boolean
  /** A compaction summarized that away: told again at the main thread's next prompt, turn end or command. */
  mustTell: boolean
  /** The session id the state is for: another one is another conversation (a /clear, a resume, a branch). */
  conversation: string | null
  /** The id of the main conversation's first message when last read: gone in the same conversation, it was compacted. */
  head: string | null
  /** What keeps runs from being followed (`gh is not signed in...`, a remote not recognised), each said once until it works. */
  issues: string[]
}

declare module 'claude-code' {
  interface PluginState {
    'ci-watch': {
      follows: Shaped<CiFollow[]>
      /** The runs told last, newest last: for the command, and so that a run is told once. */
      latest: Shaped<EndedRun[]>
      watch: Shaped<CiWatch>
    }
  }
}
