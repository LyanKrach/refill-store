// refill-store/functions/src/services/ffProfileEnricher.ts

export interface EnrichedFreeFireProfile {
  uid: string;
  nickname: string;
  level: number | null;
  region: string | null;
  regionLabel: string;
  likes: number;
  rank: number | null;
  rankPoints: number | null;
  csRank: number | null;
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
}

const DEFAULT_TIMEOUT_MS = 1500;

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

    return data?.ok && data.profile ? data.profile : null;
  } catch {
    return null;
  } finally {
    clearTimeout(timeout);
  }
}