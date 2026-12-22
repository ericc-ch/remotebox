# remotebox

Connect your personal Linux machines (`desktop`, `laptop`, and future boxes) to cloud AI agents through [Executor](https://executor.sh), using **Cloudflare Workers VPC + Cloudflare Tunnels + Cloudflare Access Managed OAuth + Effect v4**.

## Architecture

- **`packages/daemon`**: Local Effect v4 HTTP API server (`127.0.0.1:4891`) verifying `Cf-Access-Jwt-Assertion` with `effect/jose`, serving `/health`, `/exec`, `/jobs`, `/media`, `/downloads`, `/dl/:token`, `/uploads`, and `/ul/:token`. Identical on every machine, never exposed directly on DNS.
- **`apps/router`**: Thin Cloudflare Worker at `https://remotebox.example.com` (with `workersDev: false`) behind Cloudflare Access Managed OAuth. Routes `/nodes/:node/*`, `/dl/:node/:token`, and `/ul/:node/:token` straight to each machine's private `VpcService` tunnel binding, and fans out `/nodes` health checks at the edge.
- **`apps/executor`**: Executor app using `oauth2({ discover: "https://remotebox.example.com" })`, exposing `shell.nodes`, `shell.exec`, `shell.job`, `shell.jobs`, `shell.readMedia`, `shell.mintDownload`, `shell.mintUpload`, and `shell.health` with an optional `node` selector.
- **`alchemy.run.ts`**: Single unified Alchemy IaC stack provisioning one `cloudflared` tunnel per machine, `VpcService` bindings for `remotebox`, the `remotebox.example.com` Worker + Access apps, and public ingress + WAF/rate-limit rules for any machine running T3 Code (`t3.example.com`, etc.).

## Deploying & Cutting Over

### 1. Install dependencies & verify types

```bash
bun install
bun run typecheck
```

### 2. Plan & deploy Cloudflare infra

```bash
export REMOTEBOX_OWNER_EMAIL="<your email>"
bun run infra:plan
bun run infra:deploy
```

Note: `t3.example.com` is included under `desktop` in `NODES`. Check `infra:plan` before deploying so you know when `t3.example.com` switches from the old `t3-tunnel` tunnel to `remotebox-desktop-prod`.

### 3. Configure each machine

On each machine (`desktop`, `laptop`), create `~/.config/remotebox/daemon.env`:

```bash
REMOTEBOX_HOST="127.0.0.1"
REMOTEBOX_PORT="4891"
CF_ACCESS_ISSUER="https://<your-team>.cloudflareaccess.com"
CF_ACCESS_AUD="<accessAud from remotebox alchemy output>"
CF_ACCESS_EMAIL="<your email>"
```

And `~/.config/remotebox/tunnel.env` (mode `600`) with that machine's token from `tunnelTokens`:

```bash
TUNNEL_TOKEN="<tunnelTokens.<node> from alchemy state>"
```

Enable `remotebox.service` and `remotebox-tunnel.service` (e.g. in `nixos-config/machines/shared.nix`). Make sure outbound UDP 7844 (QUIC) is allowed for Workers VPC.

### 4. Deploy the Executor app & sign in

```bash
executor apps create --name "Remotebox" --files apps/executor
executor apps deploy --app <app-id> --files apps/executor
```

Connect your **Remotebox** account in Executor via **Sign in with Cloudflare Access**, test `shell.nodes` + `shell.exec` on both `desktop` and `laptop`, then retire the old `pc-bridge` and `t3-tunnel` stacks.
