import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
export const APP_ROOT = path.resolve(__dirname, '..');

export const APP_VERSION = '0.3.0';

export function loadEnv(file) {
  if (!fs.existsSync(file)) return;
  const content = fs.readFileSync(file, 'utf8');
  for (const rawLine of content.split(/\r?\n/)) {
    const line = rawLine.trim();
    if (!line || line.startsWith('#')) continue;
    const idx = line.indexOf('=');
    if (idx < 1) continue;
    const key = line.slice(0, idx).trim();
    let value = line.slice(idx + 1).trim();
    if ((value.startsWith('"') && value.endsWith('"')) || (value.startsWith("'") && value.endsWith("'"))) {
      value = value.slice(1, -1);
    }
    if (!(key in process.env)) process.env[key] = value;
  }
}

export function loadConfig(rootDir = APP_ROOT) {
  loadEnv(path.join(rootDir, '.env'));

  const services = (process.env.MANAGED_SERVICES || 'ssh,cloudflared,tailscaled,docker,netdata,server-ai-control')
    .split(',')
    .map(s => s.trim())
    .filter(s => /^[a-zA-Z0-9_.@-]{1,80}$/.test(s));

  const protectedServices = new Set(
    (process.env.PROTECTED_SERVICES || 'ssh,sshd,tailscaled,cloudflared,docker,server-ai-control')
      .split(',')
      .map(s => s.trim())
      .filter(Boolean)
  );

  const config = {
    version: APP_VERSION,
    rootDir,
    host: process.env.HOST || '127.0.0.1',
    port: Number(process.env.PORT || 3030),
    password: process.env.DASHBOARD_PASSWORD || '',
    sessionSecret: process.env.SESSION_SECRET || '',
    apiKey: process.env.OPENAI_API_KEY || process.env.GEMINI_API_KEY || '',
    aiProvider: (process.env.AI_PROVIDER || '').trim().toLowerCase(),
    aiModel: process.env.AI_MODEL || '',
    aiUrl: process.env.AI_BASE_URL || 'https://api.openai.com/v1/responses',
    aiTimeoutMs: Math.max(5000, Math.min(120_000, Number(process.env.AI_TIMEOUT_MS || 45_000))),
    aiMaxTokens: Math.max(256, Math.min(16_384, Number(process.env.AI_MAX_OUTPUT_TOKENS || 2048))),
    projectsDir: path.resolve(rootDir, process.env.PROJECTS_DIR || './workspace/projects'),
    backupDir: path.resolve(rootDir, process.env.BACKUP_DIR || './data/backups'),
    auditFile: path.resolve(rootDir, process.env.AUDIT_FILE || './data/audit.jsonl'),
    chatHistoryFile: path.resolve(rootDir, process.env.CHAT_HISTORY_FILE || './data/chat-history.json'),
    projectLogsDir: path.resolve(rootDir, process.env.PROJECT_LOGS_DIR || './data/project-logs'),
    projectStateFile: path.resolve(rootDir, process.env.PROJECT_STATE_FILE || './data/projects-state.json'),
    projectRunnerUser: (process.env.PROJECT_RUNNER_USER || '').trim(),
    services,
    protectedServices,
    dockerReadEnabled: process.env.DOCKER_READ_ENABLED === 'true',
    dockerManageEnabled: process.env.DOCKER_MANAGE_ENABLED === 'true',
    consoleEnabled: process.env.CONSOLE_ENABLED !== 'false',
    powerActionsEnabled: process.env.POWER_ACTIONS_ENABLED === 'true',
    publicDomainHint: (process.env.PUBLIC_DOMAIN || '').trim(),
  };

  return config;
}

export function validateConfig(config) {
  if (!config.password || config.password.includes('CHANGE_THIS')) {
    throw new Error('Set DASHBOARD_PASSWORD in .env before starting the dashboard.');
  }
  if (!config.sessionSecret || config.sessionSecret.includes('CHANGE_THIS') || config.sessionSecret.length < 32) {
    throw new Error('Set SESSION_SECRET in .env (at least 32 characters).');
  }
  if (!Number.isInteger(config.port) || config.port < 0 || config.port > 65535) {
    throw new Error('PORT must be a valid TCP port.');
  }
}

export function ensureDataDirs(config) {
  fs.mkdirSync(path.dirname(config.auditFile), { recursive: true, mode: 0o700 });
  fs.mkdirSync(config.projectsDir, { recursive: true, mode: 0o750 });
  fs.mkdirSync(config.backupDir, { recursive: true, mode: 0o700 });
  fs.mkdirSync(config.projectLogsDir, { recursive: true, mode: 0o750 });
}
