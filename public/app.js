// =========================================================================
// ESTADO GLOBAL (SINCRONIZADO CON SERVIDOR LAN + SSE EN TIEMPO REAL)
// =========================================================================
let eventsSummary = [];
let currentEvent = null;
let serverHealth = { lanIp: '127.0.0.1', port: 3800, httpsPort: 3843, httpsEnabled: false };

let studentsData = [];
let invitations = [];
let filteredInvitations = [];
let checkins = {};
let sentStatus = {};
let customEmails = {};

// Filtros y UI
let activeTab = 'pases';
let rowFilter = 'all';
let courseFilter = 'all';
let searchQuery = '';
let sendStatusFilter = 'all';
let sendSearchQuery = '';

// Escáner QR, SSE y Cola Offline
let html5QrScanner = null;
let isCameraRunning = false;
let lastScannedCode = '';
let lastScannedTime = 0;
let eventSource = null;
let isOnline = navigator.onLine !== false;
let isSyncing = false;
let pendingQueue = [];

const CACHE_EVENTS_KEY = 'ccg_qr_cache_events_v1';
const CACHE_EVENT_PREFIX = 'ccg_qr_cache_event_v1_';
const PENDING_QUEUE_KEY = 'ccg_qr_pending_queue_v1';

// =========================================================================
// UTILIDADES
// =========================================================================
function escapeHtml(str) {
  return String(str || '')
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&#039;');
}

function normalizeRut(raw) {
  const cleaned = String(raw || '').replace(/[^0-9kK]/g, '').toUpperCase();
  if (cleaned.length < 2) return '';
  const body = cleaned.slice(0, -1);
  const dv = cleaned.slice(-1);
  const formatted = body.replace(/\B(?=(\d{3})+(?!\d))/g, '.');
  return `${formatted}-${dv}`;
}

function cleanRutDigits(raw) {
  return String(raw || '').replace(/[^0-9kK]/g, '').toUpperCase();
}

function simpleHash(str) {
  let h = 2166136261;
  for (let i = 0; i < str.length; i++) {
    h ^= str.charCodeAt(i);
    h = Math.imul(h, 16777619);
  }
  return (h >>> 0).toString(36).toUpperCase().padStart(6, '0').slice(0, 6);
}

function slugify(str) {
  return String(str || '')
    .normalize('NFD')
    .replace(/[\u0300-\u036f]/g, '')
    .replace(/[^a-zA-Z0-9]+/g, '_')
    .replace(/^_+|_+$/g, '')
    .toLowerCase();
}

function showToast(msg, type = 'info') {
  const container = document.getElementById('toast-container');
  const colors = {
    success: 'bg-emerald-600 text-white',
    error: 'bg-rose-600 text-white',
    warning: 'bg-amber-500 text-slate-950',
    info: 'bg-slate-900 text-white',
  };
  const el = document.createElement('div');
  el.className = `toast-anim pointer-events-auto px-4 py-2.5 rounded-2xl shadow-xl text-xs font-bold flex items-center justify-between gap-2 ${colors[type] || colors.info}`;
  el.textContent = msg;
  container.appendChild(el);
  setTimeout(() => {
    el.style.opacity = '0';
    el.style.transition = 'opacity 0.25s ease';
    setTimeout(() => el.remove(), 250);
  }, 2800);
}

function playBeep(kind) {
  const soundToggle = document.getElementById('toggle-sound');
  if (soundToggle && !soundToggle.checked) return;
  try {
    const AudioCtx = window.AudioContext || window.webkitAudioContext;
    if (!AudioCtx) return;
    const ctx = new AudioCtx();
    const osc = ctx.createOscillator();
    const gain = ctx.createGain();
    osc.connect(gain);
    gain.connect(ctx.destination);
    gain.gain.value = 0.12;

    if (kind === 'ok') {
      osc.frequency.setValueAtTime(880, ctx.currentTime);
      osc.frequency.setValueAtTime(1175, ctx.currentTime + 0.08);
      osc.start();
      osc.stop(ctx.currentTime + 0.2);
    } else if (kind === 'warn') {
      osc.type = 'triangle';
      osc.frequency.setValueAtTime(520, ctx.currentTime);
      osc.start();
      osc.stop(ctx.currentTime + 0.22);
    } else {
      osc.type = 'sawtooth';
      osc.frequency.setValueAtTime(220, ctx.currentTime);
      osc.start();
      osc.stop(ctx.currentTime + 0.3);
    }
    osc.onended = () => ctx.close();
  } catch {}
}

async function apiFetch(url, options = {}) {
  const timeoutMs = options.timeoutMs || 5000;
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeoutMs);
  try {
    const res = await fetch(url, {
      headers: { 'Content-Type': 'application/json', ...(options.headers || {}) },
      signal: controller.signal,
      ...options,
    });
    const data = await res.json().catch(() => ({}));
    if (!res.ok) {
      const err = new Error(data.error || `Error HTTP ${res.status}`);
      err.status = res.status;
      throw err;
    }
    return data;
  } finally {
    clearTimeout(timer);
  }
}

// =========================================================================
// CACHÉ LOCAL Y COLA OFFLINE
// =========================================================================
function loadPendingQueue() {
  try {
    const raw = localStorage.getItem(PENDING_QUEUE_KEY);
    const parsed = raw ? JSON.parse(raw) : [];
    pendingQueue = Array.isArray(parsed) ? parsed : [];
  } catch {
    pendingQueue = [];
  }
}

function savePendingQueue() {
  try {
    localStorage.setItem(PENDING_QUEUE_KEY, JSON.stringify(pendingQueue));
  } catch {}
}

function saveEventsCache(summaryList) {
  try {
    localStorage.setItem(CACHE_EVENTS_KEY, JSON.stringify(summaryList || []));
  } catch {}
}

function loadEventsCache() {
  try {
    const raw = localStorage.getItem(CACHE_EVENTS_KEY);
    const parsed = raw ? JSON.parse(raw) : [];
    return Array.isArray(parsed) ? parsed : [];
  } catch {
    return [];
  }
}

function saveEventCache(ev) {
  if (!ev || !ev.id) return;
  try {
    localStorage.setItem(CACHE_EVENT_PREFIX + ev.id, JSON.stringify(ev));
  } catch {}
}

function loadEventCache(eventId) {
  if (!eventId) return null;
  try {
    const raw = localStorage.getItem(CACHE_EVENT_PREFIX + eventId);
    return raw ? JSON.parse(raw) : null;
  } catch {
    return null;
  }
}

function mergePendingIntoCheckins(eventId, baseCheckins) {
  const merged = { ...(baseCheckins || {}) };
  const actions = pendingQueue
    .filter((a) => a.eventId === eventId)
    .sort((a, b) => (a.ts || 0) - (b.ts || 0));
  for (const act of actions) {
    if (act.type === 'checkin') {
      if (!merged[act.code] || act.ts < (merged[act.code].ts || Infinity)) {
        merged[act.code] = { time: act.time, ts: act.ts, device: act.device || '' };
      }
    } else if (act.type === 'remove') {
      if (merged[act.code] && act.ts >= (merged[act.code].ts || 0)) {
        delete merged[act.code];
      }
    }
  }
  return merged;
}

function enqueueOfflineAction(action) {
  // Reemplazar acción opuesta pendiente para el mismo código si es más antigua
  pendingQueue = pendingQueue.filter(
    (a) => !(a.eventId === action.eventId && a.code === action.code && a.ts <= action.ts)
  );
  pendingQueue.push(action);
  savePendingQueue();
  renderSyncBadge();
}

function renderSyncBadge() {
  const badge = document.getElementById('sync-badge');
  if (!badge) return;
  const pendingCount = pendingQueue.length;

  if (isSyncing) {
    badge.className = 'inline-flex items-center gap-1 px-2 py-0.5 rounded-full text-[10px] font-bold bg-blue-500/20 text-blue-200 border border-blue-400/30 shrink-0 cursor-pointer';
    badge.innerHTML = `<span class="w-1.5 h-1.5 rounded-full bg-blue-400 animate-pulse"></span> Sincronizando (${pendingCount})...`;
    return;
  }

  if (!isOnline) {
    badge.className = 'inline-flex items-center gap-1 px-2 py-0.5 rounded-full text-[10px] font-bold bg-amber-500/25 text-amber-200 border border-amber-400/40 shrink-0 cursor-pointer';
    badge.innerHTML = pendingCount > 0
      ? `<span class="w-1.5 h-1.5 rounded-full bg-amber-400"></span> Sin red • ${pendingCount} pend.`
      : `<span class="w-1.5 h-1.5 rounded-full bg-amber-400"></span> Modo local (sin red)`;
    return;
  }

  if (pendingCount > 0) {
    badge.className = 'inline-flex items-center gap-1 px-2 py-0.5 rounded-full text-[10px] font-bold bg-amber-500/25 text-amber-200 border border-amber-400/40 shrink-0 cursor-pointer';
    badge.innerHTML = `<span class="w-1.5 h-1.5 rounded-full bg-amber-400"></span> ${pendingCount} por sincronizar`;
    return;
  }

  badge.className = 'inline-flex items-center gap-1 px-2 py-0.5 rounded-full text-[10px] font-bold bg-emerald-500/20 text-emerald-300 border border-emerald-400/30 shrink-0 cursor-pointer';
  badge.innerHTML = '<span class="w-1.5 h-1.5 rounded-full bg-emerald-400"></span> LAN En Vivo';
}

function setSyncIndicator(online) {
  isOnline = online;
  renderSyncBadge();
}

async function syncPendingAndRefresh(showFeedback = false) {
  if (isSyncing) return;
  if (navigator.onLine === false) {
    setSyncIndicator(false);
    return;
  }

  isSyncing = true;
  renderSyncBadge();

  try {
    // 1. Verificar conectividad real al servidor LAN
    await apiFetch('/api/health', { timeoutMs: 3000 });
    isOnline = true;

    // 2. Subir acciones pendientes agrupadas por evento
    if (pendingQueue.length > 0) {
      const grouped = new Map();
      for (const act of pendingQueue) {
        if (!grouped.has(act.eventId)) grouped.set(act.eventId, []);
        grouped.get(act.eventId).push(act);
      }

      const syncedEventIds = new Set();
      let totalSynced = 0;

      for (const [evId, actions] of grouped.entries()) {
        try {
          const res = await apiFetch(`/api/events/${encodeURIComponent(evId)}/sync`, {
            method: 'POST',
            body: JSON.stringify({ actions }),
            timeoutMs: 6000,
          });
          syncedEventIds.add(evId);
          totalSynced += actions.length;
          if (currentEvent && currentEvent.id === evId) {
            currentEvent.checkins = res.checkins || {};
            checkins = { ...currentEvent.checkins };
            saveEventCache(currentEvent);
          }
        } catch (err) {
          // Si el evento fue borrado (404), descartar sus pendientes
          if (err && err.status === 404) {
            syncedEventIds.add(evId);
          }
        }
      }

      if (syncedEventIds.size > 0) {
        pendingQueue = pendingQueue.filter((a) => !syncedEventIds.has(a.eventId));
        savePendingQueue();
        if (totalSynced > 0) {
          showToast(`Sincronizados ${totalSynced} registro(s) con el servidor LAN.`, 'success');
        }
      }
    }

    // 3. Descargar estado fresco del evento activo para recibir ingresos de otras tabletas
    if (currentEvent) {
      const { event } = await apiFetch(`/api/events/${encodeURIComponent(currentEvent.id)}`, { timeoutMs: 5000 });
      currentEvent = event;
      checkins = mergePendingIntoCheckins(event.id, event.checkins || {});
      sentStatus = event.sentStatus || {};
      customEmails = event.customEmails || {};
      saveEventCache({ ...event, checkins });
      updateStatsAndAttendance();
      renderPasses();
      renderSendList();
    }

    if (showFeedback && pendingQueue.length === 0) {
      showToast('Todo sincronizado al día con el servidor LAN.', 'success');
    }
  } catch {
    isOnline = false;
    if (showFeedback) {
      showToast('Sin conexión al servidor LAN. Los cambios siguen guardados en la tableta.', 'warning');
    }
  } finally {
    isSyncing = false;
    renderSyncBadge();
  }
}

