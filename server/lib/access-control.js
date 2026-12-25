'use strict';
/**
 * Motor unificado de control de acceso (peatonal + vehicular) — Sistemas VB Seguridad.
 *
 * Un mismo núcleo para cualquier rubro: puntos de acceso (puerta, molinete, portón, barrera), reglas por
 * tipo de persona (personal, socio, paciente, residente, abonado, cliente, proveedor), estacionamiento con
 * tickets y tarifa, asistencia del personal, turnos, antipassback, geocerca y relés de cualquier marca.
 *
 * Todo se guarda en data/access-control.json (configuración, tickets, turnos) y data/access-log.jsonl
 * (registro unificado). Las personas siguen en data/access.json (AccessStore).
 */
const fs = require('fs');
const path = require('path');
const crypto = require('crypto');

/* ───────────── Rubros (plantillas) ───────────── */
const TEMPLATES = {
  comercio: {
    label: 'Comercio / local', desc: 'Puerta con timbre para clientes y acceso del personal y proveedores.',
    points: [{ name: 'Puerta principal', type: 'PEDESTRIAN', dir: 'BIDIRECTIONAL', mode: 'GENERAL' }],
    roles: ['Dueño', 'Empleado', 'Proveedor', 'Cliente'],
  },
  gimnasio: {
    label: 'Gimnasio / club', desc: 'Socios con cuota al día y apto físico vigente; evita prestar el acceso con una espera entre ingresos.',
    points: [{ name: 'Molinete de ingreso', type: 'PEDESTRIAN', dir: 'ENTRY', mode: 'GYM', antipassback: true }, { name: 'Salida', type: 'PEDESTRIAN', dir: 'EXIT', mode: 'GYM', antipassback: true }],
    roles: ['Dueño', 'Empleado', 'Socio'],
  },
  consultorio: {
    label: 'Consultorio / clínica', desc: 'Pacientes con turno (15 minutos antes y después) y aviso al profesional.',
    points: [{ name: 'Puerta de consultorio', type: 'PEDESTRIAN', dir: 'BIDIRECTIONAL', mode: 'CLINIC' }],
    roles: ['Dueño', 'Empleado', 'Paciente'],
  },
  oficina: {
    label: 'Oficina / empresa / industria', desc: 'Personal por franja horaria con fichaje automático de asistencia.',
    points: [{ name: 'Acceso del personal', type: 'PEDESTRIAN', dir: 'BIDIRECTIONAL', mode: 'STAFF' }],
    roles: ['Dueño', 'Empleado', 'Proveedor'],
  },
  estacionamiento: {
    label: 'Estacionamiento / cochera', desc: 'Abonados mensuales y clientes por hora con ticket digital, tarifa y salida controlada por pago.',
    points: [{ name: 'Entrada vehicular', type: 'VEHICULAR', dir: 'ENTRY', mode: 'PARKING' }, { name: 'Salida vehicular', type: 'VEHICULAR', dir: 'EXIT', mode: 'PARKING' }],
    roles: ['Dueño', 'Empleado', 'Abonado'],
  },
  barrio: {
    label: 'Barrio / edificio', desc: 'Residentes las 24 horas (a pie o en auto), visitas con pase y proveedores en horario.',
    points: [{ name: 'Portón de vehículos', type: 'VEHICULAR', dir: 'BIDIRECTIONAL', mode: 'RESIDENTIAL' }, { name: 'Puerta peatonal', type: 'PEDESTRIAN', dir: 'BIDIRECTIONAL', mode: 'RESIDENTIAL' }],
    roles: ['Dueño', 'Empleado', 'Residente', 'Proveedor'],
  },
};
const TYPES = ['PEDESTRIAN', 'VEHICULAR'];
const DIRS = ['ENTRY', 'EXIT', 'BIDIRECTIONAL'];
const MODES = ['GENERAL', 'GYM', 'CLINIC', 'STAFF', 'PARKING', 'RESIDENTIAL'];
const RELAYS = ['main', 'esp32', 'shelly', 'shelly2', 'http', 'mqtt', 'none'];

const DEFAULT_RULES = {
  gym: { requirePaid: true, requireMedical: false, cooldownMin: 10 },
  clinic: { beforeMin: 15, afterMin: 15 },
  staff: { useSchedule: true, toleranceMin: 15 },
  parking: {
    capacity: 30, currency: 'ARS',
    tariff: { freeMin: 10, firstMin: 60, firstPrice: 2000, stepMin: 30, stepPrice: 800, dayMax: 15000, graceMin: 15 },
    autoTicketLpr: true, paymentLink: '', mpToken: '',
  },
  remote: { enabled: true, requireGeo: true, ring: true },
  antipassbackResetH: 12,
};

