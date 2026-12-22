# Omni-MCP Complete Setup & Operations Guide

Omni-MCP is a direct-TypeScript OAuth 2.1 + MCP server supporting **VPS (Core Hub)**, **Termux (Android)**, **macOS**, and **Ubuntu / Linux** nodes.

---

## 1. Hub-and-Spoke Architecture (Unified Port Design)

Your **Core VPS** is the single public entry point with a static IP, DNS records, and HTTPS reverse proxy (Nginx or Caddy). Every spoke node (Android phone, MacBook, or Ubuntu desktop) runs Omni-MCP locally and maintains a persistent **SSH reverse tunnel** to the **same port number** on the Core VPS — so there is only one port per node to remember.

```
MCP Client (Gemini / Claude / Cursor)
        │ HTTPS (TLS + OAuth 2.1 PKCE)
        ▼
┌───────────────────────────────────────────────────────────┐
│  Core VPS (Nginx / Caddy)                                 │
│   ├─ termux-mcp.yourdomain.com -> 127.0.0.1:18081 ◄───────┼── SSH -R 18081 -> Termux :18081
│   ├─ ubuntu-mcp.yourdomain.com -> 127.0.0.1:18082 ◄───────┼── SSH -R 18082 -> Ubuntu :18082
│   ├─ vps-mcp.yourdomain.com    -> 127.0.0.1:18083 (local) │
│   └─ macos-mcp.yourdomain.com  -> 127.0.0.1:18084 ◄───────┼── SSH -R 18084 -> macOS  :18084
└───────────────────────────────────────────────────────────┘
```

### Recommended Unified Port Map

| Node Role | Local & Core VPS Port | Example Subdomain |
| :--- | :--- | :--- |
| **Termux (Android)** | `18081` | `https://termux-mcp.yourdomain.com` |
| **Ubuntu / Desktop** | `18082` | `https://ubuntu-mcp.yourdomain.com` |
| **VPS (Core Hub)** | `18083` | `https://vps-mcp.yourdomain.com` |
| **macOS** | `18084` | `https://macos-mcp.yourdomain.com` |

*(The setup wizard probes both your Core VPS and local machine automatically, skips any occupied port, and suggests the next free port.)*

---

## 2. Quick Start with the Interactive Wizard

Prerequisites on every node: **Node.js >= 22.18**, **pnpm**, and **PM2** (`npm i -g pm2`).

```bash
git clone <your-repo-url> ~/projects/omni-mcp
cd ~/projects/omni-mcp
pnpm install
pnpm configure
```

The interactive wizard (`scripts/setup.ts`) walks you through:
1. Selecting the node role (`vps`, `termux`, `macos`, or `ubuntu`), service name (`name`), and public HTTPS domain/subdomain (`publicUrl`).
2. Choosing transport mode for spoke nodes (**SSH reverse tunnel** to your Core VPS vs. **direct HTTP/HTTPS**).
3. Probing the Core VPS and local machine to list running MCP nodes, detect occupied ports, and suggest a **single free port** used on both sides.
4. Choosing whether to generate/save a dedicated passwordless `ed25519` SSH key (`secrets/mcp_tunnel`) and install/update its public key + comment in the Core VPS `authorized_keys`.
5. Setting or generating the **MCP OAuth password** (16+ chars) and **Static Bearer Token** (`secrets/auth.json`).
6. Printing border-free, copy-ready tunnel explanation, `authorized_keys`, Nginx/Caddy configs, and cleanup/uninstall commands.

Re-run `pnpm configure` anytime to edit individual values (port, domain, name, role, tunnel, or credentials) — it will offer to cleanly restart everything with PM2.

Start the node when ready:

```bash
pnpm pm2:up
```

---

## 3. Domain / Subdomain & Reverse Proxy Setup

Every MCP node requires its own HTTPS domain or subdomain so OAuth 2.1 discovery (`/.well-known/oauth-protected-resource` and `/.well-known/oauth-authorization-server`) resolves cleanly.

### Step A: DNS Records
Create an **A** (and optional **AAAA**) record for each node pointing to your Core VPS IP:
- `termux-mcp.yourdomain.com` → `<VPS_PUBLIC_IP>`
- `ubuntu-mcp.yourdomain.com` → `<VPS_PUBLIC_IP>`
- `vps-mcp.yourdomain.com` → `<VPS_PUBLIC_IP>`
- `macos-mcp.yourdomain.com` → `<VPS_PUBLIC_IP>`

### Step B: Reverse Proxy (Nginx)
Create a server block per subdomain (e.g., `/etc/nginx/sites-available/macos-mcp.yourdomain.com`):

```nginx
server {
    listen 443 ssl http2;
    server_name macos-mcp.yourdomain.com;

    ssl_certificate     /etc/letsencrypt/live/macos-mcp.yourdomain.com/fullchain.pem;
    ssl_certificate_key /etc/letsencrypt/live/macos-mcp.yourdomain.com/privkey.pem;

    location / {
        proxy_pass http://127.0.0.1:18084;
        proxy_http_version 1.1;
        proxy_set_header Host $host;
        proxy_set_header X-Real-IP $remote_addr;
        proxy_set_header X-Forwarded-For $proxy_add_x_forwarded_for;
        proxy_set_header X-Forwarded-Proto $scheme;

        # Required for MCP streaming and long-running tool calls
        proxy_buffering off;
        proxy_read_timeout 300s;
        proxy_send_timeout 300s;
    }
}
```