async function manualSyncNow() {
  await syncPendingAndRefresh(true);
}

// =========================================================================
// CARGA DE EVENTOS Y SINCRONIZACIÓN LAN (SSE)
// =========================================================================
function connectSSE(eventId) {
  if (eventSource) {
    eventSource.close();
    eventSource = null;
  }
  if (!eventId) return;

  eventSource = new EventSource(`/api/events/${encodeURIComponent(eventId)}/stream`);
  eventSource.addEventListener('connected', () => {
    const wasOffline = !isOnline || pendingQueue.length > 0;
    setSyncIndicator(true);
    if (wasOffline) {
      syncPendingAndRefresh(false);
    }
  });
  eventSource.onopen = () => setSyncIndicator(true);
  eventSource.onerror = () => setSyncIndicator(false);

  eventSource.addEventListener('checkin', (e) => {
    try {
      const payload = JSON.parse(e.data);
      checkins = mergePendingIntoCheckins(eventId, payload.checkins || {});
      if (currentEvent && currentEvent.id === eventId) {
        currentEvent.checkins = checkins;
        saveEventCache(currentEvent);
      }
      updateStatsAndAttendance();
      renderPasses();
    } catch {}
  });

  eventSource.addEventListener('reset', (e) => {
    try {
      const payload = JSON.parse(e.data);
      checkins = mergePendingIntoCheckins(eventId, payload.checkins || {});
      if (currentEvent && currentEvent.id === eventId) {
        currentEvent.checkins = checkins;
        saveEventCache(currentEvent);
      }
      updateStatsAndAttendance();
      renderPasses();
    } catch {}
  });

  eventSource.addEventListener('sent', (e) => {
    try {
      const payload = JSON.parse(e.data);
      sentStatus = payload.sentStatus || {};
      if (currentEvent && currentEvent.id === eventId) {
        currentEvent.sentStatus = sentStatus;
        saveEventCache(currentEvent);
      }
      renderSendList();
    } catch {}
  });

  eventSource.addEventListener('email', (e) => {
    try {
      const payload = JSON.parse(e.data);
      customEmails = payload.customEmails || {};
      if (currentEvent && currentEvent.id === eventId) {
        currentEvent.customEmails = customEmails;
        saveEventCache(currentEvent);
      }
      renderSendList();
    } catch {}
  });

  eventSource.addEventListener('reload', async () => {
    if (currentEvent) {
      await selectEvent(currentEvent.id, true);
    }
  });

  eventSource.addEventListener('deleted', async () => {
    await refreshEventsListAndSelect();
  });
}

async function refreshEventsListAndSelect(preferredId) {
  let events = [];
  try {
    const res = await apiFetch('/api/events', { timeoutMs: 4000 });
    events = res.events || [];
    saveEventsCache(events);
    setSyncIndicator(true);
  } catch {
    events = loadEventsCache();
    setSyncIndicator(false);
    if (!events.length) throw new Error('Sin conexión y sin caché local.');
  }

  eventsSummary = events;
  renderEventSelector();

  const savedId = preferredId || localStorage.getItem('ccg_qr_active_event_id') || 'licenciatura-2026';
  const target = eventsSummary.find((e) => e.id === savedId) || eventsSummary[0];
  if (target) {
    await selectEvent(target.id);
  }
}

function renderEventSelector() {
  const sel = document.getElementById('event-selector');
  if (!sel) return;
  sel.innerHTML = eventsSummary
    .map((ev) => `<option value="${escapeHtml(ev.id)}">${escapeHtml(ev.name)} (${ev.guestCount})</option>`)
    .join('');
  if (currentEvent) {
    sel.value = currentEvent.id;
  }
}

async function onEventSelectorChange(eventId) {
  await selectEvent(eventId);
}

async function selectEvent(eventId, skipSse = false) {
  let event = null;
  try {
    const res = await apiFetch(`/api/events/${encodeURIComponent(eventId)}`, { timeoutMs: 4500 });
    event = res.event;
    setSyncIndicator(true);
  } catch {
    event = loadEventCache(eventId);
    setSyncIndicator(false);
    if (!event) {
      showToast('No se pudo cargar el evento sin conexión.', 'error');
      return;
    }
    showToast('Modo sin red: mostrando copia guardada en la tableta.', 'warning');
  }

  currentEvent = event;
  localStorage.setItem('ccg_qr_active_event_id', event.id);

  studentsData = Array.isArray(event.students) ? event.students : [];
  checkins = mergePendingIntoCheckins(event.id, event.checkins || {});
  sentStatus = event.sentStatus || {};
  customEmails = event.customEmails || {};
  saveEventCache({ ...event, checkins });

  rowFilter = 'all';
  courseFilter = 'all';

  document.getElementById('header-event-title').textContent = event.name;
  document.getElementById('header-subtitle').textContent = `${event.institution || 'Colegio Cerro Grande'} • Prefijo ${event.codePrefix || 'EVT'}`;
  document.title = `${event.name} • QR Eventos | Colegio Cerro Grande`;

  const sel = document.getElementById('event-selector');
  if (sel) sel.value = event.id;

  document.getElementById('edit-event-name').value = event.name || '';
  document.getElementById('edit-event-prefix').value = event.codePrefix || 'EVT';
  document.getElementById('edit-event-userows').checked = event.useRows !== false;
  document.getElementById('btn-restore-default').classList.toggle('hidden', !event.isDefault);
  document.getElementById('btn-delete-event').disabled = eventsSummary.length <= 1;
  document.getElementById('btn-delete-event').classList.toggle('opacity-40', eventsSummary.length <= 1);

  const rowFilterBar = document.getElementById('row-filter-bar');
  const attRowsBars = document.getElementById('att-rows-bars');
  const useRows = event.useRows !== false;
  rowFilterBar.classList.toggle('hidden', !useRows);
  attRowsBars.classList.toggle('hidden', !useRows);

  buildInvitations();
  renderCourseFilterPills();
  setRowFilter('all');
  updateStatsAndAttendance();
  renderSendList();

  if (!skipSse && isOnline) {
    connectSSE(event.id);
  }
}

function getStudentKey(s) {
  return `${s.student}__${s.course}`;
}

function getStudentEmail(s) {
  const key = getStudentKey(s);
  const val = customEmails[key] !== undefined ? customEmails[key] : (s.email || '');
  return String(val).trim();
}

// =========================================================================
// CONSTRUCCIÓN DE INVITACIONES Y GENERACIÓN DE QR
// =========================================================================
function buildInvitations() {
  const built = [];
  const courseCounters = {};
  const prefix = (currentEvent && currentEvent.codePrefix) || 'LIC26';
  const useRows = !currentEvent || currentEvent.useRows !== false;

  studentsData.forEach((s) => {
    const courseKey = s.course || 'General';
    courseCounters[courseKey] = (courseCounters[courseKey] || 0) + 1;
    const studentIdx = String(courseCounters[courseKey]).padStart(2, '0');

    let courseCode = '4A';
    const lowerC = courseKey.toLowerCase();
    if (lowerC === '4° medio a' || lowerC === '4° medio b' || lowerC.includes('excepcional') || s.exceptional) {
      if (lowerC.includes('b')) courseCode = '4B';
      else if (lowerC.includes('excepcional') || s.exceptional) courseCode = 'EX';
      else courseCode = '4A';
    } else {
      courseCode = slugify(courseKey).replace(/_/g, '').toUpperCase().slice(0, 4) || 'GEN';
    }

    const studentKey = getStudentKey(s);
    const guests = Array.isArray(s.guests) ? s.guests : [];

    guests.forEach((g, idx) => {
      const guestNum = idx + 1;
      const guestName = String(g[0] || '').trim();
      const rawRut = String(g[1] || '').trim();
      const isGuestExceptional = Boolean(s.exceptional || g[2]);

      if (!guestName) return;

      const normalizedRut = normalizeRut(rawRut);
      const hasRut = Boolean(normalizedRut);
      const guestRut = hasRut ? normalizedRut : 'RUT no registrado';
      const rutDigits = cleanRutDigits(rawRut);

      const isFirstRow = useRows ? guestNum <= 2 : true;
      const rowCode = useRows ? (isFirstRow ? 'F1' : 'F2') : 'OK';
      const rowLabel = useRows ? (isFirstRow ? 'PRIMERA FILA' : 'SEGUNDA FILA') : 'PASE DE ACCESO';
      const colorLabel = useRows ? (isFirstRow ? 'IDENTIFICADOR AZUL' : 'IDENTIFICADOR BLANCO') : (courseKey.toUpperCase());

      const sig = simpleHash(`${s.student}|${courseKey}|${guestName}|${rutDigits}|${guestNum}`);
      const code = `${prefix}-${courseCode}-${studentIdx}-I${guestNum}-${sig}`;

      built.push({
        code,
        sig,
        qrPayload: code,
        student: s.student,
        studentKey,
        course: courseKey,
        guestName,
        guestRut,
        hasRut,
        rutDigits,
        guestNum,
        useRows,
        isFirstRow,
        rowCode,
        rowLabel,
        colorLabel,
        exceptional: isGuestExceptional,
      });
    });
  });

  invitations = built;
}

