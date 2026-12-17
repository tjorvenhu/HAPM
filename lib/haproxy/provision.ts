/**
 * Der Vorgang um `lib/haproxy/config.ts` herum: Zertifikat, Prüfen, Reload,
 * Rollback — als Kommandos gegen das HAProxy im selben Stack.
 *
 * ── Die Reihenfolge ist der Inhalt ──
 *
 * Ein Reverse-Proxy-Eintrag besteht aus mehr als der Konfigurationszeile: ohne
 * Zertifikat scheitert `haproxy -c`, ohne Prüfung vor dem Einsetzen steht eine
 * kaputte Datei auf der Maschine, und ohne Reload gilt weiter die alte. Deshalb
 * in dieser Reihenfolge:
 *
 *   1. lesen und rechnen (die neue Datei entsteht hier im Prozess, nicht dort)
 *   2. Zertifikat ausstellen und nach `/etc/haproxy/certs` ausrollen
 *   3. die neue Datei **neben** die alte legen und mit `haproxy -c` prüfen
 *   4. erst dann Backup ziehen und einsetzen
 *   5. reloaden, und bei einem Fehlschlag das Backup zurückspielen
 *
 * Schritt 3 vor Schritt 4 ist der Kern: wer erst schreibt und danach prüft, hat
 * ein Zeitfenster mit einer ungültigen Konfiguration und einen Rollback-Pfad,
 * der selbst scheitern kann. Geprüft wird hier, solange die gültige Datei noch
 * unangetastet ist.
 *
 * ── Zwei Schreiber auf dieselbe Datei ──
 *
 * HAPM liest die Konfiguration, rechnet, schreibt sie zurück. Wer in
 * dieser Zeitspanne von Hand editiert, verlöre seine Änderung. Dagegen zwei
 * Riegel: ein Lock im Prozess (HAPM läuft als genau eine Instanz)
 * gegen HAPM selbst, und ein Prüfsummenvergleich unmittelbar vor dem
 * Einsetzen gegen alle anderen. Der zweite ist der wichtigere — er kann einen
 * Mensch mit einem `vim` nicht verhindern, aber er weigert sich, ihn zu
 * überschreiben.
 */

import { createHash } from 'node:crypto';
import { sshExec } from '../ssh';
import { getSSHConfig, getServer } from '../helpers';
import { buildCommand, withEnv, withStdin, batchCommands, splitSections, shellEscape } from '../shell';
import { ApiError } from '../api';
import { germanText, msg, msgid, type Message } from '../i18n/translate';
import {
  HAPROXY_CFG,
  HAPROXY_CERT_DIR,
  addService,
  removeService,
  replaceService,
  certificateChanged,
  parseHaproxyConfig,
  parseHaproxyVersion,
  parseGlobalSettings,
  applyGlobalSettings,
  addScope,
  removeScope,
  parseStatsSocket,
  parseStatsCsv,
  type CreateServiceInput,
  type HaproxyService,
  type BackendServerState,
  isValidDomain,
  usesLockPages,
  supportsPasswordLock,
  supportsSystemCa,
  usesSystemCa,
  usedBackendCas,
  backendCaFile,
  BACKEND_CA_DIR,
  LOCK_PAGE_DIR,
  INHERIT_LOCK,
  HaproxyConfigError,
  assignServiceId,
  type GlobalSettings,
  type GlobalSettingsInput,
  geoBlockCountries,
  geoBlockFile,
  GEO_BLOCK_DIR,
  CROWDSEC_SPOE_DIR,
  CROWDSEC_SPOE_FILE,
  CROWDSEC_ALLOW_FILE,
  crowdsecSpoeConfig,
  syncCrowdsecBackend,
  usesCrowdsec,
  parseCrowdsecGlobal,
  readGlobalSettingsPatch,
  validateGlobalSettings,
} from './config';
import { crowdsecUsable, spoaAddress } from '../crowdsec/paths';
import { lockPages, lockPageDigestCommand, lockPageWriteCommand } from './lock-page';
import { geoipTable } from '../geoip/store';
import { geoBlockFileContent, knownCountries } from '../geoip/networks';
import {
  parseErrorFiles,
  isManageableErrorFile,
  planErrorPages,
  writableErrorPages,
  renderErrorFile,
  parseFirstLines,
  parseDigests,
  errorPageFirstLinesCommand,
  errorPageDigestCommand,
  errorPageWriteCommand,
  errorPageRestoreCommand,
  followableErrorPages,
  errorPageStatuses,
  type ErrorPageEntry,
} from './error-pages';
import { rememberWrittenPages, writtenPageDigests } from './page-files';
import { applyBaseConfigDrifts, detectIpv6, diffBaseConfig, type BaseConfigDiff } from './base-config-diff';
import type { BaseConfigOptions } from './base-config';
import {
  addStream,
  removeStream,
  replaceStream,
  parseStreams,
  parseBindPorts,
  parseListeningPorts,
  bindConflict,
  assignStreamId,
  type CreateStreamInput,
  type HaproxyStream,
} from './streams';
import {
  parseAcmeList,
  parseDnsHooks,
  findCertificateFor,
  certCovers,
  certificateKeepers,
  certificateUsers,
  pemFileName,
  type AcmeCertificate,
} from './certs';
import {
  certListingCommand,
  parseCertListing,
  servedFiles,
  uploadedCertificates,
  uploadedCoverage,
  type InspectedUpload,
  type UploadedCertificate,
} from './cert-upload';
import {
  caListingCommand,
  caReferenced,
  caUsers,
  listedCas,
  parseCaListing,
  type BackendCa,
  type InspectedCa,
} from './backend-ca';
import {
  findDnsProvider,
  credentialFiles,
  credentialLines,
  credentialNamesToClear,
  plainNamesToClear,
  removeCredentialFileCommand,
  writeCredentialFileCommand,
  writeCredentialsCommand,
  validateDnsCredentials,
  TRUST_SYNC,
  type CredentialFile,
  type DnsCredentialInput,
} from './dns-credentials';
import {
  planChallenge,
  challengeArgs,
  type ChallengeChoice,
  type ChallengePlan,
} from './challenge';
import {
  surfaceTarget,
  refuseSurfaceDelete,
  refuseSurfaceUpdate,
  refuseSurfaceScopeRemoval,
  refuseSurfaceScopeEntry,
  type SurfaceProtection,
} from './protected';
import type { Server, HaproxyPhase } from '../types';
import { assertProxyWritable, isReplica } from '../sync/role';
import { explainAcmeFailure } from './acme-errors';

/**
 * HAProxy neu laden. Das Kommando kommt aus `bin/hapm-ctl.mjs`: es lädt über
 * den Master-Socket neu und meldet, ob der neue Prozess steht.
 */
const RELOAD_ARGV = ['hapm-reload'];

/** acme.sh, wie `lib/acme.ts` es einrichtet. */
const ACME = '/root/.acme.sh/acme.sh';
const ACME_HOME = '/root/.acme.sh';
/**
 * Der Port, auf dem acme.sh im Standalone-Modus die HTTP-01-Anfrage entgegen
 * nimmt. Nicht 80: dort steht HAProxy, und es leitet die Challenge hierher
 * weiter. Ein anderer Port hieße, die Weiterleitung im Frontend mit zu ändern.
 */
const ACME_PORT = '8888';

/**
 * Welche DNS-Hooks auf der Maschine eingerichtet sind — abgeleitet, nicht
 * hinterlegt.
 *
 * HTTP-01 kann keine Wildcard ausstellen, das lässt Let's Encrypt nicht zu. Für
 * `*.kunde.example` braucht es DNS-01, und dafür braucht acme.sh Zugangsdaten zur
 * Zone. Die bleiben auf der Maschine: acme.sh legt sie beim ersten Gebrauch als
 * `SAVED_*` in `account.conf` ab und schreibt sie in die Erneuerungs-
 * konfiguration der Domain — die automatische Erneuerung braucht danach keine
 * Eingabe mehr, genau wie beim Deploy-Hook. Dieselben Zugangsdaten zusätzlich
 * hier zu halten hieße zwei Quellen für ein Geheimnis, von denen nur eine zählt.
 *
 * Ermittelt wird der Hook über seine eigene Variable: für jeden `SAVED_*`-Namen
 * in `account.conf` wird die `dnsapi/dns_*.sh` gesucht, die ihn liest. Damit
 * steht in diesem Code kein einziger Anbietername.
 *
 * Exportiert für `tests/haproxy/dns-credentials.test.ts`: dort rechnet eine
 * echte Bash nach, dass geschriebene Zugangsdaten auch erkannt werden.
 */
export const DNS_HOOK_PROBE = [
  'conf=/root/.acme.sh/account.conf; dir=/root/.acme.sh/dnsapi',
  'if [ -r "$conf" ] && [ -d "$dir" ]; then',
  '  sed -n "s/^SAVED_\\([A-Za-z0-9_]*\\)=.*/\\1/p" "$conf" | sort -u | while read -r v; do',
  '    [ -n "$v" ] || continue',
  '    grep -lE "(^|[^A-Za-z0-9_])$v([^A-Za-z0-9_]|$)" "$dir"/dns_*.sh 2>/dev/null',
  '  done | sort -u',
  'fi',
].join('\n');

/**
 * Die neue Konfiguration liegt bis zur Prüfung daneben, nicht in `/tmp`:
 * `/etc/haproxy` gehört root, und eine vorhersagbare Datei in einem Verzeichnis,
 * in das sonst niemand schreiben darf, ist kein Angriffsweg. In `/tmp` wäre
 * derselbe feste Name einer.
 */
const STAGING_CFG = `${HAPROXY_CFG}.hapm-new`;

/**
 * Wie viele `haproxy.cfg.backup-*` auf der Maschine stehen bleiben.
 *
 * Jeder Schreibvorgang legt eins an, und sonst räumt sie niemand weg:
 * ein Proxy mit vierzig Diensten sammelt über die Jahre Dutzende Kopien
 * derselben Datei in `/etc/haproxy` — kein Platzproblem (ein paar Kilobyte),
 * aber ein Verzeichnis, in dem man die eine gültige Datei suchen muss. Zehn
 * decken jeden Fall ab, in dem man ein Backup wirklich braucht: der ist immer
 * „der Vorgang gerade eben", und dafür gibt es das Rollback ohnehin schon.
 *
 * Aufgeräumt wird NACH dem erfolgreichen Reload und best effort. Vorher wäre es
 * eine Handlung an Dateien, die man im selben Vorgang noch zurückspielen können
 * muss.
 */
const BACKUP_KEEP = 10;

const SHORT_MS = 30_000;
const RELOAD_MS = 60_000;
/**
 * Ausstellung und Auslieferung eines Zertifikats. Eine Anfrage an
 * Let's Encrypt samt Challenge kann Minuten dauern.
 */
const ACME_MS = 300_000;

/* ── Ein Schreiber zur selben Zeit ──
 *
 * Eine Promise-Kette je Schlüssel im Prozess. Zwei gleichzeitige
 * Anlegevorgänge lesen sonst dieselbe Datei und schreiben nacheinander zurück —
 * der zweite Dienst wäre angelegt, der erste spurlos weg. */

interface LockState {
  chains: Map<string, Promise<void>>;
  /** Wie viele Vorgänge je Schlüssel am Lock stehen, der laufende mitgezählt. */
  queued: Map<string, number>;
}

const g = globalThis as typeof globalThis & { __hapm_haproxy_locks?: LockState };
if (!g.__hapm_haproxy_locks) g.__hapm_haproxy_locks = { chains: new Map(), queued: new Map() };
const locks = g.__hapm_haproxy_locks;
// Ein Zustand aus einem älteren Stand des Moduls (Hot Reload) kennt die Zählung nicht.
locks.queued ??= new Map();

/**
 * Den Vorgang hinter alle anderen am selben Proxy stellen.
 *
 * Steht schon einer davor, meldet der Lauf die Phase `queued`, bis er dran ist.
 * Ohne das sah ein wartender Vorgang aus wie einer, der gerade die
 * Konfiguration liest: dieselbe Phase, keine Schritte, minutenlang, solange
 * der vor ihm sein Zertifikat holt. Den nächsten Stand meldet `fn` selbst
 * (`steps.phase('preflight')` als erste Zeile).
 *
 * Zwei Dinge hängen für den Abgleich zwischen Knoten daran
 * (docs/hochverfuegbarkeit.md), und beide an dieser einen Stelle, weil jeder
 * Schreibweg sie nimmt:
 *
 *  - **Ein Folgeknoten ändert nichts** an dem, was der Abgleich überschreibt.
 *    Geprüft wird unter der Sperre: zwischen Anfrage und Lauf kann die Rolle
 *    gewechselt haben.
 *  - **Nach jedem Vorgang ein Anstoß** (`onProxyChange`). Ob sich der Stand
 *    geändert hat, entscheidet dort der Fingerabdruck, nicht der Aufrufer.
 *
 * Was ein Folgeknoten selbst tun darf, nimmt `withProxyLockLocal`.
 */
export function withProxyLock<T>(serverId: string, fn: () => Promise<T>): Promise<T>;
export function withProxyLock<T>(
  serverId: string,
  reporter: ProvisionReporter | undefined,
  fn: () => Promise<T>
): Promise<T>;
export async function withProxyLock<T>(
  serverId: string,
  ...args: [() => Promise<T>] | [ProvisionReporter | undefined, () => Promise<T>]
): Promise<T> {
  const [reporter, fn] = args.length === 1 ? [undefined, args[0]] : args;
  try {
    return await lockChain(serverId, reporter, async () => {
      await assertProxyWritable();
      return fn();
    });
  } finally {
    try {
      changeHook.__hapm_proxy_change?.();
    } catch {
      // Der Anstoß darf den Vorgang nicht scheitern lassen.
    }
  }
}

/**
 * Dieselbe Sperre ohne die Regel für Folgeknoten und ohne Anstoß. Für das, was
 * jeder Knoten an sich selbst tut: den Stand des Hauptknotens einsetzen
 * (`lib/sync/apply.ts`), ihn zum Senden lesen (`lib/sync/send.ts`), HAProxy
 * nach einer neuen SPOE-Datei neu laden, CrowdSec aus der eigenen Datei nehmen,
 * wenn es hier nicht eingeschaltet ist.
 */
export function withProxyLockLocal<T>(serverId: string, fn: () => Promise<T>, reporter?: ProvisionReporter): Promise<T> {
  return lockChain(serverId, reporter, fn);
}

const changeHook = globalThis as typeof globalThis & { __hapm_proxy_change?: (() => void) | null };

/**
 * Wer nach jedem Vorgang am Proxy Bescheid bekommen will (der Abgleich, über
 * den Scheduler). Von außen gesetzt, damit diese Datei `lib/sync/send.ts`
 * nicht kennen muss: das importiert sie selbst.
 */
export function onProxyChange(hook: (() => void) | null): void {
  changeHook.__hapm_proxy_change = hook;
}

async function lockChain<T>(
  serverId: string,
  reporter: ProvisionReporter | undefined,
  fn: () => Promise<T>
): Promise<T> {
  const previous = locks.chains.get(serverId) ?? Promise.resolve();
  let release!: () => void;
  const held = new Promise<void>((resolve) => {
    release = resolve;
  });
  locks.chains.set(serverId, previous.then(() => held));
  const ahead = locks.queued.get(serverId) ?? 0;
  locks.queued.set(serverId, ahead + 1);
  try {
    if (ahead > 0) await Promise.resolve(reporter?.onPhase?.('queued')).catch(() => {});
    await previous;
    return await fn();
  } finally {
    const left = (locks.queued.get(serverId) ?? 1) - 1;
    if (left > 0) locks.queued.set(serverId, left);
    else locks.queued.delete(serverId);
    release();
  }
}

/* ── Vergebene, noch nicht geschriebene IDs ──
 *
 * Die ID eines neuen Eintrags ergibt sich aus seiner Domain und wird in der
 * Vorabprüfung vergeben (`assignServiceId`): die Antwort der Route nennt sie,
 * und die Zeile der Historie trägt sie. Geschrieben wird sie erst im Lauf, und
 * dazwischen liegt die Zertifikatsausstellung. Zwei Dialoge in dieser Zeit
 * läsen dieselbe Datei und bekämen dieselbe ID. Deshalb merkt sich der Prozess,
 * was er vergeben hat, bis der Lauf durch ist.
 *
 * Im Prozess und nicht in der Datenbank, aus demselben Grund wie der Lock: es
 * läuft genau eine Instanz. Mit Ablaufzeit, weil ein Lauf, der gar nicht erst
 * startet (die Zeile der Historie ließ sich nicht anlegen), sonst eine ID für
 * immer belegte. Nach der Frist steht entweder der Eintrag in der Datei, oder
 * es gab ihn nie. */

const RESERVATION_MS = 30 * 60_000;

const reservedGlobal = globalThis as typeof globalThis & {
  __hapm_haproxy_reserved_ids?: Map<string, number>;
};
if (!reservedGlobal.__hapm_haproxy_reserved_ids) {
  reservedGlobal.__hapm_haproxy_reserved_ids = new Map();
}
const reservedIds = reservedGlobal.__hapm_haproxy_reserved_ids;

function currentlyReserved(): string[] {
  const now = Date.now();
  for (const [id, until] of reservedIds) {
    if (until <= now) reservedIds.delete(id);
  }
  return [...reservedIds.keys()];
}

function reserveId(id: string): void {
  reservedIds.set(id, Date.now() + RESERVATION_MS);
}

/** Eine mitgegebene ID, die ein laufendes Anlegen gerade bekommen hat: sie
 *  steht noch nicht in der Datei, ist aber vergeben. */
function assertNotReserved(id: string): void {
  if (id !== '' && currentlyReserved().includes(id)) {
    throw new HaproxyConfigError(
      msg('Der Name "{id}" wird gerade von einem laufenden Vorgang angelegt. Die Dienst-ID ist vergeben.', { id })
    );
  }
}

/* ── Server auflösen ── */

export async function getProxyServer(serverId: string): Promise<Server> {
  const server = await getServer(serverId);
  if (!server.roleReverseProxy) {
    throw new ApiError(msg('Server "{name}" hat die Rolle "Reverse-Proxy" nicht.', { name: server.name }));
  }
  return server;
}

/* ── Lesen ── */

export interface ProxyProbe {
  /** Die Version aus `haproxy -v`, nicht die ganze Zeile. `null` heißt unbekannt,
   *  nicht „nicht installiert". */
  version: string | null;
  /** SHA-256 der Konfiguration, für den Vergleich unmittelbar vor dem Schreiben. */
  digest: string | null;
  services: HaproxyService[];
  /** Die TCP-Weiterleitungen derselben Datei. Aus demselben `cat` gelesen wie
   *  die Dienste: eine zweite Runde für eine Frage, die die erste schon
   *  bezahlt hat, wäre verschenkt. */
  streams: HaproxyStream[];
  /** Was HAProxy über seine Backend-Server weiß. Leer heißt: kein Stats-Socket
   *  in der Konfiguration, kein `socat` auf der Maschine, oder kein Server mit
   *  Healthcheck — in allen drei Fällen ist der Zustand unbekannt. */
  serverStates: BackendServerState[];
  /** Ohne acme.sh lässt sich kein Zertifikat ausstellen — dann gibt es kein Anlegen. */
  acmeReady: boolean;
  /** Die eingerichteten DNS-Hooks. Leer heißt: keine Wildcard ausstellbar, denn
   *  HTTP-01 kann sie nicht. Siehe `DNS_HOOK_PROBE`. */
  dnsHooks: string[];
  configReadable: boolean;
  raw: string;
}

