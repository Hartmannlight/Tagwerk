# 07 – Node: Pairing, Betrieb und Protokoll

## 7.1 Rolle des Nodes

Der Node ist ein **Hardware-Gateway ohne Fachlogik**:
- erkennt Geräte, meldet Fähigkeiten, Einstellungs-Schemata und Status,
- führt Druckaufträge (fertige 1-Bit-Seiten oder Raw-ZPL) aus und meldet Fortschritt/Ergebnis,
- liest/schreibt Geräteeinstellungen und führt Aktionen aus.

Er **rendert nicht**, verwaltet **keine Queue** (nur den gerade laufenden Job je Drucker), kennt **keine Medien/Zähler/Benutzer** und druckt **nie ohne Hub**.

## 7.2 Pairing

1. Admin klickt im Studio „Node hinzufügen“ → Hub erzeugt Pairing-Token `twp_<24 Byte base62>` (15 min gültig, einmalig) und zeigt:
   ```
   sudo tagwerk-node pair --hub https://labels.example.lan --token twp_… --fingerprint sha256:AB:CD:…
   ```
   (`--fingerprint` nur, wenn der Hub ein selbstsigniertes Zertifikat nutzt; Hub kennt es aus `TAGWERK_TLS_CERT`.)
2. Node ruft `POST /api/v1/nodes/pair` mit `{ pairingToken, name (Hostname), platform, version }` auf.
3. Hub antwortet `{ nodeId, credential: "twn_<32 Byte base62>" }`, speichert nur den Hash.
4. Node speichert `hub_url`, `node_id`, `credential`, `fingerprint` in `<data_dir>/credentials.toml` (Mode 0600) und beendet sich mit Hinweis `systemctl enable --now tagwerk-node`.
5. Studio zeigt den neuen Node live (SSE `node.connected`).

Entzug: Admin sperrt/löscht Node → Hub trennt die Verbindung, Credential ungültig.

## 7.3 Verbindung

- `GET /node` (WebSocket-Upgrade) auf dem HTTP-Port des Hubs, Subprotokoll `tagwerk.node.v1`, Header `Authorization: Bearer twn_…`.
- **TLS Pflicht** (`wss://`), außer `hub_url` beginnt mit `ws://` **und** `allow_insecure = true` in der Node-Config (gedacht für LAN-Tests; der lokale Sidecar nutzt `ws://127.0.0.1`). Ist ein Fingerprint gespeichert, wird das Serverzertifikat ausschließlich daran geprüft (Pinning), sonst gegen die System-CAs.
- Keepalive: WebSocket-Ping alle 15 s von beiden Seiten; Verbindung gilt nach 45 s ohne Pong als tot.
- Reconnect des Nodes: exponentiell 1 s → 30 s Maximum, ±20 % Jitter.
- Nur **eine** aktive Verbindung je Node; eine neue Verbindung schließt die alte (Close-Code 4001 `replaced`).
- Max. Nachrichtengröße 16 MiB.

## 7.4 Nachrichtenformat

**Text-Frames** (JSON):
```json
{ "t": "<typ>", "id": "<eindeutig je Sender>", "re": "<id der Anfrage, bei Antworten>", "p": { } }
```
**Binär-Frames** (Seitendaten): `[u32 BE: Länge des JSON-Headers][JSON-Header][Nutzdaten]`, Header `{ "t": "job.page", "jobId", "attemptId", "hash", "encoding": "deflate-raw" }`, Nutzdaten = deflate-raw-komprimierte gepackte 1-Bit-Zeilen (Format `MonoBitmap.data`, 04.2). Bei Raw-ZPL: `{ "t": "job.raw", …, "encoding": "identity" }` mit den ZPL-Bytes.

Alle Typen sind als Zod-Schemas in `packages/protocol` definiert, als JSON-Schema exportiert und daraus Rust-Typen generiert. Gemeinsame Fixtures (`packages/protocol/fixtures/*.json`) werden von beiden Seiten deserialisiert/serialisiert getestet.

Unbekannte Nachrichtentypen werden mit `error { code: "unknown_type" }` beantwortet und ignoriert (Vorwärtskompatibilität). Unbekannte Felder werden ignoriert.

## 7.5 Nachrichten

