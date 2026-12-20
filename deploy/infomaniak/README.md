# Deploying `portloom.de-braighter.cloud` on the Infomaniak Gateway VM

The Portloom showroom (`ui/site`) is a **zero-backend static bundle** containing the Live YAML Playground, manifesto, Diátaxis docs, Draft 2020-12 JSON Schemas (`/schemas/v1/*.schema.json`), and AI handbooks (`/llms.txt`, `/llms-full.txt`).

On the shared Infomaniak Gateway VM (co-tenant with Caddy), **no Node.js runtime, no database, and zero secrets** are required — Caddy serves `/srv/portloom-site/current` directly with automatic HTTPS, and a hardened `systemd` timer pulls verified builds from GitHub Releases every 2 minutes.

## Co-Tenancy Footprint

| Resource | Portloom Allocation | Neighbor Isolation |
| :--- | :--- | :--- |
| **Virtual Host** | `portloom.de-braighter.cloud` | Disjoint from sibling subdomains |
| **Port / Service** | None (static `file_server`) | Zero loopback port consumed |
| **Static Root** | `/srv/portloom-site/current` (symlink) | Owned by `root:root`, read-only to Caddy |
| **Auto-Rollout** | `portloom-site-rollout.timer` (2 min) | Pulls public rolling `site-latest` release over HTTPS with SHA-256 verification |
| **Secrets on Host** | None | Public repo — zero GitHub tokens, zero `.env`, zero DB credentials |
| **Secrets in GitHub** | None | GitHub never connects to the VM |

## 1. Automatic Pull-Based GitOps Rollout (Recommended)

Every merge to `main` touching `ui/site/**`, `ui/packages/**`, or `schemas/v1/**` triggers [`.github/workflows/publish-site-release.yml`](../../.github/workflows/publish-site-release.yml), which builds `ui/site/dist` and updates the public rolling GitHub Release **`site-latest`** with:

- `portloom-site.tar.gz`
- `portloom-site.tar.gz.sha256`
- `version.txt` (short commit SHA)

Install the hardened pull updater once on the Gateway VM:

```sh
sudo install -d -m 0755 -o root -g root /srv/portloom-site /srv/portloom-site/releases
sudo install -m 0755 deploy/infomaniak/pull-site.sh /usr/local/sbin/portloom-site-rollout.sh
sudo install -m 0644 deploy/infomaniak/systemd/portloom-site-rollout.service /etc/systemd/system/
sudo install -m 0644 deploy/infomaniak/systemd/portloom-site-rollout.timer /etc/systemd/system/
sudo systemctl daemon-reload
sudo systemctl enable --now portloom-site-rollout.timer
```

Check status or force an immediate sync:

```sh
sudo systemctl status portloom-site-rollout.timer
sudo systemctl start portloom-site-rollout.service
sudo journalctl -u portloom-site-rollout.service -n 20 --no-pager
```

## 2. One-Time Caddy Setup

Append [`Caddyfile`](./Caddyfile) to `/etc/caddy/Caddyfile` (replacing `PORTLOOM_HOST` with `portloom.de-braighter.cloud`), then validate and reload Caddy:

```sh
sudo caddy validate --config /etc/caddy/Caddyfile
sudo systemctl reload caddy
```

## 3. Manual Publish Fallback

To push directly from an operator workstation over SSH without waiting for CI:

```sh
./deploy/infomaniak/publish-site.sh GATEWAY_VM
```

## 4. Smoke Check

```sh
curl -fsSI https://portloom.de-braighter.cloud/ | head -n 5
curl -fsS https://portloom.de-braighter.cloud/schemas/v1/x-portloom.schema.json | head -n 5
curl -fsS https://portloom.de-braighter.cloud/llms.txt | head -n 5
curl -fsS -o /dev/null -w "%{http_code}\n" https://portloom.de-braighter.cloud/docs/stacks   # must print 200
```

## 5. Rollback

List installed releases and repoint the symlink:

```sh
ls -1 /srv/portloom-site/releases
sudo ln -sfn /srv/portloom-site/releases/<PREVIOUS_SHA> /srv/portloom-site/current
```
