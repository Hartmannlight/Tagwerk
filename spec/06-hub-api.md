# 06 – Hub-API

Basis: `/api/v1`. JSON (UTF-8). OpenAPI 3.1 unter `/api/v1/openapi.json`, interaktive Doku unter `/api/docs` (nur angemeldet). Alle Request-/Response-Schemas sind Zod-Schemas in `apps/hub/src/modules/*/schemas.ts`; der generierte Client liegt in `packages/api-client`.

## 6.1 Authentifizierung

| Mechanismus | Verwendung |
|---|---|
| Session-Cookie `tw_session` (HttpOnly, Secure wenn HTTPS, SameSite=Lax, 30 Tage gleitend) | Studio |
| `Authorization: Bearer tw_<32 Byte base62>` | API-Keys (Fremdsoftware, MCP) |
| `Authorization: Bearer twn_<…>` | Nodes (nur `/node`-WebSocket und `/api/v1/nodes/pair`) |

Zustandsändernde Requests mit Session-Cookie MÜSSEN Header `X-Tagwerk-CSRF: 1` tragen (vom Studio immer gesetzt; Cross-Origin-Requests können ihn ohne CORS-Freigabe nicht setzen). CORS ist standardmäßig aus; Admin kann Origins freigeben.

### Rollen und Scopes

| Recht | admin | designer | operator | kiosk | API-Scope |
|---|---|---|---|---|---|
| Drucken (Vorlage/Schnelldruck) | ✓ | ✓ | ✓ | ✓ (nur freigegebene Drucker) | `print` |
| Raw-ZPL drucken | ✓ | – | – | – | `print:raw` |
| Rendern/Vorschau | ✓ | ✓ | ✓ | ✓ | `render` |
| Vorlagen lesen | ✓ | ✓ | ✓ | ✓ | `templates:read` |
| Vorlagen schreiben, Assets/Fonts hochladen | ✓ | ✓ | – | – | `templates:write` |
| Jobs anderer sehen/abbrechen/freigeben | ✓ | ✓ | eigene | eigene | `jobs:manage` (sonst nur eigene) |
| Drucker/Medien/Rollen ändern, Rolle wechseln | ✓ | – | Rollenwechsel ✓ | – | `printers:manage` |
| Nodes, Benutzer, API-Keys, Webhooks, Ziele, Einstellungen | ✓ | – | – | – | `admin` |
| Statistiken | ✓ | ✓ | ✓ | – | `stats:read` |

## 6.2 Allgemeine Regeln

- Fehler: `application/problem+json` (RFC 9457): `{ type, title, status, code, detail, errors?: [{ path, code, message }], diagnostics?: Diagnostic[] }`. `code` ist stabil maschinenlesbar (z. B. `validation_failed`, `not_found`, `forbidden`, `idempotency_conflict`, `printer_offline`, `media_mismatch`).
- Listen: Cursor-Pagination `?limit=50&cursor=<opaque>` → `{ items, nextCursor }`, `limit ≤ 200`.
- `Idempotency-Key`-Header auf allen POSTs, die Jobs erzeugen (05.6).
- Zeitangaben ISO-8601 UTC. Maße in mm.
- Rate-Limit: Login 10/min/IP; API-Keys 600 Requests/min (konfigurierbar) → 429 mit `Retry-After`.
- Jede Antwort hat `X-Request-Id`.

## 6.3 Endpunkte

### Setup & Auth
| Methode | Pfad | Beschreibung |
|---|---|---|
| GET | `/setup/status` | `{ needsSetup }` (öffentlich) |
| POST | `/setup` | erster Admin `{ username, password, displayName, hubName, locale, timeZone }` – nur wenn `needsSetup` |
| POST | `/auth/login` | `{ username, password }` → Cookie |
| POST | `/auth/logout` | |
| GET | `/auth/me` | Benutzer, Rolle, Rechte |
| GET | `/auth/methods` | öffentlich: `{ password: true, oidc: { name } \| null }` (D-174) |
| GET | `/auth/oidc/login`, `/auth/oidc/callback` | OIDC Authorization Code + PKCE, Weiterleitungen; Fehler → `/login?error=<code>` (D-174) |
| PUT | `/auth/me/password` | |

