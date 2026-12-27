import { FitAddon } from '@xterm/addon-fit';
import { WebLinksAddon } from '@xterm/addon-web-links';
import { Terminal } from '@xterm/xterm';
import '@xterm/xterm/css/xterm.css';
import { ClipboardPaste, Copy, Keyboard, Power, RotateCcw } from 'lucide-react';
import { useEffect, useRef, useState, type ReactNode } from 'react';
import { copyText } from '../clipboard';
import { pressKey, TouchInput, touchScroll, type KeySpec } from '../termInput';
import { cls, randomId } from '../util';
import { socket } from '../ws';
import { TermKeys, type Sticky } from './TermKeys';
import { Modal, useUi } from './ui';

export type TermKind = 'claude' | 'shell' | 'login';

export interface TerminalViewProps {
  kind: TermKind;
  projectId?: number;
  mode?: string;
  /** another AI than Claude Code: its own sign-in (login) or interactive UI (claude) */
  provider?: string;
  resumeChatId?: number;
  title?: ReactNode;
  onExit?: (code: number) => void;
  /** show the bar with restart / stop */
  bar?: boolean;
}

// ---- settings of this device ---------------------------------------------------------------------
const KEYS = 'term.touchKeys';
const FONT = 'term.fontSize';
function stored(key: string): string | null {
  try {
    return localStorage.getItem(key);
  } catch {
    return null;
  }
}
function store(key: string, value: string): void {
  try {
    localStorage.setItem(key, value);
  } catch {
    /* private mode */
  }
}
/** a finger is the main way to point: phones, tablets */
const isTouchDevice = () => window.matchMedia?.('(pointer: coarse)').matches ?? false;
const defaultFont = () => (window.innerWidth < 600 ? 12 : 13);

/** The text of the terminal, long lines put together again. */
function bufferText(term: Terminal, maxLines = 3000): string {
  const b = term.buffer.active;
  const out: string[] = [];
  for (let i = Math.max(0, b.length - maxLines); i < b.length; i++) {
    const line = b.getLine(i);
    if (!line) continue;
    const next = b.getLine(i + 1);
    const text = line.translateToString(!next?.isWrapped);
    if (line.isWrapped && out.length) out[out.length - 1] += text;
    else out.push(text);
  }
  return out.join('\n').replace(/\s+$/, '');
}

interface TermActions {
  restart: () => void;
  kill: () => void;
  key: (k: KeySpec) => void;
  paste: (text: string) => void;
  font: (size: number) => void;
  toggleKeyboard: () => void;
  text: () => string;
}

