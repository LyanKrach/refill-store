import { useState, useRef, useCallback, useEffect } from 'react';
import { useConfig } from '@/providers/ConfigProvider';
import { useDualBotConfig } from './useChatbotConfig';
import { openWhatsapp } from '@/lib/utils';
import { buildTelegramSupportUrl, getActiveSupportChannels } from '@/lib/support';
import { formatBs, formatStockIndicator, formatUsd } from '@/lib/format';
import { ChatMessage, ChatOption, SupportSuggestedItem } from './types';
import { api } from '@/lib/api';

const QUICK_PROMPTS: Record<string, string> = {
  'quick:muse': '¿Qué es Muse IA, cuánto cuesta en USD y Bs y cómo funciona?',
  'quick:streaming': '¿Qué servicios de Streaming tienen disponibles, precios en USD y Bs y stock?',
  'quick:payment': '¿Cuáles son los métodos de pago y la tasa BCV vigente?',
};

const INITIAL_SUPPORT_ACTIONS: ChatOption[] = [
  { id: 'quick:muse', label: '✨ ¿Qué es Muse IA?' },
  { id: 'quick:streaming', label: '📺 Planes de Streaming' },
  { id: 'quick:payment', label: '💳 Métodos de pago' },
  { id: 'start_recharge', label: '🛒 Comprar / Recargar' },
];

function suggestedItemsToOptions(items: SupportSuggestedItem[]): ChatOption[] {
  return items
    .filter((item) => typeof item.route === 'string' && item.route.startsWith('/'))
    .map((item) => {
      const stockInfo = !item.inStock
        ? { label: 'AGOTADO', tone: 'sold_out' as const }
        : formatStockIndicator(item.stock ?? null);
      const priceHint =
        item.inStock && typeof item.priceUsd === 'number' && typeof item.priceBs === 'number'
          ? `${formatUsd(item.priceUsd)} · ${formatBs(item.priceBs)}`
          : item.subtitle;
      return {
        id: `open_route:${item.route}`,
        label: item.label,
        hint: !item.inStock ? 'Sin stock ahora' : priceHint,
        badge: item.badge ?? undefined,
        stockLabel: stockInfo?.label,
        stockTone: stockInfo?.tone,
        disabled: !item.inStock,
        imageUrl: item.imageUrl ?? undefined,
        family: item.family,
        route: item.route,
      };
    });
}

