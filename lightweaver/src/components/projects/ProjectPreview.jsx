import { pinTone } from '../layout/shared/gpioColors.js';

// A library row's picture of the piece: its lights as dots, coloured by the
// GPIO pin each strip plays on (the same hues as Layout). Drawn from the
// stored summary, so it costs nothing to show a long list.
export function ProjectPreview({ summary }) {
  const preview = summary?.preview;
  if (!preview?.groups?.length) {
    return <span className="project-preview is-empty" aria-hidden="true" />;
  }
  const radius = Math.max(0.6, Math.min(1.2, 80 / Math.max(1, summary.leds)));
  return (
    <svg className="project-preview" viewBox={`0 0 ${preview.w} ${preview.h}`} aria-hidden="true" focusable="false">
      {preview.groups.map(group => (
        <g key={group.pin} fill={group.pin >= 0 ? pinTone(group.pin, 0.8) : 'currentColor'}>
          {group.pts.split(' ').map(point => {
            const [x, y] = point.split(',');
            return <circle key={point} cx={x} cy={y} r={radius} />;
          })}
        </g>
      ))}
    </svg>
  );
}
