import { isDirectRechargeGame } from './tiers';
import type { DispatchCallResult, Order, OrderCartItem } from '../types/models';

export type OrderCodeClassificationOrder = Pick<Order, 'providerFamily' | 'deliveredCodes'> &
  Partial<Pick<Order, 'fulfillment' | 'playerId' | 'isCartOrder' | 'items'>>;

/**
 * Busca la línea de carrito asociada a una llamada de despacho.
 */
export function findCartItemForCall(
  order: Pick<Order, 'isCartOrder' | 'items'>,
  call: Pick<DispatchCallResult, 'itemId'>
): OrderCartItem | null {
  if (!order.isCartOrder || !Array.isArray(order.items) || !call.itemId) return null;
  return order.items.find((item) => item.itemId === call.itemId) ?? null;
}

function isCodeOrNonDirectFamily(family: string | null | undefined): boolean {
  return family === 'gift_card' || family === 'game_key' || family === 'streaming' || family === 'ia';
}

/**
 * Determina si una llamada corresponde a una recarga directa por ID/usuario.
 *
 * - Gift cards, game keys, streaming, IA e `instant_inventory` devuelven `false`
 *   para preservar intacta la entrega de códigos digitales.
 * - Ofertas con `targetFields: []` (marca de gift card / PIN) devuelven `false`.
 * - `topup` o `isDirectRechargeGame(...) === true` devuelven `true`: cualquier
 *   serial/voucher devuelto por el proveedor es un comprobante interno, nunca
 *   un PIN canjeable por el cliente.
 */
export function isDirectRechargeCall(
  order: Pick<Order, 'providerFamily' | 'fulfillment' | 'playerId' | 'isCartOrder' | 'items'>,
  call?: Pick<DispatchCallResult, 'itemId' | 'providerFamily' | 'targetFields'> | null
): boolean {
  const item = call ? findCartItemForCall(order, call) : null;
  const effectiveFamily = call?.providerFamily ?? item?.providerFamily ?? order.providerFamily;

  if (isCodeOrNonDirectFamily(effectiveFamily)) {
    return false;
  }

  const effectiveFulfillment = item ? item.fulfillmentType : order.fulfillment;
  if (effectiveFulfillment === 'instant_inventory') {
    return false;
  }

  if (call && Array.isArray(call.targetFields) && call.targetFields.length === 0) {
    return false;
  }

  const hasPlayerData = item
    ? Boolean(item.playerId?.trim())
    : Array.isArray(call?.targetFields)
      ? call.targetFields.length > 0
      : Boolean(order.playerId?.trim());

  return isDirectRechargeGame(
    {
      providerFamily: effectiveFamily,
      requiresPlayerData: effectiveFamily === 'topup' ? true : hasPlayerData,
    },
    effectiveFulfillment ? { fulfillment: effectiveFulfillment } : undefined
  );
}

/**
 * Determina si una orden completa corresponde exclusivamente a recargas directas
 * (sin Gift Cards, Game Keys, streaming, IA ni productos `instant_inventory`).
 */
export function isDirectRechargeOrder(order: OrderCodeClassificationOrder): boolean {
  if (order.fulfillment === 'instant_inventory') return false;

  if (order.isCartOrder && Array.isArray(order.items) && order.items.length > 0) {
    return order.items.every((item) => {
      if (isCodeOrNonDirectFamily(item.providerFamily)) return false;
      return isDirectRechargeGame(
        {
          providerFamily: item.providerFamily,
          requiresPlayerData: item.providerFamily === 'topup' ? true : Boolean(item.playerId?.trim()),
        },
        { fulfillment: item.fulfillmentType }
      );
    });
  }

  if (isCodeOrNonDirectFamily(order.providerFamily)) return false;
  return isDirectRechargeGame(
    {
      providerFamily: order.providerFamily,
      requiresPlayerData: order.providerFamily === 'topup' ? true : Boolean(order.playerId?.trim()),
    },
    order.fulfillment ? { fulfillment: order.fulfillment } : undefined
  );
}

/**
 * Decide si la orden entrega códigos digitales (PIN / Gift Card / Game Key / `instant_inventory`).
 * Nunca devuelve `true` para una recarga directa (`topup`), incluso si un registro
 * histórico todavía conserva un comprobante en `deliveredCodes`.
 */
export function orderDeliversCodes(order: OrderCodeClassificationOrder): boolean {
  if (order.isCartOrder && Array.isArray(order.items) && order.items.length > 0) {
    if (
      order.items.some(
        (item) => item.providerFamily === 'gift_card' || item.providerFamily === 'game_key'
      )
    ) {
      return true;
    }
    if (isDirectRechargeOrder(order)) return false;
    return (order.deliveredCodes?.length ?? 0) > 0;
  }

  if (order.providerFamily === 'gift_card' || order.providerFamily === 'game_key') {
    return true;
  }
  if (isDirectRechargeOrder(order)) {
    return false;
  }
  return (order.deliveredCodes?.length ?? 0) > 0;
}
