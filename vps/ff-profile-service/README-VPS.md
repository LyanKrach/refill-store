# ff-profile-service — Capa 2 (Memoria permanente local `levelup-owned.json`)

Archivos de referencia para desplegar manualmente en el VPS (`/root/ff-profile-service/`) cuando decidas subir los cambios:

1. Copia `levelupOwnedStore.js` a `/root/ff-profile-service/levelupOwnedStore.js`.
2. En `/root/ff-profile-service/server.js`:
   - Asegúrate de tener `app.use(express.json());`.
   - Inicializa el store:
     ```js
     const path = require('node:path');
     const {
       createLevelUpOwnedStore,
       attachOwnedLevelUpTiers,
       registerLevelUpRoutes,
     } = require('./levelupOwnedStore');

     const levelUpStore = createLevelUpOwnedStore({
       dataFilePath: path.join(__dirname, 'data', 'levelup-owned.json'),
     });
     ```
   - Registra el endpoint interno protegido con `x-api-key`:
     ```js
     registerLevelUpRoutes(app, {
       store: levelUpStore,
       apiKey: () => process.env.FF_PROFILE_API_KEY || process.env.API_KEY || '',
     });
     ```
   - En la respuesta existente de `GET /api/ff/profile/:uid`, envuelve el `profile` antes de responder:
     ```js
     res.json({
       ok: true,
       profile: attachOwnedLevelUpTiers(profile, uid, levelUpStore),
     });
     ```
3. Reinicia el servicio en el VPS (por ejemplo `pm2 restart ff-profile-service --update-env`).
