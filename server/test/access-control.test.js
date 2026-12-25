'use strict';
/**
 * Control de acceso unificado: reglas por rubro, estacionamiento, relés, LPR, Mercado Pago y el canal
 * cifrado celular ↔ servidor con passkeys (WebAuthn). El "celular" usa WebCrypto (igual que el navegador)
 * y un autenticador emulado que firma con ECDSA P-256 como una huella real.
 */
const test = require('node:test');
const assert = require('node:assert');
const http = require('http');
const fs = require('fs');
const os = require('os');
const path = require('path');
const crypto = require('crypto');
const { createApp } = require('../server');
const { readConfig } = require('../lib/env');
const { AccessStore } = require('../lib/access');
const { AccessControl, feeFor, normPlate, distanceM } = require('../lib/access-control');
const { createNtfy } = require('./fake-ntfy');

const subtle = globalThis.crypto.subtle;
const listen = (s) => new Promise((r) => s.listen(0, '127.0.0.1', () => r(s.address().port)));
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const b64u = (b) => Buffer.from(b).toString('base64url');
const unb64u = (s) => Buffer.from(s, 'base64url');
const ORIGIN = 'https://raveholding.github.io';
const day = (offset) => { const d = new Date(Date.now() + offset * 864e5); return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')}`; };

/* ═════════ unidades ═════════ */
test('Tarifa, patentes y distancias', () => {
  const t = { freeMin: 10, firstMin: 60, firstPrice: 2000, stepMin: 30, stepPrice: 800, dayMax: 15000 };
  assert.strictEqual(feeFor(8, t), 0, 'tolerancia gratis');
  assert.strictEqual(feeFor(45, t), 2000, 'primera hora');
  assert.strictEqual(feeFor(61, t), 2800, 'una fracción extra');
  assert.strictEqual(feeFor(150, t), 2000 + 3 * 800);
  assert.strictEqual(feeFor(23 * 60, t), 15000, 'tope diario');
  assert.strictEqual(feeFor(1440 + 30, t), 15000 + 2000, 'segundo día');
  assert.deepStrictEqual(normPlate('ab 123 cd'), { plate: 'AB123CD', format: 'MERCOSUR' });
  assert.deepStrictEqual(normPlate('abc-123'), { plate: 'ABC123', format: 'AR' });
  assert.strictEqual(normPlate('12'), null);
  const d = distanceM({ lat: -24.7821, lng: -65.4232 }, { lat: -24.7823, lng: -65.4232 });
  assert.ok(d > 20 && d < 25, `~22 m (${d})`);
});

test('Reglas por rubro: gimnasio, consultorio, personal, abonado, antipassback, geocerca', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'svb-acc-'));
  const people = new AccessStore(path.join(dir, 'access.json'));
  const acc = new AccessControl({ dataDir: dir, people });
  acc.applyTemplate('gimnasio', { replacePoints: true });
  const [ent, sal] = acc.points;
  const socio = people.create({ name: 'Ana Pérez', role: 'Socio' });
  // cuota vencida
  people.update(socio, { paidUntil: day(-1) });
  let r = acc.evaluate({ person: socio, point: ent });
  assert.strictEqual(r.allow, false); assert.match(r.reason, /cuota venció/); assert.strictEqual(r.action.kind, 'renew');
  // cuota al día + apto exigido
  people.update(socio, { paidUntil: day(30) });
  acc.setRules({ gym: { requireMedical: true } });
  assert.match(acc.evaluate({ person: socio, point: ent }).reason, /apto físico/);
  people.update(socio, { medicalUntil: day(90) });
  r = acc.evaluate({ person: socio, point: ent });
  assert.strictEqual(r.allow, true); assert.match(r.message, /Bienvenido\/a, Ana/);
  acc.commit({ person: socio, point: ent, dir: r.dir, method: 'pin' });
  // espera entre ingresos (evita prestar el acceso) y antipassback (no puede volver a entrar sin salir)
  assert.match(acc.evaluate({ person: socio, point: ent }).reason, /Podés volver a ingresar en/);
  acc.setRules({ gym: { cooldownMin: 0 } });
  assert.match(acc.evaluate({ person: socio, point: ent }).reason, /Ya figurás adentro/);
  people.update(socio, { paidUntil: day(-1) });
  assert.match(acc.evaluate({ person: socio, point: ent }).reason, /cuota venció/, 'primero se informa lo de fondo');
  people.update(socio, { paidUntil: day(30) });
  acc.setRules({ gym: { cooldownMin: 10 } });
  // la salida siempre se permite
  r = acc.evaluate({ person: socio, point: sal }); assert.strictEqual(r.allow, true); assert.strictEqual(r.dir, 'out');
  acc.commit({ person: socio, point: sal, dir: 'out', method: 'pin' });
  // espera entre ingresos (evita prestar el acceso)
  assert.match(acc.evaluate({ person: socio, point: ent }).reason, /Podés volver a ingresar en/);
  acc.setRules({ gym: { cooldownMin: 0 } });
  assert.strictEqual(acc.evaluate({ person: socio, point: ent }).allow, true);
  // persona deshabilitada / punto no habilitado
  people.update(socio, { points: [sal.id] });
  assert.match(acc.evaluate({ person: socio, point: ent }).reason, /No tenés habilitado/);
  people.update(socio, { points: [], on: false });
  assert.match(acc.evaluate({ person: socio, point: ent }).reason, /suspendido/);

  // consultorio: turno ±15 min
  acc.applyTemplate('consultorio', { replacePoints: true });
  const cons = acc.points[0];
  const pac = people.create({ name: 'Luis Gómez', role: 'Paciente' });
  assert.match(acc.evaluate({ person: pac, point: cons }).reason, /No tenés un turno/);
  const later = new Date(); later.setMinutes(later.getMinutes() + 50);
  if (later.getDate() === new Date().getDate()) {
    acc.addAppointment({ person: pac.id, at: later.toISOString(), pro: 'Dra. Ruiz' });
    assert.match(acc.evaluate({ person: pac, point: cons }).reason, /Tu turno es a las/);
  }
  acc.addAppointment({ person: pac.id, at: new Date(Date.now() + 5 * 60000).toISOString(), pro: 'Dra. Ruiz' });
  assert.strictEqual(acc.evaluate({ person: pac, point: cons }).allow, true, 'turno en 5 min');

  // personal con franja horaria propia
  acc.applyTemplate('oficina', { replacePoints: true });
  const of = acc.points[0];
  const emp = people.create({ name: 'Marta', role: 'Empleado' });
  const h = new Date().getHours();
  const off = (h + 6) % 24; const pad = (n) => String(n).padStart(2, '0');
  const sched = {}; for (let d = 0; d < 7; d++) sched[d] = [{ from: `${pad(off)}:00`, to: `${pad((off + 2) % 24)}:00` }];
  people.update(emp, { sched });
  assert.match(acc.evaluate({ person: emp, point: of }).reason, /fuera de tu horario/);
  for (let d = 0; d < 7; d++) sched[d] = [{ from: `${pad(h)}:00`, to: `${pad((h + 1) % 24)}:59` }];
  people.update(emp, { sched });
  r = acc.evaluate({ person: emp, point: of }); assert.strictEqual(r.allow, true);
  acc.commit({ person: emp, point: of, dir: r.dir, method: 'pin' });
  assert.strictEqual(acc.attendance.at(-1).name, 'Marta', 'fichaje de asistencia');
  assert.match(acc.attendanceCsv(day(0), day(0)), /Marta.*Entrada/);

  // geocerca para apertura remota
  acc.updatePoint(of.id, { geo: { lat: -24.7821, lng: -65.4232, radius: 20 } });
  const p2 = acc.point(of.id);
  const dueño = people.create({ name: 'Nico', role: 'Dueño' });
  assert.match(acc.evaluate({ person: dueño, point: p2, remote: true }).reason, /Activá la ubicación/);
  assert.match(acc.evaluate({ person: dueño, point: p2, remote: true, geo: { lat: -24.79, lng: -65.4232, acc: 10 } }).reason, /estás a/);
  assert.match(acc.evaluate({ person: dueño, point: p2, remote: true, geo: { lat: -24.7821, lng: -65.4232, acc: 500 } }).reason, /imprecisa/);
  assert.strictEqual(acc.evaluate({ person: dueño, point: p2, remote: true, geo: { lat: -24.78212, lng: -65.42322, acc: 8 } }).allow, true);

  // estacionamiento: tickets, capacidad, gracia tras el pago
  acc.applyTemplate('estacionamiento', { replacePoints: true });
  acc.setRules({ parking: { capacity: 1 } });
  const t1 = acc.createTicket({ plate: 'AB123CD', point: acc.points[0] });
  assert.ok(t1.token && t1.ticket.id.length === 6);
  assert.throws(() => acc.createTicket({ plate: 'ABC123' }), /completo/);
  assert.strictEqual(acc.createTicket({ plate: 'ab 123 cd' }).existing, true);
  assert.strictEqual(acc.ticketByToken(t1.ticket.id, 'mal'), null);
  assert.ok(acc.ticketByToken(t1.ticket.id, t1.token));
  t1.ticket.entryAt = new Date(Date.now() - 90 * 60000).toISOString();
  const due = acc.ticketDue(t1.ticket);
  assert.strictEqual(due.due, 2800); assert.strictEqual(due.canExit, false);
  const { charged } = acc.payTicket(t1.ticket, { method: 'efectivo' });
  assert.strictEqual(charged, 2800);
  assert.strictEqual(acc.ticketDue(t1.ticket).canExit, true, 'pagado: puede salir dentro de la gracia');
  t1.ticket.paidAt = new Date(Date.now() - 20 * 60000).toISOString();
  t1.ticket.entryAt = new Date(Date.now() - 110 * 60000).toISOString();
  assert.strictEqual(acc.ticketDue(t1.ticket).due, 800, 'se pasó la gracia: paga la diferencia');
  // abonado
  const ab = people.create({ name: 'Raúl', role: 'Abonado' });
  people.update(ab, { plates: 'AA111BB', paidUntil: day(-3) });
  assert.match(acc.evaluate({ person: ab, point: acc.points[0] }).reason, /abono venció/);
  assert.throws(() => people.update(dueño, { plates: ['AA111BB'] }), /ya es de otra persona/);
});

