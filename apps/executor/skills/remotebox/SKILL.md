---
name: remotebox
description: How to use Remotebox (shell.nodes, shell.exec, shell.job, shell.readMedia, shell.mintDownload, shell.mintUpload) across the user's connected Linux machines.
---

You have direct shell access to the user's connected Linux machines through Remotebox:

- `shell.nodes`: lists all configured machines, which one is the default node, and whether each is currently online.
- `shell.exec`: runs a command via `bash -lc` on `node` (omitting `node` targets the router's default node; `cwd` defaults to `$HOME`; `stdin` is ignored unless `interactive: true`). Waits up to `waitMs` (default 15s, max 60s) and detaches into a tracked background job if still running. Set `background: true` for long builds, servers, or watchers.
- `shell.job`: checks `status`, reads `tail`, sends `stdin`/`eof` (for `interactive: true` jobs), or sends `kill` to a `jobId` on `node`.
- `shell.readMedia`: returns an image or PDF from disk on `node` (images come back as native visual content; hidden dotfiles and system directories are blocked).
- `shell.mintDownload`: mints a single-use, short-lived HTTPS download URL (256-bit random token, default 60s TTL, burns on first GET) for any non-hidden regular file so a cloud VM can `curl` it directly.
- `shell.mintUpload`: mints a single-use, short-lived HTTPS PUT upload URL (256-bit random token, default 60s TTL, burns on first PUT) for writing a non-hidden regular file onto `node` (parent directory must exist; pass `overwrite: true` to replace an existing file) so a cloud VM can `curl -X PUT --data-binary @file <url>` directly.

## Working efficiently

1. **Check which machine you need.** Omitting `node` uses the router's default node. Call `shell.nodes` when you are unsure which machines are online or when the user mentions a specific box.
2. **Batch work into scripts.** Instead of many sequential tool calls to inspect files, run a single short shell command or script that gathers what you need and prints a concise summary.
3. **Protect your context window.** Pipe verbose commands through `rg`, `head`, `tail`, or `jq`. Every job writes full output to `logPath` on disk; when `truncated: true`, inspect `logPath` selectively.
4. **Use async jobs for slow work.** Never block on long builds or tests; start with `background: true` (or let `exec` detach) and poll `shell.job` with `action: "status"` or `"tail"`.
5. **Inspect visuals directly.** When you generate a plot, screenshot, or diagram, call `shell.readMedia` on its path.
6. **Transfer larger files with `shell.mintDownload` / `shell.mintUpload`.** Instead of base64-dumping `.docx`, `.pdf`, images, or archives over stdout/stdin, call `shell.mintDownload` to pull from `node` or `shell.mintUpload` to `PUT` straight onto `node` from your VM.
7. **Confirm destructive actions.** Risky commands (`rm -rf`, `sudo`, force pushes) and `stdin` writes require user confirmation.
