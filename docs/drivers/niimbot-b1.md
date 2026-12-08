# Treiber `niimbot-b1`

NIIMBOT B1 (Modell-ID 4096) über USB seriell oder Bluetooth LE (Spec 8.6, D-142). Andere Niimbot-Modelle – auch der
B1 Pro – werden abgewiesen, bis eigene Profile existieren. **Firmware-Updates macht Tagwerk nicht.**

**Verbindungen:** USB (CDC-ACM, 115200 Baud; Erkennung über Vendor `3513`) und BLE (Gerätename `B1-<Seriennummer>`).
Die Hersteller-App muss getrennt sein. BLE braucht am Node `[discovery] ble = true` und BlueZ.

**Eigenschaften:** 203 dpi, Kopf 384 Dots (48 mm). Der B1 führt das Etikett mittig: ein 50-mm-Etikett verliert links und
rechts je ca. 1 mm (`mediaAlignment: center`, D-145) – Inhalte nicht bis an den Rand legen. Der Drucker bestätigt jedes
Etikett selbst (`confirmation: device`).

**Einstellungen je Auftrag:** Dichte 1–5 (Standard 3), Etikettenart Lücke/Marke/Endlos (Standard aus dem Medienprofil).

## Hardware-Abnahme

| Datum | Gerät | Ergebnis |
|---|---|---|
| 2026-12-06 | B1 (Firmware 6.19), Rolle 50 × 30 mm mit RFID, USB und BLE (Pi 3 A+) | Erkennung über USB und BLE als derselbe Drucker, Umzug USB→BLE, Druck einzeln und in Serie (~1,8 s/Etikett), nach BLE-Trennung sicherer Fehler und Neuzustellung. Rand: oben links passend, unten ~1 mm, rechts ~3 mm (Etikett eher links geführt) – akzeptiert |

Offen: Abbruch mitten im Auftrag am Gerät, Deckel offen/Papier leer.
