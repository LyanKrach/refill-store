/**
 * Formulario de los datos que pide cada juego.
 *
 * Antes esto era un único `<input>` de ID incrustado en dos pantallas. Dejó de
 * servir en cuanto entró Mobile Legends, que necesita ID **y** Zone ID: sin el
 * segundo el proveedor rechaza la recarga. Y los juegos que se entregan a mano
 * (Roblox, CoD Mobile) piden correo y contraseña, que ni siquiera son números.
 *
 * El juego declara sus campos y esta pieza los pinta; nada aquí conoce ningún
 * juego en concreto.
 */
import { useEffect, useMemo, useState } from 'react';
import { AlertTriangle, BadgeCheck, Gamepad2, HelpCircle, KeyRound, Mail, MapPin } from 'lucide-react';
import { motion } from 'framer-motion';
import { Button } from '@/components/ui/Button';
import { Input, Select } from '@/components/ui/Field';
import { Modal } from '@/components/ui/Modal';
import { onlyDigits } from '@/lib/utils';
import { isNumericPlayerIdField, normalizePlayerIdInput } from '@/lib/playerId';
import { DEFAULT_PLAYER_FIELD, type Game, type PlayerField } from '@/types/models';
import { resolvePlayerValidationCategory } from './validation';

const ID_KEYS = new Set([
  'player_id',
  'game_user_id',
  'user_id',
  'uid',
  'account_id',
  'character_id',
  'open_id',
  'role_id',
  'playerid',
  'userid',
]);

const SERVER_KEYS = new Set([
  'server_id',
  'zone_id',
  'game_zone_id',
  'server',
  'zone',
  'game_server_id',
  'region',
  'serverid',
  'zoneid',
]);

export function isRobloxUserGame(game: Pick<Game, 'id' | 'name'> | null | undefined): boolean {
  if (!game) return false;
  const id = game.id?.toLowerCase() ?? '';
  const name = game.name?.toLowerCase() ?? '';
  return (
    (id.includes('roblox') && id.includes('usuario')) ||
    (name.includes('roblox') && name.includes('usuario'))
  );
}

/** Elimina espacios iniciales y cualquier `@` al comienzo del usuario de Roblox. */
export function normalizeRobloxUsername(raw: string): string {
  return raw.replace(/^\s*@+/, '').replace(/^@+/, '');
}

const ROBLOX_USERNAME_PLACEHOLDER = 'Ej.: Builderman (sin @)';

function isRobloxUsernameField(field: PlayerField, isRobloxUser: boolean): boolean {
  if (isRobloxUser && field.key === 'player_id') return true;
  const label = (field.label || '').trim();
  return /^usuario\s+de\s+roblox$/i.test(label) || /^username\s+roblox$/i.test(label);
}

