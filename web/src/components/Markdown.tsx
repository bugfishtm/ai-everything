import DOMPurify from 'dompurify';
import { marked } from 'marked';
import { memo, useMemo } from 'react';
import { rawUrl } from '../api';
import { projectPath, viewKind } from '../util';

marked.setOptions({ gfm: true, breaks: false });

DOMPurify.addHook('afterSanitizeAttributes', (node) => {
  if (node.tagName === 'A') {
    node.setAttribute('target', '_blank');
    node.setAttribute('rel', 'noopener noreferrer');
  }
});

/** Text about a project: its files are shown and linked, pictures open in the viewer (Lightbox.tsx). */
export interface MarkdownProject {
  id: number;
  /** absolute path of the project folder on the server */
  dir?: string;
  /** folder relative paths start from (a README in docs/); default: the project folder */
  base?: string;
}

const picture = (el: Element, projectId: number, path: string) => {
  el.setAttribute('data-lightbox', rawUrl(projectId, path));
  el.setAttribute('data-name', path);
};

/** Shows and links the project's own files. */
function linkFiles(doc: Document, p: MarkdownProject): void {
  const resolve = (s: string | null) => projectPath(s ?? '', { dir: p.dir, base: p.base });

  for (const img of doc.querySelectorAll('img')) {
    const path = resolve(img.getAttribute('src'));
    if (path) {
      img.setAttribute('src', rawUrl(p.id, path));
      img.setAttribute('loading', 'lazy');
      picture(img, p.id, path);
    }
  }
  for (const a of doc.querySelectorAll('a')) {
    const path = resolve(a.getAttribute('href'));
    if (!path || !/\.[A-Za-z0-9]{1,8}$/.test(path)) continue;
    a.setAttribute('href', rawUrl(p.id, path));
    // a link around a picture: one of the two is enough for the viewer
    if (viewKind(path) === 'image' && !a.querySelector('img')) picture(a, p.id, path);
  }
  // `exports/cover.png` — the usual way an AI names a file it made
  for (const code of doc.querySelectorAll('code')) {
    if (code.closest('pre, a') || code.children.length) continue;
    const text = code.textContent?.trim() ?? '';
    // a name, not a command that ends with one: spaces only after the first folder
    if (viewKind(text) !== 'image' || !/^[^*?<>|"'`{}$\r\n]+$/.test(text) || /\s/.test(text.split('/')[0])) continue;
    const path = resolve(text);
    if (!path) continue;
    const a = doc.createElement('a');
    a.setAttribute('href', rawUrl(p.id, path));
    a.setAttribute('target', '_blank');
    a.setAttribute('rel', 'noopener noreferrer');
    a.setAttribute('title', 'Show the picture');
    picture(a, p.id, path);
    code.replaceWith(a);
    a.appendChild(code);
  }
}

/** Pictures of other websites are not loaded (privacy, content security policy): a link instead of a broken one. */
function externalImages(doc: Document): void {
  for (const img of doc.querySelectorAll('img')) {
    const src = img.getAttribute('src') ?? '';
    if (!/^(https?:)?\/\//i.test(src)) continue;
    const label = img.getAttribute('alt') || src;
    if (img.closest('a')) {
      img.replaceWith(label);
      continue;
    }
    const a = doc.createElement('a');
    a.setAttribute('href', src);
    a.setAttribute('target', '_blank');
    a.setAttribute('rel', 'noopener noreferrer');
    a.textContent = label;
    img.replaceWith(a);
  }
}

export const Markdown = memo(function Markdown({ text, className, project }: { text: string; className?: string; project?: MarkdownProject }) {
  const id = project?.id;
  const dir = project?.dir;
  const base = project?.base;
  const html = useMemo(() => {
    // The text may come from anywhere: it is parsed into a document of its own, where nothing runs or
    // loads, and sanitized last. (The console may name a blocked event handler — that is this parsing.)
    const doc = new DOMParser().parseFromString(marked.parse(text ?? '', { async: false }) as string, 'text/html');
    if (id !== undefined) linkFiles(doc, { id, dir, base });
    externalImages(doc);
    return DOMPurify.sanitize(doc.body.innerHTML, { USE_PROFILES: { html: true } });
  }, [text, id, dir, base]);
  return <div className={`md ${className ?? ''}`} dangerouslySetInnerHTML={{ __html: html }} />;
});
