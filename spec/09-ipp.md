# 09 – Druck aus Betriebssystem und Browser (IPP Everywhere)

Ziel (Muss-Feature): Jeder freigegebene Labeldrucker erscheint auf Windows, macOS, Linux, iOS und Android als **normaler Drucker ohne Treiber**. Der Druckdialog und die Browser-Druckvorschau verwenden **die Größe der eingelegten Etiketten**. Gedrucktes landet als normaler Hub-Job (Holds, Ledger, Zähler).

## 9.1 Server

- Eigenes Modul `apps/hub/src/modules/ipp`, eigener `http.Server` auf `TAGWERK_IPP_PORT` (Default 8631). Ist TLS konfiguriert, wird derselbe Port per TLS bedient (`ipps://`), sonst `ipp://` (HTTP).
- Pfad pro Drucker: `/ipp/print/<ipp_slug>`. `POST` mit `Content-Type: application/ipp`. `GET /` liefert eine kleine HTML-Seite mit Link ins Studio.
- Eigene Implementierung von IPP-Kodierung (RFC 8010) und Semantik (RFC 8011), ohne CUPS. Unterstützte Versionen 1.1 und 2.0 (Antwort mit der angefragten Version, max. 2.0).
- Anfragegröße max. 50 MB (`413` darüber); Dokument wird gestreamt in eine Temp-Datei geschrieben.

## 9.2 Operationen

| Operation | Code | Verhalten |
|---|---|---|
| Get-Printer-Attributes | 0x000B | Attribute aus 9.3, `requested-attributes` filtert (Gruppen `all`, `job-template`, `printer-description`, `media-col-database`) |
| Validate-Job | 0x0004 | Prüft Format und Attribute |
| Print-Job | 0x0002 | Dokument annehmen → Hub-Job anlegen → sofort antworten mit `job-id`, `job-state` |
| Create-Job + Send-Document | 0x0005 / 0x0006 | ein Dokument pro Job (`multiple-document-jobs-supported = false`); `last-document` muss `true` sein |
| Get-Job-Attributes | 0x0009 | Status-Abbildung 9.5 |
| Get-Jobs | 0x000A | `which-jobs` = `not-completed` (Default) \| `completed`, `my-jobs`, `limit` |
| Cancel-Job | 0x0008 | wie Hub-Cancel |
| Identify-Printer | 0x003C | KANN: Treiber-Aktion `feed`, falls vorhanden |
| Cancel-My-Jobs | 0x0039 | alle nicht abgeschlossenen Jobs des anfragenden Benutzers (optional `job-ids`) (D-148) |
| Close-Job | 0x003B | Create-Job ohne Dokument wird verworfen (D-148) |

Unbekannte Operationen: `server-error-operation-not-supported`.

## 9.3 Drucker-Attribute (Pflicht für treiberloses Drucken)

