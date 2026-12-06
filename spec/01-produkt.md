# 01 – Produkt

## 1.1 Vision

> Ein Etikett zu drucken soll so schnell gehen wie eine Notiz zu tippen – und so verlässlich sein wie ein Kassendrucker.

Tagwerk ersetzt Hersteller-Apps und Treiber-Wirrwarr durch **einen** Ort für alle Labeldrucker im Haus/in der Werkstatt/im kleinen Betrieb. Spontane Etiketten entstehen in Sekunden, wiederkehrende Etiketten kommen aus wiederverwendbaren Vorlagen, und andere Programme (z. B. eine Inventarsoftware) drucken über eine saubere API, ohne Drucker oder Layouts kennen zu müssen.

## 1.2 Nutzer und Rollen

| Persona | Ziel | Rolle im System |
|---|---|---|
| **Gelegenheitsnutzer** (Familie, Kollegin) | „Schnell ‚Mehl 2026‘ auf ein Glas kleben.“ | `operator` (ggf. Kiosk) |
| **Bastler/Admin** (Projektinhaber) | Drucker einrichten, Vorlagen bauen, alles im Blick | `admin` |
| **Gestalter** | Schöne, wiederverwendbare Vorlagen | `designer` |
| **Fremdsoftware** (Inventar, Home Assistant, Skripte) | Per API mit Daten drucken | API-Key mit Scopes |
| **KI-Agent** | Vorlagen entwerfen, drucken auf Anweisung | API-Key über MCP |
| **Betriebssystem/Browser** | „Strg+P“ auf ein Etikett | IPP-Queue |

## 1.3 Kern-Anwendungsfälle

1. **Schnelldruck:** Text tippen → Live-Vorschau in echter Etikettgröße → Enter → gedruckt. (< 10 s ab Öffnen der Seite)
2. **Bild/PDF drucken:** Bild aus Zwischenablage einfügen oder Datei hineinziehen → passend auf Etikett → drucken.
3. **Serien:** „Box-001 bis Box-050 mit QR“ oder CSV einfügen → ein Etikett pro Zeile.
4. **Vorlage nutzen:** Vorlage wählen → Formular aus Feldern → drucken.
5. **Vorlage gestalten:** im Flow-Modus (größenunabhängig) oder Canvas-Modus (freies Drag & Drop, alle Schriften).
6. **Fremdsoftware druckt:** `POST /api/v1/print {target:"inventar", template:"asset", data:{…}}`.
7. **Browser-/OS-Druck:** Labeldrucker erscheint als normaler Drucker; Druckvorschau hat die Größe der eingelegten Etiketten.
8. **Drucker einrichten:** Pi mit Node koppeln, Drucker erscheint, Einstellungen (Thermotransfer, Offsets, Schwärzung…) im Studio setzen.
9. **Rolle wechseln:** neue Rolle einlegen, im Studio auswählen; Bestand und Verbrauch werden zentral gezählt.
10. **KI:** „Mach ein Etikett für Gewürzgläser“ → Entwurf im Designer; oder ein KI-Agent druckt per MCP.

## 1.4 Funktionale Anforderungen

