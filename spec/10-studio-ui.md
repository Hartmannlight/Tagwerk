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

Umsetzungsstand (D-166): Ziele, API-Keys und Webhooks liegen unter `/integrations` (Reiter), Backup unter `/system`, Nodes unter `/nodes`; der Menüpunkt der Startseite heißt „Schnelldruck“.
| `/kiosk/:printerId` | Kiosk-Schnelldruck ohne Navigation | kiosk |

Desktop: linke Seitenleiste; Mobil: untere Tab-Leiste (Drucken, Vorlagen, Aufträge, Drucker, Mehr). Oben rechts: Status-Chip des Standarddruckers (Farbe = Zustand, Tooltip = Rolle + Restbestand), Benutzer-Menü.

**Befehlspalette** (`Strg/⌘+K`) überall: Vorlagen suchen und drucken, Drucker wechseln, Rolle wechseln, „Neue Vorlage“, Navigation.

Echtzeit: eine SSE-Verbindung pro Tab (`/api/v1/events`), aktualisiert TanStack-Query-Caches gezielt.

## 10.2 Schnelldruck (`/`)

Aufbau (Desktop dreispaltig unter der Druckerleiste: *Was drucken?* | *Inhalt* | *Vorschau + Drucken + zuletzt gedruckt*; mobil gestapelt – D-167):
1. **Druckerleiste:** Drucker-Auswahl (zuletzt genutzt, merkt sich pro Benutzer serverseitig), eingelegte Rolle mit Maßen und Restbalken, Status. Klick auf Rolle → Rollenwechsel-Dialog.
2. **„Was drucken?“** (D-167): eine Liste mit Suche – Schnellformate (3.9) als Kacheln, darunter „Meine Vorlagen“ mit Vorschaubild (passend zur eingelegten Rolle zuerst, dann Favoriten und meistgedruckte; ohne Suche höchstens 8), Links „Alle Vorlagen“ und „Vorlage gestalten“. Eine gewählte Vorlage wird direkt hier ausgefüllt (Formular aus ihren Feldern mit Standardwerten) und gedruckt; Serie/Tabelle über den Link zur Vorlagenseite. Beim Kabelfähnchen zusätzlich: Text um 90° drehen, zweite Seite auf dem Kopf (Standard) oder aufrecht; das Textfeld ist mehrzeilig.
3. **Eingabe:** großes mehrzeiliges Textfeld (Autofokus). Bei Formaten mit mehreren Feldern: kompaktes Formular aus den Feldern. Bilder per Einfügen/Drop/Dateiwahl (ersetzt Inhalt im Bildformat bzw. wechselt automatisch zu `qf-image`). Eine eingefügte URL schlägt „Als QR?“ vor.
4. **Vorschau:** Etikett in echter Proportion auf Medienfarbe mit Eckenradius; Umschalter „Druckansicht (1-Bit)“; Zoom; bei Serien Blättern. Diagnosen als Hinweiszeile unter der Vorschau.
5. **Werkzeuge:** fett, Ausrichtung (links/mitte/rechts), Rahmen, invertiert, Schrift (Liste: Inter, Mono, zuletzt genutzte), „+ Datum“, „+ Zähler“ (Auswahl benannter Zähler), Kopien (Stepper).
6. **Drucken-Button** (`Enter`; bei mehrzeiligem Text `Strg+Enter`). Toast mit Job-Fortschritt und Link. Bei Hold: Dialog direkt hier (z. B. „Vorlage 50×25, eingelegt 40×30 – Einpassen / Füllen / Abbrechen“).
7. **Serie:** Aufklappbereich „Serie“: Modus *Bereich* (Präfix, Start, Ende, Schritt, Stellen) oder *Tabelle* (Einfügen aus Excel/CSV, Spaltenzuordnung zu Feldern, erste Zeile = Überschrift erkennbar). Anzeige „N Etiketten“; Druck erfordert Bestätigung ab 10.
8. **Verlauf** (rechte Spalte unter dem Drucken-Button, „Zuletzt gedruckt“, 4 Einträge, „Mehr anzeigen“): letzte Schnelldrucke mit Miniatur (Artefakt), „erneut drucken“ (identisch), „bearbeiten“ (lädt Dokument + Daten).
9. **„Als Vorlage speichern“:** Dialog mit Name, Tags; markierbare Texte werden zu Feldern (Vorschlag: Inhalte des Textfelds → Feld `text`).

Die Schnelldruck-Gestaltung ist intern ein `LabelDocument` (Schnellformat-Vorlage + Daten bzw. modifiziertes Dokument) – kein Sonderformat.

## 10.3 Vorlagenbibliothek (`/templates`)

