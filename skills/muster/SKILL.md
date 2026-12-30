---
name: muster
description: Run a project as a Herdr space of lanes with Muster 🐑, the project manager on top of Bellwether. Use when Joel says fan out, fan-out, fanout, spin up lanes, mega swarm, lane boss, hawk, desk, judge, or project space, or asks for pane workers, parallel writers, harvests, packet verification, landing lane work, the desk queue, stopping the line (freeze, pause everything), or a weekly project review. This skill holds judgment; the Muster tools enforce the mechanics.
---

# Muster 🐑

One writer, one gate, one accountable desk. The desk owns the project. Each lane has one writer, a worker who reports directly to the desk. The desk may also be the writer. The land gate is the proof of the candidate; extra agents are not extra gates.

One project per Herdr space. Tabs are lanes. Muster's tools own launch profiles, catalog rows, lifecycle states, packet evidence, landing, queues, and sidebar tokens. This skill covers only what the tools cannot decide.

## Start here

A project dir must be private, never a public repo's checkout; lanes point `repo` at public code. Work belongs to a registered project, not an unowned set of panes.

A space that serves two outcomes is two projects. Split at the weekly review, not mid-pass. Send work for another project's outcome to that project's desk. A new project or a different PARA area goes to the Switchboard with Joel's words and your read of where it belongs. Don't divert your own desk or open the other project yourself.

A shared platform's desk keeps main and the deploy gate; tenant desks own their asks. Running another tenant's deploys must not displace the project's own outcome.

## When to add people

Bosses, the hawk, judges and arbiters are opt-in for a named risk. For a boss, hawk or judge, record the `risk` and `until` in `agent_launch`. Use an ISO timestamp or a named event such as “the ship train lands.” Examples of risks: many packets touching shared files, a long unattended run, or customer money. Pick the role that addresses the risk and close it when the need ends. `project_status` flags a passed timestamp or 72 hours without an end; the owner checks named events. It never closes a role for you. Long-lived hawks and bosses can cost more than workers. There is no standing judge slot.

- Fan out only when the critical path needs a second writer now. Every extra lane costs owner attention and a cold prefix.
- Parallel lanes need disjoint write scopes. One writer per checkout; everyone else reviews a named hash.
- A short fan-out does not require a boss. The desk remains accountable unless a named coordination risk warrants one.
- Read-only fan-out goes to peons first. Bare `peon_swarm({ briefs: [...] })` runs Luna research. For code review use `workType: "review"`; for other judging, name a judge template that does not run on Luna. Pass evidence as `docs` or a pinned `checkout` (which needs `PEONS_CHECKOUT=on`), and watch with `peon_status`. A native subagent is the exception, for a read-only branch that must run commands or touch live state. Anything that writes, runs long, or needs restoration belongs in a lane.
- **Mega swarm** (Joel, 2026-12-18: "Asterisk six three as a boss running deep seek agents in a swarm configuration on our local hardware ... that might change, like if we're using a different model as the driver"). Launch a boss on the roster alias `megaswarm` (`agent_launch` with `role: "boss"`, `model: "megaswarm"`). It fans read-only work out to our own DeepSeek with `dark-wizard/scripts/mega-swarm run --in briefs.jsonl --out results.jsonl`, run through `secrets_exec` with env `{"MEGA_SWARM_KEY": "pennywise::glm_swarm_key"}` on Sloat or pennywise. Run `mega-swarm doctor` first; if it fails, stop and name the reason, and never fall back to hosted DeepSeek. Width is 32, shared with other bulk callers; a 429 means back off. DeepSeek rules hold: gather only, no customer data, and the boss checks findings before anyone acts. Change the driver in the roster alias and the workers in `muster/mega-swarm.json`, not here.
- Use a side desk when Joel wants to explore an evolving design alongside the main conversation. Keep execution with the parent desk; the side desk hands over briefs and decision notes.

## How to cut a lane