/* ═════════ celular simulado (WebCrypto, igual que el navegador) ═════════ */
class Phone {
  constructor({ ntfy, link }) {
    const u = new URL(link); this.ntfy = ntfy; this.topic = u.searchParams.get('s'); this.serverKey = unb64u(u.searchParams.get('k')); this.point = u.searchParams.get('p'); this.invite = u.searchParams.get('i');
    this.session = b64u(crypto.randomBytes(12));
  }
  async init() {
    const kp = await subtle.generateKey({ name: 'ECDH', namedCurve: 'P-256' }, true, ['deriveBits']);
    const srv = await subtle.importKey('raw', this.serverKey, { name: 'ECDH', namedCurve: 'P-256' }, false, []);
    const bits = await subtle.deriveBits({ name: 'ECDH', public: srv }, kp.privateKey, 256);
    const hk = await subtle.importKey('raw', bits, 'HKDF', false, ['deriveKey']);
    this.key = await subtle.deriveKey({ name: 'HKDF', hash: 'SHA-256', salt: new TextEncoder().encode(this.topic), info: new TextEncoder().encode('svb-acceso-v1') }, hk, { name: 'AES-GCM', length: 256 }, false, ['encrypt', 'decrypt']);
    this.eph = b64u(await subtle.exportKey('raw', kp.publicKey));
    return this;
  }
  async raw(op, data = {}, { tamper = false, ts = Date.now(), replay = null } = {}) {
    const n = crypto.randomBytes(12);
    const pt = new TextEncoder().encode(JSON.stringify({ op, ts, p: this.point, ...data }));
    const ct = Buffer.from(await subtle.encrypt({ name: 'AES-GCM', iv: n, additionalData: new TextEncoder().encode('svb1|req|' + this.session) }, this.key, pt));
    if (tamper) ct[5] ^= 1;
    const body = replay || JSON.stringify({ v: 1, r: this.session, e: this.eph, n: b64u(n), c: b64u(ct) });
    await fetch(`${this.ntfy}/${this.topic}`, { method: 'POST', body });
    return body;
  }
  async read(since, want, timeout = 4000) {
    const end = Date.now() + timeout;
    while (Date.now() < end) {
      const r = await fetch(`${this.ntfy}/${this.topic}-${this.session}/json?poll=1&since=${since}`);
      for (const line of (await r.text()).split('\n').filter(Boolean)) {
        const m = JSON.parse(line); if (m.event !== 'message') continue;
        const p = JSON.parse(m.message);
        try {
          const pt = await subtle.decrypt({ name: 'AES-GCM', iv: unb64u(p.n), additionalData: new TextEncoder().encode('svb1|res|' + this.session) }, this.key, unb64u(p.c));
          const o = JSON.parse(new TextDecoder().decode(pt));
          if (want(o)) return o;
        } catch { /* no es para esta sesión */ }
      }
      await sleep(80);
    }
    return null;
  }
  async call(op, data = {}, opts = {}) {
    const since = Math.floor(Date.now() / 1000) - 1;
    const ts = opts.ts || Date.now();
    await this.raw(op, data, { ...opts, ts });
    return this.read(since, (o) => o.op === op && o.re === ts, opts.timeout);
  }
}
/** Autenticador (huella del celular) emulado: ECDSA P-256 como un passkey real. */
class Authenticator {
  constructor(rpId = 'raveholding.github.io', origin = ORIGIN) { this.rpId = rpId; this.origin = origin; this.keys = crypto.generateKeyPairSync('ec', { namedCurve: 'P-256' }); this.id = b64u(crypto.randomBytes(32)); this.counter = 0; }
  rpHash() { return crypto.createHash('sha256').update(this.rpId).digest(); }
  create(challenge) {
    const cdj = Buffer.from(JSON.stringify({ type: 'webauthn.create', challenge, origin: this.origin }));
    const ad = Buffer.concat([this.rpHash(), Buffer.from([0x45]), Buffer.alloc(4)]);
    return { id: this.id, pub: b64u(this.keys.publicKey.export({ format: 'der', type: 'spki' })), alg: -7, clientDataJSON: b64u(cdj), authenticatorData: b64u(ad) };
  }
  get(challenge, { origin = this.origin } = {}) {
    this.counter++;
    const cdj = Buffer.from(JSON.stringify({ type: 'webauthn.get', challenge, origin }));
    const cnt = Buffer.alloc(4); cnt.writeUInt32BE(this.counter);
    const ad = Buffer.concat([this.rpHash(), Buffer.from([0x05]), cnt]);
    const sig = crypto.sign('sha256', Buffer.concat([ad, crypto.createHash('sha256').update(cdj).digest()]), { key: this.keys.privateKey, dsaEncoding: 'der' });
    return { id: this.id, clientDataJSON: b64u(cdj), authenticatorData: b64u(ad), signature: b64u(sig) };
  }
}

