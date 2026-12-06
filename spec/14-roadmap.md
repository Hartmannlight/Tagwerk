# 14 – Roadmap

Jeder Meilenstein ist ein **vertikaler Schnitt**, der für sich nutzbar ist. Ein Meilenstein ist fertig, wenn alle Abnahmekriterien automatisiert (oder bei `[HW]` per Checkliste) nachgewiesen sind. Reihenfolge ist verbindlich; innerhalb eines Meilensteins können Pakete parallel bearbeitet werden (die Pakete sind so geschnitten, dass sie sich kaum überschneiden).

## M0 – Fundament
Pakete: Monorepo-Gerüst (pnpm, Cargo, Lint, CI-Skelett) · `label-format` (Zod-Schemas, Validierung, Bindungs-Engine, Größenauflösung) · `render` (CanvasKit + Yoga + Text + Shapes + Bilder + Barcodes + 1-Bit) · Golden-Test-Infrastruktur inkl. Cross-Env.
Abnahme:
- Alle Typen aus 03 als Zod-Schemas, JSON-Schema-Export, Beispiel 3.10 validiert.
- Bindungs-Grammatik und alle Filter getestet.
- ≥ 40 Golden-Dokumente bit-identisch in Node, Chromium, Firefox, WebKit.
- Barcode-Goldens per zxing lesbar.
- Budget „Rendern 50×25 @ 300 dpi“ eingehalten (Laptop).

## M1 – Schnelldruck auf dem Testdrucker
Pakete: Hub-Grundgerüst (Config, DB, Migrationen, Setup, Login, Sessions, Rollen admin/operator) · Jobs (Zustandsautomat, Render-Worker, Artefakte, Ledger) · Node-Grundgerüst (Rust, Protokoll, Sidecar-Modus) + Treiber `virtual` · Studio-Grundgerüst + Schnelldruck (Text, Schnellformate, Vorschau, Kopien, Verlauf) · SSE.
Abnahme:
- Frische Installation per `docker run` → Setup im Browser → Testdrucker → Text tippen → Drucken → Job `completed`, Ledger-Eintrag, Verlauf zeigt Artefakt.
- Zustandsautomat inkl. `failed`/`unknown`/Retry/Reprint mit Virtual-Behaviors getestet; Node-Neustart während Druck führt zu `unknown`.
- Vorschau-Budget im Schnelldruck eingehalten.

## M2 – Zebra im Netzwerk und an USB, Medien
Pakete: Treiber `zebra-zpl` (TCP, USB, chardev; Status; Druck mit Z64) · Medienprofile/Rollen/Rollenwechsel/Bestandszählung · Holds `media_mismatch`/`label_limit` + Studio-Dialoge · Drucker-Übernahme · manuelle Netzwerkdrucker am lokalen Node.
Abnahme:
- TCP-Testserver-E2E bit-identisch (Z64 dekodiert = Artefakt).
- `[HW]` Zebra über TCP und USB: Testmuster, Schnelldruck, Serie mit `^PQ`, Papier-aus wird als Bedingung angezeigt und Job wartet; Z64/CRC bestätigt oder Fallback `hex` dokumentiert.
- Rollenbestand sinkt korrekt; Warnung bei Schwelle.

## M3 – Satellit (Node auf dem Pi)
Pakete: Pairing (Studio + CLI + API) · TLS/Pinning · Reconnect/Inflight · Discovery/Identität/Umzug zwischen Nodes · Pakete (`.deb`, Tarballs, `install.sh`, systemd, udev) · Node-Verwaltung im Studio.
Abnahme:
- `[HW]` Pi 3 Model A+ (D-138) mit USB-Zebra: koppeln in < 2 min nach Anleitung; Netztrennung während Druck → Job wird nach Reconnect korrekt abgeschlossen bzw. `unknown`.
- Drucker vom Pi an den lokalen Node (TCP) umgezogen → Historie/Zähler bleiben.
- Node-Ressourcenbudget (7.8) eingehalten.

## M4 – Geräteeinstellungen und Kalibrierung
Pakete: Einstellungs-Schema-Formular im Studio · Zebra `settings.read/apply` inkl. `^JUS`-Ablauf · Aktionen · Software-Kalibrierung + Kalibriermuster · Ausgabedrehung · Fähigkeiten-Overrides.
Abnahme:
- `[HW]` Thermotransfer/Direktthermo, Schwärzung, Geschwindigkeit, `^LS`/`^LT`, Druckmodus werden gesetzt, zurückgelesen und (optional) dauerhaft gespeichert; Ergebniszustände korrekt.
- Software-Versatz verschiebt den Druck messbar um den eingestellten Wert (± 1 Dot).

