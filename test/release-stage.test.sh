#!/usr/bin/env bash
# No network, daemon, production paths, or deployment; PATH doubles record arguments.
set -euo pipefail
source_dir=$(cd "$(dirname "$0")/../scripts" && pwd -P)
tmp=$(mktemp -d); trap 'rm -rf -- "$tmp"' EXIT
export JMW_RELEASE_ROOT="$tmp/root with spaces" TRACE="$tmp/trace" PATH="$tmp/bin:$PATH"
export REVISION=5d54fcc8fac1cf871006423d22415825ffd898ca
export ID=20261208T164843Z-5d54fcc8fac1
mkdir -p "$JMW_RELEASE_ROOT/releases/$ID" "$tmp/bin" "$tmp/source/scripts"
ln -s "releases/$ID" "$JMW_RELEASE_ROOT/current"
cp "$source_dir/release-stage.sh" "$tmp/source/scripts/"
script="$tmp/source/scripts/release-stage.sh"
export MOCK_REPO="$tmp/source"
cat > "$tmp/bin/docker" <<'MOCK'
#!/usr/bin/env bash
printf '%s\n' "docker:$*" >> "$TRACE"
if [[ $1 == inspect ]]; then
  [[ $2 == --format && $3 == *com.jmw.release.revision* && $3 == *com.docker.compose.service* ]] || exit 87
  service=jm-web; rev=$REVISION
  if [[ $4 == jm-translation ]]; then service=${MOCK_TRANSLATION_SERVICE:-translation-service}; rev=${MOCK_TRANSLATION_REV:-$rev}; fi
  echo "jm-web $service ${MOCK_ID:-$ID} $rev running healthy"
else
  [[ $1 == compose && $2 == -p && $3 == jm-web && $4 == --project-directory && $5 == "$JMW_RELEASE_ROOT/releases/$ID" && $6 == --env-file && $7 == "$JMW_RELEASE_ROOT/shared/.env" && $8 == -f && $9 == "$JMW_RELEASE_ROOT/releases/$ID/docker-compose.yml" && ${10} == -f ]] || exit 87
  [[ ${11} == "${EXPECT_OVERRIDE:-$JMW_RELEASE_ROOT/shared/docker-compose.prod.yml}" ]] || exit 88
  shift 11
  case "$*" in
    'config --format json')
      python3 - <<'PYMODEL'
import os,json
env=os.environ
r=env["REVISION"]; i=env["ID"]
services={k: {"container_name":v,"labels":{"com.jmw.release.id":i,"com.jmw.release.revision":r}}
          for k,v in (("jm-web","jm-web"),("translation-service","jm-translation"))}
services["translation-service"]["labels"]["com.jmw.release.revision"]=env.get("CONFIG_REV",r)
if env.get("EXTRA_SERVICE"):services["unexpected"]={}
if env.get("BAD_JSON"):print("invalid-json-with-test-secret")
else:print(json.dumps({"name":"jm-web","services":services,"x-example":"test-secret-do-not-log"}))
PYMODEL
      ;;
    'up -d --no-build --pull never --wait --wait-timeout 180'|'ps --all') ;;
    *) exit 89 ;;
  esac
  [[ $1 != "${BAD:-}" ]]
fi
MOCK
cat > "$tmp/bin/git" <<'MOCK'
#!/usr/bin/env bash
case "$*" in
  "-C $MOCK_REPO/scripts rev-parse --verify ${ID##*-}^{commit}") [[ ${BAD:-} != revision ]] && echo "$REVISION";;
  "-C $MOCK_REPO/scripts rev-parse --show-toplevel") echo "$MOCK_REPO";;
  "-C $MOCK_REPO status --short --branch"|"-C $MOCK_REPO show -s --format=release_commit=%H ${ID##*-}^{commit}") [[ ${BAD:-} != git ]];;
  *) exit 87;;
esac
MOCK
cat > "$tmp/source/scripts/prune-release-leftovers.sh" <<'MOCK'
[[ $1 == --root && $2 == "$JMW_RELEASE_ROOT" && ${3:-} == "${EXPECT_APPLY:-}" ]] || exit 89
echo prune >> "$TRACE"
[[ ${BAD:-} != prune ]]
MOCK
chmod +x "$tmp/bin/"*
cd "$tmp"
run() {
  local expected=$1 marker=$2 rc=0
  shift 2; : > "$TRACE"
  bash "$script" "$@" >"$tmp/out" 2>&1 || rc=$?
  ! grep -q 'test-secret' "$tmp/out" || { echo 'config data leaked'; exit 1; }
  if [[ $rc != "$expected" ]] || ! grep -Fq -- "$marker" "$tmp/out"; then cat "$tmp/out"; exit 1; fi
}
EXPECT_OVERRIDE="$tmp/staged override" run 0 CONFIG_OK config "$ID" "$tmp/staged override"
! grep -q ' up ' "$TRACE" || exit 1
# Keep the same 12-char abbreviation to ensure the entire revision is verified.
wrong="${REVISION%?}0"
CONFIG_REV="$wrong" run 10 COMPOSE_CONFIG_FAILED config "$ID" "$tmp/staged override"
for failure in CONFIG_REV="$wrong" EXTRA_SERVICE=1 BAD_JSON=1 BAD=config; do
  (export "$failure"; run 10 COMPOSE_CONFIG_FAILED up "$ID"; ! grep -q ' up -d ' "$TRACE")
done
BAD=revision run 10 RELEASE_COMMIT_UNKNOWN up "$ID"
! grep -q ' up -d ' "$TRACE" || exit 1
run 0 RELEASE_ACTIVE up "$ID"
MOCK_TRANSLATION_REV="$wrong" run 10 SWITCH_NOT_CONFIRMED up "$ID"
MOCK_TRANSLATION_SERVICE=jm-web run 10 SWITCH_NOT_CONFIRMED finish "$ID" --apply
! grep -q '^prune' "$TRACE" || exit 1
BAD=up run 10 SWITCH_NOT_CONFIRMED up "$ID"
MOCK_ID=stale run 10 SWITCH_NOT_CONFIRMED finish "$ID"
! grep -q '^prune' "$TRACE" || exit 1
run 0 POSTCHECK_OK finish "$ID"
EXPECT_APPLY=--apply run 0 POSTCHECK_OK finish "$ID" --apply
for bad in ps git prune; do BAD=$bad run 20 POSTCHECK_FAILED finish "$ID"; done
echo 'release-stage regression: PASS'
