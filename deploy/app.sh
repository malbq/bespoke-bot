#!/bin/bash
# Checks and builds the app people use, and sends it to Google Play's internal test, from where the Play Store updates
# the phones. The version is `appVersion`, in app/build.gradle.kts; each one goes once and gets a tag, app-v<version>.
# `--validate`: only asks Google if it would take it.
set -euo pipefail
cd "$(dirname "$0")/../app"
die() { echo "app: $*" >&2; exit 1; }
key=~/.config/bot/play.json
[ -z "$(git status --porcelain .)" ] || die "há mudanças sem commit"
[ -e google-services.json ] || die "falta o app/google-services.json do Firebase; sem ele não há notificações"
[ -e "$key" ] || die "falta a chave da conta de serviço do Google Play em $key"
grep -q '^botUploadKeystore=' ~/.gradle/gradle.properties || die "falta a chave de envio (skill android-app)"
version=$(sed -nE 's/^val appVersion = "([0-9]+\.[0-9]+\.[0-9]+)"$/\1/p' build.gradle.kts)
[ -n "$version" ] || die "não achei a versão (appVersion) em app/build.gradle.kts"
! git rev-parse -q --verify "refs/tags/app-v$version" >/dev/null || die "a versão $version já foi enviada; aumente appVersion em app/build.gradle.kts"
trap './gradlew --stop >/dev/null' EXIT
./gradlew --console=plain -q check bundleRelease
node ../server/scripts/play.ts "$key" build/outputs/bundle/release/*-release.aab dev.malbq.bot "$@"
[ $# -eq 0 ] || exit 0
echo "versão $version enviada"
# It also tells the deploy what has not been sent yet.
git tag "app-v$version"
git push -q origin "app-v$version" || echo "aviso: a tag app-v$version não foi para o GitHub" >&2
../deploy/secrets.sh save || echo "aviso: os segredos do app não foram guardados" >&2
