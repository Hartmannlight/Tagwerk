# Installation

Tagwerk besteht aus dem **Hub** (Web-Oberfläche „Studio“, API, Datenbank, Rendering) und einem oder mehreren **Nodes**
(kleine Dienste, an denen die Drucker hängen). Der Hub bringt einen eigenen Node mit, der Drucker am selben Rechner und
den virtuellen „Testdrucker“ bedient. Weitere Nodes – z. B. ein Raspberry Pi neben dem Drucker – werden gekoppelt.

## Hub (Docker)

Voraussetzung: Docker bzw. Docker Compose auf einem Linux-Rechner (amd64 oder arm64, z. B. Pi 4/5 mit 64-Bit-OS) oder
Docker Desktop.

```yaml
# compose.yaml
services:
  tagwerk:
    image: ghcr.io/hartmannlight/tagwerk:0.2      # oder :latest
    restart: unless-stopped
    ports:
      - "8080:8080"   # Studio, API, Node-WebSocket (/node)
      - "8631:8631"   # IPP: freigegebene Drucker als Systemdrucker
    volumes:
      - tagwerk-data:/data
    environment:
      TAGWERK_PUBLIC_URL: "http://labels.example.lan:8080"
volumes:
  tagwerk-data:
```

```sh
docker compose up -d
```

Danach `http://<rechner>:8080` öffnen: die **Ersteinrichtung** legt das Admin-Konto, den Hub-Namen und die Sprache an.
Ein vollständiges Beispiel mit ZPL-Vorschau (labelize) liegt in [`deploy/compose.example.yaml`](../deploy/compose.example.yaml).

**Linux und mDNS:** Mit `network_mode: host` (statt `ports`) kündigt der Hub freigegebene Drucker per mDNS an, sodass
Windows/macOS/Linux sie automatisch finden. Docker Desktop kann das nicht (D-152); dort die Druckerwarteschlange von Hand
anlegen (Studio → Drucker → Systemdrucker).

**USB-Drucker am Hub-Rechner:** das Gerät durchreichen (`devices: ["/dev/bus/usb:/dev/bus/usb"]`).

### Einstellungen (Umgebungsvariablen)

| Variable | Standard | Bedeutung |
|---|---|---|
| `TAGWERK_PUBLIC_URL` | – | Adresse, unter der Benutzer und Nodes den Hub erreichen (Links, Kopplungsbefehl) |
| `TAGWERK_DATA_DIR` | `/data` | Datenbank, Dateien (Artefakte, Assets), Schlüssel, Zustand des eingebauten Nodes |
| `TAGWERK_HTTP_PORT` / `TAGWERK_IPP_PORT` | `8080` / `8631` | Ports |
| `TAGWERK_TLS_CERT`, `TAGWERK_TLS_KEY` | – | eigenes TLS (PEM-Dateien); sonst http |
| `TAGWERK_TRUST_PROXY` | `false` | hinter einem Reverse-Proxy, der TLS beendet |
| `TAGWERK_LOCAL_NODE` | `true` | eingebauten Node (und Testdrucker) starten |
| `TAGWERK_MDNS` | `true` | Drucker-Freigaben per mDNS ankündigen |
| `TAGWERK_LABELIZE_URL` | – | ZPL-Vorschau über einen labelize-Dienst |
| `TAGWERK_MAX_LABELS_PER_JOB` | `50` | Standard-Obergrenze, darüber wird ein Auftrag angehalten |
| `TAGWERK_ARTIFACT_RETENTION_DAYS` | `365` | wie lange gedruckte Etiketten-Bilder für Nachdrucke aufbewahrt werden |
| `TAGWERK_UNKNOWN_TIMEOUT_SEC` | `120` | ab wann ein Druck ohne Rückmeldung als „ungewiss“ gilt |
| `TAGWERK_METRICS_TOKEN` | – | `/api/v1/metrics` ohne Anmeldung mit diesem Token |
| `TAGWERK_RENDER_WORKERS` | CPU-Kerne | parallele Render-Worker |
| `TAGWERK_LOG_LEVEL` | `info` | `debug`, `info`, `warn`, `error` |
| `TAGWERK_AI_PROVIDER`, `TAGWERK_AI_API_KEY`, `TAGWERK_AI_MODEL`, `TAGWERK_AI_BASE_URL` | `none` | KI-Funktionen (vorbereitet) |
| `TAGWERK_OIDC_ISSUER` | – | Anmeldung über einen Identitätsanbieter (OIDC) einschalten, z. B. `https://sso.example.lan/realms/haus` |
| `TAGWERK_OIDC_CLIENT_ID`, `TAGWERK_OIDC_CLIENT_SECRET` | – | Client beim Anbieter; ohne Secret als öffentlicher Client (PKCE) |
| `TAGWERK_OIDC_ROLE_MAP` | – | Gruppen → Rollen, z. B. `tagwerk-admins=admin,tagwerk-design=designer,mitarbeiter=operator` |
| `TAGWERK_OIDC_DEFAULT_ROLE` | – | Rolle für Konten ohne passende Gruppe; leer = solche Konten werden abgewiesen |
| `TAGWERK_OIDC_GROUPS_CLAIM` | `groups` | Claim mit den Gruppen (auch verschachtelt, z. B. `realm_access.roles`) |
| `TAGWERK_OIDC_SCOPES` | `openid profile email groups` | angefragte Scopes |
| `TAGWERK_OIDC_NAME` | `SSO` | Beschriftung des Knopfs auf der Anmeldeseite |

