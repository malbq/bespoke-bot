#!/bin/bash
# Stops secrets and personal data before they leave this machine: Betterleaks over the whole history, and this
# installation's own words (names, machines, addresses), one regular expression per line in .private-terms, over
# every file and over what is about to be pushed. That file is not versioned: it is the list of what must not be.
set -euo pipefail
cd "$(git rev-parse --show-toplevel)"
die() { echo "dados pessoais: $*" >&2; exit 1; }

command -v betterleaks >/dev/null || die "falta o betterleaks (https://github.com/betterleaks/betterleaks)"
betterleaks git . --no-banner --redact --log-level error >&2 || die "o Betterleaks achou um segredo"

[ -s .private-terms ] || die "falta o arquivo .private-terms, uma expressão por linha (ver AGENTS.md)"
! git grep -nIiE -f .private-terms HEAD -- || die "achados acima, nos arquivos"
range=HEAD
! git rev-parse -q --verify origin/master >/dev/null || range=origin/master..HEAD
# Added lines only: taking personal data out must not be refused.
! git log -p -U0 --format= "$range" | grep '^+' | grep -iE -f .private-terms || die "achados acima, em commits ainda não enviados"
! git log --format=%B "$range" | grep -iE -f .private-terms || die "achados acima, em mensagens de commit"
