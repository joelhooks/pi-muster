/** Shared by the owner and the filesystem scan executed on the clone's machine. */
export function isTranscriptPath(path: string): boolean {
  const normalized = path.replaceAll("\\", "/").replace(/^\.\//, "");
  return /(?:^|\/)\.pi-subagents(?:\/|$)/.test(normalized) ||
    /(?:^|\/)(?:\.pi\/agent\/sessions|\.claude\/projects|\.codex\/sessions)(?:\/|$)/.test(normalized) ||
    /[^/]*transcript[^/]*\.jsonl$/i.test(normalized) ||
    /(?:^|\/)sessions\/.*\.jsonl$/i.test(normalized);
}

/** Also covers stores that clone removal does not rescue. Scratch removal keeps the folder for any of them. */
export function isScratchTranscript(path: string): boolean {
  const normalized = path.replaceAll("\\", "/");
  return isTranscriptPath(normalized) ||
    /(?:^|\/)(?:\.cursor\/(?:chats|projects)|agent-transcripts|\.grok\/sessions|\.gemini\/(?:tmp|antigravity[^/]*)|opencode\/storage)\//.test(normalized) ||
    /(?:^|\/)opencode[^/]*\.db(?:-wal)?$/.test(normalized) ||
    // Compressed: its header cannot be read here.
    /\.jsonl\.(?:zst|gz|xz|bz2|br|lz4)$/i.test(normalized);
}
