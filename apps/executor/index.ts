import {
  array,
  bearer,
  boolean,
  decodeJson,
  defineApp,
  defineProvider,
  literal,
  mutation,
  number,
  oauth2,
  object,
  query,
  router,
  string,
} from "apps";
import type { Infer, MutationContext, QueryContext } from "apps";
import { approveJobAction, approveShellExec } from "./approval.js";
import { REMOTEBOX_HOST, REMOTEBOX_URL } from "./config.js";
const VALID_ACTIONS = new Set(["status", "tail", "stdin", "eof", "kill"]);
const VALID_SIGNALS = new Set(["SIGTERM", "SIGKILL", "SIGINT"]);

const healthSchema = object({
  ok: literal(true),
  uptimeMs: number(),
  activeJobs: number(),
});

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

type QCtx = QueryContext<typeof requirements>;
type MCtx = MutationContext<typeof requirements>;

const jobSummarySchema = object({
  jobId: string(),
  pid: number(),
  command: string(),
  cwd: string(),
  status: string(),
  exitCode: number().optional(),
  signal: string().optional(),
  logPath: string(),
  startedAt: number(),
  durationMs: number(),
});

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

const jobListSchema = object({
  jobs: array(jobSummarySchema),
});

const daemonMediaSchema = object({
  path: string(),
  mimeType: string(),
  bytes: number(),
  data: string(),
});

const daemonDownloadSchema = object({
  token: string(),
  path: string(),
  filename: string(),
  mimeType: string(),
  bytes: number(),
  expiresAt: number(),
});

const mintDownloadOutputSchema = object({
  url: string(),
  node: string(),
  path: string(),
  filename: string(),
  mimeType: string(),
  bytes: number(),
  expiresAt: number(),
});

const daemonUploadSchema = object({
  token: string(),
  path: string(),
  filename: string(),
  maxBytes: number(),
  overwrite: boolean(),
  expiresAt: number(),
});

const mintUploadOutputSchema = object({
  url: string(),
  node: string(),
  path: string(),
  filename: string(),
  maxBytes: number(),
  overwrite: boolean(),
  expiresAt: number(),
});

const imageContentSchema = object({
  type: literal("image"),
  data: string(),
  mimeType: string(),
});

const readMediaOutputSchema = object({
  path: string(),
  mimeType: string(),
  bytes: number(),
  image: imageContentSchema.optional(),
  data: string().optional(),
});

type ReadMediaOutput = Infer<typeof readMediaOutputSchema>;

function jsonHeaders(ctx: QCtx | MCtx): Record<string, string> {
  return {
    ...ctx.user.accounts.remotebox.headers(),
    "Content-Type": "application/json",
  };
}

function nodeUrl(node: string | undefined, path: string): string {
  return node !== undefined && node.length > 0
    ? `${REMOTEBOX_URL}/nodes/${encodeURIComponent(node)}${path}`
    : `${REMOTEBOX_URL}${path}`;
}

const nodesTool = query(
  {
    description:
      "List all configured remotebox machines and check which ones are currently online.",
    input: object({}),
    output: nodeListSchema,
  },
  async (ctx: QCtx) => {
    const response = await ctx.fetch(`${REMOTEBOX_URL}/nodes`, {
      method: "GET",
      headers: ctx.user.accounts.remotebox.headers(),
    });
    return decodeJson(response, nodeListSchema);
  },
);

const execTool = mutation(
  {
    description:
      "Run a bash command on a remotebox machine (defaults to the router default node). Waits up to waitMs (default 15000, max 60000) and automatically detaches into a tracked background job if still running, or detaches immediately when background is true.",
    input: object({
      node: string({
        minLength: 1,
        description: "Optional target machine name from shell.nodes. Omit to use the default node.",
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
          "Milliseconds to wait before detaching (clamped to 60000). Use 0 with background: true for immediate async execution.",
      }).optional(),
      background: boolean({
        description: "If true, return immediately with a running jobId.",
      }).optional(),
      interactive: boolean({
        description:
          "If true, keep stdin open for shell.job stdin/eof actions. Defaults to false (stdin ignored).",
      }).optional(),
    }),
    output: jobSnapshotSchema,
    approval: approveShellExec,
  },
  async (ctx: MCtx, { node, ...body }) => {
    const response = await ctx.fetch(nodeUrl(node, "/exec"), {
      method: "POST",
      headers: jsonHeaders(ctx),
      body: JSON.stringify(body),
    });
    return decodeJson(response, jobSnapshotSchema);
  },
);

