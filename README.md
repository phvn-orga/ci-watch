# ci-watch

A Claude Code mod that tells the session when the CI runs it triggered end, on GitHub and Azure DevOps.

The session does not poll, sleep or run `gh run watch`. It pushes, goes on with its work, and each run that ends (passed, failed or cancelled) arrives as a prompt with its data, including the failed jobs.

## What it follows

A session is told only of the runs it triggered:

- The commits it pushed with `git push`. A pull request's pipelines and a rerun on the same commit are covered.
- What it ran that starts runs: `gh pr create`, `gh pr ready`, `gh pr merge`, `gh workflow run`, `gh run rerun`, and the `az` counterparts (`az pipelines run`, `az repos pr create`, `az repos pr update`).

A remote that goes through an SSH host alias (`git@github-work:owner/name.git`) is recognised by its real host, as `ssh -G` gives it. A push to a remote on neither forge is not followed: the session is told so each time, you see it once in a toast, and `/ci-watch` keeps saying it.

Two sessions on one worktree never handle the same failure. The forges are queried through `gh` and `az`, only while a followed run is under way: the first check comes 10 s after the trigger, then the delay doubles up to 2 min between checks, and a following is dropped once nothing has changed for 24 h.

## Install

```sh
claude plugin marketplace add phvn-orga/ci-watch
claude plugin install ci-watch@ci-watch
```

`gh` must be signed in for GitHub, `az` (with the `azure-devops` extension) for Azure DevOps. When a CLI is missing or signed out, the session is told once and again when it works.

## Usage

Nothing to set up: followings start on their own.

| Command or tool | What it does |
| --- | --- |
| `/ci-watch` | Prints the runs followed and the latest ones that ended, with what started each following. |
| `follow_ci` (tool, used by the model) | Follows or stops following anything else: a branch, a pull request, a commit or one run. |

`follow_ci` takes these optional arguments:

| Argument | Meaning |
| --- | --- |
| `repo` | A local folder, `OWNER/REPO` on GitHub, or a remote URL. Defaults to the session's folder. |
| `branch` | Follows the branch's latest commit. Defaults to the folder's current branch. |
| `pr` | Follows the pull request's latest commit. |
| `commit` | Follows a commit. |
| `run` | Follows one run by its id. |
| `stop` | Stops following what the other arguments name, or everything when none is given. |

The answer says where the runs stand now. After a compaction, the session is told again that the CI is followed, so it does not start watching it.

## Options

None: the mod has no `userConfig`.

## What it publishes

State kept under `ci-watch` in `$.state`, typed in [`plugin/types/index.d.ts`](plugin/types/index.d.ts). Only the mod writes it; other mods read it.

| Key | Content |
| --- | --- |
| `follows` | The commits or runs followed, each with its repository, branch, pull request, what started it, and its runs and their states. |
| `latest` | The runs that ended and were told, newest last. |
| `watch` | Bookkeeping: whether the session was told, the conversation it is for, and the problems reported: a CLI that does not work, a remote not recognised. |

The mod does not add a noun to `$` yet: read the state.

## Known limits

Not followed, by design or limit. Use `follow_ci` for them:

- Auto-merge and merge-queue merges.
- A command sent to the background (`run_in_background`): whether it went through is not known when the call answers.
- `gh workflow run` when it prints no run URL.
- `gh run rerun` where a variable names the run or the job, when that run is not among the repository's 100 latest, or when several runs started again while the command ran (a loop of reruns, someone else's rerun). The session is told so. When someone else's rerun is the only one seen, it is followed instead.
- A push to a URL, and tag-only pushes.
- A pull request completed on Azure DevOps by anything but `az repos pr update` in Bash (an MCP server, `az rest`, the web page): the builds of its target branch.

Not verified:

- The Windows `az.cmd` fallback is untested.

Windows runs in the CI matrix.
