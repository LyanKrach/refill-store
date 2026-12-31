import test from 'node:test';
import assert from 'node:assert/strict';
import {
  buildPlayerValidationKey,
  isNumericPlayerIdField,
  isNumericPlayerIdGame,
  normalizePlayerFieldValues,
  normalizePlayerIdInput,
  playerFieldValuesMatch,
} from '../src/lib/playerId.ts';
import {
  addCartLine,
  buildCartAccountKey,
  groupCartItemsByAccount,
  hydrateLegacyCartItems,
  mergeCartLinesForSync,
  removeCartLine,
  updateCartAccountGroup,
  updateCartLineQty,
  type CartItemData,
} from '../src/lib/cartLogic.ts';

function makeBaseItem(overrides: Partial<CartItemData> = {}): Omit<CartItemData, 'quantity' | 'lineId'> & { quantity?: number } {
  return {
    gameId: 'free-fire',
    gameName: 'Free Fire LATAM',
    gameSlug: 'free-fire',
    gameImage: 'https://example.com/ff.png',
    productId: 'ff-110',
    productName: '110 Diamantes',
    unitPriceUsd: 1.0,
    quantity: 1,
    maxQuantity: 10,
    fulfillmentType: 'auto',
    ...overrides,
  };
}

test('normaliza IDs con espacios iniciales, finales o accidentales y preserva usernames', () => {
  assert.equal(normalizePlayerIdInput('12390722218 ', { numericOnly: true }), '12390722218');
  assert.equal(normalizePlayerIdInput('  12390 722218  ', { numericOnly: true }), '12390722218');
  assert.equal(normalizePlayerIdInput(' 12390abc ', { numericOnly: true }), '12390abc');
  assert.equal(normalizePlayerIdInput(' Builderman ', { numericOnly: false }), 'Builderman');
  assert.equal(normalizePlayerIdInput(' My Name ', { preserveInnerSpaces: true }), 'My Name');

  assert.equal(isNumericPlayerIdGame({ id: 'free-fire', name: 'Free Fire LATAM' }), true);
  assert.equal(isNumericPlayerIdGame({ id: 'mobile-legends', name: 'Mobile Legends' }), true);
  assert.equal(isNumericPlayerIdGame({ id: 'blood-strike', name: 'Blood Strike' }), true);
  assert.equal(isNumericPlayerIdGame({ id: 'pubg-mobile-global', name: 'PUBG Mobile' }), true);
  assert.equal(isNumericPlayerIdGame({ id: 'codm', name: 'Call of Duty Mobile' }), true);
  assert.equal(isNumericPlayerIdGame({ id: 'roblox-usuario', name: 'Roblox (Usuario)' }), false);

  const ffField = { key: 'player_id', type: 'text', pattern: '^\\d{5,15}$', providerField: 'player_id' };
  assert.equal(isNumericPlayerIdField(ffField, { isRobloxUser: false, isNumericGame: true }), true);
  assert.equal(
    playerFieldValuesMatch(
      [ffField],
      { player_id: '12390722218 ' },
      { player_id: '12390722218' },
      { isNumericGame: true }
    ),
    true
  );
  assert.equal(
    playerFieldValuesMatch(
      [ffField],
      { player_id: '12390722218' },
      { player_id: '12390722218 ' },
      { isNumericGame: true }
    ),
    true
  );
  assert.equal(
    buildPlayerValidationKey([ffField], { player_id: '12390722218 ' }, { isNumericGame: true }),
    'player_id:12390722218'
  );
  assert.deepEqual(
    normalizePlayerFieldValues({ player_id: ' 12390 722218 ' }, [ffField], { isNumericGame: true }),
    { player_id: '12390722218' }
  );
});