const jobTool = mutation(
  {
    description:
      "Inspect, tail output from, send stdin/eof to, or kill a running or completed shell job on a remotebox machine.",
    input: object({
      node: string({
        minLength: 1,
        description: "Optional target machine name from shell.nodes. Omit to use the default node.",
      }).optional(),
      jobId: string({
        minLength: 1,
        description: "Job ID returned by shell.exec.",
      }),
      action: string({
        description: 'One of "status", "tail", "stdin", "eof", or "kill".',
      }),
      maxBytes: number({
        description: 'Maximum trailing bytes to return for action "tail".',
      }).optional(),
      input: string({
        description:
          'Text to write to stdin for action "stdin" (requires interactive: true).',
      }).optional(),
      signal: string({
        description: 'Signal for action "kill": "SIGTERM", "SIGKILL", or "SIGINT".',
      }).optional(),
    }),
    output: jobSnapshotSchema,
    approval: approveJobAction,
  },
  async (ctx: MCtx, input) => {
    if (!VALID_ACTIONS.has(input.action)) {
      throw new Error(
        `Invalid action "${input.action}". Expected one of: status, tail, stdin, eof, kill.`,
      );
    }
    if (input.signal !== undefined && !VALID_SIGNALS.has(input.signal)) {
      throw new Error(
        `Invalid signal "${input.signal}". Expected one of: SIGTERM, SIGKILL, SIGINT.`,
      );
    }

    const payload =
      input.action === "tail"
        ? {
            action: "tail",
            ...(input.maxBytes !== undefined ? { maxBytes: input.maxBytes } : {}),
          }
        : input.action === "stdin"
          ? { action: "stdin", input: input.input ?? "" }
          : input.action === "eof"
            ? { action: "eof" }
            : input.action === "kill"
              ? {
                  action: "kill",
                  ...(input.signal !== undefined ? { signal: input.signal } : {}),
                }
              : { action: "status" };

    const response = await ctx.fetch(
      nodeUrl(input.node, `/jobs/${encodeURIComponent(input.jobId)}`),
      {
        method: "POST",
        headers: jsonHeaders(ctx),
        body: JSON.stringify(payload),
      },
    );
    return decodeJson(response, jobSnapshotSchema);
  },
);

const jobsTool = query(
  {
    description:
      "List tracked shell job summaries on a remotebox machine, newest first.",
    input: object({
      node: string({
        minLength: 1,
        description: "Optional target machine name from shell.nodes. Omit to use the default node.",
      }).optional(),
    }),
    output: jobListSchema,
  },
  async (ctx: QCtx, { node }) => {
    const response = await ctx.fetch(nodeUrl(node, "/jobs"), {
      method: "GET",
      headers: ctx.user.accounts.remotebox.headers(),
    });
    return decodeJson(response, jobListSchema);
  },
);

const readMediaTool = query(
  {
    description:
      "Read an image or PDF file from a remotebox machine (hidden dotfiles and system directories are blocked). Images are returned as native MCP image content.",
    input: object({
      node: string({
        minLength: 1,
        description: "Optional target machine name from shell.nodes. Omit to use the default node.",
      }).optional(),
      path: string({
        minLength: 1,
        description: "Absolute or relative path to an image or PDF on the machine.",
      }),
    }),
    output: readMediaOutputSchema,
  },
  async (ctx: QCtx, { node, path }): Promise<ReadMediaOutput> => {
    const response = await ctx.fetch(nodeUrl(node, "/media"), {
      method: "POST",
      headers: jsonHeaders(ctx),
      body: JSON.stringify({ path }),
    });
    const media = await decodeJson(response, daemonMediaSchema);

    if (media.mimeType.startsWith("image/")) {
      return {
        path: media.path,
        mimeType: media.mimeType,
        bytes: media.bytes,
        image: {
          type: "image",
          data: media.data,
          mimeType: media.mimeType,
        },
      };
    }

    return {
      path: media.path,
      mimeType: media.mimeType,
      bytes: media.bytes,
      data: media.data,
    };
  },
);

