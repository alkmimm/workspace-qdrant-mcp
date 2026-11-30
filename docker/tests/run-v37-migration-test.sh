#!/usr/bin/env bash
# Usage: bash docker/tests/run-v37-migration-test.sh MEMEXD_IMAGE [QDRANT_IMAGE]
# Requires local images. Each run leaves its stopped containers and volumes for inspection.
set -euo pipefail

memexd_image=${1:?Specify a locally built memexd image}
qdrant_image=${2:-qdrant/qdrant:v1.20.2}
test_dir=$(mktemp -d /tmp/wqm-v37-regression.XXXXXXXX)
test_name=wqm-v37-${test_dir##*.}
daemon=${test_name}-daemon
qdrant=${test_name}-qdrant
label=com.centurylinklabs.watchtower.enable=false

stop_test() {
    docker stop "${daemon}" "${qdrant}" >/dev/null 2>&1 || true
    printf 'Test resources retained under %s\n' "${test_name}"
}
trap stop_test EXIT

cat >"${test_dir}/config.yaml" <<'YAML'
qdrant:
  url: http://test-qdrant:6334
  api_key: ""
embedding:
  provider: openai_compatible
  # No file ingestion is needed for this test. The network contains only Qdrant.
  base_url: http://test-qdrant:6333
  output_dim: 768
performance:
  enable_preemption: true
YAML

docker network create --internal "${test_name}" >/dev/null
docker run -d --pull never --name "${qdrant}" --label "${label}" \
    --network "${test_name}" --network-alias test-qdrant \
    --mount "type=volume,src=${test_name}-vectors,dst=/qdrant/storage" "${qdrant_image}" >/dev/null
for attempt in {1..30}; do
    if docker exec "${qdrant}" bash -c ': >/dev/tcp/127.0.0.1/6334' 2>/dev/null; then
        break
    fi
    if [[ "${attempt}" == 30 ]]; then
        echo "Qdrant gRPC did not become ready" >&2
        exit 1
    fi
    sleep 1
done

docker run -d --pull never --name "${daemon}" --label "${label}" --init \
    --network "${test_name}" --entrypoint /usr/local/bin/memexd \
    --env OPENAI_API_KEY=local-regression-fixture \
    --env WQM_DATABASE_PATH=/var/lib/memexd/memexd.db \
    --env QDRANT_URL=http://test-qdrant:6334 \
    --mount "type=volume,src=${test_name}-sqlite,dst=/var/lib/memexd" \
    --mount "type=bind,src=${test_dir}/config.yaml,dst=/etc/wqm/config.yaml,readonly" \
    "${memexd_image}" --foreground --grpc-port 50051 --metrics-port 9091 \
    --config /etc/wqm/config.yaml >/dev/null

if ! docker exec -i "${daemon}" python3 - <<'PY'
import json
import sqlite3
import time
from contextlib import closing
from urllib.request import urlopen

db_uri = "file:/var/lib/memexd/memexd.db?mode=ro"
deadline = time.monotonic() + 90
while time.monotonic() < deadline:
    try:
        with closing(sqlite3.connect(db_uri, uri=True)) as db:
            migrated = db.execute("SELECT MAX(version) FROM schema_version").fetchone()[0]
            in_progress = db.execute(
                "SELECT EXISTS (SELECT 1 FROM relative_path_migration_in_progress)"
            ).fetchone()[0]
            if migrated >= 37 and not in_progress:
                break
    except sqlite3.OperationalError:
        pass
    time.sleep(1)
else:
    raise SystemExit("Fresh database did not finish the v37 migration")

for name, expected in {"projects": 768, "libraries": 768, "images": 512}.items():
    with urlopen(f"http://test-qdrant:6333/collections/{name}", timeout=5) as response:
        collection = json.load(response)["result"]
    actual = collection["config"]["params"]["vectors"]["dense"]["size"]
    if actual != expected:
        raise SystemExit(f"{name} dense dimensions after v37: expected {expected}, got {actual}")
    if collection["points_count"] != 0:
        raise SystemExit(f"{name} was not empty during the fresh database regression")

print("Fresh v37 migration kept projects and libraries at 768 dimensions and images at 512")
PY
then
    docker logs --tail 30 "${daemon}" >&2
    exit 1
fi
