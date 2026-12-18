import fs from 'node:fs';
import os from 'node:os';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';

const execFileAsync = promisify(execFile);

let previousCpu = null;
let lastCpuPercent = 0;
let previousNet = null;

export function parseCpuLine(text) {
  const line = text.split('\n').find(v => v.startsWith('cpu '));
  if (!line) return null;
  const values = line.trim().split(/\s+/).slice(1).map(Number);
  const idle = (values[3] || 0) + (values[4] || 0);
  const total = values.reduce((a, b) => a + b, 0);
  return { idle, total };
}

export function parseNetDev(text) {
  const lines = text.split('\n').slice(2);
  let rxBytes = 0;
  let txBytes = 0;
  const interfaces = [];
  for (const line of lines) {
    const trimmed = line.trim();
    if (!trimmed || !trimmed.includes(':')) continue;
    const [ifaceRaw, rest] = trimmed.split(':');
    const iface = ifaceRaw.trim();
    if (iface === 'lo') continue;
    const cols = rest.trim().split(/\s+/).map(Number);
    const rx = cols[0] || 0;
    const tx = cols[8] || 0;
    rxBytes += rx;
    txBytes += tx;
    interfaces.push({ iface, rxBytes: rx, txBytes: tx });
  }
  return { rxBytes, txBytes, interfaces };
}

async function readTemperature() {
  try {
    const zones = await fs.promises.readdir('/sys/class/thermal');
    const temps = [];
    for (const zone of zones) {
      if (!zone.startsWith('thermal_zone')) continue;
      const tempRaw = await fs.promises.readFile(`/sys/class/thermal/${zone}/temp`, 'utf8').catch(() => '');
      const typeRaw = await fs.promises.readFile(`/sys/class/thermal/${zone}/type`, 'utf8').catch(() => zone);
      const milli = Number(tempRaw.trim());
      if (Number.isFinite(milli) && milli > 0) {
        temps.push({ zone: typeRaw.trim() || zone, celsius: Number((milli / 1000).toFixed(1)) });
      }
    }
    if (!temps.length) return null;
    const maxCelsius = Math.max(...temps.map(t => t.celsius));
    return { celsius: maxCelsius, zones: temps.slice(0, 4) };
  } catch {
    return null;
  }
}

