import { StrictMode } from 'react';
import { createRoot } from 'react-dom/client';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { Toaster } from 'react-hot-toast';
import { App } from './App';
import { ThemeProvider } from '@/context/ThemeContext';
import { AuthProvider } from '@/providers/AuthProvider';
import { CartProvider } from '@/providers/CartProvider';
import { ConfigProvider } from '@/providers/ConfigProvider';
import { ApiError } from '@/lib/api';
import './styles/index.css';

window.addEventListener('vite:preloadError', () => {
  window.location.reload();
});

// Recarga completa cuando la pestaña estuvo oculta 10 minutos o más. Así se
// refrescan la tasa BCV, el catálogo y la sesión al volver a primer plano.
const BACKGROUND_RELOAD_MS = 10 * 60 * 1000;
let backgroundTimestamp: number | null = null;

function reloadIfBackgroundExpired() {
  if (document.visibilityState !== 'visible') return;
  const timestamp = backgroundTimestamp;
  backgroundTimestamp = null;
  if (timestamp !== null && Date.now() - timestamp >= BACKGROUND_RELOAD_MS) {
    window.location.reload();
  }
}

document.addEventListener('visibilitychange', () => {
  if (document.visibilityState === 'hidden') {
    backgroundTimestamp = Date.now();
  } else {
    reloadIfBackgroundExpired();
  }
});

window.addEventListener('focus', reloadIfBackgroundExpired);

const queryClient = new QueryClient({
  defaultOptions: {
    queries: {
      staleTime: 30_000,
      gcTime: 5 * 60_000,
      refetchOnWindowFocus: false,
      retry(failureCount, error) {
        // Reintentar un 401/403/404 no arregla nada y retrasa el mensaje al
        // usuario; sólo se reintentan fallos de red o del servidor.
        if (error instanceof ApiError) {
          if (['unauthenticated', 'forbidden', 'not_found', 'invalid_argument'].includes(error.code)) {
            return false;
          }
        }
        return failureCount < 2;
      },
    },
    mutations: {
      retry: false,
    },
  },
});

createRoot(document.getElementById('root')!).render(
  <StrictMode>
    <ThemeProvider>
      <QueryClientProvider client={queryClient}>
        <AuthProvider>
          <ConfigProvider>
            <CartProvider>
              <App />
              <Toaster
              position="top-center"
              containerStyle={{ top: 70 }}
              toastOptions={{
                duration: 4000,
                style: {
                  background: 'var(--bg-surface)',
                  color: 'var(--text-primary)',
                  border: '1px solid var(--border-subtle)',
                  boxShadow: 'var(--shadow-card)',
                  borderRadius: '14px',
                  fontSize: '14px',
                  maxWidth: '92vw',
                },
                success: { iconTheme: { primary: '#22C55E', secondary: '#FFFFFF' } },
                error: { iconTheme: { primary: '#EF4444', secondary: '#FFFFFF' }, duration: 6000 },
              }}
            />
            </CartProvider>
          </ConfigProvider>
        </AuthProvider>
      </QueryClientProvider>
    </ThemeProvider>
  </StrictMode>
);

