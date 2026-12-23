// The mod's root: it registers its command and its tool, reads each Bash
// call that may trigger CI runs, and keeps the session's word that the CI is
// followed across compactions and conversations.

import type { EngineInterface, Register } from 'claude-code'

import { afterBash, beforeBash, checkSoon, followCi, forget, tell } from './follow'
import type { FollowInput } from './follow'
import { describeWatch, INSTRUCTION } from './runs'
import { readFollows, readLatest, readWatch, updateWatch } from './state'
import { mayTrigger } from './triggers'

type $ = EngineInterface

// What the model reads of the follow_ci tool.
const TOOL_DESCRIPTION = [
  'Follow the CI runs of a branch, a pull request, a commit or one run, on GitHub or Azure DevOps, or stop following them.',
  'The runs this session triggers (a push, a pull request created, made ready or merged, a workflow or pipeline run, a rerun) are followed automatically: use this tool only for anything else.',
  'Each followed run that ends arrives as a prompt with its data, so do not watch the CI yourself. The answer says where the runs stand now.',
].join(' ')

const TOOL_INPUT = {
  type: 'object',
  properties: {
    repo: { type: 'string', description: "The repository: a local folder of it (this session's when left out), OWNER/REPO on GitHub, or its remote URL." },
    branch: { type: 'string', description: "The branch whose latest commit's runs to follow; the folder's current branch when nothing else is named." },
    pr: { type: 'integer', description: "The pull request whose latest commit's runs to follow." },
    commit: { type: 'string', description: 'The commit whose runs to follow.' },
    run: { type: 'string', description: 'The one run to follow, by its id.' },
    stop: { type: 'boolean', description: 'Stop following instead: what the other fields name, or everything when they name nothing.' },
  },
}

/** The tool's input as the mod reads it: each field of the type it should have, or left out. */
function toolInput(e: Record<string, unknown>): FollowInput {
  const input: FollowInput = {}
  for (const key of ['repo', 'branch', 'commit', 'run'] as const) {
    const v = e[key]
    if (typeof v === 'string' && v.trim() !== '') input[key] = v.trim()
    else if (key === 'run' && typeof v === 'number') input.run = String(v)
  }
  const pr = typeof e.pr === 'string' ? Number(e.pr.replace(/^#/, '')) : e.pr
  if (typeof pr === 'number' && Number.isInteger(pr) && pr > 0) input.pr = pr
  if (e.stop === true) input.stop = true
  return input
}

// The conversation followed for: a /clear or a resume binds another.
let conversation: string | undefined

/** The folder a call runs in, as Git Bash and `git` take it on Windows too (`C:/x`). */
async function cwdOf($: $) {
  const cwd = await $.session.cwd()
  return /^[A-Za-z]:\\/.test(cwd) ? cwd.replaceAll('\\', '/') : cwd
}

/**
 * At the main thread's prompt, turn or Bash call: tells again what a
 * compaction summarized away. `isCounting` at a prompt and a turn: the main
 * thread's messages are counted, and fewer than last time is a compaction or
 * a rewind no `session.compact` reported (a built-in plugin may withhold it).
 */
async function tellAgain($: $, isCounting: boolean) {
  const w = await readWatch($)
  if (!w.isTold) return
  let mustTell = w.mustTell
  let messages = w.messages
  if (isCounting) {
    messages = (await $.session.messages({ as: 'api' })).length
    if (w.messages !== null && messages < w.messages) mustTell = true
  }
  if (mustTell && (await tell($, INSTRUCTION)).deny === undefined) {
    mustTell = false
    // The row just told counts: the next count does not take it for a compaction.
    if (isCounting) messages = (await $.session.messages({ as: 'api' })).length
  }
  if (mustTell !== w.mustTell || messages !== w.messages) await updateWatch($, x => ({ ...x, mustTell, messages }))
}

export const register: Register = on => {
  on('session.start', async ($, e, next) => {
    await $.command.register({ name: 'ci-watch', description: 'Show the CI runs followed and the latest ended.' })
    await $.tool.register({
      name: 'follow_ci',
      description: TOOL_DESCRIPTION,
      inputSchema: TOOL_INPUT,
      searchHint: 'follow CI pipeline runs of a branch, pull request, commit or run',
    })
    conversation = await $.session.id()
    // A reload: what was followed before it is checked again.
    if ((await readFollows($)).length > 0) checkSoon($)
    return next(e)
  })

  // Another conversation starts over: the runs followed were the other one's to hear.
  on('session.load', async ($, e, next) => {
    const result = await next(e)
    if ('id' in result && typeof result.id === 'string' && result.id !== conversation) {
      conversation = result.id
      await forget($)
    }
    return result
  })

  on('session.compact', async ($, e, next) => {
    const result = await next(e)
    if (e.agentId === undefined && e.trigger !== 'precompute' && !('skip' in result && result.skip)) {
      await updateWatch($, w => (w.isTold ? { ...w, mustTell: true } : w)).catch(() => undefined)
    }
    return result
  })

  on('prompt.submit', async ($, e, next) => {
    await tellAgain($, true).catch(() => undefined)
    return next(e)
  })

  on('turn.start', async ($, e, next) => {
    if (e.agentId === undefined) await tellAgain($, true).catch(() => undefined)
    return next(e)
  })

  // A command that triggers runs is read before it runs (what a push may
  // move) and followed once it succeeded. A workflow's agents are left out:
  // their CI is the workflow's.
  on('tool.call', { tool: 'Bash' }, async ($, e, next) => {
    if (e.agentId === undefined) await tellAgain($, false).catch(() => undefined)
    const pending = mayTrigger(e.command) ? await beforeBash($, e.command, await cwdOf($)).catch(() => null) : null
    const result = await next(e)
    if (pending === null || result.deny !== undefined || result.isError === true) return result
    const out = result.result as { stdout?: unknown; stderr?: unknown; interrupted?: unknown; backgroundTaskId?: unknown }
    // Still running in the background, or stopped: how it ends is not known.
    if (out.interrupted === true || typeof out.backgroundTaskId === 'string') return result
    const isWorkflow = e.agentId !== undefined && !(await $.agent.list().catch(() => [])).some(a => a.id === e.agentId)
    if (!isWorkflow) afterBash($, pending, `${String(out.stdout ?? '')}\n${String(out.stderr ?? '')}`)
    return result
  })

  on('tool.run', { tool: 'mcp__ci-watch__follow_ci' }, async ($, e) => {
    return { result: await followCi($, toolInput(e as Record<string, unknown>), await cwdOf($)) }
  })

  on('command.run', { command: 'ci-watch' }, async $ => {
    const text = describeWatch(await readFollows($), await readLatest($), (await readWatch($)).issues, await $.clock.now())
    return { text, isTextDisplayOnly: true }
  })
}
