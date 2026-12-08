# Treiber

| Treiber | Geräte | Verbindungen | Abnahme |
|---|---|---|---|
| [`zebra-zpl`](zebra-zpl.md) | Zebra-Drucker mit ZPL (geprüft: GK420t 203 dpi) | USB, `/dev/usb/lpN`, TCP 9100 | 2026-12-05/06 |
| [`niimbot-b1`](niimbot-b1.md) | NIIMBOT B1 (nur dieses Modell) | USB seriell, Bluetooth LE | 2026-12-06 |
| [`virtual`](virtual.md) | „Testdrucker“ ohne Hardware | – | Tests |

Ein Drucker wird vom Node automatisch erkannt (`[discovery]` in `node.toml`) oder fest eingetragen:

```toml
[[device]]
driver = "zebra-zpl"
connection = { kind = "tcp", host = "192.168.0.50", port = 9100 }
```

Verbindungsarten: `usb` (`vendorId`, `productId`, `serial`), `chardev` (`path`), `serial` (`path`, `baud`),
`ble` (`address`), `tcp` (`host`, `port`), `virtual` (`name`).

Neue Treiber (Brother QL, Phomemo, TSPL …) folgen Spec 8.8: Treiber-Trait in `crates/drivers`, Einstellungs-Schema,
byte-genaue Golden-Tests des Protokolls, testbar im Virtual-Modus, Hardware-Abnahme in `docs/drivers/<name>.md`.
Hub und Studio brauchen dafür keine Änderung.
