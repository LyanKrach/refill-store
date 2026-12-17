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
  accent: string;
}

export const AI_PREVIEW_PRODUCTS: readonly AiPreviewProduct[] = [
  {
    id: 'chatgpt-plus',
    name: 'ChatGPT Plus',
    tagline: 'Asistente IA · OpenAI',
    icon: 'bot',
    accent: '#F03030',
  },
  {
    id: 'gemini-pro',
    name: 'Gemini Pro',
    tagline: 'IA multimodal · Google',
    icon: 'sparkles',
    accent: '#E11D48',
  },
  {
    id: 'claude-api',
    name: 'Claude API',
    tagline: 'Créditos y API · Anthropic',
    icon: 'cpu',
    accent: '#DC2626',
  },
  {
    id: 'google-flow-ultra',
    name: 'Google Flow Ultra',
    tagline: 'Creación audiovisual IA · Google',
    icon: 'film',
    accent: '#EF4444',
  },
  {
    id: 'telegram-premium',
    name: 'Telegram Premium',
    tagline: 'Suscripción digital · Telegram',
    icon: 'send',
    accent: '#F03030',
  },
];
