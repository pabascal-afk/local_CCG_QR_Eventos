const http = require('http');
const https = require('https');
const fs = require('fs');
const path = require('path');
const os = require('os');
const { exec, execFileSync } = require('child_process');

const PORT = parseInt(process.env.PORT || '3800', 10) || 3800;
const HTTPS_PORT = parseInt(process.env.HTTPS_PORT || '3843', 10) || 3843;
const HOST = process.env.HOST || '0.0.0.0';

const DATA_DIR = path.join(__dirname, 'data');
const DB_PATH = path.join(DATA_DIR, 'db.json');
const DB_TMP_PATH = path.join(DATA_DIR, 'db.json.tmp');
const SEED_PATH = path.join(DATA_DIR, 'seed_licenciatura_2026.json');
const CERTS_DIR = path.join(DATA_DIR, 'certs');
const PUBLIC_DIR = path.join(__dirname, 'public');

const MIME_TYPES = {
  '.html': 'text/html; charset=utf-8',
  '.js': 'application/javascript; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.json': 'application/json; charset=utf-8',
  '.png': 'image/png',
  '.jpg': 'image/jpeg',
  '.jpeg': 'image/jpeg',
  '.svg': 'image/svg+xml',
  '.ico': 'image/x-icon',
};

// Map<eventId, Set<http.ServerResponse>>
const sseClients = new Map();

function detectLanIp() {
  const ifaces = os.networkInterfaces();
  let fallback = '127.0.0.1';
  for (const name of Object.keys(ifaces)) {
    const lower = name.toLowerCase();
    if (lower.includes('virtual') || lower.includes('vmware') || lower.includes('wsl') || lower.includes('loopback') || lower.includes('vethernet')) {
      continue;
    }
    for (const addr of ifaces[name] || []) {
      if (addr.family === 'IPv4' && !addr.internal) {
        if (addr.address.startsWith('192.168.3.')) return addr.address;
        fallback = addr.address;
      }
    }
  }
  return fallback;
}

function ensureFirewallRule(port, label) {
  if (process.platform !== 'win32' || !port) return;
  const ruleName = `QR Eventos CCG (${label} ${port})`;
  const cmd = `netsh advfirewall firewall show rule name="${ruleName}" >nul 2>&1 || netsh advfirewall firewall add rule name="${ruleName}" dir=in action=allow protocol=TCP localport=${port}`;
  try {
    exec(cmd, { windowsHide: true, timeout: 5000 }, () => {});
  } catch {}
}

function loadSeedStudents() {
  if (!fs.existsSync(SEED_PATH)) return [];
  try {
    const raw = fs.readFileSync(SEED_PATH, 'utf8');
    const parsed = JSON.parse(raw);
    return Array.isArray(parsed) ? parsed : [];
  } catch (err) {
    console.error('[QR] Error cargando seed_licenciatura_2026.json:', err.message);
    return [];
  }
}

function createDefaultDb() {
  return {
    events: [
      {
        id: 'licenciatura-2026',
        name: 'Licenciatura 2026',
        subtitle: 'Ceremonia de Licenciatura 2026',
        institution: 'Colegio Cerro Grande',
        codePrefix: 'LIC26',
        useRows: true,
        row1Label: 'PRIMERA FILA',
        row1ColorLabel: 'IDENTIFICADOR AZUL',
        row2Label: 'SEGUNDA FILA',
        row2ColorLabel: 'IDENTIFICADOR BLANCO',
        createdAt: new Date().toISOString(),
        isDefault: true,
        students: loadSeedStudents(),
        checkins: {},
        sentStatus: {},
        customEmails: {},
      },
    ],
  };
}

function ensureDbDir() {
  if (!fs.existsSync(DATA_DIR)) {
    fs.mkdirSync(DATA_DIR, { recursive: true });
  }
}

function loadDb() {
  ensureDbDir();
  if (!fs.existsSync(DB_PATH)) {
    const initial = createDefaultDb();
    saveDb(initial);
    return initial;
  }
  try {
    const raw = fs.readFileSync(DB_PATH, 'utf8');
    const parsed = JSON.parse(raw);
    if (!parsed || !Array.isArray(parsed.events) || parsed.events.length === 0) {
      const initial = createDefaultDb();
      saveDb(initial);
      return initial;
    }
    return parsed;
  } catch (err) {
    console.error('[QR] Error leyendo db.json, usando respaldo inicial:', err.message);
    const initial = createDefaultDb();
    saveDb(initial);
    return initial;
  }
}

