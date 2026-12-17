import http from 'node:http';
import fs from 'node:fs';
import path from 'node:path';
import os from 'node:os';
import crypto from 'node:crypto';
import net from 'node:net';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { fileURLToPath } from 'node:url';

const execFileAsync = promisify(execFile);
const __dirname = path.dirname(fileURLToPath(import.meta.url));

function loadEnv(file) {
  if (!fs.existsSync(file)) return;
  for (const rawLine of fs.readFileSync(file, 'utf8').split(/\r?\n/)) {
    const line = rawLine.trim();
    if (!line || line.startsWith('#')) continue;
    const idx = line.indexOf('=');
    if (idx < 1) continue;
    const key = line.slice(0, idx).trim();
    let value = line.slice(idx + 1).trim();
    if ((value.startsWith('"') && value.endsWith('"')) || (value.startsWith("'") && value.endsWith("'"))) value = value.slice(1, -1);
    if (!(key in process.env)) process.env[key] = value;
  }
}
loadEnv(path.join(__dirname, '.env'));

const APP_DIR = __dirname;
const CONFIG = {
  host: process.env.HOST || '127.0.0.1',
  port: Number(process.env.PORT || 3030),
  password: process.env.DASHBOARD_PASSWORD || '',
  sessionSecret: process.env.SESSION_SECRET || '',
  apiKey: process.env.OPENAI_API_KEY || '',
  aiModel: process.env.AI_MODEL || '',
  aiUrl: process.env.AI_BASE_URL || 'https://api.openai.com/v1/responses',
  projectsDir: path.resolve(APP_DIR, process.env.PROJECTS_DIR || './workspace/projects'),
  auditFile: path.resolve(APP_DIR, process.env.AUDIT_FILE || './data/audit.jsonl'),
  backupDir: path.resolve(APP_DIR, process.env.BACKUP_DIR || './data/backups'),
  services: (process.env.MANAGED_SERVICES || 'ssh,docker,netdata')
    .split(',').map(s => s.trim()).filter(s => /^[a-zA-Z0-9_.@-]{1,80}$/.test(s)),
  dockerReadEnabled: process.env.DOCKER_READ_ENABLED !== 'false',
  adminHelper: '/usr/local/sbin/sac-admin',
  projectHelper: '/usr/local/sbin/sac-project-runner',
};

if (!CONFIG.password || CONFIG.password.includes('CHANGE_THIS')) {
  console.error('Set DASHBOARD_PASSWORD in .env before starting the dashboard.'); process.exit(1);
}
if (!CONFIG.sessionSecret || CONFIG.sessionSecret.includes('CHANGE_THIS') || CONFIG.sessionSecret.length < 32) {
  console.error('Set SESSION_SECRET in .env (at least 32 characters).'); process.exit(1);
}
if (!Number.isInteger(CONFIG.port) || CONFIG.port < 1 || CONFIG.port > 65535) {
  console.error('PORT must be a valid TCP port.'); process.exit(1);
}

for (const dir of [path.dirname(CONFIG.auditFile), CONFIG.projectsDir, CONFIG.backupDir]) {
  fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
}

const MIME = {
  '.html': 'text/html; charset=utf-8', '.css': 'text/css; charset=utf-8',
  '.js': 'text/javascript; charset=utf-8', '.svg': 'image/svg+xml',
  '.png': 'image/png', '.ico': 'image/x-icon', '.json': 'application/json; charset=utf-8',
};
const sessions = new Map();
const pendingActions = new Map();
const rateBuckets = new Map();
let previousCpu = null;
let lastCpuPercent = 0;

const READ_TOOLS = new Set([
  'get_server_overview', 'list_services', 'get_service_logs', 'list_projects',
  'list_docker_containers', 'list_project_files', 'read_project_file', 'list_project_runtimes',
]);
const WRITE_TOOLS = new Set([
  'create_project', 'write_project_files', 'install_project_dependencies', 'run_project',
  'stop_project', 'manage_service', 'manage_docker_container', 'create_backup',
]);

