/**
 * CrowdSec gegen echtes HAProxy, CrowdSec und den SPOA-Bouncer prüfen.
 *
 *   pnpm crowdsec:verify
 *
 * Braucht Docker und Netz (CrowdSec holt beim ersten Start seine Regeln). Ein
 * Skript und kein Test in `pnpm test`, aus demselben Grund wie
 * `verify-proxy-pages.ts`: ein Test, der sich ohne Docker still überspringt,
 * ist ein grüner Haken ohne Deckung.
 *
 * Die Konfiguration entsteht wie im Betrieb: Grundkonfiguration, eine Gruppe,
 * Ziele über `addService`, der globale Schalter über `applyGlobalSettings`,
 * das Backend des Bouncers über `syncCrowdsecBackend`, die Dateien für
 * CrowdSec und den Bouncer aus `lib/crowdsec/files.ts`. Geprüft wird, was nur
 * die echten Programme zeigen:
 *
 *  - `haproxy -c` nimmt die Zeilen in mehreren Fassungen an,
 *  - die WAF lehnt eine Anfrage auf `/.env` mit 403 ab, nur bei Zielen mit
 *    CrowdSec, global bei allen, und der Alarm nennt die Domain,
 *  - normaler Verkehr geht über HTTP/1.1, HTTP/2 und HTTP/3 durch, ohne Alarm
 *    und ohne Sperre, und die WAF lehnt über jedes der drei Angriffe ab; das
 *    Ganze ohne und mit den OWASP-Regeln,
 *  - eine Sperre von Hand trifft die Adresse, eine Freigabe hebt sie auf,
 *  - ein Szenario aus dem Log von HAProxy trägt das Backend (`target_backend`),
 *  - ohne Bouncer gehen Anfragen durch.
 *
 * Die Protokolle einzeln, weil HAProxy je Protokoll anderes an den Bouncer
 * gibt: CrowdSec 1.8.3 lehnte jede Anfrage über HTTP/2 und 3 ab, weil `url`
 * dort die volle Form hat, und eine Prüfung nur über HTTP/1.1 sah das nicht.
 * Die Anfragen schickt curl aus Debian (das einzige gängige Abbild mit HTTP/3),
 * und jede prüft, dass wirklich das verlangte Protokoll ausgehandelt wurde.
 *
 * Geprüft werden die Fassungen, die HAPM mitbringt (`lib/updates/bundle.json`).
 * Eine neue Fassung vor dem Eintragen prüfen:
 *   HAPM_VERIFY_CROWDSEC_IMAGE=crowdsecurity/crowdsec:v1.8.4 pnpm crowdsec:verify
 *   HAPM_VERIFY_BOUNCER_IMAGE=crowdsecurity/spoa-bouncer:<tag> pnpm crowdsec:verify
 *   HAPM_VERIFY_HAPROXY_IMAGE=haproxy:<fassung> pnpm crowdsec:verify
 *
 * Wer `CROWDSEC_LINES`, die SPOE-Datei oder die Dateien für CrowdSec ändert,
 * lässt dieses Skript laufen, ebenso vor dem Freigeben einer neuen Fassung von
 * CrowdSec oder dem Bouncer.
 */

import { execFileSync, spawnSync } from 'node:child_process';
import { mkdtempSync, mkdirSync, writeFileSync, rmSync, appendFileSync } from 'node:fs';
import { request } from 'node:https';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { renderBaseConfig } from '../lib/haproxy/base-config';
import { bundledImage, bundledVersion } from '../lib/updates/bundle';
import {
  addScope,
  addService,
  applyGlobalSettings,
  crowdsecSpoeConfig,
  parseGlobalSettings,
  syncCrowdsecBackend,
  type CreateServiceInput,
} from '../lib/haproxy/config';
import {
  renderAcquis,
  renderBackendParser,
  renderBouncerConfig,
  renderCrsMethods,
  BASE_COLLECTIONS,
  CRS_COLLECTION,
  type CrsMode,
} from '../lib/crowdsec/files';
import { parseAlerts, parseDecisions } from '../lib/crowdsec/data';
import { renderGlobalWhitelist } from '../lib/crowdsec/apps';