const PROBE = [
  'haproxy -v 2>/dev/null | head -1',
  `test -x ${shellEscape(ACME)} && test -d ${shellEscape(HAPROXY_CERT_DIR)} && echo ja`,
  `sha256sum ${shellEscape(HAPROXY_CFG)} 2>/dev/null | cut -d' ' -f1`,
  DNS_HOOK_PROBE,
  // Zuletzt, weil es das längste ist: die Trennmarke steht danach, nicht mittendrin.
  `cat ${shellEscape(HAPROXY_CFG)} 2>/dev/null`,
];

/**
 * Die Zertifikate der Maschine. Eine eigene Runde und nicht im Standard-Probe:
 * `acme.sh --list` läuft über jedes Domainverzeichnis, und die Übersicht pollt
 * im Minutentakt. Gebraucht wird die Liste an genau zwei Stellen — auf
 * der Zertifikatsseite und innerhalb des Locks eines Vorgangs.
 */
async function probeCertificates(
  ssh: Awaited<ReturnType<typeof getSSHConfig>>
): Promise<AcmeCertificate[]> {
  const res = await sshExec(
    ssh,
    `${buildCommand([ACME, '--list', '--listraw'])} 2>/dev/null || true`,
    SHORT_MS
  ).catch(() => null);
  return res ? parseAcmeList(res.stdout) : [];
}

/** Die Zertifikate einer Maschine für die Anzeige. */
export async function readCertificates(server: Server): Promise<AcmeCertificate[]> {
  return probeCertificates(await getSSHConfig(server));
}

/**
 * Die PEM-Dateien in `/etc/haproxy/certs`, die acme.sh nicht führt
 * (`cert-upload.ts`). Gelesen wird je Datei nur das erste Zertifikat, nie der
 * Schlüssel. Ein Fehlschlag heißt: keine bekannt, nicht „keine da".
 */
async function probeUploaded(
  ssh: Awaited<ReturnType<typeof getSSHConfig>>,
  acme: AcmeCertificate[]
): Promise<UploadedCertificate[]> {
  const listing = await probeListing(ssh);
  return listing ? uploadedCertificates(listing, acme) : [];
}

/** Jede PEM-Datei im Zertifikatsverzeichnis mit ihrem ersten Zertifikat. `null`: nicht lesbar. */
async function probeListing(
  ssh: Awaited<ReturnType<typeof getSSHConfig>>
): Promise<{ file: string; pem: string }[] | null> {
  const res = await sshExec(ssh, certListingCommand(HAPROXY_CERT_DIR), SHORT_MS).catch(() => null);
  return res ? parseCertListing(res.stdout) : null;
}

/**
 * Was acme.sh führt und was hochgeladen ist, für die Zertifikatsseite und die
 * Prüfungen. `deployed` sind die Dateinamen im Zertifikatsverzeichnis, also
 * das, was HAProxy tatsächlich lädt; `null` heißt unbekannt, nicht „keine".
 */
export async function readCertificateInventory(
  server: Server
): Promise<{ acme: AcmeCertificate[]; uploaded: UploadedCertificate[]; deployed: string[] | null }> {
  const ssh = await getSSHConfig(server);
  const acme = await probeCertificates(ssh);
  const listing = await probeListing(ssh);
  return {
    acme,
    uploaded: listing ? uploadedCertificates(listing, acme) : [],
    deployed: listing ? listing.map((entry) => entry.file) : null,
  };
}

/**
 * Die Domains jeder gültigen PEM-Datei im Zertifikatsverzeichnis, ohne
 * `acme.sh --list`: für das Formular eines Ziels, das wissen will, ob für
 * seine Domains schon ein Zertifikat daliegt. Ob es von acme.sh kommt oder
 * hochgeladen ist, spielt dafür keine Rolle, und die Übersicht pollt im
 * Minutentakt.
 */
export async function readPemCoverage(server: Server): Promise<string[][]> {
  const listing = await probeListing(await getSSHConfig(server));
  if (!listing) return [];
  const now = Date.now();
  return uploadedCertificates(listing, [])
    .filter((cert) => cert.notAfter !== null && Date.parse(cert.notAfter) > now && cert.domains.length > 0)
    .map((cert) => cert.domains);
}

/** Was eine Domain jetzt schon abdeckt, für eine Vorschau ohne Lock (Import). */
export async function readCoverage(server: Server): Promise<AcmeCertificate[]> {
  return (await probeCoverage(await getSSHConfig(server))).certs;
}

/**
 * Alles, was eine Domain abdecken kann: was acme.sh ausgestellt hat und was
 * hochgeladen und noch gültig ist. Danach richtet sich `findCertificateFor`,
 * damit für eine Domain mit hochgeladenem Zertifikat nichts beantragt wird.
 */
async function probeCoverage(ssh: Awaited<ReturnType<typeof getSSHConfig>>): Promise<Coverage> {
  const acme = await probeCertificates(ssh);
  const listing = await probeListing(ssh);
  const uploaded = listing ? uploadedCertificates(listing, acme) : [];
  return {
    certs: [...acme, ...uploadedCoverage(uploaded, Date.now())],
    acme,
    uploaded,
    deployed: listing ? listing.map((entry) => entry.file) : null,
  };
}

interface Coverage {
  /** Alles, was abdecken kann: von acme.sh und gültig hochgeladen. */
  certs: AcmeCertificate[];
  /** Davon, was acme.sh führt (dieselben Objekte wie in `certs`). */
  acme: AcmeCertificate[];
  uploaded: UploadedCertificate[];
  /** Die Dateien im Zertifikatsverzeichnis. `null`: nicht lesbar. */
  deployed: string[] | null;
}

/**
 * Worauf die Maschine gerade lauscht.
 *
 * Eine eigene Runde und nicht im Standard-Probe: gebraucht wird sie allein für
 * die TCP-Weiterleitungen, und die Übersicht pollt im Minutentakt.
 *
 * Der Grund, warum es sie überhaupt gibt: `haproxy -c` bindet keine Sockets.
 * Ein Port, den auf der Maschine schon ein anderer Dienst oder ein
 * Docker-Mapping hält, kommt deshalb durch die Prüfung und scheitert erst beim
 * Reload — also in dem Moment, in dem die Konfiguration bereits eingesetzt ist.
 *
 * `null` heißt unbekannt: fehlt `ss`, wird nichts behauptet, und der Vorgang
 * läuft mit der Prüfung weiter, die die Datei allein hergibt.
 */
async function probeListeningPorts(
  ssh: Awaited<ReturnType<typeof getSSHConfig>>
): Promise<number[] | null> {
  const res = await sshExec(ssh, `${buildCommand(['ss', '-Hltn'])} 2>/dev/null || true`, SHORT_MS)
    .catch(() => null);
  return res ? parseListeningPorts(res.stdout) : null;
}

/**
 * Ob der Port auf der Maschine von etwas gehalten wird, das nicht HAProxy ist.
 *
 * Die eigenen `bind`-Zeilen werden abgezogen: HAProxy lauscht selbst auf 443,
 * und beim Ändern einer Weiterleitung, die ihren Port behält, wäre er sonst
 * ein Konflikt mit sich selbst.
 */
async function assertPortFree(
  ssh: Awaited<ReturnType<typeof getSSHConfig>>,
  config: string,
  port: number,
  serverName: string
): Promise<void> {
  const listening = await probeListeningPorts(ssh);
  if (listening === null || !listening.includes(port)) return;
  if (parseBindPorts(config).some((b) => b.port === port)) return;

  throw new ApiError(
    msg(
      'Auf diesem Server ("{server}") lauscht bereits ein anderer Dienst auf Port {port}. HAProxy könnte ihn beim Neuladen nicht binden, und das fällt der Konfigurationsprüfung nicht auf.',
      { server: serverName, port }
    )
  );
}

/**
 * Die DNS-Zugangsdaten auf der Maschine setzen oder entfernen.
 *
 * Synchron und ohne Lauf-Zeile, anders als jeder Vorgang an `haproxy.cfg`: das
 * hier fasst HAProxy nicht an, es gibt keinen Reload, kein Backup und nichts
 * zurückzurollen — ein Kommando, das in einer Sekunde durch ist. Ein
 * abgekoppelter Lauf dafür wäre eine Pille unten rechts für einen Vorgang, der
 * schon fertig ist, bevor sie erscheint.
 *
 * Der Lock läuft trotzdem mit. Nicht wegen HAProxy, sondern wegen der Datei:
 * zwei gleichzeitige Speichervorgänge auf dieselbe `account.conf` lesen beide
 * den alten Stand.
 *
 * ── Der Rückabgleich ist nicht optional ──
 *
 * Zurückgegeben wird, was die Maschine danach über ihre Hooks sagt, und nicht,
 * was gerade geschickt wurde. Ein Token, der ankommt, aber unter einem Namen
 * steht, den kein Hook liest, wäre sonst ein grüner Haken ohne Deckung — und
 * auffallen würde er erst beim ersten Wildcard-Antrag. Dieselbe Regel wie bei
 * `ensureDatabase()`.
 *
 * ── Dateien neben `account.conf` ──
 *
 * RFC 2136 braucht den TSIG-Schlüssel als Datei, Infoblox wahlweise eine
 * Zertifizierungsstelle (`credentialFiles`). Beim Setzen entstehen sie VOR der
 * Zeile, die auf sie zeigt, beim Entfernen gehen sie nach ihr: eine Zeile ohne
 * ihre Datei wäre ein Hook, der als eingerichtet gilt und nicht arbeiten kann.
 * Ihr Inhalt geht über stdin, wie der Token.
 */
export async function writeDnsCredentials(
  server: Server,
  input: DnsCredentialInput
): Promise<string[]> {
  const invalid = validateDnsCredentials(input);
  if (invalid) throw new ApiError(invalid);

  return withProxyLock(server.$id, async () => {
    const ssh = await getSSHConfig(server);
    const provider = findDnsProvider(input.hook)!;

    const putFile = async (file: CredentialFile) => {
      const done =
        file.content === null
          ? await sshExec(ssh, buildCommand(['sh', '-c', removeCredentialFileCommand(file.path)]), SHORT_MS)
          : await sshExec(ssh, withStdin(['sh', '-c', writeCredentialFileCommand(file.path)], file.content), SHORT_MS);
      if (done.code !== 0) {
        throw new ApiError(
          msg('Die Zugangsdaten ließen sich nicht ablegen: {detail}', { detail: tail(done.stderr || done.stdout) })
        );
      }
    };
    const files = credentialFiles(input);
    if (!input.remove) for (const file of files) await putFile(file);

    const res = await sshExec(
      ssh,
      withStdin(
        [
          'sh',
          '-c',
          writeCredentialsCommand(credentialNamesToClear(provider, input.remove), plainNamesToClear(provider)),
        ],
        // Ohne abschließenden Zeilenumbruch klebte die erste neue Zeile an der
        // letzten der Datei, falls die keinen hatte.
        `${credentialLines(input).join('\n')}\n`
      ),
      SHORT_MS
    );

    if (res.code !== 0) {
      throw new ApiError(
        res.code === 3
          ? msg(
              'Es gibt keine acme.sh-Konfiguration ({file}). HAPM richtet acme.sh beim Start ein. Ob das geklappt hat, steht in der Übersicht.',
              { file: `${ACME_HOME}/account.conf` }
            )
          : msg('Die Zugangsdaten ließen sich nicht ablegen: {detail}', { detail: tail(res.stderr || res.stdout) })
      );
    }

    if (input.remove) for (const file of files) await putFile(file);
    if (provider.trust) {
      const trusted = await sshExec(ssh, buildCommand(['sh', '-c', TRUST_SYNC]), SHORT_MS);
      if (trusted.code !== 0) {
        throw new ApiError(
          msg(
            'Die Zugangsdaten sind abgelegt, die Zertifizierungsstelle ließ sich im Container aber nicht hinterlegen: {detail}',
            { detail: tail(trusted.stderr || trusted.stdout) }
          )
        );
      }
    }

    return (await probeProxy(server)).dnsHooks;
  });
}

/**
 * Der Zustand der Backend-Server, über den Stats-Socket.
 *
 * Eine zweite Runde, und zwar bewusst: der Pfad des Sockets steht in der
 * Konfiguration, die die erste Runde gerade erst geholt hat. Ihn zu raten wäre
 * die Alternative — `/run/haproxy/admin.sock` und `/var/run/haproxy.sock` sind
 * beide üblich, und geraten hieße, bei der Hälfte der Konfigurationen nichts
 * zu finden und das für „alles unten" zu halten.
 *
 * `socat` ist das übliche Werkzeug dafür und auf einem Proxy meist da; fehlt
 * es, gibt es eben keinen Zustand. Deshalb `|| true`: ein fehlendes Programm
 * ist hier kein Fehler, sondern eine Auskunft, die es nicht gibt.
 */
async function probeServerStates(
  ssh: Awaited<ReturnType<typeof getSSHConfig>>,
  socket: string
): Promise<BackendServerState[]> {
  const res = await sshExec(
    ssh,
    `printf 'show stat\\n' | socat -t 2 stdio ${shellEscape(socket)} 2>/dev/null || true`,
    SHORT_MS
  ).catch(() => null);
  return res ? parseStatsCsv(res.stdout) : [];
}

export async function probeProxy(server: Server): Promise<ProxyProbe> {
  const ssh = await getSSHConfig(server);
  const res = await sshExec(ssh, batchCommands(PROBE), SHORT_MS);
  const [version, acme, digest, hooks, raw] = splitSections(res.stdout, PROBE.length);

  const configReadable = digest.length > 0;
  const socket = configReadable ? parseStatsSocket(raw) : null;

  return {
    version: parseHaproxyVersion(version),
    digest: digest || null,
    services: configReadable ? parseHaproxyConfig(raw) : [],
    streams: configReadable ? parseStreams(raw) : [],
    serverStates: socket ? await probeServerStates(ssh, socket) : [],
    acmeReady: acme.trim() === 'ja',
    dnsHooks: parseDnsHooks(hooks),
    configReadable,
    raw,
  };
}

/* ── Schreiben ── */

export interface ProvisionStep {
  label: string;
  ok: boolean;
  detail?: string;
  /** Der Schritt läuft noch. Steht nur in Zwischenständen, nie im Ergebnis. */
  running?: boolean;
}

export interface ProvisionResult {
  steps: ProvisionStep[];
}

/**
 * Wohin der Fortschritt gemeldet wird, während der Vorgang läuft.
 *
 * Er läuft abgekoppelt von der Anfrage (lib/haproxy/runner.ts): der Dialog
 * schließt sich, und was passiert, steht in der Pille unten rechts. Ohne diese
 * Rückmeldung stünde dort für Minuten „läuft" und danach das fertige Ergebnis —
 * ein Fortschritt, der erst am Ende erscheint, ist keiner. Optional, damit ein
 * Aufrufer ohne Zeile (Test, künftiger Skript-Weg) dieselben Funktionen nimmt.
 */
export interface ProvisionReporter {
  onStep?: (steps: ProvisionStep[]) => void | Promise<void>;
  onPhase?: (phase: HaproxyPhase) => void | Promise<void>;
}

/** Wie oft die Ausgabe eines laufenden Schritts höchstens in die Zeile geht. */
const LIVE_REPORT_MS = 1000;

/**
 * Sammelt die Schritte und meldet jeden einzelnen weiter, sobald er feststeht.
 *
 * Dazu ein laufender Schritt mit der Ausgabe, die bisher kam (`live`). Ohne ihn
 * stand während der Ausstellung eines Zertifikats minutenlang nichts Neues da,
 * und die Oberfläche sah aus, als hinge sie. Die Meldungen laufen über eine
 * Kette: ein später ankommender Zwischenstand darf das Ergebnis nicht
 * überschreiben.
 */
class StepLog {
  readonly steps: ProvisionStep[] = [];
  private queue: Promise<void> = Promise.resolve();

  constructor(private readonly reporter?: ProvisionReporter) {}

  private report(steps: ProvisionStep[]): Promise<void> {
    // Ein Fehlschlag beim Melden darf den Vorgang nicht anhalten: die Datenbank
    // ist für das, was auf der Maschine passiert, nicht zuständig.
    this.queue = this.queue.then(() =>
      Promise.resolve(this.reporter?.onStep?.(steps)).catch(() => {})
    );
    return this.queue;
  }

  async push(step: ProvisionStep): Promise<void> {
    this.steps.push(step);
    await this.report([...this.steps]);
  }

  async phase(phase: HaproxyPhase): Promise<void> {
    await Promise.resolve(this.reporter?.onPhase?.(phase)).catch(() => {});
  }

  /**
   * Einen laufenden Schritt zeigen und seine Ausgabe mitschreiben, höchstens
   * einmal je Sekunde. `stop` vor dem `push` des Ergebnisses rufen.
   */
  live(label: string): { onOutput: (chunk: string) => void; stop: () => void } {
    let output = '';
    let timer: ReturnType<typeof setTimeout> | null = null;
    let stopped = false;
    const flush = () => {
      timer = null;
      if (stopped) return;
      void this.report([...this.steps, { label, ok: true, running: true, detail: tail(output) || undefined }]);
    };
    flush();
    return {
      onOutput: (chunk) => {
        output += chunk;
        if (output.length > 8192) output = output.slice(-8192);
        if (!timer && !stopped) timer = setTimeout(flush, LIVE_REPORT_MS);
      },
      stop: () => {
        stopped = true;
        if (timer) clearTimeout(timer);
        timer = null;
      },
    };
  }
}

/** Kürzt Werkzeugausgabe auf das, was in eine Meldung passt. */
function tail(text: string, max = 600): string {
  const trimmed = text.trim();
  return trimmed.length > max ? `…${trimmed.slice(-max)}` : trimmed;
}

function stamp(): string {
  return new Date().toISOString().replace(/[-:]/g, '').replace(/\..+$/, '').replace('T', '-');
}

/**
 * Die Seiten der Passwortsperre auf die Maschine legen.
 *
 * Die Regeln der Sperre verweisen auf drei Dateien, und HAProxy liest sie beim
 * Laden der Konfiguration ein. Fehlt eine, lehnt es die ganze Datei ab. Sie
 * müssen deshalb liegen, BEVOR `haproxy -c` läuft, und das stellt dieser
 * Schritt vor jeder Prüfung sicher, nicht nur beim Anlegen einer Sperre: sonst
 * scheiterte ein Jahr später das Ändern einer fremden Backend-Adresse daran,
 * dass jemand das Verzeichnis aufgeräumt hat.
 *
 * Verglichen wird über die Prüfsumme, geschrieben nur bei einer Abweichung.
 * So kommt auch eine geänderte Fassung der Seite mit dem nächsten Vorgang auf
 * die Maschine, ohne dass jeder Vorgang drei Dateien schreibt.
 *
 * Aufgeräumt wird nicht. Drei kleine Dateien ohne Verweis darauf stören
 * niemanden, und ein Löschen müsste sicher sein, dass keine Regel sie mehr
 * braucht, auch keine, die jemand von Hand geschrieben hat.
 */
