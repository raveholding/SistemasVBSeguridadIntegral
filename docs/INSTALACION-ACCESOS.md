# Instalación del hardware de control de acceso

Guía para técnicos · Sistemas VB Seguridad Integral · Vincular Business

> **Seguridad eléctrica primero.** Trabajar sin tensión. La barrera, el portón y la cerradura conservan siempre **sus propias protecciones** (fotocélula, lazo, sensor de esfuerzo). El relé del sistema solo **da la orden de abrir**: nunca puentear seguridades ni alimentar el motor desde el relé.

## 1. Esquema general

```mermaid
flowchart LR
  UPS["UPS 12 V / 220 V<br/>(router, PC, relés, cerradura)"] --- RT["Router WiFi del local"]
  RT --- PC["PC / mini-PC<br/>servidor Sistemas VB"]
  RT -. WiFi .- R1["Relé WiFi en pulso<br/>(ESP32 SVB / Shelly / Sonoff)"]
  R1 -- "contacto seco NA–COM<br/>pulso 0,5–5 s" --> CTRL["Placa de la barrera / portón<br/>entrada OPEN / PULSADOR"]
  R1 -- "NC o NA según cerradura" --> LOCK["Cerradura eléctrica / electroimán 12 V"]
  CTRL --- FOTO["Fotocélula + lazo magnético<br/>(antiaplastamiento, de la barrera)"]
  REX["Pulsador interior<br/>Request-to-Exit"] --> LOCK
  CAM["Cámara LPR (opcional)"] --- RT
```

## 2. Barrera vehicular o portón (contacto seco)

1. Ubicar en la placa de la barrera la entrada **OPEN / START / PULSADOR / PEATONAL** (la misma donde va el pulsador o el receptor del control remoto) y su **COM / GND**.
2. Conectar el relé del sistema en **NA (normalmente abierto) y COM** a esos dos bornes: el relé **cierra el contacto** durante el pulso, igual que alguien apretando el pulsador.
3. Pulso recomendado: **1 a 2 s** (Control de acceso → punto → *Pulso*). La barrera cierra sola por su temporizador o al pasar el auto por el lazo/fotocélula.
4. **Lazo magnético / fotocélula:** se conectan a la placa de la barrera, no al relé. Verificar que la barrera **no baje** con un auto debajo antes de entregar.
5. En Sistemas VB: tipo *Vehicular*, sentido *Ingreso* o *Egreso*, reglas *Estacionamiento* o *Residencial*.

## 3. Puerta peatonal o molinete

| Cerradura | Conexión al relé | Sin energía |
|---|---|---|
| Cerradero / cerradura eléctrica de pestillo (tipo Kallay) | **NA–COM** en serie con su fuente 12 V | Queda trabada (*fail-secure*) |
| Electroimán (traba con energía) | **NC–COM** en serie con su fuente 12 V | Se abre (*fail-safe*): obligatorio en salidas de emergencia |
| Molinete con entrada de libre paso | **NA–COM** a la entrada *paso / libre* de su placa | Según el molinete |

- **Diodo 1N4007 en paralelo** con la bobina de la cerradura (banda hacia +) para proteger el relé.
- **Pulsador interior Request-to-Exit:** en paralelo con el relé (NA) para abrir desde adentro sin sistema; en electroimanes, en serie con la alimentación (NC). El ESP32 SVB además acepta un pulsador en GPIO 25.
- **Sensor magnético de puerta** (opcional) en GPIO 27 del ESP32 SVB: informa puerta abierta/cerrada.
- Pulso recomendado: **3 s** en puertas, **1 s** en molinetes.

## 4. Relés compatibles

| Relé | Configuración en el panel | Notas |
|---|---|---|
| **ESP32 + relé (firmware SVB)** | *Cerradura principal* o *Otra placa ESP32 SVB* + dirección + clave | Se vincula solo desde Configuración → Cerradura. Recomendado. |
| **Shelly 1 / 1PM (Gen1)** | *Shelly Gen1* + `http://IP` (+ usuario:clave si tiene) | Contacto **seco** en Shelly 1. Configurar "Auto-off" no hace falta: el sistema manda el tiempo. |
| **Shelly Plus 1 / Pro (Gen2+)** | *Shelly Plus / Pro* + `http://IP` | Usa `Switch.Set` con `toggle_after`. |
| **Sonoff en modo DIY / Tasmota** | *Relé por URL* + ej. `http://IP/cm?cmnd=Backlog%20Power%20On%3BDelay%20{s}0%3BPower%20Off` | `{s}` = segundos, `{ms}` = milisegundos. Sonoff original: activar "Inching" en eWeLink. |
| **MQTT (Tasmota, ESPHome, Home Assistant)** | *MQTT* + tema (ej. `cmnd/porton/POWER`) + carga `ON` | Requiere MQTT configurado en Integraciones. |

Siempre: IP fija para el relé (reserva DHCP en el router) y **Probar relé** desde Control de acceso antes de irse.

## 5. Cámara de patentes (LPR, opcional)

- Cámara con ANPR (Dahua ITC / serie con "Plate Recognition", Hikvision ANPR) apuntando al carril, a 3–6 m, ángulo menor a 30°, con IR.
- Asociar el **canal de la cámara** al punto vehicular (*Cámara* en el punto). Las lecturas llegan por los eventos del grabador Dahua, por Frigate (MQTT) o por `POST /api/v1/lpr` con un token *ingest*.
- Abonados y residentes: cargar sus patentes en su ficha. Estacionamiento: con "emitir ticket automáticamente", la lectura en la entrada crea el ticket y abre.

## 6. Geocerca

Parado frente al acceso con el celular o la tablet: Control de acceso → punto → **📍 Usar mi ubicación** → Guardar. Radio recomendado **20–25 m** (más si el GPS del lugar es malo, ej. subsuelos: en ese caso desactivar la geocerca y confiar en la huella).

## 7. Energía y respaldo

- **UPS** para router, PC/mini-PC, relés y fuente de la cerradura (mínimo 30 minutos).
- La barrera debe tener su **desbloqueo manual** a mano del personal.
- Si se corta internet: el teclado, NFC, LPR y la caja siguen funcionando en la red local; el ingreso por celular y los avisos vuelven solos al volver internet.

## 8. Checklist de entrega

- [ ] Cada punto abre con **Probar relé** y con una persona de prueba desde el celular.
- [ ] Barrera: no baja con un auto debajo (lazo/fotocélula).
- [ ] Electroimán en salida de emergencia: se abre al cortar la energía.
- [ ] Carteles QR impresos y pegados (y stickers NFC grabados) en cada punto.
- [ ] Geocerca cargada parado en cada acceso.
- [ ] Tarifa y capacidad del estacionamiento revisadas con el dueño.
- [ ] Dueños con avisos al celular funcionando (Configuración → Avisos → prueba).
- [ ] PINs propios (no los de fábrica) y contraseña del panel.
