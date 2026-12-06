# 05 – Datenmodell (Hub)

SQLite, Drizzle-Schema in `apps/hub/src/db/schema.ts`, Migrationen mit drizzle-kit (vorwärts, beim Start automatisch angewendet; vor jeder Migration automatische DB-Sicherung `tagwerk.db.pre-<migration>`).

## 5.1 Konventionen

- IDs: Präfix + ULID, z. B. `job_01JF3…`, `prn_…`, `usr_…`, `nod_…`, `key_…`, `rol_…`, `mpf_…` (Medienprofil), `tgt_…`, `whk_…`, `evt_…`. Ausnahmen: Vorlagen (Slug), Assets (`sha256:<hex>`), Zähler (Name).
- Zeitstempel: ISO-8601 UTC-Strings (`2026-12-05T10:15:00.000Z`).
- JSON-Spalten als `text` mit Zod-Validierung beim Lesen/Schreiben.
- Booleans als `integer` 0/1.
- Geldwerte in Cent (integer).
- Blobs (Assets, Artefakte, Thumbnails) **nicht** in der DB, sondern unter `/data/blobs/<erste 2 Hex>/<sha256>`; DB speichert nur die Referenz.

## 5.2 Tabellen

### Identität & Zugang
| Tabelle | Spalten |
|---|---|
| `users` | `id`, `username` (unique, lower), `display_name`, `password_hash`, `role` (`admin`\|`designer`\|`operator`\|`kiosk`), `locale`, `default_printer_id`?, `disabled_at`?, `created_at`, `last_login_at`? |
| `sessions` | `id_hash` (PK, SHA-256 des Cookie-Tokens), `user_id`, `created_at`, `expires_at`, `last_seen_at`, `ip`, `user_agent` |
| `api_keys` | `id`, `name`, `token_prefix` (erste 8 Zeichen nach `tw_`), `token_hash`, `scopes` (JSON), `printer_ids` (JSON\|null = alle), `target_ids` (JSON\|null), `created_by`, `created_at`, `last_used_at`?, `expires_at`?, `revoked_at`? |
| `nodes` | `id`, `name`, `kind` (`local`\|`remote`), `credential_hash`, `platform`, `version`, `protocol`, `last_seen_at`?, `last_ip`?, `disabled_at`?, `created_at` |
| `node_pairing_tokens` | `id`, `token_hash`, `created_by`, `created_at`, `expires_at` (15 min), `used_at`?, `node_id`? |
| `audit_log` | `id`, `at`, `actor_type` (`user`\|`api_key`\|`node`\|`system`), `actor_id`, `action`, `entity_type`, `entity_id`, `details` (JSON), `ip`? |

### Drucker & Medien
| Tabelle | Spalten |
|---|---|
| `printers` | `id`, `name`, `location`?, `driver`, `model`, `serial`?, `identity_key` (unique; `driver:serial` oder `driver:address`), `node_id`?, `node_local_id`?, `adopted` (bool), `enabled`, `paused`, `is_default`, `capabilities` (JSON, 08.2), `settings_schema` (JSON), `observed_settings` (JSON)?, `observed_settings_at`?, `status` (JSON, 08.3), `status_at`?, `calibration_offset_x_mm` (0), `calibration_offset_y_mm` (0), `output_rotation` (0), `auto_rotate_direction` (`cw`), `max_labels_per_job`?, `mismatch_policy` (`hold`), `loaded_roll_id`?, `ipp_enabled` (false), `ipp_slug` (unique), `ipp_access` (`lan`\|`basic`\|`open`, Default `lan`), `ipp_uuid`, `continuous_default_length_mm` (50), `capability_overrides` (JSON)?, `job_settings` (JSON, Werte der `x-scope:"job"`-Einstellungen), `ipp_default_policy` (`fit`), `ipp_dither` (`auto`), `hardware_counter`?, `created_at`, `updated_at` |
| `printer_setting_changes` | `id`, `printer_id`, `requested` (JSON), `persist` (bool), `state` (`pending`\|`applied`\|`partially_applied`\|`failed`\|`unknown`), `readback` (JSON)?, `error`?, `created_by`, `created_at`, `finished_at`? |
| `media_profiles` | `id`, `name`, `width_mm`, `length_mm`? (null = endlos), `gap_mm` (0), `sensing` (`gap`\|`mark`\|`continuous`), `material` (`direct_thermal`\|`thermal_transfer`), `corner_radius_mm` (0), `color` (`#ffffff`), `vendor_sku`?, `labels_per_roll`?, `roll_length_mm`?, `price_cents`?, `notes`?, `archived` |
| `media_rolls` | `id`, `profile_id`, `label` (z. B. „Rolle 4“), `initial_quantity`, `remaining_quantity` (Etiketten bzw. mm bei endlos), `warn_threshold`, `status` (`stock`\|`loaded`\|`empty`), `printer_id`?, `loaded_at`?, `emptied_at`?, `created_at` |

