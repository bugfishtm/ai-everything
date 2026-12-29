import { useEffect } from 'react';
import { useStudio } from '../store';

/**
 * Impressum and privacy policy of whoever runs this Studio (Admin → Legal links): a thin bar at the
 * bottom of every page, the login included. `has-legal` makes the layout leave room for it (styles.css).
 */
export function LegalBar() {
  const { meta } = useStudio();
  const links = [
    { label: 'Impressum', url: meta?.legal?.impressumUrl },
    { label: 'Privacy', url: meta?.legal?.privacyUrl },
  ].filter((l): l is { label: string; url: string } => !!l.url);
  const shown = links.length > 0;

  useEffect(() => {
    document.documentElement.classList.toggle('has-legal', shown);
    return () => document.documentElement.classList.remove('has-legal');
  }, [shown]);

  if (!shown) return null;
  return (
    <footer className="legal-bar">
      {links.map((l) => (
        <a key={l.label} href={l.url} target="_blank" rel="noopener noreferrer">
          {l.label}
        </a>
      ))}
    </footer>
  );
}