function saveDb(dbObj) {
  ensureDbDir();
  fs.writeFileSync(DB_TMP_PATH, JSON.stringify(dbObj, null, 2), 'utf8');
  fs.renameSync(DB_TMP_PATH, DB_PATH);
}

let db = loadDb();

function countGuestsInStudents(students) {
  let count = 0;
  for (const s of students || []) {
    for (const g of s.guests || []) {
      if (String(g[0] || '').trim()) count++;
    }
  }
  return count;
}

function summarizeEvent(ev) {
  const students = Array.isArray(ev.students) ? ev.students : [];
  const checkins = ev.checkins && typeof ev.checkins === 'object' ? ev.checkins : {};
  return {
    id: ev.id,
    name: ev.name,
    subtitle: ev.subtitle || ev.name,
    institution: ev.institution || 'Colegio Cerro Grande',
    codePrefix: ev.codePrefix || 'EVT',
    useRows: ev.useRows !== false,
    row1Label: ev.row1Label || 'PRIMERA FILA',
    row1ColorLabel: ev.row1ColorLabel || 'IDENTIFICADOR AZUL',
    row2Label: ev.row2Label || 'SEGUNDA FILA',
    row2ColorLabel: ev.row2ColorLabel || 'IDENTIFICADOR BLANCO',
    createdAt: ev.createdAt,
    isDefault: Boolean(ev.isDefault),
    studentCount: students.length,
    guestCount: countGuestsInStudents(students),
    checkedInCount: Object.keys(checkins).length,
  };
}

function slugifyId(text) {
  const base = String(text || 'evento')
    .normalize('NFD')
    .replace(/[\u0300-\u036f]/g, '')
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, '-')
    .replace(/^-+|-+$/g, '') || 'evento';
  let candidate = base;
  let n = 2;
  while (db.events.some((e) => e.id === candidate)) {
    candidate = `${base}-${n++}`;
  }
  return candidate;
}

function broadcastEvent(eventId, type, payload) {
  const clients = sseClients.get(eventId);
  if (!clients || clients.size === 0) return;
  const msg = `event: ${type}\ndata: ${JSON.stringify(payload)}\n\n`;
  for (const res of clients) {
    try {
      res.write(msg);
    } catch {
      clients.delete(res);
    }
  }
}

function sendJson(res, statusCode, data) {
  const body = JSON.stringify(data);
  res.writeHead(statusCode, {
    'Content-Type': 'application/json; charset=utf-8',
    'Cache-Control': 'no-store',
  });
  res.end(body);
}

function readJsonBody(req, maxBytes = 10 * 1024 * 1024) {
  return new Promise((resolve, reject) => {
    let size = 0;
    const chunks = [];
    req.on('data', (chunk) => {
      size += chunk.length;
      if (size > maxBytes) {
        reject(new Error('PAYLOAD_TOO_LARGE'));
        req.destroy();
        return;
      }
      chunks.push(chunk);
    });
    req.on('end', () => {
      const raw = Buffer.concat(chunks).toString('utf8').trim();
      if (!raw) return resolve({});
      try {
        resolve(JSON.parse(raw));
      } catch {
        reject(new Error('INVALID_JSON'));
      }
    });
    req.on('error', reject);
  });
}

function findOpenSslBinary() {
  const candidates = [
    'openssl',
    'C:\\Program Files\\Git\\usr\\bin\\openssl.exe',
    'C:\\Program Files\\Git\\mingw64\\bin\\openssl.exe',
    'C:\\Program Files (x86)\\Git\\usr\\bin\\openssl.exe',
  ];
  const localAppData = process.env.LOCALAPPDATA || '';
  if (localAppData) {
    const ghDesktop = path.join(localAppData, 'GitHubDesktop');
    if (fs.existsSync(ghDesktop)) {
      try {
        const dirs = fs.readdirSync(ghDesktop).filter((d) => d.startsWith('app-')).sort().reverse();
        for (const d of dirs) {
          candidates.push(path.join(ghDesktop, d, 'resources', 'app', 'git', 'usr', 'bin', 'openssl.exe'));
        }
      } catch {}
    }
  }
  for (const bin of candidates) {
    try {
      if (bin !== 'openssl' && !fs.existsSync(bin)) continue;
      execFileSync(bin, ['version'], { windowsHide: true, stdio: 'ignore', timeout: 2500 });
      return bin;
    } catch {}
  }
  return null;
}

