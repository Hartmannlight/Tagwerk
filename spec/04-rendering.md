# 04 – Rendering

## 4.1 Ziele

- **R-01 Determinismus:** Gleiches Dokument + gleiche Daten + gleicher Kontext ⇒ bitidentisches 1-Bit-Ergebnis in Browser (Chromium, Firefox, Safari) und Hub.
- **R-02 WYSIWYG:** Die Druckansicht im Studio ist exakt das Artefakt.
- **R-03 Offline:** Keine Netzwerkzugriffe während des Renderns.
- **R-04 Schnell:** Budgets in 13.3.

## 4.2 Paket `packages/render` – API

```ts
export interface FontProvider {          // liefert Font-Bytes (TTF/OTF) zu einer Asset-ID
  load(assetId: string): Promise<Uint8Array>;
  resolve(ref: FontRef): FontRegistryEntry | undefined;   // family/weight/style → assetId
}
export interface AssetProvider { load(assetId: string): Promise<Uint8Array> }  // Bilder

export interface RenderContext {
  size: ResolvedSize;                    // aus 3.8
  dpi: number;                           // 100..600
  locale: "de" | "en";
  timeZone: string;                      // IANA
  builtins: Builtins;                    // now, copy, record, page, counter-Werte, printer, media, user, job
  calibration?: { offsetXMm: number; offsetYMm: number };
  outputRotation?: 0 | 90 | 180 | 270;
  media?: { widthMm: number; lengthMm: number | null; printWidthDots: number };
}

export class RenderEngine {
  static create(opts: { canvasKit: CanvasKitInit; yoga: YogaInit; fonts: FontProvider; assets: AssetProvider }): Promise<RenderEngine>;
  /** Sammelt alle benötigten Font-/Bild-Assets (nach Bindungsauflösung) – vor render() laden. */
  requirements(doc: LabelDocument, data: Record<string, unknown>, ctx: RenderContext): { fonts: string[]; images: string[] };
  preload(req: { fonts: string[]; images: string[] }): Promise<void>;
  /** Synchron, nachdem preload() erledigt ist. */
  layout(doc, data, ctx): LayoutResult;              // Geometrie je Knoten (mm), Diagnosen
  renderMono(doc, data, ctx): MonoRenderResult;      // 1-Bit pro Seite, Diagnosen
  renderPreview(doc, data, ctx, opts: { pxPerMm: number; mode: "gray" | "mono"; overlays?: OverlayOptions }): PreviewResult; // RGBA
}

export interface MonoBitmap {
  widthDots: number; heightDots: number; dpi: number;
  stride: number;                 // ceil(width/8)
  data: Uint8Array;               // 1 = schwarz, MSB = linkestes Pixel, Zeile 0 = vorauslaufende Kante (zuerst gedruckt)
}
export interface MonoRenderResult { pages: { pageId: string; bitmap: MonoBitmap }[]; diagnostics: Diagnostic[]; layout: LayoutResult }
```

`LayoutResult` enthält je Knoten `{ nodeId, pageId, xMm, yMm, widthMm, heightMm, rotation, visible, resolvedText?, appliedFontSizeMm?, lines? }` – das Studio nutzt es für Auswahlrahmen und Hit-Testing.

## 4.3 Pipeline (normativ, in dieser Reihenfolge)

