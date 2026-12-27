/**
 * Aritmética monetaria.
 *
 * Todo se calcula en centavos enteros antes de redondear, para no arrastrar
 * los errores de coma flotante clásicos (0.1 + 0.2). El monto en bolívares es
 * el dato crítico: es exactamente lo que se compara contra el pago reportado
 * por Pabilo, así que se congela en la orden al momento de crearla.
 */

import type { NonDirectPricingRule, ProductPricingMode } from '../types/models';

/** Redondea a `decimals` decimales sin errores de binario. */
export function round(value: number, decimals = 2): number {
  const factor = 10 ** decimals;
  return Math.round((value + Number.EPSILON) * factor) / factor;
}

/** Redondea `value` al múltiplo de `step` más cercano hacia arriba. */
export function roundUpTo(value: number, step: number): number {
  if (step <= 0) return round(value, 2);
  return round(Math.ceil(round(value / step, 6)) * step, 4);
}

/** Redondea `value` al múltiplo de `step` más cercano. */
export function roundTo(value: number, step: number): number {
  if (step <= 0) return round(value, 2);
  return round(Math.round(round(value / step, 6)) * step, 4);
}

/** Convierte USD a bolívares aplicando la tasa y el redondeo configurado. */
export function usdToBs(usd: number, rate: number, roundStep = 0.01): number {
  return roundTo(usd * rate, roundStep);
}

/** Aplica un margen porcentual sobre el costo y redondea el precio de venta. */
export function applyMargin(costUsd: number, marginPercent: number, roundStep = 0.01): number {
  const raw = costUsd * (1 + marginPercent / 100);
  return roundTo(raw, roundStep);
}

/**
 * Aplica un margen porcentual sobre el costo garantizando un piso mínimo de
 * ganancia en USD. Si `profitFloorUsd > 0`, `costUsd + profitFloorUsd` se
 * redondea hacia arriba (`roundUpTo`) al paso configurado para que el redondeo
 * nunca reduzca la ganancia por debajo del piso.
 */
export function applyMarginWithProfitFloor(
  costUsd: number,
  marginPercent: number,
  profitFloorUsd = 0,
  roundStep = 0.01
): number {
  const byMargin = applyMargin(costUsd, marginPercent, roundStep);
  if (!Number.isFinite(profitFloorUsd) || profitFloorUsd <= 0) {
    return byMargin;
  }
  const byFloor = roundUpTo(costUsd + profitFloorUsd, roundStep);
  return Math.max(byMargin, byFloor);
}

export const DEFAULT_NON_DIRECT_PRICING: NonDirectPricingRule = {
  enabled: true,
  underThresholdUsd: 5,
  underThresholdProfitUsd: 0.25,
  stepUsd: 5,
  midBaseProfitUsd: 0.5,
  midProfitPerStepUsd: 0.5,
  highThresholdUsd: 50,
  highProfitPerStepUsd: 0.5,
};

function clampNonNeg(val: unknown, fallback: number, max = 10_000): number {
  const n = Number(val);
  if (!Number.isFinite(n)) return fallback;
  return Math.min(max, Math.max(0, round(n, 4)));
}