Invariante: ein Drucker hat höchstens eine Rolle mit `status = loaded`, und `printers.loaded_roll_id` zeigt darauf (in einer Transaktion gepflegt). Rollenwechsel: alte Rolle → `stock` (oder `empty`, wenn Bestand ≤ 0 oder vom Nutzer gewählt).

### Inhalte
| Tabelle | Spalten |
|---|---|
| `templates` | `id` (Slug), `kind` (`template`\|`component`\|`quickformat`), `name`, `description`?, `tags` (JSON), `favorite`, `archived`, `current_version`, `recommended_media_profile_ids` (JSON), `thumbnail_blob`?, `created_by`, `created_at`, `updated_at`, `last_printed_at`?, `print_count` (denormalisiert) |
| `template_versions` | `template_id`, `version`, `document` (JSON), `contract_hash`, `change_note`?, `created_by`, `created_at` — PK (`template_id`, `version`) |
| `drafts` | `id`, `user_id`, `template_id`?, `base_version`?, `document` (JSON), `updated_at` — Autosave des Designers (eine pro Benutzer + Vorlage) |
| `assets` | `id` (`sha256:<hex>`), `kind` (`font`\|`image`), `mime`, `size_bytes`, `width`?, `height`?, `created_by`, `created_at` |
| `fonts` | `asset_id` (PK), `family`, `family_lower`, `weight`, `style`, `postscript_name`, `source` (`bundled`\|`uploaded`), `license_note`? |
| `counters` | `name` (PK, `/^[a-z][a-z0-9_]{0,31}$/`), `value` (zuletzt vergeben), `step` (1), `prefix` (""), `pad` (0), `updated_at` |
| `targets` | `id`, `slug` (unique), `name`, `description`?, `media_profile_id`?, `printer_ids` (JSON, geordnet), `created_at` |

### Jobs & Zählung
| Tabelle | Spalten |
|---|---|
| `jobs` | `id`, `created_at`, `source` (`quick`\|`studio`\|`api`\|`ipp`\|`mcp`\|`reprint`), `title` (Kurztext für Listen), `user_id`?, `api_key_id`?, `printer_id`, `target_id`?, `template_id`?, `template_version`?, `document` (JSON)? (nur Inline/Schnelldruck), `records` (JSON: Liste von Datenobjekten), `copies`, `label_count`, `kind` (`document`\|`raster`\|`raw`), `source_blob`? + `source_mime`? (Originaldatei bei `raster`/`raw`), `raster_options` (JSON)?, `state`, `hold_reason`?, `hold_details` (JSON)?, `policy_override`?, `artifact_manifest`? (Blob-Ref), `diagnostics` (JSON), `error_code`?, `error_message`?, `idempotency_scope`?, `idempotency_key`?, `request_fingerprint`?, `reprint_of`?, `priority` (0), `media_roll_id`?, `dispatched_at`?, `started_at`?, `finished_at`?, `labels_done` (0) |
| `job_attempts` | `id`, `job_id`, `node_id`, `attempt_no`, `state` (`offered`\|`started`\|`completed`\|`failed`\|`unknown`\|`canceled`), `labels_done`, `bytes_sent`, `confirmation` (`transport`\|`device`)?, `error_code`?, `error_message`?, `offered_at`, `started_at`?, `finished_at`? |
| `ledger` | `id` (autoincrement), `job_id`, `label_index`, `at`, `printer_id`, `media_roll_id`?, `media_profile_id`?, `template_id`?, `template_version`?, `source`, `user_id`?, `api_key_id`?, `outcome` (`printed`\|`unknown`), `confirmation` (`transport`\|`device`\|`estimated`), `length_mm`? |
| `events` | `seq` (autoincrement), `id`, `type`, `payload` (JSON), `created_at` — Outbox für SSE und Webhooks; 30 Tage aufbewahrt |
| `webhooks` | `id`, `name`, `url`, `secret_enc` (AES-256-GCM mit `/data/secrets/master.key`), `events` (JSON), `enabled`, `created_by`, `created_at` |
| `webhook_deliveries` | `id`, `webhook_id`, `event_seq`, `attempt`, `state` (`pending`\|`delivered`\|`failed`), `next_attempt_at`?, `response_status`?, `error`?, `created_at` |
| `ipp_jobs` | `printer_id`, `ipp_job_id` (fortlaufend je Drucker), `job_id` — PK (`printer_id`, `ipp_job_id`) |
| `settings` | `key` (PK), `value` (JSON) — Hub-Name, Zeitzone, Sprache, `allowRemoteImages`, Default-Limits, IPP-Optionen, KI-Optionen |

