import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { readConfigOptional, ROOT_DIR } from './config.ts';

export { ROOT_DIR };
export const HOME_DIR = os.homedir();
export const TMP_DIR = process.env.TMPDIR || os.tmpdir();
export const DATA_DIR = path.join(ROOT_DIR, '.omni-mcp');

fs.mkdirSync(DATA_DIR, { recursive: true });

export const IS_TERMUX = Boolean(
  process.env.TERMUX_VERSION ||
    (process.env.PREFIX && process.env.PREFIX.includes('com.termux')) ||
    fs.existsSync('/data/data/com.termux/files/usr/bin/pkg'),
);

export const IS_MACOS = process.platform === 'darwin';

export const PLATFORM: 'termux' | 'macos' | 'linux' = IS_TERMUX
  ? 'termux'
  : IS_MACOS
    ? 'macos'
    : 'linux';

const cfg = readConfigOptional();

export const HOST_ROLE =
  cfg?.role || (IS_TERMUX ? 'termux' : IS_MACOS ? 'macos' : 'linux');

export const MCP_NAME = cfg?.name || `omni-mcp-${HOST_ROLE}`;
export const HAS_DISPLAY = Boolean(
  IS_MACOS || process.env.DISPLAY || process.env.WAYLAND_DISPLAY,
);

const binCache = new Map<string, string | null>();

const PATH_DIRS = (process.env.PATH || '').split(path.delimiter).filter(Boolean);

export function findBin(name: string): string | null {
  if (binCache.has(name)) return binCache.get(name) ?? null;
  for (const dir of PATH_DIRS) {
    const full = path.join(dir, name);
    try {
      fs.accessSync(full, fs.constants.X_OK);
      binCache.set(name, full);
      return full;
    } catch {
      /* continue */
    }
  }
  binCache.set(name, null);
  return null;
}

export function hasBin(name: string): boolean {
  return findBin(name) !== null;
}

export interface Capabilities {
  platform: 'termux' | 'macos' | 'linux';
  isTermux: boolean;
  isMacos: boolean;
  hasDisplay: boolean;
  bins: Record<string, boolean>;
}

export function probeCapabilities(): Capabilities {
  const names = [
    'tmux',
    'git',
    'gh',
    'curl',
    'python3',
    'node',
    'pnpm',
    'npm',
    'pm2',
    'rclone',
    'crontab',
    'crond',
    'qrencode',
    'magick',
    'convert',
    'tesseract',
    'figlet',
    'toilet',
    'pkg',
    'apt-get',
    'brew',
    'systemctl',
    'journalctl',
    'docker',
    'nvidia-smi',
    'ufw',
    'ss',
    'lsof',
    'wl-copy',
    'xclip',
    'notify-send',
    'grim',
    'scrot',
    'speedtest',
    'speedtest-cli',
    // macOS tools
    'pbcopy',
    'pbpaste',
    'osascript',
    'open',
    'pmset',
    'screencapture',
    'say',
    'mdfind',
    'launchctl',
    'networksetup',
    'system_profiler',
    'caffeinate',
    'defaults',
    'sw_vers',
    'diskutil',
    'sysctl',
    'shortcuts',
    'blueutil',
    'brightness',
    'sips',
    // Termux API tools
    'termux-screenshot',
    'termux-battery-status',
    'termux-location',
    'termux-wifi-connectioninfo',
    'termux-notification',
    'termux-toast',
    'termux-clipboard-get',
    'termux-clipboard-set',
    'termux-dialog',
    'termux-fingerprint',
    'termux-sms-list',
    'termux-sms-send',
    'termux-tts-speak',
    'termux-camera-photo',
    'termux-share',
    'termux-open-url',
    'termux-download',
    'termux-reload-settings',
  ];
  const bins: Record<string, boolean> = {};
  for (const n of names) bins[n] = hasBin(n);
  return {
    platform: PLATFORM,
    isTermux: IS_TERMUX,
    isMacos: IS_MACOS,
    hasDisplay: HAS_DISPLAY,
    bins,
  };
}

let currentCwd = HOME_DIR;

export function getCwd(): string {
  return currentCwd;
}

export function setCwd(dir: string): string {
  const resolved = path.resolve(currentCwd, dir);
  if (fs.existsSync(resolved) && fs.statSync(resolved).isDirectory()) {
    currentCwd = resolved;
  }
  return currentCwd;
}

export function resolvePath(p: string, baseDir?: string): string {
  if (!p || p === '~') return HOME_DIR;
  if (p.startsWith('~/')) return path.join(HOME_DIR, p.slice(2));
  return path.resolve(baseDir || currentCwd, p);
}
