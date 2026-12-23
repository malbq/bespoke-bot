#!/bin/bash
# Checks and builds the app people use, and puts it where `bot app` serves it from. Its signing key goes along, for the
# backup: Android only updates an app signed with the same one.
set -euo pipefail
cd "$(dirname "$0")/../app"
[ -z "$(git status --porcelain .)" ] || { echo "app: há mudanças sem commit" >&2; exit 1; }
[ -e google-services.json ] || { echo "app: falta o app/google-services.json do Firebase; sem ele não há notificações" >&2; exit 1; }
trap './gradlew --stop >/dev/null' EXIT
./gradlew --console=plain -q check assembleRelease
sudo install -m 600 -o botd -g botd build/outputs/apk/release/*-release.apk /var/lib/bot/app.apk
sudo install -m 600 -o botd -g botd ~/.android/debug.keystore /var/lib/bot/app.keystore
echo "app: no ar; o link sai com bot app"
