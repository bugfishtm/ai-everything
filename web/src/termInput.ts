/**
 * Typing into the terminal on phones and tablets.
 *
 * xterm.js reads key presses. On-screen keyboards do not send any: they edit the text of a field
 * ("replace hel by hello"), and xterm only passes a word on when the keyboard finishes it — text shows
 * up late, Backspace on its empty field does nothing. So touch devices type into a field of our own:
 * after every edit, even in the middle of a word, the difference to the text before is sent — Backspace
 * for each character that went away, then what was added. The field is never empty (PAD), so there is
 * always something for Backspace to delete.
 *
 * Real keys (the key bar, a keyboard connected to a tablet) are handed to xterm as key events; it knows
 * the sequences for every mode of the terminal.
 */
import type { Terminal } from '@xterm/xterm';

export interface Mods {
  ctrl: boolean;
  alt: boolean;
}
export interface KeySpec {
  /** KeyboardEvent.key — one character, or "ArrowUp", "Escape" … */
  key: string;
  ctrl?: boolean;
  alt?: boolean;
  shift?: boolean;
}

const KEY_CODES: Record<string, number> = {
  Backspace: 8, Tab: 9, Enter: 13, Escape: 27, PageUp: 33, PageDown: 34, End: 35, Home: 36,
  ArrowLeft: 37, ArrowUp: 38, ArrowRight: 39, ArrowDown: 40, Insert: 45, Delete: 46,
  F1: 112, F2: 113, F3: 114, F4: 115, F5: 116, F6: 117, F7: 118, F8: 119, F9: 120, F10: 121, F11: 122, F12: 123,
};
const MODIFIER_KEYS = new Set(['Shift', 'Control', 'Alt', 'Meta', 'AltGraph', 'CapsLock', 'Fn', 'Process', 'Dead', 'Unidentified']);

const DEL = '\x7f';
/** short "words", so a keyboard that deletes whole words never takes much of it at once */
const PAD = '. '.repeat(80);

/** Ctrl + a character as the terminal gets it (Ctrl+C → \x03). */
export function ctrlChar(ch: string): string {
  const c = ch.toLowerCase();
  if (c >= 'a' && c <= 'z') return String.fromCharCode(c.charCodeAt(0) - 96);
  const other: Record<string, number> = { ' ': 0, '@': 0, '2': 0, '[': 27, '3': 27, '\\': 28, '4': 28, ']': 29, '5': 29, '^': 30, '6': 30, _: 31, '-': 31, '/': 31, '7': 31, '8': 127, '?': 127 };
  return c in other ? String.fromCharCode(other[c]) : ch;
}

type SegmenterLike = { segment(s: string): Iterable<unknown> };
const segmenter: SegmenterLike | null = (() => {
  const S = (Intl as unknown as { Segmenter?: new (l?: string, o?: { granularity: string }) => SegmenterLike }).Segmenter;
  return S ? new S(undefined, { granularity: 'grapheme' }) : null;
})();
/** characters as people count them — one emoji is one Backspace */
const countChars = (s: string) => (/^[\x20-\x7e]*$/.test(s) ? s.length : segmenter ? [...segmenter.segment(s)].length : [...s].length);

/** What has to be sent to turn the text `before` into `now` (the cursor is always at the end). */
export function editSequence(before: string, now: string): { removed: number; added: string } {
  let i = 0;
  const n = Math.min(before.length, now.length);
  while (i < n && before.charCodeAt(i) === now.charCodeAt(i)) i++;
  // never between the two halves of an emoji
  if (i > 0 && i < Math.max(before.length, now.length)) {
    const c = before.charCodeAt(i - 1);
    if (c >= 0xd800 && c <= 0xdbff) i--;
  }
  return { removed: countChars(before.slice(i)), added: now.slice(i) };
}

/** Sends a key press through xterm's own key handling (cursor mode, modifiers …). */
export function pressKey(term: Terminal, k: KeySpec): void {
  if (k.key.length === 1) {
    term.input((k.alt ? '\x1b' : '') + (k.ctrl ? ctrlChar(k.key) : k.key));
    return;
  }
  // Ctrl/Shift+Enter: a new line in the prompt of Claude Code (the same as Ctrl+J)
  if (k.key === 'Enter' && (k.ctrl || k.shift)) {
    term.input('\n');
    return;
  }
  const keyCode = KEY_CODES[k.key];
  const target = term.textarea;
  if (!keyCode || !target) return;
  const ev = new KeyboardEvent('keydown', { key: k.key, code: k.key, keyCode, ctrlKey: !!k.ctrl, altKey: !!k.alt, shiftKey: !!k.shift, cancelable: true } as KeyboardEventInit);
  // the old property is what xterm looks at; not every browser takes it from the options
  if (ev.keyCode !== keyCode) Object.defineProperty(ev, 'keyCode', { value: keyCode });
  target.dispatchEvent(ev);
}

export interface TouchInputOptions {
  /** Ctrl/Alt switched on in the key bar for the next key (asking switches them off again) */
  takeMods: () => Mods;
  onFocus?: (focused: boolean) => void;
}