function ensureSelfSignedCert(lanIp) {
  const keyPath = path.join(CERTS_DIR, 'server.key');
  const certPath = path.join(CERTS_DIR, 'server.crt');
  if (fs.existsSync(keyPath) && fs.existsSync(certPath)) {
    return { key: fs.readFileSync(keyPath), cert: fs.readFileSync(certPath) };
  }
  const opensslBin = findOpenSslBinary();
  if (!opensslBin) return null;

  try {
    fs.mkdirSync(CERTS_DIR, { recursive: true });
    const cnfPath = path.join(CERTS_DIR, 'openssl.cnf');
    const sanLines = ['DNS.1 = localhost', 'DNS.2 = qr.ccg', 'DNS.3 = qr', 'IP.1 = 127.0.0.1'];
    if (lanIp && lanIp !== '127.0.0.1') {
      sanLines.push(`IP.2 = ${lanIp}`);
    }
    const cnf = [
      '[req]',
      'default_bits = 2048',
      'prompt = no',
      'default_md = sha256',
      'x509_extensions = v3_req',
      'distinguished_name = dn',
      '[dn]',
      'CN = qr.ccg',
      'O = Colegio Cerro Grande',
      '[v3_req]',
      'subjectAltName = @alt_names',
      '[alt_names]',
      ...sanLines,
      '',
    ].join('\n');
    fs.writeFileSync(cnfPath, cnf, 'utf8');
    execFileSync(
      opensslBin,
      ['req', '-x509', '-nodes', '-days', '825', '-newkey', 'rsa:2048', '-keyout', keyPath, '-out', certPath, '-config', cnfPath],
      { windowsHide: true, stdio: 'ignore', timeout: 10000 }
    );
    if (fs.existsSync(keyPath) && fs.existsSync(certPath)) {
      return { key: fs.readFileSync(keyPath), cert: fs.readFileSync(certPath) };
    }
  } catch (err) {
    console.warn('[QR] No se pudo generar certificado HTTPS autofirmado:', err.message);
  }
  return null;
}

let httpsEnabled = false;
const lanIp = detectLanIp();