/* ───────────── utilidades ───────────── */
const id6 = () => { const A = 'ABCDEFGHJKMNPQRSTUVWXYZ23456789'; let s = ''; const b = crypto.randomBytes(6); for (const x of b) s += A[x % A.length]; return s; };
const sha = (s) => crypto.createHash('sha256').update(String(s)).digest('hex');
const today = (d = new Date()) => `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')}`;
const fmtD = (iso) => { const [y, m, d] = String(iso).split('-'); return `${d}/${m}/${y}`; };
const hhmm = (d) => new Date(d).toLocaleTimeString('es-AR', { hour: '2-digit', minute: '2-digit', hour12: false });
const clamp = (n, a, b, d) => { const x = Number(n); return Number.isFinite(x) ? Math.max(a, Math.min(b, x)) : d; };
const str = (s, n) => String(s == null ? '' : s).replace(/[\r\n<>]/g, '').trim().slice(0, n);

/** Distancia en metros (haversine). */
function distanceM(a, b) {
  const R = 6371000; const r = (x) => (x * Math.PI) / 180;
  const dLat = r(b.lat - a.lat); const dLng = r(b.lng - a.lng);
  const h = Math.sin(dLat / 2) ** 2 + Math.cos(r(a.lat)) * Math.cos(r(b.lat)) * Math.sin(dLng / 2) ** 2;
  return 2 * R * Math.asin(Math.sqrt(h));
}

/** Patente argentina: AAA123 (viejo), AA123BB (Mercosur). Acepta otros formatos de 5 a 8 caracteres. */
function normPlate(s) {
  const p = String(s || '').toUpperCase().replace(/[^A-Z0-9]/g, '');
  if (!/^[A-Z0-9]{5,8}$/.test(p)) return null;
  const format = /^[A-Z]{3}\d{3}$/.test(p) ? 'AR' : /^[A-Z]{2}\d{3}[A-Z]{2}$/.test(p) ? 'MERCOSUR' : /^[A-Z]\d{3}[A-Z]{3}$/.test(p) ? 'MOTO' : 'OTRO';
  return { plate: p, format };
}
const fmtPlate = (p) => (/^[A-Z]{2}\d{3}[A-Z]{2}$/.test(p) ? `${p.slice(0, 2)} ${p.slice(2, 5)} ${p.slice(5)}` : /^[A-Z]{3}\d{3}$/.test(p) ? `${p.slice(0, 3)} ${p.slice(3)}` : p);

/** Tarifa de estacionamiento. minutes = tiempo total. */
function feeFor(minutes, t) {
  if (minutes <= (t.freeMin || 0)) return 0;
  const one = (m) => {
    if (m <= 0) return 0;
    let a = t.firstPrice || 0;
    if (m > t.firstMin) a += Math.ceil((m - t.firstMin) / Math.max(1, t.stepMin)) * (t.stepPrice || 0);
    return t.dayMax ? Math.min(a, t.dayMax) : a;
  };
  if (!t.dayMax) return one(minutes);
  const days = Math.floor(minutes / 1440); const rest = minutes % 1440;
  return days * t.dayMax + one(rest);
}

/* ───────────── Relés ───────────── */
/**
 * Pulso momentáneo ("inching") en el relé del punto.
 *  main     → cerradura principal del sistema (ESP32 vinculado en Configuración)
 *  esp32    → otra placa ESP32 con el firmware SVB (POST /open?ms= con X-Token)
 *  shelly   → Shelly Gen1 (Shelly 1 / 1PM): /relay/0?turn=on&timer=segundos
 *  shelly2  → Shelly Plus / Pro (Gen2+): /rpc/Switch.Set?id=0&on=true&toggle_after=segundos
 *  http     → cualquier relé con URL (Sonoff DIY, Tasmota, controladora de barrera): GET/POST configurable
 *  mqtt     → publica en un tema (Sonoff/Tasmota/ESPHome por MQTT)
 */
