/**
 * Integración con Pabilo — verificación de pagos entrantes (BDV y Binance Pay).
 *
 * Endpoint (según especificaciones):
 *   POST {base}/userbankpayment/{PABILO_USER_BANK_ID}/betaserio
 *   Headers: Content-Type: application/json, appKey: PABILO_API_KEY
 *   Body:    { bank_reference: "12345678", amount: 150.50 }   // `amount` opcional
 *
 * Regla del negocio: `data.is_new === true` ⇒ el pago existe y NO se había
 * usado antes. Si `is_new === false`, la referencia ya fue consumida por otra
 * orden y se rechaza.
 *
 * IMPORTANTE: `is_new` es la primera línea de defensa contra referencias
 * reutilizadas, pero no la única. El servicio de órdenes toma además un candado
 * local en `paymentRefs/{referencia}` para que dos peticiones simultáneas con la
 * misma referencia no puedan pasar las dos.
 *
 * ---------------------------------------------------------------------------
 * `amount` FILTRA la búsqueda; no es un dato informativo
 * ---------------------------------------------------------------------------
 * Pabilo sólo devuelve el movimiento si el monto coincide EXACTO con el que se
 * le manda. Un céntimo de diferencia y responde «no encontrado», exactamente
 * igual que si la referencia no existiera.
 *
 * Eso dejaba inservible la tolerancia de la tienda: se rechazaba el pago antes
 * de llegar a comparar nada, así que daba lo mismo tenerla en 0,5 % o en 8 %.
 * Un cliente que transfería 3.708,70 en vez de 3.708,60 recibía «no encontramos
 * ese pago».
 *
 * La solución es la misma que usa el bot de WhatsApp: si la consulta con monto
 * no encuentra nada, se repite SIN monto para que el banco devuelva el
 * movimiento real, y es la tienda —no Pabilo— quien decide si la diferencia
 * entra en la tolerancia.
 *
 * Ojo con la trampa que eso abre: sin el filtro de monto, Pabilo devuelve el
 * movimiento sea cual sea su importe. Por eso, cuando se usa el respaldo, leer
 * el monto real es OBLIGATORIO: si no se puede leer, se rechaza. Si no, pagar
 * 1 Bs valdría por una orden de 3.000.
 */
import {
  PABILO_API_KEY,
  PABILO_BINANCE_USER_BANK_ID,
  PABILO_USER_BANK_ID,
  pabiloBaseUrl,
} from '../config/env';
import { fetchJson } from '../lib/fetchJson';
import { log } from '../lib/logger';
import { providerError } from '../lib/errors';

export interface PabiloVerifyInput {
  /** Referencia del pago móvil, sólo dígitos. */
  bankReference: string;
  /** Monto exacto esperado, en la moneda de la cuenta (VES o USDT). Si se omite o es null, consulta sin filtro de monto. */
  amount?: number | null;
  account?: 'bdv' | 'binance';
}

export interface PabiloVerifyResult {
  /** `true` si el pago existe y no había sido usado. */
  isNew: boolean;
  /** `true` si el proveedor reconoce la referencia (aunque ya esté usada). */
  found: boolean;
  /** Monto que la cuenta reporta para esa referencia, en la moneda de la cuenta. */
  reportedAmount: number | null;
  /**
   * `true` cuando fue el propio Pabilo quien comprobó el monto (la consulta con
   * `amount` encontró el movimiento). Con esto en `true` la tienda no necesita
   * volver a compararlo; con `false` tiene que hacerlo ella, y el monto real es
   * obligatorio.
   */
  amountVerifiedByProvider: boolean;
  /** Fecha del pago informada por el proveedor, si viene. */
  reportedDate: string | null;
  /** Mensaje legible para mostrar al cliente. */
  message: string;
  /** Respuesta cruda (saneada) para auditoría. */
  raw: Record<string, unknown> | null;
  httpStatus: number;
}

interface PabiloMovement {
  is_new?: boolean;
  amount?: number | string;
  date?: string;
  reference?: string;
  /** El movimiento suele venir anidado aquí. */
  user_bank_payment?: Record<string, unknown>;
  userBankPayment?: Record<string, unknown>;
  [key: string]: unknown;
}

