---
title: "CrowdSec (WAF) mit HAProxy: SPOA-Bouncer, Stolperfallen, Prüfen mit Docker"
summary: "Was bei CrowdSec (SPOA-Bouncer, AppSec/OWASP, HTTP/2 und 3, Updates von CrowdSec, Whitelists, Anwendungen je Ziel) erst gegen echte Container auffiel, Prüfen mit Wegwerf-Containern, Massen-403 und falsche Sperren untersuchen. Vor Änderungen an lib/crowdsec lesen."
tags: ["crowdsec","stolperfalle","haproxy","docker","tests"]
updated: "2026-12-18T08:59:23.003Z"
---

# CrowdSec (WAF) mit HAProxy: Stolperfallen

Aufbau und Entscheidungen stehen in `docs/crowdsec.md`. Hier nur, was erst gegen echte Container auffiel (CrowdSec 1.8.2/1.8.3, `crowdsecurity/spoa-bouncer` 0.3.1, HAProxy 3.4).

## Updates von CrowdSec brechen still (Dezember 2026)

1.8.3 lehnte `X-Crowdsec-Appsec-Uri` in voller Form ab (`protocol error malformed_uri (unexpected scheme "https")`), HAPM schickte bis dahin `url=url` in `spoe.cfg`: jede Anfrage über HTTP/2 und 3 bekam 403, die vielen 403 ließen `http-probing` echte Benutzer sperren. Lösung: `url=pathq` (`SPOE_URL` in `lib/haproxy/config.ts`). Folge: CrowdSec und Bouncer kommen seit 2026-12-18 nur noch als mitgelieferte Fassung mit HAPM (`lib/updates/bundle.json`), neue Fassung erst nach grünem `pnpm crowdsec:verify`, siehe Eintrag „Updates: nur HAPM selbst …“.

**Erkennen:** `get_crowdsec_stats` zeigt fast nur „protocol error: …“ als WAF-Treffer, Pfade beginnen mit `https://`; `get_haproxy_log` mit filter 2xx und query `HTTP/2.0` liefert 0 Treffer; `PR--` mit `<NOSRV>` in den 403-Zeilen. Vergleich der Versionen: `get_updates` (Lauf `component: crowdsec`).
**Achtung beim Auswerten:** Statistik und Alarmliste der MCP-Werkzeuge nehmen nur die neuesten 5000 bzw. 200 Alarme (`truncated: true`); leere Stunden/Tage davor sind dann kein Beleg für „vorher nichts“. Das HAProxy-Log durchsucht nur die letzten 20 000 Zeilen; große Ausgaben per Datei und node auswerten.

## Falsche Sperre eines echten Benutzers untersuchen

1. `list_crowdsec_alerts` mit `service=<ziel>`: der Szenario-Alarm nennt Szenario, Zahl der Ereignisse und Pfade (ohne Schema und Host).
2. `get_haproxy_log` mit query IP und filter 4xx: Status und Termination (`CD--` = Client hat abgebrochen).
3. `get_service`: steht `app` am Ziel? Ohne `app` gilt keine Ausnahme je Anwendung.
4. Deckt die Regel in `APP_RULES` Methode, Status und Pfad ab? Prüfen mit `cscli explain` gegen die echte Logzeile (siehe unten).
Fall Dezember 2026: Immich-App, 80 Vorschaubilder mit 400 in drei Sekunden, `app` fehlte am Ziel und 400 fehlte in der Regel.

## Prüfen

`pnpm crowdsec:verify` (`scripts/verify-crowdsec.ts`), etwa 5 Minuten, Docker muss laufen (Windows: Docker Desktop aus Git Bash; macOS: `colima start`). Prüft die mitgelieferten Fassungen, normalen Verkehr und Angriffe über HTTP/1.1, 2 und 3, ohne und mit OWASP. Andere Fassung: `HAPM_VERIFY_CROWDSEC_IMAGE=…`, `HAPM_VERIFY_BOUNCER_IMAGE=…`, `HAPM_VERIFY_HAPROXY_IMAGE=…`.
- curl mit HTTP/3 gibt es nur in `debian:trixie-slim`; `curlimages/curl` und Alpine haben kein HTTP3. curl aus Git Bash kann nicht einmal h2.
- Jede Anfrage prüft `%{http_version}`: sonst weicht curl still aus. Die 403-Fehlerseiten von HAPM antworten mit `HTTP/1.0`, curl meldet dann „1“.
- Alarme von CrowdSec landen mit Verzögerung: vor einem Abschnitt, der „keine neuen Alarme“ prüft, ein paar Sekunden warten.
- Gegenprobe: den Fehler kurz wieder einbauen (z. B. `SPOE_URL = 'url'`), Skript muss rot werden, dann `git checkout -- <datei>`.

**Whitelist einer Anwendung gegen echte Logzeile prüfen:** `pnpm exec tsx -e "import {APP_RULES,renderAppWhitelist} from './lib/crowdsec/apps'; process.stdout.write(renderAppWhitelist(APP_RULES.find(a=>a.id==='immich')!, ['<backend>']))" > datei.yaml`, Wegwerf-CrowdSec mit `COLLECTIONS=crowdsecurity/haproxy`, Datei nach `/etc/crowdsec/parsers/s02-enrich/`, Neustart, `cscli explain --type haproxy --log '<Syslog-Kopf> haproxy[8]: <Zeile aus dem Log>'` → „ignored by whitelist (HAPM: …)“.