function createQRCanvas(qrText, fgColor, size = 512) {
  const text = String(qrText || '').trim();
  const outCanvas = document.createElement('canvas');
  outCanvas.width = size;
  outCanvas.height = size;

  try {
    if (typeof QRious !== 'undefined') {
      new QRious({
        element: outCanvas,
        value: text,
        size,
        level: 'M',
        background: '#FFFFFF',
        foreground: fgColor,
      });
      return outCanvas;
    }

    if (typeof qrcode !== 'undefined') {
      const qr = qrcode(0, 'M');
      qr.addData(text);
      qr.make();
      const count = qr.getModuleCount();
      const quiet = 2;
      const total = count + quiet * 2;
      const cell = size / total;
      const ctx = outCanvas.getContext('2d');
      ctx.fillStyle = '#FFFFFF';
      ctx.fillRect(0, 0, size, size);
      ctx.fillStyle = fgColor;
      for (let r = 0; r < count; r++) {
        for (let c = 0; c < count; c++) {
          if (qr.isDark(r, c)) {
            const x = Math.floor((c + quiet) * cell);
            const y = Math.floor((r + quiet) * cell);
            const w = Math.ceil((c + quiet + 1) * cell) - x;
            const h = Math.ceil((r + quiet + 1) * cell) - y;
            ctx.fillRect(x, y, w, h);
          }
        }
      }
      return outCanvas;
    }
  } catch (e) {
    console.error('Error creando canvas QR:', e);
  }
  return null;
}

function renderQRIntoElement(el, payload, isFirstRow) {
  if (!el) return Promise.resolve();
  el.innerHTML = '';
  const qrText = String(payload || '').trim();
  const fgColor = isFirstRow ? '#1E3A8A' : '#0F172A';

  const qrCanvas = createQRCanvas(qrText, fgColor, 256);
  if (!qrCanvas) {
    el.innerHTML = '<p class="text-[10px] text-rose-600">Error QR</p>';
    return Promise.resolve();
  }

  return new Promise((resolve) => {
    const img = document.createElement('img');
    img.alt = `QR ${qrText}`;
    img.width = 128;
    img.height = 128;
    img.style.width = '128px';
    img.style.height = '128px';
    img.style.display = 'block';
    img.onload = () => resolve();
    img.onerror = () => resolve();
    img.src = qrCanvas.toDataURL('image/png');
    el.appendChild(img);
    if (img.complete && img.naturalWidth > 0) resolve();
  });
}

// =========================================================================
// PASES DIGITALES
// =========================================================================
function renderCourseFilterPills() {
  const bar = document.getElementById('course-filter-bar');
  if (!bar) return;

  const courses = [];
  let hasExceptional = false;
  studentsData.forEach((s) => {
    if (s.exceptional || s.course === 'Excepcional') {
      hasExceptional = true;
    }
    if (s.course && s.course !== 'Excepcional' && !courses.includes(s.course)) {
      courses.push(s.course);
    }
  });

  const buttons = [
    `<button onclick="setCourseFilter('all')" data-course="all" class="course-pill shrink-0 px-3 py-1.5 rounded-xl text-xs font-bold transition">Todos</button>`,
    ...courses.map((c) => `<button onclick="setCourseFilter('${escapeHtml(c).replace(/'/g, "\\'")}')" data-course="${escapeHtml(c)}" class="course-pill shrink-0 px-3 py-1.5 rounded-xl text-xs font-semibold transition">${escapeHtml(c)}</button>`),
  ];

  if (hasExceptional) {
    buttons.push(`<button onclick="setCourseFilter('Excepcional')" data-course="Excepcional" class="course-pill shrink-0 px-3 py-1.5 rounded-xl text-xs font-semibold transition">Excepcional</button>`);
  }

  bar.innerHTML = buttons.join('');
  updateCoursePillStyles();
}

function updateCoursePillStyles() {
  const pills = document.querySelectorAll('#course-filter-bar .course-pill');
  pills.forEach((el) => {
    const k = el.getAttribute('data-course');
    if (k === courseFilter) {
      el.className = 'course-pill shrink-0 px-3 py-1.5 rounded-xl text-xs font-bold bg-slate-900 text-white shadow-xs transition';
    } else if (k === 'Excepcional') {
      el.className = 'course-pill shrink-0 px-3 py-1.5 rounded-xl text-xs font-semibold bg-amber-50 text-amber-800 border border-amber-200 transition';
    } else {
      el.className = 'course-pill shrink-0 px-3 py-1.5 rounded-xl text-xs font-semibold bg-slate-100 text-slate-600 transition';
    }
  });
}

function getFilteredInvitations() {
  const q = searchQuery.trim().toLowerCase();
  const qDigits = cleanRutDigits(q);
  const useRows = !currentEvent || currentEvent.useRows !== false;

  return invitations.filter((inv) => {
    if (useRows && rowFilter !== 'all' && inv.rowCode !== rowFilter) return false;
    if (courseFilter === 'Excepcional') {
      if (!inv.exceptional) return false;
    } else if (courseFilter !== 'all' && inv.course !== courseFilter) {
      return false;
    }
    if (!q) return true;

    const matchText =
      inv.guestName.toLowerCase().includes(q) ||
      inv.student.toLowerCase().includes(q) ||
      inv.code.toLowerCase().includes(q) ||
      inv.guestRut.toLowerCase().includes(q) ||
      inv.course.toLowerCase().includes(q);
    const matchRut = qDigits.length >= 3 && inv.rutDigits.includes(qDigits);
    return matchText || matchRut;
  });
}

function buildPassCardHTML(inv, idPrefix = 'pass') {
  const isCheckedIn = Boolean(checkins[inv.code]);
  const cardId = `${idPrefix}-card-${inv.code}`;
  const qrId = `${idPrefix}-qr-${inv.code}`;
  const eventSubtitle = (currentEvent && (currentEvent.subtitle || currentEvent.name)) || 'Ceremonia de Licenciatura 2026';
  const institution = (currentEvent && currentEvent.institution) || 'Colegio Cerro Grande';

  const headerBg = inv.isFirstRow
    ? 'bg-[#1D4ED8] text-white'
    : 'bg-white text-slate-900 border-b-2 border-slate-900';

  const subtitleColor = inv.isFirstRow ? 'text-blue-100' : 'text-slate-500';
  const idBoxClasses = inv.isFirstRow
    ? 'bg-[#1D4ED8] text-white border-2 border-[#1E3A8A]'
    : 'bg-white text-slate-900 border-[3px] border-slate-900';
  const idSquareClasses = inv.isFirstRow
    ? 'bg-white/20 border-2 border-white text-white'
    : 'bg-white border-2 border-slate-900 text-slate-900';
  const outerBorder = inv.isFirstRow ? 'border-2 border-[#1D4ED8]' : 'border-2 border-slate-900';

  const exceptionalBadge = inv.exceptional
    ? `<div class="mt-2 inline-block px-3 py-1 rounded-full text-[10px] font-extrabold tracking-wider uppercase leading-none ${
        inv.isFirstRow ? 'bg-amber-300 text-slate-950' : 'bg-amber-100 text-amber-900 border border-amber-400'
      }">★ EXCEPCIONAL AUTORIZADO</div>`
    : '';

  const checkinBadge = isCheckedIn
    ? `<span class="checkin-badge inline-flex items-center gap-1 px-2 py-0.5 rounded-full text-[10px] font-bold bg-emerald-100 text-emerald-800 border border-emerald-300">✓ INGRESÓ ${escapeHtml(checkins[inv.code].time)}</span>`
    : '';

  return `
    <div class="pass-wrapper" data-code="${escapeHtml(inv.code)}">
      <article id="${cardId}" class="wallet-pass print-exact bg-white rounded-3xl shadow-md overflow-hidden ${outerBorder}">
        <div class="print-exact px-4 py-3.5 text-center ${headerBg}">
          <p class="text-[10px] font-extrabold uppercase tracking-[0.2em] ${subtitleColor}">${escapeHtml(institution)}</p>
          <h2 class="font-serif text-lg font-extrabold leading-tight mt-0.5">${escapeHtml(eventSubtitle)}</h2>
          ${exceptionalBadge}
        </div>

        <div class="px-4 pt-3.5 pb-2">
          <div class="print-exact rounded-2xl px-3.5 py-2.5 flex items-center justify-between gap-2 ${idBoxClasses}">
            <div class="flex items-center gap-2.5">
              <div class="print-exact w-9 h-9 rounded-xl flex items-center justify-center font-black text-sm leading-none shrink-0 ${idSquareClasses}">
                ${escapeHtml(inv.rowCode)}
              </div>
              <div class="leading-tight">
                <p class="text-xs font-black tracking-wide uppercase">${escapeHtml(inv.rowLabel)}</p>
                <p class="text-[10px] font-bold opacity-85 uppercase">${escapeHtml(inv.colorLabel)}</p>
              </div>
            </div>
            <span class="text-xs font-black leading-none px-2.5 py-1.5 rounded-lg ${inv.isFirstRow ? 'bg-white/20 text-white' : 'bg-slate-100 text-slate-900 border border-slate-300'}">
              INV. N° ${inv.guestNum}
            </span>
          </div>
        </div>

        <div class="px-4 py-2 text-center space-y-2">
          <div>
            <p class="text-[10px] font-bold uppercase tracking-wider text-slate-400">Invitado / Asistente</p>
            <p class="text-base font-extrabold text-slate-900 leading-snug mt-0.5">${escapeHtml(inv.guestName)}</p>
            <p class="text-xs font-mono font-semibold text-slate-600 mt-0.5">${inv.hasRut ? `RUT: ${escapeHtml(inv.guestRut)}` : escapeHtml(inv.guestRut)}</p>
          </div>

          <div class="bg-slate-50 rounded-xl px-3 py-2 border border-slate-200/80">
            <p class="text-[10px] font-bold uppercase tracking-wider text-slate-400">Estudiante / Grupo</p>
            <p class="text-xs font-bold text-slate-800">${escapeHtml(inv.student)}</p>
            <p class="text-[11px] font-semibold text-blue-700">${escapeHtml(inv.course)}</p>
          </div>
        </div>

        <div class="ticket-divider mt-1 px-4 pt-3 pb-3.5 text-center bg-slate-50/70">
          <div class="inline-block bg-white p-2 rounded-2xl border border-slate-200 shadow-xs">
            <div id="${qrId}" class="qr-box w-[128px] h-[128px] flex items-center justify-center"></div>
          </div>
          <p class="mt-2 font-mono text-[11px] font-extrabold text-slate-700 tracking-wider">${escapeHtml(inv.code)}</p>
          <p class="text-[10px] text-slate-400">Pase personal e intransferible • Presentar en ingreso</p>
          ${checkinBadge ? `<div class="mt-1.5">${checkinBadge}</div>` : ''}
        </div>
      </article>

      <div class="pass-actions no-print grid grid-cols-3 gap-2 mt-2">
        <button onclick="downloadPassPNG('${escapeHtml(inv.code)}')" class="py-2 px-2 rounded-xl bg-white hover:bg-slate-50 active:scale-95 border border-slate-200 text-slate-800 text-xs font-bold flex items-center justify-center gap-1 shadow-xs transition">
          <svg class="w-3.5 h-3.5 text-blue-600" fill="none" stroke="currentColor" stroke-width="2.2" viewBox="0 0 24 24"><path stroke-linecap="round" stroke-linejoin="round" d="M3 16.5v2.25A2.25 2.25 0 0 0 5.25 21h13.5A2.25 2.25 0 0 0 21 18.75V16.5M16.5 12 12 16.5m0 0L7.5 12m4.5 4.5V3" /></svg>
          PNG
        </button>
        <button onclick="shareWhatsApp('${escapeHtml(inv.code)}')" class="py-2 px-2 rounded-xl bg-emerald-600 hover:bg-emerald-700 active:scale-95 text-white text-xs font-bold flex items-center justify-center gap-1 shadow-xs transition">
          <svg class="w-3.5 h-3.5" fill="none" stroke="currentColor" stroke-width="2.2" viewBox="0 0 24 24"><path stroke-linecap="round" stroke-linejoin="round" d="M8.625 12a.375.375 0 1 1-.75 0 .375.375 0 0 1 .75 0Zm0 0H8.25m4.125 0a.375.375 0 1 1-.75 0 .375.375 0 0 1 .75 0Zm0 0H12m4.125 0a.375.375 0 1 1-.75 0 .375.375 0 0 1 .75 0Zm0 0h-.375M21 12c0 4.556-4.03 8.25-9 8.25a9.764 9.764 0 0 1-2.555-.337A5.972 5.972 0 0 1 5.41 20.97a5.969 5.969 0 0 1-.474-.065 4.48 4.48 0 0 0 .978-2.025c.09-.457-.133-.901-.467-1.226C3.93 16.178 3 14.189 3 12c0-4.556 4.03-8.25 9-8.25s9 3.694 9 8.25Z" /></svg>
          WhatsApp
        </button>
        <button onclick="printSinglePass('${escapeHtml(inv.code)}')" class="py-2 px-2 rounded-xl bg-slate-900 hover:bg-slate-800 active:scale-95 text-white text-xs font-bold flex items-center justify-center gap-1 shadow-xs transition">
          <svg class="w-3.5 h-3.5" fill="none" stroke="currentColor" stroke-width="2.2" viewBox="0 0 24 24"><path stroke-linecap="round" stroke-linejoin="round" d="M6.72 13.829c-.24.03-.48.062-.72.096m.72-.096a42.415 42.415 0 0 1 10.56 0m-10.56 0L6.34 18m10.94-4.171c.24.03.48.062.72.096m-.72-.096L17.66 18m0 0 .229 2.523a1.125 1.125 0 0 1-1.12 1.227H7.231c-.662 0-1.18-.568-1.12-1.227L6.34 18m11.318 0h1.091A2.25 2.25 0 0 0 21 15.75V9.456c0-1.081-.768-2.015-1.837-2.175a48.055 48.055 0 0 0-1.913-.247M6.34 18H5.25A2.25 2.25 0 0 1 3 15.75V9.456c0-1.081.768-2.015 1.837-2.175a48.041 48.041 0 0 1 1.913-.247m10.5 0a48.536 48.536 0 0 0-10.5 0m10.5 0V3.375c0-.621-.504-1.125-1.125-1.125h-8.25c-.621 0-1.125.504-1.125 1.125v3.659M18 10.5h.008v.008H18V10.5Zm-3 0h.008v.008H15V10.5Z" /></svg>
          Imprimir
        </button>
      </div>
    </div>
  `;
}