- Kartenraster: Vorschaubild, Name, Tags, Größen-Badge („flexibel“ oder „50×25“), Favoritenstern, zuletzt gedruckt.
- Filter: Suche (Name, Beschreibung, Tags, ID), Tags, nur Favoriten, Archiv, passend zur eingelegten Rolle des gewählten Druckers.
- Sortierung: Name, zuletzt geändert, meistgedruckt.
- Kartenaktionen: Drucken (öffnet Druckformular), Bearbeiten, Duplizieren, Exportieren, Archivieren.
- Import per Drag & Drop einer `.tagwerk.json`.

**Vorlagendetail (`/templates/:id`):**
- Tab *Drucken*: Formular aus `fields` (Typ → Eingabe: Text, Textarea, Zahl, Checkbox, Datum, Auswahl, Bild-Upload, Tabelle, Liste – Zeilen mit einer Spalte je Element-Feld, „+ Eintrag“, Entfernen, „Aus Tabelle einfügen“ (D-171)), Pflichtfelder markiert, Validierung live; Vorschau live auf dem gewählten Drucker/Medium; Kopien; Serienmodus wie 10.2.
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
- Inspektor des Kindes: „Füllen“ (grow); feste Größe (basis), Min/Max, Seitenverhältnis, Ausrichtung selbst unter „Erweitert“.
- **Aufteilen** (D-166): Werkzeugleiste „In 2/3 Spalten“, „In 2/3 Zeilen“, „2 × 2 Raster“ für die Auswahl (ohne Auswahl: die Seite). Ein leerer Rahmen bzw. die Wurzel erhält gleich große leere Zellen (Inhalt der Wurzel wandert in die erste Zelle); jedes andere Element bekommt eine eigene Zelle und wird mit leeren Zellen in einen neuen Flow-Rahmen gepackt (D-167), damit das Raster stehen bleibt, wenn es ausgeblendet wird. Leere Zellen sind im Canvas markiert („+ leer“); ist eine ausgewählt, bietet der Inspektor „Inhalt einfügen“: Text, Feld, QR-Code, Strichcode, Bild (legt Bild-Feld an), Linie.
- Klick im Canvas wählt bevorzugt Inhalte (Text, Code, Bild …) statt Rahmen; nur ein Klick auf freie Fläche wählt die Zelle (D-168).
- **Trennlinien ziehen** (D-167): Zwischen zwei benachbarten Zellen, die sich den Platz über `grow` teilen (`basis` 0), liegt eine ziehbare Linie; Ziehen verteilt die `grow`-Werte der beiden neu (Summe bleibt), rastet in 5-%-Schritten ein (Alt: frei), mindestens 5 % je Zelle, Anzeige „60 % | 40 %“.
- Ein im Editor ausgeblendetes Element (Auge im Ebenen-Baum) behält seinen Platz; es wird nur nicht gezeichnet (D-167).
- **Wiederholen** (D-171): Inspektor des Rahmens „Wiederholen für“ (Listenfeld wählen, „Höchstens“); ohne Listenfeld bietet er „Listenfeld anlegen“ an. Der Canvas zeigt alle Einträge der Beispieldaten (ohne `sample` zwei Beispiel-Einträge); bearbeitet wird nur der erste, die Kopien sind nicht auswählbar. Im Text-Inspektor erscheinen innerhalb der Wiederholung zusätzlich die Felder des Eintrags als Chips (`{{item.key}}`) und „1/n“ (`{{repeat.index}}/{{repeat.count}}`). Im Reiter „Felder“ hat ein Listenfeld den Editor „Felder je Eintrag“ (Schlüssel, Typ, Bezeichnung, Pflicht; Umbenennen schreibt `{{item.…}}` mit um) und Min/Max-Anzahl.
- **Schnittlinien** (D-170): Häkchen „Schnittlinie“ an Linien und „Trennlinien: Schnittlinie“ am Rahmen; gestrichelt gezeichnet.
- Element aus einem Flow-Rahmen in einen Absolute-Rahmen ziehen konvertiert die Platzierung (aktuelle Geometrie → `box`) und umgekehrt (`box` → `flex` mit `basis` = aktuelle Größe).
- Rahmen-Modus umschalten (Flow ↔ Absolute) konvertiert die Kinder entsprechend (Geometrie bleibt optisch erhalten).

