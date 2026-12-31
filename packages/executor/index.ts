import {
  array,
  bearer,
  boolean,
  decodeJson,
  defineApp,
  defineProvider,
  mutation,
  number,
  oauth2,
  object,
  query,
  router,
  string,
} from "apps";
import type { MutationContext, QueryContext } from "apps";
import { approveShellExec } from "./approval.js";
import { REMOTEBOX_HOST, REMOTEBOX_URL } from "./config.js";

const nodeStatusSchema = object({
  name: string(),
  online: boolean(),
  home: string().optional(),
  uptimeMs: number().optional(),
  activeJobs: number().optional(),
  error: string().optional(),
});

const nodeListSchema = object({
  nodes: array(nodeStatusSchema),
});

const remotebox = defineProvider({
  name: "Remotebox",
  hosts: [REMOTEBOX_HOST],
  auth: {
    oauth: oauth2({
      discover: REMOTEBOX_URL,
      request: ({ access_token }) => bearer(access_token),
    }),
  },
  async health({ account, fetch, signal }) {
    const response = await fetch(`${REMOTEBOX_URL}/nodes`, {
      signal,
      headers: account.headers(),
    });
    await decodeJson(response, nodeListSchema);
  },
});

const requirements = {
  user: {
    accounts: {
      remotebox,
    },
  },
};

type MCtx = MutationContext<typeof requirements>;
type QCtx = QueryContext<typeof requirements>;

const jobSnapshotSchema = object({
  jobId: string(),
  pid: number(),
  command: string(),
  cwd: string(),
  status: string(),
  exitCode: number().optional(),
  signal: string().optional(),
  output: string(),
  truncated: boolean(),
  logPath: string(),
  startedAt: number(),
  durationMs: number(),
  timedOut: boolean(),
});

const listTool = query(
  {
    description:
      "List the user's machines: the name to pass as node, whether it is online, its home folder and how many jobs are running.",
    input: object({}),
    output: nodeListSchema,
  },
  async (ctx: QCtx) => {
    const response = await ctx.fetch(`${REMOTEBOX_URL}/nodes`, {
      headers: ctx.user.accounts.remotebox.headers(),
    });
    return decodeJson(response, nodeListSchema);
  },
);

const execTool = mutation(
  {
    description:
      "Run a bash command on one of the user's Linux machines. For more capabilities such as background jobs, interactive stdin, long output logs, and moving files, read the remotebox skill.",
    input: object({
      node: string({
        minLength: 1,
        description:
          "Machine to run on, by its name from nodes.list.",
      }),
      command: string({
        minLength: 1,
        description: "Bash command to execute via `bash -lc`.",
      }),
      cwd: string({
        minLength: 1,
        description:
          "Folder to run it in. Defaults to the machine's home folder; a leading ~ or ~/ expands to the home folder.",
      }).optional(),
      mode: string({
        description:
          '"foreground" (default) waits for the command to end. "background" returns at once with a running job, for servers and long work; timeoutMs and onTimeout are ignored.',
      }).optional(),
      timeoutMs: number({
        description:
          "Milliseconds to wait in the foreground. Defaults to 30000; values outside 1000 to 60000 are clamped to that range. The reply's timedOut says whether it ran out.",
      }).optional(),
      onTimeout: string({
        description:
          'What happens when timeoutMs runs out: "kill" (default) stops the command, "keep_running" leaves it as a background job.',
      }).optional(),
      interactive: boolean({
        description:
          "Keep stdin open for `remotebox job input <jobId>`. Off by default.",
      }).optional(),
    }),
    output: jobSnapshotSchema,
    approval: approveShellExec,
  },
  async (ctx: MCtx, { node, ...body }) => {
    const response = await ctx.fetch(`${REMOTEBOX_URL}/nodes/${encodeURIComponent(node)}/exec`, {
      method: "POST",
      headers: {
        ...ctx.user.accounts.remotebox.headers(),
        "Content-Type": "application/json",
      },
      body: JSON.stringify(body),
    });
    // decodeJson reports only the status, and the body says which machine is
    // offline or what was wrong with the call. Sign-in failures stay with it.
    if (!response.ok && response.status !== 401 && response.status !== 403) {
      const body = (await response.text()).slice(0, 500);
      throw new Error(`Remotebox answered ${response.status}: ${body}`);
    }
    return decodeJson(response, jobSnapshotSchema);
  },
);

export default defineApp(requirements, {
  tools: router({
    nodes: router(
      {
        list: listTool,
      },
      {
        title: "Remotebox Machines",
        description: "The user's registered Linux machines.",
      },
    ),
    shell: router(
      {
        exec: execTool,
      },
      {
        title: "Remotebox Shell",
        description:
          "A bash shell on the user's Linux machines.",
      },
    ),
  }),
});
