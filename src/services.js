import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { redactSecrets } from './security.js';

const execFileAsync = promisify(execFile);

export async function getServices(config) {
  if (process.platform !== 'linux') {
    return config.services.map(service => ({
      name: service,
      status: 'unavailable',
      protected: config.protectedServices.has(service),
      description: 'systemd hanya tersedia di Linux',
    }));
  }

  return Promise.all(config.services.map(async service => {
    let status = 'unknown';
    let subState = '';
    let activeEnterTimestamp = '';
    try {
      const { stdout } = await execFileAsync('systemctl', ['is-active', service], { timeout: 2500, maxBuffer: 4096 });
      status = stdout.trim() || 'unknown';
    } catch (error) {
      status = (error.stdout || '').trim() || 'unknown';
    }
    try {
      const { stdout } = await execFileAsync('systemctl', ['show', service, '--property=SubState,ActiveEnterTimestamp,Description', '--no-pager'], {
        timeout: 2500,
        maxBuffer: 8192,
      });
      const map = Object.fromEntries(stdout.trim().split('\n').map(l => {
        const idx = l.indexOf('=');
        return idx > 0 ? [l.slice(0, idx), l.slice(idx + 1)] : [l, ''];
      }));
      subState = map.SubState || '';
      activeEnterTimestamp = map.ActiveEnterTimestamp || '';
    } catch {}
    return {
      name: service,
      status,
      subState,
      activeEnterTimestamp,
      protected: config.protectedServices.has(service),
    };
  }));
}

export async function getServiceStatusDetail(config, service) {
  if (!config.services.includes(service)) throw new Error('Service tidak masuk allowlist.');
  if (process.platform !== 'linux') {
    return { service, output: 'systemd status hanya tersedia pada host Linux.' };
  }
  try {
    const { stdout, stderr } = await execFileAsync('systemctl', ['status', service, '--no-pager', '-n', '20'], {
      timeout: 4000,
      maxBuffer: 64 * 1024,
    });
    return { service, output: redactSecrets(stdout || stderr).slice(0, 16_000) };
  } catch (error) {
    return { service, output: redactSecrets(error.stdout || error.stderr || error.message).slice(0, 16_000) };
  }
}

export async function getServiceLogs(config, service, lines = 80) {
  if (!config.services.includes(service)) throw new Error('Service tidak masuk allowlist.');
  const safeLines = Math.max(10, Math.min(200, Number(lines) || 80));
  if (process.platform !== 'linux') return 'journalctl hanya tersedia pada host Linux.';
  const { stdout } = await execFileAsync('journalctl', ['-u', service, '-n', String(safeLines), '--no-pager', '--output=short-iso'], {
    timeout: 5000,
    maxBuffer: 128 * 1024,
  });
  return redactSecrets(stdout).slice(-24_000);
}

export async function restartAllowedService(config, service) {
  if (!config.services.includes(service)) throw new Error('Service tidak masuk allowlist.');
  if (config.protectedServices.has(service) && service !== 'server-ai-control') {
    throw new Error(`Service "${service}" dilindungi dan tidak dapat di-restart/stop dari dashboard.`);
  }
  if (process.platform !== 'linux') {
    throw new Error('Operasi systemctl hanya didukung pada host Linux.');
  }
  if (service === 'server-ai-control') {
    // Schedule a graceful exit so systemd Restart=on-failure/always brings it back cleanly
    setTimeout(() => process.exit(0), 600);
    return { ok: true, service, message: 'Server AI Control dijadwalkan untuk restart melalui systemd.' };
  }
  await execFileAsync('sudo', ['-n', 'systemctl', 'restart', service], {
    timeout: 15_000,
    maxBuffer: 16 * 1024,
  });
  return { ok: true, service, message: `Service ${service} berhasil di-restart.` };
}