async function pulseRelay(relay, ms, { mainRelay, mqtt } = {}) {
  const dur = clamp(ms, 100, 10000, 3000);
  const r = relay || { kind: 'main' };
  const timeout = AbortSignal.timeout(5000);
  const secs = Math.max(1, Math.round(dur / 1000));
  try {
    switch (r.kind) {
      case 'none': return { ok: true, simulated: true, ms: dur };
      case 'main': return mainRelay ? await mainRelay(dur) : { ok: true, simulated: true, ms: dur };
      case 'esp32': {
        const res = await fetch(`${String(r.url).replace(/\/$/, '')}/open?ms=${dur}`, { method: 'POST', headers: { 'X-Token': r.token || '' }, signal: timeout });
        return { ok: res.ok, ms: dur, status: res.status };
      }
      case 'shelly': {
        const u = `${String(r.url).replace(/\/$/, '')}/relay/${clamp(r.channel, 0, 3, 0)}?turn=on&timer=${secs}`;
        const res = await fetch(u, { headers: r.token ? { Authorization: 'Basic ' + Buffer.from(r.token).toString('base64') } : {}, signal: timeout });
        return { ok: res.ok, ms: secs * 1000, status: res.status };
      }
      case 'shelly2': {
        const u = `${String(r.url).replace(/\/$/, '')}/rpc/Switch.Set?id=${clamp(r.channel, 0, 3, 0)}&on=true&toggle_after=${(dur / 1000).toFixed(1)}`;
        const res = await fetch(u, { signal: timeout });
        return { ok: res.ok, ms: dur, status: res.status };
      }
      case 'http': {
        const fill = (s) => String(s || '').replace(/\{ms\}/g, dur).replace(/\{s\}/g, secs);
        const res = await fetch(fill(r.url), { method: r.method === 'POST' ? 'POST' : 'GET', headers: { ...(r.token ? { Authorization: r.token } : {}), ...(r.body ? { 'Content-Type': 'application/json' } : {}) }, body: r.method === 'POST' && r.body ? fill(r.body) : undefined, signal: timeout });
        return { ok: res.ok, ms: dur, status: res.status };
      }
      case 'mqtt': {
        if (!mqtt || !mqtt.connected) return { ok: false, ms: dur, error: 'MQTT no conectado' };
        mqtt.publish(r.topic, String(r.payload || 'ON').replace(/\{ms\}/g, dur));
        return { ok: true, ms: dur };
      }
      default: return { ok: false, ms: dur, error: 'Relé desconocido' };
    }
  } catch (e) {
    return { ok: false, ms: dur, error: e.name === 'TimeoutError' || e.name === 'AbortError' ? 'El relé no responde' : e.message };
  }
}

