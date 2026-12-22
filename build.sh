#!/bin/bash
set -e
cd "$(dirname "$0")"
mkdir -p public
python3 - <<'PY'
css=open('src/base.css').read()
t=open('src/tv.html').read().replace('/*BASE_CSS*/',css)
open('public/tv.html','w').write(t)
open('public/m.html','w').write(open('src/m.html').read())
PY
rm -rf public/sons && cp -r src/sons public/sons
cp src/ajuda.html public/ajuda.html
rm -rf public/icones && cp -r src/icones public/icones
