---
name: remotebox
description: How to use Remotebox, a bash shell (shell.exec) on the user's own Linux machines, to run commands, move files and look at images there.
---

`nodes.list` gives the machines and their home folders. `shell.exec` runs bash on the one you name, in the folder you name. Files and jobs are a command you run through it: `remotebox --help`, and `--help` on each subcommand, has the options and examples.

- **A command that ends soon:** `mode: "foreground"` with `timeout` in seconds, at most 60. `onTimeout: "kill"` stops it when time runs out, and `"keep_running"` leaves it as a job.
- **A server or long build:** `mode: "background"` returns at once. Read its output from the file at `logPath`, such as `tail -n 50 <logPath>`, and see if it is done with `remotebox job status <jobId>`. Don't use `&`: a process left behind can be stopped when the command ends.
- **Long output:** the reply keeps the last 32 KB. The rest is in the file at `logPath`. A log that fills up carries on in the same file, and moves the older part to `<logPath>.1`.
- **To see an image or any other file:** `remotebox share <file>`, download the link to your own machine and open it there.
- **To send a file:** `remotebox receive <path>`, then upload to the link from your own machine.
- **Destructive commands:** get the user's yes first. Some connections approve every call by themselves, so don't count on a prompt.
