#!/usr/bin/env bash
# Control the local on-demand ending worker.
#
# The worker is a systemd *user* service, so it needs no root.  Linger is
# enabled for this account, which means the service keeps running while the
# user is logged out as long as the machine is on.
#
# Usage: ./ondemand {install|start|stop|restart|enable|disable|status|logs|queue|run|once}

set -euo pipefail

ROOT="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
UNIT_NAME="wikipedia-ondemand.service"
UNIT_DIR="${XDG_CONFIG_HOME:-$HOME/.config}/systemd/user"
UNIT_PATH="$UNIT_DIR/$UNIT_NAME"
PYTHON="${PYTHON:-/usr/bin/python3}"
REPO="${WTB_REPO:-micpilar/wikipedia-speedrun-tablebases}"

export XDG_RUNTIME_DIR="${XDG_RUNTIME_DIR:-/run/user/$(id -u)}"

usage() {
  cat <<'EOF'
Usage: ./ondemand COMMAND

Commands:
  install    Write the systemd user unit (does not start it)
  start      Install if needed, then start the worker
  stop       Stop the worker and mark it offline for the Actions fallback
  restart    stop + start
  enable     Install and enable the worker at login/boot
  disable    Disable and stop the worker
  status     Show the service state, heartbeat, and queue size
  logs       Follow the worker journal
  queue      List open on-demand requests
  run        Run the worker in the foreground (Ctrl-C to stop)
  once       Process the current queue once, then exit

Environment:
  WTB_REPO   GitHub repository (default: micpilar/wikipedia-speedrun-tablebases)
  PYTHON     Python interpreter (default: /usr/bin/python3)
EOF
}

install_unit() {
  mkdir -p "$UNIT_DIR"
  cat >"$UNIT_PATH" <<EOF
[Unit]
Description=Wikipedia speedrun on-demand table worker
After=network-online.target
Wants=network-online.target
StartLimitIntervalSec=0

[Service]
Type=simple
WorkingDirectory=$ROOT
ExecStart=$PYTHON $ROOT/scripts/ondemand_worker.py --loop --repo $REPO
Restart=always
RestartSec=10
Environment=PYTHONUNBUFFERED=1
Environment=PATH=/usr/local/bin:/usr/bin:/bin
Environment=HOME=$HOME

[Install]
WantedBy=default.target
EOF
  systemctl --user daemon-reload
}

require_unit() {
  if [[ ! -f "$UNIT_PATH" ]]; then
    echo "No unit at $UNIT_PATH; installing it first."
    install_unit
  fi
}

heartbeat_offline() {
  "$PYTHON" "$ROOT/scripts/ondemand_worker.py" --heartbeat-offline --repo "$REPO" >/dev/null 2>&1 || true
}

show_heartbeat() {
  "$PYTHON" - "$REPO" <<'PY'
import json
import subprocess
import sys

repo = sys.argv[1]
try:
    raw = subprocess.run(
        ["gh", "variable", "get", "ONDEMAND_WORKER", "--repo", repo],
        check=True,
        capture_output=True,
        text=True,
    ).stdout.strip()
    data = json.loads(raw) if raw else {}
except Exception as exc:
    print(f"heartbeat: unavailable ({exc})")
    raise SystemExit(0)
if not data:
    print("heartbeat: never set")
    raise SystemExit(0)
print(
    "heartbeat: state={state} seen={seen} queue={queue} host={host} last={last}".format(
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
  "$PYTHON" - "$REPO" <<'PY'
import json
import subprocess
import sys
from datetime import datetime, timezone

repo = sys.argv[1]
proc = subprocess.run(
    ["gh", "issue", "list", "--repo", repo, "--state", "open", "--limit", "100",
     "--json", "number,title,author,createdAt,labels"],
    capture_output=True,
    text=True,
)
if proc.returncode != 0:
    print(proc.stderr.strip(), file=sys.stderr)
    raise SystemExit(proc.returncode)
items = json.loads(proc.stdout)
rows = []
for item in items:
    title = item.get("title", "")
    if not title.lower().startswith("[ending]"):
        continue
    created = datetime.fromisoformat(item["createdAt"].replace("Z", "+00:00"))
    age = int((datetime.now(timezone.utc) - created).total_seconds())
    labels = ",".join(x.get("name", "") for x in item.get("labels") or [])
    rows.append((item["number"], age, (item.get("author") or {}).get("login", ""), title[9:].strip(), labels))
if not rows:
    print("queue: empty")
else:
    print(f"queue: {len(rows)} open request(s)")
    for number, age, author, title, labels in rows:
        print(f"  #{number:<4} {age:>6}s  {author:<20} {title}  {labels}")
PY
}

case "${1:-status}" in
  install)
    install_unit
    echo "Wrote $UNIT_PATH"
    ;;
  start)
    require_unit
    systemctl --user start "$UNIT_NAME"
    echo "Started $UNIT_NAME"
    ;;
  stop)
    systemctl --user stop "$UNIT_NAME" || true
    heartbeat_offline
    echo "Stopped $UNIT_NAME"
    ;;
  restart)
    require_unit
    systemctl --user restart "$UNIT_NAME"
    echo "Restarted $UNIT_NAME"
    ;;
  enable)
    require_unit
    systemctl --user enable --now "$UNIT_NAME"
    echo "Enabled $UNIT_NAME"
    ;;
  disable)
    systemctl --user disable --now "$UNIT_NAME" || true
    heartbeat_offline
    echo "Disabled $UNIT_NAME"
    ;;
  status)
    if [[ -f "$UNIT_PATH" ]]; then
      systemctl --user status --no-pager "$UNIT_NAME" || true
    else
      echo "No unit installed."
    fi
    show_heartbeat
    show_queue
    ;;
  logs)
    journalctl --user -u "$UNIT_NAME" -n 100 -f
    ;;
  queue)
    show_queue
    ;;
  run)
    exec "$PYTHON" "$ROOT/scripts/ondemand_worker.py" --loop --repo "$REPO"
    ;;
  once)
    exec "$PYTHON" "$ROOT/scripts/ondemand_worker.py" --drain --repo "$REPO"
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
