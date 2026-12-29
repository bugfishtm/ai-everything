import {
  AudioLines,
  Box,
  ChevronDown,
  ChevronRight,
  Clapperboard,
  Download,
  Film,
  Image as ImageIcon,
  Ellipsis,
  FileKey,
  FilePlus,
  FolderPlus,
  FolderUp,
  Library,
  Package,
  Pencil,
  RefreshCw,
  Trash2,
  Upload,
} from 'lucide-react';
import { useCallback, useEffect, useRef, useState, type DragEvent, type MouseEvent as RMouseEvent } from 'react';
import { api, downloadUrl, errMsg, upload, type SignResult, type TreeNode } from '../api';
import { cls, dirname, formatBytes } from '../util';
import { ContextMenu, FileIcon, Spinner, useUi, type MenuItem } from './ui';

interface Props {
  projectId: number;
  tree: TreeNode | null;
  loading: boolean;
  selected: string | null;
  onOpen: (path: string) => void;
  onRefresh: () => void;
  onAddToLibrary: (paths: string[]) => void;
  onDeleted?: (path: string) => void;
}

interface Picked {
  file: File;
  path: string;
}

/** Content of a folder that was loaded on its own: when it was opened, or with “Show more”. */
interface Loaded {
  children: TreeNode[];
  more: number;
  /** how many entries were asked for */
  limit: number;
  error?: string;
}
/** as DIR_PAGE and TREE_MAX of the server */
const PAGE = 1000;
const MAX_SHOWN = 20_000;

/** A long list of upload errors does not fit into a notice. */
const someErrors = (errors: string[]) => [...errors.slice(0, 5), ...(errors.length > 5 ? [`… and ${errors.length - 5} more`] : [])].join('\n');

async function filesFromDrop(dt: DataTransfer): Promise<Picked[]> {
  const entries = [...dt.items].map((i) => i.webkitGetAsEntry?.()).filter((e): e is FileSystemEntry => !!e);
  if (!entries.length) return [...dt.files].map((f) => ({ file: f, path: f.name }));
  const out: Picked[] = [];
  const walk = async (entry: FileSystemEntry, prefix: string): Promise<void> => {
    if (entry.isFile) {
      const file = await new Promise<File>((res, rej) => (entry as FileSystemFileEntry).file(res, rej));
      out.push({ file, path: prefix + entry.name });
    } else if (entry.isDirectory) {
      const reader = (entry as FileSystemDirectoryEntry).createReader();
      for (;;) {
        const batch = await new Promise<FileSystemEntry[]>((res, rej) => reader.readEntries(res, rej));
        if (!batch.length) break;
        for (const e of batch) await walk(e, `${prefix}${entry.name}/`);
      }
    }
  };
  for (const e of entries) await walk(e, '');
  return out;
}

