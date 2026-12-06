# 08 – Treiber

## 8.1 Treiber-Schnittstelle (Rust, `crates/drivers`)

```rust
#[async_trait]
pub trait Driver: Send + Sync {
    fn name(&self) -> &'static str;                         // "zebra-zpl", "niimbot-b1", "virtual"
    async fn discover(&self, cfg: &DiscoveryConfig) -> Vec<Discovered>;
    async fn open(&self, conn: &Connection) -> Result<Box<dyn Device>, DriverError>;
}

#[async_trait]
pub trait Device: Send {
    async fn identify(&mut self) -> Result<Identity, DriverError>;        // model, serial, firmware
    fn capabilities(&self) -> Capabilities;
    fn settings_schema(&self) -> serde_json::Value;                       // JSON Schema (8.4)
    fn actions(&self) -> Vec<ActionDescriptor>;
    async fn status(&mut self) -> Result<PrinterStatus, DriverError>;
    async fn read_settings(&mut self) -> Result<SettingsSnapshot, DriverError>;
    async fn apply_settings(&mut self, values: &Map, persist: bool) -> Result<ApplyOutcome, DriverError>;
    async fn print(&mut self, job: &PrintPayload, progress: &dyn ProgressSink) -> Result<PrintOutcome, PrintError>;
    async fn run_action(&mut self, action: &str, params: &Map) -> Result<ActionOutcome, DriverError>;
}
```
- `PrintPayload` = `{ kind: Raster { dpi, pages: Vec<MonoBitmap>, sequence: Vec<usize> } | Raw { bytes }, job_settings: Map }`.
- `PrintError` trägt `labels_done`, `bytes_sent` und `safe: bool` (7.5).
- Jeder geöffnete Drucker läuft in **einem** tokio-Task (Worker) mit Befehls-Kanal; alle Geräte-I/O dieses Druckers geht durch diesen Worker.
- Ein Treiber darf nie automatisch einen Druck wiederholen, nachdem Bytes an das Gerät gingen. Verbindungsaufbau darf wiederholt werden (max. 3×, 100 ms/500 ms Backoff), solange kein Byte des Jobs geschrieben wurde.

## 8.2 Fähigkeiten

```ts
interface Capabilities {
  dpi: number;                         // 203, 300, 600
  printWidthDots: number;              // Breite des Druckkopfes
  maxLengthDots?: number;
  accepts: ("raster" | "zpl")[];
  mediaAlignment: "left" | "center";   // wie ein schmaleres Etikett relativ zum Kopf liegt (Treiber setzt Bitmap entsprechend)
  thermalTransfer: boolean;
  cutter: boolean; peeler: boolean;
  deviceConfirmation: boolean;         // kann gedruckte Etiketten am Gerät bestätigen
  statusQuery: boolean;
  odometer: boolean;
  battery: boolean;
}
```
Fähigkeiten, die nicht sicher erkannt werden, sind `false`. Der Admin kann im Studio Fähigkeiten überschreiben (z. B. „Cutter installiert“); Overrides speichert der Hub und sendet sie in `printer.attach` mit.

## 8.3 Status

```ts
interface PrinterStatus {
  state: "ready" | "printing" | "paused" | "attention" | "offline" | "unknown";
  conditions: { code: "paper_out" | "ribbon_out" | "head_open" | "paused" | "buffer_full" | "head_too_hot"
                     | "head_too_cold" | "cover_open" | "battery_low" | "communication_error" | "other";
                severity: "error" | "warning"; message?: string }[];
  batteryPercent?: number;
  odometer?: { labels?: number; lengthMm?: number };
  firmware?: string;
}
```
Vor jedem Job prüft der Treiber den Status (wenn `statusQuery`). Liegt eine `error`-Bedingung vor, wird der Job mit `job.rejected{code:"printer_offline"}` abgelehnt (Hub lässt ihn wartend; Studio zeigt die Bedingung).

## 8.4 Einstellungs-Schema

JSON Schema (Draft 2020-12, Teilmenge), Objekt mit Properties. Zusätzliche Schlüsselwörter:

| Schlüssel | Bedeutung |
|---|---|
| `x-scope` | `"device"` = wird im Gerät gesetzt und zurückgelesen; `"job"` = Hub speichert den Wert und sendet ihn bei jedem Job in `jobSettings` mit |
| `x-persistable` | Gerät kann den Wert dauerhaft speichern |
| `x-unit` | Anzeigeeinheit (`dots`, `ips`, `mm`) |
| `x-group` | Gruppierung im Formular (`Druckqualität`, `Medium`, `Position`, `Ausgabe`) |
| `x-advanced` | im Studio eingeklappt |
| `x-readonly` | nur Anzeige (z. B. nicht sicher lesbar) |

