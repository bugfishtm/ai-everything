/**
 * The PHP versions of this image (Dockerfile: PHP_VERSIONS) and which one a WordPress site uses.
 *
 * Every version comes as a pair: /usr/sbin/php-fpmX.Y answers the website, /usr/bin/phpX.Y runs
 * WP-CLI and `php` in the project's shells. Both always belong to the version chosen for the project
 * (wordpress_sites.php_version) — the machine-wide `php` is never used for a site, and the number
 * shown to people is what the site's own PHP-FPM reports.
 *
 * WP-CLI starts through `#!/usr/bin/env php`, so whichever `php` comes first on PATH runs it. Each
 * project therefore gets a folder with a single link, /data/wordpress/php/<project>/php, that goes in
 * front of PATH (lib/system.ts, docker/profile.sh for login shells). Changing the version only changes
 * the link: shells that are already open use the new version at once.
 */
import fsp from 'node:fs/promises';
import path from 'node:path';
import { config } from './config.js';
import { phpDirOfProject, run } from './lib/system.js';
import { getSetting } from './settings.js';

export interface PhpBuild {
  /** "8.4" — what a project stores */
  version: string;
  /** "8.4.29" — reported by this version's PHP-FPM */
  full: string;
  fpm: string;
  cli: string;
}

/** The end of upstream security support (php.net/supported-versions). */
const SECURITY_UNTIL: Record<string, string> = {
  '7.4': '2022-11-28',
  '8.0': '2023-11-26',
  '8.1': '2025-12-31',
  '8.2': '2026-12-31',
  '8.3': '2027-12-31',
  '8.4': '2028-12-31',
  '8.5': '2029-12-31',
  '8.6': '2030-12-31',
};
/** how long before the end the Studio starts to mention it */
const SOON_DAYS = 120;
/** what new sites get when neither the admin nor WORDPRESS_PHP_VERSION says otherwise */
const PREFERRED = '8.4';

export const PHP_VERSION_RE = /^\d{1,2}\.\d{1,2}$/;
const DEFAULT_KEY = 'wordpress_php_default';

let builds: PhpBuild[] = [];

const compare = (a: string, b: string) => a.localeCompare(b, undefined, { numeric: true });

/** Looks for complete pairs (PHP-FPM + command line) of every version — at start-up. */
export async function detectPhp(): Promise<PhpBuild[]> {
  const sbin = await fsp.readdir('/usr/sbin').catch(() => [] as string[]);
  const found: PhpBuild[] = [];
  for (const name of sbin) {
    const version = /^php-fpm(\d+\.\d+)$/.exec(name)?.[1];
    if (!version) continue;
    const fpm = path.join('/usr/sbin', name);
    const cli = path.join('/usr/bin', `php${version}`);
    if (!(await fsp.stat(cli).catch(() => null))?.isFile()) continue;
    const v = await run(fpm, ['-v'], { timeoutMs: 15_000 }).catch(() => null);
    const full = v?.code === 0 ? /^PHP (\d+\.\d+\.\d+\S*)/m.exec(v.stdout)?.[1] : undefined;
    if (!full) {
      console.warn(`[php] ${fpm} does not start — PHP ${version} is not offered`);
      continue;
    }
    found.push({ version, full, fpm, cli });
  }
  builds = found.sort((a, b) => compare(a.version, b.version));
  return builds;
}

export const phpBuilds = (): PhpBuild[] => builds;
export const phpInstalled = (version: string): boolean => builds.some((b) => b.version === version);

/**
 * The build a site runs on. A chosen version that this image does not have (built with other
 * PHP_VERSIONS) is replaced by the next higher one for the time being — the choice itself stays.
 */
export function phpBuildFor(version: string): PhpBuild | null {
  return builds.find((b) => b.version === version) ?? builds.find((b) => compare(b.version, version) > 0) ?? builds.at(-1) ?? null;
}

export type PhpSupport = 'ok' | 'soon' | 'ended' | 'unknown';

/** Whether PHP's makers still fix security problems in this version. */
export function phpSupport(version: string, now = Date.now()): { until: string | null; state: PhpSupport } {
  const until = SECURITY_UNTIL[version] ?? null;
  if (!until) return { until, state: 'unknown' };
  const end = Date.parse(`${until}T23:59:59Z`);
  return { until, state: now > end ? 'ended' : end - now < SOON_DAYS * 86_400_000 ? 'soon' : 'ok' };
}

/** The installed versions for the pickers, newest first. */
export function phpChoices() {
  return [...builds].reverse().map((b) => {
    const s = phpSupport(b.version);
    return { version: b.version, full: b.full, securityUntil: s.until, support: s.state };
  });
}
export type PhpChoice = ReturnType<typeof phpChoices>[number];

/** Version of new sites: the admin's choice → WORDPRESS_PHP_VERSION → 8.4 → the newest one. */
export async function defaultPhpVersion(): Promise<string> {
  const chosen = await getSetting<string>(DEFAULT_KEY, '');
  for (const v of [chosen, config.wordpress.phpVersion, PREFERRED]) if (v && phpInstalled(v)) return v;
  return builds.at(-1)?.version ?? PREFERRED;
}
export { DEFAULT_KEY as PHP_DEFAULT_KEY };

// ---------------------------------------------------------------------------
// `php` of a project (WP-CLI, the AI's shell, the terminal)
// ---------------------------------------------------------------------------
/** Points the project's `php` to a version. The folder belongs to root: users can only run it. */
export async function linkProjectPhp(projectId: number, build: PhpBuild): Promise<string> {
  const dir = phpDirOfProject(projectId);
  const link = path.join(dir, 'php');
  if ((await fsp.readlink(link).catch(() => '')) === build.cli) return dir;
  await fsp.mkdir(dir, { recursive: true });
  await fsp.chmod(path.dirname(dir), 0o711);
  await fsp.chmod(dir, 0o755);
  // replaced in one step — a WP-CLI starting at this moment finds the old or the new one, never none
  const tmp = `${link}.${process.pid}.${Date.now()}`;
  await fsp.symlink(build.cli, tmp);
  await fsp.rename(tmp, link);
  return dir;
}

export async function unlinkProjectPhp(projectId: number): Promise<void> {
  await fsp.rm(phpDirOfProject(projectId), { recursive: true, force: true }).catch(() => {});
}
