#!/usr/bin/env bash
# 팀에 나눠 줄 zip 을 만든다. 커밋된 파일 + managed.json(키).
# 기본은 main 브랜치를 묶는다(작업 중인 브랜치가 섞이지 않게). 다른 것을 묶으려면 ./scripts/build-zip.sh <브랜치나 커밋>
# managed.json 은 레포에 없으니 managed.example.json 을 복사해 채운 뒤 실행한다.
set -euo pipefail
cd "$(dirname "$0")/.."

[ -f managed.json ] || { echo "managed.json 이 없습니다. managed.example.json 을 복사해 채워 주세요." >&2; exit 1; }
python3 -c 'import json,sys; m=json.load(open("managed.json")); miss=[k for k in ("llmProvider","llmBaseUrl","llmKey","llmModel") if not m.get(k) or "<" in m[k]]; sys.exit("managed.json 에 비었거나 예시 그대로인 값: "+", ".join(miss) if miss else 0)'
ref="${1:-main}"
commit=$(git rev-parse --short "$ref^{commit}") || { echo "$ref 를 찾지 못했습니다." >&2; exit 1; }
# 묶는 것은 커밋된 $ref 뿐이다. 작업 중인 변경이나 다른 브랜치의 커밋이 빠진다는 것을 알린다
if [ -n "$(git status --porcelain --untracked-files=no)" ]; then echo "주의: 커밋하지 않은 변경은 zip 에 들어가지 않습니다." >&2; fi
here=$(git rev-parse --abbrev-ref HEAD)
if [ "$here" != "$ref" ] && [ -n "$(git rev-list "$ref..HEAD" 2>/dev/null)" ]; then echo "주의: 지금 브랜치($here)에만 있는 커밋은 zip 에 들어가지 않습니다. 넣으려면 ./scripts/build-zip.sh $here" >&2; fi

version=$(git show "$ref:manifest.json" | python3 -c 'import json,sys; print(json.load(sys.stdin)["version"])')
out="dist/lecture-translator-v${version}-${commit}.zip"
tmp=$(mktemp -d)
trap 'rm -rf "$tmp"' EXIT

git archive --format=tar --prefix=lecture-translator/ "$ref" | tar -x -C "$tmp"
cp managed.json "$tmp/lecture-translator/"
mkdir -p dist && rm -f "$out"
(cd "$tmp" && zip -qr - lecture-translator) > "$out"
echo "만들었습니다: $out ($ref, $commit)"
