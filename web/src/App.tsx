import { BrowserRouter, Routes, Route, Navigate, useLocation } from 'react-router-dom';
import { StoreLayout } from '@/components/layout/StoreLayout';
import { AdminLayout } from '@/components/layout/AdminLayout';
import { RechargeTourProvider } from '@/features/tour/RechargeTour';
import { RequireAdmin, RequireAuth, RequireStaff, ScrollToTop } from '@/components/common/Guards';
import { MaintenanceScreen } from '@/components/common/MaintenanceScreen';
import { ChristmasOverlay } from '@/components/common/ChristmasOverlay';
import { FullPageLoader } from '@/components/ui/Feedback';
import { useAuth } from '@/providers/AuthProvider';
import { useConfig } from '@/providers/ConfigProvider';
import { ROUTES } from '@/lib/constants';

import { HomePage } from '@/pages/HomePage';
import { SteamPage } from '@/pages/SteamPage';
import { GamePage } from '@/pages/GamePage';
import { FamilyPage } from '@/pages/FamilyPage';
import { CheckoutPage } from '@/pages/CheckoutPage';
import { CartCheckoutPage } from '@/pages/CartCheckoutPage';
import { OrderPage } from '@/pages/OrderPage';
import { OrdersPage } from '@/pages/OrdersPage';
import { LoginPage } from '@/pages/LoginPage';
import { AuthActionPage } from '@/pages/AuthActionPage';
import { AccountPage } from '@/pages/AccountPage';
import { PlayerIdsPage } from '@/pages/PlayerIdsPage';
import { WalletPage } from '@/pages/WalletPage';
import { ReferralsPage } from '@/pages/ReferralsPage';
import { NotificationsPage } from '@/pages/NotificationsPage';
import { SupportPage, TicketPage } from '@/pages/SupportPage';
import { FaqPage, NotFoundPage } from '@/pages/FaqPage';

import { AdminDashboard } from '@/pages/admin/AdminDashboard';
import { AdminOrders } from '@/pages/admin/AdminOrders';
import { AdminOrderDetail } from '@/pages/admin/AdminOrderDetail';
import { AdminProducts } from '@/pages/admin/AdminProducts';
import { AdminInventory } from '@/pages/admin/AdminInventory';
import { AdminGames } from '@/pages/admin/AdminGames';
import { AdminUsers, AdminUserDetail } from '@/pages/admin/AdminUsers';
import { AdminCoupons } from '@/pages/admin/AdminCoupons';
import { AdminSettings } from '@/pages/admin/AdminSettings';
import { AdminSupport, AdminLogs } from '@/pages/admin/AdminSupport';
import { AdminTicketDetail } from '@/pages/admin/AdminTicketDetail';
import { AdminTiers } from '@/pages/admin/AdminTiers';
import { AdminModals } from '@/pages/admin/AdminModals';
import { AdminCreators, AdminCreatorDetail } from '@/pages/admin/AdminCreators';
import { CreatorPage } from '@/pages/CreatorPage';
import { AdminAlerts } from '@/pages/admin/AdminAlerts';
import { AdminPushNotifications } from '@/pages/admin/AdminPushNotifications';

import { AdminChatbotPage } from '@/pages/admin/AdminChatbotPage';
import { AdminBankLedger } from '@/pages/admin/AdminBankLedger';
import { AdminPaymentVerifier } from '@/pages/admin/AdminPaymentVerifier';
import { AccountDeletionPage, PrivacyPolicyPage } from '@/pages/PrivacyPolicyPage';
import { TermsAndConditionsPage } from '@/pages/TermsAndConditionsPage';

/**
 * Gate global de mantenimiento para la tienda pública.
 * - `/admin/*`, `/entrar`, `/login` y `/auth/action` nunca quedan bloqueadas.
 * - Los usuarios staff/admin conservan acceso completo a la tienda.
 */
function StoreMaintenanceGate() {
  const location = useLocation();
  const { isStaff, loading: authLoading } = useAuth();
  const { effectiveMaintenanceMode, maintenanceReady } = useConfig();

  const pathname = location.pathname;
  const isLoginPath = pathname === ROUTES.login || pathname === '/login';

  if (isLoginPath) {
    if (effectiveMaintenanceMode && !isStaff) {
      return (
        <div className="min-h-dvh bg-base text-slate-100">
          <LoginPage />
        </div>
      );
    }
    return <StoreLayout />;
  }

  if (!maintenanceReady || (effectiveMaintenanceMode && authLoading)) {
    return <FullPageLoader label="Cargando…" />;
  }

  if (effectiveMaintenanceMode && !isStaff) {
    return <MaintenanceScreen />;
  }

  return <StoreLayout />;
}

