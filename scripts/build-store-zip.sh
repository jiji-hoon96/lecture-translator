#!/usr/bin/env bash
# Chrome 웹 스토어에 올릴 zip 을 만든다. 확장이 실제로 쓰는 파일만 골라 담는다.
# managed.json(키), server/, site/, docs/, scripts/, 문서는 넣지 않는다.
# 기본은 HEAD 를 묶는다. 다른 것을 묶으려면 ./scripts/build-store-zip.sh <브랜치나 커밋>
set -euo pipefail
cd "$(dirname "$0")/.."

ref="${1:-HEAD}"
commit=$(git rev-parse --short "$ref^{commit}")
if [ -n "$(git status --porcelain --untracked-files=no)" ]; then echo "주의: 커밋하지 않은 변경은 zip 에 들어가지 않습니다." >&2; fi

# 확장에 들어가는 파일. 새 파일을 만들면 여기에 더한다
KEEP=(
  manifest.json background.js content.js content.css region.js page.js
  offscreen.html offscreen.js popup.html popup.js options.html options.js
  glossary.json lib worklet icons
)

tmp=$(mktemp -d)
trap 'rm -rf "$tmp"' EXIT
git archive --format=tar "$ref" "${KEEP[@]}" | tar -x -C "$tmp"
rm -f "$tmp"/icons/*.svg

# 넣으면 안 되는 것이 섞였는지, manifest 가 가리키는 파일이 다 있는지 확인한다
if find "$tmp" -name 'managed*.json' | grep -q .; then echo "managed.json 이 섞였습니다. 중단합니다." >&2; exit 1; fi
python3 - "$tmp" <<'PY'
import json, os, sys
root = sys.argv[1]
m = json.load(open(os.path.join(root, 'manifest.json')))
refs = {m['background']['service_worker'], m['action']['default_popup'], m['options_page']}
refs |= set(m['icons'].values()) | set(m['action']['default_icon'].values())
for cs in m['content_scripts']:
    refs |= set(cs.get('js', [])) | set(cs.get('css', []))
for w in m['web_accessible_resources']:
    refs |= set(w['resources'])
missing = sorted(r for r in refs if not os.path.exists(os.path.join(root, r)))
if missing:
    sys.exit('zip 에 없는 파일: ' + ', '.join(missing))
PY

version=$(python3 -c 'import json,sys; print(json.load(open(sys.argv[1]))["version"])' "$tmp/manifest.json")
out="dist/lecture-translator-store-v${version}-${commit}.zip"
mkdir -p dist && rm -f "$out"
(cd "$tmp" && zip -qr - .) > "$out"
echo "만들었습니다: $out ($ref, $commit)"
