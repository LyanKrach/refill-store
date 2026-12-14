// refill-store/web/src/components/PlayerProfileCard.tsx
import React, { useEffect, useState } from 'react';

export interface EnrichedFreeFireProfile {
  uid: string;
  nickname: string;
  level: number | null;
  region: string | null;
  regionLabel: string;
  likes: number;
  rank: number | null;
  rankPoints: number | null;
  csRank: number | null;
  primeLevel: number | null;
  avatarId: number | null;
  avatarUrl: string | null;
  avatarFallbackUrl: string | null;
  createdAt: string | null;
  accountAgeLabel: string | null;
  lastLoginAt: string | null;
  lastLoginLabel: string | null;
  clan: { name: string; level: number | null } | null;
  pet: {
    id: number;
    level: number | null;
    imageUrl: string;
    fallbackUrl: string;
  } | null;
  signature: string | null;
}

interface PlayerProfileCardProps {
  uid: string;
  nickname: string;
  region?: string | null;
  profile?: EnrichedFreeFireProfile | null;
  onEdit?: () => void;
}

function SafeIcon({
  primaryUrl,
  fallbackUrl,
  alt,
  className,
  fallbackText,
}: {
  primaryUrl?: string | null;
  fallbackUrl?: string | null;
  alt: string;
  className: string;
  fallbackText: string;
}) {
  const [src, setSrc] = useState<string | null>(primaryUrl || fallbackUrl || null);

  useEffect(() => {
    setSrc(primaryUrl || fallbackUrl || null);
  }, [primaryUrl, fallbackUrl]);

  if (!src) {
    return (
      <div
        className={`${className} flex items-center justify-center bg-[#1b1b26] text-xs font-bold text-white/80`}
      >
        {fallbackText}
      </div>
    );
  }

  return (
    <img
      src={src}
      alt={alt}
      loading="lazy"
      className={`${className} object-cover`}
      onError={() => {
        if (src === primaryUrl && fallbackUrl) {
          setSrc(fallbackUrl);
        } else {
          setSrc(null);
        }
      }}
    />
  );
}

