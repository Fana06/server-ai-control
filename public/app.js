const $ = (selector, root = document) => root.querySelector(selector);
const $$ = (selector, root = document) => [...root.querySelectorAll(selector)];
const state = { messages: [], metrics: [], authenticated: false, polling: null };
const THEME_KEY = 'server-ai-control-theme';
const THEME_OPTIONS = ['light', 'dark', 'midnight', 'system'];

function applyTheme(theme, persist = true) {
  const selected = THEME_OPTIONS.includes(theme) ? theme : 'light';
  document.documentElement.dataset.theme = selected;
  if (persist) {
    try { localStorage.setItem(THEME_KEY, selected); } catch { /* Storage may be unavailable in private mode. */ }
  }
  $$('[data-theme-choice]').forEach(button => {
    button.setAttribute('aria-pressed', String(button.dataset.themeChoice === selected));
  });
  const meta = $('meta[name="theme-color"]');
  if (meta) {
    const background = getComputedStyle(document.documentElement).getPropertyValue('--app-bg').trim();
    meta.setAttribute('content', background || '#f4f6fa');
  }
  if (state.metrics.length) requestAnimationFrame(drawChart);
}
function initThemePicker() {
  let savedTheme = 'light';
  try { savedTheme = localStorage.getItem(THEME_KEY) || 'light'; } catch { /* Use the light theme by default. */ }
  applyTheme(savedTheme, false);
  const toggle = $('#themeToggle');
  const menu = $('#themeMenu');
  if (!toggle || !menu) return;
  const closeMenu = () => { menu.hidden = true; toggle.setAttribute('aria-expanded', 'false'); };
  toggle.addEventListener('click', event => {
    event.stopPropagation();
    menu.hidden = !menu.hidden;
    toggle.setAttribute('aria-expanded', String(!menu.hidden));
  });
  $$('[data-theme-choice]', menu).forEach(button => button.addEventListener('click', () => {
    applyTheme(button.dataset.themeChoice);
    closeMenu();
  }));
  document.addEventListener('click', event => {
    if (!event.target.closest('#themePicker')) closeMenu();
  });
  document.addEventListener('keydown', event => {
    if (event.key === 'Escape') closeMenu();
  });
  const media = window.matchMedia?.('(prefers-color-scheme: dark)');
  media?.addEventListener?.('change', () => {
    if (document.documentElement.dataset.theme === 'system') applyTheme('system', false);
  });
}

