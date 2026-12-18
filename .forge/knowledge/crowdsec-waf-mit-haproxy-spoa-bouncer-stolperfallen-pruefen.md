---
title: "CrowdSec (WAF) mit HAProxy: SPOA-Bouncer, Stolperfallen, Prüfen mit Docker"
summary: "Was bei CrowdSec (SPOA-Bouncer, AppSec/OWASP, HTTP/2 und 3, Updates, Whitelists, Anwendungen je Ziel, feste Ausnahmen, Compose-Profil) erst gegen echte Container auffiel, Prüfen mit Wegwerf-Containern, falsche Sperren untersuchen. Vor Änderungen an lib/crowdsec lesen."
tags: ["crowdsec","stolperfalle","haproxy","docker","tests"]
updated: "2026-12-18T16:13:36.046Z"
---

# CrowdSec (WAF) mit HAProxy: Stolperfallen

Aufbau und Entscheidungen stehen in `docs/crowdsec.md`. Hier nur, was erst gegen echte Container auffiel (CrowdSec 1.8.2/1.8.3, `crowdsecurity/spoa-bouncer` 0.3.1, HAProxy lts).

## Neue Fassungen von CrowdSec brechen still (Dezember 2026)

1.8.3 lehnte `X-Crowdsec-Appsec-Uri` in voller Form ab (`protocol error malformed_uri (unexpected scheme "https")`), HAPM schickte `url=url`: jede Anfrage über HTTP/2 und 3 bekam 403, die vielen 403 ließen `http-probing` echte Benutzer sperren. Lösung: `url=pathq` (`SPOE_URL` in `lib/haproxy/config.ts`). Seitdem kommen CrowdSec und Bouncer als mitgelieferte Fassung (`lib/updates/bundle.json`); eine neue erst nach grünem `pnpm crowdsec:verify` eintragen.

**Erkennen:** `get_crowdsec_stats` zeigt fast nur „protocol error: …“, Pfade beginnen mit `https://`; `get_haproxy_log` filter 2xx, query `HTTP/2.0` liefert 0 Treffer; `PR--` mit `<NOSRV>` in den 403-Zeilen.
**Achtung beim Auswerten:** Statistik und Alarmliste der MCP-Werkzeuge nehmen nur die neuesten 5000 bzw. 200 Alarme (`truncated: true`). Das HAProxy-Log durchsucht nur die letzten 20 000 Zeilen; große Ausgaben (über Datei) per `node -e` auszählen.

## Falsche Sperre eines echten Benutzers untersuchen

1. `list_crowdsec_alerts` (ohne Filter, alle Alarme der Adresse): Szenario, Zahl, Pfade (ohne Schema und Host), `targetBackend`.
2. **Reihenfolge prüfen: Folgesperre.** Nach einer Sperre antwortet HAProxy der Adresse mit 403 (`public_https/<NOSRV>`, `PR--`). Diese Zeilen zählt `http-probing` als „Seiten, die es nicht gibt“ und sperrt Sekunden später noch einmal, mit `targetBackend` = Frontend (`public_https`). Der Grund, den der Benutzer sieht, ist dann der zweite, nicht der Auslöser. Den ersten Alarm der Adresse suchen. Im Parser: `evt.Parsed.server_name == '<NOSRV>'`, `evt.Parsed.termination_state` `PR--`, `evt.Parsed.backend_name` = Frontendname (geprüft mit 1.8.3). Eine Whitelist dafür gibt es (Stand Dez. 2026) bewusst nicht: sie nähme auch Treffer auf gesperrte Pfade und Adressen aus den Szenarien.
3. `get_haproxy_log` mit query IP und filter 4xx: Status und Termination (`CD--` = Client hat abgebrochen).
4. `get_service`: steht `app` am Ziel? Ohne `app` gilt keine Ausnahme je Anwendung.
5. Deckt die Regel in `APP_RULES` bzw. `GLOBAL_RULES` Methode, Status und Pfad ab? Prüfen mit `cscli explain` (siehe unten).

