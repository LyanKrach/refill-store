/**
 * Checkout del Carrito Global (`/carrito`).
 * - Agrupación multicuenta real por `(gameId, normalizedPlayerId, normalizedServerId)`.
 * - Diseño ultra compacto en móvil (`< lg`) con barra fija inferior y acordeón de extras.
 */
import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { Link, useNavigate, useSearchParams } from 'react-router-dom';
import {
  BadgeCheck,
  CheckCircle2,
  ChevronDown,
  ChevronLeft,
  Info,
  Loader2,
  Minus,
  Plus,
  ShoppingCart,
  Sparkles,
  Tag,
  Trash2,
} from 'lucide-react';
import toast from 'react-hot-toast';
import { api, ApiError } from '@/lib/api';
import { useAuth } from '@/providers/AuthProvider';
import {
  useCart,
  type CartGameAccount,
  type CartItem,
  type UpdateAccountGroupResult,
} from '@/providers/CartProvider';
import {
  buildCartAccountKey,
  groupCartItemsByAccount,
  type CartAccountGroup,
} from '@/lib/cartLogic';
import { useConfig } from '@/providers/ConfigProvider';
import { useGameCatalog } from '@/hooks/useCatalog';
import { useWallet } from '@/hooks/useAccount';
import {
  useCancelOrder,
  useCartPricePreview,
  useCreateCartOrder,
  useOrder,
  usePayWithWallet,
  useSetPaymentMethod,
  useVerifyPayment,
} from '@/hooks/useOrders';
import { useDocumentTitle } from '@/hooks/useMisc';
import {
  PlayerFields,
  cleanValues,
  fieldsAreValid,
  gameFields,
  isRobloxUserGame,
  normalizeRobloxUsername,
} from '@/features/catalog/PlayerFields';
import {
  isNumericPlayerIdField,
  isNumericPlayerIdGame,
  normalizePlayerFieldValues,
  normalizePlayerIdInput,
} from '@/lib/playerId';
import { onlyDigits } from '@/lib/utils';
import { VerifiedPlayerCard } from '@/features/catalog/VerifiedPlayerCard';
import { resolvePlayerValidationCategory } from '@/features/catalog/validation';
import { CurrencyIcon } from '@/components/common/CurrencyIcon';
import { resolveProductCurrencyVisual } from '@/lib/currencyVisual';
import { PUBG_WOW_CHECKOUT_REMINDER, isPubgWowProduct } from '@/lib/pubg';
import { PaymentStep } from '@/features/checkout/PaymentStep';
import {
  OrderProcessingOverlay,
  scrollPageToTop,
  useOrderProcessingHold,
} from '@/features/checkout/OrderProcessingOverlay';
import { OpenOrdersDialog } from '@/features/checkout/OpenOrdersDialog';
import { WalletMixControl } from '@/features/checkout/WalletMixControl';
import { Button, ButtonLink } from '@/components/ui/Button';
import { Input } from '@/components/ui/Field';
import { EmptyState, FullPageLoader } from '@/components/ui/Feedback';
import type { EnrichedFreeFireProfile } from '@/components/PlayerProfileCard';
import { ROUTES } from '@/lib/constants';
import { readCreatorCode } from '@/lib/creatorCode';
import { TIER_META, formatBs, formatUsd } from '@/lib/format';
import { cn, errorMessage } from '@/lib/utils';
import type { CreateOrderResponse, PricePreview } from '@/types/models';

const PHONE_PATTERN = /^[\d+\s()-]{7,20}$/;
const EMAIL_PATTERN = /^[^\s@]+@[^\s@]+\.[^\s@]{2,}$/;

function isGatewayTimeout(error: unknown): boolean {
  return error instanceof ApiError && [502, 503, 504].includes(error.status);
}

interface CartGameCardProps {
  group: CartAccountGroup<CartItem>;
  accountIndex: number;
  gameAccountCount: number;
  onUpdateAccount: (accountKey: string, patch: Partial<CartGameAccount>) => UpdateAccountGroupResult;
  onDraftChange: (accountKey: string, draft: CartGameAccount | null) => void;
  onUpdateQty: (lineId: string, qty: number) => void;
  onRemove: (lineId: string) => void;
  toBs: (usd: number) => number;
  onValidityChange: (accountKey: string, valid: boolean, reason: string | null) => void;
}

function buildInitialFieldValues(
  account: CartGameAccount,
  primaryFieldKey: string,
  secondaryFieldKey: string | null
): Record<string, string> {
  const base: Record<string, string> = { ...(account.playerFields ?? {}) };
  if (account.playerId && !base[primaryFieldKey]) {
    base[primaryFieldKey] = account.playerId;
  }
  if (account.serverId && secondaryFieldKey && !base[secondaryFieldKey]) {
    base[secondaryFieldKey] = account.serverId;
  }
  return base;
}

