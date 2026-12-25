#!/usr/bin/env node
'use strict';
/**
 * Mantiene index.html como archivo único autosuficiente:
 * inserta el codificador QR (tests/qr-encoder.js) y el firmware ESP32 (firmware/…/*.ino)
 * entre sus marcadores. Uso: node tools/embed.js   |   node tools/embed.js --check
 */
const fs = require('fs');
const path = require('path');
const ROOT = path.resolve(__dirname, '..');
const htmlPath = path.join(ROOT, 'index.html');
const html = fs.readFileSync(htmlPath, 'utf8');

const qr = fs.readFileSync(path.join(ROOT, 'tests', 'qr-encoder.js'), 'utf8')
  .replace(/\nif \(typeof module[^\n]*\n?/, '\n').trim();
const fw = fs.readFileSync(path.join(ROOT, 'firmware', 'esp32_cerradura', 'esp32_cerradura.ino'), 'utf8').trim();
if (fw.includes('</script')) throw new Error('El firmware no puede contener </script');

const out = html
  .replace(/\/\*@@QR_BEGIN\*\/[\s\S]*?\/\*@@QR_END\*\//, () => `/*@@QR_BEGIN*/\n${qr}\n/*@@QR_END*/`)
  .replace(/<!--@@FW_BEGIN-->[\s\S]*?<!--@@FW_END-->/, () => `<!--@@FW_BEGIN--><script type="text/plain" id="fw-src">${fw}\n</script><!--@@FW_END-->`);

// La página de acceso del celular también lleva el codificador QR (ticket digital)
const accPath = path.join(ROOT, 'acceso.html');
const acc = fs.readFileSync(accPath, 'utf8');
const accOut = acc.replace(/\/\*@@QR_BEGIN\*\/[\s\S]*?\/\*@@QR_END\*\//, () => `/*@@QR_BEGIN*/\n${qr}\n/*@@QR_END*/`);

if (process.argv.includes('--check')) {
  if (out !== html || accOut !== acc) { console.error('index.html o acceso.html desactualizados: ejecutar node tools/embed.js'); process.exit(1); }
  console.log('index.html y acceso.html sincronizados');
} else {
  fs.writeFileSync(htmlPath, out);
  fs.writeFileSync(accPath, accOut);
  console.log('index.html y acceso.html actualizados');
}
