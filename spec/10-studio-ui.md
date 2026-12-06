# 10 – Studio (Weboberfläche)

React-SPA, vom Hub unter `/` ausgeliefert (gleiche Origin wie die API). Sprache Deutsch (Default) / Englisch, helles und dunkles Theme (System-Default, umschaltbar). Responsiv: Schnelldruck, Vorlagen-Formulare, Jobs und Rollenwechsel ab 360 px Breite voll nutzbar; der Designer ist für ≥ 1024 px ausgelegt (auf kleineren Bildschirmen nur Ansicht + Feldwerte).

## 10.1 Navigation und Routen

| Route | Seite | Rollen |
|---|---|---|
| `/setup` | Ersteinrichtung | – |
| `/login` | Anmeldung | – |
| `/` | **Schnelldruck** (Startseite) | alle |
| `/templates` | Vorlagenbibliothek | alle |
| `/templates/:id` | Vorlage: Vorschau-Matrix, Druckformular, Versionen, Feldvertrag, Nutzung | alle (Bearbeiten: designer) |
| `/designer/new`, `/designer/:id` | Designer | designer, admin |
| `/jobs`, `/jobs/:id` | Aufträge | alle (eigene/alle je Recht) |
| `/printers`, `/printers/:id` | Drucker | alle sehen, admin ändert |
| `/media` | Medienprofile und Rollen | admin; Rollenwechsel auch operator |
| `/stats` | Statistik | admin, designer, operator |
| `/admin/*` | Benutzer, API-Keys, Webhooks, Nodes, Ziele, Zähler, Schriften, Einstellungen, Audit, Backup | admin |
| `/kiosk/:printerId` | Kiosk-Schnelldruck ohne Navigation | kiosk |

Desktop: linke Seitenleiste; Mobil: untere Tab-Leiste (Drucken, Vorlagen, Aufträge, Drucker, Mehr). Oben rechts: Status-Chip des Standarddruckers (Farbe = Zustand, Tooltip = Rolle + Restbestand), Benutzer-Menü.

**Befehlspalette** (`Strg/⌘+K`) überall: Vorlagen suchen und drucken, Drucker wechseln, Rolle wechseln, „Neue Vorlage“, Navigation.

Echtzeit: eine SSE-Verbindung pro Tab (`/api/v1/events`), aktualisiert TanStack-Query-Caches gezielt.

## 10.2 Schnelldruck (`/`)

Aufbau (Desktop zweispaltig, mobil gestapelt):
1. **Druckerleiste:** Drucker-Auswahl (zuletzt genutzt, merkt sich pro Benutzer serverseitig), eingelegte Rolle mit Maßen und Restbalken, Status. Klick auf Rolle → Rollenwechsel-Dialog.
2. **Format-Leiste:** Schnellformate (3.9) als Icon-Buttons; zuletzt genutzte Vorlagen als Chips; „Vorlage…“ öffnet Suche.
3. **Eingabe:** großes mehrzeiliges Textfeld (Autofokus). Bei Formaten mit mehreren Feldern: kompaktes Formular aus den Feldern. Bilder per Einfügen/Drop/Dateiwahl (ersetzt Inhalt im Bildformat bzw. wechselt automatisch zu `qf-image`). Eine eingefügte URL schlägt „Als QR?“ vor.
4. **Vorschau:** Etikett in echter Proportion auf Medienfarbe mit Eckenradius; Umschalter „Druckansicht (1-Bit)“; Zoom; bei Serien Blättern. Diagnosen als Hinweiszeile unter der Vorschau.
5. **Werkzeuge:** fett, Ausrichtung (links/mitte/rechts), Rahmen, invertiert, Schrift (Liste: Inter, Mono, zuletzt genutzte), „+ Datum“, „+ Zähler“ (Auswahl benannter Zähler), Kopien (Stepper).
6. **Drucken-Button** (`Enter`; bei mehrzeiligem Text `Strg+Enter`). Toast mit Job-Fortschritt und Link. Bei Hold: Dialog direkt hier (z. B. „Vorlage 50×25, eingelegt 40×30 – Einpassen / Füllen / Abbrechen“).
7. **Serie:** Aufklappbereich „Serie“: Modus *Bereich* (Präfix, Start, Ende, Schritt, Stellen) oder *Tabelle* (Einfügen aus Excel/CSV, Spaltenzuordnung zu Feldern, erste Zeile = Überschrift erkennbar). Anzeige „N Etiketten“; Druck erfordert Bestätigung ab 10.
8. **Verlauf** (Seitenleiste/Schublade): letzte Schnelldrucke mit Miniatur (Artefakt), „erneut drucken“ (identisch), „bearbeiten“ (lädt Dokument + Daten).
9. **„Als Vorlage speichern“:** Dialog mit Name, Tags; markierbare Texte werden zu Feldern (Vorschlag: Inhalte des Textfelds → Feld `text`).

