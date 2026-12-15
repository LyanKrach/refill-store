// refill-store/web/src/lib/freeFireRanks.ts

export type FreeFireRankMode = 'br' | 'de';

export type FreeFireRankTier =
  | 'bronze'
  | 'silver'
  | 'gold'
  | 'platinum'
  | 'diamond'
  | 'heroic'
  | 'master'
  | 'grandmaster'
  | 'unknown';

export interface DecodedFreeFireRank {
  mode: FreeFireRankMode;
  tier: FreeFireRankTier;
  label: string;
  shortBadgeLabel: string;
  stars: number | null;
  points: number | null;
  tooltip: string;
}

export interface RankTierStyle {
  pillClassName: string;
  primaryHex: string;
  secondaryHex: string;
  accentHex: string;
  strokeHex: string;
}

export const RANK_TIER_STYLES: Record<FreeFireRankTier, RankTierStyle> = {
  bronze: {
    pillClassName: 'border-amber-700/45 bg-amber-900/20 text-amber-200',
    primaryHex: '#CD7F32',
    secondaryHex: '#8C4A1C',
    accentHex: '#F3B87E',
    strokeHex: '#F6C896',
  },
  silver: {
    pillClassName: 'border-slate-400/40 bg-slate-500/15 text-slate-200',
    primaryHex: '#CBD5E1',
    secondaryHex: '#64748B',
    accentHex: '#F8FAFC',
    strokeHex: '#E2E8F0',
  },
  gold: {
    pillClassName: 'border-amber-400/45 bg-amber-500/15 text-amber-200',
    primaryHex: '#FACC15',
    secondaryHex: '#B45309',
    accentHex: '#FEF08A',
    strokeHex: '#FDE047',
  },
  platinum: {
    pillClassName: 'border-teal-400/45 bg-teal-500/15 text-teal-200',
    primaryHex: '#2DD4BF',
    secondaryHex: '#0F766E',
    accentHex: '#99F6E4',
    strokeHex: '#5EEAD4',
  },
  diamond: {
    pillClassName: 'border-sky-400/45 bg-sky-500/15 text-sky-200',
    primaryHex: '#38BDF8',
    secondaryHex: '#1D4ED8',
    accentHex: '#BAE6FD',
    strokeHex: '#7DD3FC',
  },
  heroic: {
    pillClassName: 'border-rose-500/45 bg-rose-500/15 text-rose-200',
    primaryHex: '#F43F5E',
    secondaryHex: '#9F1239',
    accentHex: '#FBBF24',
    strokeHex: '#FDA4AF',
  },
  master: {
    pillClassName: 'border-purple-400/45 bg-purple-500/15 text-purple-200',
    primaryHex: '#C084FC',
    secondaryHex: '#6D28D9',
    accentHex: '#FACC15',
    strokeHex: '#E9D5FF',
  },
  grandmaster: {
    pillClassName: 'border-red-500/55 bg-red-600/20 text-amber-200',
    primaryHex: '#EF4444',
    secondaryHex: '#991B1B',
    accentHex: '#FDE047',
    strokeHex: '#FBBF24',
  },
  unknown: {
    pillClassName: 'border-base-500 bg-base-800/90 text-slate-200',
    primaryHex: '#94A3B8',
    secondaryHex: '#334155',
    accentHex: '#E2E8F0',
    strokeHex: '#CBD5E1',
  },
};

const DIVISION_INFO: Record<number, { tier: FreeFireRankTier; label: string; deStarBase: number }> = {
  301: { tier: 'bronze', label: 'Bronce I', deStarBase: 0 },
  302: { tier: 'bronze', label: 'Bronce II', deStarBase: 3 },
  303: { tier: 'bronze', label: 'Bronce III', deStarBase: 6 },
  304: { tier: 'silver', label: 'Plata I', deStarBase: 9 },
  305: { tier: 'silver', label: 'Plata II', deStarBase: 13 },
  306: { tier: 'silver', label: 'Plata III', deStarBase: 17 },
  307: { tier: 'gold', label: 'Oro I', deStarBase: 21 },
  308: { tier: 'gold', label: 'Oro II', deStarBase: 25 },
  309: { tier: 'gold', label: 'Oro III', deStarBase: 29 },
  310: { tier: 'gold', label: 'Oro IV', deStarBase: 33 },
  311: { tier: 'platinum', label: 'Platino I', deStarBase: 37 },
  312: { tier: 'platinum', label: 'Platino II', deStarBase: 42 },
  313: { tier: 'platinum', label: 'Platino III', deStarBase: 47 },
  314: { tier: 'platinum', label: 'Platino IV', deStarBase: 52 },
  315: { tier: 'platinum', label: 'Platino V', deStarBase: 57 },
  316: { tier: 'diamond', label: 'Diamante I', deStarBase: 62 },
  317: { tier: 'diamond', label: 'Diamante II', deStarBase: 67 },
  318: { tier: 'diamond', label: 'Diamante III', deStarBase: 72 },
  319: { tier: 'diamond', label: 'Diamante IV', deStarBase: 77 },
  320: { tier: 'diamond', label: 'Diamante V', deStarBase: 82 },
};