export function useSupportChatBot() {
  const [messages, setMessages] = useState<ChatMessage[]>([]);
  const [isTyping, setIsTyping] = useState(false);
  const nextId = useRef(1);
  const timers = useRef<NodeJS.Timeout[]>([]);
  const started = useRef(false);
  const requestGeneration = useRef(0);
  const conversation = useRef<Array<{ role: 'user' | 'assistant'; content: string }>>([]);

  const { config } = useConfig();
  const dualConfig = useDualBotConfig();

  const clearTimers = useCallback(() => {
    timers.current.forEach(clearTimeout);
    timers.current = [];
  }, []);

  const push = useCallback((msg: Omit<ChatMessage, 'id' | 'timestamp'>) => {
    setMessages((prev) => [
      ...prev,
      {
        ...msg,
        id: nextId.current++,
        timestamp: new Date(),
      },
    ]);
  }, []);

  const botSay = useCallback(
    (queue: { text: string; actions?: ChatOption[] }[], onDone?: () => void) => {
      setIsTyping(true);
      let cumulativeDelay = 0;

      queue.forEach((item, index) => {
        cumulativeDelay += index === 0 ? 800 : Math.min(2500, Math.max(1000, item.text.length * 30));
        const timer = setTimeout(() => {
          push({ from: 'bot', text: item.text, actions: item.actions });
          if (index === queue.length - 1) {
            setIsTyping(false);
            onDone?.();
          }
        }, cumulativeDelay);
        timers.current.push(timer);
      });
      
      if (queue.length === 0) {
        setIsTyping(false);
        onDone?.();
      }
    },
    [push]
  );

  const start = useCallback(() => {
    if (started.current) return;
    started.current = true;
    
    botSay([
      {
        text: dualConfig.supportBot.welcomeMessage,
        actions: INITIAL_SUPPORT_ACTIONS,
      },
    ]);
  }, [botSay, dualConfig.supportBot.welcomeMessage]);

  const selectOption = (actionId: string) => {
    if (actionId in QUICK_PROMPTS) {
      sendText(QUICK_PROMPTS[actionId]);
      return;
    }
    if (actionId === 'wa') {
      push({ from: 'user', text: 'Contactar por WhatsApp' });
      if (config?.supportUrl) {
        openWhatsapp(config.supportUrl);
      }
      return;
    }
    if (actionId === 'tg') {
      push({ from: 'user', text: 'Contactar por Telegram' });
      window.open(buildTelegramSupportUrl(config), '_blank', 'noopener,noreferrer');
      return;
    }
  };

  const sendText = (raw: string) => {
    const text = raw.trim();
    if (!text || isTyping) return;

    const history: Array<{ role: 'user' | 'assistant'; content: string }> = [
      ...conversation.current,
      { role: 'user' as const, content: text },
    ].slice(-12);
    while (history[0]?.role === 'assistant') history.shift();
    const generation = requestGeneration.current;

    push({ from: 'user', text });
    setIsTyping(true);

    void api
      .post<{
        reply: string;
        needsSupport: boolean;
        action?: 'start_recharge' | 'view_orders';
        suggestedItems?: SupportSuggestedItem[];
      }>('/chatbot/answer', { messages: history })
      .then((answer) => {
        if (generation !== requestGeneration.current) return;
        const nextConversation: Array<{ role: 'user' | 'assistant'; content: string }> = [
          ...history,
          { role: 'assistant' as const, content: answer.reply },
        ].slice(-12);
        conversation.current = nextConversation;
        while (conversation.current[0]?.role === 'assistant') conversation.current.shift();
        const options = Array.isArray(answer.suggestedItems) && answer.suggestedItems.length > 0
          ? suggestedItemsToOptions(answer.suggestedItems)
          : undefined;
        push({
          from: 'bot',
          text: answer.reply,
          options,
          optionsVariant: options ? 'list' : undefined,
          actions: answer.action === 'start_recharge'
            ? [{ id: 'start_recharge', label: '🛒 Empezar compra / recarga' }]
            : answer.action === 'view_orders'
              ? [{ id: 'view_orders', label: '📋 Ver mis órdenes' }]
              : answer.needsSupport
                ? (() => {
                    const { showWhatsapp, showTelegram } = getActiveSupportChannels(config);
                    const list: ChatOption[] = [];
                    if (showWhatsapp) list.push({ id: 'wa', label: '🟢 Hablar por WhatsApp' });
                    if (showTelegram) list.push({ id: 'tg', label: '🔵 Hablar por Telegram' });
                    return list.length > 0 ? list : undefined;
                  })()
                : undefined,
        });
      })
      .catch(() => {
        if (generation !== requestGeneration.current) return;
        push({
          from: 'bot',
          text: 'Ahora mismo no puedo responder. Puedes escribirnos a soporte y te ayudamos con gusto.',
          actions: (() => {
            const { showWhatsapp, showTelegram } = getActiveSupportChannels(config);
            const list: ChatOption[] = [];
            if (showWhatsapp) list.push({ id: 'wa', label: '🟢 Hablar por WhatsApp' });
            if (showTelegram) list.push({ id: 'tg', label: '🔵 Hablar por Telegram' });
            return list.length > 0 ? list : undefined;
          })(),
        });
      })
      .finally(() => {
        if (generation === requestGeneration.current) setIsTyping(false);
      });
  };

  const reset = () => {
    requestGeneration.current += 1;
    conversation.current = [];
    clearTimers();
    setIsTyping(false);
    setMessages([]);
    nextId.current = 1;
    started.current = false;
    start();
  };

  useEffect(() => clearTimers, [clearTimers]);

  return {
    messages,
    isTyping,
    canType: !isTyping,
    inputPlaceholder: 'Escribe tu pregunta...',
    inputType: 'text' as const,
    inputMode: 'text' as const,
    start,
    reset,
    selectOption,
    sendText,
  };
}
