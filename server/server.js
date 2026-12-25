#!/usr/bin/env node
'use strict';
/**
 * Sistemas VB Seguridad Integral — Servidor puente.
 * Desarrollado por Vincular Business · Sistema VB — WhatsApp (387) 4484132 · vincularbusiness@gmail.com
 *
 *  - Sirve el panel (index.html / PWA).
 *  - Levanta go2rtc y le pasa las cámaras Dahua (RTSP) → el navegador las ve por WebRTC/MSE.
 *  - Valida PINs de puerta (normal / coacción / visitas) del lado servidor, con bloqueo anti fuerza bruta.
 *  - Acciona la cerradura vía ESP32 (WiFi) y manda alertas con foto a Telegram.
 *  - Guarda el log de auditoría en disco (data/events.jsonl).
 *
 *  - Plataforma multi-sector (v2): analítica de video unificada (Dahua, Frigate, motores externos),
 *    patentes, EPP, caídas, aforo, filtro rural, geocercas, escenas, red vecinal, descubrimiento ONVIF,
 *    vigilante de video, API REST v1 con tokens, SSE, MQTT/Home Assistant, webhooks y cifrado AES-256.
 *    Arquitectura completa: docs/ARQUITECTURA.md
 *
 * Sin dependencias npm: solo Node.js >= 18.
 */
const http = require('http');
const net = require('net');
const fs = require('fs');
const path = require('path');
const crypto = require('crypto');
const { spawn } = require('child_process');
const { loadEnv, readConfig } = require('./lib/env');
const { rtspUrl, redact, DEFAULT_RTSP_TEMPLATE } = require('./lib/dahua');
const { discover, candidateHosts, portOpen } = require('./lib/discover');
const { DahuaEvents } = require('./lib/dahua-events');
const { digestGet, parseKV } = require('./lib/dahua');
const { NtfyListener, publish, REPLIES, fetchVisitorPhoto } = require('./lib/doorbell');
const { installAccessControl } = require('./lib/access-service');
const SCHEMA = require('./lib/settings-schema');
const { parseRecipients, sendWhatsApp, sendPush } = require('./lib/notifiers');
const { AccessStore, BIO_ROLES } = require('./lib/access');
const { Vault, isSecretKey } = require('./lib/vault');
const { discoverAll } = require('./lib/onvif');
const { MqttClient, topicMatch } = require('./lib/mqtt');
const { Webhooks } = require('./lib/webhooks');
const { PlatformStore, SECTORS } = require('./lib/platform');
const { AnalyticsEngine, fromDahua, fromFrigate, fromApi } = require('./lib/analytics');
const { DeviceStore } = require('./lib/devices');
const { OnvifDevice, ptzVector } = require('./lib/onvif-client');

const VERSION = '2.4.0';
const PRODUCT = 'Sistemas VB Seguridad Integral';
const DEVELOPER = { name: 'Vincular Business · Sistema VB', whatsapp: '+54 9 387 448-4132', email: 'vincularbusiness@gmail.com', web: 'https://wa.me/5493874484132' };

const ROOT = path.resolve(__dirname, '..');

