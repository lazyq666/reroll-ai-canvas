#!/usr/bin/env bash
set -eu
reroll_url='@REROLL_BASE_URL@'
for reroll_python in python3 python3.15 python3.14 python3.13 python3.12 python3.11 python; do
    if "$reroll_python" -c 'import sys; sys.exit(sys.version_info < (3, 11))' 2>/dev/null; then
        reroll_tmp=$(mktemp -d)
        trap 'rm -rf "$reroll_tmp"' EXIT
        curl -q --fail --silent --show-error --noproxy '*' --globoff --proto '=http,https' --output "$reroll_tmp/reroll.pyz" -- "$reroll_url/api/agent/installer/reroll.pyz"
        "$reroll_python" -I "$reroll_tmp/reroll.pyz" --install "$reroll_url" "$@"
        exit
    fi
done
echo 'Reroll CLI requires Python 3.11 or newer on PATH.' >&2
exit 1
