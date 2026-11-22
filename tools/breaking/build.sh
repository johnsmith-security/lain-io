#!/usr/bin/env bash
# Bundles tools/breaking-bot.ts (with src/db and src/lib/news) into tools/breaking/dist/breaking.cjs.
# Gun stays external: it requires its own files (gun/sea, gun/lib/…) at runtime, so the image installs it.
set -euo pipefail
cd "$(dirname "$0")/../.."
node_modules/.bin/esbuild tools/breaking-bot.ts --bundle --platform=node --target=node22 --format=cjs \
  --external:gun --external:ws --external:@peculiar/webcrypto \
  --outfile=tools/breaking/dist/breaking.cjs --log-level=warning
echo "built tools/breaking/dist/breaking.cjs ($(du -h tools/breaking/dist/breaking.cjs | cut -f1))"