function renderPasses() {
  filteredInvitations = getFilteredInvitations();
  const listEl = document.getElementById('passes-list');
  const emptyEl = document.getElementById('empty-passes');
  document.getElementById('header-print-count').textContent = filteredInvitations.length;

  if (!filteredInvitations.length) {
    listEl.innerHTML = '';
    emptyEl.classList.remove('hidden');
    return;
  }

  emptyEl.classList.add('hidden');
  listEl.innerHTML = filteredInvitations.map((inv) => buildPassCardHTML(inv, 'pass')).join('');

  filteredInvitations.forEach((inv) => {
    const qrEl = document.getElementById(`pass-qr-${inv.code}`);
    renderQRIntoElement(qrEl, inv.qrPayload, inv.isFirstRow);
  });
}

// =========================================================================
// PESTAÑA ENVIAR
// =========================================================================
function renderSendList() {
  const q = sendSearchQuery.trim().toLowerCase();
  const total = studentsData.length;
  const sentCount = studentsData.filter((s) => Boolean(sentStatus[getStudentKey(s)])).length;
  const pendingCount = total - sentCount;
  const pct = total ? Math.round((sentCount / total) * 100) : 0;

  document.getElementById('send-cnt-sent').textContent = sentCount;
  document.getElementById('send-cnt-total').textContent = total;
  document.getElementById('send-pct-badge').textContent = `${pct}%`;
  document.getElementById('send-tab-all').textContent = total;
  document.getElementById('send-tab-pending').textContent = pendingCount;
  document.getElementById('send-tab-sent').textContent = sentCount;

  const filtered = studentsData.filter((s) => {
    const key = getStudentKey(s);
    const isSent = Boolean(sentStatus[key]);
    if (sendStatusFilter === 'pending' && isSent) return false;
    if (sendStatusFilter === 'sent' && !isSent) return false;
    if (!q) return true;
    const email = getStudentEmail(s).toLowerCase();
    return (
      s.student.toLowerCase().includes(q) ||
      s.course.toLowerCase().includes(q) ||
      email.includes(q)
    );
  });

  const listEl = document.getElementById('send-list');
  const emptyEl = document.getElementById('empty-send');

  if (!filtered.length) {
    listEl.innerHTML = '';
    emptyEl.classList.remove('hidden');
    return;
  }

  emptyEl.classList.add('hidden');
  const useRows = !currentEvent || currentEvent.useRows !== false;

  listEl.innerHTML = filtered
    .map((s) => {
      const key = getStudentKey(s);
      const safeKey = encodeURIComponent(key);
      const email = getStudentEmail(s);
      const isSent = Boolean(sentStatus[key]);
      const studentPasses = invitations.filter((inv) => inv.studentKey === key);
      const f1Count = studentPasses.filter((p) => p.isFirstRow).length;
      const f2Count = studentPasses.length - f1Count;

      const rowBadges = useRows
        ? `<span class="text-[10px] font-bold px-2 py-0.5 rounded-md bg-blue-50 text-blue-700">${f1Count} Azul</span>
           <span class="text-[10px] font-bold px-2 py-0.5 rounded-md bg-white text-slate-700 border border-slate-300">${f2Count} Blanco</span>`
        : `<span class="text-[10px] font-bold px-2 py-0.5 rounded-md bg-blue-50 text-blue-700">${studentPasses.length} pases</span>`;

      return `
        <div class="bg-white rounded-2xl p-3.5 border ${isSent ? 'border-emerald-300 bg-emerald-50/20' : 'border-slate-200'} shadow-xs space-y-2.5">
          <div class="flex items-start justify-between gap-2">
            <div class="min-w-0">
              <div class="flex items-center gap-1.5 flex-wrap">
                <span class="text-[10px] font-bold px-2 py-0.5 rounded-md ${s.exceptional ? 'bg-amber-100 text-amber-900' : 'bg-slate-100 text-slate-700'}">${escapeHtml(s.course)}</span>
                ${rowBadges}
              </div>
              <h3 class="text-sm font-extrabold text-slate-900 mt-1 leading-snug">${escapeHtml(s.student)}</h3>
            </div>

            <button onclick="toggleSentStatus('${safeKey}')" class="shrink-0 px-2.5 py-1 rounded-xl text-[11px] font-bold transition ${isSent ? 'bg-emerald-600 text-white' : 'bg-amber-50 text-amber-800 border border-amber-200'}">
              ${isSent ? '✓ Enviado' : 'Pendiente'}
            </button>
          </div>

          <div class="flex items-center gap-1.5">
            <input
              type="email"
              value="${escapeHtml(email)}"
              placeholder="Ingresar correo electrónico..."
              onchange="updateStudentEmail('${safeKey}', this.value)"
              class="flex-1 px-2.5 py-1.5 text-xs rounded-xl bg-slate-50 border border-slate-200 focus:bg-white focus:ring-2 focus:ring-blue-600 outline-none"
            />
          </div>

          <div class="grid grid-cols-3 gap-1.5 pt-0.5">
            <button onclick="downloadStudentZip('${safeKey}', this)" class="py-2 px-2 rounded-xl bg-blue-600 hover:bg-blue-700 active:scale-95 text-white text-[11px] font-bold flex items-center justify-center gap-1 shadow-xs transition">
              <svg class="w-3.5 h-3.5 shrink-0" fill="none" stroke="currentColor" stroke-width="2.2" viewBox="0 0 24 24"><path stroke-linecap="round" stroke-linejoin="round" d="M3 16.5v2.25A2.25 2.25 0 0 0 5.25 21h13.5A2.25 2.25 0 0 0 21 18.75V16.5M16.5 12 12 16.5m0 0L7.5 12m4.5 4.5V3" /></svg>
              Pack PNG
            </button>
            <button onclick="openGmailForStudent('${safeKey}')" class="py-2 px-2 rounded-xl bg-rose-600 hover:bg-rose-700 active:scale-95 text-white text-[11px] font-bold flex items-center justify-center gap-1 shadow-xs transition">
              <svg class="w-3.5 h-3.5 shrink-0" fill="none" stroke="currentColor" stroke-width="2.2" viewBox="0 0 24 24"><path stroke-linecap="round" stroke-linejoin="round" d="M21.75 6.75v10.5a2.25 2.25 0 0 1-2.25 2.25h-15a2.25 2.25 0 0 1-2.25-2.25V6.75m19.5 0A2.25 2.25 0 0 0 19.5 4.5h-15a2.25 2.25 0 0 0-2.25 2.25m19.5 0v.243a2.25 2.25 0 0 1-1.07 1.916l-7.5 4.615a2.25 2.25 0 0 1-2.36 0L3.32 8.91a2.25 2.25 0 0 1-1.07-1.916V6.75" /></svg>
              Abrir Gmail
            </button>
            <button onclick="printStudentPack('${safeKey}')" class="py-2 px-2 rounded-xl bg-slate-900 hover:bg-slate-800 active:scale-95 text-white text-[11px] font-bold flex items-center justify-center gap-1 shadow-xs transition">
              <svg class="w-3.5 h-3.5 shrink-0" fill="none" stroke="currentColor" stroke-width="2.2" viewBox="0 0 24 24"><path stroke-linecap="round" stroke-linejoin="round" d="M6.72 13.829c-.24.03-.48.062-.72.096m.72-.096a42.415 42.415 0 0 1 10.56 0m-10.56 0L6.34 18m10.94-4.171c.24.03.48.062.72.096m-.72-.096L17.66 18m0 0 .229 2.523a1.125 1.125 0 0 1-1.12 1.227H7.231c-.662 0-1.18-.568-1.12-1.227L6.34 18m11.318 0h1.091A2.25 2.25 0 0 0 21 15.75V9.456c0-1.081-.768-2.015-1.837-2.175a48.055 48.055 0 0 0-1.913-.247M6.34 18H5.25A2.25 2.25 0 0 1 3 15.75V9.456c0-1.081.768-2.015 1.837-2.175a48.041 48.041 0 0 1 1.913-.247m10.5 0a48.536 48.536 0 0 0-10.5 0m10.5 0V3.375c0-.621-.504-1.125-1.125-1.125h-8.25c-.621 0-1.125.504-1.125 1.125v3.659M18 10.5h.008v.008H18V10.5Zm-3 0h.008v.008H15V10.5Z" /></svg>
              Imprimir
            </button>
          </div>
        </div>
      `;
    })
    .join('');
}

