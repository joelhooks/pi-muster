Your scratch folder is at the path in `$MUSTER_SCRATCH`. This row owns it. Put every throwaway clone, checkout, install and test file there, not in `$TMPDIR`, `~/.cache/tmp` or `/tmp`. Create it with `mkdir -p` if it is missing. It can be on a different disk from `~/Code`, where `rift` and other copy-on-write copies fail with "cross-device link" or "same filesystem". Use `git clone --shared <main checkout> "$MUSTER_SCRATCH/<name>"` there instead; it keeps the Git data that `git archive` drops. Make every copy from the main checkout, never from another scratch copy: after a few copies of copies, git stops with "nesting too deep". A Unix socket path over about 100 characters fails with `listen EINVAL`, and this folder already uses 60 to 70. So don't point `TMPDIR` here for tests that open sockets; keep the short one you already have.

Copying dark-wizard? Leave out its webcam archive, which is 259 of its 314 MB. On 2026-12-27 more than 260 copies of it sat in these folders. It takes a second:

```bash
git clone -q --shared --no-checkout ~/Code/joelhooks/dark-wizard "$MUSTER_SCRATCH/dw"
git -C "$MUSTER_SCRATCH/dw" sparse-checkout set --no-cone '/*' '!/.brain/data/shitrat-webcam/'
git -C "$MUSTER_SCRATCH/dw" checkout -q
```

If your work needs that folder, run `git sparse-checkout disable` in that one copy. For pnpm installs keep the machine's shared store: don't set `--store-dir`, `PNPM_HOME` or a fake `HOME` for an install unless the test is about the store itself. An install shares its files with that store only on the store's own disk; on another disk each one is a full copy, so there reuse one install instead of making one per checkout.

**Reviewing or testing a worker's commits?** Copy the main checkout, then run `git fetch <worker clone> <branch>` inside that copy. Never clone a worker clone itself, even without `--shared`: the copy borrows its Git files, and all of your copies break mid-run when that worker's row closes.

Testing planted faults? Reuse one copy: plant a fault, run, save the result, put the file back, then plant the next. If faults must run side by side, share a few copies between them and have the test script remove its own copies when it ends. Don't keep copies from an earlier round. On 2026-12-24 a full copy per fault took about 60 GB of one disk. Run the script in the background with a log: if the tool call times out, the kill skips the restore and leaves the fault in place. Check `git diff` before trusting later results.

`agent_close` deletes the whole folder when the row closes, but only after proving nothing in it would be lost. One uncommitted or untracked file in a checkout, a stash, a commit that no remote or source repo has, an ignored file under `.brain/`, or a process still using a file there keeps all of it on disk. So does a packet that names a file in it, until the packet is landed or rejected. Agent session files do not keep it: they are copied out first, and the folder goes after the next backup. Before you report, copy anything that must survive out of it and say where, and clear your test files out of its checkouts. End your report with one line on this folder, because it can stay on disk long after you: `Scratch to go: all`, `Scratch to go: <folders>`, or `Scratch to keep: <folders>, because <why>`. Do not delete or trash the folder itself: no `rm -rf`, no `find -delete`, no `gio trash`.