Fälle Dezember 2026: Immich-App, 80 Vorschaubilder mit 400 in drei Sekunden (`app` fehlte, 400 fehlte in der Regel). NetPulse (Next.js): Prefetch `?_rsc=` aus einer Liste, 49 Abrufe in 4 s → `http-crawl-non_statics`, danach Folgesperre über `http-probing`; gelöst als feste Ausnahme für alle Ziele (`GLOBAL_RULES`, `hapm-allowlist.yaml`), nicht als Anwendung. HAPM selbst macht ebenfalls viele `_rsc`-Abrufe.

## Prüfen

`pnpm crowdsec:verify` (`scripts/verify-crowdsec.ts`), etwa 5 Minuten, aus Git Bash, Docker Desktop muss laufen (unter Windows ggf. erst `Docker Desktop.exe` starten, ~1 min). Andere Fassung: `HAPM_VERIFY_CROWDSEC_IMAGE=…`, `HAPM_VERIFY_BOUNCER_IMAGE=…`. Prüft auch die festen Ausnahmen (60 Prefetch-Zeilen ins Log, Gegenprobe ohne `_rsc` muss Crawler-Alarm geben). `waitFor` meldet nur Fehlschläge.
- curl mit HTTP/3 gibt es nur in `debian:trixie-slim`; `curlimages/curl` und Alpine haben kein HTTP3. curl aus Git Bash kann nicht einmal h2.
- Jede Anfrage prüft `%{http_version}`: sonst weicht curl still aus. Die 403-Seiten von HAPM antworten mit `HTTP/1.0`.
- Alarme landen mit Verzögerung: vor „keine neuen Alarme“ ein paar Sekunden warten.
- Gegenprobe: den Fehler kurz wieder einbauen, Skript muss rot werden, dann `git checkout -- <datei>`.

**Whitelist gegen echte Logzeile prüfen (geht in ~2 min):**
```
pnpm exec tsx -e "import {APP_RULES,renderAppWhitelist} from './lib/crowdsec/apps'; process.stdout.write(renderAppWhitelist(APP_RULES.find(a=>a.id==='<id>')!, ['<backend>']))" > "$W/hapm-app-<id>.yaml"
# feste Ausnahmen: renderGlobalWhitelist() nach hapm-allowlist.yaml
docker run -d --name hapm-csprobe-x -e CROWDSEC_BYPASS_DB_VOLUME_CHECK=true -e COLLECTIONS=crowdsecurity/haproxy crowdsecurity/crowdsec:v1.8.3
# warten bis `cscli parsers list -o raw | grep haproxy-logs`, dann:
MSYS_NO_PATHCONV=1 docker cp "$(cygpath -w $W/<datei>.yaml)" hapm-csprobe-x:/etc/crowdsec/parsers/s02-enrich/ ; docker restart hapm-csprobe-x
MSYS_NO_PATHCONV=1 docker exec hapm-csprobe-x cscli explain --type haproxy --log 'Dec 18 14:00:35 host haproxy[8]: <Zeile aus get_haproxy_log .text>'
```
Erwartet „ignored by whitelist (HAPM: …)“; `-v` zeigt alle `evt.Parsed.*`. **Öffentliche IP in der Zeile verwenden:** private Adressen nimmt schon `crowdsecurity/whitelists` aus. `MSYS_NO_PATHCONV=1` auch bei `docker exec … ls /etc/…`, sonst macht Git Bash einen Windows-Pfad daraus.

