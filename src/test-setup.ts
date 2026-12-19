// A worker's row identity and routing must not leak into fixtures or imported modules.
// Scrub the namespaces, rather than a fixed list, so new launch variables stay isolated too.
for (const key of Object.keys(process.env)) {
  if (key.startsWith("MUSTER_") || key.startsWith("RATKING_")) delete process.env[key];
}
// A test must never register a fixture desk with the host's real wake alarm.
process.env.RATKING_DESK_WAKE_INBOX = "/nonexistent/muster-test/desk-wake/requests";
process.env.RATKING_DESK_WAKE_STATUS = "/nonexistent/muster-test/desk-wake/status.json";
