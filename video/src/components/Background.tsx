import { AbsoluteFill, interpolate, useCurrentFrame, useVideoConfig } from 'remotion';
import { colors } from '../theme';

export const Background: React.FC = () => {
  const frame = useCurrentFrame();
  const { durationInFrames } = useVideoConfig();

  const scanY = interpolate(frame, [0, durationInFrames], [-200, 2100]);
  const pulse = 0.5 + 0.5 * Math.sin(frame / 42);

  return (
    <AbsoluteFill style={{ backgroundColor: colors.bg }}>
      <AbsoluteFill
        style={{
          backgroundImage:
            'linear-gradient(rgba(255,0,0,0.055) 1px, transparent 1px), linear-gradient(90deg, rgba(255,0,0,0.055) 1px, transparent 1px)',
          backgroundSize: '90px 90px',
          maskImage: 'radial-gradient(circle at 50% 42%, black 0%, transparent 72%)',
          WebkitMaskImage: 'radial-gradient(circle at 50% 42%, black 0%, transparent 72%)',
        }}
      />

      <div
        style={{
          position: 'absolute',
          width: 1100,
          height: 1100,
          left: -420,
          top: -420,
          borderRadius: '50%',
          background: 'radial-gradient(circle, rgba(255,0,0,0.20) 0%, rgba(255,0,0,0) 65%)',
          opacity: 0.55 + pulse * 0.25,
        }}
      />
      <div
        style={{
          position: 'absolute',
          width: 900,
          height: 900,
          right: -420,
          bottom: -260,
          borderRadius: '50%',
          background: 'radial-gradient(circle, rgba(255,0,0,0.16) 0%, rgba(255,0,0,0) 68%)',
          opacity: 0.65,
        }}
      />

      <div
        style={{
          position: 'absolute',
          left: 0,
          right: 0,
          top: scanY,
          height: 2,
          background:
            'linear-gradient(90deg, rgba(255,0,0,0) 0%, rgba(255,0,0,0.55) 50%, rgba(255,0,0,0) 100%)',
          opacity: 0.4,
        }}
      />

      <AbsoluteFill
        style={{
          boxShadow: 'inset 0 0 220px rgba(0,0,0,0.95)',
          pointerEvents: 'none',
        }}
      />
    </AbsoluteFill>
  );
};
