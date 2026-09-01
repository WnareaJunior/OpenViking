#!/usr/bin/env bash
# devbox resilience drill — runs FROM a tailnet host with SSH keys for
#   wnarea@devbox:2222 (WSL)   and   wnare@devbox:22 (Windows/PowerShell).
# Every drill kills something real and times the recovery with a live probe.
# Usage: drill.sh <subcommand> [...]     (see `drill.sh help`)
# Log:   ./devbox-drill-<UTC>.log  (everything is tee'd)
set -uo pipefail

HOST=${DEVBOX_HOST:-devbox}
WSL="ssh -p 2222 -o ConnectTimeout=5 -o BatchMode=yes wnarea@$HOST"
WIN="ssh -p 22   -o ConnectTimeout=5 -o BatchMode=yes wnare@$HOST"
FUNNEL=${DEVBOX_FUNNEL:-https://devbox.tail475f69.ts.net}
LOG="devbox-drill-$(date -u +%Y%m%dT%H%M%SZ).log"
exec > >(tee -a "$LOG") 2>&1

ts()   { date -u +%FT%TZ; }
say()  { echo "[$(ts)] $*"; }
now()  { date +%s; }

# wait_for "<label>" <timeout-s> <cmd...>   -> prints elapsed seconds, rc 1 on timeout
wait_for() {
  local label=$1 limit=$2; shift 2
  local t0; t0=$(now)
  while :; do
    if "$@" >/dev/null 2>&1; then say "RECOVERED  $label  after $(( $(now) - t0 ))s"; return 0; fi
    if (( $(now) - t0 > limit )); then say "TIMEOUT    $label  after ${limit}s"; return 1; fi
    sleep 2
  done
}
# wait_down "<label>" <timeout-s> <cmd...>  -> waits until cmd FAILS
wait_down() {
  local label=$1 limit=$2; shift 2
  local t0; t0=$(now)
  while :; do
    if ! "$@" >/dev/null 2>&1; then say "DOWN       $label  after $(( $(now) - t0 ))s"; return 0; fi
    if (( $(now) - t0 > limit )); then say "STILL UP   $label  after ${limit}s"; return 1; fi
    sleep 2
  done
}
port_up()  { nc -z -w 3 "$HOST" "$1"; }
wsl_ok()   { $WSL true; }
http200()  { [ "$(curl -s -o /dev/null -m 8 -w '%{http_code}' "$1")" = 200 ]; }
ctr_running() { $WSL "docker inspect -f '{{.State.Running}}' $1 2>/dev/null | grep -q true"; }
holder_pid() { $WIN "powershell -NoProfile -Command \"(Get-CimInstance Win32_Process -Filter \\\"Name='powershell.exe'\\\" | ? CommandLine -like '*wsl-holder.ps1*').ProcessId\"" 2>/dev/null | tr -d '\r' | head -1; }
holder_log() { $WIN "powershell -NoProfile -Command \"Get-Content C:\\Users\\wnare\\wsl-holder.log -Tail ${1:-20}\"" | tr -d '\r'; }

confirm() { read -r -p ">>> $1  [type YES] " a; [ "$a" = YES ] || { say "skipped"; return 1; }; }

# ---------------------------------------------------------------- baseline
baseline() {
  say "== BASELINE =="
  say "WSL ssh:        $(wsl_ok && echo up || echo DOWN)"
  say "Win ssh:        $($WIN 'echo up' 2>/dev/null | tr -d '\r' || echo DOWN)"
  say "Funnel :443:    $(curl -s -o /dev/null -m 10 -w '%{http_code} ttfb=%{time_starttransfer}s' "$FUNNEL/api/healthz")"
  say "Funnel :8443:   $(curl -s -o /dev/null -m 10 -w '%{http_code}' "$FUNNEL:8443/" || echo none)"
  say "holder pid:     $(holder_pid)"
  say "containers:     $($WSL 'docker ps -q | wc -l') running / $($WSL 'docker ps -aq | wc -l') total"
  say "not unless-stopped:"; $WSL "docker ps -aq | xargs docker inspect -f '{{.Name}} {{.HostConfig.RestartPolicy.Name}}' | grep -v ' unless-stopped$' || echo '  (none)'"
  say "claude-remote:  $($WSL 'systemctl is-active claude-remote') tmux:$($WSL 'tmux has-session -t claude 2>/dev/null && echo yes || echo no')"
  say "idle RAM:";      $WSL 'free -g | head -2'
  say "nvidia-smi:";    $WSL 'nvidia-smi --query-gpu=name,memory.used,memory.total --format=csv,noheader' || say "  nvidia-smi FAILED"
  say "restic last:";   $WSL 'restic -r /mnt/d/backups/restic snapshots --latest 1 --compact 2>&1 | tail -3'
  say "holder log tail:"; holder_log 5
}

# ---------------------------------------------------------------- claim 1
holder_kill() {
  say "== 1a: kill wsl-holder.ps1, time revival (claim <5min) =="
  local pid; pid=$(holder_pid); say "holder pid before: ${pid:-NONE}"
  [ -n "$pid" ] || { say "FAIL: no holder running to kill"; return 1; }
  confirm "Stop-Process $pid on Windows" || return
  $WIN "powershell -NoProfile -Command \"Stop-Process -Id $pid -Force\""
  say "killed at $(ts)"
  wait_for "new holder process" 360 bash -c '[ -n "$(holder_pid)" ] && [ "$(holder_pid)" != "'"$pid"'" ]'
  say "log tail (expect fresh 'wsl-holder starting'):"; holder_log 5
}
wsl_session_kill() {
  say "== 1b: kill held WSL session, keep holder =="
  confirm "kill the holder's wsl.exe child" || return
  $WIN "powershell -NoProfile -Command \"Get-CimInstance Win32_Process -Filter \\\"Name='wsl.exe'\\\" | ? { \\\$_.ParentProcessId -eq $(holder_pid) } | % { Stop-Process \\\$_.ProcessId -Force }\""
  say "killed at $(ts)"
  wait_for "holder re-spawned wsl.exe" 360 $WIN "powershell -NoProfile -Command \"if ((Get-CimInstance Win32_Process -Filter \\\"Name='wsl.exe'\\\" | ? ParentProcessId -eq $(holder_pid))) { exit 0 } else { exit 1 }\""
  holder_log 5
}
backends_dark() {
  say "== 1c: 502 mode — stop finlynq + reroute-api, 2222 stays up =="
  say "holder has 10-min startup grace + 5 dark probes: expect heal ~15 min after holder start, ~5 min if holder is warm."
  confirm "docker stop finlynq reroute-api (will restart them after)" || return
  $WSL "docker stop finlynq reroute-api"; local t0; t0=$(now); say "stopped at $(ts)"
  wait_down "Funnel :443" 120 http200 "$FUNNEL/api/healthz"
  say "watching holder log for 'backends dark' streak + heal (up to 20 min)..."
  local healed=0
  while (( $(now) - t0 < 1200 )); do
    holder_log 3 | grep -iE 'dark|heal|shutdown' && true
    if ! wsl_ok; then say "2222 went DOWN at $(ts) (heal fired) after $(( $(now) - t0 ))s"; healed=1; break; fi
    sleep 30
  done
  if (( healed )); then
    wait_for "WSL :2222 back" 600 wsl_ok
    wait_for "finlynq container (restart policy after heal)" 300 ctr_running finlynq
    wait_for "Funnel :443" 300 http200 "$FUNNEL/api/healthz"
  else
    say "FAIL: no heal in 20 min — same blind spot as 29-30 Aug. Restoring manually."
    $WSL "docker start finlynq reroute-api"
    wait_for "Funnel :443" 300 http200 "$FUNNEL/api/healthz"
  fi
  holder_log 15
}
wsl_shutdown() {
  say "== 1d: wsl --shutdown, time until :2222 answers =="
  confirm "wsl --shutdown (kills all 39 containers)" || return
  $WIN "wsl --shutdown"; local t0; t0=$(now); say "shutdown at $(ts)"
  wait_down "WSL :2222" 60 wsl_ok
  wait_for "WSL :2222" 600 wsl_ok
  wait_for "all containers running" 600 bash -c '[ "$($WSL docker ps -q | wc -l)" -ge 39 ]'
  wait_for "Funnel :443" 300 http200 "$FUNNEL/api/healthz"
  wait_for "claude-remote active" 300 $WSL "systemctl is-active --quiet claude-remote"
  say "total from shutdown: $(( $(now) - t0 ))s"
}
heartbeat() {
  say "== 1e: hourly heartbeat present? =="
  holder_log 400 | grep -E 'alive - VM ok' | tail -5
  local last; last=$(holder_log 400 | grep -E 'alive - VM ok' | tail -1 | grep -oE '^[0-9-]+[ T][0-9:]+')
  say "last heartbeat: ${last:-NONE}  now: $(date '+%F %T')"
  say "VERDICT: fail if gap > 60 min. A silent log = holder dead."
}

# ---------------------------------------------------------------- claim 2
docker_kill() {
  say "== 2a: docker kill sample, time return =="
  for c in ${*:-jellyfin finlynq reroute-postgres uptime-kuma}; do
    confirm "docker kill $c" || continue
    $WSL "docker kill $c"; say "killed $c at $(ts)"
    wait_for "$c running" 180 ctr_running "$c"
  done
}

# ---------------------------------------------------------------- claim 3
claude_kill() {
  say "== 3b: kill claude in tmux, time systemd restart (owner saw ~14s) =="
  say "banner before:"; $WSL "tmux capture-pane -pt claude | grep -iE 'remote control|https://' | head -3"
  confirm "pkill -f 'claude --remote-control'" || return
  $WSL "pkill -f 'claude --remote-control'"; say "killed at $(ts)"
  wait_for "claude process back" 120 $WSL "pgrep -f 'claude --remote-control'"
  wait_for "Remote Control active banner" 180 $WSL "tmux capture-pane -pt claude | grep -qi 'remote control active'"
  say "banner after (URL must differ from before):"; $WSL "tmux capture-pane -pt claude | grep -iE 'remote control|https://' | head -3"
}
claude_netbreak() {
  say "== 3d: break Remote Control without killing claude; Kuma monitor must go red =="
  confirm "block outbound 443 from WSL for 4 min (iptables, auto-restored)" || return
  $WSL "sudo iptables -I OUTPUT -p tcp --dport 443 -m owner --uid-owner wnarea -j REJECT; (sleep 240; sudo iptables -D OUTPUT -p tcp --dport 443 -m owner --uid-owner wnarea -j REJECT) >/dev/null 2>&1 &"
  say "blocked at $(ts). Process alive: $($WSL "pgrep -c -f 'claude --remote-control'")"
  say "Now check Kuma 'Claude session' monitor and ntfy on the phone within 4 min; record the flip time here."
  sleep 250
  say "block lifted. Banner:"; $WSL "tmux capture-pane -pt claude | grep -iE 'remote control' | head -2"
}

# ---------------------------------------------------------------- claim 4/7
kuma_ntfy() {
  say "== 4: take one service down, watch Kuma + ntfy =="
  local c=${1:-jellyfin}
  confirm "docker stop $c for 3 min (restart after)" || return
  $WSL "docker stop $c"; say "stopped at $(ts) — watch Kuma flip red and phone ntfy; note times."
  sleep 180; $WSL "docker start $c"; wait_for "$c running" 120 ctr_running "$c"
}
restic_restore() {
  say "== 7: restic restore drill to scratch =="
  $WSL 'restic -r /mnt/d/backups/restic snapshots --compact | tail -5'
  $WSL 'set -e; d=$(mktemp -d /tmp/restic-drill.XXXX); restic -r /mnt/d/backups/restic restore latest --target "$d" --include "*.sql*" 2>&1 | tail -3; ls -la "$d"; find "$d" -name "*.sql*" | head'
  say "next: psql -f <dump> into a scratch DB and diff row counts vs live (needs per-DB creds)."
  say "sentinel check:"; $WSL 'grep -nE "/mnt/d|ntfy" ~/bin/db-backup.sh ~/stacks/*/db-backup.sh 2>/dev/null | head -20'
}

help() { sed -n '2,6p' "$0"; echo; grep -E '^[a-z_]+\(\) \{' "$0" | sed 's/() {.*//' | tr '\n' ' '; echo; }

cmd=${1:-help}; shift || true
case "$cmd" in
  all) baseline; heartbeat; docker_kill; claude_kill; holder_kill; wsl_session_kill; backends_dark; wsl_shutdown; baseline ;;
  *)   declare -F "$cmd" >/dev/null && "$cmd" "$@" || help ;;
esac
say "log: $LOG"
