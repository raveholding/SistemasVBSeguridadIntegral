# Control de acceso unificado (peatonal + vehicular)

Sistemas VB Seguridad Integral · Vincular Business · versión 2.4

Un solo núcleo de reglas, relés, seguridad y auditoría para **cualquier rubro**: comercio, gimnasio, consultorio, oficina/industria, estacionamiento y barrio/edificio. Cada punto de acceso (puerta, molinete, portón o barrera) tiene su cartel QR / sticker NFC. El usuario no instala ninguna app: abre una página web segura desde su celular.

---

## 1. Prompt mejorado (versión adaptada a este sistema)

> Esta es la versión del prompt original de «Motor Unificado de Control de Acceso» ajustada a lo que **funciona y es seguro** con la arquitectura de Sistemas VB (servidor local en el cliente + página pública + relevo). Los cambios respecto del original están explicados en la sección 2.

```text
Actuá como Arquitecto de Software Senior, Diseñador de Producto (UX/UI) y Especialista en IoT / Control
de Acceso Físico. Integrá en Sistemas VB Seguridad Integral (Vincular Business) el Motor Unificado de Control de
Acceso (Peatonal + Vehicular), reutilizable en cualquier rubro, sin apps nativas.

ARQUITECTURA (obligatoria)
- Servidor local en el cliente (Node.js, sin dependencias) = fuente de verdad: personas, reglas, tickets,
  registro y relés. Funciona sin internet para el teclado, NFC y LPR.
- Página pública del usuario (acceso.html, HTTPS en GitHub Pages o dominio propio): mobile-first.
- Comunicación celular ↔ servidor por un relevo público (ntfy) SIN abrir puertos, con cifrado de punta a
  punta: ECDH P-256 (clave pública del servidor en el QR) + HKDF-SHA256 + AES-256-GCM, marca de tiempo
  ±90 s e id único (antirepetición). El relevo nunca ve nombres, patentes ni montos.
- Puntos de acceso: type PEDESTRIAN|VEHICULAR, dir ENTRY|EXIT|BIDIRECTIONAL,
  mode GENERAL|GYM|CLINIC|STAFF|PARKING|RESIDENTIAL, geocerca lat/lng/radio (10–200 m, típico 15–25),
  relé en pulso 0,5–10 s: ESP32 SVB, Shelly Gen1/Gen2+, URL HTTP (Sonoff DIY, Tasmota, controladora de
  barrera), MQTT, o la cerradura principal; cámara asociada para foto y LPR; antipassback opcional.
- Rubros como plantillas (puntos y reglas por defecto), editables.

IDENTIDAD
- Passkeys (WebAuthn, autenticador de plataforma, userVerification "required"): huella o Face ID del
  celular. El alta se habilita con una invitación de un solo uso (8 caracteres, vence en 72 h) que genera
  el panel y se envía por WhatsApp/QR. Desafíos de un solo uso de 30 s emitidos por el servidor; se
  verifica origen, rpId, flags UP+UV, firma ECDSA/RSA y contador (detecta copias).
- Respaldo SIN biometría en el celular: PIN personal, tarjeta NFC, patente (LPR) o timbre al encargado.
  NO usar reconocimiento facial en el navegador del celular como credencial de apertura (se engaña con un
  video); el rostro solo se usa en la cámara fija de la puerta y para el personal, con consentimiento.

REGLAS (en este orden; primero se informa lo de fondo)
1 punto habilitado · 2 persona habilitada · 3 punto permitido para la persona · 4 (celular) geocerca y
precisión GPS · 5 reglas del rol: Dueño siempre; Empleado franja propia ± tolerancia (fichaje automático);
Socio cuota al día + apto físico + espera entre ingresos; Paciente turno −15/+15 min y aviso al
profesional; Residente 24 h; Abonado abono al día + capacidad; Cliente/Proveedor en horario ·
6 antipassback (no entrar dos veces sin salir; la salida nunca se bloquea).
Cada denegación devuelve un motivo humano y una acción (Renovar cuota, Pagar estadía, Llamar a recepción).

ESTACIONAMIENTO
- Eventual: QR de la entrada → patente (AA 123 BB / ABC 123) → ticket digital (id corto + token secreto de
  128 bits, guardado en el celular) → abre la barrera y saca foto. También por LPR (ticket automático) o en
  caja. Tarifa: minutos sin cargo, primera fracción, fracciones siguientes, tope diario, gracia para salir.
- Egreso: pagado y dentro de la gracia → abre; si no, muestra el monto exacto y bloquea. Pago en caja
  (efectivo/tarjeta/transferencia, con PIN del personal) o Mercado Pago: preferencia con
  external_reference = ticket y verificación por consulta a la API (sin webhooks ni puertos abiertos).
- Abonados: patente o passkey, abono al día, ocupación = tickets + abonados adentro.

UX DEL USUARIO
Una sola página, botones de 58–66 px en la zona del pulgar, números tabulares grandes, modo alto brillo
para pleno sol, pasos 1 Ubicación → 2 Validación → 3 Apertura, vibración, verde esmeralda con animación de
puerta/barrera al abrir, ámbar/rojo con explicación y botón de acción al denegar, ticket estilo boarding
pass con QR, cronómetro, monto en vivo y «Compartir comprobante». Timbre y videollamada siempre a mano.

PANEL
Pestaña «Accesos»: ocupación/capacidad, tickets con cobro y liberación, apertura manual con PIN,
personas adentro, turnos y asistencia del día, registro en vivo. Administración «Control de acceso»:
rubro, puntos (relé, geocerca con «usar mi ubicación», cámara, cartel QR, sticker NFC, prueba de relé),
reglas, tarifas, Mercado Pago, turnos, planilla de asistencia y regenerar códigos. En cada persona:
documento, teléfono, cuota/abono, apto, patentes, celulares vinculados e «Invitar su celular».

ENTREGABLES
Código del servidor + página del usuario + panel, pruebas automáticas (reglas, protocolo cifrado con
autenticador emulado, Mercado Pago simulado, navegador real con autenticador WebAuthn virtual), esquema
PostgreSQL para la versión en la nube (multi-cliente), guía de instalación del hardware y revisión de
seguridad.
```

