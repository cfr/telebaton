# Telebaton

A Telegram bridge for developing a local project with opencode, Codex CLI, and Claude Code.
Agents implement `PLAN.md` tasks, check each other's work, review changes, and apply fixes.
Telebaton runs the project's verification gate, tracks findings and repair commits, and exports
session logs and token usage. Agents and role defaults belong to the project; models can be mixed
across harnesses. See [DESIGN.md](DESIGN.md) for the architecture.

## Setup

Use Node 24 or newer. Node runs the TypeScript source directly; there is no build step.

```sh
git clone https://github.com/cfr/telebaton.git
cd telebaton
npm install
cp config.example.toml config.toml
```

Edit `config.toml` with the project path, Telegram bot token, and your numeric Telegram user ID.
It is gitignored because it contains the token. Only the configured user can control the bot.
One process may poll a bot token at a time; stop any other bot using it. Telebaton exits on a
Telegram `409 Conflict`.

Install and authenticate the harnesses you intend to use:

| Harness | Execution |
| --- | --- |
| `opencode` | Connects to its shared local background service; sessions also appear in its TUI. |
| `codex` | Uses `codex exec --json` and `exec resume`. Sign in with `codex login`. |
| `claude` | Runs Claude Code through the Anthropic Agent SDK. |

OpenCode loads provider plugins asynchronously. When validating a configured model variant,
Telebaton polls a missing model for up to nine seconds while the catalog loads.

Telebaton can start without a separate Claude Code installation and does not launch a Claude
process merely because the adapter exists. A Claude process starts only when a Claude session
gets a turn. The Anthropic SDK npm dependency is still required because it is imported at startup.
Saved sessions refer to configured agent names; keep those definitions while using the sessions.

The target project needs `PLAN.md` with a `## Next` list and `telebaton.toml` at its root.
The [example/ project](example/README.md) provides short starter versions of `PLAN.md`,
`CHANGELOG.md`, `AGENTS.md`, `MAINTENANCE.md` and `telebaton.toml`, with a working check/test gate.
Copy it into a separate repository or adapt its files to your existing project.
[example/telebaton.toml](example/telebaton.toml) includes all three harnesses, project commands
and every default prompt. Its role defaults use Codex; select other aliases to mix harnesses.
Adjust models and gate commands for your project.

## Configuration

Telebaton was previously named Conductor. Projects use lowercase `telebaton.toml`; legacy
`CONDUCTOR.toml` remains supported as a fallback. When both exist, `telebaton.toml` takes precedence.
Use `TELEBATON_CONFIG` for the local-config override and `telebaton-feedback` /
`telebaton-dispositions` for report fences. The legacy `CONDUCTOR_CONFIG` override is accepted
when the new variable is unset. Old `conductor-feedback` and `conductor-dispositions` fences are
also accepted so existing sessions and logs keep working; each reply must still contain exactly
one report block across both naming schemes.

The two configuration files serve different purposes:

| File | Contents |
| --- | --- |
| Telebaton's `config.toml` | Project path, Telegram credentials, state path and opencode URL. |
| Project's `telebaton.toml` | Gate, agents, roles, feedback rounds, commands and prompts. |

Each `[agents.<name>]` selects a `harness`, `model`, and unique `tag`. The name selects the agent
in commands; the tag prefixes replies and names logs. For opencode, model IDs use `provider/model`
and `variant` optionally selects a model variant. Claude and Codex accept optional `effort`.
Claude also accepts `permission_mode`; see the example and [DESIGN.md](DESIGN.md).

Roles reference those names. For example, using agents defined in the example configuration:

```toml
[roles]
implement = "glm"
feedback = ["glm", "dsf"]
review = "codex"
plan = "codex"
chat = "codex"
summary = "codex"
```

`implement` and `plan` are required. Set `review = ""` or omit it to disable automatic review.
`feedback` is optional: one agent name or an ordered list. `chat` defaults to `plan`; `summary`
defaults to `chat`. Commands can override the default
agent, for example `/next glm`, `/review codex`, or `/chat codex explain this subsystem`.

Gate entries run in order from the project root; the first nonzero exit fails the gate.
Use your project's verification commands; step names are arbitrary:

```toml
[gate]
check = "npm run check"
test = "npm test"
```

Telebaton reloads project configuration when commands such as `/next`, `/review`, and `/plan`
start. Existing sessions retain their selected agent. Restart Telebaton after adding command
names or aliases because Telegram handlers are registered at startup. Machine settings and code
changes also require a restart.

## Run and task flow

```sh
npm start
```

Set `TELEBATON_CONFIG` to use a different local config file. Console messages carry local
timestamps. Ctrl-C stops Telebaton and its managed project commands; a second Ctrl-C or a
15-second shutdown timeout forces exit.

The normal loop is:

1. `/next [agent] [id]` shows the selected `PLAN.md` item and asks for confirmation. Without an
   ID it takes the first item under `## Next`. The agent implements and commits.
