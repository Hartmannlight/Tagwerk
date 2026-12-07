# 03 – Dokumentformat `tagwerk.label/1`

Ein **Dokument** beschreibt ein Etikett vollständig: Größe, Felder, Seiten und einen Baum aus Knoten. Es speichert **Struktur und Vektoren**, niemals ein gerendertes Bild (Bilder sind nur als Bild-Elemente/Assets enthalten). Dasselbe Format dient für Schnelldruck, Vorlagen, Bausteine, API-Inline-Dokumente und KI-Ausgabe.

Normativ sind die folgenden TypeScript-Typen. Sie werden in `packages/label-format` als **Zod-Schemas** implementiert (Quelle), aus denen TS-Typen und JSON-Schema exportiert werden. Unbekannte Eigenschaften sind ein Validierungsfehler (`strict`), außer unter `x-*`-Schlüsseln (Erweiterungen, werden ignoriert und erhalten).

## 3.1 Einheiten und Koordinaten

- Alle Längen in **Millimetern** (`Mm` = endliche Zahl, gespeichert mit max. 3 Nachkommastellen).
- `Length = Mm | \`${number}%\`` – Prozent beziehen sich auf die **Innenmaße des Elternrahmens** (Breite für x/width, Höhe für y/height).
- Koordinatenursprung oben links, x nach rechts, y nach unten. Drehwinkel in Grad im Uhrzeigersinn.
- „Oben“ im Dokument ist die Lese-Oberseite. Die Abbildung auf die physische Druckrichtung übernimmt die Größenauflösung (3.8) und die Ausgabedrehung des Druckers (04).

## 3.2 Wurzel

```ts
interface LabelDocument {
  format: "tagwerk.label/1";
  meta?: { name?: string; description?: string };
  size: SizeSpec;
  orientation?: "any" | "landscape" | "portrait";      // Default "any"
  fields: FieldDef[];                                   // darf leer sein
  pages: Page[];                                        // 1..20
  defaults?: Defaults;
  assets?: Record<string, EmbeddedAsset>;               // NUR in Exportdateien/Inline-API, sonst leer
}

type SizeSpec =
  | { mode: "fixed"; widthMm: Mm; heightMm: Mm }
  | {
      mode: "flexible";
      designWidthMm: Mm; designHeightMm: Mm;            // Größe im Editor
      minWidthMm?: Mm; maxWidthMm?: Mm;
      minHeightMm?: Mm; maxHeightMm?: Mm;
      autoLength?: { minMm: Mm; maxMm: Mm };            // nur bei Endlosmedien: Länge folgt dem Inhalt
    };

interface Page {
  id: string;            // /^[A-Za-z0-9_-]{1,64}$/, eindeutig
  name?: string;         // z. B. "Ende A"
  root: FrameNode;       // füllt die gesamte Etikettfläche
}

interface Defaults {
  font?: FontRef;                    // Default: { family: "Inter", weight: 400 }
  textSizeMm?: Mm;                   // Default 4
  lineHeight?: number;               // Default 1.15
  padding?: Sides;                   // Default 0 (Root-Rahmen bekommt in neuen Dokumenten 1.5)
  barcodeQuietZoneModules?: number;  // Default: siehe 04
}

type Sides = Mm | [Mm, Mm] | [Mm, Mm, Mm, Mm];        // CSS-Reihenfolge: top, right, bottom, left
```

Grenzen (Validierung): ≤ 500 Knoten gesamt, Verschachtelungstiefe ≤ 16, serialisiert ≤ 2 MB ohne eingebettete Assets.

## 3.3 Knoten