| Attribut | Wert |
|---|---|
| `printer-uri-supported` | `ipp(s)://<host>:8631/ipp/print/<slug>` (Host aus `TAGWERK_PUBLIC_URL` bzw. Request-Host) |
| `uri-security-supported` / `uri-authentication-supported` | `none`/`tls`; `none`/`basic` je Zugriffsmodus |
| `printer-name`, `printer-info`, `printer-location`, `printer-make-and-model` | Name, „Tagwerk – <Modell>“, Ort, `<Hersteller> <Modell> (Tagwerk)` |
| `printer-uuid` | `urn:uuid:<stabil je Drucker>` |
| `printer-more-info` | Studio-URL des Druckers |
| `printer-state` | 3 idle / 4 processing / 5 stopped (offline, pausiert, Fehlerbedingung) |
| `printer-state-reasons` | `none` bzw. `media-empty-error`, `media-needed`, `paused`, `offline-report`, `cover-open`, `marker-supply-empty-error` (Farbband) |
| `printer-is-accepting-jobs` | `true`, außer Drucker deaktiviert |
| `queued-job-count`, `printer-up-time` | |
| `ipp-versions-supported` | `1.1`, `2.0` |
| `operations-supported` | Liste aus 9.2 |
| `charset-configured`/`-supported` | `utf-8` |
| `natural-language-configured`, `generated-natural-language-supported` | `de` bzw. `en` |
| `document-format-supported` | `application/pdf`, `image/pwg-raster`, `image/urf`, `image/jpeg`, `image/png`, `application/octet-stream` |
| `document-format-default` | `application/octet-stream` (Format wird per Signatur erkannt) |
| `color-supported` | `false` |
| `print-color-mode-supported` / `-default` | `monochrome`, `bi-level` / `monochrome` |
| `printer-resolution-supported` / `-default` | DPI des Druckers |
| `pwg-raster-document-resolution-supported` | DPI |
| `pwg-raster-document-type-supported` | `black_1`, `sgray_8` |
| `pwg-raster-document-sheet-back` | `normal` |
| `urf-supported` | `V1.4`, `CP1`, `W8`, `RS<dpi>` |
| `media-supported`, `media-ready`, `media-default` | Medienname 9.4 der eingelegten Rolle, auch in `media-supported` nur diese (D-151); ohne Rolle Kopfbreite × Standardlänge |
| `media-col-ready` / `media-col-default` / `media-col-database` | `media-size { x-dimension, y-dimension }` in 1/100 mm, alle Ränder 0, `media-source = main`, `media-type = labels` |
| `media-size-supported` | entsprechend |
| `media-left/right/top/bottom-margin-supported` | `0` |
| `sides-supported` | `one-sided` |
| `copies-supported` / `copies-default` | `1-999` / `1` |
| `orientation-requested-supported` | 3, 4, 5, 6 |
| `print-scaling-supported` / `-default` | `auto`, `fit`, `fill`, `none` / Queue-Default (`fit`) |
| `print-quality-supported` | 3, 4, 5 (Draft = Schwellwert, Normal = auto, High = Fehlerdiffusion) |
| `job-creation-attributes-supported` | `copies`, `media`, `media-col`, `orientation-requested`, `print-scaling`, `print-quality`, `print-color-mode` |
| `pdl-override-supported` | `attempted` |
| `compression-supported` | `none`, `deflate`, `gzip` |
| `page-ranges-supported`, `job-ids-supported` | `true` |
| `printer-icons`, `printer-supply`, `printer-device-id`, … | weitere IPP-Everywhere-Pflichtattribute (D-148) |

Endlosmedien: `media-col-database` enthält eine Größe mit fester Breite und Längenbereich `y-dimension` 10–1000 mm; `media-default` verwendet die am Drucker eingestellte Standardlänge (Default 50 mm).

## 9.4 Mediennamen

PWG-Selbstbeschreibende Namen: `om_<profil-slug>_<B>x<L>mm`, z. B. `om_etikett-50x25_50x25mm`. Breite = quer zum Kopf, Länge = Vorschubrichtung. Wechselt die eingelegte Rolle, ändern sich `media-ready`/`media-default` sofort; der Hub sendet eine neue mDNS-Ankündigung (TXT-Änderung), damit Clients neu abfragen.

## 9.5 Job-Abbildung

- Print-Job erzeugt einen Hub-Job `kind=raster`, `source=ipp`, Titel = `job-name`, Benutzer = authentifizierter Tagwerk-Benutzer oder `ipp:<requesting-user-name>`.
- Das Originaldokument wird als Blob gespeichert (`jobs.source_blob`, `jobs.source_mime`) und im Render-Schritt mit `rasterizeDocument` (04.8) verarbeitet: Zielgröße = eingelegte Rolle; `print-scaling` → Policy (`fit`→fit, `fill`→fill, `none`→ignore, `auto`→Queue-Default); `orientation-requested` wird berücksichtigt; `print-quality` → Dither.
- `copies` × Seiten = Etikettenzahl; Limit-Hold gilt (wichtig gegen versehentliche 40-Seiten-PDFs). Für IPP gilt zusätzlich das Setting `ippMaxLabelsPerJob` (Default 20); geprüft wird nach dem Rastern (D-147).
- IPP-Job-IDs: pro Drucker fortlaufende Ganzzahl (Tabelle `ipp_jobs(printer_id, ipp_job_id, job_id)`).