function escapeHtml(value) {
  return String(value ?? '').replace(/[&<>"']/g, char => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' })[char]);
}
function formatBytes(bytes) {
  if (!Number.isFinite(bytes)) return '—';
  const units = ['B', 'KB', 'MB', 'GB', 'TB'];
  let value = bytes; let index = 0;
  while (value >= 1024 && index < units.length - 1) { value /= 1024; index++; }
  return `${value.toFixed(index > 1 ? 1 : 0)} ${units[index]}`;
}
function formatDuration(seconds) {
  const days = Math.floor(seconds / 86400);
  const hours = Math.floor((seconds % 86400) / 3600);
  const minutes = Math.floor((seconds % 3600) / 60);
  if (days) return `${days}d ${hours}h`;
  if (hours) return `${hours}h ${minutes}m`;
  return `${minutes}m`;
}
function timeAgo(date) {
  const seconds = Math.max(0, Math.floor((Date.now() - new Date(date).getTime()) / 1000));
  if (seconds < 60) return 'just now';
  if (seconds < 3600) return `${Math.floor(seconds / 60)}m ago`;
  if (seconds < 86400) return `${Math.floor(seconds / 3600)}h ago`;
  return `${Math.floor(seconds / 86400)}d ago`;
}
async function api(url, options = {}) {
  const response = await fetch(url, {
    ...options,
    headers: { ...(options.body ? { 'Content-Type': 'application/json' } : {}), ...(options.headers || {}) },
  });
  const data = await response.json().catch(() => ({}));
  if (response.status === 401) {
    showLogin();
    throw new Error(data.error || 'Sesi berakhir. Silakan login kembali.');
  }
  if (!response.ok) throw new Error(data.error || `Request gagal (${response.status}).`);
  return data;
}
function toast(message, type = 'normal') {
  const node = document.createElement('div');
  node.className = `toast ${type === 'error' ? 'error' : ''}`;
  node.textContent = message;
  $('#toastRoot').append(node);
  setTimeout(() => node.remove(), 3500);
}
function showLogin() {
  state.authenticated = false;
  clearInterval(state.polling);
  $('#appView').classList.add('hidden');
  $('#loginView').classList.remove('hidden');
  $('#password').focus();
}
function showApp() {
  state.authenticated = true;
  $('#loginView').classList.add('hidden');
  $('#appView').classList.remove('hidden');
  refreshAll();
  clearInterval(state.polling);
  state.polling = setInterval(refreshMetrics, 5000);
}
function setPage(name) {
  const titles = { overview: 'Server overview', assistant: 'AI Assistant', projects: 'Project workspace', services: 'Services & Docker', backups: 'Backup manager', activity: 'Activity log', settings: 'Settings & security' };
  $$('.page').forEach(el => el.classList.toggle('active', el.id === `page-${name}`));
  $$('.nav-item[data-page]').forEach(el => el.classList.toggle('active', el.dataset.page === name));
  $('#pageTitle').textContent = titles[name] || 'Server overview';
  $('#breadcrumbTitle').textContent = titles[name] || 'Overview';
  if (name === 'projects') refreshProjects();
  if (name === 'services') refreshServices();
  if (name === 'backups') refreshBackups();
  if (name === 'activity') refreshActivity();
  if (name === 'settings') refreshSettings();
  if (name === 'assistant') $('#chatInput').focus();
}

function updateMetricCard(data) {
  $('#cpuValue').textContent = data.cpuPercent.toFixed(1);
  $('#cpuBar').style.width = `${data.cpuPercent}%`;
  $('#cpuMeta').textContent = `${data.cpuCores} logical cores`;
  $('#ramValue').textContent = data.memory.percent.toFixed(1);
  $('#ramBar').style.width = `${data.memory.percent}%`;
  $('#ramMeta').textContent = `${formatBytes(data.memory.used)} / ${formatBytes(data.memory.total)}`;
  $('#diskValue').textContent = data.disk.percent.toFixed(1);
  $('#diskBar').style.width = `${data.disk.percent}%`;
  $('#diskMeta').textContent = `${formatBytes(data.disk.available)} available`;
  $('#diskDot').classList.toggle('warn', data.disk.percent >= 85);
  $('#uptimeValue').textContent = formatDuration(data.uptimeSeconds);
  $('#loadMeta').textContent = `Load ${data.load.map(n => n.toFixed(2)).join(' · ')}`;
  $('#sideHostname').textContent = data.hostname;
  $('#hostName').textContent = data.hostname;
  $('#hostOs').textContent = data.platform;
  $('#hostCpu').textContent = data.cpuModel;
  $('#hostCores').textContent = data.cpuCores;
  $('#hostLoad').textContent = data.load.map(n => n.toFixed(2)).join(' / ');
  $('#hostProcesses').textContent = data.processCount;
  $('#footerHost').textContent = `${data.hostname} · Private access`;
  $('#lastUpdated').textContent = `Updated ${new Date(data.collectedAt).toLocaleTimeString('id-ID', { hour: '2-digit', minute: '2-digit', second: '2-digit' })}`;
  state.metrics.push({ cpu: data.cpuPercent, ram: data.memory.percent });
  if (state.metrics.length > 32) state.metrics.shift();
  drawChart();
}
function drawChart() {
  const canvas = $('#resourceChart');
  if (!canvas) return;
  const rect = canvas.getBoundingClientRect();
  const width = Math.max(280, Math.floor(rect.width));
  const height = 170;
  const dpr = Math.min(window.devicePixelRatio || 1, 2);
  canvas.width = width * dpr;
  canvas.height = height * dpr;
  const ctx = canvas.getContext('2d');
  ctx.scale(dpr, dpr);
  ctx.clearRect(0, 0, width, height);
  const pad = { left: 4, right: 5, top: 12, bottom: 14 };
  const chartW = width - pad.left - pad.right;
  const chartH = height - pad.top - pad.bottom;
  const theme = getComputedStyle(document.documentElement);
  const gridColor = theme.getPropertyValue('--chart-grid').trim() || '#e9edf3';
  const cpuColor = theme.getPropertyValue('--chart-cpu').trim() || '#4569e8';
  const ramColor = theme.getPropertyValue('--chart-ram').trim() || '#8b6de0';
  ctx.strokeStyle = gridColor; ctx.lineWidth = 1;
  for (let i = 0; i <= 4; i++) {
    const y = pad.top + chartH * i / 4;
    ctx.beginPath(); ctx.moveTo(pad.left, y); ctx.lineTo(width - pad.right, y); ctx.stroke();
  }
  if (state.metrics.length < 2) {
    $('#chartEmpty').classList.remove('hidden');
    return;
  }
  $('#chartEmpty').classList.add('hidden');
  const drawLine = (key, color) => {
    ctx.beginPath();
    state.metrics.forEach((sample, index) => {
      const x = pad.left + chartW * index / (state.metrics.length - 1);
      const y = pad.top + chartH * (1 - Math.min(100, Math.max(0, sample[key])) / 100);
      if (index === 0) ctx.moveTo(x, y); else ctx.lineTo(x, y);
    });
    ctx.strokeStyle = color; ctx.lineWidth = 2.2; ctx.lineJoin = 'round'; ctx.lineCap = 'round'; ctx.stroke();
  };
  drawLine('ram', ramColor); drawLine('cpu', cpuColor);
}
async function refreshMetrics() {
  try {
    const data = await api('/api/metrics');
    updateMetricCard(data);
  } catch (error) { console.error(error); }
}
async function refreshServices() {
  try {
    const data = await api('/api/services');
    const rows = data.services.map(service => {
      const active = service.status === 'active';
      const action = service.controllable ? `<button class="mini-action" data-service-action="restart" data-service="${escapeHtml(service.name)}">Restart</button>` : '';
      return `<div class="table-service"><div><b>${escapeHtml(service.name)}</b><small>systemd service${service.controllable ? ' · allowlisted' : ' · protected/read-only'}</small></div><div class="service-right"><span class="service-status"><i class="${active ? '' : 'off'}"></i>${escapeHtml(service.status)}</span>${action}</div></div>`;
    }).join('');
    $('#servicesList').innerHTML = rows || '<div class="empty-state small">Tidak ada service yang dikonfigurasi.</div>';
    $('#servicePreview').innerHTML = data.services.slice(0, 4).map(service => `<div class="service-row"><span class="service-name">${escapeHtml(service.name)}</span><span class="service-status"><i class="${service.status === 'active' ? '' : 'off'}"></i>${escapeHtml(service.status)}</span></div>`).join('') || '<div class="empty-state small">No services.</div>';
  } catch (error) { $('#servicesList').textContent = error.message; }
  await refreshDocker();
}
async function refreshProjects() {
  try {
    const data = await api('/api/projects');
    const runtimeMap = Object.fromEntries((data.runtimes || []).map(r => [r.slug, r]));
    $('#projectCount').textContent = `${data.projects.length} PROJECT${data.projects.length === 1 ? '' : 'S'}`;
    if (!data.projects.length) {
      $('#projectsList').innerHTML = '<div class="empty-state"><div>▣</div><b>Belum ada project</b><p>Instruksikan AI untuk membuat project pertama kamu.</p><button class="text-button" data-goto="assistant">Open AI Assistant →</button></div>';
    } else {
      $('#projectsList').innerHTML = data.projects.map((project, index) => {
        const runtime = runtimeMap[project.slug] || { status: 'inactive', port: null };
        const active = runtime.status === 'active';
        return `<article class="project-card"><div class="project-item"><div class="project-icon">▣</div><div class="project-info"><b>${escapeHtml(project.name)}</b><small>${escapeHtml(project.path)}</small></div><span class="project-kind">${active ? 'RUNNING' : 'LOCAL'}</span></div><div class="project-card-meta"><span class="service-status"><i class="${active ? '' : 'off'}"></i>${active ? `Running · 127.0.0.1:${escapeHtml(runtime.port || '—')}` : escapeHtml(runtime.status || 'inactive')}</span><div class="project-actions"><button class="mini-action" data-project-files="${escapeHtml(project.slug)}">Files</button>${active ? `<button class="mini-action danger-action" data-project-stop="${escapeHtml(project.slug)}">Stop</button>` : `<button class="mini-action primary-mini" data-project-start="${escapeHtml(project.slug)}" data-port="${3100 + index}">Run</button>`}</div></div></article>`;
      }).join('');
    }
  } catch (error) { $('#projectsList').textContent = error.message; }
}
async function refreshDocker() {
  try {
    const data = await api('/api/docker');
    if (!data.enabled) {
      $('#dockerTag').textContent = 'DISABLED';
      $('#dockerList').innerHTML = '<div class="empty-state small"><b>Docker monitoring nonaktif</b><p>Aktifkan DOCKER_READ_ENABLED=true di .env lalu restart dashboard.</p></div>';
      return;
    }
    $('#dockerTag').textContent = 'ROOT HELPER · RESTRICTED';
    if (data.error) throw new Error(data.error);
    if (!data.containers.length) {
      $('#dockerList').innerHTML = '<div class="empty-state small"><p>Tidak ada container yang sedang berjalan.</p></div>';
      return;
    }
    $('#dockerList').innerHTML = data.containers.map(c => {
      const name = c.Names || c.Name || c.ID;
      const permitted = (data.allowed || []).includes(name);
      const status = String(c.Status || 'unknown');
      const running = status.toLowerCase().startsWith('up');
      const actions = permitted ? `${running ? `<button class="mini-action" data-docker-action="stop" data-container="${escapeHtml(name)}">Stop</button><button class="mini-action" data-docker-action="restart" data-container="${escapeHtml(name)}">Restart</button>` : `<button class="mini-action primary-mini" data-docker-action="start" data-container="${escapeHtml(name)}">Start</button>`}` : '<span class="tiny muted">read only</span>';
      return `<div class="table-service"><div><b>${escapeHtml(name)}</b><small>${escapeHtml(c.Image || 'image')} · ${escapeHtml(status)}</small></div><div class="service-right"><span class="tag ${running ? 'success' : ''}">${running ? 'RUNNING' : 'STOPPED'}</span>${actions}</div></div>`;
    }).join('');
  } catch (error) { $('#dockerList').textContent = error.message; }
}
async function refreshBackups() {
  try {
    const data = await api('/api/backups');
    if (!data.backups.length) { $('#backupsList').innerHTML = '<div class="empty-state small"><p>Belum ada backup. Buat backup source project pertama kamu.</p></div>'; return; }
    $('#backupsList').innerHTML = data.backups.map(item => `<div class="table-service"><div><b>${escapeHtml(item.name)}</b><small>${formatBytes(item.size)} · ${new Date(item.createdAt).toLocaleString('id-ID')}</small></div><a class="mini-action download-action" href="/api/backups/${encodeURIComponent(item.name)}/download">Download</a></div>`).join('');
  } catch (error) { $('#backupsList').textContent = error.message; }
}
async function refreshSettings() {
  try {
    const data = await api('/api/settings');
    $('#settingsAiTag').textContent = data.aiConfigured ? 'CONNECTED' : 'NOT CONFIGURED';
    $('#settingsAiTag').classList.toggle('success', data.aiConfigured);
    $('#settingsModel').textContent = data.model || 'Belum dikonfigurasi';
    $('#settingsKey').textContent = data.apiKeyStored ? 'Stored on server · hidden' : 'Not configured';
    $('#settingsEndpoint').textContent = data.endpoint;
    $('#aiStatus').textContent = data.aiConfigured ? `Connected · ${data.model}` : 'API key/model belum dikonfigurasi';
    $('#aiTag').textContent = data.aiConfigured ? 'CONNECTED' : 'NOT CONFIGURED';
    $('#aiTag').classList.toggle('success', data.aiConfigured);
  } catch (error) { toast(error.message, 'error'); }
}
async function showProjectFiles(slug) {
  $('#projectDialogTitle').textContent = slug;
  $('#projectFileList').innerHTML = '<p class="muted">Loading files…</p>';
  $('#projectFileContent').textContent = 'Pilih file dari daftar.';
  $('#previewFileName').textContent = 'Select a file';
  $('#projectDialog').showModal();
  try {
    const data = await api(`/api/projects/${encodeURIComponent(slug)}/files`);
    if (!data.files.length) { $('#projectFileList').innerHTML = '<p class="muted">Tidak ada source file yang bisa ditampilkan.</p>'; return; }
    $('#projectFileList').innerHTML = data.files.map(file => `<button class="file-entry" data-file-project="${escapeHtml(slug)}" data-file-path="${escapeHtml(file.path)}"><span>▤</span><span>${escapeHtml(file.path)}</span><small>${formatBytes(file.size)}</small></button>`).join('');
  } catch (error) { $('#projectFileList').textContent = error.message; }
}
async function readProjectFile(slug, filePath) {
  try {
    const data = await api(`/api/projects/${encodeURIComponent(slug)}/file?path=${encodeURIComponent(filePath)}`);
    $('#previewFileName').textContent = data.path;
    $('#projectFileContent').textContent = data.content;
    $('#previewFileSize').textContent = formatBytes(new Blob([data.content]).size);
  } catch (error) { $('#projectFileContent').textContent = error.message; }
}
async function refreshActivity() {
  try {
    const data = await api('/api/activity');
    if (!data.activity.length) {
      $('#activityList').innerHTML = '<div class="empty-state small"><p>Belum ada aktivitas.</p></div>';
      return;
    }
    $('#activityList').innerHTML = data.activity.map(item => {
      const label = item.event.replaceAll('.', ' ');
      const detail = item.summary || item.tool || item.error || item.ip || '';
      return `<div class="activity-item"><div class="activity-icon">◷</div><div><b>${escapeHtml(label)}</b><p>${escapeHtml(detail)}</p></div><time>${escapeHtml(timeAgo(item.at))}</time></div>`;
    }).join('');
  } catch (error) { $('#activityList').textContent = error.message; }
}
async function refreshAll() {
  await Promise.all([refreshMetrics(), refreshServices(), refreshProjects(), refreshBackups(), refreshSettings()]);
}

function appendMessage(role, content, pending = []) {
  const messages = $('#chatMessages');
  const wrapper = document.createElement('div');
  wrapper.className = `chat-message ${role === 'user' ? 'user-message' : 'assistant-message'}`;
  const avatar = document.createElement('div');
  avatar.className = 'message-avatar';
  avatar.textContent = role === 'user' ? 'FA' : '✳';
  const body = document.createElement('div');
  body.className = 'message-body';
  const label = document.createElement('b');
  label.textContent = role === 'user' ? 'You' : 'Server AI';
  const paragraph = document.createElement('p');
  paragraph.textContent = content;
  body.append(label, paragraph);
  for (const action of pending) body.append(createApprovalCard(action));
  wrapper.append(avatar, body);
  messages.append(wrapper);
  messages.scrollTop = messages.scrollHeight;
}
function createApprovalCard(action) {
  const card = document.createElement('div');
  card.className = 'pending-card';
  const title = document.createElement('b'); title.textContent = 'Approval required';
  const desc = document.createElement('p'); desc.textContent = action.summary;
  card.append(title, desc);
  if (action.argsPreview?.length) {
    for (const file of action.argsPreview) {
      const details = document.createElement('details'); details.className = 'approval-file'; details.open = true;
      const summary = document.createElement('summary'); summary.textContent = file.path;
      const preview = document.createElement('pre'); preview.textContent = file.content;
      details.append(summary, preview); card.append(details);
    }
  }
  const buttons = document.createElement('div'); buttons.className = 'pending-actions';
  const approve = document.createElement('button'); approve.className = 'approve'; approve.textContent = 'Approve action';
  const reject = document.createElement('button'); reject.className = 'reject'; reject.textContent = 'Reject';
  approve.addEventListener('click', () => handleApproval(action.id, 'approve', card));
  reject.addEventListener('click', () => handleApproval(action.id, 'reject', card));
  buttons.append(approve, reject); card.append(buttons);
  return card;
}
async function handleApproval(id, action, card) {
  const buttons = $$('button', card); buttons.forEach(button => button.disabled = true);
  try {
    const result = await api(`/api/actions/${id}/${action}`, { method: 'POST', body: '{}' });
    card.remove();
    const actionMessage = result.rejected ? 'Aksi dibatalkan sesuai pilihan kamu.' : `${result.message}\n${JSON.stringify(result.result, null, 2)}`;
    state.messages.push({ role: 'assistant', content: actionMessage });
    appendMessage('assistant', actionMessage);
    toast(result.message);
    refreshProjects(); refreshActivity(); refreshBackups(); refreshServices();
  } catch (error) {
    buttons.forEach(button => button.disabled = false);
    toast(error.message, 'error');
  }
}
async function sendChat(text) {
  const message = (text ?? $('#chatInput').value).trim();
  if (!message) return;
  $('#chatInput').value = '';
  $('#sendChat').disabled = true;
  state.messages.push({ role: 'user', content: message });
  appendMessage('user', message);
  const typing = document.createElement('div');
  typing.className = 'chat-message assistant-message';
  typing.innerHTML = '<div class="message-avatar">✳</div><div class="message-body"><b>Server AI</b><p>Analyzing request…</p></div>';
  $('#chatMessages').append(typing);
  $('#chatMessages').scrollTop = $('#chatMessages').scrollHeight;
  try {
    const result = await api('/api/chat', { method: 'POST', body: JSON.stringify({ messages: [...state.messages].slice(-12) }) });
    typing.remove();
    state.messages.push({ role: 'assistant', content: result.text });
    appendMessage('assistant', result.text, result.pending || []);
    refreshActivity();
  } catch (error) {
    typing.remove();
    appendMessage('assistant', `Tidak dapat memproses permintaan: ${error.message}`);
    toast(error.message, 'error');
  } finally { $('#sendChat').disabled = false; $('#chatInput').focus(); }
}

$('#loginForm').addEventListener('submit', async event => {
  event.preventDefault();
  $('#loginError').textContent = '';
  try {
    await api('/api/login', { method: 'POST', body: JSON.stringify({ password: $('#password').value }) });
    $('#password').value = '';
    showApp();
  } catch (error) { $('#loginError').textContent = error.message; }
});
$('#logoutBtn').addEventListener('click', async () => {
  try { await api('/api/logout', { method: 'POST', body: '{}' }); } catch {}
  showLogin();
});
$$('.nav-item[data-page]').forEach(button => button.addEventListener('click', () => setPage(button.dataset.page)));
document.addEventListener('click', event => {
  const goto = event.target.closest('[data-goto]');
  if (goto) setPage(goto.dataset.goto);
  const suggestion = event.target.closest('[data-prompt]');
  if (suggestion) { setPage('assistant'); sendChat(suggestion.dataset.prompt); }
});
$('#sendChat').addEventListener('click', () => sendChat());
$('#chatInput').addEventListener('keydown', event => {
  if (event.key === 'Enter' && !event.shiftKey) { event.preventDefault(); sendChat(); }
});
$('#newProjectBtn').addEventListener('click', () => {
  setPage('assistant');
  $('#chatInput').value = 'Bantu saya membuat project baru. Tanyakan dulu nama project dan jenisnya (Node.js API atau static website), lalu buatkan struktur awalnya.';
  $('#chatInput').focus();
});
$('#refreshServices').addEventListener('click', refreshServices);
$('#refreshActivity').addEventListener('click', refreshActivity);
$('#refreshBackups').addEventListener('click', refreshBackups);
$('#closeProjectDialog').addEventListener('click', () => $('#projectDialog').close());
$('#projectDialog').addEventListener('click', event => { if (event.target === $('#projectDialog')) $('#projectDialog').close(); });
$('#createBackupBtn').addEventListener('click', async () => {
  if (!confirm('Buat backup source project sekarang? File .env, dependency dan log dikecualikan.')) return;
  const button = $('#createBackupBtn'); button.disabled = true;
  try { const data = await api('/api/backups', { method: 'POST', body: '{}' }); toast(`Backup dibuat: ${data.name}`); await refreshBackups(); }
  catch (error) { toast(error.message, 'error'); }
  finally { button.disabled = false; }
});
$('#testAiBtn').addEventListener('click', async () => {
  const button = $('#testAiBtn'); button.disabled = true; button.textContent = 'Testing…';
  try { const result = await api('/api/ai-test', { method: 'POST', body: '{}' }); toast(`AI API OK · ${result.model}: ${result.response || 'connected'}`); }
  catch (error) { toast(error.message, 'error'); }
  finally { button.disabled = false; button.textContent = 'Test AI connection'; }
});
document.addEventListener('click', async event => {
  const fileButton = event.target.closest('[data-project-files]');
  if (fileButton) return showProjectFiles(fileButton.dataset.projectFiles);
  const fileEntry = event.target.closest('[data-file-project]');
  if (fileEntry) return readProjectFile(fileEntry.dataset.fileProject, fileEntry.dataset.filePath);
  const startButton = event.target.closest('[data-project-start]');
  if (startButton) {
    const slug = startButton.dataset.projectStart; const port = Number(startButton.dataset.port || 3101);
    if (!confirm(`Jalankan project ${slug} pada 127.0.0.1:${port}? Batas proses: 256 MiB RAM dan CPU 25%.`)) return;
    try { await api('/api/manage/project', { method: 'POST', body: JSON.stringify({ action: 'start', project: slug, port }) }); toast(`Project ${slug} dijalankan.`); refreshProjects(); }
    catch (error) { toast(error.message, 'error'); }
    return;
  }
  const stopButton = event.target.closest('[data-project-stop]');
  if (stopButton) {
    const slug = stopButton.dataset.projectStop; if (!confirm(`Hentikan runtime project ${slug}?`)) return;
    try { await api('/api/manage/project', { method: 'POST', body: JSON.stringify({ action: 'stop', project: slug }) }); toast(`Project ${slug} dihentikan.`); refreshProjects(); }
    catch (error) { toast(error.message, 'error'); }
    return;
  }
  const serviceButton = event.target.closest('[data-service-action]');
  if (serviceButton) {
    const action = serviceButton.dataset.serviceAction; const service = serviceButton.dataset.service;
    if (!confirm(`${action.toUpperCase()} service ${service}? Layanan yang sedang menggunakannya dapat terganggu.`)) return;
    try { await api('/api/manage/service', { method: 'POST', body: JSON.stringify({ action, service }) }); toast(`Service ${service} ${action} dikirim.`); refreshServices(); }
    catch (error) { toast(error.message, 'error'); }
    return;
  }
  const dockerButton = event.target.closest('[data-docker-action]');
  if (dockerButton) {
    const action = dockerButton.dataset.dockerAction; const container = dockerButton.dataset.container;
    if (!confirm(`${action.toUpperCase()} container ${container}?`)) return;
    try { await api('/api/manage/docker', { method: 'POST', body: JSON.stringify({ action, container }) }); toast(`Container ${container} ${action} berhasil.`); refreshDocker(); }
    catch (error) { toast(error.message, 'error'); }
  }
});
window.addEventListener('resize', drawChart);

initThemePicker();

(async function init() {
  try {
    const session = await fetch('/api/session', { cache: 'no-store' });
    if (session.ok) showApp(); else showLogin();
  } catch { showLogin(); }
})();
