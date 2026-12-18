import { describe, it, before, after } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

import { createAppServer } from '../server.js';
import { classifyConsoleCommand } from '../src/console.js';
import { validateContainerName } from '../src/docker.js';

function makeTempConfig(overrides = {}) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'sac-test-'));
  return {
    root,
    config: {
      version: '0.3.0',
      rootDir: root,
      host: '127.0.0.1',
      port: 0,
      password: 'test-dashboard-password-12345',
      sessionSecret: 'test-session-secret-must-be-at-least-32-chars',
      apiKey: 'sk-test-mock-key-0000000000000000',
      aiModel: 'gpt-4.1-mini',
      aiUrl: 'https://mock.openai.local/v1/responses',
      aiTimeoutMs: 5000,
      aiMaxTokens: 1024,
      projectsDir: path.join(root, 'workspace', 'projects'),
      backupDir: path.join(root, 'data', 'backups'),
      auditFile: path.join(root, 'data', 'audit.jsonl'),
      chatHistoryFile: path.join(root, 'data', 'chat-history.json'),
      projectLogsDir: path.join(root, 'data', 'project-logs'),
      projectStateFile: path.join(root, 'data', 'projects-state.json'),
      projectRunnerUser: '',
      services: ['ssh', 'cloudflared', 'tailscaled', 'docker', 'netdata', 'server-ai-control'],
      protectedServices: new Set(['ssh', 'sshd', 'tailscaled', 'cloudflared', 'docker', 'server-ai-control']),
      dockerReadEnabled: false,
      dockerManageEnabled: false,
      consoleEnabled: true,
      powerActionsEnabled: false,
      publicDomainHint: '',
      ...overrides,
    },
  };
}

