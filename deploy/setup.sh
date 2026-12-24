#!/bin/sh
# SPDX-License-Identifier: AGPL-3.0-or-later
# Starts the hub on this server with its own HTTPS address, or updates it after a "git pull".
#   sh deploy/setup.sh [hub.example.org]
# It writes deploy/.env and starts two containers. It changes nothing else on the server.
set -eu
cd "$(dirname "$0")"

say() { printf '%s\n' "$*"; }
stop() { say "$*" >&2; exit 1; }

command -v docker >/dev/null || stop 'Docker is needed. Install it first: https://docs.docker.com/engine/install/'
docker compose version >/dev/null 2>&1 || stop 'Docker Compose is needed. Install it first: https://docs.docker.com/compose/install/'
docker info >/dev/null 2>&1 || stop 'Docker is not running, or this account may not use it. Try again with sudo.'

saved=$(sed -n 's/^EG_DOMAIN=//p' .env 2>/dev/null || true)
name=${1:-$saved}
if [ -z "$name" ]; then
	printf 'The name of the hub on the internet, such as hub.example.org: '
	read -r name || stop 'No name was given.'
fi
name=$(printf %s "$name" | tr 'A-Z' 'a-z' | sed 's#^https://##; s#/*$##')
case $name in
	localhost) ;; # to try it out on this computer
	*[!a-z0-9.-]* | .* | -* | *. | *..*) stop "\"$name\" is not a name that others can reach. It looks like hub.example.org." ;;
	*.*[a-z]*) ;;
	*) stop "\"$name\" is not a name that others can reach. It looks like hub.example.org." ;;
esac
if [ -n "$saved" ] && [ "$name" != "$saved" ]; then
	say "The name changes from $saved to $name. Browsers count as new devices there, and controllers and equipment need the new address."
fi

# Where the server has IPv6, the containers get it too. Otherwise the hub could not tell those visitors apart.
ipv6=false
if docker network create --ipv6 enriched-gravity-try >/dev/null 2>&1; then
	docker network rm enriched-gravity-try >/dev/null
	ipv6=true
fi
umask 077
{ grep -v -e '^EG_DOMAIN=' -e '^EG_IPV6=' .env 2>/dev/null || true; printf 'EG_DOMAIN=%s\nEG_IPV6=%s\n' "$name" "$ipv6"; } > .env.new
mv .env.new .env

docker compose up --detach --build --wait --wait-timeout 180 || stop 'It did not start. If port 80 or 443 is in use, another web server is running here: stop that first. Other messages are in: docker compose --file deploy/compose.yaml logs'

say ''
say "The hub is running: https://$name"
token=$(docker compose exec -T hub cat /data/setup-token.txt 2>/dev/null || true)
if [ -n "$token" ]; then
	say "Open that address and create your account with this setup token: $token"
	say 'It works once. Do this now: until then the hub belongs to nobody.'
fi
say 'If the address does not open: the name must lead to this server, and ports 80 and 443 must be open. A new certificate can take a minute.'
