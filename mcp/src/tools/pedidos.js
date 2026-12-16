import { z } from 'zod';
import { getDb } from '../firebase.js';
import { fechaSchema, hoyStr, ahora, respuesta, conErrores, USUARIO, LECTURA } from '../comun.js';
import { traerPedidos, traerPedido, esPedidoCobroSaldo, saldoPedido } from '../woocommerce.js';

const DIA = 86400000;
const MAX_DIAS = 92;
const MAX_PEDIDOS = 50;

// Cobranza: mismas reglas que la pantalla de la app (src/views/Cobranza.jsx)
const MESES_ATRAS = 6;
const DIAS_VENCIDO = 30;
const ESTADOS_COBRANZA = ['pending', 'processing', 'completed', 'on-hold'];

const aUTC = (fecha) => {
  const ms = Date.parse(`${fecha}T00:00:00Z`);
  if (Number.isNaN(ms) || new Date(ms).toISOString().slice(0, 10) !== fecha) {
    throw new Error(`La fecha ${fecha} no existe`);
  }
  return ms;
};
const diasEntre = (desde, hasta) => Math.round((aUTC(hasta) - aUTC(desde)) / DIA);
const sumar = (lista, campo) => Math.round(lista.reduce((s, x) => s + x[campo], 0) * 100) / 100;
const nombreCliente = (o) =>
  `${o.billing?.first_name || ''} ${o.billing?.last_name || ''}`.trim() || o.billing?.company || 'Sin nombre';

const fila = (o) => ({
  id: o.id,
  numero: String(o.number),
  fecha: String(o.date_created || '').slice(0, 10),
  estado: o.status,
  cliente: nombreCliente(o),
  ...saldoPedido(o),
});

export async function getVentas(desde, hasta) {
  const dias = diasEntre(desde, hasta);
  if (dias < 0) throw new Error('"desde" no puede ser posterior a "hasta"');
  if (dias >= MAX_DIAS) throw new Error(`El período puede tener hasta ${MAX_DIAS} días`);

  const todos = await traerPedidos(desde, hasta, ['completed', 'processing']);
  // Los pedidos «Cobro Saldo» cobran el saldo de otro pedido: sumarlos duplica la venta
  const ventas = todos.filter(o => !esPedidoCobroSaldo(o))
    .map(o => ({ ...fila(o), items: (o.line_items || []).map(i => i.name) }));

  const porDia = {};
  ventas.forEach(v => {
    const d = (porDia[v.fecha] ||= { fecha: v.fecha, cantidad: 0, vendido: 0, cobrado: 0 });
    d.cantidad += 1;
    d.vendido += v.total;
    d.cobrado += v.cobrado;
  });

  return {
    desde,
    hasta,
    criterio: 'Pedidos completados y en proceso, por fecha de creación. "cobrado" es lo que ya entró; el resto es saldo.',
    cantidad: ventas.length,
    vendido: sumar(ventas, 'total'),
    cobrado: sumar(ventas, 'cobrado'),
    cobros_de_saldo_excluidos: todos.length - ventas.length,
    por_dia: Object.values(porDia).sort((a, b) => a.fecha.localeCompare(b.fecha)),
    pedidos: ventas.slice(0, MAX_PEDIDOS),
    hay_mas: ventas.length > MAX_PEDIDOS,
  };
}

export async function getCobranza(hoy, recordatorios = {}) {
  const [anio, mes] = hoy.split('-').map(Number);
  const desde = new Date(Date.UTC(anio, mes - 1 - MESES_ATRAS, 1)).toISOString().slice(0, 10);
  const pedidos = await traerPedidos(desde, hoy, ESTADOS_COBRANZA);

  const filas = pedidos
    .filter(o => !esPedidoCobroSaldo(o))
    .map(o => {
      const f = fila(o);
      const dias = diasEntre(f.fecha, hoy);
      const tramo = dias <= 15 ? '0-15' : dias <= 30 ? '16-30' : dias <= 60 ? '31-60' : '60+';
      return { ...f, dias, tramo, recordado: recordatorios[o.id]?.fecha || null };
    })
    .filter(f => f.saldo > 1)
    .sort((a, b) => b.dias - a.dias);

  const vencidas = filas.filter(f => f.dias > DIAS_VENCIDO);
  const entregadas = filas.filter(f => f.estado === 'completed');
  return {
    desde,
    hasta: hoy,
    cantidad: filas.length,
    total: sumar(filas, 'saldo'),
    vencido: sumar(vencidas, 'saldo'),
    vencido_n: vencidas.length,
    entregados: sumar(entregadas, 'saldo'),
    entregados_n: entregadas.length,
    tramos: Object.fromEntries(['0-15', '16-30', '31-60', '60+'].map(t =>
      [t, sumar(filas.filter(f => f.tramo === t), 'saldo')])),
    filas,
  };
}

async function getRecordatorios() {
  const snap = await getDb().collection('cobranza_recordatorios').get();
  return Object.fromEntries(snap.docs.map(d => [d.id, d.data()]));
}

