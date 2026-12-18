/**
 * Prüfen, wie es um die Bestandteile steht.
 *
 * Nur HAPM folgt einer Registry: der Digest seines Tags dort wird mit dem des
 * lokalen Abbilds verglichen, geholt wird dabei nichts. HAProxy, CrowdSec, der
 * Bouncer und acme.sh werden mit der Fassung verglichen, die HAPM mitbringt
 * (`bundle.ts`), ohne Netz. Das Ergebnis steht je Bestandteil in
 * `update_state`, damit Übersicht und Seitenleiste es zeigen können, ohne bei
 * jedem Aufruf eine Registry oder Docker zu fragen.
 *
 * `updateAvailable: null` heißt unbekannt (Registry nicht erreichbar, Abbild
 * selbst gebaut, Docker nicht erreichbar) und wird auch so angezeigt.
 * „Aktuell" steht dort nur, wenn es geprüft ist.
 *
 * `error` ist ein deutscher Text. Was keine Werte einsetzt, ist ein Schlüssel
 * (`msgid`) und wird auf der Seite übersetzt. Meldungen von Registry und
 * Docker bleiben, wie sie kamen.
 */

import { createDocument, getDocument, listAll, updateDocument, NotFoundError } from '../db';
import { msgid } from '../i18n';
import { bouncerContainerName, crowdsecContainerName, crowdsecInstalled } from '../crowdsec/paths';
import { cscli } from '../crowdsec/cscli';
import { COLLECTIONS, type UpdateComponent, type UpdateState } from '../types';
import { containerInfo, engine, haproxyContainerName, ownContainer, registryArchitecture } from '../docker';
import { remoteDetails, remoteDigest } from '../docker/registry';
import { acmeStatus } from '../acme';
import { notify } from '../notifications';
import { needsCheckAfterRun } from './plan';
import {
  bundleRelation,
  bundledImage,
  bundledVersion,
  versionFromReference,
  type BundledComponent,
  type BundledImageComponent,
} from './bundle';

type StateData = Omit<UpdateState, '$id' | '$createdAt' | '$updatedAt'>;

async function save(data: StateData): Promise<void> {
  try {
    await updateDocument<UpdateState>(COLLECTIONS.UPDATE_STATE, data.component, data);
  } catch (err) {
    if (!(err instanceof NotFoundError)) throw err;
    await createDocument<UpdateState>(COLLECTIONS.UPDATE_STATE, data, data.component);
  }
}

function message(err: unknown): string {
  return err instanceof Error ? err.message : String(err);
}

async function previous(component: UpdateComponent): Promise<UpdateState | null> {
  return getDocument<UpdateState>(COLLECTIONS.UPDATE_STATE, component).catch(() => null);
}

function emptyState(component: UpdateComponent): StateData {
  return {
    component,
    reference: null,
    currentVersion: null,
    currentDigest: null,
    latestVersion: null,
    latestDigest: null,
    updateAvailable: null,
    checkedAt: new Date().toISOString(),
    error: null,
  };
}

/** HAPM selbst: der Digest des eigenen Tags in der Registry gegen den des laufenden Abbilds. */
async function checkHapm(): Promise<StateData> {
  const empty = emptyState('hapm');
  const container = ownContainer();
  if (!container) return { ...empty, error: msgid('HAPM läuft nicht in einem Container.') };

  let info;
  try {
    info = await containerInfo(container);
  } catch (err) {
    return { ...empty, error: message(err) };
  }
  if (!info) return { ...empty, error: `Der Container "${container}" existiert nicht.` };

  const base: StateData = {
    ...empty,
    reference: info.reference,
    currentVersion: info.version,
    currentDigest: info.repoDigests[0] ?? null,
  };

  if (info.reference.includes('@sha256:')) {
    return {
      ...base,
      error: msgid('Das Abbild ist auf einen Digest festgelegt. Ein Update gibt es dann nur von Hand.'),
    };
  }
  if (info.repoDigests.length === 0) {
    return { ...base, error: msgid('Das Abbild ist lokal gebaut und stammt aus keiner Registry.') };
  }

  try {
    const digest = await remoteDigest(info.reference);
    if (info.repoDigests.includes(digest)) {
      return { ...base, latestDigest: digest, latestVersion: info.version, updateAvailable: false };
    }
    // Die Version ist Beiwerk: scheitert ihr Abruf, bleibt die Auskunft „es gibt etwas Neues".
    const details = await remoteDetails(info.reference, registryArchitecture()).catch(() => null);
    return { ...base, latestDigest: digest, latestVersion: details?.version ?? null, updateAvailable: true };
  } catch (err) {
    // Die letzte bekannte Auskunft bleibt stehen, der Fehler steht daneben.
    const before = await previous('hapm');
    const stillValid = before && before.currentDigest === base.currentDigest;
    return {
      ...base,
      latestDigest: stillValid ? before.latestDigest : null,
      latestVersion: stillValid ? before.latestVersion : null,
      updateAvailable: stillValid ? before.updateAvailable : null,
      error: message(err),
    };
  }
}