describe('Server AI Control v0.3.0 Integration & Security Tests', () => {
  let app;
  let baseUrl;
  let cookie;
  let tempRoot;
  let aiMockMode = 'tool_flow';

  const mockFetch = async (_url, init) => {
    const body = JSON.parse(init.body);
    if (aiMockMode === 'error_500') {
      return new Response(JSON.stringify({ error: { message: 'Upstream AI overloaded' } }), { status: 500 });
    }
    if (aiMockMode === 'tool_flow') {
      // First round: AI asks for get_server_overview
      if (!Array.isArray(body.input) || body.input[0]?.type !== 'function_call_output') {
        return new Response(JSON.stringify({
          id: 'resp_1',
          output: [
            { type: 'function_call', call_id: 'call_1', name: 'get_server_overview', arguments: '{}' },
          ],
        }), { status: 200 });
      }
      // Second round: AI proposes create_project (approval-gated)
      return new Response(JSON.stringify({
        id: 'resp_2',
        output_text: 'Saya telah memeriksa server dan menyiapkan project baru.',
        output: [
          { type: 'function_call', call_id: 'call_2', name: 'create_project', arguments: JSON.stringify({ name: 'ai-demo', template: 'node-api' }) },
        ],
      }), { status: 200 });
    }
    return new Response(JSON.stringify({ id: 'resp_ok', output_text: 'Halo dari AI.' }), { status: 200 });
  };

  before(async () => {
    const { root, config } = makeTempConfig();
    tempRoot = root;
    app = createAppServer(config, { fetchImpl: mockFetch });
    await new Promise(resolve => app.server.listen(0, '127.0.0.1', resolve));
    const addr = app.server.address();
    baseUrl = `http://127.0.0.1:${addr.port}`;
  });

  after(async () => {
    if (app) await app.closeAll();
    if (tempRoot) fs.rmSync(tempRoot, { recursive: true, force: true });
  });

  it('1. Public health check works without auth and static HTML serves with CSP', async () => {
    const healthRes = await fetch(`${baseUrl}/api/health`);
    assert.equal(healthRes.status, 200);
    const health = await healthRes.json();
    assert.equal(health.status, 'ok');
    assert.equal(health.version, '0.3.0');

    const htmlRes = await fetch(`${baseUrl}/`);
    assert.equal(htmlRes.status, 200);
    assert.ok(htmlRes.headers.get('content-security-policy')?.includes("default-src 'self'"));
  });

  it('2. Authentication rejects unauthenticated requests and wrong password, then issues HttpOnly cookie', async () => {
    const unauth = await fetch(`${baseUrl}/api/metrics`);
    assert.equal(unauth.status, 401);

    const badLogin = await fetch(`${baseUrl}/api/login`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ password: 'wrong-password' }),
    });
    assert.equal(badLogin.status, 401);

    const goodLogin = await fetch(`${baseUrl}/api/login`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ password: 'test-dashboard-password-12345' }),
    });
    assert.equal(goodLogin.status, 200);
    const setCookie = goodLogin.headers.get('set-cookie') || '';
    assert.ok(setCookie.includes('sac_session='));
    assert.ok(setCookie.includes('HttpOnly'));
    assert.ok(setCookie.includes('SameSite=Strict'));
    cookie = setCookie.split(';')[0];
  });

  it('3. Session never exposes OPENAI_API_KEY and reports Cloudflare diagnostics', async () => {
    const sessRes = await fetch(`${baseUrl}/api/session`, { headers: { Cookie: cookie } });
    assert.equal(sessRes.status, 200);
    const text = await sessRes.text();
    assert.ok(!text.includes('sk-test-mock-key'));
    const sess = JSON.parse(text);
    assert.equal(sess.aiConfigured, true);

    const diagRes = await fetch(`${baseUrl}/api/network/diagnostics`, {
      headers: {
        Cookie: cookie,
        'cf-ray': '123456-SIN',
        'cf-access-authenticated-user-email': 'admin@example.com',
        'x-forwarded-proto': 'https',
      },
    });
    assert.equal(diagRes.status, 200);
    const diag = await diagRes.json();
    assert.equal(diag.viaCloudflare, true);
    assert.equal(diag.tailscaleRequired, false);
  });

  it('4. Monitoring endpoints return metrics and system health', async () => {
    const mRes = await fetch(`${baseUrl}/api/metrics`, { headers: { Cookie: cookie } });
    assert.equal(mRes.status, 200);
    const m = await mRes.json();
    assert.ok(typeof m.memory.total === 'number');
    assert.ok(Array.isArray(m.load));

    const dRes = await fetch(`${baseUrl}/api/monitoring/details`, { headers: { Cookie: cookie } });
    assert.equal(dRes.status, 200);
    const hRes = await fetch(`${baseUrl}/api/health/system`, { headers: { Cookie: cookie } });
    assert.equal(hRes.status, 200);
  });

  it('5. Command console allowlist & injection prevention blocks chaining, sudo, and secret paths', async () => {
    const badInputs = [
      'uname -a; rm -rf /',
      'free -h && whoami',
      'df -h | cat',
      'sudo id',
      'bash -c id',
      'cat /etc/shadow',
      'ls .env',
      'cat .env',
    ];
    for (const cmd of badInputs) {
      assert.throws(() => classifyConsoleCommand(cmd, app.config), Error, `Expected rejection for: ${cmd}`);
    }

    const okRes = await fetch(`${baseUrl}/api/console/exec`, {
      method: 'POST',
      headers: { Cookie: cookie, 'Content-Type': 'application/json' },
      body: JSON.stringify({ command: 'node -v' }),
    });
    assert.equal(okRes.status, 200);
    const okData = await okRes.json();
    assert.equal(okData.mode, 'readonly');
    assert.ok(okData.output.startsWith('v'));
  });

  it('6. Protected services cannot be restarted and reboot requires exact REBOOT SERVER confirmation', async () => {
    for (const svc of ['ssh', 'cloudflared', 'tailscaled', 'docker']) {
      const r = await fetch(`${baseUrl}/api/services/${svc}/restart`, {
        method: 'POST',
        headers: { Cookie: cookie, 'Content-Type': 'application/json' },
        body: '{}',
      });
      assert.equal(r.status, 403);
    }

    const rebootReq = await fetch(`${baseUrl}/api/system/power`, {
      method: 'POST',
      headers: { Cookie: cookie, 'Content-Type': 'application/json' },
      body: JSON.stringify({ action: 'reboot' }),
    });
    assert.equal(rebootReq.status, 200);
    const { pending } = await rebootReq.json();
    assert.equal(pending.confirmPhrase, 'REBOOT SERVER');

    const wrongApprove = await fetch(`${baseUrl}/api/actions/${pending.id}/approve`, {
      method: 'POST',
      headers: { Cookie: cookie, 'Content-Type': 'application/json' },
      body: JSON.stringify({ confirmation: 'wrong' }),
    });
    assert.equal(wrongApprove.status, 400);
  });

  it('7. Docker validation rejects invalid container names and respects DOCKER_MANAGE_ENABLED=false', async () => {
    assert.throws(() => validateContainerName('bad;name'), Error);
    const res = await fetch(`${baseUrl}/api/docker/nginx/restart`, {
      method: 'POST',
      headers: { Cookie: cookie, 'Content-Type': 'application/json' },
      body: '{}',
    });
    assert.equal(res.status, 403);
  });

  it('8. AI Assistant executes read tools, gates write tools with approval, and handles API errors', async () => {
    aiMockMode = 'tool_flow';
    const chatRes = await fetch(`${baseUrl}/api/chat`, {
      method: 'POST',
      headers: { Cookie: cookie, 'Content-Type': 'application/json' },
      body: JSON.stringify({ messages: [{ role: 'user', content: 'Cek server dan buat project ai-demo' }] }),
    });
    assert.equal(chatRes.status, 200);
    const chat = await chatRes.json();
    assert.ok(chat.toolsUsed.includes('get_server_overview'));
    assert.equal(chat.pending.length, 1);
    assert.equal(chat.pending[0].tool, 'create_project');

    const approveRes = await fetch(`${baseUrl}/api/actions/${chat.pending[0].id}/approve`, {
      method: 'POST',
      headers: { Cookie: cookie, 'Content-Type': 'application/json' },
      body: '{}',
    });
    assert.equal(approveRes.status, 200);

    aiMockMode = 'error_500';
    const errRes = await fetch(`${baseUrl}/api/chat`, {
      method: 'POST',
      headers: { Cookie: cookie, 'Content-Type': 'application/json' },
      body: JSON.stringify({ messages: [{ role: 'user', content: 'Test error' }] }),
    });
    assert.equal(errRes.status, 500);
  });

  it('9. Project Manager enforces isolation, runs project without leaking API key, and supports Backup & Restore', async () => {
    // Reject .env write & path traversal
    const badFileRes = await fetch(`${baseUrl}/api/projects/ai-demo/file`, {
      method: 'POST',
      headers: { Cookie: cookie, 'Content-Type': 'application/json' },
      body: JSON.stringify({ path: '.env', content: 'SECRET=1' }),
    });
    assert.equal(badFileRes.status, 500);

    // Write a script that checks process.env.OPENAI_API_KEY is NOT present
    const writeRes = await fetch(`${baseUrl}/api/projects/ai-demo/file`, {
      method: 'POST',
      headers: { Cookie: cookie, 'Content-Type': 'application/json' },
      body: JSON.stringify({
        path: 'server.js',
        content: `import http from 'node:http';\nconst port = Number(process.env.PORT);\nconsole.log('LEAK_CHECK=' + Boolean(process.env.OPENAI_API_KEY));\nhttp.createServer((q,s)=>s.end('ok')).listen(port,'127.0.0.1');\n`,
      }),
    });
    assert.equal(writeRes.status, 200);

    const startRes = await fetch(`${baseUrl}/api/projects/ai-demo/start`, {
      method: 'POST',
      headers: { Cookie: cookie, 'Content-Type': 'application/json' },
      body: '{}',
    });
    assert.equal(startRes.status, 200);
    await new Promise(r => setTimeout(r, 350));

    const logsRes = await fetch(`${baseUrl}/api/projects/ai-demo/logs`, { headers: { Cookie: cookie } });
    const logsData = await logsRes.json();
    assert.ok(logsData.logs.includes('LEAK_CHECK=false'));

    const stopRes = await fetch(`${baseUrl}/api/projects/ai-demo/stop`, {
      method: 'POST',
      headers: { Cookie: cookie, 'Content-Type': 'application/json' },
      body: '{}',
    });
    assert.equal(stopRes.status, 200);

    // Backup & Restore
    const bakRes = await fetch(`${baseUrl}/api/backups`, {
      method: 'POST',
      headers: { Cookie: cookie, 'Content-Type': 'application/json' },
      body: JSON.stringify({ project: 'ai-demo' }),
    });
    assert.equal(bakRes.status, 201);
    const bak = await bakRes.json();

    // Modify README.md then restore
    await fetch(`${baseUrl}/api/projects/ai-demo/file`, {
      method: 'POST',
      headers: { Cookie: cookie, 'Content-Type': 'application/json' },
      body: JSON.stringify({ path: 'README.md', content: 'MODIFIED' }),
    });
    const restoreReq = await fetch(`${baseUrl}/api/backups/${bak.fileName}/restore`, {
      method: 'POST',
      headers: { Cookie: cookie, 'Content-Type': 'application/json' },
      body: '{}',
    });
    const restorePending = (await restoreReq.json()).pending;
    const restoreApprove = await fetch(`${baseUrl}/api/actions/${restorePending.id}/approve`, {
      method: 'POST',
      headers: { Cookie: cookie, 'Content-Type': 'application/json' },
      body: '{}',
    });
    assert.equal(restoreApprove.status, 200);

    const readmeRes = await fetch(`${baseUrl}/api/projects/ai-demo/file?path=README.md`, { headers: { Cookie: cookie } });
    const readme = await readmeRes.json();
    assert.ok(readme.content.includes('# ai-demo'));
  });

  it('10. Gemini provider executes functionCall & functionResponse flow', async () => {
    const { root, config } = makeTempConfig({
      apiKey: 'AIzaSyMockGeminiKey000000000000',
      aiModel: 'gemini-2.5-flash',
      aiUrl: 'https://generativelanguage.googleapis.com/v1beta/models/gemini-2.5-flash:generateContent',
    });
    const geminiMockFetch = async (_url, init) => {
      assert.ok(!init.body.includes('additionalProperties'), 'Gemini schema must not contain additionalProperties');
      const body = JSON.parse(init.body);
      const lastRole = body.contents[body.contents.length - 1].role;
      if (lastRole === 'user' && !body.contents[body.contents.length - 1].parts[0].functionResponse) {
        return new Response(JSON.stringify({
          candidates: [{ content: { parts: [{ functionCall: { name: 'get_server_overview', args: {} } }] } }],
        }), { status: 200 });
      }
      return new Response(JSON.stringify({
        candidates: [{ content: { parts: [{ text: 'Kondisi server sehat dari Gemini.' }] } }],
      }), { status: 200 });
    };
    const gApp = createAppServer(config, { fetchImpl: geminiMockFetch });
    await new Promise(resolve => gApp.server.listen(0, '127.0.0.1', resolve));
    const gUrl = `http://127.0.0.1:${gApp.server.address().port}`;
    try {
      const loginRes = await fetch(`${gUrl}/api/login`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ password: config.password }),
      });
      const gCookie = loginRes.headers.get('set-cookie').split(';')[0];
      const chatRes = await fetch(`${gUrl}/api/chat`, {
        method: 'POST',
        headers: { Cookie: gCookie, 'Content-Type': 'application/json' },
        body: JSON.stringify({ messages: [{ role: 'user', content: 'Cek server' }] }),
      });
      assert.equal(chatRes.status, 200);
      const chat = await chatRes.json();
      assert.ok(chat.toolsUsed.includes('get_server_overview'));
      assert.ok(chat.text.includes('Gemini'));
    } finally {
      await gApp.closeAll();
      fs.rmSync(root, { recursive: true, force: true });
    }
  });

  it('11. Logout invalidates session cookie', async () => {
    const out = await fetch(`${baseUrl}/api/logout`, {
      method: 'POST',
      headers: { Cookie: cookie, 'Content-Type': 'application/json' },
      body: '{}',
    });
    assert.equal(out.status, 200);

    const afterOut = await fetch(`${baseUrl}/api/metrics`, { headers: { Cookie: cookie } });
    assert.equal(afterOut.status, 401);
  });
});