### Sitzung
| Typ | Richtung | Payload |
|---|---|---|
| `hello` | N→H | `{ protocol: 1, nodeVersion, platform: { os, arch, hostname }, drivers: [{ name, version }], inflight: InflightReport[] }` |
| `welcome` | H→N | `{ nodeId, hubVersion, serverTime, statusIntervalSec, printers: AttachedPrinter[] }` |
| `error` | beide | `{ code, message }` |
| `ack` | beide | `{}` mit `re` = bestätigte Nachricht |

`InflightReport = { jobId, attemptId, printerId, state: "started" | "completed" | "failed" | "unknown", labelsDone, bytesSent, safe?, confirmation? }` – alle terminalen Ergebnisse, die der Hub noch nicht mit `ack` bestätigt hat, plus ein evtl. laufender Job.

`AttachedPrinter = { printerId, driver, localId?, connection: Connection, desiredStatusIntervalSec?, capabilityOverrides?: Partial<Capabilities> /* 08.2 */ }` – Drucker, die dieser Node bedienen soll (übernommene erkannte Geräte und manuell angelegte, z. B. TCP).

```ts
type Connection =
  | { kind: "usb"; vendorId: number; productId: number; serial?: string }
  | { kind: "chardev"; path: string }                         // z. B. /dev/usb/lp0
  | { kind: "serial"; path: string; baud?: number }           // z. B. /dev/serial/by-id/…, COM5
  | { kind: "ble"; address: string }
  | { kind: "tcp"; host: string; port: number }
  | { kind: "virtual"; name: string };
```

### Geräte
| Typ | Richtung | Payload |
|---|---|---|
| `discover` | H→N | `{}` – erneuter Scan |
| `printer.discovered` | N→H | `{ localId, driver, model, serial?, connection, capabilities, settingsSchema, actions }` – auch für bereits zugeordnete Drucker nach jedem Start |
| `printer.gone` | N→H | `{ localId }` (z. B. USB abgezogen; der Node prüft kabelgebundene Geräte alle 5 s, BLE-Geräte nicht – verbundene BLE-Drucker senden keine Advertisements, D-144) |
| `printer.attach` / `printer.detach` | H→N | `AttachedPrinter` / `{ printerId }` |
| `printer.status` | N→H | `{ printerId, status: PrinterStatus, at }` – bei Änderung und spätestens alle `statusIntervalSec` (Default 30 s im Leerlauf) |
| `printer.capabilities` | N→H | `{ printerId, capabilities, settingsSchema, actions }` – wenn sich etwas ändert (z. B. nach Firmware-Abfrage) |

Der Hub ordnet `printer.discovered` über `identity_key = driver:serial` (oder `driver:connection-Adresse`, wenn keine Seriennummer existiert) einem bestehenden Drucker zu, sonst entsteht ein **nicht übernommener** Drucker (`adopted=false`), der im Studio zur Übernahme angeboten wird. Ein Drucker, der an einem anderen Node auftaucht, wechselt automatisch den Node (PRN-05), sofern der alte Node ihn nicht gleichzeitig meldet (dann Konflikt-Status im Studio).

### Druckaufträge
| Typ | Richtung | Payload |
|---|---|---|
| `job.offer` | H→N | `{ jobId, attemptId, printerId, kind: "raster" \| "raw", dpi, pages: [{ hash, widthDots, heightDots }], sequence: number[] /* Indizes in pages, in Druckreihenfolge, eine Position = ein Etikett */, mediaHint: { sensing, widthMm, lengthMm }, jobSettings: Record<string, unknown> /* alle x-scope:"job"-Einstellungen, 08.4 */ }` gefolgt von je einem Binär-Frame pro Seite |
| `job.accepted` | N→H | `{ jobId, attemptId }` – alle Seiten empfangen und geprüft (Breite ≤ Druckkopf, DPI passt) |
| `job.rejected` | N→H | `{ jobId, attemptId, code: "busy" \| "printer_offline" \| "unsupported" \| "invalid_payload" \| "not_attached", message }` |
| `job.started` | N→H | `{ jobId, attemptId }` – **unmittelbar bevor** das erste Byte an das Gerät geht; vorher ist der Inflight-Marker auf Platte geschrieben (fsync) |
| `job.progress` | N→H | `{ jobId, attemptId, labelsDone, confirmation: "transport" \| "device" }` |
| `job.completed` | N→H | `{ jobId, attemptId, labelsDone, bytesSent, confirmation }` → Hub antwortet `ack` |
| `job.failed` | N→H | `{ jobId, attemptId, labelsDone, bytesSent, safe: boolean, code, message }` → `ack`. `safe=true` nur, wenn sicher kein Etikett (weiteres) gedruckt wurde (Fehler vor dem ersten Byte bzw. Gerät bestätigt Abbruch ohne Ausdruck) |
| `job.cancel` | H→N | `{ jobId, attemptId }` |
| `job.canceled` | N→H | `{ jobId, attemptId }` – nur wenn noch nicht gestartet; sonst `job.cancel_rejected` |

