/**
 * Niveles de fidelidad y regla global de ganancia fija para productos no-directos.
 *
 * - Selector segmentado `Recargas directas` | `Otros productos`: mantiene una tabla
 *   limpia de 4 columnas (NIVEL | DESDE (USD) | DESCUENTO (%) | PERFIL) y conserva
 *   los cambios pendientes al alternar entre pestañas.
 * - Bajo `Otros productos`, incluye la tarjeta editable de ganancia fija por tramos
 *   en USD con vista previa en vivo y botón para recalcular el catálogo en lote.
 */
import { useEffect, useMemo, useState } from 'react';
import { Calculator, Info, RefreshCw, RotateCcw, Save, TrendingUp } from 'lucide-react';
import toast from 'react-hot-toast';
import {
  useAdminTiers,
  useRecalculateTiers,
  useRepriceNonDirectProducts,
  useSaveNonDirectPricing,
  useSaveTiers,
  type NonDirectRepriceResult,
  type TierRecalculation,
} from '@/hooks/useAdmin';
import { useDocumentTitle } from '@/hooks/useMisc';
import { Card } from '@/components/ui/Card';
import { Button } from '@/components/ui/Button';
import { Input } from '@/components/ui/Field';
import { ConfirmDialog } from '@/components/ui/Modal';
import { ErrorState, Skeleton } from '@/components/ui/Feedback';
import { TIER_META, formatUsd } from '@/lib/format';
import { cn, errorMessage } from '@/lib/utils';
import type { NonDirectPricingRule, TierDefinition } from '@/types/models';

type TierTab = 'direct' | 'other';

const DEFAULT_NON_DIRECT_RULE: NonDirectPricingRule = {
  enabled: true,
  underThresholdUsd: 5,
  underThresholdProfitUsd: 0.25,
  stepUsd: 5,
  midBaseProfitUsd: 0.5,
  midProfitPerStepUsd: 0.5,
  highThresholdUsd: 50,
  highProfitPerStepUsd: 0.5,
};

const PREVIEW_COSTS = [1, 3, 5, 10, 20, 30, 50, 100] as const;

interface TierDraft {
  tier: TierDefinition['tier'];
  label: string;
  minSpentUsd: string;
  discountPercent: string;
  otherProductsDiscountPercent: string;
  profile: string;
}

interface NonDirectRuleDraft {
  enabled: boolean;
  underThresholdUsd: string;
  underThresholdProfitUsd: string;
  stepUsd: string;
  midBaseProfitUsd: string;
  midProfitPerStepUsd: string;
  highThresholdUsd: string;
  highProfitPerStepUsd: string;
}

function toDraft(tiers: TierDefinition[]): TierDraft[] {
  return tiers.map((entry) => ({
    tier: entry.tier,
    label: entry.label,
    minSpentUsd: String(entry.minSpentUsd),
    discountPercent: String(entry.discountPercent),
    otherProductsDiscountPercent: String(entry.otherProductsDiscountPercent ?? 0),
    profile: entry.profile,
  }));
}

function toPayload(draft: TierDraft[]): TierDefinition[] {
  return draft.map((entry) => ({
    tier: entry.tier,
    label: entry.label.trim(),
    minSpentUsd: Number(entry.minSpentUsd) || 0,
    discountPercent: Number(entry.discountPercent) || 0,
    otherProductsDiscountPercent: Number(entry.otherProductsDiscountPercent) || 0,
    profile: entry.profile.trim(),
  }));
}

function toRuleDraft(rule?: NonDirectPricingRule): NonDirectRuleDraft {
  const src = rule ?? DEFAULT_NON_DIRECT_RULE;
  return {
    enabled: src.enabled,
    underThresholdUsd: String(src.underThresholdUsd),
    underThresholdProfitUsd: String(src.underThresholdProfitUsd),
    stepUsd: String(src.stepUsd),
    midBaseProfitUsd: String(src.midBaseProfitUsd),
    midProfitPerStepUsd: String(src.midProfitPerStepUsd),
    highThresholdUsd: String(src.highThresholdUsd),
    highProfitPerStepUsd: String(src.highProfitPerStepUsd),
  };
}