interface PabiloRawResponse {
  data?: PabiloMovement;
  message?: string;
  error?: string;
  [key: string]: unknown;
}

function toNumber(value: unknown): number | null {
  if (typeof value === 'number' && Number.isFinite(value)) return value;
  if (typeof value === 'string') {
    const parsed = Number(value.replace(/[^\d.-]/g, ''));
    return Number.isFinite(parsed) ? parsed : null;
  }
  return null;
}

/**
 * `true` si Pabilo dice que la cuenta bancaria configurada no existe.
 *
 * Lo devuelve como 500 con `user_bank not found`, indistinguible a simple vista
 * de una caída suya. Se mira el cuerpo porque el código HTTP miente sobre de
 * quién es la culpa.
 */
function isUnknownBankAccount(response: { status: number; raw: string }): boolean {
  return response.status >= 400 && /user_?bank not found/i.test(response.raw);
}

/**
 * Saca el monto del movimiento.
 *
 * Pabilo lo devuelve anidado (`data.user_bank_payment.amount`) y no siempre con
 * la misma envoltura, así que se buscan las variantes conocidas. Devolver `null`
 * aquí es significativo: quien llama decide si eso es aceptable o motivo de
 * rechazo.
 */
function extractAmount(movement: PabiloMovement | undefined): number | null {
  if (!movement) return null;

  const nested = (movement.user_bank_payment ?? movement.userBankPayment) as
    | Record<string, unknown>
    | undefined;

  return toNumber(movement.amount) ?? toNumber(nested?.amount) ?? null;
}

function extractDate(movement: PabiloMovement | undefined): string | null {
  if (!movement) return null;

  const nested = (movement.user_bank_payment ?? movement.userBankPayment) as
    | Record<string, unknown>
    | undefined;
  const value = movement.date ?? nested?.date;

  return typeof value === 'string' ? value : null;
}

/** Una consulta a Pabilo. `amount: null` = sin filtrar por monto. */
async function query(
  bankId: string,
  apiKey: string,
  bankReference: string,
  amount: number | null
) {
  const url = `${pabiloBaseUrl().replace(/\/+$/, '')}/userbankpayment/${bankId}/betaserio`;

  const response = await fetchJson<PabiloRawResponse>(url, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', appKey: apiKey },
    body: {
      bank_reference: bankReference,
      // Omitido a propósito cuando es `null`: mandarlo convierte la consulta en
      // una búsqueda por monto exacto.
      ...(amount === null ? {} : { amount: Number(amount.toFixed(2)) }),
    },
    // Timeout de 45 s: el Banco de Venezuela (BDV) en horas pico puede tardar
    // entre 20 y 35 s en responder a Pabilo. Un timeout de 25 s provocaba abortos
    // prematuros por timeout cuando el pago sí se estaba registrando en Pabilo.
    timeoutMs: 45_000,
    // Betaserio registra el pago en Pabilo. Si la respuesta se pierde después
    // del registro, repetir el POST devuelve is_new=false y parece que otra
    // compra consumió la referencia. Un fallo incierto se concilia, no se
    // reintenta automáticamente.
    retries: 0,
  });

  log.info('Respuesta de Pabilo', {
    status: response.status,
    reference: `***${bankReference.slice(-4)}`,
    filtradoPorMonto: amount !== null,
    body: response.data ?? response.raw.slice(0, 400),
  });

  return response;
}

/** `true` si la respuesta significa «no hay movimiento con esa referencia». */
function isNotFound(response: { status: number; data: PabiloRawResponse | null }): boolean {
  return !response.data?.data || [400, 404, 422].includes(response.status);
}

/**
 * Consulta a Pabilo si la referencia corresponde a un pago válido y sin usar.
 *
 * No lanza excepción cuando el pago simplemente no es válido: eso es una
 * respuesta de negocio (`isNew: false`). Sólo lanza si el proveedor está caído
 * o responde algo que no se puede interpretar.
 */
