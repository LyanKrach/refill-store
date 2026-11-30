const test = require('node:test');
const assert = require('node:assert/strict');
const path = require('node:path');
const { Timestamp } = require('firebase-admin/firestore');

// ---------------------------------------------------------------------------
// In-memory Firestore mock (soporta tx.get / tx.set / auditLogs.add)
// ---------------------------------------------------------------------------
const store = new Map();
let autoIdCounter = 0;
let configWrites = 0;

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
      if (docPath === 'config/app') configWrites += 1;
      if (options && options.merge && store.has(docPath)) {
        store.set(docPath, { ...store.get(docPath), ...clone(data) });
      } else {
        store.set(docPath, clone(data));
      }
    },
    update: async (data) => {
      if (docPath === 'config/app') configWrites += 1;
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
    privateCentralOneConfigDoc: () => mockDb.collection('privateConfig').doc('centralOne'),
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
  configWrites = 0;
  invalidateConfigCache();
  store.set('config/app', {
    features: {
      maintenanceMode: false,
      maintenanceSource: 'manual',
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

function makeResponse(status, body = '', url = 'https://portal.centraloneglobal.com/login') {
  return {
    status,
    ok: status >= 200 && status < 300,
    url,
    headers: { get: () => null },
    text: async () => body,
  };
}

test('a) Central One entra en mantenimiento (false -> true) con autoSync: true prende features.maintenanceMode', async () => {
  resetConfigDoc();
  const html = '<html><body><h1>ESTAMOS EN MANTENIMIENTO</h1></body></html>';

  const result = await checkCentralOneMaintenance({
    apiKey: '',
    portalUrl: 'https://portal.centraloneglobal.com',
    fetchImpl: async () => makeResponse(200, html, 'https://portal.centraloneglobal.com/mantenimiento'),
  });

  assert.equal(result.state.active, true);
  assert.equal(result.state.reason, 'maintenance_page_detected');
  assert.equal(result.changed, true);
  assert.equal(result.maintenanceModeChanged, true);
  assert.equal(result.maintenanceSource, 'central_one_auto');
  assert.equal(result.effectiveMaintenanceMode, true);
  assert.equal(store.get('config/app').features.maintenanceMode, true);
  assert.equal(store.get('config/app').features.maintenanceSource, 'central_one_auto');

  const logs = getAuditEntries();
  assert.equal(logs.length, 1);
  assert.equal(logs[0].action, 'centralone.maintenance.changed');
});

test('HTTP 503 activa mantenimiento inmediato cuando autoSync está activo', async () => {
  resetConfigDoc();

  const result = await checkCentralOneMaintenance({
    apiKey: '',
    portalUrl: 'https://portal.centraloneglobal.com',
    fetchImpl: async () => makeResponse(503, 'Service Unavailable'),
  });

  assert.equal(result.state.active, true);
  assert.equal(result.state.reason, 'http_503');
  assert.equal(result.effectiveMaintenanceMode, true);
  assert.equal(store.get('config/app').features.maintenanceMode, true);
});

test('Timeout aislado único NO dispara falso positivo; 2 consecutivos sí activan', async () => {
  resetConfigDoc();

  const timeoutFetch = async () => {
    const err = new Error('The operation was aborted');
    err.name = 'AbortError';
    throw err;
  };

  const first = await checkCentralOneMaintenance({
    apiKey: '',
    portalUrl: 'https://portal.centraloneglobal.com',
    fetchImpl: timeoutFetch,
  });
  assert.equal(first.state.active, false);
  assert.equal(first.state.consecutiveDown, 1);
  assert.equal(first.effectiveMaintenanceMode, false);
  assert.equal(getAuditEntries().length, 0);

  const second = await checkCentralOneMaintenance({
    apiKey: '',
    portalUrl: 'https://portal.centraloneglobal.com',
    fetchImpl: timeoutFetch,
  });
  assert.equal(second.state.active, true);
  assert.equal(second.state.consecutiveDown, 2);
  assert.equal(second.effectiveMaintenanceMode, true);
  assert.equal(store.get('config/app').features.maintenanceMode, true);
  assert.equal(getAuditEntries().length, 1);
});

test('Recuperación tras 2 chequeos sanos consecutivos desactiva features.maintenanceMode automáticamente', async () => {
  resetConfigDoc({
    features: {
      maintenanceMode: true,
      maintenanceSource: 'central_one_auto',
      autoSyncCentralOneMaintenance: true,
    },
    centralOneMaintenance: {
      active: true,
      reason: 'http_503',
      httpStatus: 503,
      consecutiveDown: 2,
      consecutiveUp: 0,
    },
  });

  const healthyFetch = async () => makeResponse(200, '<html><body>Portal Central One</body></html>');

  const first = await checkCentralOneMaintenance({
    apiKey: '',
    portalUrl: 'https://portal.centraloneglobal.com',
    fetchImpl: healthyFetch,
  });
  assert.equal(first.state.active, true);
  assert.equal(first.state.consecutiveUp, 1);
  assert.equal(first.effectiveMaintenanceMode, true);
  assert.equal(getAuditEntries().length, 0);

  const second = await checkCentralOneMaintenance({
    apiKey: '',
    portalUrl: 'https://portal.centraloneglobal.com',
    fetchImpl: healthyFetch,
  });
  assert.equal(second.state.active, false);
  assert.equal(second.state.consecutiveUp, 2);
  assert.equal(second.effectiveMaintenanceMode, false);
  assert.equal(store.get('config/app').features.maintenanceMode, false);
  assert.equal(store.get('config/app').features.maintenanceSource, 'central_one_auto');
  assert.equal(getAuditEntries().length, 1);
});

test('b) Admin apaga manualmente maintenanceMode = false con Central One caído: tienda operativa y el cron (true -> true) NO lo vuelve a prender', async () => {
  resetConfigDoc({
    features: {
      maintenanceMode: false,
      maintenanceSource: 'manual',
      autoSyncCentralOneMaintenance: true,
    },
    centralOneMaintenance: {
      active: true,
      reason: 'maintenance_page_detected',
      httpStatus: 200,
      consecutiveDown: 3,
      consecutiveUp: 0,
    },
  });

  // Antes de correr el cron, la tienda ya debe estar operativa
  assert.equal(isEffectiveMaintenanceActive(store.get('config/app')), false);

  // Siguiente corrida del cron con Central One aún caído (true -> true)
  const result = await checkCentralOneMaintenance({
    apiKey: '',
    portalUrl: 'https://portal.centraloneglobal.com',
    fetchImpl: async () =>
      makeResponse(200, '<h1>ESTAMOS EN MANTENIMIENTO</h1>', 'https://portal.centraloneglobal.com/mantenimiento'),
  });

  assert.equal(result.state.active, true);
  assert.equal(result.changed, false);
  assert.equal(result.maintenanceModeChanged, false);
  assert.equal(result.effectiveMaintenanceMode, false);
  assert.equal(store.get('config/app').features.maintenanceMode, false);
  assert.equal(store.get('config/app').features.maintenanceSource, 'manual');
  assert.equal(getAuditEntries().length, 0);
});

test('c) Admin prende manualmente maintenanceMode = true con Central One operativo: el cron (false -> false) NO lo apaga', async () => {
  resetConfigDoc({
    features: {
      maintenanceMode: true,
      maintenanceSource: 'manual',
      autoSyncCentralOneMaintenance: true,
    },
    centralOneMaintenance: {
      active: false,
      reason: 'operational',
      httpStatus: 200,
      consecutiveDown: 0,
      consecutiveUp: 5,
    },
  });

  const result = await checkCentralOneMaintenance({
    apiKey: '',
    portalUrl: 'https://portal.centraloneglobal.com',
    fetchImpl: async () => makeResponse(200, '<html><body>Central One Portal</body></html>'),
  });

  assert.equal(result.state.active, false);
  assert.equal(result.changed, false);
  assert.equal(result.maintenanceModeChanged, false);
  assert.equal(result.effectiveMaintenanceMode, true);
  assert.equal(store.get('config/app').features.maintenanceMode, true);
  assert.equal(store.get('config/app').features.maintenanceSource, 'manual');
  assert.equal(getAuditEntries().length, 0);
});

test('d) Botón Verificar ahora (forceOverride: true) con Central One en mantenimiento sobrescribe maintenanceMode = true aunque estuviera apagado manualmente', async () => {
  resetConfigDoc({
    features: {
      maintenanceMode: false,
      maintenanceSource: 'manual',
      autoSyncCentralOneMaintenance: false,
    },
    centralOneMaintenance: {
      active: true,
      reason: 'maintenance_page_detected',
      httpStatus: 200,
      consecutiveDown: 2,
      consecutiveUp: 0,
    },
  });

  const result = await checkCentralOneMaintenance({
    forceOverride: true,
    actorUid: 'admin-1',
    actorEmail: 'admin@refill.test',
    apiKey: '',
    portalUrl: 'https://portal.centraloneglobal.com',
    fetchImpl: async () =>
      makeResponse(200, '<h1>ESTAMOS EN MANTENIMIENTO</h1>', 'https://portal.centraloneglobal.com/mantenimiento'),
  });

  assert.equal(result.state.active, true);
  assert.equal(result.probeOutcome, 'down_immediate');
  assert.equal(result.maintenanceModeChanged, true);
  assert.equal(result.maintenanceSource, 'central_one_sync');
  assert.equal(result.effectiveMaintenanceMode, true);
  assert.equal(store.get('config/app').features.maintenanceMode, true);
  assert.equal(store.get('config/app').features.maintenanceSource, 'central_one_sync');
  assert.equal(getAuditEntries().length, 1);
});

test('e) Botón Verificar ahora (forceOverride: true) con Central One operativo sobrescribe maintenanceMode = false al instante sin esperar 2 chequeos', async () => {
  resetConfigDoc({
    features: {
      maintenanceMode: true,
      maintenanceSource: 'manual',
      autoSyncCentralOneMaintenance: true,
    },
    centralOneMaintenance: {
      active: true,
      reason: 'http_503',
      httpStatus: 503,
      consecutiveDown: 2,
      consecutiveUp: 0,
    },
  });

  const result = await checkCentralOneMaintenance({
    forceOverride: true,
    actorUid: 'admin-1',
    actorEmail: 'admin@refill.test',
    apiKey: '',
    portalUrl: 'https://portal.centraloneglobal.com',
    fetchImpl: async () => makeResponse(200, '<html><body>Central One Portal</body></html>'),
  });

  assert.equal(result.state.active, false);
  assert.equal(result.probeOutcome, 'up');
  assert.equal(result.changed, true);
  assert.equal(result.maintenanceModeChanged, true);
  assert.equal(result.maintenanceSource, 'central_one_sync');
  assert.equal(result.effectiveMaintenanceMode, false);
  assert.equal(store.get('config/app').features.maintenanceMode, false);
  assert.equal(store.get('config/app').features.maintenanceSource, 'central_one_sync');
  assert.equal(getAuditEntries().length, 1);
});

test('Verificar ahora ante error transitorio aislado (timeout) conserva estado actual sin falso positivo', async () => {
  resetConfigDoc({
    features: {
      maintenanceMode: false,
      maintenanceSource: 'manual',
    },
    centralOneMaintenance: {
      active: false,
      reason: 'operational',
      httpStatus: 200,
      consecutiveDown: 0,
      consecutiveUp: 1,
    },
  });

  const result = await checkCentralOneMaintenance({
    forceOverride: true,
    apiKey: '',
    portalUrl: 'https://portal.centraloneglobal.com',
    fetchImpl: async () => {
      const err = new Error('aborted');
      err.name = 'AbortError';
      throw err;
    },
  });

  assert.equal(result.probeOutcome, 'down_transient');
  assert.equal(result.state.active, false);
  assert.equal(result.effectiveMaintenanceMode, false);
  assert.equal(store.get('config/app').features.maintenanceMode, false);
  assert.equal(getAuditEntries().length, 0);
});

test('Si autoSyncCentralOneMaintenance está false, el cron NO prende features.maintenanceMode', async () => {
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
  assert.equal(store.get('config/app').features.maintenanceMode, false);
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
    '</section><section lang="en"><h2>WE ARE UNDER MAINTENANCE</h2></section></body></html>';

  const downRes = await checkCentralOneMaintenance({
    apiKey: '',
    portalUrl: 'https://portal.centraloneglobal.com',
    fetchImpl: async (url) => {
      requestedUrls.push(String(url));
      return makeResponse(200, sanitizedMaintenanceHtml, 'https://portal.centraloneglobal.com/mantenimiento');
    },
  });

  assert.equal(requestedUrls[0], 'https://portal.centraloneglobal.com/reseller');
  assert.equal(downRes.monitoredUrl, 'https://portal.centraloneglobal.com/reseller');
  assert.equal(downRes.state.active, true);
  assert.equal(downRes.state.reason, 'maintenance_page_detected');
  assert.equal(downRes.effectiveMaintenanceMode, true);
  assert.equal(store.get('config/app').features.maintenanceMode, true);

  resetConfigDoc();
  const upRes = await checkCentralOneMaintenance({
    apiKey: '',
    portalUrl: 'https://portal.centraloneglobal.com',
    fetchImpl: async () =>
      makeResponse(
        200,
        '<!DOCTYPE html><html lang="es"><head><title>Central One Portal</title></head><body>Acceder</body></html>',
        'https://portal.centraloneglobal.com/login'
      ),
  });

  assert.equal(upRes.state.active, false);
  assert.equal(upRes.state.reason, 'operational');
  assert.equal(upRes.effectiveMaintenanceMode, false);
});

test('Cron en estado estable NO escribe config/app; guarda lastCheckedAt en privateConfig/centralOne y Verificar ahora sí actualiza config/app', async () => {
  resetConfigDoc({
    centralOneMaintenance: {
      active: false,
      reason: 'operational',
      httpStatus: 200,
      consecutiveDown: 0,
      consecutiveUp: 2,
    },
  });

  configWrites = 0;
  const cronRes = await checkCentralOneMaintenance({
    apiKey: '',
    portalUrl: 'https://portal.centraloneglobal.com',
    fetchImpl: async () => makeResponse(200, '<html><body>Central One Portal</body></html>'),
  });

  assert.equal(cronRes.configUpdated, false);
  assert.equal(configWrites, 0);
  const privateData = store.get('privateConfig/centralOne');
  assert.ok(privateData && privateData.maintenanceLastCheckedAt);

  // Verificar ahora (forceOverride: true) SÍ escribe config/app
  const manualRes = await checkCentralOneMaintenance({
    forceOverride: true,
    apiKey: '',
    portalUrl: 'https://portal.centraloneglobal.com',
    fetchImpl: async () => makeResponse(200, '<html><body>Central One Portal</body></html>'),
  });

  assert.equal(manualRes.configUpdated, true);
  assert.equal(configWrites, 1);
});
