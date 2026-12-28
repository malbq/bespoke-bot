#!/bin/bash
# Tests the last commit in a clean copy and, only if it passes, puts it in production. Also installs the service on
# the first run. Production keeps running until the switch, which takes a few seconds; a version that does not start
# is rolled back. When what the model gets changed, the evaluation with the real model has to pass too (`--force` runs it
# past the daily limit).
set -euo pipefail
cd "$(dirname "$0")/.."
die() { echo "deploy: $*" >&2; exit 1; }

[ -z "$(git status --porcelain)" ] || die "há mudanças sem commit"
git config core.hooksPath .githooks
deploy/check-private.sh || die "nada foi publicado"
# The model depends on what these pages allow. When one changes, someone reads it before anything else is published.
for page in sign-in-with-chatgpt-terms row-terms-of-use; do
	date=$(curl -fsSLm 20 "https://openai.com/policies/$page/" | sed 's/<[^>]*>/ /g' | grep -oE 'Effective: *[A-Z][a-z]+ [0-9]+, [0-9]{4}' | head -1) || true
	if [ -z "$date" ]; then
		echo "aviso: não deu para ver a data de $page" >&2
	elif ! grep -F "/$page/" .agents/skills/architecture/SKILL.md | grep -qF "${date#Effective: }"; then
		die "os termos em $page mudaram ($date): leia de novo e anote a data na skill architecture"
	fi
done
release="$(date +%Y%m%d-%H%M%S)-$(git rev-parse --short HEAD)"
build=$(mktemp -d)
trap 'rm -rf "$build"' EXIT

echo "== testando $release"
git archive HEAD | tar -x -C "$build"
(
	cd "$build/server"
	renice -n 10 "$BASHPID" >/dev/null
	npm ci --no-audit --no-fund --loglevel=error
	npm run -s lint
	npm run -s typecheck
	npm test >"$build/test.log" 2>&1 || { tail -n 60 "$build/test.log"; exit 1; }
	grep -E '^ℹ (pass|fail)' "$build/test.log"
	npm prune --omit=dev --no-audit --no-fund --loglevel=error
) || die "os testes falharam; a produção não foi tocada"
rm -f "$build/test.log"

echo "== instalando"
id botd >/dev/null 2>&1 || sudo useradd --system --home-dir /var/lib/bot --shell /usr/sbin/nologin botd
sudo install -d -m 755 /srv/bot /srv/bot/releases /etc/bot
sudo install -d -m 700 -o botd -g botd /var/lib/bot /var/lib/bot/backups
[ -e /etc/bot/bot.env ] || echo '# Defaults in server/src/config.ts. One NAME=value per line.' | sudo install -m 640 -g botd /dev/stdin /etc/bot/bot.env
sudo cp -r --no-preserve=ownership "$build" "/srv/bot/releases/$release"
sudo chmod -R u=rwX,go=rX "/srv/bot/releases/$release"

# Without a login yet (a first install) there is no model to ask.
if sudo test -e /var/lib/bot/credentials.json && ! (cd / && sudo -u botd sh -c 'set -a; . /etc/bot/bot.env; set +a; exec /usr/bin/node "$@"' eval "/srv/bot/releases/$release/server/scripts/eval.ts" "$@"); then
	sudo rm -rf -- "/srv/bot/releases/$release"
	die "a avaliação não aprovou; a produção não foi tocada"
fi

sudo install -m 644 deploy/bot.service deploy/bot-backup.service deploy/bot-backup.timer /etc/systemd/system/
sudo install -m 755 deploy/bot /usr/local/bin/bot
if sudo test -e /etc/bot/tunnel.token; then sudo install -m 644 deploy/bot-tunnel.service /etc/systemd/system/bot-tunnel.service; fi
sudo systemctl daemon-reload
sudo systemctl enable --quiet bot
sudo systemctl enable --quiet --now bot-backup.timer

# A copy of the database from before the new version touches it.
if sudo test -e /var/lib/bot/bot.sqlite; then
	sudo -u botd sqlite3 /var/lib/bot/bot.sqlite ".backup /var/lib/bot/backups/$release.sqlite"
fi

activate() {
	sudo ln -sfn "$1" /srv/bot/next
	sudo mv -T /srv/bot/next /srv/bot/current
	sudo systemctl restart bot
	local id
	for _ in $(seq 60); do
		id=$(systemctl show -p InvocationID --value bot)
		if [ -n "$id" ] && sudo journalctl -q -o cat "_SYSTEMD_INVOCATION_ID=$id" | grep -q '^bot up'; then return 0; fi
		sleep 0.5
	done
	return 1
}

previous=$(readlink /srv/bot/current || true)
if ! activate "/srv/bot/releases/$release"; then
	sudo journalctl -q -u bot -n 30 --no-pager -o cat
	[ -n "$previous" ] || die "o serviço não subiu"
	activate "$previous" || die "$release não subiu e a volta para $previous também falhou"
	die "$release não subiu; a produção voltou para $previous (banco de antes em /var/lib/bot/backups)"
fi

# Keep the three newest releases and five newest backups.
ls -1d /srv/bot/releases/* | head -n -3 | xargs -r sudo rm -rf --
sudo find /var/lib/bot/backups -name '*.sqlite' | sort | head -n -5 | xargs -r sudo rm -f --
echo "== no ar: $release"
sent=$(git describe --tags --abbrev=0 --match 'app-v*' 2>/dev/null) && unsent=$(git rev-list --count "$sent..HEAD" -- app/src) || unsent=0
[ "$unsent" = 0 ] || echo "aviso: mudanças do app que ainda não foram para o Google Play, em $unsent commit(s) (deploy/app.sh)" >&2
deploy/secrets.sh save || echo "aviso: os segredos do app não foram guardados" >&2

# GitHub holds the copy outside this machine.
branch=$(git symbolic-ref -q --short HEAD) && git push -q origin "$branch" || echo "aviso: o GitHub não foi atualizado" >&2
