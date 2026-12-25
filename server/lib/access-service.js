'use strict';
/**
 * Servicio de control de acceso: une el motor (access-control.js), el canal seguro con el celular
 * (remote-access.js), los relés, las patentes (LPR), Mercado Pago y la API del panel.
 */
const fs = require('fs');
const path = require('path');
const crypto = require('crypto');
const { AccessControl, TEMPLATES, pulseRelay, normPlate, fmtPlate, distanceM, today } = require('./access-control');
const { RemoteAccess, b64u } = require('./remote-access');
const MP = require('./mercadopago');

const sha256 = (b) => crypto.createHash('sha256').update(b).digest();

function installAccessControl(ctx) {
  const { cfg, dataDir, log, access, platform, addEvent, broadcast, alertAll, snapshot, triggerRelay, getMqtt, onRing, registerFailure, lockStatus, safeEq, readBody, send, isAdmin, clientIp } = ctx;
  const acc = new AccessControl({ dataDir, people: access, vault: ctx.vault, encrypt: cfg.secretsEncrypt });
  const evDir = path.join(dataDir, 'evidence', 'accesos');
  fs.mkdirSync(evDir, { recursive: true });
  const challenges = new Map(); // desafío → {exp, session, purpose}
  let remote = null; let mpTimer = null;

  /* ── configuración del canal ── */
  function pageUrl() {
    if (cfg.access.page) return cfg.access.page;
    try { return new URL('acceso.html', cfg.doorbell.page).toString(); } catch { return 'https://raveholding.github.io/SistemasVBSeguridadIntegral/acceso.html'; }
  }
  function origins() {
    const set = new Set();
    try { set.add(new URL(pageUrl()).origin); } catch { /* sin página */ }
    String(cfg.access.origins || '').split(',').map((x) => x.trim()).filter(Boolean).forEach((o) => { try { set.add(new URL(o).origin); } catch { /* inválida */ } });
    return [...set];
  }
  function linkFor(point, invite) {
    if (!remote) return null;
    const u = new URL(pageUrl());
    u.searchParams.set('s', cfg.access.topic);
    u.searchParams.set('k', remote.publicKey);
    u.searchParams.set('p', point.id);
    u.searchParams.set('n', cfg.businessName);
    if (cfg.doorbell.ntfy !== 'https://ntfy.sh') u.searchParams.set('h', cfg.doorbell.ntfy);
    if (invite) u.searchParams.set('i', invite);
    return u.toString();
  }
  function start() {
    if (!cfg.access.topic) {
      // El tema del canal se guarda en la carpeta de datos (junto a la clave), no en el .env
      const f = path.join(dataDir, 'access-channel.json');
      try { cfg.access.topic = JSON.parse(fs.readFileSync(f, 'utf8')).topic || ''; } catch { /* primera vez */ }
      if (!/^[\w-]{16,64}$/.test(cfg.access.topic)) {
        cfg.access.topic = 'svb-acc-' + crypto.randomBytes(12).toString('hex');
        fs.writeFileSync(f, JSON.stringify({ topic: cfg.access.topic, created: new Date().toISOString() }), { mode: 0o600 });
      }
    }
    if (remote) remote.stop();
    remote = new RemoteAccess({ base: cfg.doorbell.ntfy, topic: cfg.access.topic, keyFile: path.join(dataDir, 'access-key.json'), log: (m) => log('[accesos]', m) });
    remote.on('connected', () => log('[accesos] listo: ingreso por celular (cifrado de punta a punta)'));
    remote.on('request', (r, reply) => onRemote(r, reply).catch((e) => { log('[accesos]', e.message); reply({ ok: false, reason: 'Error del sistema. Probá de nuevo.' }); }));
    remote.start();
    clearInterval(mpTimer);
    mpTimer = setInterval(() => pollMercadoPago().catch(() => {}), 30000);
  }
  function stop() { if (remote) remote.stop(); clearInterval(mpTimer); }

  /* ── paso por un punto ── */
  const mainRelay = async (ms) => triggerRelay(ms);
  async function photoOf(point, tag) {
    if (!point.camera) return null;
    try {
      const img = await snapshot(point.camera, true);
      const f = `${Date.now()}-${tag}.jpg`.replace(/[^\w.-]/g, '');
      fs.writeFileSync(path.join(evDir, f), img);
      return { f, img };
    } catch { return null; }
  }
  function live(rec) { broadcast('acc', rec); }
  async function grant({ person, point, method, dir, message, extra = {} }) {
    const relay = await pulseRelay(point.relay, point.pulseMs, { mainRelay, mqtt: getMqtt() });
    acc.commit({ person, point, dir, method });
    access.touch(person);
    const rec = acc.log({ result: relay.ok ? 'OK' : 'RELAY_FAIL', point: point.id, pointName: point.name, person: person.id, name: person.name, role: person.role, method, dir, relay: relay.simulated ? 'simulado' : relay.ok ? 'ok' : relay.error, ...extra });
    addEvent({ type: 'ACCESS_GRANTED', message: `${point.name}: ${dir === 'out' ? 'salida' : 'ingreso'} de ${person.name} (${person.role}) · ${method}${relay.ok ? '' : ' · ⚠️ ' + relay.error}`, who: person.name, source: method });
    live(rec);
    if (person.role === 'Paciente' && dir === 'in') {
      const ap = acc.appointmentNow(person.id);
      const msg = `🩺 ${cfg.businessName}: llegó ${person.name}${ap.ok && ap.appt.pro ? ` (turno ${new Date(ap.appt.at).toLocaleTimeString('es-AR', { hour: '2-digit', minute: '2-digit' })} con ${ap.appt.pro})` : ''}`;
      broadcast('acc-notice', { kind: 'patient', text: msg, pro: ap.ok ? ap.appt.pro : '' });
      alertAll(msg, null, { kind: 'info' });
    }
    return { ok: true, relay, message: relay.ok ? message : `${message}. El acceso no respondió: avisá en recepción.`, relayOk: relay.ok };
  }
  function denied({ person, point, method, reason, extra = {} }) {
    const rec = acc.log({ result: 'DENIED', point: point ? point.id : null, pointName: point ? point.name : '', person: person ? person.id : null, name: person ? person.name : '', role: person ? person.role : '', method, reason, ...extra });
    addEvent({ type: 'ACCESS_RULE_DENIED', level: 'WARN', message: `${point ? point.name : 'Acceso'}: denegado${person ? ' a ' + person.name : ''} · ${reason}`, who: person ? person.name : undefined, source: method });
    live(rec);
  }

  /* ── pedidos desde el celular (cifrados) ── */
  function geoFail(point, geo) {
    if (!point.geo || !acc.rules.remote.requireGeo) return null;
    if (!geo || !Number.isFinite(+geo.lat) || !Number.isFinite(+geo.lng)) return 'Activá la ubicación del celular: tenés que estar en el acceso.';
    const a = Math.max(0, +geo.acc || 0);
    if (a > 150) return `La ubicación es imprecisa (±${Math.round(a)} m). Activá la ubicación precisa.`;
    const d = distanceM(point.geo, { lat: +geo.lat, lng: +geo.lng });
    return d > point.geo.radius + Math.min(a, 25) ? `Tenés que estar en el acceso para usarlo (estás a ${d < 1000 ? Math.round(d) + ' m' : (d / 1000).toFixed(1) + ' km'}).` : null;
  }
  // Fallos desde celulares: no bloquean a nadie (cualquiera con el QR podría dejar sin acceso a todos);
  // las invitaciones, tickets y firmas no se pueden adivinar. Muchos fallos seguidos avisan al dueño.
  const remoteFails = []; let remoteAlerted = 0;
  const remoteLocked = () => 0;
  function remoteFail() {
    const now = Date.now();
    remoteFails.push(now); while (remoteFails.length && now - remoteFails[0] > 600000) remoteFails.shift();
    if (remoteFails.length >= 20 && now - remoteAlerted > 1800000) {
      remoteAlerted = now;
      addEvent({ type: 'ACCESS_REMOTE_ABUSE', level: 'HIGH', message: `${remoteFails.length} intentos fallidos desde celulares en 10 minutos` });
      alertAll(`⚠️ ${cfg.businessName}: ${remoteFails.length} intentos fallidos de ingreso por celular en 10 minutos. Si se repite, regenerá los códigos QR en Control de acceso.`, null, { kind: 'alarm' });
    }
  }
  function newChallenge(session, purpose, point) {
    const now = Date.now();
    for (const [k, v] of challenges) if (v.exp < now) challenges.delete(k);
    if (challenges.size > 300) challenges.clear();
    const c = b64u.enc(crypto.randomBytes(32));
    challenges.set(c, { exp: now + 30000, session, purpose, point });
    return c;
  }
  function takeChallenge(cdjB64, session, purpose) {
    let cd; try { cd = JSON.parse(b64u.dec(cdjB64).toString('utf8')); } catch { return { error: 'Firma ilegible' }; }
    const ch = challenges.get(cd.challenge);
    challenges.delete(cd.challenge);
    if (!ch || ch.exp < Date.now() || ch.session !== session || ch.purpose !== purpose) return { error: 'El pedido venció. Volvé a intentar.' };
    if (!origins().includes(cd.origin)) return { error: 'Dirección web no autorizada' };
    return { cd, challenge: cd.challenge };
  }
  function pointPublic(p) { return { id: p.id, name: p.name, type: p.type, dir: p.dir, mode: p.mode, geo: !!(p.geo && acc.rules.remote.requireGeo) }; }

  async function onRemote({ op, q, session }, reply) {
    const point = acc.point(q.p) || acc.points[0];
    if (op === 'info') {
      const inv = q.i ? acc.peekInvite(q.i) : null;
      const pk = point.mode === 'PARKING' && point.type === 'VEHICULAR';
      const tf = acc.rules.parking.tariff;
      return reply({
        ok: true, biz: cfg.businessName, rubro: TEMPLATES[acc.template].label, point: pointPublic(point), open: access.isOpen(), hours: access.info().text,
        remote: point.remote && acc.rules.remote.enabled,
        ring: !!(acc.rules.remote.ring && cfg.doorbell.enabled && cfg.doorbell.topic),
        video: cfg.doorbell.enabled && cfg.doorbell.topic ? (() => { const u = new URL(cfg.doorbell.page); u.searchParams.set('t', cfg.doorbell.topic); u.searchParams.set('n', cfg.businessName); if (cfg.doorbell.whatsapp) u.searchParams.set('w', cfg.doorbell.whatsapp); return u.toString(); })() : null,
        whatsapp: cfg.doorbell.whatsapp || '',
        parking: pk ? { free: acc.parkingFree(), capacity: acc.rules.parking.capacity, currency: acc.rules.parking.currency, tariff: tf, online: !!(acc.rules.parking.mpToken || acc.rules.parking.paymentLink) } : null,
        invite: inv ? { name: String(inv.name).split(' ')[0], role: inv.role } : q.i ? { invalid: true } : null,
      });
    }
    if (op === 'challenge') {
      if (remoteLocked()) return reply({ ok: false, reason: `Demasiados intentos. Esperá ${remoteLocked()} s.` });
      const purpose = q.purpose === 'enroll' ? 'enroll' : 'auth';
      return reply({ ok: true, challenge: newChallenge(session, purpose, point.id), ttl: 30 });
    }
    if (op === 'enroll') {
      if (remoteLocked()) return reply({ ok: false, reason: `Demasiados intentos. Esperá ${remoteLocked()} s.` });
      const person = acc.peekInvite(q.i);
      if (!person) { remoteFail(); addEvent({ type: 'ACCESS_INVITE_FAIL', level: 'WARN', message: 'Intento de vincular un celular con una invitación inválida o vencida' }); return reply({ ok: false, reason: 'La invitación no es válida o ya se usó. Pedí una nueva en el local.' }); }
      const c = q.cred || {};
      const t = takeChallenge(c.clientDataJSON, session, 'enroll');
      if (t.error) { remoteFail(); return reply({ ok: false, reason: t.error }); }
      if (t.cd.type !== 'webauthn.create') return reply({ ok: false, reason: 'Registro inválido' });
      const rpId = new URL(t.cd.origin).hostname;
      if (c.authenticatorData) {
        const ad = b64u.dec(c.authenticatorData);
        if (ad.length < 37 || !ad.subarray(0, 32).equals(sha256(rpId))) return reply({ ok: false, reason: 'Dominio no coincide' });
        if (!(ad[32] & 1) || !(ad[32] & 4)) return reply({ ok: false, reason: 'El celular no verificó tu huella o rostro' });
      }
      try { access.addMobilePasskey(person, { id: c.id, pub: c.pub, alg: c.alg, origin: t.cd.origin, rpId, device: q.device }); }
      catch (e) { return reply({ ok: false, reason: e.message }); }
      acc.useInvite(q.i);
      addEvent({ type: 'ACCESS_DEVICE_LINKED', level: 'HIGH', message: `Celular vinculado · ${person.name} (${person.role}) — ${String(q.device || 'celular').slice(0, 40)}`, who: person.name });
      acc.log({ result: 'ENROLLED', person: person.id, name: person.name, role: person.role, method: 'passkey' });
      return reply({ ok: true, name: String(person.name).split(' ')[0], role: person.role });
    }
    if (op === 'auth') {
      if (remoteLocked()) return reply({ ok: false, reason: `Demasiados intentos. Esperá ${remoteLocked()} s.` });
      const a = q.assertion || {};
      const t = takeChallenge(a.clientDataJSON, session, 'auth');
      if (t.error) { remoteFail(); return reply({ ok: false, reason: t.error }); }
      const r = access.verifyMobileAssertion(a, t.challenge);
      if (r.error) {
        remoteFail();
        denied({ person: r.person, point, method: 'celular', reason: r.error });
        return reply({ ok: false, reason: r.person ? r.error : 'Este celular no está vinculado. Pedí una invitación en el local.', action: r.person ? null : { kind: 'ring', label: 'Llamar al encargado' }, unlink: !r.person });
      }
      const ev = acc.evaluate({ person: r.person, point, method: 'celular', geo: q.geo, remote: true });
      if (!ev.allow) { denied({ person: r.person, point, method: 'celular', reason: ev.reason }); return reply({ ok: false, reason: ev.reason, action: ev.action, name: String(r.person.name).split(' ')[0] }); }
      const g = await grant({ person: r.person, point, method: 'celular', dir: ev.dir, message: ev.message });
      return reply({ ok: g.relayOk, message: g.message, dir: ev.dir, name: String(r.person.name).split(' ')[0], until: r.person.paidUntil || null, role: r.person.role });
    }
    if (op === 'ring') {
      if (!acc.rules.remote.ring) return reply({ ok: false, reason: 'El timbre por celular está desactivado.' });
      const id = 's' + crypto.randomBytes(5).toString('hex');
      const r = await onRing({ id, name: String(q.name || '').slice(0, 40), msg: String(q.msg || '').slice(0, 80), source: 'qr', secure: session });
      if (!r.ok) return reply({ ok: false, reason: r.reason === 'closed' ? `Estamos cerrados. Horario: ${access.info().text}` : 'Ya avisamos hace un momento. Esperá la respuesta.' });
      return reply({ ok: true, id: r.id });
    }
    if (op.startsWith('ticket.')) return onTicket(op, q, point, session, reply);
    return reply({ ok: false, reason: 'Operación desconocida' });
  }

  /* ── estacionamiento ── */
  async function mpRefresh(t) {
    const token = acc.rules.parking.mpToken;
    if (!token || !t || t.status === 'EXITED' || !t.mpPref) return t;
    const r = await MP.findApproved(token, t.id).catch(() => ({ paid: false }));
    if (r.paid && (!t.payRef || t.payRef !== r.id)) {
      const before = acc.ticketDue(t);
      if (r.amount + 0.01 >= before.due) {
        acc.payTicket(t, { method: 'mercadopago', ref: r.id });
        acc.log({ result: 'PAID', ticket: t.id, plate: t.plate, method: 'mercadopago', amount: r.amount });
        addEvent({ type: 'PARKING_PAID', message: `Ticket ${t.id} (${fmtPlate(t.plate)}) pagado por Mercado Pago: $${r.amount}` });
        live({ ts: new Date().toISOString(), result: 'PAID', ticket: t.id, plate: t.plate, method: 'mercadopago' });
      }
    }
    return t;
  }
  async function pollMercadoPago() {
    if (!acc.rules.parking.mpToken) return;
    for (const t of acc.activeTickets().filter((x) => x.mpPref && x.status === 'ACTIVE' && Date.now() - Date.parse(x.entryAt) < 48 * 3600e3).slice(0, 20)) await mpRefresh(t);
  }
  function ticketReply(t, token) {
    const v = acc.ticketView(t);
    return { ok: true, ticket: { ...v, token: token || undefined }, currency: acc.rules.parking.currency, tariff: acc.rules.parking.tariff, payOnline: !!(acc.rules.parking.mpToken || acc.rules.parking.paymentLink) };
  }
  async function onTicket(op, q, point, session, reply) {
    const isPark = point.type === 'VEHICULAR' && point.mode === 'PARKING';
    if (op === 'ticket.in') {
      if (!isPark || point.dir === 'EXIT') return reply({ ok: false, reason: 'Este acceso no emite tickets.' });
      const gf = geoFail(point, q.geo); if (gf) return reply({ ok: false, reason: gf, action: { kind: 'geo', label: 'Reintentar' } });
      const np = normPlate(q.plate);
      if (!np) return reply({ ok: false, reason: 'Revisá la patente. Ejemplos: AB 123 CD o ABC 123.' });
      const m = platform.matchPlate(np.plate);
      if (m.entry && m.entry.list === 'deny' && m.match === 'exact') {
        denied({ point, method: 'ticket', reason: `Patente bloqueada ${np.plate}`, extra: { plate: np.plate } });
        alertAll(`🚫 ${cfg.businessName}: la patente bloqueada ${fmtPlate(np.plate)} intentó sacar ticket en ${point.name}`, null, { kind: 'alarm' });
        return reply({ ok: false, reason: 'No podemos emitir el ticket. Acercate a la cabina.', action: { kind: 'ring', label: 'Llamar a la cabina' } });
      }
      const owner = access.people.find((p) => (p.plates || []).includes(np.plate));
      if (owner && owner.role === 'Abonado') return reply({ ok: false, reason: `La patente ${fmtPlate(np.plate)} es de un abonado: usá «Entrar con huella».`, action: { kind: 'auth', label: 'Entrar con huella' } });
      let r;
      try { r = acc.createTicket({ plate: np.plate, point, by: 'celular' }); } catch (e) { return reply({ ok: false, reason: e.message, action: { kind: 'ring', label: 'Llamar a la cabina' } }); }
      if (r.existing) return reply({ ok: false, reason: `Ya hay un ticket abierto para ${fmtPlate(np.plate)}. Si es tuyo y lo perdiste, pedilo en la cabina.`, action: { kind: 'ring', label: 'Llamar a la cabina' } });
      const relay = await pulseRelay(point.relay, point.pulseMs, { mainRelay, mqtt: getMqtt() });
      const ph = await photoOf(point, `${r.ticket.id}-in`);
      if (ph) { r.ticket.photo = ph.f; acc.save(); }
      const rec = acc.log({ result: relay.ok ? 'OK' : 'RELAY_FAIL', point: point.id, pointName: point.name, method: 'ticket', dir: 'in', ticket: r.ticket.id, plate: np.plate, relay: relay.simulated ? 'simulado' : relay.ok ? 'ok' : relay.error });
      addEvent({ type: 'PARKING_IN', message: `${point.name}: ingreso ${fmtPlate(np.plate)} · ticket ${r.ticket.id}${relay.ok ? '' : ' · ⚠️ ' + relay.error}` });
      live(rec);
      return reply({ ...ticketReply(r.ticket, r.token), message: relay.ok ? 'Barrera abierta. ¡Bienvenido!' : 'Ticket emitido, pero la barrera no respondió: avisá en la cabina.' });
    }
    const t = acc.ticketByToken(q.id, q.token);
    if (!t) { remoteFail(); return reply({ ok: false, reason: 'Ticket no encontrado.', lost: true }); }
    if (op === 'ticket.get') { await mpRefresh(t); return reply(ticketReply(t)); }
    if (op === 'ticket.pay') {
      await mpRefresh(t);
      const due = acc.ticketDue(t);
      if (due.due <= 0) return reply({ ...ticketReply(t), message: 'No tenés saldo pendiente.' });
      if (acc.rules.parking.mpToken) {
        try {
          const pref = await MP.createPreference(acc.rules.parking.mpToken, { title: `Estacionamiento ${fmtPlate(t.plate)} · ${cfg.businessName}`, amount: due.due, ref: t.id, currency: acc.rules.parking.currency });
          t.mpPref = pref.id; acc.save();
          return reply({ ...ticketReply(t), payUrl: pref.url });
        } catch (e) { return reply({ ...ticketReply(t), reason: 'Mercado Pago no respondió. Podés pagar en la cabina.' }); }
      }
      if (acc.rules.parking.paymentLink) return reply({ ...ticketReply(t), payUrl: acc.rules.parking.paymentLink, manual: true });
      return reply({ ...ticketReply(t), reason: 'Pagá en la cabina mostrando este ticket.' });
    }
    if (op === 'ticket.out') {
      if (!isPark || point.dir === 'ENTRY') return reply({ ...ticketReply(t), ok: false, reason: 'Para salir, escaneá el QR de la salida.' });
      if (t.status === 'EXITED') return reply({ ...ticketReply(t), ok: false, reason: 'Este ticket ya se usó para salir.' });
      const gf = geoFail(point, q.geo); if (gf) return reply({ ...ticketReply(t), ok: false, reason: gf, action: { kind: 'geo', label: 'Reintentar' } });
      await mpRefresh(t);
      const due = acc.ticketDue(t);
      if (!due.canExit) {
        denied({ point, method: 'ticket', reason: `Saldo pendiente $${due.due}`, extra: { ticket: t.id, plate: t.plate } });
        return reply({ ...ticketReply(t), ok: false, reason: `Tenés que abonar $${due.due.toLocaleString('es-AR')} para salir.`, action: { kind: 'pay', label: 'Pagar estadía' } });
      }
      const relay = await pulseRelay(point.relay, point.pulseMs, { mainRelay, mqtt: getMqtt() });
      if (!relay.ok) return reply({ ...ticketReply(t), ok: false, reason: 'La barrera no respondió. Llamá a la cabina.', action: { kind: 'ring', label: 'Llamar a la cabina' } });
      acc.exitTicket(t);
      const ph = await photoOf(point, `${t.id}-out`);
      if (ph) { t.photoOut = ph.f; acc.save(); }
      const rec = acc.log({ result: 'OK', point: point.id, pointName: point.name, method: 'ticket', dir: 'out', ticket: t.id, plate: t.plate, amount: t.paidAmount || 0 });
      addEvent({ type: 'PARKING_OUT', message: `${point.name}: salida ${fmtPlate(t.plate)} · ticket ${t.id} · $${t.paidAmount || 0}` });
      live(rec);
      return reply({ ...ticketReply(t), message: '¡Buen viaje! Barrera abierta.' });
    }
    return reply({ ok: false, reason: 'Operación desconocida' });
  }

  /* ── patentes (LPR) en puntos vehiculares ── */
  async function onPlate(det, ch, forced = null) {
    const point = forced || acc.points.find((p) => p.on && p.type === 'VEHICULAR' && p.camera && p.camera === ch);
    if (!point) return null;
    const np = normPlate(det.plate); if (!np) return null;
    if ((det.confidence || 1) < 0.8) return { result: 'low-confidence', plate: np.plate };
    const person = access.people.find((p) => (p.plates || []).includes(np.plate));
    if (person) {
      const ev = acc.evaluate({ person, point, method: 'patente' });
      if (!ev.allow) { denied({ person, point, method: 'patente', reason: ev.reason, extra: { plate: np.plate } }); return { result: 'deny', reason: ev.reason, plate: np.plate }; }
      await grant({ person, point, method: 'patente', dir: ev.dir, message: ev.message, extra: { plate: np.plate } });
      return { result: 'open', plate: np.plate, person: person.name };
    }
    if (point.mode !== 'PARKING') return null; // sigue el flujo general de patentes
    if (point.dir !== 'EXIT') {
      const open = acc.activeTickets().find((t) => t.plate === np.plate);
      if (open || !acc.rules.parking.autoTicketLpr) return { result: open ? 'has-ticket' : 'manual', plate: np.plate };
      let r; try { r = acc.createTicket({ plate: np.plate, point, by: 'lpr' }); } catch (e) { denied({ point, method: 'patente', reason: e.message, extra: { plate: np.plate } }); return { result: 'deny', reason: e.message }; }
      await pulseRelay(point.relay, point.pulseMs, { mainRelay, mqtt: getMqtt() });
      const ph = await photoOf(point, `${r.ticket.id}-in`); if (ph) { r.ticket.photo = ph.f; acc.save(); }
      const rec = acc.log({ result: 'OK', point: point.id, pointName: point.name, method: 'patente', dir: 'in', ticket: r.ticket.id, plate: np.plate });
      addEvent({ type: 'PARKING_IN', message: `${point.name}: ingreso ${fmtPlate(np.plate)} por lectura de patente · ticket ${r.ticket.id}` });
      live(rec);
      return { result: 'ticket', ticket: r.ticket.id, plate: np.plate };
    }
    const t = acc.activeTickets().find((x) => x.plate === np.plate);
    if (!t) return { result: 'no-ticket', plate: np.plate };
    await mpRefresh(t);
    const due = acc.ticketDue(t);
    if (!due.canExit) { denied({ point, method: 'patente', reason: `Saldo pendiente $${due.due}`, extra: { ticket: t.id, plate: t.plate } }); return { result: 'unpaid', due: due.due, plate: np.plate }; }
    await pulseRelay(point.relay, point.pulseMs, { mainRelay, mqtt: getMqtt() });
    acc.exitTicket(t);
    const rec = acc.log({ result: 'OK', point: point.id, pointName: point.name, method: 'patente', dir: 'out', ticket: t.id, plate: t.plate, amount: t.paidAmount || 0 });
    addEvent({ type: 'PARKING_OUT', message: `${point.name}: salida ${fmtPlate(t.plate)} por lectura de patente · ticket ${t.id}` });
    live(rec);
    return { result: 'exit', ticket: t.id, plate: np.plate };
  }

  /* ── PIN del personal para acciones de caja / apertura manual ── */
  function staffByPin(req, pin) {
    const ip = clientIp(req);
    if (lockStatus(ip)) return { locked: lockStatus(ip) };
    if (isAdmin(req)) return { who: 'Administración' };
    pin = String(pin || '');
    if (pin && (safeEq(pin, cfg.adminPin) || safeEq(pin, cfg.doorPin))) return { who: 'PIN general' };
    const p = /^\d{4,8}$/.test(pin) ? access.findByPin(pin) : null;
    if (p && p.on && (p.role === 'Dueño' || p.role === 'Empleado')) return { who: p.name };
    if (pin) registerFailure(ip);
    return null;
  }

  /* ── vista en vivo ── */
  function liveView() {
    const tickets = acc.activeTickets().map((t) => acc.ticketView(t));
    const now = new Date();
    return {
      template: acc.template, rubro: TEMPLATES[acc.template].label,
      points: acc.points.map((p) => ({ id: p.id, name: p.name, type: p.type, dir: p.dir, mode: p.mode, on: p.on, relay: p.relay.kind })),
      parking: acc.points.some((p) => p.mode === 'PARKING') ? { capacity: acc.rules.parking.capacity, inside: acc.parkingInside(), free: acc.parkingFree(), currency: acc.rules.parking.currency, tickets } : null,
      inside: Object.entries(acc.inside).map(([pid, v]) => { const p = access.get(pid); return p ? { id: pid, name: p.name, role: p.role, at: v.at, point: (acc.point(v.point) || {}).name || '' } : null; }).filter(Boolean),
      recent: acc.recent.slice(0, 60),
      attendance: acc.attendanceFor(today(now)),
      appointments: acc.appointments.filter((a) => today(new Date(a.at)) === today(now)).sort((a, b) => a.at.localeCompare(b.at)),
      remote: { connected: !!(remote && remote.connected) },
    };
  }

  /* ── API ── */
  async function handleApi(req, res, pathname, query, m) {
    if (!pathname.startsWith('/api/acc/') && !/^\/api\/people\/[\w]+\/(invite|mpk)$/.test(pathname) && pathname !== '/api/v1/lpr') return false;
    const admin = () => { if (isAdmin(req)) return true; send(res, 403, { error: 'PIN admin requerido' }); return false; };

    if (pathname === '/api/v1/lpr' && m === 'POST') {
      if (!ctx.authV1(req, 'ingest', query)) { send(res, 401, { error: 'Falta token con permiso "ingest"' }); return true; }
      const b = await readBody(req);
      const pt = b.point ? acc.point(b.point) : null;
      if (pt && pt.type !== 'VEHICULAR') { send(res, 400, { error: 'El punto no es vehicular' }); return true; }
      const ch = pt ? pt.camera : parseInt(b.channel, 10) || null;
      const r = pt || ch ? await onPlate({ plate: b.plate, confidence: b.confidence !== undefined ? +b.confidence : 1 }, ch, pt) : null;
      send(res, 200, r || { result: 'ignored' }); return true;
    }
    const pm = pathname.match(/^\/api\/people\/(\w+)\/(invite|mpk)$/);
    if (pm) {
      if (!admin()) return true;
      const p = access.get(pm[1]); if (!p) { send(res, 404, { error: 'Persona inexistente' }); return true; }
      if (pm[2] === 'invite' && m === 'POST') {
        const b = await readBody(req);
        const inv = acc.createInvite(p.id, b.hours);
        const point = acc.point(b.point) || acc.points[0];
        addEvent({ type: 'ACCESS_INVITE', level: 'HIGH', message: `Invitación para vincular celular · ${p.name} (vence ${new Date(inv.exp).toLocaleString('es-AR')})` });
        send(res, 201, { code: inv.code, exp: inv.exp, url: linkFor(point, inv.code), phone: p.phone || '' }); return true;
      }
      if (pm[2] === 'mpk' && m === 'DELETE') {
        access.removeMobilePasskey(p, String(query.get('cid') || ''));
        addEvent({ type: 'ACCESS_DEVICE_UNLINKED', level: 'HIGH', message: `Celular desvinculado · ${p.name}` });
        send(res, 200, access.view(p)); return true;
      }
    }
    if (pathname === '/api/acc/live' && m === 'GET') { send(res, 200, liveView()); return true; }
    if (pathname === '/api/acc/regenerate' && m === 'POST') {
      if (!admin()) return true;
      // Tema y clave nuevos: los QR y stickers NFC anteriores dejan de funcionar; los celulares vinculados siguen (la huella no cambia)
      for (const f of ['access-channel.json', 'access-key.json']) { try { fs.unlinkSync(path.join(dataDir, f)); } catch { /* no existía */ } }
      cfg.access.topic = '';
      start();
      addEvent({ type: 'ACCESS_REGENERATED', level: 'HIGH', message: 'Códigos QR de acceso regenerados: reimprimir los carteles de cada punto' });
      send(res, 200, { ok: true }); return true;
    }
    if (pathname === '/api/acc/config' && m === 'GET') {
      if (!admin()) return true;
      const rules = JSON.parse(JSON.stringify(acc.rules)); if (rules.parking.mpToken) rules.parking.mpToken = '••••';
      send(res, 200, { template: acc.template, templates: Object.fromEntries(Object.entries(TEMPLATES).map(([k, v]) => [k, { label: v.label, desc: v.desc, roles: v.roles, points: v.points.length }])),
        rules, points: acc.points.map((p) => ({ ...acc.pointView(p), link: linkFor(p) })), page: pageUrl(), origins: origins(), remote: { connected: !!(remote && remote.connected), topic: !!cfg.access.topic } });
      return true;
    }
    if (pathname === '/api/acc/config' && m === 'PUT') {
      if (!admin()) return true;
      const b = await readBody(req);
      try {
        if (b.template) acc.applyTemplate(b.template, { replacePoints: !!b.replacePoints });
        if (b.rules) acc.setRules(b.rules);
      } catch (e) { send(res, 400, { error: e.message }); return true; }
      addEvent({ type: 'ACCESS_CONFIG', level: 'HIGH', message: `Control de acceso: ${b.template ? 'rubro ' + TEMPLATES[acc.template].label : ''}${b.template && b.rules ? ' · ' : ''}${b.rules ? 'reglas actualizadas' : ''}` });
      send(res, 200, { ok: true }); return true;
    }
    if (pathname === '/api/acc/points' && m === 'POST') {
      if (!admin()) return true;
      try { const p = acc.addPoint(await readBody(req)); addEvent({ type: 'ACCESS_CONFIG', message: `Punto de acceso agregado: ${p.name}` }); send(res, 201, { ...acc.pointView(p), link: linkFor(p) }); }
      catch (e) { send(res, 400, { error: e.message }); }
      return true;
    }
    const ptm = pathname.match(/^\/api\/acc\/points\/(\w+)(?:\/(open|test))?$/);
    if (ptm) {
      const point = acc.point(ptm[1]);
      if (!point) { send(res, 404, { error: 'Punto inexistente' }); return true; }
      if (!ptm[2] && m === 'PUT') { if (!admin()) return true; try { const p = acc.updatePoint(point.id, await readBody(req)); send(res, 200, { ...acc.pointView(p), link: linkFor(p) }); } catch (e) { send(res, 400, { error: e.message }); } return true; }
      if (!ptm[2] && m === 'DELETE') { if (!admin()) return true; try { acc.removePoint(point.id); addEvent({ type: 'ACCESS_CONFIG', message: `Punto de acceso eliminado: ${point.name}` }); send(res, 200, { ok: true }); } catch (e) { send(res, 400, { error: e.message }); } return true; }
      if (m === 'POST') {
        const b = await readBody(req);
        const st = staffByPin(req, b.pin);
        if (!st || st.locked) { send(res, st && st.locked ? 429 : 403, { error: st && st.locked ? `Bloqueado ${st.locked} s` : 'PIN incorrecto' }); return true; }
        const relay = await pulseRelay(point.relay, point.pulseMs, { mainRelay, mqtt: getMqtt() });
        const rec = acc.log({ result: relay.ok ? 'OK' : 'RELAY_FAIL', point: point.id, pointName: point.name, method: ptm[2] === 'test' ? 'prueba' : 'manual', name: st.who, reason: String(b.reason || '').slice(0, 80), relay: relay.simulated ? 'simulado' : relay.ok ? 'ok' : relay.error });
        addEvent({ type: ptm[2] === 'test' ? 'RELAY_TEST' : 'ACCESS_MANUAL_OPEN', level: 'HIGH', message: `${point.name}: ${ptm[2] === 'test' ? 'prueba de relé' : 'apertura manual'} por ${st.who}${b.reason ? ' · ' + String(b.reason).slice(0, 80) : ''} (${relay.simulated ? 'simulado' : relay.ok ? 'OK' : relay.error})` });
        live(rec);
        send(res, 200, relay); return true;
      }
    }
    if (pathname === '/api/acc/tickets' && m === 'POST') {
      const b = await readBody(req);
      const st = staffByPin(req, b.pin); if (!st || st.locked) { send(res, 403, { error: 'PIN incorrecto' }); return true; }
      const point = acc.point(b.point) || acc.points.find((p) => p.mode === 'PARKING' && p.dir !== 'EXIT');
      try {
        const r = acc.createTicket({ plate: b.plate, point, by: st.who });
        if (r.existing) { send(res, 409, { error: 'Ya hay un ticket abierto para esa patente', ticket: acc.ticketView(r.ticket) }); return true; }
        if (b.open && point) await pulseRelay(point.relay, point.pulseMs, { mainRelay, mqtt: getMqtt() });
        const rec = acc.log({ result: 'OK', point: point ? point.id : null, pointName: point ? point.name : 'Caja', method: 'caja', dir: 'in', ticket: r.ticket.id, plate: r.ticket.plate, name: st.who });
        addEvent({ type: 'PARKING_IN', message: `Ticket ${r.ticket.id} emitido en caja · ${fmtPlate(r.ticket.plate)} (${st.who})` });
        live(rec);
        send(res, 201, { ...acc.ticketView(r.ticket), token: r.token, link: point ? `${linkFor(point)}&t=${r.ticket.id}.${r.token}` : null });
      } catch (e) { send(res, 400, { error: e.message }); }
      return true;
    }
    const tkm = pathname.match(/^\/api\/acc\/tickets\/(\w+)\/(pay|exit|photo)$/);
    if (tkm) {
      const t = acc.ticket(tkm[1]);
      if (!t) { send(res, 404, { error: 'Ticket inexistente' }); return true; }
      if (tkm[2] === 'photo' && m === 'GET') {
        if (!admin()) return true;
        const f = query.get('out') === '1' ? t.photoOut : t.photo;
        if (!f || !/^[\w.-]+$/.test(f) || !fs.existsSync(path.join(evDir, f))) { send(res, 404, { error: 'Sin foto' }); return true; }
        send(res, 200, fs.readFileSync(path.join(evDir, f)), { 'Content-Type': 'image/jpeg' }); return true;
      }
      if (m !== 'POST') return false;
      const b = await readBody(req);
      const st = staffByPin(req, b.pin); if (!st || st.locked) { send(res, 403, { error: 'PIN incorrecto' }); return true; }
      try {
        if (tkm[2] === 'pay') {
          const { charged } = acc.payTicket(t, { method: b.method === 'tarjeta' ? 'tarjeta' : b.method === 'transferencia' ? 'transferencia' : 'efectivo' });
          const rec = acc.log({ result: 'PAID', ticket: t.id, plate: t.plate, amount: charged, method: t.method, name: st.who });
          addEvent({ type: 'PARKING_PAID', message: `Ticket ${t.id} (${fmtPlate(t.plate)}) cobrado en caja: $${charged} · ${t.method} (${st.who})` });
          live(rec);
          send(res, 200, { ...acc.ticketView(t), charged }); return true;
        }
        if (tkm[2] === 'exit') {
          const point = acc.point(b.point) || acc.points.find((p) => p.mode === 'PARKING' && p.dir !== 'ENTRY');
          if (point && b.open !== false) await pulseRelay(point.relay, point.pulseMs, { mainRelay, mqtt: getMqtt() });
          const due = acc.ticketDue(t);
          acc.exitTicket(t);
          const rec = acc.log({ result: 'OK', point: point ? point.id : null, pointName: point ? point.name : 'Caja', method: 'manual', dir: 'out', ticket: t.id, plate: t.plate, name: st.who, reason: due.due ? `Liberado con saldo $${due.due}` : '' });
          addEvent({ type: 'PARKING_OUT', level: due.due ? 'HIGH' : 'INFO', message: `Salida manual ${fmtPlate(t.plate)} · ticket ${t.id} por ${st.who}${due.due ? ` · ⚠️ sin cobrar $${due.due}` : ''}` });
          live(rec);
          send(res, 200, acc.ticketView(t)); return true;
        }
      } catch (e) { send(res, 400, { error: e.message }); return true; }
    }
    if (pathname === '/api/acc/tickets' && m === 'GET') {
      if (!admin()) return true;
      const all = acc.tickets.slice(-500).reverse().map((t) => acc.ticketView(t));
      send(res, 200, all); return true;
    }
    if (pathname === '/api/acc/appointments') {
      if (!admin()) return true;
      if (m === 'GET') { send(res, 200, acc.appointments.slice().sort((a, b) => a.at.localeCompare(b.at))); return true; }
      if (m === 'POST') { try { const a = acc.addAppointment(await readBody(req)); addEvent({ type: 'APPOINTMENT', message: `Turno: ${a.name} · ${new Date(a.at).toLocaleString('es-AR')}${a.pro ? ' con ' + a.pro : ''}` }); send(res, 201, a); } catch (e) { send(res, 400, { error: e.message }); } return true; }
      if (m === 'DELETE') { acc.removeAppointment(String(query.get('id') || '')); send(res, 200, { ok: true }); return true; }
    }
    if (pathname === '/api/acc/attendance' && m === 'GET') {
      if (!admin()) return true;
      const from = query.get('from') || today(); const to = query.get('to') || from;
      if (query.get('csv') === '1') { send(res, 200, '﻿' + acc.attendanceCsv(from, to), { 'Content-Type': 'text/csv; charset=utf-8', 'Content-Disposition': `attachment; filename="asistencia-${from}-a-${to}.csv"` }); return true; }
      send(res, 200, acc.attendance.filter((a) => { const d = today(new Date(a.ts)); return d >= from && d <= to; })); return true;
    }
    if (pathname === '/api/acc/logs' && m === 'GET') {
      if (!admin()) return true;
      send(res, 200, acc.recent.slice(0, Math.min(300, parseInt(query.get('limit'), 10) || 100))); return true;
    }
    return false;
  }

  /** Respuesta del timbre a un celular conectado por el canal cifrado. */
  function ringReply(ring, code, text) { if (ring && ring.secure && remote) remote.send(ring.secure, { op: 'ring-reply', id: ring.id, code, text }).catch(() => {}); }

  return { acc, start, stop, handleApi, onPlate, ringReply, linkFor, liveView, get remote() { return remote; } };
}

module.exports = { installAccessControl };
