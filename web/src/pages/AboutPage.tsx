import { CodeXml, Container, ExternalLink, Globe, Scale, Sparkles, UserRound } from 'lucide-react';
import { Link } from 'react-router-dom';
import { PROJECT } from '../project';
import { useStudio } from '../store';

const LINKS = [
  { icon: CodeXml, color: '#a78bfa', title: 'GitHub', text: 'Source code, releases and issues', url: PROJECT.github },
  { icon: Container, color: '#38bdf8', title: 'Docker Hub', text: 'The ready-made image, one tag per version', url: PROJECT.dockerHub },
  { icon: Globe, color: '#34d399', title: 'bugfish.eu', text: 'Website of the developer', url: PROJECT.website },
];

function Out({ href, children }: { href: string; children: string }) {
  return (
    <a href={href} target="_blank" rel="noopener noreferrer">
      {children}
    </a>
  );
}

/** What this software is, who makes it, its license, and how it works with Claude. */
export function AboutPage() {
  const { meta } = useStudio();
  return (
    <div className="page stack-lg">
      <div className="hero">
        <div className="row wrap" style={{ gap: 12 }}>
          <h1>About {PROJECT.name}</h1>
          {meta?.version && <span className="badge accent">Version {meta.version}</span>}
          <span className="badge">GPL-3.0</span>
        </div>
        <p>
          A self-hosted creative workspace in one Docker container. Pick what you want to make, from a song or a picture to a game, an app or a website,
          describe it, and an AI builds it in a project of its own.
        </p>
      </div>

      <div className="about-grid links">
        {LINKS.map((l) => (
          <a key={l.url} className="area-card about-link" style={{ ['--area' as string]: l.color }} href={l.url} target="_blank" rel="noopener noreferrer">
            <span className="row" style={{ gap: 12 }}>
              <span className="area-icon">
                <l.icon size={20} />
              </span>
              <h3 className="grow">{l.title}</h3>
              <ExternalLink size={14} className="faint" />
            </span>
            <p>{l.text}</p>
            <span className="meta ellipsis">{l.url.replace('https://', '')}</span>
          </a>
        ))}
      </div>

      <div className="about-grid">
        <section className="card pad about-card">
          <h2>
            <UserRound size={17} /> Developer
          </h2>
          <p>
            {PROJECT.name} ({PROJECT.repo}) is developed by <b>{PROJECT.developer}</b>, on GitHub and Docker Hub as <b>{PROJECT.handle}</b>. More projects are
            on <Out href={PROJECT.website}>bugfish.eu</Out>.
          </p>
          <p>
            You can support the work or a good cause on the <Link to="/donate">Donate</Link> page.
          </p>
        </section>
        <section className="card pad about-card">
          <h2>
            <Scale size={17} /> License
          </h2>
          <p>
            Free software under the <Out href={PROJECT.license}>GNU General Public License v3.0</Out>. You may use, study, share and change it. It comes without
            any warranty.
          </p>
          <p>
            What you make with it is yours. Included software keeps its own licenses: <Out href={PROJECT.thirdParty}>third-party software</Out>.
          </p>
        </section>
      </div>

      <section className="card pad about-card">
        <h2>
          <Sparkles size={17} /> How it works with Claude
        </h2>
        <p>
          The Studio has no AI of its own. It runs Claude Code, Anthropic's coding agent, which this server downloads from the official source. Everyone connects{' '}
          <b>their own</b> Claude subscription or API key under <Link to="/account">Account & AI</Link>.
        </p>
        <p>
          You describe what you want in the chat of a project. Claude then works on the files of that project with the Studio's tools, and each of its turns
          is saved as a version you can go back to. An admin can switch on other AIs as well.
        </p>
        <p className="faint small">
          {PROJECT.name} is independent and not affiliated with or endorsed by Anthropic. Claude and Claude Code are trademarks of Anthropic, PBC.
        </p>
      </section>
    </div>
  );
}
