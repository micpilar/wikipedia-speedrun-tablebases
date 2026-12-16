#!/usr/bin/env bash
# Control the local on-demand ending workers (English and Polish).
#
# The workers are systemd *user* services, so they need no root.  Linger is
# enabled for this account, which means they keep running while the user is
# logged out as long as the machine is on.
#
# Usage: ./ondemand {install|start|stop|restart|enable|disable|status|logs|queue|run|once}

set -euo pipefail

ROOT="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
UNIT_DIR="${XDG_CONFIG_HOME:-$HOME/.config}/systemd/user"
UNIT_EN="wikipedia-ondemand.service"
UNIT_PL="wikipedia-ondemand-pl.service"
UNITS=("$UNIT_EN" "$UNIT_PL")
PYTHON="${PYTHON:-/usr/bin/python3}"
REPO="${WTB_REPO:-micpilar/wikipedia-speedrun-tablebases}"

export XDG_RUNTIME_DIR="${XDG_RUNTIME_DIR:-/run/user/$(id -u)}"

usage() {
  cat <<'USAGE'
Usage: ./ondemand COMMAND

Commands:
  install    Write both systemd user units (does not start them)
  start      Install if needed, then start both workers
  stop       Stop both workers and mark their heartbeats offline
  restart    stop + start
  enable     Install and enable both workers at login/boot
  disable    Disable and stop both workers
  status     Show service state, heartbeats, and queue size
  logs       Follow both worker journals
  queue      List open on-demand requests with their wiki
  run        Run both workers in the foreground (Ctrl-C to stop)
  once       Process both current queues once, then exit

Environment:
  WTB_REPO   GitHub repository (default: micpilar/wikipedia-speedrun-tablebases)
  PYTHON     Python interpreter (default: /usr/bin/python3)
USAGE
}

write_unit() {
  local unit="$1" wiki="$2" graph="$3" description="$4"
  cat >"$UNIT_DIR/$unit" <<UNIT
[Unit]
Description=$description
After=network-online.target
Wants=network-online.target
StartLimitIntervalSec=0

[Service]
Type=simple
WorkingDirectory="$ROOT"
ExecStart="$PYTHON" "$ROOT/scripts/ondemand_worker.py" --loop --wiki "$wiki" --graph "$ROOT/$graph" --repo "$REPO"
Restart=always
RestartSec=10
Environment=PYTHONUNBUFFERED=1
Environment="PATH=/usr/local/bin:/usr/bin:/bin"
Environment="HOME=$HOME"

[Install]
WantedBy=default.target
UNIT
}

install_units() {
  mkdir -p "$UNIT_DIR"
  write_unit "$UNIT_EN" en graph "Wikipedia speedrun on-demand worker (English)"
  write_unit "$UNIT_PL" pl pl/graph "Wikipedia speedrun on-demand worker (Polish)"
  systemctl --user daemon-reload
}

require_units() {
  if [[ ! -f "$UNIT_DIR/$UNIT_EN" || ! -f "$UNIT_DIR/$UNIT_PL" ]]; then
    echo "Installing missing systemd units first."
    install_units
  fi
}

heartbeat_offline() {
  "$PYTHON" "$ROOT/scripts/ondemand_worker.py" --heartbeat-offline --wiki en --repo "$REPO" >/dev/null 2>&1 || true
  "$PYTHON" "$ROOT/scripts/ondemand_worker.py" --heartbeat-offline --wiki pl --repo "$REPO" >/dev/null 2>&1 || true
}

show_heartbeats() {
  "$PYTHON" - "$REPO" <<'PY'
import json
import subprocess
import sys

repo = sys.argv[1]
for wiki, variable in (("en", "ONDEMAND_WORKER"), ("pl", "ONDEMAND_WORKER_PL")):
    try:
        raw = subprocess.run(
            ["gh", "variable", "get", variable, "--repo", repo],
            check=True,
            capture_output=True,
            text=True,
        ).stdout.strip()
        data = json.loads(raw) if raw else {}
    except Exception as exc:
        print(f"heartbeat {wiki}: unavailable ({exc})")
        continue
    if not data:
        print(f"heartbeat {wiki}: never set")
        continue
    print(
        "heartbeat {wiki}: state={state} seen={seen} queue={queue} host={host} last={last}".format(
            wiki=wiki,
            state=data.get("state", "?"),
            seen=data.get("seen", "?"),
            queue=data.get("queue", "?"),
            host=data.get("host", "?"),
            last=data.get("last_title", "") or "-",
        )
    )
PY
}

