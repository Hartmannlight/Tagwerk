# Tagwerk label format – guide for models (`tagwerk.label/1`)

A label is a JSON document. Lengths are **millimetres**; `"50%"` means a percentage of the parent frame's inner
size. Origin top left, y downwards. Prefer **flow layout** (flexbox): it adapts to every label size. The hub validates
every document; call `validate_document` and `render_preview` and look at the image before you save or print.

## Root

```
{ "format": "tagwerk.label/1",
  "meta": { "name": "…" },
  "size": { "mode": "flexible", "designWidthMm": 50, "designHeightMm": 25 }   // or { "mode": "fixed", "widthMm": 50, "heightMm": 25 }
  "orientation": "any" | "landscape" | "portrait",
  "fields": [ … ],                       // inputs the label needs (may be empty)
  "pages": [ { "id": "p1", "root": { "id": "root", "type": "frame", … } } ] }
```

- `flexible`: designed at `designWidthMm × designHeightMm`, scaled/laid out for the loaded media; optional
  `minWidthMm/maxWidthMm/minHeightMm/maxHeightMm`. `fixed`: exactly that size.
- Every node has an `id` (`[A-Za-z0-9_-]`, unique in the document). Limits: ≤ 500 nodes, depth ≤ 16, 1–20 pages
  (a cable flag or "front/back" uses pages).

## Frames

`{ "type": "frame", "layout": { "mode": "flow", "direction": "row"|"column", "gap": 1, "justify": "start"|"center"|"end"|"space-between", "align": "stretch"|"start"|"center"|"end" }, "padding": 1.5, "border": { "widthMm": 0.3, "radiusMm": 1 }, "fill": "none"|"black", "children": [ … ] }`

- Children of a **flow** frame use `flex`: `{ "grow": 1, "shrink": 1, "basis": 0 }` to share space,
  `{ "aspectRatio": 1, "shrink": 0 }` for square codes, `minWidth/maxWidth/minHeight/maxHeight`, `margin`.
- `{ "mode": "absolute" }` frames place children by `box`: `{ "x": 0, "y": "50%", "width": "100%", "height": 8, "anchorX": "left"|"center"|"right", "anchorY": "top"|"middle"|"bottom" }`.
- `layout.dividers: { "widthMm": 0.3 }` draws lines between children. `invert: true` prints white on black.
- `repeat: { "field": "items" }` on a flow frame draws its children once per element of a `list` field; inside,
  use `{{item.<key>}}` and `{{repeat.index}}`.

## Elements

| type | key properties |
|---|---|
| `text` | `content` (with bindings), `style: { sizeMm, font: { family: "Inter", weight: 700 }, transform: "uppercase" }`, `fit: { mode: "shrink"|"grow"|"both"|"none", minSizeMm, maxSizeMm }` (default shrink, min 1.5 mm), `alignH`, `alignV`, `maxLines`, `wrap` |
| `barcode` | `symbology`: `qr`, `datamatrix`, `code128`, `gs1-128`, `ean13`, `ean8`, `upca`, `code39`, `pdf417`, `aztec`; `value`; `ecc` (qr); `humanReadable` (1D) |
| `image` | `source: { "binding": "{{logo}}" }` (field of type image) or `{ "assetId": "sha256:…" }`; `fit`, `dither` |
| `shape` | `shape: "rect"|"ellipse"`, `fill`, `stroke: { widthMm }`, `radiusMm` |
| `line` | `direction: "horizontal"|"vertical"`, `widthMm`, `dash: [1, 1]`, `role: "cut"` (cut mark) |
| `table` | `columns: [{ weight, header?, alignH? }]`, `rows: [["a","b"]]` or `{ "binding": "{{rows}}" }` |
| `cableFlag` | `cableDiameterMm`, `face` (a frame printed twice, around the wrap area) |

Text sizes: ≥ 2 mm stays readable on 203 dpi; titles 5–10 mm. Leave 1–2 mm padding on the root. Use `fit` instead of
guessing font sizes: a text with `flex.grow: 1` and `fit.mode: "both"` fills its space.

