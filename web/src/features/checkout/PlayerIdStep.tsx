import { useEffect, useMemo, useState } from 'react';
import { Link } from 'react-router-dom';
import {
  AlertTriangle,
  CheckCircle2,
  HelpCircle,
  Loader2,
  MessageCircle,
  Tag,
  Trash2,
  XCircle,
} from 'lucide-react';
import { ROUTES } from '@/lib/constants';
import { readCreatorCode } from '@/lib/creatorCode';
import { api } from '@/lib/api';
import { Button } from '@/components/ui/Button';
import { Input } from '@/components/ui/Field';
import { Modal } from '@/components/ui/Modal';
import { Badge } from '@/components/ui/Feedback';
import { CurrencyIcon } from '@/components/common/CurrencyIcon';
import { resolveProductCurrencyVisual } from '@/lib/currencyVisual';
import {
  PlayerFields,
  fieldsAreValid,
  gameFields,
} from '@/features/catalog/PlayerFields';
import {
  isNumericPlayerIdField,
  isNumericPlayerIdGame,
  normalizePlayerFieldValues,
  normalizePlayerIdInput,
} from '@/lib/playerId';
import { useSavedPlayerIds, useDeletePlayerId } from '@/hooks/useAccount';
import { usePricePreview } from '@/hooks/useOrders';
import { WalletMixControl } from '@/features/checkout/WalletMixControl';
import { getLevelUpEligibility } from '@/lib/freeFireLevelUp';
import type { EnrichedFreeFireProfile } from '@/components/PlayerProfileCard';
import { useAuth } from '@/providers/AuthProvider';
import { formatBs, formatUsd, formatRefillCoins } from '@/lib/format';
import { PUBG_WOW_CHECKOUT_REMINDER, isPubgWowProduct } from '@/lib/pubg';
import { cn } from '@/lib/utils';
import type { Game, PricePreview, PublicProduct } from '@/types/models';

const SUPPORTED_VERIFICATION_SLUGS = [
  'free-fire',
  'blood-strike',
  'mobile-legends',
  'pubg-mobile',
  'arena-breakout',
];

function isSupportedVerificationGame(gameId: string, gameName?: string): boolean {
  const g = (gameId || '').toLowerCase();
  const n = (gameName || '').toLowerCase();
  if (g.includes('infinite') || n.includes('infinite')) return false;
  return SUPPORTED_VERIFICATION_SLUGS.some(
    (slug) =>
      g === slug ||
      g.includes(slug) ||
      (slug === 'mobile-legends' && (g === 'mlbb' || n.includes('mobile legends')))
  );
}

interface PlayerIdStepProps {
  game: Game;
  product: PublicProduct;
  /** Datos del jugador por clave de campo. */
  values: Record<string, string>;
  onValuesChange: (values: Record<string, string>) => void;
  couponCode: string;
  onCouponChange: (value: string) => void;
  couponsEnabled: boolean;
  /** El producto se entrega a mano y el equipo necesita poder escribirle. */
  needsPhone: boolean;
  contactPhone: string;
  onContactPhoneChange: (value: string) => void;
  onContinue: (playerNickname?: string | null) => void;
  submitting: boolean;
  /** El usuario debe iniciar sesión antes de poder pagar. */
  requiresLogin: boolean;
  onLogin: () => void;
  walletEnabled: boolean;
  walletBalanceUsd: number;
  useWallet: boolean;
  onUseWalletChange: (next: boolean) => void;
  walletAmountUsd: number | undefined;
  onWalletAmountUsdChange: (next: number | undefined) => void;
}

