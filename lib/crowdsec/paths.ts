/**
 * Wo CrowdSec liegt und wie die Container heißen.
 *
 * Zwei Container gehören dazu (docs/crowdsec.md): `hapm-crowdsec` (die
 * Erkennung, die lokale API und die WAF) und `hapm-crowdsec-bouncer` (der
 * SPOE-Agent, den HAProxy je Anfrage fragt). CrowdSec ist experimentell und
 * nur auf Wunsch dabei: beide Dienste stehen im Compose-Profil `crowdsec`, das
 * `COMPOSE_PROFILES` in `.env` einschaltet (`install.sh --crowdsec`).
 *
 * Nur Server: `crowdsecInstalled` sieht im Dateisystem nach.
 */

import { existsSync, writeFileSync } from 'node:fs';
import path from 'node:path';

export function crowdsecContainerName(): string {
  return process.env.HAPM_CROWDSEC_CONTAINER || 'hapm-crowdsec';
}

export function bouncerContainerName(): string {
  return process.env.HAPM_CROWDSEC_BOUNCER_CONTAINER || 'hapm-crowdsec-bouncer';
}

/** Das Compose-Profil der beiden Dienste. */
export const CROWDSEC_PROFILE = 'crowdsec';

/**
 * Ob der Stack CrowdSec mitbringt. Compose reicht `COMPOSE_PROFILES` als
 * `HAPM_COMPOSE_PROFILES` durch, auch leer. Fehlt die Variable ganz, läuft HAPM
 * mit einer `docker-compose.yml` von davor: dort gehörte CrowdSec dazu, außer
 * `HAPM_CROWDSEC_OFF` war gesetzt. Ein Update nur des Abbilds ändert an der
 * Datei nichts: die Container sind dann noch da, und `retireLegacyCrowdsec`
 * schaltet CrowdSec einmal ab.
 */
export function crowdsecInStack(): boolean {
  if (legacyCompose()) return !process.env.HAPM_CROWDSEC_OFF;
  return (process.env.HAPM_COMPOSE_PROFILES ?? '')
    .split(',')
    .map((name) => name.trim())
    .includes(CROWDSEC_PROFILE);
}

/**
 * Ob CrowdSec auf dieser Installation da ist: nicht abgewählt UND der Ordner
 * eingebunden. Ohne Ordner läuft HAPM mit einer `docker-compose.yml` von vor
 * CrowdSec; dann gibt es auch die Container nicht, und die Oberfläche blendet
 * CrowdSec aus wie bei einer abgewählten Installation. Nachrüsten:
 * `install.sh` erneut ausführen (docs/crowdsec.md).
 */
export function crowdsecInstalled(): boolean {
  return crowdsecPresent() && !crowdsecDisabled();
}

/** Da, gleich ob in der Oberfläche abgeschaltet: der Schalter zum Einschalten braucht das. */
export function crowdsecPresent(): boolean {
  return crowdsecInStack() && existsSync(crowdsecDir());
}

/**
 * In der Oberfläche abgeschaltet (System, Allgemein, oder oben auf der Seite
 * CrowdSec). Eine Datei im Ordner von CrowdSec und kein Feld in der Datenbank:
 * `crowdsecInstalled` fragen viele Stellen ohne `await`, und die Angabe gehört
 * zu dem Ordner, den sie beschreibt.
 */
export function crowdsecDisabled(): boolean {
  return existsSync(path.join(crowdsecDir(), DISABLED_FILE));
}

export const DISABLED_FILE = 'hapm-disabled';

/** Ob HAPM mit einer `docker-compose.yml` von vor dem Profil `crowdsec` läuft. */
export function legacyCompose(): boolean {
  return process.env.HAPM_COMPOSE_PROFILES === undefined;
}

/**
 * Die Marke, dass eine Installation von davor CrowdSec einmal abgeschaltet hat
 * (`retireLegacyCrowdsec`). Wer es danach wieder einschaltet, behält es.
 */
export const RETIRED_FILE = 'hapm-experimental';

export function legacyCrowdsecRetired(): boolean {
  return existsSync(path.join(crowdsecDir(), RETIRED_FILE));
}

export function markLegacyCrowdsecRetired(): void {
  writeFileSync(path.join(crowdsecDir(), RETIRED_FILE), `${new Date().toISOString()}\n`);
}

const switching = globalThis as unknown as { __hapmCrowdsecSwitchingOff?: boolean };

/** Ob gerade ein Lauf CrowdSec aus `haproxy.cfg` nimmt (`setCrowdsecEnabled`). */
export function crowdsecSwitchingOff(): boolean {
  return switching.__hapmCrowdsecSwitchingOff === true;
}

export function setCrowdsecSwitchingOff(value: boolean): void {
  switching.__hapmCrowdsecSwitchingOff = value;
}

/**
 * Ob ein Ziel jetzt CrowdSec bekommen darf: installiert und nicht gerade beim
 * Abschalten. Sonst schriebe ein Vorgang, der hinter dem Abschalten ansteht,
 * die Zeilen wieder in die Datei, und HAProxy fragte einen Bouncer, der steht.
 */
export function crowdsecUsable(): boolean {
  return crowdsecInstalled() && !crowdsecSwitchingOff();
}

/** Der Ordner im HAPM-Container, in dem die Dateien für beide Container liegen
 *  (auf dem Server `HAPM_STORAGE/crowdsec`). */
export function crowdsecDir(): string {
  return process.env.HAPM_CROWDSEC_DIR || '/crowdsec';
}

/** Wo HAProxy den Bouncer erreicht. Compose veröffentlicht seinen Port nur auf
 *  127.0.0.1 des Servers, HAProxy läuft im Netz des Servers. */
export function spoaAddress(): string {
  const port = Number(process.env.HAPM_SPOA_PORT || '7423');
  return `127.0.0.1:${Number.isInteger(port) && port > 0 && port < 65536 ? port : 7423}`;
}

/** Unter diesem Namen meldet sich der Bouncer bei der lokalen API an. */
export const BOUNCER_NAME = 'hapm';
/** Die Freigabeliste, die HAPM führt. Andere Listen werden gelesen, nicht geändert. */
export const ALLOWLIST_NAME = 'hapm';

export const ACQUIS_FILE = 'config/acquis.d/hapm.yaml';
export const PARSER_FILE = 'config/parsers/s02-enrich/hapm-backend.yaml';
/** Die festen Ausnahmen für alle Ziele (`GLOBAL_RULES`). */
export const GLOBAL_WHITELIST_FILE = 'config/parsers/s02-enrich/hapm-allowlist.yaml';
/** Im Datenordner, weil `crowdsecurity/crs` seine Dateien dort sucht (`crs-plugins/*\/*-config.conf`). */
export const CRS_METHODS_FILE = 'data/crs-plugins/hapm/hapm-config.conf';
export const BOUNCER_KEY_FILE = `secrets/bouncer_key_${BOUNCER_NAME}`;
export const BOUNCER_CONFIG_FILE = 'bouncer/crowdsec-spoa-bouncer.yaml';
