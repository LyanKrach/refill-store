// refill-store/web/src/components/PlayerProfileCard.tsx
import React, { useEffect, useState } from 'react';
import {
  RANK_TIER_STYLES,
  decodeBrRank,
  decodeDeRank,
} from '../lib/freeFireRanks';
import { FreeFireRankEmblem } from './FreeFireRankEmblem';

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
  csRankingPoints?: number | null;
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
  ownedLevelUpTiers?: number[];
}

interface PlayerProfileCardProps {
  uid: string;
  nickname: string;
  region?: string | null;
  profile?: EnrichedFreeFireProfile | null;
  onEdit?: () => void;
  className?: string;
  compact?: boolean;
}

function toRawGithubUrl(url: string): string | null {
  const match = url.match(/^https:\/\/cdn\.jsdelivr\.net\/gh\/([^/]+)\/([^@/]+)@([^/]+)\/(.+)$/);
  if (!match) return null;
  const [, owner, repo, ref, filePath] = match;
  return `https://raw.githubusercontent.com/${owner}/${repo}/${ref}/${filePath}`;
}

function buildIconCandidates(primaryUrl?: string | null, fallbackUrl?: string | null): string[] {
  const out: string[] = [];
  const push = (val: string | null | undefined) => {
    if (!val || typeof val !== 'string') return;
    if (!out.includes(val)) out.push(val);
  };
  // `cdn.jsdelivr.net` puede responder 403/CORP same-origin por reto de Cloudflare;
  // `raw.githubusercontent.com` sirve los mismos activos con `CORP: cross-origin`.
  if (primaryUrl) push(toRawGithubUrl(primaryUrl));
  push(primaryUrl);
  if (fallbackUrl) push(toRawGithubUrl(fallbackUrl));
  push(fallbackUrl);
  return out;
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
  const candidates = buildIconCandidates(primaryUrl, fallbackUrl);
  const candidatesKey = candidates.join('|');
  const [index, setIndex] = useState(0);

  useEffect(() => {
    setIndex(0);
  }, [candidatesKey]);

  const src = candidates[index] ?? null;

  if (!src) {
    return (
      <div
        className={`${className} flex items-center justify-center bg-base-700 text-xs font-bold text-slate-200`}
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
      referrerPolicy="no-referrer"
      className={`${className} object-cover`}
      onError={() => {
        setIndex((prev) => prev + 1);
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
  className = '',
  compact = false,
}) => {
  const displayName = profile?.nickname || nickname;
  const displayRegion = profile?.regionLabel || region || null;

  // Fallback limpio cuando el microservicio de perfil no responde (cuenta ya verificada por Central One)
  if (!profile) {
    return (
      <div
        className={`flex items-center justify-between gap-3 rounded-2xl border border-emerald-500/35 bg-gradient-to-b from-base-800 to-base-900 px-3.5 py-2.5 text-white shadow-[0_8px_24px_-14px_rgba(16,185,129,0.30)] ${className}`}
      >
        <div className="min-w-0">
          <div className="flex items-center gap-1.5">
            <svg
              aria-hidden="true"
              viewBox="0 0 20 20"
              fill="currentColor"
              className="h-4 w-4 shrink-0 text-emerald-400"
            >
              <path
                fillRule="evenodd"
                d="M10 18a8 8 0 100-16 8 8 0 000 16zm3.857-9.809a.75.75 0 00-1.214-.882l-3.483 4.79-1.88-1.88a.75.75 0 10-1.06 1.061l2.5 2.5a.75.75 0 001.137-.089l4-5.5z"
                clipRule="evenodd"
              />
            </svg>
            <span className="truncate text-sm font-bold text-white">
              {displayName}
            </span>
            <span className="shrink-0 rounded-full border border-emerald-500/35 bg-emerald-500/15 px-2 py-0.5 text-[10px] font-semibold text-emerald-300">
              Verificado
            </span>
          </div>
          <div className="mt-0.5 flex items-center gap-2 text-xs text-slate-400">
            <span className="font-mono">ID {uid}</span>
            {displayRegion && (
              <span className="rounded border border-base-500 bg-base-800 px-1.5 py-0.5 text-[10px] font-semibold text-slate-200">
                {displayRegion}
              </span>
            )}
          </div>
        </div>
        {onEdit && (
          <button
            type="button"
            onClick={onEdit}
            className="shrink-0 rounded-lg border border-base-500 bg-base-800 px-2.5 py-1 text-xs font-medium text-slate-200 transition hover:border-emerald-400/60 hover:text-white"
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
  const brRank = decodeBrRank(profile.rank, profile.rankPoints);
  const deRank = decodeDeRank(profile.csRank, profile.csRankingPoints);

  return (
    <div
      className={`rounded-2xl border border-neon-red/35 bg-gradient-to-b from-base-800 via-base-900 to-base-900 ${compact ? 'p-2.5 lg:p-3.5' : 'p-3.5'} text-white shadow-[0_10px_28px_-14px_rgba(240,48,48,0.35)] ${className}`}
    >
      {/* Cabecera: Avatar + Nombre + Nivel + Región + Editar */}
      <div className={`flex items-center ${compact ? 'gap-2.5 lg:gap-3' : 'gap-3'}`}>
        <div className="relative shrink-0">
          <SafeIcon
            primaryUrl={profile.avatarUrl}
            fallbackUrl={profile.avatarFallbackUrl}
            alt={displayName}
            fallbackText={displayName.slice(0, 2).toUpperCase()}
            className={`${compact ? 'h-10 w-10 lg:h-12 lg:w-12' : 'h-12 w-12'} rounded-xl border border-neon-red/40 bg-base-700`}
          />
          <span
            title="Jugador verificado"
            className="absolute -bottom-1 -right-1 flex h-4 w-4 items-center justify-center rounded-full bg-brand-gradient text-[10px] font-bold text-white ring-2 ring-base-900"
          >
            ✓
          </span>
        </div>

        <div className="min-w-0 flex-1">
          <p className="text-[10px] font-bold uppercase tracking-wider text-neon-crimson">
            Jugador verificado
          </p>
          <p className={`truncate ${compact ? 'text-sm lg:text-[1rem] lg:leading-tight' : 'text-[1rem]'} font-extrabold leading-tight text-white`}>
            {displayName}
          </p>
          <div className="mt-1 flex flex-wrap items-center gap-1.5 text-[11px] text-slate-300">
            <span className="font-mono text-slate-300">ID {profile.uid}</span>
            {profile.level && (
              <span className="rounded border border-neon-red/30 bg-neon-red/15 px-1.5 py-0.5 text-[10px] font-bold text-red-200">
                Nv {profile.level}
              </span>
            )}
            {displayRegion && (
              <span className="rounded border border-base-500 bg-base-800 px-1.5 py-0.5 text-[10px] font-semibold text-slate-200">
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
            className="shrink-0 rounded-lg border border-base-500 bg-base-800 px-2.5 py-1.5 text-xs font-semibold text-slate-200 transition hover:border-neon-red/60 hover:text-white"
          >
            Editar
          </button>
        )}
      </div>

      {/* Separador + Antigüedad */}
      <div className={`${compact ? 'mt-2 pt-1.5 lg:mt-2.5 lg:pt-2' : 'mt-2.5 pt-2'} flex flex-wrap items-center justify-between gap-2 border-t border-base-600/80 text-[11px] text-slate-400`}>
        <span>Verifica que sea tu cuenta</span>
        {profile.accountAgeLabel && (
          <span>
            Creada <strong className="text-slate-200">{profile.accountAgeLabel}</strong>
          </span>
        )}
      </div>

      {/* Chips (Clan, Prime, Rango, Likes) + Mascota */}
      <div className={`${compact ? 'mt-2 gap-2 lg:mt-2.5 lg:gap-2.5' : 'mt-2.5 gap-2.5'} flex items-end justify-between`}>
        <div className="min-w-0 flex-1 space-y-1.5">
          <div className="flex flex-wrap items-center gap-1.5 text-[11px]">
            {profile.clan?.name && (
              <span className="max-w-[170px] truncate rounded-md border border-base-500 bg-base-800/90 px-2 py-0.5 font-medium text-slate-200">
                🛡️ {profile.clan.name}
              </span>
            )}
            {profile.primeLevel != null && profile.primeLevel > 0 && (
              <span className="rounded-md border border-amber-400/35 bg-amber-500/15 px-2 py-0.5 font-bold text-amber-300">
                👑 Prime {profile.primeLevel}
              </span>
            )}
            {brRank && (
              <span
                title={brRank.tooltip}
                className={`inline-flex items-center gap-1 rounded-md border px-2 py-0.5 font-semibold ${RANK_TIER_STYLES[brRank.tier].pillClassName}`}
              >
                <FreeFireRankEmblem tier={brRank.tier} mode="br" />
                <span>{brRank.shortBadgeLabel}</span>
              </span>
            )}
            {deRank && (
              <span
                title={deRank.tooltip}
                className={`inline-flex items-center gap-1 rounded-md border px-2 py-0.5 font-semibold ${RANK_TIER_STYLES[deRank.tier].pillClassName}`}
              >
                <FreeFireRankEmblem tier={deRank.tier} mode="de" />
                <span>{deRank.shortBadgeLabel}</span>
              </span>
            )}
            {formattedLikes && (
              <span className="px-1 font-semibold text-neon-crimson">
                ♥ {formattedLikes}
              </span>
            )}
          </div>

          {profile.lastLoginLabel && (
            <p className="text-[11px] text-slate-300">🕒 {profile.lastLoginLabel}</p>
          )}

          {profile.signature && (
            <p className="line-clamp-2 text-[11px] italic text-slate-400">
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
              className={`${compact ? 'h-10 w-10 lg:h-11 lg:w-11' : 'h-11 w-11'} rounded-lg border border-base-500 bg-base-800`}
            />
            {profile.pet.level != null && profile.pet.level > 0 && (
              <span className="mt-0.5 block rounded bg-neon-red/90 px-1 text-[9px] font-bold text-white">
                Nv {profile.pet.level}
              </span>
            )}
          </div>
        )}
      </div>
    </div>
  );
};