```ts
type Node =
  | FrameNode | TextNode | BarcodeNode | ImageNode
  | ShapeNode | LineNode | PathNode | TableNode
  | ComponentNode | CableFlagNode;

interface NodeBase {
  id: string;                 // /^[A-Za-z0-9_-]{1,64}$/, dokumentweit eindeutig
  name?: string;              // Anzeige im Ebenen-Baum
  visibleWhen?: Condition;    // unsichtbar = wird nicht gelayoutet (nimmt keinen Platz ein)
  invert?: boolean;           // Knotenfläche schwarz füllen, Inhalt weiß
  locked?: boolean;           // nur Editor
  // Platzierung – genau EINE der beiden je nach Layout des Elternrahmens:
  flex?: FlexItem;            // Eltern = flow
  box?: AbsBox;               // Eltern = absolute (Pflicht dort)
  rotation?: number;          // flow-Eltern: nur 0|90|180|270; absolute-Eltern: beliebig (-360..360)
}

interface FlexItem {
  grow?: number;              // Default 0
  shrink?: number;            // Default 1
  basis?: Length | "auto";    // Default "auto"
  minWidth?: Length; maxWidth?: Length; minHeight?: Length; maxHeight?: Length;
  alignSelf?: "auto" | "start" | "center" | "end" | "stretch";
  aspectRatio?: number;       // Breite/Höhe
  margin?: Sides;
}

interface AbsBox {
  x: Length; y: Length; width: Length; height: Length;
  anchorX?: "left" | "center" | "right";   // worauf x sich bezieht (Default left). right: x = Abstand rechter Kante zum rechten Rand
  anchorY?: "top" | "middle" | "bottom";   // analog
}
```

Mit `Length` in Prozent und Ankern sind auch Canvas-Layouts begrenzt größenunabhängig („rechts unten bleibt rechts unten“).

### 3.3.1 Rahmen

```ts
interface FrameNode extends NodeBase {
  type: "frame";
  layout: FlowLayout | AbsoluteLayout;
  padding?: Sides;
  border?: { widthMm: Mm; radiusMm?: Mm; dash?: [Mm, Mm]; sides?: ("top"|"right"|"bottom"|"left")[] };
  fill?: "none" | "black" | "white";     // Default none
  clip?: boolean;                        // Default true
  children: Node[];
  repeat?: { field: string; max?: number };   // D-171: Kinder einmal je Element eines list-Felds
}
interface FlowLayout {
  mode: "flow";
  direction: "row" | "column";
  gap?: Mm;                                                        // Default 0
  justify?: "start" | "center" | "end" | "space-between" | "space-around" | "space-evenly";
  align?: "start" | "center" | "end" | "stretch";                  // Default stretch
  wrap?: boolean;                                                  // Default false
  dividers?: { widthMm: Mm; dash?: [Mm, Mm]; insetMm?: Mm; role?: "cut" };  // Linien zwischen sichtbaren Kindern, mittig in der Lücke; role wie LineNode.role (D-170)
}
interface AbsoluteLayout { mode: "absolute" }
```

`flow` wird 1:1 auf **Yoga** (Flexbox) abgebildet; Yoga ist die normative Layout-Semantik. Kinder eines `absolute`-Rahmens werden nach `box` platziert, in Dokumentreihenfolge gezeichnet (später = oben).

**Wiederholung (D-171).** Ein `flow`-Rahmen mit `repeat` zeichnet seine Kinder einmal je Element des Felds `repeat.field` (Typ `list`), in Reihenfolge, im eigenen Layout (Richtung, Lücke, `dividers`). Innerhalb gelten `{{item.<key>}}` (Wert des Elements bzw. Default des Element-Felds) und `{{repeat.index}}`/`{{repeat.count}}` (ab 1); alle übrigen Bindungen sehen die äußeren Felder. Regeln: nur in `flow`-Rahmen, nicht verschachtelt, Bilder aus `item.*` (noch) nicht. Mehr als `max` (höchstens 200) Elemente → Warnung `repeat_truncated`, der Rest entfällt. Das erste Element behält die Knoten-IDs, weitere bekommen das Präfix `<n>~` (Layout-Ergebnis). Eine leere Liste zeichnet nichts.

### 3.3.2 Text

