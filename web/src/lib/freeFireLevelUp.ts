import type { EnrichedFreeFireProfile } from '@/components/PlayerProfileCard';
import type { PublicProduct } from '@/types/models';

export const FREE_FIRE_LEVEL_UP_TIERS = [6, 10, 15, 20, 25, 30] as const;
const VALID_TIER_SET = new Set<number>(FREE_FIRE_LEVEL_UP_TIERS);

export interface LevelUpPackageSpec {
  isLevelUp: boolean;
  isCombo: boolean;
  requiredLevel: number | null;
  tiers: number[];
}

export interface LevelUpEligibility {
  blocked: boolean;
  kind: 'owned' | 'level' | null;
  badge: string | null;
  reason: string | null;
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

function extractTierFromText(text: string): number | null {
  const match = text.toLowerCase().match(/(?:nivel|level[_\s-]*up|lvl|level)\D*(\d{1,2})\b/);
  if (!match) return null;
  const n = Number(match[1]);
  return VALID_TIER_SET.has(n) ? n : null;
}

export function resolveLevelUpPackageSpec(
  product: Pick<PublicProduct, 'id' | 'sku' | 'name' | 'kind' | 'amount'> | null | undefined
): LevelUpPackageSpec {
  if (!product || product.kind !== 'level_up') {
    return {
      isLevelUp: false,
      isCombo: false,
      requiredLevel: null,
      tiers: [],
    };
  }

  const texts = [product.id ?? '', product.sku ?? '', product.name ?? ''].filter(Boolean);
  if (texts.some(isComboText)) {
    return {
      isLevelUp: true,
      isCombo: true,
      requiredLevel: 30,
      tiers: [...FREE_FIRE_LEVEL_UP_TIERS],
    };
  }

  for (const text of texts) {
    const tier = extractTierFromText(text);
    if (tier !== null) {
      return {
        isLevelUp: true,
        isCombo: false,
        requiredLevel: tier,
        tiers: [tier],
      };
    }
  }

  if (typeof product.amount === 'number' && VALID_TIER_SET.has(product.amount)) {
    return {
      isLevelUp: true,
      isCombo: false,
      requiredLevel: product.amount,
      tiers: [product.amount],
    };
  }

  return {
    isLevelUp: true,
    isCombo: false,
    requiredLevel: null,
    tiers: [],
  };
}

export function getLevelUpEligibility(
  product: Pick<PublicProduct, 'id' | 'sku' | 'name' | 'kind' | 'amount'> | null | undefined,
  profile: EnrichedFreeFireProfile | null | undefined
): LevelUpEligibility {
  const spec = resolveLevelUpPackageSpec(product);
  if (!spec.isLevelUp) {
    return { blocked: false, kind: null, badge: null, reason: null };
  }

  // Capa 2: memoria persistente local de paquetes ya adquiridos o rechazados por límite.
  const ownedSet = new Set(
    Array.isArray(profile?.ownedLevelUpTiers) ? profile.ownedLevelUpTiers : []
  );
  if (spec.tiers.length > 0 && spec.tiers.some((tier) => ownedSet.has(tier))) {
    return {
      blocked: true,
      kind: 'owned',
      badge: 'Ya adquirido',
      reason: spec.isCombo
        ? 'Esta cuenta ya adquirió al menos un nivel de este combo de Aumento de Nivel.'
        : 'Esta cuenta ya adquirió este paquete de Aumento de Nivel (compra única por ID).',
    };
  }

  // Capa 1: nivel mínimo requerido según el perfil real de Free Fire.
  if (
    typeof profile?.level === 'number' &&
    Number.isFinite(profile.level) &&
    spec.requiredLevel !== null &&
    profile.level < spec.requiredLevel
  ) {
    return {
      blocked: true,
      kind: 'level',
      badge: `Requiere nivel ${spec.requiredLevel}`,
      reason: `Tu cuenta es nivel ${profile.level} y este paquete requiere nivel ${spec.requiredLevel}.`,
    };
  }

  return { blocked: false, kind: null, badge: null, reason: null };
}