2. Telebaton runs the gate after a committing turn. A failure goes back to the agent once;
   a second failure waits for you. A turn without a commit normally waits for your response.
3. Feedback agents check in the configured order. Actionable findings go to the implementer,
   which records dispositions and commits repairs. Telebaton gates those commits, then returns to
   the same checker session to verify the repairs before advancing. Rejections and deferrals are
   also assessed by that checker. Later checkers receive the findings, dispositions and gate evidence.
4. The review agent checks the combined result. `/fix [notes]` asks that reviewer to apply fixes
   and commit; Telebaton runs the gate again. Review fixes require your instruction, normally `/fix`.
   With automatic review disabled, the task finishes after feedback repairs have passed verification;
   `/review <agent>` still starts a manual review, for example `/review sol`.

`/next 272..280` runs an inclusive task range after one confirmation, with optional leading zeroes
on either endpoint. Omit the start with `/next ..457` to begin at the first item under "Next"
and include every task through `0457`. An optional agent works here too: `/next dsf ..457`.
Every number must appear exactly once under `PLAN.md` "Next". Tasks run in numeric order, each completing its gate and
configured feedback/review flow before the next starts. `/next dsf 0272..0280` uses that implementer
for the whole range; otherwise each task uses the current default. Task text is reread before
each start. Findings requiring `/fix`, incomplete reports, failed turns and failed gates hold the
queue until the current task is resolved. `/queue` lists the remaining queued tasks in the same
format as `/todo`, in execution order. `/status` shows the remaining queue IDs.
If PLAN.md renames or renumbers a queued task, the error shows the saved ID, the current entry
with that number, and any matching task name at another number. Check `/todo` and confirm a new
range to replace the queue; `/next` alone keeps the original saved IDs.

`/stop` pauses the queue as well as interrupting active work. `/continue` on the current queued
task resumes both that task and its queue; remaining tasks start automatically after the current
task completes its gate and configured checks. Continuing planning, chat or maintenance leaves
the task queue paused. If the current task is already complete, `/next` resumes the remaining
tasks without another confirmation. The queue survives restarts in a paused state, with the same
`/continue` and `/next` behavior. `/next cancel` clears future tasks without stopping the current
one. Starting an explicitly selected single task replaces the queue only after confirmation.
If a queued task's implementation session could not be created, `/next` retries that task and
preserves the remaining queue. It also recovers older saved startup failures with no task session.

`/abort` abandons the active implementation task or maintenance run. `/abort task` and
`/abort maintenance` select the target explicitly. It stops agent turns and their owned jobs,
including a running implementation gate, and clears that target's remaining queue.

For implementation tasks, `/next` saves a Git checkpoint before starting the agent. Aborting
undoes the task's commits and restores the original staged, unstaged and non-ignored untracked
files, including the original `PLAN.md` and `CHANGELOG.md`. New non-ignored task files are removed.
Uncommitted manual edits made after task start are also discarded. Ignored build output and the
configured log/state directories are retained; those directories must be separate from the
project root. Independent chat and planning sessions remain available, but an active planner
must settle before rollback.
Rollback affects the local repository; it does not reverse pushes or deployments.

Abort refuses a switched branch, unrelated commits made outside recorded task turns, or unknown
running work. It waits until owned work settles and shows blockers in `/status`. `/abort cancel`
cancels a pending abort before rollback starts, leaving the task stopped. Once rollback starts,
`/abort` retries any interrupted cleanup; a restart resumes the saved abort without another model
turn. Older/adopted tasks without a starting checkpoint need manual rollback.

Task logs and findings are archived under `<logs>/aborted/<task>-<unique-id>/`, and a Git recovery
snapshot is saved under `refs/telebaton/aborts/`. `rollback.json` in the archive records the starting
checkpoint and recovery ref; `git show <ref>:<path>` reads a saved working file. Native harness
history may remain, but the task's Telebaton sessions are removed and cannot be continued.

For maintenance, abort removes the active session and queue without resetting project source.
The campaign manifest, frozen baseline, completed reports and exported logs are retained. A new
`/maintenance <chunk> [agent]` can start a fresh attempt at an unfinished chunk.

Implementation tasks get a tracked temporary directory under
`<system-temp>/telebaton-tasks-<state-hash>/<unique-id>/`. Implementation, feedback, review,
repairs, handoffs and the verification gate share it. `/status` shows its path. Codex, Claude and
gate processes receive `TMPDIR`, `TMP` and `TEMP` pointing there. OpenCode uses a separate service,
so its prompts explicitly require exporting those variables in shell commands and putting copied
builds, probes, captures and Chromium profiles in the task directory.