export async function verifyPayment(input: PabiloVerifyInput): Promise<PabiloVerifyResult> {
  const bankId = input.account === 'binance'
    ? PABILO_BINANCE_USER_BANK_ID.value()
    : PABILO_USER_BANK_ID.value();
  const apiKey = PABILO_API_KEY.value();

  if (!bankId || !apiKey) {
    throw providerError(
      'La verificación de pagos no está configurada. Contacta al soporte.'
    );
  }

  const hasExpectedAmount =
    typeof input.amount === 'number' && Number.isFinite(input.amount) && input.amount > 0;

  // 1) Si no se indicó monto esperado (ej. Verificador Admin), se hace una sola consulta sin filtro de monto.
  // 2) Con monto esperado: primero se consulta filtrando exacto y, si no aparece, se repite SIN monto.
  let response = await query(
    bankId,
    apiKey,
    input.bankReference,
    hasExpectedAmount ? input.amount! : null
  );
  let amountVerifiedByProvider = hasExpectedAmount;

  if (
    hasExpectedAmount &&
    response.status !== 0 &&
    !isUnknownBankAccount(response) &&
    isNotFound(response)
  ) {
    const withoutAmount = await query(bankId, apiKey, input.bankReference, null);

    if (!isNotFound(withoutAmount)) {
      response = withoutAmount;
      amountVerifiedByProvider = false;
    }
  }

  // Error de red o proveedor caído: hay que reintentar más tarde, no rechazar
  // el pago (el cliente podría haber pagado de verdad).
  if (response.status === 0) {
    throw providerError(
      'No pudimos comunicarnos con el verificador de pagos. Intenta de nuevo en un minuto.',
      { transport: response.raw }
    );
  }

  // Cuenta bancaria inexistente en Pabilo: parece una caída (responde 500) pero
  // es un error de CONFIGURACIÓN, y no se arregla esperando. Pasó de verdad: al
  // recrearse la cuenta cambió su identificador y `PABILO_USER_BANK_ID` quedó
  // apuntando a una que ya no existía, así que todos los pagos se rechazaban con
  // un «intenta más tarde» que nunca iba a dejar de aparecer.
  if (isUnknownBankAccount(response)) {
    log.error('Pabilo no reconoce la cuenta bancaria configurada', {
      bankId: `***${bankId.slice(-6)}`,
      body: response.raw.slice(0, 200),
    });

    throw providerError(
      'La verificación de pagos está mal configurada (Pabilo no reconoce la cuenta). ' +
        'Avísale al soporte: no se arregla reintentando.',
      { httpStatus: response.status, reason: 'unknown_user_bank' }
    );
  }

  if (response.status >= 500) {
    throw providerError(
      'El verificador de pagos no está disponible en este momento. Intenta en unos minutos.',
      { httpStatus: response.status }
    );
  }

  const data = response.data?.data;
  const providerMessage =
    (typeof response.data?.message === 'string' && response.data.message) ||
    (typeof response.data?.error === 'string' && response.data.error) ||
    null;

  // Ni con monto ni sin él: esa referencia no existe en la cuenta.
  if (isNotFound(response)) {
    return {
      isNew: false,
      found: false,
      reportedAmount: null,
      amountVerifiedByProvider: false,
      reportedDate: null,
      message:
        providerMessage ??
        'No encontramos ningún pago con esa referencia. Revisa que la hayas copiado completa.',
      raw: (response.data as Record<string, unknown>) ?? null,
      httpStatus: response.status,
    };
  }

  if (typeof data?.is_new !== 'boolean') {
    throw providerError('Pabilo devolvió un pago sin estado de verificación. Intenta más tarde.');
  }
  const isNew = data.is_new;

  return {
    isNew,
    found: true,
    reportedAmount: extractAmount(data),
    amountVerifiedByProvider,
    reportedDate: extractDate(data),
    message: isNew
      ? 'Pago verificado correctamente.'
      : 'Esa referencia ya fue utilizada en otra compra.',
    raw: (response.data as Record<string, unknown>) ?? null,
    httpStatus: response.status,
  };
}

/** Comprobación de configuración usada por el panel de administración. */
export function isPabiloConfigured(): boolean {
  return Boolean(PABILO_API_KEY.value() && PABILO_USER_BANK_ID.value());
}

export interface PabiloHealth {
  configured: boolean;
  /** `true` si Pabilo respondió y reconoce la cuenta bancaria. */
  accountOk: boolean;
  message: string | null;
}

