/**
 * Configuración de la tienda (`config/app`).
 *
 * Es un único documento que el panel de administración edita en caliente: tasa,
 * datos del Pago Móvil, mensajes, banderas de funcionalidades. Se cachea unos
 * segundos en memoria porque casi todos los endpoints lo consultan.
 */
import { FieldValue } from 'firebase-admin/firestore';
import { configDoc, db, now, privateAppConfigDoc } from '../config/firebase';
import { DEFAULT_TIERS } from '../lib/tiers';
import { DEFAULT_NON_DIRECT_PRICING } from '../lib/money';
import type { AppConfig, PublicConfig } from '../types/models';
import {
  DEFAULT_CENTRAL_ONE_MAINTENANCE_STATE,
  isEffectiveMaintenanceActive,
} from '../lib/maintenance';
import {
  invalidatePublicCatalogCache,
  msUntilNextDailyRateCutoff,
  registerCacheInvalidationListener,
} from '../lib/publicCatalogCache';

export { registerCacheInvalidationListener as registerConfigInvalidationListener };

export { DEFAULT_CENTRAL_ONE_MAINTENANCE_STATE, isEffectiveMaintenanceActive };

/** Valores iniciales tomados del documento de especificaciones. */
export const DEFAULT_CONFIG: AppConfig = {
  storeName: 'Refill Store',
  tagline: 'Recargas al instante para tus juegos favoritos',
  rate: {
    value: 760.5,
    source: 'manual',
    markupPercent: 0,
    autoRefresh: false,
    updatedAt: null,
    updatedBy: null,
  },
  bank: {
    code: '0102',
    name: 'Banco de Venezuela',
    idNumber: 'V-31.955.598',
    phone: '0412-2686326',
    holder: 'Refill Store',
  },
  transfer: {
    // Apagada hasta que el administrador cargue el número de cuenta: mostrar
    // una cuenta a medias sería peor que no ofrecer el método.
    enabled: false,
    code: '0102',
    name: 'Banco de Venezuela',
    idNumber: 'V-31.955.598',
    holder: 'Refill Store',
    accountNumber: '',
    accountType: 'corriente',
  },
  binancePay: { enabled: false, payId: '916942742' },
  whatsapp: {
    adminNumber: '584122686326',
    supportNumber: '584122686326',
  },
  checkout: {
    referenceMinLength: 4,
    referenceMaxLength: 20,
    orderExpiryMinutes: 30,
    amountTolerancePercent: 0.5,
    maxVerifyAttempts: 5,
    maxOpenOrdersPerUser: 3,
    walletEnabled: true,
  },
  email: {
    enabled: true,
    fromAddress: 'ventas@recargasrefillstore.com',
    fromName: 'Refill Store',
    replyTo: 'soporte@recargasrefillstore.com',
    onPaymentVerified: true,
    onDelivered: true,
    // El cliente ya pagó y no recibió nada: sin un correo, se va directo a
    // reclamar por WhatsApp sin saber que ya lo están atendiendo.
    onDispatchFailed: true,
  },
  alerts: {
    enabled: true,
    telegramChatId: '',
    webhookUrl: '',
    notifyOnDispatchFailed: true,
    notifyOnManualOrder: true,
    notifyOnNewTicket: true,
    // Un pago rechazado casi siempre es el cliente escribiendo mal la
    // referencia: avisar por cada uno sería ruido. Apagado por defecto.
    notifyOnPaymentRejected: false,
    lowBalanceThresholdUsd: 10,
  },
  features: {
    maintenanceMode: false,
    maintenanceSource: 'manual',
    autoSyncCentralOneMaintenance: true,
    maintenanceMessage: 'Estamos haciendo mantenimiento. Volvemos en unos minutos.',
    autoDispatchEnabled: true,
    manualProductsEnabled: true,
    couponsEnabled: true,
    referralsEnabled: true,
    creatorsEnabled: true,
    requireWhatsappPhoneVerification: false,
  },
  centralOneMaintenance: { ...DEFAULT_CENTRAL_ONE_MAINTENANCE_STATE },
  announcement: {
    enabled: false,
    intervalSeconds: 5,
    notices: [],
    text: '',
    type: 'info',
  },
  pricing: {
    defaultMarginPercent: 30,
    roundToUsd: 0.01,
    roundToBs: 0.01,
  },
  nonDirectPricing: { ...DEFAULT_NON_DIRECT_PRICING },
  contact: {
    email: 'soporte@recargasrefillstore.com',
    instagram: '',
    telegram: '',
  },
  telegramSupportBotUsername: 'V2RefillBot',
  supportChannelMode: 'both',
  chatbot: {
    enabled: true,
    name: 'Rex IA',
    avatarUrl: '',
    welcomeMessage: '¡Hola! 🤖 Soy Rex IA, tu asistente de Refill Store. Te guío paso a paso con juegos, gift cards, streaming o IA (Muse IA).',
  },
  supportBot: {
    enabled: true,
    name: 'Rex IA',
    avatarUrl: '',
    welcomeMessage: '¡Hola! 💬 Soy Rex IA, tu asistente con inteligencia artificial. Pregúntame por juegos, gift cards, streaming, Muse IA, precios o pagos.',
  },
  tiers: [...DEFAULT_TIERS],
  updatedAt: null,
  updatedBy: null,
};

