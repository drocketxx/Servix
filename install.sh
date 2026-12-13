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
VERSION="${SERVIX_VERSION:-main}"
INSTALL_DIR="${SERVIX_DIR:-$HOME/.servix}"
NODE_MIN_MAJOR=22
REPO="drocketxx/Servix"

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

# Ask for the dashboard path (default /c0nfig). Reads from /dev/tty so it also
# works with `curl ... | bash`; skips the prompt when there is no terminal.
DEFAULT_WIZARD="/c0nfig"
WIZARD_PATH="${SERVIX_WIZARD_PATH:-}"
if [ -z "$WIZARD_PATH" ] && [ -r /dev/tty ] && [ -t 1 ]; then
  printf 'Dashboard path [%s]: ' "$DEFAULT_WIZARD" > /dev/tty
  read -r WIZARD_PATH < /dev/tty || WIZARD_PATH=""
fi
[ -n "$WIZARD_PATH" ] || WIZARD_PATH="$DEFAULT_WIZARD"
case "$WIZARD_PATH" in /*) ;; *) WIZARD_PATH="/$WIZARD_PATH" ;; esac
ok "Dashboard path: $WIZARD_PATH"


# --- requirements ------------------------------------------------------------
need() { command -v "$1" >/dev/null 2>&1 || die "missing required command: $1"; }

need curl
need git
need tar

# --- Node.js -----------------------------------------------------------------
# Servix bundles its own Node runtime, so the user does not need Node installed.
# A system Node 22+ is only used (and only needed) to build from source.
NODE_VERSION="${SERVIX_NODE_VERSION:-22.18.0}"
NODE_OS="$(uname -s | tr '[:upper:]' '[:lower:]')"
case "$(uname -m)" in
  x86_64|amd64) NODE_ARCH=x64 ;;
  aarch64|arm64) NODE_ARCH=arm64 ;;
  armv7l) NODE_ARCH=armv7l ;;
  ppc64le) NODE_ARCH=ppc64le ;;
  *) die "unsupported CPU architecture: $(uname -m)" ;;
esac

SYSTEM_NODE_OK=0
if command -v node >/dev/null 2>&1; then
  NODE_MAJOR="$(node -p 'process.versions.node.split(".")[0]' 2>/dev/null || echo 0)"
  if [ "${NODE_MAJOR:-0}" -ge "$NODE_MIN_MAJOR" ] && command -v npm >/dev/null 2>&1; then
    SYSTEM_NODE_OK=1
  fi
fi
# --- download ----------------------------------------------------------------
TMP_DIR="$(mktemp -d)"
trap 'rm -rf "$TMP_DIR"' EXIT

if [ "$SYSTEM_NODE_OK" -ne 1 ]; then
  info "Downloading a private Node $NODE_VERSION..."
  NODE_TARBALL="node-v$NODE_VERSION-$NODE_OS-$NODE_ARCH.tar.gz"
  NODE_URL="https://nodejs.org/dist/v$NODE_VERSION/$NODE_TARBALL"
  curl -fsSL "$NODE_URL" -o "$TMP_DIR/$NODE_TARBALL" || die "could not download Node from $NODE_URL"
  tar -xzf "$TMP_DIR/$NODE_TARBALL" -C "$TMP_DIR"
  export PATH="$TMP_DIR/node-v$NODE_VERSION-$NODE_OS-$NODE_ARCH/bin:$PATH"
  ok "Node.js $(node -v) (private copy)"
fi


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
  cat > "$INSTALL_DIR/servix.json" <<JSON
{
  "wizard": { "path": "$WIZARD_PATH" },
  "dashboard": { "retention_hours": 24 },
  "servers": []
}
JSON
  ok "Created servix.json (dashboard at $WIZARD_PATH)"
else
  ok "Kept existing servix.json"
fi

# --- bundled Node runtime ----------------------------------------------------
# Copy the whole Node distribution (bin/node, lib/node_modules/npm, ...) so
# `servix` never depends on a system Node again (updates rebuild with it too).
# Resolve symlinks: a private tarball Node keeps its files in the same dir, but
# a system Node may be a symlink into /usr/lib/node_modules.
NODE_BIN="$(command -v node)"
NODE_REAL="$(readlink -f "$NODE_BIN" 2>/dev/null || echo "$NODE_BIN")"
DIST_DIR="$(dirname "$NODE_REAL")"
if [ -d "$DIST_DIR/lib/node_modules/npm" ]; then
  NODE_PREFIX="$DIST_DIR"
elif [ -d "$DIST_DIR/../lib/node_modules/npm" ]; then
  NODE_PREFIX="$(cd "$DIST_DIR/.." && pwd)"
else
  NODE_PREFIX=""
fi
RUNTIME_DIR="$INSTALL_DIR/runtime"
rm -rf "$RUNTIME_DIR"
mkdir -p "$RUNTIME_DIR"
if [ -n "$NODE_PREFIX" ]; then
  cp -R "$NODE_PREFIX/." "$RUNTIME_DIR/"
else
  # Fallback: copy just the binary (npm then comes from the system).
  cp "$NODE_REAL" "$RUNTIME_DIR/node"
fi
BUNDLED_NODE="$RUNTIME_DIR/bin/node"
[ -x "$BUNDLED_NODE" ] || BUNDLED_NODE="$RUNTIME_DIR/node"
[ -x "$BUNDLED_NODE" ] || die "could not bundle the Node runtime"
ok "Bundled Node $( "$BUNDLED_NODE" -v ) into $RUNTIME_DIR"

# --- launcher ----------------------------------------------------------------
if [ "$(id -u)" -eq 0 ] && [ -z "${SERVIX_BIN_DIR:-}" ]; then
  # Root installs go to /usr/local/bin (already on PATH for every shell).
  BIN_DIR=/usr/local/bin
else
  BIN_DIR="${SERVIX_BIN_DIR:-$HOME/.local/bin}"
fi
cat > "$BIN_DIR/servix" <<LAUNCHER
#!/usr/bin/env bash
# Servix launcher - uses the bundled Node runtime (no system Node needed)
export SERVIX_CONFIG="\${SERVIX_CONFIG:-$INSTALL_DIR/servix.json}"
exec "$BUNDLED_NODE" "$INSTALL_DIR/server/dist/cli/index.js" "\$@"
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
ExecStart=$BUNDLED_NODE $INSTALL_DIR/server/dist/index.js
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

# --- admin password ----------------------------------------------------------
# Generate a first password so the dashboard is usable immediately.
ADMIN_PASSWORD=""
if [ "${SERVIX_NO_PASSWORD:-0}" != "1" ]; then
  ADMIN_PASSWORD="$("$BUNDLED_NODE" -e "const c=require('crypto');const a='ABCDEFGHJKLMNPQRSTUVWXYZabcdefghijkmnopqrstuvwxyz23456789!@#%^&*';let o='';for(let i=0;i<16;i++)o+=a[c.randomInt(a.length)];console.log(o)")"
fi


# Hash it into servix.json (bcrypt, same as the dashboard).
# Must run BEFORE the server starts: the server keeps the config in memory and
# would otherwise still report "no password" and show the setup screen.
if [ -n "$ADMIN_PASSWORD" ]; then
  export SERVIX_NEW_PASSWORD="$ADMIN_PASSWORD"
  SERVIX_CONFIG="$INSTALL_DIR/servix.json" "$BUNDLED_NODE" -e "const fs=require('fs');const bcrypt=require('$INSTALL_DIR/node_modules/bcryptjs');const p=process.env.SERVIX_NEW_PASSWORD;const f=process.env.SERVIX_CONFIG;const c=JSON.parse(fs.readFileSync(f,'utf8'));c.admin={...(c.admin||{}),password_hash:bcrypt.hashSync(p,12)};fs.writeFileSync(f,JSON.stringify(c,null,2));console.log('ok');" 2>/dev/null || ADMIN_PASSWORD=""
  unset SERVIX_NEW_PASSWORD
fi

# --- start -------------------------------------------------------------------
# Start in the background and wait for the API to answer (best effort).
PORT="${SERVIX_PORT:-80}"
if "$BIN_DIR/servix" start >/dev/null 2>&1; then
  READY=0
  for _ in $(seq 1 20); do
    sleep 0.5
    if curl -fsS "http://127.0.0.1:$PORT/api/status" >/dev/null 2>&1; then READY=1; break; fi
  done
  if [ "$READY" -eq 1 ]; then
    ok "Servix is running"
    # Then apply the generated password and reload the config in the running
    # server (repass --generate), so the dashboard asks for a login.
    if [ -n "$ADMIN_PASSWORD" ]; then
      if SERVIX_CONFIG="$INSTALL_DIR/servix.json" "$BIN_DIR/servix" repass --generate >/dev/null 2>&1; then
        # repass generated its own password; re-hash ours so the printed one works.
        export SERVIX_NEW_PASSWORD="$ADMIN_PASSWORD"
        SERVIX_CONFIG="$INSTALL_DIR/servix.json" "$BUNDLED_NODE" -e "const fs=require('fs');const bcrypt=require('$INSTALL_DIR/node_modules/bcryptjs');const p=process.env.SERVIX_NEW_PASSWORD;const f=process.env.SERVIX_CONFIG;const c=JSON.parse(fs.readFileSync(f,'utf8'));c.admin={...(c.admin||{}),password_hash:bcrypt.hashSync(p,12)};fs.writeFileSync(f,JSON.stringify(c,null,2));" 2>/dev/null || ADMIN_PASSWORD=""
        unset SERVIX_NEW_PASSWORD
      else
        warn "Could not set the initial password - set it on the dashboard or run: servix repass --generate"
        ADMIN_PASSWORD=""
      fi
    fi
  else
    warn "Server did not answer yet - check: servix logs"
  fi
else
  warn "Could not start automatically - port $PORT is in use or needs root. Run: sudo servix start"
fi

# --- dashboard URL -----------------------------------------------------------
# Show the real address users should open (not localhost:80).
LAN_IP="$(ip -4 route get 1.1.1.1 2>/dev/null | awk '{for(i=1;i<=NF;i++) if($i=="src"){print $(i+1); exit}}')"
[ -n "$LAN_IP" ] || LAN_IP="$(hostname -I 2>/dev/null | awk '{print $1}')"
PUBLIC_IP="$(curl -fsS --max-time 3 https://api.ipify.org 2>/dev/null || true)"
PORT_LABEL="$PORT"; [ "$PORT" = "80" ] && PORT_LABEL=""
LAN_URL="http://${LAN_IP:-localhost}${PORT_LABEL}${WIZARD_PATH}"
PUBLIC_URL="http://${PUBLIC_IP:-<server-ip>}${PORT_LABEL}${WIZARD_PATH}"

# --- done --------------------------------------------------------------------

printf '\n%s%sServix is installed%s\n\n' "$BOLD" "$GREEN" "$RESET"
if [ -n "$ADMIN_PASSWORD" ]; then
  printf '  %sLogin%s   username %sadmin%s  password %s%s%s\n' "$BOLD" "$RESET" "$CYAN" "$RESET" "$BOLD" "$ADMIN_PASSWORD" "$RESET"
  printf '          %s(save it now - it is not shown again)%s\n' "$DIM" "$RESET"
  printf '          %sForgot it?  servix repass --generate%s\n' "$DIM" "$RESET"
else
  printf '  %sLogin%s   set the admin password on first visit\n' "$BOLD" "$RESET"
  printf '          %sSet or reset it later with: servix repass --generate%s\n' "$DIM" "$RESET"
fi
if [ "$LAN_URL" = "$PUBLIC_URL" ]; then
  printf '  Dashboard: %s%s%s\n' "$CYAN" "$LAN_URL" "$RESET"
else
  printf '  Dashboard: %s%s%s\n' "$CYAN" "$LAN_URL" "$RESET"
  printf '             %s%s%s\n' "$CYAN" "$PUBLIC_URL" "$RESET"
fi
printf '  Local:     %shttp://localhost%s%s%s\n' "$DIM" "$PORT_LABEL" "$WIZARD_PATH" "$RESET"
printf '  Config:    %s%s/servix.json%s\n' "$DIM" "$INSTALL_DIR" "$RESET"
printf '  Node:      %s%s%s (bundled)\n' "$DIM" "$BUNDLED_NODE" "$RESET"
printf '  Commands:  %sservix status | logs | stop | restart | update | repass%s\n\n' "$CYAN" "$RESET"
printf '  Tip: ports 80/443 need root (or CAP_NET_BIND_SERVICE).\n'
printf '       Use SERVIX_PORT=8080 SERVIX_HTTPS_PORT=8443 to test without root.\n\n'
