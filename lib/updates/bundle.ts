/**
 * Was diese Fassung von HAPM mitbringt: feste Fassungen von HAProxy, CrowdSec,
 * dem Bouncer und acme.sh (`bundle.json`).
 *
 * Diese Bestandteile folgen nicht mehr ihren Registries, sondern HAPM. Zwei
 * selbsttätige Updates (acme.sh 3.1.8, CrowdSec 1.8.3) haben Installationen
 * still kaputt gemacht; eine neue Fassung kommt deshalb erst nach den Prüfungen
 * gegen echte Container (`pnpm haproxy:verify-*`, `pnpm crowdsec:verify`) in
 * diese Datei und mit dem nächsten Abbild von HAPM auf die Server. Dort gleicht
 * HAPM die Container an (`align.ts`).
 *
 * `bundle.json` lesen auch das Dockerfile (acme.sh unter `/opt/acme.sh`), die
 * Compose-Dateien (geprüft in `tests/updates/bundle.test.ts`) und die
 * Prüfskripte. Ändern: `pnpm bundle`.
 *
 * Rein: auch Skripte und Tests benutzen es.
 */

import BUNDLE from './bundle.json';
import { parseReference } from '../docker/registry';
import type { UpdateComponent } from '../types';

export type BundledComponent = Exclude<UpdateComponent, 'hapm'>;
export type BundledImageComponent = Exclude<BundledComponent, 'acme'>;

/** Die Reihenfolge beim Angleichen: was nichts unterbricht zuerst, HAProxy zuletzt. */
export const BUNDLED_COMPONENTS: readonly BundledComponent[] = ['acme', 'crowdsec', 'crowdsec-bouncer', 'haproxy'];

export function isBundled(component: UpdateComponent): component is BundledComponent {
  return component !== 'hapm';
}

/** Das mitgelieferte Abbild samt Tag, etwa `haproxy:3.4.9`. */
export function bundledImage(component: BundledImageComponent): string {
  return BUNDLE[component];
}

/** Die mitgelieferte Fassung als Nummer, ohne führendes `v`. */
export function bundledVersion(component: BundledComponent): string {
  if (component === 'acme') return BUNDLE.acme;
  return versionFromReference(BUNDLE[component]) ?? parseReference(BUNDLE[component]).tag;
}

/** Was hinter dem Doppelpunkt steht, wenn es eine Versionsnummer ist (`v1.8.3` → `1.8.3`), sonst `null` (`latest`, `lts`). */
export function versionFromReference(reference: string): string | null {
  const { tag } = parseReference(reference);
  const match = /^v?(\d+(?:\.\d+)+)$/.exec(tag);
  return match ? match[1] : null;
}

function repositoryOf(reference: string): string {
  const { registry, repository } = parseReference(reference);
  return `${registry}/${repository}`;
}

/** `haproxy:lts` und `docker.io/library/haproxy:3.4.9` sind dasselbe Repository. */
export function sameRepository(a: string, b: string): boolean {
  return repositoryOf(a) === repositoryOf(b);
}

/** `3.1.2` gegen `3.1.10`: Zahl für Zahl, nicht als Text. */
export function isNewerVersion(candidate: string, current: string): boolean {
  const a = candidate.split('.').map((n) => Number.parseInt(n, 10) || 0);
  const b = current.split('.').map((n) => Number.parseInt(n, 10) || 0);
  for (let i = 0; i < Math.max(a.length, b.length); i++) {
    const diff = (a[i] ?? 0) - (b[i] ?? 0);
    if (diff !== 0) return diff > 0;
  }
  return false;
}

/**
 * Wie der laufende Stand zur mitgelieferten Fassung steht.
 *
 * - `same`: dieselbe Fassung (gleicher Tag, gleiches Abbild oder gleiche Nummer).
 * - `differs`: eine andere, ältere oder unbekannte. HAPM gleicht sie an.
 * - `newer`: nachweislich neuer, von Hand eingespielt. HAPM spielt nichts
 *   Älteres darüber: CrowdSec etwa ändert beim Start seine Datenbank.
 * - `foreign`: ein Abbild aus einem anderen Repository (`HAPROXY_IMAGE` in
 *   der `.env`). Wer das einstellt, entscheidet selbst.
 */
export type BundleRelation = 'same' | 'differs' | 'newer' | 'foreign';

export interface RunningState {
  /** Das Abbild des Containers, wie angegeben. `null` bei acme.sh. */
  reference: string | null;
  version: string | null;
  /** Ob das laufende Abbild dasselbe ist wie das lokal unter dem mitgelieferten Tag. */
  sameImage?: boolean;
}

export function bundleRelation(component: BundledComponent, running: RunningState): BundleRelation {
  const target = bundledVersion(component);
  if (component !== 'acme') {
    const image = bundledImage(component);
    if (running.reference && !sameRepository(running.reference, image)) return 'foreign';
    if (running.sameImage) return 'same';
    if (running.reference && parseReference(running.reference).tag === parseReference(image).tag) return 'same';
  }
  if (running.version && running.version === target) return 'same';
  if (running.version && isNewerVersion(running.version, target)) return 'newer';
  return 'differs';
}