/** Campos del juego, con respaldo para documentos antiguos sin `playerFields`. */
export function gameFields(game: Game | null | undefined): PlayerField[] {
  if (!game) return [DEFAULT_PLAYER_FIELD];

  const declared = Array.isArray(game.playerFields) ? game.playerFields : [];

  const isBs =
    game.id === 'blood-strike' ||
    game.id?.includes('blood-strike') ||
    game.id?.includes('bloodstrike') ||
    game.name?.toLowerCase().includes('blood strike') ||
    game.shortName?.toLowerCase().includes('blood strike');

  if (isBs) {
    const first = declared[0];
    return [
      {
        key: first?.key || 'game_user_id',
        label: first?.label || 'ID de jugador',
        pattern: first?.pattern || '^\\d{1,30}$',
        help: first?.help || 'El ID de Blood Strike tiene entre 8 y 12 dígitos, sólo números.',
        placeholder: first?.placeholder || 'Ej: 3363122817',
        type: 'text',
        providerField: 'player_id',
        required: true,
        sensitive: false,
      },
    ];
  }

  const robloxUserGame = isRobloxUserGame(game);

  // Deduplicación universal: jamás pedir dos veces el ID de jugador
  // ni dos veces el servidor/zona en ningún juego del catálogo.
  let seenId = false;
  let seenServer = false;
  const sanitizedDeclared: PlayerField[] = [];
  for (const rawField of declared) {
    let f = rawField;
    const rawLabel = (f.label || '').trim();
    const isRobloxUsername =
      (robloxUserGame && f.key === 'player_id') || /^username\s+roblox$/i.test(rawLabel);
    const isRoblox2Fa =
      (robloxUserGame && f.key === 'additional_information') || /verifikasi\s+2\s+langkah/i.test(rawLabel);

    if (isRobloxUsername) {
      f = {
        ...f,
        label: /^username\s+roblox$/i.test(rawLabel) || !rawLabel ? 'Usuario de Roblox' : rawLabel,
        placeholder: ROBLOX_USERNAME_PLACEHOLDER,
        pattern: !f.pattern || f.pattern === '^\\d{1,30}$' ? '^[A-Za-z0-9_.]{3,30}$' : f.pattern,
        type: 'text',
      };
    } else if (isRoblox2Fa) {
      f = {
        ...f,
        label: /verifikasi\s+2\s+langkah/i.test(rawLabel) || !rawLabel ? '¿Verificación en 2 pasos activa?' : rawLabel,
        placeholder: !f.placeholder || /verifikasi\s+2\s+langkah/i.test(f.placeholder.trim()) ? 'Selecciona una opción' : f.placeholder,
        options: Array.isArray(f.options)
          ? f.options.map((opt) => ({
              value: opt.value,
              label:
                opt.value.toLowerCase() === 'si' || /s[ií]\s*\/\s*yes/i.test(opt.label)
                  ? 'Sí, la tengo activa'
                  : opt.label,
            }))
          : f.options,
      };
    }

    const key = (f.key || '').toLowerCase();
    const norm = (f.label || '').trim().toLowerCase();
    const isId =
      ID_KEYS.has(key) ||
      norm.includes('id de jugador') ||
      norm.includes('id del jugador') ||
      norm === 'player id' ||
      norm === 'user id' ||
      norm === 'uid';
    const isServer =
      SERVER_KEYS.has(key) ||
      norm.includes('servidor / zone id') ||
      norm.includes('zone id');

    if (isId) {
      if (seenId) continue;
      seenId = true;
    } else if (isServer) {
      if (seenServer) continue;
      seenServer = true;
    }
    sanitizedDeclared.push(f);
  }

  // Los juegos de Central One traen sus campos de `target_schema` (claves,
  // etiquetas y listas de servidores reales): forzar aquí el par User ID /
  // Zone ID de MLBB los pisaría con claves que el proveedor no pide.
  const validation =
    game.provider === 'centralone' && sanitizedDeclared.length > 0 ? null : resolvePlayerValidationCategory(game);
  if (
    validation?.categoryId === 'mobile_legends' ||
    validation?.categoryId === 'magic_chess_gogo_global' ||
    validation?.categoryId === 'magic_chess_gogo_ru'
  ) {
    const first = sanitizedDeclared[0];
    const second = sanitizedDeclared[1];
    return [
      {
        key: first?.key || 'player_id',
        label: 'User ID',
        pattern: first?.pattern || '^\\d{6,12}$',
        help: first?.help || 'Tu User ID del juego.',
        placeholder: first?.placeholder || 'Ej: 123456789',
        type: first?.type || 'number',
        providerField: first?.providerField || 'player_id',
        required: true,
        sensitive: false,
      },
      {
        key: second?.key || 'server_id',
        label: 'Zone ID',
        pattern: second?.pattern || '^\\d{3,6}$',
        help: second?.help || 'El Zone ID es el número entre paréntesis.',
        placeholder: second?.placeholder || 'Ej: 2345',
        type: second?.type || 'number',
        providerField: second?.providerField || 'player_id2',
        required: true,
        sensitive: false,
      },
      ...sanitizedDeclared.slice(2),
    ];
  }

  if (sanitizedDeclared.length > 0) return sanitizedDeclared;

  return [
    {
      ...DEFAULT_PLAYER_FIELD,
      label: game.playerIdLabel || DEFAULT_PLAYER_FIELD.label,
      pattern: game.playerIdPattern || DEFAULT_PLAYER_FIELD.pattern,
      help: game.playerIdHelp || DEFAULT_PLAYER_FIELD.help,
    },
  ];
}

