/**
 * The part of the window that is really visible on phones and tablets.
 *
 * When the on-screen keyboard opens, Android makes the page smaller (index.html: interactive-widget),
 * iOS keeps its height, lays the keyboard over it and shifts what is visible. The layout uses
 *   --app-h / --app-top   height and offset of the visible part — set only while a keyboard covers the page
 *   html.kb-open          a keyboard is open: bars that are not needed for typing make room (styles.css)
 */
import { useSyncExternalStore } from 'react';

const KEYBOARD_MIN = 120;

function typing(): boolean {
  const el = document.activeElement as HTMLElement | null;
  if (!el) return false;
  if (el.isContentEditable || el.tagName === 'TEXTAREA') return true;
  return el.tagName === 'INPUT' && !/^(button|checkbox|color|file|image|radio|range|reset|submit)$/.test((el as HTMLInputElement).type);
}

export function trackViewport(): void {
  const vv = window.visualViewport;
  if (!vv) return;
  const root = document.documentElement;
  let width = window.innerWidth;
  /** height without a keyboard, at this width */
  let full = vv.height;

  const update = () => {
    // zoomed in with two fingers: the visible part is small for another reason
    if (vv.scale > 1.02) return;
    if (window.innerWidth !== width) {
      width = window.innerWidth;
      full = 0;
    }
    if (!typing()) full = Math.max(vv.height, window.innerHeight);
    full = Math.max(full, vv.height);

    const covered = window.innerHeight - vv.height > KEYBOARD_MIN;
    if (covered) {
      root.style.setProperty('--app-h', `${Math.round(vv.height)}px`);
      root.style.setProperty('--app-top', `${Math.max(0, Math.round(vv.offsetTop))}px`);
    } else {
      root.style.removeProperty('--app-h');
      root.style.removeProperty('--app-top');
    }
    const open = full - vv.height > KEYBOARD_MIN && window.matchMedia('(pointer: coarse)').matches;
    if (open !== root.classList.contains('kb-open')) {
      root.classList.toggle('kb-open', open);
      // the field that was tapped may be below the new edge
      if (open) requestAnimationFrame(() => typing() && (document.activeElement as HTMLElement).scrollIntoView({ block: 'nearest' }));
    }
  };
  vv.addEventListener('resize', update);
  vv.addEventListener('scroll', update);
  window.addEventListener('orientationchange', () => setTimeout(update, 300));
  update();
}

const PHONE = '(max-width: 640px)';
/** True on a narrow screen (the same limit as .hide-phone in styles.css). */
export function usePhone(): boolean {
  return useSyncExternalStore(
    (cb) => {
      const m = window.matchMedia(PHONE);
      m.addEventListener('change', cb);
      return () => m.removeEventListener('change', cb);
    },
    () => window.matchMedia(PHONE).matches,
  );
}