function CartGameCard({
  group,
  accountIndex,
  gameAccountCount,
  onUpdateAccount,
  onDraftChange,
  onUpdateQty,
  onRemove,
  toBs,
  onValidityChange,
}: CartGameCardProps) {
  const account = group.account as CartGameAccount;
  const catalogQuery = useGameCatalog(group.gameSlug);
  const game = catalogQuery.data?.game ?? null;
  const fields = useMemo(() => gameFields(game), [game]);
  const isRobloxUser = useMemo(() => isRobloxUserGame(game), [game]);
  const isNumericGame = useMemo(
    () => isNumericPlayerIdGame(game ?? { id: group.gameId, name: group.gameName }),
    [game, group.gameId, group.gameName]
  );
  const [verifying, setVerifying] = useState(false);
  const [editIdOpen, setEditIdOpen] = useState(false);

  const anyRequiresEmail = group.items.some((item) => item.requiresDeliveryEmail === true);
  const anySupportsOptionalEmail =
    !anyRequiresEmail &&
    group.items.some(
      (item) => item.providerFamily === 'gift_card' || item.providerFamily === 'game_key'
    );
  const showEmailField = anyRequiresEmail || anySupportsOptionalEmail;
  const anyNeedsPhone = group.items.some(
    (item) => item.fulfillmentType === 'manual' && item.manualFlow === 'phone'
  );
  const anyManual = group.items.some((item) => item.fulfillmentType === 'manual');
  const trimmedEmail = account.deliveryEmail.trim();
  const optionalEmailInvalid =
    !anyRequiresEmail && trimmedEmail.length > 0 && !EMAIL_PATTERN.test(trimmedEmail);
  const needsAccountId = useMemo(() => {
    const anyItemNeedsPlayer = group.items.some(
      (item) => item.requiresDeliveryEmail !== true && item.requiresPlayerData !== false
    );
    if (!anyItemNeedsPlayer) return false;
    if (game) {
      return game.requiresPlayerData !== false && fields.length > 0;
    }
    return true;
  }, [group.items, game, fields.length]);

  const primaryFieldKey =
    fields.find((f) => f.providerField === 'player_id')?.key ?? fields[0]?.key ?? 'playerId';
  const secondaryFieldKey = fields.find((f) => f.providerField === 'player_id2')?.key ?? null;
  const primaryField = fields[0];
  const primaryNumeric = isNumericPlayerIdField(primaryField, { isRobloxUser, isNumericGame });

  const [draftValues, setDraftValues] = useState<Record<string, string>>(() =>
    buildInitialFieldValues(account, primaryFieldKey, secondaryFieldKey)
  );
  const [draftDirty, setDraftDirty] = useState(false);

  // Sincroniza el borrador sólo cuando cambia la identidad de cuenta o se cierra la edición.
  useEffect(() => {
    if (!editIdOpen && !draftDirty) {
      setDraftValues(buildInitialFieldValues(account, primaryFieldKey, secondaryFieldKey));
      onDraftChange(group.accountKey, null);
    }
  }, [group.accountKey, account, primaryFieldKey, secondaryFieldKey, editIdOpen, draftDirty, onDraftChange]);

  const validationCategory = useMemo(() => resolvePlayerValidationCategory(game), [game]);
  const supportsVerification =
    game?.provider === 'centralone'
      ? game.requiresPlayerData !== false && game.validatesPlayerId === true
      : Boolean(validationCategory);

  const isSingleFieldForm = fields.length <= 1;
  const normalizedAccountPlayerId = normalizePlayerIdInput(account.playerId, {
    numericOnly: primaryNumeric,
  });
  const showVerifiedSummary = Boolean(
    needsAccountId && account.verified && normalizedAccountPlayerId
  );
  const showAccountInputs = needsAccountId && (!showVerifiedSummary || editIdOpen);

  const normalizedDraftValues = useMemo(
    () => normalizePlayerFieldValues(draftValues, fields, { isRobloxUser, isNumericGame }),
    [draftValues, fields, isRobloxUser, isNumericGame]
  );
  const effectivePlayerId = draftDirty
    ? (normalizedDraftValues[primaryFieldKey] ?? '').trim()
    : normalizedAccountPlayerId;
  const effectiveServerId = draftDirty
    ? secondaryFieldKey
      ? (normalizedDraftValues[secondaryFieldKey] ?? '').trim()
      : ''
    : normalizePlayerIdInput(account.serverId, {
        numericOnly: isNumericPlayerIdField(fields[1], { isRobloxUser, isNumericGame }),
      });

  const accountValid = useMemo(() => {
    if (needsAccountId) {
      if (game && fields.length > 0) {
        if (!fieldsAreValid(fields, normalizedDraftValues)) {
          return { ok: false, reason: `Completa los datos de cuenta para ${group.gameName}.` };
        }
      } else if (!effectivePlayerId) {
        return { ok: false, reason: `Ingresa tu ID para ${group.gameName}.` };
      }
    }
    if (anyRequiresEmail && !EMAIL_PATTERN.test(trimmedEmail)) {
      return { ok: false, reason: `Ingresa un correo válido para ${group.gameName}.` };
    }
    if (optionalEmailInvalid) {
      return {
        ok: false,
        reason: `Ingresa un correo válido para ${group.gameName} o déjalo vacío.`,
      };
    }
    if (anyNeedsPhone && !PHONE_PATTERN.test(account.contactPhone.trim())) {
      return { ok: false, reason: `Ingresa un teléfono válido para ${group.gameName}.` };
    }
    return { ok: true, reason: null };
  }, [
    needsAccountId,
    game,
    fields,
    normalizedDraftValues,
    effectivePlayerId,
    group.gameName,
    account.contactPhone,
    anyRequiresEmail,
    optionalEmailInvalid,
    trimmedEmail,
    anyNeedsPhone,
  ]);

  useEffect(() => {
    onValidityChange(group.accountKey, accountValid.ok, accountValid.reason);
  }, [group.accountKey, accountValid.ok, accountValid.reason, onValidityChange]);

  const reportDraft = (nextValues: Record<string, string>) => {
    const normalized = normalizePlayerFieldValues(nextValues, fields, {
      isRobloxUser,
      isNumericGame,
    });
    const nextPrimary = normalized[primaryFieldKey] ?? '';
    const nextSecondary = secondaryFieldKey ? (normalized[secondaryFieldKey] ?? '') : '';
    const sameAsCurrent =
      nextPrimary === normalizedAccountPlayerId &&
      nextSecondary === normalizePlayerIdInput(account.serverId);
    onDraftChange(group.accountKey, {
      ...account,
      playerFields: normalized,
      playerId: nextPrimary,
      serverId: nextSecondary,
      ...(sameAsCurrent
        ? {}
        : {
            verified: false,
            verifiedRegion: null,
            verifiedProfile: null,
            playerNickname: '',
          }),
    });
  };

  const handleDraftFieldsChange = (nextValues: Record<string, string>) => {
    setDraftValues(nextValues);
    setDraftDirty(true);
    reportDraft(nextValues);
  };

  const commitDraftAccount = (overrideValues?: Record<string, string>) => {
    const source = overrideValues ?? draftValues;
    const normalized = normalizePlayerFieldValues(source, fields, {
      isRobloxUser,
      isNumericGame,
    });
    setDraftValues(normalized);
    const nextPrimary = normalized[primaryFieldKey] ?? '';
    const nextSecondary = secondaryFieldKey ? (normalized[secondaryFieldKey] ?? '') : '';
    const sameAsCurrent =
      nextPrimary === normalizedAccountPlayerId &&
      nextSecondary === normalizePlayerIdInput(account.serverId);
    setDraftDirty(false);
    onDraftChange(group.accountKey, null);
    if (sameAsCurrent && !overrideValues) return;
    const outcome = onUpdateAccount(group.accountKey, {
      playerFields: normalized,
      playerId: nextPrimary,
      serverId: nextSecondary,
      ...(sameAsCurrent
        ? {}
        : {
            verified: false,
            verifiedRegion: null,
            verifiedProfile: null,
            playerNickname: '',
          }),
    });
    if (outcome.merged) {
      setEditIdOpen(false);
      toast.success('Se fusionaron los productos con la cuenta existente.');
    }
  };

  const handleVerifyPlayer = async () => {
    if (!game) return;
    const normalized = normalizePlayerFieldValues(draftValues, fields, {
      isRobloxUser,
      isNumericGame,
    });
    setDraftValues(normalized);
    const pid = (normalized[primaryFieldKey] ?? '').trim();
    const zid = secondaryFieldKey ? (normalized[secondaryFieldKey] ?? '').trim() : undefined;
    if (!pid) {
      toast.error(`Ingresa tu ID de ${game.name} antes de verificar.`);
      return;
    }
    setVerifying(true);
    try {
      const result = await api.post<{
        valid: boolean;
        playerName: string | null;
        region: string | null;
        status?: 'valid' | 'invalid' | 'unverified';
        message?: string;
        profile?: EnrichedFreeFireProfile | null;
      }>(`/games/${encodeURIComponent(game.id)}/validate-player`, {
        playerId: pid,
        zoneId: zid || undefined,
        fields: cleanValues(fields, normalized),
        productId: group.items[0]?.productId,
      });
      if (!result.valid) {
        toast.error(result.message || `No pudimos confirmar este ID de ${game.name}.`);
        return;
      }
      setDraftDirty(false);
      onDraftChange(group.accountKey, null);
      const outcome = onUpdateAccount(group.accountKey, {
        playerFields: normalized,
        playerId: pid,
        serverId: zid ?? '',
        verified: true,
        playerNickname: result.playerName ?? '',
        verifiedRegion: result.region ?? null,
        verifiedProfile: result.profile ?? null,
      });
      setEditIdOpen(false);
      if (outcome.merged) {
        toast.success(
          result.playerName
            ? `Cuenta verificada (${result.playerName}). Se fusionó con tu bloque existente.`
            : 'Cuenta verificada y fusionada con tu bloque existente.'
        );
      } else {
        toast.success(
          result.playerName
            ? `Cuenta verificada: ${result.playerName}`
            : `Cuenta de ${game.name} verificada.`
        );
      }
    } catch (error) {
      toast.error(errorMessage(error));
    } finally {
      setVerifying(false);
    }
  };

  const singleInputValue = primaryField
    ? (draftValues[primaryField.key] ?? '')
    : (draftValues.playerId ?? '');

  return (
    <section className="card space-y-2.5 p-3 sm:space-y-4 sm:p-4 lg:p-5">
      <div className="flex items-center justify-between gap-2 lg:border-b lg:border-base-600/80 lg:pb-3">
        <div className="flex min-w-0 items-center gap-2 lg:gap-2.5">
          {group.gameImage && (
            <img
              src={group.gameImage}
              alt=""
              className="h-7 w-7 shrink-0 rounded-lg object-cover sm:h-9 sm:w-9 sm:rounded-xl"
            />
          )}
          <div className="min-w-0">
            {/* Usar text-[1rem] explícito para no colisionar con colors.base (#07070c) en modo oscuro. */}
            <div className="flex flex-wrap items-center gap-1.5">
              <h2 className="truncate text-sm font-bold text-white lg:text-[1rem] lg:leading-6">
                {group.gameName}
              </h2>
              {gameAccountCount > 1 && (
                <span className="shrink-0 rounded-full border border-neon-red/30 bg-neon-red/10 px-2 py-0.5 text-[10px] font-semibold text-neon-crimson">
                  Cuenta {accountIndex} de {gameAccountCount}
                </span>
              )}
            </div>
            <p className="text-[11px] text-slate-400 lg:text-xs">
              {group.items.length} {group.items.length === 1 ? 'producto' : 'productos'} · 1 cuenta
            </p>
          </div>
        </div>
        <Link
          to={ROUTES.game(group.gameSlug)}
          className="shrink-0 text-xs font-semibold text-neon-crimson hover:underline"
        >
          Agregar más
        </Link>
      </div>

      {/* Cuenta destino de este bloque */}
      {showVerifiedSummary && (
        <VerifiedPlayerCard
          uid={normalizedAccountPlayerId}
          serverId={account.serverId || null}
          nickname={account.playerNickname}
          region={account.verifiedRegion}
          profile={account.verifiedProfile}
          compact
          singleLineWhenNoProfile={!account.verifiedProfile}
          changeOpen={editIdOpen}
          onToggleChange={() => {
            const nextOpen = !editIdOpen;
            setEditIdOpen(nextOpen);
            if (nextOpen) {
              setDraftValues(buildInitialFieldValues(account, primaryFieldKey, secondaryFieldKey));
            }
            setDraftDirty(false);
            onDraftChange(group.accountKey, null);
          }}
          changeLabel="Cambiar ID"
        />
      )}

      {showAccountInputs && (
        <div
          className={cn(
            'space-y-2',
            showVerifiedSummary && 'border-t border-white/5 pt-2.5'
          )}
        >
          {game && fields.length > 0 && !isSingleFieldForm ? (
            <>
              <PlayerFields
                fields={fields}
                values={draftValues}
                onChange={handleDraftFieldsChange}
                onBlur={() => {
                  if (!supportsVerification) commitDraftAccount();
                }}
                showErrors={Boolean(effectivePlayerId || effectiveServerId)}
                idPrefix={`cart-${group.gameId}-${accountIndex}`}
                isRobloxUser={isRobloxUser}
                isNumericGame={isNumericGame}
              />
              <div className="flex justify-end gap-2">
                {showVerifiedSummary && (
                  <Button
                    type="button"
                    size="sm"
                    variant="ghost"
                    className="h-10"
                    onClick={() => {
                      setEditIdOpen(false);
                      setDraftDirty(false);
                      setDraftValues(
                        buildInitialFieldValues(account, primaryFieldKey, secondaryFieldKey)
                      );
                      onDraftChange(group.accountKey, null);
                    }}
                  >
                    Cancelar
                  </Button>
                )}
                {supportsVerification ? (
                  <Button
                    type="button"
                    size="sm"
                    variant="outline"
                    loading={verifying}
                    onClick={handleVerifyPlayer}
                    className="h-10"
                    leftIcon={<BadgeCheck className="h-3.5 w-3.5" aria-hidden />}
                  >
                    Verificar
                  </Button>
                ) : (
                  draftDirty && (
                    <Button
                      type="button"
                      size="sm"
                      variant="outline"
                      className="h-10"
                      onClick={() => commitDraftAccount()}
                    >
                      Guardar ID
                    </Button>
                  )
                )}
              </div>
            </>
          ) : (
            <div className="flex items-end gap-2">
              <div className="min-w-0 flex-1">
                <Input
                  label={primaryField?.label || `ID de ${group.gameName}`}
                  placeholder={primaryField?.placeholder || 'Ej: 123456789'}
                  inputMode={primaryField?.type === 'number' || primaryNumeric ? 'numeric' : undefined}
                  value={singleInputValue}
                  onChange={(e) => {
                    const key = primaryField?.key ?? 'playerId';
                    const rawNext =
                      primaryField?.type === 'number'
                        ? onlyDigits(e.target.value)
                        : primaryNumeric
                          ? e.target.value.replace(/\s+/g, '')
                          : e.target.value;
                    const val = (
                      isRobloxUser ? normalizeRobloxUsername(rawNext) : rawNext
                    ).slice(0, 120);
                    handleDraftFieldsChange({ ...draftValues, [key]: val });
                  }}
                  onPaste={(e) => {
                    const pasted = e.clipboardData.getData('text');
                    if (!pasted) return;
                    e.preventDefault();
                    const key = primaryField?.key ?? 'playerId';
                    const input = e.currentTarget;
                    const start = input.selectionStart ?? singleInputValue.length;
                    const end = input.selectionEnd ?? singleInputValue.length;
                    const combined = `${singleInputValue.slice(0, start)}${pasted}${singleInputValue.slice(end)}`;
                    const normalized =
                      primaryField?.type === 'number'
                        ? onlyDigits(combined)
                        : isRobloxUser
                          ? normalizeRobloxUsername(combined).trim()
                          : normalizePlayerIdInput(combined, { numericOnly: primaryNumeric });
                    handleDraftFieldsChange({ ...draftValues, [key]: normalized.slice(0, 120) });
                  }}
                  onBlur={() => {
                    const key = primaryField?.key ?? 'playerId';
                    const normalized = isRobloxUser
                      ? normalizeRobloxUsername(singleInputValue).trim()
                      : normalizePlayerIdInput(singleInputValue, { numericOnly: primaryNumeric });
                    const nextValues =
                      normalized !== singleInputValue
                        ? { ...draftValues, [key]: normalized }
                        : draftValues;
                    if (normalized !== singleInputValue) {
                      setDraftValues(nextValues);
                    }
                    if (!supportsVerification) {
                      commitDraftAccount(nextValues);
                    }
                  }}
                />
              </div>
              {supportsVerification ? (
                <Button
                  type="button"
                  size="sm"
                  variant="outline"
                  loading={verifying}
                  onClick={handleVerifyPlayer}
                  className="h-11 shrink-0 px-3.5"
                  leftIcon={<BadgeCheck className="h-4 w-4" aria-hidden />}
                >
                  Verificar
                </Button>
              ) : (
                draftDirty && (
                  <Button
                    type="button"
                    size="sm"
                    variant="outline"
                    className="h-11 shrink-0 px-3.5"
                    onClick={() => commitDraftAccount()}
                  >
                    Guardar
                  </Button>
                )
              )}
            </div>
          )}
        </div>
      )}

      {showEmailField && (
        <Input
          label={anyRequiresEmail ? 'Correo de entrega' : 'Correo de entrega (opcional)'}
          type="email"
          placeholder="tucorreo@gmail.com"
          hint={
            anyRequiresEmail
              ? undefined
              : 'Opcional: te enviamos el código aquí además de tu orden'
          }
          error={
            optionalEmailInvalid
              ? 'Ingresa un correo electrónico válido o déjalo vacío.'
              : undefined
          }
          value={account.deliveryEmail}
          onChange={(e) => onUpdateAccount(group.accountKey, { deliveryEmail: e.target.value })}
        />
      )}

      {anyNeedsPhone && (
        <Input
          label="Teléfono / WhatsApp"
          type="tel"
          placeholder="0412-1234567"
          value={account.contactPhone}
          onChange={(e) => onUpdateAccount(group.accountKey, { contactPhone: e.target.value })}
        />
      )}

      {anyManual && (
        <Input
          label="Nota manual (opcional)"
          placeholder="Ej: perfil deseado o indicación para el asesor"
          value={account.manualData.nota ?? ''}
          onChange={(e) =>
            onUpdateAccount(group.accountKey, {
              manualData: { ...account.manualData, nota: e.target.value },
            })
          }
        />
      )}

      {/* Paquetes de esta cuenta (móvil: máx. 2 líneas sin borde anidado; escritorio: tarjeta limpia espaciosa) */}
      <ul className="divide-y divide-white/5 border-t border-white/5 lg:divide-base-600/70 lg:rounded-xl lg:border lg:border-base-600 lg:bg-base-900/40">
        {group.items.map((item) => {
          const isUnique = item.maxQuantity === 1;
          const lineUsd = item.unitPriceUsd * item.quantity;
          return (
            <li
              key={item.lineId}
              className="space-y-1.5 pt-2.5 first:pt-2.5 sm:pt-3 lg:flex lg:flex-wrap lg:items-center lg:justify-between lg:gap-3 lg:space-y-0 lg:p-3.5 lg:first:pt-3.5"
            >
              {/* Línea 1 (móvil) / columna izquierda (escritorio): Nombre + badges */}
              <div className="min-w-0 lg:flex-1">
                <div className="flex items-center gap-1.5">
                  {game && (() => {
                    const matchedProd = catalogQuery.data?.products?.find((p) => p.id === item.productId);
                    const visual = resolveProductCurrencyVisual(game, {
                      id: item.productId,
                      gameId: group.gameId,
                      name: item.productName,
                      kind: matchedProd?.kind,
                      imageUrl: matchedProd?.imageUrl,
                      subcategory: matchedProd?.subcategory,
                    });
                    return (
                      <CurrencyIcon
                        game={game}
                        visual={visual}
                        className={visual.badgeText ? 'h-4 rounded px-1 text-[8px]' : 'h-4 w-4 text-sm'}
                      />
                    );
                  })()}
                  <p className="min-w-0 flex-1 truncate text-sm font-semibold text-white lg:flex-none">
                    {item.productName}
                  </p>
                  <span
                    className={cn(
                      'shrink-0 rounded-full border px-2 py-0.5 text-[10px] font-semibold',
                      item.fulfillmentType === 'manual'
                        ? 'border-amber-500/30 bg-amber-500/15 text-amber-300'
                        : 'border-emerald-500/30 bg-emerald-500/15 text-emerald-300'
                    )}
                  >
                    {item.fulfillmentType === 'manual' ? 'Manual' : 'Auto'}
                  </span>
                  {isUnique && (
                    <span className="shrink-0 rounded-full border border-base-500 bg-base-700 px-1.5 py-0.5 text-[10px] font-semibold text-slate-300">
                      Máx. 1
                    </span>
                  )}
                </div>
                {isPubgWowProduct({ id: item.productId, gameId: group.gameId, name: item.productName }) && (
                  <p className="mt-0.5 break-words text-[11px] font-medium text-amber-300">
                    {PUBG_WOW_CHECKOUT_REMINDER}
                  </p>
                )}
                <p className="mt-0.5 hidden text-xs tabular text-slate-400 lg:block">
                  {formatUsd(item.unitPriceUsd)} c/u · {formatBs(toBs(lineUsd))}
                </p>
              </div>

              {/* Línea 2 (móvil) / columna derecha (escritorio): precio + cantidad + eliminar */}
              <div className="flex items-center justify-between gap-2 lg:justify-end">
                <p className="min-w-0 truncate whitespace-nowrap text-xs tabular text-slate-300 lg:hidden">
                  <span className="font-bold text-white">{formatUsd(lineUsd)}</span>
                  <span className="mx-1 text-slate-500">·</span>
                  <span className="text-slate-400">{formatBs(toBs(lineUsd))}</span>
                </p>

                <div className="flex shrink-0 items-center gap-1.5 lg:gap-2">
                  <div className="flex items-center gap-0.5 rounded-xl border border-base-600 bg-base-900 p-0.5 lg:gap-1 lg:bg-base-800">
                    <button
                      type="button"
                      onClick={() => onUpdateQty(item.lineId, item.quantity - 1)}
                      disabled={item.quantity <= 1}
                      className="flex h-8 w-8 items-center justify-center rounded-lg text-slate-300 transition hover:bg-base-700 disabled:opacity-30 lg:h-7 lg:w-7"
                      aria-label={`Quitar una unidad de ${item.productName}`}
                    >
                      <Minus className="h-3.5 w-3.5" aria-hidden />
                    </button>
                    <span className="w-5 text-center text-xs font-bold tabular text-white lg:w-6">
                      {item.quantity}
                    </span>
                    <button
                      type="button"
                      onClick={() => onUpdateQty(item.lineId, item.quantity + 1)}
                      disabled={item.quantity >= item.maxQuantity}
                      title={isUnique ? 'Máx. 1 unidad por orden' : undefined}
                      className="flex h-8 w-8 items-center justify-center rounded-lg text-slate-300 transition hover:bg-base-700 disabled:opacity-30 lg:h-7 lg:w-7"
                      aria-label={`Añadir una unidad de ${item.productName}`}
                    >
                      <Plus className="h-3.5 w-3.5" aria-hidden />
                    </button>
                  </div>

                  <span className="hidden min-w-[60px] text-right text-sm font-bold tabular text-white lg:inline">
                    {formatUsd(lineUsd)}
                  </span>

                  <button
                    type="button"
                    onClick={() => onRemove(item.lineId)}
                    className="flex h-9 w-9 items-center justify-center rounded-lg text-slate-400 transition hover:bg-red-500/10 hover:text-red-300 lg:h-8 lg:w-8"
                    aria-label={`Eliminar ${item.productName}`}
                  >
                    <Trash2 className="h-4 w-4" aria-hidden />
                  </button>
                </div>
              </div>
            </li>
          );
        })}
      </ul>
    </section>
  );
}