function toRulePayload(draft: NonDirectRuleDraft): NonDirectPricingRule {
  const num = (v: string) => {
    const parsed = Number(v);
    return Number.isFinite(parsed) && parsed >= 0 ? parsed : 0;
  };
  return {
    enabled: draft.enabled,
    underThresholdUsd: num(draft.underThresholdUsd),
    underThresholdProfitUsd: num(draft.underThresholdProfitUsd),
    stepUsd: num(draft.stepUsd),
    midBaseProfitUsd: num(draft.midBaseProfitUsd),
    midProfitPerStepUsd: num(draft.midProfitPerStepUsd),
    highThresholdUsd: num(draft.highThresholdUsd),
    highProfitPerStepUsd: num(draft.highProfitPerStepUsd),
  };
}

function calcPreviewProfit(costUsd: number, rule: NonDirectPricingRule): number {
  if (!rule.enabled || costUsd <= 0) return 0;
  if (costUsd < rule.underThresholdUsd) {
    return Math.round(rule.underThresholdProfitUsd * 100) / 100;
  }
  const step = rule.stepUsd > 0 ? rule.stepUsd : 5;
  const steps = Math.floor(Math.round((costUsd / step) * 1e6) / 1e6);
  if (costUsd < rule.highThresholdUsd) {
    return Math.round((rule.midBaseProfitUsd + rule.midProfitPerStepUsd * steps) * 100) / 100;
  }
  return Math.round(rule.highProfitPerStepUsd * steps * 100) / 100;
}

function validate(draft: TierDraft[]): Map<number, string> {
  const errors = new Map<number, string>();
  const rows = toPayload(draft);

  rows.forEach((row, index) => {
    if (!row.label) {
      errors.set(index, 'El nombre no puede quedar vacío.');
      return;
    }
    if (index === 0 && row.minSpentUsd !== 0) {
      errors.set(index, 'El primer nivel tiene que empezar en $0.');
      return;
    }
    if (index > 0) {
      const previous = rows[index - 1];
      if (row.minSpentUsd <= previous.minSpentUsd) {
        errors.set(index, `Tiene que exigir más de ${formatUsd(previous.minSpentUsd)} (${previous.label}).`);
        return;
      }
      if (row.discountPercent < previous.discountPercent) {
        errors.set(index, `Desc. juegos no puede ser menor que ${previous.label} (−${previous.discountPercent}%).`);
        return;
      }
      if (row.otherProductsDiscountPercent < previous.otherProductsDiscountPercent) {
        errors.set(
          index,
          `Desc. otros no puede ser menor que ${previous.label} (−${previous.otherProductsDiscountPercent}%).`
        );
        return;
      }
    }
    if (row.discountPercent < 0 || row.discountPercent > 100) {
      errors.set(index, 'El descuento de juegos va de 0% a 100%.');
      return;
    }
    if (row.otherProductsDiscountPercent < 0 || row.otherProductsDiscountPercent > 100) {
      errors.set(index, 'El descuento de otros productos va de 0% a 100%.');
    }
  });

  return errors;
}

function validateRule(rule: NonDirectPricingRule): string | null {
  if (rule.stepUsd <= 0) return 'El paso (stepUsd) debe ser mayor a $0.';
  if (rule.highThresholdUsd < rule.underThresholdUsd) {
    return 'El umbral alto debe ser mayor o igual al umbral bajo.';
  }
  return null;
}

