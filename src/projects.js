import fs from 'node:fs';
import path from 'node:path';
import { spawn } from 'node:child_process';
import { getMetrics } from './monitoring.js';
import { redactSecrets } from './security.js';

const ALLOWED_EXTENSIONS = new Set([
  '.js', '.mjs', '.cjs', '.json', '.md', '.html', '.css', '.ts', '.tsx', '.jsx',
  '.sql', '.yml', '.yaml', '.txt', '.py', '.gitignore', '.sh',
]);
const ALLOWED_BASENAMES = new Set([
  'Dockerfile', 'Makefile', '.gitignore', '.env.example', 'compose.yaml', 'docker-compose.yml', 'requirements.txt',
]);

export const PROJECT_TEMPLATES = {
  'node-api': {
    label: 'Node.js HTTP API',
    runtime: 'node',
    description: 'Node.js HTTP API starter tanpa dependency eksternal.',
    entry: 'server.js',
    files: [
      { path: 'package.json', content: name => JSON.stringify({ name, version: '1.0.0', private: true, type: 'module', scripts: { start: 'node server.js' }, engines: { node: '>=22' } }, null, 2) + '\n' },
      { path: 'server.js', content: () => `import http from 'node:http';\n\nconst port = Number(process.env.PORT || 4000);\nconst server = http.createServer((req, res) => {\n  if (req.url === '/health') {\n    res.writeHead(200, { 'content-type': 'application/json' });\n    return res.end(JSON.stringify({ status: 'ok' }));\n  }\n  res.writeHead(200, { 'content-type': 'application/json' });\n  res.end(JSON.stringify({ message: 'API is running', port }));\n});\nserver.listen(port, '127.0.0.1', () => console.log('Listening on 127.0.0.1:' + port));\n` },
      { path: '.env.example', content: () => 'PORT=4000\n' },
      { path: '.gitignore', content: () => 'node_modules/\n.env\nlogs/\n' },
      { path: 'README.md', content: name => `# ${name}\n\nNode.js HTTP API starter.\n` },
    ],
  },
  'express-api': {
    label: 'Express.js API',
    runtime: 'node',
    description: 'Express.js REST API starter dengan health check endpoint.',
    entry: 'server.js',
    files: [
      { path: 'package.json', content: name => JSON.stringify({ name, version: '1.0.0', private: true, type: 'module', scripts: { start: 'node server.js' }, dependencies: { express: '^4.21.2' }, engines: { node: '>=22' } }, null, 2) + '\n' },
      { path: 'server.js', content: () => `import express from 'express';\n\nconst app = express();\nconst port = Number(process.env.PORT || 4000);\napp.use(express.json());\napp.get('/health', (_req, res) => res.json({ status: 'ok' }));\napp.get('/', (_req, res) => res.json({ message: 'Express API running', port }));\napp.listen(port, '127.0.0.1', () => console.log('Express listening on 127.0.0.1:' + port));\n` },
      { path: '.env.example', content: () => 'PORT=4000\n' },
      { path: '.gitignore', content: () => 'node_modules/\n.env\nlogs/\n' },
      { path: 'README.md', content: name => `# ${name}\n\nExpress.js API starter. Jalankan Install Dependencies sebelum Start.\n` },
    ],
  },
  'static-web': {
    label: 'Static Website',
    runtime: 'static',
    description: 'Static website starter (HTML/CSS/JS) disajikan dengan HTTP server ringan.',
    entry: 'index.html',
    files: [
      { path: 'index.html', content: name => `<!doctype html>\n<html lang="id">\n<head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><title>${name}</title><link rel="stylesheet" href="style.css"></head>\n<body><main><h1>${name}</h1><p>Static website aktif.</p></main><script src="main.js"></script></body>\n</html>\n` },
      { path: 'style.css', content: () => 'body{font-family:system-ui,sans-serif;margin:0;padding:3rem;background:#f5f8ff;color:#172554}main{max-width:48rem;margin:auto}\n' },
      { path: 'main.js', content: () => 'console.log("Static site loaded");\n' },
      { path: 'README.md', content: name => `# ${name}\n\nStatic website tanpa build tools.\n` },
      { path: '.gitignore', content: () => '.env\n.DS_Store\n' },
    ],
  },
  'python-app': {
    label: 'Python 3 App',
    runtime: 'python',
    description: 'Python 3 HTTP server starter ringan tanpa framework berat.',
    entry: 'app.py',
    files: [
      { path: 'app.py', content: () => `import json\nimport os\nfrom http.server import BaseHTTPRequestHandler, HTTPServer\n\nPORT = int(os.environ.get("PORT", "4000"))\n\nclass Handler(BaseHTTPRequestHandler):\n    def do_GET(self):\n        self.send_response(200)\n        self.send_header("Content-Type", "application/json")\n        self.end_headers()\n        payload = {"status": "ok"} if self.path == "/health" else {"message": "Python app running", "port": PORT}\n        self.wfile.write(json.dumps(payload).encode())\n\nif __name__ == "__main__":\n    print(f"Python app listening on 127.0.0.1:{PORT}", flush=True)\n    HTTPServer(("127.0.0.1", PORT), Handler).serve_forever()\n` },
      { path: 'requirements.txt', content: () => '# Tambahkan dependency Python di sini jika diperlukan\n' },
      { path: '.gitignore', content: () => '__pycache__/\n.venv/\n.env\n' },
      { path: 'README.md', content: name => `# ${name}\n\nPython 3 starter app.\n` },
    ],
  },
};