1. **Komponenten expandieren**, **Kabelfähnchen expandieren** (3.3.6/3.3.7).
2. **Bindungen auflösen** (3.5) → aufgelöste Strings; `visibleWhen` auswerten; `hideWhenEmpty` anwenden.
3. **Layout** mit Yoga: Wurzel = Seitengröße (`layoutWidthMm × layoutHeightMm`). Für `flow`-Rahmen Yoga-Knoten mit gemappten Eigenschaften; `absolute`-Rahmen: Yoga-Knoten ohne Kinder-Layout, Kinder nach `box` (Prozent/Anker aufgelöst) positioniert und rekursiv gelayoutet. Text-/Barcode-Knoten erhalten Yoga-Measure-Funktionen (4.4, 4.5).
4. **Text-Fitting** je Textknoten in der finalen Box (4.4).
5. **Zeichnen** auf eine CanvasKit-**CPU-Rasterfläche** (`MakeSurface`, kein GPU) in Graustufen bei Ziel-DPI: weißer Hintergrund, Knoten in Baumreihenfolge, Rotation um die Box-Mitte, `clip` je Rahmen.
6. **Invertierung:** Ein Knoten mit `invert` wird in einen eigenen Layer gezeichnet, mit Farbinversions-Filter auf seine Box zusammengesetzt (Hintergrund der Box → schwarz).
7. **Binarisierung:** Pixel mit Luminanz < 128 → schwarz. (Bilder sind vorher bereits 1-Bit, 4.6; sie werden pixelgenau ohne Resampling platziert, damit die Schwelle sie nicht verändert.)
8. **Seitentransformation:** Skalierung/Drehung aus `ResolvedSize`, dann Software-Kalibrierung (Verschiebung um `round(offset·dpi/25.4)` Dots, herausgeschobene Pixel werden abgeschnitten), dann `outputRotation`.
9. **Druckbereich:** Breite > `printWidthDots` → rechts abschneiden, Diagnose `content_outside_printable_area`, wenn dort schwarze Pixel lagen.

Rundung: mm → Dots immer `Math.round(mm * dpi / 25.4)` an Box-Kanten (nicht an Größen), damit benachbarte Boxen lückenlos anschließen.

Einstellungen für Determinismus: Font-Hinting aus, Subpixel aus, Kantenglättung an (`Edging.AntiAlias`), gleiche CanvasKit-Build-Version überall (Version wird in jeden Render-Output als `engineVersion` geschrieben).

## 4.4 Text

- Shaping und Zeilenumbruch über die CanvasKit-**Paragraph-API** (HarfBuzz/ICU). Font-Fallback-Kette: angefragte Schrift → `Noto Sans` → `Noto Sans Symbols 2` → `Noto Emoji` (monochrom).
- `wrap: "word"`: Umbruch an Wortgrenzen; Wörter breiter als die Box werden zusätzlich nach Graphemen umbrochen. `"char"`: nach Graphemen. `"none"`: eine Zeile pro Absatz.
- **Fit-Algorithmus:** Suchintervall `[lo, hi]`:
  `none` → nur `sizeMm`; `shrink` → `[minSizeMm ?? 1.5, sizeMm]`; `grow` → `[sizeMm, maxSizeMm ?? 100]`; `both` → `[minSizeMm ?? 1.5, maxSizeMm ?? 100]`.
  Binäre Suche (Schrittweite 0,05 mm, max. 14 Iterationen) nach der **größten** Größe `s`, für die gilt: Absatzhöhe ≤ Boxhöhe, Zeilen ≤ `maxLines`, bei `wrap:none` Breite ≤ Boxbreite, und kein Graphem ist breiter als die Box. Passt auch `lo` nicht: Größe `lo`, Überlauf nach `overflow` (`ellipsis`: letzte sichtbare Zeile mit „…“ kürzen) und Diagnose `text_overflow`.
- Spans: `scale` multipliziert die Größe relativ; Fit skaliert alle Spans gemeinsam.
- Vertikale Ausrichtung über die tatsächliche Absatzhöhe (nicht Glyph-Tinte).
- **Measure-Funktion für Yoga:** Breite/Höhe bei Nenngröße `sizeMm` (bei `grow`/`both` mit `lo`), gegebene Breitenbeschränkung respektierend.
- Diagnose `text_small` (warning), wenn die angewendete Versalhöhe < 1,2 mm.
- Messungen werden pro Engine mit LRU-Cache (5 000 Einträge, Schlüssel: Text, Font, Größe, Breite) gecacht.

## 4.5 Barcodes

