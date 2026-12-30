# AGENTS.md — Refill Store (`refill-store`)

Monorepo de producción para **Refill Store** (`recargasrefillstore.com`).
- **Frontend (`web/`):** React + Vite + TypeScript + Tailwind CSS.
- **Backend (`functions/`):** Firebase Cloud Functions v2 + Express + TypeScript + Firestore.
- **Proyecto Firebase:** `refill-e254f` (Hosting + Functions + Firestore).

---

## 1. Higiene de Contexto (Cero Lecturas Ciegas)
- PROHIBIDO leer archivos completos de más de 250 líneas de forma directa.
- Usa `grep`, `ripgrep` o búsqueda por símbolos primero para ubicar la línea exacta.
- Lee únicamente rangos específicos (`+/- 30` líneas alrededor del objetivo).
- Ignora siempre `node_modules`, `dist`, `lib`, `build`, `.firebase`, `package-lock.json` y logs.

## 2. División Operativa por Modelo
- **Modo Flash (Helium):** Mapeo del repo, búsqueda de referencias, tipos/interfaces TS, tests unitarios, ajustes rápidos de UI/CSS y lectura de logs.
- **Modo Pesado (Neon):** Refactorización multi-archivo, concurrencia, seguridad, pasarelas de pago (Pabilo/BDV, Binance Pay), despacho (Central One) y bugs complejos de estado.

## 3. Reglas Inquebrantables de Producción
- **Firestore histórico intacto:** NUNCA migres, edites ni borres documentos históricos en `orders/`, `games/`, `products/`, `users/` ni `config/app` sin orden explícita. Toda compatibilidad legacy se resuelve en lectura.
- **Retrocompatibilidad con `refill-app`:** El backend debe ignorar silenciosamente parámetros/headers legacy (`?storefront=...`, `x-storefront`) y jamás borrar teléfonos verificados cuando clientes antiguos envíen `phone: null`.
- **Proveedores dinámicos:** `providers/` en Firestore + `builtIn` (`central_one` ↔ `centralone` en storage, `manual`). Cero referencias nuevas a proveedores legacy (`inefable`, `fazercard`).
- **CSS / Tailwind (`web/`):** PROHIBIDO usar `text-base` o `sm:text-base` (colisiona con `colors.base` en `tailwind.config.js`). Usa tamaños explícitos (`text-[1rem]`, `text-sm`, etc.). En UI móvil, aplica siempre `min-w-0` y `break-words` para evitar desbordes horizontales.
- **Pagos USD/USDT:** Órdenes de Binance Pay / USD muestran su monto principal en USDT/USD, sin `Bs`, sin `tasa` ni separadores `· ·` vacíos. Nunca mostrar emails (`@`) en campos de teléfono.
- **Seguridad:** `Content-Security-Policy` está en modo bloqueante en `firebase.json`. No debilites directivas ni expongas secretos.

## 4. Comandos de Verificación y Deploy
Antes de cerrar cualquier cambio, ejecuta lo que corresponda al área tocada:
- **Backend build:** `npm --prefix functions run build`
- **Backend tests:** `npm --prefix functions test`
- **Web build:** `npm --prefix web run build`
- **Deploy:** `firebase deploy --only functions,hosting --project refill-e254f --non-interactive` (o solo el target modificado).

## 5. Formato de Respuesta
- Cero introducciones, saludos ni relleno. Ve directo al diagnóstico, código o resultado.
- Si hace falta un plan antes de editar, máximo 3 viñetas de una sola línea.
- Al finalizar, reporta únicamente: archivos tocados, resultado de build/tests, hash del commit y estado del deploy.

## 6. Bitácora y paridad Web/App (obligatorio)
- **Fuente única de verdad:** `BITACORA_PARIDAD.md` (raíz de `refill-store`).
- **Al cerrar cualquier feature, ajuste UX o bugfix visible (en Web, Backend o App):** actualiza la matriz de paridad y añade una entrada compacta en `BITACORA_PARIDAD.md` antes del commit final.
- **Si un cambio se aplica solo en una plataforma (Web o App):** registra explícitamente `⏳ Pendiente` en la otra plataforma (o `N/A` con motivo si no aplica), nunca en blanco.
- **Gate obligatorio antes de compilar un release APK/AAB de `refill-app`:** revisa la matriz de `BITACORA_PARIDAD.md` y reporta cualquier fila `✅` en Web pero `⏳ Pendiente` en App antes de hacer bump de versión.