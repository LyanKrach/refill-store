/**
 * Configuración de validación de IDs de jugadores.
 * Soporta Central One y categorías conocidas de recarga directa.
 */

export interface PlayerValidationCategoryConfig {
  categoryId:
    | 'free_fire'
    | 'blood_strike'
    | 'pubg_mobile'
    | 'mobile_legends'
    | 'arena_breakout'
    | 'magic_chess_gogo_global'
    | 'magic_chess_gogo_ru';
  name: string;
  requiredFields: Array<'player_id' | 'zone_id'>;
}

export const PLAYER_VALIDATION_CATEGORIES: Record<string, PlayerValidationCategoryConfig> = {
  free_fire: {
    categoryId: 'free_fire',
    name: 'Free Fire',
    requiredFields: ['player_id'],
  },
  blood_strike: {
    categoryId: 'blood_strike',
    name: 'Blood Strike',
    requiredFields: ['player_id'],
  },
  arena_breakout: {
    categoryId: 'arena_breakout',
    name: 'Arena Breakout',
    requiredFields: ['player_id'],
  },
  pubg_mobile: {
    categoryId: 'pubg_mobile',
    name: 'PUBG Mobile',
    requiredFields: ['player_id'],
  },
  mobile_legends: {
    categoryId: 'mobile_legends',
    name: 'Mobile Legends',
    requiredFields: ['player_id', 'zone_id'],
  },
  magic_chess_gogo_global: {
    categoryId: 'magic_chess_gogo_global',
    name: 'Magic Chess Go Go (Global)',
    requiredFields: ['player_id', 'zone_id'],
  },
  magic_chess_gogo_ru: {
    categoryId: 'magic_chess_gogo_ru',
    name: 'Magic Chess Go Go (RU)',
    requiredFields: ['player_id', 'zone_id'],
  },
};

/**
 * Resuelve si un juego soporta validación de Player ID.
 */
export function resolvePlayerValidationCategory(
  game: { id?: string; apiGameId?: string | number; name?: string } | null | undefined
): PlayerValidationCategoryConfig | null {
  if (!game) return null;
  const id = (game.id ?? '').toLowerCase();
  const apiId = String(game.apiGameId ?? '').toLowerCase();
  const name = (game.name ?? '').toLowerCase();

  // Free Fire
  if (
    id === 'free-fire' ||
    id === 'freefire' ||
    id === 'freefire-id' ||
    id.includes('free-fire') ||
    id.includes('freefire') ||
    apiId.startsWith('free_fire') ||
    name.includes('free fire')
  ) {
    return PLAYER_VALIDATION_CATEGORIES.free_fire;
  }

  // Blood Strike
  if (
    id === 'blood-strike' ||
    id === 'bloodstrike' ||
    id.includes('blood-strike') ||
    id.includes('bloodstrike') ||
    name.includes('blood strike')
  ) {
    return PLAYER_VALIDATION_CATEGORIES.blood_strike;
  }

  // Arena Breakout (excluyendo Infinite de PC)
  if (
    !id.includes('infinite') &&
    !name.includes('infinite') &&
    !apiId.includes('infinite') &&
    (id === 'arena-breakout' ||
      id === 'arenabreakout' ||
      id.includes('arena-breakout') ||
      id.includes('arenabreakout') ||
      name.includes('arena breakout'))
  ) {
    return PLAYER_VALIDATION_CATEGORIES.arena_breakout;
  }

  // PUBG Mobile
  if (
    id.includes('pubg-mobile') ||
    id.includes('pubg_mobile') ||
    id === 'pubg' ||
    apiId.startsWith('pubg_mobile') ||
    (name.includes('pubg') && name.includes('mobile'))
  ) {
    return PLAYER_VALIDATION_CATEGORIES.pubg_mobile;
  }

  // Magic Chess Go Go (RU)
  if (
    id.includes('magic-chess-gogo-ru') ||
    id.includes('magic_chess_gogo_ru') ||
    apiId === 'magic_chess_gogo_ru' ||
    (name.includes('magic chess') && name.includes('ru'))
  ) {
    return PLAYER_VALIDATION_CATEGORIES.magic_chess_gogo_ru;
  }

  // Magic Chess Go Go (Global)
  if (
    id.includes('magic-chess-gogo') ||
    id.includes('magic_chess_gogo') ||
    apiId.startsWith('magic_chess_gogo') ||
    name.includes('magic chess')
  ) {
    return PLAYER_VALIDATION_CATEGORIES.magic_chess_gogo_global;
  }

  // Mobile Legends (excluyendo Mobile Legends: Adventure que no soporta validación)
  if (
    !id.includes('adventure') &&
    !apiId.includes('adventure') &&
    !name.includes('adventure') &&
    (id.includes('mobile-legends') ||
      id.includes('mobile_legends') ||
      id === 'mlbb' ||
      apiId.startsWith('mobile_legends') ||
      name.includes('mobile legends'))
  ) {
    return PLAYER_VALIDATION_CATEGORIES.mobile_legends;
  }

  return null;
}
