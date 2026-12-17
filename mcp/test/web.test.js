import { test } from 'node:test';
import assert from 'node:assert/strict';
import { registerAllTools } from '../src/tools/index.js';

const registrar = () => {
  const t = {};
  registerAllTools({ tool: (nombre, _d, _e, _t, fn) => { t[nombre] = fn; } });
  return t;
};

// El día del cambio a la web, lo que usa Claude tiene que seguir llamándose igual
test('con IO Finanzas no falta ninguna herramienta de las que hay con Firebase', () => {
  delete process.env.IO_FINANZAS_URL;
  const firebase = Object.keys(registrar());
  process.env.IO_FINANZAS_URL = 'https://tienda.test/';
  process.env.IO_FINANZAS_CLAVE = 'clave';
  const web = Object.keys(registrar());
  assert.deepEqual(firebase.filter(n => !web.includes(n)), []);
});

test('los recordatorios por la web: preparar lee y registrar escribe', async () => {
  const pedidos = [];
  const real = globalThis.fetch;
  globalThis.fetch = async (url, o) => {
    pedidos.push(`${o.method} ${new URL(url).pathname}`);
    return new Response('{"ok":true}', { status: 200 });
  };
  try {
    const t = registrar();
    await t.preparar_recordatorio_cobro({ id: 7 });
    await t.registrar_recordatorio_cobro({ id: 7 });
  } finally { globalThis.fetch = real; }
  const ruta = '/wp-json/io-finanzas/v1/mcp/cobranza/7/recordatorio';
  assert.deepEqual(pedidos, [`GET ${ruta}`, `POST ${ruta}`]);
});
