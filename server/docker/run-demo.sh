#!/usr/bin/env bash
# End-to-end distributed demo: scale-out, failover and the double-dispatch race.
#   ./run-demo.sh            # runs everything, leaves the stack up (http://localhost:7080)
#   ./run-demo.sh --down     # …and tears it down at the end (docker compose down -v)
# Env: LEVELS (ladder steps), STEP (seconds per step), MIX (op mix for the API-tier ladder).
set -euo pipefail
cd "$(dirname "$0")"
LEVELS=${LEVELS:-500,2000,4000,8000,12000,16000,24000}
STEP=${STEP:-8}
MIX=${MIX:-nearby:45,estimate:45,ride:10}
LG=(docker compose run --rm -T loadgen)

banner() { printf '\n\033[1;36m══ %s ══\033[0m\n' "$*"; }
wait_healthy() {
  for _ in $(seq 1 60); do
    curl -fsS "http://localhost:${LB_PORT:-7080}/api/health" >/dev/null 2>&1 && return 0
    sleep 1
  done
  echo "stack did not become healthy" >&2; exit 1
}

banner "1. Build & start with ONE api replica (nginx :7080 → api×1, ingest×2, redis, postgres)"
LOCKS=on docker compose up -d --build --scale api=1
wait_healthy; sleep 2
docker compose ps --format 'table {{.Name}}\t{{.Status}}'

banner "2. Ladder against 1 api replica (API-tier mix: $MIX)"
"${LG[@]}" --ladder --target http://lb --levels "$LEVELS" --step "$STEP" --mix "$MIX" | tail -n 14

banner "3. Scale out to 4 api replicas and rerun the same ladder"
LOCKS=on docker compose up -d --scale api=4
wait_healthy; sleep 4
"${LG[@]}" --ladder --target http://lb --levels "$LEVELS" --step "$STEP" --mix "$MIX" | tail -n 14

banner "4. Failover: SIGKILL one api replica 8s into a steady run (watch served-by and err/s)"
( sleep 8; echo ">>> SIGKILL mini-uber-api-2"; docker stop -s SIGKILL mini-uber-api-2 >/dev/null ) &
"${LG[@]}" --target http://lb --drivers 5000 --riders-per-sec 300 --duration 20 | tail -n 30
wait
LOCKS=on docker compose up -d --scale api=4 >/dev/null 2>&1; wait_healthy; sleep 4

banner "5a. Double-dispatch race WITH Redis locks (LOCKS=on)"
"${LG[@]}" --scenario race --drivers 20 --concurrency 400 --target http://lb | tail -n 4

banner "5b. Same race WITHOUT locks (LOCKS=off) — check-then-act across replicas"
LOCKS=off docker compose up -d --scale api=4 api
wait_healthy; sleep 3
"${LG[@]}" --scenario race --drivers 20 --concurrency 400 --target http://lb | tail -n 4

banner "Restoring LOCKS=on"
LOCKS=on docker compose up -d --scale api=4 api; wait_healthy

if [[ "${1:-}" == "--down" ]]; then
  banner "Tearing down"
  docker compose down -v
else
  echo -e "\nStack still running on http://localhost:${LB_PORT:-7080}. Stop it with: (cd server/docker && docker compose down -v)"
fi