Erlaubte Typen: `integer`, `number`, `boolean`, `string` mit `enum` + `x-enumLabels`. Das Studio rendert das Formular ausschließlich aus dem Schema.

Hub-seitige Ergänzung (alle Drucker, nicht Teil des Treiberschemas): Software-Kalibrierung X/Y (mm), Ausgabedrehung, Auto-Rotate-Richtung, Etikettenlimit, Mismatch-Policy.

> In `job.offer` (07.5) wird zusätzlich `jobSettings: Record<string, unknown>` mit allen `x-scope: "job"`-Werten des Druckers übertragen.

## 8.5 Treiber `zebra-zpl`

### Verbindungen
- **USB** (Standard unter Linux): libusb, Vendor `0x0A5F`, Interface-Klasse 7 (Drucker), Bulk-OUT- und Bulk-IN-Endpunkt des Interfaces; Kernel-Treiber `usblp` wird bei Bedarf abgekoppelt. Mehrere Geräte mit gleicher VID/PID werden über die USB-Seriennummer unterschieden; ohne Seriennummer und mehrdeutig → nicht öffnen, Fehler `ambiguous_device`.
- **chardev**: `/dev/usb/lpN`, nicht-blockierendes Schreiben mit Deadline, Lesen für Statusantworten.
- **TCP**: Port 9100; eine Verbindung pro Job/Abfrage; Timeouts: Connect 3 s, Schreiben 30 s, erstes Antwort-Byte 2 s, Antwort-Ende nach 200 ms Stille, max. Antwort 64 KiB.

### Identifikation
- `~HI` → `MODELL,VERSION,DPMM,SPEICHER`; DPI aus DPMM (6→152, 8→203, 12→300, 24→600). [HW-VERIFY]
- Seriennummer: USB-Deskriptor; bei TCP `! U1 getvar "device.unique_id"` (Link-OS), sonst keine (Identität = `zebra-zpl:<host>:<port>`).
- Druckbreite: aus `^HH` (`PRINT WIDTH`) bzw. Modelltabelle (Default: 2"-Drucker 448 Dots bei 203 dpi, 4"-Drucker 832 Dots bei 203 dpi / 1248 bei 300 dpi); Admin kann überschreiben.

### Druck (Raster)
Pro Etikett-Gruppe (aufeinanderfolgende gleiche Seiten in `sequence` werden zu einer Gruppe mit `^PQ n` zusammengefasst):
```
^XA
^PW{breiteDots}
^LL{höheDots}
^LH0,0
^FO{xOffset},0^GFA,{bytes},{bytes},{stride},:Z64:{base64(zlib(data))}:{crc}
^FS
^PQ{n},0,1,Y
^XZ
```
- `xOffset`: 0 bei `mediaAlignment=left`; bei `center` `(printWidthDots − breiteDots)/2`.
- `data` = gepackte 1-Bit-Zeilen (1 = schwarz, MSB links) – entspricht dem ZPL-`^GF`-Format.
- Z64: zlib-komprimiert (RFC 1950), Base64; `crc` = CRC-16/CCITT (Polynom 0x1021, Startwert 0x0000) über den Base64-Text, 4 Hex-Großbuchstaben. [HW-VERIFY; Fallback-Setting `graphicEncoding: z64 | hex` im Schema, `x-advanced`]
- Fortschritt: nach dem vollständigen Schreiben jeder Gruppe `progress` (+n), `confirmation: transport`.
- Raw-Jobs: Bytes unverändert schreiben; Etikettenzahl wird vom Hub geschätzt; Abschluss `transport`.
- Geräteeinstellungen werden **nicht** in Druckjobs eingebettet (kein `^MT`, `^MN`, `~SD` pro Job).

### Status `~HS`
Antwort: drei Zeilen, jeweils in STX (0x02) … ETX (0x03), Felder kommagetrennt. Ausgewertete Felder [HW-VERIFY gegen ZPL-Handbuch des Modells]:
- Zeile 1: Feld 2 Papier aus (`1`), Feld 3 Pause (`1`), Feld 5 Formate im Empfangspuffer, Feld 6 Puffer voll, Feld 11 Kopf zu kalt, Feld 12 Kopf zu heiß.
- Zeile 2: Feld 3 Kopf offen, Feld 4 Farbband aus, Feld 5 Thermotransfer-Modus, Feld 9 verbleibende Etiketten im Batch.
Zusätzlich bei Link-OS-Geräten `~HQES` (Fehler-/Warnungs-Bitmasken), falls Antwort erfolgt.