export function FileTree({ projectId, tree, loading, selected, onOpen, onRefresh, onAddToLibrary, onDeleted }: Props) {
  const ui = useUi();
  const [expanded, setExpanded] = useState<Set<string>>(() => new Set(['src', 'exports', 'assets']));
  const [loaded, setLoaded] = useState<Record<string, Loaded>>({});
  const [loadingMore, setLoadingMore] = useState<string | null>(null);
  const [menu, setMenu] = useState<{ x: number; y: number; node: TreeNode | null } | null>(null);
  const [drop, setDrop] = useState(false);
  const [uploading, setUploading] = useState<number | null>(null);
  const fileInput = useRef<HTMLInputElement>(null);
  const folderInput = useRef<HTMLInputElement>(null);
  const uploadDir = useRef('');

  const loadDir = useCallback(
    async (path: string, limit: number): Promise<Loaded> => {
      try {
        const r = await api<{ tree: TreeNode }>(`/projects/${projectId}/tree?path=${encodeURIComponent(path)}&limit=${limit}`);
        return { children: r.tree.children ?? [], more: r.tree.more ?? 0, limit };
      } catch (err) {
        return { children: [], more: 0, limit, error: errMsg(err) };
      }
    },
    [projectId],
  );

  const toggle = (node: TreeNode) => {
    const open = !expanded.has(node.path);
    setExpanded((s) => {
      const n = new Set(s);
      if (open) n.add(node.path);
      else n.delete(node.path);
      return n;
    });
    // opening it again tries again
    if (open && loaded[node.path]?.error) {
      setLoaded((l) => {
        const { [node.path]: _failed, ...rest } = l;
        return rest;
      });
    }
  };

  // Folders the server did not send the content of are loaded once they are open and in view —
  // however they were opened (a click, an upload into them, or open from the start like src/).
  const pending = useRef(new Set<string>());
  useEffect(() => {
    const walk = (nodes: TreeNode[]) => {
      for (const n of nodes) {
        if (n.type !== 'dir' || !expanded.has(n.path)) continue;
        const children = loaded[n.path]?.children ?? n.children;
        if (children) walk(children);
        else if (n.lazy && !pending.current.has(n.path)) {
          pending.current.add(n.path);
          void loadDir(n.path, PAGE).then((r) => {
            pending.current.delete(n.path);
            setLoaded((l) => ({ ...l, [n.path]: r }));
          });
        }
      }
    };
    walk(loaded['']?.children ?? tree?.children ?? []);
  }, [tree, expanded, loaded, loadDir]);

  // The project changed: what was loaded separately is old now, too.
  const current = useRef({ expanded, loaded });
  useEffect(() => {
    current.current = { expanded, loaded };
  });
  useEffect(() => {
    let stale = false;
    const { expanded: open, loaded: had } = current.current;
    const paths = Object.keys(had);
    if (!tree || !paths.length) return;
    const keep = paths.filter((p) => p === '' || (open.has(p) && !had[p].error));
    void Promise.all(keep.map(async (p) => [p, await loadDir(p, had[p].limit)] as const)).then((fresh) => {
      if (stale) return;
      const next = Object.fromEntries(fresh.filter(([, r]) => !r.error)); // (an error: the folder is gone)
      setLoaded((l) => ({ ...Object.fromEntries(Object.entries(l).filter(([p]) => !paths.includes(p))), ...next }));
    });
    return () => {
      stale = true;
    };
  }, [tree, loadDir]);

  const showMore = async (path: string, shown: number) => {
    setLoadingMore(path);
    const r = await loadDir(path, Math.min(MAX_SHOWN, Math.max(PAGE, shown) * 2));
    setLoadingMore(null);
    if (r.error) ui.toast(r.error, 'error');
    else setLoaded((l) => ({ ...l, [path]: r }));
  };

  const doUpload = async (files: Picked[], dir: string) => {
    if (!files.length) return;
    const form = new FormData();
    for (const f of files) form.append('files', f.file, f.path);
    setUploading(0);
    try {
      const r = await upload<{ saved: string[]; errors: string[] }>(`/projects/${projectId}/upload?dir=${encodeURIComponent(dir)}`, form, setUploading);
      if (r.errors.length) ui.toast(someErrors(r.errors), 'error');
      if (r.saved.length) ui.toast(`Uploaded ${r.saved.length} file${r.saved.length === 1 ? '' : 's'}`);
      if (dir) setExpanded((s) => new Set(s).add(dir));
      onRefresh();
    } catch (err) {
      ui.toast(errMsg(err), 'error');
    } finally {
      setUploading(null);
    }
  };

  const newFile = async (dir: string) => {
    const name = await ui.prompt('New file', '', dir ? `in ${dir}/` : 'in the project root');
    if (!name) return;
    const path = dir ? `${dir}/${name}` : name;
    try {
      // songs, 3D scenes and stick scenes start from the tool's starter — an empty file would not even pass Check
      if (/\.(song|scene|stick|image|video)\.ya?ml$/i.test(name)) await api(`/projects/${projectId}/tools/new`, { body: { path } });
      else await api(`/projects/${projectId}/file`, { method: 'PUT', body: { path, content: '' } });
      if (dir) setExpanded((s) => new Set(s).add(dir));
      onRefresh();
      onOpen(path);
    } catch (err) {
      ui.toast(errMsg(err), 'error');
    }
  };
  /** A new song / 3D scene / stick animation from one of the tool's templates. */
  const newFromStarter = async (dir: string, kind: { label: string; suffix: string; templates: string[] }) => {
    const base = dir || 'src';
    const name = await ui.prompt(`New ${kind.label}`, `my-${kind.label.split(' ').pop()}`, `File name — saved as ${base}/<name>${kind.suffix}`);
    if (!name) return;
    const clean = name.trim().replace(/\.(song|scene|stick|image|video)\.ya?ml$/i, '').replace(/[^A-Za-z0-9._ -]+/g, '-').replace(/\s+/g, '-');
    if (!clean) return;
    let template: string | undefined;
    if (kind.templates.length > 1) {
      const t = await ui.prompt('Start from', kind.templates[0], `Template: ${kind.templates.join(' · ')}`);
      if (t === null) return;
      template = t.trim().toLowerCase() || undefined;
    }
    const path = `${base}/${clean}${kind.suffix}`;
    try {
      await api(`/projects/${projectId}/tools/new`, { body: { path, ...(template ? { template } : {}) } });
      setExpanded((s) => new Set(s).add(base));
      onRefresh();
      onOpen(path);
    } catch (err) {
      ui.toast(errMsg(err), 'error');
    }
  };
  const newFolder = async (dir: string) => {
    const name = await ui.prompt('New folder', '', dir ? `in ${dir}/` : 'in the project root');
    if (!name) return;
    try {
      await api(`/projects/${projectId}/fs/mkdir`, { body: { path: dir ? `${dir}/${name}` : name } });
      if (dir) setExpanded((s) => new Set(s).add(dir));
      onRefresh();
    } catch (err) {
      ui.toast(errMsg(err), 'error');
    }
  };
  const rename = async (node: TreeNode) => {
    const name = await ui.prompt('Rename', node.name);
    if (!name || name === node.name) return;
    const parent = dirname(node.path);
    try {
      await api(`/projects/${projectId}/fs/move`, { body: { from: node.path, to: parent ? `${parent}/${name}` : name } });
      onRefresh();
    } catch (err) {
      ui.toast(errMsg(err), 'error');
    }
  };
  const remove = async (node: TreeNode) => {
    const ok = await ui.confirm({
      title: `Delete ${node.type === 'dir' ? 'folder' : 'file'}?`,
      body: (
        <>
          <b>{node.path}</b> will be deleted. Committed versions stay in the project history.
        </>
      ),
      confirm: 'Delete',
      danger: true,
    });
    if (!ok) return;
    try {
      await api(`/projects/${projectId}/fs/delete`, { body: { path: node.path } });
      onDeleted?.(node.path);
      onRefresh();
    } catch (err) {
      ui.toast(errMsg(err), 'error');
    }
  };

  const installPack = async (path: string) => {
    try {
      const r = await api<{ pack: { id: string; name: string; itemCount: number } }>('/packs/install', { body: { projectId, path } });
      ui.toast(
        <>
          Installed pack “{r.pack.name}” ({r.pack.itemCount} items) — use it as <code>{r.pack.id}/…</code>. <a href={`/packs?pack=user:${r.pack.id}`}>Open</a>
        </>,
      );
    } catch (err) {
      ui.toast(errMsg(err), 'error');
    }
  };

  /** with the user's own key, on the server (Account page → App signing keys) */
  const sign = async (path: string) => {
    ui.toast(`Signing ${path} …`);
    try {
      const { signed } = await api<{ signed: SignResult }>(`/projects/${projectId}/sign`, { body: { path } });
      ui.toast(`${signed.path} is signed with “${signed.key.name}”${signed.notes.length ? ` — ${signed.notes.join('; ')}` : ''}`);
      onRefresh();
    } catch (err) {
      ui.toast(errMsg(err), 'error');
    }
  };

  const menuItems = (node: TreeNode | null): MenuItem[] => {
    const dir = node ? (node.type === 'dir' ? node.path : dirname(node.path)) : '';
    const items: MenuItem[] = [];
    if (!node || node.type === 'dir') {
      items.push(
        { label: 'New file', icon: <FilePlus size={15} />, onClick: () => newFile(dir) },
        { label: 'New folder', icon: <FolderPlus size={15} />, onClick: () => newFolder(dir) },
        {
          label: 'New song',
          icon: <AudioLines size={15} />,
          onClick: () => newFromStarter(dir, { label: 'song', suffix: '.song.yaml', templates: ['basic', 'gm', 'ambient', 'lofi', 'chiptune', 'house'] }),
        },
        {
          label: 'New 3D scene',
          icon: <Box size={15} />,
          onClick: () => newFromStarter(dir, { label: '3D scene', suffix: '.scene.yaml', templates: ['basic', 'props', 'terrain', 'organic'] }),
        },
        {
          label: 'New stick animation',
          icon: <Clapperboard size={15} />,
          onClick: () => newFromStarter(dir, { label: 'stick animation', suffix: '.stick.yaml', templates: ['fight', 'talk', 'dance', 'blank'] }),
        },
        {
          label: 'New picture',
          icon: <ImageIcon size={15} />,
          onClick: () => newFromStarter(dir, { label: 'picture', suffix: '.image.yaml', templates: ['poster', 'icon', 'pixel', 'texture', 'banner', 'blank'] }),
        },
        {
          label: 'New video',
          icon: <Film size={15} />,
          onClick: () => newFromStarter(dir, { label: 'video', suffix: '.video.yaml', templates: ['trailer', 'slideshow', 'social', 'blank'] }),
        },
        {
          label: 'Upload files here',
          icon: <Upload size={15} />,
          onClick: () => {
            uploadDir.current = dir;
            fileInput.current?.click();
          },
        },
      );
    }
    if (node) {
      if (items.length) items.push({ label: '', divider: true, onClick: () => {} });
      if (node.type === 'file') items.push({ label: 'Open', icon: <FileIcon name={node.name} />, onClick: () => onOpen(node.path) });
      items.push(
        {
          label: node.type === 'dir' ? 'Download as zip' : 'Download',
          icon: <Download size={15} />,
          onClick: () => window.open(downloadUrl(projectId, node.path), '_blank'),
        },
        { label: 'Add to library…', icon: <Library size={15} />, onClick: () => onAddToLibrary([node.path]) },
        ...(node.type === 'dir'
          ? [{ label: 'Install as pack', icon: <Package size={15} />, onClick: () => installPack(node.path) }]
          : []),
        ...(node.type === 'file' && /\.(apk|aab|exe|dll|msi)$/i.test(node.name) ? [{ label: 'Sign', icon: <FileKey size={15} />, onClick: () => sign(node.path) }] : []),
        { label: 'Rename', icon: <Pencil size={15} />, onClick: () => rename(node) },
        { label: '', divider: true, onClick: () => {} },
        { label: 'Delete', icon: <Trash2 size={15} />, danger: true, onClick: () => remove(node) },
      );
    }
    return items;
  };

  const openMenu = (e: RMouseEvent, node: TreeNode | null) => {
    e.preventDefault();
    e.stopPropagation();
    setMenu({ x: e.clientX, y: e.clientY, node });
  };

  /** the last line of a folder that has more entries than are shown */
  const renderMore = (path: string, shown: number, more: number, depth: number) =>
    more > 0 && (
      <div className="faint small" style={{ padding: `3px 6px 5px ${30 + depth * 14}px` }}>
        {more.toLocaleString()} more{' '}
        {shown < MAX_SHOWN ? (
          <button className="btn ghost sm" disabled={loadingMore !== null} onClick={() => void showMore(path, shown)}>
            {loadingMore === path && <Spinner size={12} />} Show more
          </button>
        ) : (
          '— use the Shell tab for a folder this large'
        )}
      </div>
    );

  const renderNodes = (nodes: TreeNode[], depth: number) =>
    nodes.map((n) => {
      const open = expanded.has(n.path);
      const own = loaded[n.path];
      const children = own?.children ?? n.children;
      return (
        <div key={n.path}>
          <div
            className={cls('tnode', selected === n.path && 'sel')}
            style={{ paddingLeft: 6 + depth * 14 }}
            onClick={() => (n.type === 'dir' ? toggle(n) : onOpen(n.path))}
            onContextMenu={(e) => openMenu(e, n)}
            title={n.path}
          >
            {n.type === 'dir' ? (
              open ? <ChevronDown size={14} /> : <ChevronRight size={14} />
            ) : (
              <span style={{ width: 14, flex: 'none' }} />
            )}
            <FileIcon name={n.name} dir={n.type === 'dir'} open={open} link={n.type === 'link'} />
            <span className="name">{n.name}</span>
            {n.type === 'file' && n.size !== undefined && <span className="size">{formatBytes(n.size)}</span>}
            <button className="btn ghost sm icon more" onClick={(e) => openMenu(e, n)} aria-label="More">
              <Ellipsis size={14} />
            </button>
          </div>
          {n.type === 'dir' && open && (
            <div>
              {children ? renderNodes(children, depth + 1) : <div className="faint small" style={{ paddingLeft: 30 + depth * 14 }}>loading…</div>}
              {children && !children.length && <div className="faint small" style={{ paddingLeft: 34 + depth * 14 }}>{own?.error ? `could not be opened: ${own.error}` : 'empty'}</div>}
              {children && renderMore(n.path, children.length, own ? own.more : (n.more ?? 0), depth + 1)}
            </div>
          )}
        </div>
      );
    });

  const rootNodes = loaded['']?.children ?? tree?.children ?? [];

  const onDrop = async (e: DragEvent) => {
    e.preventDefault();
    setDrop(false);
    const files = await filesFromDrop(e.dataTransfer);
    await doUpload(files, '');
  };

  return (
    <>
      <div className="tree-tools">
        <span className="muted small" style={{ fontWeight: 600, paddingLeft: 4 }}>
          FILES
        </span>
        <span className="spacer" />
        {uploading !== null && (
          <span className="small faint row">
            <Spinner size={12} /> {uploading}%
          </span>
        )}
        <button className="btn ghost sm icon" title="New file" onClick={() => newFile('')}>
          <FilePlus size={15} />
        </button>
        <button className="btn ghost sm icon" title="New folder" onClick={() => newFolder('')}>
          <FolderPlus size={15} />
        </button>
        <button
          className="btn ghost sm icon"
          title="Upload files"
          onClick={() => {
            uploadDir.current = '';
            fileInput.current?.click();
          }}
        >
          <Upload size={15} />
        </button>
        <button
          className="btn ghost sm icon"
          title="Upload a folder"
          onClick={() => {
            uploadDir.current = '';
            folderInput.current?.click();
          }}
        >
          <FolderUp size={15} />
        </button>
        <button className="btn ghost sm icon" title="Refresh" onClick={onRefresh}>
          {loading ? <Spinner size={14} /> : <RefreshCw size={14} />}
        </button>
      </div>
      <div
        className={cls('tree', drop && 'drop')}
        onContextMenu={(e) => openMenu(e, null)}
        onDragOver={(e) => {
          e.preventDefault();
          setDrop(true);
        }}
        onDragLeave={() => setDrop(false)}
        onDrop={onDrop}
      >
        {tree?.children ? (
          <>
            {renderNodes(rootNodes, 0)}
            {renderMore('', rootNodes.length, loaded[''] ? loaded[''].more : (tree.more ?? 0), 0)}
          </>
        ) : (
          <div className="faint small" style={{ padding: 12 }}>{loading ? 'loading…' : 'The files could not be loaded — use the refresh button above to try again.'}</div>
        )}
        <div className="faint small" style={{ padding: '14px 10px' }}>
          Drop files here to upload
        </div>
      </div>
      <input
        ref={fileInput}
        type="file"
        multiple
        hidden
        onChange={(e) => {
          const files = [...(e.target.files ?? [])].map((f) => ({ file: f, path: f.name }));
          e.target.value = '';
          void doUpload(files, uploadDir.current);
        }}
      />
      <input
        ref={folderInput}
        type="file"
        multiple
        hidden
        // @ts-expect-error non-standard but widely supported
        webkitdirectory=""
        onChange={(e) => {
          const files = [...(e.target.files ?? [])].map((f) => ({ file: f, path: f.webkitRelativePath || f.name }));
          e.target.value = '';
          void doUpload(files, uploadDir.current);
        }}
      />
      {menu && <ContextMenu x={menu.x} y={menu.y} items={menuItems(menu.node)} onClose={() => setMenu(null)} />}
    </>
  );
}
