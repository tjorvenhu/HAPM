/**
 * Die Fassungen, die HAPM mitbringt (`lib/updates/bundle.json`), ansehen und
 * anheben.
 *
 *   pnpm bundle                         # mitgeliefert gegen das Neueste
 *   pnpm bundle set haproxy 3.4.10      # eintragen, samt Compose-Dateien
 *   pnpm bundle set crowdsec v1.8.4
 *   pnpm bundle set crowdsec-bouncer v0.4.1
 *   pnpm bundle set acme 3.1.9
 *
 * Danach, bevor es auf main geht (die CI prüft dasselbe noch einmal, und ohne
 * Erfolg entsteht kein Abbild):
 *   pnpm haproxy:verify-pages && pnpm haproxy:verify-tls && pnpm crowdsec:verify
 *
 * Mit dem nächsten Abbild von HAPM gleicht jede Installation ihre Container
 * daran an (`lib/updates/align.ts`).
 */

import { readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { remoteDetails, remoteDigest } from '../lib/docker/registry';
import {
  BUNDLED_COMPONENTS,
  bundledImage,
  bundledVersion,
  isNewerVersion,
  type BundledComponent,
} from '../lib/updates/bundle';

const ROOT = join(__dirname, '..');
const BUNDLE_FILE = join(ROOT, 'lib/updates/bundle.json');
/** Wo die Abbilder außerdem stehen: was Compose bei der Installation holt. */
const COMPOSE_FILES = ['docker-compose.yml', 'docker-compose.dev.yml', 'scripts/verify/compose.yml'];

/** Die neueste Fassung, so wie sie getaggt wird (`3.4.9`, `v1.8.3`). */
async function newest(component: BundledComponent): Promise<string | null> {
  if (component === 'acme') {
    const res = await fetch('https://api.github.com/repos/acmesh-official/acme.sh/releases/latest', {
      headers: { Accept: 'application/vnd.github+json', 'User-Agent': 'hapm-bundle' },
    });
    if (!res.ok) throw new Error(`GitHub antwortet mit ${res.status}.`);
    return ((await res.json()) as { tag_name?: string }).tag_name ?? null;
  }
  if (component === 'haproxy') {
    // Der Langzeit-Zweig: was `lts` gerade ist, nennt das Abbild selbst.
    return (await remoteDetails('haproxy:lts', 'amd64')).version;
  }
  const repository = bundledImage(component).split(':')[0];
  const res = await fetch(`https://hub.docker.com/v2/repositories/${repository}/tags?page_size=100&ordering=last_updated`);
  if (!res.ok) throw new Error(`Docker Hub antwortet mit ${res.status}.`);
  const tags = ((await res.json()) as { results: { name: string }[] }).results
    .map((entry) => entry.name)
    .filter((name) => /^v\d+\.\d+\.\d+$/.test(name));
  return tags.sort((a, b) => (isNewerVersion(a.slice(1), b.slice(1)) ? -1 : 1))[0] ?? null;
}

async function show(): Promise<void> {
  for (const component of BUNDLED_COMPONENTS) {
    const current = bundledVersion(component);
    const latest = await newest(component).catch((err: Error) => `? (${err.message})`);
    const plain = latest?.replace(/^v/, '') ?? null;
    const mark = plain && /^\d/.test(plain) && isNewerVersion(plain, current) ? '  ← neuer' : '';
    console.log(`${component.padEnd(17)} mitgeliefert ${current.padEnd(8)} neueste ${latest ?? '?'}${mark}`);
  }
}

async function set(component: string, version: string): Promise<void> {
  if (!BUNDLED_COMPONENTS.includes(component as BundledComponent)) {
    throw new Error(`Unbekannt: ${component}. Möglich: ${BUNDLED_COMPONENTS.join(', ')}.`);
  }
  const bundle = JSON.parse(readFileSync(BUNDLE_FILE, 'utf8')) as Record<BundledComponent, string>;
  if (component === 'acme') {
    const res = await fetch(`https://github.com/acmesh-official/acme.sh/archive/refs/tags/${version}.tar.gz`, { method: 'HEAD' });
    if (!res.ok) throw new Error(`acme.sh ${version} gibt es bei GitHub nicht (${res.status}).`);
    bundle.acme = version;
  } else {
    const key = component as Exclude<BundledComponent, 'acme'>;
    const before = bundledImage(key);
    const after = `${before.split(':')[0]}:${version}`;
    await remoteDigest(after);
    bundle[key] = after;
    for (const file of COMPOSE_FILES) {
      const path = join(ROOT, file);
      const text = readFileSync(path, 'utf8');
      if (text.includes(before)) writeFileSync(path, text.split(before).join(after));
    }
  }
  writeFileSync(BUNDLE_FILE, `${JSON.stringify(bundle, null, 2)}\n`);
  console.log(`${component}: ${version} eingetragen.`);
  console.log('Jetzt prüfen: pnpm haproxy:verify-pages && pnpm haproxy:verify-tls && pnpm crowdsec:verify');
}

const [command, ...rest] = process.argv.slice(2);
const job = command === 'set' ? set(rest[0] ?? '', rest[1] ?? '') : show();
job.catch((err: Error) => {
  console.error(err.message);
  process.exit(1);
});
