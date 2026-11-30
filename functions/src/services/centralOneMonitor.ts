/**
 * Monitor automático de disponibilidad y mantenimiento de Central One.
 *
 * Consulta el portal web de Central One (y su API `/balance` si hay API key)
 * con timeout corto y aplica histéresis anti-flapping para sincronizar el
 * estado de mantenimiento automático sin sobrescribir el interruptor manual.
 */
import { centralOneApiKey, centralOneBaseUrl, centralOnePortalUrl } from '../config/env';
import { configDoc, db, now, privateCentralOneConfigDoc } from '../config/firebase';
import { log } from '../lib/logger';
import * as audit from './audit';
import {
  DEFAULT_CENTRAL_ONE_MAINTENANCE_STATE,
  isEffectiveMaintenanceActive,
} from '../lib/maintenance';
import { getConfig, invalidateConfigCache } from './settings';
import type { CentralOneMaintenanceState, MaintenanceSource, TimestampLike } from '../types/models';

export const CENTRAL_ONE_MAINTENANCE_TIMEOUT_MS = 7_000;
export const CENTRAL_ONE_HYSTERESIS_CHECKS = 2;

export const CENTRAL_ONE_MAINTENANCE_MARKERS = [
  'estamos en mantenimiento',
  'we are under maintenance',
  'temporalmente fuera de servicio',
  'under maintenance',
] as const;

export type CentralOneProbeOutcome = 'up' | 'down_immediate' | 'down_transient';

export interface CentralOneProbeResult {
  outcome: CentralOneProbeOutcome;
  reason: string;
  httpStatus: number | null;
}

export interface CentralOneStateTransition {
  state: CentralOneMaintenanceState;
  changed: boolean;
  previousActive: boolean;
}

export interface CheckCentralOneOptions {
  fetchImpl?: typeof fetch;
  portalUrl?: string;
  apiBaseUrl?: string;
  apiKey?: string;
  timeoutMs?: number;
  /**
   * Cuando es `true` (botón "Verificar ahora"), si el resultado es concluyente
   * (`down_immediate` o `up`) aplica inmediatamente y sobrescribe
   * `features.maintenanceMode` con `maintenanceSource: 'central_one_sync'`.
   */
  forceOverride?: boolean;
  actorUid?: string | null;
  actorEmail?: string | null;
  ip?: string | null;
}

export interface CheckCentralOneResult {
  state: CentralOneMaintenanceState;
  changed: boolean;
  previousActive: boolean;
  probeOutcome: CentralOneProbeOutcome;
  manualMaintenanceMode: boolean;
  maintenanceModeChanged: boolean;
  maintenanceSource: MaintenanceSource;
  autoSyncCentralOneMaintenance: boolean;
  effectiveMaintenanceMode: boolean;
  monitoredUrl: string;
  configUpdated: boolean;
}

/** Detecta marcadores explícitos de la pantalla de mantenimiento de Central One. */
export function containsMaintenanceMarker(body: string): boolean {
  if (!body) return false;
  const normalized = body.toLowerCase();
  return CENTRAL_ONE_MAINTENANCE_MARKERS.some((marker) => normalized.includes(marker));
}

