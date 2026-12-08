# Treiber `virtual`

Der „Testdrucker“ des eingebauten Nodes (Spec 8.7) – für Ausprobieren, Demos und Tests, ohne Papier.

- Auflösung, Kopfbreite und ob er ZPL annimmt, sind in den Druckereinstellungen wählbar.
- Fehler lassen sich simulieren: offline, Fehler vor/mitten im Druck (sicher bzw. ungewiss), langsam, Verbindungsabbruch,
  Zustände wie „Papier aus“.
- Gedruckte Seiten landen als PNG unter `<data_dir>/virtual/<name>/` (die letzten 200); das Studio zeigt ohnehin die
  gedruckten Etiketten im Auftrag.
- Abschalten: Einstellung „Testdrucker anzeigen“ oder `TAGWERK_LOCAL_NODE=false`.
