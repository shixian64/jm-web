#!/usr/bin/env bash
# Production only: the caller owns candidate validation, backups and switching current.
set -euo pipefail

usage() {
  echo 'usage: release-stage.sh {config ID /absolute/override.yml | up ID | finish ID [--apply]}' >&2
  exit 64
}
[[ $# -ge 2 ]] || usage
stage=$1 id=$2
shift 2
[[ $id =~ ^[0-9]{8}T[0-9]{6}Z-[0-9a-f]{12}$ ]] || usage
case "$stage" in
  config) [[ $# == 1 && $1 == /* ]] || usage ;;
  up) [[ $# == 0 ]] || usage ;;
  finish) [[ $# == 0 || ( $# == 1 && $1 == --apply ) ]] || usage ;;
  *) usage ;;
esac

# 10: configuration/activation not confirmed; 20: active release, follow-up failed.
fail() { printf '%s\n' "$2" >&2; exit "$1"; }
root=$(realpath -e -- "${JMW_RELEASE_ROOT:-/home/shixian/project/jm-web}") || fail 10 'ROOT_NOT_FOUND'
rel="$root/releases/$id"
[[ -d $rel && $(realpath -e -- "$rel") == "$rel" ]] || fail 10 'INVALID_RELEASE'
override="$root/shared/docker-compose.prod.yml"
if [[ $stage == config ]]; then
  override=$1
else
  [[ $(realpath -e -- "$root/current") == "$rel" ]] || fail 10 'EXPECTED_RELEASE_IS_NOT_CURRENT'
fi
compose=(docker compose -p jm-web --project-directory "$rel" --env-file "$root/shared/.env"
         -f "$rel/docker-compose.yml" -f "$override")

# Resolve the intended full SHA in the source repo, not the caller's cwd.
scripts=$(cd -- "$(dirname -- "${BASH_SOURCE[0]}")" && pwd -P) || fail 10 'SCRIPT_PATH_UNKNOWN'
revision=$(git -C "$scripts" rev-parse --verify "${id##*-}^{commit}") || fail 10 'RELEASE_COMMIT_UNKNOWN'
[[ $revision =~ ^[0-9a-f]{40}$ && $revision == "${id##*-}"* ]] || fail 10 'RELEASE_COMMIT_UNKNOWN'

if [[ $stage != finish ]]; then
  # The merged model contains credentials. Check it in a pipe, never log or save it.
  # Validate again at up: the installed override need not equal the staged file.
  "${compose[@]}" config --format json | python3 -c '
import json, sys
try:
    model = json.load(sys.stdin)
    services = model["services"]
    expected = {"jm-web":"jm-web", "translation-service":"jm-translation"}
    ok = model.get("name") == "jm-web" and services.keys() == expected.keys()
    for key, container in expected.items():
        svc = services[key]
        labels = svc["labels"]
        ok = (ok and svc["container_name"] == container and
              labels.get("com.jmw.release.id") == sys.argv[1] and
              labels.get("com.jmw.release.revision") == sys.argv[2])
except (ValueError, TypeError, AttributeError, KeyError):
    ok = False
sys.exit(0 if ok else 1)
' "$id" "$revision" || fail 10 'COMPOSE_CONFIG_FAILED'
  if [[ $stage == config ]]; then echo CONFIG_OK; exit 0; fi
  "${compose[@]}" up -d --no-build --pull never --wait --wait-timeout 180 || fail 10 'SWITCH_NOT_CONFIRMED'
fi

# Do not trust "current" alone: a failed Compose invocation may have left the old containers up.
for name in jm-web jm-translation; do
  service=jm-web; [[ $name != jm-translation ]] || service=translation-service
  fmt='{{index .Config.Labels "com.docker.compose.project"}} {{index .Config.Labels "com.docker.compose.service"}} {{index .Config.Labels "com.jmw.release.id"}} {{index .Config.Labels "com.jmw.release.revision"}} {{.State.Status}} {{if .State.Health}}{{.State.Health.Status}}{{end}}'
  state=$(docker inspect --format "$fmt" "$name") || fail 10 "SWITCH_NOT_CONFIRMED: $name"
  [[ $state == "jm-web $service $id $revision running healthy" ]] || fail 10 "SWITCH_NOT_CONFIRMED: $name"
done
echo "RELEASE_ACTIVE=$id"
[[ $stage == finish ]] || exit 0

# All commands below are post-activation: none may trigger an automatic rollback.
postfail() { fail 20 "POSTCHECK_FAILED: $1; release was active; do not roll back automatically"; }
repo=$(git -C "$scripts" rev-parse --show-toplevel) || postfail source-repo
git -C "$repo" status --short --branch || postfail git-status
git -C "$repo" show -s --format='release_commit=%H' "${id##*-}^{commit}" || postfail release-commit
"${compose[@]}" ps --all || postfail compose-ps
bash "$scripts/prune-release-leftovers.sh" --root "$root" "$@" || postfail prune
echo "POSTCHECK_OK=$id"