Regeln:
- Ein Node nimmt je Drucker höchstens einen Job an (sonst `busy`).
- Terminale Nachrichten (`completed`, `failed`) werden wiederholt (bei jedem Reconnect im `hello.inflight`), bis ein `ack` kam; der Hub verarbeitet sie idempotent über `attemptId`.
- Der Inflight-Marker `<data_dir>/inflight/<attemptId>.json` enthält `{ jobId, attemptId, printerId, state, labelsDone, bytesSent }`, wird bei jedem Fortschritt aktualisiert (fsync max. 1×/s) und nach `ack` gelöscht. Findet der Node beim Start einen Marker mit `state = started`, meldet er `unknown` mit dem letzten `labelsDone`.
- Verliert der Node die Hub-Verbindung während eines Drucks, **druckt er den Job zu Ende** und meldet das Ergebnis nach dem Reconnect.

### Einstellungen und Aktionen
| Typ | Richtung | Payload |
|---|---|---|
| `settings.read` | H→N | `{ printerId }` |
| `settings.values` | N→H | `{ printerId, values: Record<string, unknown>, at, raw?: string }` (Antwort mit `re`) |
| `settings.apply` | H→N | `{ changeId, printerId, values, persist: boolean }` |
| `settings.applied` | N→H | `{ changeId, state: "applied" \| "partially_applied" \| "failed" \| "unknown", readback: Record<string, unknown>, persisted: "not_requested" \| "sent_verified" \| "sent_unverified" \| "failed", mismatches?: string[], error? }` |
| `action.run` | H→N | `{ actionId, printerId, action, params? }` |
| `action.result` | N→H | `{ actionId, ok: boolean, message?, data? }` |

Einstellungen, Aktionen und Druckjobs desselben Druckers werden im Node **seriell** in einem Worker pro Drucker ausgeführt. Während ein Job läuft, werden `settings.apply` und `action.run` mit `error{code:"busy"}` abgelehnt.

## 7.6 Node-Konfiguration

`/etc/tagwerk-node/node.toml`:
```toml
data_dir = "/var/lib/tagwerk-node"
log_level = "info"
allow_insecure = false

[discovery]
usb = true          # Zebra (USB-Druckerklasse), Niimbot (USB-Seriell-IDs)
serial = false      # alle seriellen Ports proben (nur explizit)
ble = false         # BLE-Scan nach Niimbot (Name-Präfix)

# optionale feste Geräte (zusätzlich zur Erkennung)
[[device]]
driver = "zebra-zpl"
connection = { kind = "chardev", path = "/dev/usb/lp0" }
```
`hub_url`/`node_id`/Credential stehen in `credentials.toml` (aus Pairing).

## 7.7 CLI

| Befehl | Zweck |
|---|---|
| `tagwerk-node pair --hub URL --token T [--fingerprint F] [--name N]` | Koppeln |
| `tagwerk-node run [--config PATH]` | Dienstbetrieb (systemd) |
| `tagwerk-node run --local --hub ws://127.0.0.1:8080/node` | Sidecar-Modus im Hub-Container; Credential aus Env `TAGWERK_NODE_LOCAL_TOKEN` |
| `tagwerk-node discover` | erkannte Geräte ausgeben (ohne Hub) |
| `tagwerk-node status` | lokale Gerätestatus ausgeben |
| `tagwerk-node test-print --device <localId> [--pattern grid\|text]` | Testmuster ohne Hub (für Inbetriebnahme) |
| `tagwerk-node check` | Konfiguration prüfen, nichts verändern |
| `tagwerk-node --version` | |

## 7.8 Laufzeit-Anforderungen Node

- Speicherbedarf im Leerlauf < 20 MB RSS; CPU im Leerlauf < 1 % auf Raspberry Pi 3 Model A+ (D-138).
- Läuft als Benutzer `tagwerk` ohne Root; Gerätezugriff per udev-Regeln (Gruppe `tagwerk`) und Gruppe `bluetooth` für BLE.
- Nur ein Prozess pro `data_dir` (Lock-Datei mit `flock`).
- Logs: `tracing` → stdout (journald), JSON optional.