- Name the smallest user-visible outcome. The desk owns it end to end; the writer delivers the bounded slice.
- Cut packets by write scope and by what fits the time available. Park an outcome you cannot name yet rather than launching it.
- Launch security work (sign-in, cookies, permissions, secrets, sandboxing, a security review's finding) with `workType: "security"`, even when it is also a bug fix. If OpenAI's filter ends a worker's turn, restart that worker on Opus with `agent_launch` `restart`; never reword the task to get past the filter.
- An unready dependency gets a placeholder packet, not a blocked lane.
- Separate code and live-config writers when the release needs both now. Keep their scopes disjoint and prove the combined candidate at the land gate. Independent review is opt-in for a named risk, not an automatic third lane.
- A project whose code is published gets two repos (Joel, 2026-11-03: "i think our generall policy shoold be two repos one for dev and brain etc and the other clean for publishing"). The Muster project dir is the private dev repo, with Brain, Muster state, briefs and secrets config, and it never has a public remote. The public repo is a separate clean checkout with fresh history and a pre-push guard that refuses Brain and Muster paths, private paths, tailnet names and secrets. Choose by whether the source itself is public. Open-source code lives in the public repo: lanes clone from and land there, the dev repo holds no copy of the code, and nothing reaches GitHub without passing the guard and the push check. Private code that publishes an artifact (an SDK, docs, a release) works and lands in the dev repo; publishing is a separate export into the clean repo, checked by its guard. The reference shape is celld (Joel: "for the public/private mix see ryan dahl and celld he does that so private tokens stay confidential and public gets the resiltni like it a lot"): its public GitHub repo runs CI on OIDC and `github.token` only, with no stored secrets, while private branches and the Brain stay on a private remote or in the dev repo.
- A partner or client project keeps `.brain/resources/access-and-services.svx`: one row per outside service with our account, our role, how to get in and the date last checked. Credential names only, never values. Write it when you open the project, pin it at the top of `BRAIN.md` and name it in `AGENTS.md`. Read it and custody before asking Joel or the partner about a login, invite or key (Joel, 2026-12-24: "easy to understand and is checked first").
- Briefs live in the project's Brain, never `/tmp`. Read the [done and brief template](references/done.md#brief-template) when cutting a brief, and [brief patterns](references/briefs.md) when a section needs judgment.

## Keep work flowing

WIP is uncapped by default; the fleet quota steer and worker-host headroom throttle launches, and Joel never rules on slots. For capacity (pace, dry time, refills, routes), read and cite `~/.local/state/muster/fleet-capacity.md`; never estimate. To move a running row to another provider (Claude ↔ GPT), restart it with `agent_launch action:"restart"` and `model`; never `/model` across providers mid-session, because a mid-turn compaction can leave a tool result Sol rejects. Finish one slice before expanding the program. Keep a ranked backlog of proposed work with briefs so the next useful slice is ready. A role lane that lands commits is a work lane in disguise.

A desk never blocks its own turn. A deploy fire, dry run, build or anything else that can take more than a couple of minutes runs detached with a log and a watch, or goes to a lane, so the desk keeps reading mail (Joel, 2026-10-29: "barnum shoildnt block itselfnlile that wtf it has lile 5@ sub lanes"). From inside `secrets_exec`, redirect every fd (`</dev/null >log 2>&1`) or the open pipe holds the call.

Use median cycle time over the last ten proven lanes and throughput over the last seven days to judge flow. Lanes are continuous work, not sprints.

Retros run only after an incident (a bad landing, outage or lost work), friction that repeats across lanes, or when Joel asks. Name the trigger and bound the scope in the brief. Use [finished-lane retro](references/retro.md); there is no count- or day-based cadence and no automatic retro at project review. Route findings into the backlog without holding unrelated delivery.

Deploy posture belongs in the project's VISION.md, in Joel's words. Irreversible harm to someone else needs approval; everything else ships and is watched. A research experiment can ship and watch, or skip proof when its rollback is cheap. Keep watching lanes visible to the desk whether or not a retro runs.

## Shape it to the job

Role models and alternates come from the fleet roster. Pick an alternate when its stated purpose matches the lane. An explicit model from Joel wins. Give workers only the skills their packet needs.

Joel's direction on models, 2026-11-09: "i think we wipl iltimately want desks on fable and workers on opus". Keep his "ultimately": it is a direction, not a switch. No role default changes until the Fable desk pilot reports its quota and cache cost. Until then, name Fable's exact route (`claude-bridge/claude-fable-5-2`) in the launch or role policy that pilots it.

Read `watchdog:` board lines as progress alarms, not verdicts to obey. Compare the suggested action with the brief and current evidence; the owner decides whether to unblock, redirect or leave the worker alone. A progressing judgment can be right even when artifact age is high. If the watchdog model is unavailable, inspect the row rather than restarting it. The watchdog uses a stateless provider, never a session-bound `claude-bridge` model. Its default is `cliproxy-codex/gpt-5.6-terra`; the fleet roster sets the separate judge role.

Long builds need silence limits that allow them to finish. Cheap scouts need less context; a lane that must retain context needs a suitable compaction limit. Change project policy rather than working around it.

A prompt to a live Pi worker is mail. `herdr_agent prompt` routes it through Rat King for the owning session; proof of life is the worker's working turn record, not pane text. Queued mail waits for the busy worker's turn to end. An unproven receipt is not permission to resend blindly.

Pi worker turns wake the catalog's current owner through turn records on done, blocked and crashed. No `herdr_watch agent_state` is needed for worker panes. If `project_status` reports `TurnUnsupported`, restart the named row to enable turn records.

A launch receipt is not a live agent. Inspect blocked launch evidence before retrying. After a dependency upgrade, restart Pi rather than relying on a reload to replace cached modules.

Warm-fork related work only after the source context is ready, with a fresh brief and separate checkout for another writer. An overruled instruction needs corrected conversation context, not a stack of “ignore that” messages. Rewinding context does not undo files or commits.

## Names and the sidebar

Callsigns are display names, not routing ids. In mail, write the agent's Rat King name (`<project>/<row>`) and add the callsign only beside it: nothing maps a callsign back to a name. Each project picks one obscure pop-culture theme; callsigns are one word and unique across the fleet. Keep row names, agent names, session ids, lane slugs and tab labels stable.

The space label is the project's name, not its status. The headline says what the space is doing now, not what happened on every pass. Title a desk item as Joel's action: “merge #1152”, not “PR question”.

## What counts as proof

Read [done means live and proven](references/done.md) when finishing delivery. Merged is not live. The land gate proves the exact candidate; live proof demonstrates the deployed outcome.

- A packet report is a claim, not proof. Screen state, `DONE`, age, or a commit alone are not evidence.
- `packet_verify` writes a capped blind-review brief in owner state at `~/.local/state/muster/reviews/<project slug>/<packet>.md` (`0700` directory, `0600` file), outside the project's Brain. For independent coverage review, launch `agent_launch role:"judge"` with `brief:` set to that file and no prompt, not the worker's session; `brief:` copies it to a judge on another machine, a prompt path does not. The reviewer numbers findings and answers the three questions with observed command/path/line evidence or “not checked”. Record the findings with `packet_land review:<absolute path>`.
- A judge never switches models on its own. If Claude declines its request, its turn ends as `blocked` with "can't respond to this message with <model>". Don't nudge or restore it, because the declined text stays in its history. Launch a fresh judge on another model that didn't write the change, and name the decline in your record.
- **A review blocks on proof, and takes one or two rounds.** A finding blocks only if it fails when run on this exact candidate, or if a quoted line breaks the brief or a security, privacy, money or data-loss rule. Most of our reviewers can't run anything, so they write the steps and the owner runs them: if it fails, it blocks; if not, it's a note. Notes never hold a landing. Round one reports everything. Round two checks only the blockers and what changed since. After that the owner decides, without a third open review. A fault that's still proven gets fixed and gets a test; it never lands because the rounds ran out. (@poteto's slides, Dec 28: "Block only on live repros", "1 to 2 rounds max"; Joel the same evening: "FULL poteto".)
- Land warns if the base moved under the packet's verified paths without a land gate, or if a commit packet exceeds 200 changed lines without a recorded blind review. These are alarms, not refusals; the owner decides. Re-run verify or pass a gate for stale evidence.
- Use one authoritative land gate for the candidate. Changed candidate or coverage needs fresh proof; another management role does not replace it.
- A customer-facing check counts only when loaded signed out, as the recipient sees it.
- A deploy gate needs a captured base-versus-head surface diff. An allowed-diff list reasoned from code is not evidence.
- Move a rollback target only on CLEAN, and write the verdict line last. Never turn a failed or partial gate into a pass.
- Artifacts need acceptance evidence, not a fictional deployment.
- Shift left after a correction. When an owner corrects a worker, or a reviewer or Joel corrects a desk, ship the fix, then add the earliest mechanical guard that would have caught that class of error: a type, schema, lint, test, tool refusal, or brief line. Put it in the same packet if it's small, otherwise in a follow-up packet. A correction that leaves no guard will happen again (@poteto, Dec 20, via the Switchboard).
- Proofs run on real captures: a real plan, real state, a real host. A hand-made fixture can't see shapes nobody thought to write down. On 2026-10-17 that missed renamed state ids (alchemy-celld 0.1.3), a restartOn digest, and the real Alchemy plan shape (drovr #1916, which blocked every release).