## 2. Qué cambió respecto del prompt original y por qué

| Prompt original | Cómo quedó | Motivo |
|---|---|---|
| SaaS en la nube con PostgreSQL y React/Next.js | Servidor local en cada cliente (ya instalado) + esquema PostgreSQL listo para la nube (`docs/sql/control_acceso.sql`) | El sistema ya corre en la PC del cliente, sigue abriendo sin internet y no tiene costos de servidor. La nube queda preparada para cuando haya muchos clientes. |
| Endpoints REST públicos desde el celular | Relevo ntfy + cifrado de punta a punta | El celular del cliente usa datos móviles y no llega a la red del local. Así no se abren puertos del router y el relevo no ve datos personales. |
| `vincularbusiness.com.ar/acceso/{tenant}/{door}` | `raveholding.github.io/SistemasVBSeguridadIntegral/acceso.html?s=…&k=…&p=…` | Funciona hoy sin dominio propio. Al pasar a un subdominio por cliente (pendiente P1-b de seguridad) solo cambia la dirección; los celulares se vuelven a vincular una vez. |
| Reconocimiento facial con prueba de vida como respaldo en el celular | No se usa para abrir desde el celular | En el navegador, una foto o un video lo engañan: no es seguro para abrir una puerta. El respaldo es PIN, NFC, patente o el timbre. El rostro queda en la cámara fija de la puerta, para el personal. |
| Desafíos de 30 s | Igual (30 s, un solo uso, atados a la sesión cifrada) | — |
| Webhook de pago de Mercado Pago | Consulta de pagos por `external_reference` cada 30 s y al pedir la salida | Un webhook necesita un servidor público. La consulta funciona detrás del router del local. |
| OCR de patentes en el navegador | Patente tipeada (con formatos argentinos) + LPR de la cámara (Dahua ANPR, Frigate o cualquier motor por la API) | El OCR en el navegador es lento e impreciso con la cámara del celular; la cámara fija con ANPR es la forma profesional. |
| Bloqueo por intentos fallidos | Sin bloqueo desde el celular; aviso al dueño si hay 20 fallos en 10 min | Con el QR de la puerta, cualquiera podría bloquear a todos los socios con 5 pedidos falsos. Las invitaciones, tickets y firmas no se pueden adivinar. El teclado de la puerta sí mantiene el bloqueo. |

