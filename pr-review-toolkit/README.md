# PR Review Toolkit

Reimplementation of Anthropic's
[pr-review-toolkit](https://github.com/anthropics/claude-plugins-official/tree/main/plugins/pr-review-toolkit)
as a Claude Code mod. `/review-pr` reviews the PR a local checkout is at: the
mod prepares the review in code, spawns one read-only lens agent per selected
review lens, checks every finding against the code, has refuter agents try to
disprove the serious ones, and routes each finding to a board in a review pane.
From the board you ask Claude about findings, have it draft comments in your
voice, preview exactly what will post, and post with one deliberate press.

## Requirements

- **Claude Code 2.1.348 or later, in the terminal.** No plugin manifest field
  can state a minimum version, so it is stated here.
- **Personal machines only.** Managed settings that set `allowedMcpServers`
  withhold the mod's tools, and `allowManagedModsOnly` refuses the mod.
- A GitHub MCP server signed in to github.com, under any name, such as the
  [github](../github) plugin (used first) or a claude.ai connector. Claude must
  be allowed to call its review tools, or the review does not find it.
- A local git checkout of the PR head (`claude --worktree '<pr-url>'` or
  `gh pr checkout N`).

## Usage

Review a PR in one command. `claude --worktree` checks out the PR head into an
isolated worktree, and the trailing command starts the review:

```bash
claude --worktree '<pr-url>' /review-pr
```

`/review-pr` answers at once and the review runs in the background; no Claude
turn is spent on it. It waits up to a minute for the GitHub MCP server to
connect; a review that fails offers **Try again** in the pane. The review pane
opens beside the conversation without taking the keyboard; `/review-board` opens
or focuses it.

Once the PR is resolved, the session is named after it (`Review owner/repo#N`).
A native notification is raised when the board is ready, when the review fails,
and when posting ends; it goes through your notification channel (`/config`), so
a channel set to off sends none.

If you review PRs often, wrap this in a shell function that takes a PR URL.

## Commands

- `/review-pr` reviews the PR the current checkout is at. It is refused while
  another review is being made or posted.
- `/review-board` opens the review pane, or focuses it. On a terminal too narrow
  to draw the pane, the toast that says so points here.

## Skills

### address-pr-feedback

```text
/pr-review-toolkit:address-pr-feedback [PR number or URL | --interactive]
```

Systematically collect, analyze, score, and address pull request review feedback
from the current branch's PR. After implementing changes, drafts reply comments
and posts them to GitHub with per-reply user approval. By default it fetches the
review comments of the current branch's PR; use `--interactive` to paste
feedback items instead.

### triage-prs

```text
/pr-review-toolkit:triage-prs [owner/repo]
```

Triage a repo's open PRs where you are assigned or a requested reviewer, then
choose which to unassign, remove your review request from, or unsubscribe from.
It clears notifications for PRs that need no attention without asking. No PR
checkout is needed; the repo defaults to the `upstream` remote, then `origin`.

## How a review runs

```text
/review-pr
  prepare     code: resolve the PR, verify HEAD, fetch and pin the base, read threads,
              your reviews and the PR's memory, detect a follow-up, choose the scope
  select      one model call: which lenses the change needs
  find        one lens agent per lens (+ the follow-up verifier), in parallel
  check       code: each finding's quote is looked up at the head, its line in the diff
  group       one model call: duplicates merged, thread overlap, earlier findings matched
  challenge   refuter agents try to disprove the critical and important findings
  route       code: severity × verdict → Recommended, Other findings, or Not posting
board → Draft → Claude drafts → preview → Post
```

Each step is driven by an event (the command, an agent's end, a timer), never by
one long hook. Agents report only through the mod's deposit tools, which
validate what they send and answer `accepted` or what to fix; their final
reports are consumed by the mod, so none reaches the conversation. An agent that
ends without an accepted report is named on the board as missing coverage.

### Lenses

| Lens                  | Runs when                                                              |
| --------------------- | ---------------------------------------------------------------------- |
| code-reviewer         | Always; the only lens that reads the project's CLAUDE.md and REVIEW.md |
| silent-failure-hunter | Error handling, retries, fallbacks                                     |
| pr-test-analyzer      | Functional code that should have tests                                 |
| comment-analyzer      | Docs, comments, docstrings                                             |
| type-design-analyzer  | Type definitions in typed languages                                    |
| security-reviewer     | Auth, crypto, tokens, input at trust boundaries                        |
| api-compat-reviewer   | Public APIs, exports, schemas                                          |
| concurrency-reviewer  | Locks, channels, async, parallel code                                  |

`REVIEW.md`, at the repository root, holds the repository's review guidelines.
It is read from the merge base, so a PR that edits it is reviewed under the old
one.

The personas are in `lenses/`; `lenses/UPSTREAM.json` records the upstream file
each derives from, and a weekly check fails when one changes. A selection that
fails runs every lens, and the pane says so.

### Findings and challenges

A lens reports each finding with its location, the exact code there (`quote`), a
severity, the claim, the concrete situation in which it bites, and what would
make it not a problem. There is no confidence score. Code then looks the quote
up in the file at the head: a quote a few lines away corrects the line, and a
quote that is nowhere marks the finding as unanchored. A line outside the PR
diff is tagged, since it cannot carry a line comment.

Refuters get each critical and important finding's location, quote, claim and
failure scenario, not the finder's argument, and try to disprove it. Their
verdict is refuted, narrowed, survived or unverifiable. A refutation counts only
with a counter-quote that code finds in the file; without one it is contested. A
challenge that fails says why: the refuter's end (timed out, ended with an
error), the last report the deposit tool rejected, and its last words.

Routing follows one rule: a refuter's word alone never moves a finding down.

| Verdict                                   | critical             | important      | suggestion  |
| ----------------------------------------- | -------------------- | -------------- | ----------- |
| survived, narrowed                        | Recommended          | Recommended    | Other       |
| contested, unverifiable, challenge failed | Recommended, flagged | Other, flagged | Other       |
| refuted (counter-quote found)             | Other, flagged       | Not posting    | Not posting |
| not challenged                            | Recommended, flagged | Other          | Other       |

A refuter may rate a finding higher; a lower rating counts only with a
counter-quote, is flagged on the finding either way, and never takes away a
critical's handling. An existing thread that already says the same thing, a
finding you dismissed before on unchanged code, a pre-existing issue the diff
confirms, and (on a full follow-up review) unchanged code all route lower, each
with its reason. Nothing is dropped: every Not posting item shows why and can be
restored.

## Follow-up reviews

On a PR you reviewed before (your last review on GitHub, else the head of the
last run in which you posted or dismissed something), the lenses review only the
PR files whose content changed since then. A rebased branch still gets a delta
while the old commit can be read. The board says what it reviewed and offers
**Review everything**. When nothing changed, no lens runs.

The follow-up verifier checks each of your earlier threads and review-summary
asks against the head, and the board lists one verdict per ask (`P1`..). A
finding that overlaps one of your threads follows up on it.

The mod keeps a compact memory per PR in the plugin's store: each finding's
location, quote prefix, title, claim, severity, verdict and what you did with
it. A finding you dismissed stays dismissed while its code is unchanged; it is
listed under Not posting with a restore control. PRs untouched for 90 days are
forgotten.

## The review pane

While the review runs, the pane shows a progress bar for the stage, a count of
agents, tokens, estimated cost and time, each agent's state and tokens (with a
control that opens its transcript), the candidates as they arrive, and each
finding's challenge.

