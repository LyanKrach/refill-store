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

const DEFAULT_TIMEOUT_MS = 5000;
const RETRY_TIMEOUT_MS = 2200;
const RETRY_DELAY_MS = 200;
const MARK_OWNED_TIMEOUT_MS = 2000;
const PROFILE_CACHE_TTL_MS = 90_000;
const WORKER_UNAVAILABLE_COOLDOWN_MS = 60_000;
const MAX_CACHE_ENTRIES = 500;

interface CacheEntry {
  profile: EnrichedFreeFireProfile;
  expiresAt: number;
}

const profileCache = new Map<string, CacheEntry>();
let workerUnavailableUntil = 0;

export function resetEnricherStateForTests(): void {
  profileCache.clear();
  workerUnavailableUntil = 0;
}

function getCachedProfile(key: string): EnrichedFreeFireProfile | null {
  const entry = profileCache.get(key);
  if (!entry) return null;
  if (entry.expiresAt <= Date.now()) {
    profileCache.delete(key);
    return null;
  }
  return entry.profile;
}

function setCachedProfile(key: string, profile: EnrichedFreeFireProfile): void {
  if (profileCache.size >= MAX_CACHE_ENTRIES) {
    const firstKey = profileCache.keys().next().value;
    if (firstKey) profileCache.delete(firstKey);
  }
  profileCache.set(key, {
    profile,
    expiresAt: Date.now() + PROFILE_CACHE_TTL_MS,
  });
}

function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

interface FetchProfileResult {
  profile: EnrichedFreeFireProfile | null;
  retryable: boolean;
  status: number | null;
  errorMessage: string | null;
  elapsedMs: number;
}

async function fetchProfileOnce(
  url: string,
  apiKey: string,
  timeoutMs: number
): Promise<FetchProfileResult> {
  const startedAt = Date.now();
  const controller = new AbortController();
  const timeout = setTimeout(() => controller.abort(), timeoutMs);

  try {
    const res = await fetch(url, {
      method: 'GET',
      headers: {
        Accept: 'application/json',
        ...(apiKey ? { 'x-api-key': apiKey } : {}),
      },
      signal: controller.signal,
    });
    const elapsedMs = Date.now() - startedAt;

    if (!res.ok) {
      return {
        profile: null,
        retryable: res.status >= 500 && res.status !== 503,
        status: res.status,
        errorMessage: `http_${res.status}`,
        elapsedMs,
      };
    }

    const data = (await res.json()) as {
      ok?: boolean;
      profile?: EnrichedFreeFireProfile | null;
    };

    if (!data?.ok || !data.profile) {
      return {
        profile: null,
        retryable: false,
        status: res.status,
        errorMessage: 'empty_profile',
        elapsedMs,
      };
    }

    return {
      profile: {
        ...data.profile,
        csRank: data.profile.csRank ?? null,
        csRankingPoints: data.profile.csRankingPoints ?? null,
        ownedLevelUpTiers: normalizeLevelUpTierList(data.profile.ownedLevelUpTiers),
      },
      retryable: false,
      status: res.status,
      errorMessage: null,
      elapsedMs,
    };
  } catch (err) {
    const elapsedMs = Date.now() - startedAt;
    const message = err instanceof Error ? `${err.name}: ${err.message}` : String(err);
    return {
      profile: null,
      retryable: true,
      status: null,
      errorMessage: message,
      elapsedMs,
    };
  } finally {
    clearTimeout(timeout);
  }
}

export async function fetchEnrichedFreeFireProfile(
  uid: string,
  options?: { regionHint?: string; timeoutMs?: number }
): Promise<EnrichedFreeFireProfile | null> {
  const baseUrl = (process.env.FF_PROFILE_SERVICE_URL || '').replace(/\/+$/, '');
  const apiKey = process.env.FF_PROFILE_API_KEY || '';
  const cleanUid = (uid || '').trim();

  if (!baseUrl || !/^\d{5,15}$/.test(cleanUid)) {
    return null;
  }

  const regionHint = options?.regionHint?.trim().toUpperCase() || '';
  const cacheKey = `${cleanUid}:${regionHint || 'AUTO'}`;
  const cached = getCachedProfile(cacheKey);
  if (cached) {
    return cached;
  }

  if (Date.now() < workerUnavailableUntil) {
    return null;
  }

  const query = options?.regionHint
    ? `?region=${encodeURIComponent(options.regionHint)}`
    : '';
  const url = `${baseUrl}/api/ff/profile/${encodeURIComponent(cleanUid)}${query}`;

  let attempts = 1;
  let result = await fetchProfileOnce(url, apiKey, options?.timeoutMs ?? DEFAULT_TIMEOUT_MS);

  if (result.status === 503) {
    workerUnavailableUntil = Date.now() + WORKER_UNAVAILABLE_COOLDOWN_MS;
    log.warn('No se pudo obtener perfil enriquecido de Free Fire (worker unavailable)', {
      uid: cleanUid,
      status: result.status,
      error: result.errorMessage,
      elapsedMs: result.elapsedMs,
      attempts,
      cooldownMs: WORKER_UNAVAILABLE_COOLDOWN_MS,
    });
    return null;
  }

  if (!result.profile && result.retryable) {
    attempts = 2;
    await sleep(RETRY_DELAY_MS);
    result = await fetchProfileOnce(url, apiKey, RETRY_TIMEOUT_MS);
  }

  if (result.profile) {
    workerUnavailableUntil = 0;
    setCachedProfile(cacheKey, result.profile);
    return result.profile;
  }

  if (result.status === 503) {
    workerUnavailableUntil = Date.now() + WORKER_UNAVAILABLE_COOLDOWN_MS;
  }

  log.warn('No se pudo obtener perfil enriquecido de Free Fire', {
    uid: cleanUid,
    status: result.status,
    error: result.errorMessage,
    elapsedMs: result.elapsedMs,
    attempts,
  });
  return null;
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