### Drucken & Rendern
| Methode | Pfad | Beschreibung |
|---|---|---|
| POST | `/print` | Job anlegen (Body unten) → `201 Job` |
| POST | `/print/batch` | Etiketten-Satz (D-169): `{ title?, items: PrintBody[1..100], confirmWarnings? }` → `201 Batch`; `Idempotency-Key` wie bei `/print` (Wiederholung → `200`, anderer Inhalt → `409`). Alle Einträge werden vorab geprüft; ein ungültiger Eintrag → `422 batch_invalid` mit `items: [{ index, code, message, details }]` und `errors[].path = "items[i]"`, kein Job entsteht. Jeder Eintrag wird ein eigener Job (`batchId`, `batchIndex`, Titel `"<title> · i/n"`); auf einem Drucker werden die Jobs eines Satzes in Eintragsreihenfolge gedruckt (ein späterer Job wartet, solange ein früherer `held`/`queued`/`rendering`/`ready` ist) |
| POST | `/print/raster` | multipart: Datei(en) PDF/PNG/JPEG/WebP + JSON-Teil `{ printer|target, copies, policy, dither }` |
| POST | `/print/raw` | `{ printer, zpl, copies? }` (Scope `print:raw`) |
| POST | `/render` | gleiche Eingabe wie `/print` ohne Drucker-Pflicht → `{ labels: [{ png (base64) | url }], diagnostics, resolvedSize }`; `?format=png` liefert direkt das erste Etikett als `image/png`, `?format=pdf` alle Etiketten als PDF in echter Größe |
| POST | `/render/batch` | `{ items: RenderBody[1..100] }` → `{ items: [{ labels, diagnostics, resolvedSize, dpi }] }`; `?format=pdf` alle Etiketten aller Einträge als ein PDF in echter Größe (jede Seite in ihrer eigenen Größe). Fehler wie `/print/batch` (`422 batch_invalid`) |
| POST | `/render/zpl` | `{ zpl, printer?, widthMm?, heightMm?, dpi? }` → `{ labels: [{ png (base64) }], truncated }` über labelize (4.10); Größe/dpi aus dem Drucker (eingelegte Rolle), sonst aus der Anfrage, sonst 50 × 30 mm / 203 dpi. Ohne `TAGWERK_LABELIZE_URL`: `503 zpl_preview_unavailable`; labelize nicht erreichbar: `502 zpl_preview_failed`; Parse-Fehler: `422 zpl_invalid` |
| POST | `/validate` | `{ document?, template?, data? }` → `{ diagnostics }` |

`POST /print` Body:
```ts
{
  // genau eins von:
  template?: string;              // "inventar" | "inventar@3"
  document?: LabelDocument;       // inline; eingebettete assets erlaubt
  // Daten:
  data?: Record<string, unknown>;          // ein Datensatz
  records?: Record<string, unknown>[];     // Serie (max. 1000)
  // Ziel – genau eins von:
  printer?: string;               // Drucker-ID oder IPP-Slug
  target?: string;                // Ziel-Slug
  // (weder noch → Standarddrucker des Benutzers bzw. des Hubs)
  copies?: number;                // 1..999, je Datensatz
  policy?: "hold" | "fit" | "fill" | "ignore";   // überschreibt Drucker-Default für Größenkonflikte
  confirmWarnings?: boolean;      // Default true im Studio, false für API: Render-Warnungen erzeugen dann Hold needs_confirmation
  priority?: number;              // -10..10, nur jobs:manage
  title?: string;                 // Anzeige in Listen
  dryRun?: boolean;               // nur validieren + rendern, Antwort wie /render plus Hold-Prognose
}
```
Antwort `Job`: `{ id, state, holdReason?, holdDetails?, printer: { id, name }, labelCount, labelsDone, createdAt, diagnostics, links: { self, events } }`.

### Jobs
| Methode | Pfad | Beschreibung |
|---|---|---|
| GET | `/jobs` | Filter: `state`, `printer`, `source`, `template`, `mine`, `from`, `to`, `q` |
| GET | `/jobs/{id}` | inkl. Attempts, Diagnosen |
| GET | `/jobs/{id}/labels/{index}.png` | Artefakt-Bild (für Verlauf/Nachdruck) |
| POST | `/jobs/{id}/release` | `{ policy?, confirm: true }` |
| POST | `/jobs/{id}/cancel` | |
| POST | `/jobs/{id}/retry` | nur `failed` |
| POST | `/jobs/{id}/reprint` | `{ confirm: true, fromLabel?, printer? }` → neuer Job |
| GET | `/batches` | Etiketten-Sätze, neueste zuerst; `q` (Titel/ID), `mine`, `limit`, `cursor`. Ohne `jobs:manage` nur eigene |
| GET | `/batches/{id}` | `Batch`: `{ id, title, source, createdAt, finishedAt, reprintOf, state: active\|held\|completed\|finished_with_errors, jobCount, labelCount, labelsDone, counts, jobs }` |
| POST | `/batches/{id}/release` | `{ policy?, confirm: true }` gibt alle angehaltenen Jobs frei → `{ released, failed, batch }` |
| POST | `/batches/{id}/cancel` | bricht alle noch nicht druckenden Jobs ab (letzter zuerst) → `{ canceled, batch }` |
| POST | `/batches/{id}/reprint` | `{ confirm: true }` → neuer Satz aus den Artefakten (`source: reprint`, `reprintOf`); Jobs ohne Artefakt in `skipped`. Nur wenn alle Jobs final sind |

