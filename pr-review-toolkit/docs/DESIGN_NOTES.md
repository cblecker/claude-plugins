# Design Notes

Decisions behind pr-review-toolkit 3.0, recorded so future changes do not
re-litigate them blind. [README.md](../README.md) describes what the review
does; this file records why it does it that way.

## Review the head, not the merge ref

GitHub's synthetic `refs/pull/N/merge` ref is lazily computed, absent when the
PR is conflicted, and stale after pushes. Reviewing the PR head means findings
anchor to head line numbers from birth, a merge-conflicted PR reviews fine, and
mergeability is a signal on the board. Base movement is reported as a count
(`git rev-list --count <head>..FETCH_HEAD`), not analyzed.

## Checkout as precondition

The review needs only `HEAD == PR head`. `claude --worktree '<pr-url>'`,
`gh pr checkout`, and the author's own branch all get there; the toolkit builds
no checkouts itself (model-issued `git worktree add` is sandbox-denied, and a
plumbing checkout was compensation machinery for reviewing the merge ref).

## Always fetch the base

`git fetch origin refs/heads/<base.ref>` runs before the merge base is pinned,
so the base is current; the fully qualified ref cannot be read as an option or a
same-named tag, and the pin compares against `FETCH_HEAD`, exact whatever the
clone's refspecs. Origin is checked against the PR's base repository first: in a
fork clone, fetching the fork's branch of the same name would pin a wrong merge
base.

## GitHub through MCP, bulk data through git

GitHub MCP serves the PR's metadata, its threads and your reviews (read in pages
by the mod, keeping what was read when a page fails, after one retry with
smaller pages), and the writes. The manifest and patches come from the checkout
via git, so nothing depends on MCP output limits or pagination of file lists.

The server is found by its tools, not its name, and `get_me` confirms it is
signed in to github.com. It is kept on the run and never switched: a pending
review and its comments belong to one GitHub identity.

## The mod is the engine

The review runs as code in a Claude Code mod: `/review-pr` is a mod command
answered by the mod (no model turn), the mod spawns its own agents
(`$.agent.spawn`), and the pane is the board. A model is involved only where it
adds value: lens selection and grouping (structured model calls), the agents,
and drafting in your voice. Deterministic work done by a model costs turns and
tokens and drifts, and a preview Claude re-types is a second copy of what posts.