Telebaton removes this directory automatically after the task completes its full workflow or an
abort finishes. Paused, failed and interrupted tasks retain it across restarts. Cleanup waits for
owned agent work, gates and live process references to stop; registered Git worktrees inside the
directory also defer removal. Deferred cleanup is retried and reported without repeating model
turns. Process-reference checks currently require Linux `/proc`; unavailable checks retain files.
Reports, transcripts, usage records and project files remain outside this cleanup. Agents must put
evidence needed after task completion in their report or durable project logs.

Only directories allocated and recorded by Telebaton are removed. Existing shared `/tmp/opencode`
files and hardcoded paths outside the task directory are not attributed by guessing which files
appeared during a session. Independent planning/chat sessions do not share a task's temporary files.

`[flow] feedback_rounds` defaults to the number of feedback agents; `0` skips feedback. Each step
includes the initial check and any repair verification turns in the same checker session. Those
verification turns keep the same round number. Open findings go back to the implementer and are
verified again after the applicable gate passes. Answers without commits also return to the checker
to assess rejections or deferrals. Accepted deferrals remain resolved while their platform is unavailable.
A clean result advances to the next listed agent, skipping consecutive duplicate entries. If more
rounds are configured than names, the last agent repeats. `/feedback [agent]` adds a check manually.
For example, `feedback = ["glm", "k3", "sol"]` with `review = ""` gives each model its own
check, repair and verification step. Malformed verification reports get one correction turn before
pausing, and `/continue feedback` resumes a failed or interrupted verification.

Agents follow the project's instructions for commits and for moving completed tasks from
`PLAN.md` to `CHANGELOG.md`. Telebaton does not edit those files. Gate output, commit summaries,
and diff statistics are posted to Telegram as text. Attachments are sent only on an explicit
`/diff` or `/log <path>` request. Long messages show their beginning and ending, preserving the final verdict;
`/log` exports the full session locally and lists its path. Task prompts are shown as
collapsed quotes so you can inspect what the agent received. Maintenance messages show concise
progress and result summaries; their full prompts and replies remain in the local transcripts.
Implementation, review and planning prompts instruct agents to write commit messages to a file
with real line breaks, validate the co-author trailer, and use `git commit -F`. This avoids
literal `\n` sequences in quoted `-m` arguments. Earlier commits are not rewritten.

## Commands

| Command | Purpose |
| --- | --- |
| `/next [agent] [id]` | Start the next or specified task, with confirmation. |
| `/review [agent] [id]` | Review the current task or adopt work done outside Telebaton. |
| `/fix [notes]` | Apply review fixes in the reviewer session. |
| `/feedback [agent]` | Run another feedback check. |
| `/skip` | Skip the current feedback checker, then continue or finish if automatic review is disabled. |
| `/continue [role] [notes]` | Resume the latest activity or selected role, and its task queue. |
| `/gate` | Verify the focused implementation/review session's commits and continue the flow. |
| `/recover` | Resume a saved successful-gate transition and retry pending notifications. |
| `/todo [id]` | List Next items or show one in full, without an agent. |
| `/queue` | List remaining queued tasks in execution order, using `/todo` summaries. |
| `/plan [agent] [topic]` | Start or continue planning. |
| `/plan done` | Write agreed items and commit `PLAN.md`. |
| `/plan stop` | Alias for `/plan done`. |
| `/maintenance init R01 [agent] [focus]` | Generate a maintenance review campaign and chunk list. |
| `/maintenance R01.01[-R01.05] [agent]` | Review one chunk or an inclusive range sequentially, read-only. |
| `/maintenance` | Resume the saved review queue. |
| `/maintenance edit R01 <notes>` | Revise the generated campaign before reviews begin. |
| `/maintenance retry R01.01 [agent]` | Start a fresh attempt, retaining previous artifacts. |
| `/maintenance status`, `/maintenance cancel` | Inspect review progress or clear future reviews. |
| `/chat [new] [agent] <message>` | Start or continue a separate read-only chat. |
| `/chat stop` | Close that chat; its log stays. |
| `/summary [role] [agent]` | Ask a fresh read-only session to summarize a session log. |
| `/status` | Show the task, running/pending work, sessions, and last gate. |
| `/stop [implement\|feedback\|review\|chat\|plan\|maintenance]` | Interrupt and pause the active agent, or only the explicit target. |
| `/abort [task\|maintenance]` | Abandon the session/queue and restore an implementation task's starting state. |
| `/abort cancel` | Cancel an abort before rollback begins; leave the task stopped. |
| `/agents` | List configured agent aliases and models. |
| `/usage` | Read account quotas, reset times, and available API balances. |
| `/roles` | Show configured role defaults and current task assignments. |
| `/roles <role> <agents...>` | Edit role defaults while idle; `/roles review ""` disables automatic review. |
| `/swap <agent1> <agent2>` | Exchange two uniquely assigned role defaults. |
| `/agent <alias>` | Hand off the current task's focused role, then wait for `/continue`. |
| `/log [path]` | List/export session logs, or send a saved log/report as an attachment. |
| `/diff [hash]` | Send the current task's committed diff, or a single commit's patch. |
| `/help` | Show commands, including configured project commands. |