| Hub-Zustand | `job-state` | `job-state-reasons` |
|---|---|---|
| held | 4 pending-held | `job-hold-until-specified` |
| queued, rendering, ready, dispatched | 3 pending | `job-queued` |
| printing | 5 processing | `job-printing` |
| completed | 9 completed | `job-completed-successfully` |
| failed | 8 aborted | `aborted-by-system` |
| unknown | 8 aborted | `job-completed-with-errors` |
| canceled | 7 canceled | `job-canceled-by-user` |

## 9.6 Zugriff

Pro Drucker `ipp_access`:
- `lan` (Default): ohne Authentifizierung, aber nur von Client-IPs aus privaten Bereichen (RFC 1918, RFC 4193, Loopback, Link-Local).
- `basic`: HTTP Basic mit Tagwerk-Benutzer (Rolle ≥ operator); nur sinnvoll mit TLS – Studio warnt ohne TLS.
- `open`: ohne Einschränkung (Studio-Warnung).

## 9.7 Auffindbarkeit (mDNS/DNS-SD)

Pro freigegebenem Drucker (nur wenn `TAGWERK_MDNS=true`):
- Dienst `_ipp._tcp` (und `_ipps._tcp` bei TLS), Subtyp `_universal._sub._ipp._tcp`, Instanzname „<Druckername> (Tagwerk)“, Port 8631.
- TXT (D-149: zusätzlich `x-media=<media-default>`): `txtvers=1`, `qtotal=1`, `rp=ipp/print/<slug>`, `ty=<Hersteller Modell>`, `adminurl=<Studio-URL>`, `note=<Ort>`, `pdl=application/pdf,image/pwg-raster,image/urf,image/jpeg,image/png`, `URF=V1.4,CP1,W8,RS<dpi>`, `UUID=<uuid ohne urn>`, `Color=F`, `Duplex=F`, `kind=label`, `TLS=1.2` (nur ipps).

## 9.8 Studio-Unterstützung

Auf der Druckerseite „Als Systemdrucker freigeben“: Schalter, Slug, Zugriffsmodus, Default-Skalierung; danach Anleitung je Betriebssystem mit kopierbarer URI:
- Windows 10/11: Einstellungen → Drucker hinzufügen → „Drucker über TCP/IP-Adresse oder Hostname hinzufügen“ → Gerätetyp „IPP-Gerät“ → `http://<host>:8631/ipp/print/<slug>` (verwendet die Microsoft-IPP-Klassentreiber).
- macOS: Systemeinstellungen → Drucker → „+“ → IP → Protokoll IPP, Adresse `<host>:8631`, Warteschlange `ipp/print/<slug>`, „Secure AirPrint“/„AirPrint“.
- Linux: `lpadmin -p <slug> -E -v ipp://<host>:8631/ipp/print/<slug> -m everywhere`.
- iOS/Android: erscheint automatisch per mDNS (AirPrint / Mopria / Standard-Druckdienst).

## 9.9 Raster-Decoder

- **PWG-Raster** (PWG 5102.4): Synchronwort `RaS2`, Seitenkopf 1796 Bytes (big-endian), relevante Felder: `HWResolution`, `cupsWidth`, `cupsHeight`, `cupsBitsPerColor`, `cupsBitsPerPixel`, `cupsBytesPerLine`, `cupsColorSpace` (`sgray`=18, `black`=3 unterstützen; `srgb`=19 nach Graustufen konvertieren). Zeilen: 1 Byte Zeilenwiederholung (n+1), dann PackBits-artige Läufe: `0..127` = nächstes Pixel (n+1)× wiederholen, `129..255` = (257−n) literale Pixel, `128` = Rest der Zeile weiß. „Pixel“ = `cupsBitsPerPixel/8` Bytes bzw. 1 Byte bei < 8 bpp.
- **Apple-Raster/URF**: Datei-Kopf `UNIRAST\0` + Seitenanzahl (u32 BE); Seitenkopf 32 Bytes (bpp, Farbraum, Duplex, Qualität, 2 reserviert, Breite u32, Höhe u32, DPI u32, 2× u32 reserviert); gleiche Zeilenkompression, Füllwert weiß.
- Testdaten: mit `ippeveprinter`/`cupsfilter`/`ipptool` erzeugte Beispieldateien werden als Fixtures eingecheckt; Decoder-Tests vergleichen mit erwarteten PNGs.
