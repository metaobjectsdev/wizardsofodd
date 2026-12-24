#!/usr/bin/env bash
# Close or reopen the live site to new questions without a deploy. The Worker reads
# these KV keys on every question, so a change takes effect within about a minute.
#
# Usage: scripts/kill-switch.sh on|off|status|reset-trip
#   on          close the site (sets ctl:kill)
#   off         reopen it (deletes ctl:kill)
#   status      show whether it is closed, by the operator or by the burst trip
#   reset-trip  clear the automatic burst trip early (deletes ctl:trip); it trips
#               again if the last 60 minutes are still over the burst cap
#
# The KILL_SWITCH var in wrangler.jsonc also closes the site; it needs a deploy.
# CF_RUN overrides the wrapper that supplies the Cloudflare token.
set -euo pipefail

usage() { echo "usage: kill-switch.sh on|off|status|reset-trip" >&2; exit 2; }
[ "$#" -eq 1 ] || usage

repo_root="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
cd "$repo_root"
cf_run="${CF_RUN:-$repo_root/scripts/cf-deploy.sh}"
kv() { "$cf_run" wrangler kv key "$@" --binding RATE_LIMIT --remote; }

case "$1" in
  on) kv put ctl:kill on; echo "Kill switch ON: the site refuses new questions within about a minute." ;;
  off) kv delete ctl:kill; echo "Kill switch OFF: the site reopens within about a minute, unless it has also tripped (see status)." ;;
  reset-trip) kv delete ctl:trip; echo "Burst trip cleared." ;;
  status)
    # Listing, unlike a get, fails only when the lookup itself fails, so an error
    # is never mistaken for "off".
    keys="$(kv list --prefix ctl:)"
    case "$keys" in *'"ctl:kill"'*) echo "kill switch: ON" ;; *) echo "kill switch: off" ;; esac
    case "$keys" in *'"ctl:trip"'*) echo "burst trip:  TRIPPED" ;; *) echo "burst trip:  clear" ;; esac
    ;;
  *) usage ;;
esac
