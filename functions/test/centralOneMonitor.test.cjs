const test = require('node:test');
const assert = require('node:assert/strict');
const path = require('node:path');
const { Timestamp } = require('firebase-admin/firestore');

// ---------------------------------------------------------------------------
// In-memory Firestore mock (soporta tx.get / tx.set / auditLogs.add)
// ---------------------------------------------------------------------------
const store = new Map();
let autoIdCounter = 0;

function clone(value) {
  if (value === null || value === undefined) return value;
  if (value instanceof Timestamp) return new Timestamp(value.seconds, value.nanoseconds);
  if (Array.isArray(value)) return value.map(clone);
  if (typeof value === 'object') {
    const out = {};
    for (const [k, v] of Object.entries(value)) {
      if (v !== undefined) out[k] = clone(v);
    }
    return out;
  }
  return value;
}

function makeDocRef(docPath) {
  return {
    path: docPath,
    id: docPath.split('/').pop(),
    get: async () => {
      const data = store.get(docPath);
      return {
        exists: Boolean(data),
        data: () => (data ? clone(data) : undefined),
      };
    },
    set: async (data, options) => {
      if (options && options.merge && store.has(docPath)) {
        store.set(docPath, { ...store.get(docPath), ...clone(data) });
      } else {
        store.set(docPath, clone(data));
      }
    },
    update: async (data) => {
      const existing = store.get(docPath) || {};
      store.set(docPath, { ...existing, ...clone(data) });
    },
    delete: async () => {
      store.delete(docPath);
    },
  };
}

function makeCollectionRef(colPath) {
  return {
    doc: (id) => {
      const docId = id || `auto_${++autoIdCounter}`;
      return makeDocRef(`${colPath}/${docId}`);
    },
    add: async (data) => {
      const docId = `auto_${++autoIdCounter}`;
      store.set(`${colPath}/${docId}`, clone(data));
      return makeDocRef(`${colPath}/${docId}`);
    },
  };
}

const mockDb = {
  collection: (name) => makeCollectionRef(name),
  runTransaction: async (fn) => {
    const stagedWrites = [];
    const tx = {
      get: async (ref) => ref.get(),
      set: (ref, data, options) => {
        stagedWrites.push(() => ref.set(data, options));
      },
      update: (ref, data) => {
        stagedWrites.push(() => ref.update(data));
      },
    };
    const result = await fn(tx);
    for (const apply of stagedWrites) {
      await apply();
    }
    return result;
  },
};

const firebaseModulePath = path.resolve(__dirname, '../lib/config/firebase.js');
require.cache[firebaseModulePath] = {
  id: firebaseModulePath,
  filename: firebaseModulePath,
  loaded: true,
  exports: {
    db: mockDb,
    COLLECTIONS: {
      config: 'config',
      auditLogs: 'auditLogs',
    },
    CONFIG_DOC_ID: 'app',
    configDoc: () => mockDb.collection('config').doc('app'),
    auditLogs: () => mockDb.collection('auditLogs'),
    now: () => Timestamp.now(),
    Timestamp,
  },
};

const { checkCentralOneMaintenance } = require('../lib/services/centralOneMonitor.js');
const { isEffectiveMaintenanceActive } = require('../lib/lib/maintenance.js');
const { invalidateConfigCache } = require('../lib/services/settings.js');

function resetConfigDoc(overrides = {}) {
  store.clear();
  autoIdCounter = 0;
  invalidateConfigCache();
  store.set('config/app', {
    features: {
      maintenanceMode: false,
      autoSyncCentralOneMaintenance: true,
      maintenanceMessage: 'Estamos haciendo mantenimiento.',
      autoDispatchEnabled: true,
      manualProductsEnabled: true,
      couponsEnabled: true,
      referralsEnabled: true,
      creatorsEnabled: true,
      ...(overrides.features || {}),
    },
    centralOneMaintenance: {
      active: false,
      lastCheckedAt: null,
      changedAt: null,
      reason: 'operational',
      httpStatus: null,
      consecutiveDown: 0,
      consecutiveUp: 0,
      ...(overrides.centralOneMaintenance || {}),
    },
  });
}

function getAuditEntries() {
  return Array.from(store.entries())
    .filter(([key]) => key.startsWith('auditLogs/'))
    .map(([, val]) => val);
}

function makeResponse(status, body = '') {
  return {
    status,
    ok: status >= 200 && status < 300,
    text: async () => body,
  };
}

