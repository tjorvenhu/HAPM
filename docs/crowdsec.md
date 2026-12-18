# <img src="../public/brands/crowdsec.png" alt="" width="20" height="20"> CrowdSec: WAF und Sperren

HAPM bringt [CrowdSec](https://www.crowdsec.net) auf Wunsch als Modul mit: eine WAF, die
jede Anfrage prüft, bevor HAProxy sie weitergibt, dazu Szenarien, die das Log
von HAProxy lesen und auffällige Adressen sperren. Hier steht, wie das gebaut
ist, welche Dateien HAPM schreibt und warum es so ist und nicht anders.

**Experimentell und nur auf Wunsch (seit Dezember 2026).** Im Betrieb hat
CrowdSec echte Benutzer gesperrt: das Prefetch von Next.js als Crawler, die
Vorschaubilder von Immich als Scanner, nach einer Sperre die eigenen 403 als
Grund für die nächste. Bis das ausgereift ist, gehört CrowdSec nicht zur
Grundinstallation: `install.sh --crowdsec` oder `COMPOSE_PROFILES=crowdsec` in
`.env`. Die Oberfläche trägt an jeder Stelle, an der man es einschaltet, das
Zeichen „Experimentell“ (`components/crowdsec/ExperimentalBadge.tsx`), und der
Assistent bietet es an, schlägt es aber nicht mehr vor (Häkchen aus).

**Auch installiert: im Stack, aber aus.** Geprüft wird nichts, bis jemand
CrowdSec in der Oberfläche global oder für ein Ziel einschaltet. Eine WAF, die
nach einem Update ungefragt Anfragen ablehnt, wäre ein Ausfall, den niemand
bestellt hat.

## Zwei Container mehr

| Container | Abbild | Netz | Aufgabe |
|---|---|---|---|
| `hapm-crowdsec` | `crowdsecurity/crowdsec:v1.8.3` (mitgeliefert, `lib/updates/bundle.json`) | Netz des Stacks, kein Port nach außen | Liest das Log von HAProxy, lokale API (8080), AppSec/WAF auf 7422 |
| `hapm-crowdsec-bouncer` | `crowdsecurity/spoa-bouncer:v0.3.1` (mitgeliefert) | Netz des Stacks, Port 7423 nur auf `127.0.0.1` des Servers | Der SPOE-Agent, den HAProxy je Anfrage fragt |

**Im Netz des Stacks, nicht im Netz des Hosts.** HAPM und HAProxy laufen im Netz
des Hosts, weil sie Ports der Maschine belegen und sehen müssen (siehe
[`betrieb.md`](betrieb.md)). Die beiden CrowdSec-Container brauchen das nicht:
der Bouncer spricht die lokale API unter dem Namen `crowdsec` an, und die WAF
erreicht er unter `crowdsec:7422`. Im Netz des Hosts lägen 8080 und 7422 auf
jeder Adresse der Maschine, und 8080 ist ein Port, den oft schon etwas anderes
belegt. Nach außen geht nur der Port des Bouncers, und der nur auf
`127.0.0.1:${HAPM_SPOA_PORT:-7423}`: HAProxy im Netz des Hosts erreicht ihn
dort, von außen niemand.

**Ein gewöhnliches Compose-Profil.** Beide Dienste tragen `profiles: [crowdsec]`,
eingeschaltet über `COMPOSE_PROFILES=crowdsec` in `.env` (oder in den
Variablen eines Stacks in Portainer). Ohne das Profil sieht Compose die beiden
Dienste nicht, holt ihre Abbilder nicht und legt keine Container an. HAPM
bekommt die Profile als `HAPM_COMPOSE_PROFILES` durchgereicht
(`crowdsecInStack()` in `lib/crowdsec/paths.ts`). `docker compose --profile
crowdsec up -d` reicht deshalb nicht: die Container liefen, HAPM sähe sie nicht.

**Bestehende Installationen.** Bis Dezember 2026 war es umgekehrt: beide
Dienste trugen `profiles: ["${HAPM_CROWDSEC_OFF:+ohne-crowdsec}"]`, ohne
Variable also ein leeres Profil, das immer dabei ist, und abgewählt hieß
`HAPM_CROWDSEC_OFF=1`. Eine solche Installation verliert CrowdSec nach dem
Update, auf zwei Wegen:

- **Update nur des Abbilds** (Seite „Updates“): `docker-compose.yml` bleibt die
  alte und reicht `HAPM_COMPOSE_PROFILES` nicht durch (`legacyCompose()`). Für
  `crowdsecInStack()` gilt dann die alte Regel, die Container sind da. Der
  Abgleich im Scheduler schaltet CrowdSec einmal ab (`retireLegacyCrowdsec`),
  mit demselben Weg wie der Schalter „CrowdSec abschalten“: Lauf, der es aus
  `haproxy.cfg` nimmt, Marke `hapm-disabled`, Container anhalten, Protokoll
  „CrowdSec: aus“. Sieht der nächste Abgleich es aus, setzt er die Marke
  `hapm-experimental` im Ordner von CrowdSec; wer es wieder einschaltet,
  setzt sie ebenfalls und behält es. Ein Folgeknoten wartet, bis der
  Hauptknoten CrowdSec aus `haproxy.cfg` genommen und übertragen hat.
- **`install.sh`** holt die neue Datei. Ohne `--crowdsec` und ohne Zeile
  `COMPOSE_PROFILES` in `.env` ist CrowdSec nicht dabei: das Skript warnt und
  entfernt beide Container. HAPM startet ohne das Profil, und
  `dropOrphanedCrowdsec` nimmt CrowdSec im ersten Abgleich aus `haproxy.cfg`
  (bis dahin antwortet der fehlende Bouncer sofort mit einer Ablehnung der
  Verbindung, HAProxy lässt die Anfragen durch). `HAPM_CROWDSEC_OFF=1`
  verschwindet aus `.env`. Danach steht `COMPOSE_PROFILES=` immer in `.env`,
  auch leer: der Hinweis kommt nur einmal.

Sperren, Freigaben und Regeln bleiben in beiden Fällen im Ordner von CrowdSec.

Zuerst stand dort `scale: ${HAPM_CROWDSEC:-1}`. Mit `0` legte Compose zwar
keine Container an, holte die Abbilder aber bei `pull` und `up` trotzdem, und
ein nicht erreichbares Abbild (Firmennetz) ließ `docker compose up -d` ganz
scheitern.

Ein Container aus der Zeit davor bleibt beim Abwählen stehen: Compose räumt
Dienste, die es nicht sieht, nicht weg. `install.sh` entfernt ihn dann
ausdrücklich (`docker compose rm -sf crowdsec crowdsec-bouncer`).

`install.sh --crowdsec` (oder `HAPM_CROWDSEC=1` in der Umgebung) nimmt
`crowdsec` in `COMPOSE_PROFILES` auf, `--no-crowdsec` (`HAPM_CROWDSEC=0`) nimmt
es heraus. Andere Profile in der Zeile bleiben.

**Variablen**, alle mit Vorgabe:

| Variable | Vorgabe | Wofür |
|---|---|---|
| `COMPOSE_PROFILES` | leer | `crowdsec`: der Stack bringt CrowdSec mit. Compose liest sie, HAPM als `HAPM_COMPOSE_PROFILES` |
| `HAPM_SPOA_PORT` | `7423` | Port des Bouncers auf `127.0.0.1` des Servers. Compose veröffentlicht ihn dort, HAPM schreibt ihn in `backend hapm_crowdsec_spoa` |
| `HAPM_CROWDSEC_CONTAINER` | `hapm-crowdsec` | Name des Containers, in dem `cscli` läuft |
| `HAPM_CROWDSEC_BOUNCER_CONTAINER` | `hapm-crowdsec-bouncer` | Name des Bouncers, für Log und Updates |
| `HAPM_CROWDSEC_DIR` | `/crowdsec` | Wo HAPM den Ordner `HAPM_STORAGE/crowdsec` sieht |

## Was wo liegt

Alles unter `HAPM_STORAGE/crowdsec/`. HAPM bindet den ganzen Ordner unter
`/crowdsec` ein und schreibt seine Dateien bei jedem Start neu
(`lib/crowdsec/setup.ts`, aufgerufen aus `lib/bootstrap.ts`). Compose startet
die CrowdSec-Container erst, wenn HAPM gesund ist: dann liegen die Dateien schon
da.

| Auf dem Server | In `hapm-crowdsec` | In `hapm-crowdsec-bouncer` | Inhalt |
|---|---|---|---|
| `crowdsec/config/` | `/etc/crowdsec` | | Konfiguration von CrowdSec, Hub, installierte Sammlungen |
| `crowdsec/config/acquis.d/hapm.yaml` | | | Von HAPM: die Quellen (Log von HAProxy, WAF) |
| `crowdsec/config/parsers/s02-enrich/hapm-backend.yaml` | | | Von HAPM: Backend einer Anfrage als `target_backend` |
| `crowdsec/data/` | `/var/lib/crowdsec/data` | | SQLite-Datenbank: Sperren, Ereignisse, Freigabelisten, dazu die Daten der Regeln |
| `crowdsec/data/crs-plugins/hapm/hapm-config.conf` | | | Von HAPM: erlaubte Methoden der OWASP-Regeln, auch PUT, PATCH, DELETE (`renderCrsMethods`) |
| `crowdsec/data/crs-plugins/hapm/hapm-apps-config.conf` | | | Von HAPM: Ausnahmen für OWASP nur auf den Hosts der Ziele mit der Anwendung (`renderCrsAppScopes`) |
| `crowdsec/config/parsers/s02-enrich/hapm-app-<id>.yaml` | | | Von HAPM: eigene Whitelist einer Anwendung, nur für die Backends ihrer Ziele |
| `crowdsec/secrets/bouncer_key_hapm` | `/run/secrets/bouncer_key_hapm` | | Schlüssel des Bouncers, von HAPM erzeugt (Rechte 600) |
| `crowdsec/bouncer/crowdsec-spoa-bouncer.yaml` | | Konfiguration des Bouncers | Von HAPM: Adresse der API, Schlüssel, `listen_tcp` |
| `log/` | `/var/log/haproxy` (nur lesend) | | Die Kopie des HAProxy-Logs, die HAPM ohnehin schreibt |
| `haproxy/hapm-crowdsec/spoe.cfg` | | | Von HAPM: die SPOE-Datei für HAProxy |
| `haproxy/hapm-crowdsec/allow.lst` | | | Von HAPM: freigegebene Adressen, eine je Zeile |

**Den Bouncer meldet CrowdSec selbst an.** Das Abbild von CrowdSec liest beim
Start Docker-Secrets der Form `bouncer_key_<name>` und legt den Bouncer mit
diesem Schlüssel an. HAPM schreibt den Schlüssel deshalb nur in die Datei und
in die Konfiguration des Bouncers. Lief CrowdSec schon, bevor es die Datei gab,
holt `reconcileCrowdsec` die Anmeldung über `cscli bouncers add` nach (im
Scheduler, eine Minute nach dem Start und danach alle 15 Minuten).

**Die Datei ist die Wahrheit, auch hier.** Was HAPM schreibt, schreibt es bei
jedem Start neu, nur wenn sich etwas ändert (`writeIfChanged`). Wer in
`acquis.d/hapm.yaml` von Hand etwas ändert, verliert es. Eigene Quellen gehören
in eine eigene Datei daneben in `acquis.d/`.

## Die Regeln

| Sammlung | Wann | Was |
|---|---|---|
| `crowdsecurity/haproxy` | immer | Parser für das Log von HAProxy und die Szenarien für HTTP |
| `crowdsecurity/appsec-virtual-patching` | immer | Virtuelle Patches gegen bekannte Lücken |
| `crowdsecurity/appsec-generic-rules` | immer | Allgemeine Regeln der WAF |
| `crowdsecurity/appsec-crs-inband` | OWASP an | OWASP Core Rule Set, weist eine Anfrage mit Treffer mit 403 ab |
| `crowdsecurity/http-dos` | Schalter | Erkennt HTTP-Fluten |
| je Anwendung | ein Ziel nennt sie | siehe „Anwendungen“ |

Die drei festen installiert Compose über `COLLECTIONS`. Die übrigen schaltet die
Oberfläche unter „Regeln" (`cscli collections install`/`remove`). **Die Liste
ist fest** (`OPTIONAL_COLLECTIONS` in `lib/crowdsec/files.ts`): der Name geht
als Argument an `cscli`, und was dort installiert wird, läuft danach in der WAF
jeder Anfrage. Ein freies Feld wäre ein Weg, beliebigen Code in den Pfad jeder
Anfrage zu legen.

**Erlaubte Methoden der OWASP-Regeln.** Ab Werk erlaubt das CRS nur GET, HEAD,
POST und OPTIONS. Regel 911100 („Method is not allowed by policy“) gab jedem
PUT, PATCH und DELETE 5 Punkte ohne Kategorie (`anomaly score out-of-band:
anomaly: 5`), also auch jedem Klick in der Oberfläche von HAPM. Gehäuft hätte
`crowdsec-appsec-outofband` die eigene Adresse gesperrt. HAPM schreibt deshalb
ein CRS-Plugin, das nur die Liste setzt (`renderCrsMethods`,
`crowdsec/data/crs-plugins/hapm/hapm-config.conf`). `crowdsecurity/crs` lädt
`crs-plugins/*/*-config.conf` aus dem Datenordner vor REQUEST-901, und 901160
setzt die Vorgabe nur, wenn die Liste fehlt. Plugins wie Nextcloud hängen ihre
WebDAV-Methoden an. TRACE und andere bleiben verboten. Geprüft mit CrowdSec
1.8.2: ohne die Datei melden PATCH, PUT und DELETE je `anomaly: 5`, mit ihr nur
noch TRACE.

### Anwendungen

Eine Zeile je Anwendung (`APP_RULES` in `lib/crowdsec/apps.ts`). **Gewählt
wird die Anwendung am Ziel**, nicht unter CrowdSec: im Formular des Ziels unter
„Zugriff und Schutz“, in API und MCP als Feld `app` des Dienstes. Sie steht als
Kommentar `# hapm-app: <id>` direkt unter `backend <id>` (`APP_LINE_PREFIX`,
nicht umbenennen). Die Karte unter CrowdSec, Regeln zeigt nur, welche Ziele
welche Anwendung nennen. Es gibt keinen Schalter mehr und keine Übernahme der
früheren: was früher global eingeschaltet war und kein Ziel nennt, entfernt der
erste Abgleich.

**Der Abgleich** (`queueAppSync` in `lib/crowdsec/actions.ts`) liest die Ziele
aus `haproxy.cfg` (`appUsage`), holt aus dem Hub, was eine genannte Anwendung
braucht, entfernt, was zu keiner mehr gehört, und schreibt die eigenen Dateien.
Er läuft nach jedem Lauf am Reverse-Proxy, der Ziele ändert (Anlegen, Ändern,
Entfernen, Import, Gruppe entfernen), und einmal je Start, sobald CrowdSec
läuft (Scheduler). Er reiht sich in die Warteschlange der Regeln ein, aber nur,
wenn sich etwas ändert: jeder Lauf startet CrowdSec neu. Ist `haproxy.cfg`
nicht lesbar, bleibt alles, wie es ist. Andere Sammlungen fasst er nicht an.

**Was nur für das Ziel gilt und was für alle:**

- Eigene Whitelists von HAPM: nur für die Backends der Ziele mit der Anwendung,
  samt denen ihrer Pfad-Regeln (`evt.Parsed.backend_name in [...]` im `filter`,
  aus dem Parser von HAProxy in `s01-parse`, also in `s02-enrich` schon da).
  Geprüft mit `cscli explain` und CrowdSec 1.8.2: dieselbe Zeile ist auf dem
  Backend des Ziels „whitelisted“, auf einem anderen nicht.
- Ausnahmen für OWASP: nur für die Hosts der Ziele. Jedes Plugin aus dem Hub
  prüft in seiner `-before.conf` `TX:<name>-rule-exclusions-plugin_enabled "@eq 0"`
  und nimmt dann seine Ausnahmen heraus; ohne gesetzte Variable gilt es für
  jede Anfrage. HAPM schreibt `crowdsec/data/crs-plugins/hapm/hapm-apps-config.conf`
  (`renderCrsAppScopes`): jedes bekannte Plugin aus, für den Host-Header der
  Ziele (mit Port, Wildcard genau eine Stufe) wieder an. `crowdsecurity/crs`
  lädt alle `*-config.conf` vor allen `*-before.conf`. Geprüft mit 1.8.2 und
  WordPress: `POST /wp-admin/post.php` mit `<script>` im Inhalt geht auf dem
  Host des Ziels durch und wird auf jedem anderen mit 403 abgewiesen, ohne die
  Datei auf jedem durchgelassen. Der Host kommt aus `X-Crowdsec-Appsec-Host`,
  den der Bouncer setzt. Die Methodenliste (`hapm-config.conf`) bleibt eine
  eigene Datei und gilt für alle Hosts.
- Whitelists aus dem Hub und die virtuellen Patches für WordPress: für alle.
  Die Parser aus dem Hub haben keine Bedingung für ein Ziel, eine Kopie bekäme
  keine Updates mehr. Sie decken nur die Pfade ihrer Anwendung ab. Virtuelle
  Patches schaden auf anderen Zielen nicht.

CrowdSec liest das Log jedes Ziels, auch ohne eigenen Schalter, und eine Sperre
aus dem Log gilt überall, wo CrowdSec prüft. Das Formular bietet die Auswahl
deshalb an, sobald CrowdSec im Stack ist, nicht erst mit dem Schalter am Ziel.

Drei Arten:

- **Whitelists aus dem Hub** (`crowdsecurity/…-whitelist`, `…-allowlist`,
  Parser in `s02-enrich`). Sie prüfen `http_verb`, `http_status` und
  `http_path`, die das Log von HAProxy genauso liefert wie das von nginx.
- **Ausnahmen für OWASP** (`crowdsecurity/appsec-crs-exclusion-plugin-…`). Die
  Sammlung lädt nur Dateien, die die CRS-Regel selbst einbindet: **ohne
  OWASP-Regeln tun sie nichts**. Die Oberfläche zeigt das an der Spalte
  „Wirkt auf“.
- **Eigene Whitelists von HAPM** (`local`), wo der Hub nichts oder zu wenig hat
  (Matrix, Immich, Seafile, ONLYOFFICE, Synology, Audiobookshelf, Navidrome,
  Git-Server, Ergänzungen für Nextcloud, Jellyfin und Plex). Jedes Muster ist
  am Anfang und, wo der Pfad dort endet, am Ende verankert, und `..` im Pfad
  nimmt keine Ausnahme: ein Muster, das irgendwo passen darf, träfe auch die
  Parameter, und ein Scanner hängte den ausgenommenen Pfad einfach an. HAPM schreibt sie
  nach `config/parsers/s02-enrich/hapm-app-<id>.yaml`, bei jedem Start und
  jedem Abgleich neu. Aufgenommen ist nur, was in
  einem Ticket oder im Forum von CrowdSec **mit Pfad und Status** belegt ist;
  die Quelle steht am Eintrag und als Kommentar in der Datei. Fälle ohne Pfad
  (Kavita, Outline, Vaultwarden) oder mit einem Szenario, das HAPM nicht
  installiert (Home Assistant, `http-generic-403-bf`), fehlen bewusst.

**Feste Ausnahmen für alle Ziele** (`GLOBAL_RULES` in `lib/crowdsec/apps.ts`,
Datei `config/parsers/s02-enrich/hapm-allowlist.yaml`, bei jedem Start neu):
Verkehr, den fast jede Seite erzeugt, ohne Auswahl am Ziel. Bisher nur das
Prefetch von Next.js (`?_rsc=`): eine Liste mit vielen Links lädt jeden
sichtbaren Link vorab, im Betrieb 49 Abrufe in vier Sekunden, gesperrt über
`http-crawl-non_statics` (Dezember 2026). Weil eine Whitelist im Parser die
Zeile aus *jedem* Szenario nimmt, auch aus SQLi, XSS und empfindlichen
Dateien, ist das Muster bewusst eng: nur 200 und 304, in Pfad und Parametern
nur Buchstaben, Ziffern und `_ ~ -` (Werte auch `.`), kein Pfadteil mit Punkt.
Ein Scanner, der `?_rsc=` anhängt, bleibt so erkannt; ein Crawler mit sauberen
Adressen könnte sich damit an `http-crawl-non_statics` vorbeimogeln, das ist
der Preis. Die Seite zeigt sie unter „Regelsammlungen“ als „Immer an“.
`pnpm crowdsec:verify` prüft sie gegen das echte CrowdSec.

**Logos** liegen als PNG mit 64 px unter `public/apps/<id>.png` (`appLogo`).
Sie kommen vom eigenen Server, nicht von einem CDN: die CSP erlaubt Bilder nur
von dort, und ein fremder Abruf verriete, welche Anwendungen hinter HAPM laufen.
Quelle: `homarr-labs/dashboard-icons`, phpBB aus `simple-icons`. Für XenForo
gibt es kein freies Logo (`logo: false`), dort steht ein neutrales Zeichen.
Eine neue Anwendung bringt ihre Datei mit, `tests/crowdsec/apps.test.ts` prüft
Größe und verwaiste Dateien. Die Suche über der Liste geht über Name, Kennung
und die Namen der Regeln und schließt die zugeklappten ein.

Stolperfallen beim Schreiben eigener Ausnahmen:

- **`http_path` ist bei HAProxy die ganze Anfrage samt `?…`.** `http-logs`
  überschreibt das Feld nicht, weil `Parsed.http_path` leer bleibt. Ein Muster
  mit `$` braucht davor `(\?.*)?`. `http-probing` zählt verschiedene
  `http_path`: dieselbe Adresse mit anderen Parametern zählt mehrfach.
- **Whitelist im Parser, nicht nach dem Überlauf.** `http-crawl-non_statics`
  behält nur fünf Ereignisse (`cache_size`), eine Whitelist in
  `postoverflows` sieht also nicht alle Anfragen.
- **Backslashes zweimal:** einmal für die Ausdruckssprache (expr, Text in
  einfachen Anführungszeichen), einmal für YAML. `localRuleExpression` und
  `renderAppWhitelist` erledigen beides, `tests/crowdsec/apps.test.ts` prüft die
  Muster gegen die Fälle aus den Quellen.
- Prüfen gegen das echte CrowdSec: die Datei in den Container legen, neu
  starten, dann
  `cscli explain --type haproxy --log '<Zeile aus haproxy.log>'`. Eine
  passende Zeile endet mit „whitelisted“.

**OWASP hat einen eigenen Schalter**, weil es nicht nur eine Sammlung ist: die
Konfiguration der WAF (`appsec_configs` in `acquis.d/hapm.yaml`) nennt
`crowdsecurity/crs-inband`. Den Zustand liest HAPM aus dieser Datei zurück
(`readCrsMode`), es gibt keine Kopie in der Datenbank. API und MCP nehmen
`crs: off` oder `crs: block`.

**OWASP ist an oder aus, ein „Nur melden“ gibt es nicht mehr.** Es lief als
`crowdsecurity/crs` außerhalb der Anfrage und meldete nicht nur: das Szenario
`crowdsec-appsec-outofband` sperrte eine Adresse nach einigen Treffern (auf
einem Server im Betrieb gesehen), bei Fehltreffern also auch die eigene. Die
Seite zeigt deshalb beim Schalter sichtbar Vorteile und Nachteile, und das
Einschalten fragt nach. Eine Installation mit dem alten Modus liest sich als
aus (`readCrsMode`) und schreibt die Quellen beim nächsten Start ohne die
Regeln: als „an“ wiese sie nach dem Update ohne Vorwarnung Anfragen ab. Die
Sammlung `crowdsecurity/appsec-crs` bleibt dann installiert und wirkt nicht.
Ein Treffer heißt bei „an“ `anomaly score block: lfi: 40, …` (geprüft mit
1.8.2), die Seite beschreibt ihn wie die übrigen (`lib/crowdsec/describe.ts`).

„Regeln aktualisieren" ist `cscli hub update` und `cscli hub upgrade`.

### Änderungen laufen in einer Warteschlange

Eine Änderung holt Regeln aus dem Hub und braucht danach einen Neustart von
CrowdSec. Das dauert länger, als eine Anfrage warten soll, und solange die
Seite darauf wartete, war jeder andere Schalter gesperrt. Jede Änderung reiht
sich deshalb ein (`lib/crowdsec/rule-jobs.ts`, im Speicher des Prozesses):

- **Die Oberfläche wartet nicht.** `PATCH /api/crowdsec/rules` prüft die
  Änderung, reiht sie ein und antwortet sofort mit `{ runId, key }`
  (`queueRuleChange`). Der Lauf steht in der Pille unten rechts, sein Ende
  kommt als Meldung, die Schritte liest das Fenster der Läufe unter
  `GET /api/crowdsec/rules/runs/<id>`. Ein Fenster je Klick geht nicht auf
  (`watchRun` statt `startRun`).
- **Es arbeitet immer nur ein Lauf, und was dazukommt, hängt sich an.** Die
  Änderungen laufen nacheinander: zwei `cscli` nebeneinander schrieben in
  denselben Hub. Wartet schon eine Änderung für denselben Schalter, tritt die
  spätere an ihre Stelle.
- **CrowdSec lädt je Lauf einmal neu, am Ende.** Jeder Neustart lässt für
  Sekunden Anfragen ungeprüft durch, drei Schalter hintereinander sollen das
  nicht dreimal tun. Neu geladen wird auch nach einem Fehler mittendrin: was
  schon installiert ist, soll gelten. Scheitert eine Änderung, laufen die
  übrigen weiter, und der Lauf endet als fehlgeschlagen. Was sich während des
  Neuladens einreiht, beginnt den nächsten Lauf.
- **Was aussteht, sagt `GET rules` in `pending`** (`crs`, `app:<id>`, Name der
  Sammlung, `hub`, jeweils mit dem gewünschten Zustand). Der Schalter zeigt
  danach sofort den Wunsch und ist gesperrt, bis CrowdSec neu geladen hat: erst
  dann gilt die Änderung. Die übrigen Schalter bleiben bedienbar. Während des
  Neustarts liefert `GET rules` den letzten Stand von `cscli hub list` statt
  eines Fehlers.
- **Interne API und MCP warten weiter auf das Ergebnis** (`changeRules`), mit
  derselben Antwort wie zuvor, gehen aber durch dieselbe Schlange: die Antwort
  kommt, wenn die eigene Änderung gelaufen ist und CrowdSec neu geladen hat.
- Der Abgleich im Scheduler setzt aus, solange ein Lauf arbeitet. Er startete
  CrowdSec nach einem Wechsel der OWASP-Regeln sonst mitten im Lauf neu.

Nach einem Neustart von HAPM ist die Schlange leer und die Läufe sind vergessen:
eine wartende Änderung hätte ihn ohnehin nicht überlebt. Das Audit steht je
Änderung im Protokoll.

## HAProxy: die Datei ist die Wahrheit

<img src="../public/brands/haproxy.png" alt="" width="16" height="16"> HAProxy
fragt den Bouncer über SPOE (Stream Processing Offload Engine). Für ein Ziel mit
CrowdSec stehen in **jedem Backend des Ziels** diese Zeilen
(`CROWDSEC_LINES` in `lib/haproxy/config.ts`):

```
filter spoe engine crowdsec config /etc/haproxy/hapm-crowdsec/spoe.cfg
acl hapm_crowdsec_done var(txn.crowdsec.remediation) -m found
acl hapm_crowdsec_big req.body_size -m int gt 8192
acl hapm_crowdsec_allow src -f /etc/haproxy/hapm-crowdsec/allow.lst
http-request wait-for-body time 1s at-least 8k unless hapm_crowdsec_done || hapm_crowdsec_allow
http-request send-spoe-group crowdsec crowdsec-http-body unless hapm_crowdsec_done || hapm_crowdsec_big || hapm_crowdsec_allow
http-request send-spoe-group crowdsec crowdsec-http-no-body if hapm_crowdsec_big !hapm_crowdsec_done !hapm_crowdsec_allow
http-request deny deny_status 403 if { var(txn.crowdsec.remediation) -m str ban captcha }
```

**Global** steht derselbe Block unter dem Marker `# CrowdSec` im HTTPS-Frontend,
hinter dem Zugriffsschutz. Dahinter, weil eine Adresse, die der Zugriffsschutz
ohnehin sperrt, dann keine Frage an den Bouncer kostet; vor jeder Regel der
Dienste steht er trotzdem. Ob er da ist, liest HAPM aus der Datei
(`parseCrowdsecGlobal`): steht er anders da, als HAPM ihn schreibt, ist der
Zustand `null` (unbekannt), und HAPM lässt ihn unberührt.

**Einmal je Anfrage.** Ist CrowdSec global und am Ziel an, hat das Frontend
schon gefragt, und `hapm_crowdsec_done` lässt das Backend aus. Ein zweiter
Durchlauf durch die WAF zählte jeden Treffer doppelt.

**Im Backend, nicht in den Regeln des Frontends.** Ein Ziel ist in
`haproxy.cfg` ein Backend (oder mehrere, bei Pfad-Regeln). Die Zeilen dort
gelten für genau dieses Ziel, ohne eine ACL über die Domains, die bei jeder
Änderung der Domains mitgezogen werden müsste.

**Das Backend zum Bouncer** (`backend hapm_crowdsec_spoa`, `mode tcp`,
`server bouncer 127.0.0.1:7423 check`) legt HAPM an, sobald irgendetwas
CrowdSec benutzt, und entfernt es, wenn nichts mehr es tut
(`syncCrowdsecBackend`). HAProxy lehnt eine SPOE-Datei ab, deren `use-backend`
es nicht gibt, und ein Backend ohne Nutzer prüfte nur einen Bouncer, den
vielleicht niemand betreibt (Meldungen im Log). Ein vorhandenes Backend bleibt,
wie es ist, auch mit anderem Port: wer es von Hand geändert hat, meint es so.
Entfernt wird nur der Block mit dem Marker von HAPM.

**Die SPOE-Datei** schreibt `lib/bootstrap.ts` bei jedem Start, auch ohne
CrowdSec im Stack, und legt `allow.lst` leer an, falls sie fehlt (danach führt
sie der Abgleich der Freigaben). Beide sind klein und werden nur geladen, wenn
`haproxy.cfg` sie nennt; eine Konfiguration, die sie nennt, startet damit nie an
einer fehlenden Datei. Die Namen der Nachrichten (`crowdsec-http-body`,
`crowdsec-http-no-body`) erwartet der Bouncer genau so.

**HTTP/3 geht als HTTP/2 an die WAF** (`version=req.ver,regsub(^3,2)`). Das
OWASP Core Rule Set in CrowdSec 1.8 kennt HTTP/3 nicht als erlaubte Version:
Regel 920430 gab jeder Anfrage eines Browsers über QUIC 5 Punkte, das frühere „Nur melden“
meldete die eigene Oberfläche hundertfach, „sperren“ hätte sie gesperrt. Die
Regel in CrowdSec abzuschalten geht nicht: `RemoveOutBandRuleByID(920430)` und
`RemoveInBandRuleByID` wirken bei den CRS-Regeln weder in `on_load` noch in
`pre_eval` (geprüft mit 1.8.2). Eine AppSec-Konfiguration, die `acquis.d`
nennt, die es aber nicht gibt, beendet CrowdSec beim Start (`fatal`). Ändert
sich die SPOE-Datei mit einem Update, lädt `lib/bootstrap.ts` HAProxy neu
(`reloadForCrowdsec`), sonst gälte sie erst nach dem nächsten Vorgang.
**Die Adresse geht ohne Schema und Host an die WAF** (`url=pathq`). Der
Bouncer gibt das Argument `url` als `X-Crowdsec-Appsec-Uri` weiter. Bis
Dezember 2026 stand dort HAProxys `url`, und das ist bei HTTP/2 und HTTP/3 die
volle Form (`https://host/pfad`). CrowdSec 1.8.2 nahm sie hin, 1.8.3 lehnt sie
ab (`protocol error malformed_uri (unexpected scheme "https")`): nach dem
selbsttätigen Update am 9. Dezember 2026 bekam jede Anfrage über HTTP/2 und 3
ein 403, nur HTTP/1.1 ging durch (außer bei Clients, die auch dort die volle
Adresse in die Anfragezeile schreiben). Die vielen 403 ließen danach die
Log-Szenarien (`http-probing`) echte Benutzer sperren. `pathq` ist immer Pfad
mit Query, wie bei HTTP/1.1 (geprüft gegen 1.8.2 und 1.8.3: volle Form 200 und
403, Pfad beide 200).

**Abgelehnt wird mit 403** über die Fehlerseite von HAPM (`errorfile 403`), also
im Aussehen der übrigen Fehlerseiten.

**Fällt der Bouncer aus, gehen Anfragen durch** (fail-open). Die SPOE-Datei setzt
`option set-on-error error` und `timeout processing 500ms`: antwortet der
Bouncer nicht, steht nur `txn.crowdsec.error` an der Anfrage, und keine der
Zeilen lehnt ab. Gemessen mit angehaltenem Bouncer: rund eine Sekunde
Verzögerung, dann die Antwort des Ziels. Die andere Wahl (fail-closed) hätte bei
jedem Update von CrowdSec alle Ziele mit CrowdSec abgeschaltet.

**Rumpf bis 8 KB.** `wait-for-body` wartet höchstens eine Sekunde auf die ersten
8 KB, und bis 8192 Byte geht der Rumpf mit an die WAF. Ein größerer passt nicht
in einen SPOE-Rahmen der Vorgabegröße (16 KB samt Kopfzeilen); dann prüft die WAF
nur Methode, Pfad, Abfrage und Kopfzeilen. Hochladen großer Dateien geht damit
weiter, nur eben ohne Prüfung des Inhalts.

**HAProxy 2.4 oder neuer.** `http-request wait-for-body` gibt es erst seit 2.4.
`pnpm crowdsec:verify` prüft die Zeilen gegen 2.4, 2.8, 3.0 und die mitgelieferte Fassung.

**Captcha gibt es nicht.** Ein Captcha bräuchte Schlüssel bei einem Anbieter
(hCaptcha, reCAPTCHA, Turnstile) und eine Seite, die HAProxy ausliefert. Eine
Captcha-Entscheidung wird wie eine Sperre behandelt: HAProxy lehnt `ban` und
`captcha` ab. Durchlassen hieße, eine Sperre zu übergehen. Die Konfiguration
des Bouncers hat deshalb keinen `captcha`-Block; ohne Anbieter stünde er nur
als Fehler in dessen Log.

**Regeln wechseln heißt Neustart.** Nach einem Wechsel der OWASP-Regeln oder
einer Sammlung startet HAPM den Container von CrowdSec neu, statt ihm nur ein
Signal zu schicken: neue Quellen der WAF übernimmt er so sicher. In den
Sekunden des Neustarts gehen Anfragen ungeprüft durch, wie bei jedem Ausfall.
Mehrere Änderungen hintereinander teilen sich deshalb einen Neustart (siehe
„Änderungen laufen in einer Warteschlange").

## Freigaben

HAPM führt in CrowdSec eine Freigabeliste mit dem Namen `hapm`
(`cscli allowlists`). Andere Listen zeigt die Oberfläche, ändert sie aber nicht.

**Eine Freigabe in CrowdSec allein reicht nicht.** Geprüft mit CrowdSec 1.8:
eine Adresse auf der Liste wird nicht mehr gesperrt, die WAF lehnt ihre
Anfragen bei einem Treffer aber trotzdem ab. Wer eine Adresse freigibt, meint
„die kommt immer durch". Deshalb schreibt HAPM dieselben Adressen nach
`/etc/haproxy/hapm-crowdsec/allow.lst` (`lib/crowdsec/allow-file.ts`), und
HAProxy schickt Anfragen von dort gar nicht erst an CrowdSec. Nach jeder
Änderung lädt HAProxy neu. Abgelaufene Einträge nimmt der Scheduler alle
15 Minuten aus der Datei; CrowdSec selbst wertet das Ablaufdatum ohnehin aus.

**Auf einem Folgeknoten** ([`hochverfuegbarkeit.md`](hochverfuegbarkeit.md))
kommt `allow.lst` mit dem Abgleich vom Hauptknoten und wird dort nicht aus der
eigenen Liste geschrieben. Freigaben lassen sich dort nicht ändern. Auch die
Sperren von Hand, die Freigaben in CrowdSec selbst, der Schalter für OWASP und
die zuschaltbaren Sammlungen kommen vom Hauptknoten (`lib/crowdsec/mirror.ts`)
und lassen sich dort nicht ändern. Was CrowdSec selbst sperrt, bleibt je
Knoten und lässt sich dort aufheben. Ist CrowdSec dort nicht eingeschaltet,
nimmt der Folgeknoten die Zeilen beim Anwenden aus seiner `haproxy.cfg`.

## Wie HAPM mit CrowdSec spricht: `cscli`

HAPM ruft `docker exec hapm-crowdsec cscli … -o json` über die Engine auf
(`lib/crowdsec/cscli.ts`, argv über `engine.exec`, keine Shell), wie
`haproxy -c` im HAProxy-Container. **Nicht über die lokale API**, weil sie zwei
Arten Zugang kennt und keine passt: ein Bouncer darf nur Sperren lesen, eine
Maschine braucht eigene Zugangsdaten und kann Freigabelisten trotzdem nicht
ändern. `cscli` kann alles, was die Seite braucht, und gibt JSON aus. Läuft der
Container nicht, antworten die Routen mit 503 und sagen, welcher Container fehlt.

**Ereignisse einem Ziel zuordnen.** Ein Ereignis der WAF trägt den Host der
Anfrage (`target_fqdn`), daraus folgt das Ziel über seine Domains. Ein Szenario
aus dem Log von HAProxy kennt den Host nicht; dafür schreibt HAPM den Parser
`hapm-backend.yaml`, der das Backend der Logzeile als `target_backend` an das
Ereignis hängt. Der Parser steht ohne `onsuccess: next_stage`: das übersprünge
die übrigen Parser der Stufe, darunter `http-logs`, ohne den kein Szenario
anspringt.

## Oberfläche, API, MCP

- **Reverse-Proxy, CrowdSec** (`/reverse-proxy/crowdsec`), Reiter: Übersicht
  (links schmal Status, Statistik und System, rechts breit die geschützten
  Ziele mit dem Schalter für alle im Kopf der Karte), Sperren (aktive
  Entscheidungen, aufheben, Adresse von Hand sperren), Freigaben (hinzufügen,
  entfernen, eigene Adresse), Ereignisse (Filter nach Ziel, „CrowdSec leeren"),
  Regeln. Woher der Schutz eines Ziels kommt, steht einmal über der Liste
  („Alle Ziele prüfen ist an"), nicht in jeder Zeile. Prüft CrowdSec kein
  Ziel, steht das mittig in der Karte.
- **Gründe in Worten:** Ereignisse, Sperren und die Rangliste der Statistik
  nennen statt `anomaly score out-of-band: lfi: 5, …` oder
  `crowdsecurity/http-probing` eine Beschreibung („Zugriff auf Dateien des
  Servers"), Erklärung und Name bei CrowdSec stehen hinter dem „i"
  (`lib/crowdsec/describe.ts`, `components/crowdsec/AlertReason.tsx`). Ein
  unbekannter Name erscheint, wie er ist, statt geraten zu werden; Gründe von
  Hand bleiben immer wörtlich. Die API und MCP liefern weiter die Namen von
  CrowdSec. Bei OWASP ergibt dieselbe Kategorie mit anderer Punktzahl einen
  anderen Namen, die Rangliste fasst sie in Worten zu einer Zeile zusammen.
- **Je Ziel** der Schalter „CrowdSec (WAF)" im Dialog des Ziels, eine Marke auf
  der Karte und die Ereignisse des Ziels.
- **Logs:** dritter Reiter „CrowdSec", das Log des Containers von CrowdSec oder
  des Bouncers.
- **Statistik:** zweiter Reiter „CrowdSec": Ereignisse je Stunde oder Tag nach
  Art (WAF, Szenario, von Hand), häufigste Szenarien, Länder, Quellen, Ziele,
  Pfade, aktive Sperren, Größe der Community-Blocklist.
- **Übersicht:** Kennzahlen und Zeilen zu CrowdSec.
- **Updates:** beide Abbilder kommen in der Fassung, die HAPM mitbringt
  (`lib/updates/bundle.json`, [`betrieb.md`](betrieb.md), „Updates"), und
  folgen nicht ihren eigenen Veröffentlichungen. Eine neue Fassung von CrowdSec
  kann die WAF ohne Vorwarnung ändern (1.8.3 lehnte jede Anfrage über HTTP/2
  und 3 ab, siehe `url=pathq`): sie kommt erst nach einem grünen
  `pnpm crowdsec:verify` in `bundle.json` (`pnpm bundle set crowdsec <tag>`).
- **Benachrichtigungen**, Gruppe „CrowdSec" (nur, wo CrowdSec installiert ist):
  `crowdsec_down`, wenn CrowdSec oder der Bouncer zwei Prüfungen in Folge nicht
  läuft. Gemeldet wird nur, solange CrowdSec ein Ziel schützt, denn dann lässt
  HAProxy die Anfragen ungeprüft durch (fail-open). `crowdsec_report` einmal am
  Tag nach dem Lauf von acme.sh, mit Zahlen, häufigsten Regeln, Adressen und
  Zielen der letzten 24 Stunden, nur wenn es ein Ereignis gab. Vorgabe: Ausfall
  an, Tagesbericht aus (`lib/notifications/checks.ts`).
- **Interne API** unter `/api/internal/crowdsec`: `GET /`, `GET`/`POST`/`DELETE`
  `decisions`, `GET`/`POST`/`DELETE` `allowlist`,
  `GET alerts?window=24h|7d|30d&service=`, `DELETE alerts` (leeren),
  `GET stats?window=`,
  `GET`/`PATCH` `rules`. Siehe [`hapm-api.md`](hapm-api.md).
- **MCP:** `get_crowdsec`, `list_crowdsec_decisions`, `add_crowdsec_decision`,
  `remove_crowdsec_decision`, `list_crowdsec_allowlist`,
  `add_crowdsec_allowlist`, `remove_crowdsec_allowlist`,
  `list_crowdsec_alerts`, `clear_crowdsec`, `get_crowdsec_stats`,
  `get_crowdsec_rules`, `update_crowdsec_rules`. Siehe [`mcp.md`](mcp.md).

Alle drei rufen dieselben Funktionen in `lib/crowdsec/actions.ts`, die auch das
Audit schreiben.

## Leeren

„CrowdSec leeren" (Reiter Ereignisse, `DELETE alerts`, `clear_crowdsec`,
`clearCrowdsec` in `lib/crowdsec/actions.ts`) ist der frische Start: alle
Ereignisse weg, die Sperren, die CrowdSec daraus verhängt hat, aufgehoben,
Statistik und Zähler bei null. Es bleiben die Sperren von Hand, die Freigaben,
die Regeln und die Gemeinschaftsliste. Die Reihenfolge ist nicht beliebig:

1. **Sperren aufheben** (`cscli decisions delete --origin crowdsec`, je
   Herkunft außer `cscli`, `cscli-import`, `CAPI`, `lists`). Das setzt nur
   ihr Ende auf jetzt, die Zeile bleibt in der Datenbank.
2. **Warten, bis jeder laufende Bouncer abgeholt hat** (`last_pull` in
   `cscli bouncers list`, der Bouncer fragt alle 10 s, gewartet wird bis 25 s).
   Ein Bouncer erfährt von einer aufgehobenen Sperre nur, solange ihre Zeile
   noch da ist. Der nächste Schritt nimmt sie ganz weg: wer vorher nicht
   abgeholt hat, sperrt die Adresse weiter, obwohl die Sperrliste leer ist
   (nachgestellt mit 1.8.2 über `/v1/decisions/stream`). Holt der Bouncer
   nicht ab, bricht das Leeren mit 409 ab, die Ereignisse stehen noch da, und
   der nächste Versuch wartet wieder.
3. **Ereignisse entfernen** mit `cscli alerts delete --scope Ip` (und
   `Range`, je nachdem, was noch da ist). `alerts delete` kennt keinen Filter
   nach Herkunft. `--all` nähme auch die Ereignisse mit, an denen die
   Gemeinschaftsliste hängt (Quelle `CAPI`, `lists`), und die holt CrowdSec
   erst nach einem Neustart wieder vollständig.
4. **Sperren von Hand neu setzen.** Schritt 3 nimmt sie mit ihrem Ereignis
   weg, deshalb merkt sich HAPM sie vorher (`bansToRestore`) und setzt sie mit
   Restdauer und Grund neu. In der Liste stehen sie danach mit dem Zeitpunkt
   des Leerens. Was sich nicht neu setzen ließ, nennt die Antwort (`lost`).

## Die Central API von CrowdSec

CrowdSec spricht in der Vorgabe mit der Central API (`api.crowdsec.net`): es
meldet die Adressen, die es gesperrt hat, samt Szenario und Zeitpunkt, und
bekommt dafür die Community-Blocklist. Das ist das Verhalten des Abbilds von
CrowdSec, HAPM ändert daran nichts. Wer das nicht will, setzt im Dienst
`crowdsec` die Variable `DISABLE_ONLINE_API=true` (über eine
`docker-compose.override.yml`, siehe unten bei der Fehlersuche). Dann gibt es
keine Community-Blocklist, die eigenen Regeln arbeiten weiter. Der Hub mit den
Regeln (`cdn-hub.crowdsec.net`, `hub-data.crowdsec.net`) wird trotzdem
gebraucht. Welche Hosts das sind und wie es durch einen Proxy geht, steht in
[`betrieb.md`](betrieb.md), „Ausgehende Verbindungen".

**Die Community-Blocklist ist bei einer neuen Installation leer.** Die Central
API liefert sie nicht sofort: im Log von CrowdSec steht dann
`capi/community-blocklist : received 0 new entries (expected if you just installed crowdsec)`,
und `cscli decisions list -a --origin CAPI` zeigt nichts, obwohl
`cscli capi status` in Ordnung ist. CrowdSec fragt alle zwei Stunden erneut.
Die Oberfläche zeigt solange 0 und sagt das hinter dem „i" an der Zahl. Mit
„CrowdSec leeren" hat es nichts zu tun: das lässt die Liste stehen.

## Nachrüsten

Ohne das Profil `crowdsec`, oder mit einer `docker-compose.yml` von vor
CrowdSec (ohne die beiden Dienste und ohne den Ordner `/crowdsec` in HAPM),
blendet HAPM CrowdSec aus (`crowdsecInstalled()` in `lib/crowdsec/paths.ts`): kein Eintrag in der Seitenleiste,
kein Reiter unter Logs und Statistik, kein Schalter im Ziel-Dialog, kein
Bereich in der Übersicht, keine Updates dafür. Die Seite selbst (direkt
aufgerufen) nennt den Befehl zum Nachrüsten: `install.sh --crowdsec`, es holt
die neue `docker-compose.yml` und startet mit. Über „Updates" geht das
nicht: das tauscht nur Abbilder bestehender Container und behält deren
Einrichtung (`recreateBody`), ein neuer Container oder ein neuer Ordner kommt so
nicht dazu.

Ein Ziel, das die Zeilen von früher noch trägt, zeigt seinen Schalter weiter,
damit es sie loswerden kann.

## Abschalten

**Ganz, in der Oberfläche:** „CrowdSec abschalten“ oben auf der Seite CrowdSec,
wieder einschalten unter System, Allgemein, Reiter „CrowdSec“ (oder auf der
Seite selbst, die bleibt über die Adresse erreichbar). `setCrowdsecEnabled` in
`lib/crowdsec/actions.ts`, auch über `PATCH /api/internal/crowdsec` und das
MCP-Werkzeug `set_crowdsec_enabled`.

- Aus: ein Lauf am Reverse-Proxy nimmt CrowdSec aus `haproxy.cfg`, global und
  aus jedem Ziel (`crowdsecRemoveAll` in `applyGlobalSettings`, auch ein von
  Hand geänderter Block geht mit). Die Antwort kommt **sofort** mit
  `pending: true` und der Kennung des Laufs: er kann hinter einem Zertifikat
  anstehen, und eine Anfrage, die so lange wartet, schnitte HAProxy nach 50
  Sekunden ab, während der Lauf später trotzdem alles entfernte. **Erst wenn
  der Lauf durch ist**, hält HAPM beide Container an und legt
  `crowdsec/hapm-disabled` an (`finishSwitchOff`). Ob er gelungen ist, sagt die
  Datei und nicht der Status des Laufs: nennt `haproxy.cfg` CrowdSec noch,
  bleibt alles an. Die Oberfläche fragt `GET /api/crowdsec`, bis
  `status.switching` aus ist.
- Der Lauf trägt `fromFile`: HTTPS-Zeilen und Admin-IPs bleiben, wie sie beim
  Lauf in der Datei stehen. Mit den Werten vom Zeitpunkt der Anfrage schriebe
  er eine Änderung zurück, die davor in der Warteschlange stand.
- **Solange CrowdSec nicht eingeschaltet ist oder gerade abgeschaltet wird,
  nimmt kein Ziel es an** (`assertCrowdsecAvailable` in `provision.ts`, vor dem
  Lauf und im Lauf unter der Sperre, für Oberfläche, API und MCP). Sonst
  schriebe ein Vorgang, der hinter dem Abschalten ansteht, die Zeilen wieder
  hinein. Ein Update der beiden Container wird dann ebenfalls abgelehnt.
- **Steht CrowdSec noch in `haproxy.cfg`, obwohl es nicht eingeschaltet ist**
  (nach `install.sh --no-crowdsec` ohne vorheriges Ausschalten, nach dem
  Zurückspielen einer älteren Sicherung), nimmt der Abgleich im Scheduler es
  selbst heraus (`dropOrphanedCrowdsec`, höchstens alle sechs Stunden ein
  Versuch). HAProxy wartete sonst bei jeder Anfrage auf einen Bouncer, den es
  nicht gibt.
- Die Marke ist eine Datei und kein Feld in der Datenbank, weil
  `crowdsecInstalled()` an vielen Stellen ohne `await` gefragt wird. Mit Marke
  ist es `false`: Seitenleiste, Übersicht, Logs, Statistik, Updates,
  Benachrichtigungen, der Schalter im Dialog des Ziels und der Assistent
  blenden CrowdSec aus. `crowdsecPresent()` sagt, ob es trotzdem da ist (für den
  Schalter zum Einschalten, `features.crowdsecPresent`).
- Startet jemand die Container wieder (`docker compose up -d` bei einem
  Update), hält der Abgleich im Scheduler sie wieder an (`keepCrowdsecStopped`).
- An: Marke weg, Dateien schreiben, Container starten. Startet einer nicht,
  bleibt CrowdSec abgeschaltet, mit dem Grund in der Meldung. Halten die
  Container vom Abschalten gerade noch an (bis zu einer halben Minute je
  Container), wird das Einschalten abgelehnt statt mittendrin gestartet. Welche
  Ziele geprüft werden, bleibt aus. Sperren, Freigaben und Regeln liegen im
  Datenordner und gelten wieder.

**Für alle Ziele, Stack bleibt:** in der Oberfläche den globalen Schalter und
die Schalter der Ziele aus. Danach steht in `haproxy.cfg` nichts mehr von
CrowdSec, und `backend hapm_crowdsec_spoa` verschwindet mit.

**Aus dem Stack:**

```bash
sh /opt/hapm/install.sh --no-crowdsec
```

Von Hand: `crowdsec` aus `COMPOSE_PROFILES` in `.env` nehmen, dann
`docker compose rm -sf crowdsec crowdsec-bouncer` und `docker compose up -d`. Schalten Sie CrowdSec
vorher in der Oberfläche überall aus: steht der Block noch in `haproxy.cfg`,
läuft HAProxy weiter (fail-open), wartet aber bei jeder Anfrage auf einen
Bouncer, den es nicht gibt. Der Ordner `crowdsec/` bleibt liegen. Wieder
einschalten: `sh install.sh --crowdsec`.

## Prüfen

```bash
pnpm crowdsec:verify
```

`scripts/verify-crowdsec.ts` startet echtes HAProxy, CrowdSec und den Bouncer in
Docker, mit Konfigurationen, die über dieselben Funktionen entstehen wie im
Betrieb. Geprüft wird, was nur die echten Programme zeigen: `haproxy -c` nimmt
die Zeilen in 2.4, 2.8, 3.0 und der mitgelieferten Fassung an; die WAF lehnt `/.env` mit 403 ab, nur
bei Zielen mit CrowdSec, global bei allen, und das Ereignis nennt die Domain;
normaler Verkehr (Query mit Umlauten, JSON, Formulare, PUT, PATCH, DELETE,
OPTIONS, Cookies, bei HTTP/1.1 auch die volle Adresse und WebSocket) geht über
HTTP/1.1, HTTP/2 und HTTP/3 durch, ohne Alarm und ohne Sperre, und ein Angriff
scheitert über jedes der drei, einmal ohne und einmal mit den OWASP-Regeln;
eine Sperre von Hand trifft die Adresse, eine Freigabe hebt sie auf; ein
Szenario aus dem Log trägt `target_backend`; ohne Bouncer gehen Anfragen durch.
Braucht Docker und Netz (CrowdSec holt beim ersten Start seine Regeln).

**Jedes Protokoll einzeln**, weil HAProxy je Protokoll anderes an den Bouncer
gibt (siehe `url=pathq` oben). Die Anfragen schickt curl aus `debian:trixie-slim`,
dem einzigen gängigen Abbild, dessen curl HTTP/3 kann (das von curl und das aus
Alpine können es nicht). Jede Anfrage prüft auch, dass wirklich das verlangte
Protokoll ausgehandelt wurde, sonst wiche curl still auf HTTP/1.1 aus.

**Geprüft werden die mitgelieferten Fassungen** aus `lib/updates/bundle.json`,
die Ausgabe nennt die von CrowdSec. Eine neue Fassung vor dem Eintragen prüfen:
`HAPM_VERIFY_CROWDSEC_IMAGE=crowdsecurity/crowdsec:v1.8.4 pnpm crowdsec:verify`,
für den Bouncer `HAPM_VERIFY_BOUNCER_IMAGE`, für HAProxy
`HAPM_VERIFY_HAPROXY_IMAGE`. Die CI lässt das Skript vor jedem Abbild laufen.

Wer `CROWDSEC_LINES`, die SPOE-Datei oder die Dateien für CrowdSec ändert, lässt
es laufen, ebenso wenn CrowdSec oder der Bouncer eine neue Fassung bringen.

## Grenzen

- **Kein Captcha**, siehe oben. Eine Captcha-Entscheidung sperrt.
- **Rümpfe über 8 KB** prüft die WAF nicht, nur Methode, Pfad, Abfrage und
  Kopfzeilen.
- **OWASP CRS kann Falsches sperren.** Die Regeln sind allgemein und kennen die
  Anwendung nicht. Nach dem Einschalten die Ereignisse ansehen; für viele
  Anwendungen gibt es Ausnahmen als Schalter, eigene Adressen gehören in die
  Freigaben (dort fragt HAProxy CrowdSec nicht).
- **Freigaben gelten für HAProxy, nicht für jede Quelle.** Eine freigegebene
  Adresse geht an CrowdSec vorbei. Was CrowdSec über sie aus dem Log erfährt,
  führt nicht zu einer Sperre.
- **Ein Szenario sperrt erst nach dem Lesen des Logs.** Das Log kommt über HAPM
  (`lib/haproxy-log.ts`). Läuft HAPM nicht, sieht CrowdSec keine neuen Zeilen;
  die WAF prüft trotzdem weiter.

## Fehlersuche

Alles mit `cscli` im Container:

```bash
docker exec hapm-crowdsec cscli decisions list     # aktive Sperren
docker exec hapm-crowdsec cscli alerts list        # Ereignisse
docker exec hapm-crowdsec cscli bouncers list      # ist der Bouncer "hapm" angemeldet, wann zuletzt gesehen
docker exec hapm-crowdsec cscli metrics            # was gelesen, geparst, von der WAF geprüft wurde
docker exec hapm-crowdsec cscli allowlists inspect hapm
docker exec hapm-crowdsec cscli collections list
```

- **Nichts wird abgelehnt.** Ist CrowdSec für das Ziel oder global an? Steht
  der Block in `haproxy.cfg`? Meldet `cscli bouncers list` den Bouncer `hapm`
  mit einer frischen Zeit? Läuft der Bouncer (`docker logs hapm-crowdsec-bouncer`)?
  Ist die Adresse freigegeben (`allow.lst`)?
- **Der Bouncer fehlt in `bouncers list`.** HAPM holt die Anmeldung eine
  Minute nach dem Start und danach alle 15 Minuten nach. Schneller geht es mit
  `docker restart hapm`.
- **Szenarien springen nicht an.** `cscli metrics`, Abschnitt „Acquisition":
  liest CrowdSec `/var/log/haproxy/haproxy.log`? Abschnitt „Parsers": wird
  `crowdsecurity/haproxy-logs` getroffen?
- **Hub nicht erreichbar.** Im Log von `hapm-crowdsec` stehen Fehler zu
  `cdn-hub.crowdsec.net`. Ausgehende Verbindungen und Proxy:
  [`betrieb.md`](betrieb.md), „Ausgehende Verbindungen".

Eigene Einstellungen am Dienst (Proxy, `DISABLE_ONLINE_API`) gehören in eine
`docker-compose.override.yml` neben `docker-compose.yml`. Compose liest sie
von selbst, und ein Update von `docker-compose.yml` überschreibt sie nicht.