## Fields and bindings

Field: `{ "key": "name", "label": "Bezeichnung", "type": "text", "required": true, "sample": "Akkuschrauber" }`.
Types: `text`, `multiline`, `number`, `integer`, `boolean`, `date`, `datetime`, `enum` (`options: [{value,label}]`),
`url`, `image`, `rows` (string[][]), `list` (`itemFields`). Optional: `default`, `pattern`, `maxLength`, `min/max`.
Always give a `sample`, previews use it.

Bindings in `content`, `value`, table cells: `{{name}}`, `{{name | upper}}`, `{{best_before | date("DD.MM.YYYY")}}`,
`{{id | prefix("#")}}`, `{{weight | number(1) | suffix(" kg")}}`, `{{note | default("–")}}`, `{{today}}`,
`{{counter.inventory | pad(5, "0")}}`, `{{copy.index}}/{{copy.count}}`. Unknown names or filters are errors.

Conditions (`visibleWhen`, hidden nodes take no space): `{ "field": "note", "op": "notEmpty" }`,
`{ "field": "kind", "op": "eq", "value": "bio" }`, `{ "all": […] }`, `{ "any": […] }`, `{ "not": … }`,
size breakpoints `{ "labelHeightMm": { "min": 20 } }`.

## Example 1 – inventory label (QR + text column)

```json
{"format":"tagwerk.label/1","meta":{"name":"Inventar"},"size":{"mode":"flexible","designWidthMm":50,"designHeightMm":25,"minHeightMm":12},"orientation":"landscape",
"fields":[{"key":"name","label":"Bezeichnung","type":"text","required":true,"sample":"Akkuschrauber"},{"key":"id","label":"Inventar-Nr.","type":"text","required":true,"pattern":"^[A-Z0-9-]{3,20}$","sample":"INV-00423"},{"key":"place","label":"Ort","type":"text","required":false,"sample":"Keller / Regal 2"}],
"pages":[{"id":"p1","root":{"id":"root","type":"frame","padding":1.5,"layout":{"mode":"flow","direction":"row","gap":1.5},"children":[
 {"id":"qr","type":"barcode","symbology":"qr","value":"{{id}}","flex":{"aspectRatio":1,"shrink":0}},
 {"id":"col","type":"frame","flex":{"grow":1,"shrink":1,"basis":0},"layout":{"mode":"flow","direction":"column","gap":0.5},"children":[
  {"id":"name","type":"text","content":"{{name}}","style":{"sizeMm":5,"font":{"family":"Inter","weight":700}},"fit":{"mode":"shrink","minSizeMm":2},"maxLines":2,"flex":{"grow":1,"shrink":1,"basis":0}},
  {"id":"idt","type":"text","content":"{{id}}","style":{"sizeMm":3}},
  {"id":"place","type":"text","content":"{{place}}","style":{"sizeMm":2.5},"visibleWhen":{"field":"place","op":"notEmpty"}}]}]}}]}
```

## Example 2 – spice jar (title, dates, optional organic badge)

