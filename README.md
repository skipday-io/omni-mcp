<p align="center">
  <img width="100%" src="assets/banner.jpg" alt="Omni-MCP — Self-Hosted MCP Server with OAuth 2.1 & Reverse SSH" />
</p>

<p align="center">
  <a href="https://github.com/skipday-io/omni-mcp/releases"><img title="Release" src="https://img.shields.io/github/v/release/skipday-io/omni-mcp?style=for-the-badge&color=0EA5E9&label=Release" /></a>
  <a href="LICENSE"><img title="License" src="https://img.shields.io/badge/License-MIT-1B7F4C?style=for-the-badge&logo=opensourceinitiative&logoColor=white" /></a>
  <a href="#requirements--prerequisites"><img title="Node.js" src="https://img.shields.io/badge/Node.js-%3E%3D22.18-339933?style=for-the-badge&logo=nodedotjs&logoColor=white" /></a>
  <a href="#why-omni-mcp-exists"><img title="TypeScript" src="https://img.shields.io/badge/TypeScript-Native_(Zero--Build)-3178C6?style=for-the-badge&logo=typescript&logoColor=white" /></a>
</p>
<p align="center">
  <a href="#authentication--security-model"><img title="Protocol" src="https://img.shields.io/badge/Protocol-MCP_%2B_OAuth_2.1_PKCE-F59E0B?style=for-the-badge&logo=letsencrypt&logoColor=white" /></a>
  <a href="#architecture--unified-port-model"><img title="Transport" src="https://img.shields.io/badge/Transport-Reverse_SSH_Tunnel-161B22?style=for-the-badge&logo=openssh&logoColor=white" /></a>
  <a href="#quick-start-zero-to-running"><img title="Process Manager" src="https://img.shields.io/badge/Daemon-PM2-2B037A?style=for-the-badge&logo=pm2&logoColor=white" /></a>
  <a href="https://github.com/skipday-io"><img title="Author" src="https://img.shields.io/badge/Author-skipday--io-161B22?style=for-the-badge&logo=github&logoColor=white" /></a>
</p>

<p align="center">
  • <a href="#why-omni-mcp-exists">Overview</a>
  • <a href="#architecture--unified-port-model">Architecture</a>
  • <a href="#requirements--prerequisites">Prerequisites</a>
  • <a href="#quick-start-zero-to-running">Setup</a>
  • <a href="#authentication--security-model">Security</a>
  • <a href="#available-tools-by-platform">Tools</a>
  • <a href="#environment-variables">Config</a>
  • <a href="#troubleshooting">Troubleshooting</a>
  • <a href="LICENSE">License</a>
  • <a href="https://github.com/skipday-io/omni-mcp/issues">Issues</a> •
</p>

> **Omni-MCP**: A self-hosted, zero-build **Model Context Protocol (MCP)** server with built-in **OAuth 2.1 + PKCE** authentication, designed to connect your personal devices—**VPS, macOS, Ubuntu/Linux desktops, and Android (Termux)**—to MCP-compatible AI assistants (Gemini, Claude, ChatGPT, and CLI clients) over HTTPS. Runs directly on **Node.js ≥ 22.18** native TypeScript (`node src/server.ts`) with no build step, managed by **PM2**, and linked through a locked-down **reverse SSH tunnel** when a device sits behind NAT or a dynamic IP.

## Supported Node Platforms

<p align="left">
  <img src="https://img.shields.io/badge/VPS-Cloud_Linux-0EA5E9?style=for-the-badge&logo=linux&logoColor=white" alt="VPS Cloud Linux" />
  <img src="https://img.shields.io/badge/macOS-Desktop_%2F_Apple_Silicon-161B22?style=for-the-badge&logo=apple&logoColor=white" alt="macOS" />
  <img src="https://img.shields.io/badge/Ubuntu-Linux_Desktop-E95420?style=for-the-badge&logo=ubuntu&logoColor=white" alt="Ubuntu Linux" />
  <img src="https://img.shields.io/badge/Android-Termux-3DDC84?style=for-the-badge&logo=android&logoColor=white" alt="Android Termux" />
</p>

---

## Why Omni-MCP Exists

Most AI assistants run in the cloud and cannot reach your MacBook, home Linux desktop, or Android phone behind home routers, CGNAT, or mobile networks. Opening inbound ports on personal devices is fragile and unsafe.

