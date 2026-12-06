# Tagwerk – Spezifikation (v1.0, Stand 05.12.2026)

**Tagwerk** (Arbeitstitel) ist ein selbst gehostetes System zum Gestalten, Verwalten und Drucken von Etiketten auf Labeldruckern (Zebra/ZPL II, Niimbot B1, später weitere). Es besteht aus einem zentralen Server („Hub“), einer Weboberfläche („Studio“) und kleinen Satelliten-Agents („Nodes“), an denen die Drucker hängen.

## Regeln für alle, die nach dieser Spezifikation implementieren

1. **Diese Spezifikation ist vollständig und normativ.** Sie ist so geschrieben, dass keine Vorgängerprojekte gelesen werden müssen.
2. **Es gibt Vorgängerprojekte (PrintHub, LabelArchitect, ZebraTamer, Labeldrucker, ZPL-II-Printer-Emulator, Thingdex). Sie dürfen NICHT als Vorlage, Codequelle oder Strukturvorbild verwendet werden.** Sie waren Experimente; ihr Aufbau (ZPL als Kernformat, Split-Baum-Layout, externe Render-API, Push-HTTP zu Agents, JSON-Dateien als Datenbank) ist ausdrücklich verworfen. Alle übernehmenswerten Erkenntnisse stehen bereits in dieser Spezifikation.
3. Schlüsselwörter: **MUSS** = Pflicht, **SOLL** = Pflicht außer mit dokumentierter Begründung, **KANN** = optional.
4. Anforderungen haben IDs (z. B. `QP-03`). Commits/PRs/Tests referenzieren diese IDs.
5. Wo diese Spezifikation etwas nicht festlegt, entscheidet die implementierende Person pragmatisch und trägt die Entscheidung in `docs/decisions.md` des neuen Repos ein (Format wie Abschnitt „Entscheidungen“ unten).
6. Stellen mit **[HW-VERIFY]** beruhen auf Protokollwissen, das an echter Hardware bestätigt werden muss, bevor ein Meilenstein als fertig gilt.

## Inhalt

| Datei | Inhalt |
|---|---|
| [01-produkt.md](01-produkt.md) | Vision, Nutzer, Anwendungsfälle, funktionale Anforderungen, Nicht-Ziele |
| [02-architektur.md](02-architektur.md) | Komponenten, Technologie-Stack, Repo-Struktur, Datenflüsse, Deployment |
| [03-dokumentformat.md](03-dokumentformat.md) | Das Etikett-Dokumentformat `tagwerk.label/1` inkl. Layout, Bindungen, Vorlagen |
| [04-rendering.md](04-rendering.md) | Render-Pipeline, Schriften, Barcodes, 1-Bit-Raster, Geräte-Encodings |
| [05-datenmodell.md](05-datenmodell.md) | Datenbankschema des Hubs, Job-Zustandsautomat, Zähler/Ledger |
| [06-hub-api.md](06-hub-api.md) | REST-API, Auth, Fehler, Idempotenz, Events, Webhooks |
| [07-node-protokoll.md](07-node-protokoll.md) | Pairing und WebSocket-Protokoll Hub ⇄ Node |
| [08-treiber.md](08-treiber.md) | Treiber-Schnittstelle; Zebra ZPL II, Niimbot B1, virtueller Drucker |
| [09-ipp.md](09-ipp.md) | Betriebssystem-/Browserdruck über IPP Everywhere |
| [10-studio-ui.md](10-studio-ui.md) | Weboberfläche: Schnelldruck, Designer, Bibliothek, Verwaltung |
| [11-ki.md](11-ki.md) | MCP-Server, KI-Assistent, Evaluierung |
| [12-sicherheit.md](12-sicherheit.md) | Benutzer, Rollen, API-Keys, Node-Credentials, Härtung |
| [13-qualitaet-betrieb.md](13-qualitaet-betrieb.md) | Tests, Performance-Budgets, Logging/Metriken, Backup, Releases |
| [14-roadmap.md](14-roadmap.md) | Meilensteine mit Abnahmekriterien |

## Glossar

| Begriff | Bedeutung |
|---|---|
| **Hub** | Zentraler Server. Besitzt alle Daten: Benutzer, Vorlagen, Drucker, Medien, Jobs, Zähler. Rendert Etiketten. |
| **Studio** | Weboberfläche, vom Hub ausgeliefert. |
| **Node** | Kleiner Agent (Rust-Binary), der Drucker physisch anspricht. Verbindet sich **ausgehend** zum Hub. Der Hub startet zusätzlich einen eingebauten „lokalen Node“ für Netzwerkdrucker. |
| **Treiber** | Modul im Node für eine Druckerfamilie (z. B. `zebra-zpl`, `niimbot-b1`, `virtual`). |
| **Drucker** | Ein physisches Gerät, identifiziert über Treiber + Seriennummer (oder stabile Adresse). Gehört dem Hub; ist zeitweise einem Node zugeordnet. |
| **Medienprofil** | Beschreibung einer Etikettensorte (Breite, Länge, Lücke, Material …). |
| **Rolle** | Eine konkrete eingelegte Rolle eines Medienprofils mit Bestand. |
| **Dokument** | Ein Etikett im Format `tagwerk.label/1` (Struktur + Vektoren + Asset-Referenzen). |
| **Vorlage** | Ein gespeichertes, versioniertes Dokument mit Feldern (öffentlicher Datenvertrag). |
| **Feld** | Typisierte Eingabe einer Vorlage (`{{name}}`). |
| **Job** | Ein logischer Druckauftrag (n Etiketten) im Hub. |
| **Artefakt** | Das unveränderliche, gerenderte 1-Bit-Raster eines Jobs. |
| **Ledger** | Zentrales Druckprotokoll, aus dem alle Zähler berechnet werden. |
| **Ziel (Target)** | Benannter Druck-Routing-Eintrag (z. B. `inventar`), der auf Drucker + Medienprofil zeigt. |