- Codierung mit **bwip-js** (`raw`-Ausgabe): 2D → Modulmatrix; 1D → Folge von Balken-/Lückenbreiten in Modulen.
- Werte werden vorher validiert: EAN-13 (12 Ziffern → Prüfziffer berechnen; 13 → prüfen), EAN-8 (7/8), UPC-A (11/12), Code39 (Zeichensatz), GS1-128 (AI-Syntax `(01)…`). Ungültig → `barcode_invalid_value` (error).
- **Modulgröße wird auf ganze Dots gerastert:** `m = floor(min(boxW_dots / (cols + 2·qz), boxH_dots / (rows + 2·qz)))` (2D) bzw. `floor(boxW_dots / (modules + 2·qz))` (1D). Code wird innerhalb der Box nach `alignH/alignV` ausgerichtet, Position auf ganze Dots gerundet. Es wird niemals mit Antialiasing gezeichnet (Rechtecke exakt auf dem Dot-Raster).
- `m < minModuleDots` → `barcode_module_too_small` (warning); `m < 1` → `barcode_unreadable` (error).
- Ruhezonen-Defaults (Module, innerhalb der Box): QR 2, DataMatrix 1, Aztec 0, PDF417 2, Code128/GS1-128/Code39 10, EAN/UPC 9 (links)/9 (rechts, vereinfachend).
- 1D-Balkenhöhe = Boxhöhe abzüglich Klartextzeile (Klartext mit `humanReadableStyle`, Default Inter 400, Höhe 2,2 mm, mittig unter den Balken).
- Intrinsische Größe (Measure): 2D quadratisch; 1D Breite = (Module + 2·qz) × `minModuleDots` Dots in mm, Höhe 8 mm.
- In der Graustufen-Vorschau wird ebenfalls auf dem Dot-Raster der Ziel-DPI gezeichnet und dann skaliert, damit die Vorschau die echte Modulgröße zeigt.

## 4.6 Bilder

1. Dekodieren über CanvasKit (`MakeImageFromEncoded`: PNG, JPEG, WebP, GIF erstes Frame). Max. 25 Megapixel Quelle.
2. Alpha über Weiß komponieren, in Luminanz umrechnen (`0.299R + 0.587G + 0.114B`).
3. Auf Zielgröße in Dots skalieren (`fit`), hochwertiger Filter (Mipmaps + kubisch). Hochskalierung > 2× → `image_upscaled` (info).
4. Helligkeit/Kontrast: `v' = clamp((v − 128) · (1 + contrast/100) + 128 + brightness · 1.28)`.
5. Dithering je `dither`: `threshold` (Schwelle `threshold`), `floyd-steinberg`, `atkinson`, `ordered` (Bayer 8×8). Fehlerdiffusion zeilenweise links→rechts (kein Serpentin), deterministisch.
6. `invertImage` anwenden. Ergebnis 1-Bit, wird pixelgenau (ganzzahlige Dot-Position) in die Szene gezeichnet.

## 4.7 Schriften

- Mitgeliefert (`packages/fonts-default`, alle SIL OFL): **Inter** (400, 500, 600, 700, 800 + Kursiv 400/700), **JetBrains Mono** (400, 700), **Noto Sans** (400, 700), **Noto Sans Symbols 2**, **Noto Emoji** (monochrom). Werden beim ersten Hub-Start als Font-Assets registriert.
- Hochgeladene Schriften: TTF/OTF/TTC; TTC wird im Hub in Einzel-Fonts zerlegt (Tabellenverzeichnis je Face kopieren). WOFF/WOFF2 werden abgelehnt (Studio dekomprimiert WOFF2 vor Upload, falls die Quelle WOFF2 ist).
- Registry-Eintrag: `family`, `weight` (aus OS/2 usWeightClass), `style` (aus fsSelection/macStyle), `assetId`, `postscriptName`, `source: bundled|uploaded`, `uploadedBy`, `licenseNote`.
- Auflösung `FontRef`: `assetId` hat Vorrang; sonst Familie exakt (case-insensitiv) + Stil, nächstliegendes Gewicht (CSS-Regeln); sonst Fallback-Kette + Diagnose `font_missing` (warning).
- **Systemschriften im Studio:** Über `window.queryLocalFonts()` (Chromium, Berechtigung nötig) listet der Designer lokale Schriften; beim Auswählen wird die Datei geladen und lokal genutzt; beim Speichern/Drucken lädt das Studio jede noch nicht vorhandene Schrift (Prüfung per `HEAD /api/v1/assets/{assetId}`) hoch und setzt `assetId` im `FontRef`. Ohne Local-Font-API: Upload-Dialog „Schrift hinzufügen“. Die API steht nur in sicheren Kontexten zur Verfügung (HTTPS oder `localhost`); ein über `http://<LAN-Adresse>` geöffnetes Studio fällt auf den Upload zurück (D-156). Schrift-Collections (TTC) werden in Einzel-Fonts zerlegt, jede Schnittart ist ein eigenes Asset (D-153).
- Das Studio zeigt beim ersten Upload einer Systemschrift den Hinweis, dass die Schrift auf dem eigenen Server gespeichert wird (Lizenz beachten).

