import type { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import { z } from 'zod';
import { hasBin, IS_MACOS, resolvePath } from '../../core/env.ts';
import { buildDigest, execCmd } from '../../core/exec.ts';
import { errText, okJson, okText } from '../../core/mcp-helpers.ts';

function shQuote(s: string): string {
  return `'${s.replace(/'/g, `'\\''`)}'`;
}

function appleStr(s: string): string {
  return `"${s.replace(/\\/g, '\\\\').replace(/"/g, '\\"').replace(/\n/g, '\\n')}"`;
}

export function registerMacosTools(server: McpServer): void {
  if (!IS_MACOS) return;

  // ---- Clipboard ----
  if (hasBin('pbpaste')) {
    server.tool('clipboard_get', 'Read the macOS clipboard via pbpaste.', {}, async () => {
      const r = await execCmd('pbpaste');
      return r.ok ? okText(r.combined) : errText(r.combined);
    });
  }

  if (hasBin('pbcopy')) {
    server.tool(
      'clipboard_set',
      'Set the macOS clipboard content via pbcopy.',
      { text: z.string() },
      async ({ text }) => {
        const r = await execCmd(`printf '%s' ${shQuote(text)} | pbcopy`);
        return r.ok ? okJson({ ok: true, bytes: Buffer.byteLength(text, 'utf8') }) : errText(r.combined);
      },
    );
  }

  // ---- Notifications, Dialogs, Open & Speech ----
  if (hasBin('osascript')) {
    server.tool(
      'notify',
      'Send a native macOS notification banner.',
      {
        title: z.string().optional().default('Omni-MCP'),
        subtitle: z.string().optional(),
        content: z.string(),
        sound: z.string().optional().describe('Optional macOS sound name, e.g. "Glass", "Ping", "Submarine"'),
      },
      async ({ title, subtitle, content, sound }) => {
        let script = `display notification ${appleStr(content)} with title ${appleStr(title)}`;
        if (subtitle) script += ` subtitle ${appleStr(subtitle)}`;
        if (sound) script += ` sound name ${appleStr(sound)}`;
        const r = await execCmd(`osascript -e ${shQuote(script)}`);
        return r.ok ? okJson({ ok: true }) : errText(r.combined);
      },
    );

    server.tool(
      'dialog',
      'Prompt the user with a native macOS dialog (confirm or text input).',
      {
        title: z.string().optional().default('Omni-MCP'),
        message: z.string(),
        input: z.boolean().optional().default(false).describe('If true, show a text input field'),
        default_answer: z.string().optional().default(''),
      },
      async ({ title, message, input, default_answer }) => {
        const script = input
          ? `display dialog ${appleStr(message)} with title ${appleStr(title)} default answer ${appleStr(default_answer)}`
          : `display dialog ${appleStr(message)} with title ${appleStr(title)} buttons {"Cancel", "OK"} default button "OK"`;
        const r = await execCmd(`osascript -e ${shQuote(script)}`, { timeoutMs: 120_000 });
        return r.ok ? okText(r.combined.trim()) : errText(r.combined);
      },
    );

    server.tool(
      'volume_get',
      'Get current macOS audio output volume and mute status.',
      {},
      async () => {
        const r = await execCmd(`osascript -e 'get volume settings'`);
        return r.ok ? okText(r.combined.trim()) : errText(r.combined);
      },
    );

    server.tool(
      'volume_set',
      'Set macOS audio output volume (0-100) and/or mute state.',
      {
        level: z.number().int().min(0).max(100).optional(),
        muted: z.boolean().optional(),
      },
      async ({ level, muted }) => {
        const parts: string[] = [];
        if (level !== undefined) parts.push(`output volume ${level}`);
        if (muted !== undefined) parts.push(muted ? 'with output muted' : 'without output muted');
        if (!parts.length) return errText('Provide level (0-100) and/or muted (boolean).');
        const r = await execCmd(`osascript -e ${shQuote(`set volume ${parts.join(' ')}`)}`);
        return r.ok ? okJson({ ok: true, level, muted }) : errText(r.combined);
      },
    );

    server.tool(
      'apps_running',
      'List currently running macOS GUI applications.',
      {},
      async () => {
        const r = await execCmd(
          `osascript -e 'tell application "System Events" to get name of every application process whose background only is false'`,
        );
        return r.ok ? okText(r.combined.trim()) : errText(r.combined);
      },
    );

    server.tool(
      'app_quit',
      'Gracefully quit a running macOS application by name. Requires confirmed: true.',
      {
        app: z.string().describe('Application name, e.g. "Safari" or "Notes"'),
        confirmed: z.boolean().optional().default(false),
      },
      async ({ app, confirmed }) => {
        if (!confirmed) {
          return errText(`Confirm quitting macOS app "${app}" (pass confirmed: true).`);
        }
        const r = await execCmd(`osascript -e ${shQuote(`tell application ${appleStr(app)} to quit`)}`);
        return r.ok ? okJson({ ok: true, app }) : errText(r.combined);
      },
    );

    server.tool(
      'applescript_run',
      'Execute a custom AppleScript snippet via osascript.',
      { script: z.string() },
      async ({ script }) => {
        const r = await execCmd(`osascript -e ${shQuote(script)}`);
        return okJson(buildDigest('osascript', r));
      },
    );
  }

  if (hasBin('open')) {
    server.tool(
      'open_url',
      'Open a URL or local file path in the default macOS application.',
      { target: z.string().describe('URL or file path to open') },
      async ({ target }) => {
        const r = await execCmd(`open ${shQuote(target)}`);
        return r.ok ? okJson({ ok: true, target }) : errText(r.combined);
      },
    );

    server.tool(
      'open_app',
      'Launch or focus a macOS application by name (optionally with a file/URL).',
      {
        app: z.string().describe('Application name, e.g. "Terminal", "Finder", "Visual Studio Code"'),
        target: z.string().optional(),
      },
      async ({ app, target }) => {
        const cmd = target
          ? `open -a ${shQuote(app)} ${shQuote(target)}`
          : `open -a ${shQuote(app)}`;
        const r = await execCmd(cmd);
        return r.ok ? okJson({ ok: true, app, target: target || null }) : errText(r.combined);
      },
    );
  }

  if (hasBin('say')) {
    server.tool(
      'tts_speak',
      'Speak text aloud on macOS using the built-in say synthesizer.',
      {
        text: z.string(),
        voice: z.string().optional().describe('Optional macOS voice name, e.g. "Samantha"'),
        rate: z.number().int().min(80).max(400).optional().describe('Words per minute'),
      },
      async ({ text, voice, rate }) => {
        const parts = ['say'];
        if (voice) parts.push(`-v ${shQuote(voice)}`);
        if (rate) parts.push(`-r ${rate}`);
        parts.push(shQuote(text));
        const r = await execCmd(parts.join(' '));
        return r.ok ? okJson({ ok: true }) : errText(r.combined);
      },
    );
  }

  // ---- Screen & Images ----
  if (hasBin('screencapture')) {
    server.tool(
      'screenshot',
      'Capture a macOS screenshot silently via screencapture.',
      {
        output: z.string().optional().default('screenshot.png'),
        display: z.number().int().positive().optional().describe('Optional display index (1-based)'),
      },
      async ({ output, display }) => {
        const dest = resolvePath(output);
        const dispFlag = display ? `-D ${display}` : '';
        const r = await execCmd(`screencapture -x ${dispFlag} ${shQuote(dest)}`);
        return r.ok ? okJson({ ok: true, path: dest }) : errText(r.combined);
      },
    );
  }

  if (hasBin('sips')) {
    server.tool(
      'image_info',
      'Inspect image dimensions, format, and color profile via macOS sips.',
      { path: z.string() },
      async ({ path: p }) => {
        const dest = resolvePath(p);
        const r = await execCmd(`sips -g all ${shQuote(dest)}`);
        return r.ok ? okText(r.combined) : errText(r.combined);
      },
    );
  }

  // ---- Power, Battery & Sleep ----
  if (hasBin('pmset')) {
    server.tool('battery', 'Get MacBook battery percentage, charging status, and remaining time via pmset.', {}, async () => {
      const r = await execCmd('pmset -g batt');
      return r.ok ? okText(r.combined.trim()) : errText(r.combined);
    });

    server.tool(
      'sleep_display',
      'Put the macOS display to sleep immediately. Requires confirmed: true.',
      { confirmed: z.boolean().optional().default(false) },
      async ({ confirmed }) => {
        if (!confirmed) return errText('Confirm sleeping display (pass confirmed: true).');
        const r = await execCmd('pmset displaysleepnow');
        return r.ok ? okJson({ ok: true }) : errText(r.combined);
      },
    );
  }

  if (hasBin('caffeinate')) {
    server.tool(
      'caffeinate',
      'Keep the Mac awake in the background for a specified number of seconds (prevents idle/system sleep).',
      {
        seconds: z.number().int().min(10).max(86400).optional().default(1800),
        keep_display: z.boolean().optional().default(false),
      },
      async ({ seconds, keep_display }) => {
        const flags = keep_display ? '-dims' : '-ims';
        const r = await execCmd(`nohup caffeinate ${flags} -t ${seconds} >/dev/null 2>&1 & echo $!`);
        return r.ok ? okJson({ ok: true, pid: r.stdout.trim(), seconds, keep_display }) : errText(r.combined);
      },
    );
  }

  // ---- Hardware, OS, Disk & Memory ----
  server.tool(
    'macos_info',
    'Get detailed macOS version, chip/CPU model, memory pressure, and hardware overview.',
    {},
    async () => {
      const cmd = [
        'sw_vers',
        'echo "---"',
        'sysctl -n machdep.cpu.brand_string 2>/dev/null || true',
        'echo "---"',
        'memory_pressure 2>/dev/null | tail -n 5 || vm_stat | head -n 12',
      ].join('; ');
      const r = await execCmd(cmd);
      return r.ok ? okText(r.combined) : errText(r.combined);
    },
  );

  server.tool('disk_usage', 'Show mounted filesystem usage (df -h) and APFS volumes.', {}, async () => {
    const r = await execCmd('df -h');
    return r.ok ? okText(r.combined) : errText(r.combined);
  });

  if (hasBin('diskutil')) {
    server.tool('disk_list', 'List physical and virtual disks via diskutil.', {}, async () => {
      const r = await execCmd('diskutil list');
      return r.ok ? okText(r.combined) : errText(r.combined);
    });
  }

  // ---- Network & Firewall ----
  if (hasBin('networksetup')) {
    server.tool('wifi_info', 'Get macOS Wi-Fi interface, active network, and local IP.', {}, async () => {
      const cmd = `DEV=$(networksetup -listallhardwareports | awk '/Wi-Fi|AirPort/{getline; print $2; exit}'); echo "device=$DEV"; ipconfig getifaddr "$DEV" 2>/dev/null || true; networksetup -getairportnetwork "$DEV" 2>/dev/null || true`;
      const r = await execCmd(cmd);
      return r.ok ? okText(r.combined.trim()) : errText(r.combined);
    });
  }

  server.tool('firewall_status', 'Check macOS Application Firewall status.', {}, async () => {
    const r = await execCmd('/usr/libexec/ApplicationFirewall/socketfilterfw --getglobalstate 2>&1 || true');
    return okText(r.combined.trim());
  });

  if (hasBin('system_profiler')) {
    server.tool(
      'bluetooth_info',
      'List paired and connected Bluetooth devices via system_profiler.',
      {},
      async () => {
        const r = await execCmd('system_profiler SPBluetoothDataType 2>/dev/null | head -n 100');
        return r.ok ? okText(r.combined) : errText(r.combined);
      },
    );
  }

  // ---- Spotlight, Apps, Shortcuts & Defaults ----
  if (hasBin('mdfind')) {
    server.tool(
      'spotlight_search',
      'Search files rapidly using macOS Spotlight index (mdfind).',
      {
        query: z.string().describe('Spotlight query or filename'),
        dir: z.string().optional().describe('Optional directory to limit search'),
        limit: z.number().int().positive().optional().default(50),
      },
      async ({ query, dir, limit }) => {
        const dirFlag = dir ? `-onlyin ${shQuote(resolvePath(dir))}` : '';
        const r = await execCmd(`mdfind ${dirFlag} ${shQuote(query)} | head -n ${limit}`);
        return r.ok ? okText(r.combined || '(no matches)') : errText(r.combined);
      },
    );
  }

  server.tool('apps_list', 'List installed applications in /Applications and ~/Applications.', {}, async () => {
    const r = await execCmd('ls -1 /Applications ~/Applications 2>/dev/null | sort -u');
    return r.ok ? okText(r.combined) : errText(r.combined);
  });

  if (hasBin('shortcuts')) {
    server.tool('shortcuts_list', 'List available Apple Shortcuts on this Mac.', {}, async () => {
      const r = await execCmd('shortcuts list');
      return r.ok ? okText(r.combined) : errText(r.combined);
    });

    server.tool(
      'shortcuts_run',
      'Run an Apple Shortcut by name (optionally passing text input).',
      {
        name: z.string(),
        input: z.string().optional(),
      },
      async ({ name, input }) => {
        const cmd = input
          ? `printf '%s' ${shQuote(input)} | shortcuts run ${shQuote(name)}`
          : `shortcuts run ${shQuote(name)}`;
        const r = await execCmd(cmd, { timeoutMs: 120_000 });
        return okJson(buildDigest(cmd, r));
      },
    );
  }

  if (hasBin('defaults')) {
    server.tool(
      'defaults_read',
      'Read a macOS user defaults domain or key.',
      {
        domain: z.string().describe('e.g. "NSGlobalDomain" or "com.apple.dock"'),
        key: z.string().optional(),
      },
      async ({ domain, key }) => {
        const cmd = key
          ? `defaults read ${shQuote(domain)} ${shQuote(key)}`
          : `defaults read ${shQuote(domain)} | head -n 120`;
        const r = await execCmd(cmd);
        return r.ok ? okText(r.combined) : errText(r.combined);
      },
    );
  }

  // ---- Homebrew, launchctl, PM2 & Docker ----
  if (hasBin('brew')) {
    server.tool(
      'brew_list',
      'List installed Homebrew formulae and casks.',
      { outdated: z.boolean().optional().default(false) },
      async ({ outdated }) => {
        const cmd = outdated ? 'brew outdated' : 'brew list --versions';
        const r = await execCmd(cmd);
        return okJson(buildDigest(cmd, r));
      },
    );

    server.tool(
      'brew_services',
      'List or control Homebrew background services.',
      {
        action: z.enum(['list', 'start', 'stop', 'restart']).optional().default('list'),
        service: z.string().optional(),
      },
      async ({ action, service }) => {
        if (action !== 'list' && !service) return errText('Provide service name for start/stop/restart.');
        const cmd = action === 'list' ? 'brew services list' : `brew services ${action} ${shQuote(service!)}`;
        const r = await execCmd(cmd);
        return okJson(buildDigest(cmd, r));
      },
    );
  }

  if (hasBin('launchctl')) {
    server.tool(
      'launchctl_list',
      'List macOS launchd user agents/services (optionally filtered by substring).',
      { filter: z.string().optional() },
      async ({ filter }) => {
        const cmd = filter
          ? `launchctl list | grep -i ${shQuote(filter)} || true`
          : 'launchctl list | head -n 80';
        const r = await execCmd(cmd);
        return r.ok ? okText(r.combined || '(no matches)') : errText(r.combined);
      },
    );
  }

  if (hasBin('pm2')) {
    server.tool('pm2_list', 'List PM2 managed processes.', {}, async () => {
      const r = await execCmd('pm2 jlist');
      return r.ok ? okText(r.combined) : errText(r.combined);
    });

    server.tool(
      'pm2_logs',
      'Read recent PM2 logs for an app.',
      {
        app: z.string(),
        lines: z.number().int().positive().optional().default(80),
      },
      async ({ app, lines }) => {
        const cmd = `pm2 logs ${shQuote(app)} --nostream --lines ${lines}`;
        const r = await execCmd(cmd);
        return okJson(buildDigest(cmd, r));
      },
    );

    server.tool(
      'pm2_restart',
      'Restart a PM2 process by name.',
      { app: z.string() },
      async ({ app }) => {
        const cmd = `pm2 restart ${shQuote(app)}`;
        const r = await execCmd(cmd);
        return okJson(buildDigest(cmd, r));
      },
    );
  }

  if (hasBin('docker')) {
    server.tool(
      'docker_ps',
      'List Docker containers.',
      { all: z.boolean().optional().default(false) },
      async ({ all }) => {
        const cmd = `docker ps ${all ? '-a' : ''} --format 'table {{.Names}}\t{{.Image}}\t{{.Status}}\t{{.Ports}}'`;
        const r = await execCmd(cmd);
        return r.ok ? okText(r.combined) : errText(r.combined);
      },
    );

    server.tool(
      'docker_logs',
      'Fetch logs from a Docker container.',
      {
        container: z.string(),
        tail: z.number().int().positive().optional().default(100),
      },
      async ({ container, tail }) => {
        const cmd = `docker logs --tail ${tail} ${shQuote(container)}`;
        const r = await execCmd(cmd);
        return okJson(buildDigest(cmd, r));
      },
    );

    server.tool(
      'docker_compose',
      'Run docker compose ps/up/down/restart/logs in a directory.',
      {
        action: z.enum(['ps', 'up', 'down', 'restart', 'logs']),
        cwd: z.string(),
        service: z.string().optional(),
      },
      async ({ action, cwd, service }) => {
        const extra = action === 'up' ? ' -d' : action === 'logs' ? ' --tail 100' : '';
        const svc = service ? ` ${shQuote(service)}` : '';
        const cmd = `docker compose ${action}${extra}${svc}`;
        const r = await execCmd(cmd, { cwd });
        return okJson(buildDigest(cmd, r));
      },
    );
  }
}