let cached: { value: AppConfig; expiresAt: number } | null = null;
let configInFlight: Promise<AppConfig> | null = null;
let configGeneration = 0;

/** Mezcla profunda de los valores guardados sobre los valores por defecto. */
function mergeConfig(stored: Record<string, unknown> | undefined): AppConfig {
  if (!stored) return { ...DEFAULT_CONFIG };

  const merged = { ...DEFAULT_CONFIG } as unknown as Record<string, unknown>;
  for (const [key, defaultValue] of Object.entries(DEFAULT_CONFIG)) {
    const storedValue = stored[key];
    if (storedValue === undefined || storedValue === null) continue;

    if (
      typeof defaultValue === 'object' &&
      defaultValue !== null &&
      !Array.isArray(defaultValue) &&
      typeof storedValue === 'object' &&
      !Array.isArray(storedValue)
    ) {
      merged[key] = { ...(defaultValue as object), ...(storedValue as object) };
    } else {
      merged[key] = storedValue;
    }
  }
  return merged as unknown as AppConfig;
}

export function invalidateConfigCache(): void {
  configGeneration += 1;
  cached = null;
  configInFlight = null;
  invalidatePublicCatalogCache();
}

const PRIVATE_TOP_LEVEL_KEYS = ['alerts', 'pricing', 'email'] as const;

function getPrivateAppDoc() {
  if (typeof privateAppConfigDoc === 'function') return privateAppConfigDoc();
  return db.collection('privateConfig').doc('app');
}

function splitConfigPatch(patch: Record<string, unknown>): {
  publicPatch: Record<string, unknown>;
  privatePatch: Record<string, unknown>;
} {
  const publicPatch: Record<string, unknown> = {};
  const privatePatch: Record<string, unknown> = {};

  for (const [key, value] of Object.entries(patch)) {
    if (value === undefined) continue;
    if ((PRIVATE_TOP_LEVEL_KEYS as readonly string[]).includes(key)) {
      privatePatch[key] = value;
      continue;
    }
    if (key === 'whatsapp' && typeof value === 'object' && value !== null && !Array.isArray(value)) {
      const wa = value as Record<string, unknown>;
      if (wa.adminNumber !== undefined) {
        privatePatch.whatsapp = { adminNumber: wa.adminNumber };
      }
      const pubWa: Record<string, unknown> = {};
      for (const [wk, wv] of Object.entries(wa)) {
        if (wk !== 'adminNumber' && wv !== undefined) pubWa[wk] = wv;
      }
      if (Object.keys(pubWa).length > 0) {
        publicPatch.whatsapp = pubWa;
      }
      continue;
    }
    publicPatch[key] = value;
  }

  return { publicPatch, privatePatch };
}

function mergeStoredSources(
  publicStored: Record<string, unknown> | undefined,
  privateStored: Record<string, unknown> | undefined
): Record<string, unknown> | undefined {
  if (!publicStored && !privateStored) return undefined;
  const combined: Record<string, unknown> = { ...(publicStored ?? {}) };
  if (privateStored) {
    for (const key of PRIVATE_TOP_LEVEL_KEYS) {
      if (privateStored[key] !== undefined) {
        combined[key] = privateStored[key];
      }
    }
    const privWa = privateStored.whatsapp;
    if (privWa && typeof privWa === 'object' && !Array.isArray(privWa)) {
      const pubWa =
        combined.whatsapp && typeof combined.whatsapp === 'object' && !Array.isArray(combined.whatsapp)
          ? (combined.whatsapp as Record<string, unknown>)
          : {};
      combined.whatsapp = {
        ...pubWa,
        ...(privWa as Record<string, unknown>),
      };
    }
  }
  return combined;
}

