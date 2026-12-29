import { CodeXml, ExternalLink, Heart, HeartHandshake } from 'lucide-react';
import { PROJECT } from '../project';

/** Points to the donation page of the developer. Nothing is paid inside the Studio. */
export function DonatePage() {
  return (
    <div className="page stack-lg">
      <div className="hero donate-hero">
        <span className="area-icon" style={{ ['--area' as string]: 'var(--heart)' }}>
          <Heart size={20} />
        </span>
        <h1 style={{ marginTop: 14 }}>Donate</h1>
        <p>
          {PROJECT.name} is free and open source. If you like it and want to give something back, you can support the software or one of the good causes
          picked by {PROJECT.developer}.
        </p>
        <div className="row wrap" style={{ marginTop: 20, gap: 12 }}>
          <a className="btn primary lg" href={PROJECT.donate} target="_blank" rel="noopener noreferrer">
            <Heart size={17} /> Donate on bugfish.eu <ExternalLink size={14} />
          </a>
          <span className="faint small mono">{PROJECT.donate}</span>
        </div>
      </div>

      <div className="about-grid">
        <section className="card pad about-card">
          <h2>
            <CodeXml size={17} /> For the software
          </h2>
          <p>Helps {PROJECT.developer} to keep building, testing and maintaining {PROJECT.name} and the other free projects on bugfish.eu.</p>
        </section>
        <section className="card pad about-card">
          <h2>
            <HeartHandshake size={17} /> For good causes
          </h2>
          <p>Prefer to help people in need? The same page lists charities you can give to instead.</p>
        </section>
      </div>

      <p className="faint small">The page opens in a new tab and nothing is paid inside the Studio. Donations are voluntary: every function stays free, with or without one.</p>
    </div>
  );
}