**Zwei Versionen der WAF nebeneinander (ohne HAProxy):** `docker run … -p 17431:7422 -e CROWDSEC_BYPASS_DB_VOLUME_CHECK=true -e BOUNCER_KEY_probe=<schlüssel> -e COLLECTIONS="crowdsecurity/appsec-virtual-patching crowdsecurity/appsec-generic-rules" crowdsecurity/crowdsec:<tag>`.
- Sammlungen über `COLLECTIONS`, nicht per `cscli` nachträglich: nennt `acquis.d` eine appsec-config, die es noch nicht gibt, hängt CrowdSec in einer Neustart-Schleife.
- Warten, bis `cscli appsec-configs list -o raw | grep appsec-default` trifft, dann `acquis.d/appsec.yaml` (`source: appsec`, `listen_addr: 0.0.0.0:7422`, `appsec_configs: [crowdsecurity/appsec-default]`, `labels: {type: appsec}`) hineinkopieren, `docker restart`.
- Anfragen per curl an `127.0.0.1:<port>` mit `X-Crowdsec-Appsec-Ip/-Uri/-Host/-Verb/-Api-Key`; Antwort `{"action":"ban","http_status":403}` bei Treffer, Grund in `docker logs`.
- WAF-Probe für OWASP-Ausnahmen: `POST /wp-admin/post.php` mit `action=editpost&content=<script>alert(document.cookie)</script>`.
- Sample-Fetches von HAProxy über HTTP/2: `haproxy:lts` mit `bind :8080 proto h2` und `http-request return … lf-string "%[url] %[pathq]"`, Anfrage aus `curlimages/curl --http2-prior-knowledge` im selben Netz.

**CRS-Regel im Dev-Stack:** zweiten AppSec-Listener in `hapm-dev-crowdsec` (`acquis.d/zz-test-crs.yaml`, Port 7424), aus `hapm-dev` per curl, Schlüssel aus `/run/secrets/bouncer_key_hapm`, Treffer mit `cscli alerts list` und `cscli alerts inspect <id> -d`.

## OWASP CRS

- Regel 920430 greift bei HTTP/3: `version=req.ver,regsub(^3,2)` in `spoe.cfg`.
- Regel 911100 erlaubt ab Werk nur GET HEAD POST OPTIONS: `crs-plugins/hapm/hapm-config.conf` (`renderCrsMethods`).
- Ohne Browser-Kopfzeilen zählt CRS schon Punkte: Proben mit Browser-Kopfzeilen schicken.
- CRS-Regeln lassen sich per Hook nicht abschalten, Einstellungen gehen über Plugin-Dateien.

## Anwendungen je Ziel und feste Ausnahmen (`lib/crowdsec/apps.ts`)

- Der HAProxy-Parser schneidet bei HTTP/2 und 3 Schema und Host ab, `evt.Meta.http_path` ist immer `/pfad?query`. Die WAF bekommt, was der Bouncer schickt (`url=pathq`).
- OWASP-Ausnahmen je Host über `hapm-apps-config.conf` (`SecAction` aus, `SecRule REQUEST_HEADERS:Host` an).
- Eigene Whitelists je Backend: `evt.Parsed.backend_name in [...]` in `s02-enrich`.
- `http_path` enthält die Query: `$` braucht `(\?.*)?`. Backslashes zweimal escapen (expr, dann YAML).
- **Eine Whitelist im Parser nimmt die Zeile aus jedem Szenario** (auch SQLi, XSS, sensitive files), nicht nur aus dem, das gestört hat. Viele Seiten beantworten angehängte Parameter mit 200. Für feste Ausnahmen aller Ziele daher: nur 200/304, nur einfache Zeichen in Pfad und Parametern, kein Pfadteil mit Punkt.
- `http-probing` zählt 400, 403 und 404. Ausnahmen möglichst nur für beantwortete Abrufe (200/304), damit ein Scanner, der das Muster anhängt, mit 404 erkannt bleibt.
- Neue Anwendung: Eintrag in `APP_RULES`, Englisch in `lib/i18n/en/crowdsec.ts` (Label und Hinweis; `tests/i18n/dictionary.test.ts` meldet auch verwaiste Einträge), Logo 64 px nach `public/apps/<id>.png` (Quelle `homarr-labs/dashboard-icons`, `png/<name>.png`, mit sharp verkleinern), Fälle in `tests/crowdsec/apps.test.ts`, Liste in `docs/crowdsec.md`. Erst nach dem Deploy lässt sich `app` am Ziel setzen.
- Jeder Abgleich startet CrowdSec neu: `queueAppSync` reiht nur bei Änderungen ein.

