#!/usr/bin/env bash
# The Vercel build (docs/20_hosting.md): one deployment that is the whole product. Builds
# every package and the web app with its base at /app/, then assembles the static output:
#
#   out/index.html, out/<site files>   the landing page (site/)
#   out/app/                            the web app (apps/web/dist)
#
# The server itself is the function at api/server.ts, which Vercel bundles after this script
# from the packages' dist folders built here.
set -euo pipefail
cd "$(dirname "$0")/.."
export HENOSIS_BASE="${HENOSIS_BASE:-/app/}"

echo "== build (HENOSIS_BASE=$HENOSIS_BASE)"
pnpm -s build

echo "== assemble out/"
rm -rf out
mkdir -p out/app
for f in site/*; do
  case "$f" in
    # the page's notes, and the source its card and icon are shot from
    site/README.md | site/og.html) ;;
    *) cp -R "$f" out/ ;;
  esac
done
cp -R apps/web/dist/. out/app/

# A shared link's card needs whole addresses. The page writes its canonical address, og:url and
# og:image from the root; here the deployment's origin goes in front of the three:
# HENOSIS_SITE_URL when it is set, else the production domain Vercel names for the project.
# With neither (a build on a laptop) they stay as the page wrote them.
origin="${HENOSIS_SITE_URL:-${VERCEL_PROJECT_PRODUCTION_URL:+https://$VERCEL_PROJECT_PRODUCTION_URL}}"
origin="${origin%/}"
if [ -n "$origin" ]; then
  if ! [[ "$origin" =~ ^https?://[A-Za-z0-9.-]+(:[0-9]+)?$ ]]; then
    echo "HENOSIS_SITE_URL must be an origin such as https://henosis.example.com, not: $origin" >&2
    exit 1
  fi
  echo "== the landing page's card points at $origin"
  sed \
    -e 's|<link rel="canonical" href="/">|<link rel="canonical" href="'"$origin"'/">|' \
    -e 's|<meta property="og:url" content="/">|<meta property="og:url" content="'"$origin"'/">|' \
    -e 's|<meta property="og:image" content="/og.png">|<meta property="og:image" content="'"$origin"'/og.png">|' \
    out/index.html > out/index.html.tmp
  mv out/index.html.tmp out/index.html
  grep -q "<meta property=\"og:image\" content=\"$origin/og.png\">" out/index.html
  grep -q "<link rel=\"canonical\" href=\"$origin/\">" out/index.html
fi

test -f out/index.html
test -f out/og.png
test -f out/app/index.html
grep -q "${HENOSIS_BASE}assets/" out/app/index.html
echo "== ok: out/index.html, out/app/index.html"
