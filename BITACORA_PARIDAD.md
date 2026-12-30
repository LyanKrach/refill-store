# Bitácora de Paridad Web / App — Refill Store

Fuente única de verdad de paridad entre **`refill-store`** (Backend + Web) y **`refill-app`** (Flutter / Google Play).
- **Versión en Google Play Store:** `1.6.2+32` versión anterior en Play Console · **`1.6.3+33`** release compilado (`c3a8f4f`, tag `v1.6.3`, 🧪 APK/AAB en pruebas locales antes de subir a Play Console).

---

## 1. Matriz de Paridad Web / App

| Cambio / Feature | Backend | Web (Prod) | App (`main`) | App (Play Store) | Notas |
| --- | :---: | :---: | :---: | :---: | --- |
| Verificación WhatsApp inversa + perfil + Admin Usuarios (`phoneNormalized`, badge verificado, `inferredOrderPhone`) | ✅ | ✅ | ✅ | 🧪 En pruebas | `1e880c0`, `bd4bbf8`, `a8cb331`, `ab9f2fa`, `d1b5c80` (BE/Web) · `190b794`, `9faec8c`, `9d3984f` (App). Incluido en `1.6.2+32` (link/badge) y `1.6.3+33` (admin/paridad). |
| Barrido legacy (`Inefable` / `FazerCard` / `?storefront=`) | ✅ | ✅ | ✅ | 🧪 En pruebas | `2a494b3`, `9efbe6b` (BE/Web) · `677ffe4` (App). Backend ignora `?storefront=` / `x-storefront` por retrocompatibilidad. |
| Formato USD / USDT / RefillCoins en órdenes y perfiles (sin `Bs`/`tasa` ni emails `@` como teléfono) | ✅ | ✅ | ✅ | 🧪 En pruebas | `cf83c92`, `d1b5c80` (BE/Web) · `b882298`, `9d3984f` (App). Incluido en `1.6.3+33`. |
| Proveedores dinámicos (`providers/` + `isCentralOneProvider` / `resolveProviderLabel`) | ✅ | ✅ | ✅ | 🧪 En pruebas | `2a494b3`, `d1b5c80` (BE/Web) · `677ffe4`, `9d3984f` (App). Incluido en `1.6.3+33`. |
| Overlay dinámico de verificación y despacho (`OrderProcessingOverlay`) | N/A | ✅ | ✅ | 🧪 En pruebas | `6eca31a` (Web) · `bf8f24b` (App `1.6.3+33`). |
| Reset de scroll al tope al completar orden / montar `ResultStep` | N/A | ✅ | N/A | N/A | `2f0107d` (Web). En App no aplica herencia de `scrollY` global de navegador. |
| Reseñas globales verificadas (`reviews/{userId}`) + buzón privado (`order_feedback/{orderId}`) + moderación admin | ✅ | ✅ | ✅ | 🧪 En pruebas | `fbfdde1` (BE/Web) · `676a5bc` (App `1.6.3+33`). |
| Cabecera fija unificada en Web + `overflow-x: clip` + `scroll-mt` dinámico | N/A | ✅ | N/A | N/A | `783a8ab` (Web). En App la cabecera ya vive fija en `StoreShell`. |
| Cintillo `phoneVerified` (`Vincula tu teléfono Aquí >` / `Recarga tus RefillCoins Aquí >`) + modal `WhatsappVerifyNudgeModal` | ✅ | ✅ | ✅ | 🧪 APK/AAB compilado — en pruebas locales antes de subir a Play Console | Web `b8f2d6a`, `a94f411`, `StoreLayout.tsx`; App `2b41b33` (sin usar `FirebaseAuth.phoneNumber`, auto-cierre al verificar). Compilado en `1.6.3+33` (`c3a8f4f`, tag `v1.6.3`). |
| `ActivityTicker` fijado bajo el cintillo + fix franja vacía por módulo euclidiano | ✅ | ✅ | ✅ | 🧪 APK/AAB compilado — en pruebas locales antes de subir a Play Console | `/api/activity` (`8d5abbf`); Web `783a8ab`; App `2b41b33` + fix `84505e5` (`marqueeOffset`). Compilado en `1.6.3+33` (`c3a8f4f`, tag `v1.6.3`). |
| Botones rápidos de **IA** y **Streaming** en Rex IA (Recargas y Soporte) | ✅ | ✅ | ✅ | ✅ | Ya presentes en ambos repos (`cat:ia` / `cat:streaming`, `quick:muse` / `quick:streaming`). Validado en `phone_banner_nudge_ticker_test.dart` (`2b41b33`). |
| Edge-to-edge API 35 (`values-v35`), `AnnotatedRegion` y endurecimiento R8/ProGuard | N/A | N/A | ✅ | 🧪 APK/AAB compilado — en pruebas locales antes de subir a Play Console | `1584941` (App `main`; R8 activo desde `d74122a`). Compilado en `1.6.3+33` (`c3a8f4f`, tag `v1.6.3`). |
| Push FCM (canal `refill_orders`, `keep.xml`, unregister POST seguro, telemetría `errorCodes`) | ✅ | ✅ | ✅ | ✅ | `f030530` (BE/Web) · `29b239b` (App `1.6.2+32`). |
| Caja Bs (5 días / 24 h por defecto, detalle diario colapsable) | ✅ | ✅ | ✅ | ✅ | `fe4f133`, `7f21ecb` (BE/Web) · `190b794`, `b6e026a` (App `1.6.2+32`). |
| CSP bloqueante, fix preload `emblem-512` y verificador móvil Web | N/A | ✅ | N/A | N/A | `7ecb0a2` (Web/Hosting). No aplica a cliente Flutter nativo. |

