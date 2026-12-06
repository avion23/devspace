#!/usr/bin/env bash
# Install a release tag on this host and restart the service. Also the revert
# path: run it with the previous tag.
# Usage: scripts/deploy.sh v1.1.0-rN
set -euo pipefail

tag=${1:?usage: scripts/deploy.sh <tag>}
[[ "$tag" =~ ^v[0-9]+\.[0-9]+\.[0-9]+-r[0-9]+$ ]] || {
    echo "invalid release tag '$tag' (expected vX.Y.Z-rN)" >&2
    exit 1
}

repo_url=https://github.com/avion23/devspace
unit=${DEVSPACE_SYSTEMD_UNIT:-devspace.service}
os=$(uname -s)

git ls-remote --exit-code --tags "$repo_url" "refs/tags/$tag" >/dev/null || {
    echo "tag $tag not on $repo_url" >&2
    exit 1
}

# Build from the tag and install the packed tarball. `npm i -g git+...#tag`
# does not work: npm runs the tag's `prepare` build in global mode, so the
# build's devDependencies are never installed.
work=$(mktemp -d)
trap 'rm -rf "$work"' EXIT
git clone -q --depth 1 --branch "$tag" "$repo_url.git" "$work/src"
(cd "$work/src" && npm ci --ignore-scripts --no-audit --no-fund)
tarball=$(cd "$work/src" && npm pack --silent --pack-destination "$work" | tail -1)

if [[ -n "${DEVSPACE_NPM_PREFIX:-}" ]]; then
    npm i -g --ignore-scripts --no-audit --no-fund --prefix "$DEVSPACE_NPM_PREFIX" "$work/$tarball"
    pkg="$DEVSPACE_NPM_PREFIX/lib/node_modules/@waishnav/devspace"
elif [[ "$os" == Darwin && -d "$HOME/.local/share/devspace/install/npm/lib/node_modules/@waishnav/devspace" ]]; then
    prefix="$HOME/.local/share/devspace/install/npm"
    npm i -g --ignore-scripts --no-audit --no-fund --prefix "$prefix" "$work/$tarball"
    pkg="$prefix/lib/node_modules/@waishnav/devspace"
else
    npm i -g --ignore-scripts --no-audit --no-fund "$work/$tarball"
    pkg="$(npm root -g)/@waishnav/devspace"
fi

installed=$(sed -n 's/^export const FORK_REVISION = "\(.*\)";$/\1/p' "$pkg/dist/fork-revision.js")
[[ "$tag" == *"-$installed" ]] || {
    echo "installed revision $installed does not match $tag" >&2
    exit 1
}

parse_startup() {
    node -e '
const fs = require("node:fs");
const lines = fs.readFileSync(0, "utf8").split(/\r?\n/);
let port = "";
let pub = "";
for (const line of lines) {
  const trimmed = line.trim();
  if (!trimmed) continue;
  if (trimmed.startsWith("{")) {
    try {
      const obj = JSON.parse(trimmed);
      if (obj.event === "server_started" && obj.port) {
        port = String(obj.port);
        if (obj.publicBaseUrl) pub = String(obj.publicBaseUrl);
      }
      continue;
    } catch {}
  }
  const mListen = trimmed.match(/^devspace(?: [^ ]+)? listening on http:\/\/.+:(\d+)\/mcp$/);
  if (mListen) port = mListen[1];
  const mPub = trimmed.match(/^public base url: (.+)$/);
  if (mPub) pub = mPub[1].trim();
}
if (port) process.stdout.write(`${port}\t${pub}\n`);
'
}

port=""
public=""
pid=""

if [[ "$os" == Darwin ]]; then
    label=${DEVSPACE_LAUNCHD_LABEL:-com.avion.devspace}
    plist=${DEVSPACE_LAUNCHD_PLIST:-$HOME/Library/LaunchAgents/${label}.plist}
    log_file=${DEVSPACE_LOG_FILE:-$HOME/.local/state/devspace/devspace-serve.log}
    domain="gui/$(id -u)"

    [[ -f "$plist" ]] || {
        echo "missing launchd plist at $plist" >&2
        exit 1
    }

    mkdir -p "$(dirname "$log_file")"
    offset=0
    if [[ -f "$log_file" ]]; then
        offset=$(wc -c < "$log_file" | tr -d ' ')
    fi

    if launchctl print "$domain/$label" >/dev/null 2>&1; then
        launchctl kickstart -k "$domain/$label"
    else
        legacy_pids=$(pgrep -x devspace-serve || true)
        if [[ -n "$legacy_pids" ]]; then
            echo "stopping legacy devspace-serve process(es): $legacy_pids"
            kill -TERM $legacy_pids || true
            for _ in $(seq 1 50); do
                pgrep -x devspace-serve >/dev/null 2>&1 || break
                sleep 0.2
            done
        fi
        launchctl bootstrap "$domain" "$plist"
        launchctl kickstart -k "$domain/$label"
    fi

    for _ in $(seq 1 50); do
        if [[ -f "$log_file" ]]; then
            parsed=$(tail -c +"$((offset + 1))" "$log_file" 2>/dev/null | parse_startup || true)
            if [[ -n "$parsed" ]]; then
                IFS=$'\t' read -r port public <<< "$parsed"
                [[ -n "$port" ]] && break
            fi
        fi
        sleep 0.2
    done

    [[ -n "${port:-}" ]] || {
        echo "$label did not log startup readiness to $log_file" >&2
        tail -20 "$log_file" >&2 || true
        exit 1
    }
    pid=$(launchctl print "$domain/$label" 2>/dev/null | awk '/^[[:space:]]*pid = /{print $3; exit}' || true)
else
    since=$(date '+%F %T')
    sudo systemctl restart "$unit"
    for _ in $(seq 1 50); do
        parsed=$(journalctl -u "$unit" --since "$since" -o cat | parse_startup || true)
        if [[ -n "$parsed" ]]; then
            IFS=$'\t' read -r port public <<< "$parsed"
            [[ -n "$port" ]] && break
        fi
        sleep 0.2
    done

    [[ -n "${port:-}" ]] || {
        echo "$unit did not log listening" >&2
        journalctl -u "$unit" --since "$since" -o cat | tail -20 >&2
        exit 1
    }
    pid=$(systemctl show -p MainPID --value "$unit")
fi

check() {
    local want=$1 url=$2 got
    got=$(curl -s -o /dev/null -w '%{http_code}' "$url")
    [[ "$got" == "$want" ]] || {
        echo "FAIL $url returned $got, expected $want" >&2
        exit 1
    }
    echo "PASS $url $got"
}

check 200 "http://127.0.0.1:$port/healthz"
if [[ -n "$public" ]]; then
    check 200 "$public/healthz"
    # Unauthenticated: 401 with a resource-metadata challenge (authenticated GET is 405).
    check 401 "$public/mcp"
fi

proc_comm=""
if [[ -n "$pid" && "$pid" != "0" ]]; then
    proc_comm=$(ps -o comm= -p "$pid" 2>/dev/null | tr -d '[:space:]' || true)
fi
echo "deployed $tag (${proc_comm:-unknown} pid=${pid:-unknown})"