async function ensureLockPages(
  ssh: Awaited<ReturnType<typeof getSSHConfig>>
): Promise<{ ok: boolean; detail: string }> {
  const pages = lockPages().map((page) => ({
    path: `${LOCK_PAGE_DIR}/${page.file}`,
    html: page.html,
    digest: createHash('sha256').update(page.html, 'utf8').digest('hex'),
  }));

  const sums = await sshExec(
    ssh,
    lockPageDigestCommand(pages.map((page) => page.path)),
    SHORT_MS
  );
  const present = new Set(sums.stdout.split('\n').map((line) => line.trim().split(/\s+/)[0]));
  if (pages.every((page) => present.has(page.digest))) return { ok: true, detail: '' };

  for (const page of pages) {
    const write = await sshExec(
      ssh,
      lockPageWriteCommand(LOCK_PAGE_DIR, page.path, page.html),
      SHORT_MS
    );
    if (write.code !== 0) {
      return {
        ok: false,
        detail: `Die Seite der Passwortsperre (${page.path}) ließ sich nicht schreiben: ${tail(write.stderr)}`,
      };
    }
  }
  return { ok: true, detail: '' };
}

/**
 * Die Länderlisten der Ländersperre auf die Maschine legen.
 *
 * Dasselbe wie bei den Seiten der Passwortsperre: HAProxy liest die Dateien
 * beim Laden, eine fehlende lässt die ganze Konfiguration scheitern. Sie
 * entstehen aus der GeoIP-Tabelle von HAPM (`lib/geoip/networks.ts`) und
 * werden nur geschrieben, wenn die Prüfsumme abweicht. So kommt auch eine neue
 * Tabelle mit dem nächsten Vorgang an. Sofort kommt sie über
 * `refreshGeoBlockFiles`.
 *
 * Aufgeräumt wird nicht: die Liste eines nicht mehr gesperrten Landes stört
 * niemanden, und eine von Hand geschriebene Regel könnte sie noch laden.
 */
async function ensureGeoBlockFiles(
  ssh: Awaited<ReturnType<typeof getSSHConfig>>,
  countries: string[]
): Promise<{ ok: boolean; detail: string; changed: boolean }> {
  const table = await geoipTable();
  if (!table) {
    return {
      ok: false,
      changed: false,
      detail: 'Für die Ländersperre fehlt die GeoIP-Tabelle. Sie lässt sich unter Reverse-Proxy, Einstellungen holen.',
    };
  }

  const files = countries.map((country) => {
    const content = geoBlockFileContent(table, country);
    return {
      path: geoBlockFile(country),
      content,
      digest: createHash('sha256').update(content, 'utf8').digest('hex'),
    };
  });

  const sums = await sshExec(ssh, lockPageDigestCommand(files.map((file) => file.path)), SHORT_MS);
  const present = new Set(sums.stdout.split('\n').map((line) => line.trim().split(/\s+/)[0]));

  let changed = false;
  for (const file of files) {
    if (present.has(file.digest)) continue;
    // `cat` über `sh -c` mit dem Pfad als Argument: der Inhalt kommt über
    // stdin wie bei der Konfiguration, und anders als `tee` gibt `cat > …` die
    // Megabytes einer großen Liste nicht noch einmal auf stdout aus.
    const write = await sshExec(
      ssh,
      `${buildCommand(['mkdir', '-p', GEO_BLOCK_DIR])} && ${withStdin(['sh', '-c', 'cat > "$1"', 'sh', file.path], file.content)}`,
      RELOAD_MS
    );
    if (write.code !== 0) {
      return {
        ok: false,
        changed,
        detail: `Die Länderliste ${file.path} ließ sich nicht schreiben: ${tail(write.stderr)}`,
      };
    }
    changed = true;
  }
  return { ok: true, detail: '', changed };
}

/**
 * Die Länderlisten nach einer neuen GeoIP-Tabelle nachziehen und HAProxy neu
 * laden, wenn sich eine geändert hat. Aufgerufen nach jedem Abruf, Upload und
 * Zurücksetzen der Tabelle (`lib/geoip/import.ts`, `app/api/geoip`).
 *
 * Kein abgekoppelter Lauf: an `haproxy.cfg` ändert sich nichts, und ohne
 * diesen Schritt sperrte HAProxy bis zum nächsten Vorgang nach dem alten Stand.
 * Geprüft wird trotzdem vor dem Neuladen.
 */
export async function refreshGeoBlockFiles(server: Server): Promise<'none' | 'unchanged' | 'reloaded'> {
  // Auf einem Folgeknoten kommen die Länderlisten mit dem Abgleich.
  if (await isReplica()) return 'none';
  return withProxyLock(server.$id, async () => {
    const ssh = await getSSHConfig(server);
    const probe = await probeProxy(server);
    if (!probe.configReadable) return 'none';
    const countries = geoBlockCountries(probe.raw);
    if (countries.length === 0) return 'none';

    const files = await ensureGeoBlockFiles(ssh, countries);
    if (!files.ok) throw new ApiError(files.detail, 502);
    if (!files.changed) return 'unchanged';

    const check = await sshExec(ssh, buildCommand(['haproxy', '-c', '-f', HAPROXY_CFG]), SHORT_MS);
    if (check.code !== 0) throw new ApiError(tail(check.stderr || check.stdout), 409);
    const reload = await sshExec(ssh, buildCommand(RELOAD_ARGV), RELOAD_MS);
    if (reload.code !== 0) throw new ApiError(tail(reload.stderr || reload.stdout), 502);
    return 'reloaded';
  });
}

/**
 * Die freigegebenen Adressen für HAProxy schreiben und neu laden, wenn sich
 * die Datei geändert hat und die Konfiguration CrowdSec benutzt. Wie
 * `refreshGeoBlockFiles`: kein abgekoppelter Lauf, an `haproxy.cfg` ändert
 * sich nichts, geprüft wird trotzdem vor dem Neuladen.
 */
export async function refreshCrowdsecAllowFile(server: Server, content: string): Promise<'unchanged' | 'written' | 'reloaded'> {
  // Auf einem Folgeknoten kommt die Datei mit dem Abgleich. Aus der eigenen
  // Freigabeliste geschrieben, nähme sie dem Hauptknoten seine Freigaben.
  if (await isReplica()) return 'unchanged';
  return withProxyLock(server.$id, async () => {
    const ssh = await getSSHConfig(server);
    const current = await sshExec(ssh, buildCommand(['sh', '-c', 'cat "$1" 2>/dev/null || true', 'sh', CROWDSEC_ALLOW_FILE]), SHORT_MS);
    // `withStdin` hängt an einen leeren Inhalt einen Zeilenumbruch an: verglichen
    // wird ohne ihn, sonst lüde jeder Abgleich HAProxy neu.
    if (current.stdout.trim() === content.trim()) return 'unchanged';
    const write = await sshExec(
      ssh,
      `${buildCommand(['mkdir', '-p', CROWDSEC_SPOE_DIR])} && ${withStdin(['sh', '-c', 'cat > "$1"', 'sh', CROWDSEC_ALLOW_FILE], content)}`,
      SHORT_MS
    );
    if (write.code !== 0) throw new ApiError(tail(write.stderr), 502);

    const probe = await probeProxy(server);
    if (!probe.configReadable || !usesCrowdsec(probe.raw)) return 'written';
    const check = await sshExec(ssh, buildCommand(['haproxy', '-c', '-f', HAPROXY_CFG]), SHORT_MS);
    if (check.code !== 0) throw new ApiError(tail(check.stderr || check.stdout), 409);
    const reload = await sshExec(ssh, buildCommand(RELOAD_ARGV), RELOAD_MS);
    if (reload.code !== 0) throw new ApiError(tail(reload.stderr || reload.stdout), 502);
    return 'reloaded';
  });
}

/**
 * HAProxy neu laden, wenn die Konfiguration CrowdSec benutzt: nach einer neuen
 * SPOE-Datei beim Start von HAPM (`lib/bootstrap.ts`). HAProxy liest sie nur
 * beim Laden, ohne diesen Schritt gälte sie erst nach dem nächsten Vorgang.
 * Geprüft wird vor dem Neuladen.
 */
export async function reloadForCrowdsec(server: Server): Promise<'none' | 'reloaded'> {
  // Nur neu laden, nichts schreiben: das tut auch ein Folgeknoten für sich.
  return withProxyLockLocal(server.$id, async () => {
    const probe = await probeProxy(server);
    if (!probe.configReadable || !usesCrowdsec(probe.raw)) return 'none';
    const ssh = await getSSHConfig(server);
    const check = await sshExec(ssh, buildCommand(['haproxy', '-c', '-f', HAPROXY_CFG]), SHORT_MS);
    if (check.code !== 0) throw new ApiError(tail(check.stderr || check.stdout), 409);
    const reload = await sshExec(ssh, buildCommand(RELOAD_ARGV), RELOAD_MS);
    if (reload.code !== 0) throw new ApiError(tail(reload.stderr || reload.stdout), 502);
    return 'reloaded';
  });
}

/**
 * Ein Vorgang, nach dem ein Ziel keine Anfrage mehr bekäme.
 *
 * Innerhalb einer Gruppe ordnet `insertServiceBlock` genaue Domains vor die
 * Wildcards. Über Gruppen hinweg nicht: eine Wildcard in einer Gruppe weiter
 * oben nimmt einem Ziel weiter unten alle Anfragen ab, `haproxy -c` sieht daran
 * nichts Falsches, der Lauf endet erfolgreich, und nur die Karte sagt es
 * danach. Das wird abgelehnt, bevor ein Zertifikat beantragt ist. Was in der
 * Datei schon verdeckt war, bleibt, wie es ist: repariert wird nichts.
 * `renamedFrom`: die alte Kennung des geänderten Ziels.
 */
export function assertNothingShadowed(before: string, after: string, id: string, renamedFrom: string | null = null): void {
  const was = new Map(parseHaproxyConfig(before).map((service) => [service.id, service.shadowedBy]));
  for (const service of parseHaproxyConfig(after)) {
    if (!service.shadowedBy) continue;
    if (was.get(service.id === id && renamedFrom ? renamedFrom : service.id)) continue;
    throw new ApiError(
      service.id === id
        ? msg(
            'Das Ziel bekäme keine Anfrage: {other} steht in der Konfiguration weiter oben und bedient {domains} schon mit einer Wildcard. Legen Sie es in dieselbe Gruppe wie {other}, dort stehen genaue Domains vor der Wildcard.',
            { other: service.shadowedBy, domains: service.domains.join(', ') }
          )
        : msg(
            'Die Wildcard nähme dem Ziel {other} alle Anfragen ab: seine Gruppe steht in der Konfiguration weiter unten. Legen Sie das Ziel in die Gruppe von {other}, dort stehen genaue Domains vor der Wildcard.',
            { other: service.id }
          ),
      409
    );
  }
}

/**
 * CrowdSec einschalten, wo es nicht läuft: abgewählt, in der Oberfläche
 * abgeschaltet oder gerade beim Abschalten. HAProxy fragte dann bei jeder
 * Anfrage einen Bouncer, den es nicht gibt. Die Oberfläche bietet den Schalter
 * dann nicht an, API und MCP kämen ohne diese Prüfung trotzdem durch.
 * `already`: steht schon so in der Datei, dann ändert der Vorgang daran nichts.
 * Geprüft wird vor dem Lauf (für die Antwort an das Formular) und im Lauf
 * unter der Sperre (ein Vorgang kann hinter dem Abschalten anstehen).
 */
function assertCrowdsecAvailable(wanted: boolean | undefined, already: boolean): void {
  if (wanted !== true || already || crowdsecUsable()) return;
  throw new ApiError(
    msg('CrowdSec ist auf dieser Installation nicht eingeschaltet. Einschalten lässt es sich unter System, Allgemein.'),
    409
  );
}

/**
 * Eine Passwortsperre auf einer Maschine, deren HAProxy sie nicht kann.
 *
 * `haproxy -c` lehnte die Datei ohnehin ab, aber mit einer Meldung über ein
 * unbekanntes Schlüsselwort und erst im Vorgang. Hier steht der Grund, und er
 * kommt ins Formular zurück. Ist die Version unbekannt, entscheidet die Prüfung.
 */
function assertLockSupported(server: Server, probe: ProxyProbe, input: CreateServiceInput): void {
  // `INHERIT_LOCK` verlangt nichts: steht dort schon eine Passwortsperre, läuft
  // sie auf dieser Maschine bereits, und sonst bleibt es bei den Admin-IPs.
  if (input.passwordLock === null || input.passwordLock === INHERIT_LOCK) return;
  if (supportsPasswordLock(probe.version) === false) {
    throw new ApiError(
      msg(
        'Die Passwortsperre braucht HAProxy 2.4 oder neuer. Hier läuft {version}. Die Sperre auf Admin-IPs geht dort weiterhin.',
        { version: String(probe.version) }
      )
    );
  }
}

/**
 * Ein Ziel, dessen Zertifikat gegen die CAs des Systems geprüft werden soll,
 * auf einem HAProxy, das `@system-ca` nicht kennt. Wie bei der Passwortsperre:
 * `haproxy -c` lehnte es ohnehin ab, aber erst im Vorgang und ohne den Grund.
 */
function assertTlsSupported(probe: ProxyProbe, input: CreateServiceInput): void {
  if (usesSystemCa(input) && supportsSystemCa(probe.version) === false) {
    throw new ApiError(
      msg(
        'Das Zertifikat des Ziels gegen die CAs des Systems zu prüfen braucht HAProxy 2.6 oder neuer. Hier läuft {version}. HTTPS ohne Prüfung geht dort.',
        { version: String(probe.version) }
      )
    );
  }
}

/**
 * Die neue Datei ablegen und prüfen, ohne die gültige anzufassen.
 *
 * Der Inhalt geht über stdin und nie als Argument: eine Konfiguration auf der
 * Kommandozeile stünde in `ps`, für jeden Benutzer sichtbar.
 * Siehe `withStdin` in lib/shell.ts.
 */
/**
 * Ein Ziel, das gegen eine Zertifizierungsstelle prüfen soll, die nicht
 * hinterlegt ist. `haproxy -c` lehnte die Datei ab („unable to load CA file"),
 * aber erst im Vorgang und ohne zu sagen, wo sie hinterlegt wird. Geprüft wird
 * vor dem Lauf und noch einmal im Lauf unter dem Lock: dazwischen kann sie
 * jemand entfernt haben.
 */
async function assertCasPresent(
  ssh: Awaited<ReturnType<typeof getSSHConfig>>,
  input: Pick<CreateServiceInput, 'backendTls' | 'routes'>
): Promise<void> {
  const wanted = usedBackendCas(input);
  if (wanted.length === 0) return;
  const res = await sshExec(
    ssh,
    wanted.map((name) => `test -f ${shellEscape(backendCaFile(name))} && echo ja || echo nein`).join('; '),
    SHORT_MS
  );
  const present = res.stdout
    .split('\n')
    .map((line) => line.trim())
    .filter(Boolean);
  const missing = wanted.filter((_, index) => present[index] !== 'ja');
  if (missing.length > 0) {
    throw new ApiError(
      msg(
        'Die Zertifizierungsstelle {name} ist nicht hinterlegt. Hinterlegen Sie sie unter Zertifikate, Reiter Zertifizierungsstellen, oder wählen Sie eine andere.',
        { name: missing.join(', ') }
      ),
      409
    );
  }
}

async function stageAndCheck(
  ssh: Awaited<ReturnType<typeof getSSHConfig>>,
  text: string
): Promise<{ ok: boolean; detail: string }> {
  if (usesLockPages(text)) {
    const pages = await ensureLockPages(ssh);
    if (!pages.ok) return pages;
  }
  // Das Backend des Bouncers folgt der Benutzung, und die SPOE-Datei muss vor
  // der Prüfung liegen: `haproxy -c` lädt sie.
  text = syncCrowdsecBackend(text, spoaAddress());
  if (usesCrowdsec(text)) {
    const spoe = await sshExec(
      ssh,
      // Das Heredoc von `withStdin` steht am Ende: hinter seiner Endmarke darf
      // nichts mehr stehen, sonst endet es nicht, und die Marke landet in der Datei.
      `${buildCommand(['mkdir', '-p', CROWDSEC_SPOE_DIR])} && ${buildCommand(['sh', '-c', 'test -f "$1" || : > "$1"', 'sh', CROWDSEC_ALLOW_FILE])} && ${withStdin(['sh', '-c', 'cat > "$1"', 'sh', CROWDSEC_SPOE_FILE], crowdsecSpoeConfig())}`,
      SHORT_MS
    );
    if (spoe.code !== 0) {
      return { ok: false, detail: `${CROWDSEC_SPOE_FILE}: ${tail(spoe.stderr)}` };
    }
  }
  const countries = geoBlockCountries(text);
  if (countries.length > 0) {
    const lists = await ensureGeoBlockFiles(ssh, countries);
    if (!lists.ok) return lists;
  }

  // `tee` gibt den Inhalt auf stdout wieder aus; das wird verworfen. Eine
  // haproxy.cfg ist ein paar Kilobyte groß, der doppelte Weg fällt nicht ins
  // Gewicht und spart eine Umleitung, die es in `buildCommand` nicht gibt.
  const write = await sshExec(ssh, withStdin(['tee', STAGING_CFG], text), SHORT_MS);
  if (write.code !== 0) {
    return { ok: false, detail: tail(write.stderr || write.stdout) };
  }
  const check = await sshExec(ssh, buildCommand(['haproxy', '-c', '-f', STAGING_CFG]), SHORT_MS);
  return {
    ok: check.code === 0,
    detail: tail(check.stderr || check.stdout),
  };
}

/**
 * Die geprüfte Datei einsetzen und HAProxy neu laden. Scheitert der Reload,
 * kommt das Backup zurück und wird selbst wieder geladen.
 *
 * `cp` und nicht `mv`: der Zielinode bleibt derselbe, also auch Besitzer, Rechte
 * und Kontext der Datei. `mv` schöbe die Datei aus dem Arbeitsverzeichnis mit
 * ihren Rechten darüber.
 */
