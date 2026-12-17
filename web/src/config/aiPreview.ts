/**
 * Configuración centralizada de la sección visual "IA" en modo adelanto.
 *
 * Cómo activar la sección cuando los productos estén listos en el catálogo:
 * 1. Cambiar `AI_SECTION_COMING_SOON` a `false` (o reemplazar la ruta `/ia` en
 *    `App.tsx` para apuntar a `FamilyPage` / catálogo dinámico).
 * 2. Conectar los productos reales en Firestore con la familia correspondiente
 *    sin modificar la estructura de navegación.
 */

export const AI_SECTION_COMING_SOON = true;

export const AI_SECTION_META = {
  label: 'IA',
  title: 'Inteligencia Artificial',
  bannerSrc: '/portada-ia.png',
  navBadge: 'Pronto',
  badge: 'Próximamente',
  subtitle: 'Suscripciones y accesos a las plataformas de IA más buscadas.',
  notice:
    'Esta categoría estará disponible muy pronto en Refill Store. Estamos preparando los planes digitales para que puedas activarlos en minutos.',
} as const;

export type AiPreviewIconKey = 'bot' | 'sparkles' | 'cpu' | 'film' | 'send';

export interface AiPreviewProduct {
  id: string;
  name: string;
  tagline: string;
  icon: AiPreviewIconKey;
  logoSrc?: string;
  backgroundSrc: string;
  accent: string;
}

export const AI_PREVIEW_PRODUCTS: readonly AiPreviewProduct[] = [
  {
    id: 'chatgpt-plus',
    name: 'ChatGPT AI',
    tagline: 'Asistente IA · OpenAI',
    icon: 'bot',
    logoSrc: '/icons-ia/openai.svg',
    backgroundSrc: '/icons-ia/fondo-chatgpt.jpg',
    accent: '#F03030',
  },
  {
    id: 'gemini-pro',
    name: 'Gemini AI',
    tagline: 'IA multimodal · Google',
    icon: 'sparkles',
    logoSrc: '/icons-ia/googlegemini.svg',
    backgroundSrc: '/icons-ia/fondo-gemini.jpg',
    accent: '#E11D48',
  },
  {
    id: 'claude-api',
    name: 'Claude AI',
    tagline: 'Asistente y API · Anthropic',
    icon: 'cpu',
    logoSrc: '/icons-ia/claude.svg',
    backgroundSrc: '/icons-ia/fondo-claude.jpg',
    accent: '#DC2626',
  },
  {
    id: 'google-flow-ultra',
    name: 'Google Flow Ultra',
    tagline: 'Creación audiovisual IA · Google',
    icon: 'film',
    backgroundSrc: '/icons-ia/fondo-flow.jpg',
    accent: '#EF4444',
  },
  {
    id: 'muse',
    name: 'Muse AI',
    tagline: 'Plataforma creativa · IA',
    icon: 'sparkles',
    logoSrc: '/icons-ia/muse.svg',
    backgroundSrc: '/icons-ia/fondo-muse.jpg',
    accent: '#E11D48',
  },
];

/**
 * Configuración independiente de Telegram Premium.
 * Se mantiene fuera de la sección IA para activarla cuando los planes estén listos.
 */
export const TELEGRAM_PREMIUM_COMING_SOON = true;

export const TELEGRAM_PREMIUM_META = {
  label: 'Telegram Premium',
  badge: 'Próximamente',
  tagline: 'Suscripción digital · Telegram',
  notice:
    'Pronto se habilitarán los planes de Telegram Premium en Refill Store. Estamos preparando las opciones para que puedas activarlos en minutos.',
  logoSrc: '/icons-ia/telegram.svg',
  backgroundSrc: '/icons-ia/fondo-telegram.jpg',
} as const;