Enable and issue TLS via Certbot:

```bash
sudo ln -s /etc/nginx/sites-available/macos-mcp.yourdomain.com /etc/nginx/sites-enabled/
sudo nginx -t && sudo systemctl reload nginx
sudo certbot --nginx -d macos-mcp.yourdomain.com
```

### Alternative: Reverse Proxy (Caddy)
Caddy provisions and renews Let's Encrypt certificates automatically:

```caddyfile
vps-mcp.yourdomain.com {
    reverse_proxy 127.0.0.1:18083 {
        flush_interval -1
    }
}

termux-mcp.yourdomain.com {
    reverse_proxy 127.0.0.1:18081 {
        flush_interval -1
    }
}

macos-mcp.yourdomain.com {
    reverse_proxy 127.0.0.1:18084 {
        flush_interval -1
    }
}
```

---

## 4. Preparing Your Core VPS for SSH Tunnels

### A. Create a Dedicated Tunnel User (Recommended)
Instead of tunneling as `root`, create an unprivileged account with no shell login:

```bash
sudo adduser --disabled-password --gecos "" mcp-tunnel
sudo mkdir -p /home/mcp-tunnel/.ssh
sudo chmod 700 /home/mcp-tunnel/.ssh
sudo touch /home/mcp-tunnel/.ssh/authorized_keys
sudo chmod 600 /home/mcp-tunnel/.ssh/authorized_keys
sudo chown -R mcp-tunnel:mcp-tunnel /home/mcp-tunnel/.ssh
```

### B. Lock Down `authorized_keys` per Spoke Node
Prefix each spoke node's public key with a descriptive comment and `restrict,port-forwarding,permitlisten=...,command="/bin/false"` so a compromised spoke key can **only** bind its own loopback port and cannot open a shell on the VPS:

```text
# Omni-MCP reverse tunnel: omni-mcp-termux (termux, termux-mcp.yourdomain.com) -> 127.0.0.1:18081 [added 2026-12-21]
restrict,port-forwarding,permitlisten="127.0.0.1:18081",command="/bin/false" ssh-ed25519 AAAA... omni-mcp-termux

# Omni-MCP reverse tunnel: omni-mcp-macos (macos, macos-mcp.yourdomain.com) -> 127.0.0.1:18084 [added 2026-12-21]
restrict,port-forwarding,permitlisten="127.0.0.1:18084",command="/bin/false" ssh-ed25519 AAAA... omni-mcp-macos
```

### C. Harden & Tune `/etc/ssh/sshd_config`
Add or verify these directives on the Core VPS (e.g., in `/etc/ssh/sshd_config.d/99-omni-mcp.conf`):

```sshconfig
# Allow reverse tunnels bound to localhost only
AllowTcpForwarding yes
GatewayPorts no

# Detect dead clients within ~45 seconds and release stale ports
TCPKeepAlive yes
ClientAliveInterval 15
ClientAliveCountMax 3

# Allow multiple spoke nodes to connect reliably
MaxStartups 20:30:60
MaxSessions 20

# Security best practices
PubkeyAuthentication yes
PasswordAuthentication no
```

Validate and reload SSHD (keep your current SSH session open until verified):

```bash
sudo sshd -t && sudo systemctl reload ssh
```

---

## 5. Keeping SSH Sessions & Tunnels Alive Long-Term

Mobile networks, Wi-Fi handoffs, laptop sleep, and NAT timeouts silently drop idle TCP connections. Omni-MCP combines **four layers of resilience**:

1. **SSH Client Keepalives (`scripts/run-tunnel.sh`)**:
   - `ServerAliveInterval=15` + `ServerAliveCountMax=3`: detects a dead link within 45 seconds and exits cleanly.
   - `ExitOnForwardFailure=yes`: fails fast if the remote port is still held so PM2 retries cleanly.
   - `TCPKeepAlive=yes` + `BatchMode=yes`: prevents hanging on prompts.
2. **VPS Server Keepalives (`sshd_config`)**:
   - `ClientAliveInterval 15` + `ClientAliveCountMax 3`: releases orphaned remote ports within 45 seconds when a spoke disconnects abruptly, avoiding `remote port forwarding failed` errors on reconnect.
3. **PM2 Exponential Backoff (`ecosystem.config.cjs`)**:
   - `autorestart: true`, `max_restarts: 0` (unlimited), `exp_backoff_restart_delay: 1000`: automatically reconnects as soon as the network returns.
4. **OS-Specific Persistence**:

### Core VPS & Ubuntu Desktop
Enable PM2 startup on boot and lingering user services:

```bash
pm2 startup
# Run the printed sudo command, then:
pm2 save
sudo loginctl enable-linger "$USER"
```

