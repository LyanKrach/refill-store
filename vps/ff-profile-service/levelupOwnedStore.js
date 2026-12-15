'use strict';

const fs = require('node:fs');
const path = require('node:path');
const crypto = require('node:crypto');

const VALID_TIERS = Object.freeze([6, 10, 15, 20, 25, 30]);
const VALID_TIER_SET = new Set(VALID_TIERS);

const CENTRAL_ONE_PACKAGE_TIER_MAP = Object.freeze({
  '00147efa-cc79-4767-8306-9b5dc45e2757': 6,
  '0d351e69-6360-42bc-9b83-94de2c26b4be': 10,
  '3e2b9bd8-2293-4bd4-8978-316603eec328': 15,
  '549739d0-f988-4d5d-9b18-5357bd8de9fa': 20,
  'a9093b52-a726-4e9d-be8d-994df6ccd870': 25,
  '5d18dc6d-98be-45c4-a472-68266f6a3c9d': 30,
});

const UID_REGEX = /^\d{5,15}$/;

function isValidPlayerUid(uid) {
  return typeof uid === 'string' && UID_REGEX.test(uid.trim());
}

/**
 * Normaliza cualquier identificador de tier, producto o packageId de Central One
 * hacia un arreglo ordenado y deduplicado de tiers válidos ([6, 10, 15, 20, 25, 30]).
 */
function normalizeLevelUpTiers(input) {
  const result = new Set();

  const addFromValue = (val) => {
    if (val == null) return;
    if (Array.isArray(val)) {
      for (const item of val) addFromValue(item);
      return;
    }

    if (typeof val === 'number') {
      if (Number.isInteger(val) && VALID_TIER_SET.has(val)) {
        result.add(val);
      }
      return;
    }

    if (typeof val !== 'string') return;
    const raw = val.trim().toLowerCase();
    if (!raw) return;

    // 1. Package ID exacto de Central One
    if (CENTRAL_ONE_PACKAGE_TIER_MAP[raw]) {
      result.add(CENTRAL_ONE_PACKAGE_TIER_MAP[raw]);
      return;
    }

    // 2. Combo completo (6 al 30)
    if (
      raw === 'all' ||
      raw === 'ff-co-nivel-completo' ||
      raw === 'ff-co-nivel-all' ||
      raw.includes('completo') ||
      /6\s*(?:al|a|-)\s*30/.test(raw)
    ) {
      for (const tier of VALID_TIERS) result.add(tier);
      return;
    }

    // 3. Número directo ("6", "10", etc.)
    if (/^\d+$/.test(raw)) {
      const n = Number(raw);
      if (VALID_TIER_SET.has(n)) result.add(n);
      return;
    }

    // 4. SKU o nombre ("ff-co-nivel-20", "Paquete Subida de Nivel 25", "level_up:15")
    const match = raw.match(/(?:nivel|level[_\s-]*up|lvl|level)\D*(\d{1,2})\b/);
    if (match) {
      const n = Number(match[1]);
      if (VALID_TIER_SET.has(n)) result.add(n);
    }
  };

  addFromValue(input);
  return Array.from(result).sort((a, b) => a - b);
}

/**
 * Comparación en tiempo constante para `x-api-key`.
 * Nunca acepta claves vacías ni de distinta longitud.
 */
function verifyApiKey(reqApiKey, expectedApiKey) {
  if (typeof reqApiKey !== 'string' || typeof expectedApiKey !== 'string') {
    return false;
  }
  const actual = reqApiKey.trim();
  const expected = expectedApiKey.trim();
  if (!actual || !expected) return false;

  const actualBuf = Buffer.from(actual, 'utf8');
  const expectedBuf = Buffer.from(expected, 'utf8');
  if (actualBuf.length !== expectedBuf.length) return false;

  return crypto.timingSafeEqual(actualBuf, expectedBuf);
}

/**
 * Almacén persistente en memoria + disco JSON con escritura atómica (tmp + rename)
 * y cola serializada para evitar condiciones de carrera entre escrituras concurrentes.
 */
