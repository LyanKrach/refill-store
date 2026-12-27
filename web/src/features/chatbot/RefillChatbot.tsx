import { useEffect } from 'react';
import { useLocation } from 'react-router-dom';
import { ChatFloatingButton } from './ChatFloatingButton';
import { ChatWindow } from './ChatWindow';
import { useRefillChatBot } from './useRefillChatBot';
import { useSupportChatBot } from './useSupportChatBot';
import { useDualBotConfig } from './useChatbotConfig';
import { closeChatbot, openChatbot, useChatbotOpen, useChatbotPreferredTab } from './chatbotState';
import { useRechargeTour } from '@/features/tour/useRechargeTour';

export function RefillChatbot() {
  const open = useChatbotOpen();
  const preferredTab = useChatbotPreferredTab();
  const refillBot = useRefillChatBot();
  const supportBot = useSupportChatBot();
  const { pathname } = useLocation();
  const dualConfig = useDualBotConfig();
  const { active: isTutorialActive } = useRechargeTour();

  const isRefillEnabled = dualConfig.chatbot.enabled;
  const isSupportEnabled = dualConfig.supportBot.enabled;

  useEffect(() => {
    if (!open || isTutorialActive || pathname.startsWith('/comprar')) return;
    if (isRefillEnabled) refillBot.start();
    if (isSupportEnabled) supportBot.start();
  }, [open, isTutorialActive, pathname, isRefillEnabled, isSupportEnabled, refillBot, supportBot]);

  const isCartRoute =
    pathname.startsWith('/carrito') || pathname.startsWith('/checkout/carrito');

  if (isTutorialActive || pathname.startsWith('/comprar') || (!isRefillEnabled && !isSupportEnabled)) return null;

  return open ? (
    <ChatWindow
      refillBot={refillBot}
      supportBot={supportBot}
      initialTab={preferredTab}
      onClose={closeChatbot}
    />
  ) : (
    <div className={isCartRoute ? 'hidden lg:block' : undefined}>
      <ChatFloatingButton onClick={() => openChatbot()} hideGreeting={isCartRoute} />
    </div>
  );
}