async function installAndReload(
  ssh: Awaited<ReturnType<typeof getSSHConfig>>,
  expectedDigest: string | null,
  steps: StepLog
): Promise<boolean> {
  // Letzte Gelegenheit, einen fremden Schreiber zu bemerken: gelesen wurde vor
  // Sekunden bis Minuten (das Zertifikat liegt dazwischen). Wer inzwischen von
  // Hand editiert hat, soll seine Änderung behalten.
  if (expectedDigest) {
    const now = await sshExec(
      ssh,
      `sha256sum ${shellEscape(HAPROXY_CFG)} | cut -d' ' -f1`,
      SHORT_MS
    );
    if (now.stdout.trim() !== expectedDigest) {
      await steps.push({
        label: msgid('Konfiguration einsetzen'),
        ok: false,
        detail: msgid(
          'Die Konfiguration hat sich geändert, seit sie gelesen wurde. Es wurde nichts überschrieben. Bitte erneut versuchen.'
        ),
      });
      return false;
    }
  }

  const backup = `${HAPROXY_CFG}.backup-${stamp()}`;
  const copy = await sshExec(ssh, buildCommand(['cp', '-a', HAPROXY_CFG, backup]), SHORT_MS);
  if (copy.code !== 0) {
    await steps.push({ label: msgid('Backup anlegen'), ok: false, detail: tail(copy.stderr) });
    return false;
  }
  await steps.push({ label: msgid('Backup angelegt'), ok: true, detail: backup });

  const install = await sshExec(ssh, buildCommand(['cp', STAGING_CFG, HAPROXY_CFG]), SHORT_MS);
  if (install.code !== 0) {
    await steps.push({ label: msgid('Konfiguration einsetzen'), ok: false, detail: tail(install.stderr) });
    return false;
  }

  const reload = await sshExec(ssh, buildCommand(RELOAD_ARGV), RELOAD_MS);
  if (reload.code !== 0) {
    await sshExec(ssh, buildCommand(['cp', '-a', backup, HAPROXY_CFG]), SHORT_MS).catch(() => null);
    await sshExec(ssh, buildCommand(RELOAD_ARGV), RELOAD_MS).catch(() => null);
    await steps.push({
      label: msgid('HAProxy neu laden'),
      ok: false,
      detail: `${tail(reload.stderr || reload.stdout)}. Rollback auf ${backup} durchgeführt.`,
    });
    return false;
  }

  await steps.push({ label: msgid('Konfiguration eingesetzt und HAProxy neu geladen'), ok: true });
  await sshExec(ssh, buildCommand(['rm', '-f', STAGING_CFG]), SHORT_MS).catch(() => null);
  await pruneBackups(ssh, steps);
  return true;
}

/**
 * Die ältesten Konfigurations-Backups wegräumen, die neuesten `BACKUP_KEEP`
 * behalten.
 *
 * Sortiert wird nach dem Zeitstempel im Dateinamen und nicht nach mtime: der
 * Name ist der Zeitpunkt des Vorgangs, die mtime die der Datei — und `cp -a`
 * behält die der Vorlage, alle Backups tragen also die mtime der jeweils
 * gesicherten Fassung. Nach der falschen von beiden sortiert würde
 * ausgerechnet das jüngste Backup einer alten Datei zuerst gelöscht.
 *
 * `sort` reicht dafür, weil `stamp()` ein festbreites `YYYYMMDD-HHMMSS`
 * schreibt. Best effort: liegengebliebene Backups sind ein unordentliches
 * Verzeichnis, kein Ausfall — der Vorgang gilt hier bereits als gelungen.
 */
/**
 * Das Muster, unter dem die Sicherungen liegen — Pfad in Anführungszeichen,
 * Stern DAVOR nicht.
 *
 * Der ganze Ausdruck durch `shellEscape` wäre der stille Fehlschlag: aus einem
 * Muster würde ein Dateiname mit einem Sternchen darin, `ls` fände nichts, und
 * das Aufräumen liefe für immer erfolgreich über null Dateien. Deshalb wird nur
 * der feste Teil zitiert; die Shell hängt den unzitierten Rest an und expandiert
 * ihn. Der feste Teil ist eine Konstante ohne Sonderzeichen, das Zitat also
 * Vorsorge und keine Notwendigkeit.
 *
 * Rein, damit `tests/haproxy/prune.test.ts` es mit einer echten Bash nachprüfen
 * kann statt mit einer zweiten Meinung darüber, was Quoting tut.
 */
export function backupGlob(cfg: string = HAPROXY_CFG): string {
  return `${shellEscape(cfg)}.backup-*`;
}

/**
 * Der Befehl, der die ältesten Sicherungen entfernt und die Zahl der übrigen
 * ausgibt. Rein, weil an ihm ein `rm -f` über ein Muster hängt: der Test lässt
 * ihn von einer echten Bash über ein Temp-Verzeichnis laufen, und dafür ist der
 * Pfad ein Parameter — im Betrieb ist er die Konstante.
 */
export function pruneBackupsCommand(
  keep: number = BACKUP_KEEP,
  cfg: string = HAPROXY_CFG
): string {
  const glob = backupGlob(cfg);
  // `tr` und `xargs -0`, nicht `xargs` allein: das trennt sonst an Leerzeichen,
  // und ein Pfad mit einem Leerzeichen darin käme als zwei Namen an, die es
  // beide nicht gibt. `rm -f` schweigt dazu, und das Aufräumen täte still
  // nichts — derselbe Ausgang wie beim falsch zitierten Muster.
  return (
    `ls -1 ${glob} 2>/dev/null | sort | head -n -${keep} | tr '\\n' '\\0' | ` +
    `xargs -0 -r rm -f -- && ls -1 ${glob} 2>/dev/null | wc -l`
  );
}

async function pruneBackups(
  ssh: Awaited<ReturnType<typeof getSSHConfig>>,
  steps: StepLog
): Promise<void> {
  // `ls -1` auf ein Muster ohne Treffer meldet einen Fehler; das Ergebnis ist
  // dann leer, `head -n -N` gibt nichts aus, und `xargs -r` läuft gar nicht erst.
  const res = await sshExec(ssh, pruneBackupsCommand(), SHORT_MS).catch(() => null);

  const remaining = Number(res?.stdout.trim());
  if (!res || res.code !== 0 || !Number.isFinite(remaining)) return;

  await steps.push({
    label: msgid('Alte Konfigurations-Backups aufgeräumt'),
    ok: true,
    detail: `${remaining} von höchstens ${BACKUP_KEEP} Sicherungen liegen noch in /etc/haproxy.`,
  });
}

/** Der Pfad, unter dem das Zertifikat einer Domain in `/etc/haproxy/certs`
 *  liegt. Der Stern einer Wildcard wird dabei zum Unterstrich, siehe
 *  `pemFileName`. */
function pemPath(mainDomain: string): string {
  return `${HAPROXY_CERT_DIR}/${pemFileName(mainDomain)}`;
}

/**
 * Ob es für diese Domains ein Zertifikat geben wird, und wie: geprüft, bevor
 * irgendetwas geschrieben wird.
 *
 * Die Regel selbst steht in `challenge.ts` (HTTP-01, außer bei einer Wildcard
 * oder einer internen Installation; nie bei „nur hochladen"). Hier kommt
 * dazu, was die Maschine sagt: ob acme.sh da ist, welche DNS-Hooks
 * eingerichtet sind, und, nur wenn sonst nichts ginge, ob schon ein passendes
 * Zertifikat daliegt.
 *
 * Nachgesehen wird erst im Fehlerfall. Geht der Antrag, kostet die Frage eine
 * Runde `acme.sh --list` in jeder Vorabprüfung, und `issueAndDeploy` sieht
 * ohnehin nach, bevor es beantragt. Geht er nicht, ist ein vorhandenes
 * Zertifikat (eine Wildcard von früher, ein hochgeladenes) der Unterschied
 * zwischen „geht" und „geht nicht".
 */
async function assertIssuable(
  ssh: Awaited<ReturnType<typeof getSSHConfig>>,
  probe: ProxyProbe,
  domains: string[],
  challenge: ChallengeChoice
): Promise<ChallengePlan> {
  const plan = planChallenge(domains, challenge, probe.dnsHooks);
  if (probe.acmeReady && plan.method !== 'unavailable') return plan;

  const { certs } = await probeCoverage(ssh);
  if (findCertificateFor(certs, domains)) return plan;

  if (!probe.acmeReady && challenge.source === 'acme') {
    throw new ApiError(
      msg(
        'acme.sh ({acme}) oder das Zertifikatsverzeichnis ({dir}) fehlt. Ohne beides lässt sich kein Zertifikat ausstellen. HAPM legt beides beim Start an. Ob das geklappt hat, steht in der Übersicht.',
        { acme: ACME, dir: HAPROXY_CERT_DIR }
      )
    );
  }
  if (plan.method === 'unavailable') throw new ApiError(plan.message);
  return plan;
}

/**
 * Zertifikat beantragen und nach `/etc/haproxy/certs` ausrollen.
 *
 * Der Deploy-Hook ist der Grund, warum das Zertifikat sich danach **von selbst**
 * erneuert: acme.sh schreibt Hook und Umgebung in die Renewal-Konfiguration der
 * Domain, und der tägliche Lauf (`renewCertificates` in `lib/acme.ts`) rollt
 * beim Erneuern erneut aus und lädt HAProxy neu. In `lib/db` steht dafür
 * nichts: was zu erneuern ist und wie, weiß acme.sh allein.
 */
async function issueAndDeploy(
  ssh: Awaited<ReturnType<typeof getSSHConfig>>,
  domains: string[],
  plan: ChallengePlan,
  coverage: Coverage,
  acmeServer: string,
  steps: StepLog,
  /**
   * `stale`: Namen, die dieser Vorgang aus dem Ziel nimmt und die kein anderes
   * Ziel mehr trägt. `issued` setzt die Funktion, wenn sie neu beantragt hat.
   */
  change: { stale: string[]; issued: boolean } = { stale: [], issued: false }
): Promise<boolean> {
  const { certs } = coverage;
  const mainDomain = domains[0];

  /* ── Erst nachsehen, dann beantragen ──
   *
   * Ein Wildcard-Zertifikat bedient mehrere Dienste — das ist sein Sinn. Für den
   * zweiten Dienst unter `*.kunde.example` eins zu beantragen, das schon da ist,
   * kostet einen Lauf gegen das Kontingent von Let's Encrypt und legt einen
   * zweiten Erneuerungseintrag auf überlappende Domains an; die beiden nähmen
   * sich danach gegenseitig die Challenge weg. */
  const found = findCertificateFor(certs, domains);
  /* Das eigene Zertifikat des Ziels deckt die neue, kürzere Liste weiter ab,
   * trägt aber noch den Namen, der gerade entfernt wird. Bliebe es, prüfte die
   * nächste Erneuerung auch diesen Namen (sein DNS-Eintrag geht mit dem Ziel),
   * scheiterte daran, und das Zertifikat liefe für alle übrigen Namen ab. Dann
   * also neu beantragen, mit der Liste, die jetzt gilt. Ein Wildcard, unter dem
   * das Ziel nur läuft, trägt den entfernten Namen nicht wörtlich und bleibt. */
  const outdated =
    found !== null &&
    coverage.acme.includes(found) &&
    change.stale.some((name) => found.domains.some((domain) => domain.toLowerCase() === name.toLowerCase()));
  const existing = outdated ? null : found;
  if (existing) {
    /* Ausgestellt heißt noch nicht ausgerollt. acme.sh führt ein Zertifikat,
     * sobald der Antrag durch ist; scheiterte danach das Ausrollen (oder hat
     * jemand von Hand ohne Deploy-Hook ausgestellt), liegt kein PEM in
     * `/etc/haproxy/certs`. Als „vorhanden" gezählt, entstünde das Ziel ohne
     * Zertifikat, und HAProxy lieferte für die Domain ein fremdes aus. Also wird
     * nachgeholt, was fehlt, statt ein zweites zu beantragen. */
    const undeployed =
      coverage.acme.includes(existing) &&
      coverage.deployed !== null &&
      !coverage.deployed.includes(pemFileName(existing.mainDomain));
    await steps.push({
      label: msgid('Zertifikat schon vorhanden'),
      ok: true,
      detail:
        `${existing.mainDomain} deckt ${domains.join(', ')} ab. Es wurde keins beantragt.` +
        (undeployed ? ` Es lag noch nicht in ${HAPROXY_CERT_DIR} und wird jetzt ausgerollt.` : ''),
    });
    if (!undeployed) return true;
    return deployCertificate(ssh, existing.mainDomain, isEccKey(existing.keyLength), steps);
  }

  const live = steps.live(msgid('Zertifikat wird ausgestellt'));
  const issue = await sshExec(
    ssh,
    buildCommand([
      ACME,
      '--issue',
      '--server',
      acmeServer,
      ...challengeArgs(plan, ACME_PORT),
      // acme.sh nimmt ec-256 seit 3.1.8 nur noch mit --force an, Let's Encrypt
      // empfiehlt ec-384. Bestehende ec-256 stellt acme.sh beim Erneuern selbst um.
      '--keylength',
      'ec-384',
      ...domains.flatMap((domain) => ['-d', domain]),
    ]),
    ACME_MS,
    { onOutput: live.onOutput }
  ).finally(live.stop);
  // 2 heißt bei acme.sh „das vorhandene Zertifikat ist noch gültig". Das ist
  // kein Fehlschlag, sondern der zweite Normalfall.
  if (issue.code !== 0 && issue.code !== 2) {
    // Eine bekannte Ablehnung (Limit) zuerst in einem Satz, darunter die
    // Ausgabe von acme.sh, die man beim Nachfragen braucht.
    const output = issue.stderr || issue.stdout;
    const explained = explainAcmeFailure(output);
    await steps.push({
      label: msgid('Zertifikat ausstellen'),
      ok: false,
      detail: explained ? `${explained}\n\n${tail(output)}` : tail(output),
    });
    return false;
  }
  change.issued = issue.code === 0;
  await steps.push({
    label: msgid(issue.code === 2 ? 'Zertifikat war noch gültig' : 'Zertifikat ausgestellt'),
    ok: true,
    detail:
      `${domains.join(', ')} (${plan.method === 'dns' ? `DNS-01 über ${plan.hook}` : 'HTTP-01'}, ${acmeServer})` +
      // Der Deploy-Hook schreibt unter demselben Namen: das hochgeladene ist danach weg.
      (coverage.uploaded.some((cert) => cert.file === pemFileName(mainDomain))
        ? `. Es ersetzt das hochgeladene Zertifikat ${pemFileName(mainDomain)}.`
        : ''),
  });

  return deployCertificate(ssh, mainDomain, true, steps);
}

/** Ob acme.sh das Zertifikat unter `<domain>_ecc` führt. Ohne Angabe: wie HAPM beantragt, `ec-384`. */
function isEccKey(keyLength: string | null): boolean {
  return keyLength === null || keyLength.toLowerCase().startsWith('ec');
}

/**
 * Ein ausgestelltes Zertifikat über den Deploy-Hook nach `/etc/haproxy/certs`
 * legen. acme.sh merkt sich Hook und Umgebung dabei im Erneuerungseintrag, und
 * jede spätere Erneuerung rollt von selbst aus.
 */
async function deployCertificate(
  ssh: Awaited<ReturnType<typeof getSSHConfig>>,
  mainDomain: string,
  ecc: boolean,
  steps: StepLog
): Promise<boolean> {
  const live = steps.live(msgid('Zertifikat wird ausgerollt'));
  const deploy = await sshExec(
    ssh,
    withEnv(
      {
        DEPLOY_HAPROXY_PEM_PATH: HAPROXY_CERT_DIR,
        // Ausdrücklich gesetzt und nicht dem Hook überlassen: seine Vorgabe ist
        // die Hauptdomain, und bei einer Wildcard hieße die Datei `*.kunde.example.pem`.
        // Ein Stern im Dateinamen ist in jedem Shell-Muster ein Zeichen zu viel.
        DEPLOY_HAPROXY_PEM_NAME: pemFileName(mainDomain),
        // Der Hook läuft auch bei jeder späteren automatischen Erneuerung.
        // Er prüft deshalb selbst, bevor er neu lädt — ein erneuertes
        // Zertifikat darf HAProxy nicht mit einer Konfiguration hochfahren,
        // die inzwischen jemand anders kaputtgemacht hat.
        DEPLOY_HAPROXY_RELOAD: `haproxy -c -f ${HAPROXY_CFG} && hapm-reload`,
      },
      [ACME, '--deploy', '-d', mainDomain, ...(ecc ? ['--ecc'] : []), '--deploy-hook', 'haproxy']
    ),
    ACME_MS,
    { onOutput: live.onOutput }
  ).finally(live.stop);
  if (deploy.code !== 0) {
    await steps.push({
      label: msgid('Zertifikat ausrollen'),
      ok: false,
      detail: tail(deploy.stderr || deploy.stdout),
    });
    return false;
  }

  const pem = await sshExec(ssh, buildCommand(['test', '-f', pemPath(mainDomain)]), SHORT_MS);
  if (pem.code !== 0) {
    await steps.push({
      label: msgid('Zertifikat ausrollen'),
      ok: false,
      detail: `${pemPath(mainDomain)} liegt nach dem Ausrollen nicht vor.`,
    });
    return false;
  }
  await steps.push({ label: msgid('Zertifikat ausgerollt'), ok: true, detail: pemPath(mainDomain) });
  return true;
}

/**
 * Ein Zertifikat samt Erneuerungseintrag abräumen. Best effort und immer am
 * Ende: ab hier läuft HAProxy schon mit der neuen Lage, ein Fehlschlag ist eine
 * liegengebliebene Datei und kein Ausfall.
 */
async function dropCertificate(
  ssh: Awaited<ReturnType<typeof getSSHConfig>>,
  cert: Pick<AcmeCertificate, 'mainDomain' | 'keyLength'>,
  steps: StepLog
): Promise<void> {
  const mainDomain = cert.mainDomain;
  // Wie acme.sh es führt: ein RSA-Zertifikat liegt ohne `_ecc`, und
  // `--remove --ecc` fände es nicht.
  const ecc = isEccKey(cert.keyLength);
  const remove = await sshExec(
    ssh,
    buildCommand([ACME, '--remove', '-d', mainDomain, ...(ecc ? ['--ecc'] : [])]),
    SHORT_MS
  );
  await steps.push({
    label: msgid('Zertifikat aus der Erneuerung genommen'),
    ok: remove.code === 0,
    detail: remove.code === 0 ? mainDomain : tail(remove.stderr || remove.stdout),
  });
  await sshExec(
    ssh,
    buildCommand(['rm', '-rf', '--', `${ACME_HOME}/${mainDomain}${ecc ? '_ecc' : ''}`]),
    SHORT_MS
  ).catch(() => null);
}

/**
 * Einen Dienst anlegen.
 *
 * Wirft nur, wenn schon die Vorbedingungen nicht stimmen (Rolle, Lesbarkeit,
 * Namenskonflikt). Was danach schiefgeht, steht als Schritt im Ergebnis: ein
 * Vorgang aus fünf Teilen, der beim vierten scheitert, ist keine Ausnahme,
 * sondern eine Auskunft.
 */
