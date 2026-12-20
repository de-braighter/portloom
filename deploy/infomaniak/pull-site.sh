#!/usr/bin/env sh
# Pull-based GitOps updater for https://portloom.de-braighter.cloud.
# Fetches the public rolling `site-latest` GitHub Release over HTTPS, verifies SHA-256 checksums,
# atomically updates /srv/portloom-site/current (static SPA) and /srv/portloom-site/bin/portloom-site-server (Go + SQLite API).
set -eu

REPO="${PORTLOOM_SITE_REPO:-de-braighter/portloom}"
TAG="${PORTLOOM_SITE_TAG:-site-latest}"
BASE_URL="https://github.com/${REPO}/releases/download/${TAG}"
SITE_ROOT="${PORTLOOM_SITE_ROOT:-/srv/portloom-site}"
RELEASES_DIR="${SITE_ROOT}/releases"
BIN_DIR="${SITE_ROOT}/bin"
CURRENT_LINK="${SITE_ROOT}/current"
STATE_FILE="${SITE_ROOT}/.current-sha"
KEEP_RELEASES="${PORTLOOM_KEEP_RELEASES:-5}"

WORK_DIR="$(mktemp -d)"
trap 'rm -rf "$WORK_DIR"' EXIT

# 1. Check remote version (silent 404 exit if the rolling release has not been published yet)
HTTP_CODE="$(curl -sSL -o "${WORK_DIR}/version.txt" -w '%{http_code}' "${BASE_URL}/version.txt" || echo "000")"
if [ "$HTTP_CODE" = "404" ]; then
  exit 0
fi
if [ "$HTTP_CODE" != "200" ]; then
  echo "portloom-site-rollout: failed fetching version.txt (HTTP ${HTTP_CODE})" >&2
  exit 1
fi

REMOTE_SHA="$(tr -d '[:space:]' < "${WORK_DIR}/version.txt")"
case "$REMOTE_SHA" in
  ''|*[!0-9a-fA-F]*)
    echo "portloom-site-rollout: invalid remote SHA '${REMOTE_SHA}'" >&2
    exit 1
    ;;
esac

CURRENT_SHA=""
if [ -f "$STATE_FILE" ]; then
  CURRENT_SHA="$(tr -d '[:space:]' < "$STATE_FILE")"
fi
if [ "$REMOTE_SHA" = "$CURRENT_SHA" ] && [ -L "$CURRENT_LINK" ]; then
  exit 0
fi

# 2. Download static archive + SHA-256 checksum
echo "portloom-site-rollout: updating ${CURRENT_SHA:-none} -> ${REMOTE_SHA}"
curl -fsSL -o "${WORK_DIR}/portloom-site.tar.gz" "${BASE_URL}/portloom-site.tar.gz"
curl -fsSL -o "${WORK_DIR}/portloom-site.tar.gz.sha256" "${BASE_URL}/portloom-site.tar.gz.sha256"
(cd "$WORK_DIR" && sha256sum -c portloom-site.tar.gz.sha256)

# 3. Download & verify static Linux Go/SQLite API binary when published in site-latest
BIN_HTTP="$(curl -sSL -o "${WORK_DIR}/portloom-site-server" -w '%{http_code}' "${BASE_URL}/portloom-site-server" || echo "000")"
if [ "$BIN_HTTP" = "200" ]; then
  curl -fsSL -o "${WORK_DIR}/portloom-site-server.sha256" "${BASE_URL}/portloom-site-server.sha256"
  (cd "$WORK_DIR" && sha256sum -c portloom-site-server.sha256)
  mkdir -p "$BIN_DIR"
  chmod 0755 "${WORK_DIR}/portloom-site-server"
  mv -f "${WORK_DIR}/portloom-site-server" "${BIN_DIR}/portloom-site-server.new"
  mv -Tf "${BIN_DIR}/portloom-site-server.new" "${BIN_DIR}/portloom-site-server"
fi

# 4. Extract static SPA into immutable release directory & swap symlink atomically
TARGET_DIR="${RELEASES_DIR}/${REMOTE_SHA}"
STAGE_DIR="${RELEASES_DIR}/.stage-${REMOTE_SHA}-$$"
rm -rf "$STAGE_DIR"
mkdir -p "$STAGE_DIR"
tar --no-same-owner -xzf "${WORK_DIR}/portloom-site.tar.gz" -C "$STAGE_DIR"

if [ ! -f "${STAGE_DIR}/index.html" ]; then
  rm -rf "$STAGE_DIR"
  echo "portloom-site-rollout: archive missing index.html — aborting" >&2
  exit 1
fi

chmod -R a+rX,go-w "$STAGE_DIR"
if [ -d "$TARGET_DIR" ]; then
  rm -rf "$TARGET_DIR"
fi
mv "$STAGE_DIR" "$TARGET_DIR"
ln -sfn "$TARGET_DIR" "${CURRENT_LINK}.tmp"
mv -Tf "${CURRENT_LINK}.tmp" "$CURRENT_LINK"
printf '%s\n' "$REMOTE_SHA" > "$STATE_FILE"

# 5. Keep only the newest N releases
if [ "$KEEP_RELEASES" -gt 0 ]; then
  ls -1dt "${RELEASES_DIR}"/*/ 2>/dev/null | tail -n +$((KEEP_RELEASES + 1)) | while read -r old_dir; do
    old_clean="${old_dir%/}"
    if [ "$old_clean" != "$TARGET_DIR" ]; then
      rm -rf "$old_clean"
    fi
  done
fi

echo "portloom-site-rollout: live release is now ${REMOTE_SHA}"