const APPLE = typeof navigator !== 'undefined' && /Mac|iPhone|iPad|iPod/.test(navigator.platform || navigator.userAgent);

export class TouchInput {
  readonly el: HTMLTextAreaElement;
  private last = PAD;
  private composing = false;
  private readonly off = new AbortController();

  constructor(
    private readonly term: Terminal,
    host: HTMLElement,
    private readonly opts: TouchInputOptions,
  ) {
    const el = (this.el = document.createElement('textarea'));
    el.className = 'term-touch-input';
    el.setAttribute('aria-label', 'Terminal input');
    el.setAttribute('autocapitalize', 'off');
    el.setAttribute('autocomplete', 'off');
    el.setAttribute('autocorrect', 'off');
    el.setAttribute('enterkeyhint', 'enter');
    el.spellcheck = false;
    host.appendChild(el);
    this.reset();

    const on = <K extends keyof HTMLElementEventMap>(t: K, fn: (e: HTMLElementEventMap[K]) => void) => el.addEventListener(t, fn, { signal: this.off.signal });
    on('keydown', (e) => this.keydown(e));
    on('beforeinput', (e) => this.beforeInput(e as InputEvent));
    on('input', () => this.sync());
    on('compositionstart', () => (this.composing = true));
    on('compositionend', () => {
      this.composing = false;
      this.sync();
    });
    on('paste', (e) => {
      e.preventDefault();
      const text = e.clipboardData?.getData('text/plain');
      if (text) this.paste(text);
    });
    on('copy', (e) => {
      if (!term.hasSelection()) return;
      e.preventDefault();
      e.clipboardData?.setData('text/plain', term.getSelection());
    });
    on('focus', () => {
      this.reset();
      this.place();
      // the terminal draws its cursor as active and tells the program, if it asked for that
      term.textarea?.dispatchEvent(new FocusEvent('focus'));
      opts.onFocus?.(true);
    });
    on('blur', () => {
      this.composing = false;
      term.textarea?.dispatchEvent(new FocusEvent('blur'));
      opts.onFocus?.(false);
    });
    // xterm focuses its own field on every click — that would bring up the keyboard for the wrong one
    if (term.textarea) {
      term.textarea.focus = () => this.focus();
      term.textarea.tabIndex = -1;
      term.textarea.readOnly = true;
    }
  }

  get focused(): boolean {
    return document.activeElement === this.el;
  }
  focus(): void {
    if (!this.focused) this.el.focus({ preventScroll: true });
  }
  blur(): void {
    this.el.blur();
  }

  /** A key of the key bar or of a real keyboard. */
  key(k: KeySpec): void {
    const m = this.opts.takeMods();
    pressKey(this.term, { ...k, ctrl: k.ctrl || m.ctrl, alt: k.alt || m.alt });
    // the cursor may be somewhere else now: what was typed before has nothing to do with the next edit
    this.reset();
  }

  paste(text: string): void {
    this.term.paste(text);
    this.reset();
  }

  dispose(): void {
    this.off.abort();
    this.el.remove();
  }

  private keydown(e: KeyboardEvent): void {
    // 229: the on-screen keyboard is editing the field — the "input" event tells what changed
    if (e.isComposing || e.keyCode === 229 || MODIFIER_KEYS.has(e.key) || e.metaKey) return;
    const char = [...e.key].length === 1;
    // characters of the third level: AltGr, and Option on Apple keyboards
    if (char && (e.getModifierState('AltGraph') || (APPLE && e.altKey && !e.ctrlKey))) return;
    // copy and paste of the browser
    if (e.ctrlKey && !e.altKey && (e.key.toLowerCase() === 'v' || (e.shiftKey && e.key.toLowerCase() === 'c'))) return;
    if (!e.ctrlKey && !e.altKey && (char || e.key === 'Backspace')) return;
    e.preventDefault();
    e.stopPropagation();
    this.key({ key: e.key, ctrl: e.ctrlKey, alt: e.altKey, shift: e.shiftKey });
  }

  private beforeInput(e: InputEvent): void {
    if (!e.cancelable) return;
    const send = (data: string) => {
      e.preventDefault();
      this.term.input(data);
      this.reset();
    };
    switch (e.inputType) {
      case 'insertLineBreak':
      case 'insertParagraph':
        e.preventDefault();
        this.key({ key: 'Enter' });
        break;
      case 'deleteWordBackward':
        send('\x17');
        break;
      case 'deleteSoftLineBackward':
      case 'deleteHardLineBackward':
      case 'deleteEntireSoftLine':
        send('\x15');
        break;
      case 'deleteContentForward':
        e.preventDefault();
        this.key({ key: 'Delete' });
        break;
      case 'historyUndo':
      case 'historyRedo':
        e.preventDefault();
        break;
    }
  }

