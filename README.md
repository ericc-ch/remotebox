# remotebox

Connect your personal Linux machines to cloud AI agents through [Executor](https://executor.sh), using **Cloudflare Workers + Tunnels + Access + Effect v4**.

## Add a machine

You need your own router first: see [Deploy the router](#deploy-the-router). Then download `remotebox-linux-x64` or `remotebox-linux-arm64` from the [latest release](https://github.com/ericc-ch/remotebox/releases/latest) and run it with your router's address:

```bash
install -m 755 remotebox-linux-x64 ~/.local/bin/remotebox
remotebox --url https://remotebox.example.com
```

It prints a link and a code. Open the link, check that the code matches, and approve. The machine is named after its hostname unless you pass `--name`. The address is remembered, so from then on plain `remotebox` is enough.

`remotebox` runs in the foreground. To start it at boot, use your own service manager; [`systemd/remotebox.service`](systemd/remotebox.service) is an example user unit.

- `remotebox status` shows whether it is connected.
- `remotebox logout` removes the machine. For one you no longer have, open `/enroll` on the router and remove it there.
- `remotebox login` enrolls again without starting. Using a name that is taken replaces the machine that has it.

`cloudflared` is used from `PATH`, or downloaded once and checked against a pinned checksum. On NixOS, build from source, since the release binary needs `nix-ld`.

## Architecture

```
agent -> Access -> router Worker -> Access -> tunnel -> cloudflared -> daemon
        (you)     (D1 registry)    (router only)
```

- **`packages/daemon`**: the `remotebox` binary. It enrolls the machine, runs `cloudflared` as a child process, and serves `/health`, `/exec`, `/dl/:token` and `/ul/:token` on `127.0.0.1:4891`. It also serves its own subcommands (`share`, `receive`, `jobs`, `job`) on a user-only Unix socket. Agents run those through `shell.exec`.
- **`packages/router`**: a Worker at `https://remotebox.example.com`. It looks machines up in D1 and proxies `/nodes/:node/*`, `/dl/:node/:token` and `/ul/:node/:token` to `https://<tunnel-id>-remotebox.example.com`. It also handles enrollment, creating each machine's tunnel and DNS record through Cloudflare's API. Every enrollment gets a new hostname, because Cloudflare keeps sending an old one to its old tunnel for a while.
- **`packages/protocol`**: the enrollment API, defined once with Effect's `HttpApi`. The router implements it and the daemon calls it.
- **`packages/e2e`**: the tests. They run the real binary in containers against a deployed stage.
- **`packages/executor`**: an Executor app exposing one tool, `shell.exec`, with an optional `node`.
- **`alchemy.run.ts`**: the infrastructure for all of it, plus a tunnel, WAF and rate limits for a machine that runs T3 Code. Adding a machine doesn't involve it.

### Who is checked where

| Hop | Check |
|---|---|
| Caller to router | Access login, owner only. `/dl`, `/ul` and `/enroll/device` are public |
| Anyone to a machine's hostname | Access lets only the router's service token through |
| Router to daemon | The daemon verifies the caller's own Access login, passed on in `X-Remotebox-Assertion` |
| `/dl` and `/ul` | An unguessable link that works once |
| New machine to router | A device code, approved by the signed-in owner |

## Deploy the router

Create `~/.config/remotebox/config.json` from [`config.example.json`](config.example.json). `nodes` is only for machines that run T3 Code. `defaultNode` is the machine used when a call names none.

The router creates tunnels and DNS records with its own Cloudflare API token. Make one with **Cloudflare Tunnel: Edit** on the account and **DNS: Edit** on the zone, and put it in `.env`:

```bash
REMOTEBOX_ENROLL_TOKEN="<token>"
```

```bash
bun install
bun run infra:plan
bun run infra:deploy
```

To try changes, deploy another stage with `REMOTEBOX_CONFIG` pointing at a config **without** a `t3Subdomain`. The T3 rules cover the whole zone, so a second stage would overwrite production's.

Before destroying a stage, remove its machines on `/enroll`. Alchemy doesn't know about their tunnels.

## Deploy the Executor app

Copy `packages/executor/config.example.ts` to `config.ts` and fill in the host.

```bash
executor apps create --name "Remotebox" --files packages/executor
executor apps deploy --app <app-id> --files packages/executor
```

Connect your **Remotebox** account in Executor via **Sign in with Cloudflare Access**.

## Develop

```bash
bun run typecheck
bun run lint
bun run build   # dist/remotebox
```

The tests need Docker, `cloudflared` and a deployed stage, and open the browser if you aren't signed in to it. They use the node name `devbox`, so don't point them at a stage where that is a real machine:

```bash
REMOTEBOX_E2E_URL=https://remotebox-dev.example.com bun run test
```
