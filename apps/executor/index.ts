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
  router,
  string,
} from "apps";
import type { MutationContext } from "apps";
import { approveShellExec } from "./approval.js";
import { REMOTEBOX_HOST, REMOTEBOX_NODES, REMOTEBOX_URL } from "./config.js";

const nodeStatusSchema = object({
  name: string(),
  online: boolean(),
  uptimeMs: number().optional(),
  activeJobs: number().optional(),
  error: string().optional(),
});

const nodeListSchema = object({
  defaultNode: string(),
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
});

function nodeUrl(node: string | undefined, path: string): string {
  return node !== undefined && node.length > 0
    ? `${REMOTEBOX_URL}/nodes/${encodeURIComponent(node)}${path}`
    : `${REMOTEBOX_URL}${path}`;
}

const execTool = mutation(
  {
    description:
      "Run a bash command on one of the user's Linux machines. A command still running after waitMs becomes a background job: follow it with `remotebox job tail <jobId>`. Move files with `remotebox share <file>` and `remotebox receive <path>`. `remotebox --help` has the rest.",
    input: object({
      node: string({
        minLength: 1,
        description: `Machine to run on: ${REMOTEBOX_NODES.join(", ")}. Defaults to ${REMOTEBOX_NODES[0]}.`,
      }).optional(),
      command: string({
        minLength: 1,
        description: "Bash command to execute via `bash -lc`.",
      }),
      cwd: string({
        minLength: 1,
        description: "Optional working directory on the machine (defaults to $HOME).",
      }).optional(),
      waitMs: number({
        description:
          "Milliseconds to wait for the command (default 15000, max 60000). 0 returns at once with a running job.",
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
    const response = await ctx.fetch(nodeUrl(node, "/exec"), {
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
    shell: router(
      {
        exec: execTool,
      },
      {
        title: "Remotebox Shell",
        description:
          "A bash shell on your personal Linux machines.",
        instructions:
          "Read the packaged `remotebox` skill before running commands.",
      },
    ),
  }),
});
