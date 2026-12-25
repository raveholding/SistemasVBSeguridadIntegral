"""
Control de acceso unificado de punta a punta, con navegador real y huella virtual (autenticador WebAuthn de Chromium):
  - socio de gimnasio: invitación → vincular celular con huella → entrar → cuota vencida (mensaje y acción);
  - timbre desde la página de acceso y respuesta desde el panel (canal cifrado);
  - estacionamiento: cliente por hora saca ticket, ticket digital con QR y cronómetro, salida bloqueada hasta pagar,
    cobro en caja y salida; monitoreo en vivo y configuración en el panel.

Uso:  python3 tests/e2e_control_acceso.py      (requiere Node.js y Playwright)
"""
import json, os, socket, subprocess, sys, tempfile, threading, time
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
from urllib.request import Request, urlopen
from datetime import date, timedelta
from playwright.sync_api import sync_playwright

ROOT = os.path.dirname(os.path.dirname(os.path.abspath(__file__)))
SHOTS = os.path.join(ROOT, 'tests', 'screenshots'); os.makedirs(SHOTS, exist_ok=True)
ok = []
def check(name, cond, extra=''):
    ok.append((name, bool(cond))); print(('  ✔' if cond else '  ✘'), name, '' if cond else extra)
def free_port():
    s = socket.socket(); s.bind(('127.0.0.1', 0)); p = s.getsockname()[1]; s.close(); return p

NPORT = free_port()
ntfy = subprocess.Popen(['node', os.path.join(ROOT, 'server', 'test', 'fake-ntfy.js'), str(NPORT)], stdout=subprocess.PIPE, text=True)
ntfy.stdout.readline()
NTFY = f'http://127.0.0.1:{NPORT}'

relay_calls = []
class Relay(BaseHTTPRequestHandler):
    def _ok(self):
        relay_calls.append(self.path); self.send_response(200); self.send_header('Content-Type', 'application/json'); self.end_headers(); self.wfile.write(b'{"ok":true}')
    do_GET = do_POST = _ok
    def log_message(self, *a): pass
rs = ThreadingHTTPServer(('127.0.0.1', 0), Relay); threading.Thread(target=rs.serve_forever, daemon=True).start()
RELAY = f'http://127.0.0.1:{rs.server_address[1]}'

PORT = free_port(); BASE = f'http://localhost:{PORT}'
data = tempfile.mkdtemp(prefix='svb-e2e-acc-')
env = dict(os.environ, PORT=str(PORT), HOST='127.0.0.1', DATA_DIR=data, SVB_ENV_FILE=os.path.join(data, '.env'), GO2RTC_DISABLED='1', WIZARD_AUTO='0',
           NTFY_URL=NTFY, TELEGRAM_POLL='0', ESP32_URL=RELAY, ESP32_TOKEN='tok', DOORBELL_COOLDOWN='0', DOORBELL_WHATSAPP='5493874000000',
           ACCESS_PAGE=f'{BASE}/acceso.html', ACCESS_ORIGINS=BASE, DOORBELL_PAGE=f'{BASE}/timbre.html')
srv = subprocess.Popen(['node', os.path.join(ROOT, 'server', 'server.js')], env=env, stdout=subprocess.PIPE, stderr=subprocess.STDOUT, text=True)
A = {'X-Admin-Pin': '1234', 'Content-Type': 'application/json'}
def api(method, path, body=None, headers=A):
    req = Request(BASE + path, method=method, data=json.dumps(body).encode() if body is not None else None, headers=headers)
    try:
        with urlopen(req, timeout=10) as r: return json.loads(r.read() or b'null')
    except Exception as e:
        return {'error': str(e), 'body': getattr(e, 'read', lambda: b'')().decode() if hasattr(e, 'read') else ''}
for _ in range(60):
    try: urlopen(BASE + '/api/health', timeout=1); break
    except Exception: time.sleep(0.25)
time.sleep(1.2)
day = lambda d: (date.today() + timedelta(days=d)).isoformat()
LAT, LNG = -24.7821, -65.4232

