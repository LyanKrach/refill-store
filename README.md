# Refill Store

Plataforma web de recargas para **Free Fire** y **Blood Strike**, optimizada para móviles.
Automatiza todo el ciclo: el cliente elige el paquete, paga con **Pago Móvil BDV**, el
backend verifica la referencia contra el banco (**API Pabilo**) y despacha la recarga
(**API Inefable**) o genera el enlace de WhatsApp cuando el producto es manual.

Proyecto Firebase: **`refill-e254f`**

---

## Índice

- [Arquitectura](#arquitectura)
- [Estructura del repositorio](#estructura-del-repositorio)
- [Puesta en marcha](#puesta-en-marcha)
- [Despliegue](#despliegue)
- [Flujo de compra](#flujo-de-compra)
- [Catálogo](#catálogo)
- [Panel de administración](#panel-de-administración)
- [Seguridad](#seguridad)
- [API](#api)
- [Desarrollo local](#desarrollo-local)

---

## Arquitectura

```
Navegador (React + TS)
      │  ID token de Firebase en cada petición
      ▼
Firebase Hosting  ──/api/**──►  Cloud Function `api` (Express + TS)
      │                              │
      │                              ├──► API Pabilo    (verifica el Pago Móvil)
      │                              ├──► API Inefable  (despacha la recarga)
      │                              └──► Firestore     (órdenes, catálogo, usuarios)
      │
      └── Firestore en tiempo real (sólo lectura del propio usuario)
```

Decisiones que vale la pena conocer:

- **Las claves de Pabilo e Inefable jamás llegan al navegador.** Viven en Google Secret
  Manager y sólo las lee la Cloud Function. Un frontend que llamara directamente a esas
  APIs expondría las credenciales a cualquiera que abriera las DevTools.
- **El cliente no escribe nada con valor económico.** Las reglas de Firestore le permiten
  leer sus órdenes (para ver el estado en vivo) y editar cuatro campos cosméticos de su
  perfil. Precios, estados de pago, saldos y roles sólo los toca el backend.
- **El monto en bolívares se congela al crear la orden.** Si la tasa cambia mientras el
  cliente está en la app del banco, se le sigue exigiendo —y verificando— el monto que vio.
- **El rol vive en los custom claims del token**, no en el documento del usuario, para que
  no se pueda escalar privilegios escribiendo en Firestore.

## Estructura del repositorio

```
refill-store/
├── firebase.json            Hosting + Functions + reglas + emuladores
├── firestore.rules          Reglas de seguridad (cierre por defecto)
├── firestore.indexes.json   Índices compuestos de las consultas del panel
├── storage.rules            Imágenes de catálogo y comprobantes
├── scripts/setup.mjs        Arranque: admin inicial + siembra del catálogo
│
├── functions/               API (Cloud Functions v2, Express, TypeScript)
│   └── src/
│       ├── index.ts             Exporta `api`, `expireOrders`, `refreshRate`
│       ├── app.ts               Montaje de Express y CORS
│       ├── config/              Secretos (env.ts) y Admin SDK (firebase.ts)
│       ├── lib/                 Errores, dinero, HTTP, IDs, logging
│       ├── middleware/          Autenticación, rate limit, errores
│       ├── routes/              public · orders · me · admin · setup
│       ├── services/            Lógica de negocio (ver abajo)
│       ├── seed/                Catálogo del documento técnico
│       └── types/models.ts      Modelos de dominio
│
└── web/                     Tienda + panel (React 18, Vite, Tailwind)
    └── src/
        ├── App.tsx              Rutas
        ├── lib/                 Firebase, cliente de API, formato, utilidades
        ├── providers/           Sesión (AuthProvider) y configuración
        ├── hooks/               Catálogo, órdenes, cuenta, panel
        ├── components/          UI, layouts y piezas comunes
        ├── features/checkout/   Los tres pasos de la compra
        ├── pages/               Tienda y área de cuenta
        └── pages/admin/         Panel de administración
```

Servicios del backend:

| Servicio          | Responsabilidad                                                   |
| ----------------- | ----------------------------------------------------------------- |
| `orders.ts`       | Crear orden, verificar pago, cancelar, reembolsar, expirar         |
| `dispatch.ts`     | Ejecutar la secuencia de llamadas al proveedor y reintentos        |
| `pabilo.ts`       | Verificación del Pago Móvil (`is_new`)                            |
| `inefable.ts`     | Despacho de recargas                                              |
| `centralOne.ts`   | Proveedor de la tienda .com (reemplaza a FazerCards): ver [`docs/centralone.md`](docs/centralone.md) |
| `whatsapp.ts`     | Mensaje y enlace precargado de los productos manuales             |
| `catalog.ts`      | Juegos y productos, validación de compra y de ID de jugador       |
| `settings.ts`     | Configuración de la tienda con caché corta                        |
| `rate.ts`         | Tasa Bs/USD manual o automática, con historial                    |
| `coupons.ts`      | Validación y consumo de cupones                                   |
| `users.ts`        | Perfiles, roles, niveles, saldo y referidos                       |
| `stats.ts`        | Agregados diarios para el dashboard                               |
| `audit.ts`        | Bitácora de acciones sensibles                                    |

## Puesta en marcha

### 1. Requisitos

- Node.js 20 o superior
- Firebase CLI (`npm i -g firebase-tools`) y sesión iniciada (`firebase login`)
- **Plan Blaze activado en `refill-e254f`** — Cloud Functions v2 lo exige. El consumo real
  de esta aplicación cae dentro de la cuota gratuita, pero sin Blaze las funciones no
  despliegan.

### 2. Instalar dependencias

```bash
npm run install:all
```

### 3. Activar los métodos de acceso

En la [consola de Firebase](https://console.firebase.google.com/project/refill-e254f/authentication/providers):
**Authentication → Sign-in method**. Habilita **Google** y **Correo/contraseña**. Es un
paso manual que no se puede automatizar desde el CLI.

> En `refill-e254f` el acceso con correo y contraseña ya está habilitado.

Añade también tu dominio en **Authentication → Settings → Authorized domains**
(`refill-e254f.web.app` ya viene autorizado).

### 4. Crear la base de datos

**Firestore Database → Crear base de datos → modo producción**, región `us-central` (la
misma que las funciones, para que las lecturas no crucen regiones).

### 5. Cargar los secretos

```bash
firebase functions:secrets:set PABILO_API_KEY
firebase functions:secrets:set PABILO_USER_BANK_ID
firebase functions:secrets:set INEFABLE_API_KEY
firebase functions:secrets:set GEMINI_API_KEY   # bot de preguntas (Gemini)
firebase functions:secrets:set SETUP_TOKEN         # inventa una cadena larga
firebase functions:secrets:set TELEGRAM_BOT_TOKEN  # opcional: avisos al equipo
firebase functions:secrets:set GMAIL_APP_PASSWORD  # correos al cliente
firebase functions:secrets:set CENTRAL_ONE_API_KEY         # catálogo y despacho de la tienda .com
firebase functions:secrets:set CENTRAL_ONE_WEBHOOK_SECRET  # puede quedar en PENDIENTE hasta registrar el webhook
```

Central One (catálogo, webhook, sincronización y retiro de FazerCards) está documentado en
[`docs/centralone.md`](docs/centralone.md).

`GMAIL_APP_PASSWORD` **no** es la contraseña de la cuenta: es una *contraseña de aplicación*
de 16 caracteres que se genera en la seguridad de Google y exige tener activada la
verificación en dos pasos. La cuenta remitente se elige en el panel.

`GEMINI_API_KEY` se utiliza únicamente desde Cloud Functions para responder en el bot de
preguntas. No se configura en el frontend. Si se quiere cambiar el modelo, se puede definir
`GEMINI_MODEL` en la configuración del entorno de Functions; por defecto se usa
`gemini-3.5-flash-lite`.

Los valores de los tres primeros están en el documento de especificaciones.
`SETUP_TOKEN` es temporal: lo borras en cuanto tengas tu administrador.

`TELEGRAM_BOT_TOKEN` tiene que **existir** para poder desplegar, pero puede quedarse con un
marcador (`sin-configurar`): mientras no contenga un token real —los de Telegram tienen la
forma `123456:ABC…`— los avisos se guardan en el panel y no se intenta ningún envío. El chat
destino se pone en **Panel → Configuración → Avisos**, con el botón *Detectar
automáticamente* (necesita que alguien le haya escrito `/start` al bot antes).

> **`PABILO_USER_BANK_ID` puede caducar.** Es el identificador de la cuenta bancaria dentro
> de Pabilo, y cambia si la cuenta se recrea. Cuando eso pasa, Pabilo responde **HTTP 500**
> con `user_bank not found`, que se parece a una caída suya pero no lo es: ningún pago se
> puede verificar hasta cambiar el secreto. Por eso el panel comprueba la cuenta de verdad
> (**Configuración → Integraciones**) en lugar de limitarse a mirar si el secreto existe, y
> el mensaje al cliente distingue «no se arregla reintentando» de «intenta en unos minutos».

### 6. Desplegar

```bash
npm run deploy
```

### 7. Dejar la tienda operativa

Con contraseña (crea la cuenta aunque no exista):

```bash
SETUP_TOKEN=el-token-que-inventaste \
  npm run setup -- --email=admin@tudominio.com --password='UnaClaveLarga123!'
```

O con una cuenta de Google que ya haya entrado una vez a la web:

```bash
SETUP_TOKEN=el-token-que-inventaste npm run setup -- --email=tucorreo@gmail.com
```

Cualquiera de las dos crea `config/app`, siembra el catálogo completo del documento
técnico y concede el rol de administrador.

Si vas contra la API local en vez de la desplegada, añade
`API_BASE_URL=http://127.0.0.1:5051/refill-e254f/us-central1/api`.

1. **Cierra sesión y vuelve a entrar** para que tu token recoja el rol nuevo.
2. Borra el secreto de arranque:

```bash
firebase functions:secrets:destroy SETUP_TOKEN
```

5. Entra a `/admin` y revisa la tasa del día en **Configuración**.

## Despliegue

En producción el proyecto vive en Firebase:

| Parte                | Dónde                | URL                                                     |
| -------------------- | -------------------- | ------------------------------------------------------- |
| Frontend (SPA)       | **Firebase Hosting** | https://recargasrefillstore.com / https://refill-e254f.web.app |
| API                  | **Cloud Functions**  | https://us-central1-refill-e254f.cloudfunctions.net/api |
| Auth, Firestore      | Firebase             | proyecto `refill-e254f`                                 |

**El puente entre las dos partes es una reescritura**, definida en `firebase.json`:

```json
{
  "source": "/api/**",
  "function": {
    "functionId": "api",
    "region": "us-central1"
  }
}
```

Firebase Hosting reenvía la petición internamente: el navegador siempre pide
rutas del mismo dominio. Eso significa que el frontend usa rutas relativas (`/api/config`)
igual que en local, sin ninguna URL absoluta ni variable de entorno para la API, y sin
preflight de CORS en el navegador.

### Frontend

Despliegue del frontend a Firebase Hosting:

```bash
npm run deploy:web      # compila web/ y publica en Firebase Hosting
```

O despliegue completo (funciones + hosting):

```bash
npm run deploy
```

### API y reglas

```bash
npm run deploy:api      # sólo las funciones
npm run deploy:rules    # sólo reglas e índices de Firestore
```

Los secretos ya están en Secret Manager. Para rotarlos:

```bash
printf '%s' 'nuevo-valor' | firebase functions:secrets:set PABILO_API_KEY --data-file -
npm run deploy:api      # hay que redesplegar para que tome la versión nueva
```

### Dominios autorizados

Para que el login con Google funcione, el dominio debe estar en **Authentication → Settings
→ Authorized domains**. Dominios autorizados: `localhost`, `refill-e254f.firebaseapp.com`,
`refill-e254f.web.app` y `recargasrefillstore.com`. Si conectas un nuevo dominio propio,
hay que añadirlo también ahí y a la lista de orígenes permitidos de la API.

## Flujo de compra

```
[Elegir juego] → [Elegir paquete] → [Escribir ID de jugador]
                                          │
                                    ¿sesión iniciada?
                                    no → login con Google
                                          │
                                    [Crear orden]  ← congela monto en Bs y tasa
                                          │
                        [Pantalla de pago: banco, cédula, teléfono, monto exacto]
                                          │
                                 [Cliente pega la referencia]
                                          │
                     ┌────── candado local sobre la referencia ──────┐
                     │            POST a Pabilo (is_new)             │
                     └───────────────────┬───────────────────────────┘
                                         │
                   is_new = false ───────┴─────── is_new = true
                          │                              │
                  [Pago rechazado]              ¿modalidad del producto?
                                                 │                   │
                                          AUTOMÁTICO             MANUAL
                                                 │                   │
                                    llamadas a Inefable     enlace de WhatsApp
                                    en secuencia            con mensaje precargado
                                                 │                   │
                                          [Completada]      [Esperando gestión]
```

### Detalles que importan

> ### ⚠️ El PDF del proyecto describe mal la API de despacho
>
> La referencia buena es `API_DOCS.txt`, la documentación oficial del proveedor. El PDF
> del proyecto se equivoca en la ruta y, sobre todo, en el significado de `product_id`:
>
> | | PDF del proyecto | Real (verificado) |
> | --- | --- | --- |
> | Ruta | `/api/v1/order` | `/api/v1/recharge` |
> | `product_id` | el paquete | **el `game_id`** (−1 Free Fire ID, 15 Blood Strike) |
> | `package_id` | no lo menciona | el paquete (1-6 en Free Fire) |
>
> **`product_id` no es opcional en la práctica.** Los `package_id` se repiten entre juegos,
> así que sin él el proveedor empareja el paquete con otro juego. Ese fue el origen de un
> error desconcertante: pedir el paquete 1 sin `product_id` devolvía
> `"Validación falló: Please insert Zone ID into input2"` —el paquete caía en un juego que
> pide Zone ID—. Con `product_id: -1` el mismo paquete enruta bien.
>
> Campos del cuerpo:
>
> ```json
> {
>   "product_id": -1,              // game_id del catálogo
>   "package_id": 1,               // paquete
>   "player_id": "3363122817",
>   "player_id2": "…",             // opcional: Zone ID en juegos que lo piden
>   "external_order_id": "RF-9K4BWD-1"
> }
> ```
>
> **`external_order_id` evita cobros dobles.** Si la petición se corta por timeout y se
> reintenta con el mismo valor, el proveedor devuelve el resultado de la original en lugar
> de comprar otra recarga. Aquí se usa `{código de orden}-{n.º de llamada}`, que es estable
> entre reintentos y distinto para cada parte de un combo. Ante un timeout, lo correcto es
> consultar `GET /api/v1/order-status?external_order_id=…` antes de reintentar.
>
> **Cuidado con `game_id: -3` (Free Fire Global): entrega un PIN, no una recarga directa.**
> El código llega en `reference_no` y hay que canjearlo a mano. Para recargar la cuenta del
> jugador directamente hay que usar `-1` (Free Fire ID).
>
> Dos detalles de la respuesta que importan:
>
> - Una entrega correcta responde `status: "completada"` (no "exitosa") y `ok: true`.
> - **Una recarga fallida también devuelve `order_id`.** Por eso el éxito se decide por el
>   booleano `ok`, nunca por la presencia de `order_id`. Cuando falla, el proveedor devuelve
>   el saldo automáticamente.
>
> La ruta es configurable con `INEFABLE_RECHARGE_PATH` por si el proveedor la mueve.

**Combos.** Un combo son varias llamadas encadenadas. Para *830 + 83 💎* se envía
`product_id: 3`, se confirma que la respuesta sea exitosa y sólo entonces se envía
`product_id: 2`. Si la segunda falla, la primera ya llegó al jugador: por eso cada llamada
se guarda con su propio estado y **el reintento del panel sólo repite las que quedaron en
error**. Repetir una llamada exitosa sería regalar diamantes.

> ### ⚠️ En Pabilo, `amount` **filtra**: no es un dato informativo
>
> Pabilo sólo devuelve el movimiento si el monto coincide **exacto** con el que se le manda.
> Un céntimo de diferencia y responde «no encontrado», igual que si la referencia no
> existiera. El campo es opcional.
>
> Eso dejaba **inservible la tolerancia**: el pago se rechazaba antes de llegar a comparar
> nada, así que daba lo mismo tenerla en 0,5 % o en 8 %. Un cliente que transfería 3.708,70
> en lugar de 3.708,60 recibía «no encontramos ese pago».
>
> La solución (la misma que usa el bot de WhatsApp): si la consulta **con** monto no
> encuentra nada, se repite **sin** monto, y es la tienda quien decide si la diferencia entra
> en la tolerancia.
>
> **Cuidado con lo que eso abre.** Sin el filtro de monto, Pabilo devuelve el movimiento sea
> cual sea su importe. Por eso, cuando se usa el respaldo, leer el monto real es obligatorio:
> si no se puede leer, se rechaza. Si no, pagar 1 Bs valdría por una orden de 3.000.

### La comprobación del monto

La regla es de **una sola dirección**: lo transferido nunca puede ser menor que el total de
la orden. Ni un céntimo.

| | Qué pasa |
| --- | --- |
| **Paga de menos** | Se rechaza **siempre**, sin margen, indicando cuánto falta. Un porcentaje de holgura sobre montos grandes se convierte en mucho dinero: con un 8 %, una orden de 3.000 Bs se daría por pagada con 2.760. |
| **Paga exacto** | Se acepta. |
| **Paga de más** | Se acepta **sin límite**: la orden está cubierta y rechazar a quien pagó de más sólo genera un reclamo. El excedente se registra y, si supera el umbral configurado, se avisa al equipo para que decida si se lo abona al saldo del cliente. |

Los dos importes se redondean a céntimos antes de compararse. Sin eso, un pago exacto podría
rechazarse por el error de representación de los decimales (`3708.60` guardado como
`3708.5999999999995`).

El monto real que informa el banco se guarda en `payment.reportedAmountBs`, que es lo que
permite cuadrar la caja cuando no coincide con el total.

> `checkout.amountTolerancePercent` **ya no admite pagos de menos**. Lo único que decide hoy
> es a partir de qué excedente llega el aviso al equipo; en el panel aparece como *«Avisar si
> pagan de más (%)»*.

**Referencias duplicadas.** `is_new` de Pabilo protege contra reutilizar una referencia ya
consumida, pero no contra dos peticiones simultáneas con la misma referencia: ambas verían
`is_new: true`. Por eso, antes de llamar a Pabilo se toma un candado en
`paymentRefs/{referencia}`; si la verificación falla, el candado se libera para que el
dueño legítimo de esa referencia pueda usarla.

**Proveedor caído.** Si Pabilo no responde, la orden vuelve a *esperando pago* y el cliente
puede reintentar. Nunca se rechaza un pago por un fallo de red: el dinero pudo haber salido.

**Órdenes sin pagar.** Caducan a los 30 minutos (configurable). Una tarea programada las
marca como expiradas cada 5 minutos, y además se caducan al vuelo cuando el cliente intenta
crear otra orden: así una orden muerta nunca ocupa cupo del tope de órdenes abiertas. Las
órdenes con la referencia rechazada caducan igual —antes se quedaban vivas para siempre—.

**Salir del muro de órdenes abiertas.** Al chocar con el tope, el checkout abre un diálogo
con las órdenes que lo están bloqueando y permite pagarlas o cancelarlas ahí mismo. También
hay botón de cancelar en *Mis órdenes* y en el detalle de cada orden.

**Retomar una orden.** «Completar el pago» abre `/comprar/{producto}?orden={id}`, que
reconstruye la pantalla de pago de **esa** orden: mismo monto, misma tasa, mismos datos del
jugador y el reloj original corriendo. No se crea una orden nueva ni se vuelve a pedir el ID.

> **En cuanto se crea la orden, el checkout sustituye su entrada del historial por esa misma
> URL `?orden=` y borra el `state`.** No es cosmético: `location.state` queda pegado a la
> entrada del historial, así que al volver con el botón atrás del teléfono el checkout se
> montaba de nuevo, veía ahí los datos del jugador y creaba **otra** orden, que se quedaba
> esperando pago hasta caducar. Llegaron a acumularse 6, de 5 clientes distintos. Con la URL
> ya apuntando a la orden creada, volver atrás la retoma —o lleva a su detalle si ya se
> pagó— en lugar de crear nada.

**Saldo a favor.** Los reembolsos y las recompensas por referido van a la cartera del
cliente (`users/{uid}/wallet`), que ahora **se puede gastar**: al comprar, el saldo se
descuenta del total y sólo se transfiere la diferencia. Si lo cubre entero, la orden se
marca pagada sin pasar por Pabilo y se despacha de inmediato.

El débito ocurre **al crear la orden**, dentro de una transacción: sin eso, dos compras
simultáneas leerían el mismo saldo y ambas creerían tenerlo. Si la orden se cancela o
caduca, el saldo vuelve (una sola vez, marcada con `pricing.walletRefunded`).

## Catálogo

Transcrito del documento técnico en `functions/src/seed/catalog.seed.ts`.

**Free Fire** — `game_id: 24`, `game_type: dynamic` («Free fire 20 %» en el proveedor)

| Producto        | package_id | Costo   |
| --------------- | ---------- | ------- |
| 100 + 10 💎     | 169        | $0,719  |
| 310 + 31 💎     | 170        | $2,160  |
| 520 + 52 💎     | 171        | $3,630  |
| 1.060 + 106 💎  | 172        | $6,770  |
| 2.160 + 218 💎  | 173        | $13,450 |
| 5.600 + 560 💎  | 174        | $34,300 |

Combos: 200+20 (`169` ×2), 410+41 (`170`+`169`), 620+62 (`171`+`169`), 830+83 (`171`+`170`).

> **No usa la ruta `-1 / freefire_id`.** Se cambió a `24` porque sale entre un 3 % y un 5 %
> más barato. El precio de ese descuento es que `24` es un juego `dynamic` y **deja de
> validar el ID del jugador** (devuelve `player_name` vacío y acepta cualquier número),
> mientras que `-1` sí rechazaba IDs inexistentes. De ahí que Free Fire lleve ahora
> `validatesPlayerId: false` y la tienda pida confirmar los datos antes de cobrar.
>
> Ojo al cambiar de ruta: **los `package_id` sólo valen dentro de su juego**, y las
> cantidades no siempre coinciden. El paquete de esta ruta entrega **2.160** diamantes donde
> el de `-1` daba 2.180, así que el producto se renombró para no prometer de más.

**Blood Strike** — `game_id: 15`, `game_type: dynamic`
Paquetes `112, 96, 97, 98, 99, 100, 101` con los costos del documento.

**Mobile Legends** — `game_id: 1`, `game_type: dynamic`
Paquetes `1-9` y `49`. **Pide dos campos**: ID de Jugador y Zone ID. Sin el segundo, el
proveedor responde `Please insert Zone ID into input2` y la recarga no sale.

**Honor of Kings** — `game_id: 16`. Paquetes `102-111`.

**Marvel Rivals** — `game_id: 11`. Paquetes `90-95`.

Los `package_id` y costos de estos tres salen del catálogo vivo del proveedor
(`GET /api/v1/products`), no del PDF.

**Productos manuales** (Categoría B): pases y tarjetas de Free Fire y Blood Strike. No se
envían al proveedor; tras verificar el pago se genera el enlace de WhatsApp.

> ### ⚠️ El proveedor NO valida el ID en casi ningún juego
>
> Sólo Free Fire (`game_id: -1`) rechaza un ID inexistente («Error de ID del jugador»). Los
> juegos `dynamic` —Blood Strike, Mobile Legends, Honor of Kings, Marvel Rivals— aceptan
> **cualquier** número, responden `completada` y **cobran igual**. Comprobado enviando el ID
> `1`: HTTP 200 y saldo descontado.
>
> Por eso cada juego tiene la bandera `validatesPlayerId`. Cuando está en `false`, la tienda
> muestra un aviso junto al formulario y **exige confirmar los datos** antes de crear la
> orden. No lo actives en un juego sin haber comprobado que el proveedor rechaza IDs falsos:
> una recarga a un ID equivocado no se recupera.

### Límite de uso de los cupones

`perUserLimit` se aplica **por dos caminos a la vez**: la cuenta y el ID de jugador.

Sólo por cuenta no protege de nada: crear correos nuevos es gratis, así que «un uso por
usuario» se vuelve ilimitado para quien esté dispuesto a registrarse varias veces y recargar
siempre el mismo personaje. Contando también por ID, el cupón se agota para esa cuenta del
juego venga del correo que venga.

El conteo por ID va acotado al juego: un `123456789` de Free Fire y uno de Blood Strike son
personas distintas.

> **Qué órdenes gastan un uso.** Las pagadas y las que todavía se pueden pagar
> (`awaiting_payment`, `verifying`, `payment_rejected`). Las canceladas y las caducadas **no**
> —antes sí, y abandonar un pago quemaba el cupón sin que nadie cobrara nada—. `refunded` sí
> cuenta, para que no se recicle pidiendo la devolución.
>
> Se incluyen las órdenes aún sin pagar a propósito: si sólo contaran las cobradas, alguien
> podría crear varias a la vez con el mismo cupón y pagarlas todas.

### Imágenes del catálogo

Se suben desde el panel (**Productos** y **Juegos**) con el selector de archivo, que las
reescala a 256 px y las convierte a WebP **en el navegador** antes de subirlas: un icono se
ve a 44 px y mandar la foto original de 4 MB sería lento para quien la sube y para todos los
que luego abren la tienda. También se puede pegar una URL, que es lo que permite seguir
usando las rutas locales (`/products/…`, `/coins/…`).

> **El bucket no es el de por defecto.** El nombre reservado `…firebasestorage.app` sólo lo
> puede crear el asistente de la consola de Firebase, así que se aprovisionó
> `refill-e254f-catalogo` y se vinculó con `buckets/{bucket}:addFirebase`. Por eso
> `VITE_FIREBASE_STORAGE_BUCKET` lleva ese nombre y `firebase.json` declara el `bucket` en el
> bloque `storage`. Sin eso, el SDK apuntaría a un bucket que no existe.

Escribir en `catalog/**` exige rol admin (reglas de Storage); leer es público. El CORS del
bucket sólo admite los dominios de la tienda.

> **No uses enlaces de Canva ni de servicios parecidos.** Los que genera al exportar llevan
> firma y `exp=`: caducan en pocos días y devuelven 403. Pasó con los siete iconos de pases y
> tarjetas, que quedaron rotos sin que nadie se enterara porque la tarjeta caía al ícono de
> la moneda. Sube el archivo y quedará en el bucket del proyecto.

### En qué orden se muestran los productos

De **menor a mayor cantidad de moneda** (`amount + bonus`), calculado solo. Los combos entran
donde les toca por su cantidad —100, 200, 310…—, no en un bloque aparte, porque es como los
busca el jugador. Los especiales (pases, tarjetas) van al final, ordenados por precio.

`sortOrder` ya no manda: sólo desempata dos productos que entreguen lo mismo. Antes decidía
el orden y se desordenaba solo, porque cada producto creado desde el panel nacía con 99 y
caía al final: un combo de 200 aparecía después del paquete de 5.000.

> Como el orden sale de `amount` y `bonus`, esos dos campos tienen que reflejar lo que el
> producto entrega **de verdad**. También son los que pinta la tarjeta («+80 extra»), así que
> un valor viejo ahí no es un detalle cosmético: promete al cliente algo que no va a recibir.
> Al cambiar las llamadas de un producto, actualízalos.

> **Sobre los precios de venta:** el documento sólo especifica **costos**. Al sembrar, el
> precio de venta se calcula aplicando el **margen por defecto (25 %)** redondeado a
> múltiplos de 5 centavos. Ajústalos en **Panel → Productos**, uno a uno o en masa con
> *Recalcular precios*.

## Marca

El arte original vive en `assets-src/` (no se sirve al navegador) y de ahí se generan las
versiones optimizadas en `web/public/brand/`:

```bash
npm run brand
```

Fuentes activas:

| Archivo                 | Contenido                                          |
| ----------------------- | -------------------------------------------------- |
| `hero-2.png`            | Banner completo: rojo neón sobre circuito oscuro    |
| `refill-store-icon.png` | Emblema suelto, con transparencia                   |
| `refill-store-logo.png` | Emblema + rótulo «REFILL STORE», con transparencia  |

Salidas:

| Recurso                     | Uso                                                     |
| --------------------------- | ------------------------------------------------------- |
| `hero-*.webp` / `.jpg`      | Fondo del hero de la portada (tres anchos + respaldo)   |
| `emblem-{128,256,512}`      | Cabecera, panel y pantalla de «recarga entregada»       |
| `wordmark-{320,640}`        | Emblema + rótulo: login y pie de página                 |
| `app-icon-*.png`            | Favicon, pantalla de inicio y manifiesto PWA            |
| `app-icon-maskable-512.png` | Icono adaptable de Android (recorta hasta un 20 %)      |
| `logo-light-900.jpg`        | Sobre fondo claro, para facturas o correos              |

Tres decisiones que explican los formatos:

**El emblema y el rótulo salen directos del arte, sin recortes ni trucos.** Llegan con canal
alfa real, así que se pintan tal cual sobre el tema oscuro. (Una versión anterior de la marca
venía sobre fondo blanco opaco y había que recortarla del banner y esconder el fondo con
`mix-blend-mode`; eso ya no hace falta.)

**El emblema va en PNG además de WebP.** Aquí sí se necesita transparencia, y como el arte es
vectorial y plano comprime muy bien: 15 KB a 256 px. El banner, en cambio, es fotográfico y
opaco, así que su respaldo es JPEG.

**El banner pesa 50 KB en lugar de 6,3 MB.** El original es un PNG de 2632 × 1606; se sirve
como WebP en tres anchos. En total los recursos de marca ocupan **0,63 MB**.

El encuadre del hero recorta a propósito la franja inferior del banner, donde el arte lleva
rotulado «REFILL STORE»: sin ese recorte el nombre aparecería dos veces en pantalla, una en
la cabecera y otra detrás del titular.

### Paleta

Los colores salen del propio logotipo, muestreados del archivo:

| Token           | Valor     | Uso                                                      |
| --------------- | --------- | -------------------------------------------------------- |
| `neon-red`      | `#F03030` | Rojo de la marca: rellenos, bordes, degradado principal   |
| `neon-crimson`  | `#FF5A52` | Rojo aclarado para TEXTO sobre oscuro (contraste)         |
| `neon-ember`    | `#B01B1B` | Rojo apagado para sombras                                 |
| `neon-blue`     | `#3018F0` | Azul del logotipo (cruceta y boca): acento secundario     |
| `neon-ice`      | `#5B8CFF` | Azul aclarado, legible y visible en gráficos              |

Dos reglas que conviene respetar al añadir pantallas:

- **El rojo de marca no se usa para estados.** En la escala de estados de una orden el rojo
  significa «pago rechazado»; por eso «enviando recarga» va en índigo y no en rojo, que se
  leería como un fallo. Lo mismo con las medallas de nivel, que llevan color de metal o gema.
- **En gráficos se usa `neon-ice`, no `neon-blue`.** El azul del logotipo es muy oscuro y
  sobre el fondo casi negro del panel una serie pintada con él resulta invisible.

## Panel de administración

Ruta `/admin`, visible para roles `staff` y `admin`.

| Sección           | Qué permite                                                                        |
| ----------------- | ---------------------------------------------------------------------------------- |
| **Resumen**       | Ingresos, utilidad, órdenes, usuarios, gráficos, top de productos y alertas activas |
| **Órdenes**       | Filtrar, buscar por código/ID/referencia, exportar CSV                              |
| Detalle de orden  | Reintentar despacho, completar manualmente, reembolsar, nota interna, historial      |
| **Avisos**        | Bandeja de alertas del equipo, con el resultado de envío por cada canal              |
| **Productos**     | CRUD, editor de llamadas (`package_id`), stock, destacados, recálculo por margen     |
| **Juegos**        | CRUD, `game_id`/`game_type`, **campos que pide el juego**, icono de moneda, colores  |
| **Usuarios**      | Buscar, ficha e historial, rol, bloqueo, saldo con su libro de movimientos, notificar |
| **Cupones**       | Porcentaje o monto fijo, mínimos, topes, límites por usuario, vigencia, por juego    |
| **Soporte**       | Consultas de los clientes: conversación, respuesta y cambio de estado               |
| **Configuración** | Tasa (manual/automática), datos bancarios, WhatsApp, checkout, márgenes, avisos      |
| **Bitácora**      | Registro de cada acción sensible con autor, fecha e IP (sólo `admin`)                |

Interruptores útiles en Configuración:

- **Modo mantenimiento** — bloquea la creación de órdenes a los clientes; el staff sigue
  pudiendo comprar para probar.
- **Despacho automático** — si lo apagas, los pagos se verifican pero las recargas quedan
  esperando acción manual. Sirve si el proveedor está caído.
- **Pago con saldo a favor** — permite gastar el saldo acumulado. Si lo apagas, el saldo se
  sigue acumulando pero no se puede usar.

> **El panel no enlaza a rutas de la tienda.** La lista de soporte apuntaba a `/soporte/:id`,
> que es la pantalla del cliente: al abrir una consulta, el administrador salía del panel y
> aparecía en la tienda. La conversación vive ahora en `/admin/soporte/:id`, dentro del
> `AdminLayout`. Al añadir pantallas al panel, usa siempre las rutas `admin*` de
> `lib/constants.ts`.

### Campos por juego

Cada juego declara qué le pide al comprador (**Panel → Juegos → editar**). El proveedor sólo
acepta dos identificadores, así que las opciones de cada campo son:

| Se envía como | Para qué sirve                                                          |
| ------------- | ----------------------------------------------------------------------- |
| `player_id`   | Identificador principal. **Exactamente un campo** debe llevarlo.         |
| `player_id2`  | Segundo identificador (Zone ID de Mobile Legends). Como mucho uno.       |
| *(ninguno)*   | Sólo para entregas manuales: correo y contraseña de Roblox o CoD Mobile. |

Los campos marcados como **sensibles** (contraseñas) no se guardan como acceso rápido del
cliente y aparecen ocultos en el panel hasta que se pulsa el ojo. Aun así **se almacenan en
claro** en la orden, porque es la única forma de que el equipo pueda completar la entrega:
trata ese dato con el mismo cuidado que una credencial propia.

### Correos al cliente

Tres momentos: pago verificado, recarga entregada (la factura completa) y entrega fallida
—este último es el que evita que quien pagó y no recibió nada se vaya directo a reclamar—.
Se activan por separado en **Configuración → Correos al cliente**.

Salen por el **SMTP de la propia cuenta de Gmail de la tienda**, con una contraseña de
aplicación en `GMAIL_APP_PASSWORD` (exige verificación en dos pasos en esa cuenta).

> **Por qué Gmail y no un servicio de envío.** Sin dominio propio no hay alternativa mejor.
> Resend y similares exigen verificar un dominio; sin él sólo dejan enviar a tu propia
> dirección. Brevo admite un remitente suelto, pero entonces sus servidores escriben «en
> nombre de» una dirección `@gmail.com`, se rompe la alineación DMARC y el correo acaba en
> Spam. Enviando por Gmail, el mensaje se origina de verdad en Google con su firma DKIM.
>
> **Límite: 500 correos al día.** Con el día más movido en 21 órdenes (~42 correos) sobra
> margen. Cuando haya dominio propio conviene pasar a Brevo o Resend y enviar desde
> `no-reply@tudominio.com`: todo el trato con SMTP está aislado en `services/email.ts`, así
> que es cambiar ese archivo y nada más.

Cada correo se marca en `order.emailsSent` **antes** de enviarse: ante dos ejecuciones
simultáneas es preferible perder un correo que mandarle al cliente dos comprobantes de la
misma compra. Si el envío falla, la marca se retira para poder reintentarlo. También se
respeta el interruptor de avisos del perfil del cliente.

El botón *Enviarme una prueba* renderiza una orden **real** —no datos inventados— y la manda
a tu propio correo: lo que suele romperse en una factura son los casos raros, como un combo
con cupón o un pago cubierto con saldo.

### Avisos al equipo

Tres canales, independientes entre sí:

1. **Bandeja del panel** (`/admin/avisos`) — siempre se escribe, aunque el resto falle.
2. **Telegram** — empuje real al móvil. Necesita `TELEGRAM_BOT_TOKEN` y el chat destino.
3. **Webhook** — un `POST` con el aviso en JSON. Es la vía para llevarlo a correo o WhatsApp
   desde Make, Zapier o n8n sin meter credenciales SMTP en este proyecto.

Se avisa de: recarga fallida (el cliente ya pagó), producto manual pagado, tickets nuevos y
respuestas, saldo bajo del proveedor y, si lo activas, pagos rechazados. El botón *Probar
envío* manda un aviso real y dice por qué canales salió.

### Paginación de las listas

Por **cursor**, no por número de página. Firestore cobra por documento leído y `offset(n)` lee
—y cobra— los n que se salta: con 931 registros de bitácora, ir a la «página 10» costaría 500
lecturas para mostrar 50. Con `startAfter` se leen sólo las de la página, más una para saber
si queda alguna siguiente.

Aplicado a **órdenes, usuarios, tickets, bitácora y avisos**, y también al historial de
órdenes del cliente. El cursor es opaco: el navegador lo reenvía tal cual sin interpretarlo.

> **El ID del documento va como último criterio de orden.** Sin ese desempate, dos documentos
> con la misma fecha —normal cuando se crean en el mismo segundo— pueden repetirse o
> desaparecer entre páginas, porque `startAfter` no sabría cuál de los dos fue el último.

El total sólo viaja en la primera página: no cambia al avanzar y contarlo en cada petición
sería gasto de más. Es lo que permite que el pie diga «Mostrando 30 de 79».

> **`orderBy` omite los documentos que no tienen el campo por el que se ordena.** Un usuario
> sin `createdAt` simplemente no aparecía en el listado, aunque el contador sí lo sumaba. Le
> pasaba al administrador creado desde el arranque: `setRole` escribe el documento con sólo
> `role` y `updatedAt`, y `ensureProfile` lo veía ya existente y no completaba el resto. Ahora
> `ensureProfile` rellena lo que falte en cualquier perfil a medio crear.

**El catálogo de productos no se pagina** a propósito: son 63 documentos y una docena por
juego, que la pantalla ordena y filtra en el navegador. Partirlo rompería ese filtrado sin
ahorrar nada apreciable; sólo lleva un tope alto como red de seguridad.

## Seguridad

- Credenciales de proveedores en Secret Manager, nunca en el bundle ni en el repositorio.
- Reglas de Firestore con cierre por defecto; el cliente no escribe órdenes ni precios.
- Verificación del ID token en cada petición privada, con `checkRevoked` para que un
  usuario bloqueado pierda el acceso al instante.
- Rate limiting respaldado por Firestore en creación de órdenes, verificación de pagos,
  tickets y rutas de arranque.
- Candado de idempotencia por referencia bancaria.
- Bitácora de auditoría de toda acción con impacto económico o de permisos.
- Cabeceras de seguridad en Hosting y CORS restringido a los orígenes conocidos.

## API

Todas las rutas cuelgan de `/api`. Las privadas esperan
`Authorization: Bearer <ID token de Firebase>`.

**Público**

```
GET  /api/health
GET  /api/config
GET  /api/catalog
GET  /api/games/:gameId
GET  /api/quote?usd=10
```

**Cliente** (requiere sesión)

```
POST /api/orders                  crear orden
POST /api/orders/preview          previsualizar precio con cupón y nivel
POST /api/orders/:id/verify       verificar el pago
POST /api/orders/:id/cancel
GET  /api/orders                  historial
GET  /api/orders/:id              detalle + historial de eventos
GET  /api/me                      perfil, estadísticas y órdenes recientes
PATCH /api/me
GET|POST|DELETE /api/me/player-ids
GET  /api/me/notifications
POST /api/me/notifications/read-all
POST /api/me/referral
GET|POST /api/me/tickets
```

**Panel** (requiere staff; algunas rutas exigen admin)

```
GET  /api/admin/overview?days=30
GET  /api/admin/top-products
GET  /api/admin/orders            · /search · /:id · /export/csv
POST /api/admin/orders/:id/retry  · /complete · /refund · /note
GET|POST|PATCH|DELETE /api/admin/products · /games · /coupons
POST /api/admin/products/reprice  · /api/admin/catalog/seed
GET  /api/admin/users · /:id
POST /api/admin/users/:id/role · /ban · /wallet · /notify
GET|PATCH /api/admin/config
POST /api/admin/config/rate · /rate/auto · /rate/refresh
GET  /api/admin/logs
```

## Desarrollo local

Hacen falta **dos terminales**:

```bash
npm run dev:api    # API en http://127.0.0.1:5051  (emulador de Functions)
npm run dev        # tienda en http://localhost:5173
```

El proxy de Vite manda `/api/**` al emulador, así que no hay que configurar nada más. Si
levantas sólo `npm run dev`, la tienda carga pero el catálogo aparece vacío: falta la API.

Para que el emulador lea los secretos, copia `functions/.secret.local.example` a
`functions/.secret.local` y rellénalo (ese archivo está en `.gitignore`).

### Sin Java

`npm run dev:api` arranca **sólo el emulador de Functions**, que no necesita Java. El
Admin SDK usa entonces las credenciales del Firebase CLI y lee y escribe en el **Firestore
real** del proyecto. Es cómodo, pero ten presente que lo que hagas ahí afecta a los datos
de producción.

Si prefieres una base de datos local y aislada, instala un JDK
(`brew install --cask temurin`) y usa `npm run dev:api:full`, que levanta también los
emuladores de Firestore y Auth.

### Puertos

Los emuladores usan puertos poco comunes a propósito, para no chocar con otros proyectos:

| Servicio  | Puerto |
| --------- | ------ |
| Functions | 5051   |
| Firestore | 8380   |
| Auth      | 9399   |
| Hosting   | 5080   |
| UI        | 4300   |

Si ves `Cannot GET /refill-e254f/us-central1/api/...` en el navegador, hay otro servidor
ocupando el puerto de Functions: ese mensaje es el 404 por defecto de un Express ajeno.
Compruébalo con `lsof -nP -iTCP:5051 -sTCP:LISTEN`.

Comprobaciones:

```bash
npm run typecheck   # tipos de web y functions
npm run build       # build de producción de ambos
npm run lint
```