### Termux (Android)
1. **Disable Battery Optimization** for Termux (Android Settings → Apps → Termux → Battery → **Unrestricted**).
2. **Wake Lock**: `scripts/run-tunnel.sh` automatically calls `termux-wake-lock` when available.
3. **Auto-start on Reboot**: Install **Termux:Boot** (from F-Droid) and create `~/.termux/boot/start-omni-mcp.sh`:
   ```bash
   #!/data/data/com.termux/files/usr/bin/sh
   termux-wake-lock
   pm2 resurrect
   ```
   Make it executable: `chmod +x ~/.termux/boot/start-omni-mcp.sh`.

### macOS
1. **Start at Login**: Run `pm2 startup launchd`, execute the printed command, then `pm2 save`.
2. **Prevent Sleep While Plugged In** (for always-on Mac mini / docked MacBook):
   - System Settings → Battery / Energy → enable *Prevent automatic sleeping when the display is off*.
   - Or use the built-in `caffeinate` MCP tool (`caffeinate` with `prevent_idle: true`).
3. **macOS Permissions** (required for GUI/capture tools):
   - System Settings → Privacy & Security → **Screen Recording**: allow your terminal / `node`.
   - System Settings → Privacy & Security → **Accessibility** & **Automation**: allow your terminal / `node` for AppleScript and app control.

---

## 6. Authentication & Security: OAuth 2.1 vs. Static Bearer Token

Omni-MCP protects `/mcp` with **two independent authentication methods** — both are created by `pnpm configure`:

| Method | Stored In | Used By | How It Works |
| :--- | :--- | :--- | :--- |
| **OAuth 2.1 + Password** | `secrets/auth.json` & `secrets/state.json` | Interactive MCP clients (Gemini, Claude, Cursor, etc.) | Client discovers `/.well-known/oauth-protected-resource`, opens `/authorize` in your browser, you enter your MCP password, and Omni-MCP issues short-lived PKCE S256 access tokens (1 h) + refresh tokens (30 d). |
| **Static Bearer Token** | `secrets/auth.json` (`bearerToken`, mode `0600`) | Scripts, `curl`, CI/automation, or MCP clients without OAuth support | Passed directly in the HTTP header `Authorization: Bearer <token>` on every request to `/mcp` with no browser login step. |

### Security Built In
- **Rate Limiting**: 5 failed password attempts on `/authorize` within 10 minutes lock login for 10 minutes (`HTTP 429`).
- **Strict Headers**: `/authorize` serves a mobile-friendly page with `X-Frame-Options: DENY`, `Referrer-Policy: no-referrer`, and a per-request CSP nonce.
- **Example Static Bearer Token check**:
  ```bash
  TOKEN=$(node -e "console.log(require('./secrets/auth.json').bearerToken)")
  curl -s -X POST https://macos-mcp.yourdomain.com/mcp \
    -H "Authorization: Bearer $TOKEN" \
    -H "Content-Type: application/json" \
    -H "Accept: application/json, text/event-stream" \
    -d '{"jsonrpc":"2.0","id":1,"method":"tools/list"}'
  ```
- **Rotating Credentials**: Re-run `pnpm configure`, choose **Edit settings → Rotate password & bearer token**, and accept the restart prompt.

---

## 7. Verification & Troubleshooting

```bash
# 1. Check PM2 processes on the node
pm2 status

# 2. Verify local MCP server health (replace 18084 with your node's port)
curl -s http://127.0.0.1:18084/health

# 3. On the Core VPS, verify reverse tunnel ports are listening
ss -tulnp | grep 1808

# 4. Verify public HTTPS endpoint from anywhere
curl -s https://macos-mcp.yourdomain.com/health
```

### Common Issues
- **`Error: remote port forwarding failed for listen port 18084`**: Either another service is already bound to that port on the VPS (`ss -tulnp | grep 18084`), or the VPS `authorized_keys` line doesn't include `permitlisten="127.0.0.1:18084"`, or a stale SSH session hasn't timed out yet (ensure `ClientAliveInterval 15` and `ClientAliveCountMax 3` in `/etc/ssh/sshd_config`).
- **`502 Bad Gateway` from Nginx/Caddy**: The reverse tunnel is down or bound to a different port than `proxy_pass`. Check `pm2 logs` on the spoke node and `ss -tulnp` on the VPS.
- **OAuth redirect fails**: Ensure `publicUrl` in `secrets/config.json` exactly matches the public HTTPS URL (without trailing slash) configured in your reverse proxy.

---

## 8. Clean Up / Uninstall Everything Later

To completely remove an Omni-MCP node:

1. **On the spoke/local device**:
   ```bash
   pnpm down
   rm -rf secrets .omni-mcp
   # Optional: remove the entire repository folder
   ```
2. **On the Core VPS**:
   - Open `~/.ssh/authorized_keys` (e.g., `/root/.ssh/authorized_keys`), find the `# Omni-MCP reverse tunnel: <mcp-name> ...` comment, and delete that line plus the key line directly below it.
   - Remove the Nginx/Caddy site config for that subdomain and reload:
     ```bash
     sudo rm -f /etc/nginx/sites-enabled/<subdomain> /etc/nginx/sites-available/<subdomain>
     sudo nginx -t && sudo systemctl reload nginx
     ```