/** Normaliza la regla global de ganancia fija por tramos para productos no-directos. */
export function normalizeNonDirectPricing(raw: unknown): NonDirectPricingRule {
  const src = raw && typeof raw === 'object' ? (raw as Partial<NonDirectPricingRule>) : {};
  const underThresholdUsd = clampNonNeg(
    src.underThresholdUsd,
    DEFAULT_NON_DIRECT_PRICING.underThresholdUsd
  );
  const rawStep = clampNonNeg(src.stepUsd, DEFAULT_NON_DIRECT_PRICING.stepUsd);
  const stepUsd = rawStep > 0 ? rawStep : DEFAULT_NON_DIRECT_PRICING.stepUsd;
  const rawHigh = clampNonNeg(src.highThresholdUsd, DEFAULT_NON_DIRECT_PRICING.highThresholdUsd);
  const highThresholdUsd = Math.max(underThresholdUsd, rawHigh);

  return {
    enabled: typeof src.enabled === 'boolean' ? src.enabled : DEFAULT_NON_DIRECT_PRICING.enabled,
    underThresholdUsd,
    underThresholdProfitUsd: clampNonNeg(
      src.underThresholdProfitUsd,
      DEFAULT_NON_DIRECT_PRICING.underThresholdProfitUsd
    ),
    stepUsd,
    midBaseProfitUsd: clampNonNeg(src.midBaseProfitUsd, DEFAULT_NON_DIRECT_PRICING.midBaseProfitUsd),
    midProfitPerStepUsd: clampNonNeg(
      src.midProfitPerStepUsd,
      DEFAULT_NON_DIRECT_PRICING.midProfitPerStepUsd
    ),
    highThresholdUsd,
    highProfitPerStepUsd: clampNonNeg(
      src.highProfitPerStepUsd,
      DEFAULT_NON_DIRECT_PRICING.highProfitPerStepUsd
    ),
  };
}

/**
 * Ganancia fija en USD por tramos para productos que NO son recarga directa:
 *  - `cost < underThresholdUsd`: `underThresholdProfitUsd` ($0.25)
 *  - `cost < highThresholdUsd`: `midBaseProfitUsd + midProfitPerStepUsd * floor(cost / stepUsd)`
 *  - `cost >= highThresholdUsd`: `highProfitPerStepUsd * floor(cost / stepUsd)`
 */
export function resolveNonDirectProfitUsd(
  costUsd: number,
  rule?: Partial<NonDirectPricingRule> | null
): number {
  const r = normalizeNonDirectPricing(rule);
  if (!Number.isFinite(costUsd) || costUsd <= 0) return 0;
  if (costUsd < r.underThresholdUsd) {
    return round(r.underThresholdProfitUsd, 2);
  }
  const steps = Math.floor(round(costUsd / r.stepUsd, 6));
  if (costUsd < r.highThresholdUsd) {
    return round(r.midBaseProfitUsd + r.midProfitPerStepUsd * steps, 2);
  }
  return round(r.highProfitPerStepUsd * steps, 2);
}

/**
 * Resuelve precio USD y modo aplicado según prioridad:
 *  1. Override manual bloqueado (`fixed_profit_usd` + `fixedProfitUsd > 0` + `priceLocked === true`)
 *  2. Regla global de ganancia fija por tramos para productos no-directos (`nonDirectPricing.enabled`)
 *  3. Margen porcentual tradicional (con piso opcional) para juegos de recarga directa
 */
export function resolveProductPriceWithRule(input: {
  costUsd: number;
  marginPercent: number;
  roundToUsd?: number;
  profitFloorUsd?: number;
  pricingMode?: ProductPricingMode | null;
  fixedProfitUsd?: number | null;
  priceLocked?: boolean;
  isDirectGame?: boolean;
  nonDirectPricing?: Partial<NonDirectPricingRule> | null;
}): { priceUsd: number; pricingModeUsed: ProductPricingMode; profitUsd: number } {
  const hasLockedFixedOverride =
    input.pricingMode === 'fixed_profit_usd' &&
    typeof input.fixedProfitUsd === 'number' &&
    Number.isFinite(input.fixedProfitUsd) &&
    input.fixedProfitUsd > 0 &&
    input.priceLocked === true;

  if (hasLockedFixedOverride && input.costUsd > 0) {
    const fixedProfit = round(input.fixedProfitUsd!, 2);
    return {
      priceUsd: round(input.costUsd + fixedProfit, 2),
      pricingModeUsed: 'fixed_profit_usd',
      profitUsd: fixedProfit,
    };
  }

  if (
    input.isDirectGame === false &&
    input.costUsd > 0 &&
    input.nonDirectPricing &&
    input.nonDirectPricing.enabled === true
  ) {
    const profit = resolveNonDirectProfitUsd(input.costUsd, input.nonDirectPricing);
    return {
      priceUsd: round(input.costUsd + profit, 2),
      pricingModeUsed: 'non_direct_tiered_profit',
      profitUsd: profit,
    };
  }

  // Fallback compatible para callers legacy que pasan fixed_profit_usd sin isDirectGame/nonDirectPricing.
  if (
    input.isDirectGame === undefined &&
    input.pricingMode === 'fixed_profit_usd' &&
    typeof input.fixedProfitUsd === 'number' &&
    Number.isFinite(input.fixedProfitUsd) &&
    input.fixedProfitUsd > 0
  ) {
    const fixedProfit = round(input.fixedProfitUsd, 2);
    return {
      priceUsd: round(input.costUsd + fixedProfit, 2),
      pricingModeUsed: 'fixed_profit_usd',
      profitUsd: fixedProfit,
    };
  }

  const priceUsd = applyMarginWithProfitFloor(
    input.costUsd,
    input.marginPercent,
    input.profitFloorUsd ?? 0,
    input.roundToUsd ?? 0.01
  );
  return {
    priceUsd,
    pricingModeUsed: 'markup_pct',
    profitUsd: round(priceUsd - input.costUsd, 2),
  };
}