function createLevelUpOwnedStore(options = {}) {
  const dataFilePath =
    options.dataFilePath || path.join(__dirname, 'data', 'levelup-owned.json');
  const logger = options.logger || console;

  /** @type {Record<string, { tiers: number[], updatedAt: string, sources?: Record<string, { reason: string, orderCode?: string | null, markedAt: string }> }>} */
  let db = {};
  let loaded = false;
  let writeChain = Promise.resolve();

  function loadFromDisk() {
    if (loaded) return;
    loaded = true;
    try {
      if (!fs.existsSync(dataFilePath)) {
        db = {};
        return;
      }
      const raw = fs.readFileSync(dataFilePath, 'utf8').trim();
      if (!raw) {
        db = {};
        return;
      }
      const parsed = JSON.parse(raw);
      if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
        logger.error('[levelup-store] JSON inválido en disco; se inicia vacío.');
        db = {};
        return;
      }

      const cleanDb = {};
      for (const [uid, entry] of Object.entries(parsed)) {
        if (!isValidPlayerUid(uid) || !entry || typeof entry !== 'object') continue;
        const tiers = normalizeLevelUpTiers(entry.tiers);
        if (tiers.length === 0) continue;
        cleanDb[uid.trim()] = {
          tiers,
          updatedAt: typeof entry.updatedAt === 'string' ? entry.updatedAt : new Date().toISOString(),
          ...(entry.sources && typeof entry.sources === 'object' ? { sources: entry.sources } : {}),
        };
      }
      db = cleanDb;
    } catch (err) {
      logger.error('[levelup-store] Error al leer archivo en disco; se inicia vacío:', err && err.message ? err.message : err);
      db = {};
    }
  }

  function writeAtomicallySync(snapshotJson) {
    const dir = path.dirname(dataFilePath);
    fs.mkdirSync(dir, { recursive: true });
    const rand = crypto.randomBytes(6).toString('hex');
    const tmpPath = `${dataFilePath}.${process.pid}.${rand}.tmp`;
    fs.writeFileSync(tmpPath, snapshotJson, 'utf8');
    fs.renameSync(tmpPath, dataFilePath);
  }

  function getOwnedTiers(uid) {
    loadFromDisk();
    if (!isValidPlayerUid(uid)) return [];
    const entry = db[uid.trim()];
    return entry && Array.isArray(entry.tiers) ? [...entry.tiers] : [];
  }

  async function markOwned(uid, tiersInput, meta = {}) {
    loadFromDisk();
    if (!isValidPlayerUid(uid)) {
      throw new Error('UID de jugador inválido.');
    }

    const cleanUid = uid.trim();
    const incomingTiers = normalizeLevelUpTiers(tiersInput);
    if (incomingTiers.length === 0) {
      throw new Error('No se especificaron tiers válidos de Aumento de Nivel.');
    }

    const existing = db[cleanUid] || { tiers: [], updatedAt: '', sources: {} };
    const mergedSet = new Set(existing.tiers);
    let changed = false;
    const nowIso = new Date().toISOString();
    const sources = { ...(existing.sources || {}) };

    for (const tier of incomingTiers) {
      if (!mergedSet.has(tier)) {
        mergedSet.add(tier);
        changed = true;
      }
      if (!sources[String(tier)]) {
        sources[String(tier)] = {
          reason: typeof meta.reason === 'string' && meta.reason ? meta.reason : 'marked',
          ...(typeof meta.orderCode === 'string' && meta.orderCode ? { orderCode: meta.orderCode } : {}),
          markedAt: nowIso,
        };
        changed = true;
      }
    }

    const sortedTiers = Array.from(mergedSet).sort((a, b) => a - b);
    if (!changed) {
      return {
        uid: cleanUid,
        changed: false,
        ownedLevelUpTiers: sortedTiers,
      };
    }

    db[cleanUid] = {
      tiers: sortedTiers,
      updatedAt: nowIso,
      sources,
    };

    const snapshotJson = JSON.stringify(db, null, 2);
    writeChain = writeChain.then(() => {
      writeAtomicallySync(snapshotJson);
    });
    await writeChain;

    return {
      uid: cleanUid,
      changed: true,
      ownedLevelUpTiers: sortedTiers,
    };
  }

  return {
    dataFilePath,
    getOwnedTiers,
    markOwned,
    reload: () => {
      loaded = false;
      loadFromDisk();
    },
  };
}

/**
 * Añade `ownedLevelUpTiers` al perfil devuelto por GET /api/ff/profile/:uid.
 */
function attachOwnedLevelUpTiers(profile, uid, store) {
  if (!profile || typeof profile !== 'object') return profile;
  return {
    ...profile,
    ownedLevelUpTiers: store.getOwnedTiers(uid),
  };
}

/**
 * Registra `POST /api/ff/levelup/mark-owned` en una app Express (o compatible).
 */
function registerLevelUpRoutes(app, options = {}) {
  const store = options.store;
  if (!store) {
    throw new Error('registerLevelUpRoutes requiere una instancia de store.');
  }
  const getExpectedApiKey =
    typeof options.apiKey === 'function'
      ? options.apiKey
      : () => options.apiKey || process.env.FF_PROFILE_API_KEY || process.env.API_KEY || '';

  app.post('/api/ff/levelup/mark-owned', async (req, res) => {
    const expectedKey = getExpectedApiKey();
    const providedKey = req.headers && (req.headers['x-api-key'] || req.headers['X-Api-Key']);
    const headerVal = Array.isArray(providedKey) ? providedKey[0] : providedKey;

    if (!verifyApiKey(headerVal, expectedKey)) {
      return res.status(401).json({ ok: false, error: 'Unauthorized' });
    }

    const body = req.body && typeof req.body === 'object' ? req.body : {};
    const uid = typeof body.uid === 'string' ? body.uid.trim() : '';
    if (!isValidPlayerUid(uid)) {
      return res.status(400).json({ ok: false, error: 'UID de jugador inválido.' });
    }

    const tiers = normalizeLevelUpTiers([
      body.tier,
      body.tiers,
      body.productId,
      body.packageId,
    ]);

    if (tiers.length === 0) {
      return res.status(400).json({ ok: false, error: 'Debe enviar al menos un tier o producto válido.' });
    }

    try {
      const outcome = await store.markOwned(uid, tiers, {
        reason: typeof body.reason === 'string' ? body.reason : 'api',
        orderCode: typeof body.orderCode === 'string' ? body.orderCode : undefined,
      });
      return res.status(200).json({
        ok: true,
        uid: outcome.uid,
        ownedLevelUpTiers: outcome.ownedLevelUpTiers,
        changed: outcome.changed,
      });
    } catch (err) {
      return res.status(500).json({
        ok: false,
        error: err && err.message ? err.message : 'Error guardando registro local.',
      });
    }
  });
}

module.exports = {
  VALID_TIERS,
  CENTRAL_ONE_PACKAGE_TIER_MAP,
  isValidPlayerUid,
  normalizeLevelUpTiers,
  verifyApiKey,
  createLevelUpOwnedStore,
  attachOwnedLevelUpTiers,
  registerLevelUpRoutes,
};
