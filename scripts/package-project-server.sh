#!/usr/bin/env bash
set -euo pipefail
root=$(cd "$(dirname "$0")/.." && pwd)
cd "$root"
npm run workspace:check
npm run build:extension --workspace forexplore-vscode
build=apps/vscode-extension/dist/extension
mkdir -p output
stage=$(mktemp -d)
trap 'rm -rf -- "$stage"' EXIT
mkdir -p "$stage/recast-server/dist/extension"
cp "$build"/{project-server,project-worker,adaptation-server,workspace-compile,structural-parse-worker,structural-assembly-worker}.cjs "$stage/recast-server/dist/extension/"
cp -R "$build/node_modules" "$build/skills" "$stage/recast-server/dist/extension/"
cp LICENSE THIRD_PARTY_NOTICES.md docs/project-server.zh-CN.md "$stage/recast-server/"
cat > "$stage/recast-server/recast" <<'SH'
#!/usr/bin/env sh
set -eu
root=$(CDPATH= cd -- "$(dirname -- "$0")" && pwd)
exec node "$root/dist/extension/project-server.cjs" "$@"
SH
chmod 755 "$stage/recast-server/recast"
tar -C "$stage" -czf "$root/output/recast-server-linux-$(uname -m).tar.gz" recast-server
echo "$root/output/recast-server-linux-$(uname -m).tar.gz"
