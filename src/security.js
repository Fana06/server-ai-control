import fs from 'node:fs';
import crypto from 'node:crypto';

export function json(res, status, data) {
  const body = JSON.stringify(data);
  res.writeHead(status, {
    'Content-Type': 'application/json; charset=utf-8',
    'Content-Length': Buffer.byteLength(body),
    'Cache-Control': 'no-store',
    'X-Content-Type-Options': 'nosniff',
    'Referrer-Policy': 'no-referrer',
  });
  res.end(body);
}

export function safeEqual(a, b) {
  const aa = Buffer.from(String(a));
  const bb = Buffer.from(String(b));
  return aa.length === bb.length && crypto.timingSafeEqual(aa, bb);
}

export function redactSecrets(text) {
  return String(text || '')
    .replace(/(api[_-]?key|access[_-]?token|refresh[_-]?token|password|passwd|secret|session_secret|openai_api_key)\s*[:=]\s*[^\s,;'"`]+/gi, '$1=[REDACTED]')
    .replace(/\bsk-[A-Za-z0-9_-]{16,}\b/g, '[REDACTED_API_KEY]')
    .replace(/\bBearer\s+[A-Za-z0-9._~-]{16,}\b/gi, 'Bearer [REDACTED]');
}

export function requestOriginAllowed(req) {
  const origin = req.headers.origin;
  if (!origin) return true;
  try {
    const parsed = new URL(origin);
    const host = req.headers.host;
    const forwardedHost = req.headers['x-forwarded-host'];
    return parsed.host === host || (Boolean(forwardedHost) && parsed.host === forwardedHost);
  } catch {
    return false;
  }
}

export function extractClientContext(req) {
  return {
    ip: req.headers['cf-connecting-ip'] || req.headers['x-forwarded-for']?.split(',')[0]?.trim() || req.socket.remoteAddress || 'unknown',
    cfAccessUser: req.headers['cf-access-authenticated-user-email'] || null,
    cfRay: req.headers['cf-ray'] || null,
    proto: req.headers['x-forwarded-proto'] || 'http',
    host: req.headers['x-forwarded-host'] || req.headers.host || '',
  };
}

export async function readBody(req, maxBytes = 128 * 1024) {
  let size = 0;
  const chunks = [];
  for await (const chunk of req) {
    size += chunk.length;
    if (size > maxBytes) throw new Error('Request body terlalu besar.');
    chunks.push(chunk);
  }
  if (!chunks.length) return {};
  const text = Buffer.concat(chunks).toString('utf8');
  try {
    return JSON.parse(text);
  } catch {
    throw new Error('JSON request tidak valid.');
  }
}

export function createSecurityContext(config) {
  const sessions = new Map();
  const pendingActions = new Map();
  const rateBuckets = new Map();

  function sign(value) {
    return crypto.createHmac('sha256', config.sessionSecret).update(value).digest('base64url');
  }

  function createSession(meta = {}) {
    const id = crypto.randomBytes(32).toString('base64url');
    const expiresAt = Date.now() + 12 * 60 * 60 * 1000;
    sessions.set(id, { expiresAt, createdAt: Date.now(), ...meta });
    return `${id}.${sign(`${id}.${expiresAt}`)}.${expiresAt}`;
  }

  function getSession(req) {
    const cookie = req.headers.cookie || '';
    const match = cookie.match(/(?:^|;\s*)sac_session=([^;]+)/);
    if (!match) return null;
    const parts = match[1].split('.');
    if (parts.length !== 3) return null;
    const [id, signature, expiryText] = parts;
    const expiresAt = Number(expiryText);
    if (!Number.isFinite(expiresAt) || expiresAt < Date.now()) {
      sessions.delete(id);
      return null;
    }
    if (!safeEqual(signature, sign(`${id}.${expiresAt}`))) return null;
    const stored = sessions.get(id);
    if (!stored || stored.expiresAt !== expiresAt) return null;
    return id;
  }

  function deleteSession(id) {
    sessions.delete(id);
  }

  function cookieOptions(req) {
    const secure = req.headers['x-forwarded-proto'] === 'https';
    return `Path=/; HttpOnly; SameSite=Strict; Max-Age=43200${secure ? '; Secure' : ''}`;
  }

  function rateLimit(req, key, max = 12, windowMs = 60_000) {
    const ip = req.headers['cf-connecting-ip'] || req.socket.remoteAddress || 'unknown';
    const bucketKey = `${key}:${ip}`;
    const now = Date.now();
    const bucket = rateBuckets.get(bucketKey) || { count: 0, resetAt: now + windowMs };
    if (now > bucket.resetAt) {
      bucket.count = 0;
      bucket.resetAt = now + windowMs;
    }
    bucket.count += 1;
    rateBuckets.set(bucketKey, bucket);
    return bucket.count <= max;
  }

  function audit(event, details = {}) {
    const cleanDetails = {};
    for (const [k, v] of Object.entries(details)) {
      cleanDetails[k] = typeof v === 'string' ? redactSecrets(v) : v;
    }
    const row = JSON.stringify({ at: new Date().toISOString(), event, ...cleanDetails });
    try {
      fs.appendFileSync(config.auditFile, `${row}\n`, { mode: 0o600 });
      const stat = fs.statSync(config.auditFile);
      if (stat.size > 2_000_000) {
        const lines = fs.readFileSync(config.auditFile, 'utf8').trim().split('\n').slice(-1000);
        fs.writeFileSync(config.auditFile, `${lines.join('\n')}\n`, { mode: 0o600 });
      }
    } catch (error) {
      console.error('Audit write failed:', error.message);
    }
  }

  async function readAudit(limit = 100, category = '') {
    if (!fs.existsSync(config.auditFile)) return [];
    const lines = (await fs.promises.readFile(config.auditFile, 'utf8')).trim().split('\n').filter(Boolean);
    let items = lines.reverse().map(line => {
      try { return JSON.parse(line); } catch { return null; }
    }).filter(Boolean);
    if (category && category !== 'all') {
      items = items.filter(item => String(item.event || '').startsWith(`${category}.`) || item.event === category);
    }
    return items.slice(0, limit);
  }

  function registerPendingAction({ sessionId, tool, args, summary, risk = 'medium', confirmPhrase = null, source = 'ai', responseId = null, callId = null }) {
    const id = crypto.randomBytes(12).toString('hex');
    const action = {
      id,
      sessionId,
      tool,
      args,
      summary,
      risk,
      confirmPhrase,
      source,
      createdAt: Date.now(),
      responseId,
      callId,
    };
    pendingActions.set(id, action);
    audit('action.pending', { sessionId, tool, summary, risk, source });
    return action;
  }

  function consumePendingAction(id, sessionId, confirmationText = '') {
    const action = pendingActions.get(id);
    if (!action || action.sessionId !== sessionId || Date.now() - action.createdAt > 15 * 60_000) {
      pendingActions.delete(id);
      return { error: 'Aksi tidak ditemukan atau sudah kedaluwarsa.', status: 404 };
    }
    if (action.confirmPhrase && String(confirmationText || '').trim() !== action.confirmPhrase) {
      return { error: `Konfirmasi tidak cocok. Ketik persis: ${action.confirmPhrase}`, status: 400, keep: true };
    }
    pendingActions.delete(id);
    return { action };
  }

  function rejectPendingAction(id, sessionId) {
    const action = pendingActions.get(id);
    if (!action || action.sessionId !== sessionId) {
      return null;
    }
    pendingActions.delete(id);
    return action;
  }

  return {
    createSession,
    getSession,
    deleteSession,
    cookieOptions,
    rateLimit,
    audit,
    readAudit,
    registerPendingAction,
    consumePendingAction,
    rejectPendingAction,
    sessions,
  };
}