/** Detecta si la URL final o el header `Location` apunta a una ruta de mantenimiento. */
export function isMaintenanceUrlOrLocation(url?: string | null, location?: string | null): boolean {
  for (const candidate of [url, location]) {
    if (!candidate) continue;
    const normalized = candidate.toLowerCase();
    if (/\/(mantenimiento|maintenance)(\/|$|\?|#)/.test(normalized)) {
      return true;
    }
  }
  return false;
}

/**
 * Resuelve la URL del portal de revendedores de Central One (`/reseller`).
 * La raíz `/` es una portada pública que responde 200 incluso en mantenimiento,
 * mientras `/reseller` redirige a `/mantenimiento` cuando el portal cierra.
 */
export function resolveCentralOneMonitorUrl(portalUrl: string = centralOnePortalUrl()): string {
  const cleaned = portalUrl.trim().replace(/\/+$/, '');
  try {
    const parsed = new URL(cleaned);
    if (parsed.pathname === '' || parsed.pathname === '/') {
      parsed.pathname = '/reseller';
    }
    return parsed.toString().replace(/\/+$/, '');
  } catch {
    return cleaned.endsWith('/reseller') ? cleaned : `${cleaned}/reseller`;
  }
}

/** Clasifica una respuesta HTTP o error de red en `up`, `down_immediate` o `down_transient`. */
export function evaluateCentralOneProbeResponse(input: {
  status?: number | null;
  body?: string;
  url?: string | null;
  location?: string | null;
  error?: unknown;
}): CentralOneProbeResult {
  if (input.error !== undefined && input.error !== null) {
    const errName = (input.error as { name?: unknown })?.name;
    const isTimeout = errName === 'AbortError' || errName === 'TimeoutError';
    return {
      outcome: 'down_transient',
      reason: isTimeout ? 'timeout' : 'network_error',
      httpStatus: null,
    };
  }

  const status = typeof input.status === 'number' ? input.status : null;
  const body = input.body ?? '';

  if (status === 503) {
    return {
      outcome: 'down_immediate',
      reason: 'http_503',
      httpStatus: 503,
    };
  }

  if (isMaintenanceUrlOrLocation(input.url, input.location) || containsMaintenanceMarker(body)) {
    return {
      outcome: 'down_immediate',
      reason: 'maintenance_page_detected',
      httpStatus: status,
    };
  }

  if (status === null) {
    return {
      outcome: 'down_transient',
      reason: 'network_error',
      httpStatus: null,
    };
  }

  if (status === 502 || status === 504 || status >= 500) {
    return {
      outcome: 'down_transient',
      reason: `http_${status}`,
      httpStatus: status,
    };
  }

  return {
    outcome: 'up',
    reason: 'operational',
    httpStatus: status,
  };
}

/**
 * Calcula la transición de estado de mantenimiento aplicando:
 * - Activación inmediata en `503` o marcadores explícitos.
 * - Histéresis de 2 fallos consecutivos para timeouts/502/504/red.
 * - Recuperación automática tras 2 chequeos sanos consecutivos.
 */
export function computeNextCentralOneMaintenanceState(
  previous: Partial<CentralOneMaintenanceState> | null | undefined,
  probe: CentralOneProbeResult,
  timestamp: TimestampLike
): CentralOneStateTransition {
  const prev: CentralOneMaintenanceState = {
    ...DEFAULT_CENTRAL_ONE_MAINTENANCE_STATE,
    ...(previous ?? {}),
  };
  const previousActive = Boolean(prev.active);

  if (probe.outcome === 'down_immediate') {
    const changed = !previousActive;
    return {
      previousActive,
      changed,
      state: {
        active: true,
        lastCheckedAt: timestamp,
        changedAt: changed ? timestamp : prev.changedAt,
        reason: probe.reason,
        httpStatus: probe.httpStatus,
        consecutiveDown: Math.min(CENTRAL_ONE_HYSTERESIS_CHECKS, (prev.consecutiveDown || 0) + 1),
        consecutiveUp: 0,
      },
    };
  }

  if (probe.outcome === 'down_transient') {
    const consecutiveDown = Math.min(CENTRAL_ONE_HYSTERESIS_CHECKS, (prev.consecutiveDown || 0) + 1);
    const active = previousActive || consecutiveDown >= CENTRAL_ONE_HYSTERESIS_CHECKS;
    const changed = active !== previousActive;
    return {
      previousActive,
      changed,
      state: {
        active,
        lastCheckedAt: timestamp,
        changedAt: changed ? timestamp : prev.changedAt,
        reason: probe.reason,
        httpStatus: probe.httpStatus,
        consecutiveDown,
        consecutiveUp: 0,
      },
    };
  }

  const consecutiveUp = Math.min(CENTRAL_ONE_HYSTERESIS_CHECKS, (prev.consecutiveUp || 0) + 1);
  const active = previousActive && consecutiveUp < CENTRAL_ONE_HYSTERESIS_CHECKS;
  const changed = active !== previousActive;

  return {
    previousActive,
    changed,
    state: {
      active,
      lastCheckedAt: timestamp,
      changedAt: changed ? timestamp : prev.changedAt,
      reason: probe.reason,
      httpStatus: probe.httpStatus,
      consecutiveDown: 0,
      consecutiveUp,
    },
  };
}

async function fetchWithTimeout(
  url: string,
  fetchImpl: typeof fetch,
  timeoutMs: number,
  headers: Record<string, string>
): Promise<CentralOneProbeResult> {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeoutMs);
  try {
    const response = await fetchImpl(url, {
      method: 'GET',
      headers,
      redirect: 'follow',
      signal: controller.signal,
    });
    const body = await response.text().catch(() => '');
    const location =
      response.headers && typeof response.headers.get === 'function'
        ? response.headers.get('location')
        : null;
    return evaluateCentralOneProbeResponse({
      status: response.status,
      body,
      url: response.url,
      location,
    });
  } catch (error) {
    return evaluateCentralOneProbeResponse({ error });
  } finally {
    clearTimeout(timer);
  }
}

