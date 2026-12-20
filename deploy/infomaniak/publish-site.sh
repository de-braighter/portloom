#!/usr/bin/env sh
set -eu

if [ $# -lt 1 ]; then
  echo "Usage: $0 <ssh-target> [public-host]" >&2
  echo "Example: $0 user@gateway.example portloom.de-braighter.cloud" >&2
  exit 1
fi

SSH_TARGET="$1"
PUBLIC_HOST="${2:-portloom.de-braighter.cloud}"

SCRIPT_DIR="$(CDPATH= cd -- "$(dirname -- "$0")" && pwd)"
REPO_ROOT="$(CDPATH= cd -- "$SCRIPT_DIR/../.." && pwd)"
DIST_DIR="$REPO_ROOT/ui/site/dist"
SHA="$(git -C "$REPO_ROOT" rev-parse --short HEAD)"
RELEASE_DIR="/srv/portloom-site/releases/$SHA"

echo "[1/3] Building @portloom/site ($SHA)..."
npm --prefix "$REPO_ROOT/ui" run build:site

echo "[2/3] Uploading $DIST_DIR to $SSH_TARGET:$RELEASE_DIR..."
tar -C "$DIST_DIR" -czf - . | ssh "$SSH_TARGET" "
  set -eu
  sudo mkdir -p '$RELEASE_DIR'
  sudo rm -rf '${RELEASE_DIR:?}'/*
  sudo tar -xzf - -C '$RELEASE_DIR'
  sudo chmod -R a+rX '$RELEASE_DIR'
  sudo ln -sfn '$RELEASE_DIR' /srv/portloom-site/current
"

echo "[3/3] Verifying https://$PUBLIC_HOST..."
curl -fsS -o /dev/null -w "  /                           -> HTTP %{http_code}\n" "https://$PUBLIC_HOST/"
curl -fsS -o /dev/null -w "  /docs/stacks                -> HTTP %{http_code}\n" "https://$PUBLIC_HOST/docs/stacks"
curl -fsS -o /dev/null -w "  /schemas/v1/x-portloom.json -> HTTP %{http_code}\n" "https://$PUBLIC_HOST/schemas/v1/x-portloom.schema.json"
curl -fsS -o /dev/null -w "  /llms.txt                   -> HTTP %{http_code}\n" "https://$PUBLIC_HOST/llms.txt"
echo "Done. Live release: $SHA"
