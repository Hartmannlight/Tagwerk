# Treiber `zebra-zpl`

Zebra-Etikettendrucker mit ZPL II (Spec 8.5). Etiketten werden als Rasterbild (`^GFA`, Z64) gesendet, Raw-ZPL ist für
Admins/API-Scope `print:raw` möglich.

**Verbindungen:** USB (libusb, Vendor `0x0A5F`; der Kernel-Treiber `usblp` wird bei Bedarf abgekoppelt), Zeichengerät
`/dev/usb/lpN`, TCP Port 9100. Mehrere gleiche USB-Geräte werden über die Seriennummer unterschieden.

**Erkennung:** Modell, Firmware und Auflösung über `~HI`, Kopfbreite aus `^HH` (D-128), Thermotransfer erkannt.
Status über `~HS` (Papier aus, Kopf offen, Pause, Band aus).

**Ausrichtung:** Zebras richten das Bild links aus (`mediaAlignment: left`, D-121). Ist das Etikett schmaler als der
Kopf, setzt der Treiber `^PW` passend; ein Versatz lässt sich im Studio unter Drucker → Kalibrieren einstellen.

**Einstellungen im Studio:** Schwärzung, Geschwindigkeit, Abreißposition (`^LT`/`^LS`), Druckverfahren
(Thermodirekt/-transfer); „dauerhaft speichern“ schreibt mit `^JUS` in den Drucker.

## Hardware-Abnahme

| Datum | Gerät | Ergebnis |
|---|---|---|
| 2026-12-05 | GK420t 203 dpi (Firmware V61.17.17Z), Thermotransfer, 50 × 30 mm, USB | Erkennung, Status, Kopfbreite, Einstellungen lesen/setzen, Schnelldruck, Serie `^PQ`, Kalibriermuster; Rahmen-Etikett passgenau |
| 2026-12-06 | GK420t am Raspberry Pi 3 A+ (Node-Paket, WLAN) | Kopplung, Umzug des Druckers zwischen Nodes, Druck; Netztrennung mitten im Druck → Node druckt zu Ende und meldet nach Reconnect `completed` |
| 2026-12-06 | GK420t über IPP | Windows 11 findet den Drucker per mDNS, Druck aus Chrome |

Offen: Papier aus/Kopf offen am Gerät, Netzwerk-Zebra (TCP) mit echter Hardware.
