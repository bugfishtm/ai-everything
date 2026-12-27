// Pictures full size: click or tap one in the chat (or a file), zoom with the wheel, two fingers or a
// double click, move it, go through all pictures of the chat with the arrows or by swiping.
import { ChevronLeft, ChevronRight, Download, ExternalLink, ImageOff, Paperclip, X, ZoomIn, ZoomOut } from 'lucide-react';
import { useCallback, useEffect, useRef, useState, type MouseEvent, type PointerEvent as ReactPointerEvent, type ReactNode } from 'react';
import { createPortal } from 'react-dom';
import { rawUrl } from '../api';
import { basename, cls, viewKind } from '../util';
import { Spinner } from './ui';

export interface LightboxItem {
  src: string;
  name: string;
}

/**
 * Opens the picture that was clicked inside of it. Everything with data-lightbox="<address>" (and
 * data-name) belongs to it — also what Markdown rendered as HTML.
 */
export function ImageZone({ children, className }: { children: ReactNode; className?: string }) {
  const zone = useRef<HTMLDivElement>(null);
  const [view, setView] = useState<{ items: LightboxItem[]; index: number } | null>(null);
  const onClick = (e: MouseEvent) => {
    // Ctrl/⌘/Shift + click: the browser opens links in a new tab or window
    if (e.defaultPrevented || e.ctrlKey || e.metaKey || e.shiftKey || !(e.target instanceof Element)) return;
    const hit = e.target.closest<HTMLElement>('[data-lightbox]');
    if (!hit || !zone.current?.contains(hit)) return;
    e.preventDefault();
    const items: LightboxItem[] = [];
    for (const el of zone.current.querySelectorAll<HTMLElement>('[data-lightbox]')) {
      const src = el.dataset.lightbox!;
      // files of the Studio only — the text around may come from anywhere
      if (!/^(\/api\/|blob:)/.test(src)) continue;
      if (!items.some((i) => i.src === src)) items.push({ src, name: el.dataset.name ?? '' });
    }
    const index = items.findIndex((i) => i.src === hit.dataset.lightbox);
    if (index >= 0) setView({ items, index });
  };
  return (
    <div ref={zone} className={className} onClick={onClick}>
      {children}
      {view && <Lightbox items={view.items} start={view.index} onClose={() => setView(null)} />}
    </div>
  );
}

/** Files attached to a message: pictures as thumbnails, everything else as a link. */
export function Attachments({ projectId, files, className }: { projectId: number; files: string[]; className?: string }) {
  if (!files.length) return null;
  return (
    <div className={cls('att-row', className)}>
      {files.map((f) =>
        viewKind(f) === 'image' ? (
          <button key={f} type="button" className="att-img" data-lightbox={rawUrl(projectId, f)} data-name={f} title={`${f} — click to enlarge`}>
            <img src={rawUrl(projectId, f)} alt={basename(f)} loading="lazy" />
          </button>
        ) : (
          <a key={f} className="att-file" href={rawUrl(projectId, f)} target="_blank" rel="noopener noreferrer" title={f}>
            <Paperclip size={13} /> <span className="ellipsis">{basename(f)}</span>
          </a>
        ),
      )}
    </div>
  );
}

const MAX = 12;
interface View {
  s: number;
  x: number;
  y: number;
}
const FIT: View = { s: 1, x: 0, y: 0 };

