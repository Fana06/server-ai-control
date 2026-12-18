import fs from 'node:fs';
import path from 'node:path';
import { getMetrics, getTopProcesses, analyzeDiskUsage } from './monitoring.js';
import { getServices, getServiceLogs } from './services.js';
import { listDocker, getDockerLogs } from './docker.js';
import { createProjectBackup, listBackups } from './backup.js';

export const READ_TOOLS = new Set([
  'get_server_overview',
  'get_top_processes',
  'analyze_disk_usage',
  'list_services',
  'get_service_logs',
  'list_docker_containers',
  'get_docker_logs',
  'list_projects',
  'get_project_files',
  'get_project_logs',
  'list_backups',
]);

export const WRITE_TOOLS = new Set([
  'create_project',
  'write_project_files',
  'install_project_dependencies',
  'start_project',
  'stop_project',
  'restart_project',
  'create_project_backup',
]);

export const AI_INSTRUCTIONS = `Kamu adalah Server AI, asisten administrator infrastruktur untuk server Debian 13.

Aturan keamanan dan operasional:
- Selalu gunakan tool read-only untuk memeriksa kondisi aktual server sebelum memberi diagnosis. Jangan mengarang metrik, status, atau isi log.
- Jangan pernah meminta, menebak, atau menampilkan password, API key, token, private key, atau isi file .env.
- Kamu TIDAK memiliki akses root shell, reboot, shutdown, firewall, atau hapus database/volume. Jangan pernah mengklaim bisa melakukannya secara otomatis.
- Semua aksi yang mengubah state (create_project, write_project_files, install_project_dependencies, start_project, stop_project, restart_project, create_project_backup) WAJIB melalui persetujuan eksplisit pengguna di dashboard.
- Lakukan maksimal satu aksi tulis per putaran tool.
- Jawab dalam bahasa Indonesia yang ringkas, terstruktur, dan jelas. Jika ada risiko disk penuh, RAM tinggi, atau error service, beri peringatan terlebih dahulu.`;

export function toolDefinitions(config) {
  return [
    { type: 'function', name: 'get_server_overview', description: 'Baca CPU, RAM, swap, disk, network traffic, uptime, load average, temperatur, dan jumlah proses.', parameters: { type: 'object', properties: {}, additionalProperties: false } },
    { type: 'function', name: 'get_top_processes', description: 'Lihat daftar proses dengan penggunaan CPU dan RAM tertinggi.', parameters: { type: 'object', properties: {}, additionalProperties: false } },
    { type: 'function', name: 'analyze_disk_usage', description: 'Periksa mount filesystem dan ukuran direktori utama (workspace, backup, /var/log, /tmp).', parameters: { type: 'object', properties: {}, additionalProperties: false } },
    { type: 'function', name: 'list_services', description: 'Lihat status service systemd dalam allowlist.', parameters: { type: 'object', properties: {}, additionalProperties: false } },
    { type: 'function', name: 'get_service_logs', description: 'Baca log journal terbaru untuk service yang diizinkan.', parameters: { type: 'object', properties: { service: { type: 'string', enum: config.services } }, required: ['service'], additionalProperties: false } },
    { type: 'function', name: 'list_docker_containers', description: 'Lihat container Docker dan resource usage-nya (jika DOCKER_READ_ENABLED=true).', parameters: { type: 'object', properties: {}, additionalProperties: false } },
    { type: 'function', name: 'get_docker_logs', description: 'Baca log container Docker tertentu.', parameters: { type: 'object', properties: { container: { type: 'string' } }, required: ['container'], additionalProperties: false } },
    { type: 'function', name: 'list_projects', description: 'Daftar project di workspace beserta template, port, dan status runtime.', parameters: { type: 'object', properties: {}, additionalProperties: false } },
    { type: 'function', name: 'get_project_files', description: 'Daftar file dalam sebuah project.', parameters: { type: 'object', properties: { project: { type: 'string' } }, required: ['project'], additionalProperties: false } },
    { type: 'function', name: 'get_project_logs', description: 'Baca log runtime sebuah project untuk menganalisis error.', parameters: { type: 'object', properties: { project: { type: 'string' } }, required: ['project'], additionalProperties: false } },
    { type: 'function', name: 'list_backups', description: 'Lihat daftar backup project yang tersimpan.', parameters: { type: 'object', properties: {}, additionalProperties: false } },
    { type: 'function', name: 'create_project', description: 'Buat project baru dari template aman (membutuhkan persetujuan pengguna).', parameters: { type: 'object', properties: { name: { type: 'string' }, template: { type: 'string', enum: ['node-api', 'express-api', 'static-web', 'python-app'] } }, required: ['name', 'template'], additionalProperties: false } },
    { type: 'function', name: 'write_project_files', description: 'Tulis atau perbarui maksimal 8 file source di workspace project (membutuhkan persetujuan pengguna).', parameters: { type: 'object', properties: { project: { type: 'string' }, files: { type: 'array', items: { type: 'object', properties: { path: { type: 'string' }, content: { type: 'string' } }, required: ['path', 'content'], additionalProperties: false } } }, required: ['project', 'files'], additionalProperties: false } },
    { type: 'function', name: 'install_project_dependencies', description: 'Install dependency project (npm install --ignore-scripts atau pip install) dengan persetujuan pengguna.', parameters: { type: 'object', properties: { project: { type: 'string' } }, required: ['project'], additionalProperties: false } },
    { type: 'function', name: 'start_project', description: 'Jalankan project di port terisolasi (membutuhkan persetujuan pengguna).', parameters: { type: 'object', properties: { project: { type: 'string' } }, required: ['project'], additionalProperties: false } },
    { type: 'function', name: 'stop_project', description: 'Hentikan project yang sedang berjalan (membutuhkan persetujuan pengguna).', parameters: { type: 'object', properties: { project: { type: 'string' } }, required: ['project'], additionalProperties: false } },
    { type: 'function', name: 'restart_project', description: 'Restart project (membutuhkan persetujuan pengguna).', parameters: { type: 'object', properties: { project: { type: 'string' } }, required: ['project'], additionalProperties: false } },
    { type: 'function', name: 'create_project_backup', description: 'Buat arsip backup project (membutuhkan persetujuan pengguna).', parameters: { type: 'object', properties: { project: { type: 'string' } }, required: ['project'], additionalProperties: false } },
  ];
}