export async function getConfig(options: { fresh?: boolean } = {}): Promise<AppConfig> {
  if (!options.fresh && cached && cached.expiresAt > Date.now()) {
    return cached.value;
  }

  if (!options.fresh && configInFlight) {
    return configInFlight;
  }

  const startGen = configGeneration;
  let promise: Promise<AppConfig> | null = null;
  promise = (async () => {
    try {
      const [snap, privSnap] = await Promise.all([
        configDoc().get(),
        getPrivateAppDoc().get().catch(() => null),
      ]);
      const combined = mergeStoredSources(
        snap.data() as Record<string, unknown> | undefined,
        privSnap?.exists ? (privSnap.data() as Record<string, unknown>) : undefined
      );
      const value = mergeConfig(combined);
      if (configGeneration === startGen || options.fresh) {
        cached = { value, expiresAt: Date.now() + msUntilNextDailyRateCutoff() };
      }
      return value;
    } finally {
      if (configInFlight === promise) configInFlight = null;
    }
  })();

  if (!options.fresh) {
    configInFlight = promise;
  }
  return promise;
}

/** Crea los documentos de configuración si aún no existen (separando campos sensibles). */
export async function ensureConfig(): Promise<AppConfig> {
  const snap = await configDoc().get();
  if (!snap.exists) {
    const { publicPatch, privatePatch } = splitConfigPatch(
      DEFAULT_CONFIG as unknown as Record<string, unknown>
    );
    const ts = now();
    await Promise.all([
      configDoc().set({ ...publicPatch, updatedAt: ts }),
      getPrivateAppDoc().set({ ...privatePatch, updatedAt: ts }, { merge: true }),
    ]);
    invalidateConfigCache();
    return { ...DEFAULT_CONFIG };
  }
  return getConfig({ fresh: true });
}

/** Migra campos sensibles legacy de `config/app` a `privateConfig/app` y los elimina de `config/app`. */
export async function migrateSensitiveConfigToPrivate(
  updatedBy = 'system:migration'
): Promise<{ migrated: boolean; movedFields: string[] }> {
  const [pubSnap, privSnap] = await Promise.all([
    configDoc().get(),
    getPrivateAppDoc().get(),
  ]);
  if (!pubSnap.exists) return { migrated: false, movedFields: [] };

  const pubData = (pubSnap.data() ?? {}) as Record<string, unknown>;
  const privData = privSnap.exists ? ((privSnap.data() ?? {}) as Record<string, unknown>) : {};
  const privWrite: Record<string, unknown> = {};
  const pubDelete: Record<string, unknown> = {};
  const movedFields: string[] = [];

  for (const key of PRIVATE_TOP_LEVEL_KEYS) {
    if (pubData[key] !== undefined) {
      if (privData[key] === undefined) {
        privWrite[key] = pubData[key];
      }
      pubDelete[key] = FieldValue.delete();
      movedFields.push(key);
    }
  }

  const pubWa = pubData.whatsapp as Record<string, unknown> | undefined;
  if (pubWa && typeof pubWa === 'object' && pubWa.adminNumber !== undefined) {
    const privWa = privData.whatsapp as Record<string, unknown> | undefined;
    if (!privWa || privWa.adminNumber === undefined) {
      privWrite.whatsapp = { adminNumber: pubWa.adminNumber };
    }
    pubDelete.whatsapp = { adminNumber: FieldValue.delete() };
    movedFields.push('whatsapp.adminNumber');
  }

  if (movedFields.length === 0) return { migrated: false, movedFields: [] };

  const ts = now();
  if (Object.keys(privWrite).length > 0) {
    await getPrivateAppDoc().set({ ...privWrite, updatedAt: ts, updatedBy }, { merge: true });
  }
  await configDoc().set({ ...pubDelete, updatedAt: ts, updatedBy }, { merge: true });
  invalidateConfigCache();
  return { migrated: true, movedFields };
}

