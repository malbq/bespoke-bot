#!/bin/bash
# Makes a new Debian machine, with the repository in ~/bot, able to check, build and send the app. Running it again does
# no harm.   setup.sh [file]   the file is .bespoke-bot/data2, downloaded from the Dropbox (deploy/secrets.sh).
set -euo pipefail
cd "$(dirname "$0")/.."
[ "$PWD" = "$(realpath ~)/bot" ] || { echo "setup: o repositório precisa estar em ~/bot" >&2; exit 1; }
work=$(mktemp -d)
trap 'rm -rf "$work"' EXIT
# download <url> <checksum's command> <checksum> <file>
download() { curl -fsSL -o "$4" "$1" && echo "$3  $4" | "$2" -c --quiet; }

echo "== programas"
if [ ! -e /etc/apt/sources.list.d/nodesource.list ]; then
	curl -fsSL https://deb.nodesource.com/gpgkey/nodesource.gpg.key | sudo tee /usr/share/keyrings/nodesource.asc >/dev/null
	echo "deb [signed-by=/usr/share/keyrings/nodesource.asc] https://deb.nodesource.com/node_24.x nodistro main" |
		sudo tee /etc/apt/sources.list.d/nodesource.list >/dev/null
fi
sudo apt-get update -qq
sudo apt-get install -y -qq --no-upgrade age git curl unzip sqlite3 nodejs openjdk-21-jdk-headless
if ! command -v betterleaks >/dev/null; then
	download https://github.com/betterleaks/betterleaks/releases/download/v2.0.3/betterleaks_2.0.3_linux_x64.tar.gz \
		sha256sum 08300905d9c526a19712779ba05084a734ed9fdcc633da72a8ec4a708a6ba2ac "$work/betterleaks.tar.gz"
	tar -xzf "$work/betterleaks.tar.gz" -C "$work" betterleaks
	sudo install -m 755 "$work/betterleaks" /usr/local/bin/betterleaks
fi

echo "== Android SDK"
sdk=~/Android/Sdk
if [ ! -e "$sdk/cmdline-tools/latest" ]; then
	# The checksum is Google's, from repository2-3.xml.
	download https://dl.google.com/android/repository/commandlinetools-linux-17093898_latest.zip \
		sha1sum 004febf4fc1c08a429c3a8bb9811ce5b48c69652 "$work/tools.zip"
	unzip -q "$work/tools.zip" -d "$work"
	mkdir -p "$sdk/cmdline-tools"
	mv "$work/cmdline-tools" "$sdk/cmdline-tools/latest"
fi
"$sdk/cmdline-tools/latest/bin/android" --no-metrics --sdk="$sdk" sdk install platform-tools platforms/android-37.2 build-tools/37.0.0
echo "sdk.dir=$sdk" >app/local.properties

echo "== projeto"
git config core.hooksPath .githooks
(cd server && npm ci --no-audit --no-fund --loglevel=error)
[ $# -eq 0 ] || deploy/secrets.sh restore "$1"
echo "== pronto. Para conferir com o Google Play, sem publicar: deploy/app.sh --validate"
