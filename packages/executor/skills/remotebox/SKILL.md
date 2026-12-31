---
name: remotebox
description: How to use Remotebox, a bash shell (shell.exec) on the user's registered Linux machines, to run commands, manage background jobs, send interactive input, and move files.
---

Use `nodes.list` to see the user's registered Linux machines, whether each is online, its home folder, and active job count. Use `shell.exec` to run `bash -lc` commands on a chosen `node` in a `cwd` (defaults to the machine's home folder; a leading `~` or `~/` also expands to home).

## Core capabilities

- **Foreground commands:** This is the default `mode`. Set `timeoutMs` (default 30000; out-of-range values are clamped to 1000–60000). Use `onTimeout: "kill"` (default) to stop the command when time runs out, or `onTimeout: "keep_running"` to leave it running as a background job.
- **Background jobs:** Set `mode: "background"` for servers, watchers, or long builds (`timeoutMs` and `onTimeout` are ignored if sent). It returns immediately with a `jobId` and `logPath`. Avoid trailing `&`; a detached process can be stopped when the command ends.
- **Long output and logs:** Every command is a job whose full output goes to `logPath`. Replies keep only the last 32 KB (`truncated: true` when cut). Read earlier or streaming output with `tail`, `grep`, or `cat` on `logPath`. When a log fills up, it rotates the older part to `<logPath>.1`.
- **Job management:** Use `remotebox job list [--running]`, `remotebox job status <jobId>`, `remotebox job input <jobId> <text>` (with `--no-newline` if needed), `remotebox job eof <jobId>`, and `remotebox job kill <jobId> [--signal SIGTERM|SIGINT|SIGKILL]`. For interactive prompts, start the job with `interactive: true`.
- **Downloading files from a machine:** Run `remotebox share <file>` (optional `--ttl 5..300`, default 60s) to print a one-time download URL to stdout and details to stderr. Hidden files and system folders are refused, so copy them to a visible path first.
- **Uploading files to a machine:** Run `remotebox receive <path>` (optional `--overwrite`, `--ttl 5..300`) to print a one-time upload URL to stdout. The target folder must already exist.
- **Destructive commands:** Ask the user before running destructive commands. Some connections auto-approve every call, so do not rely on a prompt.

## Example workflows

- **Run a build and inspect logs:**
  1. Start with `shell.exec`: `mode: "background"`, `command: "npm run build"`.
  2. Check progress with `shell.exec`: `remotebox job status <jobId>` and `tail -n 50 <logPath>`.
  3. If it hangs, stop it with `remotebox job kill <jobId>`.
- **Inspect an image or grab an artifact:**
  1. On the machine: `remotebox share shot.png` (or `--ttl 300` for larger downloads).
  2. From your own environment: `curl -o shot.png "<url>"`.
- **Send a file to the machine:**
  1. On the machine: `remotebox receive ~/Downloads/data.csv` (add `--overwrite` to replace an existing file).
  2. From your own environment: `curl -T data.csv "<url>"`.
- **Drive an interactive CLI prompt:**
  1. Start with `shell.exec`: `interactive: true`, `mode: "background"`, `command: "<cli>"`.
  2. Read the prompt from `logPath`, send input with `remotebox job input <jobId> "yes"`, then close stdin with `remotebox job eof <jobId>` if needed.

## Full reference

Run `remotebox --help` for top-level commands, or `--help` on any subcommand (such as `remotebox share --help`, `remotebox receive --help`, and `remotebox job --help`) for exact flags and examples.
