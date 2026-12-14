import type { NextFunction, Request, Response } from 'express';
import { now, privateSecurityConfigDoc } from '../config/firebase';
import { clientIp, inCidr, ipv4ToInt, normalizeIpToken } from '../lib/http';
import { log } from '../lib/logger';

const CACHE_TTL_MS = 60_000;

let cachedIps: string[] = [];
let cachedAt = 0;

function normalizeEntry(raw: string): string {
  return normalizeIpToken(raw).toLowerCase();
}

function parseEnvBlockedIps(): string[] {
  const raw = process.env.BLOCKED_IPS;
  if (!raw) return [];
  return raw
    .split(',')
    .map((entry) => normalizeEntry(entry))
    .filter(Boolean);
}

/** Verifica si una IP normalizada coincide con una IP exacta o prefijo CIDR IPv4. */
export function matchesBlockedEntry(ip: string, rawEntry: string): boolean {
  const normalizedIp = normalizeEntry(ip);
  const entry = normalizeEntry(rawEntry);
  if (!normalizedIp || !entry) return false;

  const slashIdx = entry.indexOf('/');
  if (slashIdx === -1) {
    return normalizedIp === entry;
  }

  const baseIp = entry.slice(0, slashIdx);
  const prefixStr = entry.slice(slashIdx + 1);
  if (!/^\d{1,2}$/.test(prefixStr)) return false;
  const prefix = Number(prefixStr);
  if (prefix < 0 || prefix > 32) return false;

  const ipInt = ipv4ToInt(normalizedIp);
  if (ipInt === null) return false;
  return inCidr(ipInt, baseIp, prefix);
}

export function invalidateIpBlocklistCache(): void {
  cachedAt = 0;
}

export async function addBlockedIp(
  ip: string,
  meta: { reason: string; addedBy: string; requestId?: string | null }
): Promise<string | null> {
  const clean = normalizeEntry(ip);
  if (!clean) return null;

  const docRef = privateSecurityConfigDoc();
  const key = clean.replace(/[.:/]/g, '_');
  const timestamp = now();
  const snap = await docRef.get();
  const currentData = (snap.exists ? snap.data() : undefined) as { blockedIps?: unknown } | undefined;
  const existing = Array.isArray(currentData?.blockedIps)
    ? currentData.blockedIps
        .filter((item): item is string => typeof item === 'string')
        .map((item) => normalizeEntry(item))
        .filter(Boolean)
    : [];
  const nextBlockedIps = existing.includes(clean) ? existing : [...existing, clean];

  await docRef.set(
    {
      blockedIps: nextBlockedIps,
      blockedIpsMeta: {
        [key]: {
          ip: clean,
          reason: meta.reason,
          addedBy: meta.addedBy,
          ...(meta.requestId ? { requestId: meta.requestId } : {}),
          addedAt: timestamp,
        },
      },
      updatedAt: timestamp,
    },
    { merge: true }
  );

  cachedIps = nextBlockedIps;
  cachedAt = Date.now();
  return clean;
}

export interface IpBlocklistOptions {
  ttlMs?: number;
  loadBlockedIps?: () => Promise<string[]>;
  nowMs?: () => number;
}

async function defaultLoadBlockedIps(): Promise<string[]> {
  const snap = await privateSecurityConfigDoc().get();
  if (!snap.exists) return [];
  const data = snap.data() as { blockedIps?: unknown } | undefined;
  if (!Array.isArray(data?.blockedIps)) return [];
  return data.blockedIps
    .filter((item): item is string => typeof item === 'string')
    .map((item) => normalizeEntry(item))
    .filter(Boolean);
}

export function createIpBlocklistMiddleware(options: IpBlocklistOptions = {}) {
  const ttlMs = options.ttlMs ?? CACHE_TTL_MS;
  const loadBlockedIps = options.loadBlockedIps ?? defaultLoadBlockedIps;
  const nowMs = options.nowMs ?? (() => Date.now());
  const useSharedCache = !options.loadBlockedIps;

  let localIps: string[] = [];
  let localAt = 0;

  async function getBlockedList(): Promise<string[]> {
    const currentNow = nowMs();
    const currentIps = useSharedCache ? cachedIps : localIps;
    const currentAt = useSharedCache ? cachedAt : localAt;

    if (currentAt > 0 && currentNow - currentAt < ttlMs) {
      return [...new Set([...currentIps, ...parseEnvBlockedIps()])];
    }

    try {
      const loaded = await loadBlockedIps();
      const normalized = loaded.map(normalizeEntry).filter(Boolean);
      if (useSharedCache) {
        cachedIps = normalized;
        cachedAt = currentNow;
      } else {
        localIps = normalized;
        localAt = currentNow;
      }
      return [...new Set([...normalized, ...parseEnvBlockedIps()])];
    } catch (error) {
      log.warn('Fallo leyendo privateConfig/security para bloqueo de IP (fail-open)', {
        error: error instanceof Error ? error.message : String(error),
      });
      return [...new Set([...currentIps, ...parseEnvBlockedIps()])];
    }
  }

  return async function ipBlocklist(req: Request, res: Response, next: NextFunction) {
    const ip = clientIp(req);
    if (!ip) return next();

    const blocked = await getBlockedList();
    if (blocked.some((entry) => matchesBlockedEntry(ip, entry))) {
      res.status(403).json({
        ok: false,
        error: { code: 'forbidden', message: 'Acceso denegado.' },
      });
      return;
    }

    return next();
  };
}

export const ipBlocklistMiddleware = createIpBlocklistMiddleware();