/* ═════════ integración completa ═════════ */
test('Ingreso por celular cifrado, estacionamiento con Mercado Pago, LPR y panel', async (t) => {
  const { server: ntfySrv, msgs } = createNtfy(); const nPort = await listen(ntfySrv); const NTFY = `http://127.0.0.1:${nPort}`;
  const relayCalls = [];
  const relays = http.createServer((req, res) => { relayCalls.push({ url: req.url, token: req.headers['x-token'] }); res.setHeader('Content-Type', 'application/json'); res.end('{"ok":true,"ison":true}'); });
  const rPort = await listen(relays); const RELAY = `http://127.0.0.1:${rPort}`;
  // Mercado Pago simulado
  const mp = { prefs: [], approved: new Set() };
  const mpSrv = http.createServer((req, res) => {
    let body = ''; req.on('data', (c) => { body += c; });
    req.on('end', () => {
      res.setHeader('Content-Type', 'application/json');
      if (req.headers.authorization !== 'Bearer TEST-MP') { res.statusCode = 401; return res.end('{"message":"bad token"}'); }
      if (req.url === '/checkout/preferences') { const j = JSON.parse(body); mp.prefs.push(j); return res.end(JSON.stringify({ id: 'pref-' + mp.prefs.length, init_point: `https://mp.example/checkout?pref=${mp.prefs.length}` })); }
      const ref = new URL(req.url, 'http://x').searchParams.get('external_reference');
      const pref = mp.prefs.find((p) => p.external_reference === ref);
      res.end(JSON.stringify({ results: mp.approved.has(ref) ? [{ id: 9911, status: 'approved', external_reference: ref, transaction_amount: pref.items[0].unit_price }] : [] }));
    });
  });
  const mpPort = await listen(mpSrv); process.env.MP_API = `http://127.0.0.1:${mpPort}`;

  const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'svb-accint-'));
  const app = createApp(readConfig({ PORT: '0', HOST: '127.0.0.1', GO2RTC_DISABLED: '1', DATA_DIR: dataDir, NTFY_URL: NTFY, DOORBELL: '0', TELEGRAM_POLL: '0', ESP32_URL: RELAY, ESP32_TOKEN: 'tok-main' }), { log: () => {}, envFile: path.join(dataDir, '.env') });
  const port = (await app.start()).address().port;
  t.after(async () => { await app.stop(); ntfySrv.close(); relays.close(); mpSrv.close(); delete process.env.MP_API; });
  const A = { 'X-Admin-Pin': '1234' };
  const api = async (method, p, body, headers = A) => { const r = await fetch(`http://127.0.0.1:${port}${p}`, { method, headers: { 'Content-Type': 'application/json', ...headers }, body: body ? JSON.stringify(body) : undefined }); const ct = r.headers.get('content-type') || ''; return { status: r.status, body: ct.includes('json') ? await r.json() : await r.text() }; };
  await sleep(400);

  // Configuración: rubro gimnasio con geocerca y relé Shelly en el molinete
  let r = await api('PUT', '/api/acc/config', { template: 'gimnasio', replacePoints: true });
  assert.strictEqual(r.status, 200);
  r = await api('GET', '/api/acc/config');
  assert.strictEqual(r.body.template, 'gimnasio'); assert.strictEqual(r.body.points.length, 2);
  assert.strictEqual(r.body.remote.connected, true, 'canal del celular conectado al relevo');
  const molinete = r.body.points[0];
  r = await api('PUT', `/api/acc/points/${molinete.id}`, { relay: { kind: 'shelly2', url: RELAY }, geo: { lat: -24.7821, lng: -65.4232, radius: 25 }, pulseMs: 2000 });
  assert.strictEqual(r.status, 200); assert.match(r.body.link, /acceso\.html\?s=svb-acc-[0-9a-f]{24}&k=[\w-]{87}&p=/);
  assert.strictEqual((await api('PUT', `/api/acc/points/${molinete.id}`, { relay: { kind: 'shelly', url: 'ftp://x' } })).status, 400);
  assert.strictEqual((await api('GET', '/api/acc/config', null, {})).status, 403, 'configuración solo admin');

  // Socio con invitación para vincular su celular
  const socio = (await api('POST', '/api/people', { name: 'Ana Pérez', role: 'Socio' })).body;
  await api('PUT', `/api/people/${socio.id}`, { paidUntil: day(-1), phone: '+5493874000000', plates: 'AE 123 FG' });
  r = await api('POST', `/api/people/${socio.id}/invite`, { point: molinete.id });
  assert.strictEqual(r.status, 201); assert.match(r.body.code, /^[A-Z2-9]{8}$/);
  const link = r.body.url;
  assert.ok(new URL(link).searchParams.get('i') === r.body.code);

  const phone = await new Phone({ ntfy: NTFY, link }).init();
  // info (con datos de la invitación)
  let o = await phone.call('info', { i: phone.invite });
  assert.strictEqual(o.ok, true); assert.ok(o.biz); assert.strictEqual(o.point.name, 'Molinete de ingreso'); assert.strictEqual(o.invite.name, 'Ana');
  // El relevo nunca ve datos en claro
  assert.ok(!msgs.some((m) => /Ana|Molinete|Pérez/.test(m.message)), 'el relevo solo ve texto cifrado');
  // mensaje alterado o repetido: sin respuesta
  const since0 = Math.floor(Date.now() / 1000) - 1;
  const tsT = Date.now() - 5;
  await phone.raw('info', {}, { tamper: true, ts: tsT });
  assert.strictEqual(await phone.read(since0, (x) => x.re === tsT, 900), null, 'mensaje alterado se ignora');
  const ts1 = Date.now(); const body1 = await phone.raw('info', {}, { ts: ts1 });
  assert.ok(await phone.read(since0, (x) => x.re === ts1));
  const nBefore = msgs.filter((m) => m.topic === `${phone.topic}-${phone.session}`).length;
  await phone.raw('info', {}, { replay: body1 }); await sleep(700);
  assert.strictEqual(msgs.filter((m) => m.topic === `${phone.topic}-${phone.session}`).length, nBefore, 'pedido repetido se ignora');
  // marca de tiempo vieja
  assert.strictEqual(await phone.call('info', {}, { ts: Date.now() - 300000, timeout: 900 }), null, 'pedido viejo se ignora');

  // Vincular el celular (passkey)
  const auth = new Authenticator();
  o = await phone.call('challenge', { purpose: 'enroll' });
  assert.strictEqual(o.ttl, 30);
  const bad = new Authenticator('evil.example', 'https://evil.example');
  let o2 = await phone.call('enroll', { i: phone.invite, cred: bad.create(o.challenge), device: 'Malo' });
  assert.strictEqual(o2.ok, false); assert.match(o2.reason, /no autorizada/, 'origen ajeno rechazado');
  o = await phone.call('challenge', { purpose: 'enroll' });
  o2 = await phone.call('enroll', { i: phone.invite, cred: auth.create(o.challenge), device: 'Pixel de Ana' });
  assert.strictEqual(o2.ok, true, JSON.stringify(o2)); assert.strictEqual(o2.name, 'Ana');
  // la invitación no se puede reutilizar
  o = await phone.call('challenge', { purpose: 'enroll' });
  o2 = await phone.call('enroll', { i: phone.invite, cred: new Authenticator().create(o.challenge) });
  assert.match(o2.reason, /no es válida o ya se usó/);

  // Ingreso con huella: cuota vencida → mensaje humano con acción
  const here = { lat: -24.78211, lng: -65.42321, acc: 10 };
  o = await phone.call('challenge', { purpose: 'auth' });
  o2 = await phone.call('auth', { assertion: auth.get(o.challenge), geo: here });
  assert.strictEqual(o2.ok, false); assert.match(o2.reason, /cuota venció/); assert.strictEqual(o2.action.kind, 'renew');
  // cuota al día pero lejos de la puerta
  await api('PUT', `/api/people/${socio.id}`, { paidUntil: day(30) });
  o = await phone.call('challenge', { purpose: 'auth' });
  o2 = await phone.call('auth', { assertion: auth.get(o.challenge), geo: { lat: -24.80, lng: -65.4232, acc: 10 } });
  assert.match(o2.reason, /estás a/);
  // desafío reutilizado (firma vieja) → rechazado
  const reused = auth.get(o.challenge);
  o2 = await phone.call('auth', { assertion: reused, geo: here });
  assert.match(o2.reason, /venció/);
  // ingreso correcto → pulso al Shelly del molinete
  relayCalls.length = 0;
  o = await phone.call('challenge', { purpose: 'auth' });
  o2 = await phone.call('auth', { assertion: auth.get(o.challenge), geo: here });
  assert.strictEqual(o2.ok, true, JSON.stringify(o2)); assert.match(o2.message, /Bienvenido\/a, Ana/);
  assert.ok(relayCalls.some((c) => c.url === '/rpc/Switch.Set?id=0&on=true&toggle_after=2.0'), 'pulso al relé Shelly');
  // firma con contador repetido (copia del passkey) → rechazado
  o = await phone.call('challenge', { purpose: 'auth' });
  auth.counter -= 2;
  o2 = await phone.call('auth', { assertion: auth.get(o.challenge), geo: here });
  assert.match(o2.reason, /Contador/); auth.counter += 5;

  // Panel en vivo
  r = await api('GET', '/api/acc/live', null, {});
  assert.ok(r.body.recent.some((x) => x.result === 'OK' && x.name === 'Ana Pérez' && x.method === 'celular'));
  assert.ok(r.body.inside.some((x) => x.name === 'Ana Pérez'));

  // Apertura manual: requiere PIN del personal
  assert.strictEqual((await api('POST', `/api/acc/points/${molinete.id}/open`, { pin: '0000' }, {})).status, 403);
  r = await api('POST', `/api/acc/points/${molinete.id}/open`, { pin: '2580', reason: 'Socio sin celular' }, {});
  assert.strictEqual(r.body.ok, true);

  // ── Estacionamiento ──
  await api('PUT', '/api/acc/config', { template: 'estacionamiento', replacePoints: true, rules: { parking: { capacity: 10, mpToken: 'TEST-MP', tariff: { freeMin: 0, firstMin: 60, firstPrice: 2000, stepMin: 30, stepPrice: 800, dayMax: 0, graceMin: 15 } } } });
  const cfgP = (await api('GET', '/api/acc/config')).body;
  assert.strictEqual(cfgP.rules.parking.mpToken, '••••', 'el token de Mercado Pago no se devuelve');
  const [entrada, salida] = cfgP.points;
  await api('PUT', `/api/acc/points/${entrada.id}`, { relay: { kind: 'shelly', url: RELAY }, camera: 0 });
  await api('PUT', `/api/acc/points/${salida.id}`, { relay: { kind: 'http', url: `${RELAY}/barrera?abrir={s}`, method: 'GET' }, camera: 3 });
  const linkIn = (await api('GET', '/api/acc/config')).body.points.find((p) => p.id === entrada.id).link;
  const linkOut = (await api('GET', '/api/acc/config')).body.points.find((p) => p.id === salida.id).link;
  const car = await new Phone({ ntfy: NTFY, link: linkIn }).init();
  o = await car.call('info');
  assert.strictEqual(o.parking.capacity, 10); assert.strictEqual(o.parking.online, true);
  o = await car.call('ticket.in', { plate: 'xx' });
  assert.match(o.reason, /Revisá la patente/);
  relayCalls.length = 0;
  o = await car.call('ticket.in', { plate: 'ac 987 zz' });
  assert.strictEqual(o.ok, true, JSON.stringify(o)); assert.strictEqual(o.ticket.plateFmt, 'AC 987 ZZ'); assert.ok(o.ticket.token);
  assert.ok(relayCalls.some((c) => c.url.startsWith('/relay/0?turn=on&timer=2')), 'barrera de entrada (Shelly Gen1)');
  const tk = o.ticket;
  o = await car.call('ticket.in', { plate: 'AC987ZZ' });
  assert.match(o.reason, /Ya hay un ticket abierto/);
  // la patente del abonado no saca ticket
  // salida sin pagar → monto exacto y bloqueo
  const out = await new Phone({ ntfy: NTFY, link: linkOut }).init();
  app.accSvc.acc.ticket(tk.id).entryAt = new Date(Date.now() - 75 * 60000).toISOString();
  o = await out.call('ticket.out', { id: tk.id, token: tk.token });
  assert.strictEqual(o.ok, false); assert.match(o.reason, /abonar \$2\.800/); assert.strictEqual(o.action.kind, 'pay');
  assert.strictEqual((await out.call('ticket.get', { id: tk.id, token: 'falso' })).lost, true, 'token falso no ve el ticket');
  // pagar con Mercado Pago
  o = await out.call('ticket.pay', { id: tk.id, token: tk.token });
  assert.match(o.payUrl, /^https:\/\/mp\.example\/checkout/);
  assert.strictEqual(mp.prefs[0].items[0].unit_price, 2800); assert.strictEqual(mp.prefs[0].external_reference, tk.id);
  mp.approved.add(tk.id);
  relayCalls.length = 0;
  o = await out.call('ticket.out', { id: tk.id, token: tk.token });
  assert.strictEqual(o.ok, true, JSON.stringify(o)); assert.match(o.message, /Buen viaje/);
  assert.ok(relayCalls.some((c) => c.url === '/barrera?abrir=2'), 'barrera de salida (relé HTTP)');
  assert.strictEqual(o.ticket.status, 'EXITED'); assert.strictEqual(o.ticket.method, 'mercadopago');
  o = await out.call('ticket.out', { id: tk.id, token: tk.token });
  assert.match(o.reason, /ya se usó/);

  // Caja: ticket manual, cobro en efectivo y salida por lectura de patente (LPR)
  r = await api('POST', '/api/acc/tickets', { pin: '2580', plate: 'AD 555 XY' }, {});
  assert.strictEqual(r.status, 201);
  const t2 = r.body;
  const tok = (await api('POST', '/api/v1/tokens', { name: 'cámara LPR', scopes: ['ingest'] })).body;
  const lpr = (body) => fetch(`http://127.0.0.1:${port}/api/v1/lpr`, { method: 'POST', headers: { Authorization: `Bearer ${tok.token}`, 'Content-Type': 'application/json' }, body: JSON.stringify(body) }).then((x) => x.json());
  app.accSvc.acc.ticket(t2.id).entryAt = new Date(Date.now() - 30 * 60000).toISOString();
  assert.strictEqual((await lpr({ point: salida.id, plate: 'AD555XY', confidence: 0.95 })).result, 'unpaid');
  r = await api('POST', `/api/acc/tickets/${t2.id}/pay`, { pin: '2580', method: 'efectivo' }, {});
  assert.strictEqual(r.body.charged, 2000); assert.strictEqual(r.body.canExit, true);
  assert.strictEqual((await lpr({ point: salida.id, plate: 'AD555XY', confidence: 0.95 })).result, 'exit');
  // LPR en la entrada crea el ticket solo; patente de abonado al día abre sin ticket
  assert.strictEqual((await lpr({ point: entrada.id, plate: 'AF 222 GH' })).result, 'ticket');
  const ab = (await api('POST', '/api/people', { name: 'Raúl Abonado', role: 'Abonado' })).body;
  await api('PUT', `/api/people/${ab.id}`, { plates: 'AA111BB', paidUntil: day(10) });
  const lr = await lpr({ point: entrada.id, plate: 'AA 111 BB' });
  assert.strictEqual(lr.result, 'open'); assert.strictEqual(lr.person, 'Raúl Abonado');
  assert.strictEqual((await lpr({ point: entrada.id, plate: 'AA111BB', confidence: 0.5 })).result, 'low-confidence');
  assert.strictEqual((await fetch(`http://127.0.0.1:${port}/api/v1/lpr`, { method: 'POST', body: '{}', headers: { 'Content-Type': 'application/json' } })).status, 401);
  r = await api('GET', '/api/acc/live', null, {});
  assert.strictEqual(r.body.parking.inside, 2, 'ticket AF222GH + abonado adentro');

  // Turnos, asistencia, registro
  assert.strictEqual((await api('POST', '/api/acc/appointments', { person: socio.id, at: new Date().toISOString(), pro: 'Dra. Ruiz' })).status, 201);
  r = await api('GET', `/api/acc/attendance?csv=1&from=${day(0)}&to=${day(0)}`);
  assert.match(r.body, /Fecha;Hora;Persona/);
  r = await api('GET', '/api/acc/logs?limit=50');
  assert.ok(r.body.some((x) => x.result === 'PAID' && x.method === 'mercadopago'));
  const ev = (await api('GET', '/api/events?limit=300')).body;
  ['ACCESS_GRANTED', 'ACCESS_RULE_DENIED', 'ACCESS_DEVICE_LINKED', 'ACCESS_MANUAL_OPEN', 'PARKING_IN', 'PARKING_PAID', 'PARKING_OUT'].forEach((x) => assert.ok(ev.some((e) => e.type === x), `falta ${x}`));
  // Desvincular el celular: deja de entrar
  const ppl = (await api('GET', '/api/people')).body.people.find((p) => p.id === socio.id);
  assert.strictEqual(ppl.mpk.length, 1); assert.strictEqual(ppl.mpk[0].device, 'Pixel de Ana');
  await api('DELETE', `/api/people/${socio.id}/mpk?cid=${ppl.mpk[0].id}`);
  await api('PUT', '/api/acc/config', { template: 'gimnasio', replacePoints: true });
  const ent2 = (await api('GET', '/api/acc/config')).body.points[0];
  const ph2 = await new Phone({ ntfy: NTFY, link: (await api('GET', '/api/acc/config')).body.points[0].link }).init();
  o = await ph2.call('challenge', { purpose: 'auth' });
  o2 = await ph2.call('auth', { assertion: auth.get(o.challenge) });
  assert.strictEqual(o2.unlink, true, `${ent2.id}: celular desvinculado`);
  // Regenerar códigos: el QR viejo deja de responder
  const oldLink = (await api('GET', '/api/acc/config')).body.points[0].link;
  assert.strictEqual((await api('POST', '/api/acc/regenerate')).status, 200);
  await sleep(300);
  const newLink = (await api('GET', '/api/acc/config')).body.points[0].link;
  assert.notStrictEqual(new URL(oldLink).searchParams.get('k'), new URL(newLink).searchParams.get('k'));
  assert.strictEqual(await (await new Phone({ ntfy: NTFY, link: oldLink }).init()).call('info', {}, { timeout: 900 }), null, 'QR viejo sin respuesta');
  assert.ok((await (await new Phone({ ntfy: NTFY, link: newLink }).init()).call('info')).ok, 'QR nuevo responde');
});