### Schnelldruck (QP)
- **QP-01** Die Startseite des Studios ist der Schnelldruck. Ein Drucker ist vorausgewählt (zuletzt genutzt, sonst Standarddrucker).
- **QP-02** Ein Textfeld nimmt Text auf; die Vorschau aktualisiert sich bei jeder Eingabe (Budget: siehe 13) in Originalgröße/zoombar, auf dem Medium des gewählten Druckers.
- **QP-03** Text wird automatisch so groß wie möglich gesetzt (Shrink/Grow-to-fit) und umbrochen; Zeilenumbrüche des Nutzers bleiben erhalten.
- **QP-04** Schnellformate (umschaltbar per Klick): *Text*, *Text + QR*, *QR + Text darunter*, *Große Zahl/Code*, *Datum*, *Bild*, *Zwei Zeilen (Titel/Untertitel)*, *Adresse*, *Kabelfähnchen*. Schnellformate sind eingebaute Vorlagen (3.9).
- **QP-05** Bild einfügen per Strg+V, Drag & Drop oder Dateiauswahl (PNG, JPEG, WebP, SVG, PDF erste Seite). Bild wird eingepasst (contain), Dither-Modus wählbar.
- **QP-06** Werkzeugleiste: fett, Ausrichtung, Rahmen, invertiert, „+ Datum“, „+ Zähler“, Anzahl Kopien.
- **QP-07** Enter (bzw. Strg+Enter bei mehrzeiligem Text) druckt. Ergebnis wird als Toast mit Status angezeigt.
- **QP-08** Serien: Bereich (Präfix, Start, Ende, Schrittweite, Stellen) oder eingefügte Tabelle (CSV/TSV aus Excel) → Vorschau aller Etiketten blätterbar, Anzahl vor dem Druck bestätigen.
- **QP-09** Verlauf: die letzten 100 Schnelldrucke des Nutzers, mit „erneut drucken“ (identisches Artefakt) und „bearbeiten“.
- **QP-10** „Als Vorlage speichern“: aktuelle Schnelldruck-Gestaltung wird Vorlage; eingegebene Texte können per Klick zu Feldern werden.

### Vorlagen und Designer (TPL / DES)
- **TPL-01** Vorlagen sind versioniert; jede Speicherung erzeugt eine neue Version. Jobs referenzieren eine konkrete Version.
- **TPL-02** Vorlagen haben Name, Beschreibung, Tags, Favorit, Archiv-Status, Vorschaubild, Felder, Beispieldaten, empfohlene Medienprofile.
- **TPL-03** Felder sind typisiert (3.6) und bilden den öffentlichen Vertrag. Beim Speichern einer Version, die den Vertrag bricht (Pflichtfeld neu, Feld entfernt, Typ geändert), warnt das Studio und zeigt betroffene API-Keys/Ziele, die die Vorlage in den letzten 90 Tagen benutzt haben.
- **TPL-04** Flow-Vorlagen sind größenunabhängig. Die Bibliothek zeigt eine Vorschau-Matrix über alle Medienprofile, die die Vorlage als „empfohlen“ markiert.
- **TPL-05** Bausteine: Teilbäume können als wiederverwendbare Komponente gespeichert und in Vorlagen eingefügt werden (Referenz mit Versionsbindung, „auf neueste Version aktualisieren“ explizit).
- **TPL-06** Import/Export einer Vorlage als einzelne `.tagwerk.json`-Datei inkl. eingebetteter Assets (Base64).
- **DES-01** Designer mit zwei Modi pro Rahmen: **Flow** (Stapel/Raster, größenunabhängig) und **Canvas** (absolute Positionierung, Drehung beliebig, Hilfslinien, Snapping). Rahmen beider Art können verschachtelt werden.
- **DES-02** Die Arbeitsfläche zeigt **das echte Rendering** (Graustufen-Ansicht und umschaltbar die exakte 1-Bit-Druckansicht).
- **DES-03** Alle auf dem Rechner installierten Schriften sind nutzbar (Local Font Access API; sonst Font-Datei-Upload). Verwendete Schriften werden beim Speichern als Asset hochgeladen.
- **DES-04** Elemente: Text, Rechteck, Ellipse, Linie, Pfad (SVG-Import), Bild, Barcode (QR, DataMatrix, Code128, EAN-13, EAN-8, UPC-A, Code39, PDF417, Aztec), Tabelle (einfach), Datum/Zähler sind Textbindungen.
- **DES-05** Undo/Redo unbegrenzt innerhalb der Sitzung; Autosave des Entwurfs auf dem Server (nicht nur im Browser).
- **DES-06** Validierung live: Überlauf, zu kleine Schrift (< 1,2 mm Versalhöhe), Barcode-Modulgröße unter Minimum, fehlende Schrift, Elemente außerhalb des druckbaren Bereichs.
- **DES-07** Testdruck direkt aus dem Designer mit Beispieldaten.

