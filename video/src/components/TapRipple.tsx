import { interpolate, useCurrentFrame } from 'remotion';
import { colors } from '../theme';

type TapRippleProps = {
  /** Position in screen percentage coordinates. */
  x: number;
  y: number;
  /** Frame of the clip when the finger lands. */
  start: number;
};

const Ring: React.FC<{ progress: number }> = ({ progress }) => (
  <div
    style={{
      position: 'absolute',
      inset: 0,
      borderRadius: '50%',
      border: `3px solid ${colors.accent}`,
      transform: `scale(${interpolate(progress, [0, 1], [0.45, 3.1])})`,
      opacity: interpolate(progress, [0, 0.15, 0.75, 1], [0, 0.85, 0.35, 0]),
    }}
  />
);

export const TapRipple: React.FC<TapRippleProps> = ({ x, y, start }) => {
  const frame = useCurrentFrame();
  const local = frame - start;

  if (local < 0 || local > 30) {
    return null;
  }

  const press = interpolate(local, [0, 4, 9, 18, 26], [0, 1, 1, 0.85, 0], {
    extrapolateLeft: 'clamp',
    extrapolateRight: 'clamp',
  });
  const dotScale = interpolate(local, [0, 5, 10, 24], [0.2, 1.05, 0.95, 0.75], {
    extrapolateLeft: 'clamp',
    extrapolateRight: 'clamp',
  });

  return (
    <div
      style={{
        position: 'absolute',
        left: `${x}%`,
        top: `${y}%`,
        width: 0,
        height: 0,
        zIndex: 30,
      }}
    >
      <div
        style={{
          position: 'absolute',
          left: -46,
          top: -46,
          width: 92,
          height: 92,
        }}
      >
        <Ring progress={interpolate(local, [0, 26], [0, 1], { extrapolateRight: 'clamp' })} />
      </div>
      <div
        style={{
          position: 'absolute',
          left: -46,
          top: -46,
          width: 92,
          height: 92,
        }}
      >
        <Ring
          progress={interpolate(local, [7, 30], [0, 1], {
            extrapolateLeft: 'clamp',
            extrapolateRight: 'clamp',
          })}
        />
      </div>
      <div
        style={{
          position: 'absolute',
          left: -15,
          top: -15,
          width: 30,
          height: 30,
          borderRadius: '50%',
          backgroundColor: colors.accent,
          transform: `scale(${dotScale})`,
          opacity: press,
          boxShadow: '0 0 24px rgba(255,0,0,0.9), 0 0 52px rgba(255,0,0,0.45)',
          border: '2px solid rgba(255,255,255,0.9)',
        }}
      />
    </div>
  );
};
