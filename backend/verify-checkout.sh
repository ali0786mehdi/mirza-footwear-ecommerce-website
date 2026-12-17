#!/usr/bin/env bash
# From backend/ after npm ci. Requires Docker and local port 27017.
set -euo pipefail
cd "$(dirname "$0")"
npm test
container=$(docker run --rm -d -p 127.0.0.1:27017:27017 mongo:8.0 --replSet rs0 --bind_ip_all)
trap 'docker stop "$container" >/dev/null' EXIT
mongo_eval() {
  docker exec "$container" mongosh --quiet --eval "$1"
}
for _ in {1..60}; do
  if mongo_eval 'db.adminCommand({ping:1})' >/dev/null 2>&1; then break; fi
  sleep 1
done
mongo_eval 'rs.initiate({_id:"rs0",members:[{_id:0,host:"127.0.0.1:27017"}]})'
for _ in {1..60}; do
  if mongo_eval 'quit(db.hello().isWritablePrimary ? 0 : 1)' >/dev/null 2>&1; then
    node --test test/checkout.integration.cjs
    exit 0
  fi
  sleep 1
done
echo "Replica set did not elect a primary" >&2
exit 1