export async function createService(
  server: Server,
  input: CreateServiceInput,
  challenge: ChallengeChoice,
  reporter?: ProvisionReporter
): Promise<ProvisionResult> {
  return withProxyLock(server.$id, reporter, async () => {
    const steps = new StepLog(reporter);
    await steps.phase('preflight');

    const ssh = await getSSHConfig(server);
    const probe = await probeProxy(server);

    if (!probe.configReadable) {
      throw new ApiError(
        msg('{file} ist nicht lesbar. Ob die Ersteinrichtung durchgelaufen ist, steht in der Übersicht.', {
          file: HAPROXY_CFG,
        })
      );
    }
    const plan = await assertIssuable(ssh, probe, input.domains, challenge);
    assertLockSupported(server, probe, input);
    assertTlsSupported(probe, input);
    await assertCasPresent(ssh, input);
    assertCrowdsecAvailable(input.crowdsec, false);

    // Wirft bei doppelter ID oder belegter Domain — bevor irgendetwas passiert,
    // und insbesondere bevor ein Zertifikat beantragt wird. Ein Fehlversuch bei
    // Let's Encrypt zählt gegen ein Kontingent.
    const nextConfig = addService(probe.raw, input);
    assertNothingShadowed(probe.raw, nextConfig, input.id);

    /* ── Zertifikat ── */
    await steps.phase('certificate');
    const coverage = await probeCoverage(ssh);
    if (!(await issueAndDeploy(ssh, input.domains, plan, coverage, challenge.acmeServer, steps))) {
      return { steps: steps.steps };
    }

    /* ── Konfiguration ── */
    await steps.phase('checking');
    const staged = await stageAndCheck(ssh, nextConfig);
    if (!staged.ok) {
      await steps.push({
        label: msgid('Neue Konfiguration prüfen'),
        ok: false,
        detail: `${staged.detail}. Es wurde nichts eingesetzt, die bestehende Konfiguration ist unverändert.`,
      });
      return { steps: steps.steps };
    }
    await steps.push({ label: msgid('Neue Konfiguration geprüft'), ok: true });

    await steps.phase('installing');
    await installAndReload(ssh, probe.digest, steps);
    return { steps: steps.steps };
    // Erst am Ende und nicht nach dem Lesen: eine Vorabprüfung nimmt den Lock
    // nicht, und solange das Zertifikat ausgestellt wird, steht die ID noch
    // nicht in der Datei.
  }).finally(() => reservedIds.delete(input.id));
}

/**
 * Einen Dienst entfernen: Konfiguration, Zertifikat und der Erneuerungseintrag.
 *
 * Das PEM wird **vor** der Prüfung beiseitegelegt und nicht nach dem Reload
 * gelöscht. Der Grund ist der letzte Dienst auf einer Maschine: HAProxy lädt das
 * Zertifikatsverzeichnis als Ganzes, und ein leeres Verzeichnis hinter
 * `crt /etc/haproxy/certs` lässt es beim nächsten Start scheitern. Wer erst
 * reloadet und dann löscht, merkt das nicht heute, sondern beim nächsten
 * Neustart der Maschine.
 */
export async function deleteService(
  server: Server,
  id: string,
  protection: SurfaceProtection,
  reporter?: ProvisionReporter
): Promise<ProvisionResult> {
  return withProxyLock(server.$id, reporter, async () => {
    const steps = new StepLog(reporter);
    await steps.phase('preflight');

    const ssh = await getSSHConfig(server);
    const probe = await probeProxy(server);

    if (!probe.configReadable) {
      throw new ApiError(msg('{file} ist nicht lesbar.', { file: HAPROXY_CFG }));
    }

    const service = probe.services.find((s) => s.id === id);
    if (!service) throw new ApiError(msg('Der Dienst "{id}" steht nicht in {file}.', { id, file: HAPROXY_CFG }), 404);
    assertSurfaceKept(refuseSurfaceDelete(surfaceTarget(probe.services, protection), id));
    if (!service.removable) {
      throw new ApiError(serviceNotRemovable(id));
    }

    const nextConfig = removeService(probe.raw, id);
    const mainDomain = service.domains[0] ?? null;

    /* ── Gehört das Zertifikat noch jemandem? ──
     *
     * Vor dem Beiseitelegen und nicht danach: ein geteiltes Zertifikat darf gar
     * nicht erst aus dem Verzeichnis verschwinden, auch nicht für die Dauer der
     * Prüfung. HAProxy liest `crt /etc/haproxy/certs` beim Reload neu ein. */
    const certs = await probeCertificates(ssh);
    const cert = mainDomain
      ? (certs.find((c) => c.mainDomain.toLowerCase() === mainDomain.toLowerCase()) ?? null)
      : null;
    const sharedWith = cert ? certificateUsers(cert, parseHaproxyConfig(nextConfig)) : [];
    // Ein hochgeladenes Zertifikat unter demselben Namen entsteht nicht mit dem
    // Dienst und vergeht nicht mit ihm: entfernt wird es auf der Zertifikatsseite.
    const uploadedHere =
      mainDomain !== null &&
      (await probeUploaded(ssh, certs)).some((u) => u.file === pemFileName(mainDomain));

    if (uploadedHere) {
      await steps.push({
        label: msgid('Hochgeladenes Zertifikat bleibt stehen'),
        ok: true,
        detail: `${pemFileName(mainDomain!)} wird unter Reverse-Proxy, Zertifikate entfernt, nicht mit dem Ziel.`,
      });
    }

    if (cert && sharedWith.length > 0) {
      await steps.push({
        label: msgid('Zertifikat bleibt stehen'),
        ok: true,
        detail:
          `${cert.mainDomain} deckt auch ${sharedWith.map((s) => s.id).join(', ')} ab. ` +
          'Es wird weder aus der Erneuerung genommen noch gelöscht.',
      });
    }

    const keepCertificate = sharedWith.length > 0 || uploadedHere;
    const pem = mainDomain && !keepCertificate ? pemPath(mainDomain) : null;
    const parked = pem ? `${pem}.hapm-removing` : null;

    let pemParked = false;
    if (pem && parked) {
      const move = await sshExec(
        ssh,
        `test -f ${shellEscape(pem)} && mv ${shellEscape(pem)} ${shellEscape(parked)} && echo ja`,
        SHORT_MS
      );
      pemParked = move.stdout.trim() === 'ja';
    }

    const restorePem = async () => {
      if (pemParked && pem && parked) {
        await sshExec(ssh, buildCommand(['mv', parked, pem]), SHORT_MS).catch(() => null);
      }
    };

    await steps.phase('checking');
    const staged = await stageAndCheck(ssh, nextConfig);
    if (!staged.ok) {
      await restorePem();
      await steps.push({
        label: msgid('Neue Konfiguration prüfen'),
        ok: false,
        detail: `${staged.detail}. Es wurde nichts geändert.`,
      });
      return { steps: steps.steps };
    }
    await steps.push({ label: msgid('Neue Konfiguration geprüft'), ok: true });

    await steps.phase('installing');
    const installed = await installAndReload(ssh, probe.digest, steps);
    if (!installed) {
      await restorePem();
      return { steps: steps.steps };
    }

    /* ── Zertifikat aus der Erneuerung nehmen ──
     *
     * Ab hier ist der Dienst weg und HAProxy läuft. Was jetzt noch schiefgeht,
     * ist eine liegengebliebene Datei und kein Ausfall — deshalb wird es
     * gemeldet und nicht zurückgerollt. */
    await steps.phase('cleanup');
    // Nur, wenn acme.sh unter diesem Namen eines führt. Ein Ziel, das unter
    // einem Zertifikat mit anderem Namen läuft (Wildcard aus der Einrichtung),
    // hat keins: `acme.sh --remove` scheiterte, und der ganze Vorgang gälte als
    // Fehler, obwohl das Ziel entfernt ist.
    if (cert && !keepCertificate) await dropCertificate(ssh, cert, steps);

    if (parked) {
      await sshExec(ssh, buildCommand(['rm', '-f', '--', parked]), SHORT_MS).catch(() => null);
    }

    return { steps: steps.steps };
  });
}

/**
 * Einen Dienst ändern: Domains, Ziele, Namen, Healthcheck, Zusätze, Bereich.
 *
 * ── Warum nicht einfach löschen und neu anlegen ──
 *
 * Weil das eine Lücke wäre. Zwei Vorgänge heißen zwei Reloads, und zwischen
 * ihnen ist die Domain nicht erreichbar — bei einem Fehlschlag im zweiten sogar
 * dauerhaft. Hier entsteht die neue Konfiguration in EINEM Text, wird in EINEM
 * `haproxy -c` geprüft und in EINEM Reload gültig. Aus Sicht der Besucher
 * wechselt das Ziel, es fällt nicht aus.
 *
 * ── Das Zertifikat wird nur angefasst, wenn es muss ──
 *
 * Eine geänderte Backend-IP hat mit dem Zertifikat nichts zu tun. Erst wenn sich
 * die Domainliste ändert, wird neu ausgestellt — und nur wenn sich dabei die
 * HAUPTdomain ändert, wird das alte Zertifikat abgeräumt: es hieße sonst zwei
 * Erneuerungseinträge für überlappende Domains, die sich gegenseitig die
 * Challenge wegnehmen.
 */
export async function updateService(
  server: Server,
  oldId: string,
  input: CreateServiceInput,
  challenge: ChallengeChoice,
  protection: SurfaceProtection,
  reporter?: ProvisionReporter
): Promise<ProvisionResult> {
  return withProxyLock(server.$id, reporter, async () => {
    const steps = new StepLog(reporter);
    await steps.phase('preflight');

    const ssh = await getSSHConfig(server);
    const probe = await probeProxy(server);

    if (!probe.configReadable) {
      throw new ApiError(msg('{file} ist nicht lesbar.', { file: HAPROXY_CFG }));
    }

    const current = probe.services.find((s) => s.id === oldId);
    if (!current) throw new ApiError(msg('Der Dienst "{id}" steht nicht in {file}.', { id: oldId, file: HAPROXY_CFG }), 404);
    assertSurfaceKept(
      refuseSurfaceUpdate(surfaceTarget(probe.services, protection), oldId, input.domains)
    );
    if (!current.editable) {
      throw new ApiError(serviceNotEditable(oldId, current.extras));
    }

    assertLockSupported(server, probe, input);
    assertTlsSupported(probe, input);
    await assertCasPresent(ssh, input);
    assertCrowdsecAvailable(input.crowdsec, current.crowdsec);

    // Wirft bei einer Domain, die inzwischen woanders geroutet wird — bevor ein
    // Zertifikat beantragt wird. Die eigenen Domains stehen dem nicht im Weg:
    // `replaceService` entfernt den alten Eintrag zuerst.
    const nextConfig = replaceService(probe.raw, oldId, input);
    assertNothingShadowed(probe.raw, nextConfig, input.id, oldId);

    const certNeeded = certificateChanged(current.domains, input.domains);
    const oldMain = current.domains[0] ?? null;
    const newMain = input.domains[0];
    const mainChanged = oldMain !== null && oldMain.toLowerCase() !== newMain.toLowerCase();

    const plan = certNeeded ? await assertIssuable(ssh, probe, input.domains, challenge) : null;

    await steps.phase('certificate');
    // Was aus dem Ziel fällt und nirgends sonst steht: ein Zertifikat, das den
    // Namen noch trägt, wird neu beantragt (siehe `issueAndDeploy`).
    const others = parseHaproxyConfig(nextConfig).filter((service) => service.id !== input.id);
    const lower = (list: string[]) => list.map((domain) => domain.toLowerCase());
    const certChange = {
      stale: current.domains.filter(
        (domain) =>
          !lower(input.domains).includes(domain.toLowerCase()) &&
          !others.some((service) => lower(service.domains).includes(domain.toLowerCase()))
      ),
      issued: false,
    };
    if (plan) {
      const coverage = await probeCoverage(ssh);
      if (!(await issueAndDeploy(ssh, input.domains, plan, coverage, challenge.acmeServer, steps, certChange))) {
        return { steps: steps.steps };
      }
    } else {
      await steps.push({
        label: msgid('Zertifikat unverändert'),
        ok: true,
        detail: msgid('Die Domains sind dieselben geblieben, es wurde keins beantragt.'),
      });
    }

    await steps.phase('checking');
    const staged = await stageAndCheck(ssh, nextConfig);
    if (!staged.ok) {
      await steps.push({
        label: msgid('Neue Konfiguration prüfen'),
        ok: false,
        detail: `${staged.detail}. Es wurde nichts eingesetzt, die bestehende Konfiguration ist unverändert.`,
      });
      return { steps: steps.steps };
    }
    await steps.push({ label: msgid('Neue Konfiguration geprüft'), ok: true });

    await steps.phase('installing');
    if (!(await installAndReload(ssh, probe.digest, steps))) return { steps: steps.steps };

    /* ── Das alte Zertifikat, falls die Hauptdomain gewechselt hat ──
     *
     * Erst hier: die neue Konfiguration läuft bereits, das alte PEM wird von
     * niemandem mehr gebraucht. Vorher gelöscht wäre es der Fall, in dem der
     * Reload scheitert und das Rollback auf eine Datei zeigt, die es nicht mehr
     * gibt. */
    if (mainChanged && oldMain) {
      await steps.phase('cleanup');

      // Dieselbe Frage wie beim Löschen: das alte Zertifikat kann ein Wildcard
      // sein, an dem noch andere Dienste hängen.
      const acmeNow = await probeCertificates(ssh);
      const oldCert = acmeNow.find((c) => c.mainDomain.toLowerCase() === oldMain.toLowerCase());
      // Hat das Ziel gerade ein eigenes neues bekommen, hängt es am alten nicht
      // mehr: sonst hielte es das alte fest, das den entfernten Namen noch trägt.
      const sharedWith = oldCert
        ? certificateUsers(oldCert, certChange.issued ? others : parseHaproxyConfig(nextConfig))
        : [];
      const oldUploaded = (await probeUploaded(ssh, acmeNow)).some((u) => u.file === pemFileName(oldMain));

      if (oldUploaded) {
        await steps.push({
          label: msgid('Hochgeladenes Zertifikat bleibt stehen'),
          ok: true,
          detail: `${pemFileName(oldMain)} wird unter Reverse-Proxy, Zertifikate entfernt, nicht mit dem Ziel.`,
        });
      } else if (sharedWith.length > 0) {
        await steps.push({
          label: msgid('Altes Zertifikat bleibt stehen'),
          ok: true,
          detail: `${oldMain} deckt auch ${sharedWith.map((s) => s.id).join(', ')} ab.`,
        });
      } else {
        await sshExec(ssh, buildCommand(['rm', '-f', '--', pemPath(oldMain)]), SHORT_MS).catch(
          () => null
        );
        // Wie beim Löschen: nur, wenn acme.sh unter dem alten Namen eines führt.
        if (oldCert) await dropCertificate(ssh, oldCert, steps);
      }
    }

    return { steps: steps.steps };
  });
}

/* ── Vorabprüfung ──
 *
 * Was sich ohne einen einzigen Schreibvorgang beantworten lässt: gibt es die
 * Maschine, ist die Konfiguration lesbar, ist die Dienst-ID frei, gehört die
 * Domain schon jemand anderem, lässt sich der Eintrag überhaupt bearbeiten.
 *
 * Diese Fragen bleiben synchron, obwohl der Vorgang selbst abgekoppelt läuft.
 * Ein Formular, das sich schließt und eine Minute später in der Historie einen
 * Fehlschlag „Dienst-ID bereits vergeben" hinterlässt, hat die Eingabe
 * weggeworfen, statt sie zu bemängeln — und der Benutzer tippt sie neu, statt
 * das eine Feld zu ändern.
 *
 * Der Preis ist eine zweite Runde je Vorgang: der Lauf probt gleich noch
 * einmal, und zwar innerhalb des Locks. Anders geht es nicht ehrlich — zwischen
 * Prüfung und Ausführung kann sich die Datei ändern, und die Antwort auf diese
 * Frage darf nicht aus einer Momentaufnahme von vorhin kommen.
 */

/** Ein Dienst, den HAPM nicht angelegt hat: ohne erkennbares Schema kein Entfernen. */
function serviceNotRemovable(id: string): Message {
  return msg(
    '"{id}" wurde nicht über HAPM angelegt und lässt sich hier nicht entfernen. ACL, Weiche oder Backend folgen nicht dem erwarteten Schema.',
    { id }
  );
}

/** Ein Dienst, den das Formular nicht abbilden kann. */
function serviceNotEditable(id: string, extras: string[]): Message {
  return extras.length > 0
    ? msg(
        '"{id}" lässt sich nicht bearbeiten. Der Backend-Block enthält Einstellungen, die dieses Formular nicht abbildet: {extras}. Sie gingen beim Speichern verloren.',
        { id, extras: extras.join(', ') }
      )
    : msg('"{id}" lässt sich nicht bearbeiten. ACL, Weiche oder Backend folgen nicht dem erwarteten Schema.', { id });
}

async function readableProbe(server: Server): Promise<ProxyProbe> {
  const probe = await probeProxy(server);
  if (!probe.configReadable) {
    throw new ApiError(
      msg('{file} ist nicht lesbar. Ob die Ersteinrichtung durchgelaufen ist, steht in der Übersicht.', {
        file: HAPROXY_CFG,
      })
    );
  }
  return probe;
}

/**
 * Das Ziel, über das die Oberfläche von HAPM läuft, bleibt stehen
 * (`protected.ts`). 409 und nicht 400: an der Eingabe ist nichts falsch, der
 * Stand der Installation steht ihr entgegen.
 */
function assertSurfaceKept(refusal: string | Message | null): void {
  if (refusal) throw new ApiError(refusal, 409);
}

/**
 * Gibt die Eingabe zurück, wie sie geschrieben wird: kam sie ohne ID, trägt
 * sie jetzt die vergebene (`assignServiceId`). Mit ihr startet der Aufrufer
 * den Lauf.
 */
export async function precheckCreate(
  server: Server,
  input: CreateServiceInput,
  challenge: ChallengeChoice,
  /** Ohne Angabe keine Sperre der Gruppe der Oberfläche: nur die Einrichtung legt dort an. */
  protection?: SurfaceProtection
): Promise<CreateServiceInput> {
  const probe = await readableProbe(server);
  if (protection) {
    assertSurfaceKept(refuseSurfaceScopeEntry(surfaceTarget(probe.services, protection), input.scope, null, null));
  }
  await assertIssuable(await getSSHConfig(server), probe, input.domains, challenge);
  assertLockSupported(server, probe, input);
  assertTlsSupported(probe, input);
  await assertCasPresent(await getSSHConfig(server), input);
  assertCrowdsecAvailable(input.crowdsec, false);

  // Vergeben und vormerken ohne ein `await` dazwischen: sonst läse ein zweiter
  // Aufruf die Liste, bevor dieser sich eingetragen hat.
  const assigned =
    input.id === ''
      ? { ...input, id: assignServiceId(probe.raw, input, currentlyReserved()) }
      : input;
  assertNotReserved(input.id);
  // Wirft als HaproxyConfigError bei doppelter ID oder belegter Domain.
  assertNothingShadowed(probe.raw, addService(probe.raw, assigned), assigned.id);
  if (input.id === '') reserveId(assigned.id);
  return assigned;
}

/**
 * Gibt den Dienst zurück, wie er JETZT dasteht — wie `precheckDelete`.
 *
 * Der Aufrufer braucht seine bisherigen Domains: die, die nach dem Speichern
 * nicht mehr dabei sind, verlieren ihren DNS-Eintrag. Nach dem Schreiben ließe
 * sich das nicht mehr feststellen.
 */