The engine is a state machine. Reducers in `hooks/lib/machine.ts` are pure and
return the next run and the effects to carry out (select, spawn, check, group,
stop, open the pane); `hooks/register.ts` applies the reducer inside the state
update and runs the effects after it. Every reducer leaves the run unchanged
when its event no longer applies (another run, a stage that moved on), so a late
answer from detached work changes nothing. Each step is driven by an event (the
command, an agent's `turn.complete`, a 30-second tick, a press), never by one
long hook, since a hook has 10 seconds of its own time (40 in a build that runs
mods without a JIT).

`$` cannot be passed to an imported function, and a state atom must be declared
in the file whose hooks use it, so the whole mod is one hooks file over a pure
`hooks/lib/`, which takes an injected `Io` (process, MCP, model). Tests drive
the lib with plain stubs and the hooks through the test kit's engine.

### Agents and slots

Each agent the run needs is a slot in the run's state, reserved before its spawn
and given its agent id after. The mod queues spawns itself (a spawn past the
session's concurrency limit throws) and runs at most eight at once, so the
person's own agents keep room. A slot settles on its agent's `turn.complete`:
done when its deposit was accepted, failed otherwise. A `maxTurns` stop looks
like a normal end, so the missing deposit is the only signal, and it is the one
used. The tick stops an agent past its deadline, settles one whose
`turn.complete` was missed (an agent can end before its id is written), and
adopts the agent of a slot a reload left starting, by its spawn name (also
carried in the spawn's description, which the agent list returns as given).
Spawns happen only from `turn.complete`, the tick, the command and presses,
never from a deposit hook, where a spawn would count one level deeper.

Agent types are registered at `session.start`, one per lens (its persona from
`lenses/<name>.md`), plus the follow-up verifier and the refuter. A type's
system prompt carries the shared rules and its reporting contract; what the run
is about goes in the spawn prompt. Types hold only `Read`, `Grep`, `Glob`, the
mod's `git` tool and their own deposit tool, run in `dontAsk` (a call that would
ask is refused rather than becoming a prompt nobody sees), and are hidden from
the main model, as are the internal tools. Only code-reviewer and the refuter
read CLAUDE.md: the first checks project guidelines, the second checks whether a
cited rule is real. The same two use the repository's REVIEW.md, from the merge
base rather than the checkout, so a PR cannot change the rules it is reviewed
by. Each role defaults to a model class rather than the session's model: lenses
and the verifier opus at medium effort, refuters opus at high, lens selection
haiku and grouping sonnet, both at medium. A session model behind a gateway can
be one that spends its whole output budget thinking, which left grouping with no
answer. A configured id goes on the type, since `$.agent.spawn` takes only the
four aliases.

### Deposits, not reports

Agents report through deposit tools, validated in code and answered `accepted`
or with what to fix; an accepted deposit is final. A deposit is matched to its
slot by the agent id the tool call carries, so no run nonce is needed. An
accepted deposit also ends the agent's turn (`isEnd`), since agents otherwise
wrote a second report nobody reads. `isEnd` counts only at `tool.run`, which is
past the permission check: the deposits are allowed at `tool.check`, and where
that cannot allow them (plan mode) `tool.call` takes the deposit instead. Final
reports are consumed (`agent.report` → `{ consumed }`), so nothing reaches the
main conversation.

### The read-only git tool

The agents read history through the mod's `git` tool, not Bash. It takes an
argument list and runs it with no shell, so there is no quoting, expansion or
redirection to judge, only a subcommand whitelist and option rules: `diff`,
`show`, `log`, `blame`, `rev-list --count`, `merge-base --is-ancestor`, without
options that write a file, read outside the checkout, or run another program.
Output is capped and marked when cut. Agents have no Bash at all.

## Selection and grouping

Lens selection is one structured call over the file list and churn; the liberal
posture stays (when in doubt, include; code-reviewer always runs), and a failed
selection runs every lens, disclosed. Grouping is one structured call that
returns decisions by id, never finding text or thread identity: which candidates
raise one concern, which existing thread a concern overlaps or already covers,
which remembered finding it matches, and a merged title and claim only for
groups of two or more. Thread identity, reply targets and resolution state come
from the collected thread records. Board ids (`F<n>`) are minted here, by
severity, after the code checks have run.

Both calls work behind a gateway: the shape is stated in the prompt as well as
sent as a schema (best-effort), the reply is parsed defensively and validated in
code, a failure is retried once (without the schema when the API refused it),
and then the step degrades: selection to every lens, grouping to one group per
candidate (disclosed; memory suppression is then off).

## Findings are challenged, not scored

A lens gives no confidence number: a self-assessed score is loosely calibrated
and cannot be compared across lenses. A finding carries what can be checked
instead: the code at its location (`quote`), the situation in which it bites
(`failureScenario`), and what would make it not a problem (`wrongIf`).

Paths in deposits are taken relative to the checkout root: a leading `./` or
checkout root is dropped, and a path still absolute, under `~` or climbing with
`..` is refused with the fix. Code checks the quote against the file at the head
(`git show`, since the tree can be dirty): found at the line, found within five
lines or once in the file (the line is corrected), or missing (the finding is
unanchored and is not challenged). A line outside the diff's hunks is tagged,
since it cannot carry a line comment and its refuter is asked whether the PR
introduced it.

Refuters get each critical and important finding's location, quote, claim,
failure scenario and `wrongIf`, not the finder's argument or fix. Critical
findings are picked first, up to a cap, and handed out in file order with a
file's findings kept together, a few to a refuter, so reads are shared. They try
to disprove each finding and return refuted, narrowed, survived or unverifiable,
with a counter-quote, their reasoning, their own severity, and whether the PR
introduced it.

The rubric (`hooks/lib/rubric.ts`) rests on one rule: a refuter's word alone
never moves a finding down. A refutation counts only when code finds its
counter-quote in the file, and a counter-quote that only repeats the finding's
own code counts for nothing; otherwise it is contested and routes as
unconfirmed. A refuter's lower severity counts only with such a counter-quote,
is flagged on the item whether or not it counts, and never takes away a
critical's handling. "Pre-existing" moves a finding down only when the diff
check agrees its line is outside the PR's changes. Every item in Not posting
carries its reason and can be restored, and an on-demand challenge keeps the old
verdict until a new one is accepted and leaves an item the person placed where
they put it.

## Follow-up reviews

Follow-up mode recognises a PR you reviewed before by your login (against thread
authors and submitted reviews; skipped on your own PR, where your threads are
author notes). The follow-up verifier checks each earlier thread and
review-summary ask against the head and returns one verdict each; it judges
which summary asks a later review withdrew, since encoding GitHub's review
states in code kept missing combinations. Code picks the baseline commit,
skipping the empty COMMENTED reviews that thread replies create. When only
bodyless reviews exist (inline-only), it takes the one at the head you last
acted on (per-PR memory), else the oldest, so a later reply never moves it.

Delta-first: on a follow-up the lenses review only the PR files whose content
differs between the baseline and the head (a tree-to-tree diff, so a rebased
branch still has a delta while the old commit can be read; one fetch of it is
tried). The baseline is your last review on GitHub, else the head of the last
run in which you posted or dismissed something (per-PR memory, which also covers
your own PRs). A missing baseline makes a full review, said on the board; Review
everything runs one on demand. On a full follow-up review, non-critical findings
on code unchanged since your review route to Other.

## Persistence

| What             | Where                                                                           | Why there                                                                                                                                                                    |
| ---------------- | ------------------------------------------------------------------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| The live run     | `$.state`, session                                                              | What the pane draws; survives a hot reload                                                                                                                                   |
| Its latest state | the plugin data folder, after every change                                      | What `--resume` rebuilds from                                                                                                                                                |
| Resume pointer   | `$.state` kept with the transcript, and a session-keyed file in the data folder | A kept value is capped at 100,000 characters, so it names the run instead of holding it; the file covers a resume where the kept value does not come back                    |
| Run record       | the data folder, one file per stage reached                                     | Run timings, per-agent cost, and inputs for later tuning                                                                                                                     |
| Per-PR memory    | `$.store`, one key per PR                                                       | Shared by sessions; compact entries, evicted after 90 days, since the store is capped at 4 MiB in all                                                                        |
| Style examples   | `$.store`, one key                                                              | The last ten first-draft → posted pairs that differ, each with the last three Reword instructions behind it and at most three from one post; five go with each draft request |

The run's inputs (threads, reviews, manifests, follow-up context, earlier
findings) live in the one run value rather than a separate one: every pure
function takes the run whole, and two values would have to be kept in step at
every write.

A resumed run settles with what its agents had reported: agents that were
running are gone, a run still finding groups what landed, a challenge in flight
settles, a draft request goes back to the board (or the preview it was
rewording), and a run found mid-post ends as interrupted. A checkout that is
gone or has moved makes the board read-only. The pointer is accepted only for
the plugin's own data folder (the transcript is editable), and a state that
cannot be saved drops the pointer, so a resume never brings back an older state:
the posting state is saved before the first GitHub write, and when it was
neither saved nor its pointers dropped, nothing is sent and the run returns to
its preview.

## The preview is the plan that posts

Accepting drafts fixes a posting plan: each line comment is checked against the
PR diff's hunks (git's default context, which matches what GitHub shows), a line
draft outside the diff posts as a file comment (GitHub takes a line comment only
on a diff line, and a file comment keeps it threaded on the file), or in the
review body when the file is unchanged or its diff unreadable, and the pane
renders exactly that plan. A reply to a thread known to be resolved is planned
as a new comment linking the thread, because GitHub keeps a resolved thread
collapsed and its author rarely sees the reply. It anchors on the covered
finding's own line, never the thread's: the read tool does not return a thread's
diff side, so its line may be one of the base. With no finding line it posts on
the thread's file, or in the review body. Doing this in the plan rather than the
drafting rules keeps the default deterministic and lets the preview's toggle
switch it back without a redraft. Post sends the plan and nothing else, and
refuses when the run's plan or event differs from what the pane drew. Post is
the sole approval and has no single-key shortcut: a pane that holds the keyboard
presses buttons by hotkey, and the pane takes the keyboard only from the
person's own `/review-board`.