function compile(pattern: string): RegExp {
  try {
    return new RegExp(pattern);
  } catch {
    return /^\d{8,12}$/;
  }
}

/** Opciones de un campo `select`; vacío si el campo no es una lista cerrada. */
export function fieldOptions(field: PlayerField): Array<{ value: string; label: string }> {
  if (field.type !== 'select' || !Array.isArray(field.options)) return [];
  return field.options.filter((option) => option && typeof option.value === 'string' && option.value);
}

/**
 * Traduce lo que escribió el cliente al `value` de una opción.
 *
 * En el chatbot no hay desplegable: el cliente escribe «Brasil» o «br». Se
 * acepta la etiqueta o el valor sin distinguir mayúsculas; lo que no coincide
 * se devuelve tal cual para que la validación lo rechace.
 */
export function normalizeFieldValue(field: PlayerField, raw: string): string {
  const value = raw.trim();
  const options = fieldOptions(field);
  if (options.length === 0 || !value) return value;
  const lower = value.toLowerCase();
  const match = options.find(
    (option) => option.value.toLowerCase() === lower || option.label.trim().toLowerCase() === lower
  );
  return match ? match.value : value;
}

/** `true` si el valor cumple el campo: patrón y, si es lista, una opción válida. */
function valueIsValid(field: PlayerField, value: string): boolean {
  const options = fieldOptions(field);
  // Una lista cerrada manda sobre el patrón: el proveedor sólo acepta esos valores.
  if (options.length > 0) return options.some((option) => option.value === value);
  return compile(field.pattern).test(value);
}

/** `true` si todos los campos obligatorios están completos y bien formados. */
export function fieldsAreValid(fields: PlayerField[], values: Record<string, string>): boolean {
  return fields.every((field) => {
    const value = (values[field.key] ?? '').trim();
    if (!value) return !field.required;
    return valueIsValid(field, value);
  });
}

/** Campos con valor, listos para mandar a la API. */
export function cleanValues(
  fields: PlayerField[],
  values: Record<string, string>
): Record<string, string> {
  const out: Record<string, string> = {};
  for (const field of fields) {
    const value = (values[field.key] ?? '').trim();
    if (value) out[field.key] = value;
  }
  return out;
}

function iconFor(field: PlayerField) {
  if (field.type === 'password') return <KeyRound className="h-4 w-4" aria-hidden />;
  if (field.type === 'email') return <Mail className="h-4 w-4" aria-hidden />;
  if (field.providerField === 'player_id2') return <MapPin className="h-4 w-4" aria-hidden />;
  return <Gamepad2 className="h-4 w-4" aria-hidden />;
}

interface PlayerFieldsProps {
  fields: PlayerField[];
  values: Record<string, string>;
  onChange: (values: Record<string, string>) => void;
  /** Muestra los errores aunque el campo no se haya tocado todavía. */
  showErrors: boolean;
  onBlur?: () => void;
  /** Prefijo del `id` del input, para poder enfocarlo desde fuera. */
  idPrefix?: string;
  /** Activa ayudas específicas de Roblox por usuario (botón `?` de 2FA). */
  isRobloxUser?: boolean;
  /** Indica si el juego usa IDs numéricos sin espacios válidos (Free Fire, PUBG, MLBB, etc.). */
  isNumericGame?: boolean;
}