export async function precheckUpdate(
  server: Server,
  oldId: string,
  input: CreateServiceInput,
  challenge: ChallengeChoice,
  protection: SurfaceProtection
): Promise<HaproxyService> {
  const probe = await readableProbe(server);
  const current = probe.services.find((s) => s.id === oldId);
  if (!current) throw new ApiError(msg('Der Dienst "{id}" steht nicht in {file}.', { id: oldId, file: HAPROXY_CFG }), 404);
  assertSurfaceKept(
    refuseSurfaceUpdate(surfaceTarget(probe.services, protection), oldId, input.domains)
  );
  assertSurfaceKept(
    refuseSurfaceScopeEntry(surfaceTarget(probe.services, protection), input.scope, oldId, current.scope)
  );
  if (!current.editable) {
    throw new ApiError(serviceNotEditable(oldId, current.extras));
  }
  if (certificateChanged(current.domains, input.domains)) {
    await assertIssuable(await getSSHConfig(server), probe, input.domains, challenge);
  }
  assertLockSupported(server, probe, input);
  assertTlsSupported(probe, input);
  await assertCasPresent(await getSSHConfig(server), input);
  assertCrowdsecAvailable(input.crowdsec, current.crowdsec);
  assertNothingShadowed(probe.raw, replaceService(probe.raw, oldId, input), input.id, oldId);
  return current;
}

/* ── Ein Zertifikat ohne Ziel ──
 *
 * Der Fall ist die Wildcard aus der Einrichtung: `*.example.org` wird einmal
 * ausgestellt, und jedes Ziel darunter findet es danach vor
 * (`findCertificateFor`), statt ein eigenes zu beantragen. Es ist derselbe
 * Antrag und derselbe Deploy-Hook wie beim Anlegen eines Ziels, nur ohne die
 * Konfiguration: `haproxy.cfg` nennt kein einzelnes Zertifikat, HAProxy lädt
 * das Verzeichnis, und der Deploy-Hook lädt neu.
 *
 * Abgeräumt wird es wie jedes andere: es bleibt, solange ein Ziel es braucht.
 * Braucht es keines, steht es auf der Zertifikatsseite mit leerer Spalte
 * „Benutzt von".
 */

export function validateCertificateDomains(domains: string[]): Message | null {
  if (domains.length === 0) return msg('Mindestens eine Domain wird benötigt.');
  for (const domain of domains) {
    if (!isValidDomain(domain)) return msg('"{domain}" ist keine gültige Domain.', { domain });
  }
  return null;
}

export async function precheckCertificate(
  server: Server,
  domains: string[],
  challenge: ChallengeChoice
): Promise<void> {
  const invalid = validateCertificateDomains(domains);
  if (invalid) throw new ApiError(invalid);
  const probe = await readableProbe(server);
  await assertIssuable(await getSSHConfig(server), probe, domains, challenge);
}

export async function issueCertificate(
  server: Server,
  domains: string[],
  challenge: ChallengeChoice,
  reporter?: ProvisionReporter
): Promise<ProvisionResult> {
  const invalid = validateCertificateDomains(domains);
  if (invalid) throw new ApiError(invalid);

  return withProxyLock(server.$id, reporter, async () => {
    const steps = new StepLog(reporter);
    await steps.phase('preflight');

    const ssh = await getSSHConfig(server);
    const probe = await probeProxy(server);
    const plan = await assertIssuable(ssh, probe, domains, challenge);

    await steps.phase('certificate');
    await issueAndDeploy(ssh, domains, plan, await probeCoverage(ssh), challenge.acmeServer, steps);
    return { steps: steps.steps };
  });
}

/* ── Hochgeladene Zertifikate ──
 *
 * Synchron und ohne Lauf-Zeile, wie die DNS-Zugangsdaten: es wird nichts
 * beantragt, der Vorgang ist in Sekunden durch. Der wichtigere Grund ist der
 * Schlüssel. Ein Lauf trägt seine Angaben in `haproxy_runs`, bis er startet;
 * der private Schlüssel stünde dann in der Datenbank. So geht er aus der
 * Anfrage über stdin in die Datei und nirgends sonst hin.
 *
 * Dieselben Riegel wie an `haproxy.cfg`: der Lock gegen HAPM selbst, die
 * bisherige Datei neben dem Verzeichnis als Rückweg, `haproxy -c` vor dem
 * Neuladen, und ein Neuladen, das scheitert, spielt den alten Stand zurück.
 *
 * Die Zwischendateien liegen in `/etc/haproxy` und nicht in
 * `/etc/haproxy/certs`: HAProxy lädt das Verzeichnis als Ganzes, jede Datei
 * darin wäre beim nächsten Neuladen ein Zertifikat, auch eine halbe. */

const UPLOAD_STAGING = '/etc/haproxy/hapm-upload.pem.hapm-new';
const UPLOAD_PREVIOUS = '/etc/haproxy/hapm-upload.pem.hapm-previous';
const UPLOAD_OLD = '/etc/haproxy/hapm-upload-old.pem.hapm-previous';

/** Die Dienste, die nach dem Wegnehmen dieses Zertifikats ohne eines dastünden. */
function strandedServices(
  domains: string[],
  services: HaproxyService[],
  others: AcmeCertificate[]
): { id: string; domains: string[] }[] {
  return services
    .map((service) => ({
      id: service.id,
      domains: service.domains.filter(
        (domain) =>
          domains.some((p) => certCovers(p, domain)) &&
          !others.some((cert) => cert.domains.some((p) => certCovers(p, domain)))
      ),
    }))
    .filter((entry) => entry.domains.length > 0);
}

/** Prüfen und neu laden; scheitert eins davon, kommt `restore` und ein zweites Neuladen. */
async function checkAndReload(
  ssh: Awaited<ReturnType<typeof getSSHConfig>>,
  restore: () => Promise<void>
): Promise<void> {
  const check = await sshExec(ssh, buildCommand(['haproxy', '-c', '-f', HAPROXY_CFG]), SHORT_MS);
  if (check.code !== 0) {
    await restore();
    throw new ApiError(
      msg('HAProxy nimmt die Zertifikate so nicht an. Es wurde nichts geändert: {detail}', {
        detail: tail(check.stderr || check.stdout),
      })
    );
  }
  const reload = await sshExec(ssh, buildCommand(RELOAD_ARGV), RELOAD_MS);
  if (reload.code !== 0) {
    await restore();
    await sshExec(ssh, buildCommand(RELOAD_ARGV), RELOAD_MS).catch(() => null);
    throw new ApiError(
      msg('HAProxy ließ sich nicht neu laden. Der vorherige Stand ist zurückgespielt: {detail}', {
        detail: tail(reload.stderr || reload.stdout),
      })
    );
  }
}

/**
 * Ein geprüftes Zertifikat (`inspectUpload`) nach `/etc/haproxy/certs` legen
 * und HAProxy neu laden.
 *
 * `replace` ist die Datei, die es ersetzt. Ohne sie wird eine vorhandene Datei
 * gleichen Namens nicht überschrieben: wer ersetzen will, sagt das. Was die
 * bisherige Datei abgedeckt hat und ein Ziel braucht, muss das neue auch
 * abdecken, sonst stünde dieses Ziel nach dem Neuladen ohne Zertifikat da.
 */
export async function uploadCertificate(
  server: Server,
  upload: InspectedUpload,
  replace: string | null
): Promise<void> {
  await withProxyLock(server.$id, async () => {
    const ssh = await getSSHConfig(server);
    const probe = await readableProbe(server);
    const acme = await probeCertificates(ssh);
    const uploaded = await probeUploaded(ssh, acme);

    if (acme.some((cert) => cert.createdAt !== null && pemFileName(cert.mainDomain) === upload.file)) {
      throw new ApiError(
        msg(
          'Für {domain} führt acme.sh ein Zertifikat unter demselben Dateinamen. Ein hochgeladenes an seiner Stelle überschriebe die nächste Erneuerung.',
          { domain: upload.mainDomain }
        ),
        409
      );
    }

    const previous = replace ? uploaded.find((cert) => cert.file === replace) : null;
    if (replace && !previous) {
      throw new ApiError(msg('Das Zertifikat {file} ist kein hochgeladenes. Ersetzt werden können nur hochgeladene.', { file: replace }), 404);
    }
    const sameName = uploaded.find((cert) => cert.file === upload.file);
    if (sameName && sameName.file !== replace) {
      throw new ApiError(
        msg('Unter {file} liegt schon ein hochgeladenes Zertifikat. Ersetzen Sie es über seine Zeile.', { file: upload.file }),
        409
      );
    }

    if (previous) {
      const others = [
        ...acme.filter((cert) => cert.createdAt !== null),
        ...uploadedCoverage(
          uploaded.filter((cert) => cert.file !== previous.file),
          Date.now()
        ),
        { mainDomain: upload.mainDomain, domains: upload.domains, keyLength: null, createdAt: upload.notBefore, renewAt: null },
      ];
      const stranded = strandedServices(previous.domains, probe.services, others);
      if (stranded.length > 0) {
        throw new ApiError(
          msg('Das neue Zertifikat deckt nicht ab, was das bisherige für diese Ziele abgedeckt hat: {list}.', {
            list: stranded.map((entry) => `${entry.id} (${entry.domains.join(', ')})`).join('; '),
          }),
          409
        );
      }
    }

    const target = `${HAPROXY_CERT_DIR}/${upload.file}`;
    const write = await sshExec(
      ssh,
      withStdin(['sh', '-c', 'umask 077 && cat > "$1"', 'sh', UPLOAD_STAGING], upload.pem),
      SHORT_MS
    );
    if (write.code !== 0) {
      throw new ApiError(msg('Das Zertifikat ließ sich nicht ablegen: {detail}', { detail: tail(write.stderr || write.stdout) }));
    }

    // Der bisherige Stand liegt neben dem Verzeichnis, nicht darin.
    const hadTarget =
      (await sshExec(
        ssh,
        `test -f ${shellEscape(target)} && cp -a ${shellEscape(target)} ${shellEscape(UPLOAD_PREVIOUS)} && echo ja`,
        SHORT_MS
      )).stdout.trim() === 'ja';
    const oldFile = previous && previous.file !== upload.file ? `${HAPROXY_CERT_DIR}/${previous.file}` : null;
    if (oldFile) {
      await sshExec(ssh, buildCommand(['mv', oldFile, UPLOAD_OLD]), SHORT_MS);
    }

    const restore = async () => {
      await sshExec(
        ssh,
        hadTarget
          ? `cat ${shellEscape(UPLOAD_PREVIOUS)} > ${shellEscape(target)}`
          : buildCommand(['rm', '-f', '--', target]),
        SHORT_MS
      ).catch(() => null);
      if (oldFile) await sshExec(ssh, buildCommand(['mv', UPLOAD_OLD, oldFile]), SHORT_MS).catch(() => null);
    };

    // `cat >` und nicht `cp`: eine vorhandene Datei behält ihren Inode, eine neue
    // entsteht unter `umask 077`. `chmod` danach, falls die alte offener stand.
    const install = await sshExec(
      ssh,
      `umask 077 && cat ${shellEscape(UPLOAD_STAGING)} > ${shellEscape(target)} && chmod 600 ${shellEscape(target)}`,
      SHORT_MS
    );
    if (install.code !== 0) {
      await restore();
      await sshExec(ssh, buildCommand(['rm', '-f', '--', UPLOAD_STAGING]), SHORT_MS).catch(() => null);
      throw new ApiError(msg('Das Zertifikat ließ sich nicht einsetzen: {detail}', { detail: tail(install.stderr || install.stdout) }));
    }

    await sshExec(ssh, buildCommand(['rm', '-f', '--', UPLOAD_STAGING]), SHORT_MS).catch(() => null);
    // Scheitert es, bleiben die Sicherungen liegen: sie sind dann der einzige Rückweg von Hand.
    await checkAndReload(ssh, restore);
    await sshExec(ssh, buildCommand(['rm', '-f', '--', UPLOAD_PREVIOUS, UPLOAD_OLD]), SHORT_MS).catch(() => null);
  });
}

/**
 * Ein hochgeladenes Zertifikat entfernen. Nur, wenn kein Ziel es braucht:
 * gebraucht heißt, eine Domain eines Ziels deckt danach kein anderes
 * Zertifikat mehr ab. Sonst antwortete HAProxy dort mit dem Platzhalter.
 */
export async function removeUploadedCertificate(server: Server, file: string): Promise<UploadedCertificate> {
  return withProxyLock(server.$id, async () => {
    const ssh = await getSSHConfig(server);
    const probe = await readableProbe(server);
    const acme = await probeCertificates(ssh);
    const uploaded = await probeUploaded(ssh, acme);
    const cert = uploaded.find((entry) => entry.file === file);
    if (!cert) {
      throw new ApiError(
        msg('{file} ist kein hochgeladenes Zertifikat. Zertifikate von acme.sh vergehen mit ihrem Ziel.', { file }),
        404
      );
    }

    const others = [
      ...acme.filter((entry) => entry.createdAt !== null),
      ...uploadedCoverage(
        uploaded.filter((entry) => entry.file !== file),
        Date.now()
      ),
    ];
    const stranded = strandedServices(cert.domains, probe.services, others);
    if (stranded.length > 0) {
      throw new ApiError(
        msg('Das Zertifikat wird noch gebraucht: {list}. Entfernen Sie zuerst die Ziele oder laden Sie ein anderes Zertifikat für sie hoch.', {
          list: stranded.map((entry) => `${entry.id} (${entry.domains.join(', ')})`).join('; '),
        }),
        409
      );
    }

    const path = `${HAPROXY_CERT_DIR}/${file}`;
    const move = await sshExec(ssh, buildCommand(['mv', path, UPLOAD_OLD]), SHORT_MS);
    if (move.code !== 0) {
      throw new ApiError(msg('Das Zertifikat ließ sich nicht entfernen: {detail}', { detail: tail(move.stderr || move.stdout) }));
    }
    await checkAndReload(ssh, async () => {
      await sshExec(ssh, buildCommand(['mv', UPLOAD_OLD, path]), SHORT_MS).catch(() => null);
    });
    await sshExec(ssh, buildCommand(['rm', '-f', '--', UPLOAD_OLD]), SHORT_MS).catch(() => null);
    return cert;
  });
}

/* ── Hinterlegte Zertifizierungsstellen (`backend-ca.ts`) ──
 *
 * Synchron und ohne Lauf, wie die hochgeladenen Zertifikate: es wird nichts
 * beantragt, der Vorgang dauert Sekunden. Dieselben Riegel wie dort: der Lock,
 * die bisherige Datei als Rückweg, `haproxy -c` vor dem Neuladen.
 *
 * Neu geladen wird nur, wenn `haproxy.cfg` die Datei nennt. HAProxy liest eine
 * `ca-file` beim Laden der Konfiguration: eine neue, die noch kein Ziel
 * benutzt, ändert nichts an dem, was läuft.
 */

/** Neben dem Ordner, nicht darin: was im Ordner liegt und `.pem` heißt, ist eine Zertifizierungsstelle. */
const CA_STAGING = '/etc/haproxy/hapm-ca.pem.hapm-new';
const CA_PREVIOUS = '/etc/haproxy/hapm-ca.pem.hapm-previous';

async function probeCas(ssh: Awaited<ReturnType<typeof getSSHConfig>>): Promise<BackendCa[] | null> {
  const res = await sshExec(ssh, caListingCommand(BACKEND_CA_DIR), SHORT_MS).catch(() => null);
  return res && res.code === 0 ? listedCas(parseCaListing(res.stdout)) : null;
}

/** Die hinterlegten Zertifizierungsstellen. `null` heißt: nicht lesbar, nicht „keine". */
export async function readBackendCas(server: Server): Promise<BackendCa[] | null> {
  return probeCas(await getSSHConfig(server));
}

/**
 * Eine geprüfte Zertifizierungsstelle (`inspectCaUpload`) hinterlegen oder eine
 * hinterlegte ersetzen.
 *
 * Ersetzt wird nur ausdrücklich: ohne `replace` wird eine vorhandene Datei
 * gleichen Namens nicht überschrieben. Der Name ist das, was die Ziele nennen,
 * und wer unter einem vergebenen Namen eine andere CA ablegt, ändert, wem
 * diese Ziele vertrauen.
 */
export async function uploadBackendCa(
  server: Server,
  upload: InspectedCa,
  replace: boolean
): Promise<{ reloaded: boolean; usedBy: string[] }> {
  return withProxyLock(server.$id, async () => {
    const ssh = await getSSHConfig(server);
    const probe = await readableProbe(server);
    const existing = await probeCas(ssh);
    if (existing === null) {
      throw new ApiError(msg('Der Ordner der Zertifizierungsstellen ({dir}) ist nicht lesbar.', { dir: BACKEND_CA_DIR }));
    }
    const present = existing.some((ca) => ca.name === upload.name);
    if (present && !replace) {
      throw new ApiError(
        msg('Unter dem Namen {name} ist schon eine Zertifizierungsstelle hinterlegt. Ersetzen Sie sie über ihre Zeile.', {
          name: upload.name,
        }),
        409
      );
    }
    if (!present && replace) {
      throw new ApiError(msg('Eine Zertifizierungsstelle mit dem Namen {name} ist nicht hinterlegt.', { name: upload.name }), 404);
    }

    const target = upload.file;
    const write = await sshExec(
      ssh,
      withStdin(['sh', '-c', 'mkdir -p "$2" && umask 022 && cat > "$1"', 'sh', CA_STAGING, BACKEND_CA_DIR], upload.pem),
      SHORT_MS
    );
    if (write.code !== 0) {
      throw new ApiError(
        msg('Die Zertifizierungsstelle ließ sich nicht ablegen: {detail}', { detail: tail(write.stderr || write.stdout) })
      );
    }

    if (present) {
      const keep = await sshExec(ssh, buildCommand(['cp', '-a', '--', target, CA_PREVIOUS]), SHORT_MS);
      if (keep.code !== 0) {
        await sshExec(ssh, buildCommand(['rm', '-f', '--', CA_STAGING]), SHORT_MS).catch(() => null);
        throw new ApiError(
          msg('Die bisherige Datei ließ sich nicht sichern. Es wurde nichts geändert: {detail}', {
            detail: tail(keep.stderr || keep.stdout),
          })
        );
      }
    }
    const restore = async () => {
      await sshExec(
        ssh,
        present ? `cat ${shellEscape(CA_PREVIOUS)} > ${shellEscape(target)}` : buildCommand(['rm', '-f', '--', target]),
        SHORT_MS
      ).catch(() => null);
    };

    // 644: in der Datei stehen nur Zertifikate, und HAProxy liest sie als der Benutzer, als der es startet.
    const install = await sshExec(
      ssh,
      `cat ${shellEscape(CA_STAGING)} > ${shellEscape(target)} && chmod 644 ${shellEscape(target)}`,
      SHORT_MS
    );
    await sshExec(ssh, buildCommand(['rm', '-f', '--', CA_STAGING]), SHORT_MS).catch(() => null);
    if (install.code !== 0) {
      await restore();
      throw new ApiError(
        msg('Die Zertifizierungsstelle ließ sich nicht einsetzen: {detail}', { detail: tail(install.stderr || install.stdout) })
      );
    }

    const referenced = caReferenced(upload.name, probe.raw);
    // Scheitert es, bleibt die Sicherung liegen: sie ist dann der einzige Rückweg von Hand.
    if (referenced) await checkAndReload(ssh, restore);
    await sshExec(ssh, buildCommand(['rm', '-f', '--', CA_PREVIOUS]), SHORT_MS).catch(() => null);
    return { reloaded: referenced, usedBy: caUsers(upload.name, probe.services).map((service) => service.id) };
  });
}

