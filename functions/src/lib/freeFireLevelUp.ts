import type { DispatchCallResult, Order, ProductKind } from '../types/models';

export const FREE_FIRE_LEVEL_UP_TIERS = [6, 10, 15, 20, 25, 30] as const;
export type FreeFireLevelUpTier = (typeof FREE_FIRE_LEVEL_UP_TIERS)[number];

const VALID_TIER_SET = new Set<number>(FREE_FIRE_LEVEL_UP_TIERS);

export const CENTRAL_ONE_LEVEL_UP_PACKAGE_TIERS: Readonly<Record<string, FreeFireLevelUpTier>> = {
  '00147efa-cc79-4767-8306-9b5dc45e2757': 6,
  '0d351e69-6360-42bc-9b83-94de2c26b4be': 10,
  '3e2b9bd8-2293-4bd4-8978-316603eec328': 15,
  '549739d0-f988-4d5d-9b18-5357bd8de9fa': 20,
  'a9093b52-a726-4e9d-be8d-994df6ccd870': 25,
  '5d18dc6d-98be-45c4-a472-68266f6a3c9d': 30,
};

const LEVEL_UP_LIMIT_MESSAGE_REGEX =
  /already\s*(claimed|purchased|owned|bought)|purchase\s*limit|limit\s*reached|l[ií]mite\s*(de\s*compra|alcanzado)|ya\s*(fue\s*)?(reclamado|comprado|adquirido)|not_eligible/i;

export function isFreeFireGameId(gameId: string | null | undefined): boolean {
  const norm = (gameId ?? '').trim().toLowerCase();
  return norm === 'free-fire' || norm.includes('free-fire');
}

export function normalizeLevelUpTierList(values: unknown): FreeFireLevelUpTier[] {
  if (!Array.isArray(values)) return [];
  const out = new Set<FreeFireLevelUpTier>();
  for (const item of values) {
    const n = typeof item === 'number' ? item : Number(item);
    if (Number.isInteger(n) && VALID_TIER_SET.has(n)) {
      out.add(n as FreeFireLevelUpTier);
    }
  }
  return Array.from(out).sort((a, b) => a - b);
}

export function resolveLevelUpTierFromPackageId(
  packageId: string | number | null | undefined
): FreeFireLevelUpTier | null {
  if (packageId == null) return null;
  const key = String(packageId).trim().toLowerCase();
  return CENTRAL_ONE_LEVEL_UP_PACKAGE_TIERS[key] ?? null;
}

function isComboText(text: string): boolean {
  const low = text.toLowerCase();
  return (
    low === 'ff-co-nivel-completo' ||
    low === 'ff-co-nivel-all' ||
    low.includes('completo') ||
    /6\s*(?:al|a|-)\s*30/.test(low)
  );
}

function extractTierFromText(text: string): FreeFireLevelUpTier | null {
  const match = text.toLowerCase().match(/(?:nivel|level[_\s-]*up|lvl|level)\D*(\d{1,2})\b/);
  if (!match) return null;
  const n = Number(match[1]);
  return VALID_TIER_SET.has(n) ? (n as FreeFireLevelUpTier) : null;
}

export function resolveLevelUpTiersFromProduct(input: {
  id?: string | null;
  sku?: string | null;
  name?: string | null;
  kind?: ProductKind | string | null;
  amount?: number | null;
  calls?: Array<{ packageId?: string | number | null }> | null;
}): FreeFireLevelUpTier[] {
  const tiers = new Set<FreeFireLevelUpTier>();

  if (Array.isArray(input.calls)) {
    for (const call of input.calls) {
      const fromPkg = resolveLevelUpTierFromPackageId(call?.packageId);
      if (fromPkg) tiers.add(fromPkg);
    }
  }
  if (tiers.size > 0) {
    return Array.from(tiers).sort((a, b) => a - b);
  }

  const texts = [input.id ?? '', input.sku ?? '', input.name ?? ''].filter(Boolean);
  if (texts.some(isComboText)) {
    return [...FREE_FIRE_LEVEL_UP_TIERS];
  }

  for (const text of texts) {
    const t = extractTierFromText(text);
    if (t) tiers.add(t);
  }
  if (tiers.size > 0) {
    return Array.from(tiers).sort((a, b) => a - b);
  }

  if (input.kind === 'level_up' && typeof input.amount === 'number' && VALID_TIER_SET.has(input.amount)) {
    return [input.amount as FreeFireLevelUpTier];
  }

  return [];
}

export function isCentralOneNotEligibleFailure(failure: {
  code?: string | null;
  action?: string | null;
  message?: string | null;
}): boolean {
  const code = (failure.code ?? '').trim().toLowerCase();
  const action = (failure.action ?? '').trim().toLowerCase();
  const message = (failure.message ?? '').trim();

  if (code === 'not_eligible' || action === 'do_not_retry') {
    return true;
  }
  if (message && LEVEL_UP_LIMIT_MESSAGE_REGEX.test(message)) {
    return true;
  }
  return false;
}

export interface OrderLevelUpResolution {
  isLevelUp: boolean;
  allTiers: FreeFireLevelUpTier[];
  succeededTiers: FreeFireLevelUpTier[];
  notEligibleTiers: FreeFireLevelUpTier[];
  hasNotEligibleFailure: boolean;
}

export function resolveOrderLevelUpTiers(
  order: Pick<Order, 'gameId' | 'productId' | 'productSku' | 'productName' | 'productAmount'>,
  calls: DispatchCallResult[]
): OrderLevelUpResolution {
  if (!isFreeFireGameId(order.gameId)) {
    return {
      isLevelUp: false,
      allTiers: [],
      succeededTiers: [],
      notEligibleTiers: [],
      hasNotEligibleFailure: false,
    };
  }

  const productTiers = resolveLevelUpTiersFromProduct({
    id: order.productId,
    sku: order.productSku,
    name: order.productName,
    amount: order.productAmount,
    calls,
  });

  const isLevelUp =
    productTiers.length > 0 ||
    /nivel|level[_\s-]*up/i.test(`${order.productId} ${order.productSku} ${order.productName}`);

  if (!isLevelUp) {
    return {
      isLevelUp: false,
      allTiers: [],
      succeededTiers: [],
      notEligibleTiers: [],
      hasNotEligibleFailure: false,
    };
  }

  const succeededSet = new Set<FreeFireLevelUpTier>();
  const notEligibleSet = new Set<FreeFireLevelUpTier>();
  let hasNotEligibleFailure = false;

  for (const call of calls) {
    const callTier = resolveLevelUpTierFromPackageId(call.packageId);
    const callTiers = callTier ? [callTier] : productTiers;

    if (call.status === 'success') {
      for (const tier of callTiers) succeededSet.add(tier);
      continue;
    }

    if (call.status === 'error') {
      const errorCode =
        call.failureCode ??
        (call as { errorCode?: string | null }).errorCode ??
        null;
      const notEligible = isCentralOneNotEligibleFailure({
        code: errorCode,
        action: call.failureAction ?? null,
        message: call.error ?? null,
      });
      if (notEligible) {
        hasNotEligibleFailure = true;
        for (const tier of callTiers) notEligibleSet.add(tier);
      }
    }
  }

  return {
    isLevelUp: true,
    allTiers: productTiers,
    succeededTiers: Array.from(succeededSet).sort((a, b) => a - b),
    notEligibleTiers: Array.from(notEligibleSet).sort((a, b) => a - b),
    hasNotEligibleFailure,
  };
}
