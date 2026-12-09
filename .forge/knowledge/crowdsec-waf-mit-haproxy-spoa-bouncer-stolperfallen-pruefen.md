---
title: "CrowdSec (WAF) mit HAProxy: SPOA-Bouncer, Stolperfallen, Prüfen mit Docker"
summary: "Was bei CrowdSec (SPOA-Bouncer, AppSec/OWASP, HTTP/2 und 3, Updates von CrowdSec, Whitelists, Anwendungen je Ziel) erst gegen echte Container auffiel, Prüfen mit Wegwerf-Containern, Massen-403 und falsche Sperren untersuchen. Vor Änderungen an lib/crowdsec lesen."
tags: ["crowdsec","stolperfalle","haproxy","docker","tests"]
updated: "2026-12-09T21:31:09.067Z"
---

# CrowdSec (WAF) mit HAProxy: Stolperfallen

Aufbau und Entscheidungen stehen in `docs/crowdsec.md`. Hier nur, was erst gegen echte Container auffiel (CrowdSec 1.8.2/1.8.3, `crowdsecurity/spoa-bouncer` 0.3.1, HAProxy lts).

## Updates von CrowdSec brechen still (Dezember 2026)

`crowdsecurity/crowdsec:latest` wurde selbsttätig aktualisiert (Updates je Bestandteil, 04:00). 1.8.3 lehnte `X-Crowdsec-Appsec-Uri` in voller Form ab (`protocol error malformed_uri (unexpected scheme "https")`), HAPM schickte bis dahin `url=url` in `spoe.cfg`: jede Anfrage über HTTP/2 und 3 bekam 403 (und HTTP/1.1 mit voller Adresse in der Anfragezeile). Folge: die vielen 403 ließen `http-probing` echte Benutzer sperren. Lösung: `url=pathq` (`SPOE_URL` in `lib/haproxy/config.ts`). Seitdem sind `crowdsec` und `crowdsec-bouncer` auf beiden Knoten des Nutzers (DMZ, intern) aus den selbsttätigen Updates genommen; neue Fassung erst nach grünem `pnpm crowdsec:verify` einspielen. Die Vorgabe für neue Installationen (`DEFAULT_AUTO_UPDATE`) enthält CrowdSec noch.

**Erkennen:** `get_crowdsec_stats` zeigt fast nur „protocol error: …“ als WAF-Treffer, Pfade beginnen mit `https://`; `get_haproxy_log` mit filter 2xx und query `HTTP/2.0` liefert 0 Treffer; `PR--` mit `<NOSRV>` in den 403-Zeilen. Vergleich der Versionen: `get_updates` (Lauf `component: crowdsec`).
**Achtung beim Auswerten:** Statistik und Alarmliste der MCP-Werkzeuge nehmen nur die neuesten 5000 bzw. 200 Alarme (`truncated: true`); leere Stunden/Tage davor sind dann kein Beleg für „vorher nichts“. Das HAProxy-Log durchsucht nur die letzten 20 000 Zeilen; große Ausgaben per Datei und node auswerten.

## Falsche Sperre eines echten Benutzers untersuchen

1. `list_crowdsec_alerts` mit `service=<ziel>`: der Szenario-Alarm nennt Szenario, Zahl der Ereignisse und Pfade (Pfade dort ohne Schema und Host).
2. `get_haproxy_log` mit query IP und filter 4xx: Status und Termination (`CD--` = Client hat abgebrochen).
3. `get_service`: steht `app` am Ziel? Ohne `app` gilt keine Ausnahme je Anwendung.
4. Deckt die Regel in `APP_RULES` Methode, Status und Pfad ab? Prüfen mit `cscli explain` gegen die echte Logzeile (siehe unten).
Fall Dezember 2026: Immich-App, 80 Vorschaubilder mit 400 in drei Sekunden, `app` fehlte am Ziel und 400 fehlte in der Regel.

## Prüfen

