#!/usr/bin/env bash
#
# brick-board 게시판 E2E 스모크 테스트.
#
# 그누보드에서 옮겨오는 사람이 기대하는 것을 검증한다:
#   등급별 권한 · 분류 · 답변형(계층) · 비밀글 · 첨부파일(+권한) ·
#   추천/비추천 · 비회원 글쓰기(비밀번호) · 검색 · 도배 방지 · RSS
#
# 사용법: DATABASE_URL=postgresql://... bash scripts/smoke-board.sh
set -euo pipefail

ROOT="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
# shellcheck source=scripts/lib-smoke.sh
source "$ROOT/scripts/lib-smoke.sh"
export DATABASE_URL="${DATABASE_URL:?DATABASE_URL이 필요합니다}"
API_PORT="${BRICK_API_PORT:-3001}"
API="http://127.0.0.1:${API_PORT}"
BD="$API/api/plugins/brick-board"
TMP="$(mktemp -d)"
ADMIN="$TMP/admin.txt"
MEMBER="$TMP/member.txt"
PASS=0; FAIL=0

cleanup() { [[ -n "${API_PID:-}" ]] && kill "$API_PID" 2>/dev/null || true; rm -rf "$TMP"; }
trap cleanup EXIT

ok()  { PASS=$((PASS+1)); echo "  ✅ $1"; }
# CI(GitHub Actions)에서는 실패한 단언을 주석(::error::)으로도 남긴다 — 로그를 못 보는 계정도 어느 단언이 깨졌는지 볼 수 있다
bad() { FAIL=$((FAIL+1)); echo "  ❌ $1"; [[ -z "${GITHUB_ACTIONS:-}" ]] || { local m="${1//$'\n'/ }"; echo "::error title=${0##*/}::${m:0:400}"; }; }
check()    { [[ "$2" == "$3" ]] && ok "$1" || bad "$1 (기대 $3, 실제 $2)"; }
contains() { [[ "$2" == *"$3"* ]] && ok "$1" || bad "$1 (\"$3\" 없음: ${2:0:140})"; }
jq_get()   { python3 -c "import sys,json;d=json.load(sys.stdin);print(d$1)" 2>/dev/null || echo ""; }
absent()   { [[ "$2" != *"$3"* ]] && ok "$1" || bad "$1 (\"$3\" 가 있어서는 안 됨)"; }
code()     { curl -s -o /dev/null -w "%{http_code}" "$@"; }
jpost()    { curl -s -X POST "$1" -H 'content-type: application/json' --data-binary "@$2"; }
# 렌더 결과의 html 필드를 꺼낸다.
# JSON 안에서는 따옴표가 이스케이프되므로 원문에서 문자열을 찾으면 어긋난다.
render_html() { curl -s "$API/api/render/page?path=$1" | python3 -c 'import sys,json;print(json.load(sys.stdin).get("html",""))'; }

echo "▶ brick-board 게시판 스모크 테스트"

if [[ "${BRICK_SMOKE_KEEP_DB:-}" != "1" ]]; then
  node "$ROOT/scripts/reset-test-db.mjs" || exit 1
fi

export BRICK_PLUGINS_DIR="$ROOT/plugins"
export BRICK_THEMES_DIR="$ROOT/themes"
export BRICK_UPLOADS_DIR="$TMP/uploads"
export BRICK_MIGRATIONS_DIR="$ROOT/packages/database/migrations"
export BRICK_SECRET="${BRICK_SECRET:-smoke-board-secret-value}"
# 이 스위트는 캡차를 시험하지 않는다. 켜두면 회원가입·비회원 글쓰기가 막힌다.
# 캡차 자체는 smoke-security.sh 가 검증한다.
export BRICK_CAPTCHA=off

node "$ROOT/apps/api/dist/main.js" > "$TMP/api.log" 2>&1 &
API_PID=$!
for _ in $(seq 1 60); do
  curl -fsS "$API/readyz" >/dev/null 2>&1 && break
  kill -0 "$API_PID" 2>/dev/null || { echo "서버 종료:"; cat "$TMP/api.log"; exit 1; }
  sleep 1
done
# 우리가 띄운 서버와 이야기하는지 확인한다 (scripts/lib-smoke.sh 의 설명 참고)
assert_own_api "$API_PID" "$API_PORT" "$TMP/api.log"

# ── 준비: 설치 · 관리자/회원 로그인 · 플러그인 활성화 ──
printf '{"siteName":"Board","adminEmail":"admin@bd.test","adminPassword":"bdpass1234"}' > "$TMP/i.json"
jpost "$API/api/install" "$TMP/i.json" >/dev/null
printf '{"email":"admin@bd.test","password":"bdpass1234"}' > "$TMP/la.json"
curl -s -c "$ADMIN" -X POST "$API/api/auth/login" -H 'content-type: application/json' --data-binary "@$TMP/la.json" >/dev/null
printf '{"email":"member@bd.test","password":"memberpass1","agreements":{"terms":true,"privacy":true,"third_party":true},"displayName":"일반회원"}' > "$TMP/reg.json"
jpost "$API/api/register" "$TMP/reg.json" >/dev/null
printf '{"email":"member@bd.test","password":"memberpass1"}' > "$TMP/lm.json"
curl -s -c "$MEMBER" -X POST "$API/api/auth/login" -H 'content-type: application/json' --data-binary "@$TMP/lm.json" >/dev/null
contains "게시판 플러그인 활성화" "$(curl -s -b "$ADMIN" -X POST "$API/api/plugins/brick-board/activate")" '"ok":true'

echo "── 관리자 화면 (선언적 리소스)"
NAV="$(curl -s -b "$ADMIN" "$API/api/admin/nav")"
contains "게시판 리소스 등록" "$NAV" '"name":"boards"'
contains "게시글 관리 리소스 등록" "$NAV" '"name":"posts"'

echo "── 게시판 생성 · 설정 검증"
printf '{"slug":"free","title":"자유게시판","description":"환영합니다","read_role":"guest","write_role":"guest","comment_role":"guest","download_role":"guest","categories":"공지, 질문, 자유","page_size":20,"max_files":2,"write_interval":0}' > "$TMP/b1.json"
contains "공개 게시판 생성" "$(curl -s -b "$ADMIN" -X POST "$BD/admin/boards" -H 'content-type: application/json' --data-binary "@$TMP/b1.json")" '"id"'
printf '{"slug":"members","title":"회원게시판","read_role":"member","write_role":"member","download_role":"member"}' > "$TMP/b2.json"
contains "회원 전용 게시판 생성" "$(curl -s -b "$ADMIN" -X POST "$BD/admin/boards" -H 'content-type: application/json' --data-binary "@$TMP/b2.json")" '"id"'
printf '{"slug":"free","title":"중복"}' > "$TMP/bdup.json"
check "slug 중복 차단" "$(code -b "$ADMIN" -X POST "$BD/admin/boards" -H 'content-type: application/json' --data-binary "@$TMP/bdup.json")" "409"
printf '{"slug":"bad","title":"x","read_role":"superuser"}' > "$TMP/brole.json"
check "알 수 없는 권한 거부" "$(code -b "$ADMIN" -X POST "$BD/admin/boards" -H 'content-type: application/json' --data-binary "@$TMP/brole.json")" "400"
check "비관리자 게시판 생성 차단" "$(code -b "$MEMBER" -X POST "$BD/admin/boards" -H 'content-type: application/json' --data-binary "@$TMP/b1.json")" "403"

echo "── 권한: 목록 노출 · 열람 차단"
PUBLIC_LIST="$(curl -s "$BD/boards")"
contains "공개 게시판은 비로그인에 노출" "$PUBLIC_LIST" '"free"'
absent   "회원 전용은 비로그인에 감춤" "$PUBLIC_LIST" '"members"'
contains "회원에게는 회원 전용도 노출" "$(curl -s -b "$MEMBER" "$BD/boards")" '"members"'
check "비로그인 회원게시판 열람 401" "$(code "$BD/boards/members/posts")" "401"
check "회원은 열람 가능" "$(code -b "$MEMBER" "$BD/boards/members/posts")" "200"

echo "── 비회원 글쓰기"
printf '{"title":"비회원 글","content":"내용입니다","category":"질문","guestName":"손님","guestPassword":"1234"}' > "$TMP/p1.json"
P1="$(jpost "$BD/boards/free/posts" "$TMP/p1.json" | python3 -c "import sys,json;print(json.load(sys.stdin).get('id',''))")"
[[ -n "$P1" ]] && ok "비회원 글 작성" || bad "비회원 글 작성"
printf '{"title":"x","content":"y"}' > "$TMP/pn.json"
check "이름·비밀번호 없으면 거부" "$(code -X POST "$BD/boards/free/posts" -H 'content-type: application/json' --data-binary "@$TMP/pn.json")" "400"
printf '{"title":"x","content":"y","category":"없는분류","guestName":"손님","guestPassword":"1234"}' > "$TMP/pc.json"
check "없는 분류 거부" "$(code -X POST "$BD/boards/free/posts" -H 'content-type: application/json' --data-binary "@$TMP/pc.json")" "400"

# 같은 판단이 세 곳에 따로 적혀 있었다.
#
# 집행(assertCanModify)은 비회원 글을 **비밀번호로** 허용한다. 화면도 버튼을
# 보여주고 누른 뒤 비밀번호를 묻는다. 그런데 API 응답의 canModify 만 비회원 글에
# false 라고 말했다 — 읽는 화면이 없어서 아무도 몰랐고, 누가 그것을 믿고 화면을
# 만들면 비회원이 자기 글을 고칠 버튼을 잃는다. 이제 한 함수가 셋을 다 정한다.
GUEST_POST="$(curl -s "$BD/posts/$P1")"
contains "비회원 글에도 수정 버튼을 보여준다고 알린다" "$GUEST_POST" '"canModify":true'
# 그리고 실제 집행은 비밀번호를 요구한다 — 버튼만 있고 아무나 고치면 안 된다
printf '{"title":"바뀜","content":"바뀜"}' > "$TMP/nopw.json"
check "비밀번호 없이는 못 고친다" \
  "$(code -X PUT "$BD/posts/$P1" -H 'content-type: application/json' --data-binary "@$TMP/nopw.json")" "401"
printf '{"title":"바뀜","content":"바뀜","guestPassword":"9999"}' > "$TMP/badpw.json"
check "틀린 비밀번호도 못 고친다" \
  "$(code -X PUT "$BD/posts/$P1" -H 'content-type: application/json' --data-binary "@$TMP/badpw.json")" "403"

