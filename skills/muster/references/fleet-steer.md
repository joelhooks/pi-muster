# Fleet steer writer contract

By default, Muster reads `~/.local/state/muster/fleet-steer.json` on the owner's machine at worker launch time. The steer job owns writes; Muster never writes this file. Publish a complete JSON file atomically so readers do not see partial writes.

```json
{
  "at": "2026-10-09T22:00:00Z",
  "validUntil": "2026-10-10T00:00:00Z",
  "workerDefault": "opus",
  "claude": { "pace": 1.0 },
  "codex": { "pace": 0.5 },
  "source": "fleet steer job"
}
```

`at` and `validUntil` are ISO timestamps with a timezone. `workerDefault` is `sol`, `opus`, or a `provider/model` route. `claude`, `codex`, and `source` are optional. A steer under 30 minutes old holds worker launches on a pool, even with a pinned model, in two cases:

- **The pool carries a boolean `shortageLikely`:** the hold follows it. True holds; false passes, whatever the pace. cliproxy's reset-aware forecast sets it, along with an optional ISO `shortageAt`. Joel's question is "are we likely to run out?", not "is use heavy?".
- **It doesn't:** a pace of 1.2 or higher holds, unless `lastHour` is below 1.2.

Critical work and Haiku still pass. Extra fields are ignored. `FleetSteer` and `decodeFleetSteer` in `src/domain.ts` own the schema.

A steer is fresh only while `now < validUntil` and `now - at < 3 hours`. At either boundary it is stale. Missing, unreadable, undecodable, or stale files fall back to the roster, then built-in defaults, with a reason in launch notes. Model routes still pass Muster's existing model guard.

Precedence for worker launches:

1. Explicit launch model.
2. `policy.roles.worker.model`.
3. Fresh steer work-type route, or `workerDefault` if no route applies.
4. Roster worker model, then `ROLE_DEFAULTS`.

Set `project_update` with `policy: { fleetSteer: "exempt" }` to skip both the routes and the pace hold for that project's new workers. Launch notes say `fleet steer: exempt by project policy`. Set `fleetSteer: "follow"` to restore the default.

Desks, hawks, bosses, and judges ignore the steer. Restore and fork keep their existing model selection. Launch notes name the selected model and its source. Remote workers use the owner's steer; existing provider mapping still applies on the target machine.