async function handleApi(req, res, pathname) {
  const parts = pathname.split('/').filter(Boolean); // ['api', ...]

  // GET /api/health
  if (req.method === 'GET' && pathname === '/api/health') {
    return sendJson(res, 200, {
      ok: true,
      service: 'ccg-qr-eventos',
      port: PORT,
      httpsPort: HTTPS_PORT,
      httpsEnabled,
      lanIp,
      eventsCount: db.events.length,
    });
  }

  // GET /api/events
  if (req.method === 'GET' && pathname === '/api/events') {
    return sendJson(res, 200, { events: db.events.map(summarizeEvent) });
  }

  // POST /api/events
  if (req.method === 'POST' && pathname === '/api/events') {
    const body = await readJsonBody(req);
    const name = String(body.name || '').trim();
    if (!name) {
      return sendJson(res, 400, { error: 'El nombre del evento es obligatorio.' });
    }
    const rawPrefix = String(body.codePrefix || name.replace(/[^a-zA-Z0-9]/g, '').slice(0, 5) || 'EVT')
      .toUpperCase()
      .replace(/[^A-Z0-9]/g, '')
      .slice(0, 8) || 'EVT';

    const newEvent = {
      id: slugifyId(name),
      name,
      subtitle: String(body.subtitle || name).trim(),
      institution: String(body.institution || 'Colegio Cerro Grande').trim(),
      codePrefix: rawPrefix,
      useRows: body.useRows !== false,
      row1Label: String(body.row1Label || 'PRIMERA FILA').trim(),
      row1ColorLabel: String(body.row1ColorLabel || 'IDENTIFICADOR AZUL').trim(),
      row2Label: String(body.row2Label || 'SEGUNDA FILA').trim(),
      row2ColorLabel: String(body.row2ColorLabel || 'IDENTIFICADOR BLANCO').trim(),
      createdAt: new Date().toISOString(),
      isDefault: false,
      students: Array.isArray(body.students) ? body.students : [],
      checkins: {},
      sentStatus: {},
      customEmails: {},
    };

    db.events.push(newEvent);
    saveDb(db);
    return sendJson(res, 201, { event: newEvent, summary: summarizeEvent(newEvent) });
  }

  // Routes under /api/events/:id
  if (parts[0] === 'api' && parts[1] === 'events' && parts[2]) {
    const eventId = decodeURIComponent(parts[2]);
    const ev = db.events.find((e) => e.id === eventId);
    if (!ev) {
      return sendJson(res, 404, { error: 'Evento no encontrado.' });
    }

    // GET /api/events/:id
    if (req.method === 'GET' && parts.length === 3) {
      return sendJson(res, 200, { event: ev });
    }

    // PATCH /api/events/:id
    if (req.method === 'PATCH' && parts.length === 3) {
      const body = await readJsonBody(req);
      if (body.name !== undefined && String(body.name).trim()) {
        ev.name = String(body.name).trim();
      }
      if (body.subtitle !== undefined) {
        ev.subtitle = String(body.subtitle).trim() || ev.name;
      }
      if (body.codePrefix !== undefined && String(body.codePrefix).trim()) {
        ev.codePrefix = String(body.codePrefix).trim().toUpperCase().replace(/[^A-Z0-9]/g, '').slice(0, 8) || ev.codePrefix;
      }
      if (body.useRows !== undefined) {
        ev.useRows = Boolean(body.useRows);
      }
      if (body.institution !== undefined && String(body.institution).trim()) {
        ev.institution = String(body.institution).trim();
      }
      saveDb(db);
      broadcastEvent(ev.id, 'reload', { event: ev });
      return sendJson(res, 200, { event: ev, summary: summarizeEvent(ev) });
    }

    // DELETE /api/events/:id
    if (req.method === 'DELETE' && parts.length === 3) {
      if (db.events.length <= 1) {
        return sendJson(res, 400, { error: 'Debe existir al menos un evento activo.' });
      }
      db.events = db.events.filter((e) => e.id !== eventId);
      saveDb(db);
      broadcastEvent(eventId, 'deleted', { eventId });
      return sendJson(res, 200, { ok: true, events: db.events.map(summarizeEvent) });
    }

    // GET /api/events/:id/stream (SSE)
    if (req.method === 'GET' && parts[3] === 'stream' && parts.length === 4) {
      res.writeHead(200, {
        'Content-Type': 'text/event-stream; charset=utf-8',
        'Cache-Control': 'no-cache, no-transform',
        Connection: 'keep-alive',
      });
      res.write(`event: connected\ndata: ${JSON.stringify({ eventId: ev.id, ts: Date.now() })}\n\n`);

      if (!sseClients.has(ev.id)) sseClients.set(ev.id, new Set());
      const clients = sseClients.get(ev.id);
      clients.add(res);

      const heartbeat = setInterval(() => {
        try {
          res.write(': heartbeat\n\n');
        } catch {
          clearInterval(heartbeat);
          clients.delete(res);
        }
      }, 25000);

      req.on('close', () => {
        clearInterval(heartbeat);
        clients.delete(res);
      });
      return;
    }

    // POST /api/events/:id/checkins
    if (req.method === 'POST' && parts[3] === 'checkins' && parts.length === 4) {
      const body = await readJsonBody(req);
      const code = String(body.code || '').trim();
      if (!code) return sendJson(res, 400, { error: 'Código de pase requerido.' });

      ev.checkins = ev.checkins || {};
      const existing = ev.checkins[code];
      if (existing) {
        return sendJson(res, 200, { ok: true, alreadyIn: true, checkin: existing, checkins: ev.checkins });
      }

      const ts = typeof body.ts === 'number' && Number.isFinite(body.ts) ? body.ts : Date.now();
      const time =
        typeof body.time === 'string' && body.time.trim()
          ? body.time.trim().slice(0, 20)
          : new Date(ts).toLocaleTimeString('es-CL', { hour: '2-digit', minute: '2-digit', second: '2-digit' });

      const checkin = {
        time,
        ts,
        device: String(body.device || '').slice(0, 60),
      };
      ev.checkins[code] = checkin;
      saveDb(db);
      broadcastEvent(ev.id, 'checkin', { code, checkin, checkins: ev.checkins });
      return sendJson(res, 200, { ok: true, alreadyIn: false, checkin, checkins: ev.checkins });
    }

    // POST /api/events/:id/sync (fusión sin pérdida de cola offline)
    if (req.method === 'POST' && parts[3] === 'sync' && parts.length === 4) {
      const body = await readJsonBody(req);
      const actions = Array.isArray(body.actions) ? [...body.actions] : [];
      actions.sort((a, b) => (Number(a.ts) || 0) - (Number(b.ts) || 0));

      ev.checkins = ev.checkins || {};
      let changed = false;
      let applied = 0;

      for (const act of actions) {
        if (!act || !act.code) continue;
        const code = String(act.code).trim();
        const actTs = typeof act.ts === 'number' && Number.isFinite(act.ts) ? act.ts : Date.now();
        const actTime =
          typeof act.time === 'string' && act.time.trim()
            ? act.time.trim().slice(0, 20)
            : new Date(actTs).toLocaleTimeString('es-CL', { hour: '2-digit', minute: '2-digit', second: '2-digit' });

        if (act.type === 'checkin') {
          const existing = ev.checkins[code];
          if (!existing || actTs < (Number(existing.ts) || Infinity)) {
            ev.checkins[code] = {
              time: actTime,
              ts: actTs,
              device: String(act.device || '').slice(0, 60),
            };
            changed = true;
            applied++;
          }
        } else if (act.type === 'remove') {
          const existing = ev.checkins[code];
          if (existing && actTs >= (Number(existing.ts) || 0)) {
            delete ev.checkins[code];
            changed = true;
            applied++;
          }
        }
      }

      if (changed) {
        saveDb(db);
        broadcastEvent(ev.id, 'checkin', { code: null, checkin: null, checkins: ev.checkins });
      }

      return sendJson(res, 200, {
        ok: true,
        applied,
        checkins: ev.checkins,
        sentStatus: ev.sentStatus || {},
        customEmails: ev.customEmails || {},
      });
    }

    // POST /api/events/:id/checkins/reset
    if (req.method === 'POST' && parts[3] === 'checkins' && parts[4] === 'reset' && parts.length === 5) {
      ev.checkins = {};
      saveDb(db);
      broadcastEvent(ev.id, 'reset', { checkins: ev.checkins });
      return sendJson(res, 200, { ok: true, checkins: ev.checkins });
    }

    // DELETE /api/events/:id/checkins/:code
    if (req.method === 'DELETE' && parts[3] === 'checkins' && parts[4] && parts.length === 5) {
      const code = decodeURIComponent(parts[4]);
      ev.checkins = ev.checkins || {};
      delete ev.checkins[code];
      saveDb(db);
      broadcastEvent(ev.id, 'checkin', { code, checkin: null, checkins: ev.checkins });
      return sendJson(res, 200, { ok: true, checkins: ev.checkins });
    }

    // POST /api/events/:id/sent
    if (req.method === 'POST' && parts[3] === 'sent' && parts.length === 4) {
      const body = await readJsonBody(req);
      const studentKey = String(body.studentKey || '').trim();
      if (!studentKey) return sendJson(res, 400, { error: 'studentKey requerido.' });

      ev.sentStatus = ev.sentStatus || {};
      if (body.sent) {
        ev.sentStatus[studentKey] =
          typeof body.sent === 'string'
            ? body.sent
            : new Date().toLocaleTimeString('es-CL', { hour: '2-digit', minute: '2-digit' });
      } else {
        delete ev.sentStatus[studentKey];
      }
      saveDb(db);
      broadcastEvent(ev.id, 'sent', { sentStatus: ev.sentStatus });
      return sendJson(res, 200, { ok: true, sentStatus: ev.sentStatus });
    }

    // POST /api/events/:id/emails
    if (req.method === 'POST' && parts[3] === 'emails' && parts.length === 4) {
      const body = await readJsonBody(req);
      const studentKey = String(body.studentKey || '').trim();
      if (!studentKey) return sendJson(res, 400, { error: 'studentKey requerido.' });

      ev.customEmails = ev.customEmails || {};
      ev.customEmails[studentKey] = String(body.email || '').trim();
      saveDb(db);
      broadcastEvent(ev.id, 'email', { customEmails: ev.customEmails });
      return sendJson(res, 200, { ok: true, customEmails: ev.customEmails });
    }

    // POST /api/events/:id/import
    if (req.method === 'POST' && parts[3] === 'import' && parts.length === 4) {
      const body = await readJsonBody(req);
      if (!Array.isArray(body.students)) {
        return sendJson(res, 400, { error: 'Lista de estudiantes/invitados inválida.' });
      }
      const mode = body.mode === 'replace' ? 'replace' : 'merge';
      let addedStudents = 0;
      let addedGuests = 0;
      let skippedDuplicates = 0;

      if (mode === 'replace') {
        ev.students = body.students;
        addedStudents = body.students.length;
        addedGuests = countGuestsInStudents(body.students);
        if (body.replaceCheckins) {
          ev.checkins = {};
        }
      } else {
        ev.students = Array.isArray(ev.students) ? ev.students : [];
        const normText = (v) => String(v || '').trim().replace(/\s+/g, ' ').toLowerCase();
        const normRut = (v) => String(v || '').replace(/[^0-9kK]/g, '').toUpperCase();

        for (const incoming of body.students) {
          if (!incoming || !String(incoming.student || '').trim()) continue;
          const inStudent = String(incoming.student).trim();
          const inCourse = String(incoming.course || 'General').trim();
          const inEmail = String(incoming.email || '').trim();
          const inGuests = Array.isArray(incoming.guests) ? incoming.guests : [];
          if (!inGuests.length) continue;

          const existing = ev.students.find(
            (s) => normText(s.student) === normText(inStudent) && normText(s.course) === normText(inCourse)
          );

          if (existing) {
            if (!String(existing.email || '').trim() && inEmail) {
              existing.email = inEmail;
            }
            existing.guests = Array.isArray(existing.guests) ? existing.guests : [];
            for (const g of inGuests) {
              const gName = String((g && g[0]) || '').trim();
              const gRut = String((g && g[1]) || '').trim();
              if (!gName) continue;
              const gRutDigits = normRut(gRut);
              const gNameNorm = normText(gName);
              const dup = existing.guests.some((eg) => {
                const egNameNorm = normText(eg && eg[0]);
                const egRutDigits = normRut(eg && eg[1]);
                if (gRutDigits.length >= 6 && egRutDigits === gRutDigits) return true;
                return egNameNorm === gNameNorm;
              });
              if (dup) {
                skippedDuplicates++;
              } else {
                existing.guests.push(g.length > 2 ? [gName, gRut, g[2]] : [gName, gRut]);
                addedGuests++;
              }
            }
          } else {
            const cleanGuests = [];
            for (const g of inGuests) {
              const gName = String((g && g[0]) || '').trim();
              const gRut = String((g && g[1]) || '').trim();
              if (!gName) continue;
              cleanGuests.push(g.length > 2 ? [gName, gRut, g[2]] : [gName, gRut]);
            }
            if (cleanGuests.length) {
              ev.students.push({
                student: inStudent,
                course: inCourse,
                email: inEmail,
                ...(incoming.exceptional ? { exceptional: true } : {}),
                guests: cleanGuests,
              });
              addedStudents++;
              addedGuests += cleanGuests.length;
            }
          }
        }
      }

      saveDb(db);
      broadcastEvent(ev.id, 'reload', { event: ev });
      return sendJson(res, 200, {
        ok: true,
        mode,
        addedStudents,
        addedGuests,
        skippedDuplicates,
        event: ev,
        summary: summarizeEvent(ev),
      });
    }

    // POST /api/events/:id/restore-default
    if (req.method === 'POST' && parts[3] === 'restore-default' && parts.length === 4) {
      if (!ev.isDefault) {
        return sendJson(res, 400, { error: 'Solo el evento original Licenciatura 2026 tiene respaldo por defecto.' });
      }
      ev.students = loadSeedStudents();
      saveDb(db);
      broadcastEvent(ev.id, 'reload', { event: ev });
      return sendJson(res, 200, { ok: true, event: ev, summary: summarizeEvent(ev) });
    }
  }

  return sendJson(res, 404, { error: 'Ruta API no encontrada.' });
}

