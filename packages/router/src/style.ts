import { raw } from "hono/html";

/**
 * Follows Cloudflare Access's login page, which is what the owner sees right
 * before these pages: the same colors, sizes and controls, in light and dark.
 */
export const STYLE = raw(`<style>
:root {
  color-scheme: light dark;
  --canvas: light-dark(oklch(98.75% 0 0), oklch(10% 0 0));
  --card: light-dark(#fff, oklch(17% 0 0));
  --tint: light-dark(oklch(97% 0 0), oklch(26.9% 0 0));
  --control: light-dark(#fff, oklch(21% 0.006 285.885));
  --line: light-dark(oklch(14.5% 0 0 / 0.1), oklch(32% 0 0));
  --hairline: light-dark(oklch(93.5% 0 0), oklch(26.9% 0 0));
  --focus: light-dark(oklch(15% 0 0), oklch(93.5% 0 0));
  --text: light-dark(oklch(21% 0.006 285.885), oklch(97% 0 0));
  --subtle: light-dark(oklch(55.6% 0 0), oklch(70.8% 0 0));
  --placeholder: light-dark(oklch(70.8% 0 0), oklch(55.6% 0 0));
  --primary: light-dark(oklch(57.72% 0.2324 260), oklch(52% 0.21 260));
  --approve: oklch(62.7% 0.19 149.214);
  --deny: oklch(62% 0.19 25.331);
  --warning-tint: light-dark(oklch(98.5% 0.023 94.2), oklch(23.9% 0.037 71.4));
  --warning-text: light-dark(oklch(53% 0.144 57.5), oklch(75% 0.183 55.934));
  --shadow: 0 1px 2px 0 rgb(0 0 0 / 0.05);
}
* { box-sizing: border-box; }
body {
  margin: 0;
  min-height: 100dvh;
  padding: 32px 8px;
  display: flex;
  flex-direction: column;
  align-items: center;
  justify-content: center;
  gap: 20px;
  background: var(--canvas);
  color: var(--text);
  font: 14px/21px ui-sans-serif, system-ui, sans-serif;
  -webkit-font-smoothing: antialiased;
}
.logo {
  display: flex;
  align-items: center;
  gap: 10px;
  font-size: 26px;
  line-height: 36px;
  font-weight: 700;
  letter-spacing: -0.03em;
}
.logo svg { height: 34px; }
main {
  width: 100%;
  max-width: 460px;
  /* Balances the logo, so the card sits in the middle. */
  margin-bottom: 56px;
  padding: 32px;
  display: flex;
  flex-direction: column;
  gap: 16px;
  background: var(--card);
  border: 1px solid var(--line);
  border-radius: 8px;
  box-shadow: var(--shadow);
}
h1, h2, p, ul, form { margin: 0; }
h1 { font-size: 20px; line-height: 28px; font-weight: 600; overflow-wrap: anywhere; }
h2, label { font-size: 14px; line-height: 21px; font-weight: 500; }
.code {
  padding: 12px 16px;
  background: var(--tint);
  border: 1px solid var(--hairline);
  border-radius: 6px;
  font: 600 24px/32px ui-monospace, monospace;
  letter-spacing: 0.1em;
  text-align: center;
}
.warning {
  padding: 12px 16px;
  border-radius: 8px;
  background: var(--warning-tint);
  color: var(--warning-text);
}
.actions { display: grid; grid-template-columns: 1fr 1fr; gap: 12px; }
.field { display: flex; flex-direction: column; gap: 4px; }
.field button { margin-top: 8px; }
.machines { padding: 0; list-style: none; border: 1px solid var(--line); border-radius: 8px; }
.machines li {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 12px;
  padding: 10px 10px 10px 16px;
  font-weight: 500;
  overflow-wrap: anywhere;
}
.machines li + li { border-top: 1px solid var(--hairline); }
.subtle { color: var(--subtle); }
.divider { height: 1px; background: var(--hairline); }
input {
  width: 100%;
  height: 40px;
  padding: 0 16px;
  font: inherit;
  color: inherit;
  background: var(--control);
  border: 1px solid var(--line);
  border-radius: 8px;
}
input::placeholder { color: var(--placeholder); opacity: 1; }
input:focus {
  outline: 2px solid transparent;
  border-color: color-mix(in oklch, var(--focus) 50%, transparent);
  box-shadow: 0 0 0 0.5px color-mix(in oklch, var(--focus) 50%, transparent);
}
.button {
  display: inline-flex;
  align-items: center;
  justify-content: center;
  width: 100%;
  height: 40px;
  padding: 0 16px;
  font: 500 14px/20px ui-sans-serif, system-ui, sans-serif;
  color: #fff;
  text-decoration: none;
  white-space: nowrap;
  cursor: pointer;
  border: 1px solid color-mix(in oklch, var(--color), black 10%);
  border-radius: 8px;
  background: linear-gradient(to bottom, color-mix(in oklch, var(--color), white 15%), var(--color));
  box-shadow: inset 0 1px 0 0 color-mix(in oklch, var(--color), white 30%), var(--shadow);
}
.button:hover { background: linear-gradient(to bottom, color-mix(in oklch, var(--color), white 30%), var(--color)); }
.button:focus-visible { outline: 2px solid var(--color); outline-offset: 2px; }
.primary { --color: var(--primary); }
.approve { --color: var(--approve); }
.deny { --color: var(--deny); }
.secondary {
  --color: var(--primary);
  color: var(--text);
  background: var(--card);
  border-color: var(--line);
  box-shadow: var(--shadow);
}
.secondary:hover { background: var(--tint); }
.small { width: auto; height: 26px; padding: 0 8px; font-size: 12px; line-height: 16px; border-radius: 6px; }
@media (max-width: 480px) {
  body { justify-content: flex-start; padding: 32px 16px 16px; }
  main { padding: 20px; margin-bottom: 0; }
}
</style>`);

/** A box with a shell prompt in it. */
export const LOGO = raw(`<div class="logo"><svg viewBox="0 0 34 34" fill="none" stroke="currentColor" stroke-width="3.4" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><rect x="2" y="2" width="30" height="30" rx="7"/><path d="m10 11 6 6-6 6M19 23h6"/></svg>Remotebox</div>`);