function RecalculationReport({ result, applied }: { result: TierRecalculation; applied: boolean }) {
  if (result.changed.length === 0) {
    return (
      <p className="text-sm text-emerald-300">
        Los {result.total} perfiles ya tienen el nivel que les toca. No hay nada que cambiar.
      </p>
    );
  }

  const lose = result.changed.filter((entry) => entry.discountTo < entry.discountFrom);
  const gain = result.changed.filter((entry) => entry.discountTo > entry.discountFrom);

  return (
    <div className="space-y-3">
      <p className="text-sm text-slate-300">
        {applied ? 'Se actualizaron' : 'Se actualizarían'}{' '}
        <span className="font-bold text-white">{result.changed.length}</span> de {result.total} perfiles.{' '}
        <span className="text-emerald-300">{gain.length} suben de descuento</span>
        {' · '}
        <span className="text-amber-300">{lose.length} bajan</span>.
      </p>

      <ul className="max-h-64 space-y-1 overflow-y-auto rounded-xl border border-base-600 p-2">
        {result.changed.slice(0, 60).map((entry) => (
          <li key={entry.uid} className="flex items-center justify-between gap-3 px-1.5 py-1 text-xs">
            <span className="min-w-0 flex-1 truncate text-slate-300">{entry.email ?? entry.uid}</span>
            <span className="shrink-0 tabular text-slate-500">{formatUsd(entry.totalSpentUsd)}</span>
            <span className="shrink-0 tabular">
              <span className="text-slate-400">
                {entry.from ? TIER_META[entry.from].label : '—'} −{entry.discountFrom}%
              </span>
              <span className="mx-1 text-slate-600">→</span>
              <span
                className={cn(
                  'font-semibold',
                  entry.discountTo >= entry.discountFrom ? 'text-emerald-400' : 'text-amber-400'
                )}
              >
                {TIER_META[entry.to].label} −{entry.discountTo}%
              </span>
            </span>
          </li>
        ))}
      </ul>

      {result.changed.length > 60 && (
        <p className="text-xs text-slate-500">
          Se muestran los primeros 60 de {result.changed.length}.
        </p>
      )}
    </div>
  );
}