function normRelay(b = {}) {
  const kind = RELAYS.includes(b.kind) ? b.kind : 'main';
  const out = { kind };
  if (['esp32', 'shelly', 'shelly2', 'http'].includes(kind)) {
    const url = String(b.url || '').trim();
    if (!/^https?:\/\/[^\s]+$/i.test(url)) throw new Error('Dirección del relé: debe empezar con http:// (ej. http://192.168.1.50)');
    out.url = url.slice(0, 300);
  }
  if (b.token) out.token = String(b.token).slice(0, 200);
  if (b.channel !== undefined) out.channel = clamp(b.channel, 0, 3, 0);
  if (kind === 'http') { out.method = b.method === 'POST' ? 'POST' : 'GET'; if (b.body) out.body = String(b.body).slice(0, 500); }
  if (kind === 'mqtt') {
    if (!/^[\w/+#.-]{1,120}$/.test(String(b.topic || ''))) throw new Error('Tema MQTT no válido');
    out.topic = String(b.topic); out.payload = String(b.payload || 'ON').slice(0, 120);
  }
  return out;
}

/* ───────────── Almacén ───────────── */
class AccessControl {
  /**
   * @param {object} o
   * @param {string} o.dataDir
   * @param {object} o.people  AccessStore (personas, PIN, NFC, passkeys, horario)
   */
  constructor({ dataDir, people, vault = null, encrypt = false }) {
    this.file = path.join(dataDir, 'access-control.json');
    this.logFile = path.join(dataDir, 'access-log.jsonl');
    this.people = people; this.vault = vault; this.encrypt = !!(encrypt && vault);
    let doc = {};
    try {
      let t = fs.readFileSync(this.file, 'utf8');
      if (t.startsWith('enc:v1:')) t = vault.decrypt(t.trim());
      doc = JSON.parse(t);
    } catch { /* primera vez */ }
    this.template = TEMPLATES[doc.template] ? doc.template : 'comercio';
    this.rules = mergeRules(DEFAULT_RULES, doc.rules || {});
    this.points = Array.isArray(doc.points) && doc.points.length ? doc.points : TEMPLATES[this.template].points.map((p) => this._point(p));
    this.tickets = Array.isArray(doc.tickets) ? doc.tickets : [];
    this.appointments = Array.isArray(doc.appointments) ? doc.appointments : [];
    this.attendance = Array.isArray(doc.attendance) ? doc.attendance : [];
    this.invites = Array.isArray(doc.invites) ? doc.invites : [];
    this.inside = doc.inside && typeof doc.inside === 'object' ? doc.inside : {}; // personId -> {at, point}
    this.lastIn = doc.lastIn && typeof doc.lastIn === 'object' ? doc.lastIn : {}; // `${person}:${point}` -> ts
    this.recent = [];
    try { this.recent = fs.readFileSync(this.logFile, 'utf8').trim().split('\n').slice(-300).map((l) => JSON.parse(l)).reverse(); } catch { /* sin registro */ }
  }
  save() {
    const now = Date.now();
    // Mantenimiento: tickets cerrados > 60 días, turnos pasados > 30 días, asistencia > 400 días, invitaciones vencidas
    this.tickets = this.tickets.filter((t) => t.status !== 'EXITED' || now - Date.parse(t.exitAt || t.entryAt) < 60 * 864e5).slice(-5000);
    this.appointments = this.appointments.filter((a) => now - Date.parse(a.at) < 30 * 864e5).slice(-3000);
    this.attendance = this.attendance.filter((a) => now - Date.parse(a.ts) < 400 * 864e5).slice(-20000);
    this.invites = this.invites.filter((i) => !i.used && i.exp > now);
    const json = JSON.stringify({ template: this.template, rules: this.rules, points: this.points, tickets: this.tickets, appointments: this.appointments, attendance: this.attendance, invites: this.invites, inside: this.inside, lastIn: this.lastIn });
    const tmp = this.file + '.tmp';
    fs.writeFileSync(tmp, this.encrypt ? this.vault.encrypt(json) : json, { mode: 0o600 });
    fs.renameSync(tmp, this.file);
  }

  /* ── puntos ── */
  _point(b, prev = {}) {
    const name = str(b.name !== undefined ? b.name : prev.name, 40);
    if (!name) throw new Error('Falta el nombre del punto de acceso');
    const type = TYPES.includes(b.type) ? b.type : prev.type || 'PEDESTRIAN';
    const dir = DIRS.includes(b.dir) ? b.dir : prev.dir || 'BIDIRECTIONAL';
    const mode = MODES.includes(b.mode) ? b.mode : prev.mode || 'GENERAL';
    let geo = prev.geo || null;
    if (b.geo !== undefined) {
      if (!b.geo || b.geo.lat === '' || b.geo.lat == null) geo = null;
      else {
        const lat = Number(b.geo.lat); const lng = Number(b.geo.lng);
        if (!(lat >= -90 && lat <= 90) || !(lng >= -180 && lng <= 180)) throw new Error('Coordenadas no válidas');
        geo = { lat, lng, radius: clamp(b.geo.radius, 10, 200, 25) };
      }
    }
    return {
      id: prev.id || 'p' + crypto.randomBytes(4).toString('hex'),
      name, type, dir, mode, geo,
      relay: b.relay !== undefined ? normRelay(b.relay) : prev.relay || { kind: 'main' },
      pulseMs: clamp(b.pulseMs !== undefined ? b.pulseMs : prev.pulseMs, 500, 10000, type === 'VEHICULAR' ? 2000 : 3000),
      camera: clamp(b.camera !== undefined ? b.camera : prev.camera, 0, 64, 1),
      antipassback: b.antipassback !== undefined ? !!b.antipassback : !!prev.antipassback,
      remote: b.remote !== undefined ? !!b.remote : prev.remote !== undefined ? prev.remote : true,
      on: b.on !== undefined ? !!b.on : prev.on !== undefined ? prev.on : true,
      created: prev.created || new Date().toISOString(),
    };
  }
  point(id) { return this.points.find((p) => p.id === id) || null; }
  addPoint(b) { if (this.points.length >= 32) throw new Error('Máximo 32 puntos de acceso'); const p = this._point(b); this.points.push(p); this.save(); return p; }
  updatePoint(id, b) { const i = this.points.findIndex((p) => p.id === id); if (i < 0) throw new Error('Punto inexistente'); this.points[i] = this._point(b, this.points[i]); this.save(); return this.points[i]; }
  removePoint(id) { if (this.points.length <= 1) throw new Error('Tiene que quedar al menos un punto de acceso'); this.points = this.points.filter((p) => p.id !== id); this.save(); }
  applyTemplate(name, { replacePoints = false } = {}) {
    if (!TEMPLATES[name]) throw new Error('Rubro inexistente');
    this.template = name;
    if (replacePoints) this.points = TEMPLATES[name].points.map((p) => this._point(p));
    this.save();
  }
  setRules(b) { this.rules = mergeRules(this.rules, sanitizeRules(b)); this.save(); }
  pointView(p) { return { ...p, relay: { ...p.relay, token: p.relay.token ? '••••' : undefined } }; }

  /* ── reglas ── */
  /**
   * Decide si una persona puede pasar por un punto.
   * @returns {{allow:boolean, reason?:string, action?:{kind:string,label:string}, message?:string, dir:'in'|'out'}}
   */
  evaluate({ person, point, method = 'pin', now = new Date(), geo = null, remote = false }) {
    const deny = (reason, action) => ({ allow: false, reason, action: action || null, dir: this._dirFor(person, point) });
    if (!point || !point.on) return deny('Este acceso está deshabilitado.');
    if (!person) return deny('No te encontramos registrado/a.', { kind: 'ring', label: 'Llamar al encargado' });
    if (!person.on) return deny('Tu acceso está suspendido. Comunicate con el local.', { kind: 'ring', label: 'Llamar al encargado' });
    if (Array.isArray(person.points) && person.points.length && !person.points.includes(point.id)) return deny(`No tenés habilitado «${point.name}».`, { kind: 'ring', label: 'Llamar al encargado' });
    if (remote) {
      if (!point.remote || !this.rules.remote.enabled) return deny('La apertura desde el celular está desactivada en este acceso.');
      if (point.geo && this.rules.remote.requireGeo) {
        if (!geo || !Number.isFinite(+geo.lat) || !Number.isFinite(+geo.lng)) return deny('Activá la ubicación del celular para abrir: tenés que estar en la puerta.', { kind: 'geo', label: 'Activar ubicación' });
        const acc = Math.max(0, +geo.acc || 0);
        if (acc > 150) return deny(`La ubicación es imprecisa (±${Math.round(acc)} m). Activá la ubicación precisa e intentá de nuevo.`, { kind: 'geo', label: 'Reintentar' });
        const d = distanceM(point.geo, { lat: +geo.lat, lng: +geo.lng });
        if (d > point.geo.radius + Math.min(acc, 25)) return deny(`Tenés que estar en la puerta para abrir (estás a ${d < 1000 ? Math.round(d) + ' m' : (d / 1000).toFixed(1) + ' km'}).`, { kind: 'geo', label: 'Reintentar' });
      }
    }
    const r = this.rules; const role = person.role; const t = today(now);
    const openNow = this.people.isOpen(now);
    const dir = this._dirFor(person, point);
    switch (role) {
      case 'Dueño': break;
      case 'Empleado': {
        if (dir === 'out') break;
        const sched = person.sched && Object.values(person.sched).some((l) => (l || []).length) ? person.sched : null;
        if (sched && r.staff.useSchedule && !inSched(sched, now, r.staff.toleranceMin)) return deny('Estás fuera de tu horario de trabajo.', { kind: 'ring', label: 'Avisar al encargado' });
        if (!sched && !openNow && !this.people.offHoursOk(role)) return deny('Fuera del horario de atención.');
        break;
      }
      case 'Socio': {
        if (dir === 'out') break;
        if (!openNow) return deny('El local está cerrado en este momento.');
        if (r.gym.requirePaid && !(person.paidUntil && person.paidUntil >= t)) return deny(person.paidUntil ? `Tu cuota venció el ${fmtD(person.paidUntil)}.` : 'No tenés una cuota vigente registrada.', { kind: 'renew', label: 'Renovar cuota' });
        if (r.gym.requireMedical && !(person.medicalUntil && person.medicalUntil >= t)) return deny(person.medicalUntil ? `Tu apto físico venció el ${fmtD(person.medicalUntil)}.` : 'Falta tu apto físico.', { kind: 'call', label: 'Consultar en recepción' });
        if (r.gym.cooldownMin) {
          const last = this.lastIn[`${person.id}:${point.id}`];
          const mins = last ? (now - last) / 60000 : Infinity;
          if (mins < r.gym.cooldownMin) return deny(`Ya ingresaste hace ${Math.max(1, Math.floor(mins))} min. Podés volver a ingresar en ${Math.ceil(r.gym.cooldownMin - mins)} min.`);
        }
        break;
      }
      case 'Paciente': {
        if (dir === 'out') break;
        const appt = this.appointmentNow(person.id, now);
        if (!appt.ok) return deny(appt.reason, { kind: 'ring', label: 'Llamar a recepción' });
        break;
      }
      case 'Residente': break;
      case 'Abonado': {
        if (dir === 'out') break;
        if (!(person.paidUntil && person.paidUntil >= t)) return deny(person.paidUntil ? `Tu abono venció el ${fmtD(person.paidUntil)}.` : 'No tenés un abono vigente.', { kind: 'renew', label: 'Renovar abono' });
        if (point.mode === 'PARKING' && dir === 'in' && this.parkingFree(now) <= 0 && !this.inside[person.id]) return deny('El estacionamiento está completo.', { kind: 'ring', label: 'Llamar a la guardia' });
        break;
      }
      case 'Cliente': case 'Proveedor': default:
        if (!openNow) return deny(`Fuera del horario de atención (${this.people.info().text}).`);
        break;
    }
    // Antipassback (después de las reglas del rubro: primero se informa lo de fondo, ej. cuota vencida): no se puede entrar dos veces sin salir (evita pasar la credencial a otro)
    if (point.antipassback && dir === 'in' && point.dir !== 'BIDIRECTIONAL') {
      const ins = this.inside[person.id];
      if (ins && now - Date.parse(ins.at) < r.antipassbackResetH * 3600e3) return deny('Ya figurás adentro. Si saliste por otro lado, avisá en recepción.', { kind: 'ring', label: 'Llamar a recepción' });
    }
    const first = String(person.name).split(' ')[0];
    return { allow: true, dir, message: dir === 'out' ? `Hasta luego, ${first}` : `Bienvenido/a, ${first}` };
  }
  _dirFor(person, point) {
    if (!point) return 'in';
    if (point.dir === 'ENTRY') return 'in';
    if (point.dir === 'EXIT') return 'out';
    if (!person) return 'in';
    const ins = this.inside[person.id];
    return ins && Date.now() - Date.parse(ins.at) < this.rules.antipassbackResetH * 3600e3 ? 'out' : 'in';
  }
  /** Registra el paso permitido: adentro/afuera, último ingreso y asistencia del personal. */
  commit({ person, point, dir, method }) {
    const now = new Date();
    if (dir === 'in') { this.inside[person.id] = { at: now.toISOString(), point: point.id }; this.lastIn[`${person.id}:${point.id}`] = now.getTime(); }
    else delete this.inside[person.id];
    if (person.role === 'Empleado' || person.role === 'Dueño' || point.mode === 'STAFF') {
      if (person.role !== 'Dueño') this.attendance.push({ ts: now.toISOString(), person: person.id, name: person.name, dir, point: point.name, method });
    }
    this.save();
  }

  /* ── turnos (consultorio) ── */
  appointmentNow(personId, now = new Date()) {
    const { beforeMin, afterMin } = this.rules.clinic;
    const list = this.appointments.filter((a) => a.person === personId && !a.cancelled && today(new Date(a.at)) === today(now)).sort((a, b) => a.at.localeCompare(b.at));
    if (!list.length) return { ok: false, reason: 'No tenés un turno para hoy.' };
    for (const a of list) {
      const diff = (now - Date.parse(a.at)) / 60000;
      if (diff >= -beforeMin && diff <= afterMin) return { ok: true, appt: a };
    }
    const next = list.find((a) => Date.parse(a.at) > now);
    if (next) return { ok: false, reason: `Tu turno es a las ${hhmm(next.at)}. Podés ingresar desde las ${hhmm(Date.parse(next.at) - beforeMin * 60000)}.` };
    return { ok: false, reason: 'Tu turno de hoy ya pasó. Consultá en recepción.' };
  }
  addAppointment({ person, at, pro, note }) {
    const p = this.people.get(person); if (!p) throw new Error('Persona inexistente');
    const d = new Date(at); if (isNaN(d)) throw new Error('Fecha y hora no válidas');
    const a = { id: 'a' + crypto.randomBytes(4).toString('hex'), person: p.id, name: p.name, at: d.toISOString(), pro: str(pro, 40), note: str(note, 80) };
    this.appointments.push(a); this.save(); return a;
  }
  removeAppointment(id) { this.appointments = this.appointments.filter((a) => a.id !== id); this.save(); }

  /* ── estacionamiento ── */
  activeTickets() { return this.tickets.filter((t) => t.status === 'ACTIVE' || t.status === 'PAID'); }
  parkingInside() {
    const subs = Object.keys(this.inside).filter((pid) => { const p = this.people.get(pid); const pt = this.point(this.inside[pid].point); return p && pt && pt.type === 'VEHICULAR'; }).length;
    return this.activeTickets().length + subs;
  }
  parkingFree() { return Math.max(0, (this.rules.parking.capacity || 0) - this.parkingInside()); }
  ticketView(t, now = new Date()) {
    const due = this.ticketDue(t, now);
    return { id: t.id, plate: t.plate, plateFmt: fmtPlate(t.plate), entryAt: t.entryAt, status: t.status, paidAt: t.paidAt || null, paidAmount: t.paidAmount || 0, exitAt: t.exitAt || null,
      minutes: Math.max(0, Math.floor(((t.exitAt ? Date.parse(t.exitAt) : now.getTime()) - Date.parse(t.entryAt)) / 60000)), amount: due.total, due: due.due, exitUntil: due.exitUntil, canExit: due.canExit, method: t.method || null, point: t.point, photo: !!t.photo };
  }
  ticketDue(t, now = new Date()) {
    const tf = this.rules.parking.tariff;
    const end = t.exitAt ? Date.parse(t.exitAt) : now.getTime();
    const minutes = Math.max(0, Math.ceil((end - Date.parse(t.entryAt)) / 60000));
    const total = feeFor(minutes, tf);
    const paid = t.paidAmount || 0;
    const inGrace = t.paidAt && now - Date.parse(t.paidAt) <= tf.graceMin * 60000;
    const due = t.status === 'EXITED' ? 0 : inGrace ? 0 : Math.max(0, total - paid);
    return { total, due, canExit: t.status !== 'EXITED' && due === 0, exitUntil: t.paidAt ? new Date(Date.parse(t.paidAt) + tf.graceMin * 60000).toISOString() : null };
  }
  ticket(id) { return this.tickets.find((t) => t.id === String(id || '').toUpperCase()) || null; }
  ticketByToken(id, token) {
    const t = this.ticket(id);
    if (!t || !token) return null;
    const a = Buffer.from(sha(token)); const b = Buffer.from(t.tokenHash);
    return a.length === b.length && crypto.timingSafeEqual(a, b) ? t : null;
  }
  createTicket({ plate, point, by = 'celular' }) {
    const np = normPlate(plate);
    if (!np) throw new Error('Patente no válida. Ejemplos: AB 123 CD o ABC 123.');
    const open = this.activeTickets().find((t) => t.plate === np.plate);
    if (open) return { ticket: open, existing: true };
    if (this.parkingFree() <= 0) throw new Error('El estacionamiento está completo.');
    const token = crypto.randomBytes(16).toString('base64url');
    let id; do { id = id6(); } while (this.ticket(id));
    const t = { id, tokenHash: sha(token), plate: np.plate, format: np.format, entryAt: new Date().toISOString(), status: 'ACTIVE', point: point ? point.id : null, by };
    this.tickets.push(t); this.save();
    return { ticket: t, token };
  }
  /** Cobro: queda pagado el total que marca la tarifa en este momento. Devuelve lo cobrado ahora. */
  payTicket(t, { method = 'caja', ref = null } = {}) {
    if (!t || t.status === 'EXITED') throw new Error('Ticket inexistente o cerrado');
    const due = this.ticketDue(t);
    const charged = Math.max(0, due.total - (t.paidAmount || 0));
    t.paidAmount = due.total; t.status = 'PAID'; t.paidAt = new Date().toISOString(); t.method = method;
    if (ref) t.payRef = String(ref).slice(0, 80);
    this.save(); return { ticket: t, charged };
  }
  exitTicket(t) { t.status = 'EXITED'; t.exitAt = new Date().toISOString(); this.save(); return t; }

  /* ── invitaciones para vincular el celular ── */
  createInvite(personId, hours = 72) {
    const p = this.people.get(personId); if (!p) throw new Error('Persona inexistente');
    this.invites = this.invites.filter((i) => i.person !== personId); // una invitación vigente por persona
    let code; do { code = id6() + id6().slice(0, 2); } while (this.invites.some((i) => i.hash === sha(code)));
    const inv = { hash: sha(code), person: p.id, exp: Date.now() + clamp(hours, 1, 720, 72) * 3600e3, used: false };
    this.invites.push(inv); this.save();
    return { code, exp: new Date(inv.exp).toISOString(), person: p };
  }
  useInvite(code) {
    const c = String(code || '').toUpperCase().replace(/[^A-Z0-9]/g, '');
    const inv = this.invites.find((i) => i.hash === sha(c) && !i.used && i.exp > Date.now());
    if (!inv) return null;
    inv.used = true; this.save();
    return this.people.get(inv.person) || null;
  }
  peekInvite(code) { const c = String(code || '').toUpperCase().replace(/[^A-Z0-9]/g, ''); const inv = this.invites.find((i) => i.hash === sha(c) && !i.used && i.exp > Date.now()); return inv ? this.people.get(inv.person) || null : null; }

  /* ── registro unificado ── */
  log(e) {
    const rec = { ts: new Date().toISOString(), ...e };
    try { fs.appendFileSync(this.logFile, JSON.stringify(rec) + '\n'); } catch { /* disco */ }
    this.recent.unshift(rec); if (this.recent.length > 300) this.recent.length = 300;
    return rec;
  }
  attendanceFor(day) { return this.attendance.filter((a) => today(new Date(a.ts)) === day); }
  attendanceCsv(from, to) {
    const rows = this.attendance.filter((a) => { const d = today(new Date(a.ts)); return d >= from && d <= to; });
    const esc = (v) => `"${String(v).replace(/"/g, '""')}"`;
    return ['Fecha;Hora;Persona;Movimiento;Acceso;Método', ...rows.map((a) => [today(new Date(a.ts)), hhmm(a.ts), a.name, a.dir === 'in' ? 'Entrada' : 'Salida', a.point, a.method].map(esc).join(';'))].join('\r\n');
  }
}

function inSched(sched, d, tolMin = 0) {
  const tm = (x) => { const [a, b] = String(x).split(':').map(Number); return a * 60 + b; };
  const m = d.getHours() * 60 + d.getMinutes(); const day = d.getDay(); const prev = (day + 6) % 7;
  const hit = (list, over) => (list || []).some((r) => { const f = tm(r.from) - tolMin; const t = tm(r.to) + tolMin; if (tm(r.from) < tm(r.to)) return !over && m >= f && m < t; return over ? m < t : m >= f; });
  return hit(sched[day], false) || hit(sched[prev], true);
}
function mergeRules(base, add) {
  const out = JSON.parse(JSON.stringify(base));
  for (const [k, v] of Object.entries(add || {})) {
    if (v && typeof v === 'object' && !Array.isArray(v) && out[k] && typeof out[k] === 'object') out[k] = mergeRules(out[k], v);
    else if (k in out) out[k] = v;
  }
  return out;
}
function sanitizeRules(b = {}) {
  const o = {};
  if (b.gym) o.gym = { requirePaid: b.gym.requirePaid !== undefined ? !!b.gym.requirePaid : undefined, requireMedical: b.gym.requireMedical !== undefined ? !!b.gym.requireMedical : undefined, cooldownMin: b.gym.cooldownMin !== undefined ? clamp(b.gym.cooldownMin, 0, 240, 10) : undefined };
  if (b.clinic) o.clinic = { beforeMin: b.clinic.beforeMin !== undefined ? clamp(b.clinic.beforeMin, 0, 120, 15) : undefined, afterMin: b.clinic.afterMin !== undefined ? clamp(b.clinic.afterMin, 0, 120, 15) : undefined };
  if (b.staff) o.staff = { useSchedule: b.staff.useSchedule !== undefined ? !!b.staff.useSchedule : undefined, toleranceMin: b.staff.toleranceMin !== undefined ? clamp(b.staff.toleranceMin, 0, 120, 15) : undefined };
  if (b.remote) o.remote = { enabled: b.remote.enabled !== undefined ? !!b.remote.enabled : undefined, requireGeo: b.remote.requireGeo !== undefined ? !!b.remote.requireGeo : undefined, ring: b.remote.ring !== undefined ? !!b.remote.ring : undefined };
  if (b.antipassbackResetH !== undefined) o.antipassbackResetH = clamp(b.antipassbackResetH, 1, 72, 12);
  if (b.parking) {
    const p = b.parking; const t = p.tariff || {};
    o.parking = {
      capacity: p.capacity !== undefined ? clamp(p.capacity, 0, 5000, 30) : undefined,
      autoTicketLpr: p.autoTicketLpr !== undefined ? !!p.autoTicketLpr : undefined,
      paymentLink: p.paymentLink !== undefined ? (p.paymentLink === '' || /^https:\/\/[^\s]+$/.test(p.paymentLink) ? String(p.paymentLink).slice(0, 300) : (() => { throw new Error('El link de pago debe empezar con https://'); })()) : undefined,
      mpToken: p.mpToken !== undefined && p.mpToken !== '••••' ? String(p.mpToken).trim().slice(0, 200) : undefined,
      tariff: {
        freeMin: t.freeMin !== undefined ? clamp(t.freeMin, 0, 120, 10) : undefined,
        firstMin: t.firstMin !== undefined ? clamp(t.firstMin, 1, 1440, 60) : undefined,
        firstPrice: t.firstPrice !== undefined ? clamp(t.firstPrice, 0, 1e8, 0) : undefined,
        stepMin: t.stepMin !== undefined ? clamp(t.stepMin, 1, 1440, 30) : undefined,
        stepPrice: t.stepPrice !== undefined ? clamp(t.stepPrice, 0, 1e8, 0) : undefined,
        dayMax: t.dayMax !== undefined ? clamp(t.dayMax, 0, 1e9, 0) : undefined,
        graceMin: t.graceMin !== undefined ? clamp(t.graceMin, 1, 120, 15) : undefined,
      },
    };
  }
  const strip = (x) => { if (x && typeof x === 'object') { for (const k of Object.keys(x)) { if (x[k] === undefined) delete x[k]; else strip(x[k]); } } return x; };
  return strip(o);
}

module.exports = { AccessControl, TEMPLATES, TYPES, DIRS, MODES, RELAYS, DEFAULT_RULES, feeFor, normPlate, fmtPlate, distanceM, pulseRelay, normRelay, inSched, today };