With no role, `/continue` resumes the latest implementation, feedback, review, planning, chat or
maintenance activity. The target is saved across restarts and shown as `continue` in `/status`.
Optional notes go to that target; an explicit role overrides it.

Roles accepted by `/continue` are `implement`, `feedback`, `review`, `plan`, `chat`, and `maintenance`;
`/summary` accepts `implement`, `feedback`, `review`, `plan`, and `chat`. Plain text goes to the
focused task session. Reply to an agent's Telegram message to reach that session directly.
Markdown replies are rendered as Telegram HTML, with plain-text
fallback. Telegram message network and API errors get eight retries after the initial attempt, waiting
1, 2, 5, 10, 20, 30, 60 and 60 seconds (about three minutes plus request time). Rate-limit
responses honor Telegram's longer `retry_after` delay. Long polling uses its own retry handling.
Requests time out after 60 seconds. Document uploads are not resent after network or API errors
because the attachment may already have arrived; explicit 429 rate-limit rejections still retry.
An unconfirmed attachment is saved under `attachments/` beside the state file (normally
`state/attachments/`). A best-effort warning includes the local path, and the task continues
without waiting for that warning. Normal task, gate, planning and configuration flows never
upload files. Gate and command logs stay local; role-change diffs appear inline before confirmation.

`/diff` sends changes from the current task's implementation-session start commit to the current
HEAD (using the review-session start if there is no implementation). Without a current task it
sends HEAD's commit patch. `/diff <hash>` sends only that commit's patch and also supports an
abbreviated commit hash. This read-only command can be used while an agent or gate is running.
Uncommitted edits are not included. For example, `/diff bce0e28` requests that repair commit.

## Planning, chat, and summaries

Planning may read the repository and edit only `PLAN.md`. `/plan done` asks the agent to commit
that file; Telebaton shows the changes, warns about other touched files, and offers keep/undo.
`/plan stop` follows the same flow. `/stop plan` interrupts a running planner.
Planning prompts explicitly limit PLAN.md-only validation to Markdown formatting/checking and diff
inspection. Builds, test suites, and the full gate run only when explicitly requested, including
when continuing an existing planning session or using custom project prompts.
While task work or its gate is running, planning turns are read-only and `/plan done` waits.
New commits are listed at the next planning turn so the planner can reread the plan. Planning
survives `/next` and has its own session.

Chat is a separate read-only session that can run alongside task work and also survives `/next`.
Claude uses plan mode with edit tools refused; opencode uses its `plan` agent; Codex uses the
read-only sandbox. `/chat new` starts a fresh session. Replies to chat messages reach it, while
ordinary text keeps going to the task.

Summaries use a fresh read-only session to read an exported log. They use `roles.summary`, default
to the running session or otherwise the focused session, and do not disturb it. Summary sessions
are not retained for later conversation.

## Maintenance review campaigns

`/maintenance` discovers maintainability improvements and produces reports for later planning.
It uses one active session and the normal task busy lock. It does not replace the current task,
run its gate, implement findings, or schedule work. Agents use the adapters' read-only modes;
Telebaton writes the campaign documents, reports and transcripts from their replies.

Start by generating a chunk inventory:

```text
/maintenance init R01 codex
```

If the project root contains `MAINTENANCE.md`, `init` automatically uses it as the default
campaign-generation template, including with a custom `[prompts] maintenance_init` prompt.
Copy [example/MAINTENANCE.md](example/MAINTENANCE.md) into your project for a short starting point.
Its contents are saved with the generation session and reused for edits and interrupted/resumed
generation, even if the live template changes. Optional command focus supplements the template,
for example `/maintenance init R01 codex Focus on tests and fixture ownership`. The generator adapts
reviewer policy inline into the campaign so snapshot reviewers do not depend on the live template.
Projects without `MAINTENANCE.md` use the configured/built-in generation prompt as before.

The agent defaults to `roles.plan`, inspects source, tests, contracts and pending work, and returns
`wlog/R01.md` (under the configured `[logs] dir`). The document has shared review instructions,
exclusions, a summary table and detailed chunk sections. Each chunk should fit one review session
with its callers and tests. Telegram shows a brief summary, the available chunk range, chunk IDs
and titles, and the saved path. Full scope descriptions stay in the campaign document.
Reply to the generator's message to refine it, or use
`/maintenance edit R01 Split the editor chunk by responsibility`. Revisions preserve the preceding
document; an existing document is never overwritten by a new `init` command. You can also author
the campaign directly:

```markdown
# R01 — Maintainability review

## Shared constraints
Preserve behavior. Read AGENTS.md and relevant contracts. Inspect related tests.

## Chunks

### R01.01 — Greeting behavior
Primary paths: src/greet.js, test/greet.test.js. Inspect input handling and its tests.

### R01.02 — Verification tooling
Primary paths: package.json, telebaton.toml. Inspect the check/test scripts and AGENTS.md contracts.
```

