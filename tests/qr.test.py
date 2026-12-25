"""Verifica que el codificador QR propio genere códigos legibles (OpenCV) en todas las versiones 1-10."""
import json, subprocess, sys, os
import numpy as np
import cv2

HERE = os.path.dirname(os.path.abspath(__file__))
samples = ["SVB", "SVB1|482913|2026-11-02T10:00", "https://negocio.local:8080/?modo=puerta",
           "SVB1|123456|2026-12-31T23:59|Proveedor Coca-Cola Distribuidora Norte",
           "x" * 60, "y" * 90, "z" * 120, "w" * 150, "Ñandú áéíóú " * 10,
           "SVB1|" + "|".join(f"Pase{i:03d}-NegocioSalta" for i in range(7)),
           # enlace real de un punto de acceso (con clave pública del servidor e invitación): ~225 bytes
           "https://raveholding.github.io/SistemasVBSeguridadIntegral/acceso.html?s=svb-acc-0123456789abcdef01234567&k=BKw1n2qLx7_3hPj8Yc0Zr4uV9tWm6sGd5eFa1bHk2Ji3Ol4Pn5Qo6Rq7Sp8Tr9Us0Vt1Wu2Xv3Yw4Zx5Ay6Bz7Ca8Db9Ec0Fd1Ge2Hf3&p=p1a2b3c4d&n=Almac%C3%A9n%20Rave&i=ABCD2345",
           "T" * 300, "U" * 420, "V" * 520, "W" * 640]
js = f"""
const {{ qrEncode }} = require({json.dumps(os.path.join(HERE, 'qr-encoder.js'))});
const s = {json.dumps(samples)};
console.log(JSON.stringify(s.map(t => qrEncode(t))));
"""
out = json.loads(subprocess.check_output(["node", "-e", js]))
det = cv2.QRCodeDetector()
try:
    wechat = cv2.wechat_qrcode_WeChatQRCode()
except Exception:
    wechat = None
fails = 0
for text, q in zip(samples, out):
    m = np.array(q["modules"], dtype=np.uint8)
    img = np.where(m == 1, 0, 255).astype(np.uint8)
    img = np.pad(img, 4, constant_values=255)
    img = cv2.resize(img, None, fx=10, fy=10, interpolation=cv2.INTER_NEAREST)
    val, _, _ = det.detectAndDecode(img)
    if val != text and wechat is not None:  # el detector estándar falla con algunos contenidos densos
        r, _ = wechat.detectAndDecode(cv2.resize(img, None, fx=0.6, fy=0.6, interpolation=cv2.INTER_NEAREST))
        val = r[0] if r else val
    ok = val == text
    fails += not ok
    print(f"v{q['version']:>2} {'OK ' if ok else 'FAIL'} {text[:40]!r} -> {val[:40]!r}")
sys.exit(1 if fails else 0)
