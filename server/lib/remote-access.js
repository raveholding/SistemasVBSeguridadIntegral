'use strict';
/**
 * Canal seguro celular ↔ servidor sobre un relevo público (ntfy), sin abrir puertos del router.
 *
 *  - El QR de cada acceso lleva la clave pública ECDH P-256 del servidor (k=).
 *  - El celular genera una clave efímera por sesión, deriva una clave AES-256-GCM con HKDF-SHA256
 *    (salt = tema, info = "svb-acceso-v1") y cifra cada pedido. El relevo solo ve texto cifrado.
 *  - Las respuestas van cifradas con la misma clave: solo el dueño de la clave privada del servidor
 *    puede responder, así que nadie puede hacerse pasar por el local ni ver nombres o patentes.
 *  - Antirepetición: cada pedido lleva marca de tiempo (±90 s) e identificador único.
 *  - La apertura con huella usa passkeys (WebAuthn): desafío de un solo uso de 30 s emitido por el servidor.
 *
 * Mensaje de pedido (JSON publicado en <tema>):        {v:1, r, e, n, c}
 *   r = id de sesión (16 b64u, respuesta en <tema>-<r>)  e = clave efímera (65 bytes, b64u)
 *   n = IV (12 bytes)  c = AES-GCM(clave, JSON {op, ts, q, ...}) con AAD "svb1|req|" + r
 * Respuesta (JSON publicado en <tema>-<r>):            {v:1, n, c}  con AAD "svb1|res|" + r
 */
const fs = require('fs');
const crypto = require('crypto');
const { EventEmitter } = require('events');
const { NtfyListener, publish } = require('./doorbell');

const b64u = {
  enc: (b) => Buffer.from(b).toString('base64url'),
  dec: (s) => Buffer.from(String(s || ''), 'base64url'),
};
const INFO = Buffer.from('svb-acceso-v1');

function loadOrCreateKey(file) {
  try {
    const j = JSON.parse(fs.readFileSync(file, 'utf8'));
    const ecdh = crypto.createECDH('prime256v1');
    ecdh.setPrivateKey(b64u.dec(j.priv));
    return ecdh;
  } catch {
    const ecdh = crypto.createECDH('prime256v1'); ecdh.generateKeys();
    fs.writeFileSync(file, JSON.stringify({ priv: b64u.enc(ecdh.getPrivateKey()), created: new Date().toISOString() }), { mode: 0o600 });
    return ecdh;
  }
}

function deriveKey(ecdh, ephRaw, topic) {
  const shared = ecdh.computeSecret(ephRaw);
  return Buffer.from(crypto.hkdfSync('sha256', shared, Buffer.from(topic), INFO, 32));
}
function seal(key, aad, obj) {
  const n = crypto.randomBytes(12);
  const c = crypto.createCipheriv('aes-256-gcm', key, n); c.setAAD(Buffer.from(aad));
  const ct = Buffer.concat([c.update(JSON.stringify(obj), 'utf8'), c.final(), c.getAuthTag()]);
  return { n: b64u.enc(n), c: b64u.enc(ct) };
}
function open(key, aad, n, ct) {
  const iv = b64u.dec(n); const buf = b64u.dec(ct);
  if (iv.length !== 12 || buf.length < 17) throw new Error('mensaje corto');
  const d = crypto.createDecipheriv('aes-256-gcm', key, iv); d.setAAD(Buffer.from(aad));
  d.setAuthTag(buf.subarray(buf.length - 16));
  return JSON.parse(Buffer.concat([d.update(buf.subarray(0, buf.length - 16)), d.final()]).toString('utf8'));
}

class RemoteAccess extends EventEmitter {
  /**
   * @param {{base:string, topic:string, keyFile:string, log?:Function}} o
   * Emite 'request' (req, reply) con req = {op, q, session}; reply(obj) responde cifrado.
   */
  constructor({ base, topic, keyFile, log = () => {} }) {
    super();
    this.base = base.replace(/\/$/, ''); this.topic = topic; this.log = log;
    this.ecdh = loadOrCreateKey(keyFile);
    this.publicKey = b64u.enc(this.ecdh.getPublicKey(null, 'uncompressed'));
    this.seen = new Map(); // r:ts → vence (antirepetición)
    this.sessions = new Map(); // r → {key, exp} para respuestas diferidas (timbre)
    this.rate = []; this.listener = null;
  }
  get connected() { return !!(this.listener && this.listener.connected); }
  start() {
    this.listener = new NtfyListener({ base: this.base, topic: this.topic, log: (m) => this.log(m) });
    this.listener.on('connected', () => this.emit('connected'));
    this.listener.on('data', (p) => this._handle(p).catch((e) => this.log('acceso: ' + e.message)));
    this.listener.start();
    return this;
  }
  stop() { if (this.listener) this.listener.stop(); }
  async _handle(p) {
    if (!p || p.v !== 1 || typeof p.r !== 'string' || !/^[\w-]{16,32}$/.test(p.r) || typeof p.e !== 'string' || typeof p.c !== 'string' || p.c.length > 6000) return;
    const now = Date.now();
    let key; let req;
    try {
      const eph = b64u.dec(p.e);
      if (eph.length !== 65 || eph[0] !== 4) return;
      key = deriveKey(this.ecdh, eph, this.topic);
      req = open(key, 'svb1|req|' + p.r, p.n, p.c);
    } catch { return; } // no es para nosotros o fue alterado
    if (!req || typeof req.op !== 'string' || !Number.isFinite(req.ts) || Math.abs(now - req.ts) > 90000) return;
    // Límite global: 60 pedidos auténticos por minuto (el relevo es público)
    this.rate = this.rate.filter((t) => now - t < 60000);
    if (this.rate.length >= 60) return;
    this.rate.push(now);
    const tag = `${p.r}:${req.ts}:${req.op}`;
    for (const [k, t] of this.seen) if (t < now) this.seen.delete(k);
    if (this.seen.has(tag)) return; // repetido
    this.seen.set(tag, now + 180000);
    this.sessions.set(p.r, { key, exp: now + 15 * 60000 });
    for (const [k, s] of this.sessions) if (s.exp < now) this.sessions.delete(k);
    const reply = (obj) => this.send(p.r, { ...obj, op: req.op, re: req.ts });
    this.emit('request', { op: req.op, q: req, session: p.r }, reply);
  }
  /** Publica una respuesta cifrada a una sesión (también sirve para avisos diferidos, ej. respuesta del timbre). */
  async send(session, obj) {
    const s = this.sessions.get(session);
    if (!s) return false;
    const box = seal(s.key, 'svb1|res|' + session, { ...obj, at: Date.now() });
    return publish(this.base, `${this.topic}-${session}`, { v: 1, ...box }).catch(() => false);
  }
}

module.exports = { RemoteAccess, deriveKey, seal, open, b64u, INFO };