export function PlayerIdStep({
  game,
  product,
  values,
  onValuesChange,
  couponCode,
  onCouponChange,
  couponsEnabled,
  needsPhone,
  contactPhone,
  onContactPhoneChange,
  onContinue,
  submitting,
  requiresLogin,
  onLogin,
  walletEnabled,
  walletBalanceUsd,
  useWallet,
  onUseWalletChange,
  walletAmountUsd,
  onWalletAmountUsdChange,
}: PlayerIdStepProps) {
  const { user } = useAuth();
  const [touched, setTouched] = useState(false);
  const [levelUpConfirmed, setLevelUpConfirmed] = useState(false);
  const [helpOpen, setHelpOpen] = useState(false);
  const [preview, setPreview] = useState<PricePreview | null>(null);

  const [validation, setValidation] = useState<{
    status: 'idle' | 'checking' | 'valid' | 'invalid' | 'unverified';
    playerName: string | null;
    message: string | null;
    validatedKey: string | null;
    profile: EnrichedFreeFireProfile | null;
  }>({
    status: 'idle',
    playerName: null,
    message: null,
    validatedKey: null,
    profile: null,
  });

  const savedIds = useSavedPlayerIds();
  const deletePlayerId = useDeletePlayerId();
  const pricePreview = usePricePreview();

  const fields = useMemo(() => gameFields(game), [game]);
  const primaryField = fields[0];
  const secondaryField = fields[1];
  const requiresPlayerData =
    game.requiresPlayerData !== false &&
    (typeof product.requiresDeliveryEmail === 'boolean'
      ? product.requiresDeliveryEmail
      : game.providerFamily === 'ia'
        ? false
        : true);

  const gameSavedIds = (savedIds.data?.playerIds ?? []).filter(
    (saved) => saved.gameId === game.id
  );

  const isValid = !requiresPlayerData || fieldsAreValid(fields, values);

  const isNumericGame = useMemo(() => isNumericPlayerIdGame(game), [game]);
  const primaryNumeric = isNumericPlayerIdField(primaryField, { isNumericGame });
  const secondaryNumeric = isNumericPlayerIdField(secondaryField, { isNumericGame });
  const playerId = primaryField
    ? normalizePlayerIdInput(values[primaryField.key], { numericOnly: primaryNumeric })
    : '';
  const serverId = secondaryField
    ? normalizePlayerIdInput(values[secondaryField.key], { numericOnly: secondaryNumeric })
    : '';
  const currentKey = `${playerId}|${serverId}`;
  const isVerifiedForCurrentInput = validation.validatedKey === currentKey;
  const currentStatus = isVerifiedForCurrentInput ? validation.status : 'idle';
  const currentProfile = isVerifiedForCurrentInput ? validation.profile : null;

  const isFreeFireGame = /free[\s-]?fire/i.test(`${game.id} ${game.name}`);
  const isPubgWow = isPubgWowProduct(product, game);
  const currencyVisual = resolveProductCurrencyVisual(game, product);
  const levelUpEligibility = useMemo(
    () => (isFreeFireGame ? getLevelUpEligibility(product, currentProfile) : { blocked: false, kind: null, badge: null, reason: null }),
    [isFreeFireGame, product, currentProfile]
  );
  const isLevelUpProduct = isFreeFireGame && product.kind === 'level_up';
  const levelUpMissingConfirm = isLevelUpProduct && !levelUpEligibility.blocked && !levelUpConfirmed;

  useEffect(() => {
    setLevelUpConfirmed(false);
  }, [currentKey, product.id]);

  const verifyAccount = async (): Promise<{ ok: boolean; playerName: string | null }> => {
    if (!isSupportedVerificationGame(game.id, game.name) || !requiresPlayerData) {
      return { ok: true, playerName: null };
    }

    const normalizedValues = normalizePlayerFieldValues(values, fields, { isNumericGame });
    if (fields.some((f) => (normalizedValues[f.key] ?? '') !== (values[f.key] ?? ''))) {
      onValuesChange(normalizedValues);
    }

    if (!playerId) {
      setTouched(true);
      return { ok: false, playerName: null };
    }

    // Si ya está verificado como válido para estos datos exactos
    if (isVerifiedForCurrentInput && validation.status === 'valid') {
      return { ok: true, playerName: validation.playerName };
    }

    setValidation((prev) => ({
      ...prev,
      status: 'checking',
      validatedKey: currentKey,
    }));

    try {
      const res = await api.post<{
        status: 'valid' | 'invalid' | 'unverified';
        playerName: string | null;
        message?: string;
        supported: boolean;
        profile?: EnrichedFreeFireProfile | null;
      }>('/public/validate-player', {
        gameSlug: game.id,
        playerId,
        serverId: serverId || undefined,
      });

      const returnedProfile = res.profile ?? null;
      if (res.status === 'valid') {
        setValidation({
          status: 'valid',
          playerName: res.playerName,
          message: null,
          validatedKey: currentKey,
          profile: returnedProfile,
        });
        const eligibility = isFreeFireGame
          ? getLevelUpEligibility(product, returnedProfile)
          : { blocked: false, kind: null, badge: null, reason: null };
        if (eligibility.blocked) {
          return { ok: false, playerName: res.playerName };
        }
        return { ok: true, playerName: res.playerName };
      }

      if (res.status === 'invalid') {
        setValidation({
          status: 'invalid',
          playerName: null,
          message:
            res.message || 'La cuenta no existe para este juego. Revisa tu ID antes de pagar.',
          validatedKey: currentKey,
          profile: null,
        });
        return { ok: false, playerName: null };
      }

      // 'unverified'
      setValidation({
        status: 'unverified',
        playerName: null,
        message: res.message || 'No fue posible verificar el nombre en este momento.',
        validatedKey: currentKey,
        profile: returnedProfile,
      });
      return { ok: true, playerName: null };
    } catch {
      // Degradar con elegancia para no bloquear ventas si falla la red
      setValidation({
        status: 'unverified',
        playerName: null,
        message: 'No fue posible verificar el nombre en este momento.',
        validatedKey: currentKey,
        profile: null,
      });
      return { ok: true, playerName: null };
    }
  };

  const handleFieldsBlur = () => {
    setTouched(true);
    if (
      isSupportedVerificationGame(game.id, game.name) &&
      isValid &&
      playerId &&
      (!isVerifiedForCurrentInput || validation.status === 'idle') &&
      validation.status !== 'checking'
    ) {
      void verifyAccount();
    }
  };

  const handleManualVerify = () => {
    setTouched(true);
    if (isValid && playerId && validation.status !== 'checking') {
      void verifyAccount();
    }
  };

  const handleContinueClick = async () => {
    setTouched(true);
    if (!isValid || levelUpEligibility.blocked || levelUpMissingConfirm) return;

    if (isSupportedVerificationGame(game.id, game.name) && requiresPlayerData) {
      if (currentStatus === 'invalid') {
        // Bloquea el avance al paso de Pago
        return;
      }
      if (currentStatus !== 'valid' && currentStatus !== 'unverified') {
        const outcome = await verifyAccount();
        if (!outcome.ok) {
          // Bloquea el avance si no existe la cuenta
          return;
        }
        onContinue(outcome.playerName);
        return;
      }
    }

    onContinue(currentStatus === 'valid' ? validation.playerName : null);
  };

  // El precio final depende del nivel del usuario, del cupón y del saldo: se
  // recalcula en el servidor para que lo que se muestra sea lo que se cobrará.
  useEffect(() => {
    if (!user) {
      setPreview(null);
      return undefined;
    }

    const timeout = setTimeout(() => {
      pricePreview.mutate(
        {
          productId: product.id,
          couponCode: couponCode.trim() || null,
          creatorCode: readCreatorCode() || null,
          playerId: isValid && primaryField ? (values[primaryField.key] ?? null) : null,
          useWallet,
          ...(useWallet && walletAmountUsd !== undefined ? { walletAmountUsd } : {}),
        },
        { onSuccess: setPreview }
      );
    }, 400);

    return () => clearTimeout(timeout);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [user, product.id, couponCode, isValid, values, useWallet, walletAmountUsd]);

  const totalBs = preview?.totalBs ?? product.priceBs;
  const totalUsd = preview?.amountDueUsd ?? preview?.totalUsd ?? product.priceUsd;
  const discount = preview?.discountUsd ?? 0;

  return (
    <div className="space-y-5">
      <div className="card">
        <div className="mb-4 flex items-start justify-between gap-3">
          <div className="min-w-0">
            <p className="text-xs font-medium uppercase tracking-wide text-slate-400">
              Vas a comprar
            </p>
            <h2 className="mt-1 flex min-w-0 items-center gap-2 text-lg font-bold text-white">
              <CurrencyIcon
                game={game}
                visual={currencyVisual}
                className={currencyVisual.badgeText ? 'h-6 text-[9px]' : 'h-6 w-6 text-xl'}
              />
              <span className="min-w-0 break-words">{product.name}</span>
            </h2>
            <p className="mt-0.5 text-sm text-slate-400">{game.name}</p>
          </div>
          <Badge variant={product.fulfillment === 'auto' ? 'brand' : 'success'}>
            {product.fulfillment === 'auto'
              ? 'Automático'
              : product.manualFlow === 'whatsapp'
                ? 'Por WhatsApp'
                : 'Lo activa el equipo'}
          </Badge>
        </div>

        {(product.isRegionLocked || product.regionNotice) && (
          <div className="mb-4 rounded-xl border border-amber-500/30 bg-amber-500/10 p-3 text-xs leading-relaxed text-amber-200">
            <div className="flex gap-2">
              <AlertTriangle className="h-4 w-4 shrink-0 text-amber-400 mt-0.5" aria-hidden />
              <p>
                <strong>Importante:</strong>{' '}
                {product.regionNotice ||
                  `Este producto solo es canjeable en cuentas de región ${product.region || 'indicada'}. Asegúrate de que tu cuenta coincida antes de comprar.`}
              </p>
            </div>
          </div>
        )}

        {isPubgWow && (
          <div className="mb-4 rounded-xl border border-amber-500/35 bg-amber-500/10 p-3 text-xs leading-relaxed text-amber-100">
            <div className="flex items-start gap-2">
              <AlertTriangle className="mt-0.5 h-4 w-4 shrink-0 text-amber-400" aria-hidden />
              <p className="min-w-0 break-words">
                <strong className="font-semibold text-amber-200">Recordatorio:</strong>{' '}
                {PUBG_WOW_CHECKOUT_REMINDER}
              </p>
            </div>
          </div>
        )}

        {requiresPlayerData ? (
          <PlayerFields
            fields={fields}
            values={values}
            onChange={(newValues) => {
              onValuesChange(newValues);
            }}
            showErrors={touched}
            onBlur={handleFieldsBlur}
            idPrefix="checkout"
            isNumericGame={isNumericGame}
          />
        ) : (
          <p className="text-sm text-slate-400">
            Este producto se entrega como código digital. No necesitamos datos de una cuenta.
          </p>
        )}

        {requiresPlayerData && isSupportedVerificationGame(game.id, game.name) && (
          <div className="mt-2.5 flex flex-wrap items-center justify-between gap-2">
            <button
              type="button"
              onClick={() => setHelpOpen(true)}
              className="inline-flex items-center gap-1 text-xs text-neon-crimson hover:underline"
            >
              <HelpCircle className="h-3 w-3" aria-hidden />
              ¿Dónde encuentro mis datos?
            </button>
            <button
              type="button"
              disabled={!isValid || !playerId || validation.status === 'checking'}
              onClick={handleManualVerify}
              className="inline-flex items-center gap-1.5 rounded-lg border border-base-600 bg-base-800 px-3 py-1.5 text-xs font-semibold text-slate-200 transition hover:border-base-500 hover:bg-base-700 disabled:cursor-not-allowed disabled:opacity-50"
            >
              {validation.status === 'checking' ? (
                <Loader2 className="h-3.5 w-3.5 animate-spin text-neon-crimson" />
              ) : (
                <CheckCircle2 className="h-3.5 w-3.5 text-neon-crimson" />
              )}
              Verificar ID
            </button>
          </div>
        )}

        {requiresPlayerData && !isSupportedVerificationGame(game.id, game.name) && (
          <button
            type="button"
            onClick={() => setHelpOpen(true)}
            className="mt-3 inline-flex items-center gap-1 text-xs text-neon-crimson hover:underline"
          >
            <HelpCircle className="h-3 w-3" aria-hidden />
            ¿Dónde encuentro mis datos?
          </button>
        )}

        {/* Banners visuales de validación en tiempo real */}
        {requiresPlayerData && isSupportedVerificationGame(game.id, game.name) && (
          <>
            {validation.status === 'checking' && (
              <div className="mt-3 flex items-center gap-2.5 rounded-xl border border-sky-500/30 bg-sky-500/10 p-3 text-xs text-sky-200">
                <Loader2 className="h-4 w-4 shrink-0 animate-spin text-sky-400" aria-hidden />
                <span className="font-medium">Verificando cuenta del jugador...</span>
              </div>
            )}

            {currentStatus === 'valid' && (
              <div className="mt-3 flex items-center justify-between rounded-xl border border-emerald-500/40 bg-emerald-500/10 p-3 text-xs text-emerald-200">
                <div className="flex items-center gap-2.5">
                  <CheckCircle2 className="h-4 w-4 shrink-0 text-emerald-400" aria-hidden />
                  <div>
                    <p className="font-bold text-emerald-100">
                      ✅ Jugador verificado: {validation.playerName || 'Cuenta válida'}
                    </p>
                    <p className="text-[11px] text-emerald-300/80">
                      La recarga llegará directamente a este perfil.
                    </p>
                  </div>
                </div>
                <span className="rounded-full bg-emerald-500/20 px-2.5 py-0.5 text-[10px] font-bold uppercase tracking-wider text-emerald-300">
                  Verificado
                </span>
              </div>
            )}

            {currentStatus === 'invalid' && (
              <div className="mt-3 flex items-start gap-2.5 rounded-xl border border-rose-500/40 bg-rose-500/10 p-3 text-xs text-rose-200">
                <XCircle className="mt-0.5 h-4 w-4 shrink-0 text-rose-400" aria-hidden />
                <div>
                  <p className="font-bold text-rose-100">
                    ❌ La cuenta no existe para este juego. Revisa tu ID antes de pagar.
                  </p>
                  <p className="mt-0.5 text-[11px] text-rose-300/80">
                    {validation.message ||
                      'Verifica que no falten números o que el servidor/zona sea el correcto.'}
                  </p>
                </div>
              </div>
            )}

            {currentStatus === 'unverified' && (
              <div className="mt-3 flex items-start gap-2.5 rounded-xl border border-amber-500/40 bg-amber-500/10 p-3 text-xs text-amber-200">
                <AlertTriangle className="mt-0.5 h-4 w-4 shrink-0 text-amber-400" aria-hidden />
                <div>
                  <p className="font-bold text-amber-100">
                    ⚠️ No fue posible verificar el nombre en este momento.
                  </p>
                  <p className="mt-0.5 text-[11px] text-amber-300/80">
                    Asegúrate de que el ID sea correcto antes de continuar al pago.
                  </p>
                </div>
              </div>
            )}
          </>
        )}

        {requiresPlayerData &&
          game.validatesPlayerId === false &&
          !isSupportedVerificationGame(game.id, game.name) && (
            <p className="mt-3 flex items-start gap-1.5 rounded-xl bg-amber-500/10 px-3 py-2 text-[11px] text-amber-200">
              <AlertTriangle className="mt-0.5 h-3.5 w-3.5 shrink-0" aria-hidden />
              <span>
                La recarga entra en la cuenta que indiques sin comprobación previa. Revisa bien los
                datos antes de pagar.
              </span>
            </p>
          )}

        {requiresPlayerData && primaryField && gameSavedIds.length > 0 && (
          <div className="mt-4">
            <p className="mb-2 text-xs font-medium text-slate-400">Tus accesos guardados</p>
            <div className="flex flex-wrap gap-2">
              {gameSavedIds.map((saved) => (
                <span
                  key={saved.id}
                  className={cn(
                    'group inline-flex items-center gap-1 rounded-full border px-1 py-1 pl-3 text-xs transition',
                    normalizePlayerIdInput(values[primaryField.key], {
                      numericOnly: primaryNumeric,
                    }) ===
                      normalizePlayerIdInput(saved.playerId, {
                        numericOnly: primaryNumeric,
                      })
                      ? 'border-neon-red bg-neon-red/15 text-white'
                      : 'border-base-600 bg-base-900 text-slate-300 hover:border-base-500'
                  )}
                >
                  <button
                    type="button"
                    onClick={() =>
                      onValuesChange(
                        normalizePlayerFieldValues(
                          {
                            ...(saved.playerFields ?? {}),
                            [primaryField.key]: saved.playerId,
                          },
                          fields,
                          { isNumericGame }
                        )
                      )
                    }
                    className="font-medium"
                  >
                    {saved.label}
                    <span className="ml-1.5 tabular text-slate-500">{saved.playerId}</span>
                  </button>
                  <button
                    type="button"
                    onClick={() => deletePlayerId.mutate(saved.id)}
                    aria-label={`Eliminar ${saved.label}`}
                    className="ml-0.5 rounded-full p-1 text-slate-500 opacity-0 transition hover:bg-base-700 hover:text-red-400 focus:opacity-100 group-hover:opacity-100"
                  >
                    <Trash2 className="h-3 w-3" aria-hidden />
                  </button>
                </span>
              ))}
            </div>
          </div>
        )}
      </div>

      {needsPhone && (
        <div className="card border-amber-500/30 bg-amber-500/5" data-tour="buyer-contact-section">
          <Input
            id="contacto-telefono"
            label="Tu número de WhatsApp o Telegram"
            type="tel"
            inputMode="tel"
            placeholder="0412-0000000"
            value={contactPhone}
            onChange={(event) => onContactPhoneChange(event.target.value.slice(0, 20))}
            leftIcon={<MessageCircle className="h-4 w-4" aria-hidden />}
            hint="Este producto lo activa nuestro equipo a mano. Te contactaremos o podrás abrir el chat directamente tras pagar."
          />
        </div>
      )}

      {couponsEnabled && user && (
        <div className="card">
          <Input
            label="¿Tienes un cupón?"
            placeholder="CODIGO"
            value={couponCode}
            onChange={(event) => onCouponChange(event.target.value.toUpperCase().slice(0, 24))}
            leftIcon={<Tag className="h-4 w-4" aria-hidden />}
            error={preview?.couponError ?? null}
            hint={
              preview?.couponCode
                ? `Cupón ${preview.couponCode} aplicado.`
                : 'Opcional. Se valida al escribirlo.'
            }
            className="uppercase"
          />
        </div>
      )}

      {user && (
        <WalletMixControl
          walletEnabled={walletEnabled}
          walletBalanceUsd={walletBalanceUsd}
          orderTotalUsd={preview?.totalUsd ?? product.priceUsd}
          useWallet={useWallet}
          onUseWalletChange={onUseWalletChange}
          walletAmountUsd={walletAmountUsd}
          onWalletAmountUsdChange={onWalletAmountUsdChange}
          amountDueUsd={preview?.amountDueUsd}
        />
      )}

      <div className="card">
        <dl className="space-y-2 text-sm">
          <div className="flex items-center justify-between">
            <dt className="text-slate-400">Subtotal</dt>
            <dd className="tabular text-slate-200">
              {formatUsd(preview?.subtotalUsd ?? product.priceUsd)}
            </dd>
          </div>

          {discount > 0 && (
            <div className="flex items-center justify-between">
              <dt className="text-slate-400">
                Descuento
                {preview && preview.tierPercent > 0 && (
                  <span className="ml-1.5 text-xs text-neon-crimson">
                    (nivel {preview.tier} −{preview.tierPercent}%)
                  </span>
                )}
              </dt>
              <dd className="tabular text-emerald-400">−{formatUsd(discount)}</dd>
            </div>
          )}

          {preview && preview.walletAppliedUsd > 0 && (
            <div className="flex items-center justify-between">
              <dt className="text-slate-400">RefillCoins aplicadas</dt>
              <dd className="tabular text-amber-400">
                −{formatRefillCoins(preview.walletAppliedUsd)}
              </dd>
            </div>
          )}

          <div className="flex items-center justify-between border-t border-base-600 pt-3">
            <dt className="font-semibold text-white">
              {preview?.amountDueUsd === 0
                ? 'Restante a pagar'
                : preview && preview.walletAppliedUsd > 0
                  ? 'Restante a pagar'
                  : 'Total a pagar'}
            </dt>
            <dd className="text-right">
              {preview?.amountDueUsd === 0 ? (
                <span className="block text-sm font-bold text-emerald-400">
                  Cubre el 100 % de tu orden
                </span>
              ) : (
                <>
                  <span className="block text-xl font-extrabold tabular text-white">
                    {formatBs(totalBs)}
                  </span>
                  <span className="block text-xs tabular text-slate-400">{formatUsd(totalUsd)}</span>
                </>
              )}
            </dd>
          </div>
        </dl>

        {pricePreview.isPending && (
          <p className="mt-3 flex items-center gap-1.5 text-xs text-slate-500">
            <Loader2 className="h-3 w-3 animate-spin" aria-hidden />
            Actualizando precio…
          </p>
        )}
      </div>

      {isLevelUpProduct && levelUpEligibility.blocked && (
        <div className="mb-4 rounded-xl border border-amber-500/40 bg-amber-500/10 p-3 text-xs leading-relaxed text-amber-200">
          <p className="font-bold text-amber-100">
            {levelUpEligibility.badge}: no disponible para este ID
          </p>
          <p className="mt-0.5 text-amber-200/90">{levelUpEligibility.reason}</p>
        </div>
      )}

      {isLevelUpProduct && !levelUpEligibility.blocked && (
        <div className="mb-4 rounded-xl border border-amber-500/35 bg-amber-500/10 p-3 text-xs leading-relaxed text-amber-100">
          <p className="mb-2 font-semibold text-amber-200">
            Compra única por ID de jugador: si la cuenta ya reclamó este pase antes en Free Fire, el proveedor rechazará la recarga.
          </p>
          <label className="flex cursor-pointer select-none items-start gap-2.5 text-slate-100">
            <input
              type="checkbox"
              checked={levelUpConfirmed}
              onChange={(event) => setLevelUpConfirmed(event.target.checked)}
              className="mt-0.5 h-4 w-4 shrink-0 cursor-pointer rounded border-amber-400/60 bg-base-800 accent-[#f03030] focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-amber-400/60"
            />
            <span>
              Confirmo que esta cuenta nunca ha comprado este paquete de Aumento de Nivel (compra única por ID)
            </span>
          </label>
        </div>
      )}

      {requiresLogin ? (
        <div className="card border-neon-red/30 bg-neon-red/5 text-center">
          <p className="text-sm text-slate-300">
            Para completar el pago necesitas iniciar sesión. Así guardamos tu orden, tu historial y
            tus IDs de jugador.
          </p>
          <Button className="mt-4" fullWidth size="lg" onClick={onLogin}>
            Continuar con Google
          </Button>
          <Link
            to={ROUTES.login}
            state={{ from: `${window.location.pathname}${window.location.search}` }}
            className="mt-3 inline-block text-xs font-semibold text-neon-crimson hover:underline"
          >
            o entra con correo y contraseña
          </Link>
        </div>
      ) : (
        <>
          <Button
            size="lg"
            fullWidth
            disabled={
              !isValid ||
              currentStatus === 'invalid' ||
              validation.status === 'checking' ||
              levelUpEligibility.blocked ||
              levelUpMissingConfirm
            }
            loading={submitting || validation.status === 'checking'}
            onClick={handleContinueClick}
          >
            {preview?.amountDueUsd === 0 ? 'Pagar con RefillCoins' : 'Continuar al pago'}
          </Button>
          <p className="mt-2.5 text-center text-xs leading-relaxed text-[var(--text-muted)]">
            Al confirmar tu pago aceptas los{' '}
            <Link
              to={ROUTES.terms}
              target="_blank"
              rel="noopener noreferrer"
              className="font-semibold text-neon-crimson underline underline-offset-2"
            >
              Términos y condiciones
            </Link>
            , incluida la política de no reembolso tras el despacho y la responsabilidad sobre el ID,
            servidor y región del jugador.
          </p>
        </>
      )}

      <Modal
        open={helpOpen}
        onClose={() => setHelpOpen(false)}
        title={`¿Dónde encuentro mis datos de ${game.name}?`}
        size="sm"
      >
        <ol className="space-y-3">
          {(game.howToFindId?.length > 0
            ? game.howToFindId
            : ['Abre el juego.', 'Entra a tu perfil.', 'Copia el ID numérico.']
          ).map((step, index) => (
            <li key={step} className="flex gap-3">
              <span className="flex h-6 w-6 shrink-0 items-center justify-center rounded-full bg-neon-red/20 text-xs font-bold text-neon-crimson">
                {index + 1}
              </span>
              <span className="text-sm text-slate-300">{step}</span>
            </li>
          ))}
        </ol>

        <dl className="mt-5 space-y-2 rounded-xl bg-base-900 px-4 py-3 text-xs">
          {fields.map((field) => (
            <div key={field.key}>
              <dt className="font-semibold text-slate-300">{field.label}</dt>
              <dd className="text-slate-400">{field.help}</dd>
            </div>
          ))}
        </dl>
      </Modal>
    </div>
  );
}