export async function getMetrics() {
  const isLinux = process.platform === 'linux';
  if (!isLinux) {
    const totalMem = os.totalmem();
    const freeMem = os.freemem();
    const usedMem = Math.max(0, totalMem - freeMem);
    return {
      hostname: os.hostname(),
      platform: `${os.type()} ${os.release()}`,
      arch: os.arch(),
      cpuModel: os.cpus()[0]?.model || 'Unknown CPU',
      cpuCores: os.cpus().length,
      cpuPercent: 0,
      memory: {
        total: totalMem,
        used: usedMem,
        available: freeMem,
        percent: totalMem ? Number((usedMem / totalMem * 100).toFixed(1)) : 0,
      },
      swap: { total: 0, used: 0, free: 0, percent: 0 },
      disk: { total: 0, used: 0, available: 0, percent: 0 },
      network: { rxBytes: 0, txBytes: 0, rxRateBps: 0, txRateBps: 0, interfaces: [] },
      temperature: null,
      uptimeSeconds: os.uptime(),
      load: os.loadavg(),
      processCount: 0,
      collectedAt: new Date().toISOString(),
    };
  }

  const [stat, mem, uptimeText, loadText, diskResult, processText, netText, temperature] = await Promise.all([
    fs.promises.readFile('/proc/stat', 'utf8'),
    fs.promises.readFile('/proc/meminfo', 'utf8'),
    fs.promises.readFile('/proc/uptime', 'utf8'),
    fs.promises.readFile('/proc/loadavg', 'utf8'),
    execFileAsync('df', ['-Pk', '/'], { timeout: 3000, maxBuffer: 32 * 1024 }),
    fs.promises.readdir('/proc').catch(() => []),
    fs.promises.readFile('/proc/net/dev', 'utf8').catch(() => ''),
    readTemperature(),
  ]);

  const currentCpu = parseCpuLine(stat);
  if (currentCpu && previousCpu) {
    const totalDelta = currentCpu.total - previousCpu.total;
    const idleDelta = currentCpu.idle - previousCpu.idle;
    if (totalDelta > 0) {
      lastCpuPercent = Math.max(0, Math.min(100, (1 - idleDelta / totalDelta) * 100));
    }
  }
  previousCpu = currentCpu;

  const memMap = Object.fromEntries(mem.split('\n').filter(Boolean).map(line => {
    const [key, value] = line.split(':');
    return [key, Number((value || '').trim().split(/\s+/)[0]) || 0];
  }));
  const totalKb = memMap.MemTotal || 0;
  const availableKb = memMap.MemAvailable || 0;
  const usedKb = Math.max(0, totalKb - availableKb);
  const swapTotalKb = memMap.SwapTotal || 0;
  const swapFreeKb = memMap.SwapFree || 0;
  const swapUsedKb = Math.max(0, swapTotalKb - swapFreeKb);

  const diskLines = diskResult.stdout.trim().split('\n');
  const diskParts = (diskLines[1] || '').trim().split(/\s+/);
  const diskTotalKb = Number(diskParts[1]) || 0;
  const diskUsedKb = Number(diskParts[2]) || 0;
  const diskAvailableKb = Number(diskParts[3]) || 0;

  const uptimeSeconds = Number(uptimeText.trim().split(/\s+/)[0]) || 0;
  const load = loadText.trim().split(/\s+/).slice(0, 3).map(Number);
  const processCount = processText.filter(name => /^\d+$/.test(name)).length;

  const now = Date.now();
  const netParsed = netText ? parseNetDev(netText) : { rxBytes: 0, txBytes: 0, interfaces: [] };
  let rxRateBps = 0;
  let txRateBps = 0;
  if (previousNet && now > previousNet.at) {
    const dt = (now - previousNet.at) / 1000;
    rxRateBps = Math.max(0, Math.round((netParsed.rxBytes - previousNet.rxBytes) / dt));
    txRateBps = Math.max(0, Math.round((netParsed.txBytes - previousNet.txBytes) / dt));
  }
  previousNet = { at: now, rxBytes: netParsed.rxBytes, txBytes: netParsed.txBytes };

  return {
    hostname: os.hostname(),
    platform: `${os.type()} ${os.release()}`,
    arch: os.arch(),
    cpuModel: os.cpus()[0]?.model || 'Unknown CPU',
    cpuCores: os.cpus().length,
    cpuPercent: Number(lastCpuPercent.toFixed(1)),
    memory: {
      total: totalKb * 1024,
      used: usedKb * 1024,
      available: availableKb * 1024,
      percent: totalKb ? Number((usedKb / totalKb * 100).toFixed(1)) : 0,
    },
    swap: {
      total: swapTotalKb * 1024,
      used: swapUsedKb * 1024,
      free: swapFreeKb * 1024,
      percent: swapTotalKb ? Number((swapUsedKb / swapTotalKb * 100).toFixed(1)) : 0,
    },
    disk: {
      total: diskTotalKb * 1024,
      used: diskUsedKb * 1024,
      available: diskAvailableKb * 1024,
      percent: diskTotalKb ? Number((diskUsedKb / diskTotalKb * 100).toFixed(1)) : 0,
    },
    network: {
      rxBytes: netParsed.rxBytes,
      txBytes: netParsed.txBytes,
      rxRateBps,
      txRateBps,
      interfaces: netParsed.interfaces.slice(0, 6),
    },
    temperature,
    uptimeSeconds,
    load,
    processCount,
    collectedAt: new Date().toISOString(),
  };
}

export async function getTopProcesses(limit = 12) {
  if (process.platform !== 'linux') return [];
  try {
    const { stdout } = await execFileAsync('ps', ['-eo', 'pid,user,pcpu,pmem,rss,comm', '--sort=-pcpu'], {
      timeout: 3000,
      maxBuffer: 64 * 1024,
    });
    return stdout
      .trim()
      .split('\n')
      .slice(1, limit + 1)
      .map(line => {
        const parts = line.trim().split(/\s+/);
        return {
          pid: Number(parts[0]),
          user: parts[1],
          cpu: Number(parts[2]),
          mem: Number(parts[3]),
          rssKb: Number(parts[4]),
          command: parts.slice(5).join(' '),
        };
      });
  } catch {
    return [];
  }
}

