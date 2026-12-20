#!/usr/bin/env bash
# Use a separate empty cluster with the same role and DB, deliberately without the Compose marker.
set -euo pipefail
image=$(docker compose -f docker-compose.yml config --images postgres)
container=$(docker run --rm -d --tmpfs /var/lib/postgresql/data -p 127.0.0.1::5432 \
  -e POSTGRES_DB=accesskit_mvp -e POSTGRES_USER=accesskit -e POSTGRES_PASSWORD "$image")
trap 'docker stop "$container" >/dev/null' EXIT
psql_command=(docker exec -i "$container" psql -U accesskit -d accesskit_mvp -v ON_ERROR_STOP=1)
for attempt in {1..30}; do
  if docker exec "$container" pg_isready -q -h 127.0.0.1 -U accesskit -d accesskit_mvp; then break; fi
  sleep 1
done
for sql in db/001_init.sql db/002_seed.sql; do
  if output=$("${psql_command[@]}" < "$sql" 2>&1); then
    echo "Unexpected success on an unmarked cluster: $sql" >&2
    exit 1
  fi
  grep -Fq 'AccessKit requires its disposable Compose database' <<< "$output" || { echo "$output" >&2; exit 1; }
done
address=$(docker port "$container" 5432/tcp)
DATABASE_URL="postgresql://accesskit:$POSTGRES_PASSWORD@$address/accesskit_mvp" \
  node --import tsx --input-type=module <<'JS'
import assert from 'node:assert/strict';
import { openDisposablePool } from './scripts/disposable-db.ts';
await assert.rejects(openDisposablePool(process.env.DATABASE_URL, 1), /requires its disposable Compose database/);
JS
[[ $("${psql_command[@]}" -Atc "SELECT count(*) FROM pg_tables WHERE schemaname = 'public'") == 0 ]]
echo "Unmarked cluster rejected by DDL, seed and pg pool. No public tables created."