test('carrito multicuenta mantiene líneas y grupos separados por ID destino', () => {
  const step1 = addCartLine([], makeBaseItem({ quantity: 1 }), {
    playerId: '12390722218 ',
    playerNickname: '9ŁÙçKy',
    verified: true,
    verifiedRegion: 'LATAM',
  });
  assert.equal(step1.ok, true);
  assert.equal(step1.items.length, 1);

  const step2 = addCartLine(step1.items, makeBaseItem({ quantity: 2 }), {
    playerId: '13645024082',
    playerNickname: 'InsanoYletal',
    verified: true,
    verifiedRegion: 'LATAM',
  });
  assert.equal(step2.ok, true);
  assert.equal(step2.merged, false);
  assert.equal(step2.items.length, 2);

  const groups = groupCartItemsByAccount(step2.items);
  assert.equal(groups.length, 2);
  assert.equal(groups[0].account.playerId, '12390722218');
  assert.equal(groups[0].account.playerNickname, '9ŁÙçKy');
  assert.equal(groups[0].totalUnits, 1);
  assert.equal(groups[1].account.playerId, '13645024082');
  assert.equal(groups[1].account.playerNickname, 'InsanoYletal');
  assert.equal(groups[1].totalUnits, 2);

  // Agregar otra unidad para ID A incrementa ID A a 2 sin afectar ID B
  const step3 = addCartLine(step2.items, makeBaseItem({ quantity: 1 }), {
    playerId: '12390722218',
    playerNickname: '9ŁÙçKy',
    verified: true,
  });
  assert.equal(step3.ok, true);
  assert.equal(step3.merged, true);
  assert.equal(step3.quantity, 2);
  const groupsAfter = groupCartItemsByAccount(step3.items);
  assert.equal(groupsAfter.length, 2);
  assert.equal(groupsAfter[0].totalUnits, 2);
  assert.equal(groupsAfter[1].totalUnits, 2);

  // Segundo producto distinto para ID B se agrupa en la misma tarjeta de ID B
  const step4 = addCartLine(
    step3.items,
    makeBaseItem({ productId: 'ff-semanal', productName: 'Tarjeta Semanal', unitPriceUsd: 2.0, quantity: 1 }),
    { playerId: '13645024082', playerNickname: 'InsanoYletal', verified: true }
  );
  assert.equal(step4.ok, true);
  const groupsFinal = groupCartItemsByAccount(step4.items);
  assert.equal(groupsFinal.length, 2);
  assert.equal(groupsFinal[1].items.length, 2);
  assert.equal(groupsFinal[1].totalUnits, 3);

  // updateQuantity y removeItem operan por lineId sin afectar al otro ID
  const lineIdA = step3.items[0].lineId;
  const lineIdB = step3.items[1].lineId;
  const qtyUpdated = updateCartLineQty(step3.items, lineIdA, 4);
  assert.equal(qtyUpdated[0].quantity, 4);
  assert.equal(qtyUpdated[1].quantity, 2);
  const afterRemove = removeCartLine(qtyUpdated, lineIdB);
  assert.equal(afterRemove.length, 1);
  assert.equal(afterRemove[0].playerId, '12390722218');
});

test('serverId distinto genera líneas independientes y Cambiar ID fusiona limpiamente', () => {
  const s1 = addCartLine(
    [],
    makeBaseItem({ gameId: 'mobile-legends', gameName: 'Mobile Legends', productId: 'ml-86', quantity: 1 }),
    { playerId: '123456', serverId: '1001', verified: true }
  );
  const s2 = addCartLine(
    s1.items,
    makeBaseItem({ gameId: 'mobile-legends', gameName: 'Mobile Legends', productId: 'ml-86', quantity: 2 }),
    { playerId: '123456', serverId: '1002', verified: true }
  );
  assert.equal(s2.items.length, 2);
  assert.equal(groupCartItemsByAccount(s2.items).length, 2);

  // Cambiar ID del bloque 1 para coincidir con el bloque 2 fusiona cantidades (1 + 2 = 3)
  const key1 = buildCartAccountKey(s2.items[0]);
  const merged = updateCartAccountGroup(s2.items, key1, {
    playerId: '123456',
    serverId: '1002',
    verified: true,
    playerNickname: 'ML-B',
  });
  assert.equal(merged.merged, true);
  assert.equal(merged.items.length, 1);
  assert.equal(merged.items[0].quantity, 3);
  assert.equal(merged.items[0].serverId, '1002');
});

test('migración de carrito legado sin playerId por ítem y merge de sincronización', () => {
  const legacyItems = [
    {
      gameId: 'free-fire',
      gameName: 'Free Fire',
      gameSlug: 'free-fire',
      gameImage: '',
      productId: 'ff-110',
      productName: '110 Diamantes',
      unitPriceUsd: 1,
      quantity: 2,
      maxQuantity: 10,
      fulfillmentType: 'auto' as const,
    },
  ];
  const migrated = hydrateLegacyCartItems(legacyItems, {
    'free-fire': {
      playerId: '12390722218 ',
      playerNickname: 'LegacyNick',
      verified: true,
    },
  });
  assert.equal(migrated.length, 1);
  assert.equal(migrated[0].playerId, '12390722218');
  assert.equal(migrated[0].playerNickname, 'LegacyNick');
  assert.equal(migrated[0].lineId, 'free-fire::ff-110::12390722218::');

  const otherDevice = addCartLine([], makeBaseItem({ quantity: 1 }), {
    playerId: '13645024082',
    playerNickname: 'InsanoYletal',
    verified: true,
  });
  const synced = mergeCartLinesForSync(migrated, otherDevice.items, true);
  assert.equal(synced.length, 2);
  assert.equal(groupCartItemsByAccount(synced).length, 2);

  // Carrito legado sin accountsByGame tampoco falla
  const emptyLegacy = hydrateLegacyCartItems(legacyItems, undefined);
  assert.equal(emptyLegacy.length, 1);
  assert.equal(emptyLegacy[0].playerId, '');
});