export const PlayerProfileCard: React.FC<PlayerProfileCardProps> = ({
  uid,
  nickname,
  region,
  profile,
  onEdit,
}) => {
  const displayName = profile?.nickname || nickname;
  const displayRegion = profile?.regionLabel || region || null;

  // Fallback limpio cuando el microservicio de perfil no responde
  if (!profile) {
    return (
      <div className="flex items-center justify-between gap-3 rounded-xl border border-emerald-500/35 bg-[#101018] px-3.5 py-2.5 text-white">
        <div className="min-w-0">
          <div className="flex items-center gap-1.5">
            <span className="inline-block h-2 w-2 rounded-full bg-emerald-400" />
            <span className="truncate text-sm font-bold text-emerald-300">
              {displayName}
            </span>
          </div>
          <div className="mt-0.5 flex items-center gap-2 text-xs text-white/65">
            <span>ID {uid}</span>
            {displayRegion && (
              <span className="rounded bg-white/10 px-1.5 py-0.5 text-[10px] font-semibold text-white/80">
                {displayRegion}
              </span>
            )}
          </div>
        </div>
        {onEdit && (
          <button
            type="button"
            onClick={onEdit}
            className="shrink-0 rounded-lg border border-white/15 bg-white/5 px-2.5 py-1 text-xs font-medium text-white/80 hover:bg-white/10"
          >
            Cambiar
          </button>
        )}
      </div>
    );
  }

  const formattedLikes = profile.likes > 0
    ? profile.likes.toLocaleString('es-VE')
    : null;

  return (
    <div className="rounded-xl border border-emerald-500/35 bg-gradient-to-b from-[#13131d] to-[#0b0b11] p-3 text-white shadow-lg">
      {/* Cabecera: Avatar + Nombre + Nivel + Región + Editar */}
      <div className="flex items-center gap-3">
        <div className="relative shrink-0">
          <SafeIcon
            primaryUrl={profile.avatarUrl}
            fallbackUrl={profile.avatarFallbackUrl}
            alt={displayName}
            fallbackText={displayName.slice(0, 2).toUpperCase()}
            className="h-12 w-12 rounded-xl border border-white/15 bg-[#181824]"
          />
          <span
            title="Jugador verificado"
            className="absolute -bottom-1 -right-1 flex h-4 w-4 items-center justify-center rounded-full bg-emerald-500 text-[10px] font-bold text-black ring-2 ring-[#0f0f17]"
          >
            ✓
          </span>
        </div>

        <div className="min-w-0 flex-1">
          <p className="text-[10px] font-semibold uppercase tracking-wider text-white/45">
            Jugador encontrado
          </p>
          <p className="truncate text-base font-extrabold leading-tight text-emerald-400">
            {displayName}
          </p>
          <div className="mt-1 flex flex-wrap items-center gap-1.5 text-[11px] text-white/75">
            <span className="font-mono text-white/85">ID {profile.uid}</span>
            {profile.level && (
              <span className="rounded bg-white/10 px-1.5 py-0.5 text-[10px] font-bold text-white">
                Nv {profile.level}
              </span>
            )}
            {displayRegion && (
              <span className="rounded border border-white/15 bg-white/5 px-1.5 py-0.5 text-[10px] font-semibold text-white/85">
                {displayRegion}
              </span>
            )}
          </div>
        </div>

        {onEdit && (
          <button
            type="button"
            onClick={onEdit}
            title="Cambiar ID"
            className="shrink-0 rounded-lg border border-white/15 bg-white/5 px-2.5 py-1.5 text-xs font-semibold text-white/80 hover:border-red-500/60 hover:text-white"
          >
            Editar
          </button>
        )}
      </div>

      {/* Separador + Antigüedad */}
      <div className="mt-2.5 flex items-center justify-between border-t border-white/10 pt-2 text-[11px] text-white/55">
        <span>Verifica que sea tu cuenta</span>
        {profile.accountAgeLabel && (
          <span>
            Creada <strong className="text-white/85">{profile.accountAgeLabel}</strong>
          </span>
        )}
      </div>

      {/* Chips (Clan, Prime, Rango, Likes) + Mascota */}
      <div className="mt-2 flex items-end justify-between gap-2">
        <div className="min-w-0 flex-1 space-y-1.5">
          <div className="flex flex-wrap items-center gap-1.5 text-[11px]">
            {profile.clan?.name && (
              <span className="max-w-[160px] truncate rounded-md border border-white/15 bg-white/5 px-2 py-0.5 font-medium text-white/90">
                🛡️ {profile.clan.name}
              </span>
            )}
            {profile.primeLevel && (
              <span className="rounded-md border border-amber-400/40 bg-amber-500/15 px-2 py-0.5 font-bold text-amber-300">
                👑 Prime {profile.primeLevel}
              </span>
            )}
            {profile.rank && (
              <span className="rounded-md border border-emerald-400/35 bg-emerald-500/15 px-2 py-0.5 font-semibold text-emerald-300">
                🏆 Rango {profile.rank}
              </span>
            )}
            {formattedLikes && (
              <span className="px-1 font-semibold text-rose-300">
                ♥ {formattedLikes}
              </span>
            )}
          </div>

          {profile.lastLoginLabel && (
            <p className="text-[11px] text-white/70">🕒 {profile.lastLoginLabel}</p>
          )}

          {profile.signature && (
            <p className="truncate text-[11px] italic text-white/50">
              “{profile.signature}”
            </p>
          )}
        </div>

        {profile.pet && (
          <div className="relative shrink-0 text-center">
            <SafeIcon
              primaryUrl={profile.pet.imageUrl}
              fallbackUrl={profile.pet.fallbackUrl}
              alt="Mascota"
              fallbackText="PET"
              className="h-11 w-11 rounded-lg border border-white/15 bg-[#181824]"
            />
            {profile.pet.level && (
              <span className="mt-0.5 block rounded bg-emerald-600/80 px-1 text-[9px] font-bold text-white">
                Nv {profile.pet.level}
              </span>
            )}
          </div>
        )}
      </div>
    </div>
  );
};