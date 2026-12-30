# Gotchas Muster cannot enforce

Traps from the first pilot projects (2026-09) that stay judgment. Anything that became code is gone from this list: cwd checks, launch order, session ids from Herdr, proof of delivery, the silence check, tool allowlists, pane ownership, temp-dir state, the heavy-job lock, and landing as the bot.

- Launch and fork start Pi with the work message in argv (long text uses a private `@file`); only `exec sh <private launcher>` is typed. Restore sends a message only for an explicit `prompt` or `brief`; saved restore argv never carries it. Names are set after detection for display, never delivery; a refused rename reports the holder without stealing.
- Remote startup failures retain a private per-launch stderr log under the worker's Git metadata (`muster-launch/launch-*`, or `.pi/muster/launch-*` for a non-Git cwd); inspect the error and row events before retrying, even when the pane has disappeared.
- The immediate launch receipt contains no delivery proof. The result arrives as Rat King mail from `muster/launcher`; if that mail fails, `project_status` shows the result line for a day. Pi turn records wake the current owner on done, blocked and crashed; no worker pane watch is needed. A dead launch job is marked failed by `project_status`, never re-spawned automatically. Inspect the named log before retrying.
- An unproven launch result includes a single repair call; first-turn proof waits up to 90 s and rejects paste markers and assistant errors. Read the pane and session first; a prompt already working must not be sent again. A current-code desk must restart after an update to use the new launch behavior.

- Restore reads the session's latest model and thinking changes; explicit overrides win. If context/window evidence is unavailable, the receipt warns and proceeds: verify the target window before sending the next turn.

## Bridge lanes (`pi-claude-bridge`)

- Prompt capture fails closed on wakes. A Rat King, pi-until, or `sendMessage` wake skips `before_agent_start`, so the bridge must match Pi's live prompt to one it recorded on a user turn. After a `/reload` or restart that changed tools, rules, skills, or custom sections, nothing matches, and every wake ends with `stopReason: error` and 0 tokens until an ordinary user message refreshes the capture. A lane woken only by timers never gets that message. `project_status` types that message into its own stuck lanes and shows others' as `⚠️ stuck`; `agent_launch action=restore` sends it with the work prompt.
- A spent quota ends every bridge lane's turn and nothing resumes them. After the reset, re-prompt each lane. Switch accounts near a limit. Before opening Opus lanes, read and cite `~/.local/state/muster/fleet-capacity.md`: a pool near its 7-day limit is an alarm to weigh against the lane, not a wall, and a critical lane may still need Opus.
- Mid-turn compaction continues on a fresh Claude Code process and loses the prompt cache about 58% of the time. The cold first turn after compaction often runs without tools until the bridge's listing gate covers every fresh query. Lowering a compaction threshold on live lanes makes every lane above the new line compact on its next turn at once; stagger the change.
- Opus lanes near 975k fail one request with "Prompt is too long". Per-role `--compact-at` and Pi's own reserve keep them far below; a launch above 400k says so in its receipt.
- The bridge cannot run inside pi-subagents children.
- Bridge workers' own `until` wakes often fail to resume them. Workers run suites and deploy rungs in the foreground with a long bash timeout.

## Talking to lanes

- To park a lane, use `lane_open open: false`; `lane_close discard: true` drops proposed work from the backlog without counting it as finished work.

