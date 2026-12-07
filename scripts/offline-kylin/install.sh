#!/usr/bin/env bash
set -euo pipefail

base=$(cd -- "$(dirname -- "${BASH_SOURCE[0]}")" && pwd -P)
payload="$base/payload"
runtime="$base/runtime"
scratch=
trap 'if [[ -n "$scratch" ]]; then rm -rf -- "$scratch"; fi' EXIT

fail() { printf '%s\n' "$*" >&2; exit 1; }

[[ $# -eq 0 || ( $# -eq 1 && "$1" == --runtime-only ) ]] ||
  fail "Usage: $0 [--runtime-only]"
[[ $(uname -s) == Linux && $(uname -m) == x86_64 ]] ||
  fail 'This bundle requires Linux x86_64.'
[[ $EUID -ne 0 ]] || fail 'Run this installer as the Remote-SSH account.'
read -r _ glibc < <(getconf GNU_LIBC_VERSION) || fail 'GNU libc is required.'
[[ $(printf '%s\n' 2.28 "$glibc" | sort -V | head -n 1) == 2.28 ]] ||
  fail "GNU libc 2.28 or newer is required (found $glibc)."

if [[ ! -x "$runtime/bin/codex" ]]; then
  [[ ! -e "$runtime" ]] || fail "Unexpected runtime directory: $runtime"
  scratch=$(mktemp -d "$base/.runtime.XXXXXX")
  mkdir -p "$scratch"/{bin,codex,node}
  tar -xJf "$payload/node-v24.16.0-linux-x64.tar.xz" -C "$scratch/node" --strip-components=1
  tar -xzf "$payload/openai-codex-0.160.0-linux-x64.tgz" -C "$scratch/codex" --strip-components=1
  tar -xzf "$payload/python-3.12.16-linux-x86_64.tar.gz" -C "$scratch"
  tar -xzf "$payload/linux-node-deps.tar.gz" -C "$scratch"
  ln -s ../node/bin/node "$scratch/bin/node"
  ln -s ../node/bin/npm "$scratch/bin/npm"
  ln -s ../codex/vendor/x86_64-unknown-linux-musl/bin/codex "$scratch/bin/codex"
  ln -s ../python/bin/python3 "$scratch/bin/python3"
  ln -s python3 "$scratch/bin/python"

  if ! git --version >/dev/null 2>&1; then
    tar -xzf "$payload/git-linux-x86_64.tar.gz" -C "$scratch"
    ln -s ../git/bin/git "$scratch/bin/git"
  fi

  "$scratch/bin/node" --version
  "$scratch/bin/codex" --version
  "$scratch/bin/python3" -m pip --disable-pip-version-check install --no-index \
    --no-cache-dir --find-links "$payload/wheels" pytest==8.4.2 pytest-cov==7.0.0
  "$scratch/bin/python3" -m pytest --version
  cat > "$scratch/bin/pytest" <<'EOF'
#!/usr/bin/env bash
exec "$(dirname -- "$0")/python3" -m pytest "$@"
EOF
  chmod +x "$scratch/bin/pytest"
  mv -T -- "$scratch" "$runtime"
  scratch=
fi

if [[ ! -e "$base/services/node_modules" && ! -L "$base/services/node_modules" ]]; then
  ln -s ../runtime/node/node_modules "$base/services/node_modules"
fi

if [[ ${1:-} != --runtime-only ]]; then
  "$base/install-vscode-server.sh"
fi
printf 'RECAST runtime ready at %s\n' "$runtime"