### Drucker, Nodes, Medien (PRN / NOD / MED)
- **NOD-01** Ein Node wird über einen Einmal-Pairing-Token gekoppelt (Studio zeigt Befehl zum Kopieren). Nodes können umbenannt, gesperrt und entfernt werden.
- **NOD-02** Status jedes Nodes (online, Version, Plattform, letzte Verbindung, Latenz) ist sichtbar.
- **PRN-01** Drucker werden vom Node gemeldet (automatische Erkennung) oder manuell angelegt (z. B. Netzwerkdrucker IP:Port am lokalen Node). Der Admin „übernimmt“ erkannte Drucker.
- **PRN-02** Ein Drucker hat Name, Ort, Treiber, Seriennummer, Fähigkeiten, Status, eingelegte Rolle, Software-Kalibrierung (Versatz X/Y in mm, Ausgabedrehung 0/90/180/270), Geräteeinstellungen.
- **PRN-03** Geräteeinstellungen werden vom Treiber als Schema geliefert und im Studio generisch als Formular dargestellt (lesen, ändern, Read-back-Ergebnis anzeigen, optional dauerhaft im Gerät speichern).
- **PRN-04** Aktionen je nach Treiber: Testetikett, Vorschub, Kalibrieren, Konfigurationsetikett, Queue pausieren/fortsetzen.
- **PRN-05** Zieht ein Drucker auf einen anderen Node um (gleiche Seriennummer), bleiben Historie, Zähler und Einstellungen erhalten.
- **MED-01** Medienprofile zentral: Name, Breite (quer zum Kopf) mm, Länge (Vorschubrichtung) mm oder endlos, Lücke mm, Erkennung (Lücke/Schwarzmarke/endlos), Material (Direktthermo/Thermotransfer), Ecken-Radius (nur Vorschau), Etikettfarbe (Vorschau), Hersteller-Artikelnummer, Etiketten pro Rolle, Preis pro Rolle (optional).
- **MED-02** Rollen: Instanz eines Profils mit Startbestand, aktuellem Bestand, Warnschwelle, Einlegedatum, Status (eingelegt/Lager/leer).
- **MED-03** Rollenwechsel im Studio in ≤ 2 Klicks; Hub zählt jeden gedruckten Etikettenabschnitt von der eingelegten Rolle ab. Warnung bei Unterschreiten der Schwelle (Studio + Webhook).
- **MED-04** Für endlos-Medien wird die verbrauchte Länge in mm gezählt.

### Jobs und Zähler (JOB / CNT)
- **JOB-01** Jede Druckanforderung (Studio, API, IPP, MCP) wird ein Job mit Quelle, Benutzer/API-Key, Drucker, Vorlage@Version bzw. Dokument, Daten, Etikettenanzahl.
- **JOB-02** Der Hub rendert das Artefakt **vor** dem Versand und speichert es unveränderlich.
- **JOB-03** Holds: Medium passt nicht (Größe/Material), Etikettenanzahl über Limit (Default 50, pro Drucker einstellbar), Drucker offline länger als Timeout (optional). Holds werden im Studio bestätigt oder verworfen; bei Größenkonflikt mit Wahl `fit`/`fill`/`als ob passend`.
- **JOB-04** Status in Echtzeit (SSE) und per Webhook; Abbrechen solange nicht begonnen.
- **JOB-05** Ergebnis `unknown` (Ausgang unklar) wird nie automatisch wiederholt; „Nachdrucken“ erzeugt einen neuen Job aus demselben Artefakt nach Bestätigung.
- **JOB-06** `failed` (sicher nichts gedruckt) kann wiederholt werden (gleicher Job, neuer Versuch).
- **CNT-01** Das Ledger zählt pro Etikett: Zeitpunkt, Drucker, Rolle, Vorlage/Version, Quelle, Benutzer/API-Key, Ergebnis.
- **CNT-02** Auswertungen: Etiketten pro Tag/Woche/Monat, pro Drucker, pro Vorlage, pro Rolle, pro Benutzer/API-Key; Restbestand Rollen; Hardware-Zählerstand (falls Treiber liefert) im Vergleich.
- **CNT-03** Benannte Seriennummern-Zähler (z. B. `box`) mit Präfix/Stellen, atomar vergeben, in Vorlagen als `{{counter.box}}` nutzbar.

