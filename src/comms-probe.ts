import { readFileSync, statSync } from "node:fs";
import { isAbsolute, join } from "node:path";
import { decodeRatkingClaims, decodeRatkingCursor, decodeRatkingDirectory, decodeRatkingLease, decodeRatkingProbe, decodeRatkingSettings } from "./domain.ts";

export type ReaderJournalBinding = { readonly kind: "absent" } | { readonly kind: "session"; readonly session: string } | { readonly kind: "unreadable"; readonly why: string };

/**
 * The session a name's saved pi-ratking reader journal belongs to. pi-ratking starts a successor's reader only when that
 * session is the successor's linked parent or the successor itself (else SuccessorUnproven, and mail stops).
 * Rats Nest, 2026-12-04 (3n3ufn2i5pu26), after Magellan went mailless: a foreign adopt must check it before the catalog moves.
 * Its review of the first cut (3n3ug6weqidvx): an absent file at a guessed path is not absence. pi-ratking will not run
 * without a readable, decodable config (ratking-client config.ts), so the state path resolves only from that config, the
 * explicit one when named; any config or state path that is missing, unreadable, malformed or relative is unreadable.
 */
export function readerJournalBinding(home: string, name: string, explicitConfig?: string): ReaderJournalBinding {
  const configPath = explicitConfig || join(home, ".config/rat-king/pi.json");
  if (!isAbsolute(configPath)) return { kind: "unreadable", why: `Rat King config path ${configPath} is relative; its state path is ambiguous` };
  let configured: string | undefined;
  try { configured = decodeRatkingSettings(JSON.parse(readFileSync(configPath, "utf8"))).state; } catch (error) {
    const code = (error as NodeJS.ErrnoException).code;
    return { kind: "unreadable", why: `Rat King config ${configPath} ${code === "ENOENT" ? "is missing" : code ? `is unreadable (${code})` : "does not decode"}` };
  }
  if (configured !== undefined && !isAbsolute(configured)) return { kind: "unreadable", why: `Rat King state path ${configured} in ${configPath} is relative; it is ambiguous` };
  const state = configured ?? join(home, ".local/state/rat-king/pi");
  const file = join(state, "reader-journals", `${name.replaceAll("/", ".")}.json`);
  let text: string;
  try { text = readFileSync(file, "utf8"); } catch (error) {
    return (error as NodeJS.ErrnoException).code === "ENOENT" ? { kind: "absent" } : { kind: "unreadable", why: `${file}: ${(error as NodeJS.ErrnoException).code ?? String(error)}` };
  }
  try {
    const session = (JSON.parse(text) as { session?: unknown }).session;
    return typeof session === "string" && session ? { kind: "session", session } : { kind: "unreadable", why: `${file} names no session` };
  } catch {
    return { kind: "unreadable", why: `${file} is not JSON` };
  }
}

/** Read-only pi-ratking state probe; safe to import from remote plain Node. */
export function ratkingStateProbe(home: string, expected: string, configPath = process.env.RATKING_CONFIG || join(home, ".config/rat-king/pi.json")) {
  let state = join(home, ".local/state/rat-king/pi");
  try { state = decodeRatkingSettings(JSON.parse(readFileSync(configPath, "utf8"))).state ?? state; } catch { /* default state */ }
  let claims: ReturnType<typeof decodeRatkingClaims> = {};
  try { claims = decodeRatkingClaims(JSON.parse(readFileSync(join(state, "claims.json"), "utf8"))); } catch { /* unclaimed */ }
  const claim = claims[expected];
  let alive = false;
  if (claim) { try { process.kill(claim.pid, 0); alive = true; } catch { /* dead or inaccessible */ } }
  let did: string | null = null;
  try { did = decodeRatkingDirectory(JSON.parse(readFileSync(join(state, "directory.json"), "utf8")))[expected]?.did ?? null; } catch { /* no directory entry */ }
  let afterSeq: number | null = null;
  try { afterSeq = decodeRatkingCursor(JSON.parse(readFileSync(join(state, "cursors", `${expected.replaceAll("/", ".")}.json`), "utf8"))).afterSeq; } catch { /* cursor absence is not reader proof */ }
  let lease: { generation: number; writtenAt: string } | null = null;
  try {
    const file = join(state, "leases", `${expected.replaceAll("/", ".")}.json`);
    lease = { generation: decodeRatkingLease(JSON.parse(readFileSync(file, "utf8"))).generation, writtenAt: statSync(file).mtime.toISOString() };
  } catch { /* no lease file: never held here */ }
  return decodeRatkingProbe({ name: expected, did, session: claim?.session ?? null, pid: claim?.pid ?? null, alive, afterSeq, lease });
}