async function updateStudentEmail(encodedKey, newVal) {
  if (!currentEvent) return;
  const key = decodeURIComponent(encodedKey);
  const email = String(newVal || '').trim();
  customEmails[key] = email;
  try {
    await apiFetch(`/api/events/${encodeURIComponent(currentEvent.id)}/emails`, {
      method: 'POST',
      body: JSON.stringify({ studentKey: key, email }),
    });
    showToast('Correo actualizado en servidor.', 'success');
  } catch (err) {
    showToast(err.message, 'error');
  }
}

async function toggleSentStatus(encodedKey) {
  if (!currentEvent) return;
  const key = decodeURIComponent(encodedKey);
  const nextSent = !sentStatus[key];
  try {
    const res = await apiFetch(`/api/events/${encodeURIComponent(currentEvent.id)}/sent`, {
      method: 'POST',
      body: JSON.stringify({ studentKey: key, sent: nextSent }),
    });
    sentStatus = res.sentStatus || {};
    renderSendList();
  } catch (err) {
    showToast(err.message, 'error');
  }
}

async function openGmailForStudent(encodedKey) {
  const key = decodeURIComponent(encodedKey);
  const studentObj = studentsData.find((s) => getStudentKey(s) === key);
  if (!studentObj) return;

  const email = getStudentEmail(studentObj);
  if (!email) {
    showToast('Ingresa primero un correo electrónico para este estudiante.', 'warning');
    return;
  }

  const eventName = (currentEvent && currentEvent.name) || 'Evento Colegio Cerro Grande';
  const studentPasses = invitations.filter((inv) => inv.studentKey === key);
  const guestLines = studentPasses
    .map((p) => {
      const sector = p.useRows
        ? (p.isFirstRow ? 'PRIMERA FILA (Identificador Azul)' : 'SEGUNDA FILA (Identificador Blanco)')
        : p.course;
      return `• Invitado N° ${p.guestNum}: ${p.guestName} (${p.guestRut}) — ${sector} | Código: ${p.code}`;
    })
    .join('\n');

  const subject = `Invitaciones ${eventName} - ${studentObj.student} (${studentObj.course})`;
  const body = [
    `Estimada familia de ${studentObj.student},`,
    '',
    `Adjuntamos las invitaciones digitales con código QR único para ${eventName}.`,
    '',
    `Detalle de invitados registrados (${studentPasses.length}):`,
    guestLines,
    '',
    'Importante:',
    '- Cada invitado debe presentar su pase digital en el teléfono o impreso al ingresar.',
    '',
    'Saludos cordiales,',
    'Colegio Cerro Grande',
  ].join('\n');

  const gmailUrl = `https://mail.google.com/mail/?view=cm&fs=1&to=${encodeURIComponent(email)}&su=${encodeURIComponent(subject)}&body=${encodeURIComponent(body)}`;
  window.open(gmailUrl, '_blank', 'noopener');

  if (currentEvent) {
    try {
      const res = await apiFetch(`/api/events/${encodeURIComponent(currentEvent.id)}/sent`, {
        method: 'POST',
        body: JSON.stringify({ studentKey: key, sent: true }),
      });
      sentStatus = res.sentStatus || {};
      renderSendList();
    } catch {}
  }
  showToast('Gmail abierto y marcado como enviado.', 'success');
}

async function renderOffscreenPassCanvas(inv) {
  const stage = document.createElement('div');
  stage.style.position = 'fixed';
  stage.style.left = '-9999px';
  stage.style.top = '0';
  stage.style.width = '380px';
  stage.style.padding = '12px';
  stage.style.background = '#f8fafc';
  stage.innerHTML = buildPassCardHTML(inv, 'exp');
  document.body.appendChild(stage);

  try {
    const cardEl = stage.querySelector(`#exp-card-${CSS.escape(inv.code)}`);
    const qrEl = stage.querySelector(`#exp-qr-${CSS.escape(inv.code)}`);

    const cardRect = cardEl.getBoundingClientRect();
    const qrRect = qrEl.getBoundingClientRect();

    const canvas = await html2canvas(cardEl, {
      scale: 2,
      backgroundColor: '#ffffff',
      useCORS: true,
      allowTaint: true,
      logging: false,
    });

    const fgColor = inv.isFirstRow ? '#1E3A8A' : '#0F172A';
    const qrCanvas = createQRCanvas(inv.qrPayload, fgColor, 512);
    if (!qrCanvas) throw new Error('No se pudo inicializar el generador de códigos QR.');

    if (cardRect.width > 0 && cardRect.height > 0) {
      const scaleX = canvas.width / cardRect.width;
      const scaleY = canvas.height / cardRect.height;
      const dx = Math.round((qrRect.left - cardRect.left) * scaleX);
      const dy = Math.round((qrRect.top - cardRect.top) * scaleY);
      const dw = Math.round(qrRect.width * scaleX);
      const dh = Math.round(qrRect.height * scaleY);

      const ctx = canvas.getContext('2d');
      ctx.save();
      ctx.setTransform(1, 0, 0, 1, 0, 0);
      ctx.imageSmoothingEnabled = false;
      ctx.fillStyle = '#FFFFFF';
      ctx.fillRect(dx, dy, dw, dh);
      ctx.drawImage(qrCanvas, dx, dy, dw, dh);
      ctx.restore();
    }
    return canvas;
  } finally {
    stage.remove();
  }
}

async function downloadStudentZip(encodedKey, btnEl) {
  const key = decodeURIComponent(encodedKey);
  const studentObj = studentsData.find((s) => getStudentKey(s) === key);
  if (!studentObj) return;

  if (typeof JSZip === 'undefined' || typeof html2canvas === 'undefined') {
    showToast('Librerías de exportación aún cargando. Intenta nuevamente.', 'warning');
    return;
  }

  const studentPasses = invitations.filter((inv) => inv.studentKey === key);
  if (!studentPasses.length) return;

  const origHtml = btnEl ? btnEl.innerHTML : '';
  if (btnEl) {
    btnEl.disabled = true;
    btnEl.textContent = 'Creando...';
  }

  try {
    showToast(`Generando ${studentPasses.length} invitaciones PNG...`, 'info');
    const zip = new JSZip();

    for (const inv of studentPasses) {
      const canvas = await renderOffscreenPassCanvas(inv);
      const dataUrl = canvas.toDataURL('image/png');
      const base64 = dataUrl.split(',')[1];
      const filaTag = inv.useRows ? (inv.isFirstRow ? '1raFila_AZUL' : '2daFila_BLANCO') : 'Pase';
      const fileName = `Inv${inv.guestNum}_${filaTag}_${slugify(inv.guestName)}.png`;
      zip.file(fileName, base64, { base64: true });
    }

    const blob = await zip.generateAsync({ type: 'blob' });
    const url = URL.createObjectURL(blob);
    const a = document.createElement('a');
    a.href = url;
    a.download = `Invitaciones_${slugify(studentObj.student)}.zip`;
    document.body.appendChild(a);
    a.click();
    a.remove();
    URL.revokeObjectURL(url);
    showToast('Pack ZIP descargado con éxito.', 'success');
  } catch (err) {
    console.error(err);
    showToast('Error al generar el pack ZIP.', 'error');
  } finally {
    if (btnEl) {
      btnEl.disabled = false;
      btnEl.innerHTML = origHtml;
    }
  }
}

function printStudentPack(encodedKey) {
  const key = decodeURIComponent(encodedKey);
  const studentPasses = invitations.filter((inv) => inv.studentKey === key);
  if (!studentPasses.length) return;

  const stage = document.getElementById('student-print-stage');
  stage.innerHTML = studentPasses.map((inv) => buildPassCardHTML(inv, 'stprint')).join('');
  studentPasses.forEach((inv) => {
    const qrEl = document.getElementById(`stprint-qr-${inv.code}`);
    renderQRIntoElement(qrEl, inv.qrPayload, inv.isFirstRow);
  });

  document.body.classList.add('printing-student-pack');
  setTimeout(() => {
    window.print();
    document.body.classList.remove('printing-student-pack');
    stage.innerHTML = '';
  }, 150);
}

// =========================================================================
// ACCIONES INDIVIDUALES DE PASE
// =========================================================================
async function downloadPassPNG(code) {
  const inv = invitations.find((i) => i.code === code);
  if (!inv) return;

  if (typeof html2canvas === 'undefined') {
    showToast('No se pudo generar el PNG.', 'error');
    return;
  }

  try {
    showToast('Generando imagen PNG...', 'info');
    const canvas = await renderOffscreenPassCanvas(inv);
    const link = document.createElement('a');
    const filaTag = inv.useRows ? (inv.isFirstRow ? '1raFila_AZUL' : '2daFila_BLANCO') : 'Pase';
    link.download = `${slugify((currentEvent && currentEvent.name) || 'Evento')}_${filaTag}_${slugify(inv.guestName)}.png`;
    link.href = canvas.toDataURL('image/png');
    link.click();
    showToast('Pase PNG descargado.', 'success');
  } catch (e) {
    console.error('Error al exportar PNG:', e);
    showToast('Error al exportar la imagen.', 'error');
  }
}

function shareWhatsApp(code) {
  const inv = invitations.find((i) => i.code === code);
  if (!inv) return;
  const eventName = (currentEvent && currentEvent.name) || 'Licenciatura 2026';

  const sectorText = inv.useRows
    ? (inv.isFirstRow ? 'PRIMERA FILA (Identificador Azul)' : 'SEGUNDA FILA (Identificador Blanco)')
    : inv.course;

  const msg = [
    `🎓 *${eventName}*`,
    '',
    `*Invitado(a):* ${inv.guestName}`,
    `*RUT:* ${inv.guestRut}`,
    `*Estudiante:* ${inv.student} (${inv.course})`,
    `*Ubicación:* ${sectorText} — Invitado N° ${inv.guestNum}`,
    `*Código QR:* ${inv.code}`,
    '',
    'Presenta tu pase digital o impreso al ingresar.',
  ].join('\n');

  window.open(`https://wa.me/?text=${encodeURIComponent(msg)}`, '_blank', 'noopener');
}

function printSinglePass(code) {
  const allWrappers = document.querySelectorAll('#passes-list .pass-wrapper');
  allWrappers.forEach((w) => w.classList.remove('print-target'));
  const target = document.querySelector(`#passes-list .pass-wrapper[data-code="${CSS.escape(code)}"]`);
  if (!target) return;

  target.classList.add('print-target');
  document.body.classList.add('printing-single');
  setTimeout(() => {
    window.print();
    document.body.classList.remove('printing-single');
    target.classList.remove('print-target');
  }, 100);
}

function printFilteredBatch() {
  if (activeTab !== 'pases') {
    switchTab('pases');
  }
  setTimeout(() => window.print(), 120);
}