function containerOf(component: BundledImageComponent): string {
  if (component === 'haproxy') return haproxyContainerName();
  if (component === 'crowdsec') return crowdsecContainerName();
  return bouncerContainerName();
}

/** `cscli version`: das Abbild von CrowdSec nennt seine Fassung nicht. */
async function crowdsecVersion(): Promise<string | null> {
  const result = await cscli(['version'], 15_000).catch(() => null);
  if (!result || result.code !== 0) return null;
  return /version:\s*v?(\d+(?:\.\d+)+)/.exec(`${result.stdout}${result.stderr}`)?.[1] ?? null;
}

/* eslint-disable @typescript-eslint/no-explicit-any -- Antworten der Engine */
/** Die Kennung des Abbilds, das lokal unter dem mitgelieferten Tag liegt, sonst `null`. */
async function localImageId(reference: string): Promise<string | null> {
  const image: any = await engine.inspectImage(reference).catch(() => null);
  return image?.Id ?? null;
}
/* eslint-enable @typescript-eslint/no-explicit-any */

/**
 * Ein Container gegen die mitgelieferte Fassung. Ohne Netz: was dafür nötig
 * ist, sagt Docker. Exportiert, weil `startUpdate` vor einem Lauf frisch
 * nachsieht und sich nicht auf den gespeicherten Stand verlässt.
 */
export async function bundledImageState(component: BundledImageComponent): Promise<StateData> {
  const target = bundledImage(component);
  const empty: StateData = {
    ...emptyState(component),
    latestVersion: bundledVersion(component),
    target,
    relation: null,
  };
  const container = containerOf(component);
  let info;
  try {
    info = await containerInfo(container);
  } catch (err) {
    return { ...empty, error: message(err) };
  }
  if (!info) return { ...empty, error: `Der Container "${container}" existiert nicht.` };

  const targetId = await localImageId(target);
  const version =
    info.version ??
    (component === 'crowdsec' && info.running ? await crowdsecVersion() : null) ??
    versionFromReference(info.reference) ??
    (targetId === info.imageId ? bundledVersion(component) : null);
  const relation = bundleRelation(component, {
    reference: info.reference,
    version,
    sameImage: targetId !== null && targetId === info.imageId,
  });
  return {
    ...empty,
    reference: info.reference,
    currentVersion: version,
    currentDigest: info.repoDigests[0] ?? null,
    updateAvailable: relation === 'differs',
    relation,
  };
}

/** acme.sh im Volume gegen die Fassung unter `/opt/acme.sh`. */
export async function bundledAcmeState(): Promise<StateData> {
  const target = bundledVersion('acme');
  const base: StateData = {
    ...emptyState('acme'),
    reference: 'acme.sh',
    latestVersion: target,
    target,
    relation: null,
  };
  const status = await acmeStatus().catch(() => null);
  if (!status?.installed || !status.version) return { ...base, error: msgid('acme.sh ist nicht installiert.') };
  const relation = bundleRelation('acme', { reference: null, version: status.version });
  return { ...base, currentVersion: status.version, updateAvailable: relation === 'differs', relation };
}

export function bundledState(component: BundledComponent): Promise<StateData> {
  return component === 'acme' ? bundledAcmeState() : bundledImageState(component);
}

let running: Promise<UpdateState[]> | null = null;

