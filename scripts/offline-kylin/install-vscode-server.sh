#!/usr/bin/env bash
set -euo pipefail

base=$(cd -- "$(dirname -- "${BASH_SOURCE[0]}")" && pwd -P)
payload="$base/payload"
commit=fd90a6deb021003d28f232fd2199a70348aa3d28
server_root="${VSCODE_AGENT_FOLDER:-$HOME/.vscode-server}"
cli="$server_root/code-$commit"
server_parent="$server_root/cli/servers/Stable-$commit"
server="$server_parent/server"
legacy="$server_root/bin/$commit"
mkdir -p -- "$server_parent" "$server_root/bin"
scratch=$(mktemp -d "$server_root/.recast-vscode.XXXXXX")
trap 'rm -rf -- "$scratch"' EXIT

if [[ ! -e "$cli" ]]; then
  tar -xzf "$payload/vscode-cli-linux-x64.tar.gz" -C "$scratch" code
  mv -T -- "$scratch/code" "$cli"
fi
if [[ ! -x "$server/bin/code-server" ]]; then
  [[ ! -e "$server" ]] || { echo "Incomplete VS Code Server at $server" >&2; exit 1; }
  mkdir -p -- "$scratch/server"
  tar -xzf "$payload/vscode-server-linux-x64.tar.gz" -C "$scratch/server" --strip-components=1
  mv -T -- "$scratch/server" "$server"
fi
if [[ ! -e "$legacy" && ! -L "$legacy" ]]; then
  ln -s "../cli/servers/Stable-$commit/server" "$legacy"
fi
"$cli" --version
"$server/bin/code-server" --version
printf 'VS Code Server is ready for client commit %s\n' "$commit"