`pnpm crowdsec:verify` (`scripts/verify-crowdsec.ts`), etwa 5 Minuten, aus Git Bash, Docker Desktop muss laufen. Holt die Abbilder vorher (prüft also, was das nächste Update brächte), nennt die Fassung von CrowdSec, prüft normalen Verkehr und Angriffe über HTTP/1.1, 2 und 3, ohne und mit OWASP. Andere Fassung: `HAPM_VERIFY_CROWDSEC_IMAGE=crowdsecurity/crowdsec:v1.8.2`, `HAPM_VERIFY_BOUNCER_IMAGE=…`.
- curl mit HTTP/3 gibt es nur in `debian:trixie-slim` (apt curl 8.14 mit nghttp3); `curlimages/curl` und Alpine haben kein HTTP3. curl aus Git Bash kann nicht einmal h2.
- Jede Anfrage prüft `%{http_version}`: sonst weicht curl still aus. Die 403-Fehlerseiten von HAPM antworten mit `HTTP/1.0`, curl meldet dann „1“.
- Alarme von CrowdSec landen mit Verzögerung: vor einem Abschnitt, der „keine neuen Alarme“ prüft, ein paar Sekunden warten.
- Gegenprobe für eine Prüfung: den Fehler kurz wieder einbauen (z. B. `SPOE_URL = 'url'`), Skript muss rot werden, dann `git checkout -- <datei>`.

**Whitelist einer Anwendung gegen echte Logzeile prüfen:** `pnpm exec tsx -e "import {APP_RULES,renderAppWhitelist} from './lib/crowdsec/apps'; process.stdout.write(renderAppWhitelist(APP_RULES.find(a=>a.id==='immich')!, ['<backend>']))" > datei.yaml`, Wegwerf-CrowdSec mit `COLLECTIONS=crowdsecurity/haproxy`, Datei nach `/etc/crowdsec/parsers/s02-enrich/`, Neustart, `cscli explain --type haproxy --log '<Syslog-Kopf> haproxy[8]: <Zeile aus dem Log>'` → „ignored by whitelist (HAPM: …)“.

**Zwei Versionen nebeneinander vergleichen (Wegwerf, ohne HAProxy):**
```
docker run -d --name hapm-csprobe-a -p 17431:7422 -e CROWDSEC_BYPASS_DB_VOLUME_CHECK=true \
  -e BOUNCER_KEY_probe=<schlüssel> -e COLLECTIONS="crowdsecurity/appsec-virtual-patching crowdsecurity/appsec-generic-rules" \
  crowdsecurity/crowdsec:latest      # zweiter mit :v1.8.2 auf 17432
```
- Ohne `CROWDSEC_BYPASS_DB_VOLUME_CHECK` beendet sich das Abbild sofort.
- Sammlungen über `COLLECTIONS`, nicht per `cscli` nachträglich: nennt `acquis.d` eine appsec-config, die es noch nicht gibt, hängt CrowdSec in einer Neustart-Schleife. Im laufenden Container: erst `cscli collections install`, dann Quellen ändern, dann `docker restart`.
- Warten, bis `cscli appsec-configs list -o raw | grep appsec-default` trifft, dann `acquis.d/appsec.yaml` (`source: appsec`, `listen_addr: 0.0.0.0:7422`, `appsec_configs: [crowdsecurity/appsec-default]`, `labels: {type: appsec}`) per `MSYS_NO_PATHCONV=1 docker cp "$(cygpath -w datei)" …` hinein, `docker restart`. Datei vorher prüfen (`ls`).
- Anfragen per curl an `127.0.0.1:<port>` mit `X-Crowdsec-Appsec-Ip/-Uri/-Host/-Verb/-Api-Key`; Antwort `{"action":"ban","http_status":403}` bei Treffer, Grund in `docker logs`.
- WAF-Probe für OWASP-Ausnahmen: `POST /wp-admin/post.php` mit `action=editpost&content=<script>alert(document.cookie)</script>`.
- Sample-Fetches von HAProxy über HTTP/2 ansehen: `haproxy:lts` mit `bind :8080 proto h2` und `http-request return … lf-string "%[url] %[pathq]"`, Anfrage aus `curlimages/curl --http2-prior-knowledge` im selben Docker-Netz.

**CRS-Regel im Dev-Stack:** zweiten AppSec-Listener in `hapm-dev-crowdsec` (`acquis.d/zz-test-crs.yaml`, Port 7424), aus `hapm-dev` per curl, Schlüssel aus `/run/secrets/bouncer_key_hapm`, Treffer mit `cscli alerts list` und `cscli alerts inspect <id> -d`.

## OWASP CRS

