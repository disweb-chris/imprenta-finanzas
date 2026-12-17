import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';

let responder, visto;
const web = http.createServer((req, res) => {
  let cuerpo = '';
  req.on('data', d => { cuerpo += d; });
  req.on('end', () => {
    visto = { metodo: req.method, url: req.url, auth: req.headers.authorization, cuerpo: cuerpo && JSON.parse(cuerpo) };
    const [codigo, datos] = responder;
    res.writeHead(codigo, { 'Content-Type': 'application/json' });
    res.end(JSON.stringify(datos));
  });
});

let wc;
before(async () => {
  await new Promise(r => web.listen(0, '127.0.0.1', r));
  process.env.WC_URL = `http://127.0.0.1:${web.address().port}/wp-json/wc/v3`;
  process.env.WC_CONSUMER_KEY = 'ck';
  process.env.WC_CONSUMER_SECRET = 'cs';
  wc = await import('../src/woocommerce.js');
});
after(() => web.close());

test('retiros: consulta y anota en la ruta del plugin, con la clave', async () => {
  responder = [200, { encargos: 3 }];
  assert.equal((await wc.traerRetiros()).encargos, 3);
  assert.equal(visto.url, '/wp-json/wc-io-proveedores/v1/retiros');
  assert.ok(visto.auth.startsWith('Basic '));
  responder = [200, { ok: true }];
  await wc.anotarRetiro(9099, 'ab12', { accion: 'retirado', recibido: '2026-12-15' });
  assert.equal(visto.metodo, 'POST');
  assert.equal(visto.url, '/wp-json/wc-io-proveedores/v1/retiros/9099/ab12');
  assert.deepEqual(visto.cuerpo, { accion: 'retirado', recibido: '2026-12-15' });
});

test('retiros: los errores dicen qué hacer', async () => {
  responder = [404, { code: 'rest_no_route', message: 'x' }];
  await assert.rejects(wc.traerRetiros(), /Falta instalar IO Proveedores/);
  responder = [401, { code: 'woocommerce_rest_authentication_error', message: 'x' }];
  await assert.rejects(wc.anotarRetiro(1, 'a', { accion: 'listo' }), /solo lectura/);
  responder = [400, { code: 'io_prov_fechas', message: 'La fecha no puede ser futura.' }];
  await assert.rejects(wc.anotarRetiro(1, 'a', { accion: 'listo' }), /futura/);
});