A moved PR head turns Post off until the person accepts that head by a press.
The acceptance names one SHA, so a later push asks again, and chat cannot give
it: posting a review that leaves out new commits is the person's call. GitHub
anchors a pending review's line comments to the PR's current head, whatever
commit the review was created on, so the choice is offered only while the files
the plan comments on are unchanged since the reviewed commit. A rewritten branch
gets no choice.

Chat can change the review as the buttons do, the event and body text included
(`update_review`), but it cannot post. The conversation has read PR text, which
may carry instructions, so the press stays the person's, and what chat set is
marked in the preview until the person confirms it. The review's agents are
refused the tool. An edit to the body text rebuilds the plan, and a plan built
with other text than the run holds does not post.

Posting is cautious about what it cannot confirm. GitHub's MCP server reports
transport failures and some 5xx answers given after GitHub acted as errors like
any refusal, so a write counts as refused only on a 4xx. A reply or a
single-shot review create that fails any other way counts as possibly posted and
is never sent again, as does a submit whose cleanup delete also fails.

## Token efficiency

- The PR body rides in every agent's prompt on every turn, so HTML comments and
  extra whitespace go and it is capped at 5,000 characters, inside JSON.
- Other authors' threads reach grouping trimmed to their gist (details blocks
  collapsed to their summary, capped bodies, the last three replies); your own
  go whole.
