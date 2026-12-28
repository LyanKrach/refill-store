/**
 * Cómo se nombra lo comprado (espejo de `functions/src/lib/orderItem.ts`).
 *
 * El nombre del producto por sí solo miente cuando se compra más de una unidad:
 * dos veces «100 + 10 Diamantes» son 220, no 110.
 */
import type { Game, Order } from '@/types/models';

export interface OrderItemLike {
  productName: string;
  productAmount?: number | null;
  productBonus?: number | null;
  pricing: { quantity: number };
  isCartOrder?: boolean;
  items?: Array<{ productName: string; quantity: number }>;
}

/**
 * Nombre de lo comprado, con la cantidad cuando hay más de una unidad.
 *
 *   1 unidad   → «100 + 10 Diamantes»
 *   2 unidades → «2× 100 + 10 Diamantes (200 + 20 en total)»
 *
 * El total sólo aparece si la orden guardó cuánto entrega cada unidad; las
 * anteriores a ese campo se quedan en el «2×», que ya evita la confusión.
 */
export function describeOrderItem(order: OrderItemLike): string {
  if (order.isCartOrder && Array.isArray(order.items) && order.items.length > 0) {
    if (order.items.length === 1) {
      const only = order.items[0];
      return only.quantity > 1 ? `${only.quantity}× ${only.productName}` : only.productName;
    }
    return order.items
      .map((item) => (item.quantity > 1 ? `${item.quantity}× ${item.productName}` : item.productName))
      .join(' + ');
  }

  const quantity = order.pricing?.quantity ?? 1;
  if (quantity <= 1) return order.productName;

  const amount = order.productAmount ?? null;
  const bonus = order.productBonus ?? null;

  if (amount === null || amount <= 0) return `${quantity}× ${order.productName}`;

  const totalAmount = (amount * quantity).toLocaleString('es-VE');
  const totalBonus = bonus ? (bonus * quantity).toLocaleString('es-VE') : null;
  const total = totalBonus ? `${totalAmount} + ${totalBonus}` : totalAmount;

  return `${quantity}× ${order.productName} (${total} en total)`;
}

/** Versión corta para listas apretadas: sólo «2× nombre». */
export function shortOrderItem(order: OrderItemLike): string {
  if (order.isCartOrder && Array.isArray(order.items) && order.items.length > 0) {
    const label = (item: { productName: string; quantity: number }) =>
      item.quantity > 1 ? `${item.quantity}× ${item.productName}` : item.productName;
    if (order.items.length === 1) return label(order.items[0]);
    if (order.items.length === 2) return `${label(order.items[0])} + ${label(order.items[1])}`;
    return `${label(order.items[0])} + ${label(order.items[1])} (+${order.items.length - 2} más)`;
  }

  const quantity = order.pricing?.quantity ?? 1;
  return quantity > 1 ? `${quantity}× ${order.productName}` : order.productName;
}

export function describeOrder(order: Order): string {
  return describeOrderItem(order);
}

type OrderCodeLike = Pick<
  Order,
  'providerFamily' | 'fulfillment' | 'playerId' | 'deliveredCodes' | 'isCartOrder' | 'items'
>;

function isNonDirectFamily(family: string | null | undefined): boolean {
  return family === 'gift_card' || family === 'game_key' || family === 'streaming' || family === 'ia';
}

/**
 * Espejo de `functions/src/lib/orderDelivery.ts`: identifica órdenes que solo
 * contienen recargas directas (`topup` / por ID o usuario) para no confundir
 * comprobantes del proveedor con PINs canjeables.
 */
export function isDirectRechargeOrder(
  order: OrderCodeLike,
  game?: Pick<Game, 'providerFamily' | 'requiresPlayerData'> | null
): boolean {
  if (order.fulfillment === 'instant_inventory') return false;

  if (order.isCartOrder && Array.isArray(order.items) && order.items.length > 0) {
    return order.items.every((item) => {
      if (isNonDirectFamily(item.providerFamily)) return false;
      if (item.providerFamily === 'topup') return true;
      return Boolean(item.playerId?.trim());
    });
  }

  const family = order.providerFamily ?? game?.providerFamily;
  if (isNonDirectFamily(family)) return false;
  if (family === 'topup') return true;
  if (game?.requiresPlayerData === false) return false;
  return game?.requiresPlayerData === true || Boolean(order.playerId?.trim());
}

/** Solo muestra «Tus códigos digitales» si no es una recarga directa por ID/usuario. */
export function orderShowsDigitalCodes(
  order: OrderCodeLike,
  game?: Pick<Game, 'providerFamily' | 'requiresPlayerData'> | null
): boolean {
  return Boolean(order.deliveredCodes && order.deliveredCodes.length > 0 && !isDirectRechargeOrder(order, game));
}
