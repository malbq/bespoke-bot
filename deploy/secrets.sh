#!/bin/bash
# What sending the app needs and git does not hold: the upload key, the logins and this installation's own files.
#   secrets.sh save            encrypted, to the Dropbox, next to the daily backup and for the same key, which only the
#                              owner has. deploy.sh and app.sh do it by themselves.
#   secrets.sh restore <file>  puts them back in a new machine. It asks for the key; files already there stay.
set -euo pipefail
die() { echo "segredos: $*" >&2; exit 1; }
files=(
	.android/bot-upload.keystore .gradle/gradle.properties .config/bot/play.json
	bot/app/google-services.json bot/AGENTS.local.md bot/.private-terms
)

case "${1:-}" in
save)
	pub=/var/lib/bot/backup.pub
	sudo test -e "$pub" || die "sem a chave do backup (bot backup key), nada foi guardado"
	folder=$(sudo sed -n 's/^BOT_FILES=//p' /etc/bot/bot.env)
	[ -n "$folder" ] || die "sem BOT_FILES, não há onde guardar"
	half=$(mktemp)
	trap 'rm -f "$half"' EXIT
	tar -C ~ -cz "${files[@]}" | age -R <(sudo cat "$pub") >"$half"
	# As the daily backup does (server/src/backup.ts): the folder's group, and a name that Dropbox ignores until it is whole.
	sudo -u botd sh -c 'umask 007; mkdir -p "$1"; cat >"$1/.~data2" && mv "$1/.~data2" "$1/data2"' sh "$folder/.bespoke-bot" <"$half"
	echo "segredos do app guardados, cifrados, no Dropbox"
	;;
restore)
	[ -f "${2:-}" ] || die "uso: secrets.sh restore <arquivo>"
	read -rsp "Chave do backup (AGE-SECRET-KEY-…): " key
	echo
	umask 077
	age -d -i <(printf '%s\n' "$key") "$2" | tar -C ~ -xzv --skip-old-files
	;;
*) die "uso: secrets.sh save | restore <arquivo>" ;;
esac