function json(res, status, data) {
  const body = JSON.stringify(data);
  res.writeHead(status, {
    'Content-Type': 'application/json; charset=utf-8', 'Content-Length': Buffer.byteLength(body),
    'Cache-Control': 'no-store', 'X-Content-Type-Options': 'nosniff', 'Referrer-Policy': 'no-referrer',
  });
  res.end(body);
}
function safeEqual(a, b) {
  const aa = Buffer.from(String(a)); const bb = Buffer.from(String(b));
  return aa.length === bb.length && crypto.timingSafeEqual(aa, bb);
}
function sign(value) { return crypto.createHmac('sha256', CONFIG.sessionSecret).update(value).digest('base64url'); }
function createSession() {
  const id = crypto.randomBytes(32).toString('base64url'); const expiresAt = Date.now() + 12 * 60 * 60 * 1000;
  sessions.set(id, expiresAt); return `${id}.${sign(`${id}.${expiresAt}`)}.${expiresAt}`;
}
function getSession(req) {
  const match = (req.headers.cookie || '').match(/(?:^|;\s*)sac_session=([^;]+)/);
  if (!match) return null;
  const parts = match[1].split('.'); if (parts.length !== 3) return null;
  const [id, signature, expiryText] = parts; const expiresAt = Number(expiryText);
  if (!Number.isFinite(expiresAt) || expiresAt < Date.now()) { sessions.delete(id); return null; }
  if (!safeEqual(signature, sign(`${id}.${expiresAt}`)) || sessions.get(id) !== expiresAt) return null;
  return id;
}
function cookieOptions(req) {
  const secure = req.headers['x-forwarded-proto'] === 'https';
  return `Path=/; HttpOnly; SameSite=Strict; Max-Age=43200${secure ? '; Secure' : ''}`;
}
function requestOriginAllowed(req) {
  const origin = req.headers.origin; if (!origin) return true;
  try {
    const parsed = new URL(origin); const host = req.headers.host;
    return parsed.host === host || (req.headers['x-forwarded-host'] && parsed.host === req.headers['x-forwarded-host']);
  } catch { return false; }
}
function rateLimit(req, key, max = 12, windowMs = 60_000) {
  const bucketKey = `${key}:${req.socket.remoteAddress || 'unknown'}`; const now = Date.now();
  const bucket = rateBuckets.get(bucketKey) || { count: 0, resetAt: now + windowMs };
  if (now > bucket.resetAt) { bucket.count = 0; bucket.resetAt = now + windowMs; }
  bucket.count += 1; rateBuckets.set(bucketKey, bucket); return bucket.count <= max;
}
async function readBody(req, maxBytes = 128 * 1024) {
  let size = 0; const chunks = [];
  for await (const chunk of req) { size += chunk.length; if (size > maxBytes) throw new Error('Request body terlalu besar.'); chunks.push(chunk); }
  if (!chunks.length) return {};
  try { return JSON.parse(Buffer.concat(chunks).toString('utf8')); } catch { throw new Error('JSON request tidak valid.'); }
}
function audit(event, details = {}) {
  const row = JSON.stringify({ at: new Date().toISOString(), event, ...details });
  try {
    fs.appendFileSync(CONFIG.auditFile, `${row}\n`, { mode: 0o600 });
    const stat = fs.statSync(CONFIG.auditFile);
    if (stat.size > 1_000_000) {
      const lines = fs.readFileSync(CONFIG.auditFile, 'utf8').trim().split('\n').slice(-500);
      fs.writeFileSync(CONFIG.auditFile, `${lines.join('\n')}\n`, { mode: 0o600 });
    }
  } catch (error) { console.error('Audit write failed:', error.message); }
}
function parseCpuLine(text) {
  const line = text.split('\n').find(v => v.startsWith('cpu ')); if (!line) return null;
  const values = line.trim().split(/\s+/).slice(1).map(Number);
  return { idle: (values[3] || 0) + (values[4] || 0), total: values.reduce((a, b) => a + b, 0) };
}
async function getMetrics() {
  const [stat, mem, uptimeText, loadText, diskResult, processText] = await Promise.all([
    fs.promises.readFile('/proc/stat', 'utf8'), fs.promises.readFile('/proc/meminfo', 'utf8'),
    fs.promises.readFile('/proc/uptime', 'utf8'), fs.promises.readFile('/proc/loadavg', 'utf8'),
    execFileAsync('df', ['-Pk', '/'], { timeout: 3000, maxBuffer: 32 * 1024 }),
    fs.promises.readdir('/proc').catch(() => []),
  ]);
  const currentCpu = parseCpuLine(stat);
  if (currentCpu && previousCpu) {
    const totalDelta = currentCpu.total - previousCpu.total; const idleDelta = currentCpu.idle - previousCpu.idle;
    if (totalDelta > 0) lastCpuPercent = Math.max(0, Math.min(100, (1 - idleDelta / totalDelta) * 100));
  }
  previousCpu = currentCpu;
  const memMap = Object.fromEntries(mem.split('\n').filter(Boolean).map(line => {
    const [key, value] = line.split(':'); return [key, Number((value || '').trim().split(/\s+/)[0]) || 0];
  }));
  const totalKb = memMap.MemTotal || 0; const availableKb = memMap.MemAvailable || 0; const usedKb = Math.max(0, totalKb - availableKb);
  const diskParts = (diskResult.stdout.trim().split('\n')[1] || '').trim().split(/\s+/);
  const diskTotalKb = Number(diskParts[1]) || 0; const diskUsedKb = Number(diskParts[2]) || 0; const diskAvailableKb = Number(diskParts[3]) || 0;
  const uptimeSeconds = Number(uptimeText.trim().split(/\s+/)[0]) || 0; const load = loadText.trim().split(/\s+/).slice(0, 3).map(Number);
  return {
    hostname: os.hostname(), platform: `${os.type()} ${os.release()}`, arch: os.arch(), cpuModel: os.cpus()[0]?.model || 'Unknown CPU',
    cpuCores: os.cpus().length, cpuPercent: Number(lastCpuPercent.toFixed(1)),
    memory: { total: totalKb * 1024, used: usedKb * 1024, available: availableKb * 1024, percent: totalKb ? Number((usedKb / totalKb * 100).toFixed(1)) : 0 },
    disk: { total: diskTotalKb * 1024, used: diskUsedKb * 1024, available: diskAvailableKb * 1024, percent: diskTotalKb ? Number((diskUsedKb / diskTotalKb * 100).toFixed(1)) : 0 },
    uptimeSeconds, load, processCount: processText.filter(name => /^\d+$/.test(name)).length, collectedAt: new Date().toISOString(),
  };
}
async function getServices() {
  return Promise.all(CONFIG.services.map(async service => {
    try {
      const { stdout } = await execFileAsync('systemctl', ['is-active', service], { timeout: 2500, maxBuffer: 4096 });
      return { name: service, status: stdout.trim() || 'unknown' };
    } catch (error) { return { name: service, status: (error.stdout || '').trim() || 'unknown' }; }
  }));
}
async function getServiceLogs(service) {
  if (!CONFIG.services.includes(service)) throw new Error('Service tidak masuk allowlist.');
  const stdout = await helper(CONFIG.adminHelper, ['service-logs', service], { timeout: 7000 });
  return stdout.replace(/(api[_-]?key|access[_-]?token|refresh[_-]?token|password|passwd|secret)\s*[:=]\s*[^\s,;]+/gi, '$1=[REDACTED]')
    .replace(/\bsk-[A-Za-z0-9_-]{16,}\b/g, '[REDACTED_API_KEY]').replace(/\bBearer\s+[A-Za-z0-9._~-]{16,}\b/gi, 'Bearer [REDACTED]').slice(-20_000);
}
async function helper(helperPath, args, options = {}) {
  if (!fs.existsSync(helperPath)) throw new Error('Helper keamanan belum terpasang. Jalankan scripts/upgrade.sh terlebih dahulu.');
  const { stdout } = await execFileAsync('/usr/bin/sudo', ['-n', helperPath, ...args.map(String)], { timeout: options.timeout || 20_000, maxBuffer: 128 * 1024 });
  return stdout.trim();
}
async function listDocker() {
  if (!CONFIG.dockerReadEnabled) return { enabled: false, containers: [], allowed: [], message: 'Monitoring Docker dinonaktifkan di .env.' };
  try {
    const [raw, allowedRaw] = await Promise.all([
      helper(CONFIG.adminHelper, ['docker-list']), helper(CONFIG.adminHelper, ['docker-allowed']),
    ]);
    const containers = raw.split('\n').filter(Boolean).map(line => { try { return JSON.parse(line); } catch { return null; } }).filter(Boolean);
    const allowed = allowedRaw.split('\n').map(v => v.trim()).filter(Boolean);
    return { enabled: true, containers, allowed };
  } catch (error) { return { enabled: true, error: error.message, containers: [], allowed: [] }; }
}
function slugify(value) {
  const slug = String(value || '').toLowerCase().trim().replace(/[^a-z0-9-]+/g, '-').replace(/^-+|-+$/g, '');
  if (!/^[a-z0-9][a-z0-9-]{1,39}$/.test(slug)) throw new Error('Nama project harus 2–40 karakter: huruf kecil, angka, dan tanda minus.');
  return slug;
}
function projectPath(slugInput) {
  const slug = slugify(slugInput); const target = path.resolve(CONFIG.projectsDir, slug);
  if (!target.startsWith(`${CONFIG.projectsDir}${path.sep}`)) throw new Error('Path project tidak valid.');
  return { slug, target };
}
function ensureNoSymlinkPath(root, target) {
  const relative = path.relative(root, target);
  if (relative.startsWith('..') || path.isAbsolute(relative)) throw new Error('Path di luar workspace ditolak.');
  let current = root;
  for (const part of relative.split(path.sep).slice(0, -1)) { current = path.join(current, part); if (fs.existsSync(current) && fs.lstatSync(current).isSymbolicLink()) throw new Error('Symlink dalam workspace tidak diizinkan.'); }
  if (fs.existsSync(target) && fs.lstatSync(target).isSymbolicLink()) throw new Error('Target symlink tidak diizinkan.');
}
async function listProjects() {
  const entries = await fs.promises.readdir(CONFIG.projectsDir, { withFileTypes: true }); const projects = [];
  for (const entry of entries) {
    if (!entry.isDirectory() || entry.name.startsWith('.')) continue;
    const dir = path.join(CONFIG.projectsDir, entry.name); const packageFile = path.join(dir, 'package.json'); let packageName = entry.name;
    if (fs.existsSync(packageFile)) { try { packageName = JSON.parse(await fs.promises.readFile(packageFile, 'utf8')).name || entry.name; } catch {} }
    projects.push({ slug: entry.name, name: packageName, path: dir });
  }
  return projects;
}
const PROJECT_TEMPLATES = {
  'node-api': {
    description: 'Node.js HTTP API ringan tanpa dependency eksternal.',
    files: [
      { path: 'package.json', content: name => JSON.stringify({ name, version: '1.0.0', private: true, type: 'module', scripts: { start: 'node server.js' }, engines: { node: '>=22' } }, null, 2) + '\n' },
      { path: 'server.js', content: () => `import http from 'node:http';\n\nconst port = Number(process.env.PORT || 3101);\nconst server = http.createServer((req, res) => {\n  res.setHeader('content-type', 'application/json; charset=utf-8');\n  if (req.url === '/health') return res.end(JSON.stringify({ status: 'ok' }));\n  res.end(JSON.stringify({ message: 'API is running' }));\n});\nserver.listen(port, '127.0.0.1', () => console.log('Listening on 127.0.0.1:' + port));\n` },
      { path: '.env.example', content: () => 'PORT=3101\n' },
      { path: '.gitignore', content: () => 'node_modules/\n.env\nlogs/\n' },
      { path: 'README.md', content: name => `# ${name}\n\nNode.js HTTP API starter.\n\nDashboard runner binds to 127.0.0.1 and applies per-project resource limits.\n\nHealth endpoint: GET /health\n` },
    ],
  },
  'express-api': {
    description: 'Express.js API starter. Install dependency sebelum menjalankan project.',
    files: [
      { path: 'package.json', content: name => JSON.stringify({ name, version: '1.0.0', private: true, type: 'module', scripts: { start: 'node server.js' }, dependencies: { express: '^5.1.0' }, engines: { node: '>=22' } }, null, 2) + '\n' },
      { path: 'server.js', content: () => `import express from 'express';\nconst app = express();\nconst port = Number(process.env.PORT || 3101);\napp.use(express.json({ limit: '1mb' }));\napp.get('/health', (_req, res) => res.json({ status: 'ok' }));\napp.get('/api', (_req, res) => res.json({ message: 'Express API is running' }));\napp.listen(port, '127.0.0.1', () => console.log('Listening on 127.0.0.1:' + port));\n` },
      { path: '.env.example', content: () => 'PORT=3101\n' },
      { path: '.gitignore', content: () => 'node_modules/\n.env\nlogs/\n' },
      { path: 'README.md', content: name => `# ${name}\n\nExpress.js API starter.\n\n1. Approve dependency installation in Server AI Control.\n2. Start the project from the Projects page.\n3. The dashboard runner binds to 127.0.0.1 with CPU/memory limits.\n` },
    ],
  },
  'static-web': {
    description: 'Website statis dengan server Node.js bawaan, tanpa dependency eksternal.',
    files: [
      { path: 'package.json', content: name => JSON.stringify({ name, version: '1.0.0', private: true, type: 'module', scripts: { start: 'node server.js' }, engines: { node: '>=22' } }, null, 2) + '\n' },
      { path: 'server.js', content: () => `import http from 'node:http';\nimport fs from 'node:fs';\nimport path from 'node:path';\nconst root = process.cwd();\nconst types = { '.html':'text/html; charset=utf-8', '.css':'text/css; charset=utf-8', '.js':'text/javascript; charset=utf-8', '.svg':'image/svg+xml', '.png':'image/png' };\nconst server = http.createServer((req,res) => { const pathname = new URL(req.url, 'http://127.0.0.1').pathname; const requested = pathname === '/' ? 'index.html' : pathname.replace(/^\\/+/, ''); const target = path.resolve(root, requested); if (!target.startsWith(root + path.sep) && target !== root) { res.writeHead(403); return res.end('Forbidden'); } fs.readFile(target, (err,data) => { if (err) { res.writeHead(404); return res.end('Not found'); } res.writeHead(200, { 'Content-Type': types[path.extname(target)] || 'application/octet-stream', 'X-Content-Type-Options':'nosniff' }); res.end(data); }); });\nconst port = Number(process.env.PORT || 3101);\nserver.listen(port, '127.0.0.1', () => console.log('Listening on 127.0.0.1:' + port));\n` },
      { path: 'index.html', content: name => `<!doctype html>\n<html lang="id"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><title>${name}</title><link rel="stylesheet" href="style.css"></head><body><main><h1>${name}</h1><p>Project website berhasil dibuat.</p></main></body></html>\n` },
      { path: 'style.css', content: () => 'body{font-family:system-ui,sans-serif;margin:0;padding:3rem;background:#f5f8ff;color:#172554}main{max-width:48rem;margin:auto}\n' },
      { path: '.gitignore', content: () => '.env\n.DS_Store\n' },
    ],
  },
};
async function prepareProjectGroup(slug) {
  await helper(CONFIG.projectHelper, ['prepare', slug]);
}
async function createProject(args) {
  const { slug, target } = projectPath(args.name); const templateName = args.template || 'node-api'; const template = PROJECT_TEMPLATES[templateName];
  if (!template) throw new Error('Template tidak dikenal. Pilih node-api, express-api, atau static-web.');
  if (fs.existsSync(target)) throw new Error('Folder project sudah ada.');
  await fs.promises.mkdir(target, { recursive: false, mode: 0o2770 });
  try {
    for (const file of template.files) await fs.promises.writeFile(path.join(target, file.path), file.content(slug), { mode: 0o660, flag: 'wx' });
    if (Array.isArray(args.files) && args.files.length) {
      await writeProjectFiles({ project: slug, files: args.files });
    } else {
      await prepareProjectGroup(slug);
    }
  } catch (error) { await fs.promises.rm(target, { recursive: true, force: true }); throw error; }
  return { ok: true, slug, path: target, template: templateName, description: template.description, files: template.files.map(f => f.path).concat((args.files || []).map(f => String(f.path))) };
}
const ALLOWED_EXTENSIONS = new Set(['.js', '.mjs', '.cjs', '.json', '.md', '.html', '.css', '.ts', '.tsx', '.jsx', '.sql', '.yml', '.yaml', '.txt', '.py', '.gitignore', '.toml', '.xml', '.sh']);
const ALLOWED_BASENAMES = new Set(['Dockerfile', 'Makefile', '.gitignore', '.env.example', 'compose.yaml', 'docker-compose.yml']);
function assertSafeProjectFile(relative) {
  if (typeof relative !== 'string' || !relative.trim()) throw new Error('Path file tidak valid.');
  const normalized = relative.replaceAll('\\', '/');
  if (normalized.startsWith('/') || normalized.split('/').some(p => !p || p === '.' || p === '..')) throw new Error('Path file tidak aman.');
  const pieces = normalized.split('/'); const base = pieces.at(-1); const ext = path.extname(base);
  if (pieces.some(p => p === 'node_modules' || p === '.git') || base === '.env' || base.startsWith('.env.') && base !== '.env.example' || base.endsWith('.pem') || base.endsWith('.key')) throw new Error('File rahasia atau direktori dependency tidak boleh diakses AI.');
  if (!ALLOWED_EXTENSIONS.has(ext) && !ALLOWED_BASENAMES.has(base)) throw new Error(`Tipe file tidak diizinkan: ${base}`);
  return normalized;
}
async function writeProjectFiles(args) {
  const { slug, target } = projectPath(args.project);
  if (!fs.existsSync(target) || !fs.statSync(target).isDirectory()) throw new Error('Project tidak ditemukan.');
  if (!Array.isArray(args.files) || args.files.length < 1 || args.files.length > 8) throw new Error('Maksimal 8 file per aksi.');
  let totalBytes = 0; const written = [];
  for (const file of args.files) {
    if (!file || typeof file.content !== 'string') throw new Error('Format file harus berisi path dan content.');
    const relative = assertSafeProjectFile(file.path); const bytes = Buffer.byteLength(file.content, 'utf8');
    totalBytes += bytes; if (bytes > 24 * 1024 || totalBytes > 120 * 1024) throw new Error('Batas penulisan file terlampaui (24 KiB/file, 120 KiB/aksi).');
    const destination = path.resolve(target, relative); ensureNoSymlinkPath(target, destination);
    await fs.promises.mkdir(path.dirname(destination), { recursive: true, mode: 0o2770 });
    await fs.promises.writeFile(destination, file.content, { mode: 0o660 }); written.push(relative);
  }
  await prepareProjectGroup(slug);
  return { ok: true, project: slug, filesWritten: written, bytesWritten: totalBytes };
}
async function installDependencies(args) {
  const { slug, target } = projectPath(args.project); const metrics = await getMetrics();
  if (metrics.disk.available < 2 * 1024 ** 3) throw new Error('Instalasi ditolak: ruang kosong disk root kurang dari 2 GiB.');
  const packageFile = path.join(target, 'package.json'); if (!fs.existsSync(packageFile)) throw new Error('package.json tidak ditemukan.');
  await prepareProjectGroup(slug);
  const output = await helper(CONFIG.projectHelper, ['install', slug], { timeout: 135_000 });
  return { ok: true, project: slug, output: output.slice(-4500), isolation: 'sac-runner, MemoryMax=512M, CPUQuota=35%, lifecycle scripts disabled' };
}

