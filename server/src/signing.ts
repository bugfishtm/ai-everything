/**
 * App signing keys: everybody can store the keys their apps are signed with — an Android keystore
 * (.jks, .keystore, .p12) or a Windows code signing certificate (.pfx, .p12) — on the Account page.
 * The Studio then signs what their projects build: .apk and .aab, .exe, .dll and .msi.
 *
 * The key never reaches the user's sandbox, where the AI and downloaded build tools run: a file is
 * copied out of the project, signed here and written back. So a project can have files signed, but
 * nothing in it can take the key away.
 *  - At upload the key is moved into a PKCS#12 file with a random password; both are stored encrypted
 *    (APP_SECRET). The user's own password is used once and not kept.
 *  - The signing programs read files nobody checked. They run without privileges under an account that
 *    does nothing else (runAsSigner), one job at a time, in a folder that is deleted afterwards.
 *    Passwords are handed over in their environment or a file in that folder, never as arguments.
 *
 * Used by: the "Sign" entry of the file tree, `studio sign` (AI, terminal), and the end of every AI
 * turn, when unsigned apps in exports/ are signed by themselves.
 */
import crypto from 'node:crypto';
import fs from 'node:fs';
import fsp from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { Transform } from 'node:stream';
import { pipeline } from 'node:stream/promises';
import { Router } from 'express';
import { z } from 'zod';
import { agentContext } from './agent.js';
import { config } from './config.js';
import { exec, q, q1 } from './db.js';
import { hooks } from './hooks.js';
import { decryptSecret, encryptSecret, randomToken } from './lib/crypto.js';
import { HttpError, intParam, parse } from './lib/http.js';
import { chownToSigner, ensureSysUser, runAs, runAsSigner, type RunResult, type SysUser, spawnAsSigner, systemBin } from './lib/system.js';
import { listTree, relOf, resolveAnyIn, type TreeNode, userReadStream, userStat, userWriteStream, waitChild } from './lib/userfs.js';
import { getProjectRow, loadOwnedProject, notifyProjectChanged, projectDir, type ProjectRow } from './projects.js';
import { publish } from './ws.js';

export type SignPlatform = 'android' | 'windows';

const MAX_KEYS = 20;
const MAX_KEY_FILE = 1024 * 1024;
/** what the end of an AI turn signs by itself — libraries (.dll) only on request */
const AUTO_EXT = /\.(apk|aab|exe|msi)$/i;
const TOOL_TIMEOUT = 10 * 60_000;

interface KeyRow {
  id: number;
  owner_id: number;
  name: string;
  platform: SignPlatform;
  alias: string | null;
  store_enc: string;
  pass_enc: string;
  subject: string;
  issuer: string;
  sha256: string;
  sha1: string;
  not_before: Date;
  not_after: Date;
  is_default: number;
  created_at: Date;
  last_used_at: Date | null;
}

function publicKey(k: KeyRow) {
  return {
    id: k.id,
    name: k.name,
    platform: k.platform,
    alias: k.alias,
    subject: k.subject,
    selfSigned: k.subject === k.issuer,
    issuer: k.issuer,
    sha256: k.sha256,
    sha1: k.sha1,
    notBefore: k.not_before,
    notAfter: k.not_after,
    expired: k.not_after.getTime() < Date.now(),
    isDefault: !!k.is_default,
    createdAt: k.created_at,
    lastUsedAt: k.last_used_at,
  };
}

/** "CN=Example, O=Example Ltd" from the lines of a certificate */
const oneLine = (dn: string) => dn.split('\n').filter(Boolean).join(', ').slice(0, 512);

function platformOf(file: string): SignPlatform | null {
  if (/\.(apk|aab)$/i.test(file)) return 'android';
  if (/\.(exe|dll|msi)$/i.test(file)) return 'windows';
  return null;
}

// ---------------------------------------------------------------------------
// Programs
// ---------------------------------------------------------------------------
/** apksigner and zipalign of the newest build-tools of the Android SDK, else Debian's own packages */
function apkTools(): { apksigner: string; zipalign: string; pages16k: boolean } | null {
  const root = path.join(config.androidHome, 'build-tools');
  let versions: string[] = [];
  try {
    versions = fs.readdirSync(root).filter((v) => /^\d+(\.\d+)*$/.test(v));
  } catch {
    /* the SDK is not installed */
  }
  versions.sort((a, b) => b.localeCompare(a, undefined, { numeric: true }));
  for (const v of versions) {
    const [apksigner, zipalign] = ['apksigner', 'zipalign'].map((n) => path.join(root, v, n));
    // -P 16 (native libraries for devices with 16 KB memory pages) came with version 35
    if (fs.existsSync(apksigner) && fs.existsSync(zipalign)) return { apksigner, zipalign, pages16k: Number.parseInt(v, 10) >= 35 };
  }
  const [apksigner, zipalign] = [systemBin('apksigner'), systemBin('zipalign')];
  return apksigner && zipalign ? { apksigner, zipalign, pages16k: false } : null;
}

