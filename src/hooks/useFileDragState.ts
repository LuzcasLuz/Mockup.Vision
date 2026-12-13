import { useEffect, useRef, useState } from 'react';

/** A project drop is consumed before it reaches the panel under the pointer. */
export function useFileDragState<T>(idle: T) {
  const depth = useRef(0);
  const [hover, setHover] = useState(idle);
  useEffect(() => {
    const reset = () => {
      depth.current = 0;
      setHover(idle);
    };
    window.addEventListener('dragend', reset);
    window.addEventListener('drop', reset, true);
    return () => {
      window.removeEventListener('dragend', reset);
      window.removeEventListener('drop', reset, true);
    };
  }, [idle]);
  return [depth, hover, setHover] as const;
}
