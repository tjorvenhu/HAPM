---
title: "Updates: nur HAPM selbst, HAProxy/CrowdSec/acme.sh als mitgelieferte Fassungen (bundle.json, pnpm bundle)"
summary: "Entscheidung Dezember 2026: Bestandteile folgen nicht mehr ihren Registries, sondern lib/updates/bundle.json; wie man eine neue Fassung mitliefert, wie HAPM angleicht und was dabei zu beachten ist."
tags: ["updates","entscheidung","docker","crowdsec","acme"]
updated: "2026-12-18T08:58:51.858Z"
---

# Updates: mitgelieferte Fassungen statt Updates je Bestandteil

**Entscheidung (2026-12-18, Wunsch des Nutzers):** Selbsttätige Updates je Bestandteil haben zweimal Installationen still kaputt gemacht (acme.sh 3.1.8 lehnte ec-256 ab, CrowdSec 1.8.3 jede Anfrage über HTTP/2 und 3). Seitdem aktualisiert sich nur HAPM selbst (`Settings.autoUpdate`, boolean, Vorgabe an). HAProxy, CrowdSec, Bouncer und acme.sh laufen in den Fassungen aus `lib/updates/bundle.json` und kommen mit dem nächsten Abbild von HAPM. Der Nutzer will so vorher prüfen und kontrollieren können.

## Neue Fassung mitliefern
1. `pnpm bundle` zeigt mitgeliefert gegen neueste (Bouncer: Docker-Hub-Tags, HAProxy: was `lts` ist, acme.sh: GitHub-Release).
2. `pnpm bundle set <bestandteil> <tag>` schreibt `bundle.json` und die drei Compose-Dateien (`docker-compose.yml`, `docker-compose.dev.yml`, `scripts/verify/compose.yml`).
3. `pnpm haproxy:verify-pages && pnpm haproxy:verify-tls && pnpm crowdsec:verify` (nehmen ohne Angabe die Fassungen aus bundle.json). Die CI (`image.yml`, Job `haproxy`) lässt alle drei laufen, ohne Erfolg kein Abbild.
- Tags, nie `latest`/`lts` (`tests/updates/bundle.test.ts`). Bouncer bewusst auf v0.3.1 (geprüft), v0.4.1 kam am 2026-12-17 und ist ungeprüft.
- Lokal unter macOS: Docker über Colima (`colima start`), Docker Desktop gibt es dort nicht.

## Wie HAPM angleicht (`lib/updates/align.ts`, `bundle.ts`)
- 90 s nach jedem Start (also nach jedem HAPM-Update) und täglich zur Update-Uhrzeit, unabhängig vom Schalter. Jeder Tausch ist ein normaler Update-Lauf, `triggeredBy: 'bundle'` (Anzeige „Mitgelieferte Fassung“).
- `bundleRelation`: `same` (gleicher Tag, gleiches Abbild oder gleiche Nummer: `haproxy:lts` in 3.4.9 wird nicht getauscht), `differs` (angleichen), `newer` (von Hand neuer, bleibt: CrowdSec-Datenbank verträgt keinen Rückschritt), `foreign` (anderes Repository aus `.env`, bleibt).
- Fassung: HAProxy aus `HAPROXY_VERSION`, CrowdSec aus `cscli version`, Bouncer nur über den Tag (unter `latest` unbekannt, gilt als `differs` und wird auf die mitgelieferte gebracht).
- acme.sh: `--install` aus `/opt/acme.sh` über die vorhandene Installation (`installBundledAcme`), kein `--upgrade` mehr. Das Dockerfile liest die Fassung aus bundle.json.
- Alte Einstellung (Liste je Bestandteil): nicht leer heißt `autoUpdate: true`. API lehnt Liste und `autoUpdateHaproxy` mit Meldung ab.

## Offen / zu bedenken
- `latest` von HAPM folgt `main` (CI). Mit dem Schalter an spielt jede Installation nachts ein, was auf main liegt. Wenn das nicht gewollt ist: `latest` nur bei Tags.
