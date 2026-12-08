# 12 – Sicherheit

## 12.1 Bedrohungsmodell (Kurzfassung)

Einsatz im Heim-/Firmen-LAN, optional über Reverse-Proxy aus dem Internet erreichbar. Zu schützen: Druckzugriff (Materialverbrauch, Unfug), Vorlagen/Daten (können persönliche Daten enthalten), Gerätekonfiguration, API-Keys/Secrets, der Hub-Host selbst (Uploads, PDF-Verarbeitung). Angreifer: unberechtigte Personen im LAN, Webseiten im Browser eines Nutzers (CSRF), kompromittierte/fehlerhafte Fremdsoftware, bösartige Dateien (PDF, Fonts, Bilder), KI-Prompt-Injection über Vorlageninhalte.

## 12.2 Konten und Sitzungen
- Passwörter: min. 10 Zeichen, Prüfung gegen eine eingebaute Liste der 10 000 häufigsten Passwörter; Argon2id (m = 19 MiB, t = 2, p = 1).
- Login-Bremse: nach 5 Fehlversuchen pro Benutzer exponentielle Wartezeit (max. 15 min); pro IP 10/min.
- Sitzungstoken: 32 Byte Zufall, im Cookie; DB speichert SHA-256. Rotation bei Login und Rollenänderung; Abmelden löscht serverseitig. Admin kann alle Sitzungen eines Benutzers beenden.
- CSRF: Cookie `SameSite=Lax` + Pflicht-Header `X-Tagwerk-CSRF` für zustandsändernde Cookie-Requests.
- OIDC (M9): Authorization Code + PKCE, Zuordnung über `sub`, Rollen-Mapping per Gruppen-Claim; Konfiguration und Regeln D-174.

## 12.3 Tokens und Secrets
| Art | Format | Speicherung |
|---|---|---|
| API-Key | `tw_` + 32 Byte base62 | SHA-256; Präfix zur Anzeige |
| Node-Credential | `twn_` + 32 Byte base62 | SHA-256 |
| Pairing-Token | `twp_` + 24 Byte base62, 15 min, einmalig | SHA-256 |
| Webhook-Secret | 32 Byte | AES-256-GCM mit `master.key` |
| KI-API-Key | Env/Datei | nie in DB, nie an den Browser |

- Vergleich von Token-Hashes in konstanter Zeit.
- Secrets erscheinen nie in Logs (pino-Redaction für `authorization`, `cookie`, `token`, `password`, `secret`, `credential`), nie in API-Antworten (außer einmalig bei Erstellung), nie in OpenAPI-Beispielen.
- `/data/secrets/` Mode 0700, Dateien 0600.

## 12.4 Autorisierung
- Jede Route deklariert benötigte Rechte (6.1); zentrale Middleware prüft vor dem Handler. Tests decken für jede Route „ohne Auth“, „falsche Rolle“, „richtige Rolle“ ab (generierter Test aus der Routentabelle).
- API-Keys mit `printer_ids`/`target_ids` dürfen nur dorthin drucken.
- Kiosk-Benutzer nur auf freigegebene Drucker/Vorlagen.

## 12.5 Eingaben und Dateien
- Alle Eingaben über Zod validiert; Größenlimits: JSON-Body 10 MB (Dokumente mit eingebetteten Assets 30 MB), Upload Bild 20 MB/25 MP, Font 20 MB, PDF 50 MB/50 Seiten.
- Fonts werden in Render-Workern geladen (Absturz isoliert, Worker wird neu gestartet); Upload prüft sfnt-Struktur (Tabellenverzeichnis, Längen) vor Annahme.
- PDF/PS: `pdftoppm`/`ps2pdf` als Subprozess ohne Shell, mit Timeout, Speicherlimit (`ulimit -v` über Wrapper), eigenem Temp-Verzeichnis, Ausgabe-Pixellimit.
- SVG-Import erfolgt im Browser (Parser ohne Skriptausführung); der Hub akzeptiert kein SVG als Bild-Asset.
- Remote-Bilder (Feldtyp `image` mit URL) nur bei aktivierter Einstellung; nur HTTPS, Timeout 5 s, 5 MB, keine Weiterleitungen auf private Adressen, wenn `blockPrivateRemoteImages` (Default an).
- Webhook-URLs: siehe 6.5; Antworten werden nicht weiterverarbeitet.

## 12.6 Transport und Header
- Empfehlung: HTTPS über Reverse-Proxy oder eigenes Zertifikat. Ohne HTTPS zeigt das Studio im Admin-Bereich einen dauerhaften Hinweis.
- Security-Header für das Studio: `Content-Security-Policy: default-src 'self'; script-src 'self' 'wasm-unsafe-eval'; style-src 'self' 'unsafe-inline'; img-src 'self' data: blob:; font-src 'self' data: blob:; connect-src 'self'; worker-src 'self' blob:; frame-ancestors 'none'`, `X-Content-Type-Options: nosniff`, `Referrer-Policy: same-origin`.
- Node-Verbindung: TLS (oder explizit erlaubtes LAN-`ws://`), optional Zertifikats-Pinning (7.3).

## 12.7 KI-spezifisch
- Vorlageninhalte und Referenzbilder sind Daten, keine Anweisungen; der Systemprompt sagt das explizit; Ausgaben werden ausschließlich als Dokument-JSON akzeptiert und validiert.
- Referenz-Vorlagen werden nur nach expliziter Auswahl an den Provider gesendet; das Studio zeigt vorher an, welche Daten übertragen werden.
- KI-Drucke über MCP standardmäßig mit Bestätigung (11.1).

## 12.8 Audit
Protokolliert werden: Anmeldungen (Erfolg/Fehlschlag), Benutzer-/Rollen-/Key-/Webhook-/Node-Änderungen, Druckereinstellungen und Aktionen, Rollenwechsel, Zähler-Änderungen, Vorlagen-Löschung, Nachdrucke, Backups, Einstellungsänderungen.

## 12.9 Container/Prozess
- Hub-Container als Nicht-Root (UID 10001), schreibbar nur `/data` und `/tmp`, keine zusätzlichen Capabilities (mDNS über Host-Netzwerk braucht keine).
- Node als eigener Systembenutzer ohne Root, udev-Regeln nur für unterstützte Geräte.
