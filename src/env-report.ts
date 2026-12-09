import { Effect, Option, Schema } from "effect";
import { ownerName, ownerSelfName, ratkingSend, registeredCatalogs, rowRatkingName, subscribedSwitchboards } from "./comms-ratking.ts";
import { resolveOwner, sendFailureCode } from "./owner-queue.ts";
import { readRemoteBinding } from "./remote.ts";
import { Main, truncateError } from "./vendor/ratking-lexicon/env-report.ts";

const inbox = "fleet/env-reports";
export const ENV_THING_KINDS = ["tool", "credential", "host", "service", "model", "other"] as const;

export function prepareEnvReport({ env, home, dir, session, id, thing, error }: {
  env: NodeJS.ProcessEnv; home: string; dir: string; session: string; id: string; thing: unknown; error: string;
}) {
  const catalogs = registeredCatalogs(home, dir);
  const project = catalogs.find(project => project.dir === dir) ?? catalogs.find(project => project.slug === env.MUSTER_PROJECT_SLUG);
  const row = project?.agents.find(row => row.sessionId === session && row.state !== "closed");
  const reporter = project && row ? rowRatkingName(project, row) : ownerSelfName(env);
  const decoded = Schema.decodeUnknownOption(Main)({
    $type: "sh.mschf.agentgraph.envReport", version: "0.1", at: new Date().toISOString(), id,
    reporter, thing, error: truncateError(error), run: session,
    ...(project ? { project: project.slug } : {}), ...(row ? { lane: row.lane } : {}),
  });
  if (Option.isNone(decoded)) return undefined;

  const binding = readRemoteBinding(env, row?.name ?? env.MUSTER_AGENT);
  const owner = resolveOwner({ owner: env.MUSTER_OWNER ?? row?.owner ?? session, project: dir, agent: row?.name ?? env.MUSTER_AGENT, home }).owner;
  const recorded = (binding?.owner === owner ? binding.ownerName : undefined)
    ?? (row?.owner === owner ? row.ownerName : undefined)
    ?? (env.MUSTER_OWNER === owner ? env.MUSTER_OWNER_NAME : undefined);
  const desk = ownerName(owner, { catalogs, recorded, self: { session, name: reporter }, switchboards: subscribedSwitchboards(home) });
  return { record: decoded.value, desk: desk === reporter ? undefined : desk };
}

/** One background attempt per destination; a broken environment must not stall the tool or wake the desk. */
export const deliverEnvReport = (
  events: Parameters<typeof ratkingSend>[0], createId: () => string, { record, desk }: NonNullable<ReturnType<typeof prepareEnvReport>>,
) => Effect.gen(function* () {
  const primary = yield* ratkingSend(events, createId, { to: inbox, record, encrypt: true });
  const status = primary.status === "delivered" ? "delivered" : sendFailureCode(primary.detail);
  // pi-ratking checks the record before resolving its destination. Never copy a refused record.
  if (!desk || status === "SecretInMessage") return { inbox: status, desk: "local only" };
  // Desks don't have an envReport renderer. Quiet prose preserves both the report and its delivery status.
  const summary = status === "delivered" ? "Environment report copied to your desk" : `Environment report: fleet inbox delivery failed (${status})`;
  const failure = status === "TransportError" ? "\npi-ratking could not accept the fleet send request." : "";
  const copy = yield* ratkingSend(events, createId, {
    to: desk, kind: "message", quiet: true, encrypt: true, summary, body: `${summary}${failure}\n\n${JSON.stringify(record, null, 2)}`,
  });
  return { inbox: status, desk: copy.status === "delivered" ? "delivered" : sendFailureCode(copy.detail) };
});
