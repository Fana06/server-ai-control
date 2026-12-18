const $ = (s, root = document) => root.querySelector(s);
const $$ = (s, root = document) => [...root.querySelectorAll(s)];

const state = {
  messages: [],
  metrics: [],
  authenticated: false,
  polling: null,
  session: null,
  consoleHistory: [],
  consoleHistoryIdx: -1,
  projects: [],
};

function escapeHtml(value) {
  return String(value ?? '').replace(/[&<>"']/g, ch => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' })[ch]);
}

function formatBytes(bytes) {
  if (!Number.isFinite(bytes)) return '—';
  const units = ['B', 'KB', 'MB', 'GB', 'TB'];
  let val = bytes;
  let idx = 0;
  while (val >= 1024 && idx < units.length - 1) { val /= 1024; idx++; }
  return `${val.toFixed(idx > 1 ? 1 : 0)} ${units[idx]}`;
}

function formatDuration(seconds) {
  const d = Math.floor(seconds / 86400);
  const h = Math.floor((seconds % 86400) / 3600);
  const m = Math.floor((seconds % 3600) / 60);
  if (d) return `${d}d ${h}h`;
  if (h) return `${h}h ${m}m`;
  return `${m}m`;
}

function timeAgo(date) {
  const sec = Math.max(0, Math.floor((Date.now() - new Date(date).getTime()) / 1000));
  if (sec < 60) return 'just now';
  if (sec < 3600) return `${Math.floor(sec / 60)}m ago`;
  if (sec < 86400) return `${Math.floor(sec / 3600)}h ago`;
  return `${Math.floor(sec / 86400)}d ago`;
}

async function api(url, options = {}) {
  const res = await fetch(url, {
    ...options,
    headers: { ...(options.body ? { 'Content-Type': 'application/json' } : {}), ...(options.headers || {}) },
  });
  const data = await res.json().catch(() => ({}));
  if (res.status === 401) {
    showLogin();
    throw new Error(data.error || 'Sesi berakhir. Silakan login kembali.');
  }
  if (!res.ok) throw new Error(data.error || `Request gagal (${res.status}).`);
  return data;
}

function toast(message, type = 'normal') {
  const node = document.createElement('div');
  node.className = `toast ${type === 'error' ? 'error' : ''}`;
  node.textContent = message;
  $('#toastRoot').append(node);
  setTimeout(() => node.remove(), 3800);
}

/* Theme Management */
function applyTheme(theme) {
  localStorage.setItem('sac_theme', theme);
  let effective = theme;
  if (theme === 'system') {
    effective = window.matchMedia('(prefers-color-scheme: dark)').matches ? 'dark' : 'light';
  }
  document.documentElement.setAttribute('data-theme', effective);
  if ($('#themeSelect')) $('#themeSelect').value = theme;
}

function initTheme() {
  const saved = localStorage.getItem('sac_theme') || 'light';
  applyTheme(saved);
  window.matchMedia('(prefers-color-scheme: dark)').addEventListener('change', () => {
    if ((localStorage.getItem('sac_theme') || 'light') === 'system') applyTheme('system');
  });
}

/* Modal Helpers */
function openModal(title, bodyEl, footerButtons = []) {
  $('#modalTitle').textContent = title;
  const body = $('#modalBody');
  const footer = $('#modalFooter');
  body.innerHTML = '';
  footer.innerHTML = '';
  if (typeof bodyEl === 'string') body.innerHTML = bodyEl;
  else body.append(bodyEl);
  for (const btn of footerButtons) {
    const b = document.createElement('button');
    b.className = `button ${btn.variant || 'subtle'}`;
    b.textContent = btn.label;
    b.addEventListener('click', () => btn.onClick(b));
    footer.append(b);
  }
  $('#modalBackdrop').classList.remove('hidden');
}

function closeModal() {
  $('#modalBackdrop').classList.add('hidden');
}

function showPendingApprovalModal(pending, onDone) {
  const wrap = document.createElement('div');
  const p = document.createElement('p');
  p.textContent = pending.summary;
  wrap.append(p);

  if (pending.risk === 'critical' || pending.risk === 'high') {
    const warn = document.createElement('div');
    warn.className = 'security-note';
    warn.innerHTML = `<b>Risiko ${escapeHtml(pending.risk.toUpperCase())}</b><p>Pastikan kamu memahami dampak tindakan ini sebelum menyetujui. Aktivitas akan dicatat ke audit log.</p>`;
    wrap.append(warn);
  }

  let confirmInput = null;
  if (pending.confirmPhrase) {
    const field = document.createElement('div');
    field.className = 'form-field mt-12';
    const label = document.createElement('label');
    label.textContent = `Ketik "${pending.confirmPhrase}" untuk mengonfirmasi:`;
    confirmInput = document.createElement('input');
    confirmInput.type = 'text';
    confirmInput.placeholder = pending.confirmPhrase;
    field.append(label, confirmInput);
    wrap.append(field);
  }

  openModal('Konfirmasi Tindakan', wrap, [
    {
      label: 'Batal',
      variant: 'subtle',
      onClick: async () => {
        try { await api(`/api/actions/${pending.id}/reject`, { method: 'POST', body: '{}' }); } catch {}
        closeModal();
        toast('Tindakan dibatalkan.');
      },
    },
    {
      label: 'Setujui & Jalankan',
      variant: pending.risk === 'critical' ? 'danger' : 'primary',
      onClick: async btn => {
        btn.disabled = true;
        try {
          const result = await api(`/api/actions/${pending.id}/approve`, {
            method: 'POST',
            body: JSON.stringify({ confirmation: confirmInput ? confirmInput.value : '' }),
          });
          closeModal();
          toast(result.message || 'Berhasil dijalankan.');
          if (onDone) onDone(result);
        } catch (error) {
          btn.disabled = false;
          toast(error.message, 'error');
        }
      },
    },
  ]);
}

/* Auth & Navigation */
function showLogin() {
  state.authenticated = false;
  state.messages = [];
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
  const titles = {
    overview: 'Server overview',
    assistant: 'AI Assistant',
    console: 'Command Console',
    projects: 'Project Manager',
    docker: 'Docker Engine',
    services: 'Systemd Services',
    monitoring: 'Deep Monitoring',
    backup: 'Backup & Restore',
    activity: 'Activity Logs',
    settings: 'Settings & Security',
  };
  $$('.page').forEach(el => el.classList.toggle('active', el.id === `page-${name}`));
  $$('.nav-item[data-page]').forEach(el => el.classList.toggle('active', el.dataset.page === name));
  $('#pageTitle').textContent = titles[name] || 'Server overview';
  $('#breadcrumbTitle').textContent = titles[name] || 'Overview';
  $('#sidebar').classList.remove('open');
  $('#sidebarBackdrop').classList.add('hidden');

  if (name === 'projects') refreshProjects();
  if (name === 'services') refreshServices();
  if (name === 'docker') refreshDocker();
  if (name === 'monitoring') refreshMonitoring();
  if (name === 'backup') refreshBackups();
  if (name === 'activity') refreshActivity();
  if (name === 'settings') refreshDiagnostics();
  if (name === 'assistant') { loadChatHistory(); $('#chatInput').focus(); }
  if (name === 'console') $('#consoleInput').focus();
}

/* Overview & Metrics */
function updateMetricCard(data) {
  $('#cpuValue').textContent = data.cpuPercent.toFixed(1);
  $('#cpuBar').style.width = `${data.cpuPercent}%`;
  $('#cpuMeta').textContent = `${data.cpuCores} logical cores`;

  $('#ramValue').textContent = data.memory.percent.toFixed(1);
  $('#ramBar').style.width = `${data.memory.percent}%`;
  $('#ramMeta').textContent = `${formatBytes(data.memory.used)} / ${formatBytes(data.memory.total)}`;
  $('#swapMeta').textContent = data.swap?.total ? `Swap ${data.swap.percent}%` : 'Swap N/A';

  $('#diskValue').textContent = data.disk.percent.toFixed(1);
  $('#diskBar').style.width = `${data.disk.percent}%`;
  $('#diskMeta').textContent = `${formatBytes(data.disk.available)} available`;
  $('#diskDot').classList.toggle('warn', data.disk.percent >= 85);

  $('#uptimeValue').textContent = formatDuration(data.uptimeSeconds);
  $('#tempMeta').textContent = data.temperature ? `Temp: ${data.temperature.celsius}°C` : 'Temp: N/A';
  $('#loadMeta').textContent = `Load ${data.load.map(n => n.toFixed(2)).join(' · ')}`;

  $('#sideHostname').textContent = data.hostname;
  $('#hostName').textContent = data.hostname;
  $('#hostOs').textContent = data.platform;
  $('#hostCpu').textContent = data.cpuModel;
  $('#hostCores').textContent = data.cpuCores;
  $('#hostLoad').textContent = data.load.map(n => n.toFixed(2)).join(' / ');
  $('#hostProcesses').textContent = data.processCount;
  $('#netRateMeta').textContent = `Net RX ${formatBytes(data.network?.rxRateBps || 0)}/s · TX ${formatBytes(data.network?.txRateBps || 0)}/s`;
  $('#footerHost').textContent = `${data.hostname} · Localhost + Cloudflare Tunnel`;
  $('#lastUpdated').textContent = `Updated ${new Date(data.collectedAt).toLocaleTimeString('id-ID', { hour: '2-digit', minute: '2-digit', second: '2-digit' })}`;

  state.metrics.push({ cpu: data.cpuPercent, ram: data.memory.percent });
  if (state.metrics.length > 32) state.metrics.shift();
  drawChart();
}

function drawChart() {
  const canvas = $('#resourceChart');
  if (!canvas) return;
  const rect = canvas.getBoundingClientRect();
  const width = Math.max(260, Math.floor(rect.width));
  const height = 170;
  const dpr = Math.min(window.devicePixelRatio || 1, 2);
  canvas.width = width * dpr;
  canvas.height = height * dpr;
  const ctx = canvas.getContext('2d');
  ctx.scale(dpr, dpr);
  ctx.clearRect(0, 0, width, height);

  const pad = { left: 32, right: 6, top: 12, bottom: 14 };
  const chartW = width - pad.left - pad.right;
  const chartH = height - pad.top - pad.bottom;
  ctx.strokeStyle = 'rgba(148, 163, 184, 0.18)';
  ctx.fillStyle = 'rgba(148, 163, 184, 0.65)';
  ctx.font = '10px Inter, system-ui, sans-serif';
  ctx.textBaseline = 'middle';
  ctx.lineWidth = 1;
  for (let i = 0; i <= 4; i++) {
    const y = pad.top + chartH * i / 4;
    ctx.beginPath(); ctx.moveTo(pad.left, y); ctx.lineTo(width - pad.right, y); ctx.stroke();
    if (i % 2 === 0) ctx.fillText(`${100 - i * 25}%`, 2, y);
  }
  if (state.metrics.length < 2) {
    $('#chartEmpty').classList.remove('hidden');
    return;
  }
  $('#chartEmpty').classList.add('hidden');
  const drawLine = (key, color, fillRgba) => {
    const pts = state.metrics.map((sample, index) => ({
      x: pad.left + chartW * index / (state.metrics.length - 1),
      y: pad.top + chartH * (1 - Math.min(100, Math.max(0, sample[key])) / 100),
    }));
    const grad = ctx.createLinearGradient(0, pad.top, 0, pad.top + chartH);
    grad.addColorStop(0, fillRgba);
    grad.addColorStop(1, 'rgba(0,0,0,0)');
    ctx.beginPath();
    pts.forEach((p, i) => (i === 0 ? ctx.moveTo(p.x, p.y) : ctx.lineTo(p.x, p.y)));
    ctx.lineTo(pts[pts.length - 1].x, pad.top + chartH);
    ctx.lineTo(pts[0].x, pad.top + chartH);
    ctx.closePath();
    ctx.fillStyle = grad;
    ctx.fill();

    ctx.beginPath();
    pts.forEach((p, i) => (i === 0 ? ctx.moveTo(p.x, p.y) : ctx.lineTo(p.x, p.y)));
    ctx.strokeStyle = color; ctx.lineWidth = 2.2; ctx.lineJoin = 'round'; ctx.lineCap = 'round'; ctx.stroke();
  };
  drawLine('ram', '#8b5cf6', 'rgba(139, 92, 246, 0.16)');
  drawLine('cpu', '#3b6ff5', 'rgba(59, 111, 245, 0.18)');
}

async function refreshMetrics() {
  try {
    const data = await api('/api/metrics');
    updateMetricCard(data);
  } catch {}
}

/* Services */
async function refreshServices() {
  try {
    const data = await api('/api/services');
    $('#servicePreview').innerHTML = data.services.slice(0, 5).map(s =>
      `<div class="service-row"><span class="service-name">${escapeHtml(s.name)}</span><span class="service-status"><i class="${s.status === 'active' ? '' : 'off'}"></i>${escapeHtml(s.status)}</span></div>`
    ).join('') || '<div class="empty-state">No services configured.</div>';

    $('#servicesList').innerHTML = data.services.map(s => {
      const active = s.status === 'active';
      const canRestart = !s.protected || s.name === 'server-ai-control';
      return `<div class="table-service">
        <div>
          <b>${escapeHtml(s.name)} ${s.protected ? '<span class="tag">PROTECTED</span>' : ''}</b>
          <small class="muted">${escapeHtml(s.subState || 'systemd unit')}</small>
        </div>
        <div class="row-actions">
          <span class="service-status"><i class="${active ? '' : 'off'}"></i>${escapeHtml(s.status)}</span>
          <button class="button subtle" data-svc-status="${escapeHtml(s.name)}">Status</button>
          <button class="button subtle" data-svc-logs="${escapeHtml(s.name)}">Logs</button>
          ${canRestart ? `<button class="button subtle" data-svc-restart="${escapeHtml(s.name)}">Restart</button>` : ''}
        </div>
      </div>`;
    }).join('');
  } catch (error) {
    $('#servicesList').textContent = error.message;
  }
}

/* Docker */
async function refreshDocker() {
  try {
    const data = await api('/api/docker');
    if (!data.enabled) {
      $('#dockerTag').textContent = 'DISABLED';
      $('#dockerList').innerHTML = '<div class="empty-state"><b>Docker monitoring nonaktif</b><p>Aktifkan DOCKER_READ_ENABLED=true di .env untuk memantau container.</p></div>';
      return;
    }
    $('#dockerTag').textContent = data.manageEnabled ? 'MANAGED' : 'READ ONLY';
    if (data.error) throw new Error(data.error);
    if (!data.containers.length) {
      $('#dockerList').innerHTML = '<div class="empty-state"><b>Tidak ada container</b><p>Belum ada container Docker yang terdeteksi.</p></div>';
      return;
    }
    $('#dockerList').innerHTML = data.containers.map(c => {
      const name = c.Names || c.Name || c.ID;
      const running = String(c.State || c.Status || '').toLowerCase().includes('up') || c.State === 'running';
      const statsText = c.stats ? ` · CPU ${c.stats.cpuPerc} · Mem ${c.stats.memUsage}` : '';
      return `<div class="table-service">
        <div>
          <b>${escapeHtml(name)}</b>
          <small class="muted">${escapeHtml(c.Image || '')} · ${escapeHtml(c.Status || '')}${escapeHtml(statsText)}</small>
        </div>
        <div class="row-actions">
          <span class="tag ${running ? 'success' : 'warn'}">${running ? 'RUNNING' : 'STOPPED'}</span>
          <button class="button subtle" data-docker-logs="${escapeHtml(name)}">Logs</button>
          ${data.manageEnabled ? `
            <button class="button subtle" data-docker-op="start" data-docker-name="${escapeHtml(name)}">Start</button>
            <button class="button subtle" data-docker-op="stop" data-docker-name="${escapeHtml(name)}">Stop</button>
            <button class="button subtle" data-docker-op="restart" data-docker-name="${escapeHtml(name)}">Restart</button>
          ` : ''}
        </div>
      </div>`;
    }).join('');
  } catch (error) {
    $('#dockerList').innerHTML = `<div class="empty-state"><b>Gagal memuat Docker</b><p>${escapeHtml(error.message)}</p></div>`;
  }
}

/* Projects */
async function refreshProjects() {
  try {
    const data = await api('/api/projects');
    state.projects = data.projects || [];
    $('#projectCount').textContent = `${state.projects.length} PROJECT${state.projects.length === 1 ? '' : 'S'}`;

    const select = $('#backupProjectSelect');
    if (select) {
      select.innerHTML = state.projects.length
        ? state.projects.map(p => `<option value="${escapeHtml(p.slug)}">${escapeHtml(p.slug)}</option>`).join('')
        : '<option value="">Belum ada project</option>';
    }

    if (!state.projects.length) {
      $('#projectsList').innerHTML = '<div class="empty-state"><b>Belum ada project</b><p>Klik "+ Create Project" atau minta AI Assistant membuatkan project baru.</p></div>';
      return;
    }

    $('#projectsList').innerHTML = state.projects.map(p => {
      const running = p.status === 'running';
      return `<div class="project-card">
        <div class="project-meta">
          <h4>${escapeHtml(p.name)} <span class="tag ${running ? 'success' : ''}">${running ? 'RUNNING' : 'STOPPED'}</span> <span class="tag">${escapeHtml(p.template)}</span></h4>
          <small>Slug: ${escapeHtml(p.slug)} · Port: ${escapeHtml(p.port)} · ${escapeHtml(p.deploymentStatus)}</small>
        </div>
        <div class="project-actions">
          <button class="button subtle" data-proj-files="${escapeHtml(p.slug)}">Files & Edit</button>
          <button class="button subtle" data-proj-logs="${escapeHtml(p.slug)}">Logs</button>
          <button class="button subtle" data-proj-install="${escapeHtml(p.slug)}">Install Deps</button>
          ${running
            ? `<button class="button subtle" data-proj-stop="${escapeHtml(p.slug)}">Stop</button><button class="button subtle" data-proj-restart="${escapeHtml(p.slug)}">Restart</button>`
            : `<button class="button primary" data-proj-start="${escapeHtml(p.slug)}">Start</button>`}
          <button class="button subtle" data-proj-backup="${escapeHtml(p.slug)}">Backup</button>
          <button class="button danger-outline" data-proj-delete="${escapeHtml(p.slug)}">Delete</button>
        </div>
      </div>`;
    }).join('');
  } catch (error) {
    $('#projectsList').textContent = error.message;
  }
}

function openCreateProjectModal() {
  const wrap = document.createElement('div');
  wrap.innerHTML = `
    <div class="form-field"><label>Project Slug</label><input id="newProjName" placeholder="misal: inventory-api" required></div>
    <div class="form-field"><label>Template</label>
      <select id="newProjTemplate">
        <option value="node-api">Node.js HTTP API</option>
        <option value="express-api">Express.js API</option>
        <option value="static-web">Static Website</option>
        <option value="python-app">Python 3 App</option>
      </select>
    </div>
    <div class="form-field"><label>Port (opsional, 3100-9999)</label><input id="newProjPort" type="number" min="3100" max="9999" placeholder="Auto (4000-4999)"></div>
  `;
  openModal('Create New Project', wrap, [
    { label: 'Batal', variant: 'subtle', onClick: () => closeModal() },
    {
      label: 'Create Project',
      variant: 'primary',
      onClick: async btn => {
        btn.disabled = true;
        try {
          const name = $('#newProjName', wrap).value;
          const template = $('#newProjTemplate', wrap).value;
          const portVal = $('#newProjPort', wrap).value.trim();
          await api('/api/projects', {
            method: 'POST',
            body: JSON.stringify({ name, template, port: portVal ? Number(portVal) : undefined }),
          });
          closeModal();
          toast('Project berhasil dibuat.');
          refreshProjects();
        } catch (error) {
          btn.disabled = false;
          toast(error.message, 'error');
        }
      },
    },
  ]);
}

async function openProjectEditorModal(slug) {
  try {
    const data = await api(`/api/projects/${slug}/files`);
    const wrap = document.createElement('div');
    wrap.className = 'file-editor-layout';
    const listCol = document.createElement('div');
    listCol.className = 'file-list-col';
    const editCol = document.createElement('div');
    editCol.innerHTML = `<div class="form-field"><label id="editorFileLabel">Pilih file di sebelah kiri</label><textarea id="editorFileContent" rows="14" class="mono-textarea"></textarea></div>`;
    wrap.append(listCol, editCol);

    let currentFile = null;
    for (const f of data.files) {
      const btn = document.createElement('button');
      btn.className = 'file-list-item';
      btn.textContent = f.path;
      btn.addEventListener('click', async () => {
        $$('.file-list-item', listCol).forEach(el => el.classList.remove('active'));
        btn.classList.add('active');
        const res = await api(`/api/projects/${slug}/file?path=${encodeURIComponent(f.path)}`);
        currentFile = f.path;
        $('#editorFileLabel', editCol).textContent = f.path;
        $('#editorFileContent', editCol).value = res.content;
      });
      listCol.append(btn);
    }
    if (listCol.firstChild) listCol.firstChild.click();

    openModal(`Project Files: ${slug}`, wrap, [
      { label: 'Tutup', variant: 'subtle', onClick: () => closeModal() },
      {
        label: 'Simpan Perubahan',
        variant: 'primary',
        onClick: async btn => {
          if (!currentFile) return toast('Pilih file terlebih dahulu.', 'error');
          btn.disabled = true;
          try {
            await api(`/api/projects/${slug}/file`, {
              method: 'POST',
              body: JSON.stringify({ path: currentFile, content: $('#editorFileContent', editCol).value }),
            });
            toast(`File ${currentFile} tersimpan.`);
          } catch (error) {
            toast(error.message, 'error');
          } finally {
            btn.disabled = false;
          }
        },
      },
    ]);
  } catch (error) {
    toast(error.message, 'error');
  }
}

/* Deep Monitoring */
async function refreshMonitoring() {
  try {
    const data = await api('/api/monitoring/details');
    $('#topProcessesList').innerHTML = data.processes.length
      ? data.processes.map(p => `<div class="table-service"><div><b>${escapeHtml(p.command)}</b><small class="muted">PID ${p.pid} · ${escapeHtml(p.user)}</small></div><span class="tag">CPU ${p.cpu}% · MEM ${p.mem}%</span></div>`).join('')
      : '<div class="empty-state"><p>Data proses detail hanya tersedia di Linux.</p></div>';

    const mountsHtml = (data.disk?.mounts || []).map(m => `<div class="table-service"><div><b>${escapeHtml(m.target)}</b><small class="muted">${escapeHtml(m.source)}</small></div><span class="tag">${escapeHtml(m.used)} / ${escapeHtml(m.size)} (${escapeHtml(m.percent)})</span></div>`).join('');
    const dirsHtml = (data.disk?.directories || []).map(d => `<div class="table-service"><div><b>${escapeHtml(d.path)}</b><small class="muted">Directory size</small></div><span class="tag">${escapeHtml(d.size)}</span></div>`).join('');
    $('#diskDetailsList').innerHTML = (mountsHtml + dirsHtml) || '<div class="empty-state"><p>Statistik mount hanya tersedia di Linux.</p></div>';
  } catch (error) {
    toast(error.message, 'error');
  }
}

/* Backups */
async function refreshBackups() {
  await refreshProjects();
  try {
    const data = await api('/api/backups');
    $('#backupCount').textContent = `${data.backups.length} BACKUPS`;
    if (!data.backups.length) {
      $('#backupsList').innerHTML = '<div class="empty-state"><b>Belum ada backup</b><p>Pilih project di atas lalu klik "Create Backup".</p></div>';
      return;
    }
    $('#backupsList').innerHTML = data.backups.map(b => `
      <div class="table-service">
        <div>
          <b>${escapeHtml(b.fileName)}</b>
          <small class="muted">Project: ${escapeHtml(b.project)} · ${formatBytes(b.size)} · ${escapeHtml(timeAgo(b.createdAt))}</small>
        </div>
        <div class="row-actions">
          <button class="button subtle" data-bak-restore="${escapeHtml(b.fileName)}">Restore</button>
          <button class="button danger-outline" data-bak-delete="${escapeHtml(b.fileName)}">Delete</button>
        </div>
      </div>
    `).join('');
  } catch (error) {
    $('#backupsList').textContent = error.message;
  }
}

/* Activity & Settings Diagnostics */
async function refreshActivity() {
  try {
    const category = $('#activityCategory')?.value || 'all';
    const data = await api(`/api/activity?category=${encodeURIComponent(category)}`);
    if (!data.activity.length) {
      $('#activityList').innerHTML = '<div class="empty-state"><p>Belum ada aktivitas tercatat.</p></div>';
      return;
    }
    $('#activityList').innerHTML = data.activity.map(item => `
      <div class="activity-item">
        <div>
          <b>${escapeHtml(String(item.event || '').replaceAll('.', ' '))}</b>
          <p>${escapeHtml(item.summary || item.command || item.tool || item.error || item.ip || '')}</p>
        </div>
        <time>${escapeHtml(timeAgo(item.at))}</time>
      </div>
    `).join('');
  } catch (error) {
    $('#activityList').textContent = error.message;
  }
}

async function refreshDiagnostics() {
  try {
    const [diag, sess] = await Promise.all([api('/api/network/diagnostics'), api('/api/session')]);
    $('#remoteDiagList').innerHTML = diag.checks.map(c => `
      <div class="table-service">
        <div><b>${escapeHtml(c.name)}</b><small class="muted">${escapeHtml(c.detail)}</small></div>
        <span class="tag ${c.ok ? 'success' : 'warn'}">${c.ok ? 'OK' : 'CHECK'}</span>
      </div>
    `).join('') + `<div class="security-note"><b>Diagnosis</b><p>${escapeHtml(diag.diagnosis)}</p></div>`;

    $('#securityConfigList').innerHTML = `
      <div class="table-service"><div><b>AI Responses API</b><small class="muted">${sess.aiConfigured ? `Model: ${escapeHtml(sess.model)}` : 'OPENAI_API_KEY / AI_MODEL belum diisi'}</small></div><span class="tag ${sess.aiConfigured ? 'success' : 'warn'}">${sess.aiConfigured ? 'READY' : 'UNCONFIGURED'}</span></div>
      <div class="table-service"><div><b>Command Console</b><small class="muted">Allowlist & least-privilege execution</small></div><span class="tag ${sess.consoleEnabled ? 'success' : 'warn'}">${sess.consoleEnabled ? 'ENABLED' : 'DISABLED'}</span></div>
      <div class="table-service"><div><b>Cloudflare Access Identity</b><small class="muted">${escapeHtml(sess.cfAccessUser || 'Tidak terdeteksi pada koneksi lokal')}</small></div><span class="tag">${sess.cfAccessUser ? 'VERIFIED' : 'LOCAL'}</span></div>
      <div class="table-service"><div><b>Protected Services</b><small class="muted">${escapeHtml((sess.protectedServices || []).join(', '))}</small></div><span class="tag success">LOCKED</span></div>
    `;
  } catch (error) {
    toast(error.message, 'error');
  }
}

/* Command Console */
function appendConsoleLine(text, cls = '') {
  const out = $('#consoleOutput');
  const div = document.createElement('div');
  div.className = `console-line ${cls}`;
  div.textContent = text;
  out.append(div);
  out.scrollTop = out.scrollHeight;
}

async function runConsoleCommand(cmdText) {
  const cmd = cmdText.trim();
  if (!cmd) return;
  state.consoleHistory.push(cmd);
  state.consoleHistoryIdx = state.consoleHistory.length;
  const ts = new Date().toLocaleTimeString('id-ID', { hour: '2-digit', minute: '2-digit', second: '2-digit' });
  appendConsoleLine(`[${ts}] $ ${cmd}`, 'cmd');
  $('#consoleConnBadge').textContent = 'RUNNING';
  try {
    const res = await api('/api/console/exec', { method: 'POST', body: JSON.stringify({ command: cmd }) });
    if (res.mode === 'approval_required') {
      $('#consoleConnBadge').textContent = 'APPROVAL';
      appendConsoleLine(`Permintaan mutasi memerlukan persetujuan: ${res.pending.summary}`, 'info');
      showPendingApprovalModal(res.pending, result => {
        appendConsoleLine(JSON.stringify(result.result || result, null, 2));
      });
    } else {
      $('#consoleConnBadge').textContent = res.ok ? 'OK (0)' : `EXIT (${res.exitCode})`;
      appendConsoleLine(res.output, res.ok ? '' : 'err');
      appendConsoleLine(`Completed in ${res.durationMs}ms`, 'info');
    }
  } catch (error) {
    $('#consoleConnBadge').textContent = 'BLOCKED';
    appendConsoleLine(`Error: ${error.message}`, 'err');
  }
}

/* AI Assistant */
async function loadChatHistory() {
  try {
    const data = await api('/api/chat/history');
    if (data.messages?.length && state.messages.length === 0) {
      state.messages = data.messages;
      for (const m of data.messages) appendMessage(m.role, m.content);
    }
  } catch {}
}

function appendMessage(role, content, pending = []) {
  const messages = $('#chatMessages');
  const wrapper = document.createElement('div');
  wrapper.className = `chat-message ${role === 'user' ? 'user-message' : 'assistant-message'}`;
  const avatar = document.createElement('div');
  avatar.className = 'message-avatar';
  avatar.textContent = role === 'user' ? 'YOU' : 'AI';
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
  const title = document.createElement('b'); title.textContent = 'Approval Required';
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
  const approve = document.createElement('button'); approve.className = 'button primary'; approve.textContent = 'Approve';
  const reject = document.createElement('button'); reject.className = 'button subtle'; reject.textContent = 'Reject';
  approve.addEventListener('click', () => handleApproval(action.id, 'approve', card));
  reject.addEventListener('click', () => handleApproval(action.id, 'reject', card));
  buttons.append(approve, reject); card.append(buttons);
  return card;
}

async function handleApproval(id, op, card) {
  $$('button', card).forEach(b => b.disabled = true);
  try {
    const result = await api(`/api/actions/${id}/${op}`, { method: 'POST', body: '{}' });
    card.remove();
    const msg = result.rejected ? 'Aksi dibatalkan.' : `${result.message}\n${JSON.stringify(result.result, null, 2)}`;
    state.messages.push({ role: 'assistant', content: msg });
    appendMessage('assistant', msg);
    toast(result.message);
    refreshProjects();
    refreshActivity();
  } catch (error) {
    $$('button', card).forEach(b => b.disabled = false);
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
  typing.innerHTML = '<div class="message-avatar">AI</div><div class="message-body"><b>Server AI</b><p>Memeriksa server & memproses…</p></div>';
  $('#chatMessages').append(typing);
  $('#chatMessages').scrollTop = $('#chatMessages').scrollHeight;
  try {
    const result = await api('/api/chat', { method: 'POST', body: JSON.stringify({ messages: state.messages.slice(-12) }) });
    typing.remove();
    state.messages.push({ role: 'assistant', content: result.text });
    appendMessage('assistant', result.text, result.pending || []);
    refreshActivity();
  } catch (error) {
    typing.remove();
    appendMessage('assistant', `Gagal memproses AI: ${error.message}`);
    toast(error.message, 'error');
  } finally {
    $('#sendChat').disabled = false;
    $('#chatInput').focus();
  }
}

async function refreshAll() {
  await Promise.all([refreshMetrics(), refreshServices(), refreshProjects(), refreshDocker()]);
  try {
    const session = await api('/api/session');
    state.session = session;
    $('#aiStatus').textContent = session.aiConfigured ? `Connected · ${session.model}` : 'API key / AI_MODEL belum dikonfigurasi di .env';
    $('#aiTag').textContent = session.aiConfigured ? 'CONNECTED' : 'NOT CONFIGURED';
    $('#aiTag').classList.toggle('success', session.aiConfigured);
    $('#appVersionBadge').textContent = `v${session.version || '0.3.0'}`;
  } catch {}
}

/* Event Listeners */
$('#loginForm').addEventListener('submit', async e => {
  e.preventDefault();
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

$('#themeSelect').addEventListener('change', e => applyTheme(e.target.value));
$('#mobileMenuBtn').addEventListener('click', () => {
  $('#sidebar').classList.toggle('open');
  $('#sidebarBackdrop').classList.toggle('hidden');
});
$('#sidebarBackdrop').addEventListener('click', () => {
  $('#sidebar').classList.remove('open');
  $('#sidebarBackdrop').classList.add('hidden');
});
$('#modalCloseBtn').addEventListener('click', closeModal);

$$('.nav-item[data-page]').forEach(b => b.addEventListener('click', () => setPage(b.dataset.page)));

document.addEventListener('click', async e => {
  const goto = e.target.closest('[data-goto]');
  if (goto) return setPage(goto.dataset.goto);

  const promptBtn = e.target.closest('[data-prompt]');
  if (promptBtn) { setPage('assistant'); return sendChat(promptBtn.dataset.prompt); }

  const cmdChip = e.target.closest('[data-cmd]');
  if (cmdChip) { $('#consoleInput').value = cmdChip.dataset.cmd; return runConsoleCommand(cmdChip.dataset.cmd); }

  const svcStatus = e.target.closest('[data-svc-status]');
  if (svcStatus) {
    try {
      const data = await api(`/api/services/${encodeURIComponent(svcStatus.dataset.svcStatus)}/status`);
      const pre = document.createElement('pre'); pre.className = 'code-viewer'; pre.textContent = data.output;
      openModal(`Service Status: ${data.service}`, pre, [{ label: 'Tutup', onClick: () => closeModal() }]);
    } catch (err) { toast(err.message, 'error'); }
  }

  const svcLogs = e.target.closest('[data-svc-logs]');
  if (svcLogs) {
    try {
      const data = await api(`/api/services/${encodeURIComponent(svcLogs.dataset.svcLogs)}/logs`);
      const pre = document.createElement('pre'); pre.className = 'code-viewer'; pre.textContent = data.logs;
      openModal(`Service Logs: ${data.service}`, pre, [{ label: 'Tutup', onClick: () => closeModal() }]);
    } catch (err) { toast(err.message, 'error'); }
  }

  const svcRestart = e.target.closest('[data-svc-restart]');
  if (svcRestart) {
    try {
      const res = await api(`/api/services/${encodeURIComponent(svcRestart.dataset.svcRestart)}/restart`, { method: 'POST', body: '{}' });
      showPendingApprovalModal(res.pending, () => refreshServices());
    } catch (err) { toast(err.message, 'error'); }
  }

  const dockerLogs = e.target.closest('[data-docker-logs]');
  if (dockerLogs) {
    try {
      const data = await api(`/api/docker/${encodeURIComponent(dockerLogs.dataset.dockerLogs)}/logs`);
      const pre = document.createElement('pre'); pre.className = 'code-viewer'; pre.textContent = data.logs;
      openModal(`Docker Logs: ${data.container}`, pre, [{ label: 'Tutup', onClick: () => closeModal() }]);
    } catch (err) { toast(err.message, 'error'); }
  }

  const dockerOp = e.target.closest('[data-docker-op]');
  if (dockerOp) {
    try {
      const res = await api(`/api/docker/${encodeURIComponent(dockerOp.dataset.dockerName)}/${dockerOp.dataset.dockerOp}`, { method: 'POST', body: '{}' });
      showPendingApprovalModal(res.pending, () => refreshDocker());
    } catch (err) { toast(err.message, 'error'); }
  }

  const projFiles = e.target.closest('[data-proj-files]');
  if (projFiles) return openProjectEditorModal(projFiles.dataset.projFiles);

  const projLogs = e.target.closest('[data-proj-logs]');
  if (projLogs) {
    try {
      const data = await api(`/api/projects/${projLogs.dataset.projLogs}/logs`);
      const pre = document.createElement('pre'); pre.className = 'code-viewer'; pre.textContent = data.logs;
      openModal(`Project Logs: ${data.project}`, pre, [{ label: 'Tutup', onClick: () => closeModal() }]);
    } catch (err) { toast(err.message, 'error'); }
  }

  const projInstall = e.target.closest('[data-proj-install]');
  if (projInstall) {
    try {
      toast('Menginstall dependencies…');
      await api(`/api/projects/${projInstall.dataset.projInstall}/install`, { method: 'POST', body: '{}' });
      toast('Dependencies berhasil diinstall.');
    } catch (err) { toast(err.message, 'error'); }
  }

  const projStart = e.target.closest('[data-proj-start]');
  if (projStart) {
    try {
      const res = await api(`/api/projects/${projStart.dataset.projStart}/start`, { method: 'POST', body: '{}' });
      toast(res.message); refreshProjects();
    } catch (err) { toast(err.message, 'error'); }
  }

  const projStop = e.target.closest('[data-proj-stop]');
  if (projStop) {
    try {
      const res = await api(`/api/projects/${projStop.dataset.projStop}/stop`, { method: 'POST', body: '{}' });
      toast(res.message); refreshProjects();
    } catch (err) { toast(err.message, 'error'); }
  }

  const projRestart = e.target.closest('[data-proj-restart]');
  if (projRestart) {
    try {
      const res = await api(`/api/projects/${projRestart.dataset.projRestart}/restart`, { method: 'POST', body: '{}' });
      toast(res.message); refreshProjects();
    } catch (err) { toast(err.message, 'error'); }
  }

  const projBackup = e.target.closest('[data-proj-backup]');
  if (projBackup) {
    try {
      const res = await api('/api/backups', { method: 'POST', body: JSON.stringify({ project: projBackup.dataset.projBackup }) });
      toast(`Backup dibuat: ${res.fileName}`);
    } catch (err) { toast(err.message, 'error'); }
  }

  const projDelete = e.target.closest('[data-proj-delete]');
  if (projDelete) {
    try {
      const res = await api(`/api/projects/${projDelete.dataset.projDelete}/delete`, { method: 'POST', body: '{}' });
      showPendingApprovalModal(res.pending, () => refreshProjects());
    } catch (err) { toast(err.message, 'error'); }
  }

  const bakRestore = e.target.closest('[data-bak-restore]');
  if (bakRestore) {
    try {
      const res = await api(`/api/backups/${encodeURIComponent(bakRestore.dataset.bakRestore)}/restore`, { method: 'POST', body: '{}' });
      showPendingApprovalModal(res.pending, () => refreshBackups());
    } catch (err) { toast(err.message, 'error'); }
  }

  const bakDelete = e.target.closest('[data-bak-delete]');
  if (bakDelete) {
    try {
      const res = await api(`/api/backups/${encodeURIComponent(bakDelete.dataset.bakDelete)}/delete`, { method: 'POST', body: '{}' });
      showPendingApprovalModal(res.pending, () => refreshBackups());
    } catch (err) { toast(err.message, 'error'); }
  }
});

/* Quick Actions & Page Controls */
$('#quickRefreshBtn').addEventListener('click', () => { refreshMetrics(); toast('Metrics diperbarui.'); });
$('#quickHealthBtn').addEventListener('click', async () => {
  try {
    const h = await api('/api/health/system');
    const div = document.createElement('div');
    div.innerHTML = `<p>Status: <b>${escapeHtml(h.status.toUpperCase())}</b></p>` +
      (h.warnings.length ? `<ul>${h.warnings.map(w => `<li>${escapeHtml(w)}</li>`).join('')}</ul>` : '<p class="muted">Semua metrik dan service inti dalam kondisi normal.</p>');
    openModal('System Health Check', div, [{ label: 'Tutup', onClick: () => closeModal() }]);
  } catch (err) { toast(err.message, 'error'); }
});
$('#qaBackupBtn').addEventListener('click', () => setPage('backup'));
$('#qaRestartNetdataBtn').addEventListener('click', async () => {
  try {
    const res = await api('/api/services/netdata/restart', { method: 'POST', body: '{}' });
    showPendingApprovalModal(res.pending, () => refreshServices());
  } catch (err) { toast(err.message, 'error'); }
});
$('#qaRestartSelfBtn').addEventListener('click', async () => {
  try {
    const res = await api('/api/services/server-ai-control/restart', { method: 'POST', body: '{}' });
    showPendingApprovalModal(res.pending);
  } catch (err) { toast(err.message, 'error'); }
});
$('#qaRebootBtn').addEventListener('click', async () => {
  try {
    const res = await api('/api/system/power', { method: 'POST', body: JSON.stringify({ action: 'reboot' }) });
    showPendingApprovalModal(res.pending);
  } catch (err) { toast(err.message, 'error'); }
});
$('#qaShutdownBtn').addEventListener('click', async () => {
  try {
    const res = await api('/api/system/power', { method: 'POST', body: JSON.stringify({ action: 'shutdown' }) });
    showPendingApprovalModal(res.pending);
  } catch (err) { toast(err.message, 'error'); }
});

$('#consoleForm').addEventListener('submit', e => {
  e.preventDefault();
  const val = $('#consoleInput').value;
  $('#consoleInput').value = '';
  runConsoleCommand(val);
});
$('#consoleInput').addEventListener('keydown', e => {
  if (e.key === 'ArrowUp') {
    e.preventDefault();
    if (state.consoleHistoryIdx > 0) {
      state.consoleHistoryIdx -= 1;
      $('#consoleInput').value = state.consoleHistory[state.consoleHistoryIdx];
    }
  } else if (e.key === 'ArrowDown') {
    e.preventDefault();
    if (state.consoleHistoryIdx < state.consoleHistory.length - 1) {
      state.consoleHistoryIdx += 1;
      $('#consoleInput').value = state.consoleHistory[state.consoleHistoryIdx];
    } else {
      state.consoleHistoryIdx = state.consoleHistory.length;
      $('#consoleInput').value = '';
    }
  }
});
$('#consoleClearBtn').addEventListener('click', () => { $('#consoleOutput').innerHTML = ''; });
$('#consoleCopyBtn').addEventListener('click', async () => {
  try {
    await navigator.clipboard.writeText($('#consoleOutput').innerText);
    toast('Output terminal disalin.');
  } catch { toast('Gagal menyalin output.', 'error'); }
});

$('#sendChat').addEventListener('click', () => sendChat());
$('#chatInput').addEventListener('keydown', e => {
  if (e.key === 'Enter' && !e.shiftKey) { e.preventDefault(); sendChat(); }
});
$('#clearChatBtn').addEventListener('click', async () => {
  await api('/api/chat/clear', { method: 'POST', body: '{}' });
  state.messages = [];
  $('#chatMessages').innerHTML = `
    <div class="chat-message assistant-message">
      <div class="message-avatar">AI</div>
      <div class="message-body">
        <b>Server AI</b>
        <p>Riwayat percakapan dibersihkan. Silakan ajukan instruksi baru untuk memeriksa server atau mengelola project.</p>
        <div class="suggestion-row">
          <button class="suggestion" data-prompt="Periksa kondisi server saya sekarang, termasuk CPU, RAM, dan disk.">Periksa kondisi server</button>
          <button class="suggestion" data-prompt="Analisis penggunaan RAM dan proses teratas saat ini.">Analisis RAM</button>
          <button class="suggestion" data-prompt="Cek status Docker container dan system services.">Cek Docker & Services</button>
        </div>
      </div>
    </div>`;
  toast('Riwayat chat dibersihkan.');
});

document.addEventListener('keydown', e => {
  if (e.key === 'Escape' && !$('#modalBackdrop').classList.contains('hidden')) closeModal();
});

$('#newProjectBtn').addEventListener('click', openCreateProjectModal);
$('#refreshProjectsBtn').addEventListener('click', refreshProjects);
$('#refreshServices').addEventListener('click', refreshServices);
$('#refreshDockerBtn').addEventListener('click', refreshDocker);
$('#refreshMonitoringBtn').addEventListener('click', refreshMonitoring);
$('#refreshActivity').addEventListener('click', refreshActivity);
$('#activityCategory').addEventListener('change', refreshActivity);
$('#refreshDiagBtn').addEventListener('click', refreshDiagnostics);
$('#createBackupBtn').addEventListener('click', async () => {
  const slug = $('#backupProjectSelect').value;
  if (!slug) return toast('Pilih project terlebih dahulu.', 'error');
  try {
    const res = await api('/api/backups', { method: 'POST', body: JSON.stringify({ project: slug }) });
    toast(`Backup dibuat: ${res.fileName}`);
    refreshBackups();
  } catch (err) { toast(err.message, 'error'); }
});

window.addEventListener('resize', drawChart);

(async function init() {
  initTheme();
  try {
    const res = await fetch('/api/session', { cache: 'no-store' });
    if (res.ok) showApp(); else showLogin();
  } catch { showLogin(); }
})();
