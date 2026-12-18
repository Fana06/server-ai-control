import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { redactSecrets } from './security.js';

const execFileAsync = promisify(execFile);

const FORBIDDEN_SHELL_CHARS = /[;&|`$<>\\\n\r{}()]/;
const SECRET_PATH_RE = /(\.env\b|\.pem\b|\.key\b|id_rsa|id_ed25519|shadow|sudoers|secret|token|credentials)/i;

const READONLY_COMMANDS = {
  uname: { args: new Set(['-a', '-r', '-m', '-n', '-s']), maxArgs: 2 },
  uptime: { args: new Set(['-p', '-s']), maxArgs: 1 },
  hostname: { args: new Set(['-f', '-I']), maxArgs: 1 },
  date: { args: new Set(['-u', '-Iseconds']), maxArgs: 1 },
  whoami: { maxArgs: 0 },
  id: { maxArgs: 0 },
  free: { args: new Set(['-h', '-m', '-k']), maxArgs: 1 },
  df: { args: new Set(['-h', '-k', '-T', '-P']), maxArgs: 2 },
  lsblk: { args: new Set(['-f', '-o', 'NAME,SIZE,TYPE,MOUNTPOINT']), maxArgs: 2 },
  who: { maxArgs: 1 },
  last: { args: new Set(['-n', '10', '20']), maxArgs: 2 },
  node: { args: new Set(['-v', '--version']), maxArgs: 1 },
  python3: { args: new Set(['--version']), maxArgs: 1 },
  cloudflared: { args: new Set(['--version', 'version']), maxArgs: 1 },
  ps: { args: new Set(['aux', '-ef', '-eo', 'pid,ppid,user,pcpu,pmem,comm', '--sort=-pcpu', '--sort=-pmem']), maxArgs: 3 },
  ss: { args: new Set(['-tulpn', '-tuln', '-s']), maxArgs: 1 },
  ip: { args: new Set(['addr', 'a', 'route', 'r', 'link', '-br']), maxArgs: 2 },
  systemctl: { subcommands: new Set(['status', 'is-active', 'list-units']), allowServiceArg: true, maxArgs: 3 },
  journalctl: { flags: new Set(['-u', '-n', '--no-pager', '20', '40', '60', '80', '100']), allowServiceArg: true, maxArgs: 5 },
  docker: { subcommands: new Set(['ps', 'images', 'stats', 'logs', 'version', 'info']), maxArgs: 4 },
  ls: { allowSafePath: true, args: new Set(['-la', '-lh', '-l', '-a']), maxArgs: 2 },
  du: { allowSafePath: true, args: new Set(['-sh', '-h', '-s', '--max-depth=1']), maxArgs: 3 },
  cat: { allowProcPathOnly: true, maxArgs: 1 },
};

const MUTATION_COMMANDS = {
  'systemctl-restart': {
    description: 'Restart systemd service non-protected',
  },
  'docker-start': { description: 'Start Docker container' },
  'docker-stop': { description: 'Stop Docker container' },
  'docker-restart': { description: 'Restart Docker container' },
};

export function parseCommandLine(rawCommand) {
  const input = String(rawCommand || '').trim();
  if (!input) throw new Error('Perintah tidak boleh kosong.');
  if (input.length > 240) throw new Error('Perintah terlalu panjang (maks 240 karakter).');
  if (FORBIDDEN_SHELL_CHARS.test(input)) {
    throw new Error('Karakter shell chaining/redirection (;, &&, ||, |, `, $, <, >) ditolak demi keamanan.');
  }
  if (/['"]/.test(input)) {
    throw new Error('Tanda kutip tidak diizinkan dalam command console.');
  }
  const tokens = input.split(/\s+/).filter(Boolean);
  if (!tokens.length) throw new Error('Perintah tidak valid.');
  if (tokens[0] === 'sudo' || tokens[0] === 'su' || tokens[0] === 'sh' || tokens[0] === 'bash') {
    throw new Error('Arbitrary sudo/shell tidak diizinkan.');
  }
  for (const tok of tokens) {
    if (SECRET_PATH_RE.test(tok)) {
      throw new Error('Akses ke file sensitif/credential ditolak.');
    }
  }
  return { raw: input, cmd: tokens[0], args: tokens.slice(1) };
}

function isSafeWorkspaceOrSystemPath(p) {
  if (!p || p.includes('..')) return false;
  return /^(\/opt\/server-ai-control\/workspace(\/[a-zA-Z0-9._-]+)*|\/var\/log(\/[a-zA-Z0-9._-]+)*|\/tmp(\/[a-zA-Z0-9._-]+)*|\.\/workspace(\/[a-zA-Z0-9._-]+)*)$/.test(p);
}

function isSafeProcPath(p) {
  return /^\/proc\/(cpuinfo|meminfo|uptime|loadavg|version|stat|net\/dev)$/.test(p);
}

