# Betrieb

## Benutzer und Rechte

| Rolle | darf |
|---|---|
| `admin` | alles: Benutzer, Nodes, Drucker, API-Schlüssel, Webhooks, Ziele, Einstellungen, Backup, Raw-ZPL |
| `designer` | Vorlagen, Bausteine, Schriften und Bilder verwalten; drucken; alle Aufträge sehen und verwalten; Statistik |
| `operator` | drucken, eigene Aufträge verwalten, Rolle am Drucker wechseln, Statistik |
| `kiosk` | nur drucken an freigegebenen Druckern (Kiosk-Ansicht), eigene Aufträge |

Benutzer verwaltet der Admin unter **System → Benutzer**: anlegen, Rolle ändern, Passwort zurücksetzen, deaktivieren
(beendet sofort alle Sitzungen). Der letzte Admin lässt sich nicht herabstufen oder deaktivieren. Jede Änderung steht im
**Audit-Log** (System → Audit, filterbar nach Aktion), Passwörter nie.

**Kiosk** (z. B. ein Tablet an der Werkbank): Konto mit Rolle `kiosk` anlegen und unter System → Kiosk Drucker und
Vorlagen freigeben (ohne Vorlagen-Freigabe: nur die Schnellformate). Ein Kiosk-Konto landet nach der Anmeldung direkt
in der Vollbild-Ansicht `/kiosk/<Drucker>` und kommt nur über „Abmelden“ heraus; der Hub lässt es auch per API nur
Freigegebenes drucken.

**Anmeldung über einen Identitätsanbieter (OIDC)**, z. B. Keycloak, Authentik oder Entra ID: beim Anbieter einen Client
mit der Weiterleitungs-URL `<TAGWERK_PUBLIC_URL>/api/v1/auth/oidc/callback` anlegen und die `TAGWERK_OIDC_*`-Variablen
setzen ([Installation](installation.md)). Die Anmeldeseite zeigt dann zusätzlich „Anmelden mit …“. Konten werden beim
ersten Anmelden angelegt; die Rolle folgt bei jeder Anmeldung den Gruppen (`TAGWERK_OIDC_ROLE_MAP`). Die lokale
Anmeldung bleibt als Notzugang erhalten – den lokalen Admin also behalten.

Fremdsoftware meldet sich mit **API-Schlüsseln** (`tw_…`, Studio → Integrationen) und Scopes wie `print`, `render`,
`templates:read` an. Der Schlüssel wird nur beim Anlegen angezeigt.

## Aufträge, Holds und Ungewissheit

Jeder Druck ist ein Auftrag (Job). Er wird **angehalten** (Hold), wenn etwas zu entscheiden ist – Etikett passt nicht zur
eingelegten Rolle, mehr Etiketten als die Obergrenze des Druckers, Warnungen beim Rendern, kein passender Drucker im
Ziel. Studio → Aufträge zeigt den Grund und die passenden Knöpfe (Einpassen, Füllen, trotzdem drucken, verwerfen).

**„Ungewiss“** heißt: der Drucker hat den Auftrag angenommen, das Ergebnis kam aber nicht zurück (Verbindung weg, Node
neu gestartet). Tagwerk druckt dann bewusst nicht automatisch nach. Am Gerät nachsehen und bei Bedarf „Nachdrucken“
(auf Wunsch ab einem bestimmten Etikett).

**Etiketten-Sätze** (mehrere zusammengehörige Etiketten, z. B. alle eines Servers) erscheinen auf der Aufträge-Seite
gesammelt und lassen sich als Ganzes freigeben, abbrechen und nachdrucken.

## Rollen (Etikettenrollen)

Jeder Drucker kennt die eingelegte Rolle (Medienprofil, Restmenge). Beim Rollenwechsel im Studio die neue Rolle
wählen; die Restmenge wird beim Drucken abgebucht, bei wenig Rest kommt eine Warnung.


## Statistik

Studio → Statistik zeigt für einen Zeitraum (Kalendertage in der Hub-Zeitzone) die gedruckten und ungewissen Etiketten,
den Verlauf je Tag, eine Aufschlüsselung nach Drucker, Vorlage, Rolle, Benutzer, API-Schlüssel oder Quelle und für jede
eingelegte Rolle die Prognose „leer in ~N Tagen“ (Verbrauch der letzten 14 Tage). Beide Tabellen gibt es als CSV.

## Backup und Restore

- **Im Studio:** System → Backup herunterladen (nur Admin). Das Archiv `tagwerk-backup-<zeit>.tar.zst` enthält die
  Datenbank (konsistent im laufenden Betrieb), alle Dateien, die Schlüssel (`secrets/`, damit Webhook-Secrets lesbar
  bleiben) und den Zustand des eingebauten Nodes.
- **Per CLI im Container:** `tagwerk-hub backup --out /data/backup.tar.zst`.
- **Zurückspielen** nur bei gestopptem Hub:
  ```sh
  docker compose stop tagwerk
  docker compose run --rm tagwerk tagwerk-hub restore --in /data/backup.tar.zst --force
  docker compose start tagwerk
  ```
  `--force` ist nötig, wenn das Datenverzeichnis nicht leer ist. Prüfsummen werden kontrolliert, Pfade außerhalb des
  Datenverzeichnisses abgewiesen. Gekoppelte Nodes verbinden sich danach mit ihren bisherigen Zugangsdaten.

Das Backup enthält den Schlüssel, mit dem gespeicherte Secrets verschlüsselt sind – es also wie ein Passwort behandeln.

## Überwachung

- `GET /api/v1/healthz` – Prozess lebt; `GET /api/v1/readyz` – Datenbank und Dienste bereit.
- `GET /api/v1/metrics` – Prometheus-Metriken (Admin-Sitzung oder `Authorization: Bearer <TAGWERK_METRICS_TOKEN>`).
- Logs: JSON auf stdout (`docker compose logs tagwerk`), Node: `journalctl -u tagwerk-node`.
- Das Audit-Log aller administrativen Änderungen: `GET /api/v1/audit` bzw. Studio → System.

## Typische Probleme

| Symptom | Ursache / Abhilfe |
|---|---|
| Drucker „offline“ | Node läuft nicht (`systemctl status tagwerk-node`) oder Gerät nicht erkannt (`tagwerk-node discover`); USB-Rechte kommen aus den udev-Regeln des Pakets – nach der Installation Gerät neu einstecken |
| Node verbindet nicht | Uhrzeit, `hub_url`, bei `http://`-Hub `allow_insecure = true`; Kopplungstoken ist nur einmal gültig |
| Etikett sitzt versetzt | Drucker → Kalibrieren: Kalibriermuster drucken, Versatz in mm eintragen |
| Windows zeigt neue Rolle nicht | Windows liest die Formatliste nur beim Einrichten des Druckers; Drucker in Windows entfernen und neu hinzufügen |
| Auftrag bleibt „angehalten“ | Grund auf der Aufträge-Seite; meist Größenkonflikt mit der eingelegten Rolle |
