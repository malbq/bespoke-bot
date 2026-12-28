#!/bin/bash
# What sending the app needs and git does not hold: the upload key, the logins and this installation's own files.
#   secrets.sh save > file     encrypted for the backup key (bot backup key), which only the owner has. Run from the
#                              owner's computer, through SSH: the copy stays there, and never in the Dropbox.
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
	[ ! -t 1 ] || die "uso: secrets.sh save > arquivo"
	tar -C ~ -cz "${files[@]}" | age -R <(sudo cat "$pub")
	;;
restore)
	[ -f "${2:-}" ] || die "uso: secrets.sh restore <arquivo>"
	read -rsp "Chave do backup (AGE-SECRET-KEY-…): " key
	echo
	umask 077
	age -d -i <(printf '%s\n' "$key") "$2" | tar -C ~ -xzv --skip-old-files
	;;
*) die "uso: secrets.sh save > arquivo | restore <arquivo>" ;;
esac