export function AdminTiers() {
  useDocumentTitle('Panel · Niveles');

  const tiers = useAdminTiers();
  const saveTiers = useSaveTiers();
  const saveRule = useSaveNonDirectPricing();
  const repriceNonDirect = useRepriceNonDirectProducts();
  const recalculate = useRecalculateTiers();

  const [activeTab, setActiveTab] = useState<TierTab>('direct');
  const [draft, setDraft] = useState<TierDraft[]>([]);
  const [ruleDraft, setRuleDraft] = useState<NonDirectRuleDraft>(() => toRuleDraft());
  const [repriceSummary, setRepriceSummary] = useState<NonDirectRepriceResult | null>(null);
  const [preview, setPreview] = useState<TierRecalculation | null>(null);
  const [confirmApply, setConfirmApply] = useState(false);

  const saved = tiers.data?.tiers;
  const savedRule = tiers.data?.nonDirectPricing ?? DEFAULT_NON_DIRECT_RULE;

  useEffect(() => {
    if (saved) setDraft(toDraft(saved));
  }, [saved]);

  useEffect(() => {
    if (tiers.data?.nonDirectPricing) {
      setRuleDraft(toRuleDraft(tiers.data.nonDirectPricing));
    }
  }, [tiers.data?.nonDirectPricing]);

  const errors = useMemo(() => validate(draft), [draft]);
  const rulePayload = useMemo(() => toRulePayload(ruleDraft), [ruleDraft]);
  const ruleError = useMemo(() => validateRule(rulePayload), [rulePayload]);

  const directDirty = useMemo(() => {
    if (!saved || draft.length === 0) return false;
    return draft.some((row, i) => Number(row.discountPercent) !== saved[i]?.discountPercent);
  }, [draft, saved]);

  const otherTiersDirty = useMemo(() => {
    if (!saved || draft.length === 0) return false;
    return draft.some(
      (row, i) =>
        Number(row.otherProductsDiscountPercent) !== (saved[i]?.otherProductsDiscountPercent ?? 0)
    );
  }, [draft, saved]);

  const ruleDirty = useMemo(() => {
    return JSON.stringify(rulePayload) !== JSON.stringify(savedRule);
  }, [rulePayload, savedRule]);

  const dirty = useMemo(() => {
    if (!saved || draft.length === 0) return false;
    return JSON.stringify(toPayload(draft)) !== JSON.stringify(saved);
  }, [draft, saved]);

  const update = (index: number, patch: Partial<TierDraft>) => {
    setDraft((current) => current.map((row, i) => (i === index ? { ...row, ...patch } : row)));
  };

  const updateRule = (patch: Partial<NonDirectRuleDraft>) => {
    setRuleDraft((current) => ({ ...current, ...patch }));
  };

  const save = () => {
    saveTiers.mutate(toPayload(draft), {
      onSuccess: () => {
        toast.success('Niveles guardados.');
        setPreview(null);
        recalculate.mutate(true, {
          onSuccess: (result) => {
            if (result.changed.length > 0) setPreview(result);
          },
        });
      },
      onError: (error) => toast.error(errorMessage(error)),
    });
  };

  const handleSaveRule = () => {
    if (ruleError) {
      toast.error(ruleError);
      return;
    }
    saveRule.mutate(rulePayload, {
      onSuccess: () => toast.success('Regla de ganancia fija guardada.'),
      onError: (error) => toast.error(errorMessage(error)),
    });
  };

  const handleSaveAndReprice = () => {
    if (ruleError) {
      toast.error(ruleError);
      return;
    }
    repriceNonDirect.mutate(
      { dryRun: false, rule: rulePayload },
      {
        onSuccess: (result) => {
          setRepriceSummary(result);
          toast.success(
            `Regla guardada: ${result.updated} SKUs actualizados en ${result.affectedGames} juegos.`
          );
        },
        onError: (error) => toast.error(errorMessage(error)),
      }
    );
  };

  if (tiers.isLoading) {
    return (
      <div className="space-y-3">
        <Skeleton className="h-24 rounded-2xl" />
        {[0, 1, 2, 3].map((index) => (
          <Skeleton key={index} className="h-20 rounded-2xl" />
        ))}
      </div>
    );
  }

  if (tiers.error) return <ErrorState message="No pudimos cargar los niveles." />;

  return (
    <div className="space-y-4">
      <div className="flex flex-wrap items-center justify-between gap-3">
        <div>
          <h1 className="text-2xl font-bold">Niveles</h1>
          <p className="text-sm text-slate-400">
            Descuentos por categoría y regla global de precios para productos no-directos
          </p>
        </div>

        <div className="flex gap-2">
          <Button
            variant="secondary"
            size="sm"
            leftIcon={<RotateCcw className="h-4 w-4" aria-hidden />}
            disabled={!dirty}
            onClick={() => saved && setDraft(toDraft(saved))}
          >
            Descartar
          </Button>
          <Button
            size="sm"
            leftIcon={<Save className="h-4 w-4" aria-hidden />}
            disabled={!dirty || errors.size > 0}
            loading={saveTiers.isPending}
            onClick={save}
          >
            Guardar
          </Button>
        </div>
      </div>

      <Card className="flex items-start gap-2.5 border-sky-500/25 bg-sky-500/5">
        <Info className="mt-0.5 h-4 w-4 shrink-0 text-sky-400" aria-hidden />
        <div className="text-xs leading-relaxed text-slate-300">
          {activeTab === 'direct' ? (
            <>
              <p>
                Estás editando los descuentos de <strong>juegos de recarga directa</strong> (Free
                Fire, Blood Strike, COD Mobile, etc.). Se suman al cupón si el cliente usa uno.
              </p>
              <p className="mt-1">
                Su cálculo de precio de venta (markup porcentual) se mantiene independiente y no se
                ve afectado por la regla global de otros productos.
              </p>
            </>
          ) : (
            <>
              <p>
                Estás editando los descuentos de <strong>otros productos</strong> (Gift Cards,
                pines, streaming, IA y suscripciones). Se suman al cupón si el cliente usa uno.
              </p>
              <p className="mt-1">
                Debajo de la tabla puedes configurar y recalcular la ganancia fija por tramos en USD
                que gobierna todos estos SKUs y los protege ante la sincronización del proveedor.
              </p>
            </>
          )}
        </div>
      </Card>

      <Card className="p-0">
        {/* Selector segmentado de categoría */}
        <div className="border-b border-base-600 px-4 py-3">
          <div className="inline-flex w-full rounded-xl border border-base-600 bg-base-900 p-1 sm:w-auto">
            <button
              type="button"
              onClick={() => setActiveTab('direct')}
              className={cn(
                'relative flex flex-1 items-center justify-center gap-2 rounded-lg px-3.5 py-2 text-xs font-semibold transition sm:flex-none',
                activeTab === 'direct'
                  ? 'bg-neon-red text-white shadow-sm'
                  : 'text-slate-400 hover:text-white'
              )}
            >
              <span>Recargas directas</span>
              {directDirty && (
                <span
                  className={cn(
                    'h-2 w-2 rounded-full',
                    activeTab === 'direct' ? 'bg-white' : 'bg-neon-red'
                  )}
                  aria-label="Cambios sin guardar"
                />
              )}
            </button>
            <button
              type="button"
              onClick={() => setActiveTab('other')}
              className={cn(
                'relative flex flex-1 items-center justify-center gap-2 rounded-lg px-3.5 py-2 text-xs font-semibold transition sm:flex-none',
                activeTab === 'other'
                  ? 'bg-neon-red text-white shadow-sm'
                  : 'text-slate-400 hover:text-white'
              )}
            >
              <span>Otros productos</span>
              {(otherTiersDirty || ruleDirty) && (
                <span
                  className={cn(
                    'h-2 w-2 rounded-full',
                    activeTab === 'other' ? 'bg-white' : 'bg-neon-red'
                  )}
                  aria-label="Cambios sin guardar"
                />
              )}
            </button>
          </div>
          <p className="mt-2 text-[11px] text-slate-400">
            El nombre, el umbral y el perfil aplican al nivel completo; solo el porcentaje cambia
            entre recargas directas y otros productos.
          </p>
        </div>

        {/* Encabezado limpio de 4 columnas en pantallas anchas */}
        <div className="hidden border-b border-base-600 px-4 py-2.5 text-[11px] font-bold uppercase tracking-wide text-slate-500 sm:grid sm:grid-cols-[minmax(0,1.4fr)_120px_130px_minmax(0,1.6fr)] sm:gap-3">
          <span>Nivel</span>
          <span>Desde (USD)</span>
          <span>Descuento (%)</span>
          <span>Perfil</span>
        </div>

        <ul>
          {draft.map((row, index) => {
            const meta = TIER_META[row.tier];
            const error = errors.get(index);
            const activePct =
              activeTab === 'direct' ? row.discountPercent : row.otherProductsDiscountPercent;

            return (
              <li
                key={row.tier}
                className={cn(
                  'border-b border-base-700 px-4 py-3 last:border-b-0',
                  error && 'bg-red-500/5'
                )}
              >
                <div className="sm:grid sm:grid-cols-[minmax(0,1.4fr)_120px_130px_minmax(0,1.6fr)] sm:items-center sm:gap-3">
                  <div className="flex items-center gap-2">
                    <span className="shrink-0 text-lg" aria-hidden>
                      {meta.icon}
                    </span>
                    <Input
                      value={row.label}
                      onChange={(event) => update(index, { label: event.target.value.slice(0, 24) })}
                      aria-label={`Nombre del nivel ${meta.label}`}
                    />
                  </div>

                  <div className="mt-2 sm:mt-0">
                    <p className="mb-1 text-[10px] font-semibold uppercase tracking-wide text-slate-500 sm:hidden">
                      Desde (USD)
                    </p>
                    <Input
                      type="number"
                      min={0}
                      step="1"
                      inputMode="decimal"
                      value={row.minSpentUsd}
                      disabled={index === 0}
                      onChange={(event) => update(index, { minSpentUsd: event.target.value })}
                      aria-label={`Gasto mínimo de ${meta.label}`}
                    />
                  </div>

                  <div className="mt-2 sm:mt-0">
                    <p className="mb-1 text-[10px] font-semibold uppercase tracking-wide text-slate-500 sm:hidden">
                      Descuento (%) · {activeTab === 'direct' ? 'Juegos' : 'Otros'}
                    </p>
                    <Input
                      type="number"
                      min={0}
                      max={100}
                      step="0.1"
                      inputMode="decimal"
                      value={activePct}
                      onChange={(event) =>
                        update(
                          index,
                          activeTab === 'direct'
                            ? { discountPercent: event.target.value }
                            : { otherProductsDiscountPercent: event.target.value }
                        )
                      }
                      aria-label={`Descuento ${activeTab === 'direct' ? 'en juegos' : 'en otros productos'} de ${meta.label}`}
                    />
                  </div>

                  <div className="mt-2 sm:mt-0">
                    <p className="mb-1 text-[10px] font-semibold uppercase tracking-wide text-slate-500 sm:hidden">
                      Perfil
                    </p>
                    <Input
                      value={row.profile}
                      onChange={(event) => update(index, { profile: event.target.value.slice(0, 80) })}
                      placeholder="Cómo se describe este nivel"
                      aria-label={`Perfil de ${meta.label}`}
                    />
                  </div>
                </div>

                {error && <p className="mt-1.5 text-xs font-medium text-red-300">{error}</p>}
              </li>
            );
          })}
        </ul>
      </Card>

      {/* Tarjeta de ganancia fija por tramos: solo visible en "Otros productos" */}
      {activeTab === 'other' && (
        <Card className="space-y-4 border-neon-red/25">
          <div className="flex flex-wrap items-start justify-between gap-3">
            <div className="min-w-0">
              <h2 className="flex items-center gap-2 text-sm font-semibold text-white">
                <Calculator className="h-4 w-4 text-neon-red" aria-hidden />
                Ganancia fija por tramos (Otros productos)
              </h2>
              <p className="mt-1 max-w-2xl text-xs leading-relaxed text-slate-400">
                Aplica a todo producto con <code className="text-slate-300">costUsd &gt; 0</code>{' '}
                que no sea juego de recarga directa (Gift Cards, pines, streaming, etc.). No afecta
                recargas directas ni overrides manuales bloqueados.
              </p>
            </div>

            <button
              type="button"
              role="switch"
              aria-checked={ruleDraft.enabled}
              onClick={() => updateRule({ enabled: !ruleDraft.enabled })}
              className="flex items-center gap-2.5 rounded-xl border border-base-600 bg-base-900 px-3 py-2 text-xs font-medium text-white transition hover:border-base-500"
            >
              <span>{ruleDraft.enabled ? 'Regla activa' : 'Regla inactiva'}</span>
              <span
                className={cn(
                  'relative inline-flex h-5 w-9 shrink-0 rounded-full transition-colors',
                  ruleDraft.enabled ? 'bg-emerald-500' : 'bg-base-600'
                )}
              >
                <span
                  className={cn(
                    'absolute top-0.5 h-4 w-4 rounded-full bg-white transition-transform',
                    ruleDraft.enabled ? 'translate-x-4' : 'translate-x-0.5'
                  )}
                />
              </span>
            </button>
          </div>

          <div className="grid grid-cols-1 gap-3 sm:grid-cols-2 lg:grid-cols-3">
            <div className="rounded-xl border border-base-600 bg-base-900/60 p-3 space-y-2">
              <p className="text-[11px] font-bold uppercase tracking-wide text-slate-400">
                Tramo bajo
              </p>
              <Input
                label="Costo menor a (USD)"
                type="number"
                min={0}
                step="0.5"
                inputMode="decimal"
                value={ruleDraft.underThresholdUsd}
                onChange={(e) => updateRule({ underThresholdUsd: e.target.value })}
              />
              <Input
                label="Ganancia fija (USD)"
                type="number"
                min={0}
                step="0.05"
                inputMode="decimal"
                value={ruleDraft.underThresholdProfitUsd}
                onChange={(e) => updateRule({ underThresholdProfitUsd: e.target.value })}
              />
            </div>

            <div className="rounded-xl border border-base-600 bg-base-900/60 p-3 space-y-2">
              <p className="text-[11px] font-bold uppercase tracking-wide text-slate-400">
                Tramo medio (${rulePayload.underThresholdUsd} a $
                {Math.max(0, rulePayload.highThresholdUsd - 0.01).toFixed(2)})
              </p>
              <Input
                label="Ganancia base (USD)"
                type="number"
                min={0}
                step="0.05"
                inputMode="decimal"
                value={ruleDraft.midBaseProfitUsd}
                onChange={(e) => updateRule({ midBaseProfitUsd: e.target.value })}
              />
              <div className="grid grid-cols-2 gap-2">
                <Input
                  label="Paso (USD)"
                  type="number"
                  min={0.5}
                  step="0.5"
                  inputMode="decimal"
                  value={ruleDraft.stepUsd}
                  onChange={(e) => updateRule({ stepUsd: e.target.value })}
                />
                <Input
                  label="Sumar / paso"
                  type="number"
                  min={0}
                  step="0.05"
                  inputMode="decimal"
                  value={ruleDraft.midProfitPerStepUsd}
                  onChange={(e) => updateRule({ midProfitPerStepUsd: e.target.value })}
                />
              </div>
            </div>

            <div className="rounded-xl border border-base-600 bg-base-900/60 p-3 space-y-2">
              <p className="text-[11px] font-bold uppercase tracking-wide text-slate-400">
                Tramo alto (≥ ${rulePayload.highThresholdUsd})
              </p>
              <Input
                label="Umbral alto (USD)"
                type="number"
                min={0}
                step="1"
                inputMode="decimal"
                value={ruleDraft.highThresholdUsd}
                onChange={(e) => updateRule({ highThresholdUsd: e.target.value })}
              />
              <Input
                label="Sumar por cada paso (USD)"
                type="number"
                min={0}
                step="0.05"
                inputMode="decimal"
                value={ruleDraft.highProfitPerStepUsd}
                onChange={(e) => updateRule({ highProfitPerStepUsd: e.target.value })}
              />
            </div>
          </div>

          {ruleError && <p className="text-xs font-medium text-red-300">{ruleError}</p>}

          {/* Vista previa compacta en vivo */}
          <div className="space-y-2">
            <p className="text-[11px] font-semibold uppercase tracking-wide text-slate-400">
              Vista previa en vivo
            </p>
            <div className="grid grid-cols-2 gap-2 sm:grid-cols-4 lg:grid-cols-8">
              {PREVIEW_COSTS.map((cost) => {
                const profit = calcPreviewProfit(cost, rulePayload);
                const price = Math.round((cost + profit) * 100) / 100;
                return (
                  <div
                    key={cost}
                    className="rounded-lg border border-base-600 bg-base-900 px-2.5 py-2 text-center"
                  >
                    <p className="text-[10px] font-semibold text-slate-400">Costo ${cost}</p>
                    <p className="text-xs font-bold tabular text-emerald-400">+${profit.toFixed(2)}</p>
                    <p className="text-[11px] tabular text-white">${price.toFixed(2)}</p>
                  </div>
                );
              })}
            </div>
          </div>

          <div className="flex flex-wrap items-center justify-end gap-2 border-t border-base-600 pt-3">
            <Button
              variant="secondary"
              size="sm"
              leftIcon={<RotateCcw className="h-4 w-4" aria-hidden />}
              disabled={!ruleDirty}
              onClick={() => setRuleDraft(toRuleDraft(savedRule))}
            >
              Revertir
            </Button>
            <Button
              variant="secondary"
              size="sm"
              leftIcon={<Save className="h-4 w-4" aria-hidden />}
              disabled={!ruleDirty || Boolean(ruleError)}
              loading={saveRule.isPending}
              onClick={handleSaveRule}
            >
              Guardar regla
            </Button>
            <Button
              size="sm"
              leftIcon={<RefreshCw className="h-4 w-4" aria-hidden />}
              disabled={Boolean(ruleError)}
              loading={repriceNonDirect.isPending}
              onClick={handleSaveAndReprice}
            >
              Guardar y recalcular catálogo
            </Button>
          </div>

          {repriceSummary && (
            <div className="rounded-xl border border-emerald-500/30 bg-emerald-500/5 p-3 text-xs text-slate-200">
              <p className="font-semibold text-emerald-300">
                Catálogo recalculado: {repriceSummary.updated} SKUs actualizados en{' '}
                {repriceSummary.affectedGames} juegos (de {repriceSummary.evaluated} evaluados
                {repriceSummary.skippedLocked > 0
                  ? ` · ${repriceSummary.skippedLocked} con override bloqueado`
                  : ''}
                ).
              </p>
            </div>
          )}
        </Card>
      )}

      <Card>
        <div className="flex flex-wrap items-start justify-between gap-3">
          <div className="min-w-0">
            <h2 className="flex items-center gap-2 text-sm font-semibold text-white">
              <TrendingUp className="h-4 w-4 text-neon-red" aria-hidden />
              Recalcular los niveles de todos
            </h2>
            <p className="mt-1 max-w-xl text-xs leading-relaxed text-slate-400">
              El nivel de cada cliente se guarda en su perfil y sólo se actualiza cuando compra. Si
              acabas de mover un umbral, corre esto para que el cambio le llegue a todos ahora
              mismo. Primero verás qué cambiaría, sin tocar nada.
            </p>
          </div>

          <Button
            variant="secondary"
            size="sm"
            leftIcon={<RefreshCw className="h-4 w-4" aria-hidden />}
            loading={recalculate.isPending}
            onClick={() =>
              recalculate.mutate(true, {
                onSuccess: (result) => {
                  setPreview(result);
                  if (result.changed.length === 0) toast.success('Todos los perfiles están al día.');
                },
                onError: (error) => toast.error(errorMessage(error)),
              })
            }
          >
            Ver qué cambiaría
          </Button>
        </div>

        {preview && (
          <div className="mt-4 border-t border-base-600 pt-4">
            <RecalculationReport result={preview} applied={false} />

            {preview.changed.length > 0 && (
              <Button
                size="sm"
                className="mt-3"
                leftIcon={<RefreshCw className="h-4 w-4" aria-hidden />}
                onClick={() => setConfirmApply(true)}
              >
                Aplicar a {preview.changed.length} perfil(es)
              </Button>
            )}
          </div>
        )}
      </Card>

      <ConfirmDialog
        open={confirmApply}
        onClose={() => setConfirmApply(false)}
        onConfirm={() => {
          recalculate.mutate(false, {
            onSuccess: (result) => {
              toast.success(`${result.changed.length} perfil(es) actualizados.`);
              setPreview(null);
              setConfirmApply(false);
            },
            onError: (error) => toast.error(errorMessage(error)),
          });
        }}
        title="Recalcular los niveles"
        message={
          preview
            ? `Se cambiará el nivel de ${preview.changed.length} perfil(es). ` +
              `${preview.changed.filter((e) => e.discountTo < e.discountFrom).length} de ellos ` +
              'pasarán a tener un descuento menor del que tienen hoy.'
            : ''
        }
        confirmLabel="Sí, recalcular"
        cancelLabel="Volver"
        loading={recalculate.isPending}
      />
    </div>
  );
}