The board leads with the counts, the actions and any warnings, then your
follow-up items, Recommended (selected to post), Other findings, Not posting and
positive observations. It closes with what describes the run: the PR's shape,
the lenses, and the agents with their tokens, cost and time. Every finding has
the same shape: its severity and location, its title, two lines of its claim (or
what a challenge narrowed it to), its flags, its verdict and lens, and why it
sits where it does. Opening it with its `▸ F1` toggle shows its details (the
quoted code, the claim and failure scenario beside the refuter's reasoning and
counter-quote, a suggested fix), the controls that move or challenge it, and an
input to ask about it. Follow-up items open the same way.

The PR in the heading, each location, each existing thread and each commit SHA
links to GitHub; a location opens the file at the reviewed commit. Links in
review text are never opened from the pane.

| Control                  | What it does                                                                                                                      |
| ------------------------ | --------------------------------------------------------------------------------------------------------------------------------- |
| `[x]`                    | Select a recommended finding or a follow-up item                                                                                  |
| `▸ F1`                   | Open or close an item: its details, its other controls and its Ask input                                                          |
| promote / demote         | Move a finding between Recommended and Other; your placement stands when a challenge re-routes it. Demote is on an opened finding |
| dismiss / restore        | Move a finding to Not posting (remembered for this PR) or back. Dismiss is on an opened finding                                   |
| challenge                | On an opened finding: run a refuter on it now; its old verdict stays until a new one lands                                        |
| Skip challenges          | While refuters run: stop them and route with what landed                                                                          |
| Ask Claude               | Send a question about one item to Claude                                                                                          |
| Too picky                | Demote every non-critical recommendation not changed since your last review                                                       |
| Draft N selected         | Ask Claude for comments on the selection                                                                                          |
| Approve without comments | Preview an approval with nothing else (not on your own PR)                                                                        |
| Review everything        | On a delta-first follow-up: a full review                                                                                         |
| Cancel review            | Stop the run and its agents (not while posting)                                                                                   |
| Try again                | On a failed or cancelled review: start it over                                                                                    |