```ts
interface TextNode extends NodeBase {
  type: "text";
  content: string | Span[];                    // Bindungen erlaubt (3.5)
  style?: TextStyle;                           // fehlende Werte aus defaults
  fit?: { mode: "none" | "shrink" | "grow" | "both"; minSizeMm?: Mm; maxSizeMm?: Mm };
                                               // Default { mode: "shrink", minSizeMm: 1.5 }
  wrap?: "word" | "char" | "none";             // Default "word"; "word" bricht überlange Wörter zusätzlich nach Zeichen
  maxLines?: number;                           // Default unbegrenzt
  overflow?: "clip" | "ellipsis";              // Default "ellipsis"
  alignH?: "left" | "center" | "right" | "justify";   // Default left
  alignV?: "top" | "middle" | "bottom";        // Default middle
  hideWhenEmpty?: boolean;                     // Default true
}
interface Span { text: string; bold?: boolean; italic?: boolean; underline?: boolean; scale?: number; font?: FontRef }
interface TextStyle {
  font?: FontRef;
  sizeMm?: Mm;                 // Em-Größe in mm
  lineHeight?: number;
  letterSpacingMm?: Mm;
  transform?: "none" | "uppercase" | "lowercase";
  underline?: boolean; strike?: boolean;
}
interface FontRef {
  family: string;              // z. B. "Inter", "Bahnschrift"
  weight?: number;             // 100..900, Default 400
  style?: "normal" | "italic";
  assetId?: string;            // "sha256:<hex>" – bindet exakt eine Font-Datei
}
```

Intrinsische Größe für Flow-Layout: Breite = breiteste Zeile bei Nenngröße ohne Umbruch; Höhe = Zeilenanzahl bei gegebener Breite × Zeilenhöhe (Yoga-Measure-Funktion, siehe 04).

### 3.3.3 Barcode

```ts
interface BarcodeNode extends NodeBase {
  type: "barcode";
  symbology: "qr" | "datamatrix" | "code128" | "gs1-128" | "ean13" | "ean8" | "upca" | "code39" | "pdf417" | "aztec";
  value: string;                                  // Bindungen erlaubt
  ecc?: "L" | "M" | "Q" | "H";                    // nur qr, Default "M"
  quietZoneModules?: number;                      // Default je Symbologie (04)
  minModuleDots?: number;                         // Default 2 (2D) / 2 (1D); unterschritten → Diagnose
  humanReadable?: boolean;                        // nur 1D, Default true
  humanReadableStyle?: TextStyle;
  alignH?: "left" | "center" | "right";           // Default center
  alignV?: "top" | "middle" | "bottom";           // Default middle
  hideWhenEmpty?: boolean;                        // Default true
}
```
Intrinsisch: 2D-Codes haben `aspectRatio = 1` (QR, Aztec, quadratische DataMatrix), wenn nicht explizit gesetzt.

### 3.3.4 Bild

```ts
interface ImageNode extends NodeBase {
  type: "image";
  source: { assetId: string } | { binding: string };   // binding: z. B. "{{logo}}" (Feld vom Typ image)
  fit?: "contain" | "cover" | "fill" | "none";          // Default contain
  alignH?: "left" | "center" | "right";
  alignV?: "top" | "middle" | "bottom";
  dither?: "threshold" | "floyd-steinberg" | "atkinson" | "ordered";  // Default "atkinson"
  threshold?: number;          // 0..255, Default 128
  brightness?: number;         // -100..100, Default 0
  contrast?: number;           // -100..100, Default 0
  invertImage?: boolean;
}
```

### 3.3.5 Formen, Linien, Pfade, Tabellen