try:
    print('[1] Configuración del rubro (gimnasio)')
    api('PUT', '/api/acc/config', {'template': 'gimnasio', 'replacePoints': True, 'rules': {'gym': {'cooldownMin': 0}}})
    cfg = api('GET', '/api/acc/config')
    check('Canal del celular conectado al relevo', cfg['remote']['connected'])
    mol = cfg['points'][0]
    api('PUT', f"/api/acc/points/{mol['id']}", {'geo': {'lat': LAT, 'lng': LNG, 'radius': 25}})
    socio = api('POST', '/api/people', {'name': 'Ana Pérez', 'role': 'Socio'})
    api('PUT', f"/api/people/{socio['id']}", {'paidUntil': day(30), 'phone': '+5493874111111'})
    inv = api('POST', f"/api/people/{socio['id']}/invite", {'point': mol['id']})
    check('Invitación con enlace al acceso', inv.get('url', '').startswith(f'{BASE}/acceso.html?s=svb-acc-') and '&i=' in inv['url'], inv)

    with sync_playwright() as p:
        b = p.chromium.launch()
        errors = []
        phone = b.new_context(viewport={'width': 390, 'height': 844}, is_mobile=True, has_touch=True, geolocation={'latitude': LAT + 0.00005, 'longitude': LNG, 'accuracy': 10}, permissions=['geolocation'])
        pg = phone.new_page(); pg.on('pageerror', lambda e: errors.append(str(e)))
        cdp = phone.new_cdp_session(pg)
        cdp.send('WebAuthn.enable')
        cdp.send('WebAuthn.addVirtualAuthenticator', {'options': {'protocol': 'ctap2', 'transport': 'internal', 'hasResidentKey': True, 'hasUserVerification': True, 'isUserVerified': True, 'automaticPresenceSimulation': True}})

        print('[2] Socio: activar acceso con huella y entrar')
        pg.goto(inv['url'])
        pg.wait_for_selector('#aEnroll', timeout=15000)
        check('Saludo con el nombre de la invitación', 'Hola, Ana' in pg.inner_text('#main'))
        check('Muestra el punto de acceso', 'Molinete de ingreso' in pg.inner_text('#main'))
        pg.screenshot(path=os.path.join(SHOTS, 'acc-01-invitacion.png'))
        pg.click('#aEnroll')
        pg.wait_for_function("document.querySelector('#res').classList.contains('ok')", timeout=15000)
        check('Celular vinculado con huella', 'Listo, Ana' in pg.inner_text('#resT'))
        people = api('GET', '/api/people')['people']
        check('El panel ve el celular vinculado', any(x['id'] == socio['id'] and len(x['mpk']) == 1 for x in people))
        n_relay = len(relay_calls)
        pg.click("#resA >> text=Entrar ahora")
        pg.wait_for_function("document.querySelector('#res').classList.contains('ok') && document.querySelector('#resT').textContent.includes('Bienvenido')", timeout=15000)
        check('Entra con huella: «Bienvenido/a, Ana»', True)
        time.sleep(0.3)
        check('Se acciona el relé', len(relay_calls) > n_relay and relay_calls[-1].startswith('/open?ms='), relay_calls[-3:])
        pg.screenshot(path=os.path.join(SHOTS, 'acc-02-entrada-ok.png'))

        print('[3] Cuota vencida: mensaje humano + acción')
        api('PUT', f"/api/people/{socio['id']}", {'paidUntil': day(-2)})
        pg.goto(inv['url'].split('&i=')[0])
        pg.wait_for_selector('#aAuth', timeout=15000)
        check('Recuerda el celular vinculado («Entrar con huella · Ana»)', 'Ana' in pg.inner_text('#aAuth'))
        pg.click('#aAuth')
        pg.wait_for_function("document.querySelector('#res').classList.contains('warn')", timeout=15000)
        check('Explica la cuota vencida', 'cuota venció' in pg.inner_text('#resP'))
        check('Botón «Renovar cuota» por WhatsApp', pg.locator('#resA a', has_text='Renovar cuota').count() == 1)
        pg.screenshot(path=os.path.join(SHOTS, 'acc-03-cuota-vencida.png'))
        pg.click("#resA >> text=Volver")

        print('[4] Fuera de la geocerca')
        api('PUT', f"/api/people/{socio['id']}", {'paidUntil': day(30)})
        phone.set_geolocation({'latitude': LAT + 0.02, 'longitude': LNG, 'accuracy': 10})
        pg.click('#aAuth')
        pg.wait_for_function("document.querySelector('#res').classList.contains('warn')", timeout=15000)
        check('Rechaza si no está en la puerta', 'estás a' in pg.inner_text('#resP'), pg.inner_text('#resP'))
        pg.click("#resA >> text=Volver")
        phone.set_geolocation({'latitude': LAT, 'longitude': LNG, 'accuracy': 10})

        print('[5] Timbre desde la página de acceso, respuesta desde el panel')
        panel = b.new_context(viewport={'width': 1366, 'height': 820})
        pp = panel.new_page(); pp.on('pageerror', lambda e: errors.append('panel: ' + str(e)))
        pp.goto(BASE + '/?consola'); pp.wait_for_function('window.SVB && SVB.net && SVB.net.online', timeout=15000)
        time.sleep(1.5)
        pg.click('#aRing'); pg.click(".chip[data-m='Proveedor']"); pg.fill('#rname', 'Coca-Cola')
        pg.click('#rgo')
        pg.wait_for_function("document.querySelector('#resT').textContent.includes('Timbre enviado')", timeout=15000)
        pp.wait_for_selector('#ringOv.show', timeout=15000)
        check('Suena en el panel con nombre y motivo', 'Coca-Cola' in pp.inner_text('#ringWho'))
        pp.click("#ringOv [data-reply='voy']")
        pg.wait_for_function("document.querySelector('#resT').textContent.includes('Ya voy')", timeout=15000)
        check('La respuesta llega al celular por el canal cifrado', True)
        pg.click("#resA >> text=Volver")

        print('[6] Estacionamiento: ticket, salida bloqueada, cobro en caja, salida')
        api('PUT', '/api/acc/config', {'template': 'estacionamiento', 'replacePoints': True, 'rules': {'parking': {'capacity': 20, 'tariff': {'freeMin': 0, 'firstMin': 60, 'firstPrice': 2500, 'stepMin': 30, 'stepPrice': 900, 'dayMax': 0, 'graceMin': 15}}}})
        cfg = api('GET', '/api/acc/config')
        ent, sal = cfg['points']
        api('PUT', f"/api/acc/points/{ent['id']}", {'relay': {'kind': 'shelly', 'url': RELAY}, 'camera': 0})
        api('PUT', f"/api/acc/points/{sal['id']}", {'relay': {'kind': 'http', 'url': f'{RELAY}/barrera-salida'}, 'camera': 0})
        cfg = api('GET', '/api/acc/config')
        link_in = next(x for x in cfg['points'] if x['id'] == ent['id'])['link']
        link_out = next(x for x in cfg['points'] if x['id'] == sal['id'])['link']
        car = b.new_context(viewport={'width': 390, 'height': 844}, is_mobile=True, has_touch=True)
        cp = car.new_page(); cp.on('pageerror', lambda e: errors.append('auto: ' + str(e)))
        cp.goto(link_in)
        cp.wait_for_selector('#plate', timeout=15000)
        check('Entrada muestra lugares libres y tarifa', '20 lugares libres' in cp.inner_text('#main') and '$2.500' in cp.inner_text('#main'), cp.inner_text('#main'))
        cp.screenshot(path=os.path.join(SHOTS, 'acc-04-entrada-vehicular.png'))
        cp.fill('#plate', 'ae 456 kl'); n_relay = len(relay_calls)
        cp.click('#aTk')
        cp.wait_for_function("document.querySelector('#res').classList.contains('ok')", timeout=15000)
        check('Barrera abierta al sacar ticket', 'Barrera abierta' in cp.inner_text('#resT'))
        time.sleep(0.3)
        check('Pulso al Shelly de la entrada', any(c.startswith('/relay/0?turn=on&timer=2') for c in relay_calls[n_relay:]), relay_calls[n_relay:])
        cp.click("#resA >> text=Volver")
        cp.wait_for_selector('.ticket', timeout=15000)
        check('Ticket digital con patente', 'AE 456 KL' in cp.inner_text('.ticket'))
        check('QR del ticket dibujado', cp.evaluate("(() => { const c = document.querySelector('#tkQR'); const d = c.getContext('2d').getImageData(0,0,c.width,c.height).data; let k=0; for (let i=0;i<d.length;i+=4) if (d[i]<50) k++; return k > 1000; })()"))
        time.sleep(1.2)
        check('Cronómetro corriendo', cp.inner_text('#tkT') == '00:00')
        cp.screenshot(path=os.path.join(SHOTS, 'acc-05-ticket.png'))
        tickets = api('GET', '/api/acc/live', headers={})['parking']['tickets']
        tk = next(t for t in tickets if t['plate'] == 'AE456KL')
        check('El playón ve el ticket en vivo', tk['status'] == 'ACTIVE')
        # salida sin pagar
        cp.goto(link_out)
        cp.wait_for_selector('#aOut', timeout=15000)
        cp.click('#aOut')
        cp.wait_for_function("document.querySelector('#res').classList.contains('warn')", timeout=15000)
        check('Salida bloqueada con monto exacto', '$2.500' in cp.inner_text('#resP'), cp.inner_text('#resP'))
        cp.screenshot(path=os.path.join(SHOTS, 'acc-06-salida-pendiente.png'))
        cp.click("#resA >> text=Volver")

        print('[7] Panel: monitoreo en vivo, cobro en caja y configuración')
        pp.reload(); pp.wait_for_function('window.SVB && SVB.net && SVB.net.online', timeout=15000)
        pp.click(".tab[data-view='acc']")
        pp.wait_for_selector('#accLive .tkrow', timeout=10000)
        check('Pestaña «Accesos»: ocupación y tickets', 'AE 456 KL' in pp.inner_text('#accLive') and '1 / 20' in pp.inner_text('#accLive'), pp.inner_text('#accLive')[:300])
        pp.click(f"#accLive [data-tkpay='{tk['id']}']")
        for d in '2580': pp.click(f"#adminKeys .key[data-k='{d}']")
        pp.click("#adminKeys .key[data-k='OK']")
        pp.wait_for_function(f"document.querySelector('#accLive').innerText.includes('PAGADO')", timeout=10000)
        check('Cobro en caja con PIN', True)
        pp.screenshot(path=os.path.join(SHOTS, 'acc-07-panel-accesos.png'))
        n_relay = len(relay_calls); cp.click('#aOut')
        cp.wait_for_function("document.querySelector('#res').classList.contains('ok')", timeout=15000)
        check('Pagado: abre la barrera de salida', 'Buen viaje' in cp.inner_text('#resT'))
        time.sleep(0.3)
        check('Pulso al relé HTTP de la salida', any(c.startswith('/barrera-salida') for c in relay_calls[n_relay:]))
        pp.wait_for_function("document.querySelector('#accLive').innerText.includes('salida') || document.querySelector('#accLive').innerText.includes('Salida')", timeout=10000)
        check('El registro en vivo muestra la salida', True)
        # Configuración en administración
        pp.click('#btnAdmin')
        for d in '1234': pp.click(f"#adminKeys .key[data-k='{d}']")
        pp.click("#adminKeys .key[data-k='OK']")
        pp.wait_for_selector('#adminOv.show', timeout=8000)
        pp.click("[data-go='acceso']")
        pp.wait_for_selector('#accCfg .accpt', timeout=10000)
        check('Administración: puntos de acceso y rubro', pp.locator('#accCfg .accpt').count() == 2 and 'Estacionamiento' in pp.inner_text('#accCfg'))
        pp.screenshot(path=os.path.join(SHOTS, 'acc-08-admin-control-acceso.png'), full_page=True)
        with pp.expect_popup() as pop: pp.locator('#accCfg [data-acp="poster"]').first.click()
        poster = pop.value; poster.wait_for_load_state()
        check('Cartel QR imprimible del punto', 'Escaneá' in poster.content())
        poster.close()
        real = [e for e in errors if 'favicon' not in e]
        check('Sin errores de JavaScript', not real, real[:3])
        b.close()
finally:
    srv.terminate(); ntfy.terminate(); rs.shutdown()
    try: out = srv.communicate(timeout=3)[0]
    except Exception: out = ''
    if any(not r for _, r in ok): print('--- servidor ---\n' + (out or '')[-2500:])

print(f"\nRESULTADO: {sum(r for _, r in ok)}/{len(ok)} pruebas OK")
sys.exit(0 if all(r for _, r in ok) else 1)
