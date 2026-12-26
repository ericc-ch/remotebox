import * as HttpServerResponse from "effect/http/HttpServerResponse";
import { html } from "hono/html";
import type { Node } from "./registry.ts";
import { LOGO, STYLE } from "./style.ts";

/** Hono escapes whatever is put into its templates, except other templates. */
type Html = ReturnType<typeof html>;

function page(
  title: string,
  body: Html,
  status = 200,
  headers: Record<string, string> = {},
) {
  const document = html`<!doctype html><html lang="en"><meta charset="utf-8"><meta name="viewport" content="width=device-width"><title>${title} - Remotebox</title>${STYLE}<body>${LOGO}<main><h1>${title}</h1>${body}</main></body></html>`;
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

const button = (
  action: "approve" | "deny" | "remove",
  field: string,
  value: string,
  label: string,
) =>
  html`<form method="post" action="/enroll/${action}"><input type="hidden" name="${field}" value="${value}"><button class="button ${action === "approve" ? "approve" : "deny"}">${label}</button></form>`;

export const messagePage = (title: string, text: string, status = 200) =>
  page(title, html`<p>${text}</p>`, status);

export const approvePage = (
  node: string,
  userCode: string,
  replaces: boolean,
) =>
  page(
    `Add ${node}?`,
    html`<p>Your agents will be able to run commands on this machine. Approve only if it shows the same code:</p><div class="code">${userCode}</div>${
      replaces &&
      html`<p class="warning"><strong>${node} is already added.</strong> Approving disconnects the machine that has the name now.</p>`
    }<div class="actions">${button("approve", "code", userCode, "Approve")}${button("deny", "code", userCode, "Deny")}</div>`,
  );

export const addingPage = (node: string, userCode: string) =>
  page(`Adding ${node}...`, html`<p>This takes a few seconds.</p>`, 200, {
    refresh: `2; url=/enroll?code=${userCode}`,
  });

export const approvedPage = (node: string) =>
  messagePage(
    `${node} added`,
    "Start remotebox daemon on it to connect it. You can close this page.",
  );

export const removePage = (node: string) =>
  page(
    `Remove ${node}?`,
    html`<p>Commands stop reaching it at once. To add it back, run remotebox logout and then remotebox login on it.</p><div class="actions">${button("remove", "node", node, "Remove")}<a class="button secondary" href="/enroll">Cancel</a></div>`,
  );

export const managePage = (nodes: ReadonlyArray<Node>) =>
  page(
    "Your machines",
    html`${
      nodes.length === 0
        ? html`<p class="subtle">None added yet.</p>`
        : html`<ul class="machines">${nodes.map(
            ({ name }) =>
              html`<li>${name}<a class="button secondary small" href="/enroll/remove?node=${name}">Remove</a></li>`,
          )}</ul>`
    }<div class="divider"></div><form class="field" action="/enroll"><label for="code">Add a machine</label><input id="code" name="code" placeholder="Code from remotebox login" autocomplete="off" required><button class="button primary">Continue</button></form>`,
  );
