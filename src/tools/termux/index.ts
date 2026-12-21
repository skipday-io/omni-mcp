import type { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import { z } from 'zod';
import { hasBin, HOME_DIR, IS_TERMUX, resolvePath } from '../../core/env.ts';
import { execCmd } from '../../core/exec.ts';
import { errText, okJson, okText } from '../../core/mcp-helpers.ts';

function shQuote(s: string): string {
  return `'${s.replace(/'/g, `'\\''`)}'`;
}

export function registerTermuxTools(server: McpServer): void {
  if (!IS_TERMUX) return;

  if (hasBin('termux-battery-status')) {
    server.tool('battery', 'Get Android battery percentage, health, temperature, and charging state.', {}, async () => {
      const r = await execCmd('termux-battery-status');
      return r.ok ? okText(r.combined) : errText(r.combined);
    });
  }

  if (hasBin('termux-location')) {
    server.tool(
      'location',
      'Get GPS or network coordinates on Android.',
      { provider: z.enum(['gps', 'network']).optional().default('gps') },
      async ({ provider }) => {
        const r = await execCmd(`termux-location -p ${provider}`, { timeoutMs: 25_000 });
        return r.ok ? okText(r.combined) : errText(r.combined);
      },
    );
  }

  if (hasBin('termux-wifi-connectioninfo')) {
    server.tool('wifi_info', 'Get WiFi SSID, signal strength, and IP address.', {}, async () => {
      const r = await execCmd('termux-wifi-connectioninfo');
      return r.ok ? okText(r.combined) : errText(r.combined);
    });
  }

  if (hasBin('termux-notification')) {
    server.tool(
      'notify',
      'Send an Android notification.',
      {
        title: z.string().optional().default('Omni-MCP'),
        content: z.string(),
      },
      async ({ title, content }) => {
        const r = await execCmd(`termux-notification -t ${shQuote(title)} -c ${shQuote(content)}`);
        return r.ok ? okJson({ ok: true }) : errText(r.combined);
      },
    );
  }

  if (hasBin('termux-toast')) {
    server.tool(
      'toast',
      'Show a brief Android toast message.',
      { text: z.string() },
      async ({ text }) => {
        const r = await execCmd(`termux-toast ${shQuote(text)}`);
        return r.ok ? okJson({ ok: true }) : errText(r.combined);
      },
    );
  }

  if (hasBin('termux-clipboard-get')) {
    server.tool('clipboard_get', 'Read the Android clipboard.', {}, async () => {
      const r = await execCmd('termux-clipboard-get');
      return r.ok ? okText(r.combined) : errText(r.combined);
    });
  }

  if (hasBin('termux-clipboard-set')) {
    server.tool(
      'clipboard_set',
      'Set the Android clipboard content.',
      { text: z.string() },
      async ({ text }) => {
        const r = await execCmd(`printf '%s' ${shQuote(text)} | termux-clipboard-set`);
        return r.ok ? okJson({ ok: true }) : errText(r.combined);
      },
    );
  }

  if (hasBin('termux-open-url')) {
    server.tool(
      'open_url',
      'Open a URL in the Android browser.',
      { url: z.string().url() },
      async ({ url }) => {
        const r = await execCmd(`termux-open-url ${shQuote(url)}`);
        return r.ok ? okJson({ ok: true, url }) : errText(r.combined);
      },
    );
  }

  if (hasBin('termux-share')) {
    server.tool(
      'share',
      'Share text or a file via the Android share sheet.',
      {
        text: z.string().optional(),
        file: z.string().optional(),
      },
      async ({ text, file }) => {
        if (file) {
          const p = resolvePath(file);
          const r = await execCmd(`termux-share -a send ${shQuote(p)}`);
          return r.ok ? okJson({ ok: true, file: p }) : errText(r.combined);
        }
        if (text) {
          const r = await execCmd(`printf '%s' ${shQuote(text)} | termux-share -a send`);
          return r.ok ? okJson({ ok: true }) : errText(r.combined);
        }
        return errText('Provide either text or file');
      },
    );
  }

  if (hasBin('termux-sms-list')) {
    server.tool(
      'sms_inbox',
      'Read recent Android SMS inbox messages.',
      { limit: z.number().int().positive().optional().default(10) },
      async ({ limit }) => {
        const r = await execCmd(`termux-sms-list -l ${limit}`);
        return r.ok ? okText(r.combined) : errText(r.combined);
      },
    );
  }

  if (hasBin('termux-sms-send')) {
    server.tool(
      'sms_send',
      'Send an SMS message from the Android device.',
      {
        number: z.string(),
        text: z.string(),
      },
      async ({ number, text }) => {
        const r = await execCmd(`termux-sms-send -n ${shQuote(number)} ${shQuote(text)}`);
        return r.ok ? okJson({ ok: true, number }) : errText(r.combined);
      },
    );
  }

  if (hasBin('termux-tts-speak')) {
    server.tool(
      'tts_speak',
      'Speak text aloud via Android TTS.',
      { text: z.string() },
      async ({ text }) => {
        const r = await execCmd(`termux-tts-speak ${shQuote(text)}`);
        return r.ok ? okJson({ ok: true }) : errText(r.combined);
      },
    );
  }

  if (hasBin('termux-camera-photo')) {
    server.tool(
      'camera_photo',
      'Take a photo with the Android camera (0=back, 1=front).',
      {
        camera_id: z.number().int().optional().default(0),
        output: z.string().optional().default('photo.jpg'),
      },
      async ({ camera_id, output }) => {
        const dest = resolvePath(output);
        const r = await execCmd(`termux-camera-photo -c ${camera_id} ${shQuote(dest)}`);
        return r.ok ? okJson({ ok: true, path: dest }) : errText(r.combined);
      },
    );
  }

  if (hasBin('termux-dialog')) {
    server.tool(
      'ask',
      'Prompt the user with a native Android dialog (text, confirm, radio, sheet, checkbox, spinner, date, time, speech).',
      {
        widget: z.enum(['text', 'confirm', 'radio', 'sheet', 'checkbox', 'spinner', 'date', 'time', 'speech']).default('text'),
        title: z.string().optional().default('Omni-MCP'),
        hint: z.string().optional(),
        values: z.array(z.string()).optional(),
      },
      async ({ widget, title, hint, values }) => {
        const args = [`termux-dialog ${widget} -t ${shQuote(title)}`];
        if (hint && (widget === 'text' || widget === 'speech')) args.push(`-i ${shQuote(hint)}`);
        if (values?.length && ['radio', 'sheet', 'checkbox', 'spinner'].includes(widget)) {
          args.push(`-v ${shQuote(values.join(','))}`);
        }
        const r = await execCmd(args.join(' '), { timeoutMs: 120_000 });
        return r.ok ? okText(r.combined) : errText(r.combined);
      },
    );
  }

  if (hasBin('termux-fingerprint')) {
    server.tool(
      'approve',
      'Ask the user to approve an action on-device via fingerprint.',
      {
        action: z.string(),
        reason: z.string().optional().default('Approve requested action'),
      },
      async ({ action, reason }) => {
        const r = await execCmd(`termux-fingerprint -t ${shQuote(reason)} -d ${shQuote(action)}`, { timeoutMs: 60_000 });
        return r.ok ? okText(r.combined) : errText(r.combined);
      },
    );
  }

  if (hasBin('figlet')) {
    server.tool(
      'banner_render',
      'Render text as an ASCII banner with figlet.',
      {
        text: z.string().max(60),
        font: z.string().optional(),
      },
      async ({ text, font }) => {
        const f = font ? `-f ${shQuote(font)}` : '';
        const r = await execCmd(`figlet ${f} ${shQuote(text)}`);
        return r.ok ? okText(r.combined) : errText(r.combined);
      },
    );
  }

  server.tool(
    'backup',
    'Create a tar.gz backup of Termux home, configs, or package list.',
    {
      target: z.enum(['home', 'configs', 'packages']).optional().default('configs'),
      output: z.string().optional(),
    },
    async ({ target, output }) => {
      const ts = new Date().toISOString().slice(0, 10);
      const dest = resolvePath(output || `${HOME_DIR}/termux-backup-${target}-${ts}.tar.gz`);
      let cmd = '';
      if (target === 'packages') {
        cmd = `pkg list-installed > ${shQuote(dest + '.txt')} && tar -czf ${shQuote(dest)} -C ${shQuote(HOME_DIR)} $(basename ${shQuote(dest + '.txt')}) && rm -f ${shQuote(dest + '.txt')}`;
      } else if (target === 'configs') {
        cmd = `tar -czf ${shQuote(dest)} -C ${shQuote(HOME_DIR)} .bashrc .zshrc .profile .termux 2>/dev/null || tar -czf ${shQuote(dest)} -C ${shQuote(HOME_DIR)} .termux`;
      } else {
        cmd = `tar --exclude='storage' --exclude='node_modules' --exclude='.cache' -czf ${shQuote(dest)} -C ${shQuote(HOME_DIR)} .`;
      }
      const r = await execCmd(cmd, { timeoutMs: 300_000 });
      return r.ok ? okJson({ ok: true, target, path: dest }) : errText(r.combined);
    },
  );

  server.tool(
    'screenshot',
    'Capture a screenshot on Android (uses termux-screenshot or screencap if permitted).',
    {
      output: z.string().optional().default('screenshot.png'),
    },
    async ({ output }) => {
      const dest = resolvePath(output);
      const cmd = hasBin('termux-screenshot')
        ? `termux-screenshot ${shQuote(dest)}`
        : `screencap -p ${shQuote(dest)}`;
      const r = await execCmd(cmd, { timeoutMs: 20_000 });
      return r.ok ? okJson({ ok: true, path: dest }) : errText(r.combined || 'Screenshot failed');
    },
  );

  server.tool(
    'restore',
    'Restore a tar.gz backup created by the backup tool into Termux home. Requires confirmed: true.',
    {
      archive: z.string().describe('Path to .tar.gz backup archive'),
      dest: z.string().optional().describe('Destination directory (defaults to Termux home)'),
      confirmed: z.boolean().optional().default(false),
    },
    async ({ archive, dest, confirmed }) => {
      const srcPath = resolvePath(archive);
      const dstPath = dest ? resolvePath(dest) : HOME_DIR;
      if (!confirmed) {
        const list = await execCmd(`tar -tzf ${shQuote(srcPath)} | head -n 40`);
        return okJson({
          needs_confirmation: true,
          archive: srcPath,
          dest: dstPath,
          preview: list.combined,
        });
      }
      const r = await execCmd(`tar -xzf ${shQuote(srcPath)} -C ${shQuote(dstPath)}`, { timeoutMs: 300_000 });
      return r.ok ? okJson({ ok: true, archive: srcPath, dest: dstPath }) : errText(r.combined);
    },
  );
}