function serveStatic(req, res, pathname) {
  let relPath = pathname === '/' ? 'index.html' : pathname.replace(/^\/+/, '');
  relPath = path.normalize(relPath).replace(/^(\.\.[\/\\])+/, '');
  let fullPath = path.join(PUBLIC_DIR, relPath);

  if (!fullPath.startsWith(PUBLIC_DIR) || !fs.existsSync(fullPath) || fs.statSync(fullPath).isDirectory()) {
    fullPath = path.join(PUBLIC_DIR, 'index.html');
  }

  const ext = path.extname(fullPath).toLowerCase();
  const mime = MIME_TYPES[ext] || 'application/octet-stream';
  fs.readFile(fullPath, (err, content) => {
    if (err) {
      res.writeHead(500, { 'Content-Type': 'text/plain; charset=utf-8' });
      res.end('Error interno al leer archivo estático.');
      return;
    }
    res.writeHead(200, { 'Content-Type': mime, 'Cache-Control': 'no-cache' });
    res.end(content);
  });
}

function createRequestHandler() {
  return async (req, res) => {
    try {
      const urlObj = new URL(req.url, `http://${req.headers.host || 'localhost'}`);
      const pathname = decodeURIComponent(urlObj.pathname);

      if (pathname.startsWith('/api/')) {
        await handleApi(req, res, pathname);
        return;
      }

      if (req.method === 'GET' || req.method === 'HEAD') {
        serveStatic(req, res, pathname);
        return;
      }

      sendJson(res, 405, { error: 'Método no permitido.' });
    } catch (err) {
      if (err && err.message === 'INVALID_JSON') {
        sendJson(res, 400, { error: 'JSON inválido en la solicitud.' });
        return;
      }
      if (err && err.message === 'PAYLOAD_TOO_LARGE') {
        sendJson(res, 413, { error: 'Solicitud demasiado grande.' });
        return;
      }
      console.error('[QR] Error en request:', err);
      if (!res.headersSent) {
        sendJson(res, 500, { error: 'Error interno del servidor.' });
      }
    }
  };
}