export function checkUpdates(): Promise<UpdateState[]> {
  running ??= (async () => {
    try {
      const results = await Promise.all([
        bundledState('haproxy'),
        checkHapm(),
        bundledState('acme'),
        // CrowdSec nur, wenn der Stack es mitbringt: sonst stünde dort ein
        // Fehler über einen Container, den es mit Absicht nicht gibt.
        ...(crowdsecInstalled() ? [bundledState('crowdsec'), bundledState('crowdsec-bouncer')] : []),
      ]);
      for (const result of results) await save(result);
      // Nur für HAPM: die übrigen gleicht HAPM selbst an, dafür braucht es keine Mail.
      // Einmal je neuer Fassung, das regelt `notify`. Hält die Prüfung nicht auf und wirft nie.
      const hapm = results.find((result) => result.component === 'hapm');
      if (hapm?.updateAvailable === true) {
        void notify({
          type: 'update_available',
          component: 'hapm',
          currentVersion: hapm.currentVersion,
          latestVersion: hapm.latestVersion,
          latestDigest: hapm.latestDigest,
        });
      }
      return readUpdateStates();
    } finally {
      running = null;
    }
  })();
  return running;
}

/** Ob gerade eine Prüfung läuft. Die Seite zeigt dann „Wird geprüft" statt „Prüfung steht aus". */
export function isCheckRunning(): boolean {
  return running !== null;
}

/**
 * Eine Prüfung, die sicher NACH diesem Aufruf beginnt.
 *
 * `checkUpdates` gibt eine laufende Prüfung zurück, statt eine zweite zu
 * starten. Nach einem Update ist das zu wenig: eine Prüfung, die vor dem Ende
 * des Laufs begann, kennt das neue Abbild nicht, und ihr `checkedAt` liegt vor
 * dem Ende des Laufs. Die Seite stünde dann bis zur nächsten Prüfung, also
 * Stunden, auf „Prüfung steht aus".
 */
export async function checkUpdatesAfterNow(): Promise<UpdateState[]> {
  if (running) await running.catch(() => undefined);
  return checkUpdates();
}

/** Wie oft `settleAfterRuns` höchstens eine Prüfung anstößt. */
const SETTLE_RETRY_MS = 30_000;
let lastSettle = 0;

/**
 * Prüfen, wenn ein Bestandteil seit seinem letzten Lauf nicht geprüft wurde.
 *
 * Das Netz unter der Prüfung nach jedem Lauf (`apply.ts`) und beim Start
 * (`reconcileUpdateRuns`): ging dort etwas schief, holt der nächste Aufruf der
 * Seite die Prüfung nach, statt den alten Stand stehen zu lassen.
 */
export function settleAfterRuns(
  states: UpdateState[],
  runs: { component: UpdateComponent; status: string; completedAt: string | null }[]
): void {
  if (running || Date.now() - lastSettle < SETTLE_RETRY_MS) return;
  // Ein alter Lauf von CrowdSec, das inzwischen abgeschaltet ist, hat keinen
  // Stand mehr und bekäme nie einen: ohne diese Auswahl gälte er für immer als
  // ungeprüft, und jede halbe Minute liefe eine volle Prüfung.
  const crowdsec = crowdsecInstalled();
  const stale = ORDER.filter(
    (component) => crowdsec || (component !== 'crowdsec' && component !== 'crowdsec-bouncer')
  ).some((component) =>
    needsCheckAfterRun(
      runs.find((run) => run.component === component) ?? null,
      states.find((state) => state.component === component)
    )
  );
  if (!stale) return;
  lastSettle = Date.now();
  void checkUpdates().catch(() => undefined);
}

const ORDER: UpdateComponent[] = ['haproxy', 'hapm', 'acme', 'crowdsec', 'crowdsec-bouncer'];

export async function readUpdateStates(): Promise<UpdateState[]> {
  const rows = await listAll<UpdateState>(COLLECTIONS.UPDATE_STATE);
  // Ein Stand von CrowdSec aus der Zeit, als es noch dazugehörte, zählt nicht mehr.
  const crowdsec = crowdsecInstalled();
  return rows
    .filter((row) => crowdsec || (row.component !== 'crowdsec' && row.component !== 'crowdsec-bouncer'))
    .sort((a, b) => ORDER.indexOf(a.component) - ORDER.indexOf(b.component));
}

export async function pendingUpdateCount(): Promise<number> {
  return (await readUpdateStates()).filter((state) => state.updateAvailable === true).length;
}
