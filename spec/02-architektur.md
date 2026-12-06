# 02 – Architektur

## 2.1 Überblick

```text
   Browser (Studio)      Fremdsoftware        KI-Client (MCP)      OS / Browser-Druckdialog
        │ HTTPS+SSE          │ HTTPS               │ HTTPS               │ IPP (8631) + mDNS
        └─────────┬──────────┴──────────┬──────────┴───────────┬─────────┘
                  ▼                     ▼                      ▼
   ┌───────────────────────────────── HUB (ein Container) ─────────────────────────────────┐
   │  Fastify HTTP (8080): Studio-Assets · /api/v1 · /api/v1/events (SSE) · /mcp · /node   │
   │  IPP-Server (8631)                                                                     │
   │  Module: auth · templates · assets/fonts · render · jobs/dispatcher · printers ·      │
   │          media · ledger/stats · targets · webhooks · ai · ipp · nodes                  │
   │  SQLite (WAL) /data/tagwerk.db   ·   Blob-Store /data/blobs/<sha256>                   │
   │  Sidecar: tagwerk-node (lokaler Node, verbindet sich zu ws://127.0.0.1:8080/node)     │
   └───────────────────────────────▲──────────────────────────▲────────────────────────────┘
                     WSS (ausgehend vom Node)                  │
                                   │                           │
                    ┌──── Node (Raspberry Pi) ────┐   (lokaler Node: Netzwerkdrucker
                    │ Treiber zebra-zpl (USB)      │    über TCP 9100, virtueller Drucker)
                    │ Treiber niimbot-b1 (USB/BLE) │
                    └──────────────────────────────┘
```

Grundsätze:
- Der **Hub** ist die einzige Quelle der Wahrheit und die einzige Komponente mit Geschäftslogik (Rendering, Queue, Holds, Zähler, Rechte).
- Ein **Node** ist ein austauschbares Hardware-Gateway: er meldet Drucker, Fähigkeiten, Status und Einstellungs-Schemata, führt Druck-/Einstellungsbefehle aus und meldet Ergebnisse. Er rendert nicht und entscheidet nichts fachlich.
- Der **Renderer** ist ein reines TypeScript-Paket ohne I/O, das im Browser und im Hub identisch läuft.

## 2.2 Technologie-Stack (verbindlich)

| Bereich | Wahl |
|---|---|
| Sprache Hub/Studio/Renderer | TypeScript 5.x, `strict: true`, ESM |
| Laufzeit Hub | Node.js 24 LTS |
| HTTP | Fastify 5, `@fastify/cookie`, `@fastify/static`, `@fastify/websocket`, `@fastify/multipart` |
| Validierung/Schema | **Zod 4** als Quelle; JSON-Schema-Export (für OpenAPI, MCP, LLM Structured Output, Rust-Codegen) |
| OpenAPI | aus Zod-Routenschemata generiert (`fastify-type-provider-zod` o. ä.), Datei `openapi.json` wird in CI auf Aktualität geprüft |
| DB | SQLite über `better-sqlite3`, Drizzle ORM + drizzle-kit Migrationen, WAL, `foreign_keys=ON`, `busy_timeout=5000` |
| Renderer | `canvaskit-wasm` (Skia), `yoga-layout` (WASM), `bwip-js` (Barcodes); Versionen exakt gepinnt, identische Version in Browser und Hub |
| Bildverarbeitung Hub | `sharp` (Dekodieren/Skalieren von Raster-Uploads), `pdftoppm` (poppler-utils) für PDF |
| Passwort-Hashing | Argon2id (`@node-rs/argon2`) |
| Logging | `pino` (JSON) |
| Metriken | `prom-client` |
| mDNS | `bonjour-service` |
| Studio | React 19, Vite, TanStack Router + Query, Zustand, Tailwind CSS 4, Radix UI, `i18next` |
| Tests TS | Vitest, Playwright (E2E + Pixel-Gleichheit Browser vs. Hub) |
| Node | Rust (stable, Edition 2024), tokio, `tokio-tungstenite` + rustls, `serde`/`serde_json`, `rusb` (USB), `serialport`, `btleplug` (BLE), `tracing`, `clap`, `toml` |
| Protokoll-Typen | JSON-Schemas aus Zod exportiert → Rust-Typen via `typify` (build.rs) → gemeinsame Fixtures testen beide Seiten |
| Paketmanager | pnpm 10; Cargo |
| Lint/Format | ESLint (typescript-eslint), Prettier; `cargo fmt`, `cargo clippy -D warnings` |

## 2.3 Repository-Struktur

