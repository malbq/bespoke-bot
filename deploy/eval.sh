#!/bin/bash
# Runs the fixed cases in server/scripts/eval.ts against the real model, with the code as it is here (not the deployed
# one) and throwaway databases. `deploy/eval.sh 5` runs each case five times. Spends a little of the ChatGPT plan.
set -euo pipefail
cd "$(dirname "$0")/.."
copy=$(mktemp -d)
trap 'rm -rf "$copy"' EXIT
cp -r server "$copy/"
chmod -R u=rwX,go=rX "$copy"
cd /
sudo -u botd sh -c 'set -a; . /etc/bot/bot.env; set +a; exec /usr/bin/node "$@"' eval "$copy/server/scripts/eval.ts" "$@"