// =========================================================================
// ESCÁNER QR Y VERIFICACIÓN
// =========================================================================
function updateHttpsCameraNotice() {
  const notice = document.getElementById('http-camera-notice');
  const link = document.getElementById('btn-open-https');
  if (!notice) return;

  const needHttps = !window.isSecureContext && location.hostname !== 'localhost' && location.hostname !== '127.0.0.1';
  notice.classList.toggle('hidden', !needHttps);

  if (needHttps && link && serverHealth.httpsEnabled) {
    const host = location.hostname === 'qr.ccg' || location.hostname === 'qr' ? serverHealth.lanIp : location.hostname;
    link.href = `https://${host}:${serverHealth.httpsPort}`;
    link.classList.remove('hidden');
  } else if (link) {
    link.classList.add('hidden');
  }
}

async function startCamera() {
  const errEl = document.getElementById('cam-error');
  errEl.classList.add('hidden');

  if (typeof Html5Qrcode === 'undefined') {
    errEl.textContent = 'Librería de cámara no disponible. Usa "Escanear Foto" o verificación manual.';
    errEl.classList.remove('hidden');
    return;
  }

  try {
    document.getElementById('cam-placeholder').classList.add('hidden');
    if (!html5QrScanner) {
      html5QrScanner = new Html5Qrcode('qr-reader');
    }
    await html5QrScanner.start(
      { facingMode: 'environment' },
      { fps: 10, qrbox: { width: 220, height: 220 } },
      (decodedText) => {
        const now = Date.now();
        if (decodedText === lastScannedCode && now - lastScannedTime < 2500) return;
        lastScannedCode = decodedText;
        lastScannedTime = now;
        verifyScannedInput(decodedText);
      },
      () => {}
    );
    isCameraRunning = true;
    document.getElementById('btn-start-cam').classList.add('hidden');
    document.getElementById('btn-stop-cam').classList.remove('hidden');
  } catch (err) {
    document.getElementById('cam-placeholder').classList.remove('hidden');
    errEl.textContent = 'No se pudo abrir el video en vivo (verifica permisos o usa HTTPS). Usa "Escanear Foto" o ingresa el código/RUT abajo.';
    errEl.classList.remove('hidden');
  }
}

async function stopCamera() {
  if (html5QrScanner && isCameraRunning) {
    try {
      await html5QrScanner.stop();
    } catch {}
  }
  isCameraRunning = false;
  document.getElementById('btn-start-cam').classList.remove('hidden');
  document.getElementById('btn-stop-cam').classList.add('hidden');
  document.getElementById('cam-placeholder').classList.remove('hidden');
}

async function handleScanPhoto(e) {
  const file = e.target.files && e.target.files[0];
  e.target.value = '';
  if (!file) return;

  if (typeof Html5Qrcode === 'undefined') {
    showToast('Librería de lectura QR no disponible.', 'error');
    return;
  }

  try {
    if (isCameraRunning) await stopCamera();
    if (!html5QrScanner) {
      html5QrScanner = new Html5Qrcode('qr-reader');
    }
    const decodedText = await html5QrScanner.scanFile(file, false);
    await verifyScannedInput(decodedText);
  } catch (err) {
    playBeep('err');
    showToast('No se detectó ningún código QR claro en la foto.', 'error');
  }
}

function handleManualVerify(e) {
  e.preventDefault();
  const input = document.getElementById('manual-input');
  const val = input.value.trim();
  if (!val) return;
  verifyScannedInput(val);
  input.value = '';
}

async function verifyScannedInput(rawText) {
  let lookup = String(rawText || '').trim();
  try {
    const parsed = JSON.parse(lookup);
    if (parsed && parsed.c) lookup = parsed.c;
  } catch {}

  const upper = lookup.toUpperCase();
  const digits = cleanRutDigits(lookup);

  let sigCandidate = '';
  const sigFromCode = upper.match(/-([A-Z0-9]{6})$/);
  if (sigFromCode) {
    sigCandidate = sigFromCode[1];
  } else if (/^[A-Z0-9]{6}$/.test(upper)) {
    sigCandidate = upper;
  }

  const inv =
    invitations.find((i) => i.code.toUpperCase() === upper) ||
    (sigCandidate ? invitations.find((i) => i.sig === sigCandidate) : null) ||
    (digits.length >= 6 ? invitations.find((i) => i.rutDigits === digits) : null);

  const box = document.getElementById('scan-result-box');

  if (!inv) {
    playBeep('err');
    box.className = 'rounded-2xl p-6 md:p-8 border-2 border-rose-500 bg-rose-50 text-center space-y-2 min-h-[260px] flex flex-col items-center justify-center';
    box.innerHTML = `
      <div class="w-14 h-14 rounded-2xl bg-rose-600 text-white flex items-center justify-center mx-auto font-black text-2xl">✕</div>
      <h2 class="text-xl font-black text-rose-800">PASE NO VÁLIDO</h2>
      <p class="text-xs text-rose-700">No se encontró ningún invitado registrado con "${escapeHtml(lookup)}" en ${escapeHtml((currentEvent && currentEvent.name) || 'este evento')}.</p>
    `;
    showToast('Código o RUT no encontrado.', 'error');
    return;
  }

  const alreadyIn = Boolean(checkins[inv.code]);
  const autoCheckin = document.getElementById('toggle-autocheckin').checked;

  if (!alreadyIn && autoCheckin) {
    await registerCheckin(inv.code, false);
    playBeep('ok');
  } else if (alreadyIn) {
    playBeep('warn');
  } else {
    playBeep('ok');
  }

  renderVerificationResult(inv, alreadyIn);
}

function renderVerificationResult(inv, wasAlreadyIn) {
  const box = document.getElementById('scan-result-box');
  const isNowIn = Boolean(checkins[inv.code]);
  const checkinTime = isNowIn ? checkins[inv.code].time : '';

  const sectorBanner = inv.useRows
    ? (inv.isFirstRow
        ? `<div class="w-full rounded-2xl bg-[#1D4ED8] text-white py-3 px-4 border-2 border-[#1E3A8A] shadow-sm">
             <p class="text-lg font-black tracking-wide">PRIMERA FILA • AZUL</p>
             <p class="text-xs font-semibold text-blue-100">Invitado N° ${inv.guestNum}</p>
           </div>`
        : `<div class="w-full rounded-2xl bg-white text-slate-900 py-3 px-4 border-[3px] border-slate-900 shadow-sm">
             <p class="text-lg font-black tracking-wide">SEGUNDA FILA • BLANCO</p>
             <p class="text-xs font-semibold text-slate-600">Invitado N° ${inv.guestNum}</p>
           </div>`)
    : `<div class="w-full rounded-2xl bg-[#1D4ED8] text-white py-3 px-4 border-2 border-[#1E3A8A] shadow-sm">
         <p class="text-lg font-black tracking-wide">${escapeHtml(inv.course.toUpperCase())}</p>
         <p class="text-xs font-semibold text-blue-100">Invitado N° ${inv.guestNum}</p>
       </div>`;

  const statusBanner = wasAlreadyIn
    ? `<div class="w-full px-3 py-2 rounded-xl bg-amber-100 text-amber-900 border border-amber-300 text-xs font-extrabold">⚠ YA INGRESÓ A LAS ${escapeHtml(checkinTime)}</div>`
    : isNowIn
      ? `<div class="w-full px-3 py-2 rounded-xl bg-emerald-600 text-white text-xs font-extrabold">✓ INGRESO REGISTRADO (${escapeHtml(checkinTime)})</div>`
      : `<div class="w-full px-3 py-2 rounded-xl bg-emerald-100 text-emerald-800 border border-emerald-300 text-xs font-extrabold">✓ PASE VÁLIDO — LISTO PARA INGRESAR</div>`;

  const exTag = inv.exceptional
    ? `<div class="inline-block px-2.5 py-0.5 rounded-full bg-amber-200 text-amber-950 text-[10px] font-black uppercase">★ EXCEPCIONAL AUTORIZADO</div>`
    : '';

  const actionBtn = !isNowIn
    ? `<button onclick="registerCheckin('${escapeHtml(inv.code)}', true)" class="w-full py-3 rounded-xl bg-emerald-600 hover:bg-emerald-700 active:scale-[0.99] text-white text-sm font-extrabold shadow">
         Confirmar Ingreso Ahora
       </button>`
    : `<button onclick="removeCheckin('${escapeHtml(inv.code)}')" class="w-full py-2.5 rounded-xl bg-slate-100 hover:bg-slate-200 text-slate-700 text-xs font-bold">
         Anular Marca de Ingreso
       </button>`;

  box.className = `rounded-2xl p-5 md:p-6 border-2 ${wasAlreadyIn ? 'border-amber-400 bg-amber-50/40' : 'border-emerald-500 bg-white'} text-center space-y-3 shadow-sm`;
  box.innerHTML = `
    ${statusBanner}
    ${sectorBanner}
    ${exTag}
    <div class="space-y-0.5">
      <p class="text-xl font-black text-slate-900">${escapeHtml(inv.guestName)}</p>
      <p class="text-xs font-mono text-slate-600">${inv.hasRut ? `RUT: ${escapeHtml(inv.guestRut)}` : escapeHtml(inv.guestRut)}</p>
      <p class="text-xs text-slate-600 pt-1">Responsable: <strong class="text-slate-900">${escapeHtml(inv.student)}</strong> (${escapeHtml(inv.course)})</p>
    </div>
    ${actionBtn}
  `;
}

async function registerCheckin(code, rerenderBox = true) {
  if (!currentEvent) return;
  const inv = invitations.find((i) => i.code === code);
  if (!inv) return;

  const ts = Date.now();
  const time = new Date(ts).toLocaleTimeString('es-CL', { hour: '2-digit', minute: '2-digit', second: '2-digit' });
  const device = navigator.userAgent.slice(0, 45);
  const wasAlreadyIn = Boolean(checkins[code]);

  if (!wasAlreadyIn) {
    checkins[code] = { time, ts, device };
    currentEvent.checkins = checkins;
    saveEventCache(currentEvent);
    updateStatsAndAttendance();
    renderPasses();
    if (rerenderBox) {
      renderVerificationResult(inv, false);
    }
  }

  try {
    const res = await apiFetch(`/api/events/${encodeURIComponent(currentEvent.id)}/checkins`, {
      method: 'POST',
      body: JSON.stringify({ code, ts, time, device }),
      timeoutMs: 3500,
    });
    setSyncIndicator(true);
    checkins = mergePendingIntoCheckins(currentEvent.id, res.checkins || {});
    currentEvent.checkins = checkins;
    saveEventCache(currentEvent);
    updateStatsAndAttendance();
    renderPasses();
    if (rerenderBox) {
      renderVerificationResult(inv, Boolean(res.alreadyIn && !wasAlreadyIn));
    }
    showToast(res.alreadyIn ? `Ya había ingresado: ${inv.guestName}` : `Ingreso registrado: ${inv.guestName}`, res.alreadyIn ? 'warning' : 'success');
  } catch (err) {
    if (err && err.status && err.status < 500) {
      showToast(err.message, 'error');
      return;
    }
    setSyncIndicator(false);
    enqueueOfflineAction({ eventId: currentEvent.id, type: 'checkin', code, ts, time, device });
    showToast(`Guardado en tableta (pendiente): ${inv.guestName}`, 'warning');
  }
}