export function slugify(value) {
  const slug = String(value || '').toLowerCase().trim().replace(/[^a-z0-9-]+/g, '-').replace(/^-+|-+$/g, '');
  if (!/^[a-z0-9][a-z0-9-]{1,39}$/.test(slug)) {
    throw new Error('Nama project harus 2-40 karakter: huruf kecil, angka, dan tanda minus.');
  }
  return slug;
}

export function projectPath(config, slugInput) {
  const slug = slugify(slugInput);
  const target = path.resolve(config.projectsDir, slug);
  if (!target.startsWith(`${config.projectsDir}${path.sep}`)) {
    throw new Error('Path project tidak valid.');
  }
  return { slug, target };
}

export function ensureNoSymlinkPath(root, target) {
  const relative = path.relative(root, target);
  if (relative.startsWith('..') || path.isAbsolute(relative)) {
    throw new Error('Path di luar workspace ditolak.');
  }
  let current = root;
  for (const part of relative.split(path.sep).slice(0, -1)) {
    current = path.join(current, part);
    if (fs.existsSync(current) && fs.lstatSync(current).isSymbolicLink()) {
      throw new Error('Symlink dalam workspace tidak diizinkan.');
    }
  }
  if (fs.existsSync(target) && fs.lstatSync(target).isSymbolicLink()) {
    throw new Error('Target symlink tidak diizinkan.');
  }
}

function validateSafeRelativeFile(relativeRaw) {
  const relative = String(relativeRaw || '').replaceAll('\\', '/').replace(/^\/+/, '');
  if (!relative || relative.split('/').some(p => !p || p === '.' || p === '..')) {
    throw new Error('Path file tidak aman.');
  }
  const base = path.basename(relative);
  const ext = path.extname(base);
  if (!ALLOWED_EXTENSIONS.has(ext) && !ALLOWED_BASENAMES.has(base)) {
    throw new Error(`Tipe file tidak diizinkan: ${base}`);
  }
  if (base === '.env' || (base.startsWith('.env.') && base !== '.env.example') || base.endsWith('.pem') || base.endsWith('.key')) {
    throw new Error('File rahasia atau credential tidak boleh diakses/ditulis.');
  }
  return relative;
}