export function TerminalView({ kind, projectId, mode, provider, resumeChatId, title, onExit, bar = true }: TerminalViewProps) {
  const ui = useUi();
  const host = useRef<HTMLDivElement>(null);
  const [status, setStatus] = useState<'connecting' | 'running' | 'exited' | 'error'>('connecting');
  // typing with an on-screen keyboard: own input handling and a bar with the missing keys
  const [touch, setTouch] = useState(() => (stored(KEYS) ? stored(KEYS) === '1' : isTouchDevice()));
  const [keyboard, setKeyboard] = useState(false);
  const [mods, setModsState] = useState<{ ctrl: Sticky; alt: Sticky }>({ ctrl: 'off', alt: 'off' });
  const [copySheet, setCopySheet] = useState<string | null>(null);
  const [pasteSheet, setPasteSheet] = useState(false);
  const modsRef = useRef(mods);
  const setMods = (m: { ctrl: Sticky; alt: Sticky }) => {
    modsRef.current = m;
    setModsState(m);
  };
  const actions = useRef<TermActions | null>(null);
  const onExitRef = useRef(onExit);
  onExitRef.current = onExit;

  useEffect(() => {
    const el = host.current!;
    const term = new Terminal({
      fontFamily: "'JetBrains Mono', 'Cascadia Code', Menlo, Consolas, monospace",
      fontSize: Number(stored(FONT)) || defaultFont(),
      lineHeight: 1.15,
      cursorBlink: true,
      scrollback: 8000,
      allowProposedApi: true,
      theme: {
        background: '#0b0d12',
        foreground: '#e7e9ee',
        cursor: '#a78bfa',
        selectionBackground: 'rgba(167,139,250,0.35)',
        black: '#1a1f2a',
        brightBlack: '#5b6478',
      },
    });
    const fit = new FitAddon();
    term.loadAddon(fit);
    term.loadAddon(new WebLinksAddon((_e, uri) => window.open(uri, '_blank', 'noopener,noreferrer')));
    term.open(el);
    try {
      fit.fit();
    } catch {
      /* hidden */
    }

    const id = randomId();
    const input = touch
      ? new TouchInput(term, el, {
          takeMods: () => {
            const m = modsRef.current;
            if (m.ctrl === 'once' || m.alt === 'once') setMods({ ctrl: m.ctrl === 'once' ? 'off' : m.ctrl, alt: m.alt === 'once' ? 'off' : m.alt });
            return { ctrl: m.ctrl !== 'off', alt: m.alt !== 'off' };
          },
          onFocus: setKeyboard,
        })
      : null;
    const offScroll = touchScroll(term, el, {
      tap: () => (input ? input.focus() : term.focus()),
      longPress: () => setCopySheet(bufferText(term)),
    });

    const open = (restart = false) => {
      setStatus('connecting');
      socket.send({ t: 'term.open', id, kind, projectId, mode, provider, resumeChatId, cols: term.cols, rows: term.rows, restart });
    };
    const off = socket.on((msg) => {
      if (msg.t === 'ws.open') {
        open();
        return;
      }
      if (msg.id !== id) return;
      switch (msg.t) {
        case 'term.attached':
          term.reset();
          setStatus('running');
          break;
        case 'term.out':
          term.write(msg.data);
          break;
        case 'term.exit':
          term.write(`\r\n\x1b[90m[process exited with code ${msg.code}]\x1b[0m\r\n`);
          setStatus('exited');
          onExitRef.current?.(msg.code);
          break;
        case 'term.error':
          term.write(`\r\n\x1b[31m${msg.error}\x1b[0m\r\n`);
          setStatus('error');
          break;
      }
    });
    const data = term.onData((d) => socket.send({ t: 'term.in', id, data: d }));

    // An on-screen keyboard that slides in changes the height many times. Every new size makes the
    // program redraw its whole screen, so only the last one counts — and only when it is a new one.
    let sent = `${term.cols}x${term.rows}`;
    let timer: ReturnType<typeof setTimeout> | undefined;
    const refit = () => {
      if (!el.clientWidth || !el.clientHeight) return;
      try {
        fit.fit();
      } catch {
        return;
      }
      const size = `${term.cols}x${term.rows}`;
      if (size === sent) return;
      sent = size;
      socket.send({ t: 'term.resize', id, cols: term.cols, rows: term.rows });
    };
    const ro = new ResizeObserver(() => {
      clearTimeout(timer);
      timer = setTimeout(refit, 90);
    });
    ro.observe(el);

    actions.current = {
      restart: () => {
        term.reset();
        open(true);
      },
      kill: () => socket.send({ t: 'term.close', id, kill: true }),
      key: (k) => (input ? input.key(k) : pressKey(term, k)),
      paste: (text) => (input ? input.paste(text) : term.paste(text)),
      font: (size) => {
        term.options.fontSize = size;
        refit();
      },
      toggleKeyboard: () => (input?.focused ? input.blur() : input?.focus()),
      text: () => bufferText(term),
    };
    open();
    // on a touch device this would bring up the keyboard before anyone wants to type
    if (kind !== 'login' && !touch) term.focus();

    return () => {
      off();
      offScroll();
      data.dispose();
      clearTimeout(timer);
      ro.disconnect();
      socket.send({ t: 'term.close', id });
      input?.dispose();
      setKeyboard(false);
      term.dispose();
    };
  }, [kind, projectId, mode, provider, resumeChatId, touch]);

  const switchMod = (which: 'ctrl' | 'alt') => {
    const next: Record<Sticky, Sticky> = { off: 'once', once: 'lock', lock: 'off' };
    setMods({ ...modsRef.current, [which]: next[modsRef.current[which]] });
  };
  const changeFont = (step: number) => {
    const size = Math.max(8, Math.min(24, (Number(stored(FONT)) || defaultFont()) + step));
    store(FONT, String(size));
    actions.current?.font(size);
  };
  const paste = async () => {
    try {
      const text = await navigator.clipboard.readText();
      if (text) return void actions.current?.paste(text);
    } catch {
      /* no permission, or no https: the browser does not let pages read the clipboard */
    }
    setPasteSheet(true);
  };

  return (
    <div className="col" style={{ flex: 1, minHeight: 0, gap: 0, height: '100%' }}>
      {bar && (
        <div className="term-bar">
          <span className={`status-dot ${status === 'running' ? 'ok' : 'bad'}`} />
          <span className="muted ellipsis">{title ?? kind}</span>
          <span className="faint small hide-phone">{status}</span>
          <span className="spacer" />
          <button
            className={cls('btn sm ghost', touch && 'active')}
            onClick={() => {
              store(KEYS, touch ? '0' : '1');
              setTouch(!touch);
            }}
            title={touch ? 'Hide the bar with Esc, Ctrl, arrow keys …' : 'Show a bar with Esc, Ctrl, arrow keys … (for touch screens)'}
            aria-pressed={touch}
          >
            <Keyboard size={14} /> <span className="hide-phone">Keys</span>
          </button>
          <button className="btn sm ghost" onClick={() => actions.current?.restart()} title="Restart">
            <RotateCcw size={14} /> <span className="hide-phone">Restart</span>
          </button>
          {status === 'running' && (
            <button className="btn sm ghost" onClick={() => actions.current?.kill()} title="Stop the process">
              <Power size={14} /> <span className="hide-phone">Stop</span>
            </button>
          )}
        </div>
      )}
      <div className="term-wrap">
        <div ref={host} className="term-host" />
      </div>
      {touch && (
        <TermKeys
          ctrl={mods.ctrl}
          alt={mods.alt}
          keyboard={keyboard}
          onMod={switchMod}
          onKey={(k) => actions.current?.key(k)}
          onPaste={() => void paste()}
          onCopy={() => setCopySheet(actions.current?.text() ?? '')}
          onFont={changeFont}
          onKeyboard={() => actions.current?.toggleKeyboard()}
        />
      )}
      {copySheet !== null && (
        <Modal
          title="Text of the terminal"
          size="medium"
          icon={<Copy size={17} />}
          onClose={() => setCopySheet(null)}
          footer={
            <button
              className="btn primary"
              onClick={() => {
                const picked = window.getSelection()?.toString();
                void copyText(picked || copySheet).then((ok) => {
                  ui.toast(ok ? (picked ? 'Selection copied' : 'Copied') : 'The browser did not allow it — mark the text and copy it by hand', ok ? 'ok' : 'error');
                  if (ok) setCopySheet(null);
                });
              }}
              // a tap on the button must not drop the selection first
              onPointerDown={(e) => e.preventDefault()}
              onMouseDown={(e) => e.preventDefault()}
            >
              <Copy size={15} /> Copy
            </button>
          }
        >
          <div className="hint" style={{ marginTop: 0, marginBottom: 8 }}>
            Mark a part of the text, or copy everything.
          </div>
          <CopyText text={copySheet} />
        </Modal>
      )}
      {pasteSheet && <PasteSheet onClose={() => setPasteSheet(false)} onPaste={(t) => actions.current?.paste(t)} />}
    </div>
  );
}

/** Selectable, scrolled to the end — the latest output is what people usually want. */
function CopyText({ text }: { text: string }) {
  const ref = useRef<HTMLPreElement>(null);
  useEffect(() => {
    if (ref.current) ref.current.scrollTop = ref.current.scrollHeight;
  }, []);
  return (
    <pre ref={ref} className="term-copy">
      {text || 'The terminal is empty.'}
    </pre>
  );
}

function PasteSheet({ onClose, onPaste }: { onClose: () => void; onPaste: (text: string) => void }) {
  const [text, setText] = useState('');
  return (
    <Modal
      title="Paste into the terminal"
      icon={<ClipboardPaste size={17} />}
      onClose={onClose}
      footer={
        <button
          className="btn primary"
          disabled={!text}
          onClick={() => {
            onPaste(text);
            onClose();
          }}
        >
          Paste into the terminal
        </button>
      }
    >
      <textarea className="textarea" rows={5} autoFocus value={text} onChange={(e) => setText(e.target.value)} placeholder="Press long here and choose “Paste”" autoCapitalize="off" autoCorrect="off" spellCheck={false} />
    </Modal>
  );
}
