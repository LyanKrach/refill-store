import test from 'node:test';
import assert from 'node:assert/strict';
import {
  getDailyCycleKey,
  isCacheFreshForCycle,
  readDailyConfigCache,
  writeDailyConfigCache,
  syncRateFromServerResponse,
} from '../src/lib/dailyRateCache.ts';
import type { PublicConfig } from '../src/types/models.ts';

function makeMemoryStorage(): Storage {
  const data = new Map<string, string>();
  return {
    get length() {
      return data.size;
    },
    clear: () => data.clear(),
    getItem: (key: string) => data.get(key) ?? null,
    key: (index: number) => [...data.keys()][index] ?? null,
    removeItem: (key: string) => {
      data.delete(key);
    },
    setItem: (key: string, value: string) => {
      data.set(key, value);
    },
  };
}

function makeFakeQueryClient(initialConfig?: PublicConfig) {
  let config = initialConfig;
  return {
    getQueryData: () => config as unknown,
    setQueryData: (_key: unknown, next: unknown) => {
      config = typeof next === 'function' ? (next as (prev: unknown) => PublicConfig)(config) : (next as PublicConfig);
    },
    peek: () => config,
  };
}

test('getDailyCycleKey corta exactamente a las 09:00 America/Caracas (UTC-4)', () => {
  // 2026-12-31T12:59:00Z = 08:59 VET -> pertenece al ciclo del 2026-12-30
  assert.equal(getDailyCycleKey(Date.parse('2026-12-31T12:59:00.000Z')), '2026-12-30');
  // 2026-12-31T13:00:00Z = 09:00 VET -> abre ciclo del 2026-12-31
  assert.equal(getDailyCycleKey(Date.parse('2026-12-31T13:00:00.000Z')), '2026-12-31');
});

test('isCacheFreshForCycle respeta el mismo ciclo y caduca al cruzar 09:00 VET', () => {
  const config = { rate: 950 } as PublicConfig;
  const entry = {
    rateBs: 950,
    updatedAt: '2026-12-30T13:05:00.000Z',
    etag: '"abc"',
    syncedCycleKey: '2026-12-30',
    config,
  };

  assert.equal(isCacheFreshForCycle(entry, Date.parse('2026-12-31T12:30:00.000Z')), true);
  assert.equal(isCacheFreshForCycle(entry, Date.parse('2026-12-31T13:01:00.000Z')), false);
});

test('syncRateFromServerResponse actualiza localStorage y React Query si cambia la tasa', () => {
  const storage = makeMemoryStorage();
  const initialConfig = { rate: 950 } as PublicConfig;
  writeDailyConfigCache(
    {
      rateBs: 950,
      updatedAt: '2026-12-31T13:05:00.000Z',
      etag: '"etag-old"',
      syncedCycleKey: '2026-12-31',
      config: initialConfig,
    },
    storage
  );
  const qc = makeFakeQueryClient(initialConfig);

  // Same rate -> no-op
  assert.equal(syncRateFromServerResponse(950, qc as never, storage), false);

  // New rate from checkout/catalog -> updates both stores immediately
  const updated = syncRateFromServerResponse(1019.416, qc as never, storage);
  assert.equal(updated, true);
  assert.equal(qc.peek()?.rate, 1019.416);
  const stored = readDailyConfigCache(storage);
  assert.equal(stored?.rateBs, 1019.416);
  assert.equal(stored?.config.rate, 1019.416);
  assert.equal(stored?.etag, null);
});
