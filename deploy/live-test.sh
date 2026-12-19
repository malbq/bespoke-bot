#!/bin/sh
# Asks the real model a question on a throwaway database, with the production login. Production is not touched.
# It runs the deployed release and spends a little of the ChatGPT plan.
cd /
exec sudo -u botd sh -c 'set -a; . /etc/bot/bot.env; set +a; exec /usr/bin/node /srv/bot/current/server/scripts/live-test.ts "$@"' live-test "$@"
