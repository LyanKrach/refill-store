/**
 * Utilidades puras para normalizar y comparar IDs de jugador / servidor.
 * Sin dependencias de React ni del navegador para poder probarse con `node --test`.
 */

export interface PlayerFieldLike {
  key: string;
  type?: string;
  pattern?: string;
  providerField?: string | null;
  options?: Array<{ value: string; label: string }>;
}

const NUMERIC_GAME_HINTS = [
  'free-fire',
  'free_fire',
  'freefire',
  'blood-strike',
  'blood_strike',
  'bloodstrike',
  'pubg',
  'mobile-legends',
  'mobile_legends',
  'mlbb',
  'arena-breakout',
  'arena_breakout',
  'arenabreakout',
  'magic-chess',
  'magic_chess',
  'codm',
  'call-of-duty-mobile',
  'call_of_duty_mobile',
];

const PURE_DIGIT_PATTERN_RE = /^\^?(?:\\d|\[0-9\])(?:\{\d+(?:,\d*)?\}|\+|\*)\$?$/;

/** Determina si un juego usa IDs numéricos sin espacios válidos. */
export function isNumericPlayerIdGame(
  game: { id?: string; apiGameId?: string | number; name?: string } | null | undefined
): boolean {
  if (!game) return false;
  const hay = `${game.id ?? ''} ${String(game.apiGameId ?? '')} ${game.name ?? ''}`.toLowerCase();
  if (hay.includes('roblox') || hay.includes('adventure') || hay.includes('infinite')) {
    return false;
  }
  return NUMERIC_GAME_HINTS.some((hint) => hay.includes(hint));
}

/** Determina si un campo concreto acepta ID/zona numérica sin espacios. */
export function isNumericPlayerIdField(
  field: PlayerFieldLike | null | undefined,
  options?: { isRobloxUser?: boolean; isNumericGame?: boolean }
): boolean {
  if (!field || options?.isRobloxUser) return false;
  if (field.type === 'email' || field.type === 'password') return false;
  if (Array.isArray(field.options) && field.options.length > 0) return false;
  if (field.type === 'number') return true;
  if (field.pattern && PURE_DIGIT_PATTERN_RE.test(field.pattern.trim())) return true;
  if (options?.isNumericGame) {
    const key = (field.key || '').toLowerCase();
    return (
      field.providerField === 'player_id' ||
      field.providerField === 'player_id2' ||
      key.includes('player') ||
      key.includes('user_id') ||
      key.includes('uid') ||
      key.includes('zone') ||
      key.includes('server')
    );
  }
  return false;
}

/**
 * Normaliza un valor de `playerId` o `serverId`/`zoneId`.
 * - Siempre recorta espacios iniciales y finales (`trim()`).
 * - Si `numericOnly` es `true`, elimina además cualquier espacio accidental
 *   en medio (ej. `"12390 722218 "` → `"12390722218"`), sin eliminar letras
 *   para que el validador visual siga advirtiendo si el usuario pegó texto inválido.
 * - Preserva intactos nombres de usuario (ej. Roblox) salvo espacios al inicio/final.
 */
export function normalizePlayerIdInput(
  value: string | null | undefined,
  options?: { numericOnly?: boolean; preserveInnerSpaces?: boolean }
): string {
  const raw = typeof value === 'string' ? value : '';
  const trimmed = raw.trim();
  if (options?.numericOnly) {
    return trimmed.replace(/\s+/g, '');
  }
  if (options?.preserveInnerSpaces) return trimmed;
  return trimmed;
}

/** Normaliza `serverId` / `zoneId` recortando espacios accidentales. */
export function normalizeServerIdInput(
  value: string | null | undefined,
  options?: { numericOnly?: boolean }
): string {
  return normalizePlayerIdInput(value, options);
}

/** Normaliza todos los campos de jugador antes de verificar, guardar o comparar. */
export function normalizePlayerFieldValues(
  values: Record<string, string> | null | undefined,
  fields: PlayerFieldLike[] = [],
  options?: { isRobloxUser?: boolean; isNumericGame?: boolean }
): Record<string, string> {
  const source = values ?? {};
  const fieldByKey = new Map(fields.map((f) => [f.key, f]));
  const out: Record<string, string> = {};
  for (const [key, raw] of Object.entries(source)) {
    const field = fieldByKey.get(key);
    const numericOnly = isNumericPlayerIdField(field, options);
    const isIdOrServer =
      field?.providerField === 'player_id' ||
      field?.providerField === 'player_id2' ||
      !field ||
      field.type !== 'password';
    if (isIdOrServer) {
      out[key] = normalizePlayerIdInput(raw, { numericOnly });
    } else {
      out[key] = typeof raw === 'string' ? raw : '';
    }
  }
  return out;
}

/** Compara si dos mapas de campos de jugador representan la misma cuenta tras normalizar. */
export function playerFieldValuesMatch(
  fields: PlayerFieldLike[],
  currentValues: Record<string, string> | null | undefined,
  verifiedValues: Record<string, string> | null | undefined,
  options?: { isRobloxUser?: boolean; isNumericGame?: boolean }
): boolean {
  if (!verifiedValues) return false;
  return fields.every((field) => {
    const numericOnly = isNumericPlayerIdField(field, options);
    const a = normalizePlayerIdInput(currentValues?.[field.key], { numericOnly });
    const b = normalizePlayerIdInput(verifiedValues[field.key], { numericOnly });
    return a === b;
  });
}

/** Clave normalizada para deduplicar verificaciones en caché/debounce. */
export function buildPlayerValidationKey(
  fields: PlayerFieldLike[],
  values: Record<string, string> | null | undefined,
  options?: { isRobloxUser?: boolean; isNumericGame?: boolean }
): string {
  return fields
    .map((field) => {
      const numericOnly = isNumericPlayerIdField(field, options);
      return `${field.key}:${normalizePlayerIdInput(values?.[field.key], { numericOnly })}`;
    })
    .join('|');
}
