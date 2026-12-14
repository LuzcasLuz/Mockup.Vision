import { useEffect, useId, useLayoutEffect, useRef, useState } from 'react';
import { motion, useReducedMotion } from 'motion/react';
import { examples } from '../../examples';
import { MATCH_CUT_OUT, SNAP_LAYOUT } from '../motionConfig';
import { LoadingView } from '../ui/DeferredView';

interface Props {
  disabled: boolean;
  opening?: string;
  onOpen: (id: string) => void;
}

export function ExampleStack({ disabled, opening, onOpen }: Props) {
  const [expanded, setExpanded] = useState(false);
  const reduced = useReducedMotion();
  const groupId = useId();
  const stack = useRef<HTMLDivElement>(null);
  const trigger = useRef<HTMLButtonElement>(null);
  const first = useRef<HTMLButtonElement>(null);
  const keyboard = useRef(false);

  useLayoutEffect(() => {
    if (!keyboard.current) return;
    const target = expanded ? first : trigger;
    target.current?.focus({ preventScroll: true });
    keyboard.current = false;
  }, [expanded]);

  useEffect(() => {
    if (!expanded || opening) return;
    const dismiss = (event: Event) => {
      if (!stack.current?.contains(event.target as Node)) setExpanded(false);
    };
    const escape = (event: KeyboardEvent) => {
      if (event.key !== 'Escape') return;
      keyboard.current = true;
      setExpanded(false);
    };
    document.addEventListener('pointerdown', dismiss, true);
    document.addEventListener('focusin', dismiss);
    document.addEventListener('keydown', escape);
    return () => {
      document.removeEventListener('pointerdown', dismiss, true);
      document.removeEventListener('focusin', dismiss);
      document.removeEventListener('keydown', escape);
    };
  }, [expanded, opening]);

  return (
    <div className="home-examples" ref={stack} data-expanded={expanded}>
      <button
        className="example-trigger font-ui ui-type-caption"
        ref={trigger}
        aria-label="Try examples"
        aria-controls={groupId}
        aria-expanded={expanded}
        aria-hidden={expanded}
        disabled={disabled || expanded}
        onClick={event => {
          keyboard.current = event.detail === 0;
          setExpanded(true);
        }}
      />
      <div id={groupId} className="example-cards" role="group" aria-label="Examples" aria-hidden={!expanded} inert={!expanded}>
        {examples.map(({ id, label }, index) => (
          <motion.button
            key={id}
            ref={index === 0 ? first : undefined}
            className="example-card"
            data-id={id}
            layout={!reduced}
            layoutDependency={expanded}
            transition={{ layout: expanded ? SNAP_LAYOUT : MATCH_CUT_OUT }}
            title={label}
            aria-label={`Open ${label} example`}
            aria-busy={opening === id}
            disabled={disabled || !!opening}
            onClick={() => onOpen(id)}
          >
            <span className="example-photo">
              <img className="size-full object-cover" src={`/examples/${id}.webp`} draggable={false} alt="" />
              {opening === id && <span className="absolute inset-0 bg-black/50 text-white"><LoadingView label="Opening example" /></span>}
            </span>
          </motion.button>
        ))}
      </div>
    </div>
  );
}