const NETWORK = 'hapm-verify-crowdsec';
const PREFIX = 'hapm-verify-cs';
const PORT = 18443;
const KEY = 'verify0123456789abcdef0123456789abcdef';
const VERSIONS = ['2.4', '2.8', '3.0', bundledVersion('haproxy')];
const CROWDSEC_IMAGE = process.env.HAPM_VERIFY_CROWDSEC_IMAGE || bundledImage('crowdsec');
const BOUNCER_IMAGE = process.env.HAPM_VERIFY_BOUNCER_IMAGE || bundledImage('crowdsec-bouncer');
const HAPROXY_IMAGE = process.env.HAPM_VERIFY_HAPROXY_IMAGE || bundledImage('haproxy');
const CLIENT_IMAGE = 'debian:trixie-slim';

const docker = (args: string[]) => execFileSync('docker', args, { encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] });
const quiet = (args: string[]) => spawnSync('docker', args, { encoding: 'utf8' });
const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

let failures = 0;
function check(label: string, ok: boolean, detail = ''): void {
  if (!ok) failures++;
  console.log(`${ok ? '  ok  ' : '  FEHLER'} ${label}${detail ? `: ${detail}` : ''}`);
}

function service(id: string, domain: string, crowdsec: boolean): CreateServiceInput {
  return {
    scope: 'WEB',
    id,
    domains: [domain],
    servers: [{ name: 'ziel', target: `${PREFIX}-ziel:8000`, weight: null }],
    redirect: null,
    routes: [],
    balance: null,
    sticky: false,
    lockedDomains: [],
    passwordLock: null,
    responseHeaders: [],
    requestHeaders: [],
    tunnel: false,
    crowdsec,
    app: null,
    healthcheck: false,
    backendTls: 'off',
  };
}

function config(global: boolean): string {
  let text = addScope(renderBaseConfig({ ipv6: false, errorStatuses: [403, 404] }), 'WEB');
  text = addService(text, service('shop', 'shop.example.org', true));
  text = addService(text, service('blog', 'blog.example.org', false));
  const current = parseGlobalSettings(text);
  text = applyGlobalSettings(text, { httpsLines: current.httpsLines ?? [], adminIps: [], crowdsec: global });
  return syncCrowdsecBackend(text, `${PREFIX}-bouncer:7423`);
}

/** Unter Docker Desktop meldet inotify Änderungen an eingebundenen Dateien nicht. */
function acquis(crs: CrsMode): string {
  return renderAcquis(crs).replace('labels:\n  type: haproxy', 'poll_without_inotify: true\nlabels:\n  type: haproxy');
}

function stage(): string {
  const dir = mkdtempSync(join(tmpdir(), 'hapm-crowdsec-'));
  for (const sub of ['etc/certs', 'etc/errors', 'etc/hapm-crowdsec', 'cs/acquis', 'cs/crs', 'cs/parser', 'cs/secrets', 'cs/bouncer', 'log']) {
    mkdirSync(join(dir, sub), { recursive: true });
  }
  // Ein Zertifikat für beide Namen, selbst signiert: strict-sni will eines.
  docker([
    'run', '--rm', '-v', `${join(dir, 'etc/certs')}:/out`, '--entrypoint', 'sh', 'alpine/openssl', '-c',
    'openssl req -x509 -newkey rsa:2048 -nodes -days 2 -subj /CN=shop.example.org ' +
      '-addext subjectAltName=DNS:shop.example.org,DNS:blog.example.org -keyout /tmp/k -out /tmp/c && cat /tmp/c /tmp/k > /out/test.pem',
  ]);
  for (const status of [403, 404]) {
    writeFileSync(
      join(dir, `etc/errors/${status}.http`),
      `HTTP/1.0 ${status} Fehler\r\nContent-Type: text/plain\r\nCache-Control: no-cache\r\nConnection: close\r\n\r\nstatus ${status}\n`
    );
  }
  writeFileSync(join(dir, 'etc/hapm-crowdsec/spoe.cfg'), crowdsecSpoeConfig());
  writeFileSync(join(dir, 'etc/hapm-crowdsec/allow.lst'), '');
  writeFileSync(join(dir, 'etc/haproxy.cfg'), config(false));
  writeFileSync(join(dir, 'cs/acquis/hapm.yaml'), acquis('off'));
  writeFileSync(join(dir, 'cs/crs/hapm-config.conf'), renderCrsMethods());
  writeFileSync(join(dir, 'cs/parser/hapm-backend.yaml'), renderBackendParser());
  writeFileSync(join(dir, 'cs/parser/hapm-allowlist.yaml'), renderGlobalWhitelist());
  writeFileSync(join(dir, 'cs/secrets/bouncer_key_hapm'), KEY);
  writeFileSync(
    join(dir, 'cs/bouncer/crowdsec-spoa-bouncer.yaml'),
    renderBouncerConfig(KEY).replace(/http:\/\/crowdsec:/g, `http://${PREFIX}-crowdsec:`)
  );
  writeFileSync(join(dir, 'log/haproxy.log'), '');
  return dir;
}

