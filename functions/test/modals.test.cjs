'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');

const modals = require('../lib/services/modals');

test('toEmbedUrl: convierte shorts/, watch?v=, youtu.be/ y embed/ a youtube.com/embed/<id>', () => {
  assert.equal(
    modals.toEmbedUrl('https://youtube.com/shorts/cmZjm0VTT00'),
    'https://www.youtube.com/embed/cmZjm0VTT00'
  );
  assert.equal(
    modals.toEmbedUrl(' https://www.youtube.com/shorts/cmZjm0VTT00?si=abc123 '),
    'https://www.youtube.com/embed/cmZjm0VTT00'
  );
  assert.equal(
    modals.toEmbedUrl('https://m.youtube.com/shorts/cmZjm0VTT00'),
    'https://www.youtube.com/embed/cmZjm0VTT00'
  );
  assert.equal(
    modals.toEmbedUrl('https://www.youtube.com/watch?v=cmZjm0VTT00&feature=share'),
    'https://www.youtube.com/embed/cmZjm0VTT00'
  );
  assert.equal(
    modals.toEmbedUrl('https://youtu.be/cmZjm0VTT00?t=10'),
    'https://www.youtube.com/embed/cmZjm0VTT00'
  );
  assert.equal(
    modals.toEmbedUrl('https://www.youtube.com/embed/cmZjm0VTT00'),
    'https://www.youtube.com/embed/cmZjm0VTT00'
  );
  assert.equal(modals.toEmbedUrl(''), '');
  assert.equal(modals.toEmbedUrl('https://evil.example/video/123456'), '');
});

test('isShortUrl: marca true solo para URLs de YouTube Shorts', () => {
  assert.equal(modals.isShortUrl('https://youtube.com/shorts/cmZjm0VTT00'), true);
  assert.equal(modals.isShortUrl(' https://www.youtube.com/shorts/cmZjm0VTT00?si=xyz '), true);
  assert.equal(modals.isShortUrl('https://m.youtube.com/shorts/cmZjm0VTT00'), true);
  assert.equal(modals.isShortUrl('https://www.youtube.com/watch?v=cmZjm0VTT00'), false);
  assert.equal(modals.isShortUrl('https://youtu.be/cmZjm0VTT00'), false);
  assert.equal(modals.isShortUrl('https://www.youtube.com/embed/cmZjm0VTT00'), false);
  assert.equal(modals.isShortUrl(''), false);
});

test('isVisibleOnPlatform: respeta web, app, both, legado vacío y fail-closed', () => {
  // Sólo web
  assert.equal(modals.isVisibleOnPlatform('web', 'web'), true);
  assert.equal(modals.isVisibleOnPlatform('web', 'app'), false);
  // Sólo app
  assert.equal(modals.isVisibleOnPlatform('app', 'web'), false);
  assert.equal(modals.isVisibleOnPlatform('app', 'app'), true);
  // Web y app
  assert.equal(modals.isVisibleOnPlatform('both', 'web'), true);
  assert.equal(modals.isVisibleOnPlatform('both', 'app'), true);
  // Docs legados sin audience o vacío
  assert.equal(modals.isVisibleOnPlatform('', 'web'), true);
  assert.equal(modals.isVisibleOnPlatform(undefined, 'app'), true);
  // Sin filtro de plataforma (ej. admin / consulta sin parámetro)
  assert.equal(modals.isVisibleOnPlatform('web', undefined), true);
  assert.equal(modals.isVisibleOnPlatform('app', undefined), true);
  // Valor desconocido: fail-closed
  assert.equal(modals.isVisibleOnPlatform('tablet', 'web'), false);
  assert.equal(modals.isVisibleOnPlatform('tablet', 'app'), false);
});

test('resolveClientPlatform: prioriza query, luego header, luego User-Agent Dart/', () => {
  assert.equal(
    modals.resolveClientPlatform({ queryPlatform: 'web', headerPlatform: 'app', userAgent: 'Dart/3.10.8 (dart:io)' }),
    'web'
  );
  assert.equal(
    modals.resolveClientPlatform({ queryPlatform: 'invalid', headerPlatform: 'app', userAgent: 'Mozilla/5.0 Chrome' }),
    'app'
  );
  assert.equal(
    modals.resolveClientPlatform({ userAgent: 'Dart/3.10.8 (dart:io)' }),
    'app'
  );
  assert.equal(
    modals.resolveClientPlatform({ userAgent: 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) Chrome/131.0' }),
    undefined
  );
});

test('toModal: conserva audience exacto y normaliza legados ausentes a both', () => {
  const webModal = modals.toModal('como-recargar', { title: 'Como recargar', active: true, audience: 'web', sortOrder: 10 });
  assert.equal(webModal.audience, 'web');
  assert.equal(webModal.active, true);
  assert.equal(webModal.sortOrder, 10);

  const appModal = modals.toModal('solo-app', { title: 'Solo app', active: true, audience: 'app' });
  assert.equal(appModal.audience, 'app');

  const legacyModal = modals.toModal('legacy', { title: 'Legacy', active: true });
  assert.equal(legacyModal.audience, 'both');

  const emptyAudience = modals.toModal('empty', { title: 'Empty', active: true, audience: '' });
  assert.equal(emptyAudience.audience, 'both');

  const unknownModal = modals.toModal('unknown', { title: 'Unknown', active: true, audience: 'kiosk' });
  assert.equal(unknownModal.audience, 'kiosk');
  assert.equal(modals.isVisibleOnPlatform(unknownModal.audience, 'app'), false);
  assert.equal(modals.isVisibleOnPlatform(unknownModal.audience, 'web'), false);
});