const DE_HEROIC_STAR_BASE = 87;

function sanitizePositiveInt(value?: number | null): number | null {
  if (typeof value !== 'number' || !Number.isFinite(value)) return null;
  const int = Math.trunc(value);
  return int > 0 ? int : null;
}

export function decodeBrRank(
  rank?: number | null,
  rankPoints?: number | null
): DecodedFreeFireRank | null {
  const code = sanitizePositiveInt(rank);
  if (code == null) return null;

  const points = sanitizePositiveInt(rankPoints);
  const pointsSuffix = points != null ? ` · ${points.toLocaleString('es-VE')} pts` : '';

  const division = DIVISION_INFO[code];
  if (division) {
    return {
      mode: 'br',
      tier: division.tier,
      label: division.label,
      shortBadgeLabel: `BR · ${division.label}`,
      stars: null,
      points,
      tooltip: `Battle Royale · ${division.label}${pointsSuffix}`,
    };
  }

  if (code >= 321 && code <= 325) {
    const stars = code - 320;
    const label = `Heroico ${stars}★`;
    return {
      mode: 'br',
      tier: 'heroic',
      label,
      shortBadgeLabel: `BR · ${label}`,
      stars,
      points,
      tooltip: `Battle Royale · ${label}${pointsSuffix}`,
    };
  }

  if (code === 326) {
    const label = 'Heroico Élite';
    return {
      mode: 'br',
      tier: 'heroic',
      label,
      shortBadgeLabel: `BR · ${label}`,
      stars: null,
      points,
      tooltip: `Battle Royale · ${label}${pointsSuffix}`,
    };
  }

  if (code >= 327 && code <= 330) {
    const label = 'Maestro';
    return {
      mode: 'br',
      tier: 'master',
      label,
      shortBadgeLabel: `BR · ${label}`,
      stars: null,
      points,
      tooltip: `Battle Royale · ${label}${pointsSuffix}`,
    };
  }

  if (code >= 331 && code <= 340) {
    const label = 'Gran Maestro';
    return {
      mode: 'br',
      tier: 'grandmaster',
      label,
      shortBadgeLabel: `BR · ${label}`,
      stars: null,
      points,
      tooltip: `Battle Royale · ${label}${pointsSuffix}`,
    };
  }

  return {
    mode: 'br',
    tier: 'unknown',
    label: 'Clasificatoria',
    shortBadgeLabel: 'BR Clasificatoria',
    stars: null,
    points,
    tooltip: `Battle Royale · Clasificatoria${pointsSuffix}`,
  };
}

export function decodeDeRank(
  csRank?: number | null,
  csRankingPoints?: number | null
): DecodedFreeFireRank | null {
  const code = sanitizePositiveInt(csRank);
  if (code == null) return null;

  const points = sanitizePositiveInt(csRankingPoints);

  const division = DIVISION_INFO[code];
  if (division) {
    const stars =
      points != null && points >= division.deStarBase
        ? points - division.deStarBase
        : null;
    const starSuffix = stars != null && stars > 0 ? ` · ${stars}★` : '';
    return {
      mode: 'de',
      tier: division.tier,
      label: division.label,
      shortBadgeLabel: `DE · ${division.label}`,
      stars,
      points,
      tooltip: `Duelo de Escuadras · ${division.label}${starSuffix}`,
    };
  }

  let eliteTier: { tier: FreeFireRankTier; name: string } | null = null;
  if (code >= 321 && code <= 322) {
    eliteTier = { tier: 'heroic', name: 'Heroico' };
  } else if (code >= 323 && code <= 324) {
    eliteTier = { tier: 'master', name: 'Maestro' };
  } else if (code >= 325 && code <= 340) {
    eliteTier = { tier: 'grandmaster', name: 'Gran Maestro' };
  }

  if (eliteTier) {
    const stars =
      points != null && points >= DE_HEROIC_STAR_BASE
        ? points - DE_HEROIC_STAR_BASE
        : null;
    const label =
      stars != null && stars > 0 ? `${eliteTier.name} ${stars}★` : eliteTier.name;
    return {
      mode: 'de',
      tier: eliteTier.tier,
      label,
      shortBadgeLabel: `DE · ${label}`,
      stars,
      points,
      tooltip: `Duelo de Escuadras · ${label}`,
    };
  }

  return {
    mode: 'de',
    tier: 'unknown',
    label: 'Clasificatoria',
    shortBadgeLabel: 'DE Clasificatoria',
    stars: null,
    points,
    tooltip: 'Duelo de Escuadras · Clasificatoria',
  };
}