### Text
- Doppelklick = Inline-Bearbeitung (Overlay-Editor auf der Box; Vorschau aktualisiert live).
- `{{` öffnet Autovervollständigung (Felder, eingebaute Variablen, Filter); unbekannte Referenzen rot unterstrichen.
- „Neues Feld aus Auswahl“: markierten Text in ein Feld umwandeln.
- Inspektor (D-166): Kasten „Felder (beim Drucken ausfüllen)“ mit kurzer Erklärung, den Feldern als Chips (Klick fügt `{{key}}` am Cursor bzw. am Ende ein) und „Neues Feld“; darunter Stil-Voreinstellungen (Titel, Normal, Klein, Code, Füllend), Schrift, Größe, Icons für fett/kursiv/unterstrichen, horizontale und vertikale Ausrichtung, „Größe automatisch anpassen“. Stärke, Zeilenhöhe, Laufweite, Schreibweise, Einpassen mit Min/Max, Max. Zeilen, Umbruch, Überlauf, Durchstreichen, „leer ausblenden“ unter „Erweitert“. Der Reiter „Felder“ erklärt oben, was Felder sind und wie Standardwerte ins Druckformular kommen. Darunter „Automatisch beim Drucken“ (D-168): Datum mit Formatauswahl (Beispiel mit heutigem Datum), Uhrzeit, Benutzer, Drucker, Rolle, Kopie x/y, Nr. in Serie – fügt die eingebauten Variablen aus 3.5 ein.
- Schriftwahl: mitgelieferte, hochgeladene und **lokale Systemschriften** (Local Font Access API, Berechtigungsanfrage beim ersten Öffnen der Liste); Vorschau jeder Schrift im Namen.

### Weitere Elemente
- Barcode: Symbologie, Wert (mit Bindungen), Fehlerkorrektur, Ruhezone, Klartext; Anzeige der tatsächlichen Modulgröße in Dots und mm.
- Bild: Upload/Einfügen, Einpassung, Dither-Modus mit Live-Vorschau, Helligkeit/Kontrast, invertieren; Bindung an Bild-Feld.
- SVG-Import: wird in `path`-/`shape`-Knoten umgewandelt (unterstützt: `path`, `rect`, `circle`, `ellipse`, `line`, `polyline`, `polygon`, `g` mit Transformationen; nur schwarz/weiß/keine Füllung). Nicht Unterstütztes → Rasterbild mit Hinweis.
- Kabelfähnchen: Assistent (Kabeldurchmesser, Wickelachse, Zeilen 1–4 mit je einem Feld, Text um 90° drehen, zweite Seite auf dem Kopf) mit Schemazeichnung. Gedrehter Text: der Inhalt sitzt in einem um 90° gedrehten Flow-Rahmen, damit die Zeilenfolge lesbar bleibt.

### Zustand, Undo, Autosave
- Editor-Zustand in Zustand-Store; jede Änderung als Immer-Patch → Undo/Redo unbegrenzt innerhalb der Sitzung; Zusammenfassung kontinuierlicher Gesten (ein Drag = ein Schritt).
- Autosave des Entwurfs (`/api/v1/drafts/…`) 2 s nach der letzten Änderung; beim Öffnen wird ein neuerer Entwurf zur Wiederherstellung angeboten.
- Mehrere Tabs/Benutzer: Speichern mit `expectedVersion`; Konflikt → Dialog (Überschreiben als neue Version / eigene Kopie / verwerfen).

### Tastaturkürzel
`Strg+Z`/`Strg+Shift+Z`/`Strg+Y`, `Strg+S`, `Strg+C/V/X/D` (duplizieren), `Entf`, `Strg+G`, `Strg+Shift+G`, `Strg+A`, `Esc` (Werkzeug zurück zur Auswahl, sonst Auswahl aufheben), `T` (Text), `Q` (QR-Code), `B` (Strichcode), `V`/`H` (Auswahl bzw. Seite durch eine senkrechte/waagerechte Linie in 2 teilen, mit Umschalt in 3), `G` (2 × 2 Raster), `I` (Bild), `R` (Rechteck), `E` (Ellipse), `L` (Linie), `F` (Rahmen), `Strg+0` (Zoom einpassen), `Strg+1` (100 % = 1 mm ≙ physische Größe nach Bildschirm-DPI-Kalibrierung), `Strg+P` (Testdruck), `Strg+K` (Palette). Werkzeugtasten nur ohne fokussiertes Eingabefeld. Ist eine leere Zelle ausgewählt, füllen `T`/`Q`/`B`/`I`/`L` sie sofort (D-167).

## 10.5 Aufträge (`/jobs`)
- Oben **„Braucht Aufmerksamkeit“**: gehaltene Jobs (Grund in Klartext, Buttons je Grund: Einpassen/Füllen/Trotzdem drucken/Verwerfen), unklare Jobs (`unknown`: Erklärung „Der Drucker hat möglicherweise gedruckt. Bitte am Gerät prüfen.“, Etiketten-Miniaturen, Nachdruck-Dialog mit Auswahl ab welchem Etikett), fehlgeschlagene Jobs (Wiederholen).
- **Etiketten-Sätze** (D-169): die letzten zehn Sätze mit Titel, Fortschrittsbalken und Zustand (läuft/angehalten/fertig/mit Fehlern); „Alle freigeben“, „Satz abbrechen“, „Satz nachdrucken“. Jobs eines Satzes tragen in der Liste die Marke „Satz“.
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