test('HTML con "ESTAMOS EN MANTENIMIENTO" activa mantenimiento inmediato y registra en bitácora', async () => {
  resetConfigDoc();
  const html = '<html><body><h1>ESTAMOS EN MANTENIMIENTO</h1><p>Refill</p></body></html>';

  const result = await checkCentralOneMaintenance({
    apiKey: '',
    portalUrl: 'https://portal.centraloneglobal.com',
    fetchImpl: async () => makeResponse(200, html),
  });

  assert.equal(result.state.active, true);
  assert.equal(result.state.reason, 'maintenance_page_detected');
  assert.equal(result.state.httpStatus, 200);
  assert.equal(result.changed, true);
  assert.equal(result.effectiveMaintenanceMode, true);

  const logs = getAuditEntries();
  assert.equal(logs.length, 1);
  assert.equal(logs[0].action, 'centralone.maintenance.changed');
});

test('HTTP 503 activa mantenimiento inmediato', async () => {
  resetConfigDoc();

  const result = await checkCentralOneMaintenance({
    apiKey: '',
    portalUrl: 'https://portal.centraloneglobal.com',
    fetchImpl: async () => makeResponse(503, 'Service Unavailable'),
  });

  assert.equal(result.state.active, true);
  assert.equal(result.state.reason, 'http_503');
  assert.equal(result.state.httpStatus, 503);
  assert.equal(result.changed, true);
  assert.equal(result.effectiveMaintenanceMode, true);
});

test('Timeout aislado único NO dispara falso positivo; 2 consecutivos sí activan', async () => {
  resetConfigDoc();

  const timeoutFetch = async () => {
    const err = new Error('The operation was aborted');
    err.name = 'AbortError';
    throw err;
  };

  // Primer timeout aislado: no activa
  const first = await checkCentralOneMaintenance({
    apiKey: '',
    portalUrl: 'https://portal.centraloneglobal.com',
    fetchImpl: timeoutFetch,
  });
  assert.equal(first.state.active, false);
  assert.equal(first.state.consecutiveDown, 1);
  assert.equal(first.state.reason, 'timeout');
  assert.equal(first.changed, false);
  assert.equal(first.effectiveMaintenanceMode, false);
  assert.equal(getAuditEntries().length, 0);

  // Segundo timeout consecutivo: sí activa
  const second = await checkCentralOneMaintenance({
    apiKey: '',
    portalUrl: 'https://portal.centraloneglobal.com',
    fetchImpl: timeoutFetch,
  });
  assert.equal(second.state.active, true);
  assert.equal(second.state.consecutiveDown, 2);
  assert.equal(second.changed, true);
  assert.equal(second.effectiveMaintenanceMode, true);
  assert.equal(getAuditEntries().length, 1);
});

test('Recuperación tras 2 chequeos sanos consecutivos desactiva automático', async () => {
  resetConfigDoc({
    centralOneMaintenance: {
      active: true,
      reason: 'http_503',
      httpStatus: 503,
      consecutiveDown: 2,
      consecutiveUp: 0,
    },
  });

  const healthyFetch = async () => makeResponse(200, '<html><body>Portal Central One</body></html>');

  // Primer chequeo sano: sigue activo esperando confirmación
  const first = await checkCentralOneMaintenance({
    apiKey: '',
    portalUrl: 'https://portal.centraloneglobal.com',
    fetchImpl: healthyFetch,
  });
  assert.equal(first.state.active, true);
  assert.equal(first.state.consecutiveUp, 1);
  assert.equal(first.changed, false);
  assert.equal(first.effectiveMaintenanceMode, true);
  assert.equal(getAuditEntries().length, 0);

  // Segundo chequeo sano consecutivo: sale de mantenimiento automáticamente
  const second = await checkCentralOneMaintenance({
    apiKey: '',
    portalUrl: 'https://portal.centraloneglobal.com',
    fetchImpl: healthyFetch,
  });
  assert.equal(second.state.active, false);
  assert.equal(second.state.consecutiveUp, 2);
  assert.equal(second.state.reason, 'operational');
  assert.equal(second.changed, true);
  assert.equal(second.effectiveMaintenanceMode, false);
  assert.equal(getAuditEntries().length, 1);
});