/**
 * Calcula el precio de venta USD respetando overrides bloqueados, regla global
 * de productos no-directos o margen porcentual.
 */
export function resolveProductPriceUsd(input: {
  costUsd: number;
  marginPercent: number;
  roundToUsd?: number;
  profitFloorUsd?: number;
  pricingMode?: ProductPricingMode | null;
  fixedProfitUsd?: number | null;
  priceLocked?: boolean;
  isDirectGame?: boolean;
  nonDirectPricing?: Partial<NonDirectPricingRule> | null;
}): number {
  return resolveProductPriceWithRule(input).priceUsd;
}

export interface AmountCheck {
  /** `true` si lo transferido cubre el total de la orden. */
  ok: boolean;
  /** Cuánto faltó, en Bs. `0` si pagó igual o de más. */
  shortfallBs: number;
  /** Cuánto sobró, en Bs. `0` si pagó igual o de menos. */
  surplusBs: number;
  /** A partir de este excedente se avisa al equipo, en Bs. */
  alertAboveBs: number;
}

/**
 * ¿El pago cubre la orden?
 *
 * La regla es de una sola dirección: **el monto transferido nunca puede ser
 * menor que el total**. Ni un céntimo. Pagar de menos es una pérdida directa, y
 * un porcentaje de holgura sobre montos grandes se convierte en mucho dinero:
 * con un 8 %, una orden de 3.000 Bs se daría por pagada con 2.760.
 *
 * Hacia arriba no hay límite: la orden queda cubierta y rechazar a quien pagó de
 * más sólo genera un reclamo. El excedente se registra, y si pasa de
 * `alertAboveBs` se avisa al equipo para que decida si se lo abona al cliente.
 *
 * Los dos montos se redondean a céntimos antes de compararlos. Sin eso, un pago
 * exacto podría rechazarse por el error de representación de los decimales
 * (3708.60 guardado como 3708.5999999999995).
 */
export function checkAmount(
  expectedBs: number,
  receivedBs: number,
  alertOverPercent: number
): AmountCheck {
  const alertAboveBs = Math.max((expectedBs * alertOverPercent) / 100, 0.01);

  if (!Number.isFinite(receivedBs)) {
    return { ok: false, shortfallBs: expectedBs, surplusBs: 0, alertAboveBs };
  }

  const difference = round(round(receivedBs, 2) - round(expectedBs, 2), 2);
  const shortfallBs = difference < 0 ? Math.abs(difference) : 0;
  const surplusBs = difference > 0 ? difference : 0;

  return {
    ok: shortfallBs === 0,
    shortfallBs,
    surplusBs,
    alertAboveBs,
  };
}

export function formatUsd(value: number): string {
  return `$${round(value, 2).toFixed(2)}`;
}

export function formatBs(value: number): string {
  return new Intl.NumberFormat('es-VE', {
    minimumFractionDigits: 2,
    maximumFractionDigits: 2,
  }).format(round(value, 2));
}