```ts
interface ShapeNode extends NodeBase {
  type: "shape"; shape: "rect" | "ellipse";
  fill?: "none" | "black" | "white";
  stroke?: { widthMm: Mm; dash?: [Mm, Mm] };
  radiusMm?: Mm;                              // nur rect
}
interface LineNode extends NodeBase {
  type: "line";
  direction: "horizontal" | "vertical" | "diagonal-down" | "diagonal-up";   // innerhalb der eigenen Box
  widthMm: Mm; dash?: [Mm, Mm]; cap?: "butt" | "round";
  role?: "cut";   // Schnittlinie (D-170): ohne dash gestrichelt 1,2/0,8 mm; Studio/PDF kennzeichnen sie, Hub meldet ihre Lage
}
interface PathNode extends NodeBase {
  type: "path";
  d: string;                                   // SVG-Pfaddaten
  viewBox: [number, number, number, number];   // wird in die Box eingepasst
  preserveAspect?: boolean;                    // Default true (contain)
  fill?: "none" | "black" | "white"; fillRule?: "nonzero" | "evenodd";
  stroke?: { widthMm: Mm; dash?: [Mm, Mm] };   // widthMm in Etikett-mm, nicht viewBox-Einheiten
}
interface TableNode extends NodeBase {
  type: "table";
  columns: { weight: number; alignH?: "left" | "center" | "right"; header?: string }[];
  rows: string[][] | { binding: string };      // binding auf Feld vom Typ "rows"
  style?: TextStyle;                           // gemeinsame Schrift; Fit: gleichmäßiges Verkleinern bis minSizeMm
  minSizeMm?: Mm;
  borders?: "none" | "outer" | "all" | "horizontal";
  borderWidthMm?: Mm;                          // Default 0.25
  cellPaddingMm?: Mm;                          // Default 0.5
}
```

### 3.3.6 Bausteine (Komponenten)

```ts
interface ComponentNode extends NodeBase {
  type: "component";
  componentId: string; version: number;        // fest gebunden
  fieldMap?: Record<string, string>;           // Feld der Komponente → Ausdruck im Dokument, z. B. { "title": "{{name}}" }
}
```
Vor dem Layout werden Komponenten expandiert (Knoten-IDs werden mit `<nodeId>/` präfixiert). Zyklen sind ein Validierungsfehler.

### 3.3.7 Kabelfähnchen

```ts
interface CableFlagNode extends NodeBase {
  type: "cableFlag";
  cableDiameterMm: Mm;          // > 0
  wrapAllowanceMm?: Mm;         // Zuschlag zum Umfang, Default 1.0
  axis?: "horizontal" | "vertical";   // Richtung, in der gewickelt wird; Default: längere Seite des Rahmens
  face: FrameNode;              // Inhalt einer Fahnenseite
  faceBRotation?: 0 | 180;      // Default 180  [HW-VERIFY: physisch prüfen]
  wrapGuides?: boolean;         // feine gestrichelte Hilfslinien am Wickelbereich, Default false
}
```
Expansion: Länge entlang `axis` = L; Wickelbereich = π·d + Zuschlag, mittig; zwei Fahnenflächen à `(L − Wickel)/2`. Fläche A = `face`, Fläche B = Kopie von `face` (IDs mit `b/` präfixiert), gedreht um `faceBRotation`. Ist eine Fläche < 6 mm → Validierungsfehler `cable_flag_too_short`.

## 3.4 Bedingungen

```ts
type Condition =
  | { all: Condition[] } | { any: Condition[] } | { not: Condition }
  | { field: string; op: "empty" | "notEmpty" | "truthy" }
  | { field: string; op: "eq" | "neq"; value: string | number | boolean }
  | { labelWidthMm?: { min?: Mm; max?: Mm }; labelHeightMm?: { min?: Mm; max?: Mm } };   // „Breakpoints“
```
`field` darf auch eingebaute Variablen nennen (`copy.index` …). Größenbedingungen beziehen sich auf die aufgelöste Etikettgröße (nach 3.8).

## 3.5 Bindungen (Ausdrücke)

In `TextNode.content`, `Span.text`, `BarcodeNode.value`, `ImageNode.source.binding`, Tabellenzellen und `fieldMap`-Werten.