async function removeCheckin(code) {
  if (!currentEvent) return;
  const inv = invitations.find((i) => i.code === code);
  const ts = Date.now();

  delete checkins[code];
  currentEvent.checkins = checkins;
  saveEventCache(currentEvent);
  updateStatsAndAttendance();
  renderPasses();
  if (inv) {
    renderVerificationResult(inv, false);
  }

  try {
    const res = await apiFetch(`/api/events/${encodeURIComponent(currentEvent.id)}/checkins/${encodeURIComponent(code)}`, {
      method: 'DELETE',
      timeoutMs: 3500,
    });
    setSyncIndicator(true);
    checkins = mergePendingIntoCheckins(currentEvent.id, res.checkins || {});
    currentEvent.checkins = checkins;
    saveEventCache(currentEvent);
    updateStatsAndAttendance();
    renderPasses();
    if (inv) {
      renderVerificationResult(inv, false);
    }
    showToast('Marca de ingreso anulada.', 'info');
  } catch (err) {
    if (err && err.status && err.status < 500) {
      showToast(err.message, 'error');
      return;
    }
    setSyncIndicator(false);
    enqueueOfflineAction({ eventId: currentEvent.id, type: 'remove', code, ts });
    showToast('Anulación guardada en tableta (pendiente).', 'warning');
  }
}

// =========================================================================
// ESTADÍSTICAS Y ASISTENCIA
// =========================================================================
function updateStatsAndAttendance() {
  const total = invitations.length;
  const f1Total = invitations.filter((i) => i.isFirstRow).length;
  const f2Total = total - f1Total;

  const checkedList = invitations
    .filter((i) => Boolean(checkins[i.code]))
    .sort((a, b) => (checkins[b.code].ts || 0) - (checkins[a.code].ts || 0));

  const totalIn = checkedList.length;
  const f1In = checkedList.filter((i) => i.isFirstRow).length;
  const f2In = totalIn - f1In;

  document.getElementById('cnt-all').textContent = total;
  document.getElementById('cnt-f1').textContent = f1Total;
  document.getElementById('cnt-f2').textContent = f2Total;

  document.getElementById('att-total-in').textContent = totalIn;
  document.getElementById('att-total-all').textContent = total;
  document.getElementById('att-total-pct').textContent = `${total ? Math.round((totalIn / total) * 100) : 0}%`;

  document.getElementById('att-f1-in').textContent = f1In;
  document.getElementById('att-f1-all').textContent = f1Total;
  document.getElementById('bar-f1').style.width = `${f1Total ? Math.round((f1In / f1Total) * 100) : 0}%`;

  document.getElementById('att-f2-in').textContent = f2In;
  document.getElementById('att-f2-all').textContent = f2Total;
  document.getElementById('bar-f2').style.width = `${f2Total ? Math.round((f2In / f2Total) * 100) : 0}%`;

  const listEl = document.getElementById('attendance-list');
  if (!checkedList.length) {
    listEl.innerHTML = '<div class="p-8 text-center text-xs text-slate-400">Aún no se registran ingresos.</div>';
    return;
  }

  listEl.innerHTML = checkedList
    .map(
      (inv) => `
      <div class="px-4 py-3 flex items-center justify-between gap-2">
        <div class="min-w-0">
          <div class="flex items-center gap-1.5">
            <span class="w-2.5 h-2.5 rounded-xs shrink-0 ${inv.isFirstRow ? 'bg-[#1D4ED8]' : 'bg-white border-2 border-slate-900'}"></span>
            <p class="text-xs font-bold text-slate-900 truncate">${escapeHtml(inv.guestName)}</p>
          </div>
          <p class="text-[11px] text-slate-500 truncate">${escapeHtml(inv.student)} • ${escapeHtml(inv.course)}</p>
        </div>
        <div class="text-right shrink-0">
          <p class="text-[11px] font-mono font-bold text-emerald-700">${escapeHtml(checkins[inv.code].time)}</p>
          <p class="text-[10px] font-semibold text-slate-400">${inv.useRows ? (inv.isFirstRow ? '1ª Fila' : '2ª Fila') : 'Presente'}</p>
        </div>
      </div>
    `
    )
    .join('');
}

function exportAttendanceCSV() {
  const headers = ['Código', 'Invitado', 'RUT', 'Sector/Fila', 'N° Invitado', 'Estudiante/Grupo', 'Curso', 'Estado', 'Hora Ingreso'];
  const rows = invitations.map((inv) => {
    const ci = checkins[inv.code];
    const sector = inv.useRows ? (inv.isFirstRow ? 'Primera Fila (Azul)' : 'Segunda Fila (Blanco)') : inv.course;
    return [
      inv.code,
      inv.guestName,
      inv.guestRut,
      sector,
      inv.guestNum,
      inv.student,
      inv.course,
      ci ? 'PRESENTE' : 'PENDIENTE',
      ci ? ci.time : '',
    ]
      .map((v) => `"${String(v).replace(/"/g, '""')}"`)
      .join(',');
  });

  const csv = '\uFEFF' + [headers.join(','), ...rows].join('\n');
  const blob = new Blob([csv], { type: 'text/csv;charset=utf-8;' });
  const url = URL.createObjectURL(blob);
  const a = document.createElement('a');
  a.href = url;
  a.download = `Asistencia_${slugify((currentEvent && currentEvent.name) || 'Evento')}.csv`;
  document.body.appendChild(a);
  a.click();
  a.remove();
  URL.revokeObjectURL(url);
  showToast('Archivo CSV de asistencia descargado.', 'success');
}

function openResetModal() {
  document.getElementById('reset-modal').classList.remove('hidden');
}

function closeResetModal() {
  document.getElementById('reset-modal').classList.add('hidden');
}

async function confirmResetCheckins() {
  if (!currentEvent) return;
  try {
    const res = await apiFetch(`/api/events/${encodeURIComponent(currentEvent.id)}/checkins/reset`, {
      method: 'POST',
      body: '{}',
    });
    checkins = res.checkins || {};
    updateStatsAndAttendance();
    renderPasses();
    closeResetModal();
    showToast('Todos los ingresos han sido reiniciados.', 'info');
  } catch (err) {
    showToast(err.message, 'error');
  }
}

// =========================================================================
// GESTIÓN DE EVENTOS Y CSV
// =========================================================================
function openNewEventModal() {
  document.getElementById('new-ev-name').value = '';
  document.getElementById('new-ev-subtitle').value = '';
  document.getElementById('new-ev-prefix').value = '';
  document.getElementById('new-ev-userows').checked = false;
  document.getElementById('new-event-modal').classList.remove('hidden');
}

function closeNewEventModal() {
  document.getElementById('new-event-modal').classList.add('hidden');
}

async function submitNewEvent(e) {
  e.preventDefault();
  const name = document.getElementById('new-ev-name').value.trim();
  const subtitle = document.getElementById('new-ev-subtitle').value.trim();
  const codePrefix = document.getElementById('new-ev-prefix').value.trim().toUpperCase();
  const useRows = document.getElementById('new-ev-userows').checked;
  if (!name) return;

  try {
    const res = await apiFetch('/api/events', {
      method: 'POST',
      body: JSON.stringify({ name, subtitle, codePrefix, useRows }),
    });
    closeNewEventModal();
    await refreshEventsListAndSelect(res.event.id);
    switchTab('ajustes');
    showToast(`Evento "${res.event.name}" creado. Ahora puedes importar su CSV.`, 'success');
  } catch (err) {
    showToast(err.message, 'error');
  }
}

async function saveCurrentEventSettings() {
  if (!currentEvent) return;
  const name = document.getElementById('edit-event-name').value.trim();
  const codePrefix = document.getElementById('edit-event-prefix').value.trim().toUpperCase();
  const useRows = document.getElementById('edit-event-userows').checked;
  if (!name) {
    showToast('El nombre del evento no puede quedar vacío.', 'warning');
    return;
  }
  try {
    await apiFetch(`/api/events/${encodeURIComponent(currentEvent.id)}`, {
      method: 'PATCH',
      body: JSON.stringify({ name, codePrefix, useRows }),
    });
    await refreshEventsListAndSelect(currentEvent.id);
    showToast('Configuración del evento guardada.', 'success');
  } catch (err) {
    showToast(err.message, 'error');
  }
}

function openDeleteEventModal() {
  if (eventsSummary.length <= 1) return;
  document.getElementById('delete-event-modal').classList.remove('hidden');
}

function closeDeleteEventModal() {
  document.getElementById('delete-event-modal').classList.add('hidden');
}

async function confirmDeleteEvent() {
  if (!currentEvent) return;
  try {
    await apiFetch(`/api/events/${encodeURIComponent(currentEvent.id)}`, { method: 'DELETE' });
    closeDeleteEventModal();
    localStorage.removeItem('ccg_qr_active_event_id');
    await refreshEventsListAndSelect();
    showToast('Evento eliminado.', 'info');
  } catch (err) {
    showToast(err.message, 'error');
  }
}

function handleCSVUpload(e) {
  const file = e.target.files && e.target.files[0];
  e.target.value = '';
  if (!file) return;

  const isExcel = /\.(xlsx|xls)$/i.test(file.name);
  if (isExcel) {
    if (typeof XLSX === 'undefined') {
      showToast('Librería Excel no disponible. Recarga la página.', 'error');
      return;
    }
    const reader = new FileReader();
    reader.onload = (ev) => {
      try {
        const data = new Uint8Array(ev.target.result);
        const workbook = XLSX.read(data, { type: 'array' });
        const firstSheet = workbook.SheetNames[0];
        if (!firstSheet) {
          showToast('El archivo Excel no tiene hojas.', 'warning');
          return;
        }
        const rows = XLSX.utils.sheet_to_json(workbook.Sheets[firstSheet], { header: 1, defval: '', raw: false });
        const tsv = rows
          .filter((r) => Array.isArray(r) && r.some((cell) => String(cell || '').trim() !== ''))
          .map((r) => r.map((cell) => String(cell || '').replace(/[\r\n\t]+/g, ' ').trim()).join('\t'))
          .join('\n');
        document.getElementById('csv-textarea').value = tsv;
        showToast(`Excel "${file.name}" cargado. Presiona "Procesar e Importar".`, 'info');
      } catch (err) {
        console.error(err);
        showToast('No se pudo leer el archivo Excel.', 'error');
      }
    };
    reader.readAsArrayBuffer(file);
    return;
  }

  const reader = new FileReader();
  reader.onload = (ev) => {
    document.getElementById('csv-textarea').value = ev.target.result || '';
    showToast('Archivo cargado. Presiona "Procesar e Importar".', 'info');
  };
  reader.readAsText(file, 'UTF-8');
}

