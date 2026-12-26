import * as Bytes from "effect/Bytes";
import type * as Cause from "effect/Cause";
import * as Clock from "effect/Clock";
import * as Context from "effect/Context";
import * as Deferred from "effect/Deferred";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as Fiber from "effect/Fiber";
import * as FileSystem from "effect/FileSystem";
import * as HashMap from "effect/HashMap";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Path from "effect/Path";
import * as ChildProcess from "effect/process/ChildProcess";
import * as ChildProcessSpawner from "effect/process/ChildProcessSpawner";
import * as Queue from "effect/Queue";
import * as Ref from "effect/Ref";
import * as Scope from "effect/Scope";
import * as Stream from "effect/Stream";
import { DaemonConfig } from "./config.ts";
import {
  type ExecRequest,
  type ExecResponse,
  ExecutionFailed,
  InvalidRequest,
  type JobActionRequest,
  JobId,
  JobNotFound,
  type JobSnapshot,
  type JobSummary,
  type KillSignal,
} from "./schema.ts";

/** How long a job gets to stop by itself before SIGKILL. Without it a job that ignores SIGTERM blocks kill and shutdown for good. */
const FORCE_KILL_AFTER = Duration.seconds(5);
/** How long to read on after exit. The process can end before its output is read, and a child it left behind can hold the pipe open. */
const DRAIN_GRACE = Duration.seconds(1);

const NEWLINE = 10;

const textEncoder = new TextEncoder();
const textDecoder = new TextDecoder();

interface JobExit {
  readonly status: ChildProcessSpawner.ExitStatus;
  readonly endedAt: number;
}

/** The last bytes of a job's output, and how many there were in all. */
interface OutputTail {
  readonly bytes: Uint8Array;
  readonly totalBytes: number;
}

interface TrackedJob {
  readonly jobId: JobId;
  readonly pid: number;
  readonly command: string;
  readonly cwd: string;
  readonly logPath: string;
  readonly startedAt: number;
  readonly handle: ChildProcessSpawner.ChildProcessHandle;
  readonly stdin: Option.Option<Queue.Queue<Uint8Array, Cause.Done>>;
  readonly output: Ref.Ref<OutputTail>;
  readonly exit: Deferred.Deferred<JobExit>;
  readonly drained: Deferred.Deferred<void>;
}

const previousLog = (logPath: string) => `${logPath}.1`;

function lastBytes(bytes: Uint8Array, count: number): Uint8Array {
  return bytes.subarray(Math.max(0, bytes.byteLength - count));
}

function decodeTail({ bytes: tail, totalBytes }: OutputTail) {
  const truncated = totalBytes > tail.byteLength;
  // The cut can land inside a character. Its leftover bytes look like 10xxxxxx.
  const start = truncated
    ? Math.max(0, tail.findIndex((byte) => (byte & 0xc0) !== 0x80))
    : 0;
  return { output: textDecoder.decode(tail.subarray(start)), truncated };
}