Grammatik (normativ):
```
template   := ( literal | "{{" ws expr ws "}}" )*
literal    := beliebige Zeichen; "\{{" ergibt literal "{{"
expr       := path ( ws "|" ws filter )*
path       := ident ( "." ident )*           ident := [A-Za-z_][A-Za-z0-9_]*
filter     := ident ( "(" arg ( "," ws arg )* ")" )?
arg        := string | number                string := '"' ( [^"\\] | "\\" . )* '"'
```

Auflösung `path`: zuerst eingebaute Variablen (`now`, `today`, `copy.*`, `record.*`, `page.*`, `counter.*`, `printer.*`, `media.*`, `user.*`, `job.*`), dann Felder. Unbekannter Pfad = Validierungsfehler `unknown_reference`.

| Eingebaut | Wert |
|---|---|
| `now` / `today` | Zeitpunkt der Job-Erzeugung (Hub-Zeitzone); Default-Format `YYYY-MM-DD HH:mm` / `YYYY-MM-DD` |
| `copy.index`, `copy.count` | 1-basiert, Kopie innerhalb eines Datensatzes |
| `record.index`, `record.count` | 1-basiert, Datensatz in Serien-/Listenjobs |
| `page.index`, `page.count`, `page.name` | Seite innerhalb des Dokuments |
| `counter.<name>` | nächster Wert des benannten Zählers (05), atomar beim Anlegen des Jobs vergeben, je Etikett ein Wert |
| `printer.name`, `media.name` | |
| `user.name` | Anzeigename des Benutzers bzw. API-Key-Name |
| `job.id` | kurze Job-ID (8 Zeichen) |

Filter (alle MÜSSEN implementiert werden; unbekannter Filter = Validierungsfehler):

| Filter | Wirkung |
|---|---|
| `upper`, `lower`, `title`, `trim` | Text |
| `default("x")` | wenn leer |
| `truncate(n)` / `truncate(n, "…")` | auf n Zeichen (Grapheme) kürzen |
| `pad(n)` / `pad(n, "0")` | links auffüllen |
| `slice(a)` / `slice(a, b)` | Teilstring (Grapheme) |
| `replace("a", "b")` | alle Vorkommen |
| `prefix("x")`, `suffix("x")` | nur wenn nicht leer |
| `date("DD.MM.YYYY")` | Tokens: `YYYY YY MMMM MMM MM M DD D dddd ddd HH H mm ss`, Locale = Hub-Sprache; Eingabe ISO-8601 |
| `number(d)` | d Nachkommastellen, Locale-Formatierung |
| `json` | JSON-String (für QR-Inhalte) |

Fehlende optionale Felder ergeben `""`. Werte werden als String eingesetzt (Booleans `ja`/`nein` in DE, `yes`/`no` in EN; Zahlen locale-unabhängig ohne Filter).

## 3.6 Felder

```ts
interface FieldDef {
  key: string;                 // /^[a-z][a-z0-9_]{0,63}$/
  label: string;
  type: "text" | "multiline" | "number" | "integer" | "boolean" | "date" | "datetime"
      | "enum" | "url" | "image" | "rows" | "list";
  required: boolean;
  default?: unknown;
  placeholder?: string;
  help?: string;
  options?: { value: string; label: string }[];   // enum
  pattern?: string;                               // text: ECMAScript-Regex, vollständiger Treffer
  minLength?: number; maxLength?: number;          // text/multiline
  min?: number; max?: number;                      // number/integer; list: Anzahl Elemente
  sample?: unknown;                                // Beispielwert für Vorschau/Thumbnail
  group?: string; order?: number;                  // Formularaufbau
  sourceHint?: string;                             // Freitext-Hinweis für Integrationen, z. B. "item.location.path"
  itemFields?: FieldDef[];                         // list: Felder eines Elements (ohne weitere Listen)
}
```
- `image`-Werte: `{ assetId }`, Data-URL (PNG/JPEG/WebP, ≤ 5 MB) oder HTTPS-URL (nur wenn Admin-Einstellung `allowRemoteImages` aktiv; Hub lädt mit 5 s Timeout, ≤ 5 MB).
- `rows`-Werte: `string[][]`.
- `list`-Werte (D-171): Array von Objekten nach `itemFields`; jedes Element wird wie ein eigener Datensatz geprüft, Fehlerpfad `feld[i].key` (ab 0). Ohne `sample` erzeugt die Vorschau zwei Beispiel-Elemente. Der Vertrags-Hash bezieht die Element-Felder ein; inkompatible Änderungen der Element-Felder zählen als Typänderung.
- Datenvalidierung erzeugt pro Feld Fehler mit Code (`required`, `type`, `pattern`, `range`, `length`, `option`).

