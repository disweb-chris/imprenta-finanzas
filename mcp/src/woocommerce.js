import axios from 'axios';

const WC_URL = process.env.WC_URL || 'https://imprentaonline.ar/wp-json/wc/v3';
const WC_CK  = process.env.WC_CONSUMER_KEY;
const WC_CS  = process.env.WC_CONSUMER_SECRET;

/**
 * Trae los pedidos de WooCommerce de un mes dado ("YYYY-MM")
 * Por defecto trae completed + processing (ambos son ventas reales)
 */
export async function getPedidosMes(mes, statuses = ['completed', 'processing']) {
  const [year, month] = mes.split('-').map(Number);
  // after/before en ISO 8601 — WC filtra por fecha de creación
  const after  = new Date(year, month - 1, 1).toISOString();
  const before = new Date(year, month, 0, 23, 59, 59).toISOString();

  const results = [];
  for (const status of statuses) {
    const res = await axios.get(`${WC_URL}/orders`, {
      auth: { username: WC_CK, password: WC_CS },
      params: { after, before, status, per_page: 100 },
      timeout: 15000,
    });
    results.push(...res.data);
  }

  return results.map(o => ({
    id: o.id,
    numero: o.number,
    fecha: o.date_created?.substring(0, 10),
    total: parseFloat(o.total),
    estado: o.status,
    cliente: `${o.billing?.first_name || ''} ${o.billing?.last_name || ''}`.trim(),
    medio_pago: o.payment_method_title,
    items: o.line_items?.map(i => i.name) || [],
  }));
}

/**
 * Resumen agregado de pedidos de un mes
 */
export async function getResumenPedidosMes(mes) {
  const pedidos = await getPedidosMes(mes);
  const total = pedidos.reduce((s, p) => s + p.total, 0);
  const porEstado = {};
  pedidos.forEach(p => {
    porEstado[p.estado] = (porEstado[p.estado] || 0) + p.total;
  });
  return { cantidad: pedidos.length, total, por_estado: porEstado, pedidos };
}

/**
 * Todos los pedidos creados entre dos fechas (YYYY-MM-DD, ambas incluidas), sin tope de 100.
 * Las fechas van sin zona horaria: WooCommerce las toma en la hora de la tienda.
 */
export async function traerPedidos(desde, hasta, statuses) {
  const pedidos = [];
  for (let page = 1; ; page++) {
    let res;
    try {
      res = await axios.get(`${WC_URL}/orders`, {
        auth: { username: WC_CK, password: WC_CS },
        params: {
          after: `${desde}T00:00:00`, before: `${hasta}T23:59:59`, status: statuses.join(','),
          per_page: 100, page, orderby: 'date', order: 'desc',
        },
        timeout: 15000,
      });
    } catch (err) {
      throw new Error(`No se pudo conectar con WooCommerce: ${err.message}`);
    }
    pedidos.push(...res.data);
    if (res.data.length < 100) return pedidos;
  }
}

export async function traerPedido(id) {
  try {
    const res = await axios.get(`${WC_URL}/orders/${id}`, {
      auth: { username: WC_CK, password: WC_CS }, timeout: 15000,
    });
    return res.data;
  } catch (err) {
    if (err.response?.status === 404) throw new Error(`No existe el pedido ${id}`);
    throw new Error(`No se pudo conectar con WooCommerce: ${err.message}`);
  }
}

// ── Encargos a proveedores (plugin IO Proveedores) ─────────────────────────────
// Usa la misma clave de WooCommerce: para anotar tiene que ser de lectura y escritura.
const RETIROS = `${WC_URL.replace(/\/wc\/v3\/?$/, '')}/wc-io-proveedores/v1/retiros`;

async function retiros(metodo, ruta, data) {
  try {
    const res = await axios({
      method: metodo, url: RETIROS + ruta, data, auth: { username: WC_CK, password: WC_CS }, timeout: 15000,
    });
    return res.data;
  } catch (err) {
    const { status, data: d } = err.response || {};
    if (d?.code === 'rest_no_route') throw new Error('Falta instalar IO Proveedores 1.5.0 en la web');
    if (metodo === 'post' && status === 401) {
      throw new Error('La clave de WooCommerce «MCP Finanzas (Cloud Run)» es de solo lectura: pasala a Lectura/Escritura');
    }
    if (status >= 400 && status < 500 && d?.message) throw new Error(d.message);
    throw new Error(`No se pudo conectar con WooCommerce: ${err.message}`);
  }
}

export const traerRetiros = () => retiros('get', '');
export const anotarRetiro = (pedido, enc, datos) => retiros('post', `/${pedido}/${enc}`, datos);

// ── Cobrado y saldo de un pedido ───────────────────────────────────────────────
// Mismas reglas que la app (src/utils/pedidos.js): si cambian allá, cambialas acá.

// Producto que se usa solo para cobrar el saldo de otro pedido (flujo viejo)
export function esPedidoCobroSaldo(order) {
  const items = order.line_items || [];
  return items.length > 0 && items.every(i => i.sku === 'CS' || i.name === 'Cobro Saldo');
}

const ESTADOS_SIN_COBRAR = ['pending', 'on-hold', 'failed', 'cancelled'];
function pagadoOnline(order) {
  if (ESTADOS_SIN_COBRAR.includes(order.status)) return false;
  const pm = `${order.payment_method || ''} ${order.payment_method_title || ''}`.toLowerCase();
  return /mercado[ _]?pago|getnet/.test(pm) && !!(order.date_paid || order.transaction_id);
}

// Con historial de pagos se suma lo cargado; sin historial, solo cuenta lo pagado online.
// Igual que IO Finanzas, el total descuenta lo reembolsado.
export function saldoPedido(order) {
  const historial = Array.isArray(order.io_pagos_historial) ? order.io_pagos_historial : [];
  const reembolsado = (order.refunds || []).reduce((s, r) => s + Math.abs(parseFloat(r.total) || 0), 0);
  const total = (parseFloat(order.total) || 0) - reembolsado;
  const cobrado = historial.length > 0
    ? historial.reduce((s, p) => s + (parseFloat(p.monto) || 0), 0)
    : pagadoOnline(order) ? total : 0;
  return { total, cobrado, saldo: total - cobrado, sin_pagos: historial.length === 0 };
}