### Integration (INT)
- **INT-01** REST-API (OpenAPI 3.1, generiert), versioniert unter `/api/v1`.
- **INT-02** Drucken mit Vorlage oder Inline-Dokument + Daten (einzeln oder Liste); Rendern zu PNG/PDF ohne Druck; Feldvertrag einer Vorlage abrufen.
- **INT-03** Ziele (Targets): benanntes Routing auf Drucker(n) + Medienprofil + Fallback-Reihenfolge. Fremdsoftware kennt nur Ziel-Namen.
- **INT-04** Idempotenz über `Idempotency-Key`.
- **INT-05** Webhooks mit HMAC-Signatur und Retry.
- **INT-06** Generierte Clients: TypeScript (veröffentlichbar) und Python (KANN).
- **INT-07** Raw-ZPL-Passthrough für Zebra-Drucker (Scope `print:raw`), für Altsysteme.

### Betriebssystem-Druck (IPP)
- **IPP-01** Jeder Drucker kann als IPP-Everywhere-Queue freigegeben werden; erscheint per mDNS im Netz.
- **IPP-02** Die angebotene Papiergröße ist die der eingelegten Rolle; Rollenwechsel aktualisiert sie sofort.
- **IPP-03** Angenommen: PDF, PWG-Raster, Apple-Raster (URF), JPEG, PNG.
- **IPP-04** IPP-Jobs landen als normale Jobs im Hub (Quelle `ipp`, Benutzer aus `requesting-user-name`), inkl. Holds.

### KI (AI)
- **AI-01** MCP-Server (Streamable HTTP) mit Werkzeugen zum Auflisten, Rendern (Bild zurück), Erstellen von Vorlagen und Drucken.
- **AI-02** KI-Assistent im Designer: Beschreibung (und optional Foto/Skizze eines Etiketts) → Entwurf mit Selbstkontrolle über gerenderte Vorschau.
- **AI-03** KI-Felderkennung im Schnelldruck: eingefügter Freitext → Felder einer gewählten Vorlage befüllen (Vorschlag, nie automatisch drucken).
- **AI-04** Eine Evaluierungs-Suite misst die Qualität der KI-Funktionen.

### Verwaltung (ADM)
- **ADM-01** Ersteinrichtung im Browser: Admin anlegen, Hub-Name, Sprache.
- **ADM-02** Benutzer, Rollen, API-Keys, Webhooks, Nodes, Ziele verwalten.
- **ADM-03** Audit-Log aller administrativen Änderungen.
- **ADM-04** Backup/Restore per CLI und Download im Studio.

## 1.5 Nicht-Ziele (v1)

- Kein Inventar, keine Kopplung an eine bestimmte Inventarsoftware.
- Kein CUPS als Abhängigkeit, keine Druckertreiber für Windows/macOS.
- Keine Kompilierung von Elementen in native ZPL-Befehle (Text/Barcodes werden gerastert). KANN später als Optimierung kommen.
- Keine Mandantenfähigkeit, keine Hochverfügbarkeit, kein Cluster.
- Keine native Mobile-App (Studio ist responsiv; Schnelldruck funktioniert ab 360 px Breite).
- Kein Farbdruck, keine Graustufen-Ausgabe an Drucker (nur 1 Bit).
- Kein RFID-Schreiben.