const MIME = {
  '.html': 'text/html; charset=utf-8', '.js': 'text/javascript; charset=utf-8', '.css': 'text/css; charset=utf-8',
  '.json': 'application/json; charset=utf-8', '.webmanifest': 'application/manifest+json', '.png': 'image/png',
  '.jpg': 'image/jpeg', '.jpeg': 'image/jpeg', '.svg': 'image/svg+xml', '.ico': 'image/x-icon',
  '.ino': 'text/plain; charset=utf-8', '.bin': 'application/octet-stream', '.md': 'text/plain; charset=utf-8', '.txt': 'text/plain; charset=utf-8',
};
// Solo esto se publica por HTTP. Nunca .env, data/, server/.
const PUBLIC_FILES = new Set(['/index.html', '/manifest.webmanifest', '/sw.js', '/timbre.html', '/acceso.html']);
const PUBLIC_DIRS = ['/assets/', '/firmware/', '/face/'];
// Endpoints de go2rtc permitidos a través del proxy (no exponer /api/config ni /api/streams: tienen contraseñas).
const GO2RTC_ALLOWED = [/^\/video-stream\.js$/, /^\/video-rtc\.js$/, /^\/api\/ws$/, /^\/api\/frame\.jpeg$/, /^\/api\/stream\.(mp4|m3u8|mjpeg)$/, /^\/api\/hls\//];

function createApp(cfg, opts = {}) {
  const log = opts.log || ((...a) => console.log(new Date().toISOString(), ...a));
  const dataDir = cfg.dataDir || path.join(ROOT, 'data');
  fs.mkdirSync(dataDir, { recursive: true });
  const eventsFile = path.join(dataDir, 'events.jsonl');
  const visitorsFile = path.join(dataDir, 'visitors.json');
  // Bóveda AES-256-GCM: se crea solo si se pidió cifrar o si ya hay datos cifrados
  const accessFile = path.join(dataDir, 'access.json');
  const accessEncrypted = (() => { try { return fs.readFileSync(accessFile, 'utf8').startsWith('enc:v1:'); } catch { return false; } })();
  let vault = opts.vault || (cfg.secretsEncrypt || accessEncrypted || fs.existsSync(path.join(dataDir, 'master.key')) ? new Vault({ dataDir }) : null);
  const getVault = () => (vault = vault || new Vault({ dataDir }));
  // Personas con PIN propio, huella, rostro y horario de atención
  const access = new AccessStore(accessFile, { vault, encrypt: cfg.secretsEncrypt });
  // Plataforma: patentes, tokens de API, aforo, geocercas
  const platform = new PlatformStore(path.join(dataDir, 'platform.json'));
  // Inventario de cámaras y grabadores de cualquier marca (además del grabador Dahua principal del .env)
  const devices = new DeviceStore(path.join(dataDir, 'devices.json'), { vault: cfg.secretsEncrypt ? getVault() : null });
  const webhooks = new Webhooks({ ...cfg.webhooks, business: cfg.businessName, log: (m) => log('[webhooks]', m) });

  const state = {
    camHost: cfg.cam.host && cfg.cam.host !== 'auto' ? cfg.cam.host : '',
    discovery: null,
    go2rtc: { running: false, pid: null, restarts: 0, lastError: '' },
    failures: new Map(), // ip -> {count, until}
    startedAt: Date.now(),
    armed: false,
    dvrEvents: [],      // últimos eventos del grabador
    dvrConnected: false,
    cooldown: new Map(), // code:canal -> último aviso
    night: false,        // escena "modo noche"
    streams: {},         // vigilante de video: canal -> {online, since}
  };
  const sse = new Set();
  let mq = null; // cliente MQTT (Home Assistant / Frigate)
  const sseV1 = new Set(); // clientes de la API v1 (/api/v1/stream): reciben además cada evento de auditoría
  const stateFile = path.join(dataDir, 'state.json');
  const panelFile = path.join(dataDir, 'panel-settings.json');
  // Ajustes del panel que se comparten (los PINs de respaldo y preferencias del dispositivo NO)
  const SHARED_KEYS = ['biz', 'mode', 'logo', 'emergency', 'familyName', 'familyPhone', 'familyWa', 'officePhone', 'ringCall', 'wakeOn', 'wake', 'lang', 'sens', 'rate',
    'chime', 'vol', 'relayMs', 'gridQ', 'motion', 'loiter', 'face', 'aiNotify', 'camNames', 'camOrder', 'ringCam', 'split'];
  try { const st = JSON.parse(fs.readFileSync(stateFile, 'utf8')); state.armed = !!st.armed; state.night = !!st.night; } catch { /* primera vez */ }
  const saveState = () => { fs.writeFileSync(stateFile, JSON.stringify({ armed: state.armed, night: state.night })); if (typeof mqttState === 'function') mqttState(); };
  // Motor de analítica: usa la configuración vigente en cada evaluación
  const engine = new AnalyticsEngine(() => ({ sector: cfg.sector, ...cfg.analytics, armed: state.armed }));
  function broadcast(type, data) {
    const msg = `event: ${type}\ndata: ${JSON.stringify(data)}\n\n`;
    sse.forEach((res) => { try { res.write(msg); } catch { sse.delete(res); } });
    broadcastV1(type, data);
  }
  function broadcastV1(type, data) {
    if (!sseV1.size) return;
    const msg = `event: ${type}\ndata: ${JSON.stringify(data)}\n\n`;
    sseV1.forEach((res) => { try { res.write(msg); } catch { sseV1.delete(res); } });
  }

  // ───────────── Persistencia ─────────────
  function addEvent(ev) {
    const e = { id: crypto.randomUUID(), ts: new Date().toISOString(), level: 'INFO', ...ev };
    fs.appendFileSync(eventsFile, JSON.stringify(e) + '\n');
    // Integraciones: webhooks (ERP/POS), MQTT (Home Assistant / Node-RED) y SSE para la API v1
    const pub = { id: e.id, ts: e.ts, type: e.type, level: e.level, message: e.message, ...(e.camera ? { camera: e.camera } : {}), ...(e.who ? { who: e.who } : {}), ...(e.source ? { source: e.source } : {}) };
    try { webhooks.dispatch(pub); } catch { /* nunca frena el evento */ }
    if (typeof mqttEvent === 'function') mqttEvent(pub);
    broadcastV1('event', pub); // el panel de la puerta no los recibe (la coacción sigue invisible)
    return e;
  }
  function readEvents(limit = 200) {
    if (!fs.existsSync(eventsFile)) return [];
    const lines = fs.readFileSync(eventsFile, 'utf8').trim().split('\n').filter(Boolean);
    return lines.slice(-limit).map((l) => { try { return JSON.parse(l); } catch { return null; } }).filter(Boolean).reverse();
  }
  function readVisitors() {
    try { return JSON.parse(fs.readFileSync(visitorsFile, 'utf8')); } catch { return []; }
  }
  function writeVisitors(v) { fs.writeFileSync(visitorsFile, JSON.stringify(v, null, 2)); }
  function activeVisitors() {
    const now = Date.now();
    const v = readVisitors().filter((x) => new Date(x.expires).getTime() > now);
    return v;
  }

  // ───────────── Cámaras / go2rtc ─────────────
  function legacyStreams() {
    const out = [];
    for (let ch = 1; ch <= cfg.cam.channels; ch++) out.push({ ch, name: cfg.cam.names[ch - 1] || `Canal ${ch}`, sd: `svb_ch${ch}`, hd: `svb_ch${ch}_hd`, vendor: 'dahua', device: 'principal', caps: { ptz: true, playback: true, dvr: true } });
    return out;
  }
  /** Todos los canales: grabador principal (1–16) + equipos del inventario (17 en adelante). */
  function streamNames() {
    const extra = devices.streams();
    return (state.camHost || !extra.length ? legacyStreams() : []).concat(extra);
  }
  const ptzClients = new Map(); // id de equipo -> cliente ONVIF con su diferencia de reloj
  const camerasConfigured = () => !!state.camHost || devices.streams().length > 0;
  function go2rtcYaml() {
    const lines = [
      '# Generado automáticamente por server.js — NO subir al repositorio (contiene credenciales).',
      // origin "*": el WebSocket llega a través del proxy de este servidor; la API solo escucha en localhost.
      'api:', `  listen: "${cfg.go2rtc.api}"`, '  origin: "*"',
      'rtsp:', '  listen: ""',
      'webrtc:', `  listen: ":${cfg.go2rtc.webrtcPort}"`,
      'log:', '  level: warn',
      'streams:',
    ];
    devices.devices.forEach((d) => d.channels.filter((c) => c.enabled).forEach((c) => {
      const u = devices.urls(d, c);
      const q = (x) => String(x || '').replace(/"/g, '%22');
      if (u.sub) lines.push(`  svb_ch${c.ch}: "${q(u.sub)}"`);
      if (u.main) lines.push(`  svb_ch${c.ch}_hd: "${q(u.main)}"`);
    }));
    if (state.camHost) {
      legacyStreams().forEach(({ ch, sd, hd }) => {
        const common = { template: cfg.cam.rtspTemplate || DEFAULT_RTSP_TEMPLATE, user: cfg.cam.user, pass: cfg.cam.pass, host: state.camHost, port: cfg.cam.rtspPort, channel: ch };
        lines.push(`  ${sd}: "${rtspUrl({ ...common, subtype: 1 })}"`);
        lines.push(`  ${hd}: "${rtspUrl({ ...common, subtype: 0 })}"`);
      });
    }
    return lines.join('\n') + '\n';
  }

  let child = null;
  let stopping = false;
  function findGo2rtc() {
    const candidates = [cfg.go2rtc.bin, path.join(__dirname, 'bin', process.platform === 'win32' ? 'go2rtc.exe' : 'go2rtc')].filter(Boolean);
    return candidates.find((c) => fs.existsSync(c)) || null;
  }
  function startGo2rtc() {
    if (cfg.go2rtc.disabled) return;
    const bin = findGo2rtc();
    if (!bin) {
      state.go2rtc.lastError = 'go2rtc no instalado: ejecutá "npm run setup" en /server';
      log('[go2rtc]', state.go2rtc.lastError);
      return;
    }
    const conf = path.join(dataDir, 'go2rtc.yaml');
    fs.writeFileSync(conf, go2rtcYaml(), { mode: 0o600 });
    child = spawn(bin, ['-config', conf], { stdio: ['ignore', 'pipe', 'pipe'] });
    state.go2rtc = { ...state.go2rtc, running: true, pid: child.pid, lastError: '' };
    const onOut = (d) => String(d).split('\n').filter(Boolean).forEach((l) => log('[go2rtc]', redact(l)));
    child.stdout.on('data', onOut);
    child.stderr.on('data', onOut);
    child.on('exit', (code) => {
      state.go2rtc.running = false;
      state.go2rtc.pid = null;
      if (stopping) return;
      state.go2rtc.lastError = `go2rtc terminó (código ${code}); reiniciando...`;
      state.go2rtc.restarts++;
      setTimeout(startGo2rtc, Math.min(30000, 2000 * state.go2rtc.restarts));
    });
  }
  // ───────────── Eventos del grabador (como las notificaciones push de DMSS) ─────────────
  let dvr = null;
  function startDvrEvents() {
    if (dvr) { dvr.stop(); dvr = null; }
    state.dvrConnected = false;
    if (!state.camHost || !cfg.cam.pass || cfg.cam.events === false) return;
    dvr = new DahuaEvents({ host: state.camHost, port: cfg.cam.httpPort, user: cfg.cam.user, pass: cfg.cam.pass, log: (m) => log('[grabador]', m) });
    dvr.on('connected', () => { state.dvrConnected = true; log('[grabador] recibiendo eventos (movimiento, intrusión, sabotaje)'); broadcast('status', { dvrConnected: true }); });
    dvr.on('event', onDvrEvent);
    dvr.start();
  }
  function onDvrEvent(e) {
    if (e.action !== 'Start' && e.action !== 'Pulse') return;
    const name = cfg.cam.names[e.channel - 1] || `Canal ${e.channel}`;
    const ev = { ts: new Date().toISOString(), code: e.code, label: e.label, channel: e.channel, camera: name, armed: state.armed };
    state.dvrEvents.unshift(ev);
    if (state.dvrEvents.length > 200) state.dvrEvents.length = 200;
    broadcast('dvr', ev);
    // Analítica: los eventos inteligentes (persona, vehículo, patente, merodeo, caída, fuego…) pasan por el motor de reglas
    const det = fromDahua(e, name);
    if (det) { handleDetection(det).catch((err) => log('[analítica]', err.message)); return; }
    // Filtro rural: el movimiento sin clasificar (viento, animales, sombras, lluvia) no avisa en campo
    if (e.code === 'VideoMotion' && !e.always && (cfg.sector === 'campo' || cfg.analytics.ruralFilter)) {
      engine.stats.filtered++; engine.stats.byReason['movimiento sin clasificar'] = (engine.stats.byReason['movimiento sin clasificar'] || 0) + 1;
      return;
    }
    const notifyIt = e.always || state.armed;
    const key = `${e.code}:${e.channel}`;
    const last = state.cooldown.get(key) || 0;
    if (Date.now() - last < cfg.dvrCooldown * 1000) return;
    state.cooldown.set(key, Date.now());
    addEvent({ type: 'DVR_' + e.code.toUpperCase(), level: notifyIt ? 'HIGH' : 'INFO', message: `${e.label} · ${name}${state.armed ? ' (armado)' : ''}` });
    if (!notifyIt) return;
    (async () => {
      let photo = null;
      try { photo = await snapshot(e.channel, true); } catch { /* sin foto */ }
      await alertAll(`${e.always ? '⚠️' : '🚨'} ${e.label} en ${name} — ${cfg.businessName}${state.armed ? ' (sistema ARMADO)' : ''}`, photo, { kind: e.always ? 'alarm' : 'motion' });
    })();
  }


  // ───────────── Portero digital (QR / NFC desde el celular del cliente) ─────────────
  let bell = null;
  const rings = new Map(); // id -> {ts, name, msg, answered}
  let lastRing = 0; let lastOffRing = 0;
  function doorbellUrl() {
    const d = cfg.doorbell;
    if (!d.topic) return null;
    const u = new URL(d.page);
    u.searchParams.set('t', d.topic);
    u.searchParams.set('n', cfg.businessName);
    if (d.ntfy !== 'https://ntfy.sh') u.searchParams.set('h', d.ntfy);
    if (d.whatsapp) u.searchParams.set('w', d.whatsapp.replace(/\D/g, ''));
    return u.toString();
  }
  function startDoorbell() {
    if (bell) { bell.stop(); bell = null; }
    const d = cfg.doorbell;
    // Las copias viejas apuntaban a SVBSguridad o SeguridadRave (repositorios que ya no existen; GitHub Pages no redirige).
    // Todo queda en un solo sistema: SistemasVBSeguridadIntegral.
    if (/raveholding\.github\.io\/(SVBSguridad|SeguridadRave)\//i.test(d.page)) {
      d.page = d.page.replace(/\/(SVBSguridad|SeguridadRave)\//i, '/SistemasVBSeguridadIntegral/');
      try { writeEnv({ DOORBELL_PAGE: d.page }); } catch { /* sin permisos */ }
      log('[portero] dirección de la página pública actualizada a', d.page);
    }
    if (!d.enabled) return;
    if (!d.topic) {
      d.topic = 'svb-' + crypto.randomBytes(12).toString('hex');
      try { writeEnv({ DOORBELL_TOPIC: d.topic }); } catch { /* sin permisos */ }
    }
    bell = new NtfyListener({ base: d.ntfy, topic: d.topic, log: (m) => log('[portero]', m) });
    bell.on('connected', () => log('[portero] listo: escuchando timbres por QR/NFC'));
    bell.on('ring', (r) => onRing({ ...r, source: 'qr' }));
    bell.start();
  }
  async function onRing({ id, name, msg, source, force, video, secure }) {
    const now = Date.now();
    if (!force && !access.isOpen()) {
      // Fuera de horario: el cliente ve el horario en su celular y no suena el panel.
      const text = `Estamos cerrados. Horario de atención: ${access.info().text}`;
      if (source === 'qr' && cfg.doorbell.topic && id) await publish(cfg.doorbell.ntfy, cfg.doorbell.topic + '-r', { type: 'reply', id, code: 'cerrado', text }).catch(() => {});
      if (now - lastOffRing > 60000) {
        lastOffRing = now;
        addEvent({ type: 'DOORBELL_OFFHOURS', message: `Timbre fuera de horario${name ? ': ' + name : ''}${msg ? ' — ' + msg : ''}` });
        alertAll(`🔕 ${cfg.businessName}: tocaron el timbre fuera de horario${name ? ` (${name})` : ''}. Se le mostró el horario al cliente.`, null, { kind: 'info' });
      }
      return { ok: false, reason: 'closed' };
    }
    if (now - lastRing < cfg.doorbell.cooldown * 1000) return { ok: false, reason: 'cooldown' };
    lastRing = now;
    id = id || crypto.randomBytes(6).toString('hex');
    const ring = { id, ts: new Date().toISOString(), name, msg, source, answered: null };
    if (secure) Object.defineProperty(ring, 'secure', { value: secure, enumerable: false }); // sesión cifrada del celular (no se envía al panel)
    // Video portero: el panel recibe la señalización WebRTC por un tema propio de este timbre (no expone el tema principal)
    if (video && source === 'qr' && /^[\w-]{4,40}$/.test(id)) { ring.video = true; ring.rtc = { base: cfg.doorbell.ntfy, sig: `${cfg.doorbell.topic}-v${id}` }; }
    rings.set(id, ring);
    if (rings.size > 50) rings.delete(rings.keys().next().value);
    addEvent({ type: 'DOORBELL_QR', message: `Timbre desde ${source === 'qr' ? 'el celular del cliente' : source}${name ? ': ' + name : ''}${msg ? ' — ' + msg : ''}` });
    broadcast('ring', ring);
    let photo = null;
    if (ring.video) photo = await fetchVisitorPhoto(cfg.doorbell.ntfy, ring.rtc.sig, id).catch(() => null); // cara del visitante
    if (!photo) { try { photo = await snapshot(cfg.doorbell.camera, true); } catch { /* sin cámara */ } }
    const kb = { inline_keyboard: [[{ text: '🙂 Ya voy', callback_data: `r:${id}:voy` }, { text: '⏳ Un momento', callback_data: `r:${id}:momento` }], [{ text: '📦 Dejar en la puerta', callback_data: `r:${id}:deje` }, { text: '🚫 No atendemos', callback_data: `r:${id}:cerrado` }], [{ text: '🔓 Abrir puerta', callback_data: `r:${id}:pase` }]] };
    await alertAll(`🔔 Tocan el timbre en ${cfg.businessName}${name ? `\n👤 ${name}` : ''}${msg ? `\n💬 ${msg}` : ''}\nRespondé con los botones:`, photo, { kind: 'ring', kb, ringId: id });
    return { ok: true, id };
  }
  async function replyRing(id, code, by) {
    const ring = rings.get(id);
    if (!ring) return { ok: false, error: 'Timbre vencido o inexistente' };
    if (!REPLIES[code]) return { ok: false, error: 'Respuesta inválida' };
    ring.answered = code;
    let relay = null;
    if (code === 'pase') relay = await triggerRelay();
    if (ring.secure) accSvc.ringReply(ring, code, REPLIES[code]);
    else if (ring.source === 'qr' && cfg.doorbell.topic) await publish(cfg.doorbell.ntfy, cfg.doorbell.topic + '-r', { type: 'reply', id, code, text: REPLIES[code] }).catch(() => {});
    addEvent({ type: code === 'pase' ? 'DOOR_OPEN' : 'DOORBELL_REPLY', level: code === 'pase' ? 'HIGH' : 'INFO', message: `Respuesta al timbre (${by}): ${REPLIES[code]}` });
    broadcast('ring-reply', { id, code, text: REPLIES[code], by });
    return { ok: true, relay };
  }

  // ───────────── Telegram: botones y comandos del dueño ─────────────
  let tgCtl = null; let tgOffset = 0; let tgRun = 0;
  function startTelegramPoll() {
    tgRun++; if (tgCtl) tgCtl.abort();
    const run = tgRun;
    if (!cfg.telegramPoll || !cfg.telegram.token || !cfg.telegram.chatId) return;
    (async () => {
      while (run === tgRun && !stopping) {
        const t0 = Date.now();
        try {
          tgCtl = new AbortController();
          const r = await fetch(`${cfg.telegram.api}/bot${cfg.telegram.token}/getUpdates?timeout=25&offset=${tgOffset}&allowed_updates=${encodeURIComponent('["callback_query","message"]')}`, { signal: tgCtl.signal });
          const j = await r.json();
          for (const u of j.result || []) {
            if (typeof u.update_id === 'number') tgOffset = Math.max(tgOffset, u.update_id + 1);
            await handleTelegram(u).catch((e) => log('[telegram]', e.message));
          }
        } catch (e) { if (e.name !== 'AbortError') await new Promise((res) => setTimeout(res, 3000)); }
        if (Date.now() - t0 < 1000) await new Promise((res) => setTimeout(res, 1000));
      }
    })();
  }
  async function tg(method, body) {
    return fetch(`${cfg.telegram.api}/bot${cfg.telegram.token}/${method}`, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body) }).catch(() => null);
  }
  async function handleTelegram(u) {
    const owner = String(cfg.telegram.chatId);
    if (u.callback_query) {
      const q = u.callback_query;
      const chat = String((q.message && q.message.chat && q.message.chat.id) || (q.from && q.from.id));
      if (chat !== owner) return tg('answerCallbackQuery', { callback_query_id: q.id, text: 'No autorizado' });
      const m = String(q.data || '').match(/^r:([\w-]+):(\w+)$/);
      if (!m) return;
      const r = await replyRing(m[1], m[2], 'Telegram');
      await tg('answerCallbackQuery', { callback_query_id: q.id, text: r.ok ? (m[2] === 'pase' ? 'Puerta abierta' : 'Respuesta enviada al cliente') : r.error });
      if (r.ok) await tg('sendMessage', { chat_id: owner, text: `✅ Respondiste: ${REPLIES[m[2]]}` });
      return;
    }
    const msg = u.message;
    if (!msg || String(msg.chat && msg.chat.id) !== owner || !msg.text) return;
    const cmd = msg.text.trim().toLowerCase().split(/[\s@]/)[0];
    if (cmd === '/foto' || cmd === 'foto') {
      for (let ch = 1; ch <= cfg.cam.channels; ch++) {
        try { await notify(`📷 ${cfg.cam.names[ch - 1] || 'Canal ' + ch}`, await snapshot(ch, true)); } catch { /* canal sin imagen */ }
      }
    } else if (cmd === '/armar' || cmd === '/desarmar') {
      state.armed = cmd === '/armar'; saveState();
      addEvent({ type: state.armed ? 'SYSTEM_ARMED' : 'SYSTEM_DISARMED', level: 'HIGH', message: `${state.armed ? 'Armado' : 'Desarmado'} desde Telegram` });
      broadcast('arm', { armed: state.armed });
      await notify(state.armed ? '🔒 Sistema ARMADO' : '🔓 Sistema desarmado');
    } else if (['/noche', '/llegue', '/salgo', '/dia'].includes(cmd)) {
      const r = await runScene({ '/noche': 'noche', '/llegue': 'llegada', '/salgo': 'salida', '/dia': 'dia' }[cmd], 'Telegram');
      await notify(r.ok ? `✅ ${SCENES[r.scene].label}: sistema ${r.armed ? 'ARMADO' : 'desarmado'}` : r.error);
    } else if (cmd === '/aforo') {
      const o = platform.occupancy; await notify(`👥 ${cfg.businessName}: ${o.count}${cfg.occupancyMax ? '/' + cfg.occupancyMax : ''} personas dentro · hoy entraron ${o.inToday}, salieron ${o.outToday}`);
    } else if (cmd === '/estado' || cmd === '/start' || cmd === '/ayuda') {
      await notify(`🛡 ${cfg.businessName}\nSistema: ${state.armed ? 'ARMADO' : 'desarmado'}\nGrabador: ${state.camHost ? 'conectado' : 'sin conexión'} · eventos ${state.dvrConnected ? 'activos' : 'inactivos'}\nPortero QR: ${bell && bell.connected ? 'activo' : 'inactivo'}\nHorario: ${access.isOpen() ? 'ABIERTO' : 'CERRADO'} (${access.info().text})\nSector: ${SECTORS[cfg.sector].label}${state.night ? ' · modo noche' : ''}\n\nComandos: /foto /armar /desarmar /noche /llegue /salgo /aforo /estado\n${PRODUCT} · Vincular Business`);
    }
  }

  function restartGo2rtc() {
    if (child) { child.removeAllListeners('exit'); child.kill(); child = null; }
    state.go2rtc.running = false;
    startGo2rtc();
  }

  // ───────────── .env (configuración desde el panel) ─────────────
  const envFile = opts.envFile || process.env.SVB_ENV_FILE || path.join(ROOT, '.env');
  function writeEnv(changes) {
    let text = fs.existsSync(envFile) ? fs.readFileSync(envFile, 'utf8') : '';
    const nl = text.includes('\r\n') ? '\r\n' : '\n';
    Object.entries(changes).forEach(([k, v]) => {
      let val = String(v).replace(/[\r\n]/g, '');
      if (cfg.secretsEncrypt && val && isSecretKey(k)) val = getVault().encrypt(val); // AES-256-GCM en reposo
      const line = `${k}=${val}`;
      const re = new RegExp(`^${k}=.*$`, 'm');
      text = re.test(text) ? text.replace(re, line) : text + (text && !text.endsWith('\n') ? nl : '') + line + nl;
    });
    fs.writeFileSync(envFile, text);
  }
  function rememberHost(host) {
    // Guarda la última IP encontrada para arrancar más rápido (sigue en modo auto si cambia)
    try { writeEnv({ CAM_LAST_HOST: host }); } catch { /* sin permisos */ }
  }

  async function resolveCameraHost() {
    if (!state.camHost && cfg.cam.lastHost && cfg.cam.serial && cfg.cam.pass) {
      try {
        const { getSerial } = require('./lib/dahua');
        const r = await getSerial({ host: cfg.cam.lastHost, port: cfg.cam.httpPort, user: cfg.cam.user, pass: cfg.cam.pass, timeout: 2500 });
        if (r.ok && r.serial && r.serial.toUpperCase() === cfg.cam.serial.toUpperCase()) { state.camHost = cfg.cam.lastHost; log('[cámaras] grabador en', state.camHost); return state.camHost; }
      } catch { /* cambió de IP: buscar */ }
    }
    if (state.camHost || !cfg.cam.serial || !cfg.cam.pass) return state.camHost;
    log('[cámaras] CAM_HOST=auto → buscando grabador Dahua con serie', cfg.cam.serial.slice(0, 4) + '…');
    const r = await discover({ scan: cfg.cam.scan, httpPort: cfg.cam.httpPort, rtspPort: cfg.cam.rtspPort, user: cfg.cam.user, pass: cfg.cam.pass, serial: cfg.cam.serial, log: (m) => log('[cámaras]', m) });
    state.discovery = { at: new Date().toISOString(), scanned: r.scanned, devices: r.devices.map((d) => ({ host: d.host, type: d.type, match: !!d.match, rtsp: d.rtsp, note: d.auth || d.error })) };
    if (r.found) {
      state.camHost = r.found.host;
      if (cfg.cam.host === 'auto') rememberHost(r.found.host);
      addEvent({ type: 'CAMERA_DISCOVERED', message: `Grabador Dahua encontrado en ${r.found.host}` });
    } else {
      log('[cámaras] No se encontró el grabador. Definí CAM_HOST con la IP local del equipo.');
    }
    return state.camHost;
  }

  function go2rtcRequest(pathname, method = 'GET') {
    const [h, p] = cfg.go2rtc.api.split(':');
    return new Promise((resolve, reject) => {
      const req = http.request({ host: h, port: +p, path: pathname, method, timeout: 8000 }, (res) => {
        const chunks = [];
        res.on('data', (c) => chunks.push(c));
        res.on('end', () => resolve({ status: res.statusCode, headers: res.headers, body: Buffer.concat(chunks) }));
      });
      req.on('timeout', () => req.destroy(new Error('timeout')));
      req.on('error', reject);
      req.end();
    });
  }
  async function snapshot(ch = 1, hd = false) {
    const name = `svb_ch${ch}${hd ? '_hd' : ''}`;
    const r = await go2rtcRequest(`/api/frame.jpeg?src=${name}`);
    if (r.status !== 200 || !String(r.headers['content-type'] || '').includes('image')) throw new Error(`Sin imagen del canal ${ch} (HTTP ${r.status})`);
    return r.body;
  }
  async function streamsStatus() {
    try {
      const r = await go2rtcRequest('/api/streams');
      const data = JSON.parse(r.body.toString() || '{}');
      const out = {};
      Object.entries(data).forEach(([k, v]) => {
        out[k] = { producers: (v.producers || []).length, online: (v.producers || []).some((p) => p.state === 'connected' || (p.receivers && p.receivers.length)), consumers: (v.consumers || []).length };
      });
      return out;
    } catch { return null; }
  }

  // ───────────── Telegram (alerta silenciosa al dueño) ─────────────
  async function notify(text, photo, replyMarkup) {
    const t = cfg.telegram;
    if (!t.token || !t.chatId) return { sent: false, reason: 'Telegram no configurado' };
    try {
      let r;
      if (photo) {
        const fd = new FormData();
        fd.append('chat_id', t.chatId);
        fd.append('caption', text.slice(0, 1000));
        fd.append('photo', new Blob([photo], { type: 'image/jpeg' }), 'evidencia.jpg');
        if (replyMarkup) fd.append('reply_markup', JSON.stringify(replyMarkup));
        r = await fetch(`${t.api}/bot${t.token}/sendPhoto`, { method: 'POST', body: fd });
      } else {
        r = await fetch(`${t.api}/bot${t.token}/sendMessage`, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ chat_id: t.chatId, text, ...(replyMarkup ? { reply_markup: replyMarkup } : {}) }) });
      }
      return { sent: r.ok, status: r.status };
    } catch (e) {
      return { sent: false, reason: e.message };
    }
  }
  // ───────────── Avisos a TODOS los canales del dueño (Telegram + WhatsApp + push) ─────────────
  // kind: ring | sos | duress | alarm | motion | info | test
  const IMPORTANT = new Set(['ring', 'sos', 'duress', 'alarm', 'test']);
  const RETRY = new Set(['ring', 'sos', 'duress', 'alarm']); // si se corta internet se reintentan 15 min
  const wants = (pref, kind) => pref === 'todo' || (pref === 'importantes' && IMPORTANT.has(kind)) || (pref === 'timbre' && (kind === 'ring' || kind === 'test'));
  const retryQ = [];
  function queueRetry(label, fn) { if (retryQ.length >= 30) retryQ.shift(); retryQ.push({ ts: Date.now(), label, fn }); }
  async function flushRetry() {
    const now = Date.now(); const keep = [];
    for (const j of retryQ.splice(0)) {
      if (now - j.ts > 15 * 60000) { log('[avisos] sin conexión 15 min: se descarta', j.label); continue; }
      let ok = false; try { ok = await j.fn(); } catch { /* sigue sin conexión */ }
      if (ok) log('[avisos] enviado con demora:', j.label); else keep.push(j);
    }
    retryQ.push(...keep);
    return retryQ.length;
  }
  const late = (t, ts) => `${t}\n(enviado con demora · ocurrió a las ${new Date(ts).toLocaleTimeString('es-AR', { hour: '2-digit', minute: '2-digit' })})`;
  async function alertAll(text, photo, { kind = 'info', kb = null, ringId = null } = {}) {
    const ts = Date.now();
    const out = { telegram: await notify(text, photo, kb) };
    if (RETRY.has(kind) && out.telegram.reason && out.telegram.reason !== 'Telegram no configurado') queueRetry('telegram', async () => (await notify(late(text, ts), photo)).sent);
    const wa = parseRecipients(cfg.whatsapp.to);
    if (wa.length && wants(cfg.whatsapp.events, kind)) {
      let t = text.replace(/\nRespondé con los botones:?/, '');
      if (kind === 'ring') t += '\nRespondé desde el panel, Telegram o la notificación push.';
      out.whatsapp = await sendWhatsApp(cfg.whatsapp.api, wa, t);
      if (RETRY.has(kind)) {
        out.whatsapp.forEach((r, i) => { if (r.error) queueRetry('whatsapp ' + r.phone, async () => (await sendWhatsApp(cfg.whatsapp.api, [wa[i]], late(t, ts)))[0].ok); });
      }
    }
    if (cfg.push.enabled && cfg.push.topic && wants(cfg.push.events, kind)) {
      const [title, ...rest] = text.split('\n');
      const actions = ringId ? [{ label: 'Ya voy', body: { type: 'reply', id: ringId, code: 'voy' } }, { label: 'Un momento', body: { type: 'reply', id: ringId, code: 'momento' } }, { label: 'Dejar en puerta', body: { type: 'reply', id: ringId, code: 'deje' } }] : [];
      const msg = {
        title: title.slice(0, 120), message: rest.join('\n').replace(/\nRespondé con los botones:?/, '').trim() || cfg.businessName,
        priority: kind === 'duress' || kind === 'sos' ? 5 : kind === 'info' || kind === 'motion' ? 3 : 4,
        tags: [{ ring: 'bell', sos: 'rotating_light', duress: 'rotating_light', alarm: 'warning', motion: 'eyes', test: 'white_check_mark' }[kind] || 'shield'],
        photo, actions, controlTopic: cfg.push.topic + '-c',
      };
      out.push = await sendPush(cfg.doorbell.ntfy, cfg.push.topic, msg);
      if (RETRY.has(kind) && out.push.error) queueRetry('push', async () => (await sendPush(cfg.doorbell.ntfy, cfg.push.topic, { ...msg, message: late(msg.message, ts), actions: [] })).ok);
    }
    return out;
  }

  // ───────────── Horario: aviso de apertura/cierre y armado automático ─────────────
  let hoursOpen = access.isOpen();
  function tickHours(d = new Date()) {
    const open = access.isOpen(d);
    if (open === hoursOpen) return null;
    hoursOpen = open;
    addEvent({ type: open ? 'HOURS_OPEN' : 'HOURS_CLOSED', message: open ? 'Comienza el horario de atención' : 'Termina el horario de atención' });
    broadcast('access', access.info());
    if (access.hours.autoArm && state.armed === open) {
      state.armed = !open; saveState();
      addEvent({ type: state.armed ? 'SYSTEM_ARMED' : 'SYSTEM_DISARMED', level: 'HIGH', message: `${state.armed ? 'Armado' : 'Desarmado'} automático por horario` });
      broadcast('arm', { armed: state.armed });
      alertAll(state.armed ? `🔒 ${cfg.businessName}: terminó el horario, sistema ARMADO automáticamente` : `🔓 ${cfg.businessName}: comenzó el horario, sistema desarmado automáticamente`, null, { kind: 'info' });
    }
    return open;
  }
  // Botones de la notificación push → llegan por el tema de control
  let pushCtl = null;
  function startPush() {
    if (pushCtl) { pushCtl.stop(); pushCtl = null; }
    if (!cfg.push.enabled) return;
    if (!cfg.push.topic) {
      cfg.push.topic = 'svb-own-' + crypto.randomBytes(12).toString('hex');
      try { writeEnv({ PUSH_TOPIC: cfg.push.topic }); } catch { /* sin permisos */ }
    }
    pushCtl = new NtfyListener({ base: cfg.doorbell.ntfy, topic: cfg.push.topic + '-c', log: (m) => log('[push]', m) });
    pushCtl.on('data', (p) => {
      if (p.type === 'reply' && p.code !== 'pase') replyRing(String(p.id || ''), String(p.code || ''), 'notificación push').catch(() => {});
    });
    pushCtl.start();
  }


  // ───────────── Cerradura (ESP32) ─────────────
  async function triggerRelay(ms) {
    const dur = Math.max(100, Math.min(10000, parseInt(ms, 10) || cfg.relayMs));
    if (!cfg.esp32Url) return { ok: true, simulated: true, ms: dur };
    try {
      const ctl = new AbortController();
      const to = setTimeout(() => ctl.abort(), 4000);
      const r = await fetch(`${cfg.esp32Url}/open?ms=${dur}`, { method: 'POST', headers: { 'X-Token': cfg.esp32Token }, signal: ctl.signal });
      clearTimeout(to);
      return { ok: r.ok, simulated: false, ms: dur, status: r.status };
    } catch (e) {
      return { ok: false, simulated: false, ms: dur, error: e.name === 'AbortError' ? 'ESP32 no responde' : e.message };
    }
  }

  // ═════════════ Sistemas VB Seguridad Integral · Plataforma multi-sector ═════════════
  const camByName = (n) => { const i = cfg.cam.names.findIndex((x) => x && n && x.toLowerCase() === String(n).toLowerCase()); return i >= 0 ? i + 1 : null; };
  const alertCool = new Map();
  /** Detección normalizada (Dahua, Frigate, API) → reglas → auditoría, panel, avisos, MQTT, webhooks. */
  async function handleDetection(det, photo = null) {
    const r = engine.evaluate(det);
    broadcast('analytics', { id: r.det.id, ts: r.det.ts, kind: r.det.kind, camera: r.det.camera, confidence: r.det.confidence, plate: r.det.plate || null, filtered: r.filtered || null, type: r.type || null, message: r.message || null });
    if (r.filtered && !r.type) return r;
    if (r.plate) return { ...r, plate: await onPlate(r.det, photo) };
    if (r.occupancy) { setOccupancy({ delta: r.det.delta || 0, set: r.det.delta ? null : r.det.count }, r.det.source); return r; }
    if (r.dwell) { platform.addDwell(r.det.seconds, r.det.zone || r.det.camera); return r; }
    addEvent({ type: r.type, level: r.level, message: r.message, camera: r.det.camera || undefined, source: 'ia:' + r.det.source });
    if (!r.notify) return r;
    const key = `${r.type}:${r.det.camera}`;
    if (r.level !== 'CRITICAL' && Date.now() - (alertCool.get(key) || 0) < cfg.dvrCooldown * 1000) return { ...r, cooled: true };
    alertCool.set(key, Date.now());
    const ch = r.det.channel || camByName(r.det.camera);
    if (!photo && ch) { try { photo = await snapshot(ch, true); } catch { /* sin imagen */ } }
    const emoji = { CRITICAL: '🔥', HIGH: '🚨', WARN: '⚠️' }[r.level] || 'ℹ️';
    await alertAll(`${emoji} ${cfg.businessName}: ${r.message}`, photo, { kind: r.alertKind || 'alarm' });
    if (r.level === 'CRITICAL' || (r.type === 'INTRUSION' && cfg.sector !== 'comercio')) communityAlert(r.type === 'FIRE_ALERT' ? 'fuego' : 'intrusion', r.message);
    return r;
  }

  /* ── Patentes: listas permitidas/bloqueadas, apertura automática ── */
  async function onPlate(det, photo) {
    const m = platform.matchPlate(det.plate);
    const where = det.camera || 'acceso vehicular';
    const extra = [det.attrs && det.attrs.vehicle, det.attrs && det.attrs.color, det.attrs && det.attrs.brand].filter(Boolean).join(' ');
    const ch = det.channel || camByName(det.camera);
    const pic = async () => photo || (ch ? await snapshot(ch, true).catch(() => null) : null);
    if (m.entry && m.entry.list === 'deny') {
      addEvent({ type: 'PLATE_DENY', level: 'CRITICAL', message: `Patente BLOQUEADA ${m.plate}${m.match === 'probable' ? ` (lectura parecida a ${m.entry.plate})` : ''} en ${where}${m.entry.name ? ' · ' + m.entry.name : ''}${extra ? ' · ' + extra : ''}`, camera: where });
      await alertAll(`🚫 ${cfg.businessName}: patente bloqueada ${m.plate} en ${where}${m.entry.note ? `\n📝 ${m.entry.note}` : ''}`, await pic(), { kind: 'alarm' });
      return { result: 'deny', ...m };
    }
    // Puntos de acceso vehiculares: abonados, residentes, tickets de estacionamiento
    const ar = ch ? await accSvc.onPlate(det, ch) : null;
    if (ar && !['manual', 'has-ticket', 'no-ticket', 'low-confidence'].includes(ar.result)) return { ...m, ...ar, access: true };
    if (m.match === 'exact' && m.entry.list === 'allow') {
      const inHours = access.isOpen() || m.entry.always;
      let opened = false;
      if (cfg.analytics.plateAutoOpen && inHours) { const rl = await triggerRelay(); opened = rl.ok; }
      addEvent({ type: opened ? 'DOOR_OPEN' : 'PLATE_ALLOW', level: 'INFO', message: `${opened ? 'Portón abierto' : 'Patente autorizada'} · ${m.plate}${m.entry.name ? ' — ' + m.entry.name : ''} (${where})${!inHours ? ' · fuera de horario, no se abrió' : ''}`, camera: where, source: 'patente', who: m.entry.name || m.plate });
      return { result: opened ? 'open' : 'allow', ...m };
    }
    addEvent({ type: 'PLATE_SEEN', message: `Patente ${m.plate} (${m.format}) en ${where}${m.match === 'probable' ? ` · parecida a la autorizada ${m.entry.plate}, no se abre` : ''}${extra ? ' · ' + extra : ''}`, camera: where });
    if (state.armed) await alertAll(`🚗 ${cfg.businessName}: vehículo ${m.plate} en ${where} con el sistema ARMADO`, await pic(), { kind: 'motion' });
    return { result: 'unknown', ...m };
  }

  /* ── Aforo ── */
  let occFull = false;
  function setOccupancy({ delta = 0, set = null }, by = 'panel') {
    const o = platform.updateOccupancy({ delta, set });
    const max = cfg.occupancyMax;
    broadcast('occupancy', { count: o.count, max, inToday: o.inToday, outToday: o.outToday, peak: o.peak });
    if (mq && mq.connected) mq.publish(`${cfg.mqtt.prefix}/occupancy`, String(o.count), { retain: true });
    if (max && o.count >= max && !occFull) {
      occFull = true;
      addEvent({ type: 'OCCUPANCY_FULL', level: 'HIGH', message: `Aforo completo: ${o.count}/${max} personas (${by})` });
      alertAll(`👥 ${cfg.businessName}: aforo completo (${o.count}/${max}). No dejar ingresar más personas.`, null, { kind: 'alarm' });
    } else if (max && o.count < max * 0.9) occFull = false;
    return { ...o, max };
  }

  /* ── Escenas (hogar y cualquier sector) ── */
  const SCENES = {
    llegada: { label: 'Llegué a casa', armed: false, night: false },
    salida: { label: 'Salgo / cierro', armed: true, night: false },
    noche: { label: 'Modo noche', armed: true, night: true },
    dia: { label: 'Modo día', armed: false, night: false },
    panico: { label: 'Pánico silencioso', panic: true },
  };
  async function runScene(name, by = 'panel') {
    const sc = SCENES[name];
    if (!sc) return { ok: false, error: `Escena inexistente. Opciones: ${Object.keys(SCENES).join(', ')}` };
    if (sc.panic) {
      // Igual que la coacción: no cambia nada visible, avisa a todos con foto y a la red vecinal
      addEvent({ type: 'CRITICAL_PANIC_EVENT', level: 'CRITICAL', message: `Pánico silencioso (${by})` });
      (async () => {
        let photo = null; try { photo = await snapshot(cfg.doorbell.camera, true); } catch { /* sin cámara */ }
        await alertAll(`🚨 PÁNICO en ${cfg.businessName}\nAlguien activó el botón de pánico silencioso (${by}) a las ${new Date().toLocaleTimeString('es-AR')}. Llamá al 911.`, photo, { kind: 'duress' });
        communityAlert('panico', `${cfg.community.name || cfg.businessName}: pedido de ayuda (pánico)`);
      })();
      return { ok: true, scene: name };
    }
    const changed = state.armed !== sc.armed;
    state.armed = sc.armed; state.night = sc.night; saveState();
    addEvent({ type: 'SCENE', level: changed ? 'HIGH' : 'INFO', message: `Escena «${sc.label}» (${by}): sistema ${state.armed ? 'ARMADO' : 'desarmado'}${state.night ? ', modo noche' : ''}` });
    broadcast('arm', { armed: state.armed });
    broadcast('scene', { name, label: sc.label, armed: state.armed, night: state.night, by });
    if (changed) alertAll(`${state.armed ? '🔒' : '🔓'} ${cfg.businessName}: ${sc.label} — sistema ${state.armed ? 'ARMADO' : 'desarmado'} (${by})`, null, { kind: 'info' });
    return { ok: true, scene: name, armed: state.armed, night: state.night };
  }

  /* ── Red de alerta vecinal (tema ntfy compartido entre vecinos/comercios) ── */
  const NODE_ID = crypto.createHash('sha256').update(dataDir + cfg.businessName).digest('hex').slice(0, 12);
  let community = null; const communityLog = [];
  function startCommunity() {
    if (community) { community.stop(); community = null; }
    if (!cfg.community.topic) return;
    community = new NtfyListener({ base: cfg.doorbell.ntfy, topic: cfg.community.topic, log: (m) => log('[vecinal]', m) });
    community.on('data', (p) => {
      if (!p || p.type !== 'community' || p.node === NODE_ID) return;
      const a = { ts: new Date().toISOString(), from: String(p.from || 'Vecino').slice(0, 60), kind: String(p.kind || 'alerta').slice(0, 20), text: String(p.text || '').slice(0, 200) };
      communityLog.unshift(a); if (communityLog.length > 50) communityLog.length = 50;
      addEvent({ type: 'COMMUNITY_ALERT', level: 'WARN', message: `Alerta vecinal de ${a.from}: ${a.text || a.kind}` });
      broadcast('community', a);
      alertAll(`🏘 Alerta vecinal — ${a.from}\n${a.text || a.kind}`, null, { kind: 'alarm' });
    });
    community.start();
  }
  function communityAlert(kind, text) {
    if (!cfg.community.topic) return;
    publish(cfg.doorbell.ntfy, cfg.community.topic, { type: 'community', node: NODE_ID, from: cfg.community.name || cfg.businessName, kind, text: String(text).slice(0, 200), ts: Date.now() }).catch(() => {});
  }

  /* ── MQTT: Home Assistant (→ Alexa / Google / Siri), Node-RED, Frigate, SCADA ── */
  const slug = () => cfg.businessName.toLowerCase().normalize('NFD').replace(/[̀-ͯ]/g, '').replace(/[^a-z0-9]+/g, '_').replace(/^_|_$/g, '') || 'svb';
  function mqttState() {
    if (!mq || !mq.connected) return;
    const p = cfg.mqtt.prefix;
    mq.publish(`${p}/armed`, state.armed ? 'ON' : 'OFF', { retain: true });
    mq.publish(`${p}/night`, state.night ? 'ON' : 'OFF', { retain: true });
    mq.publish(`${p}/hours`, access.isOpen() ? 'ON' : 'OFF', { retain: true });
    mq.publish(`${p}/occupancy`, String(platform.occupancy.count), { retain: true });
    mq.publish(`${p}/sector`, cfg.sector, { retain: true });
  }
  function mqttEvent(e) {
    if (!mq || !mq.connected) return;
    mq.publish(`${cfg.mqtt.prefix}/event`, e);
    mq.publish(`${cfg.mqtt.prefix}/last_event`, { type: e.type, level: e.level, message: e.message, ts: e.ts }, { retain: true });
  }
  function haDiscovery() {
    const p = cfg.mqtt.prefix; const id = `svb_${slug()}`;
    const device = { identifiers: [id], name: `${PRODUCT} · ${cfg.businessName}`, manufacturer: 'Vincular Business', model: PRODUCT, sw_version: VERSION, configuration_url: 'https://wa.me/5493874484132' };
    const avail = { availability_topic: `${p}/status`, payload_available: 'online', payload_not_available: 'offline' };
    const ent = [
      ['switch', 'armado', { name: 'Sistema armado', state_topic: `${p}/armed`, command_topic: `${p}/cmd/arm`, payload_on: 'ON', payload_off: 'OFF', icon: 'mdi:shield-lock' }],
      ['binary_sensor', 'noche', { name: 'Modo noche', state_topic: `${p}/night`, payload_on: 'ON', payload_off: 'OFF', icon: 'mdi:weather-night' }],
      ['binary_sensor', 'horario', { name: 'Horario de atención', state_topic: `${p}/hours`, payload_on: 'ON', payload_off: 'OFF', icon: 'mdi:store-clock' }],
      ['sensor', 'aforo', { name: 'Personas dentro', state_topic: `${p}/occupancy`, unit_of_measurement: 'personas', state_class: 'measurement', icon: 'mdi:account-group' }],
      ['sensor', 'ultimo_evento', { name: 'Último evento', state_topic: `${p}/last_event`, value_template: '{{ value_json.message[:250] }}', json_attributes_topic: `${p}/last_event`, icon: 'mdi:cctv' }],
      ['button', 'llegada', { name: 'Llegué a casa', command_topic: `${p}/cmd/scene`, payload_press: 'llegada', icon: 'mdi:home-import-outline' }],
      ['button', 'noche_btn', { name: 'Activar modo noche', command_topic: `${p}/cmd/scene`, payload_press: 'noche', icon: 'mdi:weather-night' }],
      ['button', 'salida', { name: 'Salgo (armar)', command_topic: `${p}/cmd/scene`, payload_press: 'salida', icon: 'mdi:home-export-outline' }],
    ];
    ent.forEach(([comp, obj, conf]) => mq.publish(`homeassistant/${comp}/${id}/${obj}/config`, { ...conf, unique_id: `${id}_${obj}`, object_id: `${id}_${obj}`, device, ...avail }, { retain: true }));
  }
  function startMqtt() {
    if (mq) { mq.stop(); mq = null; }
    if (!cfg.mqtt.url) return;
    const p = cfg.mqtt.prefix;
    try {
      mq = new MqttClient({ url: cfg.mqtt.url, user: cfg.mqtt.user, pass: cfg.mqtt.pass, clientId: `svb-${NODE_ID}`, will: { topic: `${p}/status`, payload: 'offline', retain: true }, log: (m) => log('[mqtt]', m) });
    } catch (e) { log('[mqtt] URL inválida:', e.message); return; }
    mq.on('connect', () => {
      log('[mqtt] conectado a', cfg.mqtt.url.replace(/\/\/[^@]*@/, '//***@'));
      mq.publish(`${p}/status`, 'online', { retain: true });
      if (cfg.mqtt.haDiscovery) haDiscovery();
      mqttState();
    });
    mq.on('message', (topic, payload) => onMqtt(topic, payload).catch((e) => log('[mqtt]', e.message)));
    mq.subscribe(`${p}/cmd/#`);
    if (cfg.mqtt.frigateTopic) mq.subscribe(cfg.mqtt.frigateTopic);
    mq.start();
  }
  const frigateSeen = new Set();
  async function onMqtt(topic, payload) {
    const p = cfg.mqtt.prefix;
    if (cfg.mqtt.frigateTopic && topicMatch(cfg.mqtt.frigateTopic, topic)) {
      const det = fromFrigate(payload, frigateSeen);
      if (det) await handleDetection(det);
      return;
    }
    const cmd = topic.slice(p.length + 5); // "<p>/cmd/xxx"
    if (!topic.startsWith(`${p}/cmd/`)) return;
    if (cmd === 'arm') {
      const on = /^(on|1|true|armar|arm)$/i.test(payload.trim());
      state.armed = on; saveState();
      addEvent({ type: on ? 'SYSTEM_ARMED' : 'SYSTEM_DISARMED', level: 'HIGH', message: `${on ? 'Armado' : 'Desarmado'} por MQTT / Home Assistant` });
      broadcast('arm', { armed: state.armed });
    } else if (cmd === 'scene') await runScene(payload.trim().toLowerCase(), 'Home Assistant');
    else if (cmd === 'occupancy') { const n = parseInt(payload, 10); if (/^[+-]/.test(payload.trim())) setOccupancy({ delta: n }, 'mqtt'); else if (Number.isFinite(n)) setOccupancy({ set: n }, 'mqtt'); }
    else if (cmd === 'open') {
      if (!cfg.mqtt.allowOpen) { addEvent({ type: 'ACCESS_DENIED', level: 'WARN', message: 'Apertura por MQTT rechazada (desactivada en Integraciones)' }); return; }
      if (lockStatus('mqtt')) return;
      let pin = ''; try { pin = String(JSON.parse(payload).pin || ''); } catch { pin = payload.trim(); }
      if (!(pin && (safeEq(pin, cfg.doorPin) || safeEq(pin, cfg.adminPin)))) { registerFailure('mqtt'); addEvent({ type: 'ACCESS_DENIED', level: 'WARN', message: 'PIN incorrecto por MQTT', source: 'mqtt' }); return; }
      const rl = await triggerRelay();
      addEvent({ type: 'DOOR_OPEN', level: 'HIGH', message: `Puerta abierta por MQTT / Home Assistant (${rl.simulated ? 'simulado' : rl.ok ? 'OK' : 'falló'})`, source: 'mqtt' });
    }
  }

  /* ── Vigilante de video (watchdog): cortes por cámara y go2rtc colgado ── */
  const wd = { misses: new Map(), apiFail: 0, restarts: 0, lastCheck: null };
  async function watchdogTick() {
    if (!cfg.watchdog || cfg.go2rtc.disabled || !state.camHost || !state.go2rtc.running) return null;
    wd.lastCheck = new Date().toISOString();
    const st = await streamsStatus();
    if (!st) {
      if (++wd.apiFail >= 3) {
        wd.apiFail = 0; wd.restarts++;
        log('[vigilante] go2rtc no responde: reiniciando');
        addEvent({ type: 'VIDEO_SERVER_RESTART', level: 'WARN', message: 'Vigilante de video: el servidor de video no respondía y se reinició solo' });
        restartGo2rtc();
      }
      return null;
    }
    wd.apiFail = 0;
    for (const { ch, name, sd, hd } of streamNames()) {
      const a = st[sd] || {}; const b = st[hd] || {};
      const watched = (a.consumers || 0) + (b.consumers || 0) > 0;
      const online = !!(a.online || b.online);
      const prev = state.streams[ch] || { online: true };
      if (!watched) { wd.misses.set(ch, 0); continue; } // sin nadie mirando, go2rtc no conecta: es normal
      if (online) {
        wd.misses.set(ch, 0);
        if (prev.online === false) { addEvent({ type: 'STREAM_RECOVERED', message: `Video recuperado · ${name}`, camera: name }); broadcast('stream', { ch, online: true }); }
        state.streams[ch] = { online: true, since: prev.online ? prev.since || wd.lastCheck : wd.lastCheck };
      } else {
        const n = (wd.misses.get(ch) || 0) + 1; wd.misses.set(ch, n);
        if (n === 3) {
          state.streams[ch] = { online: false, since: wd.lastCheck };
          addEvent({ type: 'STREAM_DOWN', level: 'WARN', message: `Sin video desde ${name} (se reintenta solo)`, camera: name });
          broadcast('stream', { ch, online: false });
        }
      }
    }
    return state.streams;
  }

  /* ── .env: cifrado de secretos al activar/desactivar SECRETS_ENCRYPT ── */
  function migrateEnvSecrets(encrypt) {
    if (!fs.existsSync(envFile)) return 0;
    const v = getVault(); let n = 0;
    const text = fs.readFileSync(envFile, 'utf8').replace(/^([A-Z0-9_]+)=(.*)$/gm, (line, k, val) => {
      if (!isSecretKey(k) || !val) return line;
      try {
        const out = encrypt ? v.encrypt(Vault.isEncrypted(val) ? v.decrypt(val) : val) : v.decrypt(val);
        if (out !== val) n++;
        return `${k}=${out}`;
      } catch { return line; }
    });
    if (n) fs.writeFileSync(envFile, text, { mode: 0o600 });
    const wasEnc = (() => { try { return fs.readFileSync(accessFile, 'utf8').startsWith('enc:v1:'); } catch { return null; } })();
    access.vault = v; access.encrypt = encrypt;
    devices.setVault(encrypt ? v : null);
    if (wasEnc !== null && wasEnc !== encrypt) access.save();
    return n;
  }

  /* ── Autenticación de la API v1: PIN admin (panel) o token Bearer con permiso ── */
  function bearer(req, query) {
    const h = String(req.headers.authorization || '');
    if (h.startsWith('Bearer ')) return h.slice(7).trim();
    // ?token= solo se acepta en /api/v1/telemetry (Traccar/OsmAnd no pueden enviar encabezados)
    return query && query.get('token') && /^\/api\/v1\/telemetry\b/.test(String(req.url || '')) ? String(query.get('token')) : '';
  }
  function authV1(req, scope, query) {
    if (isAdmin(req)) return { by: 'administración', admin: true };
    const t = platform.verifyToken(bearer(req, query), scope);
    return t ? { by: `token ${t.name}`, token: t } : null;
  }

  // ───────────── Seguridad ─────────────
  const safeEq = (a, b) => {
    const A = Buffer.from(String(a)); const B = Buffer.from(String(b));
    return A.length === B.length && crypto.timingSafeEqual(A, B);
  };
  function clientIp(req) { return (req.socket.remoteAddress || '').replace('::ffff:', ''); }
  function lockStatus(ip) {
    if (globalLocked()) return Math.ceil((globalUntil - Date.now()) / 1000);
    const f = state.failures.get(ip);
    if (f && f.until > Date.now()) return Math.ceil((f.until - Date.now()) / 1000);
    return 0;
  }
  // Bloqueo global: muchos intentos fallidos desde distintas IPs (ataque distribuido en la red local)
  const globalFails = []; let globalUntil = 0; let globalAlerted = 0;
  function globalLocked() { return globalUntil > Date.now(); }
  function registerFailure(ip) {
    const now = Date.now();
    globalFails.push(now); while (globalFails.length && now - globalFails[0] > 600000) globalFails.shift();
    if (globalFails.length >= 30 && !globalLocked()) {
      globalUntil = now + 300000;
      addEvent({ type: 'GLOBAL_LOCKOUT', level: 'CRITICAL', message: `${globalFails.length} intentos fallidos en 10 minutos desde la red: accesos por PIN bloqueados 5 minutos` });
      if (now - globalAlerted > 600000) { globalAlerted = now; alertAll(`🚨 ${cfg.businessName}: posible ataque — ${globalFails.length} intentos de PIN fallidos en 10 minutos. Accesos por PIN bloqueados 5 minutos.`, null, { kind: 'alarm' }); }
    }
    const f = state.failures.get(ip) || { count: 0, until: 0 };
    f.count++;
    if (f.count >= 5) { f.until = Date.now() + 60000; f.count = 0; }
    state.failures.set(ip, f);
    return f.until > Date.now();
  }
  function checkPanelAuth(req) {
    if (!cfg.panelUser || !cfg.panelPass) return true;
    const h = req.headers.authorization || '';
    if (!h.startsWith('Basic ')) return false;
    const ip = clientIp(req);
    if (lockStatus(ip)) return false;
    const [u, ...rest] = Buffer.from(h.slice(6), 'base64').toString().split(':');
    const ok = safeEq(u, cfg.panelUser) && safeEq(rest.join(':'), cfg.panelPass);
    if (!ok) { registerFailure(ip); addEvent({ type: 'PANEL_AUTH_FAIL', level: 'WARN', message: 'Usuario o contraseña del panel incorrectos', ip }); }
    return ok;
  }
  // PIN de administración: cada intento fallido cuenta para el bloqueo (antes solo lo hacía /api/admin/check)
  const adminCache = new WeakMap();
  function isAdmin(req) {
    if (adminCache.has(req)) return adminCache.get(req);
    const pin = String(req.headers['x-admin-pin'] || '');
    let ok = false;
    if (pin) {
      const ip = clientIp(req);
      if (!lockStatus(ip)) {
        ok = safeEq(pin, cfg.adminPin);
        if (!ok) { registerFailure(ip); addEvent({ type: 'ADMIN_DENIED', level: 'WARN', message: 'PIN de administración incorrecto', ip }); }
      }
    }
    adminCache.set(req, ok);
    return ok;
  }
  // Límite de pedidos por IP para rutas sin PIN que generan avisos o escriben en la auditoría
  const rate = new Map();
  function rateLimited(ip, key, max = 20, windowMs = 60000) {
    const k = `${key}:${ip}`; const now = Date.now();
    const arr = (rate.get(k) || []).filter((t) => now - t < windowMs);
    arr.push(now); rate.set(k, arr);
    if (rate.size > 5000) rate.clear();
    return arr.length > max;
  }
  // Anti DNS-rebinding: solo se atiende si el Host es una IP, localhost, un nombre local o uno permitido
  const allowedHosts = (process.env.ALLOWED_HOSTS || '').split(',').map((x) => x.trim().toLowerCase()).filter(Boolean);
  function hostAllowed(req) {
    const h = String(req.headers.host || '').toLowerCase().replace(/:\d+$/, '').replace(/^\[|\]$/g, '');
    if (!h) return true;
    if (h === 'localhost' || /^\d{1,3}(\.\d{1,3}){3}$/.test(h) || h.includes(':')) return true; // IPv4 / IPv6
    if (/^[a-z0-9-]+$/.test(h) || /\.(local|lan|home|internal|ts\.net)$/.test(h)) return true; // nombre de la PC, mDNS, Tailscale
    return allowedHosts.some((a) => h === a || h.endsWith('.' + a));
  }
  // Anti CSRF: un sitio web abierto en el mismo equipo no puede mandar órdenes al servidor
  function originAllowed(req) {
    const o = req.headers.origin;
    if (!o || o === 'null') return !o; // sin Origin = app, curl o integración; "null" = sandbox / archivo
    try { return new URL(o).host.toLowerCase() === String(req.headers.host || '').toLowerCase(); } catch { return false; }
  }
  const SEC_HEADERS = { 'X-Frame-Options': 'DENY', 'Content-Security-Policy': "frame-ancestors 'none'; object-src 'none'; base-uri 'self'", 'Referrer-Policy': 'no-referrer', 'X-Content-Type-Options': 'nosniff', 'Cross-Origin-Opener-Policy': 'same-origin' };

  // ───────────── HTTP ─────────────
  function send(res, status, body, headers = {}) {
    const isBuf = Buffer.isBuffer(body);
    const payload = isBuf ? body : typeof body === 'string' ? body : JSON.stringify(body);
    res.writeHead(status, { 'Content-Type': isBuf ? 'application/octet-stream' : typeof body === 'string' ? 'text/plain; charset=utf-8' : 'application/json; charset=utf-8', 'Cache-Control': 'no-store', 'X-Content-Type-Options': 'nosniff', ...headers });
    res.end(payload);
  }
  function readBody(req, max = 8 * 1024 * 1024) {
    return new Promise((resolve, reject) => {
      let size = 0; const chunks = [];
      req.on('data', (c) => { size += c.length; if (size > max) { reject(new Error('Body demasiado grande')); req.destroy(); } else chunks.push(c); });
      req.on('end', () => { const s = Buffer.concat(chunks).toString(); if (!s) return resolve({}); try { resolve(JSON.parse(s)); } catch { reject(new Error('JSON inválido')); } });
      req.on('error', reject);
    });
  }
  function serveStatic(req, res, pathname) {
    if (pathname === '/') pathname = '/index.html';
    const ok = PUBLIC_FILES.has(pathname) || PUBLIC_DIRS.some((d) => pathname.startsWith(d));
    if (!ok || pathname.includes('..')) return send(res, 404, 'No encontrado');
    const file = path.join(ROOT, decodeURIComponent(pathname));
    if (!file.startsWith(ROOT) || !fs.existsSync(file) || fs.statSync(file).isDirectory()) return send(res, 404, 'No encontrado');
    res.writeHead(200, { 'Content-Type': MIME[path.extname(file).toLowerCase()] || 'application/octet-stream', 'Cache-Control': pathname === '/sw.js' ? 'no-cache' : 'public, max-age=60' });
    fs.createReadStream(file).pipe(res);
  }
  function proxyGo2rtc(req, res, subpath, search) {
    if (!GO2RTC_ALLOWED.some((re) => re.test(subpath))) return send(res, 403, 'Bloqueado');
    const [h, p] = cfg.go2rtc.api.split(':');
    const headers = { ...req.headers, host: cfg.go2rtc.api };
    delete headers.authorization;
    const preq = http.request({ host: h, port: +p, path: subpath + search, method: req.method, headers }, (pres) => {
      res.writeHead(pres.statusCode, pres.headers);
      pres.pipe(res);
    });
    preq.on('error', () => send(res, 502, { error: 'go2rtc no disponible' }));
    req.pipe(preq);
  }

  // ═════════════ API REST v1 (integraciones: ERP, POS, Home Assistant, motores de IA, GPS) ═════════════
  // [método, ruta, permiso, descripción] — también genera /api/v1/openapi.json
  const V1_ROUTES = [
    ['GET', '/api/v1', 'público', 'Producto, versión y datos del desarrollador'],
    ['GET', '/api/v1/openapi.json', 'público', 'Esta especificación (OpenAPI 3)'],
    ['GET', '/api/v1/health', 'público / read', 'Salud de cada componente (detalle con permiso read)'],
    ['GET', '/api/v1/sectors', 'público', 'Perfiles por sector y módulos'],
    ['GET', '/api/v1/status', 'read', 'Estado general: armado, horario, aforo, cámaras, integraciones, analítica'],
    ['GET', '/api/v1/events', 'read', 'Auditoría (?limit=&since=ISO&level=&type=)'],
    ['GET', '/api/v1/stream', 'read', 'Eventos en vivo por Server-Sent Events (event, analytics, arm, ring, occupancy, scene…)'],
    ['POST', '/api/v1/arm', 'control', 'Armar / desarmar {armed:true|false}'],
    ['GET', '/api/v1/scenes', 'read', 'Escenas disponibles'],
    ['POST', '/api/v1/scenes/{name}', 'control o PIN', 'Ejecutar escena: llegada, salida, noche, dia, panico'],
    ['POST', '/api/v1/door/open', 'control', 'Accionar la cerradura {ms?, reason?}'],
    ['GET', '/api/v1/occupancy', 'read', 'Aforo actual, máximo, entradas/salidas del día, permanencia'],
    ['POST', '/api/v1/occupancy', 'control / ingest', 'Actualizar aforo {delta:+1|-1} o {set:n}'],
    ['POST', '/api/v1/analytics/events', 'ingest', 'Detecciones de motores de IA externos (una o lista de hasta 50)'],
    ['GET', '/api/v1/analytics/recent', 'read', 'Últimas detecciones y estadísticas del filtro'],
    ['GET', '/api/v1/plates', 'read', 'Listas de patentes'],
    ['POST', '/api/v1/plates', 'admin', 'Agregar/actualizar patente {plate, list:allow|deny, name, note, always}'],
    ['DELETE', '/api/v1/plates?id=', 'admin', 'Quitar patente'],
    ['GET', '/api/v1/geofences', 'read', 'Geocercas y última posición de cada activo'],
    ['POST', '/api/v1/geofences', 'admin', 'Crear geocerca {name, lat, lng, radius, mode:inside|outside}'],
    ['DELETE', '/api/v1/geofences?id=', 'admin', 'Quitar geocerca'],
    ['POST', '/api/v1/telemetry', 'ingest', 'Posición GPS {id, name, lat, lng, speed} (también GET estilo OsmAnd/Traccar)'],
    ['GET', '/api/v1/community', 'read', 'Últimas alertas de la red vecinal'],
    ['POST', '/api/v1/community', 'admin', 'Enviar aviso a la red vecinal {text}'],
    ['GET', '/api/v1/tokens', 'admin', 'Tokens de API'],
    ['POST', '/api/v1/tokens', 'admin', 'Crear token {name, scopes:[read,control,ingest]} (se muestra una sola vez)'],
    ['DELETE', '/api/v1/tokens?id=', 'admin', 'Revocar token'],
    ['POST', '/api/v1/discovery', 'admin', 'Descubrir cámaras y grabadores (ONVIF, ARP, puertos) {scan?}'],
    ['GET', '/api/v1/devices', 'read', 'Equipos de video del inventario (sin claves)'],
    ['POST', '/api/v1/devices/probe', 'admin', 'Consultar un equipo por ONVIF sin agregarlo {host, port, user, pass}'],
    ['POST', '/api/v1/devices', 'admin', 'Agregar equipo: ONVIF {mode:"onvif", host, port, user, pass}, por marca {vendor, host, user, pass, count} o RTSP {url}'],
    ['PATCH', '/api/v1/devices/{id}', 'admin', 'Renombrar, cambiar clave, habilitar/deshabilitar canales'],
    ['DELETE', '/api/v1/devices/{id}', 'admin', 'Quitar equipo'],
    ['GET', '/api/v1/wizard', 'admin', 'Estado del asistente de instalación'],
    ['POST', '/api/v1/wizard', 'admin', 'Marcar el asistente como terminado {done:true}'],
    ['POST', '/api/v1/webhooks/test', 'admin', 'Enviar un evento de prueba a los webhooks'],
  ];
  function openapi() {
    const paths = {};
    V1_ROUTES.forEach(([m, p, scope, desc]) => {
      const key = p.replace(/\?.*$/, '');
      paths[key] = paths[key] || {};
      paths[key][m.toLowerCase()] = { summary: desc, 'x-permiso': scope, ...(/público/.test(scope) ? {} : { security: [{ bearer: [] }, { adminPin: [] }] }), responses: { 200: { description: 'OK' }, 401: { description: 'Falta token/PIN' } } };
    });
    return {
      openapi: '3.0.3',
      info: { title: `${PRODUCT} — API`, version: VERSION, description: 'API REST de integración. Autenticación: "Authorization: Bearer svb_…" (token con permisos read / control / ingest, creado en Administración → Integraciones y analítica) o encabezado X-Admin-Pin.', contact: { name: DEVELOPER.name, email: DEVELOPER.email, url: DEVELOPER.web } },
      components: { securitySchemes: { bearer: { type: 'http', scheme: 'bearer' }, adminPin: { type: 'apiKey', in: 'header', name: 'X-Admin-Pin' } } },
      paths,
    };
  }
  function v1Status() {
    return {
      product: PRODUCT, version: VERSION, business: cfg.businessName, sector: cfg.sector, sectorInfo: SECTORS[cfg.sector],
      armed: state.armed, night: state.night, hours: access.info(),
      occupancy: { ...platform.occupancy, max: cfg.occupancyMax },
      cameras: { configured: camerasConfigured(), devices: devices.devices.length, channels: streamNames().map((c) => ({ ch: c.ch, name: c.name, vendor: c.vendor, device: c.device, online: state.streams[c.ch] ? state.streams[c.ch].online : null })) },
      door: cfg.esp32Url ? 'esp32' : 'simulado',
      integrations: { mqtt: !!(mq && mq.connected), webhooks: webhooks.urls.length, community: !!(community && community.connected), telegram: !!(cfg.telegram.token && cfg.telegram.chatId), tokens: platform.tokens.length },
      analytics: engine.stats, encrypted: cfg.secretsEncrypt,
    };
  }
  function health() {
    return {
      servidor: { ok: true, version: VERSION, uptime: Math.round((Date.now() - state.startedAt) / 1000), node: process.version },
      video: { ok: cfg.go2rtc.disabled || state.go2rtc.running, running: state.go2rtc.running, restarts: state.go2rtc.restarts, error: state.go2rtc.lastError || null, vigilante: { on: cfg.watchdog, reinicios: wd.restarts, ultimoControl: wd.lastCheck, camaras: state.streams } },
      grabador: { ok: !!state.camHost, eventos: state.dvrConnected },
      cerradura: { ok: true, modo: cfg.esp32Url ? 'esp32' : 'simulado' },
      portero: { ok: !cfg.doorbell.enabled || !!(bell && bell.connected), activo: cfg.doorbell.enabled },
      mqtt: { ok: !cfg.mqtt.url || !!(mq && mq.connected), configurado: !!cfg.mqtt.url, conectado: !!(mq && mq.connected) },
      webhooks: { ok: webhooks.stats.failed === 0 || !!(webhooks.stats.last && webhooks.stats.last.ok), urls: webhooks.urls.length, ...webhooks.stats },
      vecinal: { ok: !cfg.community.topic || !!(community && community.connected), activa: !!cfg.community.topic },
      avisosPendientes: retryQ.length,
      cifrado: { activo: cfg.secretsEncrypt, clave: vault ? vault.source : null },
    };
  }

  async function apiV1(req, res, pathname, query) {
    const m = req.method; const ip = clientIp(req);
    const need = (scope) => { const a = authV1(req, scope, query); if (!a) send(res, 401, { error: `Falta token con permiso "${scope}" o PIN de administración`, scope }); return a; };
    const adminOnly = () => { if (isAdmin(req)) return true; send(res, 403, { error: 'PIN admin requerido' }); return false; };

    if ((pathname === '/api/v1' || pathname === '/api/v1/') && m === 'GET') return send(res, 200, { product: PRODUCT, version: VERSION, business: cfg.businessName, developer: DEVELOPER, docs: '/api/v1/openapi.json' });
    if (pathname === '/api/v1/openapi.json' && m === 'GET') return send(res, 200, openapi());
    if (pathname === '/api/v1/sectors' && m === 'GET') return send(res, 200, { current: cfg.sector, sectors: SECTORS });
    if (pathname === '/api/v1/health' && m === 'GET') {
      const basic = { ok: true, product: PRODUCT, version: VERSION, uptime: Math.round((Date.now() - state.startedAt) / 1000) };
      return send(res, 200, authV1(req, 'read', query) ? { ...basic, components: health() } : basic);
    }
    if (pathname === '/api/v1/status' && m === 'GET') { if (!need('read')) return; return send(res, 200, v1Status()); }
    if (pathname === '/api/v1/events' && m === 'GET') {
      if (!need('read')) return;
      const since = query.get('since') ? Date.parse(query.get('since')) : 0; const lv = query.get('level'); const ty = query.get('type');
      let list = readEvents(Math.min(5000, parseInt(query.get('limit'), 10) || 200));
      if (since) list = list.filter((e) => Date.parse(e.ts) > since);
      if (lv) list = list.filter((e) => e.level === lv.toUpperCase());
      if (ty) list = list.filter((e) => e.type === ty.toUpperCase());
      return send(res, 200, list.map(({ ip: _ip, ...e }) => e));
    }
    if (pathname === '/api/v1/stream' && m === 'GET') {
      const a = need('read'); if (!a) return;
      res.writeHead(200, { 'Content-Type': 'text/event-stream', 'Cache-Control': 'no-store', Connection: 'keep-alive', 'X-Accel-Buffering': 'no' });
      res.write(`event: hello\ndata: ${JSON.stringify({ product: PRODUCT, version: VERSION, armed: state.armed, night: state.night, by: a.by })}\n\n`);
      sseV1.add(res);
      const hb = setInterval(() => res.write(': ping\n\n'), 20000);
      req.on('close', () => { clearInterval(hb); sseV1.delete(res); });
      return;
    }
    if (pathname === '/api/v1/arm' && m === 'POST') {
      const a = need('control'); if (!a) return;
      const b = await readBody(req);
      state.armed = !!b.armed; saveState();
      addEvent({ type: state.armed ? 'SYSTEM_ARMED' : 'SYSTEM_DISARMED', level: 'HIGH', message: `${state.armed ? 'Armado' : 'Desarmado'} por API (${a.by})` });
      broadcast('arm', { armed: state.armed });
      return send(res, 200, { ok: true, armed: state.armed });
    }
    if (pathname === '/api/v1/scenes' && m === 'GET') { if (!need('read')) return; return send(res, 200, Object.entries(SCENES).map(([id, sc]) => ({ id, label: sc.label }))); }
    const sm = pathname.match(/^\/api\/v1\/scenes\/([a-z]+)$/);
    if (sm && m === 'POST') {
      let a = authV1(req, 'control', query);
      const b = await readBody(req);
      if (!a) {
        const lock = lockStatus(ip); if (lock) return send(res, 429, { ok: false, retryIn: lock });
        const pin = String(b.pin || '');
        const person = /^\d{4,8}$/.test(pin) ? access.findByPin(pin) : null;
        if (pin && (safeEq(pin, cfg.doorPin) || safeEq(pin, cfg.adminPin) || safeEq(pin, cfg.duressPin) || (person && person.on))) a = { by: person ? person.name : 'PIN', duress: safeEq(pin, cfg.duressPin) };
        else { registerFailure(ip); return send(res, 403, { ok: false, error: 'PIN o token requerido' }); }
        state.failures.delete(ip);
      }
      const r = await runScene(sm[1], b.by ? String(b.by).slice(0, 30) : a.by);
      // Coacción: la escena se ejecuta igual (nada distinto en pantalla) y se avisa en silencio
      if (a.duress && sm[1] !== 'panico') runScene('panico', 'PIN de coacción en una escena');
      return send(res, r.ok ? 200 : 400, sm[1] === 'panico' ? { ok: true, scene: 'panico' } : r);
    }
    if (pathname === '/api/v1/door/open' && m === 'POST') {
      const a = need('control'); if (!a) return;
      const b = await readBody(req);
      const rl = await triggerRelay(b.ms);
      addEvent({ type: 'DOOR_OPEN', level: 'HIGH', message: `Puerta abierta por API (${a.by})${b.reason ? ' · ' + String(b.reason).slice(0, 80) : ''}`, source: 'api', who: a.token ? a.token.name : 'admin' });
      return send(res, 200, { ok: rl.ok, relay: { simulated: rl.simulated, ms: rl.ms } });
    }
    if (pathname === '/api/v1/occupancy') {
      if (m === 'GET') { if (!need('read')) return; return send(res, 200, { ...platform.occupancy, max: cfg.occupancyMax, full: !!(cfg.occupancyMax && platform.occupancy.count >= cfg.occupancyMax), dwell: platform.dwellStats() }); }
      if (m === 'POST') {
        const a = authV1(req, 'control', query) || authV1(req, 'ingest', query);
        if (!a) return send(res, 401, { error: 'Falta token (control o ingest) o PIN de administración' });
        const b = await readBody(req);
        return send(res, 200, setOccupancy({ delta: b.delta, set: b.set ?? null }, a.by));
      }
    }
    if (pathname === '/api/v1/analytics/events' && m === 'POST') {
      if (!need('ingest')) return;
      const b = await readBody(req);
      const list = (Array.isArray(b) ? b : Array.isArray(b.events) ? b.events : [b]).slice(0, 50);
      const out = [];
      for (const raw of list) {
        let det; try { det = fromApi(raw || {}); } catch (e) { out.push({ ok: false, error: e.message }); continue; }
        let photo = null;
        if (raw.snapshot && /^data:image\/jpeg;base64,/.test(raw.snapshot)) photo = Buffer.from(raw.snapshot.split(',')[1], 'base64');
        const r = await handleDetection(det, photo);
        out.push({ ok: true, id: r.det.id, kind: r.det.kind, filtered: r.filtered || null, type: r.type || null, notified: !!r.notify && !r.cooled, ...(r.plate ? { plate: { result: r.plate.result, match: r.plate.match, format: r.plate.format } } : {}) });
      }
      return send(res, 200, Array.isArray(b) || Array.isArray(b.events) ? out : out[0]);
    }
    if (pathname === '/api/v1/analytics/recent' && m === 'GET') { if (!need('read')) return; return send(res, 200, { stats: engine.stats, recent: engine.recent.slice(0, Math.min(100, parseInt(query.get('limit'), 10) || 50)) }); }
    if (pathname === '/api/v1/plates') {
      if (m === 'GET') { if (!need('read')) return; return send(res, 200, platform.plates); }
      if (!adminOnly()) return;
      try {
        if (m === 'POST') {
          const b = await readBody(req);
          const p = platform.addPlate(b);
          if (b.always !== undefined) { p.always = !!b.always; platform.save(true); }
          addEvent({ type: 'PLATE_LIST', level: 'HIGH', message: `Patente ${p.plate} en lista ${p.list === 'allow' ? 'autorizada' : 'BLOQUEADA'}${p.name ? ' · ' + p.name : ''}` });
          return send(res, 201, p);
        }
        if (m === 'DELETE') { const ok = platform.removePlate(String(query.get('id') || '')); if (ok) addEvent({ type: 'PLATE_LIST', message: 'Patente quitada de las listas' }); return send(res, ok ? 200 : 404, { ok }); }
      } catch (e) { return send(res, 400, { error: e.message }); }
    }
    if (pathname === '/api/v1/geofences') {
      if (m === 'GET') { if (!need('read')) return; return send(res, 200, { geofences: platform.geofences, assets: platform.assets }); }
      if (!adminOnly()) return;
      try {
        if (m === 'POST') { const g = platform.addGeofence(await readBody(req)); addEvent({ type: 'GEOFENCE', level: 'HIGH', message: `Geocerca «${g.name}» (${g.radius} m, avisa al ${g.mode === 'inside' ? 'salir' : 'entrar'})` }); return send(res, 201, g); }
        if (m === 'DELETE') { const ok = platform.removeGeofence(String(query.get('id') || '')); return send(res, ok ? 200 : 404, { ok }); }
      } catch (e) { return send(res, 400, { error: e.message }); }
    }
    if (pathname === '/api/v1/telemetry' && (m === 'POST' || m === 'GET')) {
      if (!need('ingest')) return;
      const b = m === 'POST' ? await readBody(req) : {};
      const pos = { id: b.id || b.deviceId || query.get('id'), name: b.name || query.get('name'), lat: b.lat ?? b.latitude ?? query.get('lat'), lng: b.lng ?? b.lon ?? b.longitude ?? query.get('lon') ?? query.get('lng'), speed: b.speed ?? query.get('speed') };
      let changes;
      try { changes = platform.trackAsset(pos); } catch (e) { return send(res, 400, { error: e.message }); }
      const name = platform.assets[String(pos.id).slice(0, 40)].name;
      for (const c of changes) {
        const msg = c.event === 'exit' ? `${name} salió de la geocerca «${c.fence.name}» (a ${c.distance} m)` : c.event === 'enter' ? `${name} entró a la zona restringida «${c.fence.name}»` : `${name} volvió a «${c.fence.name}»`;
        addEvent({ type: c.event === 'back' ? 'GEOFENCE_BACK' : 'GEOFENCE_ALERT', level: c.event === 'back' ? 'INFO' : 'HIGH', message: msg });
        broadcast('geofence', { asset: pos.id, name, fence: c.fence.name, event: c.event });
        if (c.event !== 'back') alertAll(`📍 ${cfg.businessName}: ${msg}\nhttps://maps.google.com/?q=${pos.lat},${pos.lng}`, null, { kind: 'alarm' });
      }
      return send(res, 200, { ok: true, events: changes.map((c) => ({ fence: c.fence.name, event: c.event })) });
    }
    if (pathname === '/api/v1/community') {
      if (m === 'GET') { if (!need('read')) return; return send(res, 200, { enabled: !!cfg.community.topic, connected: !!(community && community.connected), alerts: communityLog }); }
      if (m === 'POST') {
        if (!adminOnly()) return;
        if (!cfg.community.topic) return send(res, 400, { error: 'Red vecinal apagada: cargá el código compartido en ★ Configuración → Integraciones' });
        const b = await readBody(req); const text = String(b.text || '').trim().slice(0, 200);
        if (!text) return send(res, 400, { error: 'Escribí el aviso' });
        communityAlert('aviso', text);
        addEvent({ type: 'COMMUNITY_SENT', level: 'HIGH', message: `Aviso enviado a la red vecinal: ${text}` });
        return send(res, 200, { ok: true });
      }
    }
    if (pathname === '/api/v1/tokens') {
      if (!adminOnly()) return;
      try {
        if (m === 'GET') return send(res, 200, platform.tokens.map((t) => platform.viewToken(t)));
        if (m === 'POST') { const t = platform.createToken(await readBody(req)); addEvent({ type: 'API_TOKEN_CREATED', level: 'HIGH', message: `Token de API «${t.name}» (${t.scopes.join(', ')})` }); return send(res, 201, t); }
        if (m === 'DELETE') { const ok = platform.revokeToken(String(query.get('id') || '')); if (ok) addEvent({ type: 'API_TOKEN_REVOKED', level: 'HIGH', message: 'Token de API revocado' }); return send(res, ok ? 200 : 404, { ok }); }
      } catch (e) { return send(res, 400, { error: e.message }); }
    }
    if (pathname === '/api/v1/discovery' && m === 'POST') {
      if (!adminOnly()) return;
      const b = await readBody(req);
      const scan = typeof b.scan === 'string' && /^[\d.,/ ]*$/.test(b.scan) ? b.scan : cfg.cam.scan;
      const r = await discoverAll({ scan, log: (x) => log('[descubrimiento]', x) });
      r.devices.forEach((d) => { const known = devices.devices.find((x) => x.host === d.ip); d.added = known ? known.id : (state.camHost === d.ip ? 'principal' : null); });
      addEvent({ type: 'DISCOVERY', message: `Descubrimiento: ${r.devices.length} equipos (${r.onvif} ONVIF) en ${r.scanned} direcciones` });
      return send(res, 200, r);
    }
    // ── Inventario de equipos de video (cualquier marca) ──
    if (pathname === '/api/v1/devices' && m === 'GET') { if (!need('read')) return; return send(res, 200, devices.devices.map((d) => devices.view(d))); }
    if ((pathname === '/api/v1/devices/probe' || pathname === '/api/v1/devices') && m === 'POST') {
      if (!adminOnly()) return;
      const b = await readBody(req);
      const host = String(b.host || '').trim(); const port = parseInt(b.port, 10) || 80;
      if (!/^[\w.-]{1,253}$/.test(host)) return send(res, 400, { error: 'Dirección del equipo inválida' });
      const strip = (u) => { try { const x = new URL(u); x.username = ''; x.password = ''; return x.toString(); } catch { return u; } };
      const useOnvif = b.mode === 'onvif' || (!b.url && !b.vendor);
      let probe = null;
      if (useOnvif || pathname.endsWith('/probe')) {
        try { probe = await new OnvifDevice({ host, port, user: b.user, pass: b.pass, timeout: 6000 }).probe(); } catch (e) {
          return send(res, 400, { error: `${e.message}${e.denied ? '' : '. Verificá que ONVIF esté habilitado en el equipo, o agregalo por marca o por dirección RTSP.'}`, denied: !!e.denied });
        }
        if (pathname.endsWith('/probe')) return send(res, 200, { info: probe.info, ptz: probe.ptz, channels: probe.channels.map((c) => ({ name: c.name, url: strip(c.main), sub: strip(c.sub), resolution: c.resolution, encoding: c.encoding, ptz: c.ptz })) });
      }
      let dev;
      try {
        if (probe) dev = devices.add({ name: b.name, host, port, user: b.user, pass: b.pass, mode: 'onvif', vendor: 'onvif', info: probe.info, ptzUrl: probe.ptzUrl, channels: probe.channels.map((c) => ({ name: c.name, main: c.main, sub: c.sub, token: c.mainToken, ptz: c.ptz })) });
        else if (b.url) dev = devices.add({ name: b.name, host, port, user: b.user, pass: b.pass, vendor: 'rtsp', channels: [{ name: b.name || 'Cámara', main: String(b.url), sub: String(b.subUrl || b.url) }] });
        else dev = devices.add({ name: b.name, host, port, user: b.user, pass: b.pass, vendor: b.vendor, count: b.count });
      } catch (e) { return send(res, 400, { error: e.message }); }
      addEvent({ type: 'DEVICE_ADDED', level: 'HIGH', message: `Equipo agregado: ${dev.name} (${dev.host}) · ${dev.channels.length} canal${dev.channels.length > 1 ? 'es' : ''}` });
      restartGo2rtc(); broadcast('config', { devices: true });
      return send(res, 201, devices.view(dev));
    }
    const dm = pathname.match(/^\/api\/v1\/devices\/([0-9a-f]{10})$/);
    if (dm && (m === 'PATCH' || m === 'PUT' || m === 'DELETE')) {
      if (!adminOnly()) return;
      if (m === 'DELETE') {
        const d = devices.get(dm[1]); if (!d) return send(res, 404, { error: 'Equipo inexistente' });
        devices.remove(d.id); ptzClients.delete(d.id);
        addEvent({ type: 'DEVICE_REMOVED', level: 'HIGH', message: `Equipo quitado: ${d.name} (${d.host})` });
        restartGo2rtc(); broadcast('config', { devices: true });
        return send(res, 200, { ok: true });
      }
      try {
        const d = devices.update(dm[1], await readBody(req)); ptzClients.delete(d.id);
        restartGo2rtc(); broadcast('config', { devices: true });
        return send(res, 200, devices.view(d));
      } catch (e) { return send(res, 400, { error: e.message }); }
    }
    // ── Asistente de instalación ──
    if (pathname === '/api/v1/wizard') {
      if (!adminOnly()) return;
      if (m === 'POST') { const b = await readBody(req); devices.wizard = { done: !!b.done, at: new Date().toISOString() }; devices.save(); if (b.done) addEvent({ type: 'SETUP_DONE', level: 'HIGH', message: 'Asistente de instalación completado' }); }
      return send(res, 200, {
        done: !!devices.wizard.done || !cfg.wizardAuto, at: devices.wizard.at || null,
        checks: {
          negocio: cfg.businessName !== 'Mi Negocio', pins: cfg.doorPin !== '2580' && cfg.duressPin !== '9999' && cfg.adminPin !== '1234',
          camaras: camerasConfigured(), cerradura: !!cfg.esp32Url, panelAuth: !!(cfg.panelUser && cfg.panelPass), avisos: !!((cfg.telegram.token && cfg.telegram.chatId) || cfg.whatsapp.to || (cfg.push.enabled && cfg.push.topic)),
        },
        sector: cfg.sector, business: cfg.businessName, cameraCount: camerasConfigured() ? streamNames().length : 0,
      });
    }
    if (pathname === '/api/v1/webhooks/test' && m === 'POST') {
      if (!adminOnly()) return;
      if (!webhooks.enabled) return send(res, 400, { error: 'No hay webhooks configurados (★ Configuración → Integraciones)' });
      return send(res, 200, { results: await webhooks.test({ id: crypto.randomUUID(), ts: new Date().toISOString(), type: 'WEBHOOK_TEST', level: 'INFO', message: `Prueba de webhook de ${cfg.businessName}` }) });
    }
    return send(res, 404, { error: 'No existe', docs: '/api/v1/openapi.json' });
  }

  async function api(req, res, pathname, query) {
    const m = req.method;
    const ip = clientIp(req);
    if (await accSvc.handleApi(req, res, pathname, query, m)) return; // control de acceso (puntos, tickets, turnos, LPR)
    if (pathname === '/api/v1' || pathname.startsWith('/api/v1/')) return apiV1(req, res, pathname, query);

    if (pathname === '/api/health') return send(res, 200, { ok: true, uptime: Math.round((Date.now() - state.startedAt) / 1000) });

    if (pathname === '/api/status' && m === 'GET') {
      return send(res, 200, {
        business: cfg.businessName,
        product: PRODUCT, version: VERSION, developer: DEVELOPER,
        server: true,
        sector: cfg.sector, sectorInfo: SECTORS[cfg.sector], night: state.night,
        occupancy: { count: platform.occupancy.count, max: cfg.occupancyMax, inToday: platform.occupancy.inToday, outToday: platform.occupancy.outToday, peak: platform.occupancy.peak },
        integrations: { mqtt: !!(mq && mq.connected), webhooks: webhooks.urls.length, community: !!cfg.community.topic, encrypted: cfg.secretsEncrypt },
        door: { relay: cfg.esp32Url ? 'esp32' : 'simulado', relayMs: cfg.relayMs },
        telegram: !!(cfg.telegram.token && cfg.telegram.chatId),
        armed: state.armed,
        dvrEvents: state.dvrConnected,
        ptz: true,
        doorbell: !!(bell && bell.connected),
        access: access.info(),
        cameras: {
          configured: camerasConfigured(),
          devices: devices.devices.length,
          host: state.camHost ? state.camHost.replace(/\.\d+$/, '.x') : null,
          serialHint: cfg.cam.serial ? cfg.cam.serial.slice(0, 4) + '…' + cfg.cam.serial.slice(-3) : null,
          channels: streamNames(),
          go2rtc: { running: state.go2rtc.running, error: state.go2rtc.lastError },
          streams: await streamsStatus(),
          discovery: state.discovery,
        },
      });
    }

    if (pathname === '/api/door/open' && m === 'POST') {
      const lock = lockStatus(ip);
      if (lock) return send(res, 429, { ok: false, result: 'locked', retryIn: lock });
      const body = await readBody(req);
      const pin = String(body.pin || '');
      let source = String(body.source || 'teclado').slice(0, 20);
      let mode = null; let visitor = null; let person = null; let fail = 'PIN incorrecto';
      if (body.webauthn) { // huella (passkey)
        source = 'huella';
        if (!access.bio.pk) fail = 'Ingreso con huella desactivado';
        else {
          const r = access.verifyPasskey(body.webauthn);
          if (r.error) fail = `Huella rechazada: ${r.error}`;
          else { person = r.person; mode = 'person'; }
        }
      } else if (body.face) { // rostro (plantilla de face-api)
        source = 'rostro';
        if (!access.bio.face) fail = 'Ingreso con rostro desactivado';
        else if (access.bio.faceLive && body.face.live !== true) fail = 'Rostro sin parpadeo (posible foto)';
        else {
          const r = access.matchFace(body.face.d);
          if (r.error) fail = `${r.error}${r.dist ? ` (distancia ${r.dist})` : ''}`;
          else { person = r.person; mode = 'person'; }
        }
      } else if (body.nfc) { // tarjeta NFC propia de la persona
        source = 'nfc';
        person = access.findByNfc(body.nfc);
        if (person) mode = 'person'; else fail = 'Tarjeta NFC no registrada';
      } else if (pin && safeEq(pin, cfg.duressPin)) mode = 'duress';
      else if (pin && safeEq(pin, cfg.doorPin)) mode = 'normal';
      else if (/^\d{4,8}$/.test(pin) && (person = access.findByPin(pin))) mode = 'person';
      else if (/^\d{6}$/.test(pin)) {
        visitor = activeVisitors().find((v) => safeEq(v.code, pin) && !(v.max && (v.used || 0) >= v.max));
        if (visitor) mode = 'visitor';
      }
      if (mode === 'person' && (!person.on || ((source === 'huella' || source === 'rostro') && !(person.consent && BIO_ROLES.includes(person.role))))) {
        fail = `${person.name}: acceso deshabilitado`; mode = null;
      }
      if (!mode) {
        const locked = registerFailure(ip);
        addEvent({ type: source === 'huella' || source === 'rostro' ? 'BIO_FAIL' : 'ACCESS_DENIED', level: 'WARN', message: `${fail} (${source})`, ip });
        if (locked) {
          addEvent({ type: 'KEYPAD_LOCKOUT', level: 'HIGH', message: 'Teclado bloqueado 60s por 5 intentos fallidos', ip });
          alertAll(`⚠️ ${cfg.businessName}: 5 intentos de acceso fallidos seguidos. Teclado bloqueado 60s.`, null, { kind: 'alarm' });
        }
        return send(res, 403, { ok: false, result: locked ? 'locked' : 'denied', retryIn: locked ? 60 : 0, reason: ['huella', 'rostro', 'nfc'].includes(source) ? fail : undefined });
      }
      state.failures.delete(ip);
      // Horario de atención: fuera de horario solo entran el PIN general, el dueño y (si se permite) los empleados.
      // El PIN de coacción se comporta igual que el PIN general: siempre abre.
      if (!access.isOpen() && (mode === 'visitor' || (mode === 'person' && !access.offHoursOk(person.role)))) {
        const who = person ? `${person.name} (${person.role})` : `visita ${visitor.name}`;
        addEvent({ type: 'OFFHOURS_DENIED', level: 'WARN', message: `Intento fuera de horario: ${who} (${source})`, ip });
        alertAll(`⛔ ${cfg.businessName}: intento de ingreso fuera de horario — ${who}`, null, { kind: 'info' });
        return send(res, 403, { ok: false, result: 'closed', hours: access.info().text });
      }
      const relay = await triggerRelay(body.ms);
      if (mode === 'duress') {
        // Respuesta idéntica a una apertura normal: el agresor no ve diferencias.
        addEvent({ type: 'CRITICAL_DURESS_EVENT', level: 'CRITICAL', message: 'Apertura con PIN de coacción', ip, source });
        (async () => {
          // 1) aviso inmediato, 2) tres fotos del canal 1 (puerta) como evidencia
          await alertAll(`🚨 COACCIÓN en ${cfg.businessName}\nAlguien abrió con el PIN de coacción a las ${new Date().toLocaleTimeString('es-AR')}. Llamá al 911.`, null, { kind: 'duress' });
          for (let i = 0; i < 3; i++) {
            try {
              const photo = await snapshot(1, true);
              addEvent({ type: 'DURESS_PHOTO', level: 'CRITICAL', message: `Foto encubierta ${i + 1}/3 (canal 1)` });
              if (i === 0) await notify(`📷 Evidencia coacción ${cfg.businessName}`, photo);
            } catch { /* sin cámara */ }
            await new Promise((r) => setTimeout(r, 1000));
          }
        })();
      } else if (mode === 'visitor') {
        const all = readVisitors(); const v = all.find((x) => x.id === visitor.id);
        if (v) { v.used = (v.used || 0) + 1; writeVisitors(all); }
        addEvent({ type: 'VISITOR_ACCESS', message: `Acceso de visita: ${visitor.name}${visitor.max ? ` (uso ${(v || visitor).used}/${visitor.max})` : ''}`, ip });
      } else if (mode === 'person') {
        access.touch(person);
        addEvent({ type: 'DOOR_OPEN', message: `Puerta abierta (${source}) · ${person.name} — ${person.role}`, ip, who: person.name });
      } else {
        addEvent({ type: 'DOOR_OPEN', message: `Puerta abierta (${source})`, ip });
      }
      const name = mode === 'visitor' ? visitor.name : mode === 'person' ? person.name : undefined;
      return send(res, 200, { ok: true, result: 'open', relay: { ok: relay.ok, simulated: relay.simulated, ms: relay.ms }, ...(name ? { visitor: name } : {}), _c: mode === 'duress' ? 1 : 0 });
    }

    // ── Huella: desafío de un solo uso (vence en 2 minutos) ──
    if (pathname === '/api/webauthn/challenge' && m === 'POST') {
      const lock = lockStatus(ip);
      if (lock) return send(res, 429, { ok: false, retryIn: lock });
      return send(res, 200, { challenge: access.newChallenge() });
    }
    // ── Horario y biometría visibles en la pantalla principal (sin datos personales) ──
    if (pathname === '/api/access/info' && m === 'GET') return send(res, 200, access.info());

    // ── Horario de atención ──
    if (pathname === '/api/hours') {
      if (!isAdmin(req)) return send(res, 403, { error: 'PIN admin requerido' });
      if (m === 'GET') return send(res, 200, { ...access.hours, info: access.info() });
      if (m === 'PUT') {
        try { access.setHours(await readBody(req)); } catch (e) { return send(res, 400, { error: e.message }); }
        addEvent({ type: 'HOURS_CHANGED', level: 'HIGH', message: `Horario de atención: ${access.info().text}` });
        hoursOpen = access.isOpen();
        broadcast('access', access.info());
        return send(res, 200, { ok: true, ...access.hours, info: access.info() });
      }
    }
    // ── Personas: PIN propio, huella y rostro ──
    if (pathname === '/api/bio' && m === 'PUT') {
      if (!isAdmin(req)) return send(res, 403, { error: 'PIN admin requerido' });
      try { access.setBio(await readBody(req)); } catch (e) { return send(res, 400, { error: e.message }); }
      addEvent({ type: 'CONFIG_CHANGED', level: 'HIGH', message: `Biometría: huella ${access.bio.pk ? 'activada' : 'desactivada'}, rostro ${access.bio.face ? 'activado' : 'desactivado'} (exigencia ${access.bio.faceThr})` });
      broadcast('access', access.info());
      return send(res, 200, { ok: true, bio: access.bio });
    }
    if (pathname === '/api/people' || pathname.startsWith('/api/people/')) {
      if (!isAdmin(req)) return send(res, 403, { error: 'PIN admin requerido' });
      const [, , , id, sub] = pathname.split('/');
      try {
        if (!id) {
          if (m === 'GET') return send(res, 200, { people: access.people.map((p) => access.view(p)), bio: access.bio, info: access.info() });
          if (m === 'POST') {
            const b = await readBody(req);
            const p = access.create(b);
            addEvent({ type: 'PERSON_CREATED', level: 'HIGH', message: `Persona agregada: ${p.name} (${p.role})` });
            return send(res, 201, access.view(p));
          }
        }
        const p = id && access.get(id);
        if (!p) return send(res, 404, { error: 'Persona inexistente' });
        if (!sub && m === 'PUT') {
          const b = await readBody(req);
          const hadBio = (p.pk || []).length || p.face;
          const pin = b.pin !== undefined ? String(b.pin || '') : null;
          if (pin) {
            if (!/^\d{4,8}$/.test(pin)) return send(res, 400, { error: 'El PIN debe tener de 4 a 8 números' });
            if (pin === cfg.duressPin || pin === cfg.adminPin || pin === cfg.doorPin) return send(res, 400, { error: 'Ese PIN está reservado (general, coacción o administración). Elegí otro.' });
            const dup = access.findByPin(pin);
            if (dup && dup.id !== p.id) return send(res, 400, { error: 'Ese PIN ya lo usa otra persona. Elegí otro.' });
            if (activeVisitors().some((v) => v.code === pin)) return send(res, 400, { error: 'Ese PIN coincide con un pase de visita activo. Elegí otro.' });
          }
          access.update(p, b);
          if (pin !== null) access.setPin(p, pin);
          if (hadBio && !((p.pk || []).length || p.face)) addEvent({ type: 'BIO_DELETE', level: 'HIGH', message: `Datos biométricos borrados · ${p.name}` });
          if (b.consent !== undefined) addEvent({ type: 'BIO_CONSENT', level: 'HIGH', message: `${p.name}: consentimiento biométrico ${b.consent ? 'registrado' : 'retirado'}` });
          addEvent({ type: 'PERSON_UPDATED', message: `Persona modificada: ${p.name}${b.pin !== undefined ? (b.pin ? ' (PIN nuevo)' : ' (PIN quitado)') : ''}` });
          broadcast('access', access.info());
          return send(res, 200, access.view(p));
        }
        if (!sub && m === 'DELETE') {
          access.remove(p.id);
          addEvent({ type: 'PERSON_DELETED', level: 'HIGH', message: `Persona eliminada (con sus datos biométricos): ${p.name}` });
          broadcast('access', access.info());
          return send(res, 200, { ok: true });
        }
        if (sub === 'passkey' && m === 'POST') {
          const b = await readBody(req);
          access.addPasskey(p, b);
          addEvent({ type: 'BIO_ENROLL', level: 'HIGH', message: `Huella registrada · ${p.name} (${b.kind === 'Celular' ? 'su celular' : 'este dispositivo'})` });
          broadcast('access', access.info());
          return send(res, 201, access.view(p));
        }
        if (sub === 'passkey' && m === 'DELETE') {
          access.removePasskey(p, String(query.get('cid') || ''));
          addEvent({ type: 'BIO_DELETE', level: 'HIGH', message: `Huella quitada · ${p.name}` });
          broadcast('access', access.info());
          return send(res, 200, access.view(p));
        }
        if (sub === 'face' && m === 'POST') {
          const b = await readBody(req);
          access.setFace(p, b.d);
          addEvent({ type: 'BIO_ENROLL', level: 'HIGH', message: `Rostro registrado · ${p.name} (${b.d.length} muestras, sin fotos)` });
          broadcast('access', access.info());
          return send(res, 201, access.view(p));
        }
        if (sub === 'face' && m === 'DELETE') {
          access.removeFace(p);
          addEvent({ type: 'BIO_DELETE', level: 'HIGH', message: `Rostro quitado · ${p.name}` });
          broadcast('access', access.info());
          return send(res, 200, access.view(p));
        }
      } catch (e) { return send(res, 400, { error: e.message }); }
      return send(res, 405, { error: 'Método no permitido' });
    }

    if (pathname === '/api/admin/check' && m === 'POST') {
      const lock = lockStatus(ip);
      if (lock) return send(res, 429, { ok: false, retryIn: lock });
      if (isAdmin(req)) { state.failures.delete(ip); return send(res, 200, { ok: true }); }
      const locked = lockStatus(ip); // isAdmin ya registró el intento fallido
      return send(res, locked ? 429 : 403, { ok: false, ...(locked ? { retryIn: locked } : {}) });
    }

    if (pathname === '/api/events' && m === 'GET') {
      if (!isAdmin(req)) return send(res, 403, { error: 'PIN admin requerido' });
      return send(res, 200, readEvents(Math.min(5000, parseInt(query.get('limit'), 10) || 200)));
    }
    if (pathname === '/api/events' && m === 'POST') {
      if (rateLimited(ip, 'events', 60)) return send(res, 429, { error: 'Demasiados pedidos' });
      const b = await readBody(req);
      const type = String(b.type || 'EVENT').replace(/[^A-Z0-9_]/gi, '').slice(0, 40);
      const e = addEvent({ type, level: String(b.level || 'INFO').slice(0, 10), message: String(b.message || '').slice(0, 500), source: 'panel' });
      return send(res, 201, e);
    }

    if (pathname === '/api/alert' && m === 'POST') {
      if (rateLimited(ip, 'alert', 12)) return send(res, 429, { error: 'Demasiados avisos seguidos' });
      const b = await readBody(req);
      const type = String(b.type || 'ALERT').replace(/[^A-Z0-9_]/gi, '').slice(0, 40);
      let photo = null;
      if (b.snapshot && /^data:image\/jpeg;base64,/.test(b.snapshot)) photo = Buffer.from(b.snapshot.split(',')[1], 'base64');
      if (!photo && b.camera) { try { photo = await snapshot(parseInt(b.camera, 10) || 1, true); } catch { /* sin cámara */ } }
      addEvent({ type, level: String(b.level || 'HIGH').slice(0, 10), message: String(b.message || '').slice(0, 500) });
      const kind = /SOS/.test(type) ? 'sos' : type === 'DOORBELL' ? 'ring' : /LOITER|TAMPER|LOCKOUT/.test(type) ? 'alarm' : 'info';
      const n = await alertAll(`${b.emoji || '🔔'} ${cfg.businessName}: ${String(b.message || type).slice(0, 500)}`, photo, { kind });
      return send(res, 200, { ok: true, notified: !!(n.telegram.sent || (n.whatsapp || []).some((x) => x.ok) || (n.push && n.push.ok)) });
    }

    const snap = pathname.match(/^\/api\/snapshot\/(\d+)$/);
    if (snap && m === 'GET') {
      try {
        const img = await snapshot(+snap[1], query.get('hd') === '1');
        return send(res, 200, img, { 'Content-Type': 'image/jpeg' });
      } catch (e) { return send(res, 503, { error: e.message }); }
    }

    if (pathname === '/api/visitors') {
      if (!isAdmin(req)) return send(res, 403, { error: 'PIN admin requerido' });
      if (m === 'GET') return send(res, 200, activeVisitors());
      if (m === 'POST') {
        const b = await readBody(req);
        const hours = Math.max(1, Math.min(720, parseInt(b.hours, 10) || 24));
        let code = String(b.code || '');
        const taken = (c) => c === cfg.doorPin || c === cfg.duressPin || c === cfg.adminPin || activeVisitors().some((v) => v.code === c) || !!access.findByPin(c);
        if (/^\d{6}$/.test(code) && taken(code)) return send(res, 400, { error: 'Código reservado o en uso' });
        for (let i = 0; !/^\d{6}$/.test(code) || taken(code); i++) { if (i > 20) return send(res, 500, { error: 'No se pudo generar el código' }); code = String(crypto.randomInt(100000, 999999)); }
        const max = Math.max(0, Math.min(50, parseInt(b.max, 10) || 0)); // 0 = sin límite de usos
        const v = { id: crypto.randomUUID(), name: String(b.name || 'Visita').slice(0, 60), code, expires: new Date(Date.now() + hours * 3600e3).toISOString(), max, used: 0 };
        writeVisitors([...activeVisitors(), v]);
        addEvent({ type: 'VISITOR_CREATED', message: `Pase temporal para ${v.name} (${hours} h${max ? `, ${max} uso${max > 1 ? 's' : ''}` : ''})` });
        return send(res, 201, v);
      }
      if (m === 'DELETE') {
        const id = query.get('id');
        writeVisitors(activeVisitors().filter((v) => v.id !== id));
        return send(res, 200, { ok: true });
      }
    }

    if (pathname === '/api/relay/test' && m === 'POST') {
      if (!isAdmin(req)) return send(res, 403, { error: 'PIN admin requerido' });
      const b = await readBody(req);
      const r = await triggerRelay(b.ms);
      addEvent({ type: 'RELAY_TEST', message: `Prueba de relé ${r.ms} ms (${r.simulated ? 'simulado' : r.ok ? 'OK' : 'falló'})` });
      return send(res, 200, r);
    }

    if (pathname === '/api/telegram/test' && m === 'POST') {
      if (!isAdmin(req)) return send(res, 403, { error: 'PIN admin requerido' });
      const n = await notify(`✅ Prueba de alertas de ${cfg.businessName}: funcionando.`);
      return send(res, 200, n);
    }

    if (pathname === '/api/discover' && m === 'POST') {
      if (!isAdmin(req)) return send(res, 403, { error: 'PIN admin requerido' });
      if (!cfg.cam.pass) return send(res, 400, { error: 'Falta la contraseña del grabador (Configuración → Grabador Dahua)' });
      const prev = state.camHost;
      state.camHost = '';
      await resolveCameraHost();
      if (!state.camHost) state.camHost = prev;
      else if (state.camHost !== prev) { restartGo2rtc(); startDvrEvents(); }
      return send(res, 200, { found: !!state.discovery && state.discovery.devices.some((d) => d.match), discovery: state.discovery });
    }

    // ── Portero digital ──
    if (pathname === '/api/doorbell' && m === 'GET') {
      if (!isAdmin(req)) return send(res, 403, { error: 'PIN admin requerido' });
      return send(res, 200, { enabled: cfg.doorbell.enabled, connected: !!(bell && bell.connected), url: doorbellUrl(), page: cfg.doorbell.page, camera: cfg.doorbell.camera });
    }
    if (pathname === '/api/doorbell/regenerate' && m === 'POST') {
      if (!isAdmin(req)) return send(res, 403, { error: 'PIN admin requerido' });
      cfg.doorbell.topic = ''; startDoorbell();
      addEvent({ type: 'DOORBELL_REGENERATED', level: 'HIGH', message: 'Código del portero regenerado: los QR/NFC viejos dejan de funcionar' });
      return send(res, 200, { ok: true, url: doorbellUrl() });
    }
    if (pathname === '/api/doorbell/test' && m === 'POST') {
      if (!isAdmin(req)) return send(res, 403, { error: 'PIN admin requerido' });
      lastRing = 0;
      return send(res, 200, await onRing({ name: 'Prueba', msg: 'Timbre de prueba desde administración', source: 'prueba', force: true }));
    }
    if (pathname === '/api/doorbell/reply' && m === 'POST') {
      if (rateLimited(ip, 'reply', 20)) return send(res, 429, { error: 'Demasiados pedidos' });
      const b = await readBody(req);
      const code = String(b.code || '');
      if (code === 'pase') {
        const lock = lockStatus(ip);
        if (lock) return send(res, 429, { ok: false, retryIn: lock });
        const pin = String(b.pin || '');
        if (!(pin && (safeEq(pin, cfg.doorPin) || safeEq(pin, cfg.adminPin)))) { registerFailure(ip); return send(res, 403, { ok: false, error: 'PIN incorrecto' }); }
      }
      return send(res, 200, await replyRing(String(b.id || ''), code, 'panel'));
    }

    // ── Eventos en vivo para el panel (Server-Sent Events) ──
    if (pathname === '/api/live' && m === 'GET') {
      res.writeHead(200, { 'Content-Type': 'text/event-stream', 'Cache-Control': 'no-store', Connection: 'keep-alive', 'X-Accel-Buffering': 'no' });
      res.write(`event: hello\ndata: ${JSON.stringify({ armed: state.armed, dvrConnected: state.dvrConnected })}\n\n`);
      sse.add(res);
      const hb = setInterval(() => res.write(': ping\n\n'), 20000);
      req.on('close', () => { clearInterval(hb); sse.delete(res); });
      return;
    }
    if (pathname === '/api/dvr/events' && m === 'GET') return send(res, 200, state.dvrEvents.slice(0, 100));

    // ── Armar / desarmar (alertas de movimiento al celular) ──
    if (pathname === '/api/arm' && m === 'POST') {
      const lock = lockStatus(ip);
      if (lock) return send(res, 429, { ok: false, retryIn: lock });
      const b = await readBody(req);
      const pin = String(b.pin || '');
      if (!(isAdmin(req) || (pin && (safeEq(pin, cfg.doorPin) || safeEq(pin, cfg.adminPin))))) {
        registerFailure(ip);
        return send(res, 403, { ok: false });
      }
      state.armed = !!b.armed; saveState();
      addEvent({ type: state.armed ? 'SYSTEM_ARMED' : 'SYSTEM_DISARMED', level: 'HIGH', message: state.armed ? 'Sistema ARMADO: avisos de movimiento activos' : 'Sistema desarmado' });
      broadcast('arm', { armed: state.armed });
      alertAll(state.armed ? `🔒 ${cfg.businessName}: sistema ARMADO` : `🔓 ${cfg.businessName}: sistema desarmado`, null, { kind: 'info' });
      return send(res, 200, { ok: true, armed: state.armed });
    }

    // ── Información del grabador ──
    if (pathname === '/api/device' && m === 'GET') {
      if (!isAdmin(req)) return send(res, 403, { error: 'PIN admin requerido' });
      if (!state.camHost) return send(res, 200, { connected: false });
      const g = async (p) => { try { const r = await digestGet({ host: state.camHost, port: cfg.cam.httpPort, user: cfg.cam.user, pass: cfg.cam.pass, path: p, timeout: 4000 }); return r.status === 200 ? parseKV(r.body.toString()) : {}; } catch { return {}; } };
      const [type, sw, hdd] = await Promise.all([g('/cgi-bin/magicBox.cgi?action=getDeviceType'), g('/cgi-bin/magicBox.cgi?action=getSoftwareVersion'), g('/cgi-bin/storageDevice.cgi?action=getDeviceAllInfo')]);
      const disks = [];
      Object.entries(hdd).forEach(([k, v]) => {
        const mm = k.match(/^list\.info\[(\d+)\]\.Detail\[(\d+)\]\.(TotalBytes|UsedBytes|IsError)$/);
        if (!mm) return;
        const id = `${mm[1]}.${mm[2]}`;
        let d = disks.find((x) => x.id === id); if (!d) { d = { id }; disks.push(d); }
        d[mm[3]] = mm[3] === 'IsError' ? v === 'true' : parseFloat(v);
      });
      return send(res, 200, { connected: true, model: type.type || null, firmware: sw.version || null, serialHint: cfg.cam.serial ? cfg.cam.serial.slice(0, 4) + '…' + cfg.cam.serial.slice(-3) : null, host: state.camHost, channels: cfg.cam.channels, events: state.dvrConnected, disks: disks.map((d) => ({ totalGB: d.TotalBytes ? +(d.TotalBytes / 1e9).toFixed(1) : null, usedGB: d.UsedBytes ? +(d.UsedBytes / 1e9).toFixed(1) : null, error: !!d.IsError })) });
    }

    // ── PTZ (cámaras motorizadas) ──
    if (pathname === '/api/ptz' && m === 'POST') {
      const b = await readBody(req);
      const dc = devices.channel(b.ch);
      if (dc) { // cámara del inventario: PTZ por ONVIF
        const codes = ['Up', 'Down', 'Left', 'Right', 'LeftUp', 'RightUp', 'LeftDown', 'RightDown', 'ZoomTele', 'ZoomWide'];
        if (!codes.includes(b.code)) return send(res, 400, { error: 'Comando PTZ inválido' });
        if (!dc.c.ptz || !dc.c.token || !dc.dev.ptzUrl) return send(res, 400, { error: 'Esa cámara no es motorizada' });
        try {
          let o = ptzClients.get(dc.dev.id);
          if (!o || Date.now() - o.synced > 600000) { // reloj del equipo sincronizado cada 10 min (WS-Security lo exige)
            o = new OnvifDevice({ host: dc.dev.host, port: dc.dev.port, user: dc.dev.user, pass: devices.pass(dc.dev) }); o.ptz = dc.dev.ptzUrl;
            await o.syncTime(); o.synced = Date.now(); ptzClients.set(dc.dev.id, o);
          }
          if (b.action === 'stop') await o.stop(dc.c.token); else await o.move(dc.c.token, ptzVector(b.code, parseInt(b.speed, 10) || 4));
          return send(res, 200, { ok: true, onvif: true });
        } catch (e) { return send(res, 502, { ok: false, error: e.message }); }
      }
      if (!state.camHost) return send(res, 400, { error: 'Grabador no conectado' });
      const codes = ['Up', 'Down', 'Left', 'Right', 'LeftUp', 'RightUp', 'LeftDown', 'RightDown', 'ZoomTele', 'ZoomWide', 'FocusNear', 'FocusFar'];
      const code = codes.includes(b.code) ? b.code : null;
      const ch = Math.max(1, Math.min(cfg.cam.channels, parseInt(b.ch, 10) || 1));
      if (!code) return send(res, 400, { error: 'Comando PTZ inválido' });
      const action = b.action === 'stop' ? 'stop' : 'start';
      const speed = Math.max(1, Math.min(8, parseInt(b.speed, 10) || 4));
      try {
        const r = await digestGet({ host: state.camHost, port: cfg.cam.httpPort, user: cfg.cam.user, pass: cfg.cam.pass, timeout: 4000, path: `/cgi-bin/ptz.cgi?action=${action}&channel=${ch}&code=${code}&arg1=0&arg2=${speed}&arg3=0` });
        return send(res, 200, { ok: r.status === 200 && /OK/i.test(r.body.toString()), status: r.status });
      } catch (e) { return send(res, 502, { ok: false, error: e.message }); }
    }

    // ── Reproducción de grabaciones del disco del grabador ──
    if (pathname === '/api/playback' && (m === 'POST' || m === 'DELETE')) {
      if (!state.camHost) return send(res, 400, { error: 'Grabador no conectado' });
      if (m === 'DELETE') { await go2rtcRequest('/api/streams?src=svb_pb', 'DELETE').catch(() => {}); return send(res, 200, { ok: true }); }
      const b = await readBody(req);
      const ch = Math.max(1, Math.min(cfg.cam.channels, parseInt(b.ch, 10) || 1));
      const start = new Date(String(b.start || ''));
      if (isNaN(start)) return send(res, 400, { error: 'Fecha inválida' });
      const mins = Math.max(1, Math.min(240, parseInt(b.minutes, 10) || 60));
      const end = new Date(start.getTime() + mins * 60000);
      const f = (d) => `${d.getFullYear()}_${String(d.getMonth() + 1).padStart(2, '0')}_${String(d.getDate()).padStart(2, '0')}_${String(d.getHours()).padStart(2, '0')}_${String(d.getMinutes()).padStart(2, '0')}_${String(d.getSeconds()).padStart(2, '0')}`;
      const tpl = cfg.cam.playbackTemplate || 'rtsp://{user}:{pass}@{host}:{port}/cam/playback?channel={channel}&subtype=0&starttime={start}&endtime={end}';
      const url = tpl.replace('{user}', encodeURIComponent(cfg.cam.user)).replace('{pass}', encodeURIComponent(cfg.cam.pass)).replace('{host}', state.camHost)
        .replace('{port}', String(cfg.cam.rtspPort)).replace('{channel}', String(ch)).replace('{start}', f(start)).replace('{end}', f(end));
      await go2rtcRequest('/api/streams?src=svb_pb', 'DELETE').catch(() => {});
      const r = await go2rtcRequest(`/api/streams?name=svb_pb&src=${encodeURIComponent(url)}`, 'PUT').catch((e) => ({ status: 502, body: Buffer.from(e.message) }));
      if (r.status !== 200) return send(res, 502, { error: 'go2rtc no disponible' });
      addEvent({ type: 'PLAYBACK', message: `Reproducción canal ${ch} desde ${start.toLocaleString('es-AR')}` });
      return send(res, 200, { ok: true, stream: 'svb_pb', channel: ch });
    }

    // ── Configuración desde el panel (escribe .env) ──
    if (pathname === '/api/setup' && m === 'GET') {
      if (!isAdmin(req)) return send(res, 403, { error: 'PIN admin requerido' });
      return send(res, 200, {
        groups: SCHEMA.GROUPS, fields: SCHEMA.describe(cfg),
        telegram: !!(cfg.telegram.token && cfg.telegram.chatId),
        push: cfg.push.enabled && cfg.push.topic ? { server: cfg.doorbell.ntfy, topic: cfg.push.topic, link: `ntfy://${cfg.doorbell.ntfy.replace(/^https?:\/\//, '')}/${cfg.push.topic}`, web: `${cfg.doorbell.ntfy}/${cfg.push.topic}`, connected: !!(pushCtl && pushCtl.connected) } : null,
        defaultPins: { door: cfg.doorPin === '2580', duress: cfg.duressPin === '9999', admin: cfg.adminPin === '1234' },
        status: {
          camera: { connected: !!state.camHost, host: state.camHost || null, events: state.dvrConnected, go2rtc: state.go2rtc.running, error: state.go2rtc.lastError || null },
          door: cfg.esp32Url ? 'esp32' : 'simulado', doorbell: !!(bell && bell.connected), telegram: !!(cfg.telegram.token && cfg.telegram.chatId),
        },
        envFile,
      });
    }
    if (pathname === '/api/setup' && m === 'POST') {
      if (!isAdmin(req)) return send(res, 403, { error: 'PIN admin requerido' });
      const b = await readBody(req);
      const ch = {}; const vals = {};
      if (typeof b.WHATSAPP_TO === 'string' && b.WHATSAPP_TO.includes(':*')) {
        const old = parseRecipients(cfg.whatsapp.to);
        b.WHATSAPP_TO = b.WHATSAPP_TO.split(',').map((x) => { const [ph, k] = x.split(':'); if (k !== '*') return x; const o = old.find((r) => r.phone.replace('+', '') === ph.replace(/[^\d]/g, '')); return o ? `${ph}:${o.apikey}` : `${ph}:`; }).join(',');
      }
      for (const [k, raw] of Object.entries(b)) {
        const f = SCHEMA.FIELDS.find((x) => x.key === k);
        if (!f) continue;
        if ((raw === '' || raw === null || raw === undefined) && !f.clearable) continue; // vacío = sin cambios
        const r = SCHEMA.normalize(f, raw);
        if (r.error) return send(res, 400, { error: r.error, field: k });
        vals[k] = r.value; ch[k] = SCHEMA.toEnv(f, r.value);
      }
      if (!Object.keys(ch).length) return send(res, 400, { error: 'Sin cambios' });
      const pins = { door: vals.DOOR_PIN || cfg.doorPin, duress: vals.DURESS_PIN || cfg.duressPin, admin: vals.ADMIN_PIN || cfg.adminPin };
      if (pins.door === pins.duress) return send(res, 400, { error: 'El PIN de puerta y el de coacción deben ser distintos', field: 'DURESS_PIN' });
      for (const k of ['DOOR_PIN', 'DURESS_PIN', 'ADMIN_PIN']) {
        if (vals[k] && access.findByPin(vals[k])) return send(res, 400, { error: 'Ese PIN ya lo usa una persona de Accesos. Elegí otro.', field: k });
      }
      const panelUser = 'PANEL_USER' in vals ? vals.PANEL_USER : cfg.panelUser;
      const panelPass = 'PANEL_PASS' in vals ? vals.PANEL_PASS : cfg.panelPass;
      if (!!panelUser !== !!panelPass) return send(res, 400, { error: 'Para proteger el panel completá usuario y contraseña (o dejá los dos vacíos)', field: 'PANEL_PASS' });
      try { writeEnv(ch); } catch (e) { return send(res, 500, { error: 'No se pudo guardar la configuración: ' + e.message }); }
      const applies = new Set();
      for (const [k, v] of Object.entries(vals)) { const f = SCHEMA.FIELDS.find((x) => x.key === k); f.set(cfg, v); if (f.apply) applies.add(f.apply); }
      if (applies.has('cam')) {
        state.camHost = cfg.cam.host && cfg.cam.host !== 'auto' ? cfg.cam.host : '';
        if (!state.camHost && cfg.cam.pass) await resolveCameraHost().catch(() => {});
        restartGo2rtc(); startDvrEvents();
      }
      if (applies.has('doorbell')) { startDoorbell(); startPush(); }
      if (applies.has('push')) startPush();
      if (applies.has('telegram')) startTelegramPoll();
      if (applies.has('mqtt')) startMqtt();
      if (applies.has('webhooks')) webhooks.configure({ ...cfg.webhooks, business: cfg.businessName });
      if (applies.has('community')) startCommunity();
      if (applies.has('sector')) mqttState();
      if (applies.has('vault')) { const n = migrateEnvSecrets(cfg.secretsEncrypt); addEvent({ type: 'VAULT', level: 'HIGH', message: cfg.secretsEncrypt ? `Cifrado AES-256 activado (${n} secretos del .env y datos biométricos)` : 'Cifrado en disco desactivado' }); }
      if (applies.has('doorbell')) webhooks.configure({ ...cfg.webhooks, business: cfg.businessName });
      addEvent({ type: 'CONFIG_CHANGED', level: 'HIGH', message: `Configuración modificada: ${Object.keys(ch).map((k) => (/(PIN|PASS|TOKEN)$/.test(k) ? k + '=****' : k)).join(', ')}` });
      broadcast('config', { keys: Object.keys(ch) });
      return send(res, 200, { ok: true, saved: Object.keys(ch), camera: { connected: !!state.camHost } });
    }
    if (pathname === '/api/check/notify' && m === 'POST') {
      if (!isAdmin(req)) return send(res, 403, { error: 'PIN admin requerido' });
      let photo = null; try { photo = await snapshot(cfg.doorbell.camera, true); } catch { /* sin cámara */ }
      const r = await alertAll(`✅ Prueba de avisos de ${cfg.businessName}\nSi te llegó este mensaje, los avisos funcionan.`, photo, { kind: 'test' });
      addEvent({ type: 'NOTIFY_TEST', message: 'Prueba de avisos enviada' });
      return send(res, 200, { telegram: r.telegram, whatsapp: r.whatsapp || [], push: r.push || null });
    }
    // ── Buscar la cerradura ESP32 en la red y vincularla sola ──
    if (pathname === '/api/esp32/discover' && m === 'POST') {
      if (!isAdmin(req)) return send(res, 403, { error: 'PIN admin requerido' });
      const b = await readBody(req);
      const port = parseInt(process.env.ESP32_SCAN_PORT, 10) || 80;
      const hosts = candidateHosts(typeof b.scan === 'string' && /^[\d.,/ ]+$/.test(b.scan) ? b.scan : cfg.cam.scan);
      const open = [];
      for (let i = 0; i < hosts.length; i += 64) {
        const chunk = await Promise.all(hosts.slice(i, i + 64).map(async (h) => ((await portOpen(h, port, 400)) ? h : null)));
        open.push(...chunk.filter(Boolean));
      }
      const found = [];
      for (const h of open) {
        try {
          const url = `http://${h}${port === 80 ? '' : ':' + port}`;
          const r = await fetch(`${url}/status`, { signal: AbortSignal.timeout(1500) });
          const j = await r.json();
          if (j && j.device === 'svb-puerta') found.push({ url, ...j });
        } catch { /* no es una cerradura SVB */ }
      }
      if (!found.length) return send(res, 200, { ok: false, scanned: hosts.length, error: 'No se encontró ninguna cerradura SVB en la red. Verificá que esté encendida y conectada al WiFi del local.' });
      const free = found.find((f) => !f.paired);
      const mine = found.find((f) => f.url === cfg.esp32Url);
      if (!free) return send(res, 200, { ok: !!mine, found: found.map((f) => ({ url: f.url, id: f.id, paired: f.paired })), message: mine ? 'La cerradura ya está vinculada a este sistema.' : 'Hay una cerradura ya vinculada a otro sistema. Para volver a vincularla mantené apretado su botón BOOT 5 segundos y configurala de nuevo.' });
      const token = crypto.randomBytes(24).toString('hex');
      try {
        const r = await fetch(`${free.url}/pair`, { method: 'POST', body: token, headers: { 'Content-Type': 'text/plain' }, signal: AbortSignal.timeout(3000) });
        if (!r.ok) { const j = await r.json().catch(() => ({})); return send(res, 200, { ok: false, error: j.error || `La cerradura rechazó el vínculo (HTTP ${r.status})` }); }
      } catch (e) { return send(res, 200, { ok: false, error: e.message }); }
      cfg.esp32Url = free.url; cfg.esp32Token = token;
      writeEnv({ ESP32_URL: free.url, ESP32_TOKEN: token });
      addEvent({ type: 'ESP32_PAIRED', level: 'HIGH', message: `Cerradura ${free.id} vinculada en ${free.url}` });
      return send(res, 200, { ok: true, paired: true, url: free.url, id: free.id, door: free.door });
    }
    // ── Pruebas de conexión ──
    if (pathname === '/api/check/esp32' && m === 'POST') {
      if (!isAdmin(req)) return send(res, 403, { error: 'PIN admin requerido' });
      if (!cfg.esp32Url) return send(res, 200, { ok: false, error: 'Sin ESP32 configurado (modo simulado)' });
      try {
        const r = await fetch(`${cfg.esp32Url}/status`, { signal: AbortSignal.timeout(4000) });
        const j = await r.json().catch(() => ({}));
        return send(res, 200, { ok: r.ok, info: j });
      } catch (e) { return send(res, 200, { ok: false, error: e.name === 'TimeoutError' ? 'El ESP32 no responde' : e.message }); }
    }
    if (pathname === '/api/check/doorbell-page' && m === 'POST') {
      if (!isAdmin(req)) return send(res, 403, { error: 'PIN admin requerido' });
      try {
        const r = await fetch(cfg.doorbell.page, { signal: AbortSignal.timeout(8000) });
        const t = await r.text();
        return send(res, 200, { ok: r.ok && t.includes('Portero digital'), status: r.status });
      } catch (e) { return send(res, 200, { ok: false, error: e.message }); }
    }
    // ── Ajustes del panel compartidos entre todos los dispositivos ──
    if (pathname === '/api/panel-settings' && m === 'GET') {
      try { return send(res, 200, JSON.parse(fs.readFileSync(panelFile, 'utf8'))); } catch { return send(res, 200, { v: 0, settings: {} }); }
    }
    if (pathname === '/api/panel-settings' && m === 'PUT') {
      if (!isAdmin(req)) return send(res, 403, { error: 'PIN admin requerido' });
      const b = await readBody(req, 3 * 1024 * 1024);
      const settings = {};
      Object.entries(b.settings || {}).forEach(([k, v]) => { if (SHARED_KEYS.includes(k)) settings[k] = v; });
      let v = 0; try { v = JSON.parse(fs.readFileSync(panelFile, 'utf8')).v || 0; } catch { /* nuevo */ }
      const doc = { v: v + 1, by: String(b.device || '').slice(0, 40), at: new Date().toISOString(), settings };
      fs.writeFileSync(panelFile, JSON.stringify(doc));
      broadcast('settings', { v: doc.v, by: doc.by });
      return send(res, 200, { ok: true, v: doc.v });
    }
    if (pathname === '/api/setup/telegram' && m === 'POST') {
      if (!isAdmin(req)) return send(res, 403, { error: 'PIN admin requerido' });
      const b = await readBody(req);
      const token = String(b.token || '').trim();
      if (!/^\d+:[\w-]{20,}$/.test(token)) return send(res, 400, { error: 'El token no tiene el formato correcto (números:letras)' });
      try {
        const r = await fetch(`${cfg.telegram.api}/bot${token}/getUpdates`);
        const j = await r.json().catch(() => ({}));
        if (!r.ok || !j.ok) return send(res, 400, { error: 'Telegram rechazó el token. Copialo de nuevo desde @BotFather.' });
        const chats = (j.result || []).map((u) => (u.message || u.my_chat_member || u.channel_post || {}).chat).filter(Boolean);
        const chat = chats[chats.length - 1];
        if (!chat) return send(res, 409, { error: 'Token correcto. Ahora abrí tu bot en Telegram, tocá INICIAR (o mandale "hola") y volvé a tocar Detectar.' });
        cfg.telegram.token = token; cfg.telegram.chatId = String(chat.id);
        writeEnv({ TELEGRAM_BOT_TOKEN: token, TELEGRAM_CHAT_ID: String(chat.id) });
        tgOffset = Math.max(tgOffset, ...(j.result || []).map((u) => (u.update_id || 0) + 1));
        startTelegramPoll();
        const n = await notify(`✅ ${cfg.businessName}: alertas de seguridad conectadas. Vas a recibir aquí avisos de coacción, SOS, timbre y eventos de cámaras.`);
        addEvent({ type: 'TELEGRAM_LINKED', message: `Telegram vinculado (${chat.first_name || chat.title || 'chat'})` });
        return send(res, 200, { ok: true, name: chat.first_name || chat.title || '', sent: n.sent });
      } catch (e) { return send(res, 502, { error: 'Sin conexión con Telegram: ' + e.message }); }
    }

    return send(res, 404, { error: 'No existe' });
  }

  const server = http.createServer(async (req, res) => {
    const url = new URL(req.url, 'http://x');
    Object.entries(SEC_HEADERS).forEach(([k, v]) => res.setHeader(k, v));
    if (!hostAllowed(req)) return send(res, 421, 'Dirección no permitida (agregala en ALLOWED_HOSTS)');
    if (!['GET', 'HEAD', 'OPTIONS'].includes(req.method) && !originAllowed(req)) {
      addEvent({ type: 'CSRF_BLOCKED', level: 'WARN', message: `Pedido bloqueado desde otro sitio (${String(req.headers.origin).slice(0, 80)} → ${url.pathname})`, ip: clientIp(req) });
      return send(res, 403, { error: 'Origen no permitido' });
    }
    const v1Token = url.pathname.startsWith('/api/v1/') && !!platform.verifyToken(bearer(req, url.searchParams));
    if (!v1Token && !checkPanelAuth(req)) return send(res, 401, 'Autenticación requerida', { 'WWW-Authenticate': 'Basic realm="Sistemas VB Seguridad Integral"' });
    try {
      if (url.pathname.startsWith('/api/')) return await api(req, res, url.pathname, url.searchParams);
      if (url.pathname.startsWith('/go2rtc/')) return proxyGo2rtc(req, res, url.pathname.slice(7), url.search);
      return serveStatic(req, res, url.pathname);
    } catch (e) {
      log('[error]', e.message);
      if (!res.headersSent) send(res, 400, { error: e.message });
    }
  });

  // WebSocket (video WebRTC/MSE) → go2rtc
  server.on('upgrade', (req, socket, head) => {
    const url = new URL(req.url, 'http://x');
    if (!hostAllowed(req) || (req.headers.origin && !originAllowed(req)) || !checkPanelAuth(req) || url.pathname !== '/go2rtc/api/ws') { socket.destroy(); return; }
    const [h, p] = cfg.go2rtc.api.split(':');
    const up = net.connect(+p, h, () => {
      const headers = Object.entries(req.headers).filter(([k]) => k !== 'authorization').map(([k, v]) => `${k}: ${k === 'host' ? cfg.go2rtc.api : v}`);
      up.write(`GET /api/ws${url.search} HTTP/1.1\r\n${headers.join('\r\n')}\r\n\r\n`);
      if (head && head.length) up.write(head);
      up.pipe(socket); socket.pipe(up);
    });
    const kill = () => { up.destroy(); socket.destroy(); };
    up.on('error', kill); socket.on('error', kill);
  });

  // Control de acceso unificado (peatonal + vehicular), ingreso por celular cifrado, estacionamiento
  const accSvc = installAccessControl({
    cfg, dataDir, log, access, platform, vault: cfg.secretsEncrypt ? getVault() : null,
    addEvent: (e) => addEvent(e), broadcast: (t, d) => broadcast(t, d), alertAll: (...a) => alertAll(...a), snapshot: (...a) => snapshot(...a),
    triggerRelay: (ms) => triggerRelay(ms), getMqtt: () => mq, onRing: (r) => onRing(r), registerFailure: (ip) => registerFailure(ip), lockStatus: (ip) => lockStatus(ip),
    safeEq: (a, b) => safeEq(a, b), writeEnv: (c) => writeEnv(c), readBody: (r, max) => readBody(r, max), send: (...a) => send(...a), isAdmin: (r) => isAdmin(r),
    clientIp: (r) => clientIp(r), authV1: (r, sc, q) => authV1(r, sc, q),
  });

  async function start() {
    // Con SECRETS_ENCRYPT=1, lo que el instalador escribió en texto plano en el .env se cifra al arrancar
    if (cfg.secretsEncrypt) { try { const n = migrateEnvSecrets(true); if (n) log(`[cifrado] ${n} secretos del .env cifrados con AES-256-GCM`); } catch (e) { log('[cifrado]', e.message); } }
    await resolveCameraHost().catch((e) => log('[cámaras]', e.message));
    startGo2rtc();
    startDvrEvents();
    startDoorbell();
    accSvc.start();
    startPush();
    startTelegramPoll();
    startMqtt();
    startCommunity();
    hoursTimer = setInterval(() => { if (tickHours() !== null) mqttState(); if (retryQ.length) flushRetry(); }, 30000);
    wdTimer = setInterval(() => watchdogTick().catch(() => {}), 20000);
    await new Promise((r) => server.listen(cfg.port, cfg.host, r));
    log(`${PRODUCT} v${VERSION} · ${cfg.businessName} (${SECTORS[cfg.sector].label}) → http://localhost:${server.address().port}`);
    return server;
  }
  let hoursTimer = null; let wdTimer = null;
  async function stop() {
    stopping = true;
    clearInterval(hoursTimer); clearInterval(wdTimer);
    if (mq) { if (mq.connected) mq.publish(`${cfg.mqtt.prefix}/status`, 'offline', { retain: true }); mq.stop(); }
    if (community) community.stop();
    platform.flush();
    if (child) child.kill();
    if (dvr) dvr.stop();
    if (bell) bell.stop();
    accSvc.stop();
    if (pushCtl) pushCtl.stop();
    tgRun++; if (tgCtl) tgCtl.abort();
    sse.forEach((r) => r.end()); sseV1.forEach((r) => r.end());
    await new Promise((r) => server.close(r));
  }

  return { server, start, stop, state, go2rtcYaml, accSvc, addEvent, readEvents, triggerRelay, notify, access, tickHours, flushRetry, alertAll, retryQ,
    platform, engine, webhooks, handleDetection, runScene, setOccupancy, watchdogTick, migrateEnvSecrets, getMqtt: () => mq, openapi };
}

if (require.main === module) {
  loadEnv(process.env.SVB_ENV_FILE || path.join(ROOT, '.env'));
  // Secretos cifrados en el .env ("enc:v1:…"): se descifran en memoria con la clave maestra
  if (Object.values(process.env).some((v) => Vault.isEncrypted(v)) || process.env.SECRETS_ENCRYPT === '1') {
    const bad = new Vault({ dataDir: process.env.DATA_DIR || path.join(ROOT, 'data') }).decryptEnv(process.env);
    if (bad.length) console.error(`[cifrado] No se pudieron descifrar: ${bad.join(', ')} — falta data/master.key o SVB_MASTER_KEY correcta`);
  }
  const app = createApp(readConfig());
  app.start();
  const bye = () => app.stop().finally(() => process.exit(0));
  process.on('SIGINT', bye);
  process.on('SIGTERM', bye);
}

module.exports = { createApp };
