<p align="center">
  <img width="100%" src="assets/banner.jpg" alt="Omni-MCP — Self-Hosted MCP Server with OAuth 2.1 & Reverse SSH" />
</p>

<p align="center">
  <a href="https://github.com/skipday-io/omni-mcp/releases"><img title="Release" src="https://img.shields.io/github/v/release/skipday-io/omni-mcp?style=for-the-badge&color=0EA5E9&label=Release" /></a>
  <a href="LICENSE"><img title="License" src="https://img.shields.io/badge/License-MIT-1B7F4C?style=for-the-badge&logo=opensourceinitiative&logoColor=white" /></a>
  <a href="#requirements--prerequisites"><img title="Node.js" src="https://img.shields.io/badge/Node.js-%3E%3D22.18-339933?style=for-the-badge&logo=nodedotjs&logoColor=white" /></a>
  <a href="#why-omni-mcp-exists"><img title="TypeScript" src="https://img.shields.io/badge/TypeScript-Native_(Zero--Build)-3178C6?style=for-the-badge&logo=typescript&logoColor=white" /></a>
  <a href="https://www.tensorblock.co/mcp/servers/github-skipday-io-omni-mcp-28db1894"><img title="TensorBlock MCP Index" alt="Indexed on TensorBlock MCP Index" src="https://mcp-index.tensorblock.co/v1/servers/github-skipday-io-omni-mcp-28db1894/badge.svg" height="28" /></a>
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
  • <a href="#generated-files-credentials--placement">Files &amp; Credentials</a>
  • <a href="#authentication--security-model">Security</a>
  • <a href="#available-tools-by-platform">Tools</a>
  • <a href="#troubleshooting">Troubleshooting</a>
  • <a href="docs/SETUP_GUIDE.md">Full Guide</a>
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
- One lightweight **Core VPS** holds your public HTTPS domain(s) and reverse proxy (Nginx or Caddy), and can optionally run its own `vps` hub node with tools (`nodes_list`, `node_disconnect`, `node_revoke`) to monitor and revoke spoke tunnels.
- Every personal device (**Client Node**) runs Omni-MCP locally on `127.0.0.1:<PORT>` and opens a restricted outbound **reverse SSH tunnel** (`ssh -R`) to the same port on the Core VPS.
- The reverse proxy terminates TLS and forwards `https://<node>.example.com` to `http://127.0.0.1:<PORT>`.
- Every node enforces **OAuth 2.1 + PKCE** (for browser/cloud AI clients) and a **static Bearer token** (for scripts and CLI clients).

---

## Architecture & Unified Port Model

To eliminate port-mapping confusion, the setup wizard uses a **unified port** on both sides of the tunnel:

```text
AI Assistant (HTTPS)
   │
   ▼
Core VPS — Nginx / Caddy (https://mac-mcp.example.com)
   │  proxy_pass http://127.0.0.1:18084
   ▼
Core VPS — Loopback 127.0.0.1:18084  ◄══ Reverse SSH Tunnel (ssh -R) ══  Client Device (127.0.0.1:18084)
                                                                          └── omni-mcp (Node.js)
```

| Role | Default Port | Transport Mode | Notes |
| :--- | :--- | :--- | :--- |
| `termux` | `18081` | Reverse SSH (`ssh`) | Android phone/tablet via Termux |
| `ubuntu` | `18082` | Reverse SSH (`ssh`) or direct HTTP (`http`) | Linux desktop/workstation |
| `vps` | `18083` | Direct HTTP (`http`, no tunnel) | Core VPS hub + node management tools |
| `macos` | `18084` | Reverse SSH (`ssh`) or direct HTTP (`http`) | macOS laptop/desktop |