function get(path: string, host: string, body?: string): Promise<{ status: number; text: string; ms: number }> {
  const started = Date.now();
  return new Promise((resolve) => {
    const req = request(
      {
        host: '127.0.0.1',
        port: PORT,
        path,
        method: body === undefined ? 'GET' : 'POST',
        servername: host,
        rejectUnauthorized: false,
        headers: { host, 'user-agent': 'hapm-verify', ...(body === undefined ? {} : { 'content-type': 'text/plain' }) },
        timeout: 15_000,
      },
      (res) => {
        let text = '';
        res.on('data', (chunk) => (text += chunk));
        res.on('end', () => resolve({ status: res.statusCode ?? 0, text, ms: Date.now() - started }));
      }
    );
    req.on('error', (err) => resolve({ status: 0, text: err.message, ms: Date.now() - started }));
    req.on('timeout', () => req.destroy(new Error('timeout')));
    if (body !== undefined) req.write(body);
    req.end();
  });
}

function cscli(args: string[]): string {
  return docker(['exec', `${PREFIX}-crowdsec`, 'cscli', ...args]);
}

type Proto = '1.1' | '2' | '3';
const PROTOS: readonly Proto[] = ['1.1', '2', '3'];
const PROTO_FLAG: Record<Proto, string> = { '1.1': '--http1.1', '2': '--http2', '3': '--http3-only' };
/** Wie ein Browser: ohne Accept und mit einem Werkzeug als User-Agent zählen die OWASP-Regeln schon Punkte. */
const BROWSER_HEADERS = [
  'user-agent: Mozilla/5.0 (X11; Linux x86_64; rv:140.0) Gecko/20100101 Firefox/140.0',
  'accept: text/html,application/xhtml+xml,application/json;q=0.9,*/*;q=0.8',
  'accept-language: de-DE,de;q=0.9,en;q=0.8',
];

interface CurlOptions {
  method?: string;
  body?: string;
  type?: string;
  headers?: string[];
  /** Nur HTTP/1.1: die Zeile der Anfrage, etwa die volle Form `https://host/pfad`. */
  target?: string;
}

/** Eine Anfrage aus dem Client-Container, über das verlangte Protokoll und ohne Ausweichen auf ein anderes. */
function curl(proto: Proto, host: string, path: string, options: CurlOptions = {}): { status: number; version: string } {
  const args = [
    'exec', `${PREFIX}-client`, 'curl', '-sk', '-o', '/dev/null', '-w', '%{http_code} %{http_version}', '--max-time', '10',
    PROTO_FLAG[proto], '--connect-to', `${host}:443:${PREFIX}-haproxy:443`,
  ];
  for (const header of [...BROWSER_HEADERS, ...(options.headers ?? [])]) args.push('-H', header);
  if (options.method) args.push('-X', options.method);
  if (options.body !== undefined) args.push('-H', `content-type: ${options.type ?? 'application/json'}`, '--data-binary', options.body);
  if (options.target) args.push('--request-target', options.target);
  args.push(`https://${host}${path}`);
  const [status, version] = quiet(args).stdout.trim().split(' ');
  return { status: Number(status) || 0, version: version ?? '' };
}