Omni-MCP solves this with a **hub-and-spoke architecture**:
- One lightweight **Core VPS** holds your public HTTPS domain(s) and reverse proxy (Nginx or Caddy).
- Every personal device (**Client Node**) runs Omni-MCP locally on `127.0.0.1:<PORT>` and opens a restricted outbound **reverse SSH tunnel** (`ssh -R`) to the same port on the Core VPS.
- The reverse proxy terminates TLS and forwards `https://<node>.example.com` to `http://127.0.0.1:<PORT>`.
- Every node enforces **OAuth 2.1 + PKCE** (for browser/cloud AI clients) and an optional **static Bearer token** (for scripts and CLI clients).

---

## Architecture & Unified Port Model

To eliminate port-mapping confusion, the setup wizard uses a **unified port** on both sides of the tunnel:

```text
AI Assistant (HTTPS)
   │
   ▼
Core VPS — Nginx / Caddy (https://mac-mcp.example.com)
   │  proxy_pass http://127.0.0.1:18082
   ▼
Core VPS — Loopback 127.0.0.1:18082  ◄══ Reverse SSH Tunnel (ssh -R) ══  Client Device (127.0.0.1:18082)
                                                                          └── omni-mcp (Node.js)
```

- **Local port = Remote VPS port = Reverse proxy upstream port** (e.g., `18082` everywhere).
- During `pnpm configure`, the wizard inspects both the local device and the Core VPS over SSH, lists active MCP endpoints and occupied ports, and automatically proposes a port that is free on **both** machines.
- If a node runs directly on the Core VPS itself (`vps` role), no SSH tunnel is needed—Nginx/Caddy proxies straight to the local VPS process.

---

## Requirements & Prerequisites

### All Nodes (Core VPS, macOS, Ubuntu/Linux, Termux)
- **Node.js `>= 22.18`** (required for native TypeScript execution without a build step)
- **pnpm `>= 10`** (`corepack enable` or `npm install -g pnpm`)
- **PM2** (`npm install -g pm2` or `pnpm add -g pm2`)
- **OpenSSH client** (`ssh`, `ssh-keygen`) — required for Client Nodes connecting to a Core VPS

### Core VPS Only
- A Linux VPS (Ubuntu/Debian recommended) with a public IP and SSH access
- A domain or subdomain(s) with DNS `A`/`AAAA` records pointing to the VPS (e.g., `vps-mcp.example.com`, `mac-mcp.example.com`, `phone-mcp.example.com`)
- **Nginx + Certbot** *or* **Caddy** for HTTPS reverse proxying

