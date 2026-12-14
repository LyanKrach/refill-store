import type { ReactNode } from 'react';
import { AbsoluteFill } from 'remotion';
import { layout } from '../theme';

export const PhoneFrame: React.FC<{ children: ReactNode }> = ({ children }) => {
  return (
    <div
      style={{
        position: 'relative',
        width: layout.phoneWidth,
        height: layout.phoneHeight,
        borderRadius: 82,
        border: '2px solid rgba(255,0,0,0.85)',
        padding: 14,
        boxSizing: 'border-box',
        background: 'linear-gradient(155deg, #220707 0%, #050505 38%, #000000 100%)',
        boxShadow:
          '0 0 0 1px rgba(255,255,255,0.04), 0 0 70px rgba(255,0,0,0.32), 0 50px 110px rgba(0,0,0,0.9)',
      }}
    >
      <div
        style={{
          position: 'relative',
          width: layout.screenWidth,
          height: layout.screenHeight,
          borderRadius: 68,
          overflow: 'hidden',
          backgroundColor: '#000000',
          boxShadow: 'inset 0 0 40px rgba(0,0,0,0.85)',
        }}
      >
        {children}

        <AbsoluteFill
          style={{
            borderRadius: 68,
            boxShadow: 'inset 0 0 22px rgba(255,0,0,0.18)',
            pointerEvents: 'none',
          }}
        />
      </div>

      <div
        style={{
          position: 'absolute',
          right: -4,
          top: 250,
          width: 4,
          height: 96,
          borderRadius: 4,
          backgroundColor: 'rgba(255,0,0,0.7)',
        }}
      />
      <div
        style={{
          position: 'absolute',
          right: -4,
          top: 372,
          width: 4,
          height: 64,
          borderRadius: 4,
          backgroundColor: 'rgba(255,0,0,0.45)',
        }}
      />
      <div
        style={{
          position: 'absolute',
          left: -4,
          top: 280,
          width: 4,
          height: 120,
          borderRadius: 4,
          backgroundColor: 'rgba(255,0,0,0.55)',
        }}
      />
    </div>
  );
};