/** Actualiza parcialmente la configuración desde el panel, aislando campos sensibles. */
export async function updateConfig(
  patch: Record<string, unknown>,
  updatedBy: string | null
): Promise<AppConfig> {
  const { publicPatch, privatePatch } = splitConfigPatch(patch);
  const ts = now();

  // Garantiza que ningún campo sensible heredado permanezca en `config/app`.
  const [pubSnap, privSnap] = await Promise.all([
    configDoc().get(),
    getPrivateAppDoc().get().catch(() => null),
  ]);
  const pubData = pubSnap.exists ? ((pubSnap.data() ?? {}) as Record<string, unknown>) : {};
  const privData = privSnap?.exists ? ((privSnap.data() ?? {}) as Record<string, unknown>) : {};
  const legacyToCopy: Record<string, unknown> = {};
  const publicDeletes: Record<string, unknown> = {};

  for (const key of PRIVATE_TOP_LEVEL_KEYS) {
    if (pubData[key] !== undefined) {
      if (privData[key] === undefined && privatePatch[key] === undefined) {
        legacyToCopy[key] = pubData[key];
      }
      publicDeletes[key] = FieldValue.delete();
    }
  }
  const pubWa = pubData.whatsapp as Record<string, unknown> | undefined;
  const privWa = privData.whatsapp as Record<string, unknown> | undefined;
  const hasLegacyAdminNumber = Boolean(pubWa && typeof pubWa === 'object' && pubWa.adminNumber !== undefined);
  if (hasLegacyAdminNumber) {
    const incomingPrivWa = (privatePatch.whatsapp ?? {}) as Record<string, unknown>;
    if (privWa?.adminNumber === undefined && incomingPrivWa.adminNumber === undefined) {
      legacyToCopy.whatsapp = { adminNumber: pubWa!.adminNumber };
    }
  }

  const finalPrivateWrite = { ...legacyToCopy, ...privatePatch };
  if (Object.keys(finalPrivateWrite).length > 0) {
    await getPrivateAppDoc().set(
      { ...finalPrivateWrite, updatedAt: ts, updatedBy },
      { merge: true }
    );
  }

  const finalPublicWrite: Record<string, unknown> = {
    ...publicPatch,
    ...publicDeletes,
    updatedAt: ts,
    updatedBy,
  };
  if (hasLegacyAdminNumber || (publicPatch.whatsapp && typeof publicPatch.whatsapp === 'object')) {
    finalPublicWrite.whatsapp = {
      ...((publicPatch.whatsapp as Record<string, unknown> | undefined) ?? {}),
      ...(hasLegacyAdminNumber ? { adminNumber: FieldValue.delete() } : {}),
    };
  }

  await configDoc().set(finalPublicWrite, { merge: true });
  invalidateConfigCache();
  return getConfig({ fresh: true });
}

function normalizeAssistantBrand(text: string): string {
  return text
    .replace(/neo\s+ia/gi, 'Rex IA')
    .replace(/\bsoy\s+(?:🎧\s*)?neo\b/gi, 'Soy Rex IA')
    .replace(/^(?:🎧\s*)?neo$/i, 'Rex IA');
}

/** Proyección segura para clientes anónimos: nada de números de admin ni márgenes. */
export function toPublicConfig(config: AppConfig): PublicConfig {
  const publicChatbotProfile = (profile: AppConfig['chatbot']) => ({
    enabled: profile.enabled,
    name: normalizeAssistantBrand(profile.name),
    avatarUrl: profile.avatarUrl,
    welcomeMessage: normalizeAssistantBrand(profile.welcomeMessage),
  });

  const centralOneMaintenance = {
    ...DEFAULT_CENTRAL_ONE_MAINTENANCE_STATE,
    ...(config.centralOneMaintenance ?? {}),
  };

  return {
    storeName: config.storeName,
    tagline: config.tagline,
    rate: config.rate.value,
    bank: config.bank,
    // Se envía siempre la bandera, y los datos sólo cuando está activa: una
    // cuenta bancaria publicada sin querer no se recoge.
    transfer: config.transfer.enabled
      ? config.transfer
      : { ...config.transfer, accountNumber: '', enabled: false },
    binancePay: config.binancePay.enabled
      ? config.binancePay
      : { ...config.binancePay, payId: '', enabled: false },
    whatsapp: { supportNumber: config.whatsapp.supportNumber },
    // `alerts` NO va aquí: contiene el chat de Telegram y la URL del webhook
    // del equipo, que no tienen por qué ser públicos.
    checkout: config.checkout,
    features: {
      maintenanceMode: Boolean(config.features.maintenanceMode),
      autoSyncCentralOneMaintenance: config.features.autoSyncCentralOneMaintenance ?? true,
      effectiveMaintenanceMode: isEffectiveMaintenanceActive(config),
      maintenanceMessage: config.features.maintenanceMessage,
      couponsEnabled: config.features.couponsEnabled,
      referralsEnabled: config.features.referralsEnabled,
      creatorsEnabled: config.features.creatorsEnabled,
      requireWhatsappPhoneVerification: Boolean(config.features.requireWhatsappPhoneVerification),
    },
    centralOneMaintenance: {
      active: Boolean(centralOneMaintenance.active),
    },
    announcement: config.announcement,
    contact: config.contact,
    telegramSupportBotUsername: config.telegramSupportBotUsername || 'V2RefillBot',
    supportChannelMode: config.supportChannelMode || 'both',
    telegramSupportUrl: `https://t.me/${(config.telegramSupportBotUsername || 'V2RefillBot').replace(/^@/, '')}`,
    // Proyectar cada campo evita filtrar campos privados heredados de config/app.
    chatbot: publicChatbotProfile(config.chatbot),
    supportBot: publicChatbotProfile(config.supportBot),
  };
}
