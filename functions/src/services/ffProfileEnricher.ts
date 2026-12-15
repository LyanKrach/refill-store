// refill-store/functions/src/services/ffProfileEnricher.ts
import {
  normalizeLevelUpTierList,
  type FreeFireLevelUpTier,
} from '../lib/freeFireLevelUp';
import { log } from '../lib/logger';

export interface EnrichedFreeFireProfile {
  uid: string;
  nickname: string;
  level: number | null;
  region: string | null;
  regionLabel: string;
  likes: number;
  rank: number | null;
  rankPoints: number | null;
  csRank?: number | null;
  csRankingPoints?: number | null;
  primeLevel: number | null;
  avatarId: number | null;
  avatarUrl: string | null;
  avatarFallbackUrl: string | null;
  createdAt: string | null;
  accountAgeLabel: string | null;
  lastLoginAt: string | null;
  lastLoginLabel: string | null;
  clan: { name: string; level: number | null } | null;
  pet: {
    id: number;
    level: number | null;
    imageUrl: string;
    fallbackUrl: string;
  } | null;
  signature: string | null;
  ownedLevelUpTiers?: FreeFireLevelUpTier[];
}

const DEFAULT_TIMEOUT_MS = 1500;
const MARK_OWNED_TIMEOUT_MS = 2000;

export async function fetchEnrichedFreeFireProfile(
  uid: string,
  options?: { regionHint?: string; timeoutMs?: number }
): Promise<EnrichedFreeFireProfile | null> {
  const baseUrl = (process.env.FF_PROFILE_SERVICE_URL || '').replace(/\/+$/, '');
  const apiKey = process.env.FF_PROFILE_API_KEY || '';

  if (!baseUrl || !/^\d{5,15}$/.test(uid.trim())) {
    return null;
  }

  const controller = new AbortController();
  const timeout = setTimeout(
    () => controller.abort(),
    options?.timeoutMs ?? DEFAULT_TIMEOUT_MS
  );

  try {
    const query = options?.regionHint
      ? `?region=${encodeURIComponent(options.regionHint)}`
      : '';
    const res = await fetch(
      `${baseUrl}/api/ff/profile/${encodeURIComponent(uid.trim())}${query}`,
      {
        method: 'GET',
        headers: {
          Accept: 'application/json',
          ...(apiKey ? { 'x-api-key': apiKey } : {}),
        },
        signal: controller.signal,
      }
    );

    if (!res.ok) return null;
    const data = (await res.json()) as {
      ok?: boolean;
      profile?: EnrichedFreeFireProfile | null;
    };

    if (!data?.ok || !data.profile) return null;

    return {
      ...data.profile,
      csRank: data.profile.csRank ?? null,
      csRankingPoints: data.profile.csRankingPoints ?? null,
      ownedLevelUpTiers: normalizeLevelUpTierList(data.profile.ownedLevelUpTiers),
    };
  } catch {
    return null;
  } finally {
    clearTimeout(timeout);
  }
}

export async function markFreeFireLevelUpOwned(params: {
  uid: string;
  tiers: number[];
  reason: 'order_completed' | 'provider_not_eligible';
  orderCode?: string;
  timeoutMs?: number;
}): Promise<boolean> {
  const baseUrl = (process.env.FF_PROFILE_SERVICE_URL || '').replace(/\/+$/, '');
  const apiKey = process.env.FF_PROFILE_API_KEY || '';
  const cleanUid = (params.uid || '').trim();
  const tiers = normalizeLevelUpTierList(params.tiers);

  if (!baseUrl || !apiKey || !/^\d{5,15}$/.test(cleanUid) || tiers.length === 0) {
    return false;
  }

  const controller = new AbortController();
  const timeout = setTimeout(
    () => controller.abort(),
    params.timeoutMs ?? MARK_OWNED_TIMEOUT_MS
  );

  try {
    const res = await fetch(`${baseUrl}/api/ff/levelup/mark-owned`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        Accept: 'application/json',
        'x-api-key': apiKey,
      },
      body: JSON.stringify({
        uid: cleanUid,
        tiers,
        reason: params.reason,
        ...(params.orderCode ? { orderCode: params.orderCode } : {}),
      }),
      signal: controller.signal,
    });

    if (!res.ok) {
      log.warn('No se pudo registrar levelup owned en ff-profile-service', {
        status: res.status,
        reason: params.reason,
        orderCode: params.orderCode ?? null,
        tiers,
      });
      return false;
    }

    return true;
  } catch (err) {
    log.warn('Error de red al registrar levelup owned en ff-profile-service', {
      reason: params.reason,
      orderCode: params.orderCode ?? null,
      tiers,
      error: err instanceof Error ? err.message : String(err),
    });
    return false;
  } finally {
    clearTimeout(timeout);
  }
}