## M5 – Niimbot B1
Pakete: Treiber `niimbot-b1` (seriell + BLE), Job-Settings (Dichte, Etikettentyp), Gerätebestätigung, BLE-Discovery.
Abnahme:
- Protokoll-Goldens grün.
- `[HW]` B1 über USB und BLE: Schnelldruck, Serie, Seitenzähler-Bestätigung (`confirmation: device`), Abbruch der Verbindung mitten im Job → `unknown`; alle `[HW-VERIFY]`-Punkte aus 8.6 geklärt und Spezifikation aktualisiert.

## M6 – Systemdrucker (IPP)
Pakete: IPP-Kodierung/Operationen · Attribute · PWG/URF-Decoder · PDF-Rasterung · mDNS · Studio-Freigabe + OS-Anleitungen · Zugriffsmodi.
Abnahme:
- `ipptool`-Tests grün.
- `[HW]`/manuell: Druck aus Chrome (Windows 11 und macOS) auf Zebra und B1 – Druckvorschau zeigt Etikettgröße der eingelegten Rolle; nach Rollenwechsel neue Größe ohne Neuinstallation (ggf. nach Neuöffnen des Dialogs).
- 40-seitiges PDF erzeugt Hold `label_limit`.

## M7 – Designer und Vorlagen
Pakete: Designer (Flow + Canvas, Inspektor, Ebenen, Inline-Text, Undo/Redo, Autosave, Diagnosen) · Schriften (Upload, Local Font Access, Registry) · Vorlagen (Versionen, Vertrags-Hash, Bibliothek, Detail, Druckformular, Serien aus Tabelle) · Bausteine · Kabelfähnchen-Assistent · Import/Export · Rolle designer.
Abnahme:
- E2E: Inventar-Vorlage (3.10) im Designer nachbauen, speichern, auf 50×25 und 62×29 drucken (Vorschau-Matrix korrekt).
- Canvas-Etikett mit lokaler Systemschrift gestalten, speichern, im **anderen Browser ohne die Schrift** öffnen und bit-identisch drucken.
- Vertragsänderung wird beim Speichern gewarnt.
- Designer-Budgets eingehalten.

## M8 – Integration und KI
Pakete: API-Keys/Scopes · Ziele · Webhooks · `/render` (PNG/PDF) · `/templates/{id}/fields` · generierter TS-Client · Raw-ZPL · MCP-Server · Assistent (Entwurf, Selbstkontrolle, Referenzbild) · `ai/fill`, `ai/quick` · Eval-Suite.
Abnahme:
- Beispiel 6.6 funktioniert inkl. Webhook mit gültiger Signatur; Idempotenz-Konflikt liefert 409.
- MCP: ein MCP-Client listet Vorlagen, rendert eine Vorschau (Bild sichtbar), legt Vorlage an, druckt (Hold zur Bestätigung).
- Eval-Bericht mit Bestehensquote ≥ 80 % für die deterministischen Prüfungen mit dem Default-Modell.

## M9 – Feinschliff und Produktreife
Pakete: Statistikseite · Kiosk · Benutzerverwaltung komplett (designer/kiosk) · Audit-UI · Backup/Restore (CLI + Studio) · OIDC · Release-Pipeline (Images, Pakete, Changelog; danach SBOM/Signatur) · Doku (`docs/`: Installation, Betrieb, Treiber, API-Beispiele).
Abnahme:
- Backup → Neuinstallation → Restore: Vorlagen, Jobs, Artefakte, Zähler, Drucker, Node-Credentials funktionieren unverändert.
- Alle Anforderungs-IDs aus 01 haben referenzierende Tests oder Checklisten-Einträge.

## Später (nicht in v1 geplant)
Native ZPL-Elemente als Optimierung · weitere Treiber (Brother QL, Phomemo, TSPL, weitere Niimbot) · Offline-Druck am Node ohne Hub · Mehrsprachige Vorlagen · Postgres · Fern-Update der Nodes · Etiketten-Bogen-Druck auf A4-Laserdruckern (PDF-Export existiert bereits über `/render?format=pdf`).