### Anmeldung mit Keycloak

Im Realm einen Client anlegen (OpenID Connect, „Client authentication“ an, „Standard flow“ an) mit der
Weiterleitungs-URL `<TAGWERK_PUBLIC_URL>/api/v1/auth/oidc/callback`. Damit die Gruppen im ID-Token stehen, unter
Client scopes → `<client>-dedicated` einen Mapper **Group Membership** hinzufügen: Claim-Name `groups`,
„Full group path“ **aus**, „Add to ID token“ an. Dann:

```yaml
      TAGWERK_OIDC_ISSUER: "https://sso.example.lan/realms/haus"
      TAGWERK_OIDC_CLIENT_ID: "tagwerk"
      TAGWERK_OIDC_CLIENT_SECRET: "…"
      TAGWERK_OIDC_SCOPES: "openid profile email"
      TAGWERK_OIDC_ROLE_MAP: "tagwerk-admins=admin,tagwerk-users=operator"
      TAGWERK_OIDC_NAME: "Keycloak"
```

`TAGWERK_OIDC_SCOPES` muss gesetzt sein: Keycloak kennt den Scope `groups` aus dem Standard ab Werk nicht und lehnt die
Anmeldung sonst mit `invalid_scope` ab (geprüft mit Keycloak 26.4).

## Node auf einem Raspberry Pi oder Linux-Rechner

Pakete stehen am GitHub-Release (`tagwerk-node_<version>_<arch>.deb` für `arm64`, `armhf`, `amd64`, dazu Tarballs für
alle Pis inkl. Pi Zero/1 und `install.sh`).

```sh
sudo dpkg -i tagwerk-node_0.2.0_arm64.deb          # oder: sudo sh install.sh tagwerk-node-0.2.0-<ziel>.tar.gz
```

Das Paket legt den Benutzer `tagwerk`, udev-Regeln für die unterstützten Drucker, `/etc/tagwerk-node/node.toml` und den
systemd-Dienst `tagwerk-node` an. Dann koppeln:

1. Im Studio unter **Nodes → Node koppeln** einen Kopplungsbefehl erzeugen (einmalig gültig).
2. Den angezeigten Befehl auf dem Pi ausführen, z. B.
   `sudo tagwerk-node pair --hub https://labels.example.lan:8080 --token <einmal-token>` (bei eigenem TLS-Zertifikat mit `--fingerprint`).
3. `sudo systemctl enable --now tagwerk-node` – der Node erscheint im Studio, seine Drucker unter **Drucker**.

Bei einem Hub ohne TLS (`http://`) im Heimnetz muss in `node.toml` `allow_insecure = true` stehen.

Weitere Befehle: `tagwerk-node discover` (gefundene Geräte), `tagwerk-node status`, `tagwerk-node test-print`
(Testmuster ohne Hub), `tagwerk-node check` (Konfiguration prüfen). Als Container: `ghcr.io/hartmannlight/tagwerk-node`.

## Aktualisieren

- **Hub:** neues Image ziehen und Container neu starten; Datenbank-Migrationen laufen beim Start (vorher wird die
  Datenbank automatisch kopiert). Ein Downgrade ist nicht vorgesehen – dafür ein Backup zurückspielen.
- **Node:** neues Paket installieren bzw. `install.sh` erneut ausführen; Konfiguration und Kopplung bleiben. Das Studio
  zeigt veraltete Nodes an. Ein Hub `X.Y` arbeitet mit Nodes `X.Y` und `X.(Y−1)`.
