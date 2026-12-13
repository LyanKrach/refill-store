import React from 'react';
import { staticFile } from 'remotion';
import { PALETTE } from '../theme';

interface MaskedBrandProps {
  width: number;
  height: number;
  color?: string;
}

/**
 * Renderiza el emblema oficial de `public/brand/emblem-512.png` usando su canal alfa
 * como máscara pura, garantizando cumplimiento estricto de la paleta (#000000 / #FF0000 / #FFFFFF).
 */
export const BrandEmblemMask: React.FC<MaskedBrandProps> = ({
  width,
  height,
  color = PALETTE.red,
}) => {
  const src = staticFile('brand/emblem-512.png');

  return (
    <div
      style={{
        width,
        height,
        backgroundColor: color,
        WebkitMaskImage: `url(${src})`,
        maskImage: `url(${src})`,
        WebkitMaskSize: 'contain',
        maskSize: 'contain',
        WebkitMaskRepeat: 'no-repeat',
        maskRepeat: 'no-repeat',
        WebkitMaskPosition: 'center',
        maskPosition: 'center',
      }}
    />
  );
};

/**
 * Renderiza el wordmark oficial de `public/brand/wordmark-640.png` en color sólido estricto.
 */
export const BrandWordmarkMask: React.FC<MaskedBrandProps> = ({
  width,
  height,
  color = PALETTE.white,
}) => {
  const src = staticFile('brand/wordmark-640.png');

  return (
    <div
      style={{
        width,
        height,
        backgroundColor: color,
        WebkitMaskImage: `url(${src})`,
        maskImage: `url(${src})`,
        WebkitMaskSize: 'contain',
        maskSize: 'contain',
        WebkitMaskRepeat: 'no-repeat',
        maskRepeat: 'no-repeat',
        WebkitMaskPosition: 'center',
        maskPosition: 'center',
      }}
    />
  );
};

export const DiamondVectorIcon: React.FC<{
  size?: number;
  color?: string;
  accent?: string;
  broken?: boolean;
}> = ({ size = 84, color = PALETTE.white, accent = PALETTE.red, broken = false }) => {
  return (
    <svg width={size} height={size} viewBox="0 0 64 64" fill="none">
      <path
        d="M20 8H44L56 24L32 56L8 24L20 8Z"
        stroke={color}
        strokeWidth="3.2"
        strokeLinejoin="round"
        fill={broken ? PALETTE.black : PALETTE.redSoft}
      />
      <path d="M8 24H56" stroke={color} strokeWidth="2.8" />
      <path d="M20 8L24 24L32 56L40 24L44 8" stroke={accent} strokeWidth="2.4" strokeLinejoin="round" />
      {broken && (
        <path
          d="M14 50L50 14"
          stroke={PALETTE.red}
          strokeWidth="5"
          strokeLinecap="round"
        />
      )}
    </svg>
  );
};

export const CoinVectorIcon: React.FC<{
  size?: number;
  color?: string;
  accent?: string;
}> = ({ size = 84, color = PALETTE.white, accent = PALETTE.red }) => {
  return (
    <svg width={size} height={size} viewBox="0 0 64 64" fill="none">
      <circle cx="32" cy="32" r="24" stroke={color} strokeWidth="3.2" fill={PALETTE.black} />
      <circle cx="32" cy="32" r="17" stroke={accent} strokeWidth="2.5" />
      <path
        d="M32 20V44M26 26H36C38.2 26 40 27.6 40 29.5C40 31.4 38.2 33 36 33H28C25.8 33 24 34.6 24 36.5C24 38.4 25.8 40 28 40H38"
        stroke={color}
        strokeWidth="3"
        strokeLinecap="round"
      />
    </svg>
  );
};

export const BoltVectorIcon: React.FC<{ size?: number; color?: string }> = ({
  size = 40,
  color = PALETTE.red,
}) => (
  <svg width={size} height={size} viewBox="0 0 24 24" fill="none">
    <path
      d="M13 2L4 14H11L10 22L20 10H13L13 2Z"
      fill={color}
      stroke={color}
      strokeWidth="1.4"
      strokeLinejoin="round"
    />
  </svg>
);

export const CheckShieldIcon: React.FC<{ size?: number; color?: string }> = ({
  size = 44,
  color = PALETTE.red,
}) => (
  <svg width={size} height={size} viewBox="0 0 24 24" fill="none">
    <path
      d="M12 2L4 5.5V11.5C4 16.7 7.4 21.4 12 22.8C16.6 21.4 20 16.7 20 11.5V5.5L12 2Z"
      stroke={color}
      strokeWidth="2.2"
      fill={PALETTE.redSoft}
    />
    <path
      d="M8.5 12.2L11 14.7L15.8 9.6"
      stroke={PALETTE.white}
      strokeWidth="2.4"
      strokeLinecap="round"
      strokeLinejoin="round"
    />
  </svg>
);