function parseDelimitedLine(line, delimiter) {
  const result = [];
  let cur = '';
  let inQuotes = false;
  for (let i = 0; i < line.length; i++) {
    const ch = line[i];
    if (ch === '"') {
      if (inQuotes && line[i + 1] === '"') {
        cur += '"';
        i++;
      } else {
        inQuotes = !inQuotes;
      }
    } else if (ch === delimiter && !inQuotes) {
      result.push(cur.trim());
      cur = '';
    } else {
      cur += ch;
    }
  }
  result.push(cur.trim());
  return result;
}

async function processCSVImport() {
  if (!currentEvent) return;
  const raw = document.getElementById('csv-textarea').value.trim();
  if (!raw) {
    showToast('Pega filas o sube un archivo CSV primero.', 'warning');
    return;
  }

  const lines = raw.split(/\r?\n/).filter((l) => l.trim().length > 0);
  if (!lines.length) return;

  const first = lines[0];
  const delimiter = first.includes('\t') ? '\t' : (first.includes(';') && !first.includes(',') ? ';' : ',');
  const firstCols = parseDelimitedLine(first, delimiter);
  const isSheetsFormat = firstCols.length >= 7;
  const parsedMap = new Map();

  lines.forEach((line, idx) => {
    const cols = parseDelimitedLine(line, delimiter);
    if (idx === 0 && (cols[0]?.toLowerCase().includes('marca') || cols[0]?.toLowerCase().includes('invitado') || cols[0]?.toLowerCase().includes('nombre') || cols[2]?.toLowerCase().includes('nombre'))) {
      return;
    }

    if (isSheetsFormat) {
      if (cols.length < 7) return;
      const email = (cols[1] || '').trim();
      const studentName = [cols[2], cols[3], cols[4]].filter(Boolean).join(' ').replace(/\s+/g, ' ').trim();
      const course = (cols[5] || '').trim() || 'General';
      if (!studentName) return;

      const guests = [];
      for (let g = 6; g < cols.length; g += 2) {
        const gName = (cols[g] || '').trim();
        const gRut = (cols[g + 1] || '').trim();
        if (gName) guests.push([gName, gRut]);
      }
      if (!guests.length) return;

      const dedupeKey = `${studentName.toLowerCase()}_${course.toLowerCase()}`;
      parsedMap.set(dedupeKey, { student: studentName, course, email, guests });
    } else {
      // Formato simple: Invitado, RUT, Estudiante/Grupo, Curso/Sector, Correo (opcional)
      const gName = (cols[0] || '').trim();
      if (!gName) return;
      const gRut = (cols[1] || '').trim();
      const studentName = (cols[2] || gName).trim();
      const course = (cols[3] || 'General').trim();
      const email = (cols[4] || '').trim();
      const key = `${studentName.toLowerCase()}__${course.toLowerCase()}`;
      if (!parsedMap.has(key)) {
        parsedMap.set(key, { student: studentName, course, email, guests: [] });
      }
      parsedMap.get(key).guests.push([gName, gRut]);
    }
  });

  const imported = Array.from(parsedMap.values());
  if (!imported.length) {
    showToast('No se pudieron leer registros válidos del CSV.', 'error');
    return;
  }

  const modeEl = document.querySelector('input[name="import-mode"]:checked');
  const mode = modeEl ? modeEl.value : 'merge';

  try {
    const res = await apiFetch(`/api/events/${encodeURIComponent(currentEvent.id)}/import`, {
      method: 'POST',
      body: JSON.stringify({ students: imported, mode }),
    });
    document.getElementById('csv-textarea').value = '';
    await refreshEventsListAndSelect(currentEvent.id);
    switchTab('pases');
    if (mode === 'merge') {
      const dupMsg = res.skippedDuplicates ? ` (${res.skippedDuplicates} duplicado(s) omitido(s))` : '';
      showToast(`Agregados ${res.addedGuests} invitado(s) nuevo(s)${dupMsg}. Total: ${invitations.length} pases.`, 'success');
    } else {
      showToast(`Lista reemplazada: ${studentsData.length} registros (${invitations.length} pases).`, 'success');
    }
  } catch (err) {
    showToast(err.message, 'error');
  }
}

async function restoreDefaultDataset() {
  if (!currentEvent || !currentEvent.isDefault) return;
  try {
    await apiFetch(`/api/events/${encodeURIComponent(currentEvent.id)}/restore-default`, {
      method: 'POST',
      body: '{}',
    });
    await refreshEventsListAndSelect(currentEvent.id);
    switchTab('pases');
    showToast('Datos originales restaurados (227 pases).', 'success');
  } catch (err) {
    showToast(err.message, 'error');
  }
}

// =========================================================================
// NAVEGACIÓN Y FILTROS
// =========================================================================
function switchTab(tabName) {
  activeTab = tabName;
  if (tabName !== 'escaner' && isCameraRunning) {
    stopCamera();
  }

  const tabs = ['pases', 'enviar', 'escaner', 'asistencia', 'ajustes'];
  tabs.forEach((t) => {
    const sec = document.getElementById(`tab-${t}`);
    const btn = document.getElementById(`bnav-${t}`);
    if (t === tabName) {
      sec.classList.remove('hidden');
      btn.className = 'bnav-btn flex flex-col items-center justify-center py-1.5 rounded-xl text-blue-700 bg-blue-50 font-bold transition';
    } else {
      sec.classList.add('hidden');
      btn.className = 'bnav-btn flex flex-col items-center justify-center py-1.5 rounded-xl text-slate-500 hover:bg-slate-100 font-semibold transition';
    }
  });

  if (tabName === 'enviar') renderSendList();
  if (tabName === 'asistencia') updateStatsAndAttendance();
  if (tabName === 'escaner') updateHttpsCameraNotice();
  window.scrollTo({ top: 0, behavior: 'smooth' });
}

function setRowFilter(val) {
  rowFilter = val;
  const pills = {
    all: document.getElementById('pill-row-all'),
    F1: document.getElementById('pill-row-F1'),
    F2: document.getElementById('pill-row-F2'),
  };

  if (pills.all) pills.all.className = `row-pill shrink-0 px-3 py-1.5 rounded-xl text-xs font-bold transition ${val === 'all' ? 'bg-slate-900 text-white' : 'bg-slate-100 text-slate-600'}`;
  if (pills.F1) pills.F1.className = `row-pill shrink-0 px-3 py-1.5 rounded-xl text-xs font-bold flex items-center gap-1.5 transition ${val === 'F1' ? 'bg-[#1D4ED8] text-white border border-[#1E3A8A]' : 'bg-blue-50 text-blue-800 border border-blue-200'}`;
  if (pills.F2) pills.F2.className = `row-pill shrink-0 px-3 py-1.5 rounded-xl text-xs font-bold flex items-center gap-1.5 transition ${val === 'F2' ? 'bg-slate-900 text-white border-2 border-slate-900' : 'bg-white text-slate-800 border-2 border-slate-800'}`;

  renderPasses();
}

function setCourseFilter(val) {
  courseFilter = val;
  updateCoursePillStyles();
  renderPasses();
}

function setSendStatusFilter(val) {
  sendStatusFilter = val;
  const pills = {
    all: document.getElementById('pill-send-all'),
    pending: document.getElementById('pill-send-pending'),
    sent: document.getElementById('pill-send-sent'),
  };

  pills.all.className = `send-pill shrink-0 px-3 py-1.5 rounded-xl text-xs font-bold transition ${val === 'all' ? 'bg-slate-900 text-white' : 'bg-slate-100 text-slate-600'}`;
  pills.pending.className = `send-pill shrink-0 px-3 py-1.5 rounded-xl text-xs font-semibold transition ${val === 'pending' ? 'bg-amber-600 text-white font-bold' : 'bg-amber-50 text-amber-800 border border-amber-200'}`;
  pills.sent.className = `send-pill shrink-0 px-3 py-1.5 rounded-xl text-xs font-semibold transition ${val === 'sent' ? 'bg-emerald-600 text-white font-bold' : 'bg-emerald-50 text-emerald-800 border border-emerald-200'}`;

  renderSendList();
}

function clearSearch() {
  searchQuery = '';
  document.getElementById('filter-search').value = '';
  document.getElementById('btn-clear-search').classList.add('hidden');
  renderPasses();
}

function clearSendSearch() {
  sendSearchQuery = '';
  document.getElementById('send-search').value = '';
  document.getElementById('btn-clear-send-search').classList.add('hidden');
  renderSendList();
}

function resetAllFilters() {
  clearSearch();
  setRowFilter('all');
  setCourseFilter('all');
}

// =========================================================================
// INICIALIZACIÓN
// =========================================================================
async function loadServerHealth() {
  try {
    serverHealth = await apiFetch('/api/health');
    const httpUrl = `http://${serverHealth.lanIp}:${serverHealth.port}`;
    document.getElementById('lan-http-url').textContent = httpUrl;

    if (serverHealth.httpsEnabled) {
      const httpsUrl = `https://${serverHealth.lanIp}:${serverHealth.httpsPort}`;
      document.getElementById('lan-https-url').textContent = httpsUrl;
      document.getElementById('lan-https-wrap').classList.remove('hidden');
    }

    const qrBox = document.getElementById('lan-access-qr');
    renderQRIntoElement(qrBox, serverHealth.httpsEnabled ? `https://${serverHealth.lanIp}:${serverHealth.httpsPort}` : httpUrl, true);
    updateHttpsCameraNotice();
  } catch {}
}

document.addEventListener('DOMContentLoaded', async () => {
  loadPendingQueue();
  renderSyncBadge();

  if ('serviceWorker' in navigator && (window.isSecureContext || location.hostname === 'localhost' || location.hostname === '127.0.0.1')) {
    navigator.serviceWorker.register('/sw.js').catch(() => {});
  }

  window.addEventListener('online', () => {
    setSyncIndicator(true);
    syncPendingAndRefresh(false);
  });

  window.addEventListener('offline', () => {
    setSyncIndicator(false);
    showToast('Sin red Wi-Fi. La tableta sigue operando en modo local.', 'warning');
  });

  // Reintento automático cada 8s si hay cola pendiente o se perdió la conexión
  setInterval(() => {
    if (!isOnline || pendingQueue.length > 0) {
      syncPendingAndRefresh(false);
    }
  }, 8000);

  document.getElementById('filter-search').addEventListener('input', (e) => {
    searchQuery = e.target.value;
    document.getElementById('btn-clear-search').classList.toggle('hidden', !searchQuery);
    renderPasses();
  });

  document.getElementById('send-search').addEventListener('input', (e) => {
    sendSearchQuery = e.target.value;
    document.getElementById('btn-clear-send-search').classList.toggle('hidden', !sendSearchQuery);
    renderSendList();
  });

  await loadServerHealth();
  try {
    await refreshEventsListAndSelect();
    if (pendingQueue.length > 0 && isOnline) {
      await syncPendingAndRefresh(false);
    }
  } catch (err) {
    showToast('No se pudo conectar con el servidor LAN.', 'error');
  }
});