/**
 * Eine hinterlegte Zertifizierungsstelle entfernen. Nur, wenn `haproxy.cfg`
 * sie nirgends nennt: mit einer `ca-file`, die fehlt, lädt HAProxy die
 * Konfiguration nicht mehr, und das fiele beim nächsten Neuladen auf, nicht
 * heute. Geprüft wird im Lock und an der Datei, nicht an der Liste der Seite.
 */
export async function removeBackendCa(server: Server, name: string): Promise<BackendCa> {
  return withProxyLock(server.$id, async () => {
    const ssh = await getSSHConfig(server);
    const probe = await readableProbe(server);
    const existing = await probeCas(ssh);
    const ca = existing?.find((entry) => entry.name === name);
    if (!ca) {
      throw new ApiError(msg('Eine Zertifizierungsstelle mit dem Namen {name} ist nicht hinterlegt.', { name }), 404);
    }

    if (caReferenced(name, probe.raw)) {
      const users = caUsers(name, probe.services).map((service) => service.id);
      throw new ApiError(
        users.length > 0
          ? msg(
              'Die Zertifizierungsstelle {name} wird noch benutzt: {list}. Stellen Sie diese Ziele zuerst auf eine andere Prüfung um.',
              { name, list: users.join(', ') }
            )
          : msg('Die Zertifizierungsstelle {name} steht noch in {file}, in einer Zeile, die HAPM nicht geschrieben hat.', {
              name,
              file: HAPROXY_CFG,
            }),
        409
      );
    }

    const remove = await sshExec(ssh, buildCommand(['rm', '-f', '--', ca.file]), SHORT_MS);
    if (remove.code !== 0) {
      throw new ApiError(
        msg('Die Zertifizierungsstelle ließ sich nicht entfernen: {detail}', { detail: tail(remove.stderr || remove.stdout) })
      );
    }
    return ca;
  });
}

/** Wohin die PEM-Datei eines Zertifikats von acme.sh beim Löschen bis zum Neuladen geht: neben das Verzeichnis, nicht hinein. */
const ACME_OLD = '/etc/haproxy/hapm-acme-old.pem.hapm-previous';

/** Was `removeAcmeCertificate` getan hat, für Protokoll und Meldung. */
export interface AcmeRemoval {
  certificate: AcmeCertificate;
  /** Ob eine PEM-Datei von acme.sh im Verzeichnis lag und HAProxy dafür neu geladen hat. */
  reloaded: boolean;
}

/**
 * Ein Zertifikat von acme.sh löschen, das niemand mehr hält
 * (`certificateKeepers`): ausgestellt und unbenutzt, ausgestellt und nie
 * ausgerollt, oder ein Antrag, der nie durchkam.
 *
 * Geprüft wird hier, im Lock, und nicht in der Oberfläche: die Seite zeigt den
 * Stand vom letzten Takt, und dazwischen kann ein Ziel angelegt worden sein,
 * das genau dieses Zertifikat gefunden hat (`findCertificateFor`).
 *
 * Erst die Datei, dann acme.sh. Die Datei lässt sich zurücklegen, wenn
 * `haproxy -c` oder das Neuladen scheitert; ein Eintrag, den
 * `acme.sh --remove` abgemeldet hat, nicht. Scheitert danach acme.sh, ist die
 * Datei weg und der Eintrag noch da: die nächste Erneuerung rollte sie wieder
 * aus, also wird das gemeldet und nicht verschwiegen.
 */
export async function removeAcmeCertificate(server: Server, mainDomain: string): Promise<AcmeRemoval> {
  return withProxyLock(server.$id, async () => {
    const ssh = await getSSHConfig(server);
    const probe = await readableProbe(server);
    const acme = await probeCertificates(ssh);
    const listing = await probeListing(ssh);
    const uploaded = listing ? uploadedCertificates(listing, acme) : [];
    const deployed = listing ? listing.map((entry) => entry.file) : null;

    const wanted = mainDomain.toLowerCase();
    const cert = acme.find((entry) => entry.mainDomain.toLowerCase() === wanted);
    if (!cert) throw new ApiError(msg('acme.sh führt kein Zertifikat für {domain}.', { domain: mainDomain }), 404);
    // Der Name geht unten in `rm -rf`. Aus `acme.sh --list` kommt nur eine Domain, aber das prüft hier niemand sonst.
    if (!isValidDomain(cert.mainDomain)) throw new ApiError(msg('"{domain}" ist keine gültige Domain.', { domain: cert.mainDomain }));

    const keepers = certificateKeepers(cert, servedFiles(acme, uploaded, deployed), probe.services);
    if (keepers.length > 0) {
      throw new ApiError(
        msg('Das Zertifikat für {domain} wird noch gebraucht: {list}. Es bleibt stehen, solange ein Ziel darunter liegt.', {
          domain: cert.mainDomain,
          list: keepers.map((service) => service.id).join(', '),
        }),
        409
      );
    }

    /* Die Datei gehört acme.sh nur, wenn es ausgestellt hat. Unter dem Namen
     * eines nie ausgestellten Antrags liegt höchstens ein hochgeladenes
     * Zertifikat, und das bleibt. Ob sie da ist, sagt `test -f` und nicht
     * `deployed`: das Verzeichnis kann unlesbar gewesen sein. */
    const path = pemPath(cert.mainDomain);
    let reloaded = false;
    if (cert.createdAt !== null) {
      const move = await sshExec(
        ssh,
        `${buildCommand(['test', '-f', path])} && ${buildCommand(['mv', path, ACME_OLD])} && echo ja`,
        SHORT_MS
      );
      if (move.stdout.trim() === 'ja') {
        await checkAndReload(ssh, async () => {
          await sshExec(ssh, buildCommand(['mv', ACME_OLD, path]), SHORT_MS).catch(() => null);
        });
        await sshExec(ssh, buildCommand(['rm', '-f', '--', ACME_OLD]), SHORT_MS).catch(() => null);
        reloaded = true;
      }
    }

    const ecc = isEccKey(cert.keyLength);
    const remove = await sshExec(
      ssh,
      buildCommand([ACME, '--remove', '-d', cert.mainDomain, ...(ecc ? ['--ecc'] : [])]),
      SHORT_MS
    );
    if (remove.code !== 0) {
      throw new ApiError(
        reloaded
          ? msg('Die Datei ist entfernt, aber acme.sh hat den Eintrag für {domain} nicht gelöscht. Die nächste Erneuerung legt die Datei wieder an: {detail}', {
              domain: cert.mainDomain,
              detail: tail(remove.stderr || remove.stdout),
            })
          : msg('acme.sh hat den Eintrag für {domain} nicht gelöscht: {detail}', {
              domain: cert.mainDomain,
              detail: tail(remove.stderr || remove.stdout),
            })
      );
    }
    // `--remove` meldet nur ab und lässt das Verzeichnis mit Schlüssel stehen.
    await sshExec(
      ssh,
      buildCommand(['rm', '-rf', '--', `${ACME_HOME}/${cert.mainDomain}${ecc ? '_ecc' : ''}`]),
      SHORT_MS
    ).catch(() => null);
    return { certificate: cert, reloaded };
  });
}

/* ── TCP-Weiterleitungen ──
 *
 * Derselbe Weg wie bei einem Dienst — Lock, Prüfsumme, `haproxy -c`, Backup,
 * `cp`, Reload —, nur ohne den Zertifikatsschritt: eine TCP-Weiterleitung hat
 * keine Domain, über die sich eine Challenge führen ließe, und was durch den
 * Port geht, entschlüsselt dieser Proxy gar nicht.
 *
 * Der Schritt, der bei einem Dienst fehlt, ist dafür der Port. Er ist die
 * einzige Stelle im ganzen Modul, an der die Prüfung `haproxy -c` nicht
 * ausreicht — sie liest die Datei, sie bindet keine Sockets.
 */

/** Prüfen, einsetzen, neu laden — der Teil, der bei allen drei Stream-Vorgängen
 *  Wort für Wort derselbe ist. */
async function writeStreamConfig(
  nextConfig: string,
  probeDigest: string | null,
  ssh: Awaited<ReturnType<typeof getSSHConfig>>,
  steps: StepLog
): Promise<ProvisionResult> {
  await steps.phase('checking');
  const staged = await stageAndCheck(ssh, nextConfig);
  if (!staged.ok) {
    await steps.push({
      label: msgid('Neue Konfiguration prüfen'),
      ok: false,
      detail: `${staged.detail}. Es wurde nichts eingesetzt, die bestehende Konfiguration ist unverändert.`,
    });
    return { steps: steps.steps };
  }
  await steps.push({ label: msgid('Neue Konfiguration geprüft'), ok: true });

  await steps.phase('installing');
  await installAndReload(ssh, probeDigest, steps);
  return { steps: steps.steps };
}

export async function createStream(
  server: Server,
  input: CreateStreamInput,
  reporter?: ProvisionReporter
): Promise<ProvisionResult> {
  return withProxyLock(server.$id, reporter, async () => {
    const steps = new StepLog(reporter);
    await steps.phase('preflight');

    const ssh = await getSSHConfig(server);
    const probe = await probeProxy(server);
    if (!probe.configReadable) {
      throw new ApiError(msg('{file} ist nicht lesbar.', { file: HAPROXY_CFG }));
    }

    // Wirft bei belegtem Namen oder belegtem Port — innerhalb des Locks noch
    // einmal, denn die Antwort darf nicht aus der Momentaufnahme der
    // Vorabprüfung kommen.
    const nextConfig = addStream(probe.raw, input);
    await assertPortFree(ssh, probe.raw, input.port, server.name);
    await steps.push({
      label: `Port ${input.port} ist frei`,
      ok: true,
      detail: msgid('Weder in der Konfiguration noch auf diesem Server hält ihn jemand.'),
    });

    return writeStreamConfig(nextConfig, probe.digest, ssh, steps);
  }).finally(() => reservedIds.delete(input.id));
}

export async function updateStream(
  server: Server,
  oldId: string,
  input: CreateStreamInput,
  reporter?: ProvisionReporter
): Promise<ProvisionResult> {
  return withProxyLock(server.$id, reporter, async () => {
    const steps = new StepLog(reporter);
    await steps.phase('preflight');

    const ssh = await getSSHConfig(server);
    const probe = await probeProxy(server);
    if (!probe.configReadable) {
      throw new ApiError(msg('{file} ist nicht lesbar.', { file: HAPROXY_CFG }));
    }

    const current = probe.streams.find((s) => s.id === oldId);
    if (!current) {
      throw new ApiError(msg('Die TCP-Weiterleitung "{id}" steht nicht in {file}.', { id: oldId, file: HAPROXY_CFG }), 404);
    }
    if (!current.editable) throw new ApiError(notEditable(current));

    // EIN Text, EIN `haproxy -c`, EIN Reload. Zwei Vorgänge wären eine Lücke,
    // in der der Port nicht bedient wird — bei einer Datenbankverbindung heißt
    // das abgebrochene Sitzungen und nicht eine langsame Seite.
    const nextConfig = replaceStream(probe.raw, oldId, input);
    if (input.port !== current.port) {
      await assertPortFree(ssh, probe.raw, input.port, server.name);
    }

    return writeStreamConfig(nextConfig, probe.digest, ssh, steps);
  });
}

export async function deleteStream(
  server: Server,
  id: string,
  reporter?: ProvisionReporter
): Promise<ProvisionResult> {
  return withProxyLock(server.$id, reporter, async () => {
    const steps = new StepLog(reporter);
    await steps.phase('preflight');

    const ssh = await getSSHConfig(server);
    const probe = await probeProxy(server);
    if (!probe.configReadable) {
      throw new ApiError(msg('{file} ist nicht lesbar.', { file: HAPROXY_CFG }));
    }

    const current = probe.streams.find((s) => s.id === id);
    if (!current) {
      throw new ApiError(msg('Die TCP-Weiterleitung "{id}" steht nicht in {file}.', { id, file: HAPROXY_CFG }), 404);
    }
    if (!current.removable) throw new ApiError(notRemovable(current));

    return writeStreamConfig(removeStream(probe.raw, id), probe.digest, ssh, steps);
  });
}

function notEditable(stream: HaproxyStream): Message {
  return stream.extras.length > 0
    ? msg(
        '"{id}" lässt sich nicht bearbeiten. Der Abschnitt enthält Einstellungen, die dieses Formular nicht abbildet: {extras}. Sie gingen beim Speichern verloren.',
        { id: stream.id, extras: stream.extras.join(', ') }
      )
    : msg('"{id}" lässt sich nicht bearbeiten. Der Abschnitt folgt nicht dem erwarteten Schema.', { id: stream.id });
}

function notRemovable(stream: HaproxyStream): Message {
  return msg(
    '"{id}" steht außerhalb der Marker-Blöcke und lässt sich hier nicht entfernen. Wo der Abschnitt anfängt, wäre geraten, und geraten wird an einer Konfiguration nicht, die fremde Ports bedient.',
    { id: stream.id }
  );
}

/** Wie `precheckCreate`: ohne Kennung gekommen, trägt die Eingabe danach die
 *  vergebene (`assignStreamId`). */
export async function precheckStreamCreate(
  server: Server,
  input: CreateStreamInput,
  protection?: SurfaceProtection
): Promise<CreateStreamInput> {
  const probe = await readableProbe(server);
  if (protection) {
    assertSurfaceKept(refuseSurfaceScopeEntry(surfaceTarget(probe.services, protection), input.scope, null, null));
  }
  const assigned =
    input.id === ''
      ? { ...input, id: assignStreamId(probe.raw, input.port, currentlyReserved()) }
      : input;
  assertNotReserved(input.id);
  // Wirft als HaproxyConfigError bei belegtem Namen oder belegtem Port.
  addStream(probe.raw, assigned);
  if (input.id === '') reserveId(assigned.id);
  try {
    await assertPortFree(await getSSHConfig(server), probe.raw, input.port, server.name);
  } catch (err) {
    if (input.id === '') reservedIds.delete(assigned.id);
    throw err;
  }
  return assigned;
}

/** Gibt die Weiterleitung zurück, wie sie JETZT dasteht — der Aufrufer braucht
 *  ihren bisherigen Port für die Historie. */
export async function precheckStreamUpdate(
  server: Server,
  oldId: string,
  input: CreateStreamInput,
  protection?: SurfaceProtection
): Promise<HaproxyStream> {
  const probe = await readableProbe(server);
  const current = probe.streams.find((s) => s.id === oldId);
  if (!current) {
    throw new ApiError(msg('Die TCP-Weiterleitung "{id}" steht nicht in {file}.', { id: oldId, file: HAPROXY_CFG }), 404);
  }
  if (protection) {
    assertSurfaceKept(
      refuseSurfaceScopeEntry(surfaceTarget(probe.services, protection), input.scope, null, current.scope)
    );
  }
  if (!current.editable) throw new ApiError(notEditable(current));

  replaceStream(probe.raw, oldId, input);
  if (input.port !== current.port) {
    await assertPortFree(await getSSHConfig(server), probe.raw, input.port, server.name);
  }
  return current;
}

export async function precheckStreamDelete(
  server: Server,
  id: string
): Promise<HaproxyStream> {
  const probe = await readableProbe(server);
  const stream = probe.streams.find((s) => s.id === id);
  if (!stream) {
    throw new ApiError(msg('Die TCP-Weiterleitung "{id}" steht nicht in {file}.', { id, file: HAPROXY_CFG }), 404);
  }
  if (!stream.removable) throw new ApiError(notRemovable(stream));
  return stream;
}

/**
 * Ob dieser Port auf DIESER Maschine noch frei ist — für das Formular, während
 * jemand tippt.
 *
 * Beantwortet wird die Frage zweimal: hier für die Eingabe und noch einmal im
 * Lauf innerhalb des Locks. Nur hier wäre sie eine Momentaufnahme von vorhin,
 * nur dort käme sie zu spät, um im Feld zu stehen.
 */
export async function checkStreamPort(
  server: Server,
  port: number,
  exclude?: string,
  // `reason` geht als Text in die Antwort. Die Route gibt `t` aus `getT()` mit,
  // ohne kommt er deutsch.
  translate: (message: Message) => string = germanText
): Promise<{ free: boolean; reason: string | null }> {
  const probe = await readableProbe(server);

  const inConfig = bindConflict(probe.raw, port, exclude);
  if (inConfig) {
    return { free: false, reason: translate(msg('In der Konfiguration gebunden von "{name}".', { name: inConfig })) };
  }

  const listening = await probeListeningPorts(await getSSHConfig(server));
  if (listening === null) {
    // Unbekannt ist nicht frei. Der Vorgang läuft trotzdem weiter — was die
    // Datei hergibt, ist geprüft —, aber behauptet wird hier nichts.
    return {
      free: true,
      reason: translate(msg('Ob auf diesem Server etwas darauf lauscht, ließ sich nicht feststellen.')),
    };
  }
  if (listening.includes(port) && !parseBindPorts(probe.raw).some((b) => b.port === port)) {
    return { free: false, reason: translate(msg('Auf diesem Server lauscht bereits ein anderer Dienst darauf.')) };
  }
  return { free: true, reason: null };
}

/* ── Globale Einstellungen ──
 *
 * Derselbe Vorgang wie bei einem Dienst, nur ohne Zertifikat: prüfen,
 * einsetzen, reloaden, bei einem Fehlschlag zurück. Er läuft über dasselbe Lock
 * und denselben Prüfsummenvergleich — die Datei ist dieselbe, und zwei
 * Schreiber darauf sind zwei Schreiber, egal welcher Teil sie ändert.
 */

/**
 * Was die Einstellungsseite braucht — in EINER Runde.
 *
 * Die DNS-Hooks stehen mit drin, obwohl sie mit `haproxy.cfg` nichts zu tun
 * haben: sie kommen aus derselben Probe, die ohnehin läuft. Eine zweite Runde
 * für eine Frage, die die erste schon bezahlt hat, wäre verschenkt.
 */
export async function readGlobalSettings(
  server: Server
): Promise<{ settings: GlobalSettings; dnsHooks: string[] }> {
  const probe = await readableProbe(server);
  return { settings: parseGlobalSettings(probe.raw), dnsHooks: probe.dnsHooks };
}