### Vorlagen, Bausteine, Assets
| Methode | Pfad | Beschreibung |
|---|---|---|
| GET | `/templates` | Filter `q`, `tag`, `kind`, `favorite`, `archived`, `mediaProfile`; Sortierung `name`\|`updated`\|`used` |
| POST | `/templates` | `{ id?, name, description?, tags?, document, recommendedMediaProfileIds?, changeNote? }` → Version 1 |
| GET | `/templates/{id}` | Metadaten + aktuelle Version |
| GET | `/templates/{id}/versions` / `/versions/{v}` | |
| PUT | `/templates/{id}` | neue Version `{ document, changeNote?, expectedVersion }` (409 bei veraltetem `expectedVersion`); Antwort enthält `contractChanged` und `affectedClients` |
| GET | `/templates/{id}/clients` | API-Keys, die die Vorlage in den letzten 90 Tagen benutzt haben (`templates:write`); Studio zeigt sie in der Vertragswarnung vor dem Speichern |
| PATCH | `/templates/{id}` | nur Metadaten (Name, Tags, Favorit, Archiv, Beschreibung, Medienprofile) |
| DELETE | `/templates/{id}` | nur wenn nie gedruckt; sonst 409 → archivieren |
| GET | `/templates/{id}/fields` | Feldvertrag als `FieldDef[]` **und** als JSON-Schema (`?format=jsonschema`) – für Formulargenerierung in Fremdsoftware |
| GET | `/templates/{id}/thumbnail.png` | gecachtes Vorschaubild (mit `sample`-Werten, Design-Größe) |
| POST | `/templates/{id}/duplicate` | |
| GET/PUT/DELETE | `/drafts/{templateId\|"new"}` | Autosave Designer |
| HEAD/GET | `/assets/{assetId}` | |
| POST | `/assets` | multipart, Bild oder Font; Antwort `{ assetId, kind, font?: FontRegistryEntry[] }` (TTC kann mehrere liefern) |
| GET | `/fonts` | Registry |
| GET | `/templates/export/{id}` / POST `/templates/import` | `.tagwerk.json` |

### Drucker, Medien, Ziele, Zähler
| Methode | Pfad | Beschreibung |
|---|---|---|
| GET | `/printers` | inkl. Status, Rolle, Fähigkeiten, Online |
| GET/PATCH | `/printers/{id}` | Name, Ort, Kalibrierung, Ausgabedrehung, Limits, Policy, Default, IPP-Freigabe (`ippEnabled`, `ippSlug`, `ippAccess`, `ippDefaultPolicy`, `ippDither`; GET liefert `ipp { …, uri }`) |
| POST | `/printers/{id}/adopt` | erkannten Drucker übernehmen |
| POST | `/printers` | manuell: `{ nodeId, driver, connection: { kind: "tcp", host, port } \| … , name }` |
| DELETE | `/printers/{id}` | Historie bleibt (Drucker wird `enabled=false` + `deleted` markiert) |
| GET | `/printers/{id}/settings` | Schema + beobachtete Werte + Zeitpunkt |
| POST | `/printers/{id}/settings/read` | Live-Lesen über Node |
| PUT | `/printers/{id}/settings` | `{ values, persist: boolean, expectedObservedAt }` → `SettingChange` (async; Ergebnis per SSE) |
| POST | `/printers/{id}/actions/{action}` | Treiber-Aktionen (08) |
| POST | `/printers/{id}/pause` / `/resume` | |
| PUT | `/printers/{id}/roll` | `{ rollId }` oder `{ newRoll: { profileId, label?, quantity?, warnThreshold? } }`, `{ previousRollState: "stock" \| "empty" }` |
| CRUD | `/media-profiles`, `/media-rolls` | |
| CRUD | `/targets` | |
| CRUD | `/counters` | `PATCH` setzt `value` nur mit Admin und Audit |

### Statistik
| GET | `/stats/summary?from&to` | Etiketten gesamt, unklar, je Tag; `from`/`to` = Kalendertage in der Hub-Zeitzone, Default letzte 30 Tage (D-173) |
| GET | `/stats/breakdown?by=printer\|template\|roll\|user\|apiKey\|source&from&to` | |
| GET | `/stats/rolls?windowDays` | Bestände, Verbrauch/Tag, Prognose „leer in ~N Tagen“ (D-173) |