## 3.7 Vorlagen-Metadaten (außerhalb des Dokuments, im Hub gespeichert)

```ts
interface TemplateMeta {
  id: string;                    // Slug /^[a-z0-9][a-z0-9-]{0,63}$/, unveränderlich
  name: string; description?: string; tags: string[];
  favorite: boolean; archived: boolean;
  recommendedMediaProfileIds: string[];
  currentVersion: number;
  kind: "template" | "component" | "quickformat";
}
```
Eine Vorlagenversion = `{ templateId, version, document: LabelDocument, createdAt, createdBy, changeNote?, contractHash }`. `contractHash` = SHA-256 über die kanonisch serialisierte Liste `(key, type, required, options)` aller Felder; ändert er sich, ist es eine Vertragsänderung (TPL-03).

## 3.8 Größenauflösung (normativ)

Eingabe: Dokument, Medium des Druckers (`mediaWidthMm` quer zum Kopf, `mediaLengthMm` in Vorschubrichtung oder `null` = endlos), Policy (`hold` | `fit` | `fill` | `ignore`), Toleranz 0,5 mm.

1. **fixed** `(w, h)`:
   - `|w−W|≤tol ∧ |h−H|≤tol` → Layout bei (w,h), Drehung 0.
   - sonst `|w−H|≤tol ∧ |h−W|≤tol` → Layout bei (w,h), Drehung 90 (Richtung per Drucker-Einstellung `autoRotateDirection`, Default cw).
   - sonst Konflikt: `hold` → Job-Hold `media_mismatch`; `fit` → Layout bei (w,h), gleichmäßig skaliert in (W,H) eingepasst, zentriert (Drehung 0/90, je nachdem was größer ausfällt); `fill` → skaliert, sodass (W,H) gefüllt wird, mittig beschnitten; `ignore` → Layout bei (w,h) ohne Skalierung, oben links, beschnitten.
   - Endlosmedium: H := h.
2. **flexible**:
   - Zielgröße (W,H); bei `orientation = landscape` und W < H (bzw. `portrait` und W > H) → Layout bei (H,W), Drehung 90.
   - Liegt die Layoutgröße außerhalb min/max → Konflikt wie oben (`fit` skaliert auf die nächstgelegene erlaubte Größe).
   - Endlosmedium: mit `autoLength` → Root wird mit undefinierter Höhe gelayoutet, Höhe = Inhaltshöhe geklemmt auf [minMm, maxMm]; ohne → H := designHeightMm.
3. Ergebnis: `ResolvedSize { layoutWidthMm, layoutHeightMm, rotation: 0|90|180|270, scale, offsetMm }`. Danach wird die Drucker-`outputRotation` zusätzlich angewendet (04).

Vorschauen im Studio ohne Drucker verwenden die Designgröße (`fixed` bzw. `designWidth/Height`).

## 3.9 Eingebaute Schnellformate

Als `kind: "quickformat"` mitgelieferte Vorlagen (nicht löschbar, kopierbar). Felder in Klammern.