### Einstellungen (Schema, `x-scope: device`, alle `x-persistable`)
| Key | Typ | ZPL setzen | Lesen aus `^HH` |
|---|---|---|---|
| `darkness` | integer 0..30 | `~SD{nn}` | `DARKNESS` |
| `printSpeed` | integer 2..14 (`x-unit: ips`, Bereich nach Modell) | `^PR{n}` | `PRINT SPEED` |
| `printMethod` | enum `direct_thermal`/`thermal_transfer` (nur wenn `thermalTransfer`) | `^MTD` / `^MTT` | `PRINT METHOD` |
| `mediaTracking` | enum `gap`/`mark`/`continuous` | `^MNY` / `^MNM` / `^MNN` | `MEDIA TYPE` + `SENSOR TYPE` |
| `printMode` | enum `tear_off`/`peel_off`/`cutter`/`rewind`/`applicator`/`kiosk` (nur installierte) | `^MMT`/`P`/`C`/`R`/`A`/`K` | `PRINT MODE` |
| `printWidth` | integer Dots | `^PW{n}` | `PRINT WIDTH` |
| `labelLength` | integer Dots (nur relevant bei endlos) | `^LL{n}` | `LABEL LENGTH` |
| `labelTop` | integer −120..120 Dots | `^LT{n}` | `LABEL TOP` |
| `leftPosition` | integer −9999..9999 Dots | `^LS{n}` | `LEFT POSITION` |
| `graphicEncoding` | enum `z64`/`hex` (`x-scope: job`, `x-advanced`) | – | – |

`^HH`-Zeilen haben die Form `<Wert><Leerraum><BEZEICHNUNG>`; Werte variieren je Firmware (z. B. `THERMAL-TRANS.`, `GAP/NOTCH`, `10.0`). Nicht eindeutig parsebare Felder werden `x-readonly` und nicht geschrieben.

**Anwenden (atomar im Worker):** 1. `^HH` lesen → 2. nur geänderte Werte senden (`~SD` einzeln, übrige in einem `^XA…^XZ`) → 3. `^HH` erneut lesen und vergleichen → 4. wenn `persist` und alles bestätigt: `^XA^JUS^XZ` → 5. erneut lesen. Ergebnis gemäß `settings.applied` (07.5). Das Studio weist vor dem dauerhaften Speichern darauf hin, dass `^JUS` **alle** aktuellen Geräteparameter speichert.

### Aktionen
| ID | ZPL | Hinweis |
|---|---|---|
| `calibrate` | `~JC` | Medienkalibrierung (verbraucht Etiketten) |
| `feed` | `~PH` | ein Etikett vorschieben |
| `config_label` | `~WC` | Konfigurationsetikett |
| `network_label` | `~WL` | nur Netzwerkmodelle |
| `pause` / `resume` | `~PP` / `~PS` | |
| `cancel_all` | `~JA` | löscht Gerätepuffer (`dangerous`) |
| `test_pattern` | Raster-Testmuster vom Node erzeugt (Rahmen 1 mm Rand, Diagonalen, Text „Tagwerk <DPI>“) | |

Odometer: `! U1 getvar "odometer.total_label_count"` bzw. `"odometer.total_print_length"` (Link-OS), sonst `odometer: false`. [HW-VERIFY]

## 8.6 Treiber `niimbot-b1`

Unterstützt ausschließlich das Modell **B1** (Modell-ID 4096). Andere Modelle (auch B1 Pro) werden abgewiesen, bis eigene Profile existieren.

### Verbindungen
- **Seriell (USB)**: 115200 Baud, 8N1. Keine automatische Port-Probe (nur explizit konfigurierte Pfade oder `[discovery] serial = true`).
- **BLE**: Scan nach Gerätenamen mit Präfix `B1` (Name `B1-<Seriennummer>`, geprüft D-143; die Seriennummer wird aus dem Namen gelesen); Schreiben/Benachrichtigung über Charakteristik `bef8d6c9-9c21-4c9e-b632-bd58c1009f9f`, Write-without-Response in Stücken der maximalen Schreibgröße, 10 ms Pause zwischen Stücken. Verbindung bleibt im Leerlauf offen; Reconnect bei Fehlern. Die Hersteller-App muss getrennt sein.

### Rahmenformat
```
55 55 | CMD | LEN | DATA[LEN] | CHK | AA AA
CHK = XOR über CMD, LEN und alle DATA-Bytes
```
Antworten haben dasselbe Format; der Decoder muss fragmentierte und zusammengefasste Lesevorgänge verarbeiten und bei falscher Prüfsumme/Trailer einen Fehler werfen. Antwort-Opcode = Anfrage + 1 (sofern nicht anders angegeben). Opcode `0x00` oder `0xDB` in einer Antwort = Befehl abgelehnt.