- **Local port = Remote VPS port = Reverse proxy upstream port** (e.g., `18084` everywhere for macOS).
- During `pnpm configure`, the wizard inspects both the local device and the Core VPS over SSH (live TCP listeners, PM2 apps, `/health` probes, and offline `permitlisten` entries in `~/.ssh/authorized_keys`) and automatically proposes a port that is free on **both** machines.
- If a node runs directly on the Core VPS itself (`vps` role), no SSH tunnel is created—Nginx/Caddy proxies straight to `127.0.0.1:<PORT>`.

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
Omni-MCP uses **capability-gated tool registration**—optional tools are automatically enabled whenever their underlying binary is available on `PATH`:
- **Common**: `tmux` (`session_*`), `gh` (`git_pr`), `qrencode` (`qrcode`), `tesseract` / `pdftotext` (`text_extract`), `magick` / `convert` (`image_process`), `rclone` (`cloud_sync`), `speedtest` (`speedtest`)
- **Termux (Android)**: [Termux:API](https://f-droid.org/packages/com.termux.api/) app + `pkg install termux-api openssh tmux nodejs` (enables battery, notifications, clipboard, SMS, camera, location, TTS, fingerprint approval, and share tools)
- **macOS**: Homebrew (`brew`), `docker`, `pm2`, `tesseract`
- **Ubuntu/Linux Desktop & VPS**: `docker`, `nvidia-smi` (`gpu_info`), `ufw` (`firewall_status`), `xclip`/`wl-clipboard`, `scrot`/`grim`, `notify-send`

---

## Quick Start (Zero to Running)

> For a detailed multi-device walkthrough (including Termux:Boot, firewall tips, and connecting Gemini / Claude / ChatGPT), see [`docs/SETUP_GUIDE.md`](docs/SETUP_GUIDE.md).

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

The wizard (`scripts/setup.ts`) handles configuration, credential generation, key placement, and VPS registration in one flow:
1. **Node Role**: Choose `vps`, `macos`, `ubuntu`, or `termux` (auto-detects sensible defaults).
2. **Core VPS Connection** *(Client Nodes using SSH tunnel)*: Enter your VPS SSH target (`user@vps-ip`) and SSH port. The wizard probes the VPS to list active MCP nodes, offline registered ports, and occupied ports.
3. **Unified Port Selection**: Accept the verified-free suggested port (unused on both local device and VPS) or enter your own.
4. **Public HTTPS Domain**: Enter the public URL (e.g., `https://mac-mcp.example.com`) that your reverse proxy will serve.
5. **Dedicated Tunnel SSH Key** *(Client Nodes only)*: Generates a dedicated passwordless Ed25519 key pair at `secrets/mcp_tunnel` (`0600`) / `secrets/mcp_tunnel.pub` (`0644`) and optionally installs or updates the locked-down public key in the VPS's `~/.ssh/authorized_keys`.
6. **Credentials**: Creates `secrets/auth.json` (`0600`) containing `clientId`, `clientSecret`, `scrypt`-hashed OAuth login password (`passwordHash`), and static `bearerToken`.
7. **Configuration & Proxy Snippets**: Writes `secrets/config.json` (`0600`) atomically and prints ready-to-paste **Nginx** and **Caddy** reverse proxy blocks for your VPS.

Re-run `pnpm configure` anytime to enter **Edit settings** mode (change port with automatic VPS `permitlisten` sync, update domain/name/role/tunnel, rotate password & bearer token, or—on `vps` role—manage/disconnect/revoke connected client nodes).

> **Important:** Save the generated **MCP OAuth Password** and **Static Bearer Token** in your password manager immediately—the plaintext password is printed only once and is stored exclusively as a salted `scrypt` hash in `secrets/auth.json`.

### 4. Start with PM2 (or Run Directly)

```bash
pnpm pm2:up
pm2 status
```

Useful scripts from `package.json`:
```bash
pnpm pm2:up      # start or reload via PM2 and save process list
pnpm stop        # stop server, tunnel, and active child processes (keep in PM2)
pnpm down        # stop + remove from PM2
pnpm start       # run foreground server directly (supports --port <N> --host <IP>)
pnpm typecheck   # verify TypeScript types with tsc --noEmit
npx tsx scripts/smoke.ts  # local end-to-end smoke test (default SMOKE_PORT=8091)
```

`pnpm pm2:up` starts:
- `<name>` (e.g., `omni-mcp-macos`) — the Node.js MCP server listening on `127.0.0.1:<port>`
- `<name>-tunnel` *(Client Nodes with SSH tunnel enabled)* — the persistent reverse SSH tunnel to the Core VPS

To automatically restart on reboot:
- **Linux / macOS**: Run `pm2 startup`, execute the command it prints, then run `pm2 save`.
- **Termux (Android)**: Add `~/omni-mcp/scripts/watchdog.sh` to `~/.termux/boot/omni-mcp.sh` (using Termux:Boot) or a cron job.

### 5. Configure HTTPS Reverse Proxy on the Core VPS

Point your subdomain's DNS `A`/`AAAA` record to your Core VPS IP, then configure either **Nginx** or **Caddy**.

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
        proxy_pass http://127.0.0.1:18084;
        proxy_http_version 1.1;
        proxy_set_header Host $host;
        proxy_set_header X-Real-IP $remote_addr;
        proxy_set_header X-Forwarded-For $proxy_add_x_forwarded_for;
        proxy_set_header X-Forwarded-Proto $scheme;

        # Required for MCP Streamable HTTP / SSE long-lived connections
        proxy_set_header Connection "";
        proxy_buffering off;
        proxy_cache off;
        proxy_read_timeout 86400;
        proxy_send_timeout 86400;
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
    reverse_proxy 127.0.0.1:18084 {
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
{"ok":true,"service":"omni-mcp-macos","host_role":"macos","platform":"macos","node":"v24.12.0","runtime":"direct-ts"}
```

---

## Generated Files, Credentials & Placement

Omni-MCP keeps all instance-specific credentials and configuration strictly separated from tracked source code. Every generated local file lives inside two **gitignored** directories (`secrets/` and `.omni-mcp/`), plus ephemeral PM2 log files in `${TMPDIR:-/tmp}`.

```text
omni-mcp/
├── config.example.json          # Committed template (safe reference only)
├── secrets/                     # Gitignored (chmod 0700) — ALL credentials & config
│   ├── config.json              # 0600 — Node identity, port, publicUrl, tunnel settings
│   ├── auth.json                # 0600 — OAuth clientId/clientSecret, scrypt passwordHash, bearerToken
│   ├── state.json               # 0600 — Runtime OAuth dynamic clients & hashed access/refresh tokens
│   ├── mcp_tunnel               # 0600 — Dedicated Ed25519 private key (SSH tunnel nodes only)
│   └── mcp_tunnel.pub           # 0644 — Dedicated Ed25519 public key (installed on Core VPS)
└── .omni-mcp/                   # Gitignored — Runtime tool data (auto-created on server start)
    ├── outputs/                 # Full command outputs for run_digest / out_read (pruned to last 120)
    ├── snapshots/               # Pre-edit .bak file backups created before write/delete for undo
    ├── changes.jsonl            # Append-only file change audit log queried by changes_list
    └── recipes.json             # Saved multi-step task recipes (recipe_save / recipe_run)
```

### Complete Inventory of Generated Files

| Location | Mode | Created / Updated By | Purpose | Secret / Gitignored |
| :--- | :--- | :--- | :--- | :--- |
| `secrets/config.json` | `0600` | `pnpm configure` (atomic `.tmp` + rename) | Single source of truth for `name`, `role`, `host`, `port`, `publicUrl`, optional `authorizedKeysPath` (VPS), and `tunnel`. Overridable via `OMNI_CONFIG=/path/to/config.json`. | Yes / Gitignored |
| `secrets/auth.json` | `0600` | `pnpm configure` (atomic `.tmp` + rename) | Static credentials: `clientId` (`omni_<12B>`), `clientSecret` (`32B`), `passwordHash` (`scrypt$<salt>$<key>`), and `bearerToken` (`32B`). | **Yes** / Gitignored |
| `secrets/state.json` | `0600` | `src/core/oauth.ts` (on token/client change, every 10 min, and on shutdown) | Live OAuth 2.1 state: dynamically registered clients (max 50, secrets SHA-256 hashed) and active access/refresh tokens (SHA-256 hashed). | **Yes** / Gitignored |
| `secrets/mcp_tunnel` | `0600` | `pnpm configure` (`ssh-keygen -t ed25519`) | Private key for outbound reverse SSH tunnel. Never leaves the spoke device. | **Yes** / Gitignored |
| `secrets/mcp_tunnel.pub` | `0644` | `pnpm configure` (`ssh-keygen -t ed25519`) | Public key copied into the Core VPS `~/.ssh/authorized_keys` with strict port-forwarding restrictions. | No / Gitignored |
| `.omni-mcp/outputs/*.txt` | default | `src/core/exec.ts` (`run_digest`) | Full command outputs exceeding `1800` bytes; auto-pruned to the 120 most recent files. | Runtime / Gitignored |
| `.omni-mcp/snapshots/*.bak` | default | `src/core/exec.ts` (`write`, `delete`) | Pre-change file copies enabling rollback with `undo`. | Runtime / Gitignored |
| `.omni-mcp/changes.jsonl` | default | `src/core/exec.ts` | Append-only JSONL history of file creates, modifies, and deletes. | Runtime / Gitignored |
| `.omni-mcp/recipes.json` | default | `src/tools/common/system.ts` | User-saved multi-step automation recipes. | Runtime / Gitignored |
| `${TMPDIR:-/tmp}/<name>.log`<br>`${TMPDIR:-/tmp}/<name>-tunnel.log` | default | PM2 (`ecosystem.config.cjs`) | Merged stdout/stderr logs for the MCP server and SSH tunnel processes. | Ephemeral (outside repo) |
| **Core VPS:** `~/.ssh/authorized_keys` | `0600` | `pnpm configure` (atomic `.tmp` + `os.replace`) | Restricted public key entry per spoke node (`restrict,port-forwarding,permitlisten="127.0.0.1:<port>",command="/bin/false"`). | VPS host file |
| **Core VPS:** `/etc/nginx/sites-available/<domain>` *or* `/etc/caddy/Caddyfile` | root | Manual copy-paste from `pnpm configure` output | HTTPS reverse proxy virtual host forwarding to `127.0.0.1:<port>`. | VPS host file |

> **Zero stale PM2 cache:** `src/server.ts`, `ecosystem.config.cjs`, `scripts/run-tunnel.sh`, `scripts/stop.sh`, and `scripts/watchdog.sh` all read `secrets/config.json` directly on startup (via `scripts/read-config.cjs`), so changing ports or domains never leaves stale env vars cached inside PM2.

### How to Collect & Place Files and Credentials

#### Option 1: Interactive Wizard (`pnpm configure`, Recommended)
Run `pnpm configure` inside the repo root. It automatically:
- Creates `secrets/` with mode `0700`.
- Generates cryptographically random `clientId`, `clientSecret`, `bearerToken`, and a salted `scrypt` `passwordHash` (either from a 16+ char password you enter or a randomly generated 24-char password), writes `secrets/auth.json` (`0600`), and prints the OAuth password and Bearer token **once** so you can save them.
- For SSH tunnel nodes, generates `secrets/mcp_tunnel` (`0600`) + `secrets/mcp_tunnel.pub` (`0644`), SSHes into your Core VPS, and atomically installs/updates the restricted entry in `~/.ssh/authorized_keys` (deduplicating by key, node name, or `permitlisten` port without touching your personal SSH keys).
- Writes `secrets/config.json` (`0600`) with `tunnel.keyFile` normalized relative to the repo root (`secrets/mcp_tunnel`).

#### Option 2: Manual / Headless Placement (CI, Provisioning, or Pre-Generated Secrets)
If you provision nodes without running the interactive wizard, create `secrets/` (`0700`) and place the files manually:

1. **Place `secrets/config.json` (`0600`):** Copy [`config.example.json`](config.example.json) to `secrets/config.json` and edit it:
   ```bash
   mkdir -p secrets && chmod 700 secrets
   cp config.example.json secrets/config.json
   chmod 600 secrets/config.json
   ```
   ```json
   {
     "name": "omni-mcp-macos",
     "role": "macos",
     "host": "127.0.0.1",
     "port": 18084,
     "publicUrl": "https://mac-mcp.example.com",
     "tunnel": {
       "enabled": true,
       "mode": "ssh",
       "vps": "ubuntu@203.0.113.10",
       "vpsPort": 22,
       "remoteBind": "127.0.0.1:18084",
       "localTarget": "127.0.0.1:18084",
       "keyFile": "secrets/mcp_tunnel"
     }
   }
   ```
   - On a `vps` hub node, set `"role": "vps"`, `"tunnel": { "enabled": false, "mode": "http", ... }`, and optionally `"authorizedKeysPath": "/home/ubuntu/.ssh/authorized_keys"` if the VPS runs under a different user than the tunnel SSH user.
   - To keep `config.json` outside the repo, set `OMNI_CONFIG=/path/to/config.json`. (Note: `auth.json` and `state.json` are always loaded from `<repo>/secrets/`.)

2. **Place `secrets/auth.json` (`0600`):** Generate a valid file using Node.js (`clientId` non-empty, `clientSecret` ≥ 32 chars, `passwordHash` formatted as `scrypt$<16-byte-hex-salt>$<64-byte-hex-key>` or a 16+ char `password`, and `bearerToken` ≥ 16 chars):
   ```bash
   node -e '
     const crypto = require("node:crypto"), fs = require("node:fs");
     const password = crypto.randomBytes(18).toString("base64url");
     const salt = crypto.randomBytes(16).toString("hex");
     const hash = crypto.scryptSync(password, salt, 64).toString("hex");
     const auth = {
       clientId: "omni_" + crypto.randomBytes(12).toString("base64url"),
       clientSecret: crypto.randomBytes(32).toString("base64url"),
       passwordHash: `scrypt$${salt}$${hash}`,
       bearerToken: crypto.randomBytes(32).toString("base64url"),
     };
     fs.writeFileSync("secrets/auth.json", JSON.stringify(auth, null, 2) + "\n", { mode: 0o600 });
     console.log("OAuth Password (save now):", password);
     console.log("Bearer Token (save now):  ", auth.bearerToken);
   '
   ```

3. **Place `secrets/mcp_tunnel` (`0600`) & register on Core VPS *(SSH tunnel nodes only)*:**
   ```bash
   ssh-keygen -t ed25519 -N "" -C "omni-mcp-macos@$(hostname)" -f secrets/mcp_tunnel
   chmod 600 secrets/mcp_tunnel && chmod 644 secrets/mcp_tunnel.pub
   ```
   Then append the restricted entry from `secrets/mcp_tunnel.pub` to `~/.ssh/authorized_keys` (`0600`) on the Core VPS using the exact format shown in [What Changes on Your Core VPS](#what-changes-on-your-core-vps-and-how-it-works).

4. **`secrets/state.json` and `.omni-mcp/`:** Do **not** create these manually—the server initializes `secrets/state.json` (`0600`) and `.omni-mcp/` automatically on first run.

#### Option 3: Migrating Legacy Installations
Existing nodes using older `.env`, `token`, `secrets/shim.json`, or `key/mcp_tunnel*` layouts can migrate automatically (either when prompted by `pnpm configure` or non-interactively):

```bash
pnpm configure -- --migrate
```

| Legacy Path | Migrated Destination |
| :--- | :--- |
| `.env` | `secrets/config.json` (`0600`) |
| `secrets/shim.json` + `token` | `secrets/auth.json` (`0600`) |
| `key/mcp_tunnel` & `key/mcp_tunnel.pub` | `secrets/mcp_tunnel` (`0600`) & `secrets/mcp_tunnel.pub` (`0644`) |

The migrator validates the newly written `secrets/config.json` and `secrets/auth.json` before deleting the legacy files.

#### Rotating Credentials & Backing Up / Moving a Node
- **Rotate OAuth password & static Bearer token:** Run `pnpm configure` → **Edit settings** → **Credentials (rotate password & bearer token)**, then restart via PM2 when prompted.
- **Back up or move a node to a new machine:** Copy `secrets/config.json`, `secrets/auth.json`, `secrets/mcp_tunnel`, `secrets/mcp_tunnel.pub` (preserving `0700` on `secrets/` and `0600` on private files), and optionally `.omni-mcp/recipes.json`. Copying `secrets/state.json` is optional—omitting it simply requires connected AI clients to re-authenticate once.

---

## What Changes on Your Core VPS (and How It Works)

When you add a Client Node (macOS, Ubuntu desktop, or Termux), Omni-MCP makes **only minimal, explicitly scoped changes** on the Core VPS:

### 1. `~/.ssh/authorized_keys` (on the VPS SSH user)
The wizard atomically writes (`authorized_keys.tmp` → `chmod 0600` → `os.replace`) a single commented, heavily restricted public key line for that device's dedicated `secrets/mcp_tunnel` key—without modifying your personal SSH keys:

```text
# Omni-MCP reverse tunnel: omni-mcp-macos (macos, mac-mcp.example.com) -> 127.0.0.1:18084 [added 2026-04-20]
restrict,port-forwarding,permitlisten="127.0.0.1:18084",command="/bin/false" ssh-ed25519 AAAA... omni-mcp-macos@MacBook
```

What each OpenSSH restriction does:
- `restrict`: Disables PTY allocation, X11 forwarding, agent forwarding, and user-rc execution by default.
- `port-forwarding`: Re-enables port forwarding *only*.
- `permitlisten="127.0.0.1:18084"`: Restricts this key so it can **only** bind loopback port `18084` on the VPS—never `0.0.0.0`, and never any other port.
- `command="/bin/false"`: Prevents interactive shell login even if someone attempts to SSH with this key.

Because this key is dedicated solely to the tunnel, revoking a device removes only that entry—either via `pnpm configure` → **Manage connected client nodes** on the VPS, via the `node_revoke` MCP tool on the VPS hub, or by deleting those two lines from `~/.ssh/authorized_keys`.

### 2. Reverse Proxy Config (manual or copy-pasted from wizard output)
You add one virtual host block in Nginx (`/etc/nginx/sites-available/<domain>`) or Caddy (`/etc/caddy/Caddyfile`) pointing `https://<domain>` to `http://127.0.0.1:<PORT>`.

### 3. Recommended VPS `sshd_config` Keepalives (Optional)
If tunnels drop and take a minute to reclaim their port after a network switch (common on laptops and phones), add these lines to `/etc/ssh/sshd_config` on the Core VPS and reload `sshd` (~45-second dead-link cleanup):

```text
ClientAliveInterval 15
ClientAliveCountMax 3
```

The client tunnel script (`scripts/run-tunnel.sh`) already sets `ExitOnForwardFailure=yes`, `ServerAliveInterval=15`, `ServerAliveCountMax=3`, `ConnectTimeout=10`, `TCPKeepAlive=yes`, `IdentitiesOnly=yes`, `BatchMode=yes`, and `StrictHostKeyChecking=accept-new`, and PM2 automatically restarts it on disconnect.

---

## Authentication & Security Model

Omni-MCP exposes a **stateless Streamable HTTP MCP endpoint** (`POST /mcp`; `GET` and `DELETE` return HTTP `405`) protected by **two authentication methods**:

### 1. OAuth 2.1 + PKCE + Password (Recommended for AI Assistants)
Used automatically by browser-based MCP clients (Gemini, Claude, ChatGPT, MCP Inspector):
- Advertises standard discovery metadata at `/.well-known/oauth-protected-resource`, `/.well-known/oauth-authorization-server`, and `/.well-known/openid-configuration`.
- Supports Dynamic Client Registration (`POST /register`), rate-limited to **20 registrations per 10 minutes** and capped at **50 registered clients** (client secrets stored as SHA-256 hashes).
- Enforces **PKCE (`S256`)** on authorization codes (2-minute TTL).
- Protects the `/authorize` login form with a per-request **HMAC-SHA256 CSRF token** (15-minute TTL, bound to `client_id` and `code_challenge`) and strict CSP headers.
- Verifies your password against a salted **`scrypt`** hash (`secrets/auth.json`, mode `0600`) using constant-time comparison (`crypto.timingSafeEqual`).
- Enforces brute-force lockout (**5 failed attempts in 10 minutes → 10-minute lockout** with HTTP `429`).
- Issues 1-hour access tokens and 30-day rotating refresh tokens, stored exclusively as **SHA-256 hashes** in `secrets/state.json` (`0600`).

### 2. Static Bearer Token (For Scripts & CLI Clients)
Stored in `secrets/auth.json` (`bearerToken`, mode `0600`) and checked via constant-time comparison:

```bash
TOKEN=$(node -e "console.log(require('./secrets/auth.json').bearerToken)")
curl -X POST https://mac-mcp.example.com/mcp \
  -H "Authorization: Bearer $TOKEN" \
  -H "Content-Type: application/json" \
  -H "Accept: application/json, text/event-stream" \
  -d '{"jsonrpc":"2.0","id":1,"method":"tools/list","params":{}}'
```

### Command & File Safety Controls
- **Risky command gate (`src/core/exec.ts`)**: Destructive shell patterns (`rm -rf`, root `rm -r /`, `mkfs`, `dd of=/dev/`, `shutdown`/`reboot`/`poweroff`/`halt`, `chmod -R 777 /`, `git push --force`, `git reset --hard`, and fork bombs) are blocked unless explicitly re-issued with `confirmed: true`.
- **Automatic file snapshots (`src/core/exec.ts`, `src/tools/common/files.ts`)**: Every `write` and `delete` call saves a `.bak` snapshot under `.omni-mcp/snapshots/` and appends to `.omni-mcp/changes.jsonl`, enabling rollback via `undo` and inspection via `changes_list`.
- **Output digestion (`run_digest` / `out_read`)**: Command output over `1800` bytes is stored in `.omni-mcp/outputs/` (last 120 refs kept) and summarized inline so large logs don't flood LLM context windows.
- **Localhost binding**: The Node server binds strictly to `127.0.0.1` by default—never directly to the public internet.

### Security Boundary (Read Before Deploying)
Omni-MCP is a **single-owner personal remote-control server**. Anyone who obtains your MCP OAuth password or static Bearer token can execute shell commands and read/write files with the privileges of the OS user running Omni-MCP.
- Always run behind **HTTPS** (never plain HTTP over the internet).
- Run on a **non-root** user account whenever possible.
- Use a strong, unique password (`16+` characters) and never commit `secrets/` or `.omni-mcp/` to version control.

---

## Available Tools by Platform

Tools are **capability-gated**: each node loads the common toolset plus its platform module, automatically skipping optional tools whose host binaries are not installed.

| Layer | Tools |
| :--- | :--- |
| **Common (all nodes, up to 41 tools)** | **Shell (5):** `run`, `run_digest`, `out_read`, `cancel`, `batch` · **Files (9):** `ls`, `read`, `write`, `mkdir`, `delete`, `search`, `diff`, `changes_list`, `undo` · **Sessions (5):** `session_start`, `session_run`, `session_poll`, `session_list`, `session_kill` (tmux) · **System & Utilities (22):** `system_info`, `context_pack`, `health`, `doctor`, `process_list`, `process_kill`, `ports_list`, `public_ip`, `download`, `smart_install`, `cron_list/add/remove`, `git_pr`, `recipe_list/save/run`, `qrcode`, `image_process`, `text_extract`, `speedtest`, `cloud_sync` |
| **VPS & Ubuntu/Linux (up to 17 + 3 VPS hub)** | `service_status`, `service_control`, `journal_logs`, `docker_ps`, `docker_logs`, `docker_exec`, `docker_compose`, `gpu_info`, `disk_usage`, `firewall_status`, `pm2_list`, `pm2_logs`, `pm2_restart`, `clipboard_get`, `clipboard_set`, `screenshot`, `notify` · **VPS hub only (3):** `nodes_list`, `node_disconnect`, `node_revoke` |
| **macOS (up to 37 tools)** | `macos_info`, `battery`, `wifi_info`, `bluetooth_info`, `volume_get/set`, `clipboard_get/set`, `notify`, `dialog`, `tts_speak`, `screenshot`, `image_info`, `open_app`, `open_url`, `app_quit`, `apps_list`, `apps_running`, `applescript_run`, `shortcuts_list/run`, `spotlight_search`, `brew_list`, `brew_services`, `launchctl_list`, `disk_list`, `disk_usage`, `firewall_status`, `caffeinate`, `sleep_display`, `defaults_read`, `pm2_list/logs/restart`, `docker_ps/logs/compose` |
| **Termux / Android (up to 19 tools)** | `battery`, `wifi_info`, `location`, `notify`, `toast`, `ask`, `approve` (fingerprint), `clipboard_get/set`, `tts_speak`, `sms_inbox`, `sms_send`, `camera_photo`, `screenshot`, `open_url`, `share`, `banner_render`, `backup`, `restore` |

---

## Troubleshooting

- **`Error: remote port forwarding failed for listen port <PORT>`**:
  Another process or stale SSH session on the Core VPS is already holding that port. Run `ss -tulpn | grep <PORT>` on the VPS to see what owns it, or re-run `pnpm configure` to pick a free port (or disconnect the stale session from the VPS hub).
- **OAuth login works locally but fails through reverse proxy**:
  Confirm `publicUrl` in `secrets/config.json` matches the exact external `https://...` URL (no trailing slash) and that Nginx/Caddy forwards `Host` and `X-Forwarded-Proto`.
- **Server fails to start with `Cannot read .../secrets/config.json` or `auth.json`**:
  Run `pnpm configure` (or `pnpm configure -- --migrate` if upgrading from legacy `.env`/`token`/`secrets/shim.json`). If placing files manually, verify `secrets/auth.json` has `clientSecret` ≥ 32 chars, `bearerToken` ≥ 16 chars, and `passwordHash` starting with `scrypt$`.
- **Check live logs**:
  ```bash
  pm2 logs --lines 50
  # or inspect ${TMPDIR:-/tmp}/<name>.log and ${TMPDIR:-/tmp}/<name>-tunnel.log
  ```

---

## Cleanup / Uninstall

To completely remove a node:

1. **Stop, delete PM2 processes, and free the port:**
   ```bash
   pnpm down
   ```
2. **Remove the tunnel key from the Core VPS:**
   Either use `pnpm configure` → **Manage connected client nodes** (or the `node_revoke` tool) on the VPS, or edit `~/.ssh/authorized_keys` on the Core VPS and delete the comment + key lines under `# Omni-MCP reverse tunnel: <name>`.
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
