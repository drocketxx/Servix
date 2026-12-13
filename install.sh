#!/usr/bin/env bash
#
# Servix installer (Linux / macOS)
#
#   curl -fsSL https://raw.githubusercontent.com/drocketxx/Servix/main/install.sh | bash
#   wget -qO- https://raw.githubusercontent.com/drocketxx/Servix/main/install.sh | bash
#
# Environment overrides:
#   SERVIX_VERSION=v0.1.0   install a specific tag (default: main)
#   SERVIX_DIR=~/.servix    install directory
#   SERVIX_NO_SERVICE=1     skip the systemd unit (Linux only)
#
set -euo pipefail

REPO="drocketxx/Servix"
VERSION="${SERVIX_VERSION:-main}"
INSTALL_DIR="${SERVIX_DIR:-$HOME/.servix}"
NODE_MIN_MAJOR=22

# --- pretty output -----------------------------------------------------------
if [ -t 1 ]; then
  BOLD=$'\033[1m'; DIM=$'\033[2m'; RED=$'\033[31m'; GREEN=$'\033[32m'
  YELLOW=$'\033[33m'; CYAN=$'\033[36m'; RESET=$'\033[0m'
else
  BOLD=''; DIM=''; RED=''; GREEN=''; YELLOW=''; CYAN=''; RESET=''
fi
info()  { printf '%s==>%s %s\n' "$CYAN" "$RESET" "$*"; }
ok()    { printf '%s[ok]%s  %s\n' "$GREEN" "$RESET" "$*"; }
warn()  { printf '%s!%s  %s\n' "$YELLOW" "$RESET" "$*" >&2; }
die()   { printf '%s[x]%s  %s\n' "$RED" "$RESET" "$*" >&2; exit 1; }

# --- requirements ------------------------------------------------------------
need() { command -v "$1" >/dev/null 2>&1 || die "missing required command: $1"; }

need curl
need git
need tar

# Node.js >= 22 (Servix uses modern Node APIs and .ts entrypoints in dev)
if ! command -v node >/dev/null 2>&1; then
  die "Node.js 22+ is required. Install it from https://nodejs.org or run: curl -fsSL https://raw.githubusercontent.com/nvm-sh/nvm/v0.42.0/install.sh | bash && nvm install 22"
fi
NODE_MAJOR="$(node -p 'process.versions.node.split(".")[0]')"
[ "$NODE_MAJOR" -ge "$NODE_MIN_MAJOR" ] || die "Node.js $NODE_MIN_MAJOR+ required (found $(node -v)). Upgrade with: nvm install 22 && nvm use 22"
need npm
ok "Node.js $(node -v), npm $(npm -v)"

# --- download ----------------------------------------------------------------
TMP_DIR="$(mktemp -d)"
trap 'rm -rf "$TMP_DIR"' EXIT

info "Downloading Servix ($VERSION)..."
if [ "$VERSION" = "main" ]; then
  ARCHIVE_URL="https://github.com/$REPO/archive/refs/heads/main.tar.gz"
else
  ARCHIVE_URL="https://github.com/$REPO/archive/refs/tags/$VERSION.tar.gz"
fi
curl -fsSL "$ARCHIVE_URL" -o "$TMP_DIR/servix.tar.gz" || die "download failed: $ARCHIVE_URL"
tar -xzf "$TMP_DIR/servix.tar.gz" -C "$TMP_DIR"
SRC_DIR="$(find "$TMP_DIR" -maxdepth 1 -type d -name 'Servix-*' | head -n 1)"
[ -n "$SRC_DIR" ] || die "unexpected archive layout"

# --- install -----------------------------------------------------------------
mkdir -p "$INSTALL_DIR"
info "Installing to $INSTALL_DIR..."
# Keep an existing config and runtime state; replace only the code.
for entry in "$SRC_DIR"/*; do
  name="$(basename "$entry")"
  case "$name" in
    servix.json|.servix-state|certs|.acme|logs|node_modules) continue ;;
  esac
  rm -rf "${INSTALL_DIR:?}/$name"
  cp -R "$entry" "$INSTALL_DIR/$name"
done

cd "$INSTALL_DIR"
info "Installing dependencies (this can take a minute)..."
npm ci --no-audit --no-fund >/dev/null 2>&1 || npm install --no-audit --no-fund
info "Building server + dashboard..."
npm run build >/dev/null
ok "Servix built"

# --- first-run config --------------------------------------------------------
if [ ! -f "$INSTALL_DIR/servix.json" ]; then
  cat > "$INSTALL_DIR/servix.json" <<'JSON'
{
  "wizard": { "path": "/c0nfig" },
  "dashboard": { "retention_hours": 24 },
  "servers": []
}
JSON
  ok "Created servix.json"
else
  ok "Kept existing servix.json"
fi

# --- launcher ----------------------------------------------------------------
BIN_DIR="${SERVIX_BIN_DIR:-$HOME/.local/bin}"
mkdir -p "$BIN_DIR"
cat > "$BIN_DIR/servix" <<LAUNCHER
#!/usr/bin/env bash
# Servix launcher - the CLI lives in the install directory
export SERVIX_CONFIG="\${SERVIX_CONFIG:-$INSTALL_DIR/servix.json}"
exec node "$INSTALL_DIR/server/dist/cli/index.js" "\$@"
LAUNCHER
chmod +x "$BIN_DIR/servix"
ok "Installed launcher: $BIN_DIR/servix"

case ":$PATH:" in
  *":$BIN_DIR:"*) ;;
  *) warn "Add $BIN_DIR to your PATH: echo 'export PATH=\"\$HOME/.local/bin:\$PATH\"' >> ~/.bashrc" ;;
esac

# --- systemd (Linux, optional) ----------------------------------------------
if [ "$(uname -s)" = "Linux" ] && [ "${SERVIX_NO_SERVICE:-0}" != "1" ] && command -v systemctl >/dev/null 2>&1; then
  if [ "$(id -u)" -eq 0 ]; then
    info "Installing systemd service..."
    cat > /etc/systemd/system/servix.service <<UNIT
[Unit]
Description=Servix reverse proxy
After=network-online.target docker.service
Wants=network-online.target

[Service]
Type=simple
WorkingDirectory=$INSTALL_DIR
ExecStart=$(command -v node) $INSTALL_DIR/server/dist/index.js
Restart=always
RestartSec=3
AmbientCapabilities=CAP_NET_BIND_SERVICE

[Install]
WantedBy=multi-user.target
UNIT
    systemctl daemon-reload
    systemctl enable --now servix.service
    ok "systemd service enabled (systemctl status servix)"
  else
    warn "Not running as root - skipped systemd. Re-run with sudo to install the service."
  fi
fi

# --- done --------------------------------------------------------------------
printf '\n%s%sServix is installed%s\n\n' "$BOLD" "$GREEN" "$RESET"
printf '  Start:   %sservix%s\n' "$CYAN" "$RESET"
printf '  Dashboard: %shttp://localhost/c0nfig%s (set the admin password on first run)\n' "$CYAN" "$RESET"
printf '  Config:  %s%s/servix.json%s\n\n' "$DIM" "$INSTALL_DIR" "$RESET"
printf '  Tip: ports 80/443 need root (or CAP_NET_BIND_SERVICE).\n'
printf '       Use SERVIX_PORT=8080 SERVIX_HTTPS_PORT=8443 to test without root.\n\n'