export async function analyzeDiskUsage(config) {
  if (process.platform !== 'linux') {
    return { mounts: [], directories: [] };
  }
  const mounts = [];
  try {
    const { stdout } = await execFileAsync('df', ['-h', '--output=source,size,used,avail,pcent,target', '-x', 'tmpfs', '-x', 'devtmpfs'], {
      timeout: 3000,
      maxBuffer: 32 * 1024,
    });
    for (const line of stdout.trim().split('\n').slice(1)) {
      const cols = line.trim().split(/\s+/);
      if (cols.length >= 6) {
        mounts.push({ source: cols[0], size: cols[1], used: cols[2], avail: cols[3], percent: cols[4], target: cols[5] });
      }
    }
  } catch {}

  const candidateDirs = [config.projectsDir, config.backupDir, '/var/log', '/tmp'];
  const directories = [];
  for (const dir of candidateDirs) {
    if (!fs.existsSync(dir)) continue;
    try {
      const { stdout } = await execFileAsync('du', ['-sh', dir], { timeout: 4000, maxBuffer: 8192 });
      const [size] = stdout.trim().split(/\s+/);
      directories.push({ path: dir, size });
    } catch {}
  }
  return { mounts, directories };
}

export async function getSystemHealth(config, services = []) {
  const metrics = await getMetrics();
  const warnings = [];
  if (metrics.disk.percent >= 85) warnings.push(`Disk root hampir penuh (${metrics.disk.percent}%).`);
  if (metrics.memory.percent >= 85) warnings.push(`Penggunaan RAM tinggi (${metrics.memory.percent}%).`);
  if (metrics.cpuPercent >= 90) warnings.push(`Penggunaan CPU tinggi (${metrics.cpuPercent}%).`);
  if (metrics.swap.total > 0 && metrics.swap.percent >= 70) warnings.push(`Swap usage tinggi (${metrics.swap.percent}%).`);
  for (const svc of services) {
    if (svc.status !== 'active' && ['cloudflared', 'server-ai-control'].includes(svc.name)) {
      warnings.push(`Service ${svc.name} berstatus ${svc.status}.`);
    }
  }
  return {
    healthy: warnings.length === 0,
    status: warnings.length === 0 ? 'healthy' : 'warning',
    warnings,
    metrics,
    checkedAt: new Date().toISOString(),
  };
}

export async function getRemoteAccessDiagnostics(config, clientContext, services = []) {
  const serviceMap = Object.fromEntries(services.map(s => [s.name, s.status]));
  const localBindingOk = config.host === '127.0.0.1' || config.host === 'localhost';
  const viaCloudflare = Boolean(clientContext.cfRay || clientContext.cfAccessUser || clientContext.proto === 'https');
  const cloudflaredActive = serviceMap.cloudflared === 'active';
  const tailscaleActive = serviceMap.tailscaled === 'active';

  const checks = [
    {
      name: 'Localhost Binding',
      ok: localBindingOk,
      detail: `${config.host}:${config.port} (${localBindingOk ? 'aman, tidak terekspos langsung ke internet' : 'peringatan: bind ke non-localhost'})`,
    },
    {
      name: 'Cloudflare Tunnel (cloudflared)',
      ok: cloudflaredActive,
      detail: process.platform === 'linux' ? `Status service: ${serviceMap.cloudflared || 'unknown'}` : 'Jalankan di Debian 13 untuk memeriksa systemd cloudflared',
    },
    {
      name: 'Cloudflare Access & Proxy Headers',
      ok: viaCloudflare,
      detail: viaCloudflare
        ? `Terdeteksi lewat Cloudflare (${clientContext.cfAccessUser ? `User: ${clientContext.cfAccessUser}` : `Proto: ${clientContext.proto}`})`
        : 'Koneksi langsung lokal (belum melalui Cloudflare Tunnel/Access pada request ini)',
    },
    {
      name: 'Tailscale Independence',
      ok: true,
      detail: `Dashboard tidak membutuhkan Tailscale di client. Tailscale host status: ${serviceMap.tailscaled || 'unknown'}`,
    },
  ];

  return {
    localBind: `${config.host}:${config.port}`,
    publicDomainHint: config.publicDomainHint || null,
    viaCloudflare,
    cfAccessUser: clientContext.cfAccessUser,
    tailscaleRequired: false,
    tailscaleHostStatus: tailscaleActive ? 'active' : (serviceMap.tailscaled || 'unknown'),
    checks,
    diagnosis: !localBindingOk
      ? 'Pastikan HOST=127.0.0.1 agar port 3030 tidak terbuka langsung ke internet.'
      : 'Arsitektur aman: dashboard bind ke 127.0.0.1:3030 dan dipublikasikan melalui Cloudflare Tunnel + Cloudflare Access tanpa memerlukan Tailscale di perangkat client.',
  };
}