export function extractOutputText(response) {
  if (typeof response?.output_text === 'string' && response.output_text.trim()) {
    return response.output_text.trim();
  }
  const parts = [];
  for (const item of response?.output || []) {
    if (item.type === 'message') {
      for (const content of item.content || []) {
        if (content.type === 'output_text' && content.text) parts.push(content.text);
      }
    }
  }
  return parts.join('\n').trim();
}

export function actionSummary(name, args) {
  switch (name) {
    case 'create_project': return `Buat project "${args.name}" dengan template ${args.template}.`;
    case 'write_project_files': return `Tulis/perbarui ${Array.isArray(args.files) ? args.files.length : 0} file pada project "${args.project}".`;
    case 'install_project_dependencies': return `Install dependencies pada project "${args.project}".`;
    case 'start_project': return `Jalankan project "${args.project}".`;
    case 'stop_project': return `Hentikan project "${args.project}".`;
    case 'restart_project': return `Restart project "${args.project}".`;
    case 'create_project_backup': return `Buat backup untuk project "${args.project}".`;
    default: return `Jalankan aksi ${name}.`;
  }
}

export function createAiService(config, security, projectManager, fetchImpl = globalThis.fetch) {
  let lastAiError = null;
  let lastAiSuccessAt = null;

  function loadHistory() {
    try {
      if (fs.existsSync(config.chatHistoryFile)) {
        const parsed = JSON.parse(fs.readFileSync(config.chatHistoryFile, 'utf8'));
        return Array.isArray(parsed) ? parsed.slice(-24) : [];
      }
    } catch {}
    return [];
  }

  function saveHistory(messages) {
    try {
      fs.mkdirSync(path.dirname(config.chatHistoryFile), { recursive: true, mode: 0o700 });
      const clean = messages.slice(-24).map(m => ({
        role: m.role === 'assistant' ? 'assistant' : 'user',
        content: String(m.content || '').slice(0, 8000),
        at: m.at || new Date().toISOString(),
      }));
      fs.writeFileSync(config.chatHistoryFile, JSON.stringify(clean, null, 2), { mode: 0o600 });
    } catch {}
  }

  function clearHistory() {
    try {
      if (fs.existsSync(config.chatHistoryFile)) fs.unlinkSync(config.chatHistoryFile);
    } catch {}
  }

  async function executeReadTool(name, args) {
    switch (name) {
      case 'get_server_overview': return await getMetrics();
      case 'get_top_processes': return await getTopProcesses(12);
      case 'analyze_disk_usage': return await analyzeDiskUsage(config);
      case 'list_services': return await getServices(config);
      case 'get_service_logs': return await getServiceLogs(config, String(args.service || ''));
      case 'list_docker_containers': return await listDocker(config);
      case 'get_docker_logs': return await getDockerLogs(config, String(args.container || ''));
      case 'list_projects': return await projectManager.listProjects();
      case 'get_project_files': return await projectManager.listProjectFiles(String(args.project || ''));
      case 'get_project_logs': return await projectManager.getProjectLogs(String(args.project || ''));
      case 'list_backups': return await listBackups(config);
      default: throw new Error('Read tool tidak dikenal.');
    }
  }

  async function executeWriteTool(tool, args) {
    switch (tool) {
      case 'create_project': return await projectManager.createProject(args);
      case 'write_project_files': return await projectManager.writeProjectFiles(args);
      case 'install_project_dependencies': return await projectManager.installDependencies(args);
      case 'start_project': return await projectManager.startProject(args.project);
      case 'stop_project': return await projectManager.stopProject(args.project);
      case 'restart_project': return await projectManager.restartProject(args.project);
      case 'create_project_backup': return await createProjectBackup(config, args.project);
      default: throw new Error('Aksi AI tidak diizinkan.');
    }
  }

  function detectProvider() {
    if (config.aiProvider === 'gemini') return 'gemini';
    if (config.aiProvider === 'openai') return 'openai';
    if (String(config.aiUrl || '').includes('generativelanguage.googleapis.com')) return 'gemini';
    if (String(config.apiKey || '').startsWith('AIza')) return 'gemini';
    if (String(config.aiModel || '').startsWith('gemini-')) return 'gemini';
    return 'openai';
  }

  function stripAdditionalProperties(schema) {
    if (!schema || typeof schema !== 'object') return schema;
    if (Array.isArray(schema)) return schema.map(stripAdditionalProperties);
    const out = {};
    for (const [k, v] of Object.entries(schema)) {
      if (k === 'additionalProperties') continue;
      out[k] = stripAdditionalProperties(v);
    }
    return out;
  }

  async function callGemini(normalized, sessionId, pending, toolsUsed) {
    const base = String(config.aiUrl || '').includes('generativelanguage.googleapis.com')
      ? config.aiUrl.replace(/\/+$/, '')
      : `https://generativelanguage.googleapis.com/v1beta/models/${encodeURIComponent(config.aiModel)}:generateContent`;

    const functionDeclarations = toolDefinitions(config).map(t => ({
      name: t.name,
      description: t.description,
      parameters: stripAdditionalProperties(t.parameters),
    }));

    const contents = normalized.map(m => ({
      role: m.role === 'assistant' ? 'model' : 'user',
      parts: [{ text: m.content }],
    }));

    let responseText = '';
    for (let round = 0; round < 5; round++) {
      const requestBody = {
        systemInstruction: { parts: [{ text: AI_INSTRUCTIONS }] },
        contents,
        tools: [{ functionDeclarations }],
        generationConfig: { maxOutputTokens: config.aiMaxTokens },
      };

      const response = await fetchImpl(base, {
        method: 'POST',
        headers: {
          'x-goog-api-key': config.apiKey,
          'Content-Type': 'application/json',
        },
        body: JSON.stringify(requestBody),
        signal: AbortSignal.timeout(config.aiTimeoutMs),
      });

      const payload = await response.json().catch(() => ({}));
      if (!response.ok) {
        const msg = payload?.error?.message || `Gemini API gagal (HTTP ${response.status}).`;
        throw new Error(msg);
      }

      const candidateParts = payload?.candidates?.[0]?.content?.parts || [];
      const textParts = candidateParts.filter(p => typeof p.text === 'string').map(p => p.text);
      if (textParts.length) responseText = textParts.join('\n').trim();

      const calls = candidateParts.filter(p => p.functionCall).map(p => p.functionCall);
      if (!calls.length) break;

      contents.push({ role: 'model', parts: candidateParts });
      const responseParts = [];

      for (const call of calls) {
        const args = call.args && typeof call.args === 'object' ? call.args : {};
        if (WRITE_TOOLS.has(call.name)) {
          const summary = actionSummary(call.name, args);
          const action = security.registerPendingAction({
            sessionId,
            tool: call.name,
            args,
            summary,
            risk: 'medium',
            source: 'ai',
          });
          pending.push({
            id: action.id,
            summary: action.summary,
            tool: call.name,
            argsPreview: call.name === 'write_project_files'
              ? (args.files || []).slice(0, 8).map(f => ({ path: String(f.path || '').slice(0, 180), content: String(f.content || '') }))
              : undefined,
          });
        } else if (READ_TOOLS.has(call.name)) {
          toolsUsed.push(call.name);
          const result = await executeReadTool(call.name, args);
          responseParts.push({
            functionResponse: {
              name: call.name,
              response: { result },
            },
          });
        } else {
          responseParts.push({
            functionResponse: {
              name: call.name,
              response: { error: 'Tool tidak diizinkan.' },
            },
          });
        }
      }

      if (pending.length || !responseParts.length) break;
      contents.push({ role: 'user', parts: responseParts });
    }

    return responseText;
  }

  async function callAi(messages, sessionId) {
    if (!config.apiKey || !config.aiModel) {
      throw new Error('Integrasi AI belum dikonfigurasi. Isi OPENAI_API_KEY (atau GEMINI_API_KEY) dan AI_MODEL pada file .env.');
    }

    const pending = [];
    const normalized = messages.slice(-12).map(m => ({
      role: m.role === 'assistant' ? 'assistant' : 'user',
      content: String(m.content || '').slice(0, 8000),
    }));
    const toolsUsed = [];

    try {
      let responseText = '';
      if (detectProvider() === 'gemini') {
        responseText = await callGemini(normalized, sessionId, pending, toolsUsed);
      } else {
        let input = normalized;
        let previousResponseId = null;

        for (let round = 0; round < 5; round++) {
          const requestBody = {
            model: config.aiModel,
            instructions: AI_INSTRUCTIONS,
            input,
            tools: toolDefinitions(config),
            max_output_tokens: config.aiMaxTokens,
            store: true,
          };
          if (previousResponseId) requestBody.previous_response_id = previousResponseId;

          const response = await fetchImpl(config.aiUrl, {
            method: 'POST',
            headers: {
              Authorization: `Bearer ${config.apiKey}`,
              'Content-Type': 'application/json',
            },
            body: JSON.stringify(requestBody),
            signal: AbortSignal.timeout(config.aiTimeoutMs),
          });

          const payload = await response.json().catch(() => ({}));
          if (!response.ok) {
            const msg = payload?.error?.message || `AI API gagal (HTTP ${response.status}).`;
            throw new Error(msg);
          }

          responseText = extractOutputText(payload);
          previousResponseId = payload.id || previousResponseId;
          const calls = (payload.output || []).filter(item => item.type === 'function_call');
          if (!calls.length) break;

          const outputs = [];
          for (const call of calls) {
            let args;
            try {
              args = JSON.parse(call.arguments || '{}');
            } catch {
              throw new Error('AI menghasilkan argumen tool yang tidak valid.');
            }

            if (WRITE_TOOLS.has(call.name)) {
              const summary = actionSummary(call.name, args);
              const action = security.registerPendingAction({
                sessionId,
                tool: call.name,
                args,
                summary,
                risk: 'medium',
                source: 'ai',
                responseId: payload.id,
                callId: call.call_id,
              });
              pending.push({
                id: action.id,
                summary: action.summary,
                tool: call.name,
                argsPreview: call.name === 'write_project_files'
                  ? (args.files || []).slice(0, 8).map(f => ({ path: String(f.path || '').slice(0, 180), content: String(f.content || '') }))
                  : undefined,
              });
            } else if (READ_TOOLS.has(call.name)) {
              toolsUsed.push(call.name);
              const result = await executeReadTool(call.name, args);
              outputs.push({
                type: 'function_call_output',
                call_id: call.call_id,
                output: JSON.stringify(result).slice(0, 20_000),
              });
            } else {
              outputs.push({
                type: 'function_call_output',
                call_id: call.call_id,
                output: JSON.stringify({ error: 'Tool tidak diizinkan.' }),
              });
            }
          }

          if (pending.length || !outputs.length) break;
          input = outputs;
        }
      }

      lastAiError = null;
      lastAiSuccessAt = new Date().toISOString();
      const finalText = responseText || (pending.length
        ? 'Saya menyiapkan tindakan berikut. Periksa detailnya, lalu setujui sebelum dijalankan.'
        : 'Selesai memeriksa server.');

      saveHistory([...normalized, { role: 'assistant', content: finalText }]);
      return { text: finalText, pending, toolsUsed };
    } catch (error) {
      const msg = error.name === 'TimeoutError'
        ? `Permintaan AI timeout setelah ${Math.round(config.aiTimeoutMs / 1000)} detik.`
        : error.message;
      lastAiError = { message: msg, at: new Date().toISOString() };
      throw new Error(msg);
    }
  }

  function getStatus() {
    return {
      configured: Boolean(config.apiKey && config.aiModel),
      provider: detectProvider(),
      model: config.aiModel || null,
      endpoint: config.aiUrl,
      timeoutMs: config.aiTimeoutMs,
      maxTokens: config.aiMaxTokens,
      lastSuccessAt: lastAiSuccessAt,
      lastError: lastAiError,
    };
  }

  return {
    callAi,
    executeWriteTool,
    loadHistory,
    saveHistory,
    clearHistory,
    getStatus,
  };
}
