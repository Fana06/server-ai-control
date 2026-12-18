import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { redactSecrets } from './security.js';

const execFileAsync = promisify(execFile);
const CONTAINER_NAME_RE = /^[a-zA-Z0-9][a-zA-Z0-9_.-]{0,127}$/;

export function validateContainerName(name) {
  const clean = String(name || '').trim();
  if (!CONTAINER_NAME_RE.test(clean)) {
    throw new Error('Nama container Docker tidak valid.');
  }
  return clean;
}

export async function listDocker(config) {
  if (!config.dockerReadEnabled) {
    return {
      enabled: false,
      manageEnabled: false,
      message: 'Monitoring Docker belum diaktifkan (DOCKER_READ_ENABLED=false).',
      containers: [],
    };
  }
  try {
    const { stdout } = await execFileAsync('docker', ['ps', '-a', '--format', '{{json .}}'], {
      timeout: 5000,
      maxBuffer: 128 * 1024,
    });
    const containers = stdout.split('\n').filter(Boolean).map(line => {
      try { return JSON.parse(line); } catch { return null; }
    }).filter(Boolean);

    let statsByName = {};
    try {
      const { stdout: statsOut } = await execFileAsync('docker', ['stats', '--no-stream', '--format', '{{json .}}'], {
        timeout: 6000,
        maxBuffer: 128 * 1024,
      });
      for (const line of statsOut.split('\n').filter(Boolean)) {
        try {
          const item = JSON.parse(line);
          if (item.Name) statsByName[item.Name] = item;
        } catch {}
      }
    } catch {}

    const enriched = containers.map(c => {
      const name = c.Names || c.Name || c.ID;
      const stat = statsByName[name] || null;
      return {
        ...c,
        stats: stat ? {
          cpuPerc: stat.CPUPerc,
          memUsage: stat.MemUsage,
          memPerc: stat.MemPerc,
          netIO: stat.NetIO,
          blockIO: stat.BlockIO,
          pids: stat.PIDs,
        } : null,
      };
    });

    return {
      enabled: true,
      manageEnabled: config.dockerManageEnabled,
      containers: enriched,
    };
  } catch (error) {
    return {
      enabled: true,
      manageEnabled: config.dockerManageEnabled,
      error: error.message,
      containers: [],
    };
  }
}

export async function getDockerLogs(config, container, tail = 80) {
  if (!config.dockerReadEnabled) throw new Error('Monitoring Docker belum diaktifkan.');
  const name = validateContainerName(container);
  const safeTail = Math.max(10, Math.min(300, Number(tail) || 80));
  const { stdout, stderr } = await execFileAsync('docker', ['logs', '--tail', String(safeTail), name], {
    timeout: 6000,
    maxBuffer: 128 * 1024,
  });
  return redactSecrets(stdout || stderr || '(no logs)').slice(-24_000);
}

export async function controlDockerContainer(config, container, action) {
  if (!config.dockerReadEnabled || !config.dockerManageEnabled) {
    throw new Error('Kontrol Docker belum diaktifkan (DOCKER_READ_ENABLED & DOCKER_MANAGE_ENABLED harus true).');
  }
  const name = validateContainerName(container);
  if (!['start', 'stop', 'restart'].includes(action)) {
    throw new Error('Aksi Docker tidak valid. Pilih start, stop, atau restart.');
  }
  const { stdout, stderr } = await execFileAsync('docker', [action, name], {
    timeout: 20_000,
    maxBuffer: 32 * 1024,
  });
  return {
    ok: true,
    container: name,
    action,
    output: (stdout || stderr || `${action} ${name} selesai`).trim(),
  };
}