## 3. Arquitectura

```mermaid
flowchart LR
  C["Celular del usuario<br/>acceso.html (HTTPS)<br/>WebCrypto + passkey"] -- "pedido cifrado AES-GCM" --> N["Relevo ntfy<br/>(solo ve texto cifrado)"]
  N --> S["Servidor Sistemas VB<br/>en el local"]
  S -- "respuesta cifrada" --> N --> C
  S -- "pulso 0,5–10 s" --> R1["ESP32 / Shelly / relé HTTP / MQTT<br/>puerta · molinete · portón · barrera"]
  CAM["Cámara LPR / ANPR"] -- "patente" --> S
  S -- "preferencia y consulta de pago" --> MP["Mercado Pago (opcional)"]
  S -- "SSE" --> P["Panel: Accesos (en vivo, caja)<br/>y Control de acceso (admin)"]
  S -- "avisos" --> D["Dueños: push, WhatsApp, Telegram"]
```

**Archivos**

| Archivo | Qué hace |
|---|---|
| `server/lib/access-control.js` | Motor: rubros, puntos, reglas, tickets y tarifa, invitaciones, asistencia, turnos, antipassback, geocerca, relés |
| `server/lib/remote-access.js` | Canal cifrado celular ↔ servidor sobre el relevo (ECDH + HKDF + AES-GCM, antirepetición, límite de pedidos) |
| `server/lib/access-service.js` | Une el motor con el canal, los relés, el LPR, Mercado Pago y la API del panel |
| `server/lib/mercadopago.js` | Preferencias de pago y verificación por consulta |
| `server/lib/access.js` | Personas (ahora con socio, paciente, residente, abonado, cliente) y passkeys del celular |
| `acceso.html` | Página del usuario (peatonal, vehicular, ticket, timbre) |
| `index.html` | Pestaña «Accesos» y sección «Control de acceso» del panel |
| `docs/sql/control_acceso.sql` | Esquema PostgreSQL multi-cliente para la versión en la nube |
| `docs/INSTALACION-ACCESOS.md` | Guía de conexión eléctrica para técnicos |

Datos en el cliente: `data/access-control.json` (puntos, reglas, tickets, turnos, asistencia, invitaciones), `data/access-log.jsonl` (registro unificado), `data/access-key.json` y `data/access-channel.json` (clave y tema del canal), `data/evidence/accesos/` (fotos de ingreso/egreso). Con `SECRETS_ENCRYPT=1` el archivo de control de acceso se guarda cifrado.

## 4. Protocolo celular ↔ servidor

1. El QR del punto contiene `s` (tema del relevo), `k` (clave pública ECDH P-256 del servidor, 65 bytes), `p` (punto) y opcionalmente `i` (invitación) o `t` (ticket de caja).
2. El celular crea una clave efímera, deriva `K = HKDF-SHA256(ECDH(efímera, k), salt = s, info = "svb-acceso-v1")` y publica `{v:1, r, e, n, c}` en `s`; `c = AES-256-GCM(K, {op, ts, …})` con AAD `svb1|req|r`.
3. El servidor descarta lo que no descifra, lo viejo (±90 s) y lo repetido, responde cifrado en `s-r` con AAD `svb1|res|r`. Solo quien tiene la clave privada del servidor puede responder: nadie puede hacerse pasar por el local.

| Operación | Qué hace |
|---|---|
| `info` | Negocio, punto, horario, opciones (huella, timbre, video, estacionamiento con tarifa y lugares) y nombre de pila de la invitación |
| `challenge` | Desafío WebAuthn de 30 s (alta o ingreso) |
| `enroll` | Vincula el celular con la invitación (verifica origen, rpId, UP+UV) |
| `auth` | Firma de la passkey + ubicación → reglas → relé |
| `ring` | Timbre al encargado; la respuesta vuelve cifrada a la misma sesión |
| `ticket.in` / `ticket.get` / `ticket.pay` / `ticket.out` | Estacionamiento por hora |