Use full chunk IDs in second- through sixth-level headings, with shared instructions before
the first chunk. Campaign IDs have two to four digits (`R01`); chunk numbers have two to four
digits (`R01.01`). Every chunk needs a scope description and a unique number.

```text
/maintenance R01.01-R01.05 codex
/maintenance R01.01..R01.05 glm
/maintenance R01.01...R01.05 opus
```

All range spellings are inclusive and ascending, with full endpoints in the same campaign.
Every selected chunk must exist exactly once before any session starts. Single chunks work too.
Omitting the agent uses `roles.plan`. Each chunk gets a fresh session, and the range runs
sequentially. A second reviewer runs after the first range finishes. Completed chunk/agent pairs
are skipped, with their report paths shown; `/maintenance retry R01.01 codex` explicitly starts another
attempt. Retrying a failed queue head retains the rest of that range.

The first actual review freezes the entire campaign document and current HEAD, creates a detached
worktree under `maintenance/R01/source/` beside the state file, and records a tracked-file inventory.
Reviews inspect committed source only; uncommitted live changes are excluded. All subsequent chunks
and reviewers reuse that baseline and scope, even if live implementation advances. Campaign edits
after freezing are refused; use a new campaign for changed scope. Telebaton refuses a changed review
snapshot. Review prompts forbid reading other reports or the live implementation tree, so initial
reports remain independent. Reports are written to the live project's log directory, outside the
snapshot. Do not place campaign report artifacts in the source baseline.

Reports use configured agent tags, for example `wlog/R01.01-glm54.md` when `glm` has `tag = "glm54"`.
A tag such as `reviewer` instead produces `R01.01-reviewer.md`.
Each report records the baseline, scope hash, resolved agent/model and session, coverage, evidence-backed
findings, investigations and examined areas where no change is justified. No findings is valid;
missing required sections or the final completion marker is an incomplete review. Validation notices
name missing sections and distinguish missing, malformed, wrong-chunk and misplaced completion markers.
When only the marker is missing, an otherwise successful review gets one automatic correction turn
in the same read-only session. The agent must return the whole report and confirm that review is
complete; Telebaton never appends the marker itself. The original reply is retained as
`R01.01-<tag>-attempt-N-uncorrected-reply.md`. The correction budget survives restart and manual
continuation; a fresh `/maintenance retry` attempt gets a new budget. Missing sections, incorrect
markers and provider failures pause immediately. A failed correction also pauses the range.

Full transcripts, usage, raw replies and completed reports are retained as
`R01.01-<tag>-attempt-N-*` artifacts.
Generation artifacts use `R01-init-<tag>-attempt-N-*`. Final report paths are updated only after
a successful, complete review; failed retries preserve the previous report.
Telegram shows a short summary and finding IDs/titles, with the saved path in a code span.
Full evidence, descriptions, coverage and validation proposals stay in the report. Range start,
completion, pause and status messages include the selected range, current position and remaining
queue; the original selection persists across restart and resume.

Failures and remaining incomplete replies pause the range. `/continue maintenance [notes]` resumes the same
session; `/maintenance` also resumes a saved queue or failed startup. `/stop` pauses and interrupts
the active review; `/stop maintenance` or `/maintenance stop` targets it explicitly. `/maintenance cancel`
clears future chunks without interrupting the current one. `/status` and `/maintenance status` show
progress, and `/log` exports the active transcript. Restart leaves the queue paused, follows any
surviving turn through completion, and preserves successful artifacts. Pending owned work or an
unknown status blocks other task phases until it settles; a failed provider is never silently
replaced. Baseline worktrees remain available for retries and evidence inspection.

Use the existing planner to consolidate reports and select a small implementation batch:

```text
/plan codex Read wlog/R01.01-codex.md and wlog/R01.01-glm54.md. Recheck against current code, merge duplicates while preserving finding IDs, and discuss proposed tasks before editing PLAN.md.
```

`/plan done` remains the explicit step that writes and commits agreed tasks. Cross-verification
is manual in this version. `[prompts] maintenance_init` and `maintenance` customize generation and discovery;
the read-only and output contracts are appended even with custom prompts.

`/log <path>` sends the complete saved file as an attachment, for example
`/log wlog/R01.01-codex.md`. Absolute paths, project-relative paths and bare filenames from the
configured log directory are accepted, including paths copied with code ticks or quotes.
Files in command-log and saved-attachment directories beside the state file can also be requested
by path. Paths outside those log directories, including escaping symlinks, are rejected.
The command works while an agent runs. `/log` without a path continues to export and list logs
without uploading them.

## Account usage

`/usage` reads current account limits without starting a model turn. It works while a task runs,
groups aliases sharing a provider account (for example, `sol terra luna`), and prints percentages
used with reset countdowns. Repeated concurrent requests share one query;
the next request fetches fresh values. It does not write quota snapshots to task logs.