```text
tagwerk/
├─ apps/
│  ├─ hub/                    # Fastify-Server
│  │  ├─ src/
│  │  │  ├─ main.ts           # Start, Config, Module verdrahten
│  │  │  ├─ config.ts         # Env-Config (Zod)
│  │  │  ├─ db/               # Drizzle-Schema, Migrationen
│  │  │  ├─ modules/
│  │  │  │  ├─ auth/  users/  apikeys/  nodes/  printers/  media/
│  │  │  │  ├─ templates/  assets/  render/  jobs/  ledger/  targets/
│  │  │  │  ├─ events/ (SSE)  webhooks/  ai/  mcp/  ipp/  backup/  audit/
│  │  │  └─ lib/              # Fehler, Idempotenz, Pagination, Zeit
│  │  └─ test/
│  └─ studio/                 # React-SPA, Build wird vom Hub ausgeliefert
├─ packages/
│  ├─ label-format/           # Zod-Schema tagwerk.label/1, Typen, Validierung, Bindungs-Engine, Migrationen
│  ├─ render/                 # Layout (Yoga) + Zeichnen (CanvasKit) + 1-Bit + Diagnosen; läuft in Browser & Node
│  ├─ protocol/               # Zod-Schemas Node-Protokoll + JSON-Schema-Export + Fixtures
│  ├─ api-client/             # generierter TS-Client aus openapi.json
│  └─ fonts-default/          # mitgelieferte OFL-Schriften (siehe 04)
├─ crates/
│  ├─ node/                   # Binary tagwerk-node
│  ├─ protocol/               # Rust-Typen (typify) + Fixture-Tests
│  └─ drivers/                # zebra_zpl, niimbot_b1, virtual (je ein Modul, Trait in drivers/src/lib.rs)
├─ ai-evals/                  # Evaluierungsfälle KI
├─ deploy/                    # Dockerfile hub, systemd/udev/install.sh node, compose.example.yaml
├─ docs/                      # decisions.md, Betriebsdoku
└─ spec/                      # diese Spezifikation
```

Abhängigkeitsregeln (per Lint/Test erzwungen):
- `packages/render` hängt nur von `label-format` und den drei WASM/JS-Bibliotheken ab – kein DOM-Zwang (OffscreenCanvas/Surface von CanvasKit), kein Node-Built-in.
- `apps/studio` importiert nie aus `apps/hub`; Kommunikation nur über `api-client`.
- Hub-Module kommunizieren über explizite Service-Interfaces; nur `db/` kennt Drizzle-Tabellen-Definitionen, Module bekommen Repositories.

## 2.4 Prozesse und Threads im Hub

- **HTTP-Server** (Fastify) im Haupt-Thread.
- **Render-Worker-Pool**: `worker_threads`, Größe = `min(4, CPU-Kerne)`. Jeder Worker lädt CanvasKit + Yoga + Fonts einmal (warm). Rendern blockiert nie den Event-Loop.
- **Dispatcher**: im Haupt-Thread, ereignisgetrieben (kein Polling): reagiert auf „Job bereit“, „Node verbunden“, „Drucker frei“.
- **IPP-Server**: eigener `http.Server` auf Port 8631 im selben Prozess.
- **Sidecar-Node**: Kindprozess `tagwerk-node --local`, vom Hub gestartet und überwacht (Neustart mit Backoff). Er authentifiziert sich mit einem beim Hub-Start generierten, nur im Prozess bekannten Token (Umgebungsvariable) und ist im Studio als Node „Lokal“ sichtbar.
- **Webhook-Zusteller** und **Wartung** (Aufräumen abgelaufener Sessions, Pairing-Tokens, alter Artefakte) als `setInterval`-Jobs (Wartung stündlich).

## 2.5 Haupt-Datenflüsse

### Schnelldruck / API-Druck
1. Client sendet Druckanforderung (Dokument oder Vorlage@Version + Daten + Ziel/Drucker + Kopien).
2. Hub validiert (Schema, Rechte, Felder), löst Ziel → Drucker auf, prüft Medium → ggf. **Hold**.
3. Hub vergibt Zählerwerte (atomar, in derselben Transaktion wie Job-Anlage), legt Job `queued` an.
4. Render-Worker rendert alle Etiketten zum 1-Bit-Artefakt (inkl. Software-Kalibrierung und Ausgabedrehung), speichert es im Blob-Store; Job → `ready`.
5. Dispatcher sendet Job an den Node des Druckers, sobald der Drucker frei und online ist (`job.offer`), Job → `dispatched`.
6. Node meldet `started` → `progress` (Etiketten) → Ergebnis; Hub schreibt Ledger-Einträge pro Etikett, aktualisiert Rollenbestand, sendet SSE/Webhooks.

### Vorschau
- Studio rendert **lokal** im Browser (gleicher Renderer). Nur wenn ein Fremdsystem eine Vorschau braucht, rendert der Hub (`POST /api/v1/render`).