Die Schnelldruck-Gestaltung ist intern ein `LabelDocument` (Schnellformat-Vorlage + Daten bzw. modifiziertes Dokument) – kein Sonderformat.

## 10.3 Vorlagenbibliothek (`/templates`)

- Kartenraster: Vorschaubild, Name, Tags, Größen-Badge („flexibel“ oder „50×25“), Favoritenstern, zuletzt gedruckt.
- Filter: Suche (Name, Beschreibung, Tags, ID), Tags, nur Favoriten, Archiv, passend zur eingelegten Rolle des gewählten Druckers.
- Sortierung: Name, zuletzt geändert, meistgedruckt.
- Kartenaktionen: Drucken (öffnet Druckformular), Bearbeiten, Duplizieren, Exportieren, Archivieren.
- Import per Drag & Drop einer `.tagwerk.json`.

**Vorlagendetail (`/templates/:id`):**
- Tab *Drucken*: Formular aus `fields` (Typ → Eingabe: Text, Textarea, Zahl, Checkbox, Datum, Auswahl, Bild-Upload, Tabelle), Pflichtfelder markiert, Validierung live; Vorschau live auf dem gewählten Drucker/Medium; Kopien; Serienmodus wie 10.2.
- Tab *Vorschau-Matrix*: dieselben Beispieldaten auf allen empfohlenen Medienprofilen und frei wählbaren Größen nebeneinander.
- Tab *Versionen*: Liste mit Änderungsnotiz, Autor, Vertragsänderung-Markierung; Diff der Felder; Version wiederherstellen (= neue Version).
- Tab *Integration*: Feldvertrag (Tabelle + JSON-Schema), Beispiel-`curl`, Nutzung durch API-Keys/Ziele (letzte 90 Tage).

## 10.4 Designer (`/designer/:id`)

### Layout
- **Oben:** Name, Speichern (`Strg+S`, Dialog für Änderungsnotiz bei Vertragsänderung), Undo/Redo, Einfügen-Menü, Zoom, „Druckansicht“, Vorschau-Medium (Profile, Presets, frei), Testdruck, KI-Assistent.
- **Links (Tabs):** *Ebenen* (Baum mit Drag & Drop, Sichtbarkeit, Sperren, Umbenennen), *Felder* (Liste, anlegen/bearbeiten, Beispielwert), *Bausteine* (einfügen), *Assets* (Bilder, Schriften).
- **Mitte:** Arbeitsfläche – echtes Rendering (CanvasKit in einem Web Worker, `OffscreenCanvas`, Ergebnis als `ImageBitmap`) plus SVG-Overlay für Auswahl, Griffe, Hilfslinien, Abstände, Rahmen-Umrisse (gestrichelt), Druckbereichsgrenze und Diagnosen-Markierungen.
- **Rechts:** Inspektor des ausgewählten Knotens; häufige Eigenschaften oben, seltene unter „Mehr“.
- **Unten:** Diagnosen-Leiste (Klick wählt Knoten), Beispieldaten-Umschalter (Beispielwerte / leere Werte / eigene Testdaten).

### Größe
Dokument-Panel (nichts ausgewählt): `fixed` vs. `flexible`, Designgröße, Min/Max, Ausrichtung, Auto-Länge (endlos), empfohlene Medienprofile.

### Bearbeiten in `absolute`-Rahmen (Canvas-Modus)
- Ziehen, Größe ändern (8 Griffe, Shift = proportional, Alt = vom Zentrum), Drehen (Griff, Shift = 15°-Schritte).
- Einrasten (an/aus, Alt hält temporär aus): Raster (Default 0,5 mm, einstellbar), Rahmenkanten/-mitte, Kanten/Mitten anderer Elemente; intelligente Hilfslinien und Abstandsanzeigen.
- Pfeiltasten verschieben 0,1 mm, mit Shift 1 mm.
- Mehrfachauswahl (Shift-Klick, Lasso); Ausrichten/Verteilen; Gruppieren `Strg+G` (erzeugt `absolute`-Rahmen), Lösen `Strg+Shift+G`; Ebenenreihenfolge `Strg+]`/`Strg+[`.
- Positionsangaben im Inspektor in mm oder %, mit Anker-Auswahl (9-Punkt-Widget).