**Zwei Versionen nebeneinander vergleichen (Wegwerf, ohne HAProxy):** `docker run -d --name hapm-csprobe-a -p 17431:7422 -e CROWDSEC_BYPASS_DB_VOLUME_CHECK=true -e BOUNCER_KEY_probe=<schlüssel> -e COLLECTIONS="crowdsecurity/appsec-virtual-patching crowdsecurity/appsec-generic-rules" crowdsecurity/crowdsec:<tag>`
- Ohne `CROWDSEC_BYPASS_DB_VOLUME_CHECK` beendet sich das Abbild sofort.
- Sammlungen über `COLLECTIONS`, nicht per `cscli` nachträglich: nennt `acquis.d` eine appsec-config, die es noch nicht gibt, hängt CrowdSec in einer Neustart-Schleife.
- Warten, bis `cscli appsec-configs list -o raw | grep appsec-default` trifft, dann `acquis.d/appsec.yaml` (`source: appsec`, `listen_addr: 0.0.0.0:7422`, `appsec_configs: [crowdsecurity/appsec-default]`, `labels: {type: appsec}`) per `docker cp` hinein, `docker restart`.
- Anfragen per curl an `127.0.0.1:<port>` mit `X-Crowdsec-Appsec-Ip/-Uri/-Host/-Verb/-Api-Key`; Antwort `{"action":"ban","http_status":403}` bei Treffer, Grund in `docker logs`.
- WAF-Probe für OWASP-Ausnahmen: `POST /wp-admin/post.php` mit `action=editpost&content=<script>alert(document.cookie)</script>`.

## OWASP CRS

- Regel 920430 greift bei HTTP/3: `version=req.ver,regsub(^3,2)` in `spoe.cfg`.
- Regel 911100 erlaubt ab Werk nur GET HEAD POST OPTIONS: `crs-plugins/hapm/hapm-config.conf` (`renderCrsMethods`).
- Ohne Browser-Kopfzeilen zählt CRS schon Punkte: Proben mit Browser-Kopfzeilen schicken.
- CRS-Regeln lassen sich per Hook nicht abschalten, Einstellungen gehen über Plugin-Dateien (`*-config.conf`, `*-before.conf`, `*-after.conf`).

## Anwendungen je Ziel (`lib/crowdsec/apps.ts`)

- Der HAProxy-Parser von CrowdSec schneidet bei HTTP/2 und 3 Schema und Host ab, `evt.Meta.http_path` ist immer `/pfad?query`. Die WAF bekommt, was der Bouncer schickt (`url=pathq`).
- OWASP-Ausnahmen je Host: jedes Hub-Plugin prüft `TX:<name>-rule-exclusions-plugin_enabled`; HAPM schreibt `hapm-apps-config.conf`.
- Eigene Whitelists je Backend: `evt.Parsed.backend_name in [...]` in `s02-enrich`, nicht `evt.Meta.target_backend`.
- `http_path` enthält die Query: `$` braucht `(\?.*)?`. Backslashes zweimal escapen (expr, dann YAML).
- `http-probing` zählt 400, 403 und 404.
- Jeder Abgleich startet CrowdSec neu: `queueAppSync` reiht nur bei Änderungen ein.

## Weitere Stolperfallen

- Nachrichtennamen fest: `crowdsec-http-body`, `crowdsec-http-no-body`. Das Abbild des Bouncers hat AppSec auskommentiert: HAPM schreibt eine eigene Konfiguration.
- Freigaben schützen nur vor Sperren, nicht vor der WAF: HAPM spiegelt sie nach `allow.lst`.
- SIGHUP lädt Sammlungen unzuverlässig: `reloadCrowdsec` startet neu. Die Log-Quelle muss beim Start existieren.
- Docker Desktop unter Windows: inotify meldet Änderungen an Windows-Dateien nicht (`poll_without_inotify: true`).
- Der Bouncer beendet sich, wenn die lokale API beim Start nicht antwortet; `restart: unless-stopped`.
- `filter spoe` gilt je Proxy. Kein Kommando hinter `withStdin`.
- Zugriffszeilen der lokalen API enden bei 1.8 mit `"UA" "` (`lib/crowdsec/log-lines.ts`).
- WAF-Alarme tragen die Domain (`target_fqdn`), Log-Szenarien das Backend (`target_backend`).

## Dev-Stack

- Wird `hapm` neu gebaut: `up -d --force-recreate haproxy crowdsec-bouncer`. Der Dev-CrowdSec hat einen eigenen Datenordner.
- Anfragen durch HAProxy: `docker exec hapm-dev curl -sk --resolve hapm.invalid:443:127.0.0.1 https://hapm.invalid/.env`.
- Echte Daten in der Seite: `HAPM_CROWDSEC_CONTAINER=hapm-dev-crowdsec`, `HAPM_CROWDSEC_BOUNCER_CONTAINER=hapm-dev-crowdsec-bouncer`, `HAPM_CROWDSEC_DIR=<Temp>` in einer vorübergehenden `.env.local`.
- MCP der Produktion per JSON-RPC, wenn die Werkzeugliste alt ist: Kopfzeilen aus `~/.claude.json` (`mcpServers.hapm`), `initialize`, `initialized`, `tools/call`. Token nicht ausgeben.
