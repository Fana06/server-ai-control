import http from 'node:http';
import fs from 'node:fs';
import path from 'node:path';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { fileURLToPath } from 'node:url';

import { loadConfig, validateConfig, ensureDataDirs } from './src/config.js';
import {
  json,
  safeEqual,
  requestOriginAllowed,
  extractClientContext,
  readBody,
  createSecurityContext,
} from './src/security.js';
import {
  getMetrics,
  getTopProcesses,
  analyzeDiskUsage,
  getSystemHealth,
  getRemoteAccessDiagnostics,
} from './src/monitoring.js';
import {
  getServices,
  getServiceStatusDetail,
  getServiceLogs,
  restartAllowedService,
} from './src/services.js';
import {
  listDocker,
  getDockerLogs,
  controlDockerContainer,
  validateContainerName,
} from './src/docker.js';
import {
  classifyConsoleCommand,
  runReadOnlyConsoleCommand,
  getConsoleAllowlistSummary,
} from './src/console.js';
import { createProjectManager } from './src/projects.js';
import {
  createProjectBackup,
  listBackups,
  restoreProjectBackup,
  deleteBackup,
} from './src/backup.js';
import { createAiService, WRITE_TOOLS as AI_WRITE_TOOLS } from './src/ai.js';

const execFileAsync = promisify(execFile);
const __dirname = path.dirname(fileURLToPath(import.meta.url));

const MIME = {
  '.html': 'text/html; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.js': 'text/javascript; charset=utf-8',
  '.svg': 'image/svg+xml',
  '.png': 'image/png',
  '.ico': 'image/x-icon',
  '.json': 'application/json; charset=utf-8',
};