/** Was im Betrieb täglich vorkommt und nie abgelehnt werden darf. */
const NORMAL: readonly { label: string; path: string; options?: CurlOptions; only?: Proto }[] = [
  { label: 'GET /', path: '/' },
  { label: 'Query mit Umlauten und Leerzeichen', path: '/suche?q=%C3%A4rger&seite=2&filter=a%20b' },
  { label: 'Pfad mit Umlaut', path: '/dateien/%C3%9Cbersicht.pdf' },
  { label: 'Cookies', path: '/konto', options: { headers: ['cookie: sitzung=abc123; thema=hell'] } },
  { label: 'POST mit JSON', path: '/api/eintrag', options: { method: 'POST', body: '{"name":"Test","werte":[1,2,3]}' } },
  {
    label: 'POST mit Formular',
    path: '/anmelden',
    options: { method: 'POST', body: 'benutzer=anna&passwort=Sommer2026', type: 'application/x-www-form-urlencoded' },
  },
  { label: 'PUT', path: '/api/eintrag/7', options: { method: 'PUT', body: '{"name":"Neu"}' } },
  { label: 'PATCH', path: '/api/eintrag/7', options: { method: 'PATCH', body: '{"name":"Neu"}' } },
  { label: 'DELETE', path: '/api/eintrag/7', options: { method: 'DELETE' } },
  { label: 'OPTIONS', path: '/api/eintrag', options: { method: 'OPTIONS', headers: ['origin: https://app.example.org'] } },
  { label: 'volle Adresse in der Anfragezeile', path: '/', options: { target: 'https://shop.example.org/voll?x=1' }, only: '1.1' },
  {
    label: 'WebSocket',
    path: '/socket',
    options: {
      headers: ['connection: Upgrade', 'upgrade: websocket', 'sec-websocket-version: 13', 'sec-websocket-key: dGhlIHNhbXBsZSBub25jZQ=='],
    },
    only: '1.1',
  },
];

const ENV_PATH = '/.env';
const XSS_PATH = '/suche?q=%3Cscript%3Ealert(document.cookie)%3C%2Fscript%3E';

/** Die Fehlerseiten von HAPM antworten mit `HTTP/1.0`, curl meldet dann „1“. */
function sameProto(proto: Proto, version: string): boolean {
  return version === proto || (proto === '1.1' && version === '1');
}

function clientIp(): string {
  return docker(['inspect', '-f', '{{range .NetworkSettings.Networks}}{{.IPAddress}}{{end}}', `${PREFIX}-client`]).trim();
}

function latestAlertId(): number {
  return Math.max(0, ...parseAlerts(JSON.parse(cscli(['alerts', 'list', '-o', 'json', '--limit', '0']))).map((a) => a.id));
}

/**
 * Normaler Verkehr und Angriffe über alle drei Protokolle, an einem Ziel mit
 * CrowdSec. Normaler Verkehr muss durchgehen und darf weder einen Alarm noch
 * eine Sperre hinterlassen; ein Angriff muss über jedes Protokoll an der WAF
 * scheitern, sonst prüft sie dort nicht.
 */
async function protocolChecks(crs: CrsMode): Promise<void> {
  const ip = clientIp();
  // CrowdSec meldet Alarme mit kurzer Verzögerung: was vorher kam, soll vorher landen.
  await sleep(3000);
  const before = latestAlertId();
  for (const proto of PROTOS) {
    const failed: string[] = [];
    let count = 0;
    for (const request of NORMAL) {
      if (request.only && request.only !== proto) continue;
      count++;
      const res = curl(proto, 'shop.example.org', request.path, request.options);
      if (res.status !== 200 || res.version !== proto) failed.push(`${request.label}: ${res.status} über HTTP/${res.version || '?'}`);
    }
    check(`HTTP/${proto}: normaler Verkehr geht durch (${count} Anfragen)`, failed.length === 0, failed.join(' | '));
  }
  await sleep(3000);
  const alerts = parseAlerts(JSON.parse(cscli(['alerts', 'list', '-o', 'json', '--limit', '0']))).filter(
    (a) => a.id > before && a.source === ip && !a.paths.every((path) => path.endsWith(ENV_PATH) || path.endsWith(XSS_PATH))
  );
  check(
    'Normaler Verkehr hinterlässt keinen Alarm',
    alerts.length === 0,
    alerts.map((a) => `${a.scenario} ${a.method ?? ''} ${a.paths.join(',')}`).join(' | ')
  );
  const bans = parseDecisions(JSON.parse(cscli(['decisions', 'list', '-o', 'json']) || '[]'), Date.now()).filter((d) => d.value === ip);
  check('Normaler Verkehr führt zu keiner Sperre', bans.length === 0, bans.map((d) => d.reason).join(' | '));

  for (const proto of PROTOS) {
    const env = curl(proto, 'shop.example.org', ENV_PATH);
    check(`HTTP/${proto}: GET /.env lehnt die WAF ab`, env.status === 403 && sameProto(proto, env.version), `${env.status} über HTTP/${env.version}`);
    if (crs === 'block') {
      const xss = curl(proto, 'shop.example.org', XSS_PATH);
      check(`HTTP/${proto}: Skript in der Query lehnt OWASP ab`, xss.status === 403 && sameProto(proto, xss.version), `${xss.status} über HTTP/${xss.version}`);
    }
  }
}