```json
{"format":"tagwerk.label/1","meta":{"name":"Gewürzglas"},"size":{"mode":"flexible","designWidthMm":40,"designHeightMm":30},"orientation":"any",
"fields":[{"key":"name","label":"Gewürz","type":"text","required":true,"sample":"Kreuzkümmel"},{"key":"filled","label":"Abgefüllt","type":"date","required":true,"sample":"2026-03-01"},{"key":"best_before","label":"MHD","type":"date","required":false,"sample":"2027-03-01"},{"key":"organic","label":"Bio","type":"boolean","required":false,"default":false,"sample":true}],
"pages":[{"id":"p1","root":{"id":"root","type":"frame","padding":1.5,"border":{"widthMm":0.4,"radiusMm":2},"layout":{"mode":"flow","direction":"column","gap":1,"align":"stretch"},"children":[
 {"id":"title","type":"text","content":"{{name}}","style":{"sizeMm":7,"font":{"family":"Inter","weight":700}},"fit":{"mode":"both","minSizeMm":2,"maxSizeMm":12},"alignH":"center","flex":{"grow":1,"shrink":1,"basis":0}},
 {"id":"line","type":"line","direction":"horizontal","widthMm":0.3,"flex":{"minHeight":0.3}},
 {"id":"info","type":"frame","layout":{"mode":"flow","direction":"row","justify":"space-between","align":"center"},"children":[
  {"id":"dates","type":"text","content":"{{filled | date(\"DD.MM.YY\")}}{{best_before | date(\"DD.MM.YY\") | prefix(\" · MHD \")}}","style":{"sizeMm":2.5}},
  {"id":"bio","type":"text","content":"BIO","invert":true,"style":{"sizeMm":2.5,"font":{"family":"Inter","weight":700}},"alignH":"center","flex":{"minWidth":8},"visibleWhen":{"field":"organic","op":"truthy"}}]}]}}]}
```

## Example 3 – address label (multiline, sender line)

```json
{"format":"tagwerk.label/1","meta":{"name":"Adresse"},"size":{"mode":"flexible","designWidthMm":89,"designHeightMm":36},"orientation":"landscape",
"fields":[{"key":"sender","label":"Absender","type":"text","required":false,"sample":"Werkstatt · Hauptstr. 1 · 12345 Musterstadt"},{"key":"address","label":"Empfänger","type":"multiline","required":true,"sample":"Erika Mustermann\nBeispielweg 7\n54321 Beispielstadt"}],
"pages":[{"id":"p1","root":{"id":"root","type":"frame","padding":[2,3,2,3],"layout":{"mode":"flow","direction":"column","gap":1},"children":[
 {"id":"sender","type":"text","content":"{{sender}}","style":{"sizeMm":2,"underline":true},"maxLines":1},
 {"id":"addr","type":"text","content":"{{address}}","style":{"sizeMm":5,"lineHeight":1.2},"fit":{"mode":"shrink","minSizeMm":2.5},"alignV":"middle","flex":{"grow":1,"shrink":1,"basis":0}}]}}]}
```

## Example 4 – cable flag (text + QR on both sides of the wrap)

```json
{"format":"tagwerk.label/1","meta":{"name":"Kabel"},"size":{"mode":"flexible","designWidthMm":60,"designHeightMm":12},"orientation":"landscape",
"fields":[{"key":"text","label":"Text","type":"text","required":true,"sample":"PSU-1 → USV"},{"key":"qr","label":"QR-Inhalt","type":"text","required":false,"sample":"K-0815"}],
"pages":[{"id":"p1","root":{"id":"root","type":"frame","padding":0,"layout":{"mode":"flow","direction":"row"},"children":[
 {"id":"flag","type":"cableFlag","cableDiameterMm":6,"flex":{"grow":1,"shrink":1,"basis":0},"face":{"id":"face","type":"frame","padding":1,"layout":{"mode":"flow","direction":"row","gap":1},"children":[
  {"id":"code","type":"barcode","symbology":"qr","value":"{{qr}}","flex":{"aspectRatio":1,"shrink":0}},
  {"id":"label","type":"text","content":"{{text}}","style":{"sizeMm":4,"font":{"family":"Inter","weight":700}},"fit":{"mode":"both","minSizeMm":1.5,"maxSizeMm":8},"flex":{"grow":1,"shrink":1,"basis":0}}]}}]}}]}
```

## Example 5 – shelf label with a large Code 128

