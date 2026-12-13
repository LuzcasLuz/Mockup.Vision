import { glyphs, type IconName } from '../design/icons';
import { designTokens } from '../design/tokens';

interface IconProps {
  name: IconName;
  size?: keyof typeof designTokens.glyph;
  className?: string;
}

/** The control supplies the accessible name, color, focus and hit area. */
export function Icon({ name, size = 'regular', className = '' }: IconProps) {
  const { box, stroke } = designTokens.glyph[size];
  return (
    <svg
      xmlns="http://www.w3.org/2000/svg"
      data-icon={name}
      aria-hidden="true"
      focusable="false"
      width={box}
      height={box}
      viewBox="0 0 24 24"
      fill="none"
      stroke="currentColor"
      strokeWidth={stroke}
      strokeLinecap="round"
      strokeLinejoin="round"
      className={`ui-glyph ${className}`}
    >
      {glyphs[name]}
    </svg>
  );
}
