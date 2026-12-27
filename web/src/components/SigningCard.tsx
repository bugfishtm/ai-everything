import { FileKey, Fingerprint, Plus, Smartphone, Star, Trash2, Upload } from 'lucide-react';
import { useCallback, useEffect, useRef, useState } from 'react';
import { api, errMsg, type SigningKey, type SigningKeys } from '../api';
import { copyText } from '../clipboard';
import { timeAgo } from '../util';
import { Modal, Spinner, useUi } from './ui';

export const PLATFORM_LABEL = { android: 'Android', windows: 'Windows' } as const;

const readBase64 = (file: File) =>
  new Promise<string>((resolve, reject) => {
    const r = new FileReader();
    r.onload = () => resolve(String(r.result).replace(/^[^,]*,/, ''));
    r.onerror = () => reject(new Error('The file could not be read'));
    r.readAsDataURL(file);
  });

function AddKeyModal({ onClose, onAdded }: { onClose: () => void; onAdded: (k: SigningKey) => void }) {
  const ui = useUi();
  const [platform, setPlatform] = useState<'android' | 'windows'>('android');
  const [file, setFile] = useState<File | null>(null);
  const [name, setName] = useState('');
  const [password, setPassword] = useState('');
  const [keyPassword, setKeyPassword] = useState('');
  const [alias, setAlias] = useState('');
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');
  const input = useRef<HTMLInputElement>(null);

  const pick = (f: File | undefined) => {
    if (!f) return;
    setError('');
    setFile(f);
    if (!name) setName(f.name.replace(/\.[^.]+$/, '').slice(0, 80));
    if (/\.pfx$/i.test(f.name)) setPlatform('windows');
    else if (/\.(jks|keystore)$/i.test(f.name)) setPlatform('android');
  };
  const save = async () => {
    if (!file || busy) return;
    if (file.size > 1024 * 1024) return setError('This is too large for a key file (more than 1 MB)');
    setBusy(true);
    setError('');
    try {
      const r = await api<{ key: SigningKey; warnings: string[] }>('/signing/keys', {
        body: { name: name.trim(), platform, file: await readBase64(file), password, keyPassword, alias: alias.trim() },
      });
      for (const w of r.warnings) ui.toast(w, 'error');
      onAdded(r.key);
    } catch (err) {
      setError(errMsg(err));
      setBusy(false);
    }
  };

  return (
    <Modal
      title="Add a signing key"
      icon={<FileKey size={18} />}
      size="medium"
      onClose={onClose}
      footer={
        <>
          <button className="btn" onClick={onClose}>
            Cancel
          </button>
          <button className="btn primary" onClick={() => void save()} disabled={!file || !name.trim() || busy}>
            {busy ? <Spinner size={14} /> : <Upload size={14} />} Add key
          </button>
        </>
      }
    >
      <div className="field">
        <label className="label">Key file</label>
        <div className="row wrap">
          <button className="btn" onClick={() => input.current?.click()}>
            <Upload size={14} /> Choose file
          </button>
          <span className={file ? '' : 'faint'}>{file ? file.name : 'no file chosen'}</span>
          <input ref={input} type="file" accept=".jks,.keystore,.ks,.p12,.pfx" hidden onChange={(e) => pick(e.target.files?.[0])} />
        </div>
        <div className="hint">Android: the keystore of your app (.jks, .keystore, .p12). Windows: your code signing certificate with its key (.pfx, .p12).</div>
      </div>
      <div className="field">
        <label className="label">For</label>
        <select className="select" value={platform} onChange={(e) => setPlatform(e.target.value as 'android' | 'windows')}>
          <option value="android">Android apps (.apk, .aab)</option>
          <option value="windows">Windows programs (.exe, .dll, .msi)</option>
        </select>
      </div>
      <div className="field">
        <label className="label">Name</label>
        <input className="input" value={name} maxLength={80} onChange={(e) => setName(e.target.value)} placeholder="My release key" />
      </div>
      <div className="field">
        <label className="label">Password of the file</label>
        <input className="input" type="password" autoComplete="off" value={password} onChange={(e) => setPassword(e.target.value)} placeholder="empty if it has none" />
      </div>
      <details className="field">
        <summary className="muted small" style={{ cursor: 'pointer' }}>
          The key has a password of its own, or the file has several keys
        </summary>
        <div className="field">
          <label className="label">Password of the key (optional)</label>
          <input className="input" type="password" autoComplete="off" value={keyPassword} onChange={(e) => setKeyPassword(e.target.value)} placeholder="empty = the same as the file" />
        </div>
        <div className="field">
          <label className="label">Alias (optional)</label>
          <input className="input mono" value={alias} maxLength={255} spellCheck={false} autoCapitalize="none" onChange={(e) => setAlias(e.target.value)} placeholder="only needed with several keys" />
        </div>
      </details>
      {error && <div className="form-error" style={{ marginTop: 14 }}>{error}</div>}
      <p className="faint small" style={{ marginTop: 14 }}>
        The key is stored encrypted and used only to sign your own projects' apps. It cannot be downloaded again and the AI never gets to see it — keep your own
        copy of the file: without it, an Android app can never be updated.
      </p>
    </Modal>
  );
}

