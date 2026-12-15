/**
 * Pantalla bloqueante a pantalla completa durante mantenimiento efectivo.
 * Estética minimalista oscura inspirada en Central One, adaptada a la marca Refill Store.
 */
import { MessageCircle } from 'lucide-react';
import { useConfig } from '@/providers/ConfigProvider';
import { useDocumentTitle } from '@/hooks/useMisc';
import { resolveMaintenanceWhatsapp } from '@/lib/maintenance';

const DEFAULT_REASSURANCE_ES =
  'Refill Store se encuentra temporalmente fuera de servicio. Estamos trabajando para restablecer nuestras operaciones lo antes posible. Tus órdenes y saldos registrados permanecen seguros. Agradecemos tu paciencia y comprensión.';

const DEFAULT_REASSURANCE_EN =
  'Refill Store is temporarily unavailable. We are working to restore our operations as soon as possible. Your registered orders and balances remain safe. Thank you for your patience and understanding.';

export function MaintenanceScreen() {
  useDocumentTitle('Estamos en mantenimiento');
  const { config } = useConfig();

  const customMessage = config?.features.maintenanceMessage?.trim() ?? '';
  const showCustomMessage =
    Boolean(customMessage) && customMessage !== DEFAULT_REASSURANCE_ES;

  const whatsapp = resolveMaintenanceWhatsapp(
    customMessage,
    config?.whatsapp?.supportNumber
  );

  return (
    <div
      data-surface="dark"
      className="relative flex min-h-dvh w-full items-center justify-center overflow-hidden bg-[#0b0b0e] px-4 py-10 text-slate-200"
      style={{
        backgroundImage:
          'radial-gradient(circle at 50% 0%, rgba(240, 48, 48, 0.08), transparent 55%), radial-gradient(circle at 50% 100%, rgba(48, 24, 240, 0.05), transparent 50%)',
      }}
    >
      <main className="relative z-10 w-full max-w-xl rounded-2xl border border-white/[0.08] bg-[#111116]/95 px-6 py-10 text-center shadow-[0_24px_80px_-20px_rgba(0,0,0,0.85)] backdrop-blur-sm sm:px-10 sm:py-12">
        {/* Logo oficial de Refill Store */}
        <div className="mx-auto mb-6 flex justify-center">
          <div className="inline-flex items-center justify-center rounded-2xl border border-white/[0.06] bg-[#0b0b0e]/80 px-5 py-3">
            <picture>
              <source
                srcSet="/brand/wordmark-320.webp 320w, /brand/wordmark-640.webp 640w"
                sizes="168px"
                type="image/webp"
              />
              <img
                src="/brand/wordmark-320.png"
                srcSet="/brand/wordmark-320.png 320w, /brand/wordmark-640.png 640w"
                sizes="168px"
                alt="Refill Store"
                className="block h-auto w-[156px] sm:w-[172px]"
                loading="eager"
                decoding="async"
              />
            </picture>
          </div>
        </div>

        {/* Bloque principal en español */}
        <section aria-labelledby="maintenance-heading-es">
          <h1
            id="maintenance-heading-es"
            className="font-display text-2xl font-bold uppercase tracking-[0.06em] text-white sm:text-[1.75rem]"
          >
            ESTAMOS EN MANTENIMIENTO
          </h1>

          <div
            className="mx-auto mb-6 mt-4 h-[3px] w-12 rounded-full bg-neon-red"
            aria-hidden
          />

          {showCustomMessage && (
            <p className="mx-auto mb-4 max-w-md rounded-xl border border-white/[0.07] bg-white/[0.03] px-4 py-2.5 text-sm font-medium leading-relaxed text-slate-100">
              {customMessage}
            </p>
          )}

          <p className="mx-auto max-w-md text-sm leading-relaxed text-slate-300 sm:text-[15px]">
            {DEFAULT_REASSURANCE_ES}
          </p>

          <p className="mt-5 font-display text-sm font-semibold tracking-wide text-white">
            Refill Store
          </p>

          {whatsapp && (
            <div className="mt-5 flex justify-center">
              <a
                href={whatsapp.href}
                target="_blank"
                rel="noopener noreferrer"
                className="inline-flex items-center gap-2 rounded-xl border border-white/10 bg-white/[0.04] px-4 py-2 text-xs font-medium text-slate-200 transition hover:border-emerald-500/40 hover:bg-emerald-500/10 hover:text-white"
              >
                <MessageCircle className="h-3.5 w-3.5 text-emerald-400" aria-hidden />
                <span>Contacto WhatsApp ({whatsapp.display})</span>
              </a>
            </div>
          )}
        </section>

        {/* Divisor sutil */}
        <div className="my-8 h-px w-full bg-white/[0.08]" aria-hidden />

        {/* Bloque secundario en inglés */}
        <section aria-labelledby="maintenance-heading-en">
          <h2
            id="maintenance-heading-en"
            className="font-display text-lg font-bold uppercase tracking-[0.06em] text-slate-100 sm:text-xl"
          >
            WE ARE UNDER MAINTENANCE
          </h2>

          <div
            className="mx-auto mb-5 mt-3.5 h-[2px] w-10 rounded-full bg-neon-red/80"
            aria-hidden
          />

          <p className="mx-auto max-w-md text-xs leading-relaxed text-slate-400 sm:text-sm">
            {DEFAULT_REASSURANCE_EN}
          </p>

          <p className="mt-4 font-display text-xs font-semibold tracking-wide text-slate-300">
            Refill Store
          </p>
        </section>
      </main>
    </div>
  );
}