## 5. API del panel

| Método | Ruta | Permiso | Descripción |
|---|---|---|---|
| GET | `/api/acc/live` | panel | Ocupación, tickets, personas adentro, turnos y asistencia del día, registro |
| GET/PUT | `/api/acc/config` | admin | Rubro, reglas, puntos con su enlace QR |
| POST | `/api/acc/points` | admin | Crear punto |
| PUT/DELETE | `/api/acc/points/{id}` | admin | Modificar / eliminar |
| POST | `/api/acc/points/{id}/open` · `/test` | PIN del personal | Apertura manual / prueba de relé (queda en el registro) |
| POST | `/api/acc/tickets` | PIN del personal | Ticket en caja `{plate, open}` (devuelve enlace para el celular) |
| POST | `/api/acc/tickets/{id}/pay` · `/exit` | PIN del personal | Cobro (efectivo/tarjeta/transferencia) / salida manual |
| GET | `/api/acc/tickets/{id}/photo?out=1` | admin | Foto de ingreso / egreso |
| GET/POST/DELETE | `/api/acc/appointments` | admin | Turnos |
| GET | `/api/acc/attendance?from=&to=&csv=1` | admin | Asistencia (planilla para Excel) |
| GET | `/api/acc/logs` | admin | Registro unificado |
| POST | `/api/acc/regenerate` | admin | Tema y clave nuevos (invalida carteles viejos) |
| POST | `/api/people/{id}/invite` | admin | Invitación para vincular el celular |
| DELETE | `/api/people/{id}/mpk?cid=` | admin | Desvincular un celular |
| POST | `/api/v1/lpr` | token *ingest* | Lectura de patente `{point \| channel, plate, confidence}` |

## 6. Seguridad

- **Relevo público:** solo ve texto cifrado y tamaños. No puede leer, modificar ni inventar respuestas. Quien tiene el QR puede mandar pedidos, pero sin passkey, invitación o token de ticket no abre nada.
- **Passkeys:** la huella nunca sale del celular; el servidor guarda solo la clave pública. Desafío de un uso de 30 s atado a la sesión cifrada; contador para detectar copias; hasta 3 celulares por persona; se desvinculan desde el panel.
- **Geocerca:** se exige estar dentro del radio del punto (con margen por la precisión del GPS). Es una capa extra: un GPS falso podría engañarla, por eso nunca reemplaza a la passkey.
- **Tickets:** token secreto de 128 bits (en el servidor solo su hash).
- **Caja y aperturas manuales:** PIN del personal, con el bloqueo por intentos del sistema; todo queda en la auditoría con quién lo hizo.
- **Antiabuso:** 60 pedidos auténticos por minuto como máximo; 20 fallos en 10 minutos avisan al dueño. **Regenerar códigos** invalida los carteles.
- **Pendiente:** dominio propio por cliente (P1-b) para que las passkeys queden atadas a un dominio exclusivo; firmware ESP32 con desafío-respuesta (P1-a).

## 7. Pruebas

```bash
cd server && npm test                       # 38 pruebas, incluye test/access-control.test.js
python3 tests/e2e_control_acceso.py         # 30 pruebas con navegador real y huella virtual
python3 tests/qr.test.py                    # QR hasta versión 20 (enlaces de acceso)
```

`access-control.test.js` simula el celular con WebCrypto (como el navegador) y un autenticador que firma con ECDSA P-256 como una huella real: alta con invitación, origen ajeno, invitación reutilizada, cuota vencida, geocerca, desafío reutilizado, contador repetido, mensajes alterados/repetidos/viejos, estacionamiento con Mercado Pago simulado, caja, LPR, abonado, desvinculación y regeneración de códigos.
`e2e_control_acceso.py` usa Chromium con el autenticador WebAuthn virtual: vincular, entrar, cuota vencida, fuera de la geocerca, timbre con respuesta, ticket, salida bloqueada, cobro en el panel y salida.

**Qué no se pudo probar acá:** el relevo real ntfy.sh, una cuenta real de Mercado Pago, relés Shelly/Sonoff físicos y celulares reales (se usaron simuladores fieles al protocolo de cada uno).