/** Account page: the keys this user's apps are signed with. */
export function SigningCard() {
  const ui = useUi();
  const [data, setData] = useState<SigningKeys | null>(null);
  const [adding, setAdding] = useState(false);

  const load = useCallback(async () => {
    try {
      setData(await api<SigningKeys>('/signing/keys'));
    } catch (err) {
      ui.toast(errMsg(err), 'error');
    }
  }, [ui]);
  useEffect(() => {
    void load();
  }, [load]);

  const act = async (fn: () => Promise<unknown>) => {
    try {
      await fn();
      await load();
    } catch (err) {
      ui.toast(errMsg(err), 'error');
    }
  };
  const remove = async (k: SigningKey) => {
    const ok = await ui.confirm({
      title: `Remove “${k.name}”?`,
      body: 'The Studio forgets this key and cannot give it back. Apps that are signed already stay as they are. Make sure that you still have the file yourself.',
      confirm: 'Remove key',
      danger: true,
    });
    if (ok) await act(() => api(`/signing/keys/${k.id}`, { method: 'DELETE' }));
  };
  const copy = async (what: string, text: string) => ui.toast((await copyText(text)) ? `${what} copied` : 'Copying is not allowed here', 'info');

  const missing = data ? [!data.tools.apk && 'Android apps', !data.tools.windows && 'Windows programs'].filter(Boolean) : [];
  return (
    <div className="card" id="signing">
      <div className="card-head">
        <FileKey size={18} color="var(--accent)" />
        <h2 className="grow">App signing keys</h2>
        <button className="btn sm" onClick={() => setAdding(true)} disabled={!data || data.keys.length >= data.max}>
          <Plus size={14} /> Add key
        </button>
      </div>
      <div className="card-body stack">
        <p className="muted small" style={{ margin: 0 }}>
          Add the key of your apps, and the Studio signs what your projects build: Android apps with your keystore, Windows programs with your code signing
          certificate. Apps in <code className="code-inline">exports/</code> are signed after each AI turn; “Sign” in the menu of a file does it at once.
        </p>
        {!data && <Spinner />}
        {missing.length > 0 && <div className="notice warn small">This Studio was built without the tools to sign {missing.join(' and ')}.</div>}
        {data?.keys.map((k) => (
          <div key={k.id} className="sign-key">
            <div className="row wrap" style={{ gap: 8 }}>
              {k.platform === 'android' ? <Smartphone size={16} /> : <FileKey size={16} />}
              <b>{k.name}</b>
              <span className="badge">{PLATFORM_LABEL[k.platform]}</span>
              {k.isDefault && <span className="badge accent">default</span>}
              {k.expired && <span className="badge danger">expired</span>}
            </div>
            <div className="small muted" style={{ overflowWrap: 'anywhere' }}>
              {k.subject || 'no name in the certificate'}
              {k.platform === 'windows' && (k.selfSigned ? ' · self-signed (Windows still warns)' : ` · issued by ${/CN=([^,]+)/.exec(k.issuer)?.[1] ?? k.issuer}`)}
              {' · '}
              {k.expired ? 'expired' : 'valid until'} {new Date(k.notAfter).toLocaleDateString()}
              {k.lastUsedAt ? ` · last used ${timeAgo(k.lastUsedAt)}` : ''}
            </div>
            <div className="row wrap" style={{ gap: 6, marginLeft: -8 }}>
              <button className="btn sm ghost" title={`Copy the SHA-256 fingerprint: ${k.sha256}`} onClick={() => void copy('SHA-256 fingerprint', k.sha256)}>
                <Fingerprint size={14} /> SHA-256
              </button>
              <button className="btn sm ghost" title={`Copy the SHA-1 fingerprint: ${k.sha1}`} onClick={() => void copy('SHA-1 fingerprint', k.sha1)}>
                <Fingerprint size={14} /> SHA-1
              </button>
              {!k.isDefault && (
                <button className="btn sm ghost" onClick={() => void act(() => api(`/signing/keys/${k.id}`, { method: 'PATCH', body: { isDefault: true } }))}>
                  <Star size={14} /> Make default
                </button>
              )}
              <button className="btn sm ghost icon" style={{ marginLeft: 'auto' }} title="Remove" aria-label={`Remove ${k.name}`} onClick={() => void remove(k)}>
                <Trash2 size={14} />
              </button>
            </div>
          </div>
        ))}
        {data && !data.keys.length && <div className="faint small">No keys yet: Android apps are delivered as debug builds, Windows programs unsigned.</div>}
      </div>
      {adding && (
        <AddKeyModal
          onClose={() => setAdding(false)}
          onAdded={(k) => {
            setAdding(false);
            ui.toast(`“${k.name}” was added`);
            void load();
          }}
        />
      )}
    </div>
  );
}