echo "── 답변형 (계층 정렬)"
printf '{"title":"첫 답변","content":"답변","replyTo":"%s"}' "$P1" > "$TMP/r1.json"
R1="$(curl -s -b "$ADMIN" -X POST "$BD/boards/free/posts" -H 'content-type: application/json' --data-binary "@$TMP/r1.json" | python3 -c "import sys,json;print(json.load(sys.stdin).get('id',''))")"
printf '{"title":"둘째 답변","content":"답변","replyTo":"%s"}' "$P1" > "$TMP/r2.json"
curl -s -b "$ADMIN" -X POST "$BD/boards/free/posts" -H 'content-type: application/json' --data-binary "@$TMP/r2.json" >/dev/null
printf '{"title":"답변의 답변","content":"재답변","replyTo":"%s"}' "$R1" > "$TMP/r3.json"
curl -s -b "$ADMIN" -X POST "$BD/boards/free/posts" -H 'content-type: application/json' --data-binary "@$TMP/r3.json" >/dev/null
ORDER="$(curl -s "$BD/boards/free/posts" | python3 -c "
import sys,json
d=json.load(sys.stdin)
print('|'.join(f\"{p['depth']}:{p['title']}\" for p in d['items']))")"
check "계층 순서가 그누보드식으로 정렬" "$ORDER" "0:비회원 글|1:첫 답변|2:답변의 답변|1:둘째 답변"

echo "── 비회원 글 수정·삭제 권한"
printf '{"title":"탈취","content":"내용"}' > "$TMP/e1.json"
check "비밀번호 없이 수정 401" "$(code -X PUT "$BD/posts/$P1" -H 'content-type: application/json' --data-binary "@$TMP/e1.json")" "401"
printf '{"title":"탈취","content":"내용","guestPassword":"9999"}' > "$TMP/e2.json"
check "틀린 비밀번호 403" "$(code -X PUT "$BD/posts/$P1" -H 'content-type: application/json' --data-binary "@$TMP/e2.json")" "403"
printf '{"title":"비회원이 수정","content":"수정됨","guestPassword":"1234"}' > "$TMP/e3.json"
contains "맞는 비밀번호로 수정" "$(curl -s -X PUT "$BD/posts/$P1" -H 'content-type: application/json' --data-binary "@$TMP/e3.json")" '"ok":true'
printf '{"title":"관리자 수정","content":"내용"}' > "$TMP/e4.json"
contains "관리자는 비밀번호 없이 수정" "$(curl -s -b "$ADMIN" -X PUT "$BD/posts/$P1" -H 'content-type: application/json' --data-binary "@$TMP/e4.json")" '"ok":true'

echo "── 비밀글"
printf '{"title":"비밀글입니다","content":"비밀 내용","isSecret":true}' > "$TMP/sec.json"
PSEC="$(curl -s -b "$MEMBER" -X POST "$BD/boards/free/posts" -H 'content-type: application/json' --data-binary "@$TMP/sec.json" | python3 -c "import sys,json;print(json.load(sys.stdin).get('id',''))")"
[[ -n "$PSEC" ]] && ok "비밀글 작성" || bad "비밀글 작성"
check "타인은 비밀글 열람 403" "$(code "$BD/posts/$PSEC")" "403"
check "작성자는 열람 가능" "$(code -b "$MEMBER" "$BD/posts/$PSEC")" "200"
check "관리자는 열람 가능" "$(code -b "$ADMIN" "$BD/posts/$PSEC")" "200"

echo "── 첨부파일"
printf '\x89PNG\r\n\x1a\n\x00\x00\x00\rIHDR\x00\x00\x00\x01\x00\x00\x00\x01\x08\x06\x00\x00\x00\x1f\x15\xc4\x89\x00\x00\x00\nIDATx\x9cc\x00\x01\x00\x00\x05\x00\x01\r\n-\xb4\x00\x00\x00\x00IEND\xaeB`\x82' > "$TMP/a.png"
cp "$TMP/a.png" "$TMP/b.png"; cp "$TMP/a.png" "$TMP/evil.php"
printf '{"title":"첨부 테스트","content":"내용"}' > "$TMP/pf.json"
PF="$(curl -s -b "$ADMIN" -X POST "$BD/boards/free/posts" -H 'content-type: application/json' --data-binary "@$TMP/pf.json" | python3 -c "import sys,json;print(json.load(sys.stdin).get('id',''))")"
contains "파일 2개 업로드" "$(curl -s -b "$ADMIN" -X POST "$BD/posts/$PF/files" -F "file=@$TMP/a.png" -F "file=@$TMP/b.png")" '"saved":2'
check "개수 제한(2) 초과 차단" "$(code -b "$ADMIN" -X POST "$BD/posts/$PF/files" -F "file=@$TMP/a.png")" "400"
# 실행 가능 형식은 하나라도 섞이면 전체를 거부하고 고아 파일을 남기지 않아야 한다
printf '{"title":"혼합 업로드","content":"내용"}' > "$TMP/pm.json"
PM="$(curl -s -b "$ADMIN" -X POST "$BD/boards/free/posts" -H 'content-type: application/json' --data-binary "@$TMP/pm.json" | python3 -c "import sys,json;print(json.load(sys.stdin).get('id',''))")"
check ".php 섞인 업로드 거부" "$(code -b "$ADMIN" -X POST "$BD/posts/$PM/files" -F "file=@$TMP/a.png" -F "file=@$TMP/evil.php")" "400"
contains "거부 시 고아 파일 없음(첨부 0)" "$(curl -s -b "$ADMIN" "$BD/posts/$PM")" '"file_count":0'

echo "── 다운로드 권한"
FID="$(curl -s "$BD/posts/$PF" | python3 -c "import sys,json;print(json.load(sys.stdin)['attachments'][0]['id'])")"
contains "다운로드 URL 발급" "$(curl -s "$BD/files/$FID")" '"url"'
contains "다운로드 카운트 증가" "$(curl -s "$BD/posts/$PF")" '"download_count":1'
absent   "응답에 비밀번호 해시 없음" "$(curl -s "$BD/posts/$P1")" "guest_password"

echo "── 추천 / 비추천"
printf '{"value":1}' > "$TMP/v1.json"
contains "추천" "$(curl -s -b "$MEMBER" -X POST "$BD/posts/$PF/vote" -H 'content-type: application/json' --data-binary "@$TMP/v1.json")" '"up":1'
contains "같은 값 재클릭은 취소" "$(curl -s -b "$MEMBER" -X POST "$BD/posts/$PF/vote" -H 'content-type: application/json' --data-binary "@$TMP/v1.json")" '"up":0'
printf '{"value":-1}' > "$TMP/v2.json"
contains "비추천으로 변경" "$(curl -s -b "$MEMBER" -X POST "$BD/posts/$PF/vote" -H 'content-type: application/json' --data-binary "@$TMP/v2.json")" '"down":1'
check "비로그인 추천 401" "$(code -X POST "$BD/posts/$PF/vote" -H 'content-type: application/json' --data-binary "@$TMP/v1.json")" "401"

echo "── 댓글"
printf '{"content":"댓글입니다","guestName":"손님","guestPassword":"1234"}' > "$TMP/c1.json"
C1="$(jpost "$BD/posts/$PF/comments" "$TMP/c1.json" | python3 -c "import sys,json;print(json.load(sys.stdin).get('id',''))")"
[[ -n "$C1" ]] && ok "비회원 댓글" || bad "비회원 댓글"
printf '{"content":"대댓글","parentId":"%s"}' "$C1" > "$TMP/c2.json"
contains "대댓글" "$(curl -s -b "$MEMBER" -X POST "$BD/posts/$PF/comments" -H 'content-type: application/json' --data-binary "@$TMP/c2.json")" '"id"'
contains "댓글 수 집계 반영" "$(curl -s "$BD/posts/$PF")" '"comment_count":2'
printf '{"content":"비밀댓글","isSecret":true}' > "$TMP/c3.json"
curl -s -b "$MEMBER" -X POST "$BD/posts/$PF/comments" -H 'content-type: application/json' --data-binary "@$TMP/c3.json" >/dev/null
contains "비밀댓글은 타인에게 가려짐" "$(curl -s "$BD/posts/$PF")" "비밀 댓글입니다."

echo "── 검색"
contains "제목 검색" "$(curl -s -G "$BD/boards/free/posts" --data-urlencode "q=첨부" --data-urlencode "in=title")" "첨부 테스트"
contains "작성자 검색" "$(curl -s -G "$BD/boards/free/posts" --data-urlencode "q=손님" --data-urlencode "in=author")" '"total"'
contains "검색 결과 없음도 정상 응답" "$(curl -s -G "$BD/boards/free/posts" --data-urlencode "q=존재하지않는단어xyz")" '"total":0'

echo "── 도배 방지"
printf '{"slug":"slow","title":"제한게시판","write_role":"member","write_interval":300}' > "$TMP/bs.json"
curl -s -b "$ADMIN" -X POST "$BD/admin/boards" -H 'content-type: application/json' --data-binary "@$TMP/bs.json" >/dev/null
printf '{"title":"첫 글","content":"내용"}' > "$TMP/s1.json"
contains "첫 글은 성공" "$(curl -s -b "$MEMBER" -X POST "$BD/boards/slow/posts" -H 'content-type: application/json' --data-binary "@$TMP/s1.json")" '"id"'
check "연속 작성 차단(429)" "$(code -b "$MEMBER" -X POST "$BD/boards/slow/posts" -H 'content-type: application/json' --data-binary "@$TMP/s1.json")" "429"
contains "관리자는 제한 없음" "$(curl -s -b "$ADMIN" -X POST "$BD/boards/slow/posts" -H 'content-type: application/json' --data-binary "@$TMP/s1.json")" '"id"'

echo "── RSS"
RSS="$(curl -s "$BD/boards/free/rss")"
contains "RSS 생성" "$RSS" "<rss version=\"2.0\">"
contains "RSS content-type" "$(curl -sI "$BD/boards/free/rss")" "application/rss+xml"
absent   "RSS에 비밀글 제외" "$RSS" "비밀글입니다"
check "비공개 게시판 RSS 차단" "$(code "$BD/boards/members/rss")" "403"

echo "── 블록 (서버 렌더 · XSS)"
BLOCKS="$(curl -s "$API/api/blocks")"
contains "게시판 블록" "$BLOCKS" "brick-board/board"
contains "게시판 목록 블록" "$BLOCKS" "brick-board/board-list"
printf '{"name":"brick-board/board","props":{"board":"free"}}' > "$TMP/blk.json"
RENDER="$(jpost "$API/api/blocks/render" "$TMP/blk.json")"
contains "목록 서버 렌더" "$RENDER" "자유게시판"
contains "분류 내비게이션" "$RENDER" "brick-cat-nav"
# 시각은 **사이트 시간대**로 찍힌다.
#
# 서버 렌더가 d.getHours() 를 쓰고 있었다 — 그것은 컨테이너의 시간대다.
# Docker 기본은 UTC 이고 이 저장소는 TZ 를 어디에도 지정하지 않으므로,
# 한국 시간 02:22 에 쓴 글이 목록에 "17:22" 로, 자정 근처면 **전날 날짜**로
# 보였다. 그래서 이 단언은 TZ 를 UTC 로 고정하고 돌려도 KST 시각이 나와야 한다.
BOARD_NOW="$(TZ=Asia/Seoul date +%H:%M)"
BOARD_PREV="$(TZ=Asia/Seoul date -v-1M +%H:%M 2>/dev/null || TZ=Asia/Seoul date -d '1 minute ago' +%H:%M)"
if [[ "$RENDER" == *">$BOARD_NOW<"* || "$RENDER" == *">$BOARD_PREV<"* ]]; then
  ok "목록의 시각이 사이트 시간대 (지금 $BOARD_NOW)"
else
  bad "목록의 시각이 사이트 시간대가 아니다 (기대 $BOARD_NOW 또는 $BOARD_PREV)"
fi
contains "답변 들여쓰기 표시" "$RENDER" "brick-reply-mark"
printf '{"title":"<script>alert(1)</script>","content":"본문","guestName":"손님","guestPassword":"1234"}' > "$TMP/xss.json"
jpost "$BD/boards/free/posts" "$TMP/xss.json" >/dev/null
RENDER2="$(jpost "$API/api/blocks/render" "$TMP/blk.json")"
contains "제목 XSS 이스케이프" "$RENDER2" "&lt;script&gt;"
absent   "raw script 태그 없음" "$RENDER2" "<script>alert(1)</script>"

echo "── 저장형 XSS 방어 (새니타이저)"
# 본문은 HTML로 렌더되므로 저장 시점에 걸러야 한다
# 속성값에 홑따옴표를 써서 JSON 이스케이프를 피한다 (겹따옴표는 printf와 JSON 양쪽에서 깨진다)
printf '{"title":"XSS 시도","content":"<p>정상</p><script>alert(1)</script><img src=x onerror=alert(1)><a href=%sjavascript:alert(1)%s>링크</a><iframe src=//evil></iframe>"}' "'" "'" > "$TMP/xss2.json"
PX="$(curl -s -b "$ADMIN" -X POST "$BD/boards/free/posts" -H 'content-type: application/json' --data-binary "@$TMP/xss2.json" | python3 -c "import sys,json;print(json.load(sys.stdin).get('id',''))")"
STORED="$(curl -s -b "$ADMIN" "$BD/posts/$PX")"
absent "script 태그 제거" "$STORED" "<script"
absent "onerror 속성 제거" "$STORED" "onerror"
absent "javascript: 링크 제거" "$STORED" "javascript:"
absent "iframe 제거" "$STORED" "<iframe"
contains "정상 서식은 유지" "$STORED" "<p>정상</p>"
# 수정 경로에도 새니타이저가 걸려야 한다 (우회 통로 방지)
printf '{"title":"수정 XSS","content":"<p>본문</p><script>alert(2)</script>"}' > "$TMP/xss3.json"
curl -s -b "$ADMIN" -X PUT "$BD/posts/$PX" -H 'content-type: application/json' --data-binary "@$TMP/xss3.json" >/dev/null
absent "수정 경로도 새니타이즈" "$(curl -s -b "$ADMIN" "$BD/posts/$PX")" "<script"
# 댓글은 서식을 아예 허용하지 않는다
printf '{"content":"<b>굵게</b>와 <script>alert(3)</script>"}' > "$TMP/cx.json"
curl -s -b "$ADMIN" -X POST "$BD/posts/$PX/comments" -H 'content-type: application/json' --data-binary "@$TMP/cx.json" >/dev/null
CMTS="$(curl -s -b "$ADMIN" "$BD/posts/$PX")"
absent "댓글에서 태그 제거" "$CMTS" "<b>굵게</b>"

echo "── 화면 렌더 (목록 · 상세 · 글쓰기)"
# 페이지 하나가 pathTail로 세 화면을 처리한다
printf '{"slug":"board/free","title":"자유게시판","status":"published","blocks":[{"block":"brick-board/board","props":{"board":"free"}}]}' > "$TMP/page.json"
curl -s -b "$ADMIN" -X POST "$API/api/pages" -H 'content-type: application/json' --data-binary "@$TMP/page.json" >/dev/null
LIST="$(render_html "board%2Ffree")"
contains "목록 화면 렌더" "$LIST" "brick-board-table"
contains "목록에 검색 폼" "$LIST" "brick-board-search"
contains "목록에 분류 내비" "$LIST" "brick-cat-nav"
# 게시판 CSS 를 위젯용과 화면용으로 나눴다 — 화면은 둘 다 싣는다(목록의 댓글 수·빈 목록은 위젯용에 있다)
contains "목록 화면은 위젯용 스타일도 싣는다 (댓글 수)" "$LIST" ".brick-cmt{color:"
contains "목록 화면의 표 스타일" "$LIST" ".brick-board-table{width:100%"
# 검색 줄의 선택·입력·버튼 높이가 38·44·34px 로 들쭉날쭉했다 — 여백만 정해 테마의 기본값이 칸마다 달리 먹었다
contains "검색 줄의 세 칸은 같은 높이" "$LIST" ".brick-board-search select,.brick-board-search input,.brick-board-search button{box-sizing:border-box;height:42px"
DETAIL="$(render_html "board%2Ffree%2F$P1")"
contains "상세 화면 렌더 (하위 경로 매칭)" "$DETAIL" "brick-post-content"
contains "상세에 댓글 영역" "$DETAIL" "brick-comments"
contains "상세에 추천 버튼" "$DETAIL" "data-vote"
WRITE="$(render_html "board%2Ffree%2Fwrite")"
contains "글쓰기 화면 렌더" "$WRITE" "brick-write-form"
contains "위지윅 에디터 툴바" "$WRITE" "brick-toolbar"
contains "에디터 본문 영역" "$WRITE" 'contenteditable="true"'
contains "비회원 이름·비밀번호 입력" "$WRITE" "guestPassword"
contains "첨부파일 입력" "$WRITE" 'type="file"'
# 상세 화면에서도 새니타이즈된 본문만 나가야 한다
DETAILX="$(render_html "board%2Ffree%2F$PX")"
absent "렌더된 상세에 script 없음" "$DETAILX" "alert(2)"

echo "── 비밀글은 서버 렌더에 본문을 담지 않는다 (캐시 유출 방지)"
SECRET_RENDER="$(render_html "board%2Ffree%2F$PSEC")"
contains "비밀글 안내 표시" "$SECRET_RENDER" "비밀글입니다"
absent   "비밀글 본문 미포함" "$SECRET_RENDER" "비밀 내용"

echo "── 렌더 캐시 정책"
# 비로그인 요청만 캐시된다 (로그인 사용자 렌더가 캐시되면 유출된다)
CACHED="$(node -e "
const pg = require('$ROOT/apps/api/node_modules/pg');
(async () => {
  const c = new pg.Client({ connectionString: process.env.DATABASE_URL });
  await c.connect();
  const { rows } = await c.query(\"SELECT key FROM cache_entries WHERE key LIKE 'render:page:%:board%'\");
  console.log(rows.map(r => r.key).join(','));
  await c.end();
})();
")"
contains "비로그인 렌더는 캐시됨" "$CACHED" ":board/free"
# 로그인 요청 후에도 캐시 항목이 늘지 않아야 한다
curl -s -b "$ADMIN" "$API/api/render/page?path=board%2Ffree" >/dev/null
CACHED2="$(node -e "
const pg = require('$ROOT/apps/api/node_modules/pg');
(async () => {
  const c = new pg.Client({ connectionString: process.env.DATABASE_URL });
  await c.connect();
  const { rows } = await c.query(\"SELECT count(*) n FROM cache_entries WHERE key LIKE 'render:page:%:board%'\");
  console.log(rows[0].n);
  await c.end();
})();
")"
CACHED1_COUNT="$(echo "$CACHED" | tr ',' '\n' | grep -c . || echo 0)"
check "로그인 요청은 캐시하지 않음" "$CACHED2" "$CACHED1_COUNT"
# 쿼리가 다르면 별도 캐시 (검색 결과가 섞이면 안 된다)
curl -s "$API/api/render/page?path=board%2Ffree&q=%EC%B2%A8%EB%B6%80" >/dev/null
QCACHE="$(node -e "
const pg = require('$ROOT/apps/api/node_modules/pg');
(async () => {
  const c = new pg.Client({ connectionString: process.env.DATABASE_URL });
  await c.connect();
  const { rows } = await c.query(\"SELECT key FROM cache_entries WHERE key LIKE 'render:page:%:board/free?%'\");
  console.log(rows.length ? 'has-query-key' : 'none');
  await c.end();
})();
")"
check "쿼리별로 캐시 분리" "$QCACHE" "has-query-key"

echo "── 목록 스킨 · 썸네일 · 이전/다음 · 일괄 작업 · 이미지 삽입 · 알림 설정 (M25)"
# JSON 한 필드 꺼내기 (jq 없이)
jf() { python3 -c "import sys,json;d=json.load(sys.stdin);print(eval('d'+sys.argv[1]))" "$1" 2>/dev/null || echo ""; }
render_html() { curl -s "$API/api/render/page?path=$1" | python3 -c "import sys,json;print(json.load(sys.stdin).get('html',''))"; }

printf '{"slug":"gal","title":"갤러리","list_style":"gallery","notify_email":"alerts@st.test","notify_comment":true,"read_role":"guest","write_role":"guest","comment_role":"guest","allow_upload":true,"write_interval":0}' > "$TMP/gal.json"
GAL_ID="$(curl -s -b "$ADMIN" -X POST "$BD/admin/boards" -H 'content-type: application/json' --data-binary "@$TMP/gal.json" | jf "['id']")"
[[ -n "$GAL_ID" ]] && ok "갤러리 게시판 생성" || bad "갤러리 게시판 생성 실패"
GALS="$(curl -s -b "$ADMIN" "$BD/admin/boards")"
contains "목록 스킨이 저장된다" "$GALS" '"list_style":"gallery"'
contains "알림 주소가 저장된다" "$GALS" '"notify_email":"alerts@st.test"'
check "잘못된 알림 주소는 400" "$(code -b "$ADMIN" -X PUT "$BD/admin/boards/$GAL_ID" -H 'content-type: application/json' \
  -d '{"slug":"gal","title":"갤러리","notify_email":"not-an-email"}')" "400"
check "모르는 스킨은 기본으로" "$(curl -s -b "$ADMIN" -X POST "$BD/admin/boards" -H 'content-type: application/json' \
  -d '{"slug":"gal2","title":"갤러리2","list_style":"fancy"}' >/dev/null; curl -s -b "$ADMIN" "$BD/admin/boards" \
  | python3 -c "import sys,json;print(next(b['list_style'] for b in json.load(sys.stdin)['items'] if b['slug']=='gal2'))")" "basic"

# 이 수트는 라우터 페이지 없이 게시판별 페이지만 만든다 — /board/gal 이 뜨려면 라우터가 필요하다
printf '{"slug":"board","title":"게시판","status":"published","blocks":[{"block":"brick-board/board","props":{}}]}' > "$TMP/router.json"
curl -s -b "$ADMIN" -X POST "$API/api/pages" -H 'content-type: application/json' --data-binary "@$TMP/router.json" -o /dev/null

# 본문 첫 이미지가 썸네일이 된다 (첨부가 없을 때).
# JSON 은 인용 heredoc 으로 쓴다 — bash 의 printf 는 \" 를 " 로 바꿔 JSON 을 깨뜨린다(zsh 는 안 그래서 놓치기 쉽다)
cat > "$TMP/gp1.json" <<'JSON'
{"title":"사진 하나","content":"<p>봄</p><img src=\"https://example.test/a.jpg\" alt=\"\">","guestName":"손님","guestPassword":"pass1234"}
JSON
GP1_RAW="$(curl -s -X POST "$BD/boards/gal/posts" -H 'content-type: application/json' --data-binary "@$TMP/gp1.json")"
GP1="$(echo "$GP1_RAW" | jf "['id']")"
cat > "$TMP/gp2.json" <<'JSON'
{"title":"사진 둘","content":"<p>글만</p>","guestName":"손님","guestPassword":"pass1234"}
JSON
GP2="$(curl -s -X POST "$BD/boards/gal/posts" -H 'content-type: application/json' --data-binary "@$TMP/gp2.json" | jf "['id']")"
cat > "$TMP/gp3.json" <<'JSON'
{"title":"사진 셋","content":"<p>x</p><img src=\"javascript:alert(1)\">","guestName":"손님","guestPassword":"pass1234"}
JSON
GP3="$(curl -s -X POST "$BD/boards/gal/posts" -H 'content-type: application/json' --data-binary "@$TMP/gp3.json" | jf "['id']")"
[[ -n "$GP1" && -n "$GP2" && -n "$GP3" ]] && ok "갤러리 글 3개 작성" || bad "갤러리 글 작성 실패 ($GP1/$GP2/$GP3) 첫 응답: ${GP1_RAW:0:200}"

GAL_HTML="$(render_html "board/gal")"
contains "갤러리 스킨으로 렌더" "$GAL_HTML" 'class="brick-board brick-list-gallery"'
contains "썸네일이 본문 첫 이미지" "$GAL_HTML" 'src="https://example.test/a.jpg"'
contains "이미지 없는 글은 자리표시" "$GAL_HTML" 'brick-thumb-empty'
absent "javascript: 는 썸네일이 되지 않는다" "$GAL_HTML" 'src="javascript:'
absent "갤러리에는 표가 없다" "$GAL_HTML" '<table class="brick-board-table"'

echo "── 블록 속성이 게시판 스킨을 덮는다 (홈엔 웹진, 목록엔 표)"
printf '{"slug":"galweb","title":"웹진시험","status":"published","blocks":[{"block":"brick-board/board","props":{"board":"gal","listStyle":"webzine"}}]}' > "$TMP/galweb.json"
curl -s -b "$ADMIN" -X POST "$API/api/pages" -H 'content-type: application/json' --data-binary "@$TMP/galweb.json" -o /dev/null
WEB_HTML="$(render_html "galweb")"
contains "웹진 스킨" "$WEB_HTML" 'brick-list-webzine'
contains "웹진은 발췌를 보여준다" "$WEB_HTML" 'brick-webzine-excerpt'
contains "고정 게시판 위젯은 페이지 제목을 가져가지 않는다" "$WEB_HTML" '<title>웹진시험 —'
contains "위젯의 게시판 이름은 h2 (페이지 h1 은 따로 있다)" "$WEB_HTML" '<h2><a href="/board/gal">갤러리</a></h2>'
absent "위젯에는 검색폼이 없다" "$WEB_HTML" 'class="brick-board-search"'

echo "── 이전글 · 다음글"
D2="$(render_html "board/gal/$GP2")"
contains "다음글(더 새 글)은 사진 셋" "$D2" 'is-next" href="/board/gal/'"$GP3"'"'
contains "이전글(더 오래된 글)은 사진 하나" "$D2" 'is-prev" href="/board/gal/'"$GP1"'"'
# 공유 미리보기(og:image) — 글을 공유하면 그 글의 첫 이미지가 떠야 한다(전에는 모든 글이 사이트 공통 이미지였다)
# 손님용 렌더는 5분 캐시된다 — DB 를 직접 고친 뒤에는 캐시가 무효화되지 않아 처음 렌더한 결과가 그대로 나온다.
# 렌더마다 다른 쿼리 값을 붙여 항상 새로 그리게 한다 (안 그러면 "없다" 검사가 캐시 덕에 헛통과한다)
og_img() { curl -s "$API/api/render/page?path=$1&_=$RANDOM$RANDOM" | python3 -c 'import sys,json,re;h=json.load(sys.stdin).get("html","");m=re.search(r"property=\"og:image\" content=\"([^\"]*)\"",h);print(m.group(1) if m else "NONE")'; }
check "글을 공유하면 그 글의 첫 이미지가 미리보기로 나간다" "$(og_img "board/gal/$GP1")" "https://example.test/a.jpg"
check "이미지 없는 글은 글 이미지를 내지 않는다" "$(og_img "board/gal/$GP2")" "NONE"
D3="$(render_html "board/gal/$GP3")"
contains "가장 새 글에는 다음글이 없다" "$D3" 'is-next is-empty'
contains "공유 막대" "$D3" 'data-share-bar'
contains "인쇄 버튼" "$D3" 'data-print'
contains "댓글 앵커(메일 링크가 가리킨다)" "$D3" 'id="comments"'

echo "── 이미지 삽입은 회원만"
printf 'PNGDATA' > "$TMP/x.png"
check "비회원 이미지 업로드는 401" "$(code -X POST "$BD/boards/gal/images" -F "files=@$TMP/x.png;type=image/png")" "401"
IMG_R="$(curl -s -b "$ADMIN" -X POST "$BD/boards/gal/images" -F "files=@$TMP/x.png;type=image/png")"
contains "회원(관리자)은 URL 을 받는다" "$IMG_R" '"url"'
check "이미지가 아닌 파일은 400" "$(printf 'x' > "$TMP/x.txt"; code -b "$ADMIN" -X POST "$BD/boards/gal/images" -F "files=@$TMP/x.txt;type=text/plain")" "400"

echo "── 글쓰기 화면: 회원에게만 이미지 버튼 · 임시저장 키"
W_GUEST="$(render_html "board/gal/write")"
absent "비회원 글쓰기에는 이미지 버튼이 없다" "$W_GUEST" '<button type="button" data-image'
contains "임시저장 키가 있다" "$W_GUEST" 'data-draft-key="brick-draft:gal:new"'
contains "복원 안내 자리" "$W_GUEST" 'data-draft-note'

echo "── 관리 일괄 작업"
OPTS="$(curl -s -b "$ADMIN" "$BD/admin/boards/options")"
contains "이동 대상 선택지에 게시판 이름" "$OPTS" '"label":"갤러리"'
FREE_ID="$(echo "$OPTS" | python3 -c "import sys,json;print(next(o['value'] for o in json.load(sys.stdin) if o['label']=='자유게시판'))" 2>/dev/null || echo "")"
[[ -n "$FREE_ID" ]] || FREE_ID="$(echo "$OPTS" | python3 -c "import sys,json;print(json.load(sys.stdin)[0]['value'])")"
check "비관리자 일괄 작업 차단" "$(code -X POST "$BD/admin/posts/bulk" -H 'content-type: application/json' -d '{"action":"delete","ids":["'"$GP2"'"]}')" "403"
NB="$(curl -s -b "$ADMIN" -X POST "$BD/admin/posts/bulk" -H 'content-type: application/json' -d '{"action":"notice-on","ids":["'"$GP1"'","'"$GP2"'"]}')"
contains "공지 지정 2건" "$NB" '"affected":2'
contains "공지가 갤러리 목록에 배지로" "$(render_html "board/gal")" 'brick-list-badge'
# 글 수가 공지를 세지 않았다 — 공지만 있는 게시판이 "0개의 글" 이라면서 공지 둘을 보여 줬다. 화면의 수 = 그 게시판의 모든 글
GAL_ALL="$(psql_q "SELECT count(*) AS n FROM board_posts p JOIN board_boards b ON b.id = p.board_id WHERE b.slug = 'gal'")"
GAL_NOTICE="$(psql_q "SELECT count(*) AS n FROM board_posts p JOIN board_boards b ON b.id = p.board_id WHERE b.slug = 'gal' AND p.is_notice")"
check "공지가 둘 있다 (아래 단언이 헛돌지 않는다)" "$GAL_NOTICE" "2"
contains "글 수에 공지도 센다 (${GAL_ALL}개)" "$(render_html "board/gal&_=$RANDOM")" ">${GAL_ALL}개의 글"
CP="$(curl -s -b "$ADMIN" -X POST "$BD/admin/posts/bulk" -H 'content-type: application/json' -d '{"action":"copy","ids":["'"$GP3"'"],"params":{"board":"'"$FREE_ID"'"}}')"
contains "복사 1건" "$CP" '"affected":1'
check "원본은 남아 있다" "$(code "$API/api/render/page?path=board/gal/$GP3")" "200"
MV="$(curl -s -b "$ADMIN" -X POST "$BD/admin/posts/bulk" -H 'content-type: application/json' -d '{"action":"move","ids":["'"$GP2"'"],"params":{"board":"'"$FREE_ID"'"}}')"
contains "이동 1건" "$MV" '"affected":1'
absent "옮긴 글은 원래 게시판에 없다" "$(render_html "board/gal")" "사진 둘"
check "대상 없는 이동은 400" "$(code -b "$ADMIN" -X POST "$BD/admin/posts/bulk" -H 'content-type: application/json' -d '{"action":"move","ids":["'"$GP1"'"],"params":{}}')" "400"
check "모르는 작업은 400" "$(code -b "$ADMIN" -X POST "$BD/admin/posts/bulk" -H 'content-type: application/json' -d '{"action":"explode","ids":["'"$GP1"'"]}')" "400"
DL="$(curl -s -b "$ADMIN" -X POST "$BD/admin/posts/bulk" -H 'content-type: application/json' -d '{"action":"delete","ids":["'"$GP1"'","'"$GP3"'"]}')"
contains "선택 삭제 2건" "$DL" '"affected":2'

echo "── 게시글 관리 목록 좁히기 (사이트에서 가장 긴 목록)"
POSTS_ALL="$(curl -s -b "$ADMIN" "$BD/admin/posts" | jq_get "['total']")"
POSTS_FREE="$(curl -s -b "$ADMIN" "$BD/admin/posts?board=$FREE_ID" | jq_get "['total']")"
[[ "$POSTS_FREE" -le "$POSTS_ALL" && "$POSTS_FREE" -gt 0 ]] \
  && ok "게시판으로 좁힌다 (전체 ${POSTS_ALL} → 자유게시판 ${POSTS_FREE})" || bad "게시판으로 좁힌다 (${POSTS_FREE}/${POSTS_ALL})"
ONE_BOARD="$(curl -s -b "$ADMIN" "$BD/admin/posts?board=$FREE_ID" | python3 -c "
import sys, json
boards = {p['board'] for p in json.load(sys.stdin)['items']}
print('yes' if len(boards) <= 1 else 'no')")"
check "한 게시판 글만 나온다" "$ONE_BOARD" "yes"
# total 과 목록이 같은 조건이어야 한다
ITEMS_FREE="$(curl -s -b "$ADMIN" "$BD/admin/posts?board=$FREE_ID" | python3 -c "import sys,json;print(len(json.load(sys.stdin)['items']))")"
[[ "$ITEMS_FREE" -le 30 && ("$ITEMS_FREE" -eq "$POSTS_FREE" || "$POSTS_FREE" -gt 30) ]] \
  && ok "총 개수와 목록이 같은 조건" || bad "총 개수와 목록이 같은 조건 (${ITEMS_FREE} vs ${POSTS_FREE})"
# 종류로도 좁힌다
ONLY_SECRET="$(curl -s -b "$ADMIN" "$BD/admin/posts?kind=secret" | python3 -c "
import sys, json
print('yes' if all(p['is_secret'] for p in json.load(sys.stdin)['items']) else 'no')")"
check "비밀글만 보기" "$ONLY_SECRET" "yes"
check "모르는 게시판 값은 전체" "$(curl -s -b "$ADMIN" "$BD/admin/posts?board=notauuid" | jq_get "['total']")" "$POSTS_ALL"
check "모르는 종류 값도 전체" "$(curl -s -b "$ADMIN" "$BD/admin/posts?kind=../etc" | jq_get "['total']")" "$POSTS_ALL"
POST_FILTERS="$(curl -s -b "$ADMIN" "$API/api/admin/resources/brick-board/posts" | python3 -c "
import sys, json
print(json.dumps([f['name'] for f in json.load(sys.stdin).get('filters', [])]))")"
contains "게시글 관리에 필터 선언" "$POST_FILTERS" '"board"'
# 이 목록은 사이트에서 가장 길다 — 인덱스 없이는 규모에서 무너진다
POSTS_PLAN="$(node -e '
  const { Client } = require("'"$ROOT"'/apps/api/node_modules/pg");
  (async () => {
    const c = new Client(process.env.DATABASE_URL); await c.connect();
    await c.query("SET enable_seqscan = off");
    const r = await c.query("EXPLAIN (FORMAT JSON) SELECT p.id FROM board_posts p ORDER BY p.created_at DESC LIMIT 30");
    console.log(JSON.stringify(r.rows[0]["QUERY PLAN"][0].Plan));
    await c.end();
  })().catch((e) => { console.error(e.message); process.exit(1); });
')"
contains "게시글 관리 목록이 인덱스를 쓴다" "$POSTS_PLAN" "board_posts_recent_idx"
check "지운 글은 404" "$(code "$BD/posts/$GP1")" "404"
contains "게시글 리소스가 일괄 작업을 선언한다" "$(curl -s -b "$ADMIN" "$API/api/admin/resources/brick-board/posts")" '"bulkActions"'

echo "── 게시판 그룹 · 그룹 권한 · 링크 필드 (M25)"
GRP="$(curl -s -b "$ADMIN" -X POST "$BD/admin/groups" -H 'content-type: application/json' -d '{"slug":"staff","title":"운영진 공간","read_role":"member","sort_order":1}')"
GID="$(echo "$GRP" | jf "['id']")"
[[ -n "$GID" ]] && ok "그룹 생성" || bad "그룹 생성 실패 ($GRP)"
check "그룹 slug 중복은 409" "$(code -b "$ADMIN" -X POST "$BD/admin/groups" -H 'content-type: application/json' -d '{"slug":"staff","title":"x"}')" "409"
check "비관리자 그룹 생성 차단" "$(code -X POST "$BD/admin/groups" -H 'content-type: application/json' -d '{"slug":"g2","title":"x"}')" "403"
contains "그룹 선택지" "$(curl -s -b "$ADMIN" "$BD/admin/groups/options")" '"label":"운영진 공간"'
# 공개(guest) 게시판 gal 을 회원 그룹에 넣으면 비회원은 못 읽는다 — 그룹 권한이 더 엄격
curl -s -b "$ADMIN" -X PUT "$BD/admin/boards/$GAL_ID" -H 'content-type: application/json' \
  -d '{"slug":"gal","title":"갤러리","list_style":"gallery","read_role":"guest","write_role":"guest","comment_role":"guest","allow_upload":true,"write_interval":0,"group_id":"'"$GID"'"}' -o /dev/null
check "그룹 권한(회원)이 게시판 권한(누구나)보다 세다 — 비회원 401" "$(code "$BD/boards/gal/posts")" "401"
check "회원은 읽는다" "$(code -b "$ADMIN" "$BD/boards/gal/posts")" "200"
absent "비회원 공개 목록에서 감춰진다" "$(curl -s "$BD/boards")" '"slug":"gal"'
contains "회원 목록에는 그룹 이름과 함께" "$(curl -s -b "$ADMIN" "$BD/boards")" '"group_title":"운영진 공간"'
IDX_GUEST="$(render_html "board")"
absent "/board 목록에서도 비회원에게 감춘다" "$IDX_GUEST" 'href="/board/gal"'
contains "그룹이 있으면 소제목으로 묶인다(회원 화면은 로그인 렌더라 API 로 본다)" "$(curl -s -b "$ADMIN" "$BD/boards")" '"group_slug":"staff"'
# /sitemap.xml 은 조각 목록(색인)이다 — 글 주소는 조각에 있다. 전에는 색인만 봐서 이 검사가 늘 통과했다
SM_IDX="$(curl -s "$API/sitemap.xml")"
SM_ALL="$SM_IDX"
for u in $(echo "$SM_IDX" | grep -o '<loc>[^<]*</loc>' | sed -E 's#</?loc>##g; s#^https?://[^/]+##'); do SM_ALL="$SM_ALL$(curl -s "$API$u")"; done
contains "사이트맵 조각에 공개 게시판 글이 실린다 (대조군)" "$SM_ALL" "/board/free/$P1"
absent "사이트맵은 그룹 권한도 본다" "$SM_ALL" "/board/gal/"
check "그룹 삭제" "$(code -b "$ADMIN" -X DELETE "$BD/admin/groups/$GID")" "200"
check "그룹을 지워도 게시판은 남고 다시 공개된다" "$(code "$BD/boards/gal/posts")" "200"
# 사이트맵 이미지 — 구글 이미지 검색이 <image:image> 로 글의 사진을 찾는다
SMP1="$(curl -s -X POST "$BD/boards/free/posts" -H 'content-type: application/json' -d '{"title":"사이트맵 사진 글","content":"<p>봄</p><img src=\"https://example.test/sm.jpg\" alt=\"\">","guestName":"손님","guestPassword":"pass1234"}' | jf "['id']")"
SMP2="$(curl -s -X POST "$BD/boards/free/posts" -H 'content-type: application/json' -d '{"title":"사이트맵 글만","content":"<p>글만</p>","guestName":"손님","guestPassword":"pass1234"}' | jf "['id']")"
check "사이트맵에 글의 첫 이미지가 함께 실린다" "$(sitemap_images_of "/board/free/$SMP1")" "https://example.test/sm.jpg"
check "이미지 없는 글은 이미지를 싣지 않는다" "$(sitemap_images_of "/board/free/$SMP2")" ""
# 저장을 통과했더라도(옛 데이터·다른 경로) 공개 통로에서 걸러져야 한다 — DB 에 직접 심는다.
# (본문 정화가 javascript: 를 먼저 지워서 위의 글로는 이 통로가 시험되지 않는다)
for HOSTILE in '//evil.test/x.jpg' 'javascript:alert(1)' "/a'||chr(1)||'b.jpg"; do
  psql_q "UPDATE board_posts SET thumb_url = '$HOSTILE' WHERE id='$SMP2'" >/dev/null
  check "저장된 위험 썸네일은 공유 이미지로 내지 않는다 ($HOSTILE)" "$(og_img "board/free/$SMP2")" "NONE"
  check "사이트맵에도 싣지 않는다 ($HOSTILE)" "$(sitemap_images_of "/board/free/$SMP2")" ""
done
psql_q "UPDATE board_posts SET thumb_url = 'HTTPS://cdn.example/Up.jpg' WHERE id='$SMP2'" >/dev/null
check "HTTPS:// (대문자)도 깨지지 않고 그대로 나간다" "$(og_img "board/free/$SMP2")" "HTTPS://cdn.example/Up.jpg"
check "사이트맵도 같다" "$(sitemap_images_of "/board/free/$SMP2")" "HTTPS://cdn.example/Up.jpg"
contains "이미지 이름공간을 밝힌다" "$(sitemap_all)" 'xmlns:image="http://www.google.com/schemas/sitemap-image/1.1"'

cat > "$TMP/lk.json" <<'JSON'
{"title":"링크 있는 글","content":"<p>참고</p>","links":["https://example.test/ref","javascript:alert(1)"],"guestName":"손님","guestPassword":"pass1234"}
JSON
check "javascript: 링크는 거부(400)" "$(code -X POST "$BD/boards/gal/posts" -H 'content-type: application/json' --data-binary "@$TMP/lk.json")" "400"
cat > "$TMP/lk2.json" <<'JSON'
{"title":"링크 있는 글","content":"<p>참고</p>","links":["https://example.test/ref","https://example.test/two","https://example.test/three"],"guestName":"손님","guestPassword":"pass1234"}
JSON
LK="$(curl -s -X POST "$BD/boards/gal/posts" -H 'content-type: application/json' --data-binary "@$TMP/lk2.json" | jf "['id']")"
[[ -n "$LK" ]] && ok "링크 2개 글 작성" || bad "링크 글 작성 실패"
LKH="$(render_html "board/gal/$LK")"
contains "상세에 링크 목록" "$LKH" 'class="brick-post-links"'
contains "링크는 새 창 + nofollow" "$LKH" 'href="https://example.test/ref" target="_blank" rel="nofollow noopener"'
absent "세 번째 링크는 잘린다(최대 2개)" "$LKH" "example.test/three"
contains "수정 화면에 기존 링크가 채워진다" "$(render_html "board/gal/$LK/edit")" 'name="link1" placeholder="https://" value="https://example.test/ref"'

echo "── 삭제 (첨부 정리)"
check "비관리자 관리 목록 차단" "$(code -b "$MEMBER" "$BD/admin/posts")" "403"
contains "관리자 글 목록" "$(curl -s -b "$ADMIN" "$BD/admin/posts")" '"total"'
contains "글 삭제" "$(curl -s -b "$ADMIN" -X DELETE "$BD/posts/$PF")" '"ok":true'
check "삭제된 글은 404" "$(code "$BD/posts/$PF")" "404"

echo
echo "── 이미지 첨부도 줄여서 저장한다 (첨부는 본문 아래에 그대로 보인다)"
node -e '
const sharp = require("'"$ROOT"'/apps/api/node_modules/sharp");
const w=3000,h=2000, buf=Buffer.alloc(w*h*3);
for (let y=0;y<h;y++) for (let x=0;x<w;x++){const i=(y*w+x)*3;buf[i]=(x*255/w)|0;buf[i+1]=90;buf[i+2]=(y*255/h)|0;}
sharp(buf,{raw:{width:w,height:h,channels:3}}).withExif({IFD0:{Make:"Brick"}}).jpeg({quality:95}).toFile(process.argv[1]);
' "$TMP/attach.jpg" 2>/dev/null || echo "(sharp 없음 — 건너뜁니다)"
if [[ -f "$TMP/attach.jpg" ]]; then
  ORIG_BYTES=$(wc -c < "$TMP/attach.jpg")
  # 글은 JSON 으로 만들고 첨부는 별도 멀티파트 호출이다 (POST /posts/:id/files)
  printf '{"title":"사진 첨부","content":"첨부 시험"}' > "$TMP/ap.json"
  AP="$(curl -s -b "$ADMIN" -X POST "$BD/boards/free/posts" -H 'content-type: application/json' \
    --data-binary "@$TMP/ap.json" | python3 -c "import sys,json;print(json.load(sys.stdin).get('id',''))" 2>/dev/null)"
  [[ -n "$AP" ]] && ok "이미지 첨부용 글 작성" || bad "이미지 첨부용 글 작성"
  contains "이미지 첨부 업로드" "$(curl -s -b "$ADMIN" -X POST "$BD/posts/$AP/files" -F "files=@$TMP/attach.jpg;type=image/jpeg")" '"saved":1'
  SAVED="$(node -e "
const pg = require('$ROOT/apps/api/node_modules/pg');
(async () => {
  const c = new pg.Client({ connectionString: process.env.DATABASE_URL });
  await c.connect();
  const { rows } = await c.query('SELECT size FROM board_attachments WHERE post_id = \$1::uuid LIMIT 1', ['$AP']);
  console.log(rows[0] ? rows[0].size : '');
  await c.end();
})();
")"
  [[ -n "$SAVED" && "$SAVED" -lt "$ORIG_BYTES" ]] && ok "첨부 이미지가 줄어든다 ($ORIG_BYTES → $SAVED)" || bad "첨부 이미지가 줄어든다 ($ORIG_BYTES → ${SAVED:-없음})"
  TH="$(node -e "
const pg = require('$ROOT/apps/api/node_modules/pg');
(async () => {
  const c = new pg.Client({ connectionString: process.env.DATABASE_URL });
  await c.connect();
  const { rows } = await c.query('SELECT thumb_url FROM board_posts WHERE id = \$1::uuid', ['$AP']);
  console.log(rows[0] ? rows[0].thumb_url : '');
  await c.end();
})();
")"
  contains "목록 썸네일이 원본이 아닌 400px WebP 를 가리킨다" "$TH" "-thumb.webp"
  check "썸네일이 서빙된다" "$(code "$API$TH")" "200"
  # 갤러리 게시판에 같은 사진을 첨부해 목록 HTML 이 썸네일을 쓰는지 본다
  printf '{"title":"갤러리 사진","content":"본문"}' > "$TMP/gp.json"
  GAP="$(curl -s -b "$ADMIN" -X POST "$BD/boards/gal/posts" -H 'content-type: application/json' --data-binary "@$TMP/gp.json" | python3 -c "import sys,json;print(json.load(sys.stdin).get('id',''))" 2>/dev/null)"
  curl -s -b "$ADMIN" -X POST "$BD/posts/$GAP/files" -F "files=@$TMP/attach.jpg;type=image/jpeg" -o /dev/null
  GAL_HTML="$(render_html "board/gal")"
  contains "갤러리 목록이 썸네일을 그린다" "$GAL_HTML" '-thumb.webp" alt="" loading="lazy"'
  contains "서버 썸네일에는 치수를 적는다 (CLS)" "$GAL_HTML" '-thumb.webp" alt="" loading="lazy" decoding="async" width="400" height="400"'
  # 업그레이드 상황: thumb_key 를 비우고 thumb_url 을 원본으로 되돌린 뒤 백필이 고치는지
  node -e "
const pg = require('$ROOT/apps/api/node_modules/pg');
(async () => {
  const c = new pg.Client({ connectionString: process.env.DATABASE_URL });
  await c.connect();
  await c.query(\"UPDATE board_attachments SET thumb_key = NULL WHERE post_id = \$1::uuid\", ['$GAP']);
  await c.query(\"UPDATE board_posts p SET thumb_url = '/uploads/' || a.storage_key FROM board_attachments a WHERE a.post_id = p.id AND p.id = \$1::uuid\", ['$GAP']);
  await c.end();
})();
"
  BFB="$(BRICK_UPLOADS_DIR="$TMP/uploads" node "$ROOT/apps/api/dist/backfill-thumbs.js" 2>&1)"
  contains "백필이 게시판 첨부 썸네일도 만든다" "$BFB" "첨부 attach.jpg"
  TH2="$(node -e "
const pg = require('$ROOT/apps/api/node_modules/pg');
(async () => {
  const c = new pg.Client({ connectionString: process.env.DATABASE_URL });
  await c.connect();
  const { rows } = await c.query('SELECT thumb_url FROM board_posts WHERE id = \$1::uuid', ['$GAP']);
  console.log(rows[0] ? rows[0].thumb_url : '');
  await c.end();
})();
")"
  contains "백필 뒤 옛 글의 목록 썸네일도 WebP 로 바뀐다" "$TH2" "-thumb.webp"
  # 에디터가 넣는 data-thumb — 새니타이저를 통과하고 목록 썸네일이 그것을 쓴다. 위험한 스킴은 버린다
  thumb_of() { node -e "
const pg = require('$ROOT/apps/api/node_modules/pg');
(async () => {
  const c = new pg.Client({ connectionString: process.env.DATABASE_URL });
  await c.connect();
  const { rows } = await c.query('SELECT thumb_url, content FROM board_posts WHERE id = \$1::uuid', [process.argv[1]]);
  console.log(rows[0] ? rows[0].thumb_url + '|' + rows[0].content : '');
  await c.end();
})();
" "$1"; }
  cat > "$TMP/it.json" <<'JSON'
{"title":"인라인 썸네일","content":"<p>x</p><img src=\"/uploads/a.jpg\" data-thumb=\"/uploads/a-thumb.webp\" width=\"800\" height=\"600\" loading=\"lazy\" onerror=\"alert(1)\" />"}
JSON
  IT_RAW="$(curl -s -b "$ADMIN" -X POST "$BD/boards/gal/posts" -H 'content-type: application/json' --data-binary "@$TMP/it.json")"
  IT_ID="$(echo "$IT_RAW" | jf "['id']")"
  [[ -n "$IT_ID" ]] && ok "인라인 이미지 글 작성" || bad "인라인 이미지 글 작성 (${IT_RAW:0:200})"
  IT=""; [[ -n "$IT_ID" ]] && IT="$(thumb_of "$IT_ID")"
  contains "data-thumb·치수·lazy 는 새니타이저를 통과한다" "$IT" 'data-thumb="/uploads/a-thumb.webp" width="800" height="600" loading="lazy"'
  absent "onerror 는 걷어낸다" "$IT" "onerror"
  contains "인라인 이미지 글의 목록 썸네일은 data-thumb" "$IT" '/uploads/a-thumb.webp|'
  cat > "$TMP/it2.json" <<'JSON'
{"title":"나쁜 썸네일","content":"<img src=\"/uploads/b.jpg\" data-thumb=\"javascript:alert(1)\" />"}
JSON
  IT2_RAW="$(curl -s -b "$ADMIN" -X POST "$BD/boards/gal/posts" -H 'content-type: application/json' --data-binary "@$TMP/it2.json")"
  IT2_ID="$(echo "$IT2_RAW" | jf "['id']")"
  [[ -n "$IT2_ID" ]] && ok "나쁜 썸네일 글 작성" || bad "나쁜 썸네일 글 작성 (${IT2_RAW:0:200})"
  IT2=""; [[ -n "$IT2_ID" ]] && IT2="$(thumb_of "$IT2_ID")"
  absent "javascript: data-thumb 는 버린다" "$IT2" "data-thumb"
  contains "그때 썸네일은 원본 src" "$IT2" '/uploads/b.jpg|'
fi

echo "── 회원이 스크랩한 글에 닿는가"
# 담아두는 기능만 있고 볼 화면이 없으면 스크랩 버튼은 아무 일도 하지 않는 것과 같다.
# 페이지를 만들지 않고 확인한다 — 플러그인이 선언한 화면이 그대로 열려야 한다.
contains "회원 메뉴에 나온다" "$(curl -s "$API/api/member/menu")" '"path":"/scraps"'
SCRAP_PAGE="$(curl -s "$API/api/render/page?path=scraps" | /usr/bin/python3 -c 'import sys,json;print(json.load(sys.stdin).get("html",""))')"
contains "페이지 없이도 화면이 열린다" "$SCRAP_PAGE" "brick-scraps"
contains "제목이 붙는다" "$SCRAP_PAGE" "내 스크랩"

echo "── 관리 글 목록 검색 (사이트에서 가장 긴 목록이다)"
# 스팸 한 건이나 신고받은 글 하나를 찾으려고 수십 쪽을 넘기지 않게 한다
urlenc() { /usr/bin/python3 -c "import sys,urllib.parse;print(urllib.parse.quote(sys.argv[1]))" "$1"; }
FOUND="$(curl -s -b "$ADMIN" "$API/api/plugins/brick-board/admin/posts?q=$(urlenc '첫 글')")"
contains "제목으로 찾는다" "$FOUND" '"title"'
check "없는 말은 0건" \
  "$(curl -s -b "$ADMIN" "$API/api/plugins/brick-board/admin/posts?q=$(urlenc 'zzz없는제목')" | jq_get "['total']")" "0"
check "%% 는 와일드카드가 아니다" \
  "$(curl -s -b "$ADMIN" "$API/api/plugins/brick-board/admin/posts?q=%25" | jq_get "['total']")" "0"
contains "관리 선언에 검색칸이 있다" \
  "$(curl -s -b "$ADMIN" "$API/api/admin/resources/brick-board/posts")" '"searchable"'

echo "── 여분 필드 (게시판마다 정하는 추가 입력칸)"
#
# 그누보드의 wr_1~wr_10 에 해당한다. 연락처·지역·학번처럼 본문이 아닌 항목을
# 따로 받는 자리다 — 옮겨 오는 사이트의 데이터가 실제로 거기 들어 있다.
EX_BOARD="$(curl -s -b "$ADMIN" "$BD/admin/boards" | python3 -c "
import sys,json
print(next(b['id'] for b in json.load(sys.stdin)['items'] if b['slug'] == 'free'))")"
printf '{"slug":"free","title":"자유게시판","read_role":"guest","write_role":"guest","comment_role":"guest","download_role":"guest","categories":"공지, 질문, 자유","page_size":20,"max_files":2,"write_interval":0,"extra_fields":"연락처\\n지역"}' > "$TMP/bx.json"
contains "여분 필드 설정" \
  "$(curl -s -b "$ADMIN" -X PUT "$BD/admin/boards/$EX_BOARD" -H 'content-type: application/json' --data-binary "@$TMP/bx.json")" '"ok":true'
EXL="$(curl -s -b "$ADMIN" "$BD/admin/boards")"
contains "관리 목록은 줄 문자열로 돌려준다 (이름에 쉼표가 들어가므로)" "$EXL" '"extra_fields":"연락처\n지역"'

printf '{"title":"여분 필드 글","content":"<p>본문</p>","guestName":"손님","guestPassword":"pw12345","extra":{"f1":"010-9999-8888","f2":"부산","f9":"정의 밖"}}' > "$TMP/px.json"
PXR="$(curl -s -X POST "$BD/boards/free/posts" -H 'content-type: application/json' --data-binary "@$TMP/px.json")"
PX="$(echo "$PXR" | jq_get "['id']")"
[[ -n "$PX" ]] && ok "여분 필드가 있는 글 작성" || bad "여분 필드가 있는 글 작성 ($PXR)"
PXD="$(curl -s "$BD/posts/$PX")"
contains "첫 칸 값이 저장된다" "$PXD" "010-9999-8888"
contains "둘째 칸도" "$PXD" "부산"
# 화면이 무엇을 보내든 게시판이 정의한 칸만 저장한다 — 임의 키를 받으면 저장소가 된다
absent "정의 밖의 칸은 버린다" "$PXD" "정의 밖"

PXH="$(curl -s "$API/api/render/page?path=board%2Ffree%2F$PX" | python3 -c "import sys,json;print(json.load(sys.stdin).get('html',''))")"
contains "손님 화면에 칸 이름이 나온다" "$PXH" "연락처"
contains "값도 나온다" "$PXH" "010-9999-8888"
# 값이 없는 칸까지 그리면 글마다 빈 표가 붙는다
absent "값 없는 칸은 그리지 않는다" "$PXH" "<dt>지역</dt><dd></dd>"

echo "── 조회수 — 화면으로 읽어도 올라간다 (글 화면이 열린 뒤 브라우저가 알린다)"
vc() { psql_q "SELECT view_count FROM board_posts WHERE id='$1'"; }
# 화면을 서버에서 그리는 것만으로는 세지 않는다 — 비회원 화면은 캐시되고 크롤러는 스크립트를 돌리지 않는다
printf '{"title":"조회수 시험 글","content":"<p>본문</p>","guestName":"손님","guestPassword":"pw12345"}' > "$TMP/vw.json"
VW="$(curl -s -X POST "$BD/boards/free/posts" -H 'content-type: application/json' --data-binary "@$TMP/vw.json" | jq_get "['id']")"
[[ -n "$VW" ]] && ok "(전제) 조회수를 시험할 글" || bad "(전제) 조회수를 시험할 글"
VC0="$(vc "$VW")"
curl -s "$API/api/render/page?path=board%2Ffree%2F$VW&_=$RANDOM" >/dev/null
check "글 화면을 그리는 것만으로는 세지 않는다" "$(vc "$VW")" "$VC0"
contains "화면에 조회수 알림 호출이 들어 있다 (이게 없으면 조회수는 영원히 0)" "$(curl -s "$API/api/render/page?path=board%2Ffree%2F$VW&_=$RANDOM" | python3 -c "import sys,json;print(json.load(sys.stdin).get('html',''))")" "/view'"
V1="$(curl -s -X POST "$BD/posts/$VW/view")"
contains "글 화면이 열리면 센다" "$V1" '"counted":true'
check "조회수가 하나 오른다" "$(( $(vc "$VW") - VC0 ))" "1"
check "알림이 지금의 조회수를 돌려준다 (화면의 숫자를 고친다)" "$(echo "$V1" | jq_get "['viewCount']")" "$(vc "$VW")"
V2="$(curl -s -X POST "$BD/posts/$VW/view")"
contains "같은 사람이 새로고침해도 한 번만" "$V2" '"counted":false'
check "세지 않아도 지금의 조회수는 알려준다" "$(echo "$V2" | jq_get "['viewCount']")" "$(vc "$VW")"
contains "화면의 조회수는 알림으로 고칠 수 있게 표시돼 있다" "$(curl -s "$API/api/render/page?path=board%2Ffree%2F$VW&_=$RANDOM" | python3 -c "import sys,json;print(json.load(sys.stdin).get('html',''))")" "<span data-views>"
check "그래서 조회수는 그대로" "$(( $(vc "$VW") - VC0 ))" "1"
# 글쓴이 본인은 세지 않고, 읽을 수 없는 사람(비회원 → 회원의 비밀글)은 세지 않는다
VS0="$(vc "$PSEC")"
contains "글쓴이 본인은 세지 않는다" "$(curl -s -b "$MEMBER" -X POST "$BD/posts/$PSEC/view")" '"counted":false'
check "읽을 수 없는 사람의 호출은 거절된다" "$(code -X POST "$BD/posts/$PSEC/view")" "403"
check "그 글의 조회수는 그대로" "$(vc "$PSEC")" "$VS0"
check "없는 글은 404" "$(code -X POST "$BD/posts/00000000-0000-0000-0000-000000000000/view")" "404"

printf '{"title":"여분 필드 글","content":"<p>고친 본문</p>","guestPassword":"pw12345"}' > "$TMP/pxe.json"
curl -s -X PUT "$BD/posts/$PX" -H 'content-type: application/json' --data-binary "@$TMP/pxe.json" >/dev/null
contains "여분 필드를 보내지 않은 수정이 값을 지우지 않는다" "$(curl -s "$BD/posts/$PX")" "010-9999-8888"
# 여분 필드를 쓰지 않는 게시판에는 폼에 아무것도 늘어나지 않는다
absent "안 쓰는 게시판의 글쓰기에는 칸이 없다" \
  "$(curl -s -b "$MEMBER" "$API/api/render/page?path=board%2Fmembers&write=1" | python3 -c "import sys,json;print(json.load(sys.stdin).get('html',''))")" \
  'name="extra.'

echo "── 비회원 비밀번호를 쏟아부어도 사이트가 멈추지 않고, 대입은 막힌다"
# 비회원 글·비밀글은 비밀번호 하나로 열린다(흔히 숫자 네 자리). 검증은 scrypt 인데
# **동기(scryptSync)** 라서 한 번에 약 70ms 동안 이벤트 루프 전체가 멈췄다 — 로그인도
# 필요 없이 틀린 비밀번호를 초당 열다섯 번만 보내면 게시판만이 아니라 사이트의 모든
# 요청이 서지 않는다. 그리고 시도 횟수 제한이 없어 네 자리는 대입으로 열린다.
# 이 절은 같은 IP 에서 틀린 비밀번호를 대량으로 보내므로 맨 끝에 둔다.
printf '{"title":"대입 시험 글","content":"본문입니다","category":"질문","guestName":"손님","guestPassword":"4821"}' > "$TMP/bf.json"
BFP="$(jpost "$BD/boards/free/posts" "$TMP/bf.json" | python3 -c "import sys,json;print(json.load(sys.stdin).get('id',''))")"
[[ -n "$BFP" ]] && ok "대입 시험용 비회원 글" || bad "대입 시험용 비회원 글"
BF_PIDS=()
for i in $(seq 1 20); do
  printf '{"title":"x","content":"y","guestPassword":"%04d"}' "$i" > "$TMP/bf-$i.json"
done
for i in $(seq 1 20); do
  # 줄바꿈을 붙인다 — 없으면 스무 개가 한 줄로 이어져 "몇 줄에 429 가 있나" 가 1 이 된다
  curl -s -o "$TMP/bf-$i.out" -w '%{http_code}\n' -X PUT "$BD/posts/$BFP" -H 'content-type: application/json' \
    --data-binary "@$TMP/bf-$i.json" > "$TMP/bf-$i.code" &
  BF_PIDS+=($!)
done
# 대입이 쏟아지는 동안 **관계없는** 요청이 제때 답하는가
sleep 0.1
HZ_MS="$(curl -s -o /dev/null -w '%{time_total}' "$API/healthz" | python3 -c "import sys;print(int(float(sys.stdin.read())*1000))")"
wait "${BF_PIDS[@]}"
# 문턱은 넉넉하다(요청 제한까지 사라지면 1.6초가 걸렸다). 동기 검증 자체는 아래 탐침이
# 직접 잰다 — 요청 제한이 켜져 있으면 검증이 다섯 번만 일어나 여기서는 문턱 근처(약 300ms)라
# 잡는 장치로 믿을 수 없다(역검증에서 그랬다).
[[ "$HZ_MS" -lt 800 ]] && ok "대입이 쏟아지는 동안에도 사이트가 답한다 (${HZ_MS}ms)" || bad "대입이 쏟아지는 동안 사이트가 멈췄다 (${HZ_MS}ms)"
LAG="$(node "$ROOT/scripts/guest-hash-probe.mjs" | sed 's/maxLagMs=//')"
[[ "$LAG" -lt 100 ]] && ok "비밀번호 검증이 이벤트 루프를 막지 않는다 (검증 10건 동안 최대 지연 ${LAG}ms)" \
  || bad "비밀번호 검증이 이벤트 루프를 막는다 (최대 지연 ${LAG}ms — 동기 scrypt?)"
LIMITED="$(cat "$TMP"/bf-*.code | grep -c 429 || true)"
# 동시에 쏟아져도 대상별 한도(5)만큼만 시험한다 — 실패를 검증 **뒤에** 세면 동시 요청이 모두
# 검증을 기다리는 동안 아무것도 세어지지 않아 전부 통과한다(처음 구현이 그랬다: 0건)
check "동시에 쏟아져도 다섯 번만 시험하고 나머지는 막는다" "$LIMITED" "15"
printf '{"title":"x","content":"y","guestPassword":"4821"}' > "$TMP/bf-right.json"
check "잠긴 동안은 맞는 비밀번호도 시험할 수 없다 (아니면 대입이 계속된다)" \
  "$(code -X PUT "$BD/posts/$BFP" -H 'content-type: application/json' --data-binary "@$TMP/bf-right.json")" "429"


echo "── 게시판 관리자 (이 게시판만 맡긴 회원 — 그누보드 bo_admin)"
for u in mod writer third; do
  printf '{"email":"%s@bd.test","password":"memberpass1","agreements":{"terms":true,"privacy":true},"displayName":"%s"}' "$u" "$u" > "$TMP/reg-$u.json"
  jpost "$API/api/register" "$TMP/reg-$u.json" >/dev/null
  printf '{"email":"%s@bd.test","password":"memberpass1"}' "$u" > "$TMP/l-$u.json"
  curl -s -c "$TMP/$u.txt" -X POST "$API/api/auth/login" -H 'content-type: application/json' --data-binary "@$TMP/l-$u.json" >/dev/null
done
MOD="$TMP/mod.txt"; WRITER="$TMP/writer.txt"; THIRD="$TMP/third.txt"
club_body() { printf '{"slug":"club","title":"동호회","read_role":"member","write_role":"member","comment_role":"member","download_role":"member","write_interval":0%s}' "$1"; }
R="$(curl -s -b "$ADMIN" -w ' %{http_code}' -X POST "$BD/admin/boards" -H 'content-type: application/json' -d "$(club_body ',"moderators":"nobody@bd.test"')")"
[[ "$R" == *" 400" && "$R" == *"nobody@bd.test"* ]] && ok "없는 회원은 무엇이 틀렸는지 말하고 거절" || bad "없는 회원 지정 (${R:0:160})"
CLUB_ID="$(curl -s -b "$ADMIN" -X POST "$BD/admin/boards" -H 'content-type: application/json' -d "$(club_body ',"moderators":"MOD@bd.test"')" | python3 -c "import sys,json;print(json.load(sys.stdin).get('id',''))")"
[[ -n "$CLUB_ID" ]] && ok "게시판 관리자를 지정해 게시판을 만든다 (이메일 대소문자 무시)" || bad "게시판 관리자 지정"
mods_of() { curl -s -b "$ADMIN" "$BD/admin/boards" | python3 -c "import sys,json; print(next((b.get('moderators') or '' for b in json.load(sys.stdin)['items'] if b['slug']=='club'), 'NONE'))"; }
check "관리 화면에 지정된 관리자가 보인다" "$(mods_of)" "mod@bd.test"
wpost() {  # wpost <쿠키> <게시판> <제목> [비밀] → 글 id
  local body; body="$(printf '{"title":"%s","content":"<p>본문</p>","isSecret":%s}' "$3" "${4:-false}")"
  curl -s -b "$1" -X POST "$BD/boards/$2/posts" -H 'content-type: application/json' -d "$body" | python3 -c "import sys,json;print(json.load(sys.stdin).get('id',''))"
}
CP1="$(wpost "$WRITER" club "회원의 글")"
CP2="$(wpost "$WRITER" club "회원의 비밀글" true)"
FP1="$(wpost "$WRITER" free "자유게시판의 회원 글")"
CC1="$(curl -s -b "$WRITER" -X POST "$BD/posts/$CP1/comments" -H 'content-type: application/json' -d '{"content":"회원의 댓글"}' | python3 -c "import sys,json;print(json.load(sys.stdin).get('id',''))")"
[[ -n "$CP1" && -n "$CP2" && -n "$FP1" && -n "$CC1" ]] && ok "다른 회원이 글·비밀글·댓글을 쓴다" || bad "준비 ($CP1/$CP2/$FP1/$CC1)"
check "게시판 관리자는 그 게시판의 비밀글을 읽는다" "$(code -b "$MOD" "$BD/posts/$CP2")" "200"
check "다른 회원은 못 읽는다" "$(code -b "$MEMBER" "$BD/posts/$CP2")" "403"
EDIT="$(printf '{"title":"관리자가 고친 제목","content":"<p>고침</p>"}')"
check "게시판 관리자는 그 게시판의 남의 글을 고친다" "$(code -b "$MOD" -X PUT "$BD/posts/$CP1" -H 'content-type: application/json' -d "$EDIT")" "200"
check "다른 회원은 못 고친다" "$(code -b "$MEMBER" -X PUT "$BD/posts/$CP1" -H 'content-type: application/json' -d "$EDIT")" "403"
check "게시판 관리자는 그 게시판의 남의 댓글을 지운다" "$(code -b "$MOD" -X DELETE "$BD/comments/$CC1")" "200"
check "다른 게시판에서는 관리자가 아니다 (남의 글을 못 고친다)" "$(code -b "$MOD" -X PUT "$BD/posts/$FP1" -H 'content-type: application/json' -d "$EDIT")" "403"
NOTICE="$(printf '{"title":"관리자 공지","content":"<p>공지</p>","isNotice":true}')"
MN="$(curl -s -b "$MOD" -X POST "$BD/boards/club/posts" -H 'content-type: application/json' -d "$NOTICE" | python3 -c "import sys,json;print(json.load(sys.stdin).get('id',''))")"
check "게시판 관리자는 공지를 올린다" "$(curl -s -b "$MOD" "$BD/posts/$MN" | python3 -c "import sys,json;print(json.load(sys.stdin)['post'].get('is_notice'))")" "True"
MEMBER_NOTICE="$(curl -s -b "$WRITER" -X POST "$BD/boards/club/posts" -H 'content-type: application/json' -d "$NOTICE" | python3 -c "import sys,json;print(json.load(sys.stdin).get('id',''))")"
check "일반 회원의 공지 표시는 무시된다" "$(curl -s -b "$WRITER" "$BD/posts/$MEMBER_NOTICE" | python3 -c "import sys,json;print(json.load(sys.stdin)['post'].get('is_notice'))")" "False"
check "관리 화면(게시판 설정)에는 닿지 않는다" "$(code -b "$MOD" "$BD/admin/boards")" "403"
# 비밀글의 첨부 — 읽을 수 없는 사람은 첨부 주소를 알아도 받지 못한다(읽기와 같은 규칙: 작성자·게시판 관리자·운영진)
curl -s -o /dev/null -b "$WRITER" -X POST "$BD/posts/$CP2/files" -F "file=@$TMP/a.png"
SFID="$(curl -s -b "$WRITER" "$BD/posts/$CP2" | python3 -c "import sys,json;print(json.load(sys.stdin)['attachments'][0]['id'])" 2>/dev/null)"
[[ -n "$SFID" ]] && ok "비밀글에 첨부를 단다" || bad "비밀글 첨부 준비"
check "비밀글의 첨부는 다른 회원이 받지 못한다 (주소를 알아도)" "$(code -b "$MEMBER" "$BD/files/$SFID")" "403"
check "작성자는 받는다" "$(code -b "$WRITER" "$BD/files/$SFID")" "200"
check "게시판 관리자도 받는다" "$(code -b "$MOD" "$BD/files/$SFID")" "200"
# 글 하나에 닿는 행동(댓글·추천·스크랩)도 읽기와 같은 규칙 — 전에는 읽지 못하는 비밀글에 댓글을 달고(작성자에게 알림까지)
# 추천 수를 바꾸고 스크랩 목록에 제목을 담았다
SC='{"content":"몰래 단 댓글"}'
check "읽지 못하는 비밀글에는 댓글을 달지 못한다" "$(code -b "$MEMBER" -X POST "$BD/posts/$CP2/comments" -H 'content-type: application/json' -d "$SC")" "403"
check "추천도 못 한다" "$(code -b "$MEMBER" -X POST "$BD/posts/$CP2/vote" -H 'content-type: application/json' -d '{"value":1}')" "403"
check "스크랩도 못 한다" "$(code -b "$MEMBER" -X POST "$BD/posts/$CP2/scrap")" "403"
check "그 글의 추천 수는 그대로다" "$(curl -s -b "$WRITER" "$BD/posts/$CP2" | python3 -c "import sys,json;print(json.load(sys.stdin)['post'].get('up_count'))")" "0"
contains "작성자는 자기 비밀글에 댓글을 단다" "$(curl -s -b "$WRITER" -X POST "$BD/posts/$CP2/comments" -H 'content-type: application/json' -d '{"content":"작성자 댓글"}')" '"id"'
contains "게시판 관리자도 단다" "$(curl -s -b "$MOD" -X POST "$BD/posts/$CP2/comments" -H 'content-type: application/json' -d '{"content":"관리자 답변"}')" '"id"'
contains "게시판 관리자는 추천도 한다" "$(curl -s -b "$MOD" -X POST "$BD/posts/$CP2/vote" -H 'content-type: application/json' -d '{"value":1}')" '"up":1'
# 비회원 비밀글은 비밀번호로 — 읽기와 같다
GSP="$(curl -s -X POST "$BD/boards/free/posts" -H 'content-type: application/json' -d '{"title":"비회원 비밀글","content":"<p>x</p>","isSecret":true,"guestName":"손님","guestPassword":"gs12345"}' | python3 -c "import sys,json;print(json.load(sys.stdin).get('id',''))")"
GC='{"content":"비회원 댓글","guestName":"손님","guestPassword":"gs12345"}'
check "비회원 비밀글에 비밀번호 없이 댓글을 달지 못한다" "$(code -X POST "$BD/posts/$GSP/comments" -H 'content-type: application/json' -d "$GC")" "403"
contains "비밀번호를 대면 단다" "$(curl -s -X POST "$BD/posts/$GSP/comments?pw=gs12345" -H 'content-type: application/json' -d "$GC")" '"id"'
# 게시판 읽기 권한 — 추천은 이것마저 보지 않았다
printf '{"slug":"staffonly","title":"운영진 전용","read_role":"manager","write_role":"manager","comment_role":"manager","write_interval":0}' > "$TMP/staff.json"
curl -s -o /dev/null -b "$ADMIN" -X POST "$BD/admin/boards" -H 'content-type: application/json' --data-binary "@$TMP/staff.json"
STP="$(wpost "$ADMIN" staffonly "운영진 글")"
[[ -n "$STP" ]] && ok "운영진 전용 게시판에 글을 쓴다" || bad "운영진 전용 게시판 준비"
check "읽을 수 없는 게시판의 글은 추천하지 못한다" "$(code -b "$MEMBER" -X POST "$BD/posts/$STP/vote" -H 'content-type: application/json' -d '{"value":1}')" "403"
# 비밀댓글은 글쓴이에게 하는 말이다 — 원글 작성자와 (비밀 답글이면) 부모 댓글 작성자도 읽는다. 전에는 댓글 작성자와 운영진만 읽었다
SQ="$(curl -s -b "$MEMBER" -X POST "$BD/posts/$CP1/comments" -H 'content-type: application/json' -d '{"content":"비밀 질문 0101","isSecret":true}' | python3 -c "import sys,json;print(json.load(sys.stdin).get('id',''))")"
SA_BODY="$(printf '{"content":"비밀 답변 7777","isSecret":true,"parentId":"%s"}' "$SQ")"
SA="$(curl -s -b "$WRITER" -X POST "$BD/posts/$CP1/comments" -H 'content-type: application/json' -d "$SA_BODY" | python3 -c "import sys,json;print(json.load(sys.stdin).get('id',''))")"
[[ -n "$SQ" && -n "$SA" ]] && ok "비밀 질문과 비밀 답글을 단다" || bad "비밀댓글 준비 ($SQ/$SA)"
contains "원글 작성자는 자기 글의 비밀댓글을 읽는다" "$(curl -s -b "$WRITER" "$BD/posts/$CP1")" "비밀 질문 0101"
contains "화면에서도 읽는다 (API 와 같은 규칙)" "$(curl -s -b "$WRITER" "$API/api/render/page?path=board/club/$CP1")" "비밀 질문 0101"
contains "질문한 사람은 비밀 답글을 읽는다" "$(curl -s -b "$MEMBER" "$BD/posts/$CP1")" "비밀 답변 7777"
contains "게시판 관리자도 읽는다" "$(curl -s -b "$MOD" "$BD/posts/$CP1")" "비밀 답변 7777"
R="$(curl -s -b "$THIRD" "$BD/posts/$CP1")"
[[ "$R" == *'"id":"'"$SQ"'"'* && "$R" != *"비밀 질문 0101"* && "$R" != *"비밀 답변 7777"* ]] && ok "다른 회원에게는 둘 다 가려진다" || bad "다른 회원의 비밀댓글 (${R:0:160})"
R="$(curl -s -b "$THIRD" "$API/api/render/page?path=board/club/$CP1")"
[[ "$R" == *"data-id=\\\"$SQ\\\""* && "$R" != *"비밀 질문 0101"* && "$R" != *"비밀 답변 7777"* ]] && ok "화면에서도 가려진다" || bad "다른 회원의 화면 (${R:0:160})"
# 답글이 달린 댓글을 지우면 — 전에는 CASCADE 가 남이 단 답글까지 지웠고 댓글 수는 하나만 줄었다
CP3="$(wpost "$WRITER" club "댓글 삭제 시험")"
ccmt() {  # ccmt <쿠키> <내용> [부모] → 댓글 id
  local body; body="$(printf '{"content":"%s","parentId":%s}' "$2" "${3:-null}")"
  curl -s -b "$1" -X POST "$BD/posts/$CP3/comments" -H 'content-type: application/json' -d "$body" | python3 -c "import sys,json;print(json.load(sys.stdin).get('id',''))"
}
cstate() {  # 댓글 수 | 댓글마다 내용
  curl -s -b "$WRITER" "$BD/posts/$CP3" | python3 -c "import sys,json;d=json.load(sys.stdin);print(str(d['post']['comment_count'])+'|'+','.join(c['content'] for c in d['comments']))"
}
K1="$(ccmt "$MEMBER" "질문 하나")"; K2="$(ccmt "$WRITER" "글쓴이 답" "\"$K1\"")"; K3="$(ccmt "$MEMBER" "고맙습니다" "\"$K2\"")"
[[ -n "$K1" && -n "$K2" && -n "$K3" ]] && ok "댓글·답글·답글의 답글을 단다" || bad "댓글 사슬 준비 ($K1/$K2/$K3)"
check "지울 수 있다" "$(code -b "$MEMBER" -X DELETE "$BD/comments/$K1")" "200"
check "남이 단 답글은 남고, 지운 댓글은 자리만 남는다 (댓글 수는 실제와 같다)" "$(cstate)" "2|삭제된 댓글입니다.,글쓴이 답,고맙습니다"
check "지운 자리에는 작성자가 남지 않는다" "$(curl -s -b "$WRITER" "$BD/posts/$CP3" | K="$K1" python3 -c "import sys,json,os;c=next(c for c in json.load(sys.stdin)['comments'] if c['id']==os.environ['K']);print(repr(c['author_name'])+' '+repr(c['author_id']))")" "'' None"
R="$(curl -s -b "$THIRD" "$API/api/render/page?path=board/club/$CP3")"
[[ "$R" == *"삭제된 댓글입니다."* && "$R" == *"글쓴이 답"* && "$R" != *"질문 하나"* ]] && ok "화면에도 자리와 답글이 보인다" || bad "지운 댓글 화면 (${R:0:160})"
RB="$(printf '{"content":"x","parentId":"%s"}' "$K1")"
check "지운 자리에는 답글을 달 수 없다" "$(code -b "$THIRD" -X POST "$BD/posts/$CP3/comments" -H 'content-type: application/json' -d "$RB")" "404"
check "지운 댓글을 다시 지우면 없는 댓글이다" "$(code -b "$MEMBER" -X DELETE "$BD/comments/$K1")" "404"
check "가운데 답글을 지워도 아래 답글은 남는다" "$(code -b "$WRITER" -X DELETE "$BD/comments/$K2"; echo; cstate)" "$(printf '200\n1|삭제된 댓글입니다.,삭제된 댓글입니다.,고맙습니다')"
check "마지막 답글을 지우면 위의 빈 자리도 함께 사라진다" "$(code -b "$MEMBER" -X DELETE "$BD/comments/$K3"; echo; cstate)" "$(printf '200\n0|')"
# 탈퇴하며 글을 지워도 — 남이 단 답글은 남고, 댓글 수는 줄어든다(전에는 줄지 않았다)
T1="$(ccmt "$THIRD" "떠날 사람의 댓글")"; ccmt "$WRITER" "남는 답글" "\"$T1\"" >/dev/null; ccmt "$THIRD" "떠날 사람의 다른 댓글" >/dev/null
contains "탈퇴 (글도 지운다)" "$(curl -s -b "$THIRD" -X POST "$API/api/me/withdraw" -H 'content-type: application/json' -d '{"password":"memberpass1","deletePosts":true}')" '"ok":true'
check "남이 단 답글은 남고 댓글 수가 맞다" "$(cstate)" "1|삭제된 댓글입니다.,남는 답글"
# 비밀글의 답변글 — 비밀글로 문의하고 운영진이 답하면 질문한 사람이 그 답을 읽는다(그누보드 bbs/board.php 와 같다).
# 전에는 답변글의 작성자·운영진만 읽어 질문자가 답을 못 봤고, 읽지 못하는 비밀글에도 누구나 답할 수 있었다
pid() { python3 -c "import sys,json;print(json.load(sys.stdin).get('id',''))"; }
RQ="$(printf '{"title":"비밀 문의의 답","content":"<p>답변 본문 4242</p>","replyTo":"%s","isSecret":false}' "$CP2")"
check "읽지 못하는 비밀글에는 답변하지 못한다" "$(code -b "$MEMBER" -X POST "$BD/boards/club/posts" -H 'content-type: application/json' -d "$RQ")" "403"
RA_ID="$(curl -s -b "$MOD" -X POST "$BD/boards/club/posts" -H 'content-type: application/json' -d "$RQ" | pid)"
[[ -n "$RA_ID" ]] && ok "게시판 관리자는 답한다" || bad "비밀글 답변 준비"
check "비밀글의 답은 비밀글로 남는다 (체크를 풀어 보내도)" "$(curl -s -b "$MOD" "$BD/posts/$RA_ID" | python3 -c "import sys,json;print(json.load(sys.stdin)['post'].get('is_secret'))")" "True"
check "질문한 사람(원글 작성자)은 비밀 답변글을 읽는다" "$(code -b "$WRITER" "$BD/posts/$RA_ID")" "200"
contains "화면에서도 읽는다" "$(curl -s -b "$WRITER" "$API/api/render/page?path=board/club/$RA_ID")" "답변 본문 4242"
contains "답변글에 댓글도 단다 (같은 관문)" "$(curl -s -b "$WRITER" -X POST "$BD/posts/$RA_ID/comments" -H 'content-type: application/json' -d '{"content":"감사합니다"}')" '"id"'
check "다른 회원은 못 읽는다" "$(code -b "$MEMBER" "$BD/posts/$RA_ID")" "403"
absent "다른 회원의 화면에는 본문이 없다" "$(curl -s -b "$MEMBER" "$API/api/render/page?path=board/club/$RA_ID")" "답변 본문 4242"
# 비회원 비밀글 — 운영진만 답하고, 원글의 비밀번호로 답을 읽는다
GQ="$(printf '{"title":"비회원 문의의 답","content":"<p>x</p>","replyTo":"%s"}' "$GSP")"
check "비회원 비밀글에는 운영진만 답한다" "$(code -b "$MEMBER" -X POST "$BD/boards/free/posts" -H 'content-type: application/json' -d "$GQ")" "403"
GR="$(curl -s -b "$ADMIN" -X POST "$BD/boards/free/posts" -H 'content-type: application/json' -d "$GQ" | pid)"
[[ -n "$GR" ]] && ok "운영진은 답한다" || bad "비회원 비밀글 답변 준비"
check "원글의 비밀번호로 답변글을 읽는다" "$(code "$BD/posts/$GR?pw=gs12345")" "200"
check "비밀번호가 없으면 못 읽는다" "$(code "$BD/posts/$GR")" "403"
check "틀린 비밀번호로도 못 읽는다" "$(code "$BD/posts/$GR?pw=wrong999")" "403"
# 원글 비밀번호의 시도 횟수는 원글 몫이다 — 답변글마다 새 몫이 생기면 답변이 많을수록 원글 비밀번호를 더 많이 대입할 수 있다
LOCK=""; for i in 1 2 3 4 5 6; do LOCK="$(code "$BD/posts/$GSP?pw=wrong-$i")"; done
check "원글에서 계속 틀리면 잠긴다 (여섯 번째는 429)" "$LOCK" "429"
check "잠긴 동안은 답변글로 맞는 비밀번호를 대도 열리지 않는다 (원글 몫을 나눠 쓴다)" "$(code "$BD/posts/$GR?pw=gs12345")" "429"
# 답변 양식은 그 게시판의 글만 — 전에는 다른 게시판(운영진 전용 포함) 글의 제목을 "원글" 로 보여 줬다
FORM() { curl -s -b "$MEMBER" "$API/api/render/page?path=board/free/write&replyTo=$1"; }
absent "답변 양식은 다른 게시판의 글 제목을 보여 주지 않는다" "$(FORM "$STP")" "운영진 글"
contains "같은 게시판의 글이면 보여 준다 (대조)" "$(FORM "$FP1")" "자유게시판의 회원 글"
# 답변글이 달린 글은 작성자가 지우지 못한다 — 답변글이 원글 없이 남는다(그누보드 bbs/delete.php 와 같다)
RP() { printf '{"title":"%s","content":"<p>답</p>","replyTo":"%s"}' "$1" "$2"; }
DP1="$(wpost "$WRITER" club "답변이 달릴 글")"
DR1="$(curl -s -b "$MEMBER" -X POST "$BD/boards/club/posts" -H 'content-type: application/json' -d "$(RP "다른 회원의 답" "$DP1")" | pid)"
[[ -n "$DP1" && -n "$DR1" ]] && ok "다른 회원이 답변글을 단다" || bad "답변글 준비 ($DP1/$DR1)"
R="$(curl -s -b "$WRITER" -w ' %{http_code}' -X DELETE "$BD/posts/$DP1")"
[[ "$R" == *" 409" && "$R" == *"답변글부터"* ]] && ok "답변글이 달린 글은 작성자가 지우지 못하고 이유를 말한다" || bad "답변글 달린 글 삭제 (${R:0:160})"
DR2="$(curl -s -b "$WRITER" -X POST "$BD/boards/club/posts" -H 'content-type: application/json' -d "$(RP "내가 단 답" "$DP1")" | pid)"
check "형제 답변글이 있어도 아래에 답이 없는 답변글은 지운다" "$(code -b "$WRITER" -X DELETE "$BD/posts/$DR2")" "200"
check "답변글이 지워지면 원글도 지운다" "$(code -b "$MEMBER" -X DELETE "$BD/posts/$DR1"; echo; code -b "$WRITER" -X DELETE "$BD/posts/$DP1")" "$(printf '200\n200')"
# 가운데 답글 — 그 글 아래에 답글이 있으면 지우지 못한다 (하위 경로만 본다: 뿌리 글은 모든 답글이 아래라 이 갈래를 시험하지 못한다)
MT0="$(wpost "$WRITER" club "중간 답글 시험")"
MT1="$(curl -s -b "$MEMBER" -X POST "$BD/boards/club/posts" -H 'content-type: application/json' -d "$(RP "중간 답글" "$MT0")" | pid)"
MT2="$(curl -s -b "$WRITER" -X POST "$BD/boards/club/posts" -H 'content-type: application/json' -d "$(RP "그 아래 답글" "$MT1")" | pid)"
[[ -n "$MT0" && -n "$MT1" && -n "$MT2" ]] && ok "원글 → 답글 → 답글의 답글" || bad "답글 사슬 준비 ($MT0/$MT1/$MT2)"
check "가운데 답글은 그 아래에 답글이 있으면 작성자가 지우지 못한다" "$(code -b "$MEMBER" -X DELETE "$BD/posts/$MT1")" "409"
check "맨 아래 답글은 지운다" "$(code -b "$WRITER" -X DELETE "$BD/posts/$MT2")" "200"
check "그러면 가운데 답글도 지운다" "$(code -b "$MEMBER" -X DELETE "$BD/posts/$MT1")" "200"
DP2="$(wpost "$WRITER" club "운영진이 지울 글")"
curl -s -o /dev/null -b "$MEMBER" -X POST "$BD/boards/club/posts" -H 'content-type: application/json' -d "$(RP "답" "$DP2")"
check "운영진(게시판 관리자)은 답변글이 달린 글도 지운다" "$(code -b "$MOD" -X DELETE "$BD/posts/$DP2")" "200"
# 다른 사람의 댓글이 한도 이상 달린 글 (그누보드 bo_count_delete · bo_count_modify)
check "한도를 저장한다" "$(code -b "$ADMIN" -X PUT "$BD/admin/boards/$CLUB_ID" -H 'content-type: application/json' -d "$(club_body ',"count_delete":2,"count_modify":1')"; echo; curl -s -b "$ADMIN" "$BD/admin/boards" | python3 -c "import sys,json;b=next(b for b in json.load(sys.stdin)['items'] if b['slug']=='club');print(b['count_delete'],b['count_modify'])")" "$(printf '200\n2 1')"
LP="$(wpost "$WRITER" club "토론이 달릴 글")"
curl -s -o /dev/null -b "$WRITER" -X POST "$BD/posts/$LP/comments" -H 'content-type: application/json' -d '{"content":"내 댓글은 세지 않는다"}'
check "자기 댓글만 있으면 고친다" "$(code -b "$WRITER" -X PUT "$BD/posts/$LP" -H 'content-type: application/json' -d "$EDIT")" "200"
curl -s -o /dev/null -b "$MEMBER" -X POST "$BD/posts/$LP/comments" -H 'content-type: application/json' -d '{"content":"첫 의견"}'
check "다른 사람의 댓글이 한도에 닿으면 고치지 못한다" "$(code -b "$WRITER" -X PUT "$BD/posts/$LP" -H 'content-type: application/json' -d "$EDIT")" "409"
# 거절될 단추는 그리지 않는다 — API 가 미리 알리고 화면이 그것을 따른다 (누르면 409 인 단추가 보이던 것)
flags() { curl -s -b "$WRITER" "$BD/posts/$LP" | python3 -c "import sys,json;p=json.load(sys.stdin);print(p['canModify'],p['canEdit'],p['canDelete'])"; }
check "수정 한도에 닿으면 API 가 미리 알린다 (권한은 있고 수정만 막힘)" "$(flags)" "True False True"
# 응답의 html 은 JSON 안에서 따옴표가 이스케이프된다 — 디코드해서 본다 (삭제 단추의 "있다" 가 수정 링크 "없다" 의 대조군이다)
lpage() { curl -s -b "$WRITER" "$API/api/render/page?path=board/club/$LP" | python3 -c 'import sys,json;print(json.load(sys.stdin).get("html",""))'; }
LPH="$(lpage)"
absent "화면도 수정 링크를 그리지 않는다" "$LPH" "/$LP/edit\""
contains "삭제 단추는 아직 그린다" "$LPH" '<button type="button" data-delete-post>'
curl -s -o /dev/null -b "$MOD" -X POST "$BD/posts/$LP/comments" -H 'content-type: application/json' -d '{"content":"둘째 의견"}'
check "삭제 한도에도 닿으면 삭제도 알린다" "$(flags)" "True False False"
absent "화면도 삭제 단추를 그리지 않는다" "$(lpage)" '<button type="button" data-delete-post>'
R="$(curl -s -b "$WRITER" -w ' %{http_code}' -X DELETE "$BD/posts/$LP")"
[[ "$R" == *" 409" && "$R" == *"2개 이상"* ]] && ok "지우기 한도에 닿으면 지우지 못하고 이유를 말한다" || bad "댓글 한도 삭제 (${R:0:160})"
check "게시판 관리자는 고치고 지운다" "$(code -b "$MOD" -X PUT "$BD/posts/$LP" -H 'content-type: application/json' -d "$EDIT"; echo; code -b "$MOD" -X DELETE "$BD/posts/$LP")" "$(printf '200\n200')"
curl -s -o /dev/null -b "$ADMIN" -X PUT "$BD/admin/boards/$CLUB_ID" -H 'content-type: application/json' -d "$(club_body '')"
# 삭제 단추의 data-delete-post 는 화면 스크립트에도 들어 있어(선택자) 단추가 있는지 가리지 못한다 — 그 글의 수정 링크로 본다
contains "화면에도 수정 단추가 보인다 (집행과 같은 규칙)" "$(curl -s -b "$MOD" "$API/api/render/page?path=board/club/$CP1")" "/$CP1/edit\\\""
absent "다른 회원의 화면에는 없다" "$(curl -s -b "$MEMBER" "$API/api/render/page?path=board/club/$CP1")" "/$CP1/edit\\\""
check "설정을 다시 저장할 때 관리자 칸을 보내지 않으면 그대로 둔다" \
  "$(code -b "$ADMIN" -X PUT "$BD/admin/boards/$CLUB_ID" -H 'content-type: application/json' -d "$(club_body '')"; echo; mods_of)" "$(printf '200\nmod@bd.test')"
check "비우면 해제된다" "$(code -b "$ADMIN" -X PUT "$BD/admin/boards/$CLUB_ID" -H 'content-type: application/json' -d "$(club_body ',"moderators":""')"; echo; mods_of)" "$(printf '200\n')"
check "해제되면 남의 글을 못 고친다" "$(code -b "$MOD" -X PUT "$BD/posts/$CP1" -H 'content-type: application/json' -d "$EDIT")" "403"
curl -s -o /dev/null -b "$ADMIN" -X PUT "$BD/admin/boards/$CLUB_ID" -H 'content-type: application/json' -d "$(club_body ',"moderators":"mod@bd.test"')"
contains "탈퇴" "$(curl -s -b "$MOD" -X POST "$API/api/me/withdraw" -H 'content-type: application/json' -d '{"password":"memberpass1","deletePosts":false}')" '"ok":true'
check "탈퇴하면 게시판 관리자 지정도 풀린다" "$(mods_of)" ""

echo "── 회원 레벨별 게시판 권한 (그누보드 mb_level · bo_*_level)"
# 레벨 2(가입) 회원은 읽지 못하고, 운영자가 3 으로 올리면 열린다 — "등업" 운영. 역할만으로는 할 수 없었다
lv_board() { printf '{"slug":"%s","title":"등업 게시판","read_role":"member","write_role":"member","comment_role":"member","download_role":"member","write_interval":0%s}' "$1" "$2"; }
LVB_ID="$(curl -s -b "$ADMIN" -X POST "$BD/admin/boards" -H 'content-type: application/json' -d "$(lv_board lvbrd ',"read_level":"3","write_level":"4","comment_level":"3","download_level":"5"')" | python3 -c "import sys,json;print(json.load(sys.stdin).get('id',''))")"
[[ -n "$LVB_ID" ]] && ok "레벨을 정해 게시판을 만든다" || bad "레벨 게시판 생성"
check "관리 화면에 레벨이 그대로 (선택지와 같은 글자)" \
  "$(curl -s -b "$ADMIN" "$BD/admin/boards" | python3 -c "import sys,json;b=next(b for b in json.load(sys.stdin)['items'] if b['slug']=='lvbrd');print('/'.join(b[k] for k in ['read_level','write_level','comment_level','download_level']))")" "3/4/3/5"
check "레벨은 2~10 (11 은 거절)" "$(code -b "$ADMIN" -X POST "$BD/admin/boards" -H 'content-type: application/json' -d "$(lv_board lvbad ',"read_level":"11"')")" "400"
curl -s -o /dev/null -b "$ADMIN" -X POST "$BD/admin/boards" -H 'content-type: application/json' -d '{"slug":"lvguest","title":"누구나","read_role":"guest","read_level":"3","write_interval":0}'
check "권한이 '누구나' 면 레벨을 남기지 않는다 (비회원은 통과하고 회원만 막히는 모순)" "$(psql_q "SELECT coalesce(read_level::text,'없음') AS x FROM board_boards WHERE slug='lvguest'")" "없음"
# 관리자가 글 하나를 써 둔다 (운영진은 레벨과 상관없다)
LVP="$(curl -s -b "$ADMIN" -X POST "$BD/boards/lvbrd/posts" -H 'content-type: application/json' -d '{"title":"등업자료 Lvzq7","content":"<p>레벨 본문</p>"}' | python3 -c "import sys,json;print(json.load(sys.stdin).get('id',''))")"
[[ -n "$LVP" ]] && ok "운영진은 레벨과 상관없이 쓴다" || bad "운영진 글쓰기"
R="$(curl -s -b "$MEMBER" -w ' %{http_code}' "$BD/boards/lvbrd/posts")"
[[ "$R" == *" 403" && "$R" == *"레벨 3"* ]] && ok "레벨 2 회원은 읽지 못하고, 몇 레벨이 필요한지 듣는다" || bad "레벨 2 읽기 (${R:0:200})"
check "글 하나도 열리지 않는다" "$(code -b "$MEMBER" "$BD/posts/$LVP")" "403"
check "게시판 목록에서 감춘다" "$(curl -s -b "$MEMBER" "$BD/boards" | python3 -c "import sys,json;print(any(b['slug']=='lvbrd' for b in json.load(sys.stdin)))")" "False"
# 게시판 화면 그대로 — 주소(pathTail)로 연다. props 로 끼운 위젯은 검색 폼(쓰기 단추가 있는 곳)을 그리지 않는다
printf '{"name":"brick-board/board","props":{},"pathTail":"lvbrd"}' > "$TMP/lvblk.json"
write_btns() { curl -s -b "$1" -X POST "$API/api/blocks/render" -H 'content-type: application/json' --data-binary "@$TMP/lvblk.json" | grep -o 'class=\\"brick-write-btn\\"' | wc -l | tr -d ' '; }
check "운영진 화면에는 쓰기 단추가 있다 (아래 '없다' 의 대조)" "$(write_btns "$ADMIN")" "1"
contains "화면은 내용을 그리지 않고 필요한 레벨을 적는다" "$(curl -s -b "$MEMBER" -X POST "$API/api/blocks/render" -H 'content-type: application/json' --data-binary "@$TMP/lvblk.json")" "레벨 3 이상 회원만 열람"
check "통합검색에 나오지 않는다" "$(curl -s -b "$MEMBER" -G "$API/api/search" --data-urlencode "q=Lvzq7" | grep -c "등업자료")" "0"
# 운영자가 레벨을 올린다 — 관리자 → 회원
MEMBER_ID="$(psql_q "SELECT id FROM users WHERE email='member@bd.test'")"
check "회원 레벨은 1~10 (0 은 거절)" "$(code -b "$ADMIN" -X PUT "$API/api/users/$MEMBER_ID" -H 'content-type: application/json' -d '{"level":0}')" "400"
check "레벨 3 으로 올린다" "$(code -b "$ADMIN" -X PUT "$API/api/users/$MEMBER_ID" -H 'content-type: application/json' -d '{"level":3}')" "200"
check "감사 기록에 남는다 (레벨 2 → 3)" "$(psql_q "SELECT count(*) FROM audit_logs WHERE action='user.level_change' AND summary LIKE '%레벨 2 → 3%'")" "1"
check "다시 로그인하지 않아도 바로 읽는다" "$(code -b "$MEMBER" "$BD/posts/$LVP")" "200"
check "게시판 목록에 나온다" "$(curl -s -b "$MEMBER" "$BD/boards" | python3 -c "import sys,json;print(any(b['slug']=='lvbrd' for b in json.load(sys.stdin)))")" "True"
check "통합검색에도 나온다" "$(curl -s -b "$MEMBER" -G "$API/api/search" --data-urlencode "q=Lvzq7" | grep -c "등업자료")" "1"
check "댓글(레벨 3)은 단다" "$(code -b "$MEMBER" -X POST "$BD/posts/$LVP/comments" -H 'content-type: application/json' -d '{"content":"레벨 댓글"}')" "200"
R="$(curl -s -b "$MEMBER" -w ' %{http_code}' -X POST "$BD/boards/lvbrd/posts" -H 'content-type: application/json' -d '{"title":"쓰기","content":"<p>x</p>"}')"
[[ "$R" == *" 403" && "$R" == *"레벨 4"* ]] && ok "쓰기(레벨 4)는 아직 — 필요한 레벨을 말한다" || bad "레벨 3 쓰기 (${R:0:200})"
# 단추는 class="brick-write-btn" 인 링크다(CSS 안의 같은 이름은 세지 않는다)
check "레벨 3 회원에게는 쓰기 단추를 그리지 않는다 (누를 수 있는데 거절되는 단추)" "$(write_btns "$MEMBER")" "0"
curl -s -o /dev/null -b "$ADMIN" -X PUT "$API/api/users/$MEMBER_ID" -H 'content-type: application/json' -d '{"level":4}'
check "레벨 4 가 되면 쓴다" "$(code -b "$MEMBER" -X POST "$BD/boards/lvbrd/posts" -H 'content-type: application/json' -d '{"title":"쓰기","content":"<p>x</p>"}')" "200"
check "관리 회원 목록에 레벨이 보인다" "$(psql_q "SELECT level FROM users WHERE email='member@bd.test'")" "4"
# 끝 — 뒤 절이 기본 레벨을 전제할 수 있다
curl -s -o /dev/null -b "$ADMIN" -X PUT "$API/api/users/$MEMBER_ID" -H 'content-type: application/json' -d '{"level":2}'

echo "── 가입 레벨 (그누보드 cf_register_level) — 가입 승인 운영"
check "가입 레벨은 1~9 (10 은 거절)" "$(code -b "$ADMIN" -X PUT "$API/api/settings" -H 'content-type: application/json' -d '{"member.register_level":"10"}')" "400"
check "숫자가 아니면 거절" "$(code -b "$ADMIN" -X PUT "$API/api/settings" -H 'content-type: application/json' -d '{"member.register_level":"abc"}')" "400"
check "가입 레벨을 1 로" "$(code -b "$ADMIN" -X PUT "$API/api/settings" -H 'content-type: application/json' -d '{"member.register_level":"1"}')" "200"
printf '{"email":"newbie@bd.test","password":"memberpass1","agreements":{"terms":true,"privacy":true},"displayName":"새내기"}' > "$TMP/reg-nb.json"
jpost "$API/api/register" "$TMP/reg-nb.json" >/dev/null
check "새 회원은 레벨 1 로 만들어진다" "$(psql_q "SELECT level FROM users WHERE email='newbie@bd.test'")" "1"
printf '{"email":"newbie@bd.test","password":"memberpass1"}' > "$TMP/l-nb.json"
NEWBIE="$TMP/newbie.txt"
curl -s -c "$NEWBIE" -X POST "$API/api/auth/login" -H 'content-type: application/json' --data-binary "@$TMP/l-nb.json" >/dev/null
# 레벨 칸을 비운 회원 게시판 — "모든 회원" 은 레벨 2 이상이다(그누보드와 같다)
curl -s -o /dev/null -b "$ADMIN" -X POST "$BD/admin/boards" -H 'content-type: application/json' \
  -d '{"slug":"lvmem","title":"회원 게시판","read_role":"member","write_role":"member","comment_role":"member","download_role":"member","write_interval":0}'
NBP="$(curl -s -b "$ADMIN" -X POST "$BD/boards/lvmem/posts" -H 'content-type: application/json' -d '{"title":"회원공지 Nbq4","content":"<p>회원만</p>"}' | python3 -c "import sys,json;print(json.load(sys.stdin).get('id',''))")"
R="$(curl -s -b "$NEWBIE" -w ' %{http_code}' "$BD/boards/lvmem/posts")"
[[ "$R" == *" 403" && "$R" == *"레벨 2"* ]] && ok "승인 전(레벨 1) 회원은 회원 게시판을 열지 못하고, 레벨 2 가 필요하다고 듣는다" || bad "레벨 1 회원 읽기 (${R:0:200})"
check "글 하나도 열리지 않는다" "$(code -b "$NEWBIE" "$BD/posts/$NBP")" "403"
check "게시판 목록에서 감춘다" "$(curl -s -b "$NEWBIE" "$BD/boards" | python3 -c "import sys,json;print(any(b['slug']=='lvmem' for b in json.load(sys.stdin)))")" "False"
check "통합검색에 나오지 않는다" "$(curl -s -b "$NEWBIE" -G "$API/api/search" --data-urlencode "q=Nbq4" | grep -c "회원공지")" "0"
check "레벨 2 회원은 연다 (대조)" "$(code -b "$WRITER" "$BD/posts/$NBP")" "200"
NB_ID="$(psql_q "SELECT id FROM users WHERE email='newbie@bd.test'")"
curl -s -o /dev/null -b "$ADMIN" -X PUT "$API/api/users/$NB_ID" -H 'content-type: application/json' -d '{"level":2}'
check "운영자가 2 로 올리면 (승인) 연다" "$(code -b "$NEWBIE" "$BD/posts/$NBP")" "200"
check "통합검색에도 나온다" "$(curl -s -b "$NEWBIE" -G "$API/api/search" --data-urlencode "q=Nbq4" | grep -c "회원공지")" "1"
curl -s -o /dev/null -b "$ADMIN" -X PUT "$API/api/settings" -H 'content-type: application/json' -d '{"member.register_level":"2"}'
printf '{"email":"plain@bd.test","password":"memberpass1","agreements":{"terms":true,"privacy":true},"displayName":"보통"}' > "$TMP/reg-pl.json"
jpost "$API/api/register" "$TMP/reg-pl.json" >/dev/null
check "가입 레벨을 2 로 되돌리면 새 회원은 2" "$(psql_q "SELECT level FROM users WHERE email='plain@bd.test'")" "2"

echo "── 프로필 카드의 활동 수 — 정보 공개를 끈 회원은 주지 않는다 (그누보드 mb_open)"
# 카드만 감추고 이 주소가 수를 내주면, 감춘 것을 주소 하나로 되찾는다
contains "공개한 회원은 글·댓글 수" "$(curl -s "$BD/authors/$MEMBER_ID/stats")" '"posts":'
printf '{"profilePublic":false}' > "$TMP/priv.json"
curl -s -o /dev/null -b "$MEMBER" -X PUT "$API/api/me" -H 'content-type: application/json' --data-binary "@$TMP/priv.json"
ST_PRIV="$(curl -s "$BD/authors/$MEMBER_ID/stats")"
contains "정보 공개를 끄면 수를 주지 않는다" "$ST_PRIV" '"hidden":true'
absent "  글 수가 없다" "$ST_PRIV" '"posts"'
printf '{"profilePublic":true}' > "$TMP/pub.json"
curl -s -o /dev/null -b "$MEMBER" -X PUT "$API/api/me" -H 'content-type: application/json' --data-binary "@$TMP/pub.json"
contains "다시 켜면 다시 준다" "$(curl -s "$BD/authors/$MEMBER_ID/stats")" '"posts":'

echo "── 서명 (그누보드 mb_signature · bo_use_signature)"
# 화면 HTML 에는 스타일 규칙 ".brick-signature{" 가 늘 실린다 — 요소는 class 속성으로 찾는다
printf '{"signature":"<i>길동</i> 드림\\n늘 고맙습니다"}' > "$TMP/sig.json"
check "회원이 서명을 쓴다" "$(code -b "$MEMBER" -X PUT "$API/api/me" -H 'content-type: application/json' --data-binary "@$TMP/sig.json")" "200"
printf '{"slug":"signed","title":"서명 게시판","write_role":"member","comment_role":"member","write_interval":0,"use_signature":true}' > "$TMP/sigb.json"
curl -s -o /dev/null -b "$ADMIN" -X POST "$BD/admin/boards" -H 'content-type: application/json' --data-binary "@$TMP/sigb.json"
printf '{"slug":"unsigned","title":"서명 없는 게시판","write_role":"member","comment_role":"member","write_interval":0}' > "$TMP/usb.json"
curl -s -o /dev/null -b "$ADMIN" -X POST "$BD/admin/boards" -H 'content-type: application/json' --data-binary "@$TMP/usb.json"
check "서명 보이기는 기본 끔 (그누보드와 같다)" "$(psql_q "SELECT use_signature AS x FROM board_boards WHERE slug='unsigned'")" "false"
printf '{"title":"서명 붙는 글","content":"<p>본문</p>"}' > "$TMP/sgp.json"
SGP="$(curl -s -b "$MEMBER" -X POST "$BD/boards/signed/posts" -H 'content-type: application/json' --data-binary "@$TMP/sgp.json" | jq_get "['id']")"
USP="$(curl -s -b "$MEMBER" -X POST "$BD/boards/unsigned/posts" -H 'content-type: application/json' --data-binary "@$TMP/sgp.json" | jq_get "['id']")"
SG_HTML="$(curl -s "$API/api/render/page?path=board/signed/$SGP&_=$RANDOM")"
contains "켠 게시판의 글 아래에 서명" "$SG_HTML" 'class=\"brick-signature\"'
contains "  태그는 글자로 (평문)" "$SG_HTML" '&lt;i&gt;길동&lt;/i&gt; 드림<br />늘 고맙습니다'
absent "  태그가 되지 않는다" "$SG_HTML" '<i>길동</i>'
absent "끈 게시판에는 없다" "$(curl -s "$API/api/render/page?path=board/unsigned/$USP&_=$RANDOM")" 'class=\"brick-signature\"'
contains "글 API 에도 (켠 게시판)" "$(curl -s "$BD/posts/$SGP")" '"author_signature":"<i>길동</i> 드림'
contains "  끈 게시판은 null" "$(curl -s "$BD/posts/$USP")" '"author_signature":null'
printf '{"signature":""}' > "$TMP/sig0.json"
curl -s -o /dev/null -b "$MEMBER" -X PUT "$API/api/me" -H 'content-type: application/json' --data-binary "@$TMP/sig0.json"
absent "서명을 지우면 붙지 않는다" "$(curl -s "$API/api/render/page?path=board/signed/$SGP&_=$RANDOM")" 'class=\"brick-signature\"'

echo "── 글자 수 제한 (그누보드 bo_write_min·max · bo_comment_min·max)"
printf '{"slug":"lenlim","title":"글자 수 게시판","write_role":"member","comment_role":"member","write_interval":0,"moderators":"writer@bd.test","write_min":10,"write_max":30,"comment_min":3,"comment_max":10}' > "$TMP/llb.json"
contains "한도를 정해 게시판을 만든다" "$(curl -s -b "$ADMIN" -X POST "$BD/admin/boards" -H 'content-type: application/json' --data-binary "@$TMP/llb.json")" '"id"'
check "  저장된 값 (글 10~30 · 댓글 3~10)" "$(psql_q "SELECT write_min || '/' || write_max || '/' || comment_min || '/' || comment_max AS x FROM board_boards WHERE slug='lenlim'")" "10/30/3/10"
check "  한도가 없는 게시판은 0 (제한 없음)" "$(psql_q "SELECT write_min + write_max + comment_min + comment_max AS x FROM board_boards WHERE slug='unsigned'")" "0"
printf '{"slug":"lenbad","title":"잘못된 한도","write_min":50,"write_max":20}' > "$TMP/llbad.json"
check "최소가 최대보다 크면 거절 (아무도 못 쓰는 게시판)" "$(code -b "$ADMIN" -X POST "$BD/admin/boards" -H 'content-type: application/json' --data-binary "@$TMP/llbad.json")" "400"
llpost() { curl -s -b "$1" -w ' %{http_code}' -X POST "$BD/boards/lenlim/posts" -H 'content-type: application/json' --data-binary "@$2"; }
printf '{"title":"짧은 글","content":"<p>가 나 다 라 마</p><p>&nbsp;&nbsp;&nbsp;&nbsp;</p><p>바</p>"}' > "$TMP/ll-short.json"
R="$(llpost "$MEMBER" "$TMP/ll-short.json")"
[[ "$R" == *" 400" ]] && ok "띄어쓰기·빈 줄(&nbsp; 넷 — 글자로 세면 10자)로 채운 짧은 글은 거절" || bad "짧은 글 (${R:0:160})"
contains "  몇 자였는지 알려 준다 (띄어쓰기 제외 6자)" "$R" "지금 6자"
printf '{"title":"맞는 글","content":"<p>가나다라마 바사아자차</p>"}' > "$TMP/ll-ok.json"
LLP="$(llpost "$MEMBER" "$TMP/ll-ok.json" | python3 -c "import sys,json;print(json.loads(sys.stdin.read().rsplit(' ',1)[0]).get('id',''))")"
[[ -n "$LLP" ]] && ok "한도 안의 글 (10자) 은 등록" || bad "한도 안의 글"
printf '{"title":"긴 글","content":"<p>가나다라마바사아자차가나다라마바사아자차가나다라마바사아자차가</p>"}' > "$TMP/ll-long.json"
check "최대를 넘는 글 (31자) 은 거절" "$(code -b "$MEMBER" -X POST "$BD/boards/lenlim/posts" -H 'content-type: application/json' --data-binary "@$TMP/ll-long.json")" "400"
printf '{"title":"문자 참조","content":"<p>&amp;&amp;&amp;&amp;&amp;&amp;&amp;&amp;&amp;&amp;&amp;&amp;&amp;&amp;&amp;&amp;&amp;&amp;&amp;&amp;</p>"}' > "$TMP/ll-ent.json"
check "문자 참조(&amp;)는 한 글자로 센다 (20자 — 그대로 세면 100자)" "$(code -b "$MEMBER" -X POST "$BD/boards/lenlim/posts" -H 'content-type: application/json' --data-binary "@$TMP/ll-ent.json")" "200"
printf '{"title":"공지","content":"<p>공지</p>"}' > "$TMP/ll-staff.json"
check "운영진은 묻지 않는다" "$(code -b "$ADMIN" -X POST "$BD/boards/lenlim/posts" -H 'content-type: application/json' --data-binary "@$TMP/ll-staff.json")" "200"
check "  이 게시판의 관리자도" "$(code -b "$WRITER" -X POST "$BD/boards/lenlim/posts" -H 'content-type: application/json' --data-binary "@$TMP/ll-staff.json")" "200"
check "다른 게시판은 한도가 없다" "$(code -b "$MEMBER" -X POST "$BD/boards/unsigned/posts" -H 'content-type: application/json' --data-binary "@$TMP/ll-staff.json")" "200"
printf '{"title":"맞는 글","content":"<p>짧게</p>"}' > "$TMP/ll-edit.json"
check "고칠 때도 같은 한도 (짧게 고쳐 우회하지 못한다)" "$(code -b "$MEMBER" -X PUT "$BD/posts/$LLP" -H 'content-type: application/json' --data-binary "@$TMP/ll-edit.json")" "400"
check "  글은 그대로" "$(psql_q "SELECT content AS x FROM board_posts WHERE id='$LLP'")" "<p>가나다라마 바사아자차</p>"
llcomment() { code -b "$1" -X POST "$BD/posts/$LLP/comments" -H 'content-type: application/json' --data-binary "@$2"; }
printf '{"content":"ㅋㅋ"}' > "$TMP/llc-short.json"
printf '{"content":"좋은 글이네요"}' > "$TMP/llc-ok.json"
printf '{"content":"가나다라마바사아자차카"}' > "$TMP/llc-long.json"
check "댓글 최소 미만 (ㅋㅋ) 은 거절" "$(llcomment "$MEMBER" "$TMP/llc-short.json")" "400"
check "  한도 안의 댓글은 등록" "$(llcomment "$MEMBER" "$TMP/llc-ok.json")" "200"
check "  최대를 넘는 댓글 (11자) 은 거절" "$(llcomment "$MEMBER" "$TMP/llc-long.json")" "400"
check "  운영진의 짧은 댓글은 된다" "$(llcomment "$ADMIN" "$TMP/llc-short.json")" "200"
LL_WRITE="$(curl -s -b "$MEMBER" "$API/api/render/page?path=board/lenlim/write&_=$RANDOM")"
contains "글쓰기 화면에 한도를 알린다" "$LL_WRITE" "띄어쓰기를 빼고 10~30자"
absent "  한도가 없는 게시판에는 안내가 없다" "$(curl -s -b "$MEMBER" "$API/api/render/page?path=board/unsigned/write&_=$RANDOM")" 'class=\"brick-length-hint\"'
contains "댓글 입력칸에도" "$(curl -s -b "$MEMBER" "$API/api/render/page?path=board/lenlim/$LLP&_=$RANDOM")" "띄어쓰기를 빼고 3~10자"

echo "── 새글 모아보기 (그누보드 bbs/new.php)"
printf '{"slug":"newpub","title":"새글공개판","read_role":"guest","write_role":"member","comment_role":"member","download_role":"guest","write_interval":0}' > "$TMP/nb1.json"
printf '{"slug":"newmem","title":"새글회원판","read_role":"member","write_role":"member","comment_role":"member","download_role":"member","write_interval":0}' > "$TMP/nb2.json"
check "새글용 공개 게시판" "$(code -b "$ADMIN" -X POST "$BD/admin/boards" -H 'content-type: application/json' --data-binary "@$TMP/nb1.json")" "200"
check "새글용 회원 게시판" "$(code -b "$ADMIN" -X POST "$BD/admin/boards" -H 'content-type: application/json' --data-binary "@$TMP/nb2.json")" "200"
npost() { printf '{"title":"%s","content":"<p>본문</p>"%s}' "$3" "${4:-}" > "$TMP/np.json"; curl -s -b "$1" -X POST "$BD/boards/$2/posts" -H 'content-type: application/json' --data-binary "@$TMP/np.json" | python3 -c "import sys,json;print(json.load(sys.stdin).get('id',''))"; }
NW_PUB="$(npost "$MEMBER" newpub 새글공개글)"
NW_MEM="$(npost "$MEMBER" newmem 새글회원글)"
NW_SEC="$(npost "$MEMBER" newpub 새글비밀글 ',"isSecret":true')"
NW_ADM="$(npost "$ADMIN" newpub 새글관리자글)"
NW_FREE="$(npost "$ADMIN" free 새글자유판글)"
[[ -n "$NW_PUB" && -n "$NW_MEM" && -n "$NW_SEC" && -n "$NW_ADM" && -n "$NW_FREE" ]] && ok "새글용 글 다섯" || bad "새글용 글 작성 실패 ($NW_PUB/$NW_MEM/$NW_SEC/$NW_ADM)"
ncomment() { printf '{"content":"%s"%s}' "$3" "${4:-}" > "$TMP/nc.json"; curl -s -b "$1" -X POST "$BD/posts/$2/comments" -H 'content-type: application/json' --data-binary "@$TMP/nc.json" | python3 -c "import sys,json;print(json.load(sys.stdin).get('id',''))"; }
NW_C="$(ncomment "$MEMBER" "$NW_ADM" 새글댓글본문)"
NW_CS="$(ncomment "$MEMBER" "$NW_ADM" 새글비밀댓글 ',"isSecret":true')"
[[ -n "$NW_C" && -n "$NW_CS" ]] && ok "새글용 댓글 둘" || bad "새글용 댓글 실패 ($NW_C/$NW_CS)"
new_guest() { curl -s "$API/api/render/page?path=new${1:-}&_=$RANDOM$RANDOM"; }
new_as() { curl -s -b "$1" "$API/api/render/page?path=new${2:-}&_=$RANDOM$RANDOM"; }
NG="$(new_guest)"
contains "/new 는 따로 만들지 않아도 열린다 — 공개 게시판의 새 글" "$NG" "새글공개글"
contains "  게시판 이름과 함께" "$NG" "새글공개판"
absent "  회원 게시판의 글은 비회원에게 안 보인다" "$NG" "새글회원글"
absent "  비밀글은 빠진다" "$NG" "새글비밀글"
contains "  댓글도 한 줄로 — 그 댓글 자리로 바로 간다" "$NG" "#comment-$NW_C"
contains "  댓글 내용이 보인다" "$NG" "새글댓글본문"
absent "  비밀 댓글은 빠진다" "$NG" "새글비밀댓글"
absent "  비밀 댓글의 자리(id)도 내지 않는다" "$NG" "$NW_CS"
contains "프로필 카드에서 그 회원의 글 · 댓글로 간다 (그누보드 전체게시물)" "$(curl -s "$API/api/render/page?path=board/newpub/$NW_ADM&_=$RANDOM")" "/new?member="
contains "글 상세에 댓글 자리(앵커)가 있다" "$(curl -s "$API/api/render/page?path=board/newpub/$NW_ADM&_=$RANDOM")" "id=\\\"comment-$NW_C\\\""
NM="$(new_as "$MEMBER")"
contains "회원에게는 회원 게시판의 글도" "$NM" "새글회원글"
absent "  자기 비밀글도 모아보기에는 섞지 않는다" "$NM" "새글비밀글"
NP="$(new_guest '&type=post')"
contains "종류: 글만" "$NP" "새글관리자글"
absent "  댓글은 빠진다" "$NP" "새글댓글본문"
NC="$(new_guest '&type=comment')"
contains "종류: 댓글만" "$NC" "새글댓글본문"
absent "  댓글 없는 글은 빠진다" "$NC" "새글공개글"
MEMBER_UID="$(psql_q "SELECT id FROM users WHERE email='member@bd.test'")"
MEMBER_NAME="$(psql_q "SELECT display_name FROM users WHERE email='member@bd.test'")"
NB="$(new_guest "&member=$MEMBER_UID")"
contains "회원 한 사람의 글 · 댓글 (그누보드 전체게시물)" "$NB" "$MEMBER_NAME 님의 글"
contains "  그 회원의 글" "$NB" "새글공개글"
contains "  그 회원의 댓글" "$NB" "새글댓글본문"
absent "  다른 사람의 글은 빠진다" "$NB" ">새글관리자글<"
psql_q "UPDATE users SET profile_public = false WHERE id='$MEMBER_UID'" >/dev/null
NBH="$(new_guest "&member=$MEMBER_UID")"
contains "정보 공개를 끈 회원의 활동은 남에게 모아 보여 주지 않는다" "$NBH" "정보를 공개하지 않은 회원입니다."
absent "  글 목록도 없다" "$NBH" "새글공개글"
contains "  본인은 본다" "$(new_as "$MEMBER" "&member=$MEMBER_UID")" "새글공개글"
psql_q "UPDATE users SET profile_public = true WHERE id='$MEMBER_UID'" >/dev/null
check "없는 회원은 빈 결과 (오류가 아니다)" "$(curl -s "$API/api/render/page?path=new&member=00000000-0000-4000-8000-000000000000&_=$RANDOM" | python3 -c "import sys,json;d=json.load(sys.stdin);print(d.get('status'), '찾을 수 없는 회원' in d.get('html',''))")" "200 True"
printf '{"slug":"newgrp","title":"새글그룹","read_role":"guest"}' > "$TMP/ng.json"
NGID="$(curl -s -b "$ADMIN" -X POST "$BD/admin/groups" -H 'content-type: application/json' --data-binary "@$TMP/ng.json" | python3 -c "import sys,json;print(json.load(sys.stdin).get('id',''))")"
psql_q "UPDATE board_boards SET group_id='$NGID' WHERE slug='newpub'" >/dev/null
NGR="$(new_guest '&group=newgrp')"
contains "게시판 그룹으로 거른다" "$NGR" "새글공개글"
contains "  (거르기 전에는 그룹 없는 게시판의 새 글도 있다)" "$NG" "새글자유판글"
absent "  다른 그룹 · 그룹 없는 게시판의 글은 빠진다" "$NGR" "새글자유판글"
contains "  그룹 고르기" "$NG$NGR" ">새글그룹</option>"
psql_q "UPDATE board_groups SET read_role='member' WHERE id='$NGID'" >/dev/null
NGM="$(new_guest)"
absent "회원 전용 그룹에 든 공개 게시판의 글은 비회원에게 안 보인다" "$NGM" "새글공개글"
absent "  그 그룹은 고르기에도 없다" "$NGM" ">새글그룹</option>"
psql_q "UPDATE board_groups SET read_role='guest' WHERE id='$NGID'" >/dev/null
psql_q "UPDATE board_boards SET read_point = 10 WHERE slug='newpub'" >/dev/null
NRP="$(new_guest)"
contains "읽기 포인트를 받는 게시판의 댓글은 자리만 남는다" "$NRP" "#comment-$NW_C"
absent "  내용은 싣지 않는다 (값을 치르기 전에 읽히면 안 된다)" "$NRP" "새글댓글본문"
psql_q "UPDATE board_boards SET read_point = 0 WHERE slug='newpub'" >/dev/null
TOTAL_NEW="$(psql_q "SELECT count(*) AS n FROM board_posts p JOIN board_boards b ON b.id=p.board_id LEFT JOIN board_groups g ON g.id=b.group_id WHERE p.is_secret=false AND b.is_visible AND b.read_role='guest' AND coalesce(g.read_role,'guest')='guest' AND b.cert_required=''")"
[[ "$TOTAL_NEW" -gt 20 ]] && ok "쪽을 넘길 만큼 글이 있다 ($TOTAL_NEW)" || bad "새글 쪽나눔을 시험할 글이 모자란다 ($TOTAL_NEW)"
contains "쪽 넘기기" "$NG" 'class=\"brick-pager\"'
contains "  거른 조건을 쪽 링크가 지킨다" "$(new_guest '&type=post')" "type=post&amp;page=2"
absent "  둘째 쪽에는 맨 앞의 새 글이 없다" "$(new_guest '&page=2')" "새글댓글본문"

echo "결과: ${PASS}개 통과, ${FAIL}개 실패"
# 실측을 남긴다(설정됐을 때만) — README 의 표가 실제와 같은지 CI 가 대조한다.
# 표의 숫자는 조용히 썩는다: 단언을 더해도 아무도 그 줄을 고치지 않는다.
[[ -n "${BRICK_SMOKE_LOG:-}" ]] && echo "$(basename "${BASH_SOURCE[0]}") ${PASS} ${FAIL}" >> "$BRICK_SMOKE_LOG"
[[ $FAIL -eq 0 ]] || { echo; echo "── 서버 로그 ──"; tail -40 "$TMP/api.log"; exit 1; }