## 4.8 Fremddokumente rastern (PDF/Bilder aus IPP, Upload, API)

```ts
rasterizeDocument(input: { bytes: Buffer; mime: string }, target: { widthMm; heightMm; dpi },
  opts: { policy: "fit" | "fill" | "hold" | "ignore"; dither: "auto" | "threshold" | "floyd-steinberg" | "atkinson"; rotate: "auto" | 0 | 90 })
  → { pages: MonoBitmap[]; diagnostics; mismatch?: { sourceWidthMm; sourceHeightMm } }
```
- PDF/PostScript: `pdftoppm -gray -r <dpi> -cropbox` (PostScript vorher mit `ps2pdf`, nur wenn installiert, sonst 415 Unsupported) – max. 50 Seiten, 30 s Timeout, im Wegwerf-Verzeichnis, ohne Shell.
- PNG/JPEG/WebP: CanvasKit im Render-Worker (D-146); Bilder haben keine physische Größe und werden eingepasst.
- PWG-/Apple-Raster: eigener Decoder (09).
- Seitengröße ≠ Etikett (Toleranz 1 mm): bei vertauschten Maßen automatisch 90° drehen (`rotate: auto`); sonst Policy.
- `dither: auto`: pro Seite Histogramm; Anteil Pixel mit Luminanz 32..223 > 15 % ⇒ Atkinson, sonst Schwelle 128.

## 4.9 Artefakte

- Pro Job ein **Manifest** (JSON, im Blob-Store): `{ engineVersion, dpi, labels: [{ index, recordIndex, copyIndex, pageId, blob: "sha256:…", widthDots, heightDots }], diagnostics }`.
- Jede Etikett-Bitmap wird als **PNG, 1 Bit Graustufen** im Blob-Store gespeichert (inhaltsadressiert ⇒ identische Etiketten nur einmal gespeichert).
- Artefakte sind unveränderlich. Nachdruck verwendet dasselbe Manifest.

## 4.10 Raw-ZPL

Dokumente können nicht nach ZPL übersetzt werden. Für Altsysteme gibt es den Job-Typ `raw` (`mime: application/vnd.zebra.zpl`), der unverändert an `zebra-zpl`-Drucker geht (Scope `print:raw`). Vorschau (`POST /api/v1/render/zpl` und überall, wo das Studio ZPL zeigt) liefert ausschließlich ein selbst gehostetes labelize unter `TAGWERK_LABELIZE_URL` (`POST /convert`, PNG, 1 Bit). Der Hub teilt das ZPL an `^XZ` in Etiketten (höchstens 20 pro Vorschau) und übergibt Etikettengröße und dpmm des Druckers bzw. der Anfrage. Ist keine URL gesetzt, gibt es keine ZPL-Vorschau (API: `503 zpl_preview_unavailable`; Studio blendet die Vorschau aus); der Druck selbst hängt nie von labelize ab. Die Etikettenzahl wird aus der Anzahl `^XZ` × `^PQ` geschätzt und im Ledger als `estimated` markiert.