// Número para wa.me. Igual que waNumero de la app (src/utils/helpers.js)
export function waNumero(telefono) {
  let d = String(telefono || '').replace(/\D/g, '');
  if (!d) return null;
  if (d.startsWith('00')) d = d.slice(2);
  const original = d;
  if (d.startsWith('54')) {
    d = d.slice(2);
    if (d.startsWith('9')) d = d.slice(1);
  }
  if (d.startsWith('0')) d = d.slice(1);
  // "15" después del código de área (2 a 4 dígitos) cuando sobran 2 dígitos
  if (d.length === 12) {
    for (const area of [2, 3, 4]) {
      if (d.slice(area, area + 2) === '15') { d = d.slice(0, area) + d.slice(area + 2); break; }
    }
  }
  if (d.length === 10) return `549${d}`;
  return original.length >= 11 && !original.startsWith('54') ? original : null;
}

async function pedidoConSaldo(id) {
  const o = await traerPedido(id);
  const f = fila(o);
  if (!ESTADOS_COBRANZA.includes(o.status) || esPedidoCobroSaldo(o) || f.saldo <= 1) {
    throw new Error(`El pedido #${f.numero} no tiene saldo para cobrar`);
  }
  return { o, f };
}

// Arma el mensaje (el mismo de la pantalla Cobranza) y el enlace. No envía ni anota nada.
export async function prepararRecordatorio(id, db = getDb()) {
  const { o, f } = await pedidoConSaldo(id);
  const numero = waNumero(o.billing?.phone);
  if (!numero) throw new Error(`El pedido #${f.numero} no tiene un teléfono válido`);
  const previo = await db.collection('cobranza_recordatorios').doc(String(o.id)).get();
  const saldo = '$' + Math.round(f.saldo).toLocaleString('es-AR');
  const texto = `Hola ${f.cliente.split(' ')[0]}! Te escribimos de Imprenta Online por tu pedido #${f.numero}. ` +
    `Nos queda pendiente un saldo de ${saldo}. ¿Nos avisás cuando puedas abonarlo? ¡Gracias!`;
  return {
    ...f,
    recordado: previo.exists ? previo.data().fecha || null : null,
    texto,
    whatsapp: `https://wa.me/${numero}?text=${encodeURIComponent(texto)}`,
  };
}

// Mismo registro que deja el botón WhatsApp de la pantalla Cobranza
export async function registrarRecordatorio(id, db = getDb()) {
  const { o, f } = await pedidoConSaldo(id);
  const data = { fecha: ahora(), usuario: USUARIO, numero: f.numero };
  await db.collection('cobranza_recordatorios').doc(String(o.id)).set(data);
  return { ok: true, id: o.id, ...data };
}

export function registerRecordatorios(server) {
  const id = z.number().int().positive().describe('Id del pedido (lo devuelve listar_cobranza).');
  server.tool(
    'preparar_recordatorio_cobro',
    'Arma el recordatorio de saldo de un pedido: el texto y el enlace de WhatsApp con el teléfono del cliente. ' +
    'No envía nada: lo envía la persona desde WhatsApp.',
    { id },
    LECTURA,
    conErrores(async ({ id }) => respuesta(await prepararRecordatorio(id)))
  );
  server.tool(
    'registrar_recordatorio_cobro',
    'Anota que hoy se le recordó el saldo de un pedido al cliente (se ve en la pantalla Cobranza). ' +
    'Usala solo después de que la persona abrió o envió el mensaje.',
    { id },
    { readOnlyHint: false, destructiveHint: false, idempotentHint: true, openWorldHint: false },
    conErrores(async ({ id }) => respuesta(await registrarRecordatorio(id)))
  );
}

export function registerVentas(server) {
  server.tool(
    'listar_ventas',
    'Ventas de la tienda (pedidos de WooCommerce completados y en proceso) entre dos fechas: cantidad, ' +
    'total vendido, lo ya cobrado, detalle por día y los pedidos. Sin fechas: hoy. Hasta 92 días.',
    {
      desde: fechaSchema.optional().describe('Fecha desde (YYYY-MM-DD), incluida. Por defecto: hoy.'),
      hasta: fechaSchema.optional().describe('Fecha hasta (YYYY-MM-DD), incluida. Por defecto: hoy.'),
    },
    LECTURA,
    conErrores(async ({ desde, hasta }) => {
      const fin = hasta || hoyStr();
      return respuesta(await getVentas(desde || fin, fin));
    })
  );
}

// Con IO Finanzas, listar_cobranza la da el plugin (ver web.js): se llama igual y trae los mismos campos
export function registerCobranza(server) {
  server.tool(
    'listar_cobranza',
    'Los pedidos con saldo de los últimos 6 meses, por antigüedad, y a quién ya se le recordó: señas sin ' +
    'completar y pedidos pendientes o en espera de pago. Sin teléfonos: el recordatorio por WhatsApp sale ' +
    'de la pantalla Cobranza.',
    {},
    LECTURA,
    conErrores(async () => respuesta(await getCobranza(hoyStr(), await getRecordatorios())))
  );
}