### Bearbeiten in `flow`-Rahmen
- Kinder per Drag im Canvas oder Baum umsortieren (Einfügemarke).
- Inspektor des Rahmens: Richtung, Abstand, Ausrichtung, Verteilung, Umbruch, Trennlinien, Innenabstand.
- Inspektor des Kindes: „Füllen“ (grow), feste Größe (basis), Min/Max, Seitenverhältnis, Ausrichtung selbst.
- Element aus einem Flow-Rahmen in einen Absolute-Rahmen ziehen konvertiert die Platzierung (aktuelle Geometrie → `box`) und umgekehrt (`box` → `flex` mit `basis` = aktuelle Größe).
- Rahmen-Modus umschalten (Flow ↔ Absolute) konvertiert die Kinder entsprechend (Geometrie bleibt optisch erhalten).

### Text
- Doppelklick = Inline-Bearbeitung (Overlay-Editor auf der Box; Vorschau aktualisiert live).
- `{{` öffnet Autovervollständigung (Felder, eingebaute Variablen, Filter); unbekannte Referenzen rot unterstrichen.
- „Neues Feld aus Auswahl“: markierten Text in ein Feld umwandeln.
- Schriftwahl: mitgelieferte, hochgeladene und **lokale Systemschriften** (Local Font Access API, Berechtigungsanfrage beim ersten Öffnen der Liste); Vorschau jeder Schrift im Namen.

### Weitere Elemente
- Barcode: Symbologie, Wert (mit Bindungen), Fehlerkorrektur, Ruhezone, Klartext; Anzeige der tatsächlichen Modulgröße in Dots und mm.
- Bild: Upload/Einfügen, Einpassung, Dither-Modus mit Live-Vorschau, Helligkeit/Kontrast, invertieren; Bindung an Bild-Feld.
- SVG-Import: wird in `path`-/`shape`-Knoten umgewandelt (unterstützt: `path`, `rect`, `circle`, `ellipse`, `line`, `polyline`, `polygon`, `g` mit Transformationen; nur schwarz/weiß/keine Füllung). Nicht Unterstütztes → Rasterbild mit Hinweis.
- Kabelfähnchen: Assistent (Kabeldurchmesser, Wickelachse) mit Schemazeichnung.

### Zustand, Undo, Autosave
- Editor-Zustand in Zustand-Store; jede Änderung als Immer-Patch → Undo/Redo unbegrenzt innerhalb der Sitzung; Zusammenfassung kontinuierlicher Gesten (ein Drag = ein Schritt).
- Autosave des Entwurfs (`/api/v1/drafts/…`) 2 s nach der letzten Änderung; beim Öffnen wird ein neuerer Entwurf zur Wiederherstellung angeboten.
- Mehrere Tabs/Benutzer: Speichern mit `expectedVersion`; Konflikt → Dialog (Überschreiben als neue Version / eigene Kopie / verwerfen).

### Tastaturkürzel
`Strg+Z`/`Strg+Shift+Z`/`Strg+Y`, `Strg+S`, `Strg+C/V/X/D` (duplizieren), `Entf`, `Strg+G`, `Strg+Shift+G`, `Strg+A`, `Esc` (Auswahl aufheben/Werkzeug zurück), `V` (Auswahl), `T` (Text), `B` (Barcode), `I` (Bild), `R` (Rechteck), `E` (Ellipse), `L` (Linie), `F` (Rahmen), `Strg+0` (Zoom einpassen), `Strg+1` (100 % = 1 mm ≙ physische Größe nach Bildschirm-DPI-Kalibrierung), `Strg+P` (Testdruck), `Strg+K` (Palette). Werkzeugtasten nur ohne fokussiertes Eingabefeld.

## 10.5 Aufträge (`/jobs`)
- Oben **„Braucht Aufmerksamkeit“**: gehaltene Jobs (Grund in Klartext, Buttons je Grund: Einpassen/Füllen/Trotzdem drucken/Verwerfen), unklare Jobs (`unknown`: Erklärung „Der Drucker hat möglicherweise gedruckt. Bitte am Gerät prüfen.“, Etiketten-Miniaturen, Nachdruck-Dialog mit Auswahl ab welchem Etikett), fehlgeschlagene Jobs (Wiederholen).
- Liste mit Filtern (Zustand, Drucker, Quelle, Vorlage, Benutzer, Zeitraum), Live-Fortschritt.
- Detail: Zeitachse der Zustände und Versuche, Diagnosen, alle Etiketten als Bilder, Daten (bei Berechtigung), Aktionen.

