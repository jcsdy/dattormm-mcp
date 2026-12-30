# Datto RMM MCP Server

[![CI](https://github.com/jcsdy/dattormm-mcp/actions/workflows/ci.yml/badge.svg)](https://github.com/jcsdy/dattormm-mcp/actions/workflows/ci.yml)
[![License: Apache 2.0](https://img.shields.io/badge/License-Apache_2.0-blue.svg)](LICENSE)
[![Node.js](https://img.shields.io/badge/node-26-brightgreen.svg)](https://nodejs.org/)

**Give your AI assistant direct access to Datto RMM.** Find devices, triage alerts, check Windows patch status, review audits, and run jobs and read their output through natural language.

This is a [Model Context Protocol (MCP)](https://modelcontextprotocol.io/) server that connects Claude (or any MCP-compatible client) to the [Datto RMM v2 API](https://rmm.datto.com/help/en/Content/2SETUP/APIv2.htm). It runs in Docker and is designed to be published with **Cloudflare Tunnel** behind **Cloudflare Access** (SSO), with a bearer token option for deployments that don't use Access.

> **Self-hosted, single tenant.** Datto RMM credentials come from environment variables, and people sign in with Cloudflare Access or a bearer token. Clients never send Datto RMM credentials themselves.

> **Read-only by default.** Out of the box, the server exposes only the 18 tools that read data. Set `READ_ONLY=false` to enable the 3 tools that resolve alerts, run jobs on devices and set user-defined fields.

## Table of Contents

- [Quick Start](#quick-start)
- [Prerequisites](#prerequisites)
- [Getting Your Datto RMM Credentials](#getting-your-datto-rmm-credentials)
- [Configuration (.env)](#configuration-env)
- [Docker Compose](#docker-compose)
- [Securing the Server](#securing-the-server)
  - [Cloudflare Tunnel + Access](#option-a-cloudflare-tunnel--access-sso-recommended)
  - [Bearer token](#option-b-bearer-token)
- [Connecting MCP Clients](#connecting-mcp-clients)
- [Tools](#tools)
- [Text From Devices](#text-from-devices)
- [Rate Limits](#rate-limits)
- [Development](#development)
- [Troubleshooting](#troubleshooting)

---

## Quick Start

No clone or build needed: the image is published to GitHub Container Registry.

```bash
# 1. Get the compose file and the .env template
mkdir dattormm-mcp && cd dattormm-mcp
curl -fsSLO https://raw.githubusercontent.com/jcsdy/dattormm-mcp/main/docker-compose.yml
curl -fsSL https://raw.githubusercontent.com/jcsdy/dattormm-mcp/main/.env.example -o .env

# 2. Configure
nano .env        # set the DATTO_* credentials and an auth method (see below)

# 3. Start (using Cloudflare? Finish the Cloudflare steps first, see below)
docker compose up -d

# 4. Check it's running
curl http://127.0.0.1:8080/health
docker compose logs -f dattormm-mcp
```

The MCP endpoint is `http://<host>:8080/mcp`. To publish it with Cloudflare Tunnel, keep the container stopped until you've finished the steps in [Securing the Server](#securing-the-server).

---

## Prerequisites

- **Docker** with the Compose plugin (`docker compose version` should work)
- A **Datto RMM** account where you can turn on API access and generate API keys; see [Getting Your Datto RMM Credentials](#getting-your-datto-rmm-credentials).
- One of:
  - a **Cloudflare** account with a domain, for Cloudflare Tunnel + Access (recommended), or
  - a **bearer token** you generate yourself (`openssl rand -hex 32`)
- Node.js 26 only if you want to build or run without Docker

---

## Getting Your Datto RMM Credentials

The server signs in with an API key that belongs to a Datto RMM user.

1. In Datto RMM, go to **Setup → Global Settings → Access Control** and turn on **Enable API Access**.
2. Go to **Setup → Users** and open the user the server should act as.
3. Click **Generate API Keys**:
   - the **API Key** goes in `DATTO_API_KEY`
   - the **API Secret Key** goes in `DATTO_API_SECRET`
4. Save the user.
5. Set `DATTO_PLATFORM` to your platform: `pinotage`, `merlot`, `concord`, `vidal`, `zinfandel` or `syrah`. It's the first part of the web address you use for Datto RMM.

Things to know:

- **The server can do whatever that user can do.** The user's security level decides which sites, devices and components the AI can reach. Keep `READ_ONLY=true` (the default) unless you need to run jobs or resolve alerts.
- **Copy the secret straight away.** You can't see it again after leaving the page, and generating new keys stops the old ones working.
- **`datto_list_device_jobs` needs the Audit: View permission**, because it reads the activity log.
- **Use a dedicated user** for this server, so its jobs are easy to spot. The [rate limit](#rate-limits) is still shared by the whole account.

---

## Configuration (.env)

Docker Compose reads `.env` from the same folder as `docker-compose.yml` and passes the values to the container. Start from the template ([`.env.example`](.env.example)) and edit it.

### Required

| Variable | Description |
|---|---|
| `DATTO_API_KEY` | API Key |
| `DATTO_API_SECRET` | API Secret Key |
| `DATTO_PLATFORM` | `pinotage`, `merlot`, `concord`, `vidal`, `zinfandel` or `syrah`. Defaults to `concord`. |
| **At least one auth method:** | |
| `CF_ACCESS_TEAM_DOMAIN` + `CF_ACCESS_AUD` | Cloudflare Access: your team domain (e.g. `acme.cloudflareaccess.com`) and the Access application's AUD tag. |
| `MCP_BEARER_TOKEN` | Static bearer token(s), comma-separated. |

The HTTP server **refuses to start** with no auth method configured, unless you set `ALLOW_UNAUTHENTICATED=true` (only for a port reachable solely from a trusted network).

### Optional

| Variable | Default | Description |
|---|---|---|
| `READ_ONLY` | `true` | Set to `false` to enable resolving alerts, running jobs and setting device fields |
| `ALLOWED_HOSTS` | any | Host-header allowlist (DNS-rebinding protection), e.g. your public hostname plus `localhost` |
| `CLOUDFLARE_TUNNEL_TOKEN` | — | Needed only for the bundled `cloudflared` service (`--profile tunnel`) |
| `DATTO_API_URL` | from the platform | API base URL, to override `DATTO_PLATFORM` |
| `DATTO_REQUEST_TIMEOUT_MS` | `60000` | Datto RMM request timeout |
| `DATTO_UNTRUSTED_MARKERS` | `on` | `off` stops marking device text as data; see [Text From Devices](#text-from-devices) |
| `CHARACTER_LIMIT` | `50000` | Maximum characters per tool result |
| `MCP_BRAND_NAME`, `MCP_BRAND_LOGO_URL`, `MCP_BRAND_PRIMARY_COLOR`, `MCP_BRAND_ACCENT_COLOR`, `MCP_BRAND_BG`, `MCP_BRAND_TEXT` | — | Name, logo and colours for the alert card |
| `MCP_PATH` | `/mcp` | MCP endpoint path |
| `LOG_LEVEL` | `info` | `debug`, `info`, `warn` or `error` (JSON logs on stderr) |
| `TRANSPORT` / `HOST` / `PORT` | `http` / `0.0.0.0` / `8080` | Set by the Docker image; change only when running outside Docker |
| `ALLOW_UNAUTHENTICATED` | `false` | Allow HTTP with no inbound auth |

The compose file passes through the required settings plus `READ_ONLY`, `ALLOWED_HOSTS` and `LOG_LEVEL`. To use any other setting from this table, add it under `environment:` in `docker-compose.yml`, e.g. `CHARACTER_LIMIT: ${CHARACTER_LIMIT:-50000}`.

### Example `.env`

```bash
# --- Datto RMM ---
DATTO_API_KEY=paste-api-key
DATTO_API_SECRET=paste-api-secret-key
DATTO_PLATFORM=concord

# --- Auth: Cloudflare Access (recommended) ---
CF_ACCESS_TEAM_DOMAIN=acme.cloudflareaccess.com
CF_ACCESS_AUD=4714c1358e65fe4b408ad6d432a5f878f08194bdb4752441fd56faefa9b2b6f2

# --- Auth: bearer token (optional, or instead of Cloudflare Access) ---
MCP_BEARER_TOKEN=

# --- Server ---
ALLOWED_HOSTS=dattormm-mcp.example.com,localhost,127.0.0.1,dattormm-mcp
READ_ONLY=true

# --- Cloudflare Tunnel (only with --profile tunnel) ---
CLOUDFLARE_TUNNEL_TOKEN=eyJhIjoi...
```

> Never commit `.env`; it's already in `.gitignore`.

---

## Docker Compose

```yaml
services:
  dattormm-mcp:
    container_name: dattormm-mcp
    image: ghcr.io/jcsdy/dattormm-mcp:latest
    restart: unless-stopped
    ports:
      - 8080:8080
    environment:
      DATTO_API_KEY: ${DATTO_API_KEY}
      DATTO_API_SECRET: ${DATTO_API_SECRET}
      DATTO_PLATFORM: ${DATTO_PLATFORM:-concord}
      CF_ACCESS_TEAM_DOMAIN: ${CF_ACCESS_TEAM_DOMAIN:-}
      CF_ACCESS_AUD: ${CF_ACCESS_AUD:-}
      MCP_BEARER_TOKEN: ${MCP_BEARER_TOKEN:-}
      READ_ONLY: ${READ_ONLY:-true}
      ALLOWED_HOSTS: ${ALLOWED_HOSTS:-}
      LOG_LEVEL: ${LOG_LEVEL:-info}
```

The full [`docker-compose.yml`](docker-compose.yml) also has an optional `cloudflared` service, which only starts with `--profile tunnel`.

| | |
|---|---|
| **Image** | `ghcr.io/jcsdy/dattormm-mcp`, Node 26 Alpine, for `linux/amd64` and `linux/arm64` |
| **Port** | `8080` (MCP endpoint `/mcp`, health check `/health`) |
| **Volume** | None needed: the server keeps no state on disk |

### Image tags

| Tag | Contents |
|---|---|
| `latest` | Latest build of `main` |
| `1.0.0`, `1.0`, `1` | Releases (pin one of these in production, e.g. `image: ghcr.io/jcsdy/dattormm-mcp:1.0.0`) |
| `sha-<commit>` | A specific commit |

### Start and stop

```bash
docker compose up -d                       # server only
docker compose --profile tunnel up -d      # server + Cloudflare Tunnel

docker compose ps                          # status and health
docker compose logs -f dattormm-mcp        # follow server logs
docker compose up -d                       # apply changes after editing .env
docker compose down                        # stop
```

### Updating

```bash
docker compose pull
docker compose up -d
```

### Building the image yourself

To run your own changes instead of the published image:

```bash
git clone https://github.com/jcsdy/dattormm-mcp.git
cd dattormm-mcp
cp .env.example .env       # then edit
docker build -t ghcr.io/jcsdy/dattormm-mcp:latest .
docker compose up -d
```

Compose uses the image you just built because it has the same name. Run `docker compose pull` later to go back to the published one.

### Without Compose

```bash
docker run -d \
  --name dattormm-mcp \
  --env-file .env \
  -p 8080:8080 \
  --restart unless-stopped \
  ghcr.io/jcsdy/dattormm-mcp:latest
```

---

## Securing the Server

A request is accepted if **any** auth method you've turned on accepts it. Datto RMM credentials never come from the client: every request uses the `DATTO_*` values from `.env`.

### Option A: Cloudflare Tunnel + Access (SSO). Recommended.

Cloudflare Tunnel publishes the server without opening any ports. Cloudflare Access puts your SSO login in front of it, and its **Managed OAuth** feature lets Claude complete that login. The server itself has no login page: it checks the signed token (`Cf-Access-Jwt-Assertion`) that Access adds to every request, so anything that bypasses Cloudflare is rejected.

> **Keep the Docker container stopped until step 5.** The tunnel route goes live before the Access policy exists, so starting the container last means the server is never reachable without protection. If it's already running, stop it with `docker compose down`.

All of these steps are in the [Cloudflare dashboard](https://dash.cloudflare.com/). Replace `example.com` with your own domain.

#### 1. Add a tunnel route

1. Go to **Networking → Tunnels** and open your tunnel. If you don't have one, click **Create Tunnel** first.
2. Open the **Routes** tab and click **Add route**.
3. Choose **Published application**.
4. Fill in the route and save it:

| Setting | Value |
|---|---|
| **Subdomain** | `dattormm-mcp` |
| **Domain** | Your domain, e.g. `example.com` |
| **Path** | Leave empty |
| **Service URL** | `http://<docker-host-ip>:8080` |

The port is the left-hand number under `ports:` in `docker-compose.yml`. If you run several MCP servers on one host, give each its own, e.g. `8083:8080`, and use that port here.

<details>
<summary>Using the bundled <code>cloudflared</code> container instead</summary>

If you don't already run `cloudflared` somewhere, the compose file includes one. Copy the tunnel token (the long `eyJ...` string in the tunnel's install command) into `CLOUDFLARE_TUNNEL_TOKEN` in your `.env`, and set the **Service URL** to `http://dattormm-mcp:8080`.

</details>

#### 2. Add the MCP server

1. Go to **Zero Trust → Access controls → MCP Portals**, open the **MCP servers** tab and click **Add MCP server**.
2. Fill in the form:

| Setting | Value |
|---|---|
| **Server name** | e.g. `Datto RMM MCP` |
| **HTTP URL** | `https://dattormm-mcp.example.com/mcp` (with `/mcp` on the end) |
| **Server ID** | `dattormm-mcp` |
| **Authentication type** | **OAuth** |
| **OAuth credentials** | **Automatic (recommended)** |
| **Protect this server with Managed OAuth** | On |
| **Access policies** | Add an existing **Allow** policy, or click **Create new policy**, for your SSO group or email domain. Only these people will be able to use the connector. |

3. Click **Save and connect server**.
4. The **Managed OAuth configuration** screen shows the **Application audience (AUD)** and **Team domain**. Copy both; you need them in step 4.
5. Click **Verify and connect**. When the `cloudflareaccess.com` sign-in page appears, press your browser's **Back** button. The container is still stopped, so the connection can't finish, but the MCP server is still created.

#### 3. Update the Access application

Adding the MCP server also creates an Access application with the same name. Don't create a second one for this hostname.

1. Go to **Zero Trust → Access controls → Applications** and open the new application, e.g. `Datto RMM MCP`.
2. On **Application details**, under **Authentication**, choose your identity provider in **Choose available identity providers for this application**.
3. Open the **Additional settings** tab and find **Managed OAuth**.
4. Turn on **Allow localhost clients** and **Allow loopback clients** (needed for Claude Code and other local tools).
5. Under **Allowed redirect URIs**, keep the existing entries and use **Add URI** to add both of these:

   ```text
   https://claude.ai/api/mcp/auth_callback
   https://claude.com/api/mcp/auth_callback
   ```

6. Save the application.

**Grant session duration** sets how long Claude stays connected before you sign in again. The default, **Same as session duration**, follows the application's session duration (e.g. 24 hours). Set it longer, e.g. `168h` (7 days), to sign in less often.

#### 4. Add the Access details to `.env`

Use the values you copied in step 2:

```bash
CF_ACCESS_TEAM_DOMAIN=yourteam.cloudflareaccess.com
CF_ACCESS_AUD=<the Application audience (AUD)>
ALLOWED_HOSTS=dattormm-mcp.example.com,localhost,127.0.0.1
```

Keep `127.0.0.1` in `ALLOWED_HOSTS`: Docker's health check uses it.

#### 5. Start the container

Now that the hostname is protected, start the server:

```bash
docker compose up -d
docker compose logs -f dattormm-mcp
```

If you use the bundled `cloudflared`, start both with `docker compose --profile tunnel up -d` instead.

Then [add the connector in Claude](#claude-claudeai-desktop-mobile).

Cloudflare's **MCP servers** list may show an error for this server because it was offline when you added it. To clear it, open the server's **⋯** menu, choose **Re-authenticate server** and sign in.

### Option B: bearer token

For deployments without Cloudflare Access, such as a private network, another reverse proxy, or scripts:

```bash
openssl rand -hex 32      # put the result in MCP_BEARER_TOKEN
```

Clients send `Authorization: Bearer <token>`. To rotate without downtime, list the old and new tokens comma-separated, move clients over, then remove the old one.

You can turn on both options, e.g. staff sign in with SSO through Access while an automation uses a bearer token. In that case the Access application must also let the automation through, for example with a service-token policy.

---

## Connecting MCP Clients

### Claude (claude.ai, desktop, mobile)

1. In Claude, go to **Settings → Connectors → Add custom connector**.
2. Enter a name, e.g. `Datto RMM`, and the URL `https://dattormm-mcp.example.com/mcp` (with `/mcp` on the end). Leave **Advanced settings** empty.
3. Click **Add**, then **Connect**. Claude opens your Cloudflare Access login; sign in with SSO.
4. Once connected, ask Claude to run `datto_check_connection` to confirm the Datto RMM side works.

claude.ai connectors support OAuth only, so they need [Option A](#option-a-cloudflare-tunnel--access-sso-recommended). On a Team or Enterprise plan, an owner may need to add the connector for the organisation first.

### Claude Code

```bash
# Behind Cloudflare Access (OAuth sign-in in the browser)
claude mcp add --transport http dattormm https://dattormm-mcp.example.com/mcp

# With a bearer token
claude mcp add --transport http dattormm https://dattormm-mcp.example.com/mcp \
  --header "Authorization: Bearer <token>"
```

### Local stdio (Claude Desktop config, no Docker networking)

```json
{
  "mcpServers": {
    "dattormm": {
      "command": "node",
      "args": ["/path/to/dattormm-mcp/dist/index.js"],
      "env": {
        "TRANSPORT": "stdio",
        "DATTO_API_KEY": "your-api-key",
        "DATTO_API_SECRET": "your-api-secret-key",
        "DATTO_PLATFORM": "concord"
      }
    }
  }
}
```

stdio needs no inbound auth: only the local client can reach it.

---

## Tools

Read tools are always available. Write tools change data or run scripts on devices, and only appear when `READ_ONLY=false`.

| Area | Read | Write |
|---|---|---|
| Connection | `datto_check_connection` | – |
| Sites | `datto_list_sites`, `datto_get_site` | – |
| Devices | `datto_list_devices`, `datto_find_device`, `datto_get_device`, `datto_get_device_audit` | `datto_set_device_udf` |
| Patches | `datto_get_device_patches`, `datto_get_site_patches` | – |
| Alerts | `datto_list_alerts`, `datto_get_alert` | `datto_resolve_alert` |
| Components & jobs | `datto_list_components`, `datto_list_device_jobs`, `datto_get_job`, `datto_get_job_components`, `datto_get_job_results`, `datto_get_job_stdout`, `datto_get_job_stderr` | `datto_run_quickjob` |

Every tool carries MCP annotations, so clients can require approval for anything that isn't read-only. `datto_run_quickjob` executes a script on a real machine, so keep approval on for it.

In apps that support MCP Apps, `datto_get_alert` shows the alert as a card, with a **Resolve alert** button when writes are enabled.

### Example prompts

- "Show me the open critical alerts for Contoso."
- "Which patches is APP-HV-HOST06 missing, and do any need a reboot?"
- "What software is installed on RECEPTION-PC?"
- "Did last night's cleanup job succeed on SERVER01? Show me its output."

---

## Text From Devices

Hostnames, alert details, installed software names and script output all come from the managed devices. A compromised device could put text there that's written to look like instructions to the AI. The server wraps those results in `<datto-data>` tags with a reminder to treat them as data.

This makes such an attack less likely to work, but it's no guarantee. What really limits the damage is keeping `READ_ONLY=true`, giving the API user a narrow security level, and requiring approval for write tools.

---

## Rate Limits

Datto RMM allows **600 reads** and **100 writes** in any 60 seconds, counted across the whole account. Beyond that it answers `HTTP 429`, and if calls continue it blocks the server's IP address for about 5 minutes. So the server:

- never retries after a 429, and holds back further calls until the wait is over
- returns a structured error with `retry_after_seconds`, telling the model how long to wait
- never resubmits a job or change after a server error

---

## Development

```bash
git clone https://github.com/jcsdy/dattormm-mcp.git
cd dattormm-mcp
npm install
```

```bash
npm run build     # compile TypeScript to dist/
npm run smoke     # run the built server against a mock Datto RMM API (auth, rate limits, tools)
npm run dev       # watch mode (set the env vars first)
npm start         # run dist/index.js
npm run build:ui  # rebuild the alert card after changing ui/
```

### Publishing a release

The [Publish Docker image](.github/workflows/docker-publish.yml) workflow builds and pushes the image on every push to `main` (`latest`) and on every version tag:

```bash
git tag v1.0.0
git push origin v1.0.0     # publishes 1.0.0, 1.0 and 1
```

**First publish only:** GitHub creates the package as private. To let `docker compose pull` work without logging in, open the package on GitHub (your profile → **Packages** → `dattormm-mcp`) → **Package settings** → **Change visibility** → **Public**.

### Project structure

```
dattormm-mcp/
├── src/
│   ├── index.ts              # Entry point: server factory, HTTP/stdio transport
│   ├── config.ts             # Environment configuration
│   ├── auth.ts               # Cloudflare Access JWT + bearer token middleware
│   ├── log.ts                # JSON logger (stderr)
│   ├── alertCard.ts          # Data and branding for the alert card
│   ├── untrustedContent.ts   # Marks text from devices as data
│   ├── datto/
│   │   ├── client.ts         # Datto RMM API client: sign-in, paging, rate limits
│   │   └── deviceJobs.ts     # Job history for a device
│   └── tools/                # One file per API area
├── scripts/
│   ├── smoke.ts              # End-to-end self-test
│   └── mock-datto.ts         # Mock Datto RMM API used by the self-test
├── ui/                       # Alert card MCP App (built into src/generated)
├── Dockerfile                # Node 26 Alpine, non-root, healthcheck
├── docker-compose.yml        # Pulls the published image; optional cloudflared
└── .env.example              # Configuration template
```

Built with the MCP TypeScript SDK v2 (`@modelcontextprotocol/server`), Express, Zod 4 and `jose`.

---

## Troubleshooting

| Symptom | Fix |
|---|---|
| `docker compose up` says the image is denied or not found | The package hasn't been published yet, or is still private. See the first-publish steps in [Publishing a release](#publishing-a-release), or build it yourself. |
| Container exits with "Refusing to start the HTTP server without authentication" | Set `CF_ACCESS_TEAM_DOMAIN` + `CF_ACCESS_AUD` and/or `MCP_BEARER_TOKEN` in `.env`. |
| Container exits with "DATTO_PLATFORM must be one of" | Set it to `pinotage`, `merlot`, `concord`, `vidal`, `zinfandel` or `syrah`. |
| Tools say credentials are missing, or `/health` shows `"dattoConfigured": false` | Set `DATTO_API_KEY` and `DATTO_API_SECRET`, then `docker compose up -d`. |
| "Datto RMM refused the API key" | Wrong key, secret or platform, or API access is turned off under **Setup → Global Settings → Access Control**. |
| Tool calls fail with 403 | The user's security level doesn't allow that action, site or device. |
| `datto_run_quickjob` fails with HTTP 500 | Usually the user's component level is below the component's level. Check both in Datto RMM. |
| Write tools are missing | `READ_ONLY` defaults to `true`. Set `READ_ONLY=false` and restart. |
| HTTP 429, or "blocked this server's IP" | See [Rate Limits](#rate-limits). |
| Claude's sign-in fails with a redirect URI error | Add both Claude callback URLs to **Allowed redirect URIs** in the Access application's Managed OAuth settings. |
| Sign-in works but every tool call gets 401 | `CF_ACCESS_AUD` doesn't match the application's AUD, or `CF_ACCESS_TEAM_DOMAIN` isn't your team domain. The logs show "Rejected Cloudflare Access JWT". |
| Container shows `unhealthy` | `ALLOWED_HOSTS` is set but doesn't include `127.0.0.1`. |
| 403 "Invalid Host" | Add the hostname in the error to `ALLOWED_HOSTS`. |
| Check auth end to end | Ask the assistant to run `datto_check_connection`. |

## License

Apache License 2.0. See [LICENSE](LICENSE).