### Einstellungen
- Studio → Hub `PUT /printers/{id}/settings` → Hub → Node `settings.apply` → Treiber setzt, liest zurück → Ergebnis → Hub speichert beobachtete Werte → Studio.

## 2.6 Konfiguration Hub (Umgebungsvariablen)

| Variable | Default | Bedeutung |
|---|---|---|
| `TAGWERK_DATA_DIR` | `/data` | DB, Blobs, Secrets |
| `TAGWERK_HTTP_PORT` | `8080` | Studio/API/Node-WS |
| `TAGWERK_IPP_PORT` | `8631` | IPP |
| `TAGWERK_PUBLIC_URL` | – | Externe Basis-URL (für Pairing-Befehle, IPP-URIs, Webhook-Absender) |
| `TAGWERK_TLS_CERT` / `TAGWERK_TLS_KEY` | – | Optional eigenes TLS (sonst Reverse-Proxy) |
| `TAGWERK_TRUST_PROXY` | `false` | X-Forwarded-* auswerten |
| `TAGWERK_LOCAL_NODE` | `true` | Sidecar-Node starten |
| `TAGWERK_MDNS` | `true` | mDNS-Ankündigung (braucht Host-Netzwerk) |
| `TAGWERK_LOG_LEVEL` | `info` | |
| `TAGWERK_AI_PROVIDER` | `none` | `anthropic` \| `openai-compatible` \| `none` |
| `TAGWERK_AI_API_KEY` / `_FILE` | – | |
| `TAGWERK_AI_MODEL` | `claude-sonnet-5-5` (bei anthropic) | |
| `TAGWERK_AI_BASE_URL` | – | für openai-compatible (z. B. OpenRouter, Ollama) |
| `TAGWERK_MAX_LABELS_PER_JOB` | `50` | Default-Hold-Grenze |
| `TAGWERK_ARTIFACT_RETENTION_DAYS` | `365` | Artefakte älterer Jobs löschen (Ledger bleibt) |
| `TAGWERK_METRICS_TOKEN` / `_FILE` | – | Bearer-Token nur für `/metrics` (für Prometheus) |
| `TAGWERK_LABELIZE_URL` | – | Basis-URL eines selbst gehosteten [labelize](https://github.com/GOODBOY008/labelize) (z. B. `http://labelize:8080`). Gesetzt ⇒ alle ZPL-Vorschauen kommen von dort (4.10); leer ⇒ es gibt keine ZPL-Vorschauen |

Alle Secrets KÖNNEN als `<NAME>_FILE` übergeben werden. Ein beim ersten Start erzeugtes `session_secret` liegt in `/data/secrets/` (Mode 0600).

## 2.7 Deployment

- **Hub**: ein Docker-Image (`linux/amd64`, `linux/arm64`) auf Basis `node:24-bookworm-slim` + `poppler-utils` + `tagwerk-node`-Binary. Läuft als Nicht-Root-Benutzer, Volume `/data`. Empfohlen `network_mode: host` (mDNS für IPP); alternativ Port-Mapping 8080/8631 ohne mDNS (IPP-URI manuell).
- **Node**: Release-Artefakte `tagwerk-node-<version>-<target>.tar.gz` für `aarch64-unknown-linux-musl`, `armv7-unknown-linux-musleabihf`, `arm-unknown-linux-musleabihf` (Pi Zero/1), `x86_64-unknown-linux-musl`; `.deb` für arm64/armhf/amd64; `install.sh` (legt Benutzer `tagwerk`, systemd-Unit, udev-Regeln an). BLE benötigt BlueZ (D-Bus); libdbus wird statisch eingebaut, daher haben auch die musl-Builds BLE (D-142).
- macOS/Windows-Node: KANN (TCP, Seriell, BLE); USB-Bulk unter Windows nicht unterstützt.
- `deploy/compose.example.yaml` mit Hub (host network) und Hinweisen; optional ein Dienst `labelize` (Image `goodboy008/labelize`, nur API: `LABELIZE_PLAYGROUND_ENABLED=false`, ohne veröffentlichten Port), auf den `TAGWERK_LABELIZE_URL` zeigt.

## 2.8 Versionierung & Kompatibilität

- API: `/api/v1`; Breaking Changes nur in `/api/v2`.
- Node-Protokoll: Feld `protocol` (Ganzzahl, Start `1`) im `hello`. Hub unterstützt aktuelle und vorherige Protokollversion; zu alte Nodes erhalten `error{code:"protocol_unsupported"}` und das Studio zeigt „Node aktualisieren“.
- Dokumentformat: `format: "tagwerk.label/1"`; spätere Versionen bringen Migrationsfunktionen in `packages/label-format/migrations`.