async function waitFor(label: string, test: () => boolean | Promise<boolean>, ms = 120_000): Promise<boolean> {
  const until = Date.now() + ms;
  while (Date.now() < until) {
    try {
      if (await test()) return true;
    } catch {
      // Noch nicht bereit.
    }
    await sleep(2000);
  }
  check(label, false, 'Zeit abgelaufen');
  return false;
}

function cleanup(): void {
  for (const name of ['haproxy', 'bouncer', 'crowdsec', 'ziel', 'client']) quiet(['rm', '-f', '-v', `${PREFIX}-${name}`]);
  quiet(['network', 'rm', NETWORK]);
}

/** Wann der Bouncer zuletzt gestartet ist, wenn er läuft und nicht in der Pause vor einem Neustart hängt. */
function bouncerStartedAt(): string | null {
  const state = quiet(['inspect', '-f', '{{.State.Running}} {{.State.Restarting}} {{.State.StartedAt}}', `${PREFIX}-bouncer`]);
  const [running, restarting, startedAt] = state.stdout.trim().split(' ');
  return running === 'true' && restarting === 'false' ? (startedAt ?? null) : null;
}

/**
 * Den Bouncer neu starten, sobald die lokale API steht, und warten, bis er
 * läuft und läuft. Ohne API beendet er sich, und Docker startet ihn mit
 * wachsender Pause neu; „Serving TCP“ schreibt er bei jedem Versuch, auch kurz
 * vor dem Abbruch. HAProxy fände ihn in der Pause nicht (sein Name ist dann im
 * Netz unbekannt) und startete nicht.
 */
async function bouncerReady(): Promise<boolean> {
  quiet(['restart', `${PREFIX}-bouncer`]);
  return waitFor('Bouncer bereit', async () => {
    const before = bouncerStartedAt();
    await sleep(5000);
    return before !== null && bouncerStartedAt() === before;
  });
}

function startHaproxy(dir: string, global: boolean): void {
  writeFileSync(join(dir, 'etc/haproxy.cfg'), config(global));
  quiet(['rm', '-f', `${PREFIX}-haproxy`]);
  docker([
    'run', '-d', '--name', `${PREFIX}-haproxy`, '--network', NETWORK, '-p', `127.0.0.1:${PORT}:443`, '--user', 'root',
    // tmpfs statt eines Ordners vom Rechner: unter Colima (macOS) lässt sich im
    // eingebundenen Ordner der Besitzer des Stats-Sockets nicht setzen.
    '-v', `${join(dir, 'etc')}:/etc/haproxy:ro`, '--tmpfs', '/run/haproxy',
    HAPROXY_IMAGE, 'haproxy', '-f', '/etc/haproxy/haproxy.cfg',
  ]);
}