---

## 2. Registro Cronológico Compacto (`1.6.2+32` → `HEAD`)

- **2026-12-30 · `refill-app` · `c3a8f4f` (tag `v1.6.3`):** Release **`1.6.3+33`** (`_appVersion = '1.6.3'`). Compilados APK (`77.01 MB`) y AAB firmado (`74.61 MB`, `jarsigner` OK, `proguard.map` embebido) — en pruebas locales antes de subir a Play Console.
- **2026-12-30 · `refill-app` · `84505e5`:** Fix `ActivityTicker` franja vacía por módulo euclidiano en Dart (`-((progress * width) % width)`), altura adaptable a `textScaler`, copias dinámicas y pausa en vacío/error. Tests `160/160`.
- **2026-12-30 · `refill-app` · `1584941`:** Endurecimiento Android API 35 (`values-v35` / `values-night-v35`), `AnnotatedRegion<SystemUiOverlayStyle>` ligado al brillo del tema, bottom inset en `CheckoutScreen` y `SourceFile,LineNumberTable` + `ComponentRegistrar` en `proguard-rules.pro`.
- **2026-12-30 · `refill-app` · `2b41b33`:** Paridad shell: `_AnnouncementBar` evaluado estrictamente con `meProvider`/`profile.phoneVerified`, `WhatsappVerifyNudgeModalHost` (snooze 7d, auto-cierre al verificar) y `ActivityTicker` fijado en `StoreShell` (`.asData?.value`).
- **2026-12-30 · `refill-store` · `783a8ab`:** Cabecera web unificada `sticky top-0 z-40` con `ActivityTicker`, `overflow-x: clip`, `ResizeObserver` `--store-header-height` y `scroll-mt` dinámico en `#juegos` (deploy Hosting).
- **2026-12-30 · `refill-app` · `dd87e4a`:** Bump previo `1.6.2+33` (sustituido por `1.6.3+33` antes de publicar en Play Console).
- **2026-12-30 · `refill-store` · `2f0107d`:** Reset de scroll al tope al completar orden y al montar `ResultStep` (Web).
- **2026-12-30 · `refill-store` · `71dc1fc`:** Actualización de `AGENTS.md`.
- **2026-12-30 · `refill-store` · `d1b5c80` / `refill-app` · `9d3984f`:** Paridad `displayName` en Firebase Auth/reseñas, bloqueo clave Central One, formato USD/USDT, filtro `@` en teléfonos y WhatsApp verificado en Admin Usuarios.
- **2026-12-30 · `refill-store` · `fbfdde1` / `refill-app` · `676a5bc`:** Reseñas globales verificadas (`reviews/{userId}`, 1 por usuario), buzón privado de sugerencias (`order_feedback/{orderId}`) y moderación admin.
- **2026-12-30 · `refill-store` · `6eca31a` / `refill-app` · `bf8f24b`:** `OrderProcessingOverlay` dinámico de verificación de pago y despacho.
- **2026-12-29 · `refill-store` · `7ecb0a2`:** CSP bloqueante en `firebase.json`, eliminación de preload `emblem-512` y ajuste del verificador móvil Web.
- **2026-12-29 · `refill-store` · `2a494b3`, `9efbe6b` / `refill-app` · `677ffe4`:** Sistema de proveedores dinámicos (`providers/` + `builtIn`), barrido completo de marcas legacy (`inefable`, `fazercard`, `?storefront=`) y migración de tests backend.
- **2026-12-29 · `refill-store` · `cf83c92` / `refill-app` · `b882298`:** Órdenes Binance Pay/USD mostradas en USD/USDT sin etiquetas de Pago Móvil/Bs y ocultamiento de email como teléfono.
- **2026-12-28 · `refill-store` · `b8f2d6a`, `a94f411`:** Modal promocional Obsidian Stealth para verificar WhatsApp en Web y centrado del escudo.
- **2026-12-28 · `refill-store` · `bd4bbf8`, `a8cb331`, `ab9f2fa`:** Admin Usuarios con teléfono/estado WhatsApp/búsqueda, `inferredOrderPhone` y protección de teléfono verificado en `PATCH /api/me`.
- **2026-12-28 · `refill-store` · `f030530` / `refill-app` · `29b239b`:** Push FCM endurecido (icono monocromo, `keep.xml`, `POST /push-token/unregister`, `errorCodes`, dedup y `pushSent`), `1.6.2+32` en Play Console.
- **2026-12-28 · `refill-store` · `fe4f133`, `7f21ecb` / `refill-app` · `190b794`, `b6e026a`:** Caja Bs (detalle diario colapsable, últimos 5 días y 24 h por defecto) y vinculación inversa WhatsApp.
- **2026-12-28 · `refill-store` · `1e880c0`, `08f159c`, `3db5830`, `d56a897`, `8d5abbf` / `refill-app` · `9faec8c`:** Vinculación inversa WhatsApp, unificación de órdenes `wa_*` de invitado, invalidación de `myOrdersProvider`, seguridad Wave 3 y HTML visual en navegación directa a `/api/activity`.