Indizes (mindestens): `jobs(state)`, `jobs(printer_id, state, priority DESC, created_at)`, `jobs(created_at)`, unique `jobs(idempotency_scope, idempotency_key)`, `ledger(at)`, `ledger(printer_id, at)`, `ledger(template_id, at)`, `ledger(media_roll_id)`, `events(seq)`, `templates(archived, favorite)`.

## 5.3 Job-Zustandsautomat

```text
                 ┌──────── release ─────────┐
   (anlegen) ──► held ──── discard ──► canceled
       │                                   ▲
       ▼                                   │ cancel
     queued ──► rendering ──► ready ──► dispatched ──► printing ──► completed
                    │           ▲            │              │
                    │           │  node weg, │              ├──► failed ── retry ──► ready
                    ▼           └── nicht    │              │
                  failed         gestartet ◄─┘              └──► unknown ── reprint ──► (neuer Job)
```

| Übergang | Bedingung / Wirkung |
|---|---|
| anlegen → `held` | Hold-Prüfung schlägt an: `media_mismatch`, `label_limit`, `printer_disabled`, `needs_confirmation` (Render-Warnungen bei Quelle `ipp`/`api` mit `confirmWarnings=false`, siehe 06), `material_mismatch` (Vorlage verlangt Thermotransfer, Rolle ist Direktthermo) |
| anlegen → `queued` | sonst; Zählerwerte werden in derselben Transaktion vergeben |
| `held` → `queued` | `release` mit optionaler `policy` (`fit`\|`fill`\|`ignore`) bzw. Bestätigung |
| `queued` → `rendering` → `ready` | Render-Worker; Artefakt gespeichert. Render-Fehler → `failed` (`render_error`) |
| `ready` → `dispatched` | Dispatcher: Drucker online, nicht pausiert, kein anderer Job `dispatched/printing` auf diesem Drucker. Vorher erneute Hold-Prüfung (Rolle könnte gewechselt haben) |
| `dispatched` → `ready` | Node lehnt mit `busy`/`offline` ab oder Verbindung bricht ab, bevor `job.started` kam |
| `dispatched` → `printing` | `job.started` vom Node (erstes Byte geht an das Gerät) |
| `printing` → `completed` | `job.completed` (alle Etiketten) |
| `printing` → `failed` | `job.failed` mit `printed=0` und `safe=true` (sicher nichts gedruckt) |
| `printing` → `unknown` | `job.failed` mit `safe=false`, oder Verbindung weg und Node meldet sich nicht innerhalb von 120 s mit eindeutigem Ergebnis zurück |
| `failed` → `ready` | `retry` (Benutzer/API); neuer Attempt, gleiches Artefakt |
| `unknown` → neuer Job | `reprint` (explizit bestätigt) erzeugt Job mit `source=reprint`, `reprint_of`; optional nur die fehlenden/unklaren Etiketten (`fromLabel`) |
| `held`/`queued`/`ready` → `canceled` | sofort |
| `dispatched` → `canceled` | `job.cancel` an Node; erst bei `job.canceled` (nicht gestartet) wirksam, sonst läuft weiter |

