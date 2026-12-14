import { useConfig } from '@/providers/ConfigProvider';
import type { ChatbotProfile } from '@/types/models';

export type ChatbotConfig = ChatbotProfile;

export interface SupportBotConfig extends ChatbotProfile {
  instructions: string;
}

export interface PublicDualBotConfig {
  chatbot: ChatbotConfig;
  supportBot: ChatbotConfig;
}

export interface AdminDualBotConfig {
  chatbot: ChatbotConfig;
  supportBot: SupportBotConfig;
}

function normalizeRexBrand(text: string): string {
  return text
    .replace(/neo\s+ia/gi, 'Rex IA')
    .replace(/\bsoy\s+(?:🎧\s*)?neo\b/gi, 'Soy Rex IA')
    .replace(/^(?:🎧\s*)?neo$/i, 'Rex IA');
}

function sanitizeProfile(profile: ChatbotProfile): ChatbotProfile {
  return {
    ...profile,
    name: normalizeRexBrand(profile.name),
    welcomeMessage: normalizeRexBrand(profile.welcomeMessage),
  };
}

export function useDualBotConfig(): PublicDualBotConfig {
  const { config } = useConfig();

  return {
    chatbot: sanitizeProfile(
      config?.chatbot ?? {
        enabled: true,
        name: 'Rex IA',
        avatarUrl: '',
        welcomeMessage: '¡Hola! 🤖 Soy Rex IA, tu asistente de Refill Store. Te guío paso a paso con tu recarga.',
      }
    ),
    supportBot: sanitizeProfile(
      config?.supportBot ?? {
        enabled: true,
        name: 'Rex IA',
        avatarUrl: '',
        welcomeMessage: '¡Hola! 💬 Soy Rex IA, tu asistente de soporte con inteligencia artificial. ¿En qué te puedo ayudar hoy?',
      }
    ),
  };
}
