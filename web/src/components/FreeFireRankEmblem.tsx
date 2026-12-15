// refill-store/web/src/components/FreeFireRankEmblem.tsx
import React from 'react';
import {
  RANK_TIER_STYLES,
  type FreeFireRankMode,
  type FreeFireRankTier,
} from '../lib/freeFireRanks';

interface FreeFireRankEmblemProps {
  tier: FreeFireRankTier;
  mode: FreeFireRankMode;
  className?: string;
}

export const FreeFireRankEmblem: React.FC<FreeFireRankEmblemProps> = ({
  tier,
  mode,
  className = 'h-3.5 w-3.5 shrink-0',
}) => {
  const style = RANK_TIER_STYLES[tier];
  const isHighTier =
    tier === 'heroic' || tier === 'master' || tier === 'grandmaster';
  const isDiamondOrPlat = tier === 'diamond' || tier === 'platinum';

  return (
    <svg
      viewBox="0 0 24 24"
      fill="none"
      aria-hidden="true"
      className={className}
    >
      {/* Alas laterales para ligas altas */}
      {isHighTier && (
        <>
          <path
            d="M4.5 7.5L1.5 9.2L3.8 12.2L5.5 11.5Z"
            fill={style.accentHex}
            fillOpacity={0.85}
          />
          <path
            d="M19.5 7.5L22.5 9.2L20.2 12.2L18.5 11.5Z"
            fill={style.accentHex}
            fillOpacity={0.85}
          />
        </>
      )}

      {/* Corona superior para Maestro / Gran Maestro */}
      {(tier === 'master' || tier === 'grandmaster') && (
        <path
          d="M8.5 4.8L10.2 2.4L12 4.2L13.8 2.4L15.5 4.8Z"
          fill={style.accentHex}
        />
      )}

      {/* Escudo principal */}
      <path
        d={
          mode === 'de'
            ? 'M12 3.2L19.2 6.2V12.5C19.2 16.9 16 19.8 12 21.6C8 19.8 4.8 16.9 4.8 12.5V6.2L12 3.2Z'
            : 'M12 2.8L18.8 5.6V12.2C18.8 16.5 15.8 19.6 12 21.5C8.2 19.6 5.2 16.5 5.2 12.2V5.6L12 2.8Z'
        }
        fill={style.secondaryHex}
        stroke={style.strokeHex}
        strokeWidth={1.5}
        strokeLinejoin="round"
      />

      {/* Faceta interior */}
      <path
        d="M12 5.4L16.5 7.4V12.1C16.5 15.1 14.4 17.4 12 18.8C9.6 17.4 7.5 15.1 7.5 12.1V7.4L12 5.4Z"
        fill={style.primaryHex}
        fillOpacity={0.92}
      />

      {/* Núcleo distintivo por liga */}
      {isHighTier ? (
        <path
          d="M12 7.6L13.3 10.4L16.3 10.8L14.1 12.9L14.6 15.9L12 14.4L9.4 15.9L9.9 12.9L7.7 10.8L10.7 10.4L12 7.6Z"
          fill={style.accentHex}
        />
      ) : isDiamondOrPlat ? (
        <path
          d="M12 7.6L15.4 12L12 16.4L8.6 12L12 7.6Z"
          fill={style.accentHex}
        />
      ) : (
        <path
          d="M9 11L12 8.2L15 11L12 13.8L9 11Z"
          fill={style.accentHex}
        />
      )}

      {/* Acento de modo DE (doble chevrón inferior) */}
      {mode === 'de' && !isHighTier && (
        <path
          d="M9.3 15.2L12 17L14.7 15.2"
          stroke={style.accentHex}
          strokeWidth={1.3}
          strokeLinecap="round"
          strokeLinejoin="round"
        />
      )}
    </svg>
  );
};