export function createAppServer(customConfig = null, options = {}) {
  const config = customConfig || loadConfig(__dirname);
  validateConfig(config);
  ensureDataDirs(config);

  const security = createSecurityContext(config);
  const projectManager = createProjectManager(config);
  const aiService = createAiService(config, security, projectManager, options.fetchImpl || globalThis.fetch);

  async function executeSystemPower(actionType) {
    if (!config.powerActionsEnabled) {
      throw new Error('Power actions dinonaktifkan (POWER_ACTIONS_ENABLED=false). Aktifkan di .env dan sudoers jika diperlukan.');
    }
    if (process.platform !== 'linux') {
      throw new Error('Reboot/Shutdown hanya didukung pada host Linux.');
    }
    if (actionType === 'reboot') {
      await execFileAsync('sudo', ['-n', 'systemctl', 'reboot'], { timeout: 10_000 });
      return { ok: true, message: 'Perintah reboot dikirim ke systemd.' };
    }
    if (actionType === 'shutdown') {
      await execFileAsync('sudo', ['-n', 'systemctl', 'poweroff'], { timeout: 10_000 });
      return { ok: true, message: 'Perintah shutdown dikirim ke systemd.' };
    }
    throw new Error('Aksi sistem tidak dikenal.');
  }

  async function executeApprovedAction(action) {
    if (AI_WRITE_TOOLS.has(action.tool)) {
      return await aiService.executeWriteTool(action.tool, action.args);
    }
    switch (action.tool) {
      case 'service_restart':
        return await restartAllowedService(config, action.args.service);
      case 'docker_control':
        return await controlDockerContainer(config, action.args.container, action.args.action);
      case 'system_reboot':
        return await executeSystemPower('reboot');
      case 'system_shutdown':
        return await executeSystemPower('shutdown');
      case 'project_delete':
        return await projectManager.deleteProject(action.args.slug);
      case 'backup_restore':
        return await restoreProjectBackup(config, action.args.fileName);
      case 'backup_delete':
        return await deleteBackup(config, action.args.fileName);
      case 'console_mutation': {
        const { mutationType, target } = action.args;
        if (mutationType === 'systemctl-restart') return await restartAllowedService(config, target);
        if (mutationType.startsWith('docker-')) return await controlDockerContainer(config, target, mutationType.replace('docker-', ''));
        throw new Error('Mutasi console tidak dikenal.');
      }
      default:
        throw new Error('Aksi tidak diizinkan.');
    }
  }

  async function handleApi(req, res, url, sessionId) {
    const client = extractClientContext(req);

    if (url.pathname === '/api/session' && req.method === 'GET') {
      return json(res, 200, {
        authenticated: true,
        version: config.version,
        aiConfigured: Boolean(config.apiKey && config.aiModel),
        model: config.aiModel || null,
        ai: aiService.getStatus(),
        cfAccessUser: client.cfAccessUser,
        consoleEnabled: config.consoleEnabled,
        dockerReadEnabled: config.dockerReadEnabled,
        dockerManageEnabled: config.dockerManageEnabled,
        powerActionsEnabled: config.powerActionsEnabled,
        protectedServices: [...config.protectedServices],
      });
    }

    if (url.pathname === '/api/logout' && req.method === 'POST') {
      security.deleteSession(sessionId);
      security.audit('auth.logout', { ip: client.ip });
      res.writeHead(200, {
        'Set-Cookie': 'sac_session=; Path=/; HttpOnly; SameSite=Strict; Max-Age=0',
        'Content-Type': 'application/json',
      });
      return res.end(JSON.stringify({ ok: true }));
    }

    // Monitoring & Diagnostics
    if (url.pathname === '/api/metrics' && req.method === 'GET') {
      return json(res, 200, await getMetrics());
    }
    if (url.pathname === '/api/monitoring/details' && req.method === 'GET') {
      const [metrics, processes, disk, projects, docker] = await Promise.all([
        getMetrics(),
        getTopProcesses(12),
        analyzeDiskUsage(config),
        projectManager.listProjects(),
        listDocker(config),
      ]);
      return json(res, 200, { metrics, processes, disk, projects, docker });
    }
    if (url.pathname === '/api/health/system' && req.method === 'GET') {
      const services = await getServices(config);
      return json(res, 200, await getSystemHealth(config, services));
    }
    if (url.pathname === '/api/network/diagnostics' && req.method === 'GET') {
      const services = await getServices(config);
      return json(res, 200, await getRemoteAccessDiagnostics(config, client, services));
    }

    // Services
    if (url.pathname === '/api/services' && req.method === 'GET') {
      return json(res, 200, { services: await getServices(config) });
    }
    const svcStatusMatch = url.pathname.match(/^\/api\/services\/([a-zA-Z0-9_.@-]+)\/status$/);
    if (svcStatusMatch && req.method === 'GET') {
      return json(res, 200, await getServiceStatusDetail(config, decodeURIComponent(svcStatusMatch[1])));
    }
    const svcLogsMatch = url.pathname.match(/^\/api\/services\/([a-zA-Z0-9_.@-]+)\/logs$/);
    if (svcLogsMatch && req.method === 'GET') {
      const service = decodeURIComponent(svcLogsMatch[1]);
      const logs = await getServiceLogs(config, service, url.searchParams.get('lines') || 80);
      return json(res, 200, { service, logs });
    }
    const svcRestartMatch = url.pathname.match(/^\/api\/services\/([a-zA-Z0-9_.@-]+)\/restart$/);
    if (svcRestartMatch && req.method === 'POST') {
      const service = decodeURIComponent(svcRestartMatch[1]);
      if (!config.services.includes(service)) return json(res, 400, { error: 'Service tidak masuk allowlist.' });
      if (config.protectedServices.has(service) && service !== 'server-ai-control') {
        return json(res, 403, { error: `Service "${service}" dilindungi dan tidak boleh di-restart dari dashboard.` });
      }
      const action = security.registerPendingAction({
        sessionId,
        tool: 'service_restart',
        args: { service },
        summary: service === 'server-ai-control'
          ? 'Restart dashboard server-ai-control (koneksi akan terputus beberapa detik).'
          : `Restart systemd service "${service}".`,
        risk: service === 'server-ai-control' ? 'high' : 'medium',
        source: 'ui',
      });
      return json(res, 200, { pending: action });
    }

    // System Power Actions (Reboot / Shutdown)
    if (url.pathname === '/api/system/power' && req.method === 'POST') {
      const body = await readBody(req, 4096);
      const powerAction = body.action;
      if (!['reboot', 'shutdown'].includes(powerAction)) {
        return json(res, 400, { error: 'Aksi sistem tidak valid.' });
      }
      const isReboot = powerAction === 'reboot';
      const action = security.registerPendingAction({
        sessionId,
        tool: isReboot ? 'system_reboot' : 'system_shutdown',
        args: { action: powerAction },
        summary: isReboot
          ? 'REBOOT SERVER: Seluruh service, container, dan koneksi aktif akan dimulai ulang.'
          : 'SHUTDOWN SERVER: Server akan dimatikan total dan memerlukan akses fisik/IPMI untuk menyalakan kembali.',
        risk: 'critical',
        confirmPhrase: isReboot ? 'REBOOT SERVER' : 'SHUTDOWN SERVER',
        source: 'ui',
      });
      return json(res, 200, { pending: action });
    }

    // Docker
    if (url.pathname === '/api/docker' && req.method === 'GET') {
      return json(res, 200, await listDocker(config));
    }
    const dockerLogsMatch = url.pathname.match(/^\/api\/docker\/([a-zA-Z0-9_.-]+)\/logs$/);
    if (dockerLogsMatch && req.method === 'GET') {
      const container = validateContainerName(decodeURIComponent(dockerLogsMatch[1]));
      const logs = await getDockerLogs(config, container, url.searchParams.get('tail') || 80);
      return json(res, 200, { container, logs });
    }
    const dockerCtrlMatch = url.pathname.match(/^\/api\/docker\/([a-zA-Z0-9_.-]+)\/(start|stop|restart)$/);
    if (dockerCtrlMatch && req.method === 'POST') {
      if (!config.dockerReadEnabled || !config.dockerManageEnabled) {
        return json(res, 403, { error: 'Kontrol Docker belum diaktifkan pada konfigurasi server.' });
      }
      const container = validateContainerName(decodeURIComponent(dockerCtrlMatch[1]));
      const dockerAction = dockerCtrlMatch[2];
      const action = security.registerPendingAction({
        sessionId,
        tool: 'docker_control',
        args: { container, action: dockerAction },
        summary: `Docker ${dockerAction} container "${container}".`,
        risk: dockerAction === 'stop' ? 'high' : 'medium',
        source: 'ui',
      });
      return json(res, 200, { pending: action });
    }

    // Command Console
    if (url.pathname === '/api/console/allowlist' && req.method === 'GET') {
      return json(res, 200, { enabled: config.consoleEnabled, ...getConsoleAllowlistSummary() });
    }
    if (url.pathname === '/api/console/exec' && req.method === 'POST') {
      if (!config.consoleEnabled) return json(res, 403, { error: 'Command Console dinonaktifkan.' });
      if (!security.rateLimit(req, 'console', 30, 60_000)) {
        return json(res, 429, { error: 'Terlalu banyak perintah console. Tunggu sebentar.' });
      }
      const body = await readBody(req, 8192);
      try {
        const classified = classifyConsoleCommand(body.command, config);
        if (classified.mode === 'approval_required') {
          const action = security.registerPendingAction({
            sessionId,
            tool: 'console_mutation',
            args: { mutationType: classified.mutationType, target: classified.target, raw: body.command },
            summary: `Console mutation: ${classified.summary}`,
            risk: 'high',
            source: 'console',
          });
          security.audit('console.pending', { sessionId, command: body.command, summary: classified.summary, ip: client.ip });
          return json(res, 200, { mode: 'approval_required', pending: action });
        }
        const result = await runReadOnlyConsoleCommand(classified, config);
        security.audit('console.exec', { sessionId, command: classified.raw, exitCode: result.exitCode, ip: client.ip });
        return json(res, 200, { mode: 'readonly', command: classified.raw, ...result });
      } catch (error) {
        security.audit('console.rejected', { sessionId, command: String(body.command || '').slice(0, 120), error: error.message, ip: client.ip });
        return json(res, 400, { error: error.message });
      }
    }

    // Projects
    if (url.pathname === '/api/projects' && req.method === 'GET') {
      return json(res, 200, { projects: await projectManager.listProjects() });
    }
    if (url.pathname === '/api/projects' && req.method === 'POST') {
      const body = await readBody(req, 16 * 1024);
      const created = await projectManager.createProject(body);
      security.audit('project.create', { sessionId, slug: created.slug, template: created.template, ip: client.ip });
      return json(res, 201, created);
    }
    const projFilesMatch = url.pathname.match(/^\/api\/projects\/([a-z0-9-]+)\/files$/);
    if (projFilesMatch && req.method === 'GET') {
      return json(res, 200, await projectManager.listProjectFiles(projFilesMatch[1]));
    }
    const projFileMatch = url.pathname.match(/^\/api\/projects\/([a-z0-9-]+)\/file$/);
    if (projFileMatch && req.method === 'GET') {
      const filePath = url.searchParams.get('path') || '';
      return json(res, 200, await projectManager.readProjectFile(projFileMatch[1], filePath));
    }
    if (projFileMatch && req.method === 'POST') {
      const body = await readBody(req, 64 * 1024);
      const result = await projectManager.writeProjectFiles({
        project: projFileMatch[1],
        files: [{ path: body.path, content: body.content }],
      });
      security.audit('project.file_write', { sessionId, project: projFileMatch[1], path: body.path, ip: client.ip });
      return json(res, 200, result);
    }
    const projActionMatch = url.pathname.match(/^\/api\/projects\/([a-z0-9-]+)\/(install|start|stop|restart|logs|port|delete)$/);
    if (projActionMatch) {
      const [, slug, op] = projActionMatch;
      if (op === 'logs' && req.method === 'GET') {
        const logs = await projectManager.getProjectLogs(slug);
        return json(res, 200, { project: slug, logs });
      }
      if (req.method !== 'POST') return json(res, 405, { error: 'Method tidak diizinkan.' });
      if (op === 'install') {
        const result = await projectManager.installDependencies({ project: slug });
        security.audit('project.install', { sessionId, slug, ip: client.ip });
        return json(res, 200, result);
      }
      if (op === 'start') {
        const body = await readBody(req, 4096);
        const result = await projectManager.startProject(slug, body.port ?? null);
        security.audit('project.start', { sessionId, slug, port: result.port, ip: client.ip });
        return json(res, 200, result);
      }
      if (op === 'stop') {
        const result = await projectManager.stopProject(slug);
        security.audit('project.stop', { sessionId, slug, ip: client.ip });
        return json(res, 200, result);
      }
      if (op === 'restart') {
        const result = await projectManager.restartProject(slug);
        security.audit('project.restart', { sessionId, slug, port: result.port, ip: client.ip });
        return json(res, 200, result);
      }
      if (op === 'port') {
        const body = await readBody(req, 4096);
        const result = await projectManager.setProjectPort(slug, body.port);
        security.audit('project.port', { sessionId, slug, port: result.port, ip: client.ip });
        return json(res, 200, result);
      }
      if (op === 'delete') {
        const action = security.registerPendingAction({
          sessionId,
          tool: 'project_delete',
          args: { slug },
          summary: `Hapus permanen project "${slug}" beserta seluruh filenya.`,
          risk: 'critical',
          confirmPhrase: 'DELETE PROJECT',
          source: 'ui',
        });
        return json(res, 200, { pending: action });
      }
    }

    // Backups
    if (url.pathname === '/api/backups' && req.method === 'GET') {
      return json(res, 200, { backups: await listBackups(config) });
    }
    if (url.pathname === '/api/backups' && req.method === 'POST') {
      const body = await readBody(req, 4096);
      const result = await createProjectBackup(config, body.project);
      security.audit('backup.create', { sessionId, project: result.project, fileName: result.fileName, ip: client.ip });
      return json(res, 201, result);
    }
    const backupOpMatch = url.pathname.match(/^\/api\/backups\/([a-zA-Z0-9_.-]+)\/(restore|delete)$/);
    if (backupOpMatch && req.method === 'POST') {
      const [, fileName, op] = backupOpMatch;
      const action = security.registerPendingAction({
        sessionId,
        tool: op === 'restore' ? 'backup_restore' : 'backup_delete',
        args: { fileName },
        summary: op === 'restore'
          ? `Restore backup "${fileName}" ke folder project (menimpa file yang sama).`
          : `Hapus file backup "${fileName}".`,
        risk: 'high',
        source: 'ui',
      });
      return json(res, 200, { pending: action });
    }

    // Activity Log
    if (url.pathname === '/api/activity' && req.method === 'GET') {
      const category = url.searchParams.get('category') || 'all';
      const limit = Math.max(10, Math.min(200, Number(url.searchParams.get('limit') || 100)));
      return json(res, 200, { activity: await security.readAudit(limit, category) });
    }

    // AI Assistant
    if (url.pathname === '/api/chat/history' && req.method === 'GET') {
      return json(res, 200, { messages: aiService.loadHistory(), status: aiService.getStatus() });
    }
    if (url.pathname === '/api/chat/clear' && req.method === 'POST') {
      aiService.clearHistory();
      return json(res, 200, { ok: true });
    }
    if (url.pathname === '/api/chat' && req.method === 'POST') {
      if (!security.rateLimit(req, 'chat', 20, 60_000)) {
        return json(res, 429, { error: 'Terlalu banyak permintaan. Coba lagi sebentar.' });
      }
      const body = await readBody(req, 96 * 1024);
      if (!Array.isArray(body.messages) || !body.messages.length || body.messages.length > 16) {
        return json(res, 400, { error: 'Riwayat chat tidak valid.' });
      }
      const messages = body.messages.filter(m => m && ['user', 'assistant'].includes(m.role) && typeof m.content === 'string');
      if (!messages.length || messages[messages.length - 1].role !== 'user') {
        return json(res, 400, { error: 'Pesan terakhir harus berasal dari pengguna.' });
      }
      const result = await aiService.callAi(messages, sessionId);
      return json(res, 200, result);
    }

    // Approvals
    const approvalMatch = url.pathname.match(/^\/api\/actions\/([a-f0-9]+)\/(approve|reject)$/);
    if (approvalMatch && req.method === 'POST') {
      const [, id, operation] = approvalMatch;
      if (operation === 'reject') {
        const rejected = security.rejectPendingAction(id, sessionId);
        if (!rejected) return json(res, 404, { error: 'Aksi tidak ditemukan atau sudah kedaluwarsa.' });
        security.audit('action.rejected', { sessionId, tool: rejected.tool, summary: rejected.summary, ip: client.ip });
        return json(res, 200, { ok: true, rejected: true, message: 'Aksi dibatalkan.' });
      }

      const body = await readBody(req, 8192).catch(() => ({}));
      const consumed = security.consumePendingAction(id, sessionId, body.confirmation || '');
      if (consumed.error) {
        return json(res, consumed.status, { error: consumed.error });
      }
      const action = consumed.action;
      try {
        const result = await executeApprovedAction(action);
        security.audit('action.approved', {
          sessionId,
          tool: action.tool,
          summary: action.summary,
          result: JSON.stringify(result).slice(0, 2000),
          ip: client.ip,
        });
        return json(res, 200, { ok: true, result, message: 'Aksi berhasil dijalankan.' });
      } catch (error) {
        security.audit('action.failed', {
          sessionId,
          tool: action.tool,
          summary: action.summary,
          error: error.message,
          ip: client.ip,
        });
        return json(res, 400, { error: error.message });
      }
    }

    return json(res, 404, { error: 'Endpoint tidak ditemukan.' });
  }

  async function serveStatic(res, url) {
    let requested = url.pathname === '/' ? '/index.html' : decodeURIComponent(url.pathname);
    if (requested.includes('..') || requested.includes('\\')) return json(res, 400, { error: 'Path tidak valid.' });
    const publicRoot = path.resolve(__dirname, 'public');
    const filePath = path.resolve(publicRoot, `.${requested}`);
    if (!filePath.startsWith(`${publicRoot}${path.sep}`) && filePath !== publicRoot) {
      return json(res, 403, { error: 'Forbidden' });
    }
    try {
      const content = await fs.promises.readFile(filePath);
      res.writeHead(200, {
        'Content-Type': MIME[path.extname(filePath)] || 'application/octet-stream',
        'Content-Length': content.length,
        'Cache-Control': ['.html', '.css', '.js'].includes(path.extname(filePath)) ? 'no-cache' : 'public, max-age=3600',
        'X-Content-Type-Options': 'nosniff',
        'X-Frame-Options': 'DENY',
        'Referrer-Policy': 'no-referrer',
        'Content-Security-Policy': "default-src 'self'; img-src 'self' data:; style-src 'self'; script-src 'self'; connect-src 'self'; frame-ancestors 'none'; base-uri 'self'; form-action 'self'",
      });
      res.end(content);
    } catch {
      json(res, 404, { error: 'File tidak ditemukan.' });
    }
  }

  const server = http.createServer(async (req, res) => {
    const url = new URL(req.url || '/', `http://${req.headers.host || 'localhost'}`);
    try {
      if (req.method === 'POST' && !requestOriginAllowed(req)) {
        return json(res, 403, { error: 'Origin tidak diizinkan.' });
      }
      if (url.pathname === '/api/health' && req.method === 'GET') {
        return json(res, 200, { status: 'ok', version: config.version, uptimeSeconds: Math.floor(process.uptime()) });
      }
      if (url.pathname === '/api/login' && req.method === 'POST') {
        if (!security.rateLimit(req, 'login', 8, 60_000)) {
          return json(res, 429, { error: 'Terlalu banyak percobaan login.' });
        }
        const body = await readBody(req, 4096);
        const client = extractClientContext(req);
        if (!safeEqual(body.password || '', config.password)) {
          security.audit('auth.failed', { ip: client.ip, cfAccessUser: client.cfAccessUser });
          return json(res, 401, { error: 'Password salah.' });
        }
        const cookie = security.createSession({ ip: client.ip, cfAccessUser: client.cfAccessUser });
        security.audit('auth.login', { ip: client.ip, cfAccessUser: client.cfAccessUser });
        res.writeHead(200, {
          'Set-Cookie': `sac_session=${cookie}; ${security.cookieOptions(req)}`,
          'Content-Type': 'application/json',
          'Cache-Control': 'no-store',
        });
        return res.end(JSON.stringify({ ok: true }));
      }

      if (url.pathname.startsWith('/api/')) {
        const sessionId = security.getSession(req);
        if (!sessionId) return json(res, 401, { error: 'Silakan login terlebih dahulu.' });
        return await handleApi(req, res, url, sessionId);
      }
      return await serveStatic(res, url);
    } catch (error) {
      console.error('Request error:', error);
      if (!res.headersSent) json(res, 500, { error: error.message || 'Terjadi kesalahan server.' });
      else res.destroy();
    }
  });

  function closeAll() {
    projectManager.stopAllProjects();
    return new Promise(resolve => server.close(() => resolve()));
  }

  return { server, config, security, projectManager, aiService, closeAll };
}

const isMain = process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url);
if (isMain) {
  let app;
  try {
    app = createAppServer();
  } catch (error) {
    console.error(error.message);
    process.exit(1);
  }
  app.server.listen(app.config.port, app.config.host, () => {
    console.log(`Server AI Control v${app.config.version} berjalan di http://${app.config.host}:${app.config.port}`);
    console.log(`Workspace project: ${app.config.projectsDir}`);
    console.log(`AI: ${app.config.apiKey && app.config.aiModel ? 'configured' : 'not configured'}`);
  });
  const shutdown = () => { app.closeAll().then(() => process.exit(0)); };
  process.on('SIGTERM', shutdown);
  process.on('SIGINT', shutdown);
}