export function CartCheckoutPage() {
  useDocumentTitle('Checkout del carrito');
  const navigate = useNavigate();
  const [searchParams] = useSearchParams();
  const resumeOrderId = searchParams.get('orden') ?? undefined;

  const { user, signInWithGoogle } = useAuth();
  const { config, toBs } = useConfig();
  const wallet = useWallet();
  const cart = useCart();

  const createCartOrder = useCreateCartOrder();
  const cartPreview = useCartPricePreview();
  const resumeQuery = useOrder(resumeOrderId);

  const [orderData, setOrderData] = useState<CreateOrderResponse | null>(null);
  const [attempts, setAttempts] = useState(0);
  const [verifyError, setVerifyError] = useState<string | null>(null);
  const [timeoutPendingAt, setTimeoutPendingAt] = useState<number | null>(null);
  const [openOrdersVisible, setOpenOrdersVisible] = useState(false);

  const [couponInput, setCouponInput] = useState('');
  const [appliedCoupon, setAppliedCoupon] = useState('');
  const [creatorCode, setCreatorCode] = useState(() => readCreatorCode());
  const [paymentMethod, setPaymentMethod] = useState<'pagomovil_bdv' | 'transfer' | 'binance_pay'>(
    'pagomovil_bdv'
  );
  const [useWalletChecked, setUseWalletChecked] = useState(false);
  const [walletAmountUsd, setWalletAmountUsd] = useState<number | undefined>(undefined);
  const [customerNote, setCustomerNote] = useState('');
  const [extrasOpen, setExtrasOpen] = useState(() => Boolean(readCreatorCode()));
  const [preview, setPreview] = useState<PricePreview | null>(null);
  const [accountValidity, setAccountValidity] = useState<
    Record<string, { ok: boolean; reason: string | null }>
  >({});
  const draftsRef = useRef<Record<string, CartGameAccount>>({});

  const activeOrderId = orderData?.order.id ?? resumeOrderId;
  const verifyPayment = useVerifyPayment(activeOrderId);
  const cancelOrder = useCancelOrder();
  const setOrderPaymentMethod = useSetPaymentMethod(activeOrderId);
  const payWithWallet = usePayWithWallet(activeOrderId);
  const { holdStatus, holdMethod, finishWithHold, clearHold } = useOrderProcessingHold();

  const maxAttempts = config?.checkout.maxVerifyAttempts ?? 5;

  // Retomar una orden de carrito pendiente desde ?orden=
  useEffect(() => {
    if (!resumeOrderId || !resumeQuery.data || orderData) return;
    const { order, payment } = resumeQuery.data;
    if (['awaiting_payment', 'payment_rejected'].includes(order.status)) {
      setOrderData({ order, payment });
    } else {
      navigate(ROUTES.order(order.id), { replace: true });
    }
  }, [resumeOrderId, resumeQuery.data, orderData, navigate]);

  const groups = useMemo<Array<CartAccountGroup<CartItem>>>(
    () => groupCartItemsByAccount<CartItem>(cart.items),
    [cart.items]
  );

  const gameMeta = useMemo(() => {
    const counts = new Map<string, number>();
    for (const g of groups) {
      counts.set(g.gameId, (counts.get(g.gameId) ?? 0) + 1);
    }
    return {
      uniqueGames: counts.size,
      counts,
    };
  }, [groups]);

  // Limpia entradas obsoletas al eliminar o fusionar bloques de cuenta.
  useEffect(() => {
    const activeKeys = new Set(groups.map((g) => g.accountKey));
    for (const key of Object.keys(draftsRef.current)) {
      if (!activeKeys.has(key)) delete draftsRef.current[key];
    }
    setAccountValidity((prev) => {
      let changed = false;
      const next: Record<string, { ok: boolean; reason: string | null }> = {};
      for (const [k, v] of Object.entries(prev)) {
        if (activeKeys.has(k)) next[k] = v;
        else changed = true;
      }
      return changed ? next : prev;
    });
  }, [groups]);

  const handleValidityChange = useCallback(
    (accountKey: string, ok: boolean, reason: string | null) => {
      setAccountValidity((prev) => {
        if (prev[accountKey]?.ok === ok && prev[accountKey]?.reason === reason) return prev;
        return { ...prev, [accountKey]: { ok, reason } };
      });
    },
    []
  );

  const handleDraftChange = useCallback(
    (accountKey: string, draft: CartGameAccount | null) => {
      if (!draft) {
        delete draftsRef.current[accountKey];
      } else {
        draftsRef.current[accountKey] = draft;
      }
    },
    []
  );

  // Actualizar preview del servidor cuando cambia carrito, cupón, creador o saldo.
  useEffect(() => {
    if (!user || cart.items.length === 0 || orderData || resumeOrderId) {
      setPreview(null);
      return;
    }
    const timer = window.setTimeout(() => {
      cartPreview.mutate(
        {
          items: cart.items.map((item) => {
            const accKey = buildCartAccountKey(item);
            const effPlayerId = (
              draftsRef.current[accKey]?.playerId ??
              item.playerId ??
              ''
            ).trim();
            return {
              productId: item.productId,
              gameId: item.gameId,
              quantity: item.quantity,
              playerId: effPlayerId || null,
            };
          }),
          couponCode: appliedCoupon.trim() || null,
          creatorCode: creatorCode.trim() || null,
          useWallet: useWalletChecked,
          ...(useWalletChecked && walletAmountUsd !== undefined ? { walletAmountUsd } : {}),
        },
        {
          onSuccess: (data) => setPreview(data),
          onError: () => setPreview(null),
        }
      );
    }, 300);
    return () => window.clearTimeout(timer);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [
    user,
    cart.items,
    appliedCoupon,
    creatorCode,
    useWalletChecked,
    walletAmountUsd,
    orderData,
    resumeOrderId,
  ]);

  const invalidGameEntry = useMemo(() => {
    for (const group of groups) {
      const entry = accountValidity[group.accountKey];
      if (!entry || !entry.ok) {
        return entry?.reason ?? `Completa los datos requeridos para ${group.gameName}.`;
      }
    }
    return null;
  }, [groups, accountValidity]);

  const eligibleCouponGameLabel = useMemo(() => {
    if (!preview?.couponCode || !preview.eligibleCouponGameIds?.length) return null;
    if (preview.eligibleCouponGameIds.length >= gameMeta.uniqueGames) return null;
    const nameMap = new Map(groups.map((g) => [g.gameId, g.gameName]));
    return [...new Set(preview.eligibleCouponGameIds)]
      .map((gid) => nameMap.get(gid) ?? gid)
      .join(', ');
  }, [preview, groups, gameMeta.uniqueGames]);

  const handleSubmitOrder = () => {
    if (!user) {
      void signInWithGoogle().catch((err) => toast.error(errorMessage(err)));
      return;
    }
    if (invalidGameEntry) {
      toast.error(invalidGameEntry);
      return;
    }

    const resolveEffectiveAccount = (item: CartItem): CartGameAccount => {
      const accKey = buildCartAccountKey(item);
      const draft = draftsRef.current[accKey];
      if (draft) return draft;
      return {
        playerId: item.playerId ?? '',
        serverId: item.serverId ?? '',
        playerNickname: item.playerNickname ?? '',
        playerFields: item.playerFields ?? {},
        verified: item.verified === true,
        verifiedRegion: item.verifiedRegion ?? null,
        verifiedProfile: item.verifiedProfile ?? null,
        deliveryEmail: item.deliveryEmail ?? '',
        targetEmail: item.targetEmail ?? '',
        contactPhone: item.contactPhone ?? '',
        manualData: item.manualData ?? {},
      };
    };

    const firstAccountWithPhone = cart.items
      .map((item) => resolveEffectiveAccount(item).contactPhone?.trim() || '')
      .find(Boolean);
    const firstAccountWithEmail = cart.items
      .map((item) => resolveEffectiveAccount(item).deliveryEmail?.trim() || '')
      .find(Boolean);

    createCartOrder.mutate(
      {
        items: cart.items.map((item) => {
          const acc = resolveEffectiveAccount(item);
          const cleanedEntries = Object.entries(acc.manualData ?? {}).filter(
            ([, v]) => v.trim().length > 0
          );
          const manualData = cleanedEntries.length > 0 ? Object.fromEntries(cleanedEntries) : null;
          const playerId = acc.playerId.trim();
          const serverId = acc.serverId.trim();
          const playerNickname = acc.playerNickname.trim();
          const deliveryEmail = acc.deliveryEmail.trim();
          const contactPhone = acc.contactPhone.trim();
          return {
            gameId: item.gameId,
            productId: item.productId,
            quantity: item.quantity,
            ...(Object.keys(acc.playerFields ?? {}).length > 0
              ? { playerFields: acc.playerFields }
              : {}),
            ...(playerId ? { playerId } : {}),
            ...(serverId ? { serverId } : {}),
            ...(playerNickname ? { playerNickname } : {}),
            ...((item.requiresDeliveryEmail ||
              item.providerFamily === 'gift_card' ||
              item.providerFamily === 'game_key') &&
            deliveryEmail
              ? { deliveryEmail }
              : {}),
            ...(contactPhone ? { contactPhone } : {}),
            ...(manualData ? { manualData } : {}),
          };
        }),
        couponCode: (preview?.couponCode ?? appliedCoupon.trim()) || null,
        clientPlatform: 'web',
        creatorCode: creatorCode.trim() || null,
        paymentMethod,
        contactPhone: firstAccountWithPhone || null,
        deliveryEmail: firstAccountWithEmail || null,
        useWallet: useWalletChecked,
        ...(useWalletChecked && walletAmountUsd !== undefined ? { walletAmountUsd } : {}),
        customerNote: customerNote.trim() || null,
      },
      {
        onSuccess: (data) => {
          cart.clearCart();
          setOrderData(data);
          setAttempts(0);
          setVerifyError(null);
          navigate(`${ROUTES.cart}?orden=${data.order.id}`, { replace: true });

          if (data.payment.amountBs <= 0 || data.payment.amountUsd <= 0) {
            toast.success('¡Orden pagada con tus RefillCoins!');
            navigate(ROUTES.order(data.order.id), { replace: true });
          }
        },
        onError: (error) => {
          if (
            error instanceof ApiError &&
            (error.details as { code?: string } | undefined)?.code === 'too_many_open_orders'
          ) {
            setOpenOrdersVisible(true);
          } else {
            toast.error(errorMessage(error));
          }
        },
      }
    );
  };

  const handleVerify = (reference: string) => {
    setVerifyError(null);
    verifyPayment.mutate(reference, {
      onSuccess: (result) => {
        finishWithHold(result.order.status, () => {
          if (result.order.status === 'completed') {
            toast.success('¡Recarga entregada!');
          } else if (result.order.status === 'awaiting_manual') {
            toast.success('Pago verificado. Revisa el estado de tus ítems.');
          }
          navigate(ROUTES.order(result.order.id), { replace: true });
          scrollPageToTop();
        });
      },
      onError: (error) => {
        clearHold();
        if (isGatewayTimeout(error) && orderData) {
          toast('Tu pago está en proceso. Te avisamos aquí mismo en unos segundos.', {
            icon: '⏳',
          });
          navigate(ROUTES.order(orderData.order.id), { replace: true });
          scrollPageToTop();
          return;
        }
        setAttempts((c) => c + 1);
        const msg = errorMessage(error);
        setVerifyError(msg);
        const detalles = (error as ApiError)?.details ?? {};
        if (
          orderData &&
          (typeof detalles.expiresAt === 'number' || typeof detalles.paidBs === 'number')
        ) {
          setOrderData({
            ...orderData,
            payment: {
              ...orderData.payment,
              ...(typeof detalles.expiresAt === 'number' ? { expiresAt: detalles.expiresAt } : {}),
              ...(typeof detalles.paidBs === 'number' ? { paidBs: detalles.paidBs } : {}),
              ...(typeof detalles.pendingBs === 'number' ? { amountBs: detalles.pendingBs } : {}),
            },
          });
        }
        if (error instanceof ApiError && error.code === 'provider_error') {
          setTimeoutPendingAt(Date.now());
        }
        toast.error(msg);
      },
    });
  };

  const handleCancel = () => {
    if (!orderData) return;
    cancelOrder.mutate(orderData.order.id, {
      onSuccess: () => {
        toast.success('Orden cancelada.');
        navigate(ROUTES.orders);
      },
      onError: (err) => toast.error(errorMessage(err)),
    });
  };

  if (resumeOrderId && resumeQuery.isLoading && !orderData) {
    return <FullPageLoader label="Cargando tu orden…" />;
  }

  if (orderData) {
    return (
      <div className="mx-auto max-w-lg px-4 pb-10 pt-4">
        <Link
          to={ROUTES.order(orderData.order.id)}
          className="mb-4 inline-flex items-center gap-1 text-sm text-slate-400 transition hover:text-white"
        >
          <ChevronLeft className="h-4 w-4" aria-hidden />
          Ver detalle de la orden {orderData.order.code}
        </Link>
        <PaymentStep
          data={orderData}
          transferEnabled={config?.transfer?.enabled ?? false}
          binancePayEnabled={config?.binancePay?.enabled ?? false}
          walletEnabled={wallet.data?.enabled ?? false}
          walletBalanceUsd={wallet.data?.balanceUsd ?? 0}
          payingWithWallet={payWithWallet.isPending}
          onPayWithWallet={() =>
            payWithWallet.mutate(undefined, {
              onSuccess: (result) => {
                finishWithHold(
                  result.order.status,
                  () => {
                    toast.success('¡Pagado con RefillCoins!');
                    navigate(ROUTES.order(result.order.id), { replace: true });
                    scrollPageToTop();
                  },
                  'wallet'
                );
              },
              onError: (err) => {
                clearHold();
                toast.error(errorMessage(err));
              },
            })
          }
          switchingMethod={setOrderPaymentMethod.isPending}
          onMethodChange={(method) =>
            setOrderPaymentMethod.mutate(method, {
              onSuccess: (data) => setOrderData(data),
              onError: (err) => toast.error(errorMessage(err)),
            })
          }
          onVerify={handleVerify}
          verifying={verifyPayment.isPending}
          error={verifyError}
          onCancel={handleCancel}
          cancelling={cancelOrder.isPending}
          attemptsLeft={Math.max(0, maxAttempts - attempts)}
          timeoutPendingAt={timeoutPendingAt}
        />
        <OrderProcessingOverlay
          open={verifyPayment.isPending || payWithWallet.isPending || Boolean(holdStatus)}
          order={orderData.order}
          payment={orderData.payment}
          methodOverride={payWithWallet.isPending ? 'wallet' : holdMethod}
          statusOverride={holdStatus}
        />
      </div>
    );
  }

  if (cart.items.length === 0) {
    return (
      <div className="mx-auto max-w-2xl px-4 py-12">
        <EmptyState
          icon={<ShoppingCart className="h-7 w-7" aria-hidden />}
          title="Tu carrito está vacío"
          description="Explora el catálogo y agrega uno o varios productos para pagarlos en una sola orden."
          action={<ButtonLink to={ROUTES.home}>Explorar catálogo</ButtonLink>}
        />
      </div>
    );
  }

  const effectiveTotalUsd = preview?.totalUsd ?? cart.subtotalUsd;
  const effectiveDueUsd = preview?.amountDueUsd ?? effectiveTotalUsd;
  const effectiveBs = preview?.totalBs ?? toBs(effectiveDueUsd);

  const hasExtrasValue = Boolean(
    appliedCoupon.trim() || creatorCode.trim() || customerNote.trim() || preview?.couponCode
  );
  const showExtras = extrasOpen || hasExtrasValue;

  const paymentOptions: Array<{
    id: 'pagomovil_bdv' | 'transfer' | 'binance_pay';
    shortLabel: string;
    fullLabel: string;
  }> = [
    { id: 'pagomovil_bdv', shortLabel: 'Pago Móvil', fullLabel: 'Pago Móvil BDV' },
    ...(config?.transfer?.enabled
      ? [{ id: 'transfer' as const, shortLabel: 'Transferencia', fullLabel: 'Transferencia bancaria' }]
      : []),
    ...(config?.binancePay?.enabled
      ? [{ id: 'binance_pay' as const, shortLabel: 'Binance Pay', fullLabel: 'Binance Pay (USDT)' }]
      : []),
  ];

  const primaryTotalLabel =
    effectiveDueUsd <= 0
      ? 'Pagada con saldo'
      : paymentMethod === 'binance_pay'
        ? `${formatUsd(effectiveDueUsd)} USDT`
        : formatBs(effectiveBs);

  return (
    <div className="mx-auto max-w-5xl px-3 py-3 pb-24 sm:px-4 sm:py-5 lg:py-6 lg:pb-16">
      {/* Encabezado compacto en 1 sola fila */}
      <div className="mb-3 flex items-center justify-between gap-2 sm:mb-4 lg:mb-5">
        <div className="flex min-w-0 items-center gap-2.5 lg:gap-3">
          <span className="flex h-9 w-9 shrink-0 items-center justify-center rounded-xl bg-neon-red/15 text-neon-red sm:h-10 sm:w-10">
            <ShoppingCart className="h-4.5 w-4.5 sm:h-5 sm:w-5" aria-hidden />
          </span>
          <div className="min-w-0">
            <h1 className="truncate text-[1rem] font-bold leading-tight text-white sm:text-xl">
              Checkout del carrito
            </h1>
            <p className="text-xs text-slate-400 lg:text-sm">
              {cart.totalUnits}{' '}
              <span className="lg:hidden">{cart.totalUnits === 1 ? 'ítem' : 'ítems'}</span>
              <span className="hidden lg:inline">
                {cart.totalUnits === 1 ? 'unidad' : 'unidades'}
              </span>{' '}
              · {groups.length} {groups.length === 1 ? 'cuenta' : 'cuentas'}
              {gameMeta.uniqueGames > 1
                ? ` · ${gameMeta.uniqueGames} juegos`
                : groups.length > 1
                  ? ' · 1 juego'
                  : ''}
            </p>
          </div>
        </div>
        <Button
          type="button"
          variant="ghost"
          size="sm"
          className="h-9 shrink-0 px-2.5 text-xs text-slate-300 hover:text-red-300 lg:px-3 lg:text-sm"
          leftIcon={<Trash2 className="h-3.5 w-3.5 lg:h-4 lg:w-4" aria-hidden />}
          onClick={cart.clearCart}
        >
          Vaciar<span className="hidden lg:inline"> carrito</span>
        </Button>
      </div>

      {cart.isMixed && (
        <div className="mb-3 flex gap-2 rounded-xl border border-amber-500/30 bg-amber-500/10 p-2.5 text-xs text-amber-100 sm:mb-4 sm:p-3 sm:text-sm">
          <Info className="mt-0.5 h-4 w-4 shrink-0 text-amber-300" aria-hidden />
          <p>
            Los productos automáticos se entregan al instante al verificar tu pago; los manuales
            los completa nuestro equipo y podrás seguir cada ítem desde tu orden.
          </p>
        </div>
      )}

      <div className="grid gap-3 sm:gap-5 lg:grid-cols-[1fr_360px] lg:items-start">
        <div className="space-y-2.5 sm:space-y-4">
          {(() => {
            const seenByGame = new Map<string, number>();
            return groups.map((group) => {
              const nextIndex = (seenByGame.get(group.gameId) ?? 0) + 1;
              seenByGame.set(group.gameId, nextIndex);
              const gameAccountCount = gameMeta.counts.get(group.gameId) ?? 1;
              return (
                <CartGameCard
                  key={group.accountKey}
                  group={group}
                  accountIndex={nextIndex}
                  gameAccountCount={gameAccountCount}
                  onUpdateAccount={cart.updateAccountGroup}
                  onDraftChange={handleDraftChange}
                  onUpdateQty={cart.updateQuantity}
                  onRemove={cart.removeItem}
                  toBs={toBs}
                  onValidityChange={handleValidityChange}
                />
              );
            });
          })()}
        </div>

        {/* Resumen y pago */}
        <aside className="card space-y-3 p-3 sm:space-y-4 sm:p-4 lg:sticky lg:top-20 lg:p-5">
          {/* Usar text-[1rem] explícito para no colisionar con colors.base (#07070c) en modo oscuro. */}
          <h2 className="text-sm font-bold text-white lg:text-[1rem] lg:leading-6">
            Resumen de pago
          </h2>

          {/* Acordeón en móvil (< lg); siempre desplegado en escritorio (lg+) como en ba65bf1 */}
          <div className="rounded-xl border border-base-600 bg-base-900/50 lg:rounded-none lg:border-0 lg:bg-transparent">
            <button
              type="button"
              onClick={() => setExtrasOpen((prev) => !prev)}
              aria-expanded={showExtras}
              className="flex min-h-[42px] w-full items-center justify-between gap-2 px-3 py-2 text-left text-xs font-semibold text-slate-300 transition hover:text-white lg:hidden"
            >
              <span className="flex items-center gap-1.5 truncate">
                <Tag className="h-3.5 w-3.5 shrink-0 text-slate-400" aria-hidden />
                {preview?.couponCode
                  ? `Cupón ${preview.couponCode} aplicado`
                  : 'Cupón, creador o nota (opcional)'}
              </span>
              <ChevronDown
                className={cn(
                  'h-4 w-4 shrink-0 text-slate-400 transition-transform',
                  showExtras && 'rotate-180'
                )}
                aria-hidden
              />
            </button>

            <div
              className={cn(
                'space-y-2.5 border-t border-base-600/80 p-3 lg:block lg:space-y-4 lg:border-t-0 lg:p-0',
                !showExtras && 'hidden lg:block'
              )}
            >
              {config?.features.couponsEnabled !== false && (
                <div className="space-y-1">
                  <div className="flex items-end gap-2">
                    <div className="min-w-0 flex-1">
                      <Input
                        label="Cupón de descuento"
                        placeholder="EJ: FREEFIRE10"
                        value={couponInput}
                        onChange={(e) => setCouponInput(e.target.value.toUpperCase())}
                        leftIcon={<Tag className="h-4 w-4" aria-hidden />}
                      />
                    </div>
                    <Button
                      type="button"
                      variant="secondary"
                      className="h-11 shrink-0 px-3"
                      onClick={() => setAppliedCoupon(couponInput.trim().toUpperCase())}
                      loading={cartPreview.isPending}
                    >
                      Aplicar
                    </Button>
                  </div>
                  {preview?.couponCode && (
                    <p className="flex items-center gap-1.5 text-xs text-emerald-300">
                      <CheckCircle2 className="h-3.5 w-3.5 shrink-0" aria-hidden />
                      <span>
                        <strong>{preview.couponCode}</strong> aplicado
                        {eligibleCouponGameLabel ? ` solo a: ${eligibleCouponGameLabel}` : ''}.
                      </span>
                    </p>
                  )}
                  {preview?.couponError && (
                    <p className="text-xs text-red-400">{preview.couponError}</p>
                  )}
                </div>
              )}

              {config?.features.creatorsEnabled && (
                <Input
                  label="Código de creador (opcional)"
                  placeholder="Ej: REFILLPRO"
                  value={creatorCode}
                  onChange={(e) => setCreatorCode(e.target.value.toUpperCase())}
                  error={preview?.creatorError ?? undefined}
                />
              )}

              <Input
                label="Nota opcional"
                placeholder="Comentario para tu orden"
                value={customerNote}
                onChange={(e) => setCustomerNote(e.target.value)}
                maxLength={300}
              />
            </div>
          </div>

          {/* RefillCoins: compacto en móvil (< lg), normal en escritorio (lg+) */}
          {user && (
            <WalletMixControl
              compactMobileOnly
              walletEnabled={wallet.data?.enabled ?? false}
              walletBalanceUsd={wallet.data?.balanceUsd ?? 0}
              orderTotalUsd={effectiveTotalUsd}
              useWallet={useWalletChecked}
              onUseWalletChange={setUseWalletChecked}
              walletAmountUsd={walletAmountUsd}
              onWalletAmountUsdChange={setWalletAmountUsd}
              amountDueUsd={preview?.amountDueUsd}
            />
          )}

          {/* Métodos de pago en grilla compacta en móvil */}
          <div className="space-y-1.5">
            <p className="text-[11px] font-semibold uppercase tracking-wide text-slate-400">
              Método de pago
            </p>
            <div
              className={cn(
                'grid gap-1.5 sm:grid-cols-1',
                paymentOptions.length === 3
                  ? 'grid-cols-3'
                  : paymentOptions.length === 2
                    ? 'grid-cols-2'
                    : 'grid-cols-1'
              )}
            >
              {paymentOptions.map((option) => (
                <button
                  key={option.id}
                  type="button"
                  onClick={() => setPaymentMethod(option.id)}
                  className={cn(
                    'flex min-h-[44px] items-center justify-center rounded-xl border px-2 py-2 text-center text-xs font-semibold leading-tight transition sm:justify-start sm:px-3.5 sm:text-left sm:text-sm sm:font-medium',
                    paymentMethod === option.id
                      ? 'border-neon-red bg-neon-red/15 text-white'
                      : 'border-base-600 bg-base-900 text-slate-300 hover:border-base-500'
                  )}
                >
                  <span className="sm:hidden">{option.shortLabel}</span>
                  <span className="hidden sm:inline">{option.fullLabel}</span>
                </button>
              ))}
            </div>
          </div>

          {/* Desglose compacto */}
          <dl className="space-y-1 border-t border-white/5 pt-2.5 text-xs sm:space-y-1.5 sm:text-sm">
            <div className="flex justify-between gap-2">
              <dt className="text-slate-400">Subtotal</dt>
              <dd className="tabular text-white">
                {formatUsd(preview?.subtotalUsd ?? cart.subtotalUsd)}
              </dd>
            </div>
            {(preview?.discountUsd ?? 0) > 0 && (
              <div className="flex justify-between gap-2">
                <dt className="text-emerald-400">Descuento</dt>
                <dd className="tabular font-semibold text-emerald-400">
                  −{formatUsd(preview!.discountUsd)}
                </dd>
              </div>
            )}
            {preview &&
              (() => {
                const tierLabel = TIER_META[preview.tier]?.label ?? preview.tier;
                const b = preview.loyaltyBreakdown;
                const fmtPct = (v: number) => String(v).replace('.', ',');
                if (
                  b &&
                  b.directCount > 0 &&
                  b.otherCount > 0 &&
                  (b.directPercent > 0 || b.otherPercent > 0)
                ) {
                  return (
                    <p className="flex items-center gap-1 text-[11px] text-emerald-300">
                      <Sparkles className="h-3 w-3 shrink-0" aria-hidden />
                      Nivel {tierLabel}: −{fmtPct(b.directPercent)}% juegos · −
                      {fmtPct(b.otherPercent)}% otros.
                    </p>
                  );
                }
                if (b && b.otherCount > 0 && b.directCount === 0 && b.otherPercent > 0) {
                  return (
                    <p className="flex items-center gap-1 text-[11px] text-emerald-300">
                      <Sparkles className="h-3 w-3 shrink-0" aria-hidden />
                      Nivel {tierLabel}: −{fmtPct(b.otherPercent)}% Gift Cards y otros aplicado.
                    </p>
                  );
                }
                if (preview.tierPercent > 0) {
                  return (
                    <p className="flex items-center gap-1 text-[11px] text-emerald-300">
                      <Sparkles className="h-3 w-3 shrink-0" aria-hidden />
                      Nivel {tierLabel}: −{fmtPct(preview.tierPercent)}% juegos aplicado.
                    </p>
                  );
                }
                return null;
              })()}
            {(preview?.walletAppliedUsd ?? 0) > 0 && (
              <div className="flex justify-between gap-2">
                <dt className="text-amber-300">RefillCoins</dt>
                <dd className="tabular font-semibold text-amber-300">
                  −{formatUsd(preview!.walletAppliedUsd)}
                </dd>
              </div>
            )}
            <div className="flex items-baseline justify-between gap-2 border-t border-white/5 pt-2">
              <dt className="font-semibold text-white">Total a pagar</dt>
              <dd className="text-right">
                <span className="block text-lg font-extrabold tabular text-white sm:text-xl">
                  {primaryTotalLabel}
                </span>
                <span className="text-xs tabular text-slate-400">
                  {formatUsd(effectiveDueUsd)}
                  {cartPreview.isPending && (
                    <Loader2 className="ml-1 inline h-3 w-3 animate-spin" aria-hidden />
                  )}
                </span>
              </dd>
            </div>
          </dl>

          {/* CTA de escritorio */}
          <div className="hidden space-y-2 lg:block">
            <Button
              type="button"
              variant="primary"
              size="lg"
              fullWidth
              loading={createCartOrder.isPending}
              disabled={Boolean(user && invalidGameEntry)}
              onClick={handleSubmitOrder}
            >
              {user ? 'Confirmar y pagar' : 'Iniciar sesión para pagar'}
            </Button>
            {user && invalidGameEntry && (
              <p className="text-center text-xs text-amber-400">{invalidGameEntry}</p>
            )}
          </div>

          <p className="text-[11px] leading-snug text-slate-400 lg:rounded-xl lg:border lg:border-base-600 lg:bg-base-900/60 lg:px-3 lg:py-2.5 lg:leading-relaxed">
            ¿Recargas a varios IDs del mismo juego? Paga el total en un solo Pago Móvil y el vuelto
            queda en tus RefillCoins para la siguiente cuenta.
          </p>
        </aside>
      </div>

      {/* Barra fija inferior de pago en móvil (< lg), sobre BottomNav */}
      <div className="fixed inset-x-0 bottom-[calc(3.6rem+max(0.5rem,env(safe-area-inset-bottom,0px)))] z-40 border-t border-base-600 bg-base-900/95 px-3 py-2 backdrop-blur-lg lg:hidden">
        <div className="mx-auto flex max-w-5xl items-center justify-between gap-3">
          <div className="min-w-0">
            <p className="text-[10px] font-medium uppercase tracking-wide text-slate-400">Total</p>
            <p className="truncate whitespace-nowrap text-[1rem] font-extrabold leading-tight tabular text-white">
              {primaryTotalLabel}
            </p>
            <p className="truncate whitespace-nowrap text-[11px] tabular text-slate-400">
              {formatUsd(effectiveDueUsd)}
              {cartPreview.isPending && (
                <Loader2 className="ml-1 inline h-3 w-3 animate-spin" aria-hidden />
              )}
            </p>
          </div>
          <Button
            type="button"
            variant="primary"
            className="h-11 shrink-0 px-4 text-sm font-bold"
            loading={createCartOrder.isPending}
            disabled={Boolean(user && invalidGameEntry)}
            onClick={handleSubmitOrder}
          >
            {user ? 'Confirmar y pagar' : 'Entrar y pagar'}
          </Button>
        </div>
        {user && invalidGameEntry && (
          <p className="mt-1 truncate text-center text-[10px] text-amber-400">
            {invalidGameEntry}
          </p>
        )}
      </div>

      <OpenOrdersDialog
        open={openOrdersVisible}
        onClose={() => setOpenOrdersVisible(false)}
        onAllClosed={() => {
          setOpenOrdersVisible(false);
          handleSubmitOrder();
        }}
      />
    </div>
  );
}
