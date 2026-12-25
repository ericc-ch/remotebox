import * as HttpServerResponse from "effect/http/HttpServerResponse";
import { html } from "hono/html";
import type { Node } from "./registry.ts";

const STYLE = html`<style>
:root{color-scheme:light dark}
body{font:16px/1.5 system-ui,sans-serif;max-width:28rem;margin:12vh auto;padding:0 1rem}
h1{font-size:1.4rem}
code{font-size:1.5rem;letter-spacing:.1em}
form{display:inline}
button,input{font:inherit;padding:.5rem 1rem}
li{display:flex;justify-content:space-between;align-items:center;margin:.5rem 0}
ul{padding:0}
</style>`;

/** Hono escapes whatever is put into its templates, except other templates. */
type Html = ReturnType<typeof html>;

function page(
  title: string,
  body: Html,
  status = 200,
  headers: Record<string, string> = {},
) {
  const document = html`<!doctype html><html lang="en"><meta charset="utf-8"><meta name="viewport" content="width=device-width"><title>${title}</title>${STYLE}<h1>${title}</h1>${body}</html>`;
  return HttpServerResponse.html(document.toString()).pipe(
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
  html`<form method="post" action="/enroll/${action}"><input type="hidden" name="${field}" value="${value}"><button>${label}</button></form>`;

export const messagePage = (title: string, text: string, status = 200) =>
  page(title, html`<p>${text}</p>`, status);

export const approvePage = (
  node: string,
  userCode: string,
  replaces: boolean,
) =>
  page(
    `Add ${node}?`,
    html`<p>Approve only if this machine shows the same code:</p><p><code>${userCode}</code></p>${
      replaces &&
      html`<p><strong>${node} is already enrolled.</strong> Approving disconnects the machine that has the name now.</p>`
    }${button("approve", "code", userCode, "Approve")} ${button("deny", "code", userCode, "Deny")}`,
  );

export const addingPage = (node: string, userCode: string) =>
  page(`Adding ${node}...`, html`<p>This takes a few seconds.</p>`, 200, {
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
    html`<p>Commands stop reaching it at once. To add it back, you need to run remotebox login on it.</p>${button("remove", "node", node, "Remove")} <a href="/enroll">Cancel</a>`,
  );

export const managePage = (nodes: ReadonlyArray<Node>) =>
  page(
    "Remotebox machines",
    html`${
      nodes.length === 0
        ? html`<p>None enrolled.</p>`
        : html`<ul>${nodes.map(
            ({ name }) =>
              html`<li>${name} <a href="/enroll/remove?node=${name}">Remove</a></li>`,
          )}</ul>`
    }<form action="/enroll"><input name="code" placeholder="ABCD-EFGH" aria-label="Code" required> <button>Add</button></form>`,
  );
