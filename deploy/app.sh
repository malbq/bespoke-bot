#!/bin/bash
# Checks and builds the app people use, and sends it to Google Play's internal test, from where the Play Store updates
# the phones. The version is the count of commits, so each one goes at most once. `--validate`: only asks Google if it
# would take it.
set -euo pipefail
cd "$(dirname "$0")/../app"
die() { echo "app: $*" >&2; exit 1; }
key=~/.config/bot/play.json
[ -z "$(git status --porcelain .)" ] || die "há mudanças sem commit"
[ -e google-services.json ] || die "falta o app/google-services.json do Firebase; sem ele não há notificações"
[ -e "$key" ] || die "falta a chave da conta de serviço do Google Play em $key"
grep -q '^botUploadKeystore=' ~/.gradle/gradle.properties || die "falta a chave de envio (skill android-app)"
trap './gradlew --stop >/dev/null' EXIT
./gradlew --console=plain -q check bundleRelease -PversionCode="$(git rev-list --count HEAD)"
node ../server/scripts/play.ts "$key" build/outputs/bundle/release/*-release.aab dev.malbq.bot "$@"
# For the deploy to say what has not been sent yet.
[ $# -gt 0 ] || git tag -f app-sent >/dev/null