## Zentrale Entscheidungen (Decision Log)

| ID | Entscheidung | Begründung |
|---|---|---|
| D-01 | **Monorepo** mit pnpm-Workspaces (TypeScript) und Cargo-Workspace (Rust). | Ein Feature = ein PR. Gemeinsame Typen. |
| D-02 | **Hub in TypeScript** (Node.js 24 LTS, Fastify 5, Drizzle ORM). | Gleiche Sprache wie Studio und Renderer; Typen von DB bis UI geteilt. |
| D-03 | **SQLite (WAL) als einzige Datenbank** in v1. | Ein Container, kein DB-Server, schnell genug für tausende Drucke/Tag. Drizzle hält Postgres als spätere Option offen. |
| D-04 | **Ein Renderer für Browser und Server**: TypeScript-Paket auf Basis von **Skia/CanvasKit (WASM)**, Layout mit **Yoga (WASM)**, Barcodes mit **bwip-js**. | Pixelidentische Vorschau und Druck; keine externe Render-API; schnell. |
| D-05 | **Ein Dokumentformat** mit zwei Layout-Arten pro Rahmen (`flow` = größenunabhängig, `absolute` = freies Canvas). Zwei Designer-Modi, ein Format. | Eine Engine, eine API, Mischformen möglich. |
| D-06 | **Ausgabe ist immer 1-Bit-Raster.** Geräte-Encodings (ZPL `^GF` mit Z64, Niimbot-Zeilen) macht der Treiber. ZPL-Rohdaten nur als expliziter Passthrough. | Alle Drucker gleichberechtigt; WYSIWYG garantiert. |
| D-07 | **Nodes verbinden sich ausgehend per WebSocket** (TLS) zum Hub; Pairing per Einmal-Token. | Funktioniert hinter NAT, keine Portfreigaben am Pi. |
| D-08 | **Queue, Zustände, Medien und Zähler liegen nur im Hub.** Der Node hält nur den aktuell laufenden Job und einen Absturz-Marker. | Eine Wahrheit; Zähler zentral; kein Abgleich zweier Zustandsautomaten. |
| D-09 | **Node in Rust** (tokio), ein statisches Binary pro Plattform. Derselbe Node läuft als Sidecar im Hub-Container für Netzwerkdrucker. | Klein, robust, kein Runtime auf dem Pi; Treiber nur einmal implementiert. |
| D-10 | **IPP-Everywhere-Server im Hub** (eigene Implementierung der nötigen Operationen), ein Port (8631), eine Queue pro Drucker. | Browser/OS drucken treiberlos mit korrekter Labelgröße. |
| D-11 | **PDF-Rasterung über `pdftoppm` (poppler-utils)** als Subprozess im Hub-Container. | Robust, schnell, bewährt. |
| D-12 | **Schriften als Assets im Hub** (inhaltsadressiert, SHA-256). Systemschriften werden vom Browser hochgeladen, wenn sie verwendet werden. | Server rendert identisch ohne installierte Fonts. |
| D-13 | **Auth: lokale Benutzer + Sessions, API-Keys mit Scopes, Node-Credentials.** OIDC als späterer Meilenstein. | Sofort sicher, ohne externe Abhängigkeit. |
| D-14 | **Events an das Studio per Server-Sent Events**, an Fremdsysteme per Webhooks (HMAC). | Einfach, proxy-freundlich. |
| D-15 | **KI über MCP-Server im Hub** + Assistent mit Render-Feedback-Schleife; Modell-Provider austauschbar (Default Anthropic). | Jede KI kann Etiketten entwerfen und das Ergebnis „sehen“. |
| D-16 | **Studio: React 19 + Vite + TanStack Router/Query + Zustand + Tailwind CSS + Radix UI.** UI-Sprache Deutsch (Default) und Englisch. | Verbreitet, gut für Agents. |
| D-17 | **Kein Auto-Retry bei unklarem Druckausgang.** | Keine Doppeldrucke, kein Materialverlust. |
| D-18 | **Eine Hub-Instanz** (keine Hochverfügbarkeit). | Zielgruppe Heim/Werkstatt/kleines Team. |