### Verwaltung
| CRUD | `/users`, `/api-keys` (Token nur einmal in der Erstell-Antwort; `DELETE` widerruft und behält den Eintrag), `/webhooks` (+ `POST /webhooks/{id}/test`, `POST /webhooks/{id}/rotate-secret`, `GET /webhooks/{id}/deliveries`, `POST /webhooks/{id}/deliveries/{deliveryId}/redeliver`), `/targets` (lesen: `print`; schreiben: `admin`) |
| GET | `/nodes`; POST `/nodes/pairing-tokens` → `{ token, expiresAt, command }`; PATCH/DELETE `/nodes/{id}` |
| POST | `/nodes/pair` | (vom Node) `{ pairingToken, name, platform, version }` → `{ nodeId, credential }` |
| GET/PATCH | `/settings` | GET enthält zusätzlich schreibgeschützt `zplPreview: boolean` (ob `TAGWERK_LABELIZE_URL` gesetzt ist); `ippMaxLabelsPerJob` (Default 20, D-147); `allowPrivateWebhookTargets` (Default true); `apiKeyRateLimitPerMinute` (Default 600, D-162); `kioskPrinterIds`, `kioskTemplateIds` (D-172) |
| PATCH | `/users/{id}` | `{ displayName?, role?, locale?, disabled?, password? }`; Deaktivieren/neues Passwort beendet Sitzungen; `409 last_admin`, `409 self_disable` (D-172). `GET /users?includeDisabled=true` |
| GET | `/audit?limit&cursor&action=<Präfix>&actor=<id>` | `{ items (mit actorName), nextCursor }` (D-172) |
| POST | `/backup` → Download `tagwerk-backup-<zeit>.tar.zst` (Admin) |
| GET | `/healthz` (Liveness, öffentlich), `/readyz` (DB + Render-Worker), `/metrics` (Prometheus, Admin-Key oder `TAGWERK_METRICS_TOKEN`) |

## 6.4 Echtzeit: Server-Sent Events

`GET /api/v1/events?types=job,printer,media,node` (Session oder API-Key). Unterstützt `Last-Event-ID` (= `events.seq`) für Wiederaufnahme. Heartbeat-Kommentar alle 15 s. Ereignisse werden nach Rechten gefiltert (Operator sieht nur eigene Jobs).

| Typ | Payload |
|---|---|
| `job.created`, `job.updated` | `Job` (kompakt) |
| `job.progress` | `{ id, labelsDone, labelCount }` |
| `batch.created`, `batch.completed` | `Batch` ohne `jobs` (D-169); `completed` genau einmal, wenn alle Jobs final sind. Sichtbarkeit wie Jobs |
| `printer.updated` | Drucker kompakt (Status, Rolle, online) |
| `printer.settings_result` | `SettingChange` |
| `media.low`, `media.empty` | `{ rollId, printerId, remaining }` |
| `node.connected`, `node.disconnected` | `{ nodeId }` |
| `template.updated` | `{ id, version }` |

## 6.5 Webhooks

- Events wie SSE (konfigurierbare Auswahl), Body: `{ id, type, createdAt, data }`.
- Header `Tagwerk-Signature: t=<unix>,v1=<hex(HMAC-SHA256(secret, t + "." + body))>`, `Tagwerk-Event-Id`.
- Zustellung: Timeout 10 s; Erfolg = 2xx. Retry exponentiell (30 s, 2 min, 10 min, 1 h, 6 h, 24 h), danach `failed` (im Studio sichtbar, manuell erneut auslösbar). Reihenfolge pro Webhook nicht garantiert; `id` dient der Deduplizierung.
- Ziel-URLs: nur `http(s)`; Admin-Einstellung `allowPrivateWebhookTargets` (Default true, da Heimnetz).
- Das Secret (`whsec_…`) steht nur in der Erstell- bzw. Rotations-Antwort und liegt verschlüsselt auf dem Hub (D-160). Weiterleitungen werden nicht verfolgt.

## 6.6 Beispiel: Fremdsoftware druckt

```http
POST /api/v1/print
Authorization: Bearer tw_8fK2…
Idempotency-Key: item-4711-label-1
Content-Type: application/json

{ "template": "inventar", "target": "werkstatt", "data": { "name": "Akkuschrauber", "id": "INV-00423", "place": "Keller" } }
```
→ `201 { "id": "job_01JF…", "state": "queued", "labelCount": 1, … }`, danach Webhook `job.updated` mit `state: "completed"`.