```json
{"format":"tagwerk.label/1","meta":{"name":"Regal"},"size":{"mode":"flexible","designWidthMm":70,"designHeightMm":30},"orientation":"landscape",
"fields":[{"key":"location","label":"Lagerplatz","type":"text","required":true,"pattern":"^[A-Z0-9-]{2,16}$","sample":"A-03-2"},{"key":"desc","label":"Inhalt","type":"text","required":false,"sample":"Schrauben M4"}],
"pages":[{"id":"p1","root":{"id":"root","type":"frame","padding":1.5,"layout":{"mode":"flow","direction":"column","gap":1},"children":[
 {"id":"loc","type":"text","content":"{{location}}","style":{"sizeMm":9,"font":{"family":"Inter","weight":800}},"fit":{"mode":"both","minSizeMm":3,"maxSizeMm":14},"alignH":"center","flex":{"grow":1,"shrink":1,"basis":0}},
 {"id":"bc","type":"barcode","symbology":"code128","value":"{{location}}","humanReadable":false,"flex":{"grow":1,"shrink":1,"basis":0}},
 {"id":"desc","type":"text","content":"{{desc}}","style":{"sizeMm":3},"alignH":"center","maxLines":1,"visibleWhen":{"field":"desc","op":"notEmpty"}}]}}]}
```

## Example 6 – shipping label 100×150 (absolute header, table, DataMatrix)

```json
{"format":"tagwerk.label/1","meta":{"name":"Versand"},"size":{"mode":"fixed","widthMm":100,"heightMm":150},"orientation":"portrait",
"fields":[{"key":"to","label":"Empfänger","type":"multiline","required":true,"sample":"Erika Mustermann\nBeispielweg 7\n54321 Beispielstadt"},{"key":"order","label":"Auftrag","type":"text","required":true,"sample":"A-2026-0042"},{"key":"items","label":"Positionen","type":"rows","required":false,"sample":[["2","Akku 18 V"],["1","Ladegerät"]]},{"key":"weight","label":"Gewicht (kg)","type":"number","required":false,"sample":2.4}],
"pages":[{"id":"p1","root":{"id":"root","type":"frame","padding":4,"layout":{"mode":"flow","direction":"column","gap":3},"children":[
 {"id":"head","type":"frame","fill":"black","padding":2,"layout":{"mode":"flow","direction":"row","justify":"space-between","align":"center"},"flex":{"minHeight":14},"children":[
  {"id":"brand","type":"text","content":"VERSAND","invert":true,"style":{"sizeMm":7,"font":{"family":"Inter","weight":800}}},
  {"id":"kg","type":"text","content":"{{weight | number(1) | suffix(\" kg\")}}","invert":true,"style":{"sizeMm":5},"alignH":"right"}]},
 {"id":"to","type":"text","content":"{{to}}","style":{"sizeMm":7,"lineHeight":1.2},"fit":{"mode":"shrink","minSizeMm":3},"flex":{"grow":2,"shrink":1,"basis":0}},
 {"id":"tbl","type":"table","columns":[{"weight":1,"header":"Anz.","alignH":"right"},{"weight":5,"header":"Artikel"}],"rows":{"binding":"{{items}}"},"style":{"sizeMm":3.5},"borders":"horizontal","flex":{"grow":1,"shrink":1,"basis":0}},
 {"id":"foot","type":"frame","layout":{"mode":"flow","direction":"row","gap":3,"align":"center"},"flex":{"minHeight":25},"children":[
  {"id":"dm","type":"barcode","symbology":"datamatrix","value":"{{order}}","flex":{"aspectRatio":1,"shrink":0}},
  {"id":"ord","type":"text","content":"{{order}}","style":{"sizeMm":6,"font":{"family":"Inter","weight":700}},"flex":{"grow":1,"shrink":1,"basis":0}}]}]}}]}
```

## Checklist

1. `fields` cover every `{{…}}` you use; each has a `sample`.
2. Codes get enough room (`aspectRatio: 1` for 2D, ≥ 10 mm height for 1D) – a diagnostic warns if modules get too small.
3. Render the preview, read the diagnostics (`text_overflow`, `text_small`, `barcode_module_too_small`), fix, render again.
4. Save with `create_template`; print with `print` – prints from AI keys may be held for confirmation in the studio.