## 10.6 Drucker (`/printers`)
- Karten: Name, Ort, Node, Zustand mit Bedingungen, eingelegte Rolle + Restbalken, wartende Jobs, Systemdrucker-Badge.
- Banner „Neue Drucker gefunden“ → Übernehmen (Name, Ort, Medienprofil der eingelegten Rolle wählen).
- „Drucker hinzufügen“: Assistent: (a) Node koppeln (Pairing-Befehl anzeigen), (b) Netzwerkdrucker (IP/Port am lokalen Node), (c) Testdrucker.
- **Detail-Tabs:**
  - *Übersicht*: Status, Bedingungen, Rolle wechseln, Queue pausieren/fortsetzen, letzte Jobs, Hardware- vs. Tagwerk-Zähler.
  - *Einstellungen*: generiertes Formular aus Schema (Gruppen, „Erweitert“ eingeklappt), Button „Vom Gerät lesen“ (zeigt Zeitstempel), „Anwenden“ mit Checkbox „Dauerhaft im Gerät speichern“ (mit Hinweis zu `^JUS` bei Zebra); Ergebnis je Feld (bestätigt/abweichend).
  - *Kalibrierung*: Software-Versatz X/Y mit Testdruck eines Kalibriermusters (mm-Lineale an allen Rändern, Mittelkreuz); Nutzer liest Versatz ab und trägt ihn ein; Ausgabedrehung; Auto-Rotate-Richtung.
  - *Aktionen*: aus Treiber-`actions`, gefährliche mit Bestätigung.
  - *Systemdrucker*: IPP-Freigabe (9.8).
  - *Erweitert*: Fähigkeiten-Overrides, Etikettenlimit, Mismatch-Policy, Node-Zuordnung, Identität.

## 10.7 Medien (`/media`)
- Profile: Tabelle + Formular (MED-01) mit maßstäblicher Skizze (Breite, Länge, Lücke, Ecken).
- Rollen: Tabelle (Profil, Bezeichnung, Bestand, Status, Drucker), „Neue Rolle“, „Einlegen in…“.
- Rollenwechsel-Dialog (auch vom Drucker/Schnelldruck aus): vorhandene Lagerrolle wählen oder neue anlegen (Profil, Menge vorausgefüllt aus Profil), alte Rolle → Lager oder leer.

## 10.8 Statistik (`/stats`)
Zeitraumwahl; Kennzahlen (Etiketten gesamt, unklar, Ø/Tag); Balkendiagramm je Tag; Aufschlüsselung nach Drucker/Vorlage/Rolle/Benutzer/API-Key/Quelle; Rollenprognose („leer in ~12 Tagen“); CSV-Export.

## 10.9 Verwaltung (`/admin`)
Benutzer (anlegen, Rolle, deaktivieren, Passwort zurücksetzen), API-Keys (Scopes, Druckerbeschränkung, Ablauf; Token nur einmal anzeigen), Webhooks (Events, Test, Zustellprotokoll), Nodes (Pairing, Status, Version, sperren), Ziele, Zähler, Schriften (Liste, Upload, Lizenzhinweis), Einstellungen (Hub-Name, Zeitzone, Sprache, Limits, Remote-Bilder, KI-Provider-Status, Testdrucker anzeigen), Audit-Log, Backup-Download.

## 10.10 Kiosk (`/kiosk/:printerId`)
Vollbild-Schnelldruck für ein festes Gerät (z. B. Tablet an der Werkbank): große Bedienelemente, nur freigegebene Schnellformate/Vorlagen, keine Navigation; Verlassen nur mit Abmelden.

## 10.11 Ersteinrichtung (`/setup`)
1. Admin-Konto, 2. Hub-Name, Sprache, Zeitzone, 3. „Ersten Drucker hinzufügen“ (Testdrucker / Netzwerkdrucker / Node koppeln / später), 4. Medienprofil für diesen Drucker (Presets: 50×25, 40×30, 57×32, 62×29, 100×150, 50×30 B1, 40×12 B1) → Startseite Schnelldruck.

## 10.12 Qualität
- Alle interaktiven Elemente per Tastatur erreichbar, Radix-Primitives für Dialoge/Menüs, sichtbarer Fokus, Kontrast WCAG AA.
- Leere Zustände erklären den nächsten Schritt („Noch kein Drucker – Testdrucker hinzufügen“).
- Fehlermeldungen aus `problem+json` in Klartext mit Handlungsvorschlag.
- Keine Geheimnisse im Browser-Speicher; `localStorage` nur für UI-Präferenzen (Zoom, eingeklappte Panels).
