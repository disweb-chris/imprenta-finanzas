import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';

// Una tienda de mentira: filtra y pagina como la API de WooCommerce
let pedidos = [];
let falla = false;
const tienda = http.createServer((req, res) => {
  if (falla) { res.writeHead(500); return res.end('{}'); }
  const q = new URL(req.url, 'http://x').searchParams;
  const estados = q.get('status').split(',');
  const lista = pedidos.filter(o => estados.includes(o.status)
    && o.date_created >= q.get('after') && o.date_created <= q.get('before'));
  const n = Number(q.get('per_page')), p = Number(q.get('page'));
  res.writeHead(200, { 'Content-Type': 'application/json' });
  res.end(JSON.stringify(lista.slice((p - 1) * n, p * n)));
});

let getVentas, getCobranza;
before(async () => {
  await new Promise(r => tienda.listen(0, '127.0.0.1', r));
  process.env.WC_URL = `http://127.0.0.1:${tienda.address().port}`;
  ({ getVentas, getCobranza } = await import('../src/tools/pedidos.js'));
});
after(() => tienda.close());

const pedido = (id, fecha, extra = {}) => ({
  id, number: String(id), date_created: `${fecha}T15:00:00`, status: 'processing', total: '1000',
  billing: { first_name: 'Ana', last_name: 'Paz', phone: '1155' }, line_items: [{ name: 'Tarjetas' }],
  payment_method: 'bacs', refunds: [], ...extra,
});

test('ventas: suma por día, separa lo cobrado y no duplica los cobros de saldo', async () => {
  pedidos = [
    pedido(1, '2026-12-15', { io_pagos_historial: [{ monto: '400' }] }),
    pedido(2, '2026-12-16', { payment_method: 'woo-mercado-pago', payment_method_title: 'Mercado Pago', date_paid: 'x' }),
    pedido(3, '2026-12-16', { line_items: [{ name: 'Cobro Saldo' }] }),
    pedido(4, '2026-12-16', { status: 'pending' }),
    pedido(5, '2026-12-14'),
  ];
  const v = await getVentas('2026-12-15', '2026-12-16');
  assert.equal(v.cantidad, 2);
  assert.equal(v.vendido, 2000);
  assert.equal(v.cobrado, 1400);
  assert.equal(v.cobros_de_saldo_excluidos, 1);
  assert.deepEqual(v.por_dia.map(d => [d.fecha, d.vendido]), [['2026-12-15', 1000], ['2026-12-16', 1000]]);
});

test('ventas: trae más de 100 pedidos y recorta solo el listado', async () => {
  pedidos = Array.from({ length: 230 }, (_, i) => pedido(i + 1, '2026-12-16'));
  const v = await getVentas('2026-12-16', '2026-12-16');
  assert.equal(v.cantidad, 230);
  assert.equal(v.pedidos.length, 50);
  assert.equal(v.hay_mas, true);
});

test('ventas: rechaza fechas al revés, inexistentes o períodos largos', async () => {
  await assert.rejects(getVentas('2026-12-16', '2026-12-15'), /posterior/);
  await assert.rejects(getVentas('2026-02-30', '2026-03-01'), /no existe/);
  await assert.rejects(getVentas('2026-01-01', '2026-12-16'), /92 días/);
});

test('cobranza: señas y pendientes con saldo, del más viejo al más nuevo y sin teléfonos', async () => {
  pedidos = [
    pedido(1, '2026-12-10', { io_pagos_historial: [{ monto: '400' }] }),
    pedido(2, '2026-10-01', { status: 'completed' }),
    pedido(3, '2026-12-01', { io_pagos_historial: [{ monto: '1000' }] }),
    pedido(4, '2026-12-01', { status: 'cancelled' }),
    pedido(5, '2026-11-24', { status: 'pending', refunds: [{ total: '-1000' }] }),
    pedido(6, '2026-05-31'),
  ];
  const c = await getCobranza('2026-12-16', { 2: { fecha: '2026-12-01T10:00:00Z' } });
  assert.deepEqual(c.filas.map(f => [f.id, f.saldo, f.tramo]), [[2, 1000, '60+'], [1, 600, '0-15']]);
  assert.equal(c.total, 1600);
  assert.equal(c.vencido, 1000);
  assert.equal(c.entregados_n, 1);
  assert.equal(c.filas[0].recordado, '2026-12-01T10:00:00Z');
  assert.ok(!JSON.stringify(c).includes('1155'));
});

test('si WooCommerce no responde, el error es claro', async () => {
  falla = true;
  await assert.rejects(getVentas('2026-12-16', '2026-12-16'), /No se pudo conectar con WooCommerce/);
  falla = false;
});
