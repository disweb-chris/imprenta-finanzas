import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';

// Una tienda de mentira: filtra y pagina como la API de WooCommerce
let pedidos = [];
let falla = false;
const tienda = http.createServer((req, res) => {
  if (falla) { res.writeHead(500); return res.end('{}'); }
  const uno = /^\/orders\/(\d+)$/.exec(req.url);
  if (uno) {
    const o = pedidos.find(p => p.id === Number(uno[1]));
    res.writeHead(o ? 200 : 404, { 'Content-Type': 'application/json' });
    return res.end(JSON.stringify(o || {}));
  }
  const q = new URL(req.url, 'http://x').searchParams;
  const estados = q.get('status').split(',');
  const lista = pedidos.filter(o => estados.includes(o.status)
    && o.date_created >= q.get('after') && o.date_created <= q.get('before'));
  const n = Number(q.get('per_page')), p = Number(q.get('page'));
  res.writeHead(200, { 'Content-Type': 'application/json' });
  res.end(JSON.stringify(lista.slice((p - 1) * n, p * n)));
});

let getVentas, getTrabajos, getCobranza, waNumero, prepararRecordatorio, registrarRecordatorio;
before(async () => {
  await new Promise(r => tienda.listen(0, '127.0.0.1', r));
  process.env.WC_URL = `http://127.0.0.1:${tienda.address().port}`;
  ({ getVentas, getTrabajos, getCobranza, waNumero, prepararRecordatorio, registrarRecordatorio } = await import('../src/tools/pedidos.js'));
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

test('resumen del mes: cuenta el último día a la noche, pasa de 100 y no suma los cobros de saldo', async () => {
  const { getResumenPedidosMes } = await import('../src/woocommerce.js');
  pedidos = [
    ...Array.from({ length: 120 }, (_, i) => pedido(i + 1, '2026-11-10')),
    pedido(200, '2026-11-30', { date_created: '2026-11-30T23:30:00' }),
    pedido(201, '2026-10-31', { date_created: '2026-10-31T23:30:00' }),
    pedido(202, '2026-12-01', { date_created: '2026-12-01T00:30:00' }),
    pedido(203, '2026-11-12', { line_items: [{ name: 'Cobro Saldo' }] }),
  ];
  const r = await getResumenPedidosMes('2026-11');
  assert.equal(r.cantidad, 121);
  assert.equal(r.total, 121000);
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

const baseFalsa = (datos = {}) => ({
  datos,
  collection: () => ({ doc: id => ({
    get: async () => ({ exists: id in datos, data: () => datos[id] }),
    set: async d => { datos[id] = d; },
  }) }),
});

test('teléfonos: los lleva al formato de WhatsApp o los rechaza', () => {
  for (const t of ['11 15-3456-7890', '011 3456-7890', '+54 9 11 3456 7890', '1134567890']) {
    assert.equal(waNumero(t), '5491134567890', t);
  }
  assert.equal(waNumero('351 15 456 7890'), '5493514567890');
  assert.equal(waNumero('1155'), null);
  assert.equal(waNumero(''), null);
});

test('recordatorio: arma mensaje y enlace sin anotar; registrar lo anota', async () => {
  const billing = { first_name: 'Ana', last_name: 'Paz', phone: '11 3456-7890' };
  pedidos = [
    pedido(1, '2026-12-10', { billing, io_pagos_historial: [{ monto: '400' }], total: '150400' }),
    pedido(2, '2026-12-10', { billing, io_pagos_historial: [{ monto: '1000' }] }),
    pedido(3, '2026-12-10', { billing, status: 'cancelled' }),
    pedido(4, '2026-12-10'),
  ];
  const db = baseFalsa();
  const r = await prepararRecordatorio(1, db);
  assert.equal(r.saldo, 150000);
  assert.match(r.texto, /^Hola Ana! .*#1\. .*\$150\.000\./);
  assert.equal(r.whatsapp, `https://wa.me/5491134567890?text=${encodeURIComponent(r.texto)}`);
  assert.equal(r.recordado, null);
  assert.deepEqual(db.datos, {});

  await registrarRecordatorio(1, db);
  assert.equal(db.datos['1'].numero, '1');
  assert.equal((await prepararRecordatorio(1, db)).recordado, db.datos['1'].fecha);

  await assert.rejects(prepararRecordatorio(2, db), /no tiene saldo/);
  await assert.rejects(registrarRecordatorio(3, db), /no tiene saldo/);
  await assert.rejects(prepararRecordatorio(4, db), /teléfono válido/);
  await assert.rejects(prepararRecordatorio(99, db), /No existe/);
});

test('si WooCommerce no responde, el error es claro', async () => {
  falla = true;
  await assert.rejects(getVentas('2026-12-16', '2026-12-16'), /No se pudo conectar con WooCommerce/);
  falla = false;
});

test('trabajos: atrasados primero, sin fecha al final y los ya entregados aparte', async () => {
  const taller = (fase, entrega, urgente) => ({ meta_data: [
    { key: '_wn_fase', value: fase }, { key: '_wn_delivery_date', value: entrega }, { key: '_io_urgente', value: urgente },
  ] });
  pedidos = [
    pedido(1, '2026-12-01'),
    pedido(2, '2026-12-10', taller('produccion', '2026-12-18', '')),
    pedido(3, '2026-12-11', { ...taller('diseno', '2026-12-14', '1'), io_pagos_historial: [{ monto: '1000' }] }),
    pedido(4, '2026-11-01', taller('entregado', '2026-11-05', '')),
    pedido(5, '2026-12-12', { ...taller('taller', '2026-12-16', ''), status: 'completed' }),
    pedido(6, '2026-12-12', { ...taller('inventada', 'mañana', ''), line_items: [{ name: 'Cobro Saldo' }] }),
  ];
  const t = await getTrabajos('2026-12-16');
  assert.deepEqual(t.trabajos.map(x => x.numero), ['3', '2', '1']);
  assert.deepEqual([t.cantidad, t.atrasados, t.para_hoy, t.sin_fecha, t.con_saldo], [3, 1, 0, 1, 2]);
  assert.deepEqual([t.trabajos[0].fase, t.trabajos[0].dias_para_entrega, t.trabajos[0].urgente, t.trabajos[0].saldo], ['Diseño', -2, true, 0]);
  assert.deepEqual([t.trabajos[2].fase, t.trabajos[2].entrega], [null, null]);
  assert.deepEqual(t.entregados_sin_cerrar.map(x => x.numero), ['4']);
});