### Optional Platform Extras
- **Common**: `tmux` (for persistent background terminal sessions via `session_*` tools)
- **Termux (Android)**: [Termux:API](https://f-droid.org/packages/com.termux.api/) app + `pkg install termux-api openssh tmux nodejs` (enables battery, notifications, clipboard, SMS, camera, location, TTS, and share tools)
- **macOS**: Homebrew (`brew`), `tesseract` (for `text_extract` OCR), `pm2`
- **Ubuntu/Linux Desktop**: `nvidia-smi` (for `gpu_info`), `imagemagick` (for `image_process`), `ufw` (for `firewall_status`)

---

## Quick Start (Zero to Running)

### 1. Install Prerequisites

**Ubuntu / Debian (VPS or Desktop):**
```bash
# Node.js 22+ (e.g. via NodeSource or nvm)
node -v   # must be >= v22.18.0

# pnpm and PM2
npm install -g pnpm pm2
```

**macOS:**
```bash
brew install node pnpm tmux
npm install -g pm2
```

**Android (Termux):**
```bash
pkg update && pkg upgrade -y
pkg install -y nodejs git openssh tmux termux-api
npm install -g pnpm pm2
```

### 2. Clone & Install Dependencies

```bash
git clone https://github.com/skipday-io/omni-mcp.git
cd omni-mcp
pnpm install
```

### 3. Run the Interactive Setup Wizard

```bash
pnpm configure
```

The wizard guides you through every step:
1. **Node Role**: Choose `vps`, `macos`, `ubuntu`, or `termux`.
2. **Core VPS Connection** *(Client Nodes only)*: Enter your VPS SSH target (`user@vps-ip`) and SSH port. The wizard inspects the VPS to show existing MCP nodes and occupied ports.
3. **Unified Port Selection**: Accept the verified-free suggested port (unused on both local device and VPS) or enter your own.
4. **Public HTTPS Domain**: Enter the public URL (e.g., `https://mac-mcp.example.com`) that your reverse proxy will serve.
5. **Dedicated Tunnel SSH Key** *(Client Nodes only)*: Generates a dedicated Ed25519 key pair at `secrets/mcp_tunnel` (private key stays local with `chmod 600`) and optionally installs/updates the locked-down public key on the Core VPS.
6. **Credentials**: Creates `secrets/auth.json` (`0600`) containing the `scrypt`-hashed OAuth login password, client secret, and static Bearer token.
7. **Configuration**: Writes `secrets/config.json` (`0600`) and prints a ready-to-paste **Nginx** and **Caddy** reverse proxy block for your VPS.

Re-run `pnpm configure` anytime to interactively edit individual settings (port, public URL, name/role, tunnel, or credentials) — it offers to cleanly restart everything with PM2 at the end.

> Save the generated **MCP OAuth Password** and **Static Bearer Token** in your password manager immediately—the password is stored only as a salted `scrypt` hash in `secrets/auth.json` and cannot be recovered later.

### 4. Start with PM2

```bash
pnpm pm2:up
pm2 status
```

To cleanly stop everything (server, SSH tunnel, child processes, and free the port):
```bash
pnpm stop   # stop (keep in PM2)
pnpm down   # stop + remove from PM2
```

This starts:
- `<name>` (e.g. `omni-mcp-macos`) — the Node.js MCP server listening on `127.0.0.1:<port>`
- `<name>-tunnel` *(Client Nodes only)* — the persistent reverse SSH tunnel to the Core VPS

To automatically restart on reboot:
- **Linux / macOS**: Run `pm2 startup`, execute the command it prints, then run `pm2 save`.
- **Termux (Android)**: Add `~/omni-mcp/scripts/watchdog.sh` to `~/.termux/boot/omni-mcp.sh` (using Termux:Boot) or a cron job.

### 5. Configure HTTPS Reverse Proxy on the Core VPS

Point your subdomain's DNS `A` record to your Core VPS IP, then configure either **Nginx** or **Caddy**.

#### Option A: Nginx + Certbot

Create `/etc/nginx/sites-available/mac-mcp.example.com`:

```nginx
server {
    listen 80;
    server_name mac-mcp.example.com;
    location / {
        return 301 https://$host$request_uri;
    }
}

server {
    listen 443 ssl http2;
    server_name mac-mcp.example.com;

    ssl_certificate     /etc/letsencrypt/live/mac-mcp.example.com/fullchain.pem;
    ssl_certificate_key /etc/letsencrypt/live/mac-mcp.example.com/privkey.pem;

    location / {
        proxy_pass http://127.0.0.1:18082;
        proxy_http_version 1.1;
        proxy_set_header Host $host;
        proxy_set_header X-Real-IP $remote_addr;
        proxy_set_header X-Forwarded-For $proxy_add_x_forwarded_for;
        proxy_set_header X-Forwarded-Proto $scheme;

        # Required for MCP Streamable HTTP / SSE long-lived connections
        proxy_set_header Connection "";
        proxy_buffering off;
        proxy_cache off;
        proxy_read_timeout 3600s;
        proxy_send_timeout 3600s;
    }
}
```

Enable the site, obtain a TLS certificate, and reload Nginx:

```bash
sudo ln -s /etc/nginx/sites-available/mac-mcp.example.com /etc/nginx/sites-enabled/
sudo certbot --nginx -d mac-mcp.example.com
sudo nginx -t && sudo systemctl reload nginx
```

#### Option B: Caddy (Automatic HTTPS)

Add to `/etc/caddy/Caddyfile`:

```caddy
mac-mcp.example.com {
    reverse_proxy 127.0.0.1:18082 {
        flush_interval -1
    }
}
```

Reload Caddy:

```bash
sudo systemctl reload caddy
```

### 6. Verify Health

```bash
curl https://mac-mcp.example.com/health
```

Expected response:

```json
{"ok":true,"service":"omni-mcp-macos","hostRole":"macos","platform":"macos","node":"v24.12.0"}
```

---

## What Changes on Your Core VPS (and How It Works)

When you add a Client Node (macOS, Ubuntu desktop, or Termux), Omni-MCP makes **only minimal, explicitly scoped changes** on the Core VPS:

### 1. `~/.ssh/authorized_keys` (on the VPS SSH user)
The wizard appends a single, commented, heavily restricted public key line for that device's dedicated `secrets/mcp_tunnel` key:

```text
# omni-mcp:omni-mcp-macos (port 18082, macos)
restrict,port-forwarding,permitlisten="127.0.0.1:18082",command="/bin/false" ssh-ed25519 AAAA... omni-mcp-macos
```

What each OpenSSH restriction does:
- `restrict`: Disables PTY allocation, X11 forwarding, agent forwarding, and user-rc execution by default.
- `port-forwarding`: Re-enables port forwarding *only*.
- `permitlisten="127.0.0.1:18082"`: Restricts this key so it can **only** bind loopback port `18082` on the VPS—never `0.0.0.0`, and never any other port.
- `command="/bin/false"`: Prevents interactive shell login even if someone attempts to SSH with this key.

Because this key is dedicated solely to the tunnel, revoking a device is as simple as deleting that one line from `~/.ssh/authorized_keys`.

### 2. Reverse Proxy Config (manual or copy-pasted from wizard output)
You add one virtual host block in Nginx (`/etc/nginx/sites-available/<domain>`) or Caddy (`/etc/caddy/Caddyfile`) pointing `https://<domain>` to `http://127.0.0.1:<PORT>`.

### 3. Recommended VPS `sshd_config` Keepalives (Optional)
If tunnels drop and take a minute to reclaim their port after a network switch (common on laptops and phones), add these lines to `/etc/ssh/sshd_config` on the Core VPS and reload `sshd`:

```text
ClientAliveInterval 30
ClientAliveCountMax 3
```

The client tunnel script (`scripts/run-tunnel.sh`) already sets `ExitOnForwardFailure=yes`, `ServerAliveInterval=30`, `ServerAliveCountMax=3`, and `TCPKeepAlive=yes`, and PM2 automatically restarts it with exponential backoff on disconnect.

---

## Authentication & Security Model

Omni-MCP supports **two authentication methods** on the `/mcp` endpoint:

### 1. OAuth 2.1 + PKCE + Password (Recommended for AI Assistants)
Used automatically by browser-based MCP clients (Gemini, Claude, ChatGPT, MCP Inspector):
- Advertises standard discovery metadata at `/.well-known/oauth-protected-resource` and `/.well-known/oauth-authorization-server`.
- Supports Dynamic Client Registration (`/register`), rate-limited to **20 registrations per 10 minutes** per IP.
- Enforces **PKCE (`S256`)** on authorization codes.
- Protects the `/authorize` login form with a per-request **HMAC-SHA256 CSRF token** (15-minute TTL, bound to `client_id` and `code_challenge`).
- Verifies your password against a salted **`scrypt`** hash (`secrets/auth.json`, mode `0600`) using constant-time comparison (`crypto.timingSafeEqual`).
- Enforces brute-force lockout (**5 failed attempts → 10-minute IP lockout**).
- Stores issued access/refresh tokens only as **SHA-256 hashes** in `secrets/state.json` (`0600`).

### 2. Static Bearer Token (For Scripts & CLI Clients)
Stored in `secrets/auth.json` (`bearerToken`, mode `0600`) and checked via constant-time comparison:

```bash
TOKEN=$(node -e "console.log(require('./secrets/auth.json').bearerToken)")
curl -X POST https://mac-mcp.example.com/mcp \
  -H "Authorization: Bearer $TOKEN" \
  -H "Content-Type: application/json" \
  -d '{"jsonrpc":"2.0","id":1,"method":"tools/list"}'
```

### Command & File Safety Controls
- **Risky command gate (`src/core/exec.ts`)**: Destructive shell patterns (such as `rm -rf`, `mkfs`, `dd of=/dev/`, `shutdown`, `reboot`, `chmod -R 777 /`, `git push --force`, `git reset --hard`) are blocked unless explicitly re-issued with `confirmed: true`.
- **Automatic file snapshots (`src/tools/common/files.ts`)**: Every `write` and `delete` call snapshots the previous file state under `.omni-mcp/snapshots/`, allowing rollback via the `undo` tool.
- **Localhost binding**: The Node server binds strictly to `127.0.0.1` by default—never directly to the public internet.

### Security Boundary (Read Before Deploying)
Omni-MCP is a **single-owner personal remote-control server**. Anyone who obtains your MCP OAuth password or static Bearer token can execute shell commands and read/write files with the privileges of the OS user running Omni-MCP.
- Always run behind **HTTPS** (never plain HTTP over the internet).
- Run on a **non-root** user account whenever possible.
- Use a strong, unique password (`16+` characters) and never commit `secrets/` to version control.

---

## Available Tools by Platform

| Layer | Highlights |
| :--- | :--- |
| **Common (all nodes)** | `run`, `run_digest`, `out_read`, `batch`, `cancel`, `read`, `write`, `delete`, `ls`, `mkdir`, `search`, `diff`, `undo`, `changes_list`, `session_start/run/poll/list/kill` (tmux), `system_info`, `context_pack`, `health`, `doctor`, `process_list`, `process_kill`, `ports_list`, `public_ip`, `speedtest`, `download`, `smart_install`, `cron_list/add/remove`, `recipe_save/list/run` |
| **VPS & Ubuntu/Linux** | `service_status`, `service_control`, `journal_logs`, `disk_usage`, `firewall_status`, `pm2_list/logs/restart`, plus VPS hub tools (`nodes_list`, `node_disconnect`, `node_revoke`) and desktop extras (`gpu_info`, `image_process`) |
| **macOS** | `macos_info`, `battery`, `wifi_info`, `bluetooth_info`, `volume_get/set`, `clipboard_get/set`, `notify`, `dialog`, `tts_speak`, `screenshot`, `open_app`, `open_url`, `app_quit`, `apps_list`, `apps_running`, `applescript_run`, `shortcuts_list/run`, `spotlight_search`, `brew_list`, `brew_services`, `launchctl_list`, `disk_list`, `disk_usage`, `firewall_status`, `caffeinate`, `sleep_display`, `defaults_read`, `image_info`, `text_extract` |
| **Termux (Android)** | `battery`, `wifi_info`, `location`, `notify`, `toast`, `ask`, `approve` (fingerprint), `clipboard_get/set`, `tts_speak`, `sms_inbox`, `sms_send`, `camera_photo`, `screenshot`, `open_url`, `share`, `backup`, `restore` |

---

## Configuration (`secrets/`)

Everything instance-specific lives under a single gitignored `secrets/` directory (mode `0700`):

| File | Purpose |
| :--- | :--- |
| `secrets/config.json` | Single source of truth: `name`, `role`, `host`, `port`, `publicUrl`, and `tunnel` settings (see [`config.example.json`](config.example.json)) |
| `secrets/auth.json` | Static credentials: `clientId`, `clientSecret`, `passwordHash` (`scrypt`), and `bearerToken` |
| `secrets/state.json` | Live OAuth clients and hashed access/refresh tokens |
| `secrets/mcp_tunnel` / `.pub` | Dedicated SSH reverse-tunnel key pair (when SSH tunnel mode is enabled) |

Both the server and tunnel read `secrets/config.json` directly on startup — PM2 never caches stale port/domain values. Existing nodes using legacy `.env` / `token` / `secrets/shim.json` / `key/` can migrate with `pnpm configure -- --migrate`.

---

## Troubleshooting

- **`Error: remote port forwarding failed for listen port <PORT>`**:
  Another process or stale SSH session on the Core VPS is already holding that port. Run `ss -tulpn | grep <PORT>` on the VPS to see what owns it, or re-run `pnpm configure` to pick a free port (or stop the stale listener).
- **OAuth login works locally but fails through reverse proxy**:
  Confirm `publicUrl` in `secrets/config.json` matches the exact external `https://...` URL (no trailing slash) and that Nginx/Caddy forwards `Host` and `X-Forwarded-Proto`.
- **Check live logs**:
  ```bash
  pm2 logs --lines 50
  ```

---

## Cleanup / Uninstall

To completely remove a node:

1. **Stop, delete PM2 processes, and free the port:**
   ```bash
   pnpm down
   ```
2. **Remove the tunnel key from the Core VPS:**
   Edit `~/.ssh/authorized_keys` on the Core VPS and delete the line under `# Omni-MCP reverse tunnel: <name>`.
3. **Remove the reverse proxy config on the Core VPS:**
   Delete `/etc/nginx/sites-enabled/<domain>` and `/etc/nginx/sites-available/<domain>` (then `sudo nginx -t && sudo systemctl reload nginx`), or remove the block from `/etc/caddy/Caddyfile` and reload Caddy.
4. **Remove local secrets and runtime state (optional):**
   ```bash
   rm -rf secrets .omni-mcp
   ```

---

## Glama MCP Server Listing

<a href="https://glama.ai/mcp/servers/skipday-io/omni-mcp">
  <img width="380" height="200" src="https://glama.ai/mcp/servers/skipday-io/omni-mcp/badges/card.svg" alt="Omni-MCP MCP server" />
</a>

View **Omni-MCP** on [Glama](https://glama.ai/mcp/servers/skipday-io/omni-mcp) to:
- Browse the server's metadata and inspect its quality score
- Test MCP interactions online using [MCP Inspector](https://glama.ai/mcp/inspector)

---

## License

[MIT](LICENSE)
