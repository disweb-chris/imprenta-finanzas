import { z } from 'zod';
import { fechaSchema, respuesta, conErrores, LECTURA } from '../comun.js';
import { traerRetiros, anotarRetiro } from '../woocommerce.js';

// Los encargos a proveedores los lleva el plugin IO Proveedores (1.5.0 o más nuevo),
// que ya los devuelve agrupados y con el mensaje de WhatsApp armado.
export function registerProveedores(server) {
  server.tool(
    'listar_retiros',
    'Los trabajos que están en proveedores, agrupados por proveedor: qué ya está listo para retirar, qué hay ' +
    'que confirmar (ya debería estar), qué está atrasado y qué no llega a la fecha de entrega del cliente. ' +
    'Con dirección y mensaje de WhatsApp para preguntarle a cada uno. Sin importes.',
    {},
    LECTURA,
    conErrores(async () => respuesta(await traerRetiros()))
  );
  server.tool(
    'anotar_retiro',
    'Anota qué pasó con un trabajo que estaba en un proveedor: "retirado", "listo" (terminado, sin retirar) o ' +
    '"todavia" (se vuelve a preguntar mañana). Cambia el pedido: usala solo cuando la persona lo confirmó.',
    {
      pedido: z.number().int().positive().describe('Id del pedido (lo devuelve listar_retiros).'),
      enc: z.string().regex(/^[a-z0-9_-]+$/).describe('Id del encargo (lo devuelve listar_retiros).'),
      accion: z.enum(['retirado', 'listo', 'todavia']),
      recibido: fechaSchema.optional().describe('Solo retirado: el día que se retiró. Por defecto: hoy.'),
      listo_el: fechaSchema.optional().describe('El día que lo terminó el proveedor. Si no se sabe, no lo mandes.'),
    },
    { readOnlyHint: false, destructiveHint: false, idempotentHint: true, openWorldHint: false },
    conErrores(async ({ pedido, enc, ...datos }) => respuesta(await anotarRetiro(pedido, enc, datos)))
  );
}