export function Lightbox({ items, start = 0, onClose }: { items: LightboxItem[]; start?: number; onClose: () => void }) {
  const [index, setIndex] = useState(start);
  const [view, setViewState] = useState<View>(FIT);
  const [state, setState] = useState<'loading' | 'ok' | 'error'>('loading');
  const [natural, setNatural] = useState({ w: 0, h: 0 });
  /** while a finger or the mouse moves it, the picture follows without an animation */
  const [moving, setMoving] = useState(false);
  const stage = useRef<HTMLDivElement>(null);
  const img = useRef<HTMLImageElement>(null);
  const closeBtn = useRef<HTMLButtonElement>(null);
  const viewRef = useRef(view);
  const pointers = useRef(new Map<number, { x: number; y: number }>());
  const gesture = useRef({ x: 0, y: 0, t: 0, moved: false, pinched: false, onImage: false });
  const lastTap = useRef({ t: 0, x: 0, y: 0 });
  const item = items[index];

  const setView = useCallback((v: View) => {
    viewRef.current = v;
    setViewState(v);
  }, []);
  /** not further than the edges of the picture */
  const clamp = useCallback((v: View): View => {
    const box = stage.current;
    const el = img.current;
    if (!box || !el || v.s <= 1) return { s: Math.max(1, v.s), x: 0, y: 0 };
    const mx = Math.max(0, (el.offsetWidth * v.s - box.clientWidth) / 2);
    const my = Math.max(0, (el.offsetHeight * v.s - box.clientHeight) / 2);
    return { s: v.s, x: Math.max(-mx, Math.min(mx, v.x)), y: Math.max(-my, Math.min(my, v.y)) };
  }, []);
  /** zoom while the point under the finger or mouse stays where it is */
  const zoomTo = useCallback(
    (s: number, clientX?: number, clientY?: number) => {
      const r = stage.current?.getBoundingClientRect();
      if (!r) return;
      const v = viewRef.current;
      const next = Math.max(1, Math.min(MAX, s));
      const px = (clientX ?? r.left + r.width / 2) - r.left - r.width / 2;
      const py = (clientY ?? r.top + r.height / 2) - r.top - r.height / 2;
      const k = next / v.s;
      setView(clamp({ s: next, x: px - (px - v.x) * k, y: py - (py - v.y) * k }));
    },
    [clamp, setView],
  );
  /** double click: the real size of the picture, at least twice as large */
  const toggleZoom = (x: number, y: number) => {
    if (viewRef.current.s > 1) return setView(FIT);
    const el = img.current;
    zoomTo(Math.max(2, el?.offsetWidth ? natural.w / el.offsetWidth : 2), x, y);
  };
  const go = useCallback(
    (step: number) => {
      if (items.length < 2) return;
      setView(FIT);
      setState('loading');
      setIndex((i) => (i + step + items.length) % items.length);
    },
    [items.length, setView],
  );

  useEffect(() => {
    const before = document.activeElement as HTMLElement | null;
    closeBtn.current?.focus({ preventScroll: true });
    return () => before?.focus?.({ preventScroll: true });
  }, []);
  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      const act: Record<string, () => void> = {
        Escape: onClose,
        ArrowLeft: () => go(-1),
        ArrowRight: () => go(1),
        '+': () => zoomTo(viewRef.current.s * 1.4),
        '=': () => zoomTo(viewRef.current.s * 1.4),
        '-': () => zoomTo(viewRef.current.s / 1.4),
        '0': () => setView(FIT),
      };
      if (!act[e.key] || e.ctrlKey || e.metaKey || e.altKey) return;
      // a dialog below must not close with it
      e.stopPropagation();
      e.preventDefault();
      act[e.key]();
    };
    window.addEventListener('keydown', onKey, true);
    return () => window.removeEventListener('keydown', onKey, true);
  }, [go, onClose, setView, zoomTo]);
  // React's wheel listener is passive: the page behind would scroll or zoom
  useEffect(() => {
    const el = stage.current!;
    const onWheel = (e: WheelEvent) => {
      e.preventDefault();
      zoomTo(viewRef.current.s * Math.exp(-(e.deltaMode === 1 ? e.deltaY * 30 : e.deltaY) * 0.0022), e.clientX, e.clientY);
    };
    el.addEventListener('wheel', onWheel, { passive: false });
    return () => el.removeEventListener('wheel', onWheel);
  }, [zoomTo]);

  const onDown = (e: ReactPointerEvent) => {
    if (e.button !== 0) return;
    stage.current?.setPointerCapture(e.pointerId);
    pointers.current.set(e.pointerId, { x: e.clientX, y: e.clientY });
    if (pointers.current.size === 1) gesture.current = { x: e.clientX, y: e.clientY, t: e.timeStamp, moved: false, pinched: false, onImage: e.target === img.current };
    else gesture.current.pinched = true;
  };
  const onMove = (e: ReactPointerEvent) => {
    const before = pointers.current.get(e.pointerId);
    if (!before) return;
    const now = { x: e.clientX, y: e.clientY };
    const v = viewRef.current;
    if (pointers.current.size === 2) {
      const other = [...pointers.current].find(([id]) => id !== e.pointerId)![1];
      const d0 = Math.hypot(before.x - other.x, before.y - other.y) || 1;
      const d1 = Math.hypot(now.x - other.x, now.y - other.y);
      setMoving(true);
      zoomTo(v.s * (d1 / d0), (now.x + other.x) / 2, (now.y + other.y) / 2);
    } else {
      const g = gesture.current;
      if (!g.moved && Math.hypot(now.x - g.x, now.y - g.y) < 6) return;
      g.moved = true;
      setMoving(true);
      const next = { s: v.s, x: v.x + now.x - before.x, y: v.y + now.y - before.y };
      // not zoomed in: it follows the swipe and snaps back or changes to the next one
      if (!g.pinched) setView(v.s > 1 ? clamp(next) : next);
    }
    pointers.current.set(e.pointerId, now);
  };
  const onUp = (e: ReactPointerEvent) => {
    if (!pointers.current.delete(e.pointerId) || pointers.current.size) return;
    setMoving(false);
    const g = gesture.current;
    if (e.type === 'pointercancel') return setView(clamp(viewRef.current));
    if (g.pinched) return;
    const dx = e.clientX - g.x;
    const dy = e.clientY - g.y;
    if (g.moved) {
      if (viewRef.current.s > 1) return;
      if (Math.abs(dx) > 60 && Math.abs(dx) > Math.abs(dy) && items.length > 1) return go(dx < 0 ? 1 : -1);
      if (e.pointerType !== 'mouse' && dy > 110 && dy > Math.abs(dx)) return onClose();
      return setView(FIT);
    }
    if (!g.onImage) return onClose();
    const twice = e.timeStamp - lastTap.current.t < 320 && Math.hypot(e.clientX - lastTap.current.x, e.clientY - lastTap.current.y) < 30;
    lastTap.current = twice ? { t: 0, x: 0, y: 0 } : { t: e.timeStamp, x: e.clientX, y: e.clientY };
    if (twice) toggleZoom(e.clientX, e.clientY);
  };

  if (!item) return null;
  return createPortal(
    // clicks stay in here: React would pass them on to the zone that opened it
    <div className="lightbox" role="dialog" aria-modal="true" aria-label={item.name || 'Picture'} onClick={(e) => e.stopPropagation()}>
      <div className="lightbox-bar">
        <span className="grow ellipsis" title={item.name}>
          {item.name}
        </span>
        {state === 'ok' && natural.w > 0 && (
          <span className="faint small hide-phone">
            {natural.w} × {natural.h}
          </span>
        )}
        {items.length > 1 && (
          <span className="faint small">
            {index + 1} / {items.length}
          </span>
        )}
        <button className="btn ghost icon" onClick={() => zoomTo(viewRef.current.s / 1.5)} disabled={view.s <= 1} title="Smaller (−)" aria-label="Smaller">
          <ZoomOut size={18} />
        </button>
        <button className="btn ghost icon" onClick={() => zoomTo(viewRef.current.s * 1.5)} disabled={view.s >= MAX} title="Larger (+)" aria-label="Larger">
          <ZoomIn size={18} />
        </button>
        <a className="btn ghost icon" href={item.src} target="_blank" rel="noopener noreferrer" title="Open in a new tab" aria-label="Open in a new tab">
          <ExternalLink size={17} />
        </a>
        <a className="btn ghost icon" href={item.src} download={item.name.split('/').pop() || true} title="Download" aria-label="Download">
          <Download size={17} />
        </a>
        <button ref={closeBtn} className="btn ghost icon" onClick={onClose} title="Close (Esc)" aria-label="Close">
          <X size={20} />
        </button>
      </div>
      <div ref={stage} className={cls('lightbox-stage', view.s > 1 && 'zoomed')} onPointerDown={onDown} onPointerMove={onMove} onPointerUp={onUp} onPointerCancel={onUp}>
        {state === 'loading' && (
          <div className="lightbox-note">
            <Spinner size={26} />
          </div>
        )}
        {state === 'error' ? (
          <div className="lightbox-note">
            <ImageOff size={30} />
            This picture cannot be shown — the file may have been moved or deleted.
          </div>
        ) : (
          <img
            key={item.src}
            ref={img}
            src={item.src}
            alt={item.name}
            draggable={false}
            className={cls(moving && 'moving', natural.w > 0 && natural.w <= 256 && natural.h <= 256 && 'pixel')}
            style={{ transform: `translate(${view.x}px, ${view.y}px) scale(${view.s})`, opacity: state === 'ok' ? 1 : 0 }}
            onLoad={(e) => {
              setNatural({ w: e.currentTarget.naturalWidth, h: e.currentTarget.naturalHeight });
              setState('ok');
            }}
            onError={() => setState('error')}
          />
        )}
      </div>
      {items.length > 1 && (
        <>
          <button className="btn icon lightbox-nav prev" onClick={() => go(-1)} title="Previous picture (←)" aria-label="Previous picture">
            <ChevronLeft size={22} />
          </button>
          <button className="btn icon lightbox-nav next" onClick={() => go(1)} title="Next picture (→)" aria-label="Next picture">
            <ChevronRight size={22} />
          </button>
        </>
      )}
    </div>,
    document.body,
  );
}