export function PlayerFields({
  fields,
  values,
  onChange,
  showErrors,
  onBlur,
  idPrefix = 'campo',
  isRobloxUser = false,
  isNumericGame = false,
}: PlayerFieldsProps) {
  const [twoFaHelpOpen, setTwoFaHelpOpen] = useState(false);

  useEffect(() => {
    if (!isRobloxUser) setTwoFaHelpOpen(false);
  }, [isRobloxUser]);

  const patterns = useMemo(
    () => Object.fromEntries(fields.map((field) => [field.key, compile(field.pattern)])),
    [fields]
  );

  return (
    <>
      <div className={fields.length > 1 ? 'grid gap-3 sm:grid-cols-2' : 'space-y-3'}>
        {fields.map((field) => {
          const value = values[field.key] ?? '';
          const options = fieldOptions(field);

          if (options.length > 0) {
            // Lista cerrada (servidor/región de Central One): un desplegable evita
            // que el cliente escriba un valor que el proveedor rechazaría.
            const known = options.some((option) => option.value === value);
            const showRoblox2FaHelp = isRobloxUser && field.key === 'additional_information';

            return (
              <Select
                key={field.key}
                id={`${idPrefix}-${field.key}`}
                label={field.label}
                labelAction={
                  showRoblox2FaHelp ? (
                    <button
                      type="button"
                      onClick={() => setTwoFaHelpOpen(true)}
                      aria-label="Cómo activar la verificación en 2 pasos"
                      className="relative inline-flex h-5 w-5 shrink-0 items-center justify-center rounded-full border border-base-500 bg-base-800 text-slate-300 transition before:absolute before:-inset-2 before:content-[''] hover:border-neon-crimson/60 hover:bg-base-700 hover:text-white focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-neon-red/60"
                    >
                      <HelpCircle className="h-3.5 w-3.5" aria-hidden />
                    </button>
                  ) : undefined
                }
                options={options}
                placeholder={
                  field.placeholder ||
                  (field.label.startsWith('¿') ? 'Selecciona una opción' : `Elige ${field.label.toLowerCase()}`)
                }
                value={known ? value : ''}
                onChange={(event) => onChange({ ...values, [field.key]: event.target.value })}
                onBlur={onBlur}
                error={showErrors && field.required && !known ? field.help : null}
              />
            );
          }

          const robloxUsername = isRobloxUsernameField(field, isRobloxUser);
          const isNumericField = isNumericPlayerIdField(field, { isRobloxUser, isNumericGame });
          const trimmed = (
            robloxUsername
              ? normalizeRobloxUsername(value)
              : normalizePlayerIdInput(value, { numericOnly: isNumericField })
          ).trim();
          const valid = trimmed.length > 0 && patterns[field.key].test(trimmed);
          const invalid = trimmed.length > 0 && !valid;

          return (
            <Input
              key={field.key}
              id={`${idPrefix}-${field.key}`}
              label={fields.length > 1 ? field.label : undefined}
              type={field.type === 'password' ? 'password' : 'text'}
              inputMode={field.type === 'number' || isNumericField ? 'numeric' : field.type === 'email' ? 'email' : 'text'}
              autoComplete={field.type === 'password' ? 'new-password' : 'off'}
              placeholder={robloxUsername ? ROBLOX_USERNAME_PLACEHOLDER : field.placeholder || field.label}
              value={value}
              onChange={(event) => {
                // Los identificadores se conservan como texto: convertirlos a
                // number pierde precisión en IDs largos, y un límite fijo puede
                // recortar IDs válidos (por ejemplo, los de Delta Force).
                const rawNext =
                  field.type === 'number'
                    ? onlyDigits(event.target.value)
                    : isNumericField
                      ? event.target.value.replace(/\s+/g, '')
                      : event.target.value;
                const next = (robloxUsername ? normalizeRobloxUsername(rawNext) : rawNext).slice(0, 120);
                onChange({ ...values, [field.key]: next });
              }}
              onPaste={(event) => {
                if (field.type === 'password') return;
                const pasted = event.clipboardData.getData('text');
                if (!pasted) return;
                event.preventDefault();
                const input = event.currentTarget;
                const start = input.selectionStart ?? value.length;
                const end = input.selectionEnd ?? value.length;
                const combined = `${value.slice(0, start)}${pasted}${value.slice(end)}`;
                const normalizedRaw =
                  field.type === 'number'
                    ? onlyDigits(combined)
                    : robloxUsername
                      ? normalizeRobloxUsername(combined).trim()
                      : normalizePlayerIdInput(combined, { numericOnly: isNumericField });
                onChange({ ...values, [field.key]: normalizedRaw.slice(0, 120) });
              }}
              onBlur={() => {
                if (field.type !== 'password') {
                  const normalized = robloxUsername
                    ? normalizeRobloxUsername(value).trim()
                    : normalizePlayerIdInput(value, { numericOnly: isNumericField });
                  if (normalized !== value) {
                    onChange({ ...values, [field.key]: normalized });
                  }
                }
                onBlur?.();
              }}
              onFocus={(event) => {
                if (typeof window !== 'undefined' && window.innerWidth < 768) {
                  const target = event.currentTarget;
                  window.setTimeout(() => {
                    target.scrollIntoView({ behavior: 'smooth', block: 'center' });
                  }, 180);
                }
              }}
              leftIcon={iconFor(field)}
              error={(showErrors || invalid) && invalid ? field.help : null}
              className={
                fields.length === 1
                  ? 'pr-12 text-lg font-semibold tracking-wide text-white max-sm:py-2.5 max-sm:text-[16px]'
                  : 'pr-12 text-white'
              }
              rightSlot={
                valid && field.type !== 'password' ? (
                  <motion.span
                    initial={{ scale: 0 }}
                    animate={{ scale: 1 }}
                    className="flex h-8 w-8 items-center justify-center rounded-lg bg-emerald-500/15 text-emerald-400"
                  >
                    <BadgeCheck className="h-4 w-4" aria-hidden />
                  </motion.span>
                ) : null
              }
            />
          );
        })}
      </div>

      {isRobloxUser && (
        <Modal
          open={twoFaHelpOpen}
          onClose={() => setTwoFaHelpOpen(false)}
          title="¿Cómo activar la verificación en 2 pasos (2FA)?"
          size="sm"
          footer={
            <Button
              type="button"
              variant="secondary"
              className="w-full"
              onClick={() => setTwoFaHelpOpen(false)}
            >
              Entendido
            </Button>
          }
        >
          <div className="mb-4 flex items-start gap-2 rounded-xl border border-amber-500/40 bg-amber-500/10 px-3.5 py-2.5 text-xs leading-relaxed text-amber-200">
            <AlertTriangle className="mt-0.5 h-4 w-4 shrink-0 text-amber-400" aria-hidden />
            <span>
              Sin la verificación en 2 pasos activa, los Robux no llegan o llegan incompletos.
            </span>
          </div>
          <ol className="space-y-3">
            <li className="flex gap-3">
              <span className="flex h-6 w-6 shrink-0 items-center justify-center rounded-full bg-neon-red/20 text-xs font-bold text-neon-crimson">
                1
              </span>
              <span className="text-sm text-slate-300">
                Entra a Roblox y ve a{' '}
                <strong className="font-semibold text-white">
                  Configuración → Seguridad → Verificación en 2 pasos
                </strong>
                .
              </span>
            </li>
            <li className="flex gap-3">
              <span className="flex h-6 w-6 shrink-0 items-center justify-center rounded-full bg-neon-red/20 text-xs font-bold text-neon-crimson">
                2
              </span>
              <span className="text-sm text-slate-300">
                Actívala con tu <strong className="font-semibold text-white">correo electrónico</strong> o con una{' '}
                <strong className="font-semibold text-white">app de autenticación</strong>.
              </span>
            </li>
            <li className="flex gap-3">
              <span className="flex h-6 w-6 shrink-0 items-center justify-center rounded-full bg-neon-red/20 text-xs font-bold text-neon-crimson">
                3
              </span>
              <span className="text-sm text-slate-300">
                Hazlo <strong className="font-semibold text-white">antes de comprar</strong>, no después.
              </span>
            </li>
          </ol>
        </Modal>
      )}
    </>
  );
}