/** which kinds of files this image can sign */
export function signingTools(): Record<'apk' | 'aab' | 'windows', boolean> {
  return {
    apk: !!apkTools() && !!systemBin('java'),
    aab: !!systemBin('jarsigner') && !!systemBin('keytool'),
    windows: !!systemBin('osslsigncode') && !!systemBin('openssl'),
  };
}

/** One job at a time: they share an account, and every one of them starts a Java machine. */
let chain: Promise<unknown> = Promise.resolve();
function exclusive<T>(job: () => Promise<T>): Promise<T> {
  const p = chain.then(job, job);
  chain = p.catch(() => {});
  return p;
}

/** A folder only the signing account can enter; gone when the job is over. */
async function inWorkDir<T>(job: (dir: string) => Promise<T>): Promise<T> {
  const dir = await fsp.mkdtemp(path.join(os.tmpdir(), 'sign-'));
  try {
    await fsp.chmod(dir, 0o700);
    await chownToSigner(dir);
    return await job(dir);
  } finally {
    await fsp.rm(dir, { recursive: true, force: true }).catch(() => {});
  }
}

/** Nothing of the server's own environment goes along (APP_SECRET, the database password …). */
function tool(dir: string, cmd: string, args: string[], secrets: Record<string, string> = {}): Promise<RunResult> {
  const env: NodeJS.ProcessEnv = {
    PATH: '/usr/local/bin:/usr/bin:/bin',
    HOME: dir,
    TMPDIR: dir,
    LANG: 'C.UTF-8',
    // English messages, whatever the server is set to; and a big app must not take all memory
    JAVA_TOOL_OPTIONS: `-Duser.language=en -Duser.country=US -Djava.io.tmpdir=${dir} -Xmx1g`,
    ...(process.env.JAVA_HOME ? { JAVA_HOME: process.env.JAVA_HOME } : {}),
    ...secrets,
  };
  return runAsSigner(cmd, args, { cwd: dir, env, timeoutMs: TOOL_TIMEOUT, maxOutput: 8 * 1024 * 1024 });
}

