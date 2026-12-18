/**
 * HAProxy, CrowdSec, den Bouncer und acme.sh auf die Fassung bringen, die
 * diese Fassung von HAPM mitbringt (`bundle.ts`).
 *
 * Läuft kurz nach jedem Start, also auch gleich nach einem Update von HAPM,
 * und täglich zur Uhrzeit der Updates (dann holt es nach, was beim Start
 * scheiterte, etwa weil die Registry nicht antwortete). Jeder Tausch ist ein
 * gewöhnlicher Update-Lauf mit seinen Schritten (`startUpdate`), HAProxy also
 * erst nach `haproxy -c` mit dem neuen Abbild und mit Rückweg.
 *
 * Was neuer ist als mitgeliefert oder aus einem eigenen Abbild stammt, bleibt
 * stehen (`bundleRelation`).
 */

import { getDocument } from '../db';
import { COLLECTIONS, type UpdateRun } from '../types';
import { crowdsecInstalled } from '../crowdsec/paths';
import { checkUpdatesAfterNow } from './check';
import { startUpdate, type UpdateActor } from './apply';
import { BUNDLED_COMPONENTS } from './bundle';
import { BUNDLE_TRIGGER } from './plan';

export function bundleActor(): UpdateActor {
  return { userId: 'system', userEmail: BUNDLE_TRIGGER };
}

/** Bis ein Update-Lauf endet, höchstens 20 Minuten. */
export async function waitForUpdateRun(runId: string): Promise<void> {
  const until = Date.now() + 20 * 60_000;
  while (Date.now() < until) {
    await new Promise((resolve) => setTimeout(resolve, 5000));
    const run = await getDocument<UpdateRun>(COLLECTIONS.UPDATE_RUNS, runId).catch(() => null);
    if (!run || run.status !== 'running') return;
  }
}

let aligning: Promise<void> | null = null;

/**
 * Alles angleichen, was abweicht, nacheinander. Gibt einen laufenden Abgleich
 * zurück, statt einen zweiten zu starten. Wirft nie: was scheitert, steht im
 * Lauf, im Protokoll und in der Mail.
 */
export function alignBundled(log: (line: string) => void = () => undefined): Promise<void> {
  aligning ??= (async () => {
    try {
      const states = await checkUpdatesAfterNow();
      for (const component of BUNDLED_COMPONENTS) {
        if ((component === 'crowdsec' || component === 'crowdsec-bouncer') && !crowdsecInstalled()) continue;
        const state = states.find((entry) => entry.component === component);
        if (state?.relation !== 'differs') continue;
        log(`${component}: ${state.currentVersion ?? '?'} → ${state.target ?? '?'}`);
        try {
          const run = await startUpdate(component, bundleActor());
          await waitForUpdateRun(run.$id);
        } catch (err) {
          log(`${component} nicht angeglichen: ${err instanceof Error ? err.message : String(err)}`);
        }
      }
    } catch (err) {
      log(`Angleichen gescheitert: ${err instanceof Error ? err.message : String(err)}`);
    } finally {
      aligning = null;
    }
  })();
  return aligning;
}