export function classifyConsoleCommand(rawCommand, config) {
  const parsed = parseCommandLine(rawCommand);
  const { cmd, args } = parsed;

  // Check controlled mutation commands first
  if (cmd === 'systemctl' && args[0] === 'restart' && args.length === 2) {
    const svc = args[1];
    if (!config.services.includes(svc)) throw new Error(`Service "${svc}" tidak masuk allowlist.`);
    if (config.protectedServices.has(svc)) throw new Error(`Service "${svc}" dilindungi dan tidak dapat di-restart dari console.`);
    return {
      mode: 'approval_required',
      mutationType: 'systemctl-restart',
      target: svc,
      cmd,
      args,
      summary: `Restart systemd service "${svc}"`,
    };
  }

  if (cmd === 'docker' && ['start', 'stop', 'restart'].includes(args[0]) && args.length === 2) {
    if (!config.dockerReadEnabled || !config.dockerManageEnabled) {
      throw new Error('Manajemen Docker belum diaktifkan.');
    }
    const container = args[1];
    if (!/^[a-zA-Z0-9][a-zA-Z0-9_.-]{0,127}$/.test(container)) {
      throw new Error('Nama container tidak valid.');
    }
    return {
      mode: 'approval_required',
      mutationType: `docker-${args[0]}`,
      target: container,
      cmd,
      args,
      summary: `Docker ${args[0]} container "${container}"`,
    };
  }

  const spec = READONLY_COMMANDS[cmd];
  if (!spec) {
    throw new Error(`Perintah "${cmd}" tidak masuk allowlist. Gunakan perintah monitoring/inspeksi yang diizinkan.`);
  }
  if (args.length > spec.maxArgs) {
    throw new Error(`Terlalu banyak argumen untuk "${cmd}".`);
  }

  if (cmd === 'systemctl') {
    const sub = args[0] || 'status';
    if (!spec.subcommands.has(sub)) throw new Error(`Subcommand systemctl "${sub}" tidak diizinkan.`);
    if (args[1] && !config.services.includes(args[1])) {
      throw new Error(`Service "${args[1]}" tidak masuk allowlist.`);
    }
  } else if (cmd === 'journalctl') {
    for (let i = 0; i < args.length; i++) {
      const a = args[i];
      if (i > 0 && args[i - 1] === '-u') {
        if (!config.services.includes(a)) throw new Error(`Service "${a}" tidak masuk allowlist.`);
      } else if (!spec.flags.has(a)) {
        throw new Error(`Argumen journalctl "${a}" tidak diizinkan.`);
      }
    }
  } else if (cmd === 'docker') {
    if (!config.dockerReadEnabled) throw new Error('Docker read belum diaktifkan.');
    const sub = args[0];
    if (!sub || !spec.subcommands.has(sub)) throw new Error(`Subcommand docker "${sub || ''}" tidak diizinkan.`);
    if (sub === 'stats' && !args.includes('--no-stream')) {
      args.push('--no-stream');
    }
    if (sub === 'logs') {
      const target = args[args.length - 1];
      if (!/^[a-zA-Z0-9][a-zA-Z0-9_.-]{0,127}$/.test(target)) throw new Error('Nama container tidak valid.');
    }
  } else if (cmd === 'cat') {
    if (args.length !== 1 || !isSafeProcPath(args[0])) {
      throw new Error('cat hanya diizinkan untuk membaca /proc/{cpuinfo,meminfo,uptime,loadavg,version,stat,net/dev}.');
    }
  } else if (spec.allowSafePath) {
    for (const a of args) {
      if (a.startsWith('-')) {
        if (!spec.args.has(a)) throw new Error(`Flag "${a}" tidak diizinkan untuk ${cmd}.`);
      } else if (!isSafeWorkspaceOrSystemPath(a)) {
        throw new Error(`Path "${a}" di luar direktori yang diizinkan (/opt/server-ai-control/workspace, /var/log, /tmp).`);
      }
    }
  } else {
    for (const a of args) {
      if (!spec.args?.has(a)) throw new Error(`Argumen "${a}" tidak diizinkan untuk ${cmd}.`);
    }
  }

  return { mode: 'readonly', cmd, args, raw: parsed.raw };
}

export async function runReadOnlyConsoleCommand(classification, config) {
  if (classification.mode !== 'readonly') {
    throw new Error('Hanya perintah read-only yang dapat dijalankan langsung.');
  }
  const safeEnv = {
    PATH: process.env.PATH || '/usr/local/bin:/usr/bin:/bin',
    LANG: 'C.UTF-8',
    LC_ALL: 'C.UTF-8',
  };
  const startedAt = Date.now();
  try {
    const { stdout, stderr } = await execFileAsync(classification.cmd, classification.args, {
      cwd: config.projectsDir,
      env: safeEnv,
      timeout: 10_000,
      maxBuffer: 64 * 1024,
    });
    const combined = redactSecrets([stdout, stderr].filter(Boolean).join('\n')).slice(0, 32_000);
    return {
      ok: true,
      exitCode: 0,
      durationMs: Date.now() - startedAt,
      output: combined || '(no output)',
    };
  } catch (error) {
    const out = redactSecrets([error.stdout, error.stderr, error.message].filter(Boolean).join('\n')).slice(0, 32_000);
    return {
      ok: false,
      exitCode: typeof error.code === 'number' ? error.code : 1,
      durationMs: Date.now() - startedAt,
      output: out,
    };
  }
}

export function getConsoleAllowlistSummary() {
  return {
    readonly: Object.keys(READONLY_COMMANDS),
    mutationApprovalRequired: Object.keys(MUTATION_COMMANDS),
  };
}