- Messages deliver when the recipient's turn ends. Prompt a live Pi worker with mail: `herdr_agent prompt` routes through Rat King for its owning session and proves life with a working turn record. A queued result means the busy worker has not started the mailed turn; do not type a duplicate into its pane.
- Address agents by `<project>/<row>` through Muster's Comms tools; the alias follows rebinds. Never keep a cached session id. Rat King addresses rows by `<project>/<row>` name, never a session id.
- Chatty messages drown owners: in one pilot, 34 of about 985 messages were results. FYI, progress and done go to `owner_note`, not the Rat King tool. Questions go to `owner_note kind=question`; answer with `ratking reply` and the message id.
- Never tell a worker to `/quit`. In a tiny pane it arrived as the chat message "quit". Close the pane after sign-off with `agent_close`. With current Bellwether pane-close bus support, Muster retires the owner's matching watches before closing and reports `watches retired: <ids>`. On older Bellwether, cancel watches first with `herdr_watch action=cancel`, including named targets; fallback receipts name candidates, not confirmed live watches.
- Pi 0.79.10 (Muster's development pin) ignores `triggerTurn: false` while streaming: `sendCustomMessage` queues default delivery as steering, including at `agent_end`. Custom cards become user messages at the model boundary, so the bridge sees prompt input, not the trigger flag. Newer fleet Pi explicitly keeps non-triggering streaming messages out of steering. Check the desk's loaded Pi version before blaming the bridge. Self-post suppression removes our own cards before either path; foreign delivery is unchanged.

## Heavy jobs and fleet gates

`muster-heavy` is on PATH in Muster-launched agents and the loaded owner's shell; otherwise run `node <pi-muster>/bin/muster-heavy.ts`.

- Use `muster-heavy gate --wait 1200 -- <cmd>` for worker and owner gates. Fleet-compute owns routing and queueing. Pass `--host flagg` for host-bound checks. Commit first or pass `--tree <git write-tree SHA>`. Keep `pack:check` and `smoke` local. Unset old deploy-window and grant environment variables for the unchanged `gate` entrypoint.
- Installed fleet-compute owns landing gates: its receipt decides success, including gate exits 2 or 75. A lost run (`exit: null`) fails closed. The private index and committed tree must match the receipt.
- Local `muster-heavy -- <cmd>` registers and starts immediately. It has no admission, slots, grants, queue, exclusive holds or caps. Old flags and admission environment variables do nothing and produce one ignored-settings line. Do not rely on them to serialize a deploy.
- `status --json` lists live jobs and tree CPU/RSS. Its legacy slot fields retain spare capacity. The configured memory floor (default 16 GB) remains available to fleet placement, not local admission. Available memory includes reclaimable macOS pages or Linux `MemAvailable`. `report --since 24h --json` groups finished and lost jobs by repo and command. Peak RSS is sampled every five seconds; final CPU-seconds use process accounting when available and sampling otherwise. A dead job without an exit is marked lost on the next status/report pass.

## Workers and the fence

- Bump `CATALOG_WRITER_SCHEMA_VERSION` in `src/store.ts` whenever persisted fields are added (including nested fields); the write fence requires every writer to have loaded fence-aware code, so restart pre-fence sessions before relying on it.

- In `rift-merge`, clones follow the source's local branch, even behind origin; check the launch base note, and set `lane_open base` to override it (detached sources retain the script default).

- If the repo's Brain check rejects the board's frontmatter type, set `boardType` through `project_open` or `project_update` to a type its rules allow.

- A live worker can report an ancestor follow-up before its verified packet lands; committing the follow-up lands both, while rejecting it leaves the earlier packet open.
- An artifact's packet id names the bytes at `packet_report`, not a mutable file. If verification finds changed bytes, record the old packet `rejected` with evidence, then have the worker report the current file. The owner can also record `no_changes` when that is the actual outcome. Neither outcome needs verification; a `committed` outcome still does.
- Squash-only repos land through `landedAs <squash sha>`; Muster checks the squash by patch-id or by the packet's touched paths.

When a larger squash changes the same paths, a dirty clone fails verification, or a packet was ported onto another branch, the owner can use `packet_land outcome: committed attested: true landedAs: <sha> evidence: <what you checked and where>`. Muster proves only that the landing commit is on the source's base branch, fetching origin refs without touching the clone. It records `attested: true` and owner-attested evidence, not successful verification. Superseded packets get the same marker. Agents in reported or verified state step to landed; other states remain unchanged and appear in the result note.
- A gone clone verifies against the source checkout (including its remote-tracking refs and squash patch-id); land it with `landedAs`, or record `rejected` / `no_changes` with evidence when the source lacks the commit.
- After a worker starts a sibling branch, verify its next packet before landing or closing: successful verification records the containing branch in `clone.branch`.
- A worker merges the target branch into its clone and reruns the full gate before reporting. A packet that does not land clean costs a round trip.
- Workers stage by path. Since 2026-12-10 `worker-worktree.sh` strips inherited secret files (`.env*` included) and keeps only allowlisted ignored paths (build and cache dirs, committed `.worker-clone-keep` entries), so a worker that needs a secret leases it at run time. Staging by path still matters: `git add -A` with a loose ignore file sweeps in whatever the worker generated.
- A watch that waits on results re-fires on items already handled unless it keeps a seen set. Append handled ids to a file, and arm the next watch in a later tool call, never in the same batch as the write. A Muster desk needs no watch for its own queue: the desk feed keeps the cursor.
- Never edit a script while a pane runs it; bash reads the file as it goes.
- `shitrat push` can exit 0 on failure. It pushed only when its JSON says `ok:true`. Gate pushes with `if <gate>; then push; fi`, never `gate | grep && push`.
- CI budgets in absolute milliseconds flake on runner variance. Compare against the parent build in the same run.

- `packet_report` runs in the worker's own Pi, so the worker's loaded Muster decides what it may do. After a Muster fix to reporting, restart the worker with `agent_launch action: "restart"`. Restarting the owner changes nothing for the worker.

## Fixed-metric loops (autoresearch)

- A loop that keeps whatever beats its metric will find wins that weaken a fence. On 2026-12-02 a pi-autoresearch trial on a repo's `pnpm test` wall time kept a 4% gain that ran one package's tests alongside the `argv-secret-lint` task instead of after it. With Turbo's cache on, a cache hit cancelled the lint and the run still exited 0. The loop's checks only ran cold, so they passed. Make `.auto/checks.sh` cover every cache and state mode (cold and warm, cache on and off), and assert that the fence tasks ran, not just that the command exited 0. Re-prove a kept change on the full gate before it lands.
- pi-autoresearch reverts a discarded run with `git checkout -- .` and `git clean -fd` in its working directory. Run it only in a rift clone.
- Its git calls time out after 10 s. In a repo whose pre-commit hook takes longer, it reports `commit failed (exit 143)` while the hook keeps running, and a kept change can stay uncommitted until the next discard wipes it. Put the hook's run time in the brief, and check `git log` after each keep.
- Start the loop with the native `/autoresearch <goal>` command. A `/skill:autoresearch-create` work prompt delivered as a file payload loads the skill but leaves the experiment tools off.

## Restore

A manually resumed desk does not need another restore. Run `project_status act: true` and read the board's session identity evidence. A resumed pane does not inherit the launch-profile receipt or close authority. Re-check `until list` and `herdr_watch list` before re-arming watches.

If the same journal was resumed twice, fork the unbound copy with `/fork` to keep its context under a new session id, or launch a named fork from the bound row. Do not repeatedly restore or adopt the duplicate; that does not create a new identity. The duplicate's own feed asks it to fork. pi-ratking owns the row name's single reader; Muster starts none. Use `comms_doctor` to check the expected name against its session claim.

To change a running row's launch profile (model, `slim`, extensions, appended prompt), quit its Pi first, then `agent_launch action: "restore"` with the overrides: restore refuses a running row, and `restart` forks the stored profile unchanged. The new profile is saved on the row.

Restore is not an ownership handover. To take the catalog's open rows explicitly, use `project_status takeover: true`. A session can restart itself even when another session owns its row. Other actors must own the row before restarting it.

- Takeover forwarding is project-scoped; restart every desk after this update before lifting the takeover ban, and leave legacy posts without a project in their original session's inbox.

- Owner mail is Rat King mail, separate from Joel's desk queue; pi-ratking shows it. Use `ratking pending` and `ratking reply`; `owner_inbox` and `owner_reply` are gone, so drop them from recurring passes. A failed send is retried for up to about 3 minutes, then returns NOT DELIVERED; send it again. Nothing is parked, so a long wait is the retry, not a hang.

- `IllegalTransition … expected verified` from `agent_close` can mean the desk still has the pre-`3332978` CLOSE caller loaded; restart the desk before judging the landed fix, and do not treat a retry on old code as live proof.
- The owner pass (`project_status`, act) closes your own workers, local or remote, that are landed, have no open packet, sit in an idle pane Muster opened and whose journal has been quiet 30 minutes with no tool call awaiting its result. An adopted pane, a clone without harvest proof, an armed watch or a host that gave no evidence leaves the row open with one `auto-close refused:` line; close it by hand after fixing the cause. It also closes finished work lanes 2 h after they finish (a draining one at once) and lanes that never had a packet after 72 idle hours; another session's lane only once its root pane is gone. `packet_land` and `agent_close` do the same. It says once, never blocking: a lane it may not close, a lane idle 24 h with no packets, a clone kept 24 h past its landing, 10 or 20 clones of one repo on a host, a packet unlanded past 4× `landWaitMin`, and the `lane_deliver` a closing lane still owes. `act: false` previews all of it.
- A row missing from `project.json` may be in `archive.jsonl` beside it: finished rows and their packets move there 14 days after they close. Just name it: `agent_launch` (restore, fork), `agent_close`, `packet_verify` and `packet_land` bring it back. A script that needs old rows must read both files.
- `agent_close` removes a worker's clone. Its restore command still names that cwd, so restore into a fresh clone (`cwd`) or fork from the row.
- A pane that comes back after `/new` may be on the pane's default model. Restore from the catalog when the context is worth keeping.
- A desk restored with a plain `pi --session` loses its queue digest. Its row carries `HERDR_DESK_PROJECT` and the desk extension.
- A sleeping desk wakes only if its Rat King name is in the nest alarm's `alarm.wakeOnMail` list on Sloat. A desk put to sleep (`sleepMinutes`) without being listed never wakes, and its mail waits unread with no error anywhere: Ratpress lost Dec 3–5 that way, and the live canary test on 2026-12-12 proved it. Listing alone isn't enough: the alarm also reads a saved Rat King directory that it does not refresh, so a newly registered desk needs rats-nest's root step to add it there too (the canary woke on 2026-12-13 only after that step). Before sleeping a desk, ask rats-nest/rats-nest-desk to put it on both.