Claude reads any item in full with the `get_finding` tool, so a typed question
about `F3` works without the pane. With `update_review` it changes the review
when you ask: "dismiss F3", "select P1", "approve this with `/hold`", "draft
these". It follows the buttons' rules, says what it refused and why, and cannot
post.

Every degraded step is disclosed in the pane: a selection that fell back to all
lenses, a lens or the verifier that did not report, threads or reviews that
could not be read and why, a grouping that failed (findings unmerged), a memory
that could not be read, a delta that could not be determined.

## Drafting, preview, and posting

**Draft.** The pane sends Claude the selected items with the drafting rules
(`prompts/drafting.md`) and the last few examples of how you reworded earlier
drafts before posting them, with what you asked for in Reword. Claude calls
`set_drafts` once, covering every selected id; the mod answers `accepted` or
what to fix. Claude sets the review event or body text only when you ask, and
nothing posts from the conversation.

**Preview.** Accepting the drafts fixes the posting plan, and the pane shows
exactly it: every line comment with its `path:line`, every thread reply with the
thread it lands on, the assembled review body, the event (Comment by default;
Request changes is suggested when a selected item is critical), and a tally. A
line comment whose line is not in the PR diff posts as a comment on its file,
naming the line, or in the review body when the PR does not change that file or
its diff cannot be read; the preview says which. A reply to a resolved thread
would stay collapsed, so by default it posts as a new comment that links the
thread: on the finding's own line, or else as a comment on the thread's file or
in the review body. Its **reply on the thread instead** button switches it back.
Reword sends your instruction to Claude; Edit returns to the board.

The **Review body** field holds text of your own that is about no one finding,
such as `/hold`. It opens the review body, on an approval too; Enter saves it,
Shift+Enter starts a new line, and saving it empty clears it. An event or body
text that came from chat is marked "set from chat" (or "cleared from chat")
until you press an event button or save the field.

**Post.** **Post this review** is the sole approval and has no single-key
shortcut. It posts the preview you were looking at, and refuses if it changed
since the pane drew it. Replies post first, then the review, pinned to the
reviewed head. Posting is cautious about what it cannot confirm: a write that
may have gone through is never sent again, and the pane tells you to check the
PR.

**When the PR head moves.** The mod checks the head when the board or the
preview opens and again before it posts, and Post is off once it has moved.
**Post on the reviewed commit** in the preview turns it back on for that new
head; another push asks again. It is not offered when the branch was rewritten,
or when the new commits changed a file the review comments on, since GitHub
would put those comments on the new lines. The preview then says what to do. New
commits that could not be fetched can be checked again from the pane.

## Resume and recovery