export function createProjectManager(config) {
  const runningProcesses = new Map(); // slug -> { child, pid, port, startedAt, runtime }

  function loadProjectState() {
    try {
      if (fs.existsSync(config.projectStateFile)) {
        return JSON.parse(fs.readFileSync(config.projectStateFile, 'utf8'));
      }
    } catch {}
    return { ports: {}, templates: {} };
  }

  function saveProjectState(state) {
    try {
      fs.mkdirSync(path.dirname(config.projectStateFile), { recursive: true, mode: 0o700 });
      fs.writeFileSync(config.projectStateFile, JSON.stringify(state, null, 2), { mode: 0o600 });
    } catch {}
  }

  function allocatePort(slug, preferredPort = null) {
    const state = loadProjectState();
    const usedPorts = new Set(
      Object.entries(state.ports || {})
        .filter(([k]) => k !== slug)
        .map(([, v]) => Number(v))
    );
    usedPorts.add(config.port);

    if (preferredPort !== null && preferredPort !== undefined) {
      const p = Number(preferredPort);
      if (!Number.isInteger(p) || p < 3100 || p > 9999 || usedPorts.has(p)) {
        throw new Error(`Port ${preferredPort} tidak valid atau sudah digunakan.`);
      }
      state.ports[slug] = p;
      saveProjectState(state);
      return p;
    }

    if (state.ports[slug] && !usedPorts.has(Number(state.ports[slug]))) {
      return Number(state.ports[slug]);
    }

    for (let p = 4000; p <= 4999; p++) {
      if (!usedPorts.has(p)) {
        state.ports[slug] = p;
        saveProjectState(state);
        return p;
      }
    }
    throw new Error('Tidak ada port tersedia di range 4000-4999.');
  }

  function detectRuntime(dir, savedTemplate) {
    if (savedTemplate && PROJECT_TEMPLATES[savedTemplate]) {
      return { template: savedTemplate, runtime: PROJECT_TEMPLATES[savedTemplate].runtime };
    }
    if (fs.existsSync(path.join(dir, 'package.json'))) {
      try {
        const pkg = JSON.parse(fs.readFileSync(path.join(dir, 'package.json'), 'utf8'));
        if (pkg.dependencies?.express) return { template: 'express-api', runtime: 'node' };
      } catch {}
      return { template: 'node-api', runtime: 'node' };
    }
    if (fs.existsSync(path.join(dir, 'app.py')) || fs.existsSync(path.join(dir, 'requirements.txt'))) {
      return { template: 'python-app', runtime: 'python' };
    }
    return { template: 'static-web', runtime: 'static' };
  }

  async function listProjects() {
    const entries = await fs.promises.readdir(config.projectsDir, { withFileTypes: true });
    const state = loadProjectState();
    const projects = [];
    for (const entry of entries) {
      if (!entry.isDirectory() || entry.name.startsWith('.')) continue;
      const dir = path.join(config.projectsDir, entry.name);
      const packageFile = path.join(dir, 'package.json');
      let packageName = entry.name;
      if (fs.existsSync(packageFile)) {
        try { packageName = JSON.parse(await fs.promises.readFile(packageFile, 'utf8')).name || entry.name; } catch {}
      }
      const { template, runtime } = detectRuntime(dir, state.templates?.[entry.name]);
      const proc = runningProcesses.get(entry.name);
      const port = state.ports?.[entry.name] || allocatePort(entry.name);
      projects.push({
        slug: entry.name,
        name: packageName,
        path: dir,
        template,
        runtime,
        port,
        status: proc ? 'running' : 'stopped',
        pid: proc?.pid || null,
        startedAt: proc?.startedAt || null,
        deploymentStatus: proc ? `Running on 127.0.0.1:${proc.port}` : 'Stopped',
      });
    }
    return projects;
  }

  async function createProject(args) {
    const { slug, target } = projectPath(config, args.name);
    const templateKey = args.template || 'node-api';
    const template = PROJECT_TEMPLATES[templateKey];
    if (!template) throw new Error('Template tidak dikenal. Pilih node-api, express-api, static-web, atau python-app.');
    if (fs.existsSync(target)) throw new Error('Folder project sudah ada.');
    await fs.promises.mkdir(target, { recursive: false, mode: 0o750 });
    for (const file of template.files) {
      const filePath = path.join(target, file.path);
      await fs.promises.writeFile(filePath, file.content(slug), { mode: 0o640, flag: 'wx' });
    }
    const port = allocatePort(slug, args.port ?? null);
    const state = loadProjectState();
    state.templates[slug] = templateKey;
    state.ports[slug] = port;
    saveProjectState(state);
    return {
      ok: true,
      slug,
      path: target,
      template: templateKey,
      port,
      description: template.description,
      files: template.files.map(f => f.path),
    };
  }

  async function listProjectFiles(slugInput) {
    const { slug, target } = projectPath(config, slugInput);
    if (!fs.existsSync(target)) throw new Error('Project tidak ditemukan.');
    const files = [];
    async function walk(dir, prefix = '') {
      const entries = await fs.promises.readdir(dir, { withFileTypes: true });
      for (const entry of entries) {
        if (entry.name === 'node_modules' || entry.name === '.venv' || entry.name === '.git') continue;
        if (entry.isSymbolicLink()) continue;
        const rel = prefix ? `${prefix}/${entry.name}` : entry.name;
        const full = path.join(dir, entry.name);
        if (entry.isDirectory()) {
          await walk(full, rel);
        } else {
          const stat = await fs.promises.stat(full);
          const base = path.basename(rel);
          const isSecret = base === '.env' || (base.startsWith('.env.') && base !== '.env.example') || base.endsWith('.pem') || base.endsWith('.key');
          if (!isSecret) {
            files.push({ path: rel, size: stat.size, modifiedAt: stat.mtime.toISOString() });
          }
        }
      }
    }
    await walk(target);
    return { project: slug, files: files.slice(0, 200) };
  }

  async function readProjectFile(slugInput, filePathRaw) {
    const { slug, target } = projectPath(config, slugInput);
    const relative = validateSafeRelativeFile(filePathRaw);
    const full = path.resolve(target, relative);
    ensureNoSymlinkPath(target, full);
    if (!fs.existsSync(full) || !fs.statSync(full).isFile()) throw new Error('File tidak ditemukan.');
    const stat = await fs.promises.stat(full);
    if (stat.size > 64 * 1024) throw new Error('File terlalu besar untuk editor (> 64 KiB).');
    const content = await fs.promises.readFile(full, 'utf8');
    return { project: slug, path: relative, content };
  }

  async function writeProjectFiles(args) {
    const { slug, target } = projectPath(config, args.project);
    if (!fs.existsSync(target) || !fs.statSync(target).isDirectory()) {
      throw new Error('Project tidak ditemukan. Buat project terlebih dahulu.');
    }
    if (!Array.isArray(args.files) || args.files.length < 1 || args.files.length > 8) {
      throw new Error('Maksimal 8 file per aksi agar seluruh perubahan dapat ditinjau.');
    }
    let totalBytes = 0;
    const written = [];
    for (const file of args.files) {
      if (!file || typeof file.path !== 'string' || typeof file.content !== 'string') {
        throw new Error('Format file harus berisi path dan content.');
      }
      const relative = validateSafeRelativeFile(file.path);
      const bytes = Buffer.byteLength(file.content, 'utf8');
      totalBytes += bytes;
      if (bytes > 32 * 1024 || totalBytes > 128 * 1024) {
        throw new Error('Batas ukuran file/project write terlampaui (32 KiB per file, 128 KiB total).');
      }
      const destination = path.resolve(target, relative);
      ensureNoSymlinkPath(target, destination);
      await fs.promises.mkdir(path.dirname(destination), { recursive: true, mode: 0o750 });
      await fs.promises.writeFile(destination, file.content, { mode: 0o640 });
      written.push(relative);
    }
    return { ok: true, project: slug, filesWritten: written, bytesWritten: totalBytes };
  }

  async function installDependencies(args) {
    const { slug, target } = projectPath(config, args.project);
    if (process.platform === 'linux') {
      const serverMetrics = await getMetrics();
      if (serverMetrics.disk.available < 2 * 1024 * 1024 * 1024) {
        throw new Error('Instalasi ditolak: ruang kosong disk root kurang dari 2 GiB.');
      }
    }
    const packageJson = path.join(target, 'package.json');
    const reqTxt = path.join(target, 'requirements.txt');
    const safeEnv = {
      PATH: process.env.PATH || '/usr/local/bin:/usr/bin:/bin',
      HOME: path.join(config.rootDir, 'data', 'home'),
      CI: '1',
      npm_config_ignore_scripts: 'true',
      npm_config_cache: path.join(config.rootDir, 'data', 'npm-cache'),
    };

    if (fs.existsSync(packageJson)) {
      const result = await runChildCommand('npm', ['install', '--ignore-scripts', '--no-audit', '--no-fund'], target, safeEnv, 90_000);
      if (result.code !== 0) throw new Error(`npm install gagal (exit ${result.code}). ${result.output.slice(-3000)}`);
      return { ok: true, project: slug, manager: 'npm', output: result.output.slice(-5000) };
    }
    if (fs.existsSync(reqTxt)) {
      const venvCmd = process.platform === 'win32' ? 'python' : 'python3';
      const result = await runChildCommand(venvCmd, ['-m', 'pip', 'install', '--user', '-r', 'requirements.txt'], target, safeEnv, 90_000);
      if (result.code !== 0) throw new Error(`pip install gagal (exit ${result.code}). ${result.output.slice(-3000)}`);
      return { ok: true, project: slug, manager: 'pip', output: result.output.slice(-5000) };
    }
    throw new Error('package.json atau requirements.txt tidak ditemukan.');
  }

  function runChildCommand(cmd, args, cwd, env, timeoutMs) {
    return new Promise((resolve, reject) => {
      const child = spawn(cmd, args, { cwd, env, stdio: ['ignore', 'pipe', 'pipe'] });
      let output = '';
      const append = chunk => { output = (output + chunk.toString()).slice(-12_000); };
      child.stdout.on('data', append);
      child.stderr.on('data', append);
      const timer = setTimeout(() => { child.kill('SIGTERM'); reject(new Error(`${cmd} melewati batas ${timeoutMs / 1000} detik.`)); }, timeoutMs);
      child.on('error', error => { clearTimeout(timer); reject(error); });
      child.on('close', code => { clearTimeout(timer); resolve({ code, output }); });
    });
  }

  async function startProject(slugInput, portInput = null) {
    const { slug, target } = projectPath(config, slugInput);
    if (!fs.existsSync(target)) throw new Error('Project tidak ditemukan.');
    if (runningProcesses.has(slug)) {
      const existing = runningProcesses.get(slug);
      return { ok: true, slug, port: existing.port, pid: existing.pid, message: 'Project sudah berjalan.' };
    }
    const state = loadProjectState();
    const port = allocatePort(slug, portInput ?? state.ports?.[slug] ?? null);
    const { runtime } = detectRuntime(target, state.templates?.[slug]);

    const logFile = path.join(config.projectLogsDir, `${slug}.log`);
    const logStream = fs.createWriteStream(logFile, { flags: 'a', mode: 0o640 });
    logStream.write(`\n--- [${new Date().toISOString()}] Starting ${slug} (${runtime}) on 127.0.0.1:${port} ---\n`);

    // Isolated environment: NEVER leak OPENAI_API_KEY, DASHBOARD_PASSWORD, SESSION_SECRET
    const isolatedEnv = {
      PATH: process.env.PATH || '/usr/local/bin:/usr/bin:/bin',
      PORT: String(port),
      HOST: '127.0.0.1',
      NODE_ENV: 'production',
      PYTHONUNBUFFERED: '1',
    };

    let cmd;
    let cmdArgs;
    if (runtime === 'node') {
      const entry = fs.existsSync(path.join(target, 'server.js')) ? 'server.js' : 'index.js';
      if (!fs.existsSync(path.join(target, entry))) throw new Error(`Entrypoint ${entry} tidak ditemukan.`);
      cmd = process.execPath;
      cmdArgs = ['--max-old-space-size=256', entry];
    } else if (runtime === 'python') {
      const entry = fs.existsSync(path.join(target, 'app.py')) ? 'app.py' : 'main.py';
      if (!fs.existsSync(path.join(target, entry))) throw new Error(`Entrypoint ${entry} tidak ditemukan.`);
      cmd = process.platform === 'win32' ? 'python' : 'python3';
      cmdArgs = [entry];
    } else {
      // Static web: serve via lightweight inline Node static server
      cmd = process.execPath;
      cmdArgs = [
        '-e',
        `import('node:http').then(({default:h})=>import('node:fs').then(({default:f})=>import('node:path').then(({default:p})=>{const m={'.html':'text/html','.css':'text/css','.js':'text/javascript','.json':'application/json','.svg':'image/svg+xml','.png':'image/png'};h.createServer((q,s)=>{const u=(q.url||'/').split('?')[0];const fp=p.resolve(process.cwd(),'.'+(u==='/'?'/index.html':u));if(!fp.startsWith(process.cwd()))return s.writeHead(403).end();f.readFile(fp,(e,d)=>{if(e)return s.writeHead(404).end('Not found');s.writeHead(200,{'Content-Type':m[p.extname(fp)]||'application/octet-stream'});s.end(d);});}).listen(${port},'127.0.0.1',()=>console.log('Static server listening on 127.0.0.1:${port}'));})))`,
      ];
    }

    // On Linux, if PROJECT_RUNNER_USER is configured and not current user, run via runuser
    let spawnCmd = cmd;
    let spawnArgs = cmdArgs;
    if (process.platform === 'linux' && config.projectRunnerUser && process.getuid && process.getuid() === 0) {
      spawnCmd = 'runuser';
      spawnArgs = ['-u', config.projectRunnerUser, '--', cmd, ...cmdArgs];
    }

    const child = spawn(spawnCmd, spawnArgs, {
      cwd: target,
      env: isolatedEnv,
      stdio: ['ignore', 'pipe', 'pipe'],
    });

    const writeLog = chunk => {
      try {
        logStream.write(redactSecrets(chunk.toString()));
      } catch {}
    };
    child.stdout.on('data', writeLog);
    child.stderr.on('data', writeLog);

    const info = { child, pid: child.pid, port, runtime, startedAt: new Date().toISOString() };
    runningProcesses.set(slug, info);

    child.on('close', code => {
      try {
        logStream.write(`\n--- [${new Date().toISOString()}] Process exited with code ${code} ---\n`);
        logStream.end();
      } catch {}
      const current = runningProcesses.get(slug);
      if (current && current.pid === child.pid) {
        runningProcesses.delete(slug);
      }
    });

    return { ok: true, slug, pid: child.pid, port, runtime, message: `Project ${slug} berjalan di 127.0.0.1:${port}` };
  }

  async function stopProject(slugInput) {
    const { slug } = projectPath(config, slugInput);
    const proc = runningProcesses.get(slug);
    if (!proc) return { ok: true, slug, message: 'Project sudah dalam keadaan berhenti.' };
    proc.child.kill('SIGTERM');
    await new Promise(resolve => {
      const timer = setTimeout(() => {
        try { proc.child.kill('SIGKILL'); } catch {}
        resolve();
      }, 3000);
      proc.child.once('close', () => { clearTimeout(timer); resolve(); });
    });
    runningProcesses.delete(slug);
    return { ok: true, slug, message: `Project ${slug} dihentikan.` };
  }

  async function restartProject(slugInput) {
    await stopProject(slugInput);
    return await startProject(slugInput);
  }

  async function getProjectLogs(slugInput) {
    const { slug } = projectPath(config, slugInput);
    const logFile = path.join(config.projectLogsDir, `${slug}.log`);
    if (!fs.existsSync(logFile)) return '(belum ada log project)';
    const content = await fs.promises.readFile(logFile, 'utf8');
    return redactSecrets(content).slice(-24_000);
  }

  async function setProjectPort(slugInput, port) {
    const { slug, target } = projectPath(config, slugInput);
    if (!fs.existsSync(target)) throw new Error('Project tidak ditemukan.');
    const assigned = allocatePort(slug, port);
    return { ok: true, slug, port: assigned };
  }

  async function deleteProject(slugInput) {
    const { slug, target } = projectPath(config, slugInput);
    if (!fs.existsSync(target)) throw new Error('Project tidak ditemukan.');
    if (runningProcesses.has(slug)) {
      await stopProject(slug);
    }
    await fs.promises.rm(target, { recursive: true, force: true });
    const state = loadProjectState();
    delete state.ports[slug];
    delete state.templates[slug];
    saveProjectState(state);
    return { ok: true, slug, message: `Project ${slug} berhasil dihapus.` };
  }

  function stopAllProjects() {
    for (const [slug, proc] of runningProcesses.entries()) {
      try { proc.child.kill('SIGTERM'); } catch {}
      runningProcesses.delete(slug);
    }
  }

  return {
    listProjects,
    createProject,
    listProjectFiles,
    readProjectFile,
    writeProjectFiles,
    installDependencies,
    startProject,
    stopProject,
    restartProject,
    getProjectLogs,
    setProjectPort,
    deleteProject,
    stopAllProjects,
  };
}