### Ablauf eines Druckauftrags (Werte hex)
1. Verbindung: `C1` mit Daten `01`, beim seriellen Transport mit vorangestelltem Byte `03` → Antwort `C2` (der B1 liefert `03`; jede `C2`-Antwort gilt als Erfolg, D-143) (bis 3 Versuche, 300 ms Abstand – sicher, druckt nichts).
2. `A5` → Antwort `B5`.
3. Modell: `40` mit `08` → Antwort `48`; Wert big-endian; ein Byte langer Wert wird um 8 Bit nach links geschoben. Muss `0x1000` sein.
4. Info-Abfragen `40` mit `0B`, `0D`, `0A`, `07`, `03`, `0C`, `09` (Antwort jeweils `40 + Unterbefehl`).
5. `DC` mit `04` → Antwort `D9`.
6. Dichte: `21` mit `[density 1..5]` → `31` mit `01`.
7. Etikettentyp: `23` mit `[1=Lücke, 2=Schwarzmarke, 3=endlos]` → `33` mit `01`.
8. Druckstart: `01` mit `[Gesamtseitenzahl u16 BE][00 00 00 00 00]` → Bestätigung `01`. **Ab hier ist der Job nicht mehr `safe`.**
9. Für jede Seite in `sequence`:
   - `03` mit `01` → Bestätigung;
   - Seitengröße `13` mit `[Höhe u16 BE][Breite u16 BE][00 01]` → Bestätigung;
   - Zeilen (siehe unten), 10 ms Pause zwischen Paketen;
   - Seitenende `E3` mit `01` → Bestätigung;
   - Warten auf Abschluss: wiederholt `A3` → Antwort `B3`; die ersten 2 Bytes (u16 BE) = Anzahl fertig gedruckter Seiten; warten bis ≥ bisher gesendete Seiten (Abfrage alle 300 ms, Timeout 90 s) → `progress` mit `confirmation: device`.
10. Druckende `F3` mit `01` → Bestätigung. Niemals vorzeitig beenden (schneidet Etikett ab).

### Zeilenkodierung
Breite ≤ 384 Dots (48 mm bei 203 dpi), Höhe 1..65535; Zeilen-Stride `ceil(Breite/8)`; Füllbits rechts weiß.
Aufeinanderfolgende identische Zeilen werden zusammengefasst (max. 200 Wiederholungen):
- Leere Zeile(n): Befehl `84`, Daten `[y u16 BE][wiederholungen u8]`.
- Zeile mit Inhalt: Befehl `85`, Daten `[y u16 BE][00][anzahlSchwarzerPixel: low][high][wiederholungen u8][Zeilenbytes]`. Die Pixelzählung entspricht dem „total“-Modus der Referenz niimbluelib (`[0, low, high]`); am B1 geprüft (D-143).

Fehler vor Schritt 8 → `safe=true`. Kommunikationsfehler ab Schritt 8 → `safe=false` (`unknown`), mit `labels_done` aus dem letzten Seitenzähler.

### Fähigkeiten und Einstellungen
- `dpi 203`, `printWidthDots 384`, `accepts ["raster"]`, `mediaAlignment: "center"` (der B1 führt das Etikett mittig unter den 48-mm-Kopf; ein 50-mm-Etikett verliert je 1 mm links und rechts, D-145), `deviceConfirmation: true`, `statusQuery: true` (Verbindung + Modellprüfung), `thermalTransfer: false`.
- Einstellungen (`x-scope: job`): `density` integer 1..5 (Default 3), `labelType` enum `gap`/`mark`/`continuous` (Default `gap`; der Hub setzt den Default aus dem Medienprofil der eingelegten Rolle, Benutzer kann überschreiben).
- Aktionen: `test_pattern`.

## 8.7 Treiber `virtual`

Für Entwicklung, Tests und Demos; im lokalen Sidecar immer verfügbar (Einstellung „Testdrucker anzeigen“, Default an).
- Fähigkeiten konfigurierbar über Einstellungen: `dpi` (203/300), `printWidthDots`, `accepts` (raster, zpl).
- Einstellungen (`x-scope: device`, im Node gehalten): `latencyMsPerLabel` (Default 300), `behavior` enum `ok` | `reject_offline` | `fail_before_start` | `fail_midway_unknown` | `fail_midway_safe` | `slow` (×10 Latenz) | `disconnect_midway`, `confirmation` enum `transport` | `device`, `conditions` (Mehrfachauswahl zum Simulieren von `paper_out` usw.).
- Speichert gedruckte Seiten als PNG in `<data_dir>/virtual/<name>/` (letzte 200) – nur Debug; das Studio zeigt ohnehin die Hub-Artefakte.
- Raw-ZPL wird als Textdatei abgelegt.

## 8.8 Neue Treiber hinzufügen

Ein neuer Treiber (z. B. Brother QL, Phomemo, TSPL) MUSS: das Trait implementieren, ein Einstellungs-Schema liefern, Fixtures für sein Protokoll-Encoding enthalten (Byte-genaue Golden-Tests), im Virtual-Modus testbar sein und in `docs/drivers/<name>.md` Hardware-Abnahme dokumentieren. Hub und Studio brauchen keine Änderung.