export class JobManager extends Context.Service<JobManager>()(
  "@remotebox/daemon/JobManager",
  {
    make: Effect.gen(function* () {
      const config = yield* DaemonConfig;
      const spawner = yield* ChildProcessSpawner.ChildProcessSpawner;
      const fs = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const daemonScope = yield* Scope.Scope;

      const bootedAt = yield* Clock.currentTimeMillis;
      yield* fs.makeDirectory(config.logDir, { recursive: true, mode: 0o700 });

      const jobsRef = yield* Ref.make(HashMap.empty<JobId, TrackedJob>());
      const seqRef = yield* Ref.make(0);

      const summaryOf = Effect.fn("JobManager.summaryOf")(function* (
        job: TrackedJob,
      ) {
        const { jobId, pid, command, cwd, logPath, startedAt } = job;
        const base = { jobId, pid, command, cwd, logPath, startedAt };
        if (!(yield* Deferred.isDone(job.exit))) {
          const now = yield* Clock.currentTimeMillis;
          return {
            ...base,
            status: "running",
            durationMs: now - startedAt,
          } satisfies JobSummary;
        }
        const { status, endedAt } = yield* Deferred.await(job.exit);
        return {
          ...base,
          status: "exited",
          ...(status._tag === "Exited"
            ? { exitCode: status.code }
            : { signal: status.signal }),
          durationMs: endedAt - startedAt,
        } satisfies JobSummary;
      });

      const snapshotOf = Effect.fn("JobManager.snapshotOf")(function* (
        job: TrackedJob,
      ) {
        const summary = yield* summaryOf(job);
        const output = yield* Ref.get(job.output);
        return { ...summary, ...decodeTail(output) } satisfies JobSnapshot;
      });

      const awaitExit = (job: TrackedJob) =>
        Deferred.await(job.exit).pipe(
          Effect.andThen(
            Deferred.await(job.drained).pipe(Effect.timeoutOption(DRAIN_GRACE)),
          ),
        );

      const pruneOldJobs = Effect.fn("JobManager.pruneOldJobs")(function* () {
        const jobs = yield* Ref.get(jobsRef);
        const excess = HashMap.size(jobs) - config.maxJobs;
        if (excess <= 0) return;

        const exited = yield* Effect.filter(HashMap.values(jobs), (job) =>
          Deferred.isDone(job.exit),
        );
        const oldest = exited
          .toSorted((a, b) => a.startedAt - b.startedAt)
          .slice(0, excess);
        yield* Ref.update(
          jobsRef,
          HashMap.removeMany(oldest.map((job) => job.jobId)),
        );
        yield* Effect.forEach(
          oldest,
          ({ logPath }) =>
            Effect.forEach([logPath, previousLog(logPath)], (file) =>
              Effect.ignore(fs.remove(file, { force: true })),
            ),
          { discard: true },
        );
      });

      /**
       * Appends to a job's log. A full log moves aside, which keeps the newest
       * output in the file. A job whose log can't be written still runs.
       */
      const openLog = Effect.fn("JobManager.openLog")(function* (
        logPath: string,
      ) {
        const previous = previousLog(logPath);
        const sizeRef = yield* Ref.make(0);
        const append = (bytes: Uint8Array) =>
          Ref.update(sizeRef, (size) => size + bytes.byteLength).pipe(
            Effect.andThen(
              fs.writeFile(logPath, bytes, { flag: "a", mode: 0o600 }),
            ),
          );
        // So the file exists from the start, for a job that prints nothing.
        yield* Effect.ignore(append(new Uint8Array()));
        return Effect.fnUntraced(function* (chunk: Uint8Array) {
          const size = yield* Ref.get(sizeRef);
          let rest = chunk;
          if (size > 0 && size + chunk.byteLength > config.maxLogBytes) {
            // Ends the full log with a whole line, if one ends in this chunk.
            const lineEnd = chunk.indexOf(NEWLINE) + 1;
            yield* append(chunk.subarray(0, lineEnd));
            rest = chunk.subarray(lineEnd);
            yield* fs.rename(logPath, previous);
            yield* Ref.set(sizeRef, 0);
            yield* append(
              textEncoder.encode(
                `[remotebox] The log was full and starts over here. The part before this is in ${previous}, and anything older is gone.\n`,
              ),
            );
          }
          yield* append(rest);
        }, (write) => Effect.ignore(write));
      });

      // Uninterruptible, so a caller that hangs up can't leave a process that
      // runs but isn't tracked.
      const start = Effect.fn("JobManager.start")(function* (
        input: ExecRequest,
      ) {
        const startedAt = yield* Clock.currentTimeMillis;
        const seq = yield* Ref.updateAndGet(seqRef, (n) => n + 1);
        const jobId = JobId.make(`job-${startedAt.toString(36)}-${seq}`);
        const { cwd } = input;
        const logPath = path.join(config.logDir, `${jobId}.log`);

        const cwdInfo = yield* fs.stat(cwd).pipe(
          Effect.mapError(
            ({ message }) =>
              new InvalidRequest({
                message: `Cannot access cwd ${cwd}: ${message}`,
              }),
          ),
        );
        if (cwdInfo.type !== "Directory") {
          return yield* new InvalidRequest({
            message: `Working directory is not a directory: ${cwd}`,
          });
        }

        const stdin =
          input.interactive === true
            ? Option.some(yield* Queue.unbounded<Uint8Array, Cause.Done>())
            : Option.none();
        const jobScope = yield* Scope.fork(daemonScope);
        const handle = yield* spawner
          .spawn(
            ChildProcess.make("bash", ["-lc", input.command], {
              cwd,
              stdin: Option.match(stdin, {
                onNone: () => "ignore" as const,
                onSome: Stream.fromQueue,
              }),
              forceKillAfter: FORCE_KILL_AFTER,
            }),
          )
          .pipe(
            Scope.provide(jobScope),
            Effect.onError((cause) =>
              Scope.close(jobScope, Exit.failCause(cause)),
            ),
            Effect.mapError(
              ({ message }) =>
                new ExecutionFailed({
                  message: `Failed to spawn command: ${message}`,
                }),
            ),
          );

        const job: TrackedJob = {
          jobId,
          pid: handle.pid,
          command: input.command,
          cwd,
          logPath,
          startedAt,
          handle,
          stdin,
          output: yield* Ref.make<OutputTail>({
            bytes: new Uint8Array(),
            totalBytes: 0,
          }),
          exit: yield* Deferred.make<JobExit>(),
          drained: yield* Deferred.make<void>(),
        };
        yield* Ref.update(jobsRef, HashMap.set(jobId, job));

        const appendLog = yield* openLog(logPath);
        const drain = handle.all.pipe(
          Stream.runForEach((chunk) =>
            Effect.gen(function* () {
              yield* Ref.update(job.output, (output) => ({
                bytes: lastBytes(
                  Bytes.concat([output.bytes, chunk]),
                  config.maxOutputBytes,
                ),
                totalBytes: output.totalBytes + chunk.byteLength,
              }));
              yield* appendLog(chunk);
            }),
          ),
          Effect.ignore,
          Effect.ensuring(Deferred.succeed(job.drained, undefined)),
        );

        const watchExit = Effect.gen(function* () {
          const status = yield* handle.exitStatus.pipe(
            Effect.orElseSucceed(
              (): ChildProcessSpawner.ExitStatus => ({
                _tag: "Exited",
                code: ChildProcessSpawner.ExitCode(-1),
              }),
            ),
          );
          const endedAt = yield* Clock.currentTimeMillis;
          yield* Deferred.succeed(job.exit, { status, endedAt });
          if (Option.isSome(stdin)) yield* Queue.end(stdin.value);
        });

        yield* Effect.all([drain, watchExit], {
          concurrency: "unbounded",
          discard: true,
        }).pipe(
          Effect.ensuring(Scope.close(jobScope, Exit.void)),
          Effect.ensuring(pruneOldJobs()),
          Effect.interruptible,
          Effect.forkIn(daemonScope),
        );

        return job;
      }, Effect.uninterruptible);

      const stop = Effect.fn("JobManager.stop")(function* (
        job: TrackedJob,
        killSignal: KillSignal,
      ) {
        yield* job.handle
          .kill({ killSignal, forceKillAfter: FORCE_KILL_AFTER })
          .pipe(Effect.ignore);
        yield* awaitExit(job);
      });

      const exec = Effect.fn("JobManager.exec")(function* (input: ExecRequest) {
        const job = yield* start(input);
        if (input.mode === "background") {
          return {
            ...(yield* snapshotOf(job)),
            timedOut: false,
          } satisfies ExecResponse;
        }
        // In the daemon's scope, so the timeout holds after a caller hangs up.
        const waiting = yield* awaitExit(job).pipe(
          Effect.timeoutOption(Duration.millis(input.timeoutMs)),
          Effect.map(Option.isNone),
          Effect.tap((timedOut) =>
            timedOut && input.onTimeout === "kill"
              ? stop(job, "SIGTERM")
              : Effect.void,
          ),
          Effect.forkIn(daemonScope),
        );
        const timedOut = yield* Fiber.join(waiting);
        return {
          ...(yield* snapshotOf(job)),
          timedOut,
        } satisfies ExecResponse;
      });

      const act = Effect.fn("JobManager.act")(function* (
        jobId: JobId,
        request: JobActionRequest,
      ) {
        const found = HashMap.get(yield* Ref.get(jobsRef), jobId);
        if (Option.isNone(found)) return yield* new JobNotFound({ jobId });
        const job = found.value;
        const exited = yield* Deferred.isDone(job.exit);

        switch (request.action) {
          case "status":
            break;
          case "stdin":
            if (exited) {
              return yield* new InvalidRequest({
                message: `Job ${jobId} has already exited`,
              });
            }
            if (Option.isNone(job.stdin)) {
              return yield* new InvalidRequest({
                message: `Job ${jobId} was not started with interactive: true`,
              });
            }
            yield* Queue.offer(
              job.stdin.value,
              textEncoder.encode(request.input),
            );
            break;
          case "eof":
            if (Option.isSome(job.stdin)) yield* Queue.end(job.stdin.value);
            break;
          case "kill":
            // After both, the process group is gone and its id can belong to
            // someone else. After exit alone, a child may still hold the output.
            if (exited && (yield* Deferred.isDone(job.drained))) break;
            yield* stop(job, request.signal);
            break;
        }
        return yield* summaryOf(job);
      });

      const list = Effect.fn("JobManager.list")(function* () {
        const jobs = HashMap.values(yield* Ref.get(jobsRef));
        const summaries = yield* Effect.forEach(jobs, summaryOf);
        return summaries.toSorted((a, b) => b.startedAt - a.startedAt);
      });

      const health = Effect.fn("JobManager.health")(function* () {
        const jobs = yield* list();
        return {
          ok: true as const,
          home: config.home,
          uptimeMs: (yield* Clock.currentTimeMillis) - bootedAt,
          activeJobs: jobs.filter((job) => job.status === "running").length,
        };
      });

      return { exec, act, list, health };
    }),
  },
) {
  static readonly layer = Layer.effect(this, this.make);
}
