import fs from 'node:fs';
import path from 'node:path';
import zlib from 'node:zlib';
import { promisify } from 'node:util';
import { projectPath, ensureNoSymlinkPath } from './projects.js';

const gzipAsync = promisify(zlib.gzip);
const gunzipAsync = promisify(zlib.gunzip);

const BACKUP_NAME_RE = /^[a-zA-Z0-9][a-zA-Z0-9_.-]{1,100}\.sacbak\.gz$/;

function isSecretFile(name) {
  return name === '.env' || (name.startsWith('.env.') && name !== '.env.example') || name.endsWith('.pem') || name.endsWith('.key');
}

async function collectFiles(rootDir, maxTotalBytes = 10 * 1024 * 1024) {
  const files = [];
  let totalBytes = 0;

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
        if (isSecretFile(entry.name)) continue;
        const stat = await fs.promises.stat(full);
        if (totalBytes + stat.size > maxTotalBytes) {
          throw new Error('Ukuran backup melebihi batas 10 MiB (tidak termasuk node_modules/.venv).');
        }
        const content = await fs.promises.readFile(full);
        totalBytes += stat.size;
        files.push({ path: rel, contentBase64: content.toString('base64'), size: stat.size });
      }
    }
  }

  await walk(rootDir);
  return { files, totalBytes };
}

export async function createProjectBackup(config, slugInput) {
  const { slug, target } = projectPath(config, slugInput);
  if (!fs.existsSync(target) || !fs.statSync(target).isDirectory()) {
    throw new Error('Project tidak ditemukan.');
  }
  const { files, totalBytes } = await collectFiles(target);
  const stamp = new Date().toISOString().replace(/[:.]/g, '-');
  const fileName = `${slug}-${stamp}.sacbak.gz`;
  const outPath = path.join(config.backupDir, fileName);

  const bundle = {
    format: 'server-ai-control-backup-v1',
    type: 'project',
    project: slug,
    createdAt: new Date().toISOString(),
    fileCount: files.length,
    uncompressedBytes: totalBytes,
    files,
  };

  const compressed = await gzipAsync(Buffer.from(JSON.stringify(bundle), 'utf8'));
  await fs.promises.writeFile(outPath, compressed, { mode: 0o600 });

  return {
    ok: true,
    fileName,
    project: slug,
    fileCount: files.length,
    compressedBytes: compressed.length,
    createdAt: bundle.createdAt,
  };
}

export async function listBackups(config) {
  if (!fs.existsSync(config.backupDir)) return [];
  const entries = await fs.promises.readdir(config.backupDir, { withFileTypes: true });
  const backups = [];
  for (const entry of entries) {
    if (!entry.isFile() || !BACKUP_NAME_RE.test(entry.name)) continue;
    const full = path.join(config.backupDir, entry.name);
    const stat = await fs.promises.stat(full);
    backups.push({
      fileName: entry.name,
      size: stat.size,
      createdAt: stat.mtime.toISOString(),
      project: entry.name.replace(/-\d{4}-\d{2}-\d{2}T.*\.sacbak\.gz$/, ''),
    });
  }
  return backups.sort((a, b) => b.createdAt.localeCompare(a.createdAt));
}

export async function restoreProjectBackup(config, fileName) {
  if (!BACKUP_NAME_RE.test(String(fileName || ''))) {
    throw new Error('Nama file backup tidak valid.');
  }
  const full = path.resolve(config.backupDir, fileName);
  if (!full.startsWith(`${config.backupDir}${path.sep}`) || !fs.existsSync(full)) {
    throw new Error('File backup tidak ditemukan.');
  }
  const compressed = await fs.promises.readFile(full);
  const raw = await gunzipAsync(compressed);
  const bundle = JSON.parse(raw.toString('utf8'));
  if (bundle.format !== 'server-ai-control-backup-v1' || !bundle.project || !Array.isArray(bundle.files)) {
    throw new Error('Format file backup tidak valid.');
  }

  const { slug, target } = projectPath(config, bundle.project);
  await fs.promises.mkdir(target, { recursive: true, mode: 0o750 });

  let restoredCount = 0;
  for (const file of bundle.files) {
    const rel = String(file.path || '').replaceAll('\\', '/');
    if (!rel || rel.startsWith('/') || rel.split('/').some(p => !p || p === '.' || p === '..')) continue;
    if (isSecretFile(path.basename(rel))) continue;
    const dest = path.resolve(target, rel);
    ensureNoSymlinkPath(target, dest);
    await fs.promises.mkdir(path.dirname(dest), { recursive: true, mode: 0o750 });
    await fs.promises.writeFile(dest, Buffer.from(file.contentBase64, 'base64'), { mode: 0o640 });
    restoredCount += 1;
  }

  return { ok: true, project: slug, fileName, restoredCount };
}

export async function deleteBackup(config, fileName) {
  if (!BACKUP_NAME_RE.test(String(fileName || ''))) {
    throw new Error('Nama file backup tidak valid.');
  }
  const full = path.resolve(config.backupDir, fileName);
  if (!full.startsWith(`${config.backupDir}${path.sep}`) || !fs.existsSync(full)) {
    throw new Error('File backup tidak ditemukan.');
  }
  await fs.promises.unlink(full);
  return { ok: true, fileName };
}
