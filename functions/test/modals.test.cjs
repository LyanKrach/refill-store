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