async function listProjectFiles(slugInput) {
  const { slug, target } = projectPath(slugInput); if (!fs.existsSync(target)) throw new Error('Project tidak ditemukan.');
  const files = []; const stack = [{ dir: target, rel: '', depth: 0 }];
  while (stack.length && files.length < 300) {
    const current = stack.pop(); if (current.depth > 5) continue;
    const entries = await fs.promises.readdir(current.dir, { withFileTypes: true });
    for (const entry of entries) {
      if (entry.isSymbolicLink() || ['node_modules', '.npm-cache', '.git', '.aws', '.ssh'].includes(entry.name) || entry.name === '.env' || entry.name.startsWith('.env.')) continue;
      const rel = current.rel ? `${current.rel}/${entry.name}` : entry.name;
      if (entry.isDirectory()) stack.push({ dir: path.join(current.dir, entry.name), rel, depth: current.depth + 1 });
      else if (entry.isFile()) {
        try { const st = await fs.promises.stat(path.join(current.dir, entry.name)); files.push({ path: rel, size: st.size, modifiedAt: st.mtime.toISOString() }); } catch {}
      }
    }
  }
  return { project: slug, files: files.sort((a, b) => a.path.localeCompare(b.path)) };
}
async function readProjectFile(slugInput, fileInput) {
  const { slug, target } = projectPath(slugInput); const relative = assertSafeProjectFile(fileInput); const file = path.resolve(target, relative);
  ensureNoSymlinkPath(target, file); const st = await fs.promises.stat(file);
  if (!st.isFile() || st.size > 128 * 1024) throw new Error('File tidak dapat dibaca atau melebihi batas 128 KiB.');
  return { project: slug, path: relative, content: await fs.promises.readFile(file, 'utf8') };
}
function runtimeUnit(slug) { return `sac-project-${slug}.service`; }
function portAvailable(port) {
  return new Promise(resolve => { const server = net.createServer(); server.once('error', () => resolve(false)); server.listen(port, '127.0.0.1', () => server.close(() => resolve(true))); });
}
async function getProjectRuntimes() {
  const projects = await listProjects(); const runtimes = [];
  for (const p of projects) {
    let status = 'inactive'; let port = null;
    try { const raw = await fs.promises.readFile(path.join(APP_DIR, 'data', 'runtimes.json'), 'utf8'); port = JSON.parse(raw)[p.slug]?.port || null; } catch {}
    try { const { stdout } = await execFileAsync('systemctl', ['is-active', runtimeUnit(p.slug)], { timeout: 2000 }); status = stdout.trim(); }
    catch (error) { status = (error.stdout || '').trim() || 'inactive'; }
    runtimes.push({ slug: p.slug, status, port });
  }
  return runtimes;
}
async function saveRuntime(slug, details) {
  const file = path.join(APP_DIR, 'data', 'runtimes.json'); let state = {};
  try { state = JSON.parse(await fs.promises.readFile(file, 'utf8')); } catch {}
  if (details) state[slug] = details; else delete state[slug];
  await fs.promises.writeFile(file, JSON.stringify(state, null, 2), { mode: 0o600 });
}
async function runProject(args) {
  const { slug, target } = projectPath(args.project); const port = Number(args.port);
  if (!Number.isInteger(port) || port < 3100 || port > 3999) throw new Error('Port project harus antara 3100 dan 3999.');
  if (!fs.existsSync(path.join(target, 'package.json'))) throw new Error('package.json tidak ditemukan.');
  if (!await portAvailable(port)) throw new Error(`Port ${port} sedang digunakan.`);
  const metrics = await getMetrics(); if (metrics.disk.available < 1 * 1024 ** 3) throw new Error('Ruang disk tersisa kurang dari 1 GiB. Jalankan cleanup/backup sebelum start.');
  const out = await helper(CONFIG.projectHelper, ['start', slug, String(port)], { timeout: 30_000 });
  await saveRuntime(slug, { port, startedAt: new Date().toISOString() });
  return { ok: true, project: slug, port, service: runtimeUnit(slug), output: out };
}
async function stopProject(args) {
  const { slug } = projectPath(args.project); const out = await helper(CONFIG.projectHelper, ['stop', slug]);
  await saveRuntime(slug, null); return { ok: true, project: slug, service: runtimeUnit(slug), output: out };
}
async function manageService(args) {
  const action = String(args.action || ''); const service = String(args.service || '');
  if (!['start', 'stop', 'restart'].includes(action)) throw new Error('Operasi service tidak valid.');
  if (!CONFIG.services.includes(service)) throw new Error('Service tidak ada dalam MANAGED_SERVICES.');
  const output = await helper(CONFIG.adminHelper, ['service-action', action, service]);
  return { ok: true, action, service, output };
}
async function manageDocker(args) {
  const action = String(args.action || ''); const container = String(args.container || '');
  if (!['start', 'stop', 'restart'].includes(action)) throw new Error('Operasi Docker tidak valid.');
  if (!/^[a-zA-Z0-9][a-zA-Z0-9_.-]{0,63}$/.test(container)) throw new Error('Nama container tidak valid.');
  const output = await helper(CONFIG.adminHelper, ['docker-action', action, container]);
  return { ok: true, action, container, output };
}
async function estimateDirectoryBytes(root) {
  let total = 0; const stack = [root];
  while (stack.length) {
    const current = stack.pop(); let entries;
    try { entries = await fs.promises.readdir(current, { withFileTypes: true }); } catch { continue; }
    for (const entry of entries) {
      if (entry.isSymbolicLink() || ['node_modules', '.npm-cache', '.git', '.aws', '.ssh'].includes(entry.name) || entry.name === '.env' || entry.name.startsWith('.env.')) continue;
      const p = path.join(current, entry.name);
      if (entry.isDirectory()) stack.push(p);
      else if (entry.isFile()) { try { total += (await fs.promises.stat(p)).size; } catch {} }
      if (total > 700 * 1024 ** 2) return total;
    }
  }
  return total;
}
async function createBackup() {
  const metrics = await getMetrics(); if (metrics.disk.available < 2 * 1024 ** 3) throw new Error('Backup ditolak: ruang disk tersisa kurang dari 2 GiB.');
  const estimate = await estimateDirectoryBytes(CONFIG.projectsDir); if (estimate > 700 * 1024 ** 2) throw new Error('Backup ditolak: ukuran source project melebihi batas 700 MiB.');
  const stamp = new Date().toISOString().replace(/[:.]/g, '-'); const name = `projects-${stamp}.tar.gz`; const target = path.join(CONFIG.backupDir, name);
  await execFileAsync('tar', ['-czf', target, '--exclude=node_modules', '--exclude=.git', '--exclude=.env', '--exclude=.env.*', '--exclude=.npmrc', '--exclude=*/.npmrc', '--exclude=.aws', '--exclude=*/.aws', '--exclude=.ssh', '--exclude=*/.ssh', '--exclude=id_rsa', '--exclude=id_ed25519', '--exclude=*.pem', '--exclude=*.key', '--exclude=*.log', '-C', CONFIG.projectsDir, '.'], { timeout: 120_000, maxBuffer: 16 * 1024 });
  const stat = await fs.promises.stat(target); const files = (await fs.promises.readdir(CONFIG.backupDir)).filter(n => /^projects-.*\.tar\.gz$/.test(n)).sort().reverse();
  for (const old of files.slice(5)) await fs.promises.unlink(path.join(CONFIG.backupDir, old)).catch(() => {});
  audit('backup.created', { name, bytes: stat.size }); return { ok: true, name, size: stat.size, createdAt: stat.mtime.toISOString() };
}
async function listBackups() {
  const entries = await fs.promises.readdir(CONFIG.backupDir, { withFileTypes: true }); const backups = [];
  for (const entry of entries) if (entry.isFile() && /^projects-.*\.tar\.gz$/.test(entry.name)) {
    const stat = await fs.promises.stat(path.join(CONFIG.backupDir, entry.name)); backups.push({ name: entry.name, size: stat.size, createdAt: stat.mtime.toISOString() });
  }
  return backups.sort((a, b) => b.createdAt.localeCompare(a.createdAt));
}
async function readAudit(limit = 100) {
  if (!fs.existsSync(CONFIG.auditFile)) return [];
  const lines = (await fs.promises.readFile(CONFIG.auditFile, 'utf8')).trim().split('\n').filter(Boolean).slice(-limit);
  return lines.reverse().map(line => { try { return JSON.parse(line); } catch { return null; } }).filter(Boolean);
}
async function executeReadTool(name, args) {
  switch (name) {
    case 'get_server_overview': return await getMetrics();
    case 'list_services': { const services = await getServices(); let allowed = []; try { allowed = (await helper(CONFIG.adminHelper, ['service-allowed'])).split('\n').filter(Boolean); } catch {} return services.map(s => ({ ...s, controllable: allowed.includes(s.name) })); }
    case 'get_service_logs': return await getServiceLogs(String(args.service || ''));
    case 'list_projects': return await listProjects();
    case 'list_docker_containers': return await listDocker();
    case 'list_project_files': return await listProjectFiles(args.project);
    case 'read_project_file': return await readProjectFile(args.project, args.path);
    case 'list_project_runtimes': return await getProjectRuntimes();
    default: throw new Error('Read tool tidak dikenal.');
  }
}
function toolDefinitions() {
  const empty = { type: 'object', properties: {}, additionalProperties: false };
  return [
    { type: 'function', name: 'get_server_overview', description: 'Baca CPU, RAM, disk, uptime, load average, dan jumlah proses server.', parameters: empty },
    { type: 'function', name: 'list_services', description: 'Lihat status service systemd yang masuk allowlist.', parameters: empty },
    { type: 'function', name: 'get_service_logs', description: 'Baca maksimal 60 baris log journal untuk service yang diizinkan.', parameters: { type: 'object', properties: { service: { type: 'string', enum: CONFIG.services } }, required: ['service'], additionalProperties: false } },
    { type: 'function', name: 'list_projects', description: 'Daftar project di workspace Server AI.', parameters: empty },
    { type: 'function', name: 'list_project_files', description: 'Daftar source file project. Rahasia, node_modules, dan .git dikecualikan.', parameters: { type: 'object', properties: { project: { type: 'string' } }, required: ['project'], additionalProperties: false } },
    { type: 'function', name: 'read_project_file', description: 'Baca satu source file maksimal 128 KiB. Tidak dapat membaca .env atau credential.', parameters: { type: 'object', properties: { project: { type: 'string' }, path: { type: 'string' } }, required: ['project', 'path'], additionalProperties: false } },
    { type: 'function', name: 'list_project_runtimes', description: 'Lihat status service runtime project yang dibuat oleh dashboard.', parameters: empty },
    { type: 'function', name: 'list_docker_containers', description: 'Lihat container Docker. Tindakan perubahan container dibatasi allowlist root.', parameters: empty },
    { type: 'function', name: 'create_project', description: 'Membuat project baru dari template dan, bila memungkinkan, tulis source awal sekaligus. Perlu persetujuan.', parameters: { type: 'object', properties: { name: { type: 'string' }, template: { type: 'string', enum: Object.keys(PROJECT_TEMPLATES) }, files: { type: 'array', maxItems: 8, items: { type: 'object', properties: { path: { type: 'string' }, content: { type: 'string' } }, required: ['path', 'content'], additionalProperties: false } } }, required: ['name', 'template'], additionalProperties: false } },
    { type: 'function', name: 'write_project_files', description: 'Menulis maksimal 8 source file ke workspace project. File rahasia dilarang. Perlu persetujuan.', parameters: { type: 'object', properties: { project: { type: 'string' }, files: { type: 'array', items: { type: 'object', properties: { path: { type: 'string' }, content: { type: 'string' } }, required: ['path', 'content'], additionalProperties: false } } }, required: ['project', 'files'], additionalProperties: false } },
    { type: 'function', name: 'install_project_dependencies', description: 'Install dependencies dari package.json dengan npm lifecycle scripts dinonaktifkan. Maks 120 detik dan minimal 2 GiB ruang disk. Perlu persetujuan.', parameters: { type: 'object', properties: { project: { type: 'string' } }, required: ['project'], additionalProperties: false } },
    { type: 'function', name: 'run_project', description: 'Jalankan project Node.js sebagai user Linux terpisah dengan batas RAM 256 MiB dan CPU 25%. Port 3100-3999. Perlu persetujuan.', parameters: { type: 'object', properties: { project: { type: 'string' }, port: { type: 'integer', minimum: 3100, maximum: 3999 } }, required: ['project', 'port'], additionalProperties: false } },
    { type: 'function', name: 'stop_project', description: 'Hentikan runtime project yang dikelola dashboard. Perlu persetujuan.', parameters: { type: 'object', properties: { project: { type: 'string' } }, required: ['project'], additionalProperties: false } },
    { type: 'function', name: 'manage_service', description: 'Start, stop, atau restart hanya service dalam allowlist root (ssh, cloudflared, tailscaled, docker dilindungi). Perlu persetujuan.', parameters: { type: 'object', properties: { action: { type: 'string', enum: ['start', 'stop', 'restart'] }, service: { type: 'string', enum: CONFIG.services } }, required: ['action', 'service'], additionalProperties: false } },
    { type: 'function', name: 'manage_docker_container', description: 'Start, stop, atau restart container hanya jika nama container ditambahkan ke allowlist root. Perlu persetujuan.', parameters: { type: 'object', properties: { action: { type: 'string', enum: ['start', 'stop', 'restart'] }, container: { type: 'string' } }, required: ['action', 'container'], additionalProperties: false } },
    { type: 'function', name: 'create_backup', description: 'Buat backup source project (tanpa node_modules, .git, .env, private key, dan log). Retensi 5 backup. Perlu persetujuan.', parameters: empty },
  ];
}
const AI_INSTRUCTIONS = `Kamu adalah Server AI Control, operator untuk server Linux yang dikelola pengguna. Jawab selalu dalam bahasa Indonesia. Gunakan data aktual dari tool monitoring untuk memahami kapasitas host; jangan mengasumsikan CPU, RAM, disk, atau layanan tertentu. Prioritaskan solusi ringan dan sesuaikan dengan resource yang benar-benar terdeteksi.\n\nKEAMANAN DAN KEJUJURAN:\n- Selalu periksa data aktual menggunakan tool read-only sebelum diagnosis. Jangan mengarang status.\n- Jangan pernah meminta, membaca, atau menampilkan API key, password, token, private key, file .env, atau credential.\n- Tidak ada shell bebas, command arbitrary, akses root langsung, apt install, firewall, jaringan, atau perubahan OS. Jangan menyarankan bypass helper.\n- Untuk tindakan yang mengubah server/project, gunakan tool yang tersedia. Aksi akan menunggu persetujuan pengguna di dashboard. Jangan mengklaim berhasil sebelum tool selesai.\n- Jangan pernah menggabungkan beberapa tindakan destruktif. Satu aksi tulis per giliran dan jelaskan dampaknya.\n- Buat project melalui create_project dan sertakan files jika bisa agar starter + source awal menjadi satu approval; semua file ditinjau pengguna. Jika perlu, lanjutkan dengan write_project_files.\n- Express project memerlukan install_project_dependencies sebelum dijalankan. npm lifecycle scripts dinonaktifkan saat instalasi.\n- run_project hanya menjalankan script start di sandbox Linux user terpisah, dibatasi 256 MiB RAM dan 25% CPU, di port 3100-3999. Jangan menjanjikan public deployment; runtime hanya localhost.\n- manage_service hanya dapat mengubah service non-kritis yang root allowlist; jangan pernah meminta restart/stop SSH, remote-access services, container runtime, network, atau service dashboard.\n- manage_docker_container hanya container yang root allowlist. Jangan mengubah volume/image/network atau menjalankan docker exec.\n- Backup hanya menyertakan source project; .env, dependency, private key, dan log dikecualikan.\n- Perhatikan batas ruang disk. Tolak instalasi jika kurang dari 2 GiB. Hindari model lokal, stack berat, dan deployment banyak container.\n- Jangan menyuruh pengguna paste API key ke chat.\n- Jika permintaan tidak didukung tool, jelaskan batasannya dengan jujur.`;
function extractOutputText(response) {
  if (typeof response.output_text === 'string' && response.output_text.trim()) return response.output_text.trim();
  const parts = [];
  for (const item of response.output || []) if (item.type === 'message') for (const content of item.content || []) if (content.type === 'output_text' && content.text) parts.push(content.text);
  return parts.join('\n').trim();
}
function actionSummary(name, args) {
  if (name === 'create_project') return `Buat project “${args.name}” dengan template ${args.template}${Array.isArray(args.files) && args.files.length ? ` dan tulis ${args.files.length} file source awal` : ''}.`;
  if (name === 'write_project_files') return `Tulis/perbarui ${Array.isArray(args.files) ? args.files.length : 0} file pada project “${args.project}”.`;
  if (name === 'install_project_dependencies') return `Jalankan npm install (lifecycle scripts dimatikan) pada project “${args.project}”.`;
  if (name === 'run_project') return `Jalankan project “${args.project}” pada localhost port ${args.port} dengan batas resource.`;
  if (name === 'stop_project') return `Hentikan runtime project “${args.project}”.`;
  if (name === 'manage_service') return `${args.action} service “${args.service}” melalui root helper allowlist.`;
  if (name === 'manage_docker_container') return `${args.action} container Docker “${args.container}” jika masuk allowlist root.`;
  if (name === 'create_backup') return 'Buat backup source project (tanpa file rahasia dan dependency).';
  return `Jalankan aksi ${name}.`;
}
async function callAi(messages, sessionId) {
  if (!CONFIG.apiKey || !CONFIG.aiModel) throw new Error('AI belum dikonfigurasi. Isi OPENAI_API_KEY dan AI_MODEL di /opt/server-ai-control/.env.');
  const pending = []; let input = messages.slice(-12).map(m => ({ role: m.role === 'assistant' ? 'assistant' : 'user', content: String(m.content || '').slice(0, 8000) }));
  let responseText = '';
  for (let round = 0; round < 5; round++) {
    const response = await fetch(CONFIG.aiUrl, {
      method: 'POST', headers: { Authorization: `Bearer ${CONFIG.apiKey}`, 'Content-Type': 'application/json' },
      body: JSON.stringify({ model: CONFIG.aiModel, instructions: AI_INSTRUCTIONS, input, tools: toolDefinitions(), parallel_tool_calls: false, store: true, max_output_tokens: 3000 }),
      signal: AbortSignal.timeout(55_000),
    });
    const payload = await response.json().catch(() => ({}));
    if (!response.ok) throw new Error(payload.error?.message || `AI API gagal (${response.status}).`);
    responseText = extractOutputText(payload);
    const calls = (payload.output || []).filter(item => item.type === 'function_call');
    if (!calls.length) break;
    const outputs = [];
    for (const call of calls) {
      let args; try { args = JSON.parse(call.arguments || '{}'); } catch { throw new Error('AI menghasilkan argumen tool yang tidak valid.'); }
      if (WRITE_TOOLS.has(call.name)) {
        const id = crypto.randomBytes(12).toString('hex');
        const action = { id, sessionId, tool: call.name, args, summary: actionSummary(call.name, args), createdAt: Date.now() };
        pendingActions.set(id, action);
        pending.push({ id, summary: action.summary, tool: call.name, argsPreview: ['write_project_files', 'create_project'].includes(call.name) ? (args.files || []).slice(0, 8).map(f => ({ path: String(f.path || '').slice(0, 180), content: String(f.content || '') })) : undefined });
        audit('action.pending', { sessionId, tool: call.name, summary: action.summary });
      } else if (READ_TOOLS.has(call.name)) {
        try { const result = await executeReadTool(call.name, args); outputs.push({ type: 'function_call_output', call_id: call.call_id, output: JSON.stringify(result).slice(0, 24_000) }); }
        catch (error) { outputs.push({ type: 'function_call_output', call_id: call.call_id, output: JSON.stringify({ error: error.message }) }); }
      } else outputs.push({ type: 'function_call_output', call_id: call.call_id, output: JSON.stringify({ error: 'Tool tidak diizinkan.' }) });
    }
    if (pending.length) break;
    if (!outputs.length) break;
    const functionItems = (payload.output || []).filter(item => item.type === 'function_call');
    input = [...input, ...functionItems, ...outputs];
  }
  return { text: responseText || (pending.length ? 'Saya menyiapkan tindakan. Periksa detailnya, lalu setujui atau tolak.' : 'Pemeriksaan selesai.'), pending };
}
async function executeApprovedAction(action) {
  switch (action.tool) {
    case 'create_project': return await createProject(action.args);
    case 'write_project_files': return await writeProjectFiles(action.args);
    case 'install_project_dependencies': return await installDependencies(action.args);
    case 'run_project': return await runProject(action.args);
    case 'stop_project': return await stopProject(action.args);
    case 'manage_service': return await manageService(action.args);
    case 'manage_docker_container': return await manageDocker(action.args);
    case 'create_backup': return await createBackup();
    default: throw new Error('Aksi tidak diizinkan.');
  }
}
async function aiConnectionTest() {
  if (!CONFIG.apiKey || !CONFIG.aiModel) throw new Error('OPENAI_API_KEY atau AI_MODEL belum diisi.');
  const response = await fetch(CONFIG.aiUrl, {
    method: 'POST', headers: { Authorization: `Bearer ${CONFIG.apiKey}`, 'Content-Type': 'application/json' },
    body: JSON.stringify({ model: CONFIG.aiModel, input: 'Balas hanya dengan kata OK.', max_output_tokens: 20, store: false }), signal: AbortSignal.timeout(30_000),
  });
  const data = await response.json().catch(() => ({}));
  if (!response.ok) throw new Error(data.error?.message || `AI API gagal (${response.status}).`);
  return { ok: true, model: CONFIG.aiModel, response: extractOutputText(data) };
}
async function handleApi(req, res, url, sessionId) {
  if (url.pathname === '/api/session' && req.method === 'GET') return json(res, 200, { authenticated: true, aiConfigured: Boolean(CONFIG.apiKey && CONFIG.aiModel), model: CONFIG.aiModel || null, runnerReady: fs.existsSync(CONFIG.projectHelper), dockerReady: fs.existsSync(CONFIG.adminHelper), version: '0.2.0' });
  if (url.pathname === '/api/logout' && req.method === 'POST') {
    sessions.delete(sessionId); res.writeHead(200, { 'Set-Cookie': 'sac_session=; Path=/; HttpOnly; SameSite=Strict; Max-Age=0', 'Content-Type': 'application/json', 'Cache-Control': 'no-store' }); return res.end(JSON.stringify({ ok: true }));
  }
  if (url.pathname === '/api/metrics' && req.method === 'GET') return json(res, 200, await getMetrics());
  if (url.pathname === '/api/services' && req.method === 'GET') { const services = await getServices(); let controllable = []; try { controllable = (await helper(CONFIG.adminHelper, ['service-allowed'])).split('\n').filter(Boolean); } catch {} return json(res, 200, { services: services.map(s => ({ ...s, controllable: controllable.includes(s.name) })), controllable }); }
  if (url.pathname === '/api/projects' && req.method === 'GET') return json(res, 200, { projects: await listProjects(), runtimes: await getProjectRuntimes() });
  if (url.pathname === '/api/project-runtimes' && req.method === 'GET') return json(res, 200, { runtimes: await getProjectRuntimes() });
  if (url.pathname === '/api/docker' && req.method === 'GET') return json(res, 200, await listDocker());
  if (url.pathname === '/api/activity' && req.method === 'GET') return json(res, 200, { activity: await readAudit() });
  if (url.pathname === '/api/backups' && req.method === 'GET') return json(res, 200, { backups: await listBackups() });
  if (url.pathname === '/api/settings' && req.method === 'GET') return json(res, 200, { aiConfigured: Boolean(CONFIG.apiKey && CONFIG.aiModel), model: CONFIG.aiModel || null, endpoint: CONFIG.aiUrl, apiKeyStored: Boolean(CONFIG.apiKey), projectRunner: fs.existsSync(CONFIG.projectHelper), adminHelper: fs.existsSync(CONFIG.adminHelper), backupRetention: 5, runtimeLimits: { memory: '256 MiB per project', cpu: '25% CPU quota', concurrentProjects: 1 } });

  const filesMatch = url.pathname.match(/^\/api\/projects\/([a-z0-9-]{2,40})\/files$/);
  if (filesMatch && req.method === 'GET') return json(res, 200, await listProjectFiles(filesMatch[1]));
  const fileMatch = url.pathname.match(/^\/api\/projects\/([a-z0-9-]{2,40})\/file$/);
  if (fileMatch && req.method === 'GET') return json(res, 200, await readProjectFile(fileMatch[1], url.searchParams.get('path') || ''));
  const backupMatch = url.pathname.match(/^\/api\/backups\/([a-zA-Z0-9._-]+)\/download$/);
  if (backupMatch && req.method === 'GET') {
    const name = backupMatch[1]; if (!/^projects-[a-zA-Z0-9T_-]+\.tar\.gz$/.test(name)) return json(res, 400, { error: 'Nama backup tidak valid.' });
    const file = path.join(CONFIG.backupDir, name); const st = await fs.promises.stat(file);
    res.writeHead(200, { 'Content-Type': 'application/gzip', 'Content-Length': st.size, 'Content-Disposition': `attachment; filename="${name}"`, 'Cache-Control': 'no-store', 'X-Content-Type-Options': 'nosniff' });
    return fs.createReadStream(file).pipe(res);
  }

  if (url.pathname === '/api/chat' && req.method === 'POST') {
    if (!rateLimit(req, 'chat', 20, 60_000)) return json(res, 429, { error: 'Terlalu banyak permintaan. Coba lagi sebentar.' });
    const body = await readBody(req, 96 * 1024);
    if (!Array.isArray(body.messages) || !body.messages.length || body.messages.length > 12) return json(res, 400, { error: 'Riwayat chat tidak valid.' });
    const messages = body.messages.filter(m => m && ['user', 'assistant'].includes(m.role) && typeof m.content === 'string');
    if (!messages.length || messages.at(-1).role !== 'user') return json(res, 400, { error: 'Pesan terakhir harus berasal dari pengguna.' });
    return json(res, 200, await callAi(messages, sessionId));
  }
  if (url.pathname === '/api/ai-test' && req.method === 'POST') {
    if (!rateLimit(req, 'ai-test', 4, 60_000)) return json(res, 429, { error: 'Terlalu banyak test AI.' });
    return json(res, 200, await aiConnectionTest());
  }
  if (url.pathname === '/api/backups' && req.method === 'POST') {
    const result = await createBackup(); audit('dashboard.backup', { sessionId, name: result.name }); return json(res, 200, result);
  }
  if (url.pathname === '/api/manage/service' && req.method === 'POST') {
    const body = await readBody(req, 4096); const result = await manageService(body); audit('dashboard.service', { sessionId, ...body }); return json(res, 200, result);
  }
  if (url.pathname === '/api/manage/docker' && req.method === 'POST') {
    const body = await readBody(req, 4096); const result = await manageDocker(body); audit('dashboard.docker', { sessionId, ...body }); return json(res, 200, result);
  }
  if (url.pathname === '/api/manage/project' && req.method === 'POST') {
    const body = await readBody(req, 4096);
    if (body.action === 'start') return json(res, 200, await runProject(body));
    if (body.action === 'stop') return json(res, 200, await stopProject(body));
    return json(res, 400, { error: 'Action project tidak valid.' });
  }

  const approvalMatch = url.pathname.match(/^\/api\/actions\/([a-f0-9]+)\/(approve|reject)$/);
  if (approvalMatch && req.method === 'POST') {
    const [, id, operation] = approvalMatch; const action = pendingActions.get(id);
    if (!action || action.sessionId !== sessionId || Date.now() - action.createdAt > 15 * 60_000) { pendingActions.delete(id); return json(res, 404, { error: 'Aksi tidak ditemukan atau sudah kedaluwarsa.' }); }
    pendingActions.delete(id);
    if (operation === 'reject') { audit('action.rejected', { sessionId, tool: action.tool, summary: action.summary }); return json(res, 200, { ok: true, rejected: true, message: 'Aksi dibatalkan.' }); }
    try { const result = await executeApprovedAction(action); audit('action.approved', { sessionId, tool: action.tool, summary: action.summary, result: JSON.stringify(result).slice(0, 1800) }); return json(res, 200, { ok: true, result, message: 'Aksi berhasil dijalankan.' }); }
    catch (error) { audit('action.failed', { sessionId, tool: action.tool, summary: action.summary, error: error.message }); return json(res, 400, { error: error.message }); }
  }
  return json(res, 404, { error: 'Endpoint tidak ditemukan.' });
}
async function serveStatic(req, res, url) {
  let requested = url.pathname === '/' ? '/index.html' : decodeURIComponent(url.pathname);
  if (requested.includes('..') || requested.includes('\\')) return json(res, 400, { error: 'Path tidak valid.' });
  const filePath = path.resolve(APP_DIR, 'public', `.${requested}`); const publicRoot = path.resolve(APP_DIR, 'public');
  if (!filePath.startsWith(`${publicRoot}${path.sep}`) && filePath !== publicRoot) return json(res, 403, { error: 'Forbidden' });
  try {
    const content = await fs.promises.readFile(filePath);
    res.writeHead(200, { 'Content-Type': MIME[path.extname(filePath)] || 'application/octet-stream', 'Content-Length': content.length,
      'Cache-Control': 'no-cache', 'X-Content-Type-Options': 'nosniff',
      'X-Frame-Options': 'DENY', 'Referrer-Policy': 'no-referrer',
      'Content-Security-Policy': "default-src 'self'; img-src 'self' data:; style-src 'self' 'unsafe-inline'; script-src 'self'; connect-src 'self'; frame-ancestors 'none'; base-uri 'self'; form-action 'self'" });
    res.end(content);
  } catch { json(res, 404, { error: 'File tidak ditemukan.' }); }
}
const server = http.createServer(async (req, res) => {
  const url = new URL(req.url || '/', `http://${req.headers.host || 'localhost'}`);
  try {
    if (req.method === 'POST' && !requestOriginAllowed(req)) return json(res, 403, { error: 'Origin tidak diizinkan.' });
    if (url.pathname === '/api/login' && req.method === 'POST') {
      if (!rateLimit(req, 'login', 8, 60_000)) return json(res, 429, { error: 'Terlalu banyak percobaan login.' });
      const body = await readBody(req, 4096);
      if (!safeEqual(body.password || '', CONFIG.password)) { audit('auth.failed', { ip: req.socket.remoteAddress || 'unknown' }); return json(res, 401, { error: 'Password salah.' }); }
      const cookie = createSession(); audit('auth.login', { ip: req.socket.remoteAddress || 'unknown' });
      res.writeHead(200, { 'Set-Cookie': `sac_session=${cookie}; ${cookieOptions(req)}`, 'Content-Type': 'application/json', 'Cache-Control': 'no-store' }); return res.end(JSON.stringify({ ok: true }));
    }
    if (url.pathname.startsWith('/api/')) { const sessionId = getSession(req); if (!sessionId) return json(res, 401, { error: 'Silakan login terlebih dahulu.' }); return await handleApi(req, res, url, sessionId); }
    return await serveStatic(req, res, url);
  } catch (error) {
    console.error('Request error:', error); if (!res.headersSent) json(res, 500, { error: error.message || 'Terjadi kesalahan server.' }); else res.destroy();
  }
});
server.listen(CONFIG.port, CONFIG.host, () => {
  console.log(`Server AI Control v0.2.2 berjalan di http://${CONFIG.host}:${CONFIG.port}`);
  console.log(`Workspace project: ${CONFIG.projectsDir}`);
  console.log(`AI: ${CONFIG.apiKey && CONFIG.aiModel ? 'configured' : 'not configured'}`);
});
server.on('error', error => { console.error('HTTP server error:', error); process.exit(1); });
process.on('SIGTERM', () => server.close(() => process.exit(0)));