Supported readers:

| Provider | Report |
| --- | --- |
| Codex | Every reported quota bucket, with window durations and reset times from the account API. |
| GLM Coding Plan | Credit quota windows, typically five-hour and weekly. |
| Kimi Coding Plan | Reported five-hour, weekly, and monthly windows (monthly uses the code quota). |
| MiniMax Coding Plan | Reported rolling and weekly percentages. |
| DeepSeek | Prepaid balance in the account currency. |

Only periods and reset times returned by the provider are shown. Claude Code agents are omitted.
Other unsupported providers and failed queries say `unavailable`, while other providers still
display their results. Kimi counters take priority over duplicate ratio fields
that some gateways return as zero. Provider quota formats can change; unrecognized responses are
reported as unavailable.

OpenCode readers reuse active API-key credentials from `opencode auth export` against the
configured service. Keys and raw error bodies are never included in the report. Codex uses its
existing CLI login through the documented
[`account/rateLimits/read`](https://learn.chatgpt.com/docs/app-server#6-rate-limits-chatgpt) method.
No new login or configuration is needed when these credentials are already available.

## Project commands and aliases

Commands in `[commands.<name>]` run when you send them, independently of agent tool calls.
For example:

```toml
[commands.serve]
cmd = "tools/serve"
description = "start the development server"
background = true
ready = "listening"
aliases = ["server"]
```

`/serve` and `/server` control the same process; either name accepts `stop`. Aliases appear in
help but are omitted from the command menu. Text after a command is appended to its shell command.
Names and aliases accept lowercase letters, digits, and underscores, starting with a letter
(for example, `/serve2` or `/deploy_prod`).

`confirm = true` adds a confirmation button. One-shot commands wait for agent/gate work to be
idle and report exit status and output. Background commands return their status when sent again;
`ready` is an optional output regex used to report readiness, otherwise output is sampled after
five seconds. Concurrent starts of the same background command are refused. Telebaton tracks
both one-shot and background commands, stops their process groups on exit, and reaps leftovers
at startup using PID records. Descendants that ignore the stop signal are killed after a grace
period. Logs and PID records live under `commands/` beside the state file.

## Pending work and recovery

Workflow notifications are saved in the state file and delivered in order by a background outbox.
Telegram failures leave them queued for retry while task processing continues. After the API's
request retries finish, the outbox waits 30 seconds before trying again. `/status` includes the
pending notification count. Pending deliveries survive a restart. A timeout or process exit after
Telegram accepted a message can cause that message to be delivered again.

A successful gate saves its pending workflow transition before advancing to feedback, review, or
completion. If that transition is interrupted, `/recover` resumes it without rerunning the gate or
prompting the implementer again. Recovery requires the same task, session, commit, gate commands,
and a clean worktree, with no unfinished implementation, feedback, or review work. A stale gate
requires `/gate` to verify the current work. `/recover` also retries queued notifications and
recognizes older repair state left behind when a successful gate's notification failed. Saved
transitions are announced at startup and remain available for explicit recovery.

`/roles` prints defaults with space-separated feedback agents, such as `feedback: glmf dsf`.
Current-task swaps appear as `implement: k3 -> sol` or `feedback: 1/2 — glmf -> sol`.
Use `/agents` to find the configured aliases. For example:

```text
/roles implement sol
/roles feedback glmf dsf
```

Role edits require an idle workflow and no unfinished task, including a stopped task. They update
only the selected assignment in the tracked `telebaton.toml`, show the diff, and offer **commit**,
**keep** (uncommitted), or **discard**. Kept role changes can be combined: change the implementer,
choose keep, then change feedback and choose commit to commit both. Discard restores the state
before the latest request, retaining earlier kept changes. Uncommitted edits outside role defaults
must be resolved first; committing role changes excludes unrelated staged work. Normal configuration
inheritance still applies, and an explicit `[flow] feedback_rounds` remains unchanged.

`/swap glm k3` exchanges their configured assignments in one edit, with the same idle-workflow
checks and commit / keep / discard choices. Each alias must occur exactly once across effective
roles, including feedback positions and inherited chat/summary defaults. Missing or ambiguous
assignments are rejected with their locations. Other feedback entries retain their order.

During a task, `/agent sol` stops the focused session and its owned work, then creates a fresh
session for that role. It preserves the task base, commits, uncommitted files, feedback round,
gate evidence and pending finding dispositions. The handoff includes recent conversation and
old transcript paths; no model summary is required. Terminal child failures transfer as failures
for the new agent to handle; running sessions, shell jobs and queued work must settle first.
The old session and logs are archived, and repeated swaps keep separate transcript/usage files.
The new agent waits for `/continue` before spending tokens. Defaults remain unchanged. Swapping
the first feedback checker leaves the rest of the configured sequence in place.

An idle parent session can still have background work. For opencode, Telebaton checks shell jobs,
subagents and their descendants, queued inbox work, and completion processing. It waits until
notifications are delivered and the parent has processed them and become idle again. Foreground
subagent results can acknowledge completion inline.

The gate, a new task, and another feedback/review session cannot start while this work is pending.
`/status` names the outstanding work. Telebaton rechecks every two seconds without sending model
prompts. Failed status lookups hold the workflow as unknown; they never imply that work finished.
Turn failures are reported even while this barrier is held. Failed OpenCode children show their
provider error and HTTP status in pending-work messages and `/status`, rather than appearing to
still be running. Failure details survive restarts; polling does not repeat the same turn alert.
`/continue <role>` can send instructions to the same waiting session.
For failed OpenCode children whose completion notifications never arrived, the next parent
prompt includes their recorded failures. Telebaton records delivery of that prompt and releases
those failure waits only after the parent finishes successfully. It does not treat the children
as successful, retry them automatically, or ignore their running jobs and queued work.

`/skip` interrupts the current feedback checker, waits for its pending work to settle, and
advances exactly one feedback step. It also works on a stopped or incomplete feedback report.
Implementation, pending repair dispositions and final review cannot be skipped. Skips persist
in state and appear in `/status` and later checker prompts as skipped, never as clean checks.

`/stop` also reaches an idle agent waiting on background work. For opencode it interrupts the
parent, terminates its owned shell jobs (including jobs from discovered descendants), then
interrupts again in case cleanup woke the parent. Unrelated jobs are left alone. Remaining
subagents or queued work still hold the barrier; stopping does not automatically advance the task.
When a stopped shell leaves a cancellation notification queued, Telebaton archives its text in
saved session state before removing that notice from OpenCode's inbox. The next prompt reports
the cancellation as unfinished validation and instructs the agent not to repeat the workload
automatically. User messages, child-agent results and other inbox entries still hold the barrier.

Child IDs, message cursors, and waiting turns persist in state. Startup also rediscovers work
from opencode's durable transcript. If an unexpected writer resume overlaps another phase,
automation pauses. After pending work settles, `/gate` verifies the current tree and restarts
feedback; an older green result does not clear the conflict.

After a restart, saved OpenCode task, planning and chat sessions are paused and interrupted,
including their owned shell jobs. OpenCode can automatically wake a session after its own restart
or a background result; Telebaton interrupts those wakeups until `/continue` authorizes work again.
`/status` shows which sessions require continuation. Continuing a task releases its existing
implementation, feedback and review sessions together, after checking that owned jobs have stopped;
planning and chat require their own continuation. Completed tasks are shown as complete without
a continuation prompt, while their saved sessions remain guarded against automatic wakeups.
`/stop feedback` (or another explicit role) also keeps that session paused across later wakeups
and restarts. This guard requires Telebaton to be connected; it does not disable OpenCode's
recovery while Telebaton is offline.

Claude turns are reported as interrupted because their SDK process stops with Telebaton. Graceful
shutdown stops managed Codex process groups, including chat and summary sessions. After a crash,
persisted Codex process groups remain pending while alive; `/stop` ends them before `/continue`
resumes the saved thread. Recovered processes are signalled only when their recorded identity
matches; unknown ownership keeps the session blocked. Codex exec does not expose detached-job
notifications to this adapter.

## Findings and verification

Telebaton appends validation guidance and report contracts even when project prompts are overridden.
Agents should demonstrate a regression failing without the fix, test real caller paths across
components, and exercise maximum supported bounds. If a demonstration is impractical, they must
explain why. These instructions help reviewers assess evidence; a green gate alone does not prove
test quality.

Telebaton owns the full gate after commits. Checkers receive its SHA, commands, result, time, and
log path, plus whether it still matches the current tree. They should use that evidence and
focused experiments instead of repeating a green full gate on unchanged code.

Feedback and review return a readable report plus one fenced `telebaton-feedback` JSON block:

```telebaton-feedback
{
  "verdict": "findings",
  "findings": [{
    "key": "routing",
    "category": "bug",
    "summary": "Queued messages are dropped",
    "location": "queue.js:234",
    "evidence": "An older asynchronous completion clears a newer queued message"
  }],
  "verifications": []
}
```

The reply ends with matching `VERDICT: findings` or `VERDICT: clean`. Categories are `bug`,
`test_gap`, `docs`, and `process`. Telebaton assigns IDs such as `0169-F01`. `relatedTo` links a
coverage gap to its bug; `duplicateOf` identifies a repeated finding. Both can reference a local
key or an existing ID. A clean report has no new, reopened, or unresolved actionable findings.

Checker prompts include a checklist of pending claimed fixes and a separate mapping of duplicates
to their originals. For example, if `0295-F08` duplicates `0295-F04`, assess `0295-F04` and omit
`0295-F08` from `verifications`. Duplicate chains resolve to the original; `relatedTo` findings
remain separate and each pending related fix needs its own assessment. Summaries show
`verification follows 0295-F04` for a duplicate, rather than a separate pending verification.
Submitting a duplicate verification is rejected with the original ID and correction instructions;
evidence is never silently transferred between IDs.

The implementer, or reviewer answering `/fix`, records a disposition for every requested ID:

```telebaton-dispositions
{
  "dispositions": [{
    "id": "0169-F01",
    "status": "fixed",
    "reason": "Changed routing; the regression fails without the fix"
  }]
}
```

Dispositions are `fixed`, `rejected`, or `deferred`, with reasons. Fixed claims are linked to actual
repair commits. A later checker separately assesses them in `verifications`, using `id`, `status`
(`verified`, `open`, or `accepted_rejection`), and `reason`. Verification requires a different
session and a SHA containing the fixing commits. A clean verdict alone does not verify repairs;
fixes made through `/fix` remain pending verification until another review checks them.

Malformed or incomplete reports get one correction turn, then pause. Partial JSON is not applied;
the raw reply remains recorded as pending. Retry budgets survive restarts. Use `/continue feedback`,
`/continue implement`, or `/continue review` to finish the corresponding report. `/gate` cannot
advance while dispositions are incomplete.
Repair and correction prompts include a disposition example with every actual requested finding
ID, so agents can fill in statuses and evidence without substituting placeholder IDs.

## Logs, usage, and state

The local `state` setting defaults to `state/state.json` beside Telebaton's config. Keep that state
directory to resume sessions and preserve finding history. Related directories such as `findings/`,
`codex/`, and `commands/` are stored beside the state file.

Project logs default to `wlog/`, configurable through `[logs] dir`:

| File | Contents |
| --- | --- |
| `<task>-<tag>.md` | Implementation transcript. |
| `<task>-feedback-<tag>.md` | Feedback transcript. |
| `<task>-review[-plan]-<tag>.md` | Review and fixes; `-plan` when review also touched `PLAN.md`. |
| `<task>-plan-<tag>.md`, `<task>-chat-<tag>.md` | Planning and chat transcripts. |
| `<log-basename>.usage.json` | Exact token counters and measurement provenance. |
| `<task>-findings.md` | Ledger summary, reports, session links, and checker outcome counts. |
| `<task>-gate.log` | Gate history, including SHA, commands, result, duration, and full output. |

Planning/chat names without a current task use a date; names are tied to the task when the session
opens. New planning/chat sessions get numeric suffixes if a filename is already taken.

The canonical ledger is `findings/<task>.json` beside Telebaton's state file. It preserves source
model/role/session/SHA, stable finding IDs, relationships, dispositions, repair commits, and
verification history. Markdown summaries are regenerated from it, including by `/log`. Related test
gaps and duplicates are counted separately from defect groups. Historical logs are not backfilled.

Markdown token totals are rounded. `.usage.json` preserves exact reported counts and turn indices;
`unmeteredTurns` marks missing usage data. Cached input is separate from uncached input, and output
includes reasoning where reported by the harness. Codex reports cumulative thread counters on
resume. Telebaton subtracts the previous snapshot before recording each turn, preserving raw
counters and marking the accounting as `thread-delta`. Counter resets start a new accounting
epoch. Its model-step count and maximum single-request context remain unavailable (`null` in
JSON). Turns without a completion record remain unmetered; a later cumulative delta can include
intervening activity.

Saved Codex sessions are normalized on resume and export. To rebuild historical saved usage,
Markdown token lines, and sidecars, preview the changes with:

```sh
node tools/rebuild-codex-usage.ts --state-dir state/codex --logs ../project/wlog
```

Add `--write` to apply. The tool skips running sessions and logs whose content differs from saved
transcripts, checks for concurrent file changes, and preserves other harnesses. Legacy counters
reconstructed from saved usage are marked `rawReconstructed`.

## Codex permissions

Read-only turns deny escalation. Writable turns use the workspace-write sandbox with on-request
approvals routed through Codex's automatic approval reviewer. This allows approved Git operations
on the protected `.git` directory while keeping denied operations blocked. Exec cannot relay
interactive permission prompts to Telegram; questions in agent replies can be answered next turn.

## Checks and current limits

```sh
npm run check  # TypeScript
npm test       # Node test runner
```

Telebaton is a prototype. Current limits include:

- `/stop` does not interrupt the verification gate; `/abort task` stops it and rolls back the task.
- Provider failures require `/continue`; they are not retried automatically. Report-format
  correction retries and pending-work status rechecks are separate mechanisms.
- The planner's `PLAN.md`-only write rule is checked after the turn rather than enforced as a
  file-specific permission boundary. Planning during task work is read-only.
- Tool output in exported transcripts is not shortened.
- Pending subagent/inbox inspection currently depends on opencode's v2 API; other adapters do not
  expose the same detached-work lifecycle.
