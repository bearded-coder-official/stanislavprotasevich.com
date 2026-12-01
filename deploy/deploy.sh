#!/bin/sh
# Run on the server by the deploy key (forced command): pull, rebuild, restart. Other sites are not touched.
set -eu
cd /srv/stanislavprotasevich
git fetch -q origin main && git reset -q --hard origin/main
cd deploy && docker compose -p stanislavprotasevich up -d --build --remove-orphans
docker image prune -f >/dev/null
echo "deployed $(git rev-parse --short HEAD)"
