#!/usr/bin/env bash
set -euo pipefail

usage() {
  printf 'Usage: sudo bash %s [--grant-docker-access USER]\n' "$0"
  printf 'The optional flag grants USER root-equivalent access through the Docker socket.\n'
}

fail() {
  printf 'RECAST offline Docker: %s\n' "$*" >&2
  exit 1
}

path_exists() {
  [[ -e "$1" || -L "$1" ]]
}

operator=''
case $# in
  0) ;;
  1)
    [[ "$1" == --help || "$1" == -h ]] || { usage >&2; exit 2; }
    usage
    exit 0
    ;;
  2)
    [[ "$1" == --grant-docker-access ]] || { usage >&2; exit 2; }
    operator=$2
    [[ "$operator" =~ ^[a-zA-Z_][a-zA-Z0-9_.-]*\$?$ ]] || fail "Invalid login name: $operator"
    ;;
  *) usage >&2; exit 2 ;;
esac

[[ "$EUID" == 0 ]] || fail 'Run this installer with sudo or as root.'
[[ "$(uname -s)" == Linux && "$(uname -m)" == x86_64 ]] || fail 'This installer requires Linux x86_64.'
export PATH="$PATH:/usr/local/bin:/usr/local/sbin"
if [[ -n "$operator" ]]; then
  getent passwd "$operator" >/dev/null || fail "Login does not exist: $operator"
fi

script_dir=$(cd -- "$(dirname -- "${BASH_SOURCE[0]}")" && pwd -P)
payload="$script_dir/payload"
if [[ ! -d "$payload" ]]; then
  payload="$script_dir/../../payload"
fi

engine_dir=/usr/local/lib/recast-offline-docker
docker_link=/usr/local/bin/docker
service_name=recast-offline-docker.service
unit_path="/etc/systemd/system/$service_name"
socket=/var/run/docker.sock
compose_plugin=/usr/local/lib/docker/cli-plugins/docker-compose

start_engine() {
  systemctl daemon-reload
  systemctl enable "$service_name"
  systemctl start "$service_name" || fail "Docker could not start. Inspect: journalctl -u $service_name -n 100 --no-pager"
}

install_engine() {
  local archive="$payload/docker-28.5.2-linux-x86_64.tgz"
  [[ -f "$archive" ]] || fail "Docker engine payload missing: $archive"
  command -v systemctl >/dev/null && [[ -d /run/systemd/system ]] || fail 'No running systemd. Ask the administrator to provide a running Docker Engine.'
  local docker_unit
  for docker_unit in docker.service docker.socket; do
    [[ "$(systemctl show --property=LoadState "$docker_unit")" == LoadState=not-found ]] || fail "Found $docker_unit. Ask the administrator to use the existing Docker installation."
  done
  if command -v dockerd >/dev/null || path_exists "$socket" || path_exists /run/docker.sock; then
    fail 'Found an existing Docker daemon or socket. Ask the administrator to supply the matching Docker CLI.'
  fi
  local target
  for target in "$engine_dir" "$docker_link" "$unit_path" /var/lib/recast-offline-docker; do
    ! path_exists "$target" || fail "Refusing to overwrite existing path: $target"
  done

  install -d -m 0755 /usr/local/lib /usr/local/bin
  local stage tool
  stage=$(mktemp -d /usr/local/lib/recast-offline-docker.XXXXXX)
  for tool in docker dockerd containerd containerd-shim-runc-v2 runc docker-init docker-proxy ctr; do
    if ! tar -xOzf "$archive" "docker/$tool" > "$stage/$tool" || [[ ! -s "$stage/$tool" ]]; then
      fail "Failed to extract $tool. Check archive integrity. Staging directory: $stage"
    fi
    chmod 0755 "$stage/$tool"
  done
  printf '{}\n' > "$stage/daemon.json"
  chmod 0755 "$stage"
  if ! getent group docker >/dev/null; then
    groupadd --system docker
  fi
  mv -T -n -- "$stage" "$engine_dir"
  [[ ! -d "$stage" ]] || fail "Refusing to overwrite existing directory: $engine_dir"
  (
    set -o noclobber
    cat > "$unit_path" <<EOF
[Unit]
Description=RECAST offline Docker Engine
Wants=network-online.target
After=network-online.target

[Service]
Type=notify
Environment=PATH=$engine_dir:/usr/local/sbin:/usr/local/bin:/usr/sbin:/usr/bin:/sbin:/bin
ExecStart=$engine_dir/dockerd --config-file=$engine_dir/daemon.json --host=unix://$socket --group=docker --data-root=/var/lib/recast-offline-docker --exec-root=/run/recast-offline-docker --pidfile=/run/recast-offline-docker/docker.pid
RuntimeDirectory=recast-offline-docker
Delegate=yes
KillMode=process
Restart=on-failure

[Install]
WantedBy=multi-user.target
EOF
  )
  ln -s -- "$engine_dir/docker" "$docker_link"
  start_engine
}

if ! command -v docker >/dev/null; then
  install_engine
elif [[ "$(readlink "$docker_link" 2>/dev/null || true)" == "$engine_dir/docker" && -f "$unit_path" ]]; then
  start_engine
else
  printf 'Using existing Docker CLI at %s. Its daemon and data were preserved.\n' "$(command -v docker)"
fi

if ! docker compose version >/dev/null 2>&1 && ! docker-compose version >/dev/null 2>&1; then
  compose_payload="$payload/docker-compose-linux-x86_64"
  [[ -f "$compose_payload" ]] || fail "Docker Compose payload missing: $compose_payload"
  ! path_exists "$compose_plugin" || fail "Refusing to overwrite existing Compose plugin: $compose_plugin"
  install -D -m 0755 -- "$compose_payload" "$compose_plugin"
  docker compose version
fi

if [[ -n "$operator" ]]; then
  [[ -S "$socket" && "$(stat -c %G "$socket")" == docker ]] || fail 'The local Docker socket does not use the docker group. Ask the administrator to configure access for the Remote-SSH user.'
  usermod -aG docker -- "$operator"
  printf 'Granted Docker access to %s. Start a new Remote-SSH login session so the group change takes effect.\n' "$operator"
fi
printf 'From the Remote-SSH account, confirm access with: docker info\n'
