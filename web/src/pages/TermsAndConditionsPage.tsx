import type { ReactNode } from 'react';
import { Link } from 'react-router-dom';
import { FileText, Mail, ShieldCheck } from 'lucide-react';
import { useDocumentTitle } from '@/hooks/useMisc';
import { ROUTES } from '@/lib/constants';

const SUPPORT_EMAIL = 'soporte@recargasrefillstore.com';

function PolicySection({ title, children }: { title: string; children: ReactNode }) {
  return (
    <section className="space-y-2">
      <h2 className="text-base font-bold text-white">{title}</h2>
      <div className="space-y-2 text-sm leading-relaxed text-slate-300">{children}</div>
    </section>
  );
}

export function TermsAndConditionsPage() {
  useDocumentTitle('Términos y condiciones');

  return (
    <main className="mx-auto max-w-3xl space-y-6 px-4 py-8">
      <header className="card space-y-3">
        <div className="flex items-center gap-3">
          <span className="flex h-10 w-10 items-center justify-center rounded-xl bg-neon-red/15 text-neon-crimson">
            <FileText className="h-5 w-5" aria-hidden />
          </span>
          <div>
            <h1 className="text-xl font-extrabold text-white">Términos y condiciones</h1>
            <p className="text-xs text-slate-400">Última actualización: 14 de diciembre de 2026</p>
          </div>
        </div>
        <p className="text-sm leading-relaxed text-slate-300">
          Al crear una cuenta, comprar o utilizar recargasrefillstore.com o la aplicación móvil
          Refill Store aceptas los siguientes términos. Si no estás de acuerdo, no realices compras
          ni utilices el servicio.
        </p>
      </header>

      <div className="card space-y-6">
        <PolicySection title="1. Naturaleza del servicio y entrega digital">
          <p>
            Refill Store es una tienda de productos digitales. Las recargas, diamantes, pases,
            tarjetas, códigos y claves se entregan de forma digital e instantánea una vez confirmado
            el pago y validadas las referencias correspondientes. Los tiempos pueden variar según el
            proveedor o la carga del momento; cuando la entrega es manual, el equipo la procesa lo
            antes posible.
          </p>
          <p>
            <strong className="text-slate-100">
              Una vez despachado o acreditado el pedido no se realiza reembolso
            </strong>{' '}
            ni devolución, salvo error comprobable de nuestra parte o que la entrega no haya podido
            completarse. Los productos digitales no pueden devolverse ni transferirse una vez
            usados.
          </p>
        </PolicySection>

        <PolicySection title="2. Responsabilidad sobre ID de jugador, servidor y región">
          <p>
            El cliente es el único responsable de ingresar correctamente el ID de jugador, servidor,
            zona, usuario u otros datos requeridos por el producto. La entrega se envía exactamente
            a los datos indicados en la orden. Una recarga enviada a un ID erróneo o a una cuenta de
            otra persona no se puede revertir ni reembolsar.
          </p>
          <p>
            Con carácter especial para Free Fire y otros juegos con variantes regionales, el cliente
            debe elegir correctamente la región o variante del producto (por ejemplo, <strong className="text-slate-100">Norte</strong>{' '}
            frente a <strong className="text-slate-100">Sur</strong>). Refill Store publica la
            variante que identifica en cada producto; no es responsable por compras hechas con una
            región incompatible con la cuenta del jugador.
          </p>
        </PolicySection>

        <PolicySection title="3. Validación de pagos y prevención de fraude">
          <p>
            Todos los pagos se validan contra las referencias bancarias o del método elegido antes
            de confirmar y despachar la orden. Una referencia puede consultarse una sola vez: las
            referencias duplicadas, reutilizadas, alteradas o que ya pertenezcan a otra orden serán
            rechazadas.
          </p>
          <p>
            Refill Store puede bloquear una cuenta, cancelar órdenes o solicitar comprobantes
            adicionales cuando detecte comprobantes alterados, referencias duplicadas, intentos de
            fraude, abuso de promociones o uso indebido del servicio. Las órdenes bloqueadas por
            estas causas pueden ser revisadas por el equipo antes de cualquier reembolso o acción
            posterior.
          </p>
        </PolicySection>

        <PolicySection title="4. Precios, tasas de cambio y disponibilidad de stock">
          <p>
            Los precios pueden variar en cualquier momento por cambios del proveedor, del
            catálogo, de las tasas de cambio o de promociones vigentes. El precio aplicable es el
            que se muestra al crear y pagar la orden; las tasas de conversión se calculan al momento
            de la operación.
          </p>
          <p>
            Si un producto se queda temporalmente sin stock después del pago, el equipo te
            contactará para reponerlo, ofrecerte un producto equivalente o gestionar la situación
            del pedido. Nos reservamos el derecho de rechazar o ajustar pedidos cuando el stock
            fallezca o el proveedor no pueda completar la entrega.
          </p>
        </PolicySection>

        <PolicySection title="5. Saldo de la billetera interna (RefillCoins)">
          <p>
            El saldo de RefillCoins de tu cuenta es un beneficio interno de la plataforma. Puede
            usarse exclusivamente para pagar compras, recargas o servicios dentro de Refill Store,
            según las reglas y disponibilidad vigentes. No es dinero en efectivo, no genera intereses
            y no puede retirarse, canjearse por dinero ni transferirse fuera de la plataforma. Las
            promociones, cupones y saldos acreditados por error pueden ser corregidos o revertidos.
          </p>
        </PolicySection>

        <PolicySection title="6. Marcas registradas de terceros">
          <p>
            Refill Store es un servicio independiente y no está afiliado, patrocinado ni respaldado
            por Garena, Roblox, Tencent, Moonton, Krafton, Central One, FazerCards, Inefable ni
            ninguna otra empresa propietaria de los juegos o productos ofrecidos. Los nombres de
            juegos, marcas, logotipos y demás signos distintivos pertenecen a sus respectivos
            titulares y se utilizan únicamente para identificar los productos.
          </p>
        </PolicySection>

        <PolicySection title="7. Cuenta y uso del servicio">
          <p>
            Debes proporcionar información veraz al registrarte y mantener la confidencialidad de
            tus credenciales. No está permitido usar cuentas falsas, automatizaciones abusivas,
            medios de pago ajenos sin autorización ni intentar vulnerar la seguridad de la
            plataforma. Podemos suspender o cerrar cuentas que incumplan estos términos.
          </p>
        </PolicySection>

        <PolicySection title="8. Cambios y contacto">
          <p>
            Podemos actualizar estos términos cuando cambien el servicio, los proveedores o las
            condiciones comerciales. Publicaremos aquí la versión vigente y actualizaremos la fecha
            indicada al principio. Para dudas sobre compras, reembolsos o estos términos, escribe a{' '}
            <a className="text-neon-crimson underline underline-offset-2" href={`mailto:${SUPPORT_EMAIL}`}>
              {SUPPORT_EMAIL}
            </a>
            .
          </p>
        </PolicySection>

        <div className="flex flex-wrap gap-3 border-t border-base-600 pt-5 text-sm">
          <Link to={ROUTES.privacy} className="inline-flex items-center gap-2 text-neon-crimson hover:text-white">
            <ShieldCheck className="h-4 w-4" aria-hidden /> Política de privacidad
          </Link>
          <a href={`mailto:${SUPPORT_EMAIL}`} className="inline-flex items-center gap-2 text-slate-300 hover:text-white">
            <Mail className="h-4 w-4" aria-hidden /> Contacto
          </a>
          <span className="inline-flex items-center gap-2 text-slate-500">
            <FileText className="h-4 w-4" aria-hidden /> Refill Store
          </span>
        </div>
      </div>
    </main>
  );
}
