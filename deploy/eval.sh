#!/bin/bash
# Runs the evaluation (server/scripts/eval.ts) on the code as it is here, with the real model and throwaway databases.
# The deploy already does it when needed; this is to try a prompt before that. It shares the deploy's daily limit, and
# does nothing when what the model gets has not changed. --force ignores both.
set -euo pipefail
cd "$(dirname "$0")/.."
copy=$(mktemp -d)
trap 'rm -rf "$copy"' EXIT
cp -r server "$copy/"
chmod -R u=rwX,go=rX "$copy"
cd /
sudo -u botd sh -c 'set -a; . /etc/bot/bot.env; set +a; exec /usr/bin/node "$@"' eval "$copy/server/scripts/eval.ts" "$@"