const mintDownloadTool = mutation(
  {
    description:
      "Mint a short-lived, single-use HTTPS download URL for a regular file on a remotebox machine (hidden dotfiles and system directories are blocked). The URL expires after ttlSeconds (default 60, max 300) and burns on the first GET.",
    input: object({
      node: string({
        minLength: 1,
        description: "Optional target machine name from shell.nodes. Omit to use the default node.",
      }).optional(),
      path: string({
        minLength: 1,
        description: "Absolute or relative path to a regular file on the machine.",
      }),
      ttlSeconds: number({
        description: "Optional expiry in seconds (clamped to 5-300, default 60).",
      }).optional(),
    }),
    output: mintDownloadOutputSchema,
  },
  async (ctx: MCtx, { node, ...body }) => {
    const target = node !== undefined && node.length > 0 ? node : undefined;
    const response = await ctx.fetch(nodeUrl(target, "/downloads"), {
      method: "POST",
      headers: jsonHeaders(ctx),
      body: JSON.stringify(body),
    });
    const minted = await decodeJson(response, daemonDownloadSchema);
    return {
      url:
        target !== undefined
          ? `${REMOTEBOX_URL}/dl/${encodeURIComponent(target)}/${minted.token}`
          : `${REMOTEBOX_URL}/dl/${minted.token}`,
      node: target ?? "default",
      path: minted.path,
      filename: minted.filename,
      mimeType: minted.mimeType,
      bytes: minted.bytes,
      expiresAt: minted.expiresAt,
    };
  },
);

const mintUploadTool = mutation(
  {
    description:
      "Mint a short-lived, single-use HTTPS PUT upload URL for writing a regular file onto a remotebox machine (hidden dotfiles and system directories are blocked, parent directory must exist, and existing files require overwrite: true). The URL expires after ttlSeconds (default 60, max 300) and burns on the first PUT.",
    input: object({
      node: string({
        minLength: 1,
        description: "Optional target machine name from shell.nodes. Omit to use the default node.",
      }).optional(),
      path: string({
        minLength: 1,
        description: "Absolute or relative target file path on the machine (parent directory must already exist).",
      }),
      ttlSeconds: number({
        description: "Optional expiry in seconds (clamped to 5-300, default 60).",
      }).optional(),
      overwrite: boolean({
        description: "If true, allow atomically replacing an existing regular file at path. Defaults to false.",
      }).optional(),
    }),
    output: mintUploadOutputSchema,
  },
  async (ctx: MCtx, { node, ...body }) => {
    const target = node !== undefined && node.length > 0 ? node : undefined;
    const response = await ctx.fetch(nodeUrl(target, "/uploads"), {
      method: "POST",
      headers: jsonHeaders(ctx),
      body: JSON.stringify(body),
    });
    const minted = await decodeJson(response, daemonUploadSchema);
    return {
      url:
        target !== undefined
          ? `${REMOTEBOX_URL}/ul/${encodeURIComponent(target)}/${minted.token}`
          : `${REMOTEBOX_URL}/ul/${minted.token}`,
      node: target ?? "default",
      path: minted.path,
      filename: minted.filename,
      maxBytes: minted.maxBytes,
      overwrite: minted.overwrite,
      expiresAt: minted.expiresAt,
    };
  },
);

const healthTool = query(
  {
    description:
      "Check whether a specific remotebox machine's daemon is reachable and healthy.",
    input: object({
      node: string({
        minLength: 1,
        description: "Optional target machine name from shell.nodes. Omit to use the default node.",
      }).optional(),
    }),
    output: healthSchema,
  },
  async (ctx: QCtx, { node }) => {
    const response = await ctx.fetch(nodeUrl(node, "/health"), {
      method: "GET",
      headers: ctx.user.accounts.remotebox.headers(),
    });
    return decodeJson(response, healthSchema);
  },
);

export default defineApp(requirements, {
  tools: router({
    shell: router(
      {
        nodes: nodesTool,
        exec: execTool,
        job: jobTool,
        jobs: jobsTool,
        readMedia: readMediaTool,
        mintDownload: mintDownloadTool,
        mintUpload: mintUploadTool,
        health: healthTool,
      },
      {
        title: "Remotebox Shell",
        description:
          "Multi-machine bash, async job, media, and one-time file transfer bridge to your personal Linux machines.",
        instructions:
          "Read the packaged `remotebox` skill before running commands. Call `shell.nodes` to see online machines, and pass `node` when targeting a non-default box.",
      },
    ),
  }),
});