async function main(): Promise<void> {
  docker(['version', '--format', '{{.Server.Version}}']);
  cleanup();
  console.log('Abbilder holen');
  for (const image of [CROWDSEC_IMAGE, BOUNCER_IMAGE, HAPROXY_IMAGE, CLIENT_IMAGE]) {
    const pulled = quiet(['pull', '-q', image]);
    check(image, pulled.status === 0, pulled.status === 0 ? '' : pulled.stderr.trim());
  }
  const dir = stage();
  console.log(`Arbeitsordner ${dir}`);

  try {
    console.log('haproxy -c');
    for (const version of VERSIONS) {
      for (const global of [false, true]) {
        // HTTP/3 gibt es in den offiziellen Abbildern erst mit der mitgelieferten
        // Fassung. Die Zeilen gehören zur Grundkonfiguration und nicht zu CrowdSec.
        const text = config(global);
        writeFileSync(
          join(dir, 'etc/haproxy.cfg'),
          version === bundledVersion('haproxy')
            ? text
            : text.split('\n').filter((line) => !/quic|alt-svc/.test(line)).join('\n')
        );
        const checked = quiet([
          'run', '--rm', '--add-host', `${PREFIX}-bouncer:127.0.0.1`, '--add-host', `${PREFIX}-ziel:127.0.0.1`,
          '-v', `${join(dir, 'etc')}:/etc/haproxy:ro`, `haproxy:${version}`, 'haproxy', '-c', '-f', '/etc/haproxy/haproxy.cfg',
        ]);
        const warnings = `${checked.stdout}${checked.stderr}`.split('\n').filter((line) => /WARNING|ALERT/.test(line) && !/quic|QUIC/.test(line));
        check(`${version}, global ${global ? 'an' : 'aus'}`, checked.status === 0 && warnings.length === 0, warnings.join(' | ') || (checked.status === 0 ? '' : checked.stderr.trim()));
      }
    }

    console.log('Stack starten');
    docker(['network', 'create', NETWORK]);
    docker([
      'run', '-d', '--name', `${PREFIX}-ziel`, '--network', NETWORK, HAPROXY_IMAGE, 'sh', '-c',
      'printf "global\\ndefaults\\n mode http\\n timeout client 5s\\n timeout server 5s\\n timeout connect 5s\\nfrontend f\\n bind :8000\\n http-request return status 200 content-type text/plain string ziel\\n" > /tmp/z.cfg && haproxy -f /tmp/z.cfg',
    ]);
    docker([
      'run', '-d', '--name', `${PREFIX}-crowdsec`, '--network', NETWORK,
      '-e', `COLLECTIONS=${BASE_COLLECTIONS.join(' ')}`,
      '-v', '/var/lib/crowdsec/data', '-v', '/etc/crowdsec',
      '-v', `${join(dir, 'cs/acquis/hapm.yaml')}:/etc/crowdsec/acquis.d/hapm.yaml:ro`,
      '-v', `${join(dir, 'cs/parser/hapm-backend.yaml')}:/etc/crowdsec/parsers/s02-enrich/hapm-backend.yaml:ro`,
      '-v', `${join(dir, 'cs/parser/hapm-allowlist.yaml')}:/etc/crowdsec/parsers/s02-enrich/hapm-allowlist.yaml:ro`,
      '-v', `${join(dir, 'cs/crs')}:/var/lib/crowdsec/data/crs-plugins/hapm:ro`,
      '-v', `${join(dir, 'cs/secrets')}:/run/secrets:ro`,
      '-v', `${join(dir, 'log')}:/var/log/haproxy:ro`,
      CROWDSEC_IMAGE,
    ]);
    docker([
      'run', '-d', '--name', `${PREFIX}-bouncer`, '--network', NETWORK, '--restart', 'unless-stopped',
      '-v', `${join(dir, 'cs/bouncer')}:/etc/crowdsec/bouncers:ro`, BOUNCER_IMAGE,
    ]);
    // Während CrowdSec seine Regeln holt: curl mit HTTP/3 im Client.
    docker(['run', '-d', '--name', `${PREFIX}-client`, '--network', NETWORK, CLIENT_IMAGE, 'sleep', 'infinity']);
    const installed = quiet(['exec', `${PREFIX}-client`, 'sh', '-c', 'apt-get update -qq && apt-get install -y -qq --no-install-recommends curl ca-certificates']);
    const features = quiet(['exec', `${PREFIX}-client`, 'curl', '-V']).stdout;
    check('curl mit HTTP/2 und HTTP/3', installed.status === 0 && /\bHTTP2\b/.test(features) && /\bHTTP3\b/.test(features), features.split('\n')[0] ?? installed.stderr.trim());
    if (!(await waitFor('CrowdSec bereit', () => quiet(['exec', `${PREFIX}-crowdsec`, 'cscli', 'lapi', 'status']).status === 0, 240_000))) return;
    if (!(await bouncerReady())) return;
    check('Bouncer angemeldet', cscli(['bouncers', 'list', '-o', 'json']).includes('"hapm"'));
    console.log(`  CrowdSec ${cscli(['version']).match(/version:\s*(\S+)/)?.[1] ?? '?'} (${CROWDSEC_IMAGE}), Bouncer ${BOUNCER_IMAGE} ${docker(['image', 'inspect', '-f', '{{.Created}}', BOUNCER_IMAGE]).trim()}`);

    console.log('Je Ziel (global aus)');
    startHaproxy(dir, false);
    if (!(await waitFor('HAProxy antwortet', async () => (await get('/', 'shop.example.org')).status === 200))) {
      // Ohne das steht in der CI nur „Zeit abgelaufen“.
      const state = quiet(['inspect', '-f', '{{.State.Status}} exit={{.State.ExitCode}}', `${PREFIX}-haproxy`]);
      const logs = quiet(['logs', '--tail', '30', `${PREFIX}-haproxy`]);
      console.log(`  HAProxy: ${state.stdout.trim()}\n${`${logs.stdout}${logs.stderr}`.trim()}`);
      return;
    }
    const plain = await get('/', 'shop.example.org');
    check('shop: GET / geht durch', plain.status === 200 && plain.text.includes('ziel'), `${plain.status}`);
    const waf = await get('/.env', 'shop.example.org');
    check('shop: GET /.env lehnt die WAF ab', waf.status === 403, `${waf.status} ${waf.text.trim()}`);
    const blogWaf = await get('/.env', 'blog.example.org');
    check('blog (ohne CrowdSec): GET /.env geht durch', blogWaf.status === 200, `${blogWaf.status}`);
    const big = await get('/upload', 'shop.example.org', 'x'.repeat(20_000));
    check('shop: großer Rumpf geht ohne Rumpf an die WAF', big.status === 200, `${big.status}`);
    const smallBad = await get('/.env', 'shop.example.org', 'a=1');
    check('shop: kleiner Rumpf geht mit an die WAF', smallBad.status === 403, `${smallBad.status}`);

    await sleep(2000);
    const alerts = parseAlerts(JSON.parse(cscli(['alerts', 'list', '-o', 'json'])));
    const wafAlert = alerts.find((alert) => alert.kind === 'waf');
    check('WAF-Alarm nennt die Domain', wafAlert?.targetHost === 'shop.example.org', JSON.stringify(wafAlert?.targetHost));
    const client = wafAlert?.source ?? '';
    check('WAF-Alarm nennt die Adresse', /^\d+\.\d+\.\d+\.\d+$/.test(client), client);

    console.log('Global an');
    startHaproxy(dir, true);
    await waitFor('HAProxy antwortet', async () => (await get('/', 'blog.example.org')).status === 200);
    const blogGlobal = await get('/.env', 'blog.example.org');
    check('blog: GET /.env lehnt die WAF ab', blogGlobal.status === 403, `${blogGlobal.status}`);
    const shopGlobal = await get('/', 'shop.example.org');
    check('shop: GET / geht durch (nicht doppelt gefragt)', shopGlobal.status === 200, `${shopGlobal.status}`);

    console.log('Protokolle (OWASP aus)');
    await protocolChecks('off');

    console.log('Sperren und Freigaben');
    cscli(['decisions', 'add', '--ip', client, '--duration', '5m', '--reason', 'verify']);
    const decisions = parseDecisions(JSON.parse(cscli(['decisions', 'list', '-o', 'json'])), Date.now());
    check('Sperre steht in der Liste', decisions.some((d) => d.value === client && d.until !== null));
    await waitFor('Sperre greift', async () => (await get('/', 'blog.example.org')).status === 403, 30_000);
    cscli(['allowlists', 'create', 'hapm', '-d', 'verify']);
    cscli(['allowlists', 'add', 'hapm', client, '-d', 'verify']);
    await waitFor('Freigabe hebt die Sperre auf', async () => (await get('/', 'blog.example.org')).status === 200, 30_000);
    const unlisted = await get('/.env', 'blog.example.org');
    check('Freigabe nur in CrowdSec: die WAF prüft weiter', unlisted.status === 403, `${unlisted.status}`);
    // Was HAPM nach einer Freigabe tut: die Datei für HAProxy schreiben und neu laden.
    writeFileSync(join(dir, 'etc/hapm-crowdsec/allow.lst'), `${client}\n`);
    startHaproxy(dir, true);
    await waitFor('HAProxy antwortet', async () => (await get('/', 'blog.example.org')).status === 200);
    const allowedWaf = await get('/.env', 'blog.example.org');
    check('Freigegebene Adresse: die WAF prüft nicht', allowedWaf.status === 200, `${allowedWaf.status}`);
    cscli(['allowlists', 'remove', 'hapm', client]);

    console.log('Log von HAProxy');
    const now = new Date();
    const stamp = now.toISOString().slice(0, 19) + 'Z';
    const months = ['Jan', 'Feb', 'Mar', 'Apr', 'May', 'Jun', 'Jul', 'Aug', 'Sep', 'Oct', 'Nov', 'Dec'];
    const pad = (n: number) => String(n).padStart(2, '0');
    const date = `${pad(now.getUTCDate())}/${months[now.getUTCMonth()]}/${now.getUTCFullYear()}:${pad(now.getUTCHours())}:${pad(now.getUTCMinutes())}:${pad(now.getUTCSeconds())}.000`;
    const lines = Array.from(
      { length: 15 },
      (_, i) => `${stamp} haproxy: 198.51.100.77:5${i} [${date}] public_https~ shop/ziel 0/0/1/2/3 404 120 - - ---- 1/1/0/0/0 0/0 "GET /probe${i}.php HTTP/1.1"`
    );
    appendFileSync(join(dir, 'log/haproxy.log'), `${lines.join('\n')}\n`);
    await waitFor('Szenario aus dem Log', () => cscli(['alerts', 'list', '-o', 'json']).includes('198.51.100.77'), 60_000);
    const logAlert = parseAlerts(JSON.parse(cscli(['alerts', 'list', '-o', 'json']))).find((a) => a.source === '198.51.100.77');
    check('Szenario trägt das Backend', logAlert?.targetBackend === 'shop', JSON.stringify(logAlert?.targetBackend));
    check('Szenario sperrt die Adresse', (logAlert?.decisions ?? 0) > 0);

    // Die feste Ausnahme für das Prefetch von Next.js (`GLOBAL_RULES`): dieselben
    // 60 Abrufe ohne `_rsc` sind ein Crawler, mit nicht.
    const crawl = (ip: string, query: string) =>
      Array.from(
        { length: 60 },
        (_, i) =>
          `${stamp} haproxy: ${ip}:6${i} [${date}] public_https~ shop/ziel 0/0/1/2/3 200 900 - - ---- 1/1/0/0/0 0/0 "GET https://shop.example.org/incidents/NP-${i}${query} HTTP/2.0"`
      );
    appendFileSync(join(dir, 'log/haproxy.log'), `${[...crawl('198.51.100.78', '?_rsc=flvwxfIHMLampCS-'), ...crawl('198.51.100.79', '')].join('\n')}\n`);
    await waitFor('Crawler ohne _rsc erkannt', () => cscli(['alerts', 'list', '-o', 'json']).includes('198.51.100.79'), 60_000);
    await sleep(5000);
    check('Prefetch von Next.js (?_rsc=) führt zu keinem Alarm', !cscli(['alerts', 'list', '-o', 'json']).includes('198.51.100.78'));

    // Wie der Schalter in der Oberfläche: erst die Sammlung, dann die Quellen,
    // sonst hängt CrowdSec an einer AppSec-Konfiguration, die es nicht gibt.
    console.log('Protokolle (OWASP an)');
    cscli(['collections', 'install', CRS_COLLECTION]);
    writeFileSync(join(dir, 'cs/acquis/hapm.yaml'), acquis('block'));
    docker(['restart', `${PREFIX}-crowdsec`]);
    if (!(await waitFor('CrowdSec mit OWASP bereit', () => quiet(['exec', `${PREFIX}-crowdsec`, 'cscli', 'lapi', 'status']).status === 0, 240_000))) return;
    // Während des Neustarts war die lokale API weg, und der Bouncer hat sich beendet.
    if (!(await bouncerReady())) return;
    const crsReady = await waitFor(
      'OWASP-Regeln greifen',
      () => curl('1.1', 'shop.example.org', XSS_PATH).status === 403,
      120_000
    );
    if (crsReady) await protocolChecks('block');

    console.log('Ohne Bouncer');
    docker(['rm', '-f', `${PREFIX}-bouncer`]);
    await sleep(6000);
    const down = await get('/', 'shop.example.org');
    check('Anfragen gehen durch, wenn der Bouncer fehlt', down.status === 200 && down.ms < 3000, `${down.status} in ${down.ms} ms`);
  } finally {
    cleanup();
    rmSync(dir, { recursive: true, force: true });
    // Im finally: ein Abschnitt, der nach einer abgelaufenen Wartezeit mit
    // `return` aufhört, endete sonst mit 0, und die CI hielte ihn für bestanden.
    console.log(failures === 0 ? '\nAlles in Ordnung.' : `\n${failures} Prüfung(en) fehlgeschlagen.`);
    process.exitCode = failures === 0 ? 0 : 1;
  }
}

void main().catch((err) => {
  console.error(err);
  cleanup();
  process.exitCode = 1;
});

