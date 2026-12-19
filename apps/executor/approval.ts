import type { Approval } from "apps/operations/approval";

const RISKY_PATTERNS: ReadonlyArray<RegExp> = [
  /\b(sudo|doas|pkexec|run0|su)\b/i,
  /\brm\b[^\n]*(-[a-z]*[rf][a-z]*|--recursive|--force)/i,
  /\bfind\b[^\n]*-delete\b/i,
  /\bmkfs\b/i,
  /\bdd\s+if=/i,
  /\b(shutdown|reboot|poweroff|halt)\b/i,
  /\bsystemctl\b[^\n]*\b(stop|disable|restart|mask|daemon-reload)\b/i,
  /\bgit\s+push\b[^\n]*(--force|-f|\+[a-z0-9_/-])/i,
  /\bgit\s+reset\s+--hard\b/i,
  /\b(chmod|chown)\b[^\n]*(-R|--recursive)/i,
  /(\.ssh\/|\/etc\/shadow|\/etc\/sudoers)/i,
  /\|\s*(ba)?sh\b/i,
];

export const approveShellExec: Approval<{ readonly command: string }> = ({
  toolInput,
}) => {
  for (const pattern of RISKY_PATTERNS) {
    if (pattern.test(toolInput.command)) {
      return "user-approval";
    }
  }
  return "approved";
};

export const approveJobAction: Approval<{ readonly action: string }> = ({
  toolInput,
}) => (toolInput.action === "stdin" ? "user-approval" : "approved");
