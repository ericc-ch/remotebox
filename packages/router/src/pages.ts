import * as HttpServerResponse from "effect/http/HttpServerResponse";
import type { Node } from "./registry.ts";

const STYLE = `
:root{color-scheme:light dark}
body{font:16px/1.5 system-ui,sans-serif;max-width:28rem;margin:12vh auto;padding:0 1rem}
h1{font-size:1.4rem}
code{font-size:1.5rem;letter-spacing:.1em}
form{display:inline}
button,input{font:inherit;padding:.5rem 1rem}
li{display:flex;justify-content:space-between;align-items:center;margin:.5rem 0}
ul{padding:0}`;

const escapeHtml = (text: string): string =>
  text.replace(/[&<>"']/g, (char) => `&#${char.charCodeAt(0)};`);

function page(
  title: string,
  body: string,
  status = 200,
  headers: Record<string, string> = {},
) {
  const html = `<!doctype html><html lang="en"><meta charset="utf-8"><meta name="viewport" content="width=device-width"><title>${escapeHtml(title)}</title><style>${STYLE}</style><h1>${escapeHtml(title)}</h1>${body}</html>`;
  return HttpServerResponse.html(html).pipe(
    HttpServerResponse.setStatus(status),
    HttpServerResponse.setHeaders({
      "cache-control": "no-store",
      "content-security-policy":
        "default-src 'none'; style-src 'unsafe-inline'; form-action 'self'; frame-ancestors 'none'; base-uri 'none'",
      // no-referrer would also blank the Origin header the forms are checked by.
      "referrer-policy": "same-origin",
      ...headers,
    }),
  );
}

const button = (action: string, field: string, value: string, label: string) =>
  `<form method="post" action="/enroll/${action}"><input type="hidden" name="${field}" value="${escapeHtml(value)}"><button>${label}</button></form>`;

export const messagePage = (title: string, text: string, status = 200) =>
  page(title, `<p>${escapeHtml(text)}</p>`, status);

export const approvePage = (
  node: string,
  userCode: string,
  replaces: boolean,
) =>
  page(
    `Add ${node}?`,
    `<p>Approve only if this machine shows the same code:</p><p><code>${escapeHtml(userCode)}</code></p>${
      replaces
        ? `<p><strong>${escapeHtml(node)} is already enrolled.</strong> Approving disconnects the machine that has the name now.</p>`
        : ""
    }${button("approve", "code", userCode, "Approve")} ${button("deny", "code", userCode, "Deny")}`,
  );

export const addingPage = (node: string, userCode: string) =>
  page(`Adding ${node}...`, "<p>This takes a few seconds.</p>", 200, {
    refresh: `2; url=/enroll?code=${userCode}`,
  });

export const approvedPage = (node: string) =>
  messagePage(
    `${node} added`,
    "It connects in a few seconds. You can close this page.",
  );

export const removePage = (node: string) =>
  page(
    `Remove ${node}?`,
    `<p>It disconnects at once. To add it back, you need to run remotebox login on it.</p>${button("remove", "node", node, "Remove")} <a href="/enroll">Cancel</a>`,
  );

export const managePage = (nodes: ReadonlyArray<Node>) =>
  page(
    "Remotebox machines",
    `${
      nodes.length === 0
        ? "<p>None enrolled.</p>"
        : `<ul>${nodes
            .map(
              ({ name }) =>
                `<li>${escapeHtml(name)} <a href="/enroll/remove?node=${escapeHtml(name)}">Remove</a></li>`,
            )
            .join("")}</ul>`
    }<form action="/enroll"><input name="code" placeholder="ABCD-EFGH" aria-label="Code" required> <button>Add</button></form>`,
  );
