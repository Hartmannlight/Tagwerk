# API-Beispiele

Basis-URL `http://<hub>:8080/api/v1`. Die vollständige Beschreibung liefert der Hub selbst als OpenAPI
(`GET /api/v1/openapi.json`); Spec-Kapitel 6 ist die Referenz. Fehler kommen als `application/problem+json` mit `code`,
`detail` und ggf. `errors[]`/`diagnostics[]`.

Ein **API-Schlüssel** entsteht im Studio unter Integrationen → API-Schlüssel (Scopes z. B. `print`, `render`,
`templates:read`; optional auf Ziele beschränkt). Der Token `tw_…` wird nur einmal angezeigt.

```sh
export TW=http://labels.example.lan:8080/api/v1
export TOKEN=tw_…
```

## Ein Etikett drucken

```sh
curl -s "$TW/print" -H "Authorization: Bearer $TOKEN" -H "Content-Type: application/json" \
  -H "Idempotency-Key: item-4711-label-1" \
  -d '{ "template": "inventar", "target": "werkstatt",
        "data": { "name": "Akkuschrauber", "id": "INV-00423", "place": "Keller" } }'
```

Antwort `201` mit dem Auftrag (`id`, `state`, `labelCount`, …). Derselbe `Idempotency-Key` mit demselben Inhalt liefert
den vorhandenen Auftrag (`200`), mit anderem Inhalt `409 idempotency_conflict` – Wiederholungen nach Netzfehlern drucken
also nicht doppelt. Statt `target` geht `printer` (Drucker-ID); ohne beides druckt der Standarddrucker.

Welche Felder eine Vorlage erwartet: `GET $TW/templates/inventar/fields` bzw. `?format=jsonschema`.

## Serie

```json
{ "template": "inventar", "records": [ { "name": "Bohrer", "id": "INV-1" }, { "name": "Säge", "id": "INV-2" } ], "copies": 2 }
```

## Etiketten-Satz (mehrere verschiedene Etiketten, in Reihenfolge)

```sh
curl -s "$TW/print/batch" -H "Authorization: Bearer $TOKEN" -H "Content-Type: application/json" \
  -H "Idempotency-Key: srv-db-01" \
  -d '{ "title": "srv-db-01",
        "items": [
          { "template": "server-front", "data": { "name": "srv-db-01" } },
          { "template": "kabel", "data": { "text": "PSU1" }, "copies": 2 },
          { "template": "ports", "data": { "host": "srv-db-01", "ports": [ { "name": "eth0" }, { "name": "ipmi" } ] } }
        ] }'
```

Alle Einträge werden vorher geprüft; ist einer ungültig, entsteht nichts und die Antwort `422 batch_invalid` nennt in
`items[]` den `index` und den Fehler. Fortschritt: `GET $TW/batches/<id>`; nachdrucken:
`POST $TW/batches/<id>/reprint` mit `{ "confirm": true }`.

`ports` im Beispiel ist ein **Listenfeld**: die Vorlage wiederholt einen Rahmen je Eintrag (`{{item.name}}`).

## Vorschau ohne Druck

```sh
# PNG des ersten Etiketts
curl -s "$TW/render?format=png" -H "Authorization: Bearer $TOKEN" -H "Content-Type: application/json" \
  -d '{ "template": "inventar", "data": { "name": "Bohrer", "id": "INV-1" } }' -o vorschau.png
# alle Etiketten eines Satzes als ein PDF in echter Größe
curl -s "$TW/render/batch?format=pdf" -H "Authorization: Bearer $TOKEN" -H "Content-Type: application/json" \
  -d '{ "items": [ { "template": "inventar", "data": { "name": "Bohrer", "id": "INV-1" } } ] }' -o satz.pdf
```

## Webhooks

Studio → Integrationen → Webhooks: URL und Ereignisse (`job.updated`, `batch.completed`, …) wählen. Jede Zustellung
trägt `Tagwerk-Signature: t=<unix>,v1=<hex>` mit `HMAC-SHA256(secret, t + "." + body)`. Prüfen in Node.js:

```js
import { createHmac, timingSafeEqual } from "node:crypto";
function verify(header, rawBody, secret) {
  const [, t, v1] = /^t=(\d+),v1=([0-9a-f]+)$/.exec(header) ?? [];
  if (!t || Math.abs(Date.now() / 1000 - Number(t)) > 300) return false;
  const want = createHmac("sha256", secret).update(`${t}.${rawBody}`).digest();
  return timingSafeEqual(want, Buffer.from(v1, "hex"));
}
```

## Live-Ereignisse (SSE)

```sh
curl -N "$TW/events?types=job,batch" -H "Authorization: Bearer $TOKEN"
```

## KI-Clients über MCP

Der Hub ist ein MCP-Server (Streamable HTTP) unter `http://<hub>:8080/mcp`. Einen API-Schlüssel mit den Scopes
`render`, `templates:read`, `templates:write` und `print` anlegen und „Jeder Druck muss im Studio bestätigt werden“ anhaken – dann wartet jeder
Druck der KI im Studio unter Aufträge auf Freigabe. Beispiel für einen MCP-Client mit JSON-Konfiguration:

```json
{ "mcpServers": { "tagwerk": { "type": "http", "url": "http://labels.example.lan:8080/mcp",
  "headers": { "Authorization": "Bearer tw_…" } } } }
```

Werkzeuge: `list_printers`, `list_templates`, `get_template`, `get_label_format_guide`, `validate_document`,
`render_preview` (liefert das Etikett als Bild), `create_template`, `update_template`, `print`, `get_job`,
`list_media_profiles`. Der Leitfaden zum Dokumentformat steht auch als Ressource `tagwerk://guide/label-format` bereit.

## TypeScript-Client

```ts
import { createTagwerkClient } from "@tagwerk/api-client";
const tw = createTagwerkClient({ baseUrl: "http://labels.example.lan:8080", token: process.env.TAGWERK_TOKEN });
const job = await tw.print(
  { template: "inventar", target: "werkstatt", data: { name: "Akkuschrauber", id: "INV-00423" } },
  { idempotencyKey: "item-4711-label-1" },
);
const { data } = await tw.api.GET("/templates/{id}/fields", { params: { path: { id: "inventar" } } });
```