/**
 * Ejecuta el chequeo HTTP contra el portal de revendedores (`/reseller`) de
 * Central One y, si hay API key configurada y el portal no falló ya, valida
 * también `GET /balance`.
 */
export async function probeCentralOneHealth(options: {
  fetchImpl?: typeof fetch;
  portalUrl?: string;
  apiBaseUrl?: string;
  apiKey?: string;
  timeoutMs?: number;
} = {}): Promise<CentralOneProbeResult> {
  const fetchImpl = options.fetchImpl ?? fetch;
  const portalUrl = resolveCentralOneMonitorUrl(options.portalUrl ?? centralOnePortalUrl());
  const apiBaseUrl = (options.apiBaseUrl ?? centralOneBaseUrl()).replace(/\/+$/, '');
  const apiKey = (options.apiKey ?? centralOneApiKey()).trim();
  const timeoutMs = options.timeoutMs ?? CENTRAL_ONE_MAINTENANCE_TIMEOUT_MS;

  const portalProbe = await fetchWithTimeout(portalUrl, fetchImpl, timeoutMs, {
    Accept: 'text/html,application/xhtml+xml,application/json;q=0.9,*/*;q=0.8',
    'User-Agent': 'RefillStore-HealthMonitor/1.0',
  });

  if (portalProbe.outcome === 'down_immediate' || portalProbe.outcome === 'down_transient') {
    return portalProbe;
  }

  if (apiKey) {
    const apiProbe = await fetchWithTimeout(`${apiBaseUrl}/balance`, fetchImpl, timeoutMs, {
      Accept: 'application/json',
      Authorization: `Bearer ${apiKey}`,
    });
    if (apiProbe.outcome === 'down_immediate' || apiProbe.outcome === 'down_transient') {
      return apiProbe;
    }
    if (apiProbe.outcome === 'up') {
      return apiProbe;
    }
  }

  return portalProbe;
}

/**
 * Sondea Central One, actualiza `config/app.centralOneMaintenance` de forma atómica
 * y registra en la Bitácora cuando el estado efectivo de Central One cambia.
 */