Es gibt **keinen automatischen Wiederholversuch** für `unknown`. Automatisch erneut angeboten werden nur Jobs, die nachweislich nicht gestartet wurden (`dispatched → ready`).

## 5.4 Dispatcher-Regeln

- Ereignisgetrieben (Job `ready`, Node verbunden, Attempt beendet, Drucker fortgesetzt). Zusätzlich ein Sicherheits-Tick alle 10 s.
- Reihenfolge je Drucker: `priority DESC, created_at ASC`.
- Pro Drucker höchstens **ein** Job in `dispatched|printing`.
- Ziel-Routing (`targets`): beim Anlegen wird der erste Drucker der Liste gewählt, der `enabled`, online ist und (falls gesetzt) das Medienprofil geladen hat; ist keiner online, der erste mit passendem Profil (Job wartet). Kein passender Drucker → Hold `no_printer_for_target`.

## 5.5 Ledger, Rollen, Zähler

- Für jedes gemeldete fertige Etikett (Progress-Ereignisse) wird **eine Ledger-Zeile** geschrieben, `outcome=printed`, `confirmation` laut Node.
- Geht ein Job in `unknown`, werden die restlichen Etiketten mit `outcome=unknown` eingetragen.
- Rollenbestand: pro Ledger-Zeile `remaining_quantity -= 1` (Stanzetiketten) bzw. `-= length_mm` (endlos: Etikettlänge + 0 Zuschlag). Unterschreitet der Bestand `warn_threshold` → Event `media.low`; ≤ 0 → `media.empty` (keine Blockade).
- Statistiken werden per SQL über `ledger` berechnet (kein separater Zähler, der auseinanderlaufen kann). `templates.print_count`/`last_printed_at` sind reine Caches, im selben Commit aktualisiert.
- Hardware-Zählerstand (falls Treiber `odometer` liefert) wird an `printers.hardware_counter` gespeichert und im Studio neben dem Ledger-Wert angezeigt.
- **Benannte Zähler:** Beim Anlegen eines Jobs werden für alle `counter.<name>`-Referenzen je Etikett fortlaufende Werte reserviert (`value += step` pro Etikett), atomar in der Job-Transaktion. Abgebrochene/fehlgeschlagene Jobs geben Werte nicht zurück (Lücken sind erlaubt und dokumentiert). Nachdrucke verwenden die Werte aus dem Artefakt. Zähler werden beim Speichern einer Vorlage automatisch angelegt (Startwert 0), wenn der Speichernde Designer/Admin ist; Formatierung über `prefix`/`pad` am Zähler (`counter.box` → `"BOX-0042"`).

## 5.6 Idempotenz

- Scope = `api_key:<id>` bzw. `user:<id>`; Schlüssel 1..200 Zeichen.
- `request_fingerprint` = SHA-256 der kanonischen JSON-Serialisierung (sortierte Schlüssel) des Request-Bodys ohne Felder, die nur Antwortformat steuern.
- Gleicher Scope+Key, gleicher Fingerprint ⇒ bestehender Job wird zurückgegeben (HTTP 200 statt 201). Anderer Fingerprint ⇒ 409 `idempotency_conflict`. Schlüssel verfallen nach 30 Tagen (Spalten werden genullt).

## 5.7 Aufbewahrung

- Jobs und Ledger: unbegrenzt.
- Artefakte: `TAGWERK_ARTIFACT_RETENTION_DAYS` (Default 365), danach Blob-Referenz entfernt (Nachdruck nicht mehr möglich, UI sagt das).
- Events: 30 Tage. Webhook-Zustellungen: 30 Tage. Sessions: bis Ablauf + 7 Tage.
- Verwaiste Blobs (keine Referenz in DB) werden wöchentlich gelöscht (Mark & Sweep, nur älter als 24 h).
