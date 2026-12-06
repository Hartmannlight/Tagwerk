# 13 – Qualität, Tests, Performance, Betrieb

## 13.1 Teststrategie

| Ebene | Werkzeug | Inhalt |
|---|---|---|
| Unit (TS) | Vitest | Bindungs-Engine (Grammatik, Filter, Fehlerfälle), Validierung, Größenauflösung (3.8, Tabellen-Tests), Zustandsautomat (alle erlaubten/verbotenen Übergänge), Idempotenz, Ziel-Routing, Ledger/Rollen/Zähler, IPP-Kodierung, Raster-Decoder |
| Golden Images | Vitest + PNG-Vergleich | `packages/render/golden/*.json` (≥ 60 Dokumente: jedes Element, jede Fit-Option, Rotationen, Invertierung, Dither-Modi, Bindungen, Bedingungen, Kabelfähnchen, Größenkonflikte, Unicode/Emoji) → erwartete 1-Bit-PNGs bei 203 und 300 dpi. **Bit-exakter** Vergleich. Aktualisierung nur per `pnpm golden:update` mit Review der Bilddiffs |
| Cross-Env | Playwright | Dieselben Golden-Dokumente werden in Chromium, Firefox und WebKit gerendert und müssen bit-identisch zu den Node-Ergebnissen sein (R-01) |
| Barcode-Lesbarkeit | `zxing-wasm` | Alle Barcode-Goldens werden aus dem 1-Bit-Bild dekodiert und mit dem Wert verglichen |
| Protokoll | Vitest + `cargo test` | Fixtures in `packages/protocol/fixtures` werden auf beiden Seiten geparst/serialisiert; Rundreise-Gleichheit |
| Treiber | `cargo test` | Byte-genaue Golden-Tests der Encodings (Zebra-Jobs inkl. Z64/CRC, `^PQ`-Gruppierung; Niimbot-Rahmen, Prüfsumme, Zeilenkodierung, Startfolge mit simuliertem Gegenüber, fragmentierte Antworten); `~HS`/`^HH`-Parser mit echten Beispielantworten (Fixtures, sobald Hardware verfügbar) |
| Zebra-Ende-zu-Ende | TCP-Testserver im Testharness | Hub → lokaler Node → TCP-Testserver; der Testserver dekodiert `^GF…:Z64:` zurück zur Bitmap und vergleicht mit dem Artefakt |
| Hub-Integration | Vitest + echter Fastify + SQLite-Temp-DB + Node im Virtual-Modus | Druckpfade, Holds, Retry/Unknown/Reprint, Reconnect während Druck, Node-Absturz (Inflight-Marker), Rollenwechsel zwischen Anlage und Versand, Rechte je Route |
| IPP | `ipptool` (CUPS-Testsuiten `ipp-1.1.test`, `ipp-2.0.test`, `ipp-everywhere.test`) im Test-Container gegen den Test-Hub | Attribute und Druckablauf |
| E2E | Playwright | Setup → Testdrucker → Schnelldruck; Vorlage im Designer bauen (Flow + Canvas) → speichern → aus Bibliothek drucken; Serie; Hold auflösen; Node koppeln (Virtual); Rollenwechsel; API-Key anlegen und per `curl` drucken |
| KI | `ai-evals` (manuell) + MCP-Werkzeugtests (CI) | 11.5 |
| Hardware-Abnahme | Checkliste `docs/acceptance/<treiber>.md` | Alle `[HW-VERIFY]`-Punkte, Fotos der Testdrucke |

Testabdeckung ist kein Selbstzweck; Pflicht ist: jede Anforderung mit ID hat mindestens einen Test, der sie benennt (`it("QP-03 …")`).

## 13.2 CI (GitHub Actions)

Ein Workflow, Jobs parallel: `lint+typecheck` (TS), `unit` (TS), `golden+cross-env` (Playwright-Image), `rust` (fmt, clippy, test; Cross-Builds nur auf `main`/Tags), `integration` (Hub + Virtual-Node), `e2e` (nur `main` und PRs mit Label `e2e`), `openapi-check` (generierte Datei aktuell), `build-images` (nur `main`/Tags). Dauer-Ziel < 10 min für PRs. Keine weiteren Gates (SBOM, Signaturen, Provenance) bis Meilenstein M9.

## 13.3 Performance-Budgets (verbindlich, mit Benchmarks in CI geprüft, Toleranz +50 %)