## Escalation and communication

- Workers report to the desk, not through a mandatory boss or hawk. Workers have no path to Joel.
- The desk answers from source first. Escalate a genuine authority question with evidence and a recommendation, not a relay of routine progress.
- When Joel delegates an operation, record its scope in the handoff. Within it, the desk rules on execution choices. A new class of risk goes to Joel: mail to people he didn't name, durability changes, deletion.
- When Joel stops the line, use [stop the line](references/stop-the-line.md). Keep a hawk only for a named monitoring risk, recorded on the lane or in the launch. Only Joel resumes.
- Post each decision for Joel with `desk_post`, written like a [decision card](references/desk-report.md), never as a chat digest. The Switchboard's page desk puts it on his page.
- Use plain sentences with spaces between words; put code, paths and ids in backticks. Quiet progress goes through `owner_note`; one packet report is the finish report.
- Coordinate interfaces, shared files and ordering directly across lanes. Never write in another lane's scope. Record shared decisions once in the project's Brain; disagreements go to the desk.
- Ask another project's desk for what it owns. Include sender and receiver, one concrete ask, receipt paths, and what you ruled out. The receiving desk acknowledges and returns the shipped result or a reason to decline.
- Touch another project's pane only when its session asks, and only for what it asked. Never hand-edit another project's catalog.
- Never act on GitHub as Joel. Use the ShitRat bot or ask.

## Clocks and cost

Muster owns no clock. A watch that must outlive this Pi (a gate, a deploy, a sale time, a host or HTTP check) goes to `host_watch` or `watch_arm` where the session has them; pi-until is for waits inside this session. The owner-pass cadence `project_open` returns stays a pi-until repeat: it is this session's own work, and a restart hands it to the successor. A pass more than an hour apart finds the prompt cache cold and rebuilds the prefix: a cost to weigh, not a wall, and sometimes cheaper than polling. An empty pass ends in one line. The desk may write and diagnose directly; delegate only when the critical path or a named risk warrants it.

Read [remote lanes](references/remote-lanes.md) for worker panes on a saved machine. The desk and landings stay on the owner machine. Read [gotchas](references/gotchas.md) when a lane stalls, a bridge lane misbehaves, or restoration surprises you.