| ID | Aufbau |
|---|---|
| `qf-text` | Spalte, ein Text (text: multiline), Shrink/Grow, zentriert |
| `qf-text-qr` | Zeile: QR (qr) links (aspectRatio 1) + Text (text) rechts, grow 1 |
| `qf-qr-caption` | Spalte: QR oben grow 1, Text unten (max. 2 Zeilen) |
| `qf-code` | Ein Text in Monospace-Schrift, Grow, `maxLines: 1` |
| `qf-date` | Text `{{today \| date("DD.MM.YYYY")}}` + optionaler Text (note) |
| `qf-two-lines` | Titel (title, fett, ~65 % Höhe) + Untertitel (subtitle) |
| `qf-image` | Bild (image), contain |
| `qf-address` | Absender klein (sender, optional) + Linie + Empfänger (address: multiline) |
| `qf-cable` | Kabelfähnchen mit Text (text) und optional QR (qr), Durchmesser als Feld (diameter, number, Default 6) |

## 3.10 Beispiel (Inventar-Etikett, größenunabhängig)

```json
{
  "format": "tagwerk.label/1",
  "meta": { "name": "Inventar" },
  "size": { "mode": "flexible", "designWidthMm": 50, "designHeightMm": 25, "minHeightMm": 12 },
  "orientation": "landscape",
  "fields": [
    { "key": "name", "label": "Bezeichnung", "type": "text", "required": true, "sample": "Akkuschrauber" },
    { "key": "id", "label": "Inventar-Nr.", "type": "text", "required": true, "pattern": "^[A-Z0-9-]{3,20}$", "sample": "INV-00423" },
    { "key": "place", "label": "Ort", "type": "text", "required": false, "sample": "Keller / Regal 2" }
  ],
  "pages": [{
    "id": "p1",
    "root": {
      "id": "root", "type": "frame", "padding": 1.5,
      "layout": { "mode": "flow", "direction": "row", "gap": 1.5, "align": "stretch" },
      "children": [
        { "id": "qr", "type": "barcode", "symbology": "qr", "value": "{{id}}", "flex": { "aspectRatio": 1 } },
        { "id": "col", "type": "frame", "flex": { "grow": 1, "shrink": 1, "basis": 0 },
          "layout": { "mode": "flow", "direction": "column", "gap": 0.5 },
          "children": [
            { "id": "t", "type": "text", "content": "{{name}}", "flex": { "grow": 1 },
              "style": { "font": { "family": "Inter", "weight": 700 }, "sizeMm": 6 },
              "fit": { "mode": "both", "minSizeMm": 2, "maxSizeMm": 9 }, "maxLines": 2 },
            { "id": "i", "type": "text", "content": "{{id}}",
              "style": { "font": { "family": "JetBrains Mono" }, "sizeMm": 2.8 }, "fit": { "mode": "none" } },
            { "id": "o", "type": "text", "content": "{{place}}", "style": { "sizeMm": 2.4 },
              "visibleWhen": { "labelHeightMm": { "min": 20 } } }
          ] }
      ]
    }
  }]
}
```

## 3.11 Validierung

`validateDocument(doc) → Diagnostic[]` und `validateData(doc, data) → Diagnostic[]` in `packages/label-format`, identisch in Browser und Hub.

```ts
interface Diagnostic {
  severity: "error" | "warning" | "info";
  code: string;                // z. B. "unknown_reference", "duplicate_id", "text_overflow", "barcode_module_too_small"
  message: string;             // menschenlesbar, Sprache des Aufrufers
  nodeId?: string; pageId?: string; field?: string;
  details?: Record<string, unknown>;
}
```
Schema-Fehler und Bindungsfehler sind `error` (Speichern/Drucken blockiert). Layout-Diagnosen entstehen erst beim Rendern (04) und sind `warning`, außer `barcode_unreadable` und `content_outside_printable_area` (Konfigurierbar: Drucken mit Bestätigung).