Referenzhardware: Hub auf Raspberry Pi 5 (4 GB) **und** x86-Laptop; Browser Chrome auf Mittelklasse-Laptop; Node auf Raspberry Pi 3 Model A+ (D-138, statt Pi Zero 2 W).

| Vorgang | Budget (p95) |
|---|---|
| Studio: Vorschau-Update nach Tastendruck (Schnelldruck, 50×25 mm, 300 dpi) | 30 ms Laptop |
| Designer: Neu-Rendern nach Eigenschaftsänderung (Dokument mit 30 Knoten) | 50 ms |
| Designer: Ziehen eines Elements (Overlay folgt Maus) | 16 ms pro Frame (Rendering darf asynchron nachziehen) |
| Hub: Rendern eines Etiketts 50×25 mm @ 300 dpi (warmer Worker) | 25 ms Laptop / 80 ms Pi 5 |
| Hub: Serie 100 Etiketten | 2 s Pi 5 |
| `POST /print` → Antwort | 50 ms (Render asynchron) |
| `POST /print` → erstes Byte am Gerät (LAN-Node, Drucker bereit) | 300 ms |
| Kaltstart Hub bis `readyz` | 5 s Pi 5 |
| Jobliste mit 100 000 Jobs, erste Seite gefiltert | 50 ms |
| Zebra-Payload 100×150 mm @ 203 dpi (typischer Versandaufkleber) | ≤ 40 KB dank Z64 |
| Studio Erstaufruf (JS + WASM, komprimiert) | ≤ 3,5 MB; danach gecacht (Service Worker für Assets) |

Konsequenzen: Rendern nie im Request-Thread; CanvasKit/Yoga/Fonts in Workern vorgewärmt; keine Polling-Schleifen (ereignisgetrieben); SQL-Indizes laut 5.2; Barcode- und Textmess-Caches.

## 13.4 Logging und Metriken
- Logs: pino JSON (Hub), tracing (Node); Felder `reqId`, `jobId`, `printerId`, `nodeId`. Level per Env. Keine Feldwerte von Etiketten im Info-Log (nur Debug).
- Prometheus `/metrics`: `tagwerk_jobs_total{state,source}`, `tagwerk_labels_total{printer,outcome}`, `tagwerk_render_duration_seconds` (Histogramm), `tagwerk_dispatch_latency_seconds`, `tagwerk_nodes_connected`, `tagwerk_printer_up{printer}`, `tagwerk_roll_remaining{printer}`, `tagwerk_webhook_failures_total`, `tagwerk_ai_tokens_total{direction}`.
- `/healthz`: Prozess lebt. `/readyz`: DB beschreibbar, ≥ 1 Render-Worker bereit.

## 13.5 Backup, Restore, Upgrade
- `tagwerk-hub backup --out file.tar.zst`: SQLite-Online-Backup-API (konsistent im laufenden Betrieb) + `/data/blobs` + `/data/secrets` + Manifest mit Prüfsummen und Versionsnummer. Auch über Studio als Download (Admin).
- `tagwerk-hub restore --in file.tar.zst` nur bei gestopptem Hub und leerem oder per `--force` bestätigtem Datenverzeichnis; prüft Prüfsummen und weist Pfade außerhalb des Zielverzeichnisses ab.
- Upgrade: Container austauschen; Migrationen laufen beim Start (vorher automatische DB-Kopie). Downgrade nicht unterstützt (Restore aus Backup).
- Node-Upgrade: Studio zeigt veraltete Nodes; Aktualisierung per Paket/`install.sh` (kein Fern-Update in v1).

## 13.6 Releases
- Eine gemeinsame Version (SemVer) für Hub, Node, Protokoll-Paket und API-Client; Tag `vX.Y.Z` baut: Hub-Image (amd64/arm64), Node-Tarballs und `.deb`s, `install.sh`, Changelog aus Conventional Commits.
- Kompatibilität: Hub `X.Y` unterstützt Nodes `X.(Y−1)` und `X.Y` (Protokollversion entscheidet, 2.8).

## 13.7 Entwicklungsumgebung
- `pnpm dev` startet Hub (Watch), Studio (Vite, Proxy auf Hub) und einen lokalen Node im Virtual-Modus; Datenverzeichnis `./.devdata`.
- `pnpm seed` legt Beispielbenutzer, Medienprofile, Vorlagen (die Beispiele aus 11.4) und einen Testdrucker an.
- `docs/decisions.md` für Abweichungen/Ergänzungen (README-Regel 5).
