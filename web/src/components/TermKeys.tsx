// The key bar under the terminal on phones and tablets: the keys an on-screen keyboard does not have.
import { ArrowDown, ArrowLeft, ArrowRight, ArrowUp, ClipboardPaste, Copy, CornerDownLeft, Delete, Ellipsis, Keyboard, KeyboardOff } from 'lucide-react';
import { useEffect, useRef, useState, type ReactNode } from 'react';
import type { KeySpec } from '../termInput';
import { cls } from '../util';

/** off → for the next key → until switched off */
export type Sticky = 'off' | 'once' | 'lock';

/** A key: works on touch-down (no delay), repeats while it is held, never takes the focus away. */
function Key({ label, title, onPress, repeat, active, wide }: { label: ReactNode; title: string; onPress: () => void; repeat?: boolean; active?: Sticky | boolean; wide?: boolean }) {
  const timers = useRef<{ wait?: ReturnType<typeof setTimeout>; every?: ReturnType<typeof setInterval> }>({});
  const press = useRef(onPress);
  press.current = onPress;
  const stop = () => {
    clearTimeout(timers.current.wait);
    clearInterval(timers.current.every);
  };
  useEffect(() => stop, []);
  return (
    <button
      type="button"
      tabIndex={-1}
      className={cls('term-key', wide && 'wide', (active === true || active === 'once' || active === 'lock') && 'on', active === 'lock' && 'lock')}
      title={title}
      aria-label={title}
      aria-pressed={active === undefined ? undefined : active === true || active === 'once' || active === 'lock'}
      // the terminal keeps the focus, so the on-screen keyboard stays as it is
      onMouseDown={(e) => e.preventDefault()}
      onPointerDown={(e) => {
        if (e.button !== 0) return;
        e.preventDefault();
        stop();
        press.current();
        if (repeat) timers.current.wait = setTimeout(() => (timers.current.every = setInterval(() => press.current(), 60)), 380);
      }}
      onPointerUp={stop}
      onPointerCancel={stop}
      onPointerLeave={stop}
      onContextMenu={(e) => e.preventDefault()}
      // screen readers and switch controls click without a pointer
      onClick={(e) => {
        if (e.detail === 0) press.current();
      }}
    >
      {label}
    </button>
  );
}

export function TermKeys({
  ctrl,
  alt,
  keyboard,
  onMod,
  onKey,
  onPaste,
  onCopy,
  onFont,
  onKeyboard,
}: {
  ctrl: Sticky;
  alt: Sticky;
  /** the on-screen keyboard is open */
  keyboard: boolean;
  onMod: (which: 'ctrl' | 'alt') => void;
  onKey: (k: KeySpec) => void;
  onPaste: () => void;
  onCopy: () => void;
  onFont: (step: number) => void;
  onKeyboard: () => void;
}) {
  const [more, setMore] = useState(false);
  const k = (key: string, label: ReactNode, title: string, extra: Partial<KeySpec> & { repeat?: boolean } = {}) => {
    const { repeat, ...spec } = extra;
    return <Key label={label} title={title} repeat={repeat} onPress={() => onKey({ key, ...spec })} />;
  };
  return (
    <div className="term-keys" role="toolbar" aria-label="Terminal keys">
      {more && (
        <div className="term-keys-more">
          <Key label={<><ClipboardPaste size={15} /> Paste</>} title="Paste" wide onPress={onPaste} />
          <Key label={<><Copy size={15} /> Copy</>} title="Select and copy text of the terminal" wide onPress={onCopy} />
          {k('\n', '⏎ line', 'New line without sending (Ctrl+J)')}
          {k('PageUp', 'PgUp', 'Page up', { repeat: true })}
          {k('PageDown', 'PgDn', 'Page down', { repeat: true })}
          {k('Home', 'Home', 'Home')}
          {k('End', 'End', 'End')}
          {k('Delete', 'Del', 'Delete forward', { repeat: true })}
          {k('r', '^R', 'Ctrl+R', { ctrl: true })}
          {k('o', '^O', 'Ctrl+O', { ctrl: true })}
          {k('d', '^D', 'Ctrl+D', { ctrl: true })}
          {k('z', '^Z', 'Ctrl+Z', { ctrl: true })}
          {['|', '~', '-', '_', '\\', '`', '@', '#', '!', '$', '&', '*', '{', '}', '[', ']', '<', '>'].map((c) => (
            <Key key={c} label={c} title={c} onPress={() => onKey({ key: c })} />
          ))}
          <Key label="A−" title="Smaller text" onPress={() => onFont(-1)} />
          <Key label="A+" title="Larger text" onPress={() => onFont(1)} />
        </div>
      )}
      <div className="term-keys-main">
        <div className="term-keys-row">
          {k('Escape', 'Esc', 'Escape')}
          {k('Tab', 'Tab', 'Tab')}
          {k('Tab', '⇧Tab', 'Shift+Tab — changes the mode in Claude Code', { shift: true })}
          {k('/', '/', 'Slash')}
          {k('Backspace', <Delete size={17} />, 'Backspace', { repeat: true })}
          {k('ArrowUp', <ArrowUp size={17} />, 'Up', { repeat: true })}
          {k('Enter', <CornerDownLeft size={17} />, 'Enter')}
        </div>
        <div className="term-keys-row">
          <Key label="Ctrl" title="Ctrl for the next key (twice: stays on)" active={ctrl} onPress={() => onMod('ctrl')} />
          <Key label="Alt" title="Alt for the next key (twice: stays on)" active={alt} onPress={() => onMod('alt')} />
          {k('c', '^C', 'Ctrl+C — stop', { ctrl: true })}
          <Key label={<Ellipsis size={17} />} title={more ? 'Fewer keys' : 'More keys, copy and paste'} active={more} onPress={() => setMore((m) => !m)} />
          {k('ArrowLeft', <ArrowLeft size={17} />, 'Left', { repeat: true })}
          {k('ArrowDown', <ArrowDown size={17} />, 'Down', { repeat: true })}
          {k('ArrowRight', <ArrowRight size={17} />, 'Right', { repeat: true })}
        </div>
        <Key label={keyboard ? <KeyboardOff size={18} /> : <Keyboard size={18} />} title={keyboard ? 'Hide the keyboard' : 'Show the keyboard'} onPress={onKeyboard} />
      </div>
    </div>
  );
}
