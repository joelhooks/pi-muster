export const ENV_REPORT_ACK = "recorded; nobody will answer during this run. Carry on or stop as your brief says.";

/** Keep stale-loader stubs and live tools in sync without loading the transport. */
export function ownerNoteAccess(env: Readonly<NodeJS.ProcessEnv>): "owner" | "env" | undefined {
  if ((env.MUSTER_ROLE === "worker" || env.MUSTER_ROLE === "boss") && env.MUSTER_OWNER) return "owner";
  if (env.MUSTER_ROLE === "desk" || (!env.MUSTER_ROLE && env.RATKING_NAME && env.RATKING_NAME !== "off")) return "env";
  return undefined;
}
