/**
 * Ejemplo de integración en `/root/ff-profile-service/server.js`.
 * Copia `levelupOwnedStore.js` junto a `server.js` y aplica estas 3 piezas.
 */
'use strict';

const path = require('node:path');
const express = require('express');
const {
  createLevelUpOwnedStore,
  attachOwnedLevelUpTiers,
  registerLevelUpRoutes,
} = require('./levelupOwnedStore');

const app = express();
app.use(express.json());

const levelUpStore = createLevelUpOwnedStore({
  dataFilePath: path.join(__dirname, 'data', 'levelup-owned.json'),
});

// 1. Registrar POST /api/ff/levelup/mark-owned protegido por x-api-key
registerLevelUpRoutes(app, {
  store: levelUpStore,
  apiKey: () => process.env.FF_PROFILE_API_KEY || process.env.API_KEY || '',
});

// 2. En GET /api/ff/profile/:uid existente, adjuntar ownedLevelUpTiers al profile:
app.get('/api/ff/profile/:uid', async (req, res) => {
  const uid = String(req.params.uid || '').trim();
  // ...tu lógica existente que construye `profile`...
  const profile = { uid, nickname: 'Demo', level: 25 };

  return res.json({
    ok: true,
    profile: attachOwnedLevelUpTiers(profile, uid, levelUpStore),
  });
});

module.exports = app;
