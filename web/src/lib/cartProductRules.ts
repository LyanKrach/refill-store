/**
 * Reglas de límite de cantidad por producto (espejo de `catalog.maxOrderQuantity`).
 */
export interface CartProductRuleLike {
  id: string;
  name?: string;
  kind?: string;
  isUnique?: boolean;
  stackable?: boolean;
  maxOrderQuantity?: number | null;
}

export function isNonRepeatableCartProduct(
  product: CartProductRuleLike | null | undefined
): boolean {
  if (!product) return false;
  if (product.isUnique === true || product.stackable === false || product.maxOrderQuantity === 1) {
    return true;
  }
  if (product.kind === 'level_up' || product.kind === 'pass') {
    return true;
  }

  const id = (product.id || '').toLowerCase();
  const name = (product.name || '').toLowerCase();

  if (name.includes('tarjeta') || id.includes('tarjeta')) return false;
  if (
    name.includes('semanal') ||
    id.includes('semanal') ||
    name.includes('mensual') ||
    id.includes('mensual')
  ) {
    return false;
  }

  if (
    id.includes('booyah') ||
    name.includes('booyah') ||
    id.includes('pase') ||
    name.includes('pase') ||
    id.includes('battle-pass') ||
    name.includes('battle pass') ||
    id.includes('battle_pass') ||
    id.includes('membresia') ||
    id.includes('membresía') ||
    name.includes('membresia') ||
    name.includes('membresía') ||
    id.includes('suscripcion') ||
    id.includes('suscripción') ||
    name.includes('suscripcion') ||
    name.includes('suscripción') ||
    name.includes('subida de nivel') ||
    name.includes('paquete de nivel') ||
    name.includes('level up') ||
    id.includes('level_up') ||
    id.includes('level-up')
  ) {
    return true;
  }

  return false;
}

export function resolveMaxCartQuantity(product: CartProductRuleLike | null | undefined): number {
  if (!product) return 10;
  if (
    typeof product.maxOrderQuantity === 'number' &&
    Number.isInteger(product.maxOrderQuantity) &&
    product.maxOrderQuantity >= 1
  ) {
    return Math.min(10, product.maxOrderQuantity);
  }
  return isNonRepeatableCartProduct(product) ? 1 : 10;
}

/** Etiqueta corta y color para el estado de un ítem del carrito. */
export function cartItemStatusMeta(status: string): { label: string; className: string } {
  switch (status) {
    case 'completed':
      return {
        label: 'Entregado',
        className: 'border-emerald-500/30 bg-emerald-500/15 text-emerald-300',
      };
    case 'manual_pending':
      return {
        label: 'Pendiente manual',
        className: 'border-amber-500/30 bg-amber-500/15 text-amber-300',
      };
    case 'processing':
      return {
        label: 'En proceso',
        className: 'border-sky-500/30 bg-sky-500/15 text-sky-300',
      };
    case 'failed':
      return {
        label: 'Fallido',
        className: 'border-red-500/30 bg-red-500/15 text-red-300',
      };
    case 'refunded':
      return {
        label: 'Reembolsado',
        className: 'border-slate-500/30 bg-slate-500/15 text-slate-300',
      };
    default:
      return {
        label: 'Pendiente',
        className: 'border-base-500 bg-base-700 text-slate-300',
      };
  }
}