export function App() {
  return (
    <BrowserRouter>
      <RechargeTourProvider>
      <ScrollToTop />
      <ChristmasOverlay />

      <Routes>
        {/* Acción que llega por correo: no debe depender de que haya una sesión abierta. */}
        <Route path="/auth/action" element={<AuthActionPage />} />

        {/* --- Tienda --- */}
        <Route element={<StoreMaintenanceGate />}>
          <Route index element={<HomePage />} />
          <Route path="steam" element={<SteamPage />} />
          <Route path="familia/:family" element={<FamilyPage />} />
          <Route path="juego/:slug" element={<GamePage />} />
          {/* El checkout es público hasta el momento de pagar: así el usuario
              ve el precio antes de que se le pida iniciar sesión. */}
          <Route path="comprar/:productId" element={<CheckoutPage />} />
          <Route path="carrito" element={<CartCheckoutPage />} />
          <Route path="checkout/carrito" element={<CartCheckoutPage />} />
          <Route path="entrar" element={<LoginPage />} />
          <Route path="login" element={<LoginPage />} />
          <Route path="ayuda" element={<FaqPage />} />
          <Route path="soporte" element={<SupportPage />} />
          <Route path="privacidad" element={<PrivacyPolicyPage />} />
          <Route path="terminos-y-condiciones" element={<TermsAndConditionsPage />} />
          <Route path="eliminar-cuenta" element={<AccountDeletionPage />} />

          <Route
            path="soporte/:ticketId"
            element={
              <RequireAuth>
                <TicketPage />
              </RequireAuth>
            }
          />
          <Route
            path="mis-ordenes"
            element={
              <RequireAuth>
                <OrdersPage />
              </RequireAuth>
            }
          />
          <Route
            path="orden/:orderId"
            element={
              <RequireAuth>
                <OrderPage />
              </RequireAuth>
            }
          />
          <Route
            path="cuenta"
            element={
              <RequireAuth>
                <AccountPage />
              </RequireAuth>
            }
          />
          <Route
            path="cuenta/ids"
            element={
              <RequireAuth>
                <PlayerIdsPage />
              </RequireAuth>
            }
          />
          <Route
            path="cuenta/saldo"
            element={
              <RequireAuth>
                <WalletPage />
              </RequireAuth>
            }
          />
          <Route
            path="cuenta/referidos"
            element={
              <RequireAuth>
                <ReferralsPage />
              </RequireAuth>
            }
          />
          <Route
            path="cuenta/creador"
            element={
              <RequireAuth>
                <CreatorPage />
              </RequireAuth>
            }
          />
          <Route
            path="cuenta/notificaciones"
            element={
              <RequireAuth>
                <NotificationsPage />
              </RequireAuth>
            }
          />

          <Route path="*" element={<NotFoundPage />} />
        </Route>

        {/* --- Panel de administración --- */}
        <Route
          path="admin"
          element={
            <RequireStaff>
              <AdminLayout />
            </RequireStaff>
          }
        >
          <Route index element={<AdminDashboard />} />
          <Route path="ordenes" element={<AdminOrders />} />
          <Route path="ordenes/:orderId" element={<AdminOrderDetail />} />
          <Route path="productos" element={<AdminProducts />} />
          <Route
            path="stock-cuentas"
            element={
              <RequireAdmin>
                <AdminInventory />
              </RequireAdmin>
            }
          />
          <Route path="juegos" element={<AdminGames />} />
          <Route path="usuarios" element={<AdminUsers />} />
          <Route path="usuarios/:uid" element={<AdminUserDetail />} />
          <Route path="cupones" element={<AdminCoupons />} />
          <Route path="soporte" element={<AdminSupport />} />
          <Route path="soporte/:ticketId" element={<AdminTicketDetail />} />
          <Route path="avisos" element={<AdminAlerts />} />
          <Route
            path="notificaciones-push"
            element={
              <RequireAdmin>
                <AdminPushNotifications />
              </RequireAdmin>
            }
          />
          <Route path="creadores" element={<AdminCreators />} />
          <Route path="creadores/:uid" element={<AdminCreatorDetail />} />
          <Route path="modales" element={<AdminModals />} />
          <Route path="niveles" element={<AdminTiers />} />
          <Route path="chatbot" element={<AdminChatbotPage />} />
          <Route
            path="caja-bs"
            element={
              <RequireAdmin>
                <AdminBankLedger />
              </RequireAdmin>
            }
          />
          <Route
            path="verificador-pagos"
            element={
              <RequireAdmin>
                <AdminPaymentVerifier />
              </RequireAdmin>
            }
          />
          <Route path="configuracion" element={<AdminSettings />} />
          <Route path="bitacora" element={<AdminLogs />} />
          <Route path="*" element={<Navigate to="/admin" replace />} />
        </Route>
      </Routes>
      </RechargeTourProvider>
    </BrowserRouter>
  );
}