/** What a program had to say, without the noise of the Java machine. */
function said(r: RunResult): string {
  return `${r.stderr}\n${r.stdout}`
    .split('\n')
    .map((l) => l.trim())
    .filter((l) => l && !/^(Picked up |WARNING: |at |Enter |Warning:$)/.test(l))
    .join(' ')
    .replace(/^(keytool error|jarsigner error|jarsigner): /, '')
    .replace(/['"]?\/\S*\/sign-\w+\//g, (m) => (/^['"]/.test(m) ? m[0] : ''))
    .replace(/\b(java|javax|com|sun)\.[\w.$]*Exception: /g, '')
    .slice(0, 400);
}

// ---------------------------------------------------------------------------
// Reading a key file
// ---------------------------------------------------------------------------
interface ReadKey {
  alias: string | null;
  p12: Buffer;
  password: string;
  cert: crypto.X509Certificate;
}

function storeType(data: Buffer): string {
  const magic = data.length >= 4 ? data.readUInt32BE(0) : 0;
  if (magic === 0xfeedfeed) return 'JKS';
  if (magic === 0xcececece) return 'JCEKS';
  if (data[0] === 0x30) return 'PKCS12';
  throw new HttpError(400, 'This is not a key file — choose a keystore (.jks, .keystore) or a PKCS#12 file (.p12, .pfx)');
}

const firstCert = (pem: string): crypto.X509Certificate => {
  const m = /-----BEGIN CERTIFICATE-----[\s\S]+?-----END CERTIFICATE-----/.exec(pem);
  if (!m) throw new HttpError(400, 'The file has no certificate for its key');
  return new crypto.X509Certificate(m[0]);
};

/** Opens the user's file and moves its key into a PKCS#12 file with a password of our own. */
function readKeyFile(data: Buffer, given: { password: string; keyPassword: string; alias: string }): Promise<ReadKey> {
  const type = storeType(data);
  const password = randomToken(24);
  const secrets = { SRC_PASS: given.password, KEY_PASS: given.keyPassword, DST_PASS: password };
  return exclusive(() =>
    inWorkDir(async (dir) => {
      const src = path.join(dir, 'in.ks');
      const dst = path.join(dir, 'key.p12');
      await fsp.writeFile(src, data, { flag: 'wx', mode: 0o644 });
      const done = async (alias: string | null, cert: crypto.X509Certificate): Promise<ReadKey> => {
        const r = await tool(dir, 'cat', [dst]);
        if (r.code !== 0 || !r.stdoutBuf.length) throw new HttpError(500, 'The key could not be stored');
        return { alias, p12: r.stdoutBuf, password, cert };
      };

      // Java opens PKCS#12 files neither without a password nor with one like "schlüssel"; OpenSSL does
      if (type === 'PKCS12' && !/^[\x20-\x7e]+$/.test(given.password)) {
        const pem = path.join(dir, 'key.pem'); // the key in it is encrypted with our password
        const open = await tool(dir, 'openssl', ['pkcs12', '-in', src, '-passin', 'env:SRC_PASS', '-passout', 'env:DST_PASS', '-aes256', '-legacy', '-out', pem], secrets);
        if (open.code !== 0) throw new HttpError(400, given.password ? 'The password of the key file is wrong' : 'The key file has a password — enter it');
        if (!/PRIVATE KEY-----/.test((await tool(dir, 'cat', [pem])).stdout)) throw new HttpError(400, 'The file has only certificates, no private key');
        const pack = await tool(dir, 'openssl', ['pkcs12', '-export', '-in', pem, '-passin', 'env:DST_PASS', '-passout', 'env:DST_PASS', '-name', 'key', '-out', dst], secrets);
        if (pack.code !== 0) throw new HttpError(400, `The key could not be read: ${said(pack)}`);
        const list = await tool(dir, 'openssl', ['pkcs12', '-in', dst, '-passin', 'env:DST_PASS', '-nokeys', '-clcerts'], secrets);
        return done(null, firstCert(list.stdout));
      }

      const list = await tool(dir, 'keytool', ['-list', '-rfc', '-keystore', src, '-storetype', type, '-storepass:env', 'SRC_PASS'], secrets);
      if (list.code !== 0) {
        const why = said(list);
        if (/password was incorrect|tampered|mac verify|Illegal|no password/i.test(why)) {
          throw new HttpError(400, given.password ? 'The password of the key file is wrong' : 'The key file has a password — enter it');
        }
        throw new HttpError(400, `The key file could not be opened${/\s/.test(why) ? `: ${why}` : ' — it seems to be damaged'}`);
      }
      const entries = list.stdout
        .split(/^Alias name: /m)
        .slice(1)
        .map((b) => ({ alias: b.slice(0, b.indexOf('\n')).trim(), isKey: /^Entry type: PrivateKeyEntry/m.test(b), text: b }))
        .filter((e) => e.isKey);
      if (!entries.length) throw new HttpError(400, 'The file has only certificates, no private key');
      const names = entries.map((e) => e.alias).join(', ');
      const entry = given.alias ? entries.find((e) => e.alias.toLowerCase() === given.alias.toLowerCase()) : entries[0];
      if (!entry) throw new HttpError(400, `The file has no key “${given.alias}” — it has: ${names}`);
      if (!given.alias && entries.length > 1) throw new HttpError(400, `The file has several keys — enter the alias of the one to use: ${names}`);

      const move = await tool(
        dir,
        'keytool',
        ['-importkeystore', '-noprompt', '-srckeystore', src, '-srcstoretype', type, '-srcstorepass:env', 'SRC_PASS', '-srcalias', entry.alias,
          ...(given.keyPassword ? ['-srckeypass:env', 'KEY_PASS'] : []),
          '-destkeystore', dst, '-deststoretype', 'PKCS12', '-deststorepass:env', 'DST_PASS', '-destalias', 'key'],
        secrets,
      );
      if (move.code !== 0) {
        const why = said(move);
        if (/recover key|not properly padded|bad key|key password|too many failures/i.test(why + move.stdout + move.stderr)) {
          throw new HttpError(400, given.keyPassword ? `The password of the key “${entry.alias}” is wrong` : `The key “${entry.alias}” has a password of its own — enter it as well`);
        }
        throw new HttpError(400, `The key could not be read: ${why}`);
      }
      return done(entry.alias, firstCert(entry.text));
    }),
  );
}

// ---------------------------------------------------------------------------
// Stored keys
// ---------------------------------------------------------------------------
const keysOf = (userId: number) => q<KeyRow>('SELECT * FROM signing_keys WHERE owner_id = ? ORDER BY platform, is_default DESC, name', [userId]);

async function ownKey(userId: number, id: number): Promise<KeyRow> {
  const row = await q1<KeyRow>('SELECT * FROM signing_keys WHERE id = ? AND owner_id = ?', [id, userId]);
  if (!row) throw new HttpError(404, 'Signing key not found');
  return row;
}

async function makeDefault(row: Pick<KeyRow, 'id' | 'owner_id' | 'platform'>): Promise<void> {
  await exec('UPDATE signing_keys SET is_default = (id = ?) WHERE owner_id = ? AND platform = ?', [row.id, row.owner_id, row.platform]);
}

/** The key a project's files are signed with: its own setting, else the user's default for the platform. */
async function keyFor(project: ProjectRow, platform: SignPlatform): Promise<KeyRow | null> {
  const want = project.settings?.signingKey ?? 'auto';
  if (want === 'off') return null;
  const keys = (await keysOf(project.owner_id)).filter((k) => k.platform === platform);
  return keys.find((k) => k.id === want) ?? keys[0] ?? null;
}

// ---------------------------------------------------------------------------
// Signing
// ---------------------------------------------------------------------------
type Signature = 'none' | 'debug' | 'signed';

/** Who signed the file so far. */
async function signatureOf(dir: string, file: string): Promise<{ state: Signature; sha256?: string }> {
  const ext = path.extname(file).toLowerCase();
  if (ext === '.apk') {
    const r = await tool(dir, apkTools()!.apksigner, ['verify', '--print-certs', file]);
    const sha = /certificate SHA-256 digest: ([0-9a-f]{64})/i.exec(r.stdout)?.[1];
    if (!sha) return { state: 'none' };
    return { state: /certificate DN: .*CN=Android Debug/i.test(r.stdout) ? 'debug' : 'signed', sha256: colons(sha) };
  }
  if (ext === '.aab') {
    const r = await tool(dir, 'keytool', ['-printcert', '-rfc', '-jarfile', file]);
    if (r.code !== 0 || !r.stdout.includes('BEGIN CERTIFICATE')) return { state: 'none' };
    const cert = firstCert(r.stdout);
    return { state: /CN=Android Debug/i.test(cert.subject) ? 'debug' : 'signed', sha256: cert.fingerprint256 };
  }
  const r = await tool(dir, 'osslsigncode', ['verify', '-in', file]);
  return { state: /no signature found/i.test(r.stdout + r.stderr) ? 'none' : 'signed' };
}

const colons = (hex: string) => hex.toUpperCase().match(/../g)!.join(':');

export interface SignResult {
  path: string;
  key: { id: number; name: string; sha256: string };
  /** things the user should know (no timestamp, expired certificate …) */
  notes: string[];
}

interface SignOptions {
  out?: string;
  key?: KeyRow;
  /** the end of a turn: leave files alone that somebody signed on purpose */
  onlyUnsigned?: boolean;
}

/**
 * Signs a file of a project in place (or into `out`). Returns null when `onlyUnsigned` is set and
 * the file has a signature already.
 */
async function signFile(project: ProjectRow, su: SysUser, root: string, file: string, opts: SignOptions = {}): Promise<SignResult | null> {
  const abs = resolveAnyIn(root, file);
  const rel = relOf(root, abs);
  const platform = platformOf(rel);
  if (!platform) throw new HttpError(400, 'Only .apk, .aab, .exe, .dll and .msi files can be signed');
  const ext = path.extname(rel).toLowerCase();
  const target = opts.out ? resolveAnyIn(root, opts.out) : abs;
  if (path.extname(target).toLowerCase() !== ext) throw new HttpError(400, `The signed file has to end in ${ext}, too`);
  const tools = signingTools();
  if (!(ext === '.apk' ? tools.apk : ext === '.aab' ? tools.aab : tools.windows)) {
    throw new HttpError(409, `This Studio cannot sign ${ext} files: its image was built without the ${platform === 'android' ? 'Android' : 'Windows'} toolchain`);
  }
  const key = opts.key ?? (await keyFor(project, platform));
  if (!key) {
    throw new HttpError(
      409,
      project.settings?.signingKey === 'off'
        ? 'Signing is switched off for this project (project settings)'
        : `There is no signing key for ${platform === 'android' ? 'Android apps' : 'Windows programs'} yet — add yours on the Account page (App signing keys)`,
    );
  }
  if (key.platform !== platform) throw new HttpError(400, `“${key.name}” is a key for ${key.platform === 'android' ? 'Android apps' : 'Windows programs'}`);
  const before = await userStat(su, abs);
  if (!before?.isFile) throw new HttpError(404, `File not found: ${rel}`);
  const limit = config.signing.limitMb * 1024 * 1024;
  if (before.size > limit) throw new HttpError(413, `${rel} is larger than ${config.signing.limitMb} MB`);

  return exclusive(() =>
    inWorkDir(async (dir) => {
      const input = path.join(dir, `in${ext}`);
      await copyIn(su, abs, input, limit);
      if (opts.onlyUnsigned && (await signatureOf(dir, input)).state === 'signed') return null;

      const p12 = path.join(dir, 'key.p12');
      await fsp.writeFile(p12, Buffer.from(decryptSecret(key.store_enc), 'base64'), { flag: 'wx', mode: 0o644 });
      const secrets = { KEY_PASS: decryptSecret(key.pass_enc) };
      const output = path.join(dir, `out${ext}`);
      const notes: string[] = [];
      if (ext === '.apk') await signApk(dir, input, output, p12, secrets);
      else if (ext === '.aab') await signAab(dir, input, output, p12, secrets);
      else notes.push(...(await signWindows(dir, input, output, p12, secrets, project.name)));
      const good = platform === 'android' ? (await signatureOf(dir, output)).sha256 === key.sha256 : await windowsSignedWith(dir, output, key.sha256);
      if (!good) throw new HttpError(500, `${rel} was signed, but the signature could not be verified`);
      if (key.not_after.getTime() < Date.now()) notes.push(`the certificate of “${key.name}” expired on ${key.not_after.toISOString().slice(0, 10)}`);

      // the next build may have replaced it in the meantime: never put an older one in its place
      const now = await userStat(su, abs);
      if (!now || now.size !== before.size || now.mtimeMs !== before.mtimeMs) throw new HttpError(409, `${rel} changed while it was being signed — try again`);
      await copyOut(su, output, target);
      await exec('UPDATE signing_keys SET last_used_at = CURRENT_TIMESTAMP(3) WHERE id = ?', [key.id]);
      return { path: relOf(root, target), key: { id: key.id, name: key.name, sha256: key.sha256 }, notes };
    }),
  );
}

async function copyIn(su: SysUser, abs: string, dest: string, limit: number): Promise<void> {
  const child = userReadStream(su, abs);
  const exited = waitChild(child, 'reading the file');
  exited.catch(() => {}); // the pipeline below fails first
  let size = 0;
  const count = new Transform({
    transform(chunk: Buffer, _enc, cb) {
      size += chunk.length;
      cb(size > limit ? new HttpError(413, 'The file is too large to be signed') : null, chunk);
    },
  });
  try {
    await pipeline(child.stdout!, count, fs.createWriteStream(dest, { flags: 'wx', mode: 0o644 }));
  } catch (err) {
    child.kill('SIGKILL');
    throw err;
  }
  await exited.catch(() => {
    throw new HttpError(400, 'The file could not be read');
  });
  await chownToSigner(dest); // zip changes it in place
}

/** Read by the signing account and written by the user: neither can be led astray by a link. */
async function copyOut(su: SysUser, from: string, target: string): Promise<void> {
  const tmp = path.join(path.dirname(target), `.${path.basename(target)}.${randomToken(6)}.tmp`);
  const reader = spawnAsSigner('cat', ['--', from]);
  const read = waitChild(reader, 'reading the signed file');
  const { child, done } = userWriteStream(su, tmp);
  try {
    await Promise.all([pipeline(reader.stdout!, child.stdin!), read, done]);
    const r = await runAs(su, 'mv', ['-f', '-T', '--', tmp, target], { timeoutMs: 60_000 });
    if (r.code !== 0) throw new HttpError(500, `The signed file could not be saved: ${r.stderr.trim().slice(0, 200)}`);
  } catch (err) {
    await runAs(su, 'rm', ['-f', '--', tmp], { timeoutMs: 30_000 }).catch(() => {});
    throw err;
  }
}

async function signApk(dir: string, input: string, output: string, p12: string, secrets: Record<string, string>): Promise<void> {
  const t = apkTools()!;
  const aligned = path.join(dir, 'aligned.apk');
  const align = await tool(dir, t.zipalign, [...(t.pages16k ? ['-P', '16'] : ['-p']), '-f', '4', input, aligned]);
  if (align.code !== 0) throw new HttpError(400, `This is not a complete APK: ${said(align) || 'zipalign failed'}`);
  const r = await tool(
    dir,
    t.apksigner,
    ['sign', '--ks', p12, '--ks-type', 'PKCS12', '--ks-key-alias', 'key', '--ks-pass', 'env:KEY_PASS', '--key-pass', 'env:KEY_PASS', '--out', output, aligned],
    secrets,
  );
  if (r.code !== 0) throw new HttpError(400, `The APK could not be signed: ${said(r)}`);
}

async function signAab(dir: string, input: string, output: string, p12: string, secrets: Record<string, string>): Promise<void> {
  // jarsigner adds to the signatures that are there, Google Play wants exactly one. Exit code 12: there were none.
  const strip = await tool(dir, 'zip', ['-q', '-d', input, 'META-INF/MANIFEST.MF', 'META-INF/*.SF', 'META-INF/*.RSA', 'META-INF/*.DSA', 'META-INF/*.EC']);
  if (strip.code !== 0 && strip.code !== 12) throw new HttpError(400, `This is not a complete app bundle: ${said(strip)}`);
  const r = await tool(
    dir,
    'jarsigner',
    ['-keystore', p12, '-storetype', 'PKCS12', '-storepass:env', 'KEY_PASS', '-keypass:env', 'KEY_PASS', '-digestalg', 'SHA-256', '-signedjar', output, input, 'key'],
    secrets,
  );
  if (r.code !== 0) throw new HttpError(400, `The app bundle could not be signed: ${said(r)}`);
}

async function signWindows(dir: string, input: string, output: string, p12: string, secrets: Record<string, string>, name: string): Promise<string[]> {
  const pass = path.join(dir, 'pass');
  await fsp.writeFile(pass, secrets.KEY_PASS, { flag: 'wx', mode: 0o644 });
  const args = ['sign', '-pkcs12', p12, '-readpass', pass, '-h', 'sha256', '-n', name.replace(/[^\p{L}\p{N} ._-]/gu, '').trim() || 'App'];
  const files = ['-in', input, '-out', output];
  const tsa = config.signing.timestampUrl;
  if (tsa) {
    // the time server only gets a hash; its answer keeps the signature valid after the certificate expired
    const r = await tool(dir, 'osslsigncode', [...args, '-ts', tsa, ...files]);
    if (r.code === 0) return [];
    await fsp.rm(output, { force: true });
  }
  const r = await tool(dir, 'osslsigncode', [...args, ...files]);
  if (r.code !== 0) throw new HttpError(400, `The program could not be signed: ${said(r)}`);
  return [tsa ? `without a timestamp (${new URL(tsa).host} did not answer): the signature ends with the certificate` : 'without a timestamp: the signature ends with the certificate'];
}

/**
 * A signed Windows file has to fit the hash in its signature, and the signature has to carry the user's
 * certificate. (Whether Windows trusts who issued it is not asked: a self-signed one is fine here.)
 */
async function windowsSignedWith(dir: string, file: string, sha256: string): Promise<boolean> {
  const { stdout } = await tool(dir, 'osslsigncode', ['verify', '-in', file]);
  const hash = (which: string) => new RegExp(`^${which} (?:message digest|DigitalSignature)\\s*: *([0-9A-F]+)`, 'im').exec(stdout)?.[1];
  const current = hash('Current');
  if (!current || current !== hash('Calculated')) return false;
  const sig = path.join(dir, 'signature.pem');
  if ((await tool(dir, 'osslsigncode', ['extract-signature', '-pem', '-in', file, '-out', sig])).code !== 0) return false;
  const certs = (await tool(dir, 'openssl', ['pkcs7', '-in', sig, '-print_certs'])).stdout.match(/-----BEGIN CERTIFICATE-----[\s\S]+?-----END CERTIFICATE-----/g) ?? [];
  return certs.some((pem) => new crypto.X509Certificate(pem).fingerprint256 === sha256);
}

// ---------------------------------------------------------------------------
// After an AI turn: apps in exports/ that nobody signed yet
// ---------------------------------------------------------------------------
/** "size:mtime" of the files that were looked at, per project */
const seen = new Map<number, Map<string, string>>();
const autoRunning = new Set<number>();
hooks.onProjectDeleted(async (projectId) => {
  seen.delete(projectId);
});

hooks.onTurnFinished(async (projectId) => {
  if (autoRunning.has(projectId)) return;
  autoRunning.add(projectId);
  try {
    const project = await getProjectRow(projectId);
    if (!project || project.settings?.signingKey === 'off') return;
    const keys = await q<{ platform: SignPlatform }>('SELECT DISTINCT platform FROM signing_keys WHERE owner_id = ?', [project.owner_id]);
    if (!keys.length) return;
    const root = projectDir(project);
    const files = new Map<string, string>();
    const walk = (nodes: TreeNode[]) => {
      for (const n of nodes) {
        if (n.type === 'dir') walk(n.children ?? []);
        else if (n.type === 'file' && AUTO_EXT.test(n.name) && keys.some((k) => k.platform === platformOf(n.name))) files.set(n.path, `${n.size}:${n.mtime}`);
      }
    };
    walk((await listTree(root, 'exports', { maxDepth: 4, maxEntries: 20_000, perDir: 20_000 }).catch(() => null))?.node.children ?? []);
    const known = seen.get(projectId) ?? new Map<string, string>();
    seen.set(projectId, files);
    const su = await ensureSysUser(project.owner_id);
    const signed: SignResult[] = [];
    const failed: { path: string; error: string }[] = [];
    for (const [rel, stamp] of files) {
      if (known.get(rel) === stamp) continue;
      try {
        const r = await signFile(project, su, root, rel, { onlyUnsigned: true });
        if (r) signed.push(r);
      } catch (err) {
        failed.push({ path: rel, error: (err as Error).message });
      }
      const st = await fsp.lstat(path.join(root, rel)).catch(() => null);
      if (st) files.set(rel, `${st.size}:${st.mtimeMs}`);
    }
    if (!signed.length && !failed.length) return;
    publish(`project:${projectId}`, { t: 'signing.done', projectId, signed, failed });
    if (signed.length) notifyProjectChanged(projectId);
  } finally {
    autoRunning.delete(projectId);
  }
});

// ---------------------------------------------------------------------------
// What the AI learns about it
// ---------------------------------------------------------------------------
export async function signingPrompt(project: ProjectRow): Promise<string> {
  if (project.settings?.signingKey === 'off') return '';
  const [android, windows] = await Promise.all([keyFor(project, 'android'), keyFor(project, 'windows')]);
  const isAndroid = project.area === 'android';
  const isWindows = project.area === 'windows';
  const L: string[] = [];
  if (android) {
    L.push(
      `- Android: signed with the user's key “${android.name}” (${android.subject}). Build the release variant without a signingConfig (\`./gradlew assembleRelease\`, for Google Play \`bundleRelease\`), copy the unsigned .apk/.aab into exports/ under its final name and run \`studio sign exports/<app>.apk\` — it aligns, signs and verifies the file in place.`,
      '- Android installs an update only when it has the same key, the same applicationId and a higher versionCode: keep the id, raise the code with every build you deliver.',
    );
  } else if (isAndroid) {
    L.push('- The user has not stored an Android signing key, so deliver a debug build. If they want a release build or updates that install over each other everywhere, tell them to add their keystore on the Account page (App signing keys); `studio sign` shows the current state.');
  }
  if (windows) L.push(`- Windows: signed with the user's certificate “${windows.name}” (${windows.subject}). Run \`studio sign exports/<app>.exe\` (also .msi, .dll). With an installer: sign the program first, then build the installer and sign that, too.`);
  else if (isWindows) L.push('- The user has not stored a code signing certificate: programs stay unsigned (Windows SmartScreen warns about them). They can add one on the Account page (App signing keys).');
  if (!L.length) return '';
  if (android || windows) {
    L.push(
      '- You never see the key or its password; signing happens outside of your sandbox. Do not create a keystore for deliveries and do not ask for passwords. Apps in exports/ that are still unsigned (or signed with a debug key) after your turn are signed automatically.',
    );
  }
  return ['## App signing', ...L].join('\n');
}

// ---------------------------------------------------------------------------
// Routes
// ---------------------------------------------------------------------------
export const signingRouter = Router();
const nameField = z.string().trim().min(1, 'enter a name').max(80);

signingRouter.get('/signing/keys', async (req, res) => {
  res.json({ keys: (await keysOf(req.user!.id)).map(publicKey), tools: signingTools(), max: MAX_KEYS });
});

signingRouter.post('/signing/keys', async (req, res) => {
  const body = parse(
    z.object({
      name: nameField,
      platform: z.enum(['android', 'windows']),
      /** the key file, base64 */
      file: z.string().min(1, 'choose a key file').max(Math.ceil(MAX_KEY_FILE / 3) * 4 + 4, 'the key file is too large'),
      password: z.string().max(1024).default(''),
      keyPassword: z.string().max(1024).default(''),
      alias: z.string().trim().max(255).default(''),
    }),
    req.body,
  );
  const userId = req.user!.id;
  const mine = await keysOf(userId);
  if (mine.length >= MAX_KEYS) throw new HttpError(409, `You can store up to ${MAX_KEYS} keys`);
  if (!systemBin('keytool') || !systemBin('openssl')) throw new HttpError(409, 'This Studio cannot read key files: its image was built without Java');
  const key = await readKeyFile(Buffer.from(body.file, 'base64'), body);
  const same = mine.find((k) => k.platform === body.platform && k.sha256 === key.cert.fingerprint256);
  if (same) throw new HttpError(409, `This key is stored already: “${same.name}”`);
  const r = await exec(
    `INSERT INTO signing_keys (owner_id, name, platform, alias, store_enc, pass_enc, subject, issuer, sha256, sha1, not_before, not_after, is_default)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
    [
      userId, body.name, body.platform, key.alias, encryptSecret(key.p12.toString('base64')), encryptSecret(key.password),
      oneLine(key.cert.subject), oneLine(key.cert.issuer), key.cert.fingerprint256, key.cert.fingerprint,
      new Date(key.cert.validFrom), new Date(key.cert.validTo), mine.some((k) => k.platform === body.platform) ? 0 : 1,
    ],
  );
  const warnings: string[] = [];
  // extended key usage 1.3.6.1.5.5.7.3.3 = code signing
  if (body.platform === 'windows' && !(key.cert.keyUsage ?? []).includes('1.3.6.1.5.5.7.3.3')) warnings.push('The certificate is not made for code signing — Windows will not accept its signatures.');
  if (new Date(key.cert.validTo).getTime() < Date.now()) warnings.push('The certificate has expired.');
  res.status(201).json({ key: publicKey(await ownKey(userId, r.insertId)), warnings });
});

signingRouter.patch('/signing/keys/:id', async (req, res) => {
  const row = await ownKey(req.user!.id, intParam(req.params.id));
  const body = parse(z.object({ name: nameField.optional(), isDefault: z.literal(true).optional() }), req.body);
  if (body.name) await exec('UPDATE signing_keys SET name = ? WHERE id = ?', [body.name, row.id]);
  if (body.isDefault) await makeDefault(row);
  res.json({ key: publicKey(await ownKey(req.user!.id, row.id)) });
});

signingRouter.delete('/signing/keys/:id', async (req, res) => {
  const row = await ownKey(req.user!.id, intParam(req.params.id));
  await exec('DELETE FROM signing_keys WHERE id = ?', [row.id]);
  const next = row.is_default ? (await keysOf(row.owner_id)).find((k) => k.platform === row.platform) : null;
  if (next) await makeDefault(next);
  res.json({ ok: true });
});

const signBody = z.object({ path: z.string().trim().min(1).max(1024), out: z.string().trim().min(1).max(1024).optional(), key: z.union([z.number().int().positive(), z.string().trim().min(1).max(80)]).optional() });

/** A key by id or name */
async function chosenKey(userId: number, key: string | number | undefined): Promise<KeyRow | undefined> {
  if (key === undefined) return undefined;
  const hit = (await keysOf(userId)).find((k) => k.id === key || k.name.toLowerCase() === String(key).toLowerCase());
  if (!hit) throw new HttpError(404, `There is no signing key “${key}”`);
  return hit;
}

signingRouter.post('/projects/:id/sign', async (req, res) => {
  const { project, su, dir } = await loadOwnedProject(req.user!, intParam(req.params.id));
  const body = parse(signBody, req.body);
  const signed = await signFile(project, su, dir, body.path, { out: body.out, key: await chosenKey(req.user!.id, body.key) });
  notifyProjectChanged(project.id);
  res.json({ signed });
});

// ---- `studio sign` (AI sessions and terminals) ----------------------------------
export const signingAgentRouter = Router();

signingAgentRouter.get('/agent/sign', async (req, res) => {
  const { project } = await agentContext(req);
  const [android, windows] = await Promise.all([keyFor(project, 'android'), keyFor(project, 'windows')]);
  res.json({ off: project.settings?.signingKey === 'off', android: android && publicKey(android), windows: windows && publicKey(windows), tools: signingTools() });
});

signingAgentRouter.post('/agent/sign', async (req, res) => {
  const { project, user, su, dir } = await agentContext(req);
  const body = parse(signBody, req.body);
  // the switch of the project holds for the AI as well — only the user can sign anyway, on the website
  if (project.settings?.signingKey === 'off') throw new HttpError(409, 'The user switched signing off for this project (project settings)');
  const signed = await signFile(project, su, dir, body.path, { out: body.out, key: await chosenKey(user.id, body.key) });
  notifyProjectChanged(project.id);
  res.json({ signed });
});
