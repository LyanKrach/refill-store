import { useEffect, useRef } from 'react';

interface BodyScrollLockOptions {
  /**
   * Se consulta al desbloquear. Si devuelve `true`, no se restaura el scroll
   * previo y la vista actual arranca arriba (p. ej. al navegar desde el menú).
   */
  skipRestore?: () => boolean;
}

/**
 * Bloquea el scroll del fondo mientras `isLocked` es true, fijando el body a la
 * posición actual para evitar saltos y el rebote/overscroll en móvil.
 */
export function useBodyScrollLock(isLocked: boolean, options?: BodyScrollLockOptions) {
  const skipRestoreRef = useRef(options?.skipRestore);
  skipRestoreRef.current = options?.skipRestore;

  useEffect(() => {
    if (!isLocked) return;

    const html = document.documentElement;
    const body = document.body;
    const scrollY = window.scrollY;

    const prevHtml = {
      overflow: html.style.overflow,
      overscrollBehavior: html.style.overscrollBehavior,
    };
    const prevBody = {
      position: body.style.position,
      top: body.style.top,
      left: body.style.left,
      right: body.style.right,
      width: body.style.width,
      overflow: body.style.overflow,
      overscrollBehavior: body.style.overscrollBehavior,
    };

    html.style.overflow = 'hidden';
    html.style.overscrollBehavior = 'none';
    body.style.position = 'fixed';
    body.style.top = `-${scrollY}px`;
    body.style.left = '0';
    body.style.right = '0';
    body.style.width = '100%';
    body.style.overflow = 'hidden';
    body.style.overscrollBehavior = 'none';

    return () => {
      html.style.overflow = prevHtml.overflow;
      html.style.overscrollBehavior = prevHtml.overscrollBehavior;
      body.style.position = prevBody.position;
      body.style.top = prevBody.top;
      body.style.left = prevBody.left;
      body.style.right = prevBody.right;
      body.style.width = prevBody.width;
      body.style.overflow = prevBody.overflow;
      body.style.overscrollBehavior = prevBody.overscrollBehavior;

      const skipRestore = skipRestoreRef.current?.() ?? false;
      const targetY = skipRestore ? 0 : scrollY;
      try {
        window.scrollTo({ top: targetY, left: 0, behavior: 'instant' });
      } catch {
        window.scrollTo(0, targetY);
      }
    };
  }, [isLocked]);
}
