import test from 'node:test';
import assert from 'node:assert/strict';
import { decodeBrRank, decodeDeRank } from '../src/lib/freeFireRanks.ts';

test('decodifica correctamente los rangos BR y DE de las 4 cuentas reales', () => {
  // 19432891716
  const br1 = decodeBrRank(301, 1000);
  const de1 = decodeDeRank(301, null);
  assert.equal(br1?.shortBadgeLabel, 'BR · Bronce I');
  assert.equal(br1?.tier, 'bronze');
  assert.equal(de1?.shortBadgeLabel, 'DE · Bronce I');
  assert.equal(de1?.tier, 'bronze');

  // 7008181939
  const br2 = decodeBrRank(319, 3227);
  const de2 = decodeDeRank(316, 63);
  assert.equal(br2?.shortBadgeLabel, 'BR · Diamante IV');
  assert.equal(br2?.tier, 'diamond');
  assert.match(br2?.tooltip ?? '', /3\.227 pts/);
  assert.equal(de2?.shortBadgeLabel, 'DE · Diamante I');
  assert.equal(de2?.stars, 1);
  assert.equal(de2?.tooltip, 'Duelo de Escuadras · Diamante I · 1★');

  // 1853098603
  const br3 = decodeBrRank(324, 5010);
  const de3 = decodeDeRank(322, 125);
  assert.equal(br3?.shortBadgeLabel, 'BR · Heroico 4★');
  assert.equal(br3?.stars, 4);
  assert.equal(br3?.tier, 'heroic');
  assert.equal(de3?.shortBadgeLabel, 'DE · Heroico 38★');
  assert.equal(de3?.stars, 38);
  assert.equal(de3?.tier, 'heroic');

  // 7156204550
  const br4 = decodeBrRank(325, 5672);
  const de4 = decodeDeRank(321, 92);
  assert.equal(br4?.shortBadgeLabel, 'BR · Heroico 5★');
  assert.equal(br4?.stars, 5);
  assert.equal(de4?.shortBadgeLabel, 'DE · Heroico 5★');
  assert.equal(de4?.stars, 5);
});

test('cubre límites de ligas altas, códigos desconocidos sin exponer el número y csRank ausente', () => {
  assert.equal(decodeBrRank(326, 6100)?.shortBadgeLabel, 'BR · Heroico Élite');
  assert.equal(decodeBrRank(327, 7000)?.shortBadgeLabel, 'BR · Maestro');
  assert.equal(decodeBrRank(331, 9000)?.shortBadgeLabel, 'BR · Gran Maestro');

  assert.equal(decodeDeRank(323, 147)?.shortBadgeLabel, 'DE · Maestro 60★');
  assert.equal(decodeDeRank(325, 197)?.shortBadgeLabel, 'DE · Gran Maestro 110★');

  const unknownBr = decodeBrRank(999, 1200);
  assert.equal(unknownBr?.shortBadgeLabel, 'BR Clasificatoria');
  assert.doesNotMatch(unknownBr?.shortBadgeLabel ?? '', /999/);
  assert.doesNotMatch(unknownBr?.tooltip ?? '', /999/);

  const unknownDe = decodeDeRank(450, 200);
  assert.equal(unknownDe?.shortBadgeLabel, 'DE Clasificatoria');
  assert.doesNotMatch(unknownDe?.shortBadgeLabel ?? '', /450/);
  assert.doesNotMatch(unknownDe?.tooltip ?? '', /450/);

  assert.equal(decodeBrRank(null, 100), null);
  assert.equal(decodeDeRank(null, null), null);
  assert.equal(decodeDeRank(undefined, 50), null);
});