The run's state is saved in the plugin data folder after every change, and a
pointer to it is kept with the conversation. `claude --resume` brings the board
back: agents that were running are gone, so the run settles with what they had
reported. If the checkout is gone or has moved, the board is read-only. A review
found mid-post ends as "Posting was interrupted; check the PR." and is never
offered for posting again. `/clear` starts clean. A plugin reload mid-run
re-arms the engine and reconciles the agents.

Each run also leaves a record in the data folder, one JSON file per stage it
reached (`review-<run>-<n>-<stage>.json`), with its inputs, each agent's model,
tokens, cost and time, and the stage timings.

## Options

Set in `/config` under the plugin.

| Option                                     | Default                                                |                                                                                                                                                                                                        |
| ------------------------------------------ | ------------------------------------------------------ | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| Lens model / Refuter model / Utility model | opus / opus / haiku for selection, sonnet for grouping | An alias or a full id. Aliases resolve as `--model` does, so a gateway's `ANTHROPIC_DEFAULT_*_MODEL` applies. A utility class the session cannot use falls back to the session's model, with a warning |
| Lens turn cap / Refuter turn cap           | 60 / 40                                                | Most turns an agent takes                                                                                                                                                                              |
| Agent deadline (minutes)                   | 15                                                     | A silent agent is stopped after this long                                                                                                                                                              |
| Challenges per run                         | 12                                                     | Critical first; 0 turns challenges off                                                                                                                                                                 |
| Findings per refuter                       | 4                                                      | Most findings one refuter takes; a file's findings go together                                                                                                                                         |
| Inline patch size                          | 60,000 characters                                      | A larger patch is read per file                                                                                                                                                                        |
| Follow-ups review what changed             | on                                                     | Delta-first follow-ups                                                                                                                                                                                 |
| Remember findings per PR                   | on                                                     | Per-PR memory                                                                                                                                                                                          |

## Permissions

The mod runs every git and GitHub step itself. Its agents hold only `Read`,
`Grep`, `Glob`, the mod's read-only `git` tool and their deposit tool, run in
`dontAsk` mode (a call that would ask is refused, never a hidden prompt), and
read only inside the checkout. The `git` tool takes an argument list with no
shell, and allows only `diff`, `show`, `log`, `blame`, `rev-list --count` and
`merge-base --is-ancestor`, without options that write a file, read outside the
checkout, or run another program, and takes paths literally (no globs). The
turns the pane starts (Draft, Reword, Ask Claude) are ordinary Claude turns
under your permission mode.

The mod's own git commands are read-only except
`git fetch origin refs/heads/<base>`, a fetch of `refs/pull/<n>/head` when the
PR head has moved, and on a follow-up a fetch of the commit you last reviewed,
when it is missing. It never touches the working tree or index.

The mod's GitHub MCP reads: `get_me`, `list_pull_requests`, and
`pull_request_read` (`get`, `get_review_comments`, `get_reviews`). Its writes,
only after you press Post this review: `pull_request_review_write`,
`add_comment_to_pending_review`, and `add_reply_to_pull_request_comment`. The
skills make their own GitHub calls, described in each `SKILL.md`.

## Development

```bash
claude plugin validate ./pr-review-toolkit
claude plugin test ./pr-review-toolkit
npx @biomejs/biome@2.6.11 check --write .
npx -p typescript@7.0.2 tsc -p pr-review-toolkit
```

Run Biome and tsc from the repository root. CI runs Biome but not tsc: the API
types tsc reads (`.claude-plugin/types/`) are written by Claude Code when a
session loads the plugin, such as the `--plugin-dir` run below.

To run the working copy instead of an installed version, disable the installed
plugin and load the folder for one session:

```bash
claude --plugin-dir ./pr-review-toolkit --worktree '<pr-url>' /review-pr
```

Representative runs: a small and a large PR, PRs with and without existing
threads, the same concern from two lenses, a PR you reviewed before (delta, then
Review everything), a rebased PR, your own PR, a merge-conflicted PR, a finding
outside the diff, cancelling in each stage, `--resume` on the board, and a run
through a model gateway.
