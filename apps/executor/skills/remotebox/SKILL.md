---
name: remotebox
description: How to use Remotebox, a bash shell (shell.exec) on the user's own Linux machines, to run commands, move files and look at images there.
---

`shell.exec` is the only tool. It runs `bash -lc` on `node`, in `$HOME` unless you pass `cwd`. Everything else is a command you run through it:

```
remotebox share <file>          one-time download link
remotebox receive <path>        one-time upload link (--overwrite to replace a file)
remotebox jobs                  running jobs (--all adds finished ones)
remotebox job <id>              status
remotebox job <id> tail         output so far
remotebox job <id> input <text> send a line (start the job with interactive: true)
remotebox job <id> eof          close its input
remotebox job <id> kill         stop it
```

- **Images and other files:** run `remotebox share <file>`, download the link to your own machine and open it there. Links work once and expire after 60 seconds (`--ttl` up to 300). Hidden and system paths are refused, so copy a file somewhere visible first.
- **Sending a file:** run `remotebox receive <path>`, then `curl -T <file> <url>` from your own machine.
- **Slow commands:** a command still running after `waitMs` (15 seconds by default, 60 at most) keeps going as a job. Pass `waitMs: 0` for servers and long builds, then check with `remotebox job <id> tail`.
- **Long output:** the reply keeps the last 32 KB. The rest is in the file at `logPath`, so search it with `rg` instead of printing it.
- **Offline machines:** `shell.exec` fails with an error that names the machine.
- **Approval:** risky commands (`sudo`, `rm -rf`, force pushes) and `remotebox job <id> input` are flagged for the user's approval. Some Executor connections approve them automatically, so get the user's yes yourself before anything destructive.
