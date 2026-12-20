# Deploying `portloom.de-braighter.cloud` on the Infomaniak Gateway VM

`portloom.de-braighter.cloud` is **100% dogfooded on Portloom**:
- **Frontend (`ui/site`)**: Static Angular 19 SPA declared in `site.ui.portloom.yaml` containing the Live YAML Playground, manifesto, Diátaxis docs, Draft 2020-12 JSON Schemas (`/schemas/v1/*.schema.json`), and AI handbooks (`/llms.txt`, `/llms-full.txt`).
- **Backend (`go/cmd/portloom-site-server`)**: Single static CGO-free Linux Go 1.26 binary (~12 MB, zero OS dependencies) executing `site.openapi.yaml` (`x-portloom` v1.0) on loopback `127.0.0.1:8791` with embedded WAL SQLite (`/var/lib/portloom-site/site.sqlite`) and transactional outbox (`portloom_outbox`).

## Co-Tenancy Footprint

| Resource | Portloom Allocation | Neighbor Isolation |
| :--- | :--- | :--- |
| **Virtual Host** | `portloom.de-braighter.cloud` | Disjoint from sibling subdomains |
| **API Loopback Port** | `127.0.0.1:8791` (`portloom-site-api.service`) | Loopback-only, `DynamicUser=yes`, `ProtectSystem=strict` |
| **SQLite Store** | `/var/lib/portloom-site/site.sqlite` | `StateDirectory=portloom-site` (`site_feedback` + `portloom_outbox`) |
| **Static Root** | `/srv/portloom-site/current` (symlink) | Owned by `root:root`, read-only to Caddy |
| **Auto-Rollout** | `portloom-site-rollout.timer` (2 min) | Pulls public `site-latest` release + Go binary over HTTPS with SHA-256 verification |
| **Secrets on Host / GitHub** | None | Zero tokens, zero `.env`, zero external DB credentials |

## 1. Install / Update Automatic GitOps Rollout & Go SQLite API

Every push to `main` touching `ui/site/**`, `go/**`, or `schemas/v1/**` triggers [`.github/workflows/publish-site-release.yml`](../../.github/workflows/publish-site-release.yml), publishing `portloom-site.tar.gz` and the static `portloom-site-server` Linux binary (+ `.sha256` checksums) to the rolling **`site-latest`** GitHub Release.

Run once on the Gateway VM to install/update the pull script and enable the Go SQLite API service:

```sh
sudo install -d -m 0755 -o root -g root /srv/portloom-site /srv/portloom-site/releases /srv/portloom-site/bin
sudo install -m 0755 deploy/infomaniak/pull-site.sh /usr/local/sbin/portloom-site-rollout.sh
sudo install -m 0644 deploy/infomaniak/systemd/portloom-site-rollout.service /etc/systemd/system/
sudo install -m 0644 deploy/infomaniak/systemd/portloom-site-rollout.timer /etc/systemd/system/
sudo install -m 0644 deploy/infomaniak/systemd/portloom-site-api.service /etc/systemd/system/
sudo install -m 0644 deploy/infomaniak/systemd/portloom-site-api-restart.path /etc/systemd/system/
sudo install -m 0644 deploy/infomaniak/systemd/portloom-site-api-restart.service /etc/systemd/system/
sudo systemctl daemon-reload
sudo rm -f /srv/portloom-site/.current-sha
sudo systemctl start portloom-site-rollout.service
sudo systemctl enable --now portloom-site-rollout.timer portloom-site-api.service portloom-site-api-restart.path
```

## 2. Caddy Setup (`/api/*` Reverse Proxy + Static SPA)

Ensure `/etc/caddy/Caddyfile` matches [`Caddyfile`](./Caddyfile) (including `handle @api { reverse_proxy 127.0.0.1:8791 }`), then validate and reload Caddy:

```sh
sudo caddy validate --config /etc/caddy/Caddyfile
sudo systemctl reload caddy
```

## 3. Reading Persisted Contact / Feedback Submissions

Inspect incoming messages stored by `portloom-site-server` directly on the VM:

```sh
sudo sqlite3 -header -column /var/lib/portloom-site/site.sqlite \
  "SELECT receipt_id, received_at, topic, email, message FROM site_feedback ORDER BY received_at DESC LIMIT 20;"
```

Or inspect the transactional outbox events (`site.feedback.submitted.v1`):

```sh
sudo sqlite3 -header -column /var/lib/portloom-site/site.sqlite \
  "SELECT event_id, event_type, channel, occurred_at, payload_json FROM portloom_outbox ORDER BY occurred_at DESC LIMIT 10;"
```

## 4. Smoke Check

```sh
curl -fsS https://portloom.de-braighter.cloud/api/site/healthz
curl -fsS https://portloom.de-braighter.cloud/api/site/summary
curl -fsS -X POST https://portloom.de-braighter.cloud/api/site/feedback \
  -H "Content-Type: application/json" \
  -d '{"email":"ops@de-braighter.cloud","topic":"DOCUMENTATION","message":"End-to-end Portloom Go + SQLite smoke test."}'
```