  /** Sends the difference between the field now and at the last look. */
  private sync(): void {
    const now = this.el.value;
    if (now === this.last) return;
    const { removed, added } = editSequence(this.last, now);
    this.last = now;
    if (added || removed) {
      const m = this.opts.takeMods();
      if (m.ctrl || m.alt) {
        if (added) {
          const [first, ...rest] = [...added];
          this.term.input((m.alt ? '\x1b' : '') + (m.ctrl ? ctrlChar(first) : first) + rest.join(''));
        } else this.term.input(m.alt ? `\x1b${DEL}` : '\x17');
        this.reset();
        return;
      }
    }
    // the clipboard button of the keyboard: several lines are a paste, not many Enter presses
    if (!removed && added.length > 1 && /[\r\n]/.test(added)) this.paste(added);
    else this.term.input(DEL.repeat(removed) + added.replace(/\r?\n/g, '\r'));
    if (!this.composing && (now.length > PAD.length + 600 || now.length < PAD.length / 2)) this.reset();
  }

  private reset(): void {
    if (this.el.value !== PAD) this.el.value = PAD;
    this.last = PAD;
    if (this.focused || !this.el.isConnected) this.el.setSelectionRange(PAD.length, PAD.length);
  }

  /** Near the cursor of the terminal: suggestions of the keyboard appear there. */
  private place(): void {
    const screen = this.term.element?.querySelector('.xterm-screen');
    if (!screen || !this.term.rows) return;
    const cell = screen.clientHeight / this.term.rows;
    this.el.style.top = `${Math.round(Math.min(this.term.buffer.active.cursorY, this.term.rows - 2) * cell)}px`;
  }
}

/**
 * Scrolling with a finger (xterm has none of its own): the history of the terminal, or — in programs
 * that use the whole screen or the mouse — the same as a mouse wheel. A tap focuses, a long press asks
 * for the text to copy.
 */
export function touchScroll(term: Terminal, host: HTMLElement, on: { tap: () => void; longPress: () => void }): () => void {
  const off = new AbortController();
  let start = { x: 0, y: 0, t: 0 };
  let lastY = 0;
  let lastT = 0;
  let rest = 0;
  let speed = 0;
  let mode: 'idle' | 'touch' | 'scroll' | 'done' = 'idle';
  let raf = 0;
  let press: ReturnType<typeof setTimeout> | undefined;

  const scrollBy = (px: number) => {
    const screen = term.element?.querySelector<HTMLElement>('.xterm-screen');
    if (!screen) return;
    rest += px;
    const cell = screen.clientHeight / term.rows || 16;
    const lines = Math.trunc(rest / cell);
    if (!lines) return;
    rest -= lines * cell;
    if (term.buffer.active.type === 'normal' && term.modes.mouseTrackingMode === 'none') {
      term.scrollLines(lines);
      return;
    }
    for (let i = 0; i < Math.min(Math.abs(lines), 20); i++) {
      screen.dispatchEvent(new WheelEvent('wheel', { deltaY: Math.sign(lines), deltaMode: 1, clientX: start.x, clientY: start.y, bubbles: true, cancelable: true }));
    }
  };
  const stop = () => {
    cancelAnimationFrame(raf);
    raf = 0;
  };

  host.addEventListener(
    'touchstart',
    (e) => {
      stop();
      clearTimeout(press);
      if (e.touches.length !== 1) {
        mode = 'done';
        return;
      }
      const p = e.touches[0];
      start = { x: p.clientX, y: p.clientY, t: e.timeStamp };
      lastY = p.clientY;
      lastT = e.timeStamp;
      rest = 0;
      speed = 0;
      mode = 'touch';
      press = setTimeout(() => {
        if (mode !== 'touch') return;
        mode = 'done';
        on.longPress();
      }, 600);
    },
    { passive: true, signal: off.signal },
  );
  host.addEventListener(
    'touchmove',
    (e) => {
      if (mode !== 'touch' && mode !== 'scroll') return;
      const p = e.touches[0];
      if (mode === 'touch') {
        if (Math.hypot(p.clientX - start.x, p.clientY - start.y) < 8) return;
        clearTimeout(press);
        mode = 'scroll';
      }
      if (e.cancelable) e.preventDefault();
      const dy = lastY - p.clientY;
      const dt = Math.max(1, e.timeStamp - lastT);
      speed = 0.7 * (dy / dt) + 0.3 * speed;
      lastY = p.clientY;
      lastT = e.timeStamp;
      scrollBy(dy);
    },
    { passive: false, signal: off.signal },
  );
  const end = (e: TouchEvent) => {
    clearTimeout(press);
    if (mode === 'touch' && e.type === 'touchend') on.tap();
    // a flick keeps rolling
    if (mode === 'scroll' && e.type === 'touchend' && e.timeStamp - lastT < 60 && Math.abs(speed) > 0.25) {
      let before = performance.now();
      const roll = (now: number) => {
        const dt = Math.min(50, now - before);
        before = now;
        scrollBy(speed * dt);
        speed *= Math.exp(-dt / 320);
        raf = Math.abs(speed) > 0.03 ? requestAnimationFrame(roll) : 0;
      };
      raf = requestAnimationFrame(roll);
    }
    mode = 'idle';
  };
  host.addEventListener('touchend', end, { signal: off.signal });
  host.addEventListener('touchcancel', end, { signal: off.signal });
  return () => {
    stop();
    clearTimeout(press);
    off.abort();
  };
}