test('Precedencia: si maintenanceMode manual está true, salir de Central One NO apaga el mantenimiento manual', async () => {
  resetConfigDoc({
    features: {
      maintenanceMode: true,
      autoSyncCentralOneMaintenance: true,
    },
    centralOneMaintenance: {
      active: true,
      reason: 'http_503',
      httpStatus: 503,
      consecutiveDown: 1,
      consecutiveUp: 1,
    },
  });

  const result = await checkCentralOneMaintenance({
    apiKey: '',
    portalUrl: 'https://portal.centraloneglobal.com',
    fetchImpl: async () => makeResponse(200, 'OK'),
  });

  assert.equal(result.state.active, false);
  assert.equal(result.manualMaintenanceMode, true);
  assert.equal(result.effectiveMaintenanceMode, true);
  assert.equal(store.get('config/app').features.maintenanceMode, true);
});

test('Si autoSyncCentralOneMaintenance está false, Central One en mantenimiento NO bloquea la tienda', async () => {
  resetConfigDoc({
    features: {
      maintenanceMode: false,
      autoSyncCentralOneMaintenance: false,
    },
  });

  const result = await checkCentralOneMaintenance({
    apiKey: '',
    portalUrl: 'https://portal.centraloneglobal.com',
    fetchImpl: async () => makeResponse(503, 'ESTAMOS EN MANTENIMIENTO'),
  });

  assert.equal(result.state.active, true);
  assert.equal(result.autoSyncCentralOneMaintenance, false);
  assert.equal(result.effectiveMaintenanceMode, false);
  assert.equal(isEffectiveMaintenanceActive(store.get('config/app')), false);
});

test('Respuestas HTTP 401, 403 (Cloudflare) y 429 (rate limit) NO activan mantenimiento', async () => {
  for (const [status, body] of [
    [401, '{"error":"unauthorized"}'],
    [403, '<html><title>Attention Required! | Cloudflare</title></html>'],
    [429, '{"error":"rate_limited"}'],
  ]) {
    resetConfigDoc();
    const res = await checkCentralOneMaintenance({
      apiKey: '',
      portalUrl: 'https://portal.centraloneglobal.com',
      fetchImpl: async () => makeResponse(status, body),
    });
    assert.equal(res.state.active, false, `HTTP ${status} no debe activar mantenimiento`);
    assert.equal(res.changed, false);
    assert.equal(res.effectiveMaintenanceMode, false);
  }
});

test('Regresión real Central One: /reseller redirigido a /mantenimiento activa mantenimiento y /login operativo no', async () => {
  resetConfigDoc();
  const requestedUrls = [];
  const sanitizedMaintenanceHtml =
    '<!DOCTYPE html><html lang="es" class="dark" data-theme="executive-dark">' +
    '<head><meta charSet="utf-8"/><title>Mantenimiento · Central One Global</title></head>' +
    '<body><section lang="es"><h1>ESTAMOS EN MANTENIMIENTO</h1>' +
    '<p>Central One Global se encuentra temporalmente fuera de servicio.</p>' +
    '<p>Estamos trabajando para restablecer nuestras operaciones lo antes posible.</p>' +
    '</section><section lang="en"><h2>WE ARE UNDER MAINTENANCE</h2></section></body></html>';

  const downRes = await checkCentralOneMaintenance({
    apiKey: '',
    portalUrl: 'https://portal.centraloneglobal.com',
    fetchImpl: async (url) => {
      requestedUrls.push(String(url));
      return {
        status: 200,
        ok: true,
        url: 'https://portal.centraloneglobal.com/mantenimiento',
        headers: { get: () => null },
        text: async () => sanitizedMaintenanceHtml,
      };
    },
  });

  assert.equal(requestedUrls[0], 'https://portal.centraloneglobal.com/reseller');
  assert.equal(downRes.monitoredUrl, 'https://portal.centraloneglobal.com/reseller');
  assert.equal(downRes.state.active, true);
  assert.equal(downRes.state.reason, 'maintenance_page_detected');
  assert.equal(downRes.effectiveMaintenanceMode, true);

  // Cuando Central One está operativo, /reseller redirige a /login (sin marcadores)
  resetConfigDoc();
  const upRes = await checkCentralOneMaintenance({
    apiKey: '',
    portalUrl: 'https://portal.centraloneglobal.com',
    fetchImpl: async () => ({
      status: 200,
      ok: true,
      url: 'https://portal.centraloneglobal.com/login',
      headers: { get: () => null },
      text: async () => '<!DOCTYPE html><html lang="es"><head><title>Central One Portal</title></head><body>Acceder</body></html>',
    }),
  });

  assert.equal(upRes.state.active, false);
  assert.equal(upRes.state.reason, 'operational');
  assert.equal(upRes.effectiveMaintenanceMode, false);
});
