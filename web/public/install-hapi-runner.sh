#!/usr/bin/env bash
set -euo pipefail
umask 077

fail() {
    printf 'HAPI setup failed: %s\n' "$*" >&2
    exit 1
}

[[ "$(uname -s)" == Linux ]] || fail 'One-click device enrollment supports Linux only.'
[[ "$#" -ge 1 && "$#" -le 2 ]] || fail 'Supply the Hub address and optional enrollment code.'
hub=${1%/}
host='([[:alnum:].-]+|\[[0-9A-Fa-f:]+\])'
port='(:[0-9]{1,5})?'
if [[ "$hub" =~ ^https://${host}${port}$ ]]; then
    hub_protocol=https
elif [[ "$hub" =~ ^http://(localhost|127\.0\.0\.1|\[::1\])${port}$ ]]; then
    hub_protocol=http
else
    fail 'Use an HTTPS Hub origin, or an HTTP loopback origin.'
fi

# Treat redirects as errors. The pairing command belongs to the original Hub.
download() {
    local url=$1 output=$2 protocol=$3 status
    if command -v curl >/dev/null 2>&1; then
        status=$(curl -q -fsS --globoff --proto "=$protocol" --connect-timeout 15 \
            --max-time 300 -o "$output" -w '%{http_code}' -- "$url") || return 1
        [[ "$status" == 200 ]]
    elif command -v wget >/dev/null 2>&1; then
        wget --no-config --quiet --max-redirect=0 --timeout=30 --tries=3 -O "$output" -- "$url"
    else
        fail 'Install curl or wget to download the setup files.'
    fi
}

node_available() {
    command -v node >/dev/null 2>&1 && command -v npm >/dev/null 2>&1 &&
        node -e 'if (+process.versions.node.split(".")[0] < 18) process.exit(1)' 2>/dev/null &&
        npm --version >/dev/null 2>&1
}

node_distribution_available() {
    local bin=$1 version=$2
    [[ -x "$bin/node" && -x "$bin/npm" ]] &&
        [[ "$("$bin/node" --version 2>/dev/null)" == "v$version" ]] &&
        PATH="$bin:$PATH" "$bin/npm" --version >/dev/null 2>&1
}

work=$(mktemp -d "${TMPDIR:-/tmp}/hapi-enrollment.XXXXXXXX")
stage=''
cleanup() {
    rm -rf -- "$work"
    if [[ -n "$stage" ]]; then
        rm -rf -- "$stage"
    fi
}
trap cleanup EXIT
trap 'exit 1' HUP INT TERM

installer=$work/install-hapi-runner.cjs
download "$hub/install-hapi-runner.cjs" "$installer" "$hub_protocol" ||
    fail 'Could not download the Hub installer.'

if ! node_available; then
    # Official GNU/Linux release tarballs and pinned SHA256 digests from
    # https://nodejs.org/dist/v24.24.0/SHASUMS256.txt.
    node_version=24.24.0
    case "$(uname -m)" in
        x86_64)
            architecture=x64
            sha256=dde10a3a9dc4b3a942ecd0aef322dd9ed3ad869eebe7988cfba8101efd6ea937
            ;;
        aarch64|arm64)
            architecture=arm64
            sha256=b6f6681e3560e4d61ffbcd6686e25640624276f4b6b28015647bbeee0fb9a5a8
            ;;
        *) fail 'Automatic Node.js installation supports x64 and ARM64 Linux. Install Node.js 18+ and npm for this architecture.' ;;
    esac

    hapi_home=${HAPI_HOME:-$HOME/.hapi}
    if [[ "$hapi_home" == '~'* ]]; then
        hapi_home=$HOME${hapi_home:1}
    fi
    if [[ "$hapi_home" != /* ]]; then
        hapi_home=$PWD/$hapi_home
    fi
    runtimes=$hapi_home/runner-cli/node
    distribution=node-v$node_version-linux-$architecture
    node_dir=$runtimes/$distribution
    if ! node_distribution_available "$node_dir/bin" "$node_version"; then
        [[ ! -e "$node_dir" && ! -L "$node_dir" ]] ||
            fail "The managed Node.js installation at $node_dir is unusable."
        command -v sha256sum >/dev/null 2>&1 && command -v tar >/dev/null 2>&1 ||
            fail 'Install sha256sum and tar to unpack Node.js.'
        mkdir -p -- "$runtimes"
        stage=$(mktemp -d "$runtimes/.install.XXXXXXXX")
        archive=$stage/node.tar.gz
        printf 'Installing Node.js %s and npm for HAPI…\n' "$node_version"
        download "https://nodejs.org/dist/v$node_version/$distribution.tar.gz" "$archive" https ||
            fail 'Could not download the official Node.js archive.'
        checksum=$(sha256sum < "$archive") || fail 'Could not verify the Node.js archive.'
        [[ "${checksum%% *}" == "$sha256" ]] || fail 'The Node.js archive failed SHA-256 verification.'
        tar -xzf "$archive" --no-same-owner -C "$stage" ||
            fail 'Could not unpack the Node.js archive.'
        node_distribution_available "$stage/$distribution/bin" "$node_version" ||
            fail 'The official Node.js build could not run on this system. Install a compatible Node.js 18+ and npm.'
        # Publish the entire verified runtime at once. A parallel setup can
        # safely publish the same release before this process does.
        mv -nT -- "$stage/$distribution" "$node_dir" || [[ -d "$node_dir" ]] ||
            fail 'Could not move the verified Node.js runtime into place.'
        node_distribution_available "$node_dir/bin" "$node_version" ||
            fail 'The managed Node.js runtime could not be activated.'
    fi
    export PATH="$node_dir/bin:$PATH"
fi

shift
node "$installer" "$hub" "$@"