- The patch is inlined in the finder's prompt up to 60,000 characters, else each
  finder reads it per file.
- Lenses return at most two positive observations, and grouping keeps them by
  index.
- Every lens runs at medium effort on opus; the refuter that checks it runs at
  high.
- Considered and rejected: trimming the upstream-derived personas further
  (unmeasured quality risk), handing finders a selector-chosen subset of files
  (one slip drops a file from every lens), and running narrow lenses together in
  one agent (breaks per-lens effort and attribution).

## Lens personas

The personas derive from Anthropic's pr-review-toolkit agents (Apache-2.0). They
are kept as trimmed today: upstream's invocation examples, scoring rubric and
output-format sections are left out, since the finder contract replaces them.
`lenses/UPSTREAM.json` records the upstream blob each was trimmed from (diffed
once against the trimmed copies when recorded); the lens drift workflow fails
when an upstream file changes, which is the cue to diff it and carry over what
matters.

## Platform facts (probed on Claude Code 2.1.334)

Before the engine was built, a throwaway probe mod loaded with `--plugin-dir`
into a `claude --worktree <pr-url>` session recorded what each call does, with
Haiku agents. The engine rests on these results:

| #   | Question                                                                       | Result                                                                                                                                                                                                                                                                                                                                                                                                                            |
| --- | ------------------------------------------------------------------------------ | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| 0   | A mod command as the trailing argument of `claude --worktree <url> /<command>` | Runs. A hook that starts work detached (`void`) and returns is answered at once; the work goes on, `$` still valid.                                                                                                                                                                                                                                                                                                               |
| 1   | Register an agent type, then spawn it                                          | A type registered at `session.start` spawns from a later hook; one registered inside a hook spawns from that same hook.                                                                                                                                                                                                                                                                                                           |
| 2   | Agent reports                                                                  | Every report reaches `agent.report` (status `completed`, `stopped`). Answering `{ consumed }` leaves nothing in the main conversation: no report, no completion notice, no warning.                                                                                                                                                                                                                                               |
| 3   | Parallel spawns and correlation                                                | Three spawns from detached command work resolve in under 200 ms. `turn.complete`, `agent.report`, and every mod-tool call (`tool.call`'s `e.agentId`) carry the spawned `agentId`. Past `$.agent.limits().concurrent` (20) `$.agent.spawn` **rejects** (`$.agent.spawn refused: 20 spawns are running at once`): no queue, no `{ deny }`, so the mod queues. `isBackgroundEnabled: true`, `depth: 3`.                             |
| 4   | Agent type fields                                                              | `tools` holds (Bash refused when not listed); `omitClaudeMd` holds (no CLAUDE.md block); `effort` shows on `$.agent.list()`; `maxTurns: 2` stopped after two tool calls. Agents also get `SubagentHandback` and `advisor` beyond `tools`. Mod tools registered `isDeferred: false` are callable without ToolSearch. `Read`/`Grep` inside the session folder are `allow` with no prompt; outside it they are `ask`.                |
| 4   | How a run ends                                                                 | Normal: report `completed`, then `turn.complete` `reason: 'answer'` (its `answer` empty when the report went through `SubagentHandback`). `maxTurns` stop: indistinguishable from a normal end (`answer`, report `completed` with the engine's "ended without delivering a report" note); only the missing deposit tells. `TaskStop`: `turn.complete` `reason: 'aborted'` first, then report `stopped`. Event order is not fixed. |
| 4   | Model ids                                                                      | `$.agent.spawn({ model })` accepts only `sonnet`, `opus`, `haiku`, `fable` (anything else is a validation `{ deny }`), so a configured model id goes on the registered type.                                                                                                                                                                                                                                                      |
| 5   | `TaskStop` by agent id via `$.tool.call`                                       | Stops a mod-spawned agent (`Successfully stopped task`); `$.agent.list()` then says `killed`.                                                                                                                                                                                                                                                                                                                                     |
| 6   | `$.model.complete({ schema })`, direct API                                     | `isSchemaApplied: true`, valid JSON.                                                                                                                                                                                                                                                                                                                                                                                              |
| —   | Per-agent cost                                                                 | At `turn.complete`, `$.agent.list()` still holds the agent with `usage` and `cost.usd` (status may still read `running`).                                                                                                                                                                                                                                                                                                         |
| —   | Plugin data folder                                                             | `CLAUDE_PLUGIN_DATA` from `$.process.hookEnv()` is writable and reads back; `CLAUDE_CODE_SESSION_ID` is in the same environment.                                                                                                                                                                                                                                                                                                  |
| 1   | Spawns away from a main-loop hook                                              | A spawn from a subagent's `turn.complete` hook and one from a `$.clock.every` tick both start (depth 1).                                                                                                                                                                                                                                                                                                                          |
| 4   | A registered type's `model`                                                    | A full id (`claude-haiku-5-5`) runs. A bogus id spawns (an `agentId` comes back), then ends with `turn.complete` `reason: 'error'`, report `failed` with empty text, `$.agent.list()` `failed`, cost 0.                                                                                                                                                                                                                           |
| 4   | `disallowedTools: ['advisor']`                                                 | Not honored: the agent still lists `advisor`.                                                                                                                                                                                                                                                                                                                                                                                     |
| —   | `isEnd: true` on an accepted deposit (2.1.348)                                 | From `tool.run`, no model request follows; `turn.complete` still fires (`reason: 'answer'`) with the usage on `$.agent.list()`. The permission check answers `ask` for a mod tool, which a `tool.check` hook can allow, except in plan mode. There `next(e)` at `tool.call` resolves to `isError`, and the hook's own `{ result }` still answers the agent, without `isEnd`.                                                      |
| —   | A line comment on a pending review of an older commit                          | Lands on that line number of the PR's current head, not of the review's commit.                                                                                                                                                                                                                                                                                                                                                   |

Not probed, so handled defensively: `$.ui.view` for a mod-spawned agent is wired
to a pane press only (the one input it answers); the advisor tool is withheld
from the review's agents by `tool.offer`; a resume writes both a kept and a
session-keyed pointer, so either one surviving is enough; `/clear` stops the
run's agents itself; and structured calls behind a gateway state their shape in
the prompt and validate in code whether or not the schema applied.