/**
 * Comprueba que Pabilo reconoce la cuenta configurada.
 *
 * Consulta una referencia inexistente: es una lectura, no mueve dinero. «No
 * encontré ese pago» significa que la cuenta está bien; «user_bank not found»
 * significa que el `PABILO_USER_BANK_ID` apunta a una cuenta que ya no existe.
 *
 * Tener esto en el panel es la diferencia entre enterarse ahora o enterarse
 * cuando un cliente reclame que pagó y la web le dijo que reintentara.
 */
export async function checkAccount(): Promise<PabiloHealth> {
  const bankId = PABILO_USER_BANK_ID.value();
  const apiKey = PABILO_API_KEY.value();

  if (!bankId || !apiKey) {
    return { configured: false, accountOk: false, message: 'Faltan las credenciales.' };
  }

  const response = await fetchJson(
    `${pabiloBaseUrl().replace(/\/+$/, '')}/userbankpayment/${bankId}/betaserio`,
    {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', appKey: apiKey },
      // Referencia imposible: sólo interesa saber si la CUENTA existe.
      body: { bank_reference: '000000000000', amount: 1 },
      timeoutMs: 15_000,
      retries: 1,
    }
  );

  if (isUnknownBankAccount(response)) {
    return {
      configured: true,
      accountOk: false,
      message:
        'Pabilo no reconoce la cuenta bancaria. Revisa PABILO_USER_BANK_ID: los pagos no se pueden verificar.',
    };
  }

  if (response.status === 0 || response.status >= 500) {
    return { configured: true, accountOk: false, message: 'Pabilo no responde.' };
  }

  if (response.status === 401 || response.status === 403) {
    return { configured: true, accountOk: false, message: 'La appKey de Pabilo fue rechazada.' };
  }

  return { configured: true, accountOk: true, message: null };
}

// ---------------------------------------------------------------------------
// Tasa de cambio
// ---------------------------------------------------------------------------

/**
 * Tasa oficial del BCV, servida por Pabilo.
 *
 * `GET {base}/exchange/rate` con `Authorization: Bearer`. Ojo: la verificación
 * de pagos usa la cabecera `appKey` y ésta usa `Bearer`; son endpoints del
 * mismo proveedor con autenticación distinta, así que no se comparte el helper.
 *
 * Respuesta verificada contra producción:
 *   { message, price: 775.3356,
 *     rates: { USD: 775.3356, EUR: 897.82311808, USDT: 912.2541 } }
 *
 * `price` coincide con `rates.USD` y es lo que publica el BCV en bolívares por
 * dólar. `USDT` es el promedio de Binance P2P: NO es la tasa oficial y no debe
 * usarse para cotizar.
 */
export interface PabiloExchangeRate {
  /** Bolívares por dólar, tasa oficial del BCV. */
  usd: number;
  /** Bolívares por euro. */
  eur: number | null;
  /** Promedio de Binance P2P, sólo informativo. */
  usdt: number | null;
}

export async function getExchangeRate(): Promise<PabiloExchangeRate | null> {
  const apiKey = PABILO_API_KEY.value();
  if (!apiKey) return null;

  const response = await fetchJson<{
    price?: number;
    rates?: { USD?: number; EUR?: number; USDT?: number };
  }>(`${pabiloBaseUrl().replace(/\/+$/, '')}/exchange/rate`, {
    method: 'GET',
    headers: { Authorization: `Bearer ${apiKey}` },
    timeoutMs: 12_000,
    retries: 1,
  });

  if (!response.ok) {
    log.warn('Pabilo no devolvió la tasa de cambio', { status: response.status });
    return null;
  }

  const usd = response.data?.rates?.USD ?? response.data?.price;
  if (typeof usd !== 'number' || !(usd > 0)) {
    log.warn('La tasa de Pabilo llegó vacía o con un valor imposible', { usd });
    return null;
  }

  return {
    usd,
    eur: typeof response.data?.rates?.EUR === 'number' ? response.data.rates.EUR : null,
    usdt: typeof response.data?.rates?.USDT === 'number' ? response.data.rates.USDT : null,
  };
}