show_queue() {
  "$PYTHON" - "$ROOT/scripts" "$REPO" <<'PY'
import subprocess
import sys
from datetime import datetime, timezone

sys.path.insert(0, sys.argv[1])
import ondemand_queue as q

repo = sys.argv[2]
try:
    rows = q.list_open_requests(repo)
except subprocess.CalledProcessError as exc:
    print((exc.stderr or str(exc)).strip(), file=sys.stderr)
    raise SystemExit(exc.returncode or 1)
except Exception as exc:
    print(str(exc), file=sys.stderr)
    raise SystemExit(1)
if not rows:
    print("queue: empty")
else:
    issues = {int(row["number"]) for row in rows}
    if len(issues) == len(rows):
        print(f"queue: {len(issues)} open request(s)")
    else:
        print(f"queue: {len(issues)} open issue(s), {len(rows)} wiki request(s)")
    now = datetime.now(timezone.utc)
    for row in rows:
        created = q.parse_time(row["createdAt"])
        age = max(0, int((now - created).total_seconds()))
        labels = ",".join(sorted(row.get("label_names") or ()))
        combined = f" [combined {len(row.get('parts') or [])} parts]" if row.get("multi") else ""
        author = row.get("author_login", "")
        print(
            f"  {row['wiki'].upper():<2} #{int(row['number']):<4} "
            f"{age:>6}s  {author:<20} {row['ending']}{combined}  {labels}"
        )
PY
}

case "${1:-status}" in
  install)
    install_units
    echo "Wrote $UNIT_DIR/$UNIT_EN"
    echo "Wrote $UNIT_DIR/$UNIT_PL"
    ;;
  start)
    require_units
    systemctl --user start "${UNITS[@]}"
    echo "Started ${UNITS[*]}"
    ;;
  stop)
    systemctl --user stop "${UNITS[@]}" || true
    heartbeat_offline
    echo "Stopped ${UNITS[*]}"
    ;;
  restart)
    require_units
    systemctl --user restart "${UNITS[@]}"
    echo "Restarted ${UNITS[*]}"
    ;;
  enable)
    require_units
    systemctl --user enable --now "${UNITS[@]}"
    echo "Enabled ${UNITS[*]}"
    ;;
  disable)
    systemctl --user disable --now "${UNITS[@]}" || true
    heartbeat_offline
    echo "Disabled ${UNITS[*]}"
    ;;
  status)
    for unit in "${UNITS[@]}"; do
      echo "== $unit"
      if [[ -f "$UNIT_DIR/$unit" ]]; then
        systemctl --user status --no-pager "$unit" || true
      else
        echo "No unit installed."
      fi
    done
    show_heartbeats
    show_queue
    ;;
  logs)
    journalctl --user -u "$UNIT_EN" -u "$UNIT_PL" -n 100 -f
    ;;
  queue)
    show_queue
    ;;
  run)
    "$PYTHON" "$ROOT/scripts/ondemand_worker.py" --loop --wiki en --graph "$ROOT/graph" --repo "$REPO" &
    en_pid=$!
    "$PYTHON" "$ROOT/scripts/ondemand_worker.py" --loop --wiki pl --graph "$ROOT/pl/graph" --repo "$REPO" &
    pl_pid=$!
    trap 'kill "$en_pid" "$pl_pid" 2>/dev/null || true' INT TERM
    wait
    ;;
  once)
    "$PYTHON" "$ROOT/scripts/ondemand_worker.py" --drain --wiki en --graph "$ROOT/graph" --repo "$REPO"
    "$PYTHON" "$ROOT/scripts/ondemand_worker.py" --drain --wiki pl --graph "$ROOT/pl/graph" --repo "$REPO"
    ;;
  -h|--help|help)
    usage
    ;;
  *)
    echo "Unknown command: $1" >&2
    usage >&2
    exit 2
    ;;
esac
