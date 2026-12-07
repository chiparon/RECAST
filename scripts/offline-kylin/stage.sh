#!/usr/bin/env bash
set -euo pipefail

if [[ $# -ne 2 ]]; then
  echo "Usage: $0 <assets-directory> <new-staging-directory>" >&2
  exit 2
fi
assets=$(cd -- "$1" && pwd -P)
stage="$2"
source_dir=$(cd -- "$(dirname -- "${BASH_SOURCE[0]}")/../.." && pwd -P)
mkdir -- "$stage"
mkdir -p -- "$stage/services/scripts" "$stage/services/services/code-intelligence-service/infra" "$stage/payload"
install -m 755 "$source_dir"/scripts/offline-kylin/{install.sh,install-docker.sh,install-vscode-server.sh,start.sh} "$stage/"
cp -- "$source_dir/docs/kylin-offline.zh-CN.md" "$stage/README.zh-CN.md"
cp -- "$source_dir"/{LICENSE,THIRD_PARTY_NOTICES.md} "$stage/"
cp -- "$source_dir"/scripts/{docker-runtime,embedding-batches,embedding-identity,feature-encoder,inference-endpoint,kylin-runtime-config,seekdb-container,serve-local-embeddings,serve-local-reranker,start-recast-services,write-kylin-runtime-config}.mjs "$stage/services/scripts/"
cp -- "$source_dir/scripts/kylin-ports.sh" "$stage/services/scripts/"
cp -- "$source_dir/services/code-intelligence-service/infra/docker-compose.yml" "$stage/services/services/code-intelligence-service/infra/"

cp -- "$assets/recast-linux-x64.vsix" "$stage/"
cp -- "$assets"/ext/{docker-28.5.2-linux-x86_64.tgz,docker-compose-linux-x86_64,node-v24.16.0-linux-x64.tar.xz,python-3.12.16-linux-x86_64.tar.gz} "$stage/payload/"
cp -R -- "$assets/ext/wheels" "$stage/payload/"
cp -- "$assets"/{linux-node-deps.tar.gz,codex/openai-codex-0.160.0-linux-x64.tgz,seekdb/seekdb.tar,vscode/vscode-cli-linux-x64.tar.gz,vscode/vscode-server-linux-x64.tar.gz} "$stage/payload/"
tr -d '\r' < "$assets/seekdb/image-id.txt" > "$stage/payload/seekdb-image-ids.txt"
# Docker's classic image store returns the configuration digest as the image ID.
tar -xOf "$stage/payload/seekdb.tar" manifest.json |
  node -e 'const [image] = JSON.parse(require("fs").readFileSync(0)); const hash = image.Config.split("/").at(-1).replace(/\.json$/, ""); if (!/^[a-f0-9]{64}$/.test(hash)) throw new Error("Unexpected image configuration"); console.log("sha256:" + hash);' +  >> "$stage/payload/seekdb-image-ids.txt"

for spec in multilingual-e5-small/761b726dd34fb83930e26aab4e9ac3899aa1fa78 bge-reranker-base/280bcc27a84e0b898c251e06fddb25171bd9b101; do
  name=${spec%/*}
  revision=${spec#*/}
  model="$stage/models/Xenova/$name"
  mkdir -p -- "$model/$revision/onnx"
  for file in config.json tokenizer.json tokenizer_config.json onnx/model_quantized.onnx; do
    cp -- "$assets/models/Xenova/$spec/$file" "$model/$revision/$file"
    if [[ $file != onnx/* ]]; then ln -s -- "$revision/$file" "$model/$file"; fi
  done
  ln -s -- "$revision/onnx" "$model/onnx"
done

cp -- "$assets/ext/git-linux-x86_64.tar.gz" "$stage/payload/"
if [[ -f "$assets/ext/git-source-notice.txt" ]]; then
  cp -- "$assets/ext/git-source-notice.txt" "$stage/"
fi