- Regel 920430 greift bei HTTP/3: `version=req.ver,regsub(^3,2)` in `spoe.cfg`.
- Regel 911100 erlaubt ab Werk nur GET HEAD POST OPTIONS: `crs-plugins/hapm/hapm-config.conf` (`renderCrsMethods`), für alle Hosts.
- Ohne Browser-Kopfzeilen (Accept, User-Agent eines Werkzeugs) zählt CRS schon Punkte: Proben mit Browser-Kopfzeilen schicken.
- CRS-Regeln lassen sich per Hook nicht abschalten, Einstellungen gehen über Plugin-Dateien (`*-config.conf`, `*-before.conf`, Regeln, `*-after.conf`).

## Anwendungen je Ziel (`lib/crowdsec/apps.ts`)

- **Log-Seite und WAF-Seite sehen den Pfad verschieden:** Der HAProxy-Parser von CrowdSec schneidet bei HTTP/2 und 3 Schema und Host ab, `evt.Meta.http_path` ist immer `/pfad?query` (geprüft mit `cscli explain` gegen eine echte HTTP/2-Zeile). Ausnahmen mit `^/` greifen also. Die WAF dagegen bekommt, was der Bouncer schickt (`url=pathq`).
- OWASP-Ausnahmen je Host: jedes Hub-Plugin prüft `TX:<name>-rule-exclusions-plugin_enabled`; HAPM schreibt `hapm-apps-config.conf` mit `SecAction` (aus) und `SecRule REQUEST_HEADERS:Host` (an für die Hosts der Ziele).
- Eigene Whitelists je Backend: `evt.Parsed.backend_name in [...]` in `s02-enrich`, nicht `evt.Meta.target_backend`.
- `http_path` enthält die Query: `$` braucht `(\?.*)?`. Backslashes zweimal escapen (expr, dann YAML). Whitelist als Parser in s02-enrich, nicht postoverflow.
- `http-probing` zählt 400, 403 und 404: eine Ausnahme für Abrufe, die Clients abbrechen, braucht auch 400.
- Jeder Abgleich startet CrowdSec neu: `queueAppSync` reiht nur bei Änderungen ein.

## Weitere Stolperfallen

- Nachrichtennamen fest: `crowdsec-http-body`, `crowdsec-http-no-body`. Das Abbild des Bouncers hat AppSec auskommentiert: HAPM schreibt eine eigene Konfiguration.
- Freigaben schützen nur vor Sperren, nicht vor der WAF: HAPM spiegelt sie nach `allow.lst`.
- SIGHUP lädt Sammlungen unzuverlässig: `reloadCrowdsec` startet neu. Die Log-Quelle muss beim Start existieren.
- Docker Desktop: inotify meldet Änderungen an Windows-Dateien nicht (`poll_without_inotify: true`).
- Der Bouncer beendet sich, wenn die lokale API beim Start nicht antwortet; `restart: unless-stopped`.
- `filter spoe` gilt je Proxy. Kein Kommando hinter `withStdin`.
- Zugriffszeilen der lokalen API enden bei 1.8 mit `"UA" "` (`lib/crowdsec/log-lines.ts`).
- Abwählen: `profiles: ["${HAPM_CROWDSEC_OFF:+ohne-crowdsec}"]`, alte Container mit `docker compose rm -sf crowdsec crowdsec-bouncer`. Abschalten in der Oberfläche ist die Datei `hapm-disabled`.
- WAF-Alarme tragen die Domain (`target_fqdn`), Log-Szenarien das Backend (`target_backend`).

## Dev-Stack und lokal ansehen

- Wird `hapm` neu gebaut: `up -d --force-recreate haproxy crowdsec-bouncer`. Der Dev-CrowdSec hat einen eigenen Datenordner: CRS-Plugins aus `crowdsec/data/` kommen dort nicht an.
- Anfragen durch HAProxy: `docker exec hapm-dev curl -sk --resolve hapm.invalid:443:127.0.0.1 https://hapm.invalid/.env`.
- Echte Daten in der Seite: `HAPM_CROWDSEC_CONTAINER=hapm-dev-crowdsec`, `HAPM_CROWDSEC_BOUNCER_CONTAINER=hapm-dev-crowdsec-bouncer`, `HAPM_CROWDSEC_DIR=<Temp>` in einer vorübergehenden `.env.local`.
- MCP der Produktion per JSON-RPC, wenn die Werkzeugliste alt ist: Kopfzeilen aus `~/.claude.json` (`mcpServers.hapm`), `initialize`, `initialized`, `tools/call`. Token nicht ausgeben.