const handler = createRequestHandler();
const httpServer = http.createServer(handler);

httpServer.listen(PORT, HOST, () => {
  ensureFirewallRule(PORT, 'HTTP');
  console.log(`[QR EVENTOS] Servidor HTTP activo en http://0.0.0.0:${PORT}`);
  console.log(`[QR EVENTOS] Acceso Tablet LAN: http://${lanIp}:${PORT} (o http://qr.ccg con Proxy :80)`);
  console.log(`[QR EVENTOS] Eventos cargados: ${db.events.length} (${db.events.map((e) => e.name).join(', ')})`);
});

httpServer.on('error', (err) => {
  console.error(`[QR EVENTOS] Error HTTP en puerto ${PORT}:`, err.message);
  process.exit(1);
});

let httpsServer = null;
const certCreds = ensureSelfSignedCert(lanIp);
if (certCreds) {
  try {
    httpsServer = https.createServer(certCreds, handler);
    httpsServer.listen(HTTPS_PORT, HOST, () => {
      httpsEnabled = true;
      ensureFirewallRule(HTTPS_PORT, 'HTTPS');
      console.log(`[QR EVENTOS] Servidor HTTPS (cámara tablet) activo en https://${lanIp}:${HTTPS_PORT}`);
    });
    httpsServer.on('error', (err) => {
      httpsEnabled = false;
      console.warn(`[QR EVENTOS] No se pudo iniciar HTTPS en :${HTTPS_PORT}:`, err.message);
    });
  } catch (err) {
    httpsEnabled = false;
    console.warn('[QR EVENTOS] Error iniciando HTTPS:', err.message);
  }
} else {
  console.log('[QR EVENTOS] Modo HTTP activo (OpenSSL no disponible; en tablets usar "Escanear desde Foto" o Proxy HTTPS).');
}

function shutdown() {
  try { httpServer.close(); } catch {}
  try { if (httpsServer) httpsServer.close(); } catch {}
  process.exit(0);
}

process.on('SIGINT', shutdown);
process.on('SIGTERM', shutdown);