export async function checkCentralOneMaintenance(
  options: CheckCentralOneOptions = {}
): Promise<CheckCentralOneResult> {
  const monitoredUrl = resolveCentralOneMonitorUrl(options.portalUrl ?? centralOnePortalUrl());
  const probe = await probeCentralOneHealth(options);
  const timestamp = now();
  const forceOverride = Boolean(options.forceOverride);

  const txResult = await db.runTransaction(async (tx) => {
    const snap = await tx.get(configDoc());
    const data = (snap.data() as Record<string, unknown> | undefined) ?? {};
    const features = (data.features as Record<string, unknown> | undefined) ?? {};
    const prevState = data.centralOneMaintenance as Partial<CentralOneMaintenanceState> | undefined;

    const prevMaintenanceMode = Boolean(features.maintenanceMode);
    const prevMaintenanceSource: MaintenanceSource =
      features.maintenanceSource === 'central_one_auto' ||
      features.maintenanceSource === 'central_one_sync' ||
      features.maintenanceSource === 'manual'
        ? features.maintenanceSource
        : 'manual';
    const autoSyncCentralOneMaintenance =
      typeof features.autoSyncCentralOneMaintenance === 'boolean'
        ? features.autoSyncCentralOneMaintenance
        : true;

    let transition: CentralOneStateTransition;
    let nextMaintenanceMode = prevMaintenanceMode;
    let nextMaintenanceSource: MaintenanceSource = prevMaintenanceSource;
    let shouldUpdateFeatures = false;

    if (forceOverride) {
      const prev: CentralOneMaintenanceState = {
        ...DEFAULT_CENTRAL_ONE_MAINTENANCE_STATE,
        ...(prevState ?? {}),
      };
      const previousActive = Boolean(prev.active);

      if (probe.outcome === 'down_immediate') {
        const changed = !previousActive;
        transition = {
          previousActive,
          changed,
          state: {
            active: true,
            lastCheckedAt: timestamp,
            changedAt: changed ? timestamp : prev.changedAt,
            reason: probe.reason,
            httpStatus: probe.httpStatus,
            consecutiveDown: (prev.consecutiveDown || 0) + 1,
            consecutiveUp: 0,
          },
        };
        nextMaintenanceMode = true;
        nextMaintenanceSource = 'central_one_sync';
        shouldUpdateFeatures = true;
      } else if (probe.outcome === 'up') {
        const changed = previousActive;
        transition = {
          previousActive,
          changed,
          state: {
            active: false,
            lastCheckedAt: timestamp,
            changedAt: changed ? timestamp : prev.changedAt,
            reason: probe.reason,
            httpStatus: probe.httpStatus,
            consecutiveDown: 0,
            consecutiveUp: (prev.consecutiveUp || 0) + 1,
          },
        };
        nextMaintenanceMode = false;
        nextMaintenanceSource = 'central_one_sync';
        shouldUpdateFeatures = true;
      } else {
        // Error transitorio aislado (timeout/502/504/red): conserva estado actual sin falsos positivos.
        transition = {
          previousActive,
          changed: false,
          state: {
            ...prev,
            active: previousActive,
            lastCheckedAt: timestamp,
            reason: probe.reason,
            httpStatus: probe.httpStatus,
            consecutiveDown: (prev.consecutiveDown || 0) + 1,
            consecutiveUp: 0,
          },
        };
      }
    } else {
      transition = computeNextCentralOneMaintenanceState(prevState, probe, timestamp);
      // El cron solo sincroniza `features.maintenanceMode` si `autoSync` está activo
      // Y hubo una transición real de Central One (`prevActive !== nextActive`).
      if (autoSyncCentralOneMaintenance && transition.changed) {
        nextMaintenanceMode = transition.state.active;
        nextMaintenanceSource = 'central_one_auto';
        shouldUpdateFeatures = true;
      }
    }

    let shouldWriteConfig = forceOverride;

    if (shouldUpdateFeatures) {
      shouldWriteConfig = true;
      tx.set(
        configDoc(),
        {
          centralOneMaintenance: transition.state,
          features: {
            ...features,
            maintenanceMode: nextMaintenanceMode,
            maintenanceSource: nextMaintenanceSource,
          },
        },
        { merge: true }
      );
    } else {
      const prevDown = Number(prevState?.consecutiveDown ?? 0);
      const prevUp = Number(prevState?.consecutiveUp ?? 0);
      const stateOrCountersChanged =
        transition.changed ||
        transition.state.consecutiveDown !== prevDown ||
        transition.state.consecutiveUp !== prevUp;

      if (forceOverride || stateOrCountersChanged) {
        shouldWriteConfig = true;
        tx.set(configDoc(), { centralOneMaintenance: transition.state }, { merge: true });
      }
    }

    return {
      transition,
      prevMaintenanceMode,
      nextMaintenanceMode,
      maintenanceModeChanged: nextMaintenanceMode !== prevMaintenanceMode,
      nextMaintenanceSource,
      autoSyncCentralOneMaintenance,
      shouldWriteConfig,
    };
  });

  // Guarda el último timestamp de verificación en `privateConfig/centralOne`
  // sin disparar lecturas `onSnapshot` en los clientes públicos conectados.
  if (typeof privateCentralOneConfigDoc === 'function') {
    await privateCentralOneConfigDoc()
      .set(
        {
          maintenanceLastCheckedAt: timestamp,
          maintenanceLastReason: probe.reason,
          maintenanceLastHttpStatus: probe.httpStatus,
        },
        { merge: true }
      )
      .catch(() => undefined);
  }

  if (txResult.shouldWriteConfig) {
    invalidateConfigCache();
  }
  const updatedConfig = await getConfig({ fresh: txResult.shouldWriteConfig });
  const effectiveMaintenanceMode = isEffectiveMaintenanceActive(updatedConfig);

  if (txResult.transition.changed || txResult.maintenanceModeChanged) {
    const { state } = txResult.transition;
    const modeAction = txResult.maintenanceModeChanged
      ? ` · Modo mantenimiento ${txResult.nextMaintenanceMode ? 'activado' : 'desactivado'} (${txResult.nextMaintenanceSource}).`
      : '';
    const summary = state.active
      ? `Central One en mantenimiento (${state.reason}${state.httpStatus ? ` · HTTP ${state.httpStatus}` : ''})${modeAction}`
      : `Central One operativo${modeAction || '.'}`;

    log.warn('Cambio de estado de mantenimiento de Central One', {
      active: state.active,
      reason: state.reason,
      httpStatus: state.httpStatus,
      forceOverride,
      maintenanceModeChanged: txResult.maintenanceModeChanged,
      maintenanceSource: txResult.nextMaintenanceSource,
      autoSyncEnabled: txResult.autoSyncCentralOneMaintenance,
      effectiveMaintenanceMode,
    });

    await audit.record({
      action: audit.ACTIONS.CENTRAL_ONE_MAINTENANCE_CHANGED,
      actorUid: options.actorUid ?? null,
      actorEmail: options.actorEmail ?? null,
      targetType: 'config',
      targetId: 'centralOneMaintenance',
      summary,
      data: {
        active: state.active,
        previousActive: txResult.transition.previousActive,
        reason: state.reason,
        httpStatus: state.httpStatus,
        forceOverride,
        autoSyncCentralOneMaintenance: txResult.autoSyncCentralOneMaintenance,
        previousMaintenanceMode: txResult.prevMaintenanceMode,
        maintenanceMode: txResult.nextMaintenanceMode,
        maintenanceModeChanged: txResult.maintenanceModeChanged,
        maintenanceSource: txResult.nextMaintenanceSource,
        effectiveMaintenanceMode,
      },
      ip: options.ip ?? null,
    });
  }

  return {
    state: txResult.transition.state,
    changed: txResult.transition.changed,
    previousActive: txResult.transition.previousActive,
    probeOutcome: probe.outcome,
    manualMaintenanceMode: txResult.nextMaintenanceMode,
    maintenanceModeChanged: txResult.maintenanceModeChanged,
    maintenanceSource: txResult.nextMaintenanceSource,
    autoSyncCentralOneMaintenance: txResult.autoSyncCentralOneMaintenance,
    effectiveMaintenanceMode,
    monitoredUrl,
    configUpdated: txResult.shouldWriteConfig,
  };
}