## Weitere Stolperfallen

- Nachrichtennamen fest: `crowdsec-http-body`, `crowdsec-http-no-body`. Das Abbild des Bouncers hat AppSec auskommentiert: HAPM schreibt eine eigene Konfiguration.
- Freigaben schützen nur vor Sperren, nicht vor der WAF: HAPM spiegelt sie nach `allow.lst`.
- SIGHUP lädt Sammlungen unzuverlässig: `reloadCrowdsec` startet neu. Die Log-Quelle muss beim Start existieren.
- Docker Desktop: inotify meldet Änderungen an Windows-Dateien nicht (`poll_without_inotify: true`).
- Der Bouncer beendet sich, wenn die lokale API beim Start nicht antwortet; `restart: unless-stopped`.
- `filter spoe` gilt je Proxy. Kein Kommando hinter `withStdin`.
- Zugriffszeilen der lokalen API enden bei 1.8 mit `"UA" "` (`lib/crowdsec/log-lines.ts`).
- Seit Dez. 2026 experimentell und nur auf Wunsch: `profiles: [crowdsec]`, eingeschaltet über `COMPOSE_PROFILES=crowdsec` in `.env`, HAPM liest es als `HAPM_COMPOSE_PROFILES` (`crowdsecInStack`). **Fehlt die Variable ganz, gilt die alte Regel** (dabei, außer `HAPM_CROWDSEC_OFF`): das trifft eine alte `docker-compose.yml`, aber auch `pnpm dev` und Tests ohne Compose. Tests setzen `HAPM_COMPOSE_PROFILES` deshalb ausdrücklich. Alte Container entfernen: `docker compose rm -sf crowdsec crowdsec-bouncer`. Abschalten in der Oberfläche ist die Datei `hapm-disabled`; `hapm-experimental` merkt, dass eine alte Installation einmal abgeschaltet hat (`retireLegacyCrowdsec`).
- Ein Zeichen (`badge-status`) im Seitentitel erbt dessen Zeichenabstand als feste Länge und wirkt gequetscht: `.page-title .badge-status` in `ui/css/tool-vocabulary.css` setzt ihn zurück.
- WAF-Alarme tragen die Domain (`target_fqdn`), Log-Szenarien das Backend (`target_backend`).

## Dev-Stack und lokal ansehen

- Wird `hapm` neu gebaut: `up -d --force-recreate haproxy crowdsec-bouncer`. Der Dev-CrowdSec hat einen eigenen Datenordner. Der Dev-Stack bringt CrowdSec nur mit `COMPOSE_PROFILES=crowdsec` in der Umgebung mit (nicht mit `--profile`).
- Anfragen durch HAProxy: `docker exec hapm-dev curl -sk --resolve hapm.invalid:443:127.0.0.1 https://hapm.invalid/.env`.
- Echte Daten in der Seite: `HAPM_CROWDSEC_CONTAINER=hapm-dev-crowdsec`, `HAPM_CROWDSEC_BOUNCER_CONTAINER=hapm-dev-crowdsec-bouncer`, `HAPM_CROWDSEC_DIR=<Temp>` in einer vorübergehenden `.env.local`.
- MCP der Produktion per JSON-RPC, wenn die Werkzeugliste alt ist: Kopfzeilen aus `~/.claude.json` (`mcpServers.hapm`), `initialize`, `initialized`, `tools/call`. Token nicht ausgeben.