export async function precheckSettings(
  server: Server,
  input: GlobalSettingsInput
): Promise<void> {
  const probe = await readableProbe(server);
  assertCrowdsecAvailable(input.crowdsec, parseCrowdsecGlobal(probe.raw) === true);
  // Wirft als HaproxyConfigError bei fehlendem Marker, unbekannten Zeilen im
  // Block oder fehlendem default_404 — bevor irgendetwas geschrieben wird.
  applyGlobalSettings(probe.raw, input);

  // Ein Land, das die Tabelle nicht kennt, ergäbe eine leere Liste und eine
  // Sperre, die nichts sperrt. Das soll vorher auffallen.
  const countries = input.protection?.blockedCountries ?? [];
  if (countries.length > 0) {
    const table = await geoipTable();
    if (!table) {
      throw new ApiError(
        msg('Für die Ländersperre fehlt die GeoIP-Tabelle. Sie lässt sich oben auf dieser Seite holen.')
      );
    }
    const known = new Set(knownCountries(table));
    const unknown = countries.filter((code) => !known.has(code));
    if (unknown.length > 0) {
      throw new ApiError(
        msg('Die GeoIP-Tabelle kennt diese Länder nicht: {codes}.', { codes: unknown.join(', ') })
      );
    }
  }
}

/**
 * Der Lauf, mit dem ein Knoten CrowdSec aus seiner eigenen `haproxy.cfg` nimmt
 * (`startRemovalRun` in `lib/crowdsec/actions.ts`): alles andere bleibt, wie es
 * in der Datei steht. Nur dieser darf auf einem Folgeknoten laufen.
 */
export function isLocalCrowdsecRemoval(settings: GlobalSettingsInput | undefined): boolean {
  return (
    settings?.fromFile === true &&
    settings.crowdsec === false &&
    settings.crowdsecRemoveAll === true &&
    settings.patch === undefined &&
    settings.protection === undefined
  );
}

export async function updateGlobalSettings(
  server: Server,
  given: GlobalSettingsInput,
  reporter?: ProvisionReporter
): Promise<ProvisionResult> {
  // CrowdSec ganz aus der Datei zu nehmen ist die eine Änderung, die auch ein
  // Folgeknoten an sich selbst vornimmt: der Bouncer gehört zum Knoten, und
  // ohne ihn wartete HAProxy bei jeder Anfrage (`isLocalCrowdsecRemoval`).
  const lock = isLocalCrowdsecRemoval(given)
    ? <T>(fn: () => Promise<T>) => withProxyLockLocal(server.$id, fn, reporter)
    : <T>(fn: () => Promise<T>) => withProxyLock(server.$id, reporter, fn);
  return lock(async () => {
    const steps = new StepLog(reporter);
    await steps.phase('preflight');

    const ssh = await getSSHConfig(server);
    const probe = await probeProxy(server);
    if (!probe.configReadable) {
      throw new ApiError(msg('{file} ist nicht lesbar.', { file: HAPROXY_CFG }));
    }
    // Ein Teil-Patch gilt gegen das, was JETZT in der Datei steht.
    let input = given;
    if (given.patch) {
      const resolved = readGlobalSettingsPatch(given.patch, parseGlobalSettings(probe.raw));
      if ('error' in resolved) throw new ApiError(resolved.error);
      const invalid = validateGlobalSettings(resolved);
      if (invalid) throw new ApiError(invalid);
      input = resolved;
    }
    assertCrowdsecAvailable(input.crowdsec, parseCrowdsecGlobal(probe.raw) === true);

    const nextConfig = applyGlobalSettings(probe.raw, input);
    if (nextConfig === probe.raw) {
      await steps.push({
        label: msgid('Keine Änderung'),
        ok: true,
        detail: msgid('Die Konfiguration steht bereits so da. Es wurde nichts geschrieben.'),
      });
      return { steps: steps.steps };
    }

    await steps.phase('checking');
    const staged = await stageAndCheck(ssh, nextConfig);
    if (!staged.ok) {
      await steps.push({
        label: msgid('Neue Konfiguration prüfen'),
        ok: false,
        detail: `${staged.detail}. Es wurde nichts eingesetzt, die bestehende Konfiguration ist unverändert.`,
      });
      return { steps: steps.steps };
    }
    await steps.push({ label: msgid('Neue Konfiguration geprüft'), ok: true });

    await steps.phase('installing');
    await installAndReload(ssh, probe.digest, steps);
    return { steps: steps.steps };
  });
}

/* ── Abgleich mit der Grundkonfiguration ──
 *
 * Synchron wie die Fehlerseiten: kein Zertifikat, nur ein `haproxy -c` und ein
 * Reload. Geschrieben wird trotzdem über denselben Weg wie jeder andere
 * Vorgang an `haproxy.cfg` (Lock, Prüfsumme, Prüfen neben der gültigen Datei,
 * Backup, Reload, Rollback). Was verglichen wird, steht in
 * `base-config-diff.ts`. */

/** Die Optionen, mit denen `renderBaseConfig` diese Datei geschrieben hätte.
 *  IPv6 steht in der Datei, die Fehlerseiten legt `bootstrap.ts` für jeden
 *  Status an, den HAPM kennt. */
export function baseConfigOptions(raw: string): BaseConfigOptions {
  return { ipv6: detectIpv6(raw), errorStatuses: errorPageStatuses() };
}

export async function readBaseConfigDiff(server: Server): Promise<BaseConfigDiff> {
  const probe = await readableProbe(server);
  return diffBaseConfig(probe.raw, baseConfigOptions(probe.raw));
}

/**
 * Die ausgewählten Abweichungen übernehmen. Zurück kommen die Schritte und der
 * Abgleich, wie er DANACH aussieht.
 */
export async function updateBaseConfig(
  server: Server,
  ids: string[]
): Promise<{ steps: ProvisionStep[]; diff: BaseConfigDiff }> {
  return withProxyLock(server.$id, async () => {
    const steps = new StepLog();
    const ssh = await getSSHConfig(server);
    const probe = await readableProbe(server);
    const options = baseConfigOptions(probe.raw);

    let nextConfig: string;
    try {
      nextConfig = applyBaseConfigDrifts(probe.raw, options, ids);
    } catch (err) {
      if (err instanceof HaproxyConfigError) throw new ApiError(err, 409);
      throw err;
    }

    const after = async () => {
      const now = await probeProxy(server).catch(() => null);
      return now?.configReadable ? diffBaseConfig(now.raw, baseConfigOptions(now.raw)) : diffBaseConfig(probe.raw, options);
    };

    if (nextConfig === probe.raw) {
      await steps.push({
        label: msgid('Keine Änderung'),
        ok: true,
        detail: msgid('Die Konfiguration steht bereits so da. Es wurde nichts geschrieben.'),
      });
      return { steps: steps.steps, diff: diffBaseConfig(probe.raw, options) };
    }

    const staged = await stageAndCheck(ssh, nextConfig);
    if (!staged.ok) {
      await steps.push({
        label: msgid('Neue Konfiguration prüfen'),
        ok: false,
        detail: `${staged.detail}. Es wurde nichts eingesetzt, die bestehende Konfiguration ist unverändert.`,
      });
      return { steps: steps.steps, diff: diffBaseConfig(probe.raw, options) };
    }
    await steps.push({ label: msgid('Neue Konfiguration geprüft'), ok: true });

    await installAndReload(ssh, probe.digest, steps);
    return { steps: steps.steps, diff: await after() };
  });
}

/* ── Gruppen ──
 *
 * Eine Gruppe ist ein Marker-Paar, also zwei Kommentarzeilen je Teil. Trotzdem
 * läuft sie über denselben Weg wie jeder andere Schreibvorgang: Lock,
 * Prüfsumme, `haproxy -c`, Backup, `cp`, Reload. Ein zweiter, kürzerer
 * Schreibweg „weil es ja nur Kommentare sind" wäre der erste ohne Rollback —
 * und die Datei, in die er schreibt, ist dieselbe.
 */

/**
 * Was mit einer Gruppe geschieht. Das Entfernen trägt die Adresse von HAPM mit:
 * die Gruppe mit dem Ziel der Oberfläche bleibt stehen (`protected.ts`).
 */
export type ScopeChange =
  | { action: 'add' }
  | { action: 'remove'; protection: SurfaceProtection };

/** Die neue Konfiguration. Wirft, wenn es sie nicht geben darf. */
function scopeConfig(probe: ProxyProbe, name: string, change: ScopeChange): string {
  if (change.action === 'add') return addScope(probe.raw, name);
  // Vor `removeScope`: dessen Meldung „es stehen noch Einträge darin, erst dort
  // aufräumen" schickte einen sonst dazu, das Ziel der Oberfläche zu entfernen.
  assertSurfaceKept(
    refuseSurfaceScopeRemoval(surfaceTarget(probe.services, change.protection), name)
  );
  return removeScope(probe.raw, name, streamsInScope(probe, name));
}

export async function precheckScope(server: Server, name: string, action: 'add'): Promise<void>;
export async function precheckScope(
  server: Server,
  name: string,
  action: 'remove',
  protection: SurfaceProtection
): Promise<void>;
export async function precheckScope(
  server: Server,
  name: string,
  action: 'add' | 'remove',
  protection?: SurfaceProtection
): Promise<void> {
  const probe = await readableProbe(server);
  if (action === 'add') {
    scopeConfig(probe, name, { action });
    return;
  }
  if (!protection) throw new Error(msgid('Das Entfernen einer Gruppe braucht die Adresse von HAPM.'));
  scopeConfig(probe, name, { action, protection });
}

/**
 * Die Kennungen der TCP-Weiterleitungen einer Gruppe.
 *
 * Sie gehen als Parameter in `removeScope`, weil `config.ts` sie nicht selbst
 * lesen kann — `streams.ts` liest seinerseits aus `config.ts`, und ein
 * Import-Kreis wäre das Gegenteil dessen, was die Trennung erreicht. Ohne das
 * ließe sich eine Gruppe entfernen, in der noch ein gebundener Port steht: die
 * Marker verschwänden, der `listen`-Abschnitt bliebe, und niemand fände ihn
 * wieder.
 */
function streamsInScope(probe: ProxyProbe, name: string): string[] {
  return probe.streams
    .filter((stream) => stream.scope?.toUpperCase() === name.toUpperCase())
    .map((stream) => stream.id);
}

export async function updateScopes(
  server: Server,
  name: string,
  change: ScopeChange,
  reporter?: ProvisionReporter
): Promise<ProvisionResult> {
  return withProxyLock(server.$id, reporter, async () => {
    const steps = new StepLog(reporter);
    await steps.phase('preflight');

    const ssh = await getSSHConfig(server);
    const probe = await probeProxy(server);
    if (!probe.configReadable) {
      throw new ApiError(msg('{file} ist nicht lesbar.', { file: HAPROXY_CFG }));
    }

    const nextConfig = scopeConfig(probe, name, change);

    await steps.phase('checking');
    const staged = await stageAndCheck(ssh, nextConfig);
    if (!staged.ok) {
      await steps.push({
        label: msgid('Neue Konfiguration prüfen'),
        ok: false,
        detail: `${staged.detail}. Es wurde nichts eingesetzt, die bestehende Konfiguration ist unverändert.`,
      });
      return { steps: steps.steps };
    }
    await steps.push({ label: msgid('Neue Konfiguration geprüft'), ok: true });

    await steps.phase('installing');
    await installAndReload(ssh, probe.digest, steps);
    return { steps: steps.steps };
  });
}

/** Gibt den Dienst zurück, wie er JETZT dasteht: Domains und Ziele gehen
 *  denormalisiert in die Historie, nach dem Löschen gibt es sie nirgends mehr. */
export async function precheckDelete(
  server: Server,
  id: string,
  protection: SurfaceProtection
): Promise<HaproxyService> {
  const probe = await readableProbe(server);
  const service = probe.services.find((s) => s.id === id);
  if (!service) throw new ApiError(msg('Der Dienst "{id}" steht nicht in {file}.', { id, file: HAPROXY_CFG }), 404);
  assertSurfaceKept(refuseSurfaceDelete(surfaceTarget(probe.services, protection), id));
  if (!service.removable) {
    throw new ApiError(serviceNotRemovable(id));
  }
  return service;
}

/* ── Fehlerseiten ──
 *
 * Die Dateien hinter den `errorfile`-Zeilen ins Aussehen von HAPM bringen.
 * Was dabei gilt und warum, steht in `error-pages.ts`; hier steht der Vorgang.
 *
 * Synchron wie die DNS-Zugangsdaten und nicht als abgekoppelter Lauf: kein
 * Zertifikat, keine neue Konfiguration, eine Handvoll kleiner Dateien. Einen
 * Reload gibt es trotzdem, denn HAProxy liest die Dateien nur beim Laden ein.
 */

const errorPageDigest = (content: string): string =>
  createHash('sha256').update(content, 'utf8').digest('hex');

/** Die Einträge und die Prüfsumme jeder lesbaren Datei. */
async function probeErrorFiles(
  ssh: Awaited<ReturnType<typeof getSSHConfig>>,
  config: string
): Promise<{ entries: ErrorPageEntry[]; digests: Map<string, string> }> {
  const refs = parseErrorFiles(config);
  // Gelesen wird nur, was dieses Werkzeug auch anfassen würde. Ein Pfad
  // außerhalb von /etc/haproxy geht in kein Kommando, auch in kein lesendes.
  const paths = [...new Set(refs.map((ref) => ref.path))].filter(isManageableErrorFile);
  if (paths.length === 0) {
    return { entries: planErrorPages(refs, new Map(), new Map(), errorPageDigest), digests: new Map() };
  }

  const res = await sshExec(
    ssh,
    batchCommands([errorPageFirstLinesCommand(paths), errorPageDigestCommand(paths)]),
    SHORT_MS
  );
  const [lines, sums] = splitSections(res.stdout, 2);
  const digests = parseDigests(sums);
  return { entries: planErrorPages(refs, parseFirstLines(lines), digests, errorPageDigest), digests };
}

async function probeErrorPages(
  ssh: Awaited<ReturnType<typeof getSSHConfig>>,
  config: string
): Promise<ErrorPageEntry[]> {
  return (await probeErrorFiles(ssh, config)).entries;
}

/** Welche Fehlerdateien die Maschine hat und in welchem Zustand sie sind. */
export async function readErrorPages(server: Server): Promise<ErrorPageEntry[]> {
  const probe = await readableProbe(server);
  return probeErrorPages(await getSSHConfig(server), probe.raw);
}

export interface ErrorPagesUpdate {
  steps: ProvisionStep[];
  entries: ErrorPageEntry[];
  /** Die Pfade, die neu geschrieben wurden und jetzt so stehen. */
  written: string[];
  /** Bei `onlyOwn`: Dateien, die abweichen, aber nicht von HAPM stammen. Sie blieben, wie sie sind. */
  skipped: string[];
}

/**
 * Die Fehlerdateien neu schreiben.
 *
 * Geschrieben wird nur, was `writableErrorPages` nennt: Dateien unter
 * `/etc/haproxy/`, deren eigener Status lesbar ist und für den es eine Seite
 * gibt. Jede wird vorher gesichert. Lehnt `haproxy -c` danach ab oder scheitert
 * der Reload, kommen alle zurück: eine Maschine mit einer kaputten Fehlerdatei
 * startet nicht mehr, und das fiele erst beim nächsten Neustart auf.
 *
 * Zurück kommt neben den Schritten, was die Maschine DANACH über ihre Dateien
 * sagt, nicht was gerade geschickt wurde. Dieselbe Regel wie bei den
 * DNS-Zugangsdaten.
 *
 * `onlyOwn` ist das Nachziehen ohne Rückfrage (nach einem Update, einer
 * geänderten Darstellung): geschrieben wird dann nur, was HAPM selbst dort
 * hinterlassen hat (`isOwnErrorFile`). Eine Seite von Hand bleibt stehen und
 * kommt in `skipped` zurück.
 */
export async function updateErrorPages(
  server: Server,
  options: { onlyOwn?: boolean } = {}
): Promise<ErrorPagesUpdate> {
  return withProxyLock(server.$id, async () => {
    const steps: ProvisionStep[] = [];
    const ssh = await getSSHConfig(server);
    const probe = await readableProbe(server);
    const { entries: before, digests } = await probeErrorFiles(ssh, probe.raw);
    let targets = writableErrorPages(before);
    let skipped: string[] = [];

    if (options.onlyOwn && targets.length > 0) {
      const follow = followableErrorPages(before, digests, await writtenPageDigests());
      skipped = follow.skipped.map((entry) => entry.path);
      targets = follow.targets;
    }

    if (targets.length === 0) {
      steps.push({
        label: msgid('Nichts zu schreiben'),
        ok: true,
        detail: msgid('Keine Fehlerdatei weicht von der Vorlage ab.'),
      });
      return { steps, entries: before, written: [], skipped };
    }
    const contents = new Map(targets.map((target) => [target.path, renderErrorFile(target.status!)]));

    const written: string[] = [];
    const restore = async () => {
      for (const path of written) {
        await sshExec(ssh, errorPageRestoreCommand(path), SHORT_MS).catch(() => null);
      }
    };

    for (const target of targets) {
      const write = await sshExec(ssh, errorPageWriteCommand(target.path, contents.get(target.path)!), SHORT_MS);
      if (write.code !== 0) {
        // Auch die gerade angefangene Datei: `tee` kann sie halb geschrieben haben.
        written.push(target.path);
        await restore();
        steps.push({
          label: `${target.path} schreiben`,
          ok: false,
          detail: `${tail(write.stderr)}. Alle Fehlerdateien sind wieder auf dem Stand von vorher.`,
        });
        return { steps, entries: await probeErrorPages(ssh, probe.raw), written: [], skipped };
      }
      written.push(target.path);
    }
    steps.push({
      label: `${written.length} Fehlerdatei(en) geschrieben`,
      ok: true,
      detail: targets.map((t) => `${t.path} (${t.status})`).join('\n'),
    });

    const check = await sshExec(ssh, buildCommand(['haproxy', '-c', '-f', HAPROXY_CFG]), SHORT_MS);
    if (check.code !== 0) {
      await restore();
      steps.push({
        label: msgid('Konfiguration prüfen'),
        ok: false,
        detail: `${tail(check.stderr || check.stdout)}. Alle Fehlerdateien sind wieder auf dem Stand von vorher.`,
      });
      return { steps, entries: await probeErrorPages(ssh, probe.raw), written: [], skipped };
    }
    steps.push({ label: msgid('Konfiguration geprüft'), ok: true });

    const reload = await sshExec(ssh, buildCommand(RELOAD_ARGV), RELOAD_MS);
    if (reload.code !== 0) {
      await restore();
      await sshExec(ssh, buildCommand(RELOAD_ARGV), RELOAD_MS).catch(() => null);
      steps.push({
        label: msgid('HAProxy neu laden'),
        ok: false,
        detail: `${tail(reload.stderr || reload.stdout)}. Alle Fehlerdateien sind wieder auf dem Stand von vorher.`,
      });
      return { steps, entries: await probeErrorPages(ssh, probe.raw), written: [], skipped };
    }
    steps.push({ label: msgid('HAProxy neu geladen'), ok: true });
    await rememberWrittenPages(written.map((path) => ({ path, content: contents.get(path)! })));

    return { steps, entries: await probeErrorPages(ssh, probe.raw), written, skipped };
  });
}
