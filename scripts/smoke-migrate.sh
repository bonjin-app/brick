#!/usr/bin/env bash
#
# 그누보드5 데이터 이전 E2E 스모크.
#
# 못박는 것:
#   - 덤프 파서가 실제 데이터에서 깨지지 않는가 (`),(` · 이스케이프 · 줄바꿈)
#   - 리허설이 무엇이 옮겨지고 무엇이 안 옮겨지는지 정확히 보고하는가
#   - 레벨 매핑이 조정 가능한가 (관리자였던 사람이 조용히 회원이 되지 않는가)
#   - **비밀번호가 보존되는가** — 그누보드 비밀번호로 그대로 로그인되는가
#   - 첫 로그인 후 argon2 로 승급되는가
#   - 다시 실행해도 중복이 생기지 않는가 (멱등)
#
# 사용법: DATABASE_URL=postgresql://... bash scripts/smoke-migrate.sh
set -euo pipefail

ROOT="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
# shellcheck source=scripts/lib-smoke.sh
source "$ROOT/scripts/lib-smoke.sh"
API_PORT="${BRICK_API_PORT:-3001}"
API="http://127.0.0.1:${API_PORT}"
MG="$API/api/admin/migrate"
TMP="$(mktemp -d)"
CK="$TMP/admin.txt"
FIXTURE="$ROOT/scripts/fixtures/gnuboard5-sample.sql"
PASS=0; FAIL=0

cleanup() { [[ -n "${API_PID:-}" ]] && kill "$API_PID" 2>/dev/null || true; rm -rf "$TMP"; }
trap cleanup EXIT

ok()  { PASS=$((PASS+1)); echo "  ✅ $1"; }
# CI(GitHub Actions)에서는 실패한 단언을 주석(::error::)으로도 남긴다 — 로그를 못 보는 계정도 어느 단언이 깨졌는지 볼 수 있다
bad() { FAIL=$((FAIL+1)); echo "  ❌ $1"; [[ -z "${GITHUB_ACTIONS:-}" ]] || { local m="${1//$'\n'/ }"; echo "::error title=${0##*/}::${m:0:400}"; }; }
check()    { [[ "$2" == "$3" ]] && ok "$1" || bad "$1 (기대 $3, 실제 $2)"; }
contains() { [[ "$2" == *"$3"* ]] && ok "$1" || bad "$1 (\"$3\" 없음: ${2:0:200})"; }
absent()   { [[ "$2" != *"$3"* ]] && ok "$1" || bad "$1 (\"$3\" 가 있음)"; }
code()     { curl -s -o /dev/null -w "%{http_code}" "$@"; }

# 덤프를 JSON 본문으로 감싼다 — 셸에서 이스케이프하면 반드시 깨진다
make_body() {  # make_body <출력파일> [추가 JSON 키=값 ...]
  local out="$1"; shift
  python3 -c '
import json, sys
dump = open(sys.argv[2], encoding="utf-8").read()
body = {"dump": dump}
for pair in sys.argv[3:]:
    k, v = pair.split("=", 1)
    body[k] = json.loads(v)
open(sys.argv[1], "w", encoding="utf-8").write(json.dumps(body))
' "$out" "$FIXTURE" "$@"
}

echo "▶ 그누보드 이전 스모크 테스트"

if [[ "${BRICK_SMOKE_KEEP_DB:-}" != "1" ]]; then
  node "$ROOT/scripts/reset-test-db.mjs" || exit 1
fi

export BRICK_PLUGINS_DIR="$ROOT/plugins"
export BRICK_THEMES_DIR="$ROOT/themes"
export BRICK_UPLOADS_DIR="$TMP/uploads"
export BRICK_MIGRATIONS_DIR="$ROOT/packages/database/migrations"
export BRICK_SECRET="${BRICK_SECRET:-smoke-migrate-secret-value}"
export BRICK_CAPTCHA=off

node "$ROOT/apps/api/dist/main.js" > "$TMP/api.log" 2>&1 &
API_PID=$!
for i in $(seq 1 60); do
  curl -fsS "$API/readyz" >/dev/null 2>&1 && break
  kill -0 "$API_PID" 2>/dev/null || { echo "서버 종료:"; tail -30 "$TMP/api.log"; exit 1; }
  sleep 1
done
# 우리가 띄운 서버와 이야기하는지 확인한다 (scripts/lib-smoke.sh 의 설명 참고)
assert_own_api "$API_PID" "$API_PORT" "$TMP/api.log"

if [[ "$(curl -s "$API/api/install/status")" == *not_installed* ]]; then
  curl -s -X POST "$API/api/install" -H 'content-type: application/json' \
    -d '{"siteName":"이전테스트","adminEmail":"new-admin@brick.test","adminPassword":"adminpass123"}' >/dev/null
fi
curl -s -c "$CK" -X POST "$API/api/auth/login" -H 'content-type: application/json' \
  -d '{"email":"new-admin@brick.test","password":"adminpass123"}' >/dev/null
for pl in brick-board brick-point brick-shop brick-helpdesk; do
  contains "$pl 활성화" "$(curl -s -b "$CK" -X POST "$API/api/plugins/$pl/activate")" '"ok":true'
done

echo "── 권한"
# oldBaseUrl — 본문의 절대주소 이미지(https://old.example.com/data/...)까지 잡는다
make_body "$TMP/body.json" 'oldBaseUrl="https://old.example.com"'
check "비관리자는 이전 불가" \
  "$(code -X POST "$MG/analyze" -H 'content-type: application/json' --data-binary "@$TMP/body.json")" "401"
check "빈 덤프 거부" \
  "$(code -b "$CK" -X POST "$MG/analyze" -H 'content-type: application/json' -d '{"dump":""}')" "400"
check "그누보드가 아닌 SQL 거부" \
  "$(code -b "$CK" -X POST "$MG/analyze" -H 'content-type: application/json' \
      -d '{"dump":"CREATE TABLE foo (id int); INSERT INTO foo VALUES (1);"}')" "400"
contains "무엇이 잘못됐는지 알려준다" \
  "$(curl -s -b "$CK" -X POST "$MG/analyze" -H 'content-type: application/json' \
      -d '{"dump":"SELECT 1;"}')" "mysqldump"

echo "── 리허설 (아무것도 쓰지 않는다)"
AN="$(curl -s -b "$CK" -X POST "$MG/analyze" -H 'content-type: application/json' --data-binary "@$TMP/body.json")"
contains "접두어 자동 감지" "$AN" '"prefix":"g5_"'
contains "회원 7명" "$AN" '"total":7'
contains "이메일 없는 회원 집계" "$AN" '"withoutEmail":1'
contains "이메일 충돌 보고" "$AN" "hong@old.test"
contains "레벨 10 → admin" "$AN" '{"level":10,"count":1,"role":"admin"}'
contains "레벨 8 → manager" "$AN" '{"level":8,"count":1,"role":"manager"}'
contains "레벨 2 → member" "$AN" '"role":"member"'
contains "게시판 4개 감지" "$AN" '"title":"공지사항"'
contains "글·댓글 수 집계" "$AN" '"posts":4'
contains "읽기 권한 접힘 (레벨1 → guest)" "$AN" '"readRole":"guest"'
contains "비밀게시판은 manager 이상" "$AN" '"readRole":"manager"'
contains "글 테이블 없는 게시판 표시" "$AN" '"hasData":false'
contains "포인트 잔액 계산" "$AN" '"members":2'
contains "옮기지 않는 것 안내 (쪽지)" "$AN" "쪽지"
contains "옮기지 않는 것 안내 (방문기록·IP)" "$AN" "IP 원문"
contains "설문 미지원 안내" "$AN" "설문조사"
contains "비밀번호 형식 불명 경고" "$AN" "비밀번호 형식을 알 수 없어"
contains "이메일 중복 경고" "$AN" "이메일이 겹치는"
# 리허설은 아무것도 쓰지 않아야 한다
MEMBER_COUNT="$(psql_q "SELECT count(*) FROM users")"
check "리허설 후에도 회원은 관리자 1명뿐" "$MEMBER_COUNT" "1"
BOARD_COUNT="$(psql_q "SELECT count(*) FROM board_boards")"
check "리허설 후에도 게시판 0개" "$BOARD_COUNT" "0"

echo "── 레벨 매핑 조정 (조용히 결정하지 않는다)"
make_body "$TMP/lv.json" 'levelMapping={"adminFrom":8,"managerFrom":2}'
AN2="$(curl -s -b "$CK" -X POST "$MG/analyze" -H 'content-type: application/json' --data-binary "@$TMP/lv.json")"
contains "경계를 낮추면 레벨 8도 admin" "$AN2" '{"level":8,"count":1,"role":"admin"}'
contains "레벨 2가 manager 로" "$AN2" '{"level":2,"count":3,"role":"manager"}'
make_body "$TMP/lvbad.json" 'levelMapping={"adminFrom":3,"managerFrom":9}'
AN3="$(curl -s -b "$CK" -X POST "$MG/analyze" -H 'content-type: application/json' --data-binary "@$TMP/lvbad.json")"
absent "manager 경계가 admin 보다 높으면 바로잡는다" "$AN3" '"role":"manager"'

echo "── 실제 이전"
RUN="$(curl -s -b "$CK" -X POST "$MG/run" -H 'content-type: application/json' --data-binary "@$TMP/body.json")"
contains "회원 이전" "$RUN" '"members":{"created":6'
contains "게시판 4개 생성" "$RUN" '"boards":{"created":4'
contains "글 이전" "$RUN" '"posts":{"created":6,"skipped":0}'
contains "댓글 이전" "$RUN" '"comments":{"created":2}'
contains "포인트 이월" "$RUN" '"granted":2'

echo "── 본문 이미지 주소 변환 (안 바꾸면 옮긴 사이트의 이미지가 전부 깨진다)"
IMGPOST="$(psql_q "SELECT content FROM board_posts WHERE title='이미지가 있는 글'")"
contains "첨부 경로 /data/file/ → /uploads/" "$IMGPOST" 'src="/uploads/free/photo.jpg"'
contains "옛 절대주소 에디터 이미지도 잡는다" "$IMGPOST" 'src="/uploads/editor/pic.png"'
absent  "옛 주소가 남지 않는다" "$IMGPOST" "old.example.com"
contains "남의 CDN 이미지는 건드리지 않는다" "$IMGPOST" 'src="https://cdn.example.net/keep.png"'

echo "── 여분 필드와 관련 링크도 함께 옮긴다"
#
# 그누보드는 게시판마다 열 개의 추가 입력칸을 준다(이름은 bo_N_subj, 값은 wr_N).
# 한국 사이트에서 아주 널리 쓰인다 — 연락처·지역·학번·차량번호가 전부 거기 있다.
# 예전에는 **통째로 버려졌다**: 글은 옮겨지는데 그 옆의 값만 소리 없이 사라지고,
# 옮긴 뒤에 알아채면 원본 데이터베이스를 다시 찾아야 한다. wr_link1/2 도 같았다.
EXTRA_DEF="$(psql_q "SELECT extra_fields::text FROM board_boards WHERE slug='free'")"
contains "게시판이 칸 이름을 가져온다" "$EXTRA_DEF" '"label": "연락처"'
contains "두 번째 칸도" "$EXTRA_DEF" '"label": "지역"'
contains "자리 번호는 그누보드와 같다 (wr_1 → f1)" "$EXTRA_DEF" '"key": "f1"'
check "이름 없는 칸은 만들지 않는다 (쓰지 않는 게시판이 대부분이다)" \
  "$(psql_q "SELECT extra_fields::text FROM board_boards WHERE slug='notice'")" "[]"
EXTRA_VAL="$(psql_q "SELECT extra::text FROM board_posts WHERE title='비회원이 쓴 글'")"
contains "글의 값이 들어왔다" "$EXTRA_VAL" "010-1234-5678"
contains "두 번째 값도" "$EXTRA_VAL" "서울"
check "값이 없는 글은 빈 채로 둔다" \
  "$(psql_q "SELECT extra::text FROM board_posts WHERE title='비밀글입니다'")" "{}"
LINKS="$(psql_q "SELECT links::text FROM board_posts WHERE title='비회원이 쓴 글'")"
contains "관련 링크도 옮긴다 (wr_link1)" "$LINKS" "https://example.com/guide"
check "빈 링크는 넣지 않는다" \
  "$(psql_q "SELECT links::text FROM board_posts WHERE title='비밀글입니다'")" "[]"
# 옮긴 값이 손님 화면에 실제로 나와야 한다 — DB 에만 있으면 없는 것과 같다
FREE_POST_ID="$(psql_q "SELECT id FROM board_posts WHERE title='비회원이 쓴 글'")"
DETAIL="$(curl -s -b "$CK" "$API/api/plugins/brick-board/posts/$FREE_POST_ID")"
contains "상세 응답에 여분 필드 값" "$DETAIL" "010-1234-5678"

echo "── 첨부파일 · 게시판 그룹 · 내용관리도 함께 옮긴다"
#
# 이 셋은 옮기지도 않고 "안 옮긴다" 는 목록에도 없었다 — 이전 도구가 스스로
# 적어 둔 규칙("있는데 안 옮기는 것은 명시한다")을 스스로 어기고 있었다.
# 그중 첨부파일이 가장 아프다: 글은 그대로인데 자료실이 빈 껍데기가 된다.
contains "첨부 기록을 옮긴다" "$RUN" '"attachments":{"created":3}'
ATT="$(psql_q "SELECT file_name, storage_key, size, download_count FROM board_attachments ORDER BY file_name")"
contains "원본 파일 이름을 지킨다" "$ATT" "모임 안내문.hwp"
contains "저장 위치는 복사할 자리를 가리킨다 (data/file/ → uploads/)" "$ATT" "free/1622520000_abc123.hwp"
contains "크기와 내려받은 수도" "$ATT" "204800|17"
check "글의 첨부 수를 다시 센다 (목록의 클립 표시가 본다)" \
  "$(psql_q "SELECT file_count FROM board_posts WHERE title='비회원이 쓴 글'")" "2"
contains "파일 내용은 DB 에 없다고 말해 준다" "$RUN" "data/file/"

contains "게시판 그룹을 만든다" "$RUN" '"groups":{"created":2}'
check "게시판이 그룹에 붙는다" \
  "$(psql_q "SELECT g.title FROM board_boards b JOIN board_groups g ON g.id = b.group_id WHERE b.slug='free'")" "커뮤니티"

echo "── 게시판·그룹 관리자 (그누보드 bo_admin · gr_admin)"
# 옮기지 않으면 그 사람들은 이전한 날부터 자기 게시판을 관리하지 못한다(운영자 레벨이 아니면 일반 회원이 된다)
MODS="$(psql_q "SELECT b.slug || ':' || string_agg(u.email, ',' ORDER BY u.email) FROM board_moderators m JOIN board_boards b ON b.id = m.board_id JOIN users u ON u.id = m.user_id GROUP BY b.slug ORDER BY b.slug")"
contains "게시판 관리자(bo_admin)를 그 게시판의 관리자로 (그룹 관리자와 함께)" "$MODS" "free:hong@old.test,weird@old.test"
contains "그룹 관리자(gr_admin)는 그 그룹의 모든 게시판의 관리자로" "$MODS" "notice:weird@old.test"
contains "지정한 수를 알린다" "$RUN" "게시판 관리자"
contains "옮긴 회원 중에 없는 아이디는 지정하지 못했다고 말한다" "$RUN" "ghost_mod"
check "댓글 달린 글의 삭제·수정 한도(bo_count_delete · bo_count_modify)를 옮긴다" \
  "$(psql_q "SELECT string_agg(slug || ':' || count_delete || '/' || count_modify, ',' ORDER BY slug) AS x FROM board_boards WHERE slug IN ('free','notice')")" "free:3/5,notice:1/1"
# 글 읽기·내려받기 포인트 — 그누보드는 음수가 차감. 자료실의 값을 버리면 옮긴 날부터 유료 글이 무료가 된다
check "글 읽기·내려받기 포인트(bo_read_point · bo_download_point)를 차감액으로 옮긴다" \
  "$(psql_q "SELECT string_agg(slug || ':' || read_point || '/' || download_point, ',' ORDER BY slug) AS x FROM board_boards WHERE slug IN ('empty','free','notice')")" "empty:0/0,free:10/20,notice:0/0"
# 글쓰기·댓글 적립 — 옮기지 않으면 모든 게시판이 사이트 공통 값으로 적립한다(적립 없던 공지가 적립을 시작한다)
check "글쓰기·댓글 적립(bo_write_point · bo_comment_point)을 게시판마다 옮긴다" \
  "$(psql_q "SELECT string_agg(slug || ':' || write_point || '/' || comment_point, ',' ORDER BY slug) AS x FROM board_boards WHERE slug IN ('empty','free','notice')")" "empty:5/1,free:20/3,notice:0/0"
check "글쓰기 차감(음수)은 적립으로 뒤집지 않는다 — 적립 없음" \
  "$(psql_q "SELECT write_point || '/' || comment_point AS x FROM board_boards WHERE slug = 'secret-room'")" "0/0"
contains "그렇다고 말한다" "$RUN" "글쓰기·댓글에 포인트를 쓰게(차감) 되어 있었습니다"
contains "읽기 적립(+)은 옮기지 않고 그렇다고 말한다" "$RUN" "게시판 empty 은 글 읽기·내려받기에 포인트를 적립"
# 그누보드에서 이미 값을 치르고 읽은 글을 옮긴 날부터 다시 내게 하지 않는다 — 적립(+) 기록은 이용권이 아니다
contains "이미 낸 기록을 옮긴다" "$RUN" '"passes":{"created":2}'
check "그 회원은 그 글을 읽었고 그 첨부를 받았다 (낸 값과 함께)" \
  "$(psql_q "SELECT string_agg(p.title || ':' || pp.kind || ':' || pp.points, ',' ORDER BY pp.kind) AS x FROM board_point_passes pp JOIN board_posts p ON p.id = pp.post_id JOIN users u ON u.id = pp.user_id WHERE u.email = 'hong@old.test'")" \
  "이미지가 있는 글:download:20,비회원이 쓴 글:read:10"

contains "내용관리를 페이지로 옮긴다" "$RUN" '"contents":{"created":2}'
check "제목" "$(psql_q "SELECT title FROM pages WHERE slug='company'")" "회사소개"
contains "HTML 본문이 살아 있다" "$(psql_q "SELECT blocks::text FROM pages WHERE slug='company'")" "2012년에 시작했습니다"
check "바로 공개 상태다 (옮겨 놓고 안 보이면 옮긴 것이 아니다)" \
  "$(psql_q "SELECT status FROM pages WHERE slug='company'")" "published"
contains "평문 내용은 줄바꿈을 살린다" "$(psql_q "SELECT blocks::text FROM pages WHERE slug='privacy'")" "제1조"
contains "손님이 실제로 열 수 있다" "$(curl -s "$API/api/render/page?path=company")" "우리 회사"

echo "── 추천 기록 · 위시리스트 · 사업자정보"
#
# 추천 **수**는 옮기면서 누가 눌렀는지는 버리고 있었다 — "추천 12" 인 글에 같은
# 회원이 또 추천할 수 있고, 화면은 "추천함" 표시를 못 한다.
contains "추천 기록을 옮긴다" "$RUN" '"votes":{"created":2}'
check "추천은 +1 로" \
  "$(psql_q "SELECT value FROM board_votes v JOIN board_posts p ON p.id = v.post_id WHERE p.title='비회원이 쓴 글'")" "1"
check "비추천은 -1 로" \
  "$(psql_q "SELECT value FROM board_votes v JOIN board_posts p ON p.id = v.post_id WHERE p.title='비밀글입니다'")" "-1"
# FAQ — 예전에는 "분류 구조가 달라 수동 이전을 권한다" 며 버렸다. 분류 → 질문 구조는 같다
contains "FAQ 를 옮긴다 (분류 2 · 질문 3 — 답변이 빈 질문은 건너뛴다)" "$RUN" '"faqs":{"categories":2,"created":3}'
check "  분류 아래 순서대로" "$(psql_q "SELECT string_agg(f.question, ' / ' ORDER BY f.sort_order) AS x FROM help_faqs f JOIN help_faq_categories c ON c.id = f.category_id WHERE c.name='주문·배송'")" "교환 & 반품은 어떻게 하나요? / 배송은 며칠 걸리나요?"
check "  답변은 HTML 그대로, 옛 /data/ 주소는 바꾼다" "$(psql_q "SELECT answer AS x FROM help_faqs WHERE question='배송은 며칠 걸리나요?'")" '<p>보통 2~3일 걸립니다.</p><img src="/uploads/editor/2101/box.png">'
absent "  '옮기지 않는 것' 에 FAQ 가 없다" "$AN" "FAQ —"
# 1:1 문의 — 예전에는 "구조가 달라 자동 변환이 위험하다" 며 버렸다. 답하지 않은 문의가 이전한 날 사라졌다
contains "1:1 문의를 옮긴다 (탈퇴·옮기지 않은 회원의 문의는 건너뛴다)" "$RUN" '"tickets":{"created":2,"replies":1}'
check "  주인 · 상태 · 분류 · 문의 번호" "$(psql_q "SELECT u.email || '|' || t.status || '|' || t.category || '|' || t.ticket_no AS x FROM help_tickets t JOIN users u ON u.id = t.user_id WHERE t.title='배송이 안 와요'")" "hong@old.test|answered|배송|G000001"
check "  평문 문의는 줄바꿈 그대로" "$(psql_q "SELECT content = E'주문한 지 일주일입니다\\n주문번호 123' AS ok FROM help_tickets WHERE ticket_no='G000001'")" "true"
check "  답변은 운영자 답변으로, HTML 은 글자로 (문단은 줄로)" "$(psql_q "SELECT r.is_staff || '|' || (r.content = E'확인해 보니\\n내일 도착합니다.') || '|' || u.email AS x FROM help_replies r JOIN help_tickets t ON t.id = r.ticket_id JOIN users u ON u.id = r.author_id WHERE t.ticket_no='G000001'")" "true|true|admin@old.test"
check "  답변한 때를 지킨다" "$(psql_q "SELECT to_char(answered_at AT TIME ZONE 'UTC', 'YYYY-MM-DD HH24:MI') AS x FROM help_tickets WHERE ticket_no='G000001'")" "2021-08-01 15:00"
check "  답을 기다리던 문의는 접수 상태로, 태그는 벗기고 분류가 없으면 일반" "$(psql_q "SELECT status || '|' || category || '|' || content AS x FROM help_tickets WHERE ticket_no='G000003'")" "open|일반|환불 규정이 궁금합니다 & 기간도"
check "  탈퇴한 회원의 문의는 되살리지 않는다" "$(psql_q "SELECT count(*) AS n FROM help_tickets WHERE title IN ('탈퇴한 사람의 문의','옮기지 않은 회원의 문의')")" "0"
contains "  옮기지 않은 첨부를 알린다" "$RUN" "1:1 문의의 첨부 1개는 옮기지 않았습니다"
absent "  '옮기지 않는 것' 에 1:1 문의가 없다" "$AN" "1:1 문의 —"
# 스크랩 — 예전에는 "글 id 가 달라져 연결할 수 없다" 며 버렸다. 글은 추천 기록처럼 이어진다
contains "스크랩을 옮긴다 (옮기지 않은 회원·없는 글은 건너뛴다)" "$RUN" '"scraps":{"created":3}'
check "  모아 둔 날짜 그대로" "$(psql_q "SELECT to_char(s.created_at AT TIME ZONE 'UTC', 'YYYY-MM-DD') AS x FROM board_scraps s JOIN users u ON u.id = s.user_id JOIN board_posts p ON p.id = s.post_id WHERE u.email='hong@old.test' AND p.title='비밀글입니다'")" "2021-07-02"
check "  글의 스크랩 수를 다시 센다" "$(psql_q "SELECT scrap_count AS x FROM board_posts WHERE title='비회원이 쓴 글'")" "2"
absent "  '옮기지 않는 것' 에 스크랩이 없다" "$AN" "스크랩 —"
# 몇 년 담아 둔 목록이 로그인하는 순간 비어 있으면, 손님이 가장 먼저 알아챈다
contains "위시리스트를 옮긴다" "$RUN" '"wishlist":{"created":2}'
check "회원의 목록으로 들어간다" \
  "$(psql_q "SELECT count(*) FROM shop_wishlist w JOIN users u ON u.id = w.user_id WHERE u.email='hong@old.test'")" "2"
# 상품 후기 · 문의 — 옮기지 않으면 몇 년 쌓인 후기가 0건이 되고 후기 · 문의 모아보기가 비어서 열린다
contains "상품 후기를 옮긴다 (별점 없음 · 없는 상품 · 같은 회원의 두 번째 후기는 빠진다)" "$RUN" '"itemReviews":{"created":4,"verified":1}'
contains "상품 문의를 옮긴다 (탈퇴한 회원의 비밀 문의는 빠진다)" "$RUN" '"itemInquiries":{"created":4}'
check "  옮긴 주문으로 구매를 확인해 주문번호를 근거로 남긴다 · 별점 · 운영자 승인 그대로" \
  "$(psql_q "SELECT r.rating || '|' || coalesce(r.order_no, '-') || '|' || r.is_visible AS x FROM shop_reviews r JOIN users u ON u.id = r.user_id JOIN shop_products p ON p.id = r.product_id WHERE u.email = 'hong@old.test' AND p.name = '기본 티셔츠'")" "5|20210601-0000001|true"
check "  제목은 첫 줄로, HTML 본문은 평문으로" "$(psql_q "SELECT content = E'정말 편해요\\n\\n세탁해도 늘어나지 않아요' AS ok FROM shop_reviews WHERE imported_key = 'yc:use:1'")" "true"
check "  본문 속 사진은 후기 사진으로 (옛 /data/editor 주소는 새 주소로)" "$(psql_q "SELECT images::text AS x FROM shop_reviews WHERE imported_key = 'yc:use:1'")" '["/uploads/editor/2106/shirt.jpg"]'
check "  판매자 답변도 평문으로 (영카트는 답한 때를 남기지 않아 비워 둔다)" "$(psql_q "SELECT admin_reply || '|' || (admin_replied_at IS NULL) AS x FROM shop_reviews WHERE imported_key = 'yc:use:1'")" "감사합니다 & 또 오세요|true"
check "  상품당 1인 1회 — 같은 회원의 두 번째 후기는 넣지 않는다" "$(psql_q "SELECT count(*) AS n FROM shop_reviews r JOIN users u ON u.id = r.user_id JOIN shop_products p ON p.id = r.product_id WHERE u.email = 'hong@old.test' AND p.name = '기본 티셔츠'")" "1"
check "  비회원 후기 — 평문의 30<32 … 32> 를 태그로 보고 지우지 않는다 · 구매 인증 없음" "$(psql_q "SELECT (user_id IS NULL) || '|' || author_name || '|' || content || '|' || coalesce(order_no, '-') AS x FROM shop_reviews WHERE imported_key = 'yc:use:2'")" "true|비회원손님|허리 30<32 사이면 M, 32> 이면 L 이에요|-"
check "  승인 전 후기는 숨긴 채로 · 사지 않은 상품은 구매 인증 없음" "$(psql_q "SELECT is_visible || '|' || coalesce(order_no, '-') AS x FROM shop_reviews WHERE imported_key = 'yc:use:3'")" "false|-"
check "  탈퇴한 회원의 후기는 탈퇴 처리와 같게 익명으로" "$(psql_q "SELECT (user_id IS NULL) || '|' || author_name AS x FROM shop_reviews WHERE imported_key = 'yc:use:4'")" "true|탈퇴한 회원"
contains "  별점이 없는 후기는 지어내지 않고 알린다" "$RUN" "별점이 1~5 가 아니라"
contains "  없는 상품의 후기를 알린다" "$RUN" "상품 후기 · 문의 1건은 상품이 없어"
check "  상품의 후기 수 · 별점 합 · 문의 수를 다시 센다 (숨긴 후기는 빼고)" "$(psql_q "SELECT string_agg(name || ':' || review_count || '/' || rating_sum || '/' || inquiry_count, ',' ORDER BY name) AS x FROM shop_products WHERE name IN ('기본 티셔츠', '청바지', '운동화')")" "기본 티셔츠:2/7/1,운동화:1/4/1,청바지:0/0/2"
check "  비밀 문의는 비밀인 채로 · 답이 있으면 답변 완료" "$(psql_q "SELECT q.is_secret || '|' || q.status || '|' || q.title || '|' || q.admin_reply || '|' || u.email AS x FROM shop_inquiries q JOIN users u ON u.id = q.user_id WHERE q.imported_key = 'yc:qa:1'")" "true|answered|배송 언제 되나요|내일 출발합니다|hong@old.test"
check "  제목 없는 문의는 본문으로 제목을 · 답이 없으면 접수 상태" "$(psql_q "SELECT title || '|' || status || '|' || (user_id IS NULL) AS x FROM shop_inquiries WHERE imported_key = 'yc:qa:2'")" "세탁 방법이 궁금해요|open|true"
check "  탈퇴한 회원의 비밀 문의는 되살리지 않는다 (탈퇴하면 지운다)" "$(psql_q "SELECT count(*) AS n FROM shop_inquiries WHERE imported_key = 'yc:qa:3'")" "0"
contains "  그 사실을 알린다" "$RUN" "탈퇴한 회원의 비밀 상품 문의 1건"
# 기획전 · 유형별 진열 — 예전에는 "관리자에서 새로 만드는 편이 빠르다" 며 버려 첫 화면 구성이 통째로 사라졌다
contains "기획전과 히트 · 추천 · 할인 진열을 기획전으로 옮긴다 (없는 상품은 빠진다)" "$RUN" '"collections":{"created":5,"items":8}'
check "  기획전 이름 · 소개는 평문으로 · 쓰는 기획전은 보인다 · 상품 순서 그대로" "$(psql_q "SELECT c.title || '|' || c.description || '|' || c.is_visible || '|' || string_agg(p.name, ',' ORDER BY i.sort_order) AS x FROM shop_collections c JOIN shop_collection_items i ON i.collection_id = c.id JOIN shop_products p ON p.id = i.product_id WHERE c.slug = 'event-1' GROUP BY c.id")" "여름 세일|여름 한정 할인 & 무료배송|true|운동화,기본 티셔츠"
check "  쓰지 않던 기획전은 숨긴 채로" "$(psql_q "SELECT is_visible AS x FROM shop_collections WHERE slug = 'event-2'")" "false"
check "  히트상품 — 덤프 순서가 아니라 영카트 진열 순서(it_order)대로" "$(psql_q "SELECT c.title || '|' || string_agg(p.name, ',' ORDER BY i.sort_order) AS x FROM shop_collections c JOIN shop_collection_items i ON i.collection_id = c.id JOIN shop_products p ON p.id = i.product_id WHERE c.slug = 'hit' GROUP BY c.id")" "히트상품|기본 티셔츠,단종된 상품,청바지"
check "  추천 · 할인도, 상품이 없는 유형(최신 · 인기)은 만들지 않는다" "$(psql_q "SELECT string_agg(slug, ',' ORDER BY slug) AS x FROM shop_collections WHERE slug IN ('recommend', 'sale', 'new', 'popular')")" "recommend,sale"
contains "  옮기지 않은 꾸밈(사진 · 아래 HTML)을 알린다" "$RUN" "기획전 1개의 꾸밈"
# 쿠폰 — 예전에는 "수동 이전을 권한다" 며 버려 회원이 받아 둔 쿠폰이 옮긴 날 사라졌다
holder_q() { echo "SELECT coalesce(string_agg(split_part(u.email, '@', 1), ',' ORDER BY u.email), '') AS x FROM shop_user_coupons w JOIN shop_coupons c ON c.id = w.coupon_id JOIN users u ON u.id = w.user_id WHERE c.code = '$1' AND w.used_at IS NULL"; }
contains "아직 쓰지 않은 주문 금액 · 상품 · 분류 쿠폰을 쿠폰함으로 옮긴다" "$RUN" '"coupons":{"created":4,"issued":7}'
check "  회원 쿠폰은 그 회원의 쿠폰함에" "$(psql_q "$(holder_q HONG3000OFF)")" "hong"
check "  할인 · 최소 주문 · 기간(한국 시각 그날 끝까지) · 발급형 1인 1회" "$(psql_q "SELECT discount_type || '|' || discount_value || '|' || min_amount || '|' || coalesce(max_discount::text, '-') || '|' || to_char(starts_at AT TIME ZONE 'Asia/Seoul', 'YYYY-MM-DD HH24:MI') || '|' || to_char(ends_at AT TIME ZONE 'Asia/Seoul', 'YYYY-MM-DD HH24:MI:SS') || '|' || requires_issue || '|' || per_user_limit AS x FROM shop_coupons WHERE code = 'HONG3000OFF'")" "fixed|3000|20000|-|2020-01-01 00:00|2099-12-31 23:59:59|true|1"
check "  '전체회원' 쿠폰 — 정률 · 최대 할인" "$(psql_q "SELECT discount_type || '|' || discount_value || '|' || max_discount AS x FROM shop_coupons WHERE code = 'ALLMEMBER10'")" "percent|10|5000"
ALLH="$(psql_q "$(holder_q ALLMEMBER10)")"
check "  '전체회원' 쿠폰은 옮긴 회원 모두의 쿠폰함에" "$ALLH" "admin,noemail,staff,weird"
absent "  이미 쓴 회원(hong)은 다시 받지 않는다" ",$ALLH," ",hong,"
absent "  탈퇴한 회원은 받지 않는다" ",$ALLH," ",left,"
check "  상품 쿠폰은 옮긴 상품으로 (영카트 cp_target 의 상품)" "$(psql_q "SELECT c.target_type || '|' || p.name || '|' || string_agg(split_part(u.email, '@', 1), ',') AS x FROM shop_coupons c JOIN shop_products p ON p.id = c.target_product_id JOIN shop_user_coupons w ON w.coupon_id = c.id JOIN users u ON u.id = w.user_id WHERE c.code = 'ITEMCOUPON' GROUP BY c.target_type, p.name")" "product|기본 티셔츠|hong"
check "  아래 분류가 없는 분류 쿠폰은 그 분류로 — 정률 · 최대 할인 그대로" "$(psql_q "SELECT c.target_type || '|' || k.name || '|' || c.discount_type || '|' || c.discount_value || '|' || c.max_discount AS x FROM shop_coupons c JOIN shop_categories k ON k.id = c.target_category_id WHERE c.code = 'SHOESCAT'")" "category|신발|percent|10|2000"
check "옮기지 않는 쿠폰 — 이미 쓴 것 · 기간 지난 것 · 배송비 · 탈퇴자 · 150% · 아래 분류가 있는 분류 · 없는 상품" "$(psql_q "SELECT count(*) AS n FROM shop_coupons WHERE code IN ('USEDCOUPON', 'OLDCOUPON', 'SHIPCOUPON', 'LEFTCOUPON', 'BROKEN150', 'CLOTHESCAT', 'NOITEM')")" "0"
contains "  아래 분류가 있는 분류의 쿠폰은 왜 안 옮겼는지 알린다 (Brick 은 아래 분류까지 깎는다)" "$RUN" "아래 분류가 있는 분류의 쿠폰 1개"
contains "  대상 상품을 못 찾은 쿠폰은 넓혀 옮기지 않고 알린다" "$RUN" "할인 대상 상품 · 분류를 옮기지 못한 쿠폰 1개"
contains "  왜 빠졌는지 알린다 (기간 · 이미 씀)" "$RUN" "기간이 지난 쿠폰 1개 · 이미 쓴 쿠폰 1개"
contains "  할인이 이상한 쿠폰도 알린다" "$RUN" "100%를 넘는 쿠폰 1개"
# 상품정보 제공고시 — 법이 요구하는 표가 이전한 날 모든 상품에서 사라졌다
contains "상품정보 제공고시를 옮긴다" "$RUN" "상품 1개의 상품정보 제공고시를 옮겼습니다"
check "  영카트의 품목 · 항목 키 · 값 그대로 (PHP serialize, 한글은 바이트 길이)" "$(psql_q "SELECT info_notice->>'type' || '|' || jsonb_array_length(info_notice->'items') || '|' || (info_notice->'items'->1->>'key') || '=' || (info_notice->'items'->1->>'value') AS x FROM shop_products WHERE name = '기본 티셔츠'")" "wear|4|color=흰색, 검정"
contains "  읽지 못한 고시는 지어내지 않고 비워 두고 알린다" "$RUN" "상품 1개의 상품정보 제공고시(it_info_value)를 읽지 못해"
check "  그 상품은 빈 고시" "$(psql_q "SELECT jsonb_array_length(info_notice->'items') AS n FROM shop_products WHERE name = '운동화'")" "0"
check "  탈퇴한 회원의 공개 문의는 익명으로" "$(psql_q "SELECT (user_id IS NULL) || '|' || author_name AS x FROM shop_inquiries WHERE imported_key = 'yc:qa:4'")" "true|탈퇴한 회원"
# 전자상거래법 제13조 표시 항목 — 옛 사이트에 이미 적혀 있는 것을 다시 치게 할 이유가 없다
BIZ="$(psql_q "SELECT value::text FROM site_settings WHERE key='site.business_info'")"
contains "사업자정보를 가져온다" "$BIZ" "달빛상회"
contains "대표자" "$BIZ" "김대표"
contains "사업자등록번호" "$BIZ" "123-45-67890"
contains "통신판매업 신고번호" "$BIZ" "제2020-서울강남-0001호"
contains "개인정보 보호책임자" "$BIZ" "김보호"
contains "가져왔다고 알려 준다 (법이 정한 표시 항목이다)" "$RUN" "사업자정보를 옛 설정에서"
# 가입 레벨(cf_register_level) — 회원 레벨만 옮기고 이것을 빠뜨리면 "가입 레벨 1 로 받아 승인" 하던 사이트가 승인 없이 2 로 받는다
check "가입 레벨을 옛 설정에서 가져온다 (3)" "$(psql_q "SELECT value #>> '{}' AS x FROM site_settings WHERE key='member.register_level'")" "3"
contains "가입 레벨을 가져왔다고 알려 준다" "$RUN" "새로 가입하는 회원은 레벨 3"
# 추천인(mb_recommend · cf_use_recommend · cf_recommend_point) — 옮기지 않으면 "누가 누구를 데려왔나" 가 사라지고,
# 추천 링크를 돌리던 회원은 이전한 날부터 말없이 적립을 못 받는다
check "추천인을 잇는다 (hong ← staff)" "$(psql_q "SELECT count(*) AS n FROM users a JOIN users b ON b.id = a.referred_by WHERE a.email='hong@old.test' AND b.email='staff@old.test'")" "1"
check "  컬럼 목록을 적은 INSERT 에서도 (weird ← hong)" "$(psql_q "SELECT count(*) AS n FROM users a JOIN users b ON b.id = a.referred_by WHERE a.email='weird@old.test' AND b.email='hong@old.test'")" "1"
check "  추천인이 없는 회원은 비워 둔다" "$(psql_q "SELECT count(*) AS n FROM users WHERE email='staff@old.test' AND referred_by IS NOT NULL")" "0"
contains "옮겨지지 않은 추천인은 잇지 못했다고 알린다 (ghost)" "$RUN" "추천인 1명은 옮겨지지 않은 회원"
check "추천인 사용을 옛 설정에서 가져온다" "$(psql_q "SELECT value #>> '{}' AS x FROM site_settings WHERE key='member.use_referral'")" "true"
# 자기소개(mb_profile)·정보 공개(mb_open) — 닫아 둔 회원을 이전하며 열면 그 사람이 감춘 것이 드러난다
check "자기소개를 옮긴다 (줄바꿈은 그대로)" "$(psql_q "SELECT profile_intro = E'안녕하세요\\n홍길동입니다' AS ok FROM users WHERE email='hong@old.test'")" "true"
check "정보를 닫아 둔 회원은 닫힌 채로 (staff)" "$(psql_q "SELECT profile_public AS x FROM users WHERE email='staff@old.test'")" "false"
check "  공개한 회원은 공개 (hong)" "$(psql_q "SELECT profile_public AS x FROM users WHERE email='hong@old.test'")" "true"
check "  칸이 없는 행은 Brick 기본(공개)" "$(psql_q "SELECT profile_public AS x FROM users WHERE email='weird@old.test'")" "true"
# 서명(mb_signature — HTML 허용)과 게시판 서명 보이기(bo_use_signature)
check "서명을 평문으로 옮긴다 (줄바꿈 태그는 줄로, 태그·엔티티는 글자로)" "$(psql_q "SELECT signature = E'길동이 드림\\n늘 고맙습니다 & 반갑습니다' AS ok FROM users WHERE email='hong@old.test'")" "true"
check "  서명이 없는 회원은 비운다" "$(psql_q "SELECT signature IS NULL AS ok FROM users WHERE email='staff@old.test'")" "true"
check "서명 보이기를 켠 게시판 (free)" "$(psql_q "SELECT use_signature AS x FROM board_boards WHERE slug='free'")" "true"
check "  끈 게시판은 끈 채로 (notice)" "$(psql_q "SELECT use_signature AS x FROM board_boards WHERE slug='notice'")" "false"
# 글자 수 한도(bo_write_min·max · bo_comment_min·max)
check "글자 수 한도를 옮긴다 (free — 글 10~2000 · 댓글 5~300)" "$(psql_q "SELECT write_min || '/' || write_max || '/' || comment_min || '/' || comment_max AS x FROM board_boards WHERE slug='free'")" "10/2000/5/300"
check "  최소가 최대보다 큰 설정은 최대를 버린다 (empty — 50/20 → 50/없음)" "$(psql_q "SELECT write_min || '/' || write_max AS x FROM board_boards WHERE slug='empty'")" "50/0"
check "  한도가 없던 게시판은 없음 (notice)" "$(psql_q "SELECT write_min + write_max + comment_min + comment_max AS x FROM board_boards WHERE slug='notice'")" "0"
check "  추천인 포인트도 (500)" "$(psql_q "SELECT value ->> 'referralPoint' AS x FROM site_settings WHERE key='plugin:brick-point:settings'")" "500"

echo "── 안 옮기는 것은 말해 준다 (없다고 착각하고 나중에 발견하는 것이 최악이다)"
absent "메뉴는 이제 옮긴다 ('옮기지 않는 것' 에 없다)" "$AN" "g5_menu"
contains "기본 설정도 (사업자정보·가입 레벨·추천인 사용만 가져온다고 적는다)" "$AN" "사업자정보·가입 레벨·추천인 사용만 가져옵니다"
contains "관리 권한도" "$AN" "역할(관리자·운영자)로 정합니다"

echo "── 메뉴 (옛 주소를 대응표로 바꿔 머리 메뉴로 — 빈 사이트라 머리 메뉴가 없었다)"
MENU="$(curl -s "$API/api/menus/header")"
NAV="$(printf '%s' "$MENU" | node -e 'let s="";process.stdin.on("data",d=>s+=d).on("end",()=>{const f=(xs,d)=>xs.map(i=>"  ".repeat(d)+i.label+" "+i.url+"\n"+f(i.children||[],d+1)).join("");process.stdout.write(f(JSON.parse(s).items,0))})')"
contains "옛 첫 화면 → /" "$NAV" "처음으로 /"
contains "링크 없는 상위 메뉴는 # 로, 하위는 그 아래" "$NAV" "커뮤니티 #"
contains "  옛 도메인의 절대주소 → 새 게시판" "$NAV" "  자유게시판 /board/free"
contains "  상대 주소도" "$NAV" "  공지사항 /board/notice"
contains "www 가 붙은 옛 도메인 → 옮긴 페이지" "$NAV" "회사소개 /company"
contains "다른 사이트 링크는 그대로" "$NAV" "블로그 https://blog.example.net/"
contains "디렉터리 링크(/shop/) → 쇼핑몰" "$NAV" "쇼핑몰 /shop"
check "me_order 순서대로 (메뉴 코드 순서와 다르다)" "$(printf '%s' "$NAV" | grep -v '^ ' | cut -d' ' -f1 | tr '\n' ',')" "처음으로,커뮤니티,블로그,쇼핑몰,회사소개,"
absent "쓰지 않는 메뉴(me_use 0)는 뺀다" "$NAV" "숨긴"
absent "새 주소를 찾지 못한 옛 링크는 뺀다 (끊긴 링크)" "$NAV" "옛 이벤트"
absent "javascript: 링크는 뺀다" "$NAV" "스크립트"
contains "뺀 메뉴를 알린다" "$RUN" "메뉴 옛 이벤트, 스크립트 은 새 주소를 찾지 못해"
contains "옮긴 수 (상위 5 · 하위 2)" "$RUN" '"menu":{"created":7}'

echo "── 회원 검증"
ROLES="$(psql_q "SELECT email, role, is_active FROM users WHERE email LIKE '%old.test' OR email LIKE '%gnuboard.invalid' ORDER BY email")"
contains "최고관리자 → admin" "$ROLES" "admin@old.test|admin|true"
contains "레벨8 → manager" "$ROLES" "staff@old.test|manager|true"
contains "일반회원 → member" "$ROLES" "hong@old.test|member|true"
contains "탈퇴 회원은 비활성" "$ROLES" "left@old.test|member|false"
contains "접근 차단(mb_intercept_date)된 회원은 정지로" "$ROLES" "noemail@gnuboard.invalid|member|false"
contains "  차단 날짜가 0 으로 채워진 행은 차단이 아니다 (hong)" "$ROLES" "hong@old.test|member|true"
contains "  몇 명을 정지로 옮겼는지 알린다" "$RUN" "접근 차단돼 있던 회원 1명은 정지 상태로"
check "관리자 메모(mb_memo)를 옮긴다 (줄바꿈은 그대로)" "$(psql_q "SELECT admin_memo = E'환불 문의가 잦음\\n전화로 응대' AS ok FROM users WHERE email='hong@old.test'")" "true"
check "  메모가 없는 회원은 비운다" "$(psql_q "SELECT admin_memo IS NULL AS ok FROM users WHERE email='admin@old.test'")" "true"
check "생일(mb_birth)을 월·일로 옮긴다 (19900315)" "$(psql_q "SELECT birth_month || '/' || birth_day AS x FROM users WHERE email='hong@old.test'")" "3/15"
check "  없는 날짜(평년의 2월 29일)는 버린다" "$(psql_q "SELECT birth_month IS NULL AND birth_day IS NULL AS ok FROM users WHERE email='staff@old.test'")" "true"
check "메일 수신 동의(mb_mailling)를 옮긴다" "$(psql_q "SELECT string_agg(email || ':' || marketing_opt_in, ',' ORDER BY email) AS x FROM users WHERE email IN ('admin@old.test','hong@old.test','staff@old.test','weird@old.test')")" "admin@old.test:true,hong@old.test:true,staff@old.test:false,weird@old.test:false"
contains "  몇 명이 동의했는지 알린다" "$RUN" "메일 수신에 동의했던 회원 3명"
contains "이메일 없는 회원은 내부 주소" "$ROLES" "noemail@gnuboard.invalid"
DUP="$(psql_q "SELECT count(*) FROM users WHERE display_name = '중복회원'")"
check "이메일이 겹친 회원은 건너뜀" "$DUP" "0"
NICK="$(psql_q "SELECT display_name FROM users WHERE email = 'hong@old.test'")"
check "닉네임을 표시명으로 쓴다" "$NICK" "길동"
WEIRD="$(psql_q "SELECT password_hash LIKE 'unusable:%' FROM users WHERE email = 'weird@old.test'")"
check "형식 불명 해시는 쓸 수 없는 값으로" "$WEIRD" "true"
LEGACY="$(psql_q "SELECT password_hash LIKE 'legacy:%' FROM users WHERE email = 'hong@old.test'")"
check "레거시 해시로 보존" "$LEGACY" "true"

echo "── 비밀번호 보존 (이전 도구의 성패)"
# 그누보드 MD5('password') = 5f4dcc3b5aa765d61d8327deb882cf99
LOGIN_MD5="$(curl -s -c "$TMP/hong.txt" -X POST "$API/api/auth/login" -H 'content-type: application/json' \
  -d '{"email":"hong@old.test","password":"password"}')"
contains "구형 MD5 비밀번호로 로그인 성공" "$LOGIN_MD5" '"role":"member"'
contains "옮긴 1:1 문의가 그 회원의 문의함에 있다" "$(curl -s -b "$TMP/hong.txt" "$API/api/plugins/brick-helpdesk/my/tickets")" '"ticket_no":"G000001"'
check "틀린 비밀번호는 거부" \
  "$(code -X POST "$API/api/auth/login" -H 'content-type: application/json' \
      -d '{"email":"hong@old.test","password":"wrongpassword"}')" "401"
# bcrypt($2y$) 해시는 'password' 를 담고 있다
LOGIN_BCRYPT="$(curl -s -X POST "$API/api/auth/login" -H 'content-type: application/json' \
  -d '{"email":"admin@old.test","password":"password"}')"
contains "bcrypt(\$2y\$) 비밀번호로 로그인 성공" "$LOGIN_BCRYPT" '"role":"admin"'
check "형식 불명 계정은 비밀번호 로그인 불가" \
  "$(code -X POST "$API/api/auth/login" -H 'content-type: application/json' \
      -d '{"email":"weird@old.test","password":"plaintext-not-a-hash"}')" "401"
check "접근 차단된 회원은 로그인 불가 (비밀번호는 맞다)" \
  "$(code -X POST "$API/api/auth/login" -H 'content-type: application/json' \
      -d '{"email":"noemail@gnuboard.invalid","password":"password"}')" "401"
check "탈퇴 회원은 로그인 불가" \
  "$(code -X POST "$API/api/auth/login" -H 'content-type: application/json' \
      -d '{"email":"left@old.test","password":"password"}')" "401"

echo "── 자동 승급 (약한 해시를 영구히 두지 않는다)"
UPGRADED="$(psql_q "SELECT password_hash LIKE '\$argon2%' FROM users WHERE email = 'hong@old.test'")"
check "첫 로그인 후 argon2 로 승급" "$UPGRADED" "true"
NOT_YET="$(psql_q "SELECT password_hash LIKE 'legacy:%' FROM users WHERE email = 'staff@old.test'")"
check "로그인하지 않은 계정은 아직 레거시" "$NOT_YET" "true"
contains "승급 후에도 같은 비밀번호로 로그인" \
  "$(curl -s -X POST "$API/api/auth/login" -H 'content-type: application/json' \
      -d '{"email":"hong@old.test","password":"password"}')" '"role":"member"'

echo "── 게시판 검증"
BOARDS="$(psql_q "SELECT slug, read_role, write_role, allow_secret FROM board_boards ORDER BY slug")"
contains "공지: 읽기 guest, 쓰기 admin" "$BOARDS" "notice|guest|admin"
contains "자유: 읽기 guest, 쓰기 member" "$BOARDS" "free|guest|member"
contains "비밀게시판: 읽기 manager" "$BOARDS" "secret-room|manager|manager"
contains "비밀글 설정 이어짐" "$BOARDS" "free|guest|member|true"
SLUG="$(psql_q "SELECT count(*) FROM board_boards WHERE slug = 'secret-room'")"
check "밑줄이 하이픈으로 정규화 (secret_room → secret-room)" "$SLUG" "1"
# 회원 레벨 — 역할로만 옮기면 레벨 3 이 2 와 같은 "회원" 이 되어 레벨로 닫은 게시판이 열린다
check "회원 레벨을 그대로 옮긴다 (hong 2 · weird 3 · staff 8)" \
  "$(psql_q "SELECT string_agg(email || ':' || level, ',' ORDER BY email) AS x FROM users WHERE email IN ('hong@old.test','weird@old.test','staff@old.test')")" \
  "hong@old.test:2,staff@old.test:8,weird@old.test:3"
check "게시판 레벨 — 회원 권한이 된 행동에 그 레벨을 남긴다 (쓰기 3 · 다운로드 4, 2 는 남기지 않는다)" \
  "$(psql_q "SELECT coalesce(read_level::text,'-') || '/' || coalesce(write_level::text,'-') || '/' || coalesce(comment_level::text,'-') || '/' || coalesce(download_level::text,'-') AS x FROM board_boards WHERE slug = 'empty'")" "-/3/-/4"
check "운영자 레벨(8) 게시판은 역할로 — 레벨은 남기지 않는다" \
  "$(psql_q "SELECT coalesce(read_level::text,'-') AS x FROM board_boards WHERE slug = 'secret-room'")" "-"
EMPTY_BOARD="$(psql_q "SELECT count(*) FROM board_boards WHERE slug = 'empty'")"
check "글 없는 게시판도 만들어짐" "$EMPTY_BOARD" "1"

echo "── 게시글 검증 (파서가 실제 데이터에서 깨지지 않는가)"
HTML_POST="$(psql_q "SELECT content FROM board_posts WHERE title = '사이트 이용 안내'")"
contains "HTML 글은 그대로" "$HTML_POST" "<p>안녕하세요.</p>"
PLAIN_POST="$(psql_q "SELECT content FROM board_posts WHERE title = '줄바꿈이 있는 평문 공지'")"
contains "평문 줄바꿈이 <br> 로" "$PLAIN_POST" "첫째 줄입니다.<br />"
absent "백슬래시-n 이 문자로 남지 않음" "$PLAIN_POST" '\n둘째'
PAREN="$(psql_q "SELECT content FROM board_comments WHERE content LIKE '%괄호%'")"
contains "본문의 ),( 가 온전히 보존" "$PAREN" "(1,2),(3,4)"
QUOTE="$(psql_q "SELECT content FROM board_comments WHERE content LIKE '%따옴표%'")"
contains "이스케이프된 작은따옴표 복원" "$QUOTE" "It's a test, isn't it?"
contains "이스케이프된 큰따옴표 복원" "$QUOTE" '"큰따옴표"'
ORPHAN="$(psql_q "SELECT count(*) FROM board_comments WHERE content LIKE '%고아 댓글%'")"
check "원글 없는 댓글은 버려짐" "$ORPHAN" "0"
CMT_COUNT="$(psql_q "SELECT comment_count FROM board_posts WHERE title = '사이트 이용 안내'")"
check "댓글 수 재계산" "$CMT_COUNT" "2"
AUTHOR="$(psql_q "SELECT u.email FROM board_posts p JOIN users u ON u.id = p.author_id WHERE p.title = '사이트 이용 안내'")"
check "작성자가 이전된 회원에 연결" "$AUTHOR" "admin@old.test"
GUEST_POST="$(psql_q "SELECT author_id IS NULL, author_name FROM board_posts WHERE title = '비회원이 쓴 글'")"
check "비회원 글은 작성자 없이 이름만" "$GUEST_POST" "true|손님"
SECRET_POST="$(psql_q "SELECT is_secret FROM board_posts WHERE title = '비밀글입니다'")"
check "비밀글 표시 이어짐" "$SECRET_POST" "true"
BAD_DATE="$(psql_q "SELECT created_at IS NOT NULL FROM board_posts WHERE title = '날짜가 이상한 글'")"
check "0000-00-00 날짜는 현재 시각으로 대체" "$BAD_DATE" "true"
HIT="$(psql_q "SELECT view_count, up_count FROM board_posts WHERE title = '사이트 이용 안내'")"
check "조회수·추천수 이어짐" "$HIT" "1523|12"
CATEGORY="$(psql_q "SELECT category FROM board_posts WHERE title = '사이트 이용 안내'")"
check "분류 이어짐" "$CATEGORY" "안내"

echo "── 포인트 이월"
PT_ADMIN="$(psql_q "SELECT sum(remaining) FROM point_ledger pl JOIN users u ON u.id = pl.user_id WHERE u.email = 'admin@old.test'")"
check "admin 잔액 800 (1000+100-300)" "$PT_ADMIN" "800"
PT_HONG="$(psql_q "SELECT count(*) FROM point_ledger pl JOIN users u ON u.id = pl.user_id WHERE u.email = 'hong@old.test'")"
check "전액 사용한 회원은 이월 없음" "$PT_HONG" "0"
PT_REASON="$(psql_q "SELECT DISTINCT reason FROM point_ledger WHERE ref_type = 'gnuboard.carryover'")"
check "이월 사유 표기" "$PT_REASON" "그누보드 이월"
PT_EXP="$(psql_q "SELECT count(*) FROM point_ledger WHERE ref_type = 'gnuboard.carryover' AND expires_at IS NOT NULL")"
check "이월 포인트에 임의 만료를 붙이지 않음" "$PT_EXP" "0"

echo "══ 영카트 (쇼핑몰) ══"
echo "── 리허설이 쇼핑몰을 보고한다"
contains "분류 5개" "$AN" '"categories":5'
contains "상품 4개" "$AN" '"products":4'
contains "판매중 2 · 품절 1 · 숨김 1" "$AN" '"productStatus":{"selling":2,"soldout":1,"hidden":1}'
contains "사용 중인 옵션 4개 (io_use=0 제외, 추가옵션 포함)" "$AN" '"options":4'
contains "주문 5건" "$AN" '"orders":5'
contains "주문 항목 6개 (장바구니 1건 제외)" "$AN" '"orderItems":6'
contains "완료 → delivered" "$AN" '{"from":"완료","to":"delivered","count":1}'
contains "입금 → paid" "$AN" '{"from":"입금","to":"paid","count":1}'
contains "취소 → cancelled" "$AN" '{"from":"취소","to":"cancelled","count":1}'
contains "알 수 없는 상태는 pending" "$AN" '{"from":"이상한상태","to":"pending","count":1}'
contains "알 수 없는 상태 경고" "$AN" "알 수 없는 주문 상태"
contains "매출은 취소·반품 제외 (22000+44000+85000+23000 — 넷째는 쇼핑백 1,000 을 더한 주문)" "$AN" '"revenue":174000'
contains "이미지 파일 안내" "$AN" "data/item/"
# 상품 후기 · 문의 — 예전에는 "구매 검증을 다시 할 수 없다" 며 버려서 이전한 날 후기가 0건이 됐다
contains "상품 후기 7건을 센다" "$AN" '"reviews":7'
contains "상품 문의 5건을 센다" "$AN" '"inquiries":5'
contains "기획전 2개를 센다" "$AN" '"events":2'
contains "쿠폰 11개를 센다" "$AN" '"coupons":11'
contains "  '옮기지 않는 것' 에는 배송비 쿠폰만" "$AN" "배송비 쿠폰 1개"
absent "  '옮기지 않는 것' 에 기획전이 없다" "$AN" "진열 구성이 달라"
absent "  '옮기지 않는 것' 에 상품 후기 · 문의가 없다" "$AN" "구매 검증을 다시 할 수 없어"
contains "장바구니는 옮기지 않음" "$AN" "주문되지 않은 장바구니"
absent "지원하지 않는다는 옛 안내는 사라짐" "$AN" "아직 지원하지 않습니다"

echo "── 분류 계층 (ca_id 앞자리가 부모)"
CATS="$(psql_q "SELECT slug, name FROM shop_categories ORDER BY slug")"
contains "대분류 의류" "$CATS" "cat-10|의류"
contains "중분류 상의" "$CATS" "cat-1010|상의"
PARENT="$(psql_q "SELECT p.slug FROM shop_categories c JOIN shop_categories p ON p.id = c.parent_id WHERE c.slug = 'cat-1010'")"
check "상의의 부모는 의류" "$PARENT" "cat-10"
TOP="$(psql_q "SELECT parent_id IS NULL FROM shop_categories WHERE slug = 'cat-10'")"
check "대분류는 부모 없음" "$TOP" "true"
HIDDEN_CAT="$(psql_q "SELECT is_visible FROM shop_categories WHERE slug = 'cat-30'")"
check "ca_use=0 은 숨김" "$HIDDEN_CAT" "false"

echo "── 상품"
PRODUCTS="$(psql_q "SELECT name, price, list_price, stock, status FROM shop_products ORDER BY name")"
contains "판매중 상품 (정가 25000 > 판매가 19000 이므로 유지)" "$PRODUCTS" "기본 티셔츠|19000|25000|50|selling"
contains "it_soldout=1 → soldout" "$PRODUCTS" "청바지|39000||0|soldout"
contains "it_use=0 → hidden (draft 가 아니다)" "$PRODUCTS" "단종된 상품|10000||0|hidden"
# 영카트 배송비 유형: 1 무료배송 · 2 조건부 무료(기준 미만이면 받는다). 예전에는 2 를 무료로, 1 을 유료로 옮겼다
check "it_sc_type=1 → 무료배송 · 2(조건부 무료) → 무료가 아니다" "$(psql_q "SELECT string_agg(name || '=' || free_shipping, ',' ORDER BY name) AS x FROM shop_products WHERE name IN ('운동화', '청바지')")" "운동화=false,청바지=true"
# 상품별 배송비 — 조건부 무료(2: 3,000원, 100,000원 이상 무료) · 수량별(4: 3개마다 2,500원, 착불)
check "  조건부 무료 · 수량별 배송비를 그대로 옮긴다 (기본 배송비 상품은 비운다)" "$(psql_q "SELECT string_agg(name || '=' || coalesce(shipping_fee::text, '-') || '/' || shipping_free_over || '/' || shipping_per_qty, ',' ORDER BY name) AS x FROM shop_products WHERE name IN ('운동화', '단종된 상품', '기본 티셔츠')")" "기본 티셔츠=-/0/0,단종된 상품=2500/0/3,운동화=3000/100000/0"
contains "  상품별 배송비를 옮긴 상품 수를 알린다" "$RUN" "상품 2개의 상품별 배송비"
# 착불(it_sc_method 1) 은 착불로 — 예전에는 받을 때 내던 배송비를 결제에 얹어 받았다. 사용자선택(2) 은 사용자선택으로
# (예전에는 선불로 두고 알렸다 — 손님이 고를 길이 없었다)
check "  착불은 착불로 (단종된 상품) · 사용자선택은 사용자선택으로 (운동화)" "$(psql_q "SELECT string_agg(name || '=' || shipping_cod || '/' || shipping_choice, ',' ORDER BY name) AS x FROM shop_products WHERE name IN ('운동화', '단종된 상품', '기본 티셔츠')")" "기본 티셔츠=false/false,단종된 상품=true/false,운동화=false/true"
contains "  착불로 옮겼다고 알린다" "$RUN" "착불로 받던 상품 1개를 착불로 옮겼습니다"
contains "  사용자선택을 옮겼다고 알린다 (고르지 않으면 선불)" "$RUN" "사용자선택) 1개를 옮겼습니다 — 손님이 주문서에서 선불 · 착불을 고르고"
# 쇼핑몰 배송비 (g5_shop_default) — 예전에는 옮기지 않아 Brick 기본값(3,000원 · 5만 원 이상 무료)으로 받았다.
# 픽스처는 상한가 "30000;20,000원;50000" · 배송비 "3000;4000;2000" — 숫자만 읽고 금액 순으로
SHOPSET() { psql_q "SELECT (value->>'shippingFee') || '|' || replace(value->>'shippingSteps', E'\n', ';') || '|' || (value->>'freeShippingOver') AS x FROM site_settings WHERE key = 'plugin:brick-shop:settings'"; }
check "영카트 금액별 차등 배송비 → 기본 4,000 · 2만 원부터 3,000 · 3만 원부터 2,000 · 5만 원부터 무료" "$(SHOPSET)" "4000|20000|3000;30000|2000|50000"
contains "  옮겼다고 알린다" "$RUN" "영카트의 배송비를 옮겼습니다 — 기본 4,000원 · 20,000원 이상 3,000원 · 30,000원 이상 2,000원 · 50,000원 이상 무료."
# 희망배송일 — 픽스처는 de_hope_date_use 1 · de_hope_date_after 3. 영카트는 고를 수 있는 날이 일주일로 고정이다
check "영카트 희망배송일 설정 → 켬 · 3일 뒤부터 · 7일" "$(psql_q "SELECT concat_ws('|', value->>'hopeDateUse', value->>'hopeDateAfter', value->>'hopeDateDays') AS x FROM site_settings WHERE key = 'plugin:brick-shop:settings'")" "true|3|7"
contains "  옮겼다고 알린다" "$RUN" "영카트의 희망배송일(3일 뒤부터 7일)을 옮겼습니다."
check "영카트 장바구니 보관 기간 → 10일" "$(psql_q "SELECT value->>'cartKeepDays' AS x FROM site_settings WHERE key = 'plugin:brick-shop:settings'")" "10"
contains "  옮겼다고 알린다" "$RUN" "영카트의 장바구니 보관 기간(10일)을 옮겼습니다 — 담은 지 10일이 지난 상품은 장바구니에서 빠집니다."
check "주문의 희망배송일을 옮긴다" "$(psql_q "SELECT hope_date FROM shop_orders WHERE order_no = '20210601-0000001'")" "2021-06-04"
check "  고르지 않은 주문(0000-00-00) · 없는 날(2월 30일)은 비운다" "$(psql_q "SELECT count(*) AS n FROM shop_orders WHERE order_no IN ('20210602-0000002', '20210603-0000003') AND hope_date IS NULL")" "2"
# 최소 · 최대 구매수량 — 청바지 2~5개. 티셔츠의 최소 1 은 제한이 없는 것과 같다
check "최소 · 최대 구매수량을 옮긴다 (영카트의 최소 1 은 제한 없음)" "$(psql_q "SELECT string_agg(name || '=' || buy_min_qty || '/' || buy_max_qty, ',' ORDER BY name) AS x FROM shop_products WHERE name IN ('청바지', '기본 티셔츠')")" "기본 티셔츠=0/0,청바지=2/5"
contains "  옮긴 상품 수를 알린다" "$RUN" "상품 1개의 최소 · 최대 구매수량"
# 상품별 구매 적립 — 티셔츠 정한 점수 500 · 운동화 구매가의 5% · 청바지 0 은 쇼핑몰 적립률
check "상품별 구매 적립을 옮긴다 (정한 점수 · 비율 · 0 은 쇼핑몰 적립률)" "$(psql_q "SELECT string_agg(name || '=' || point_mode || '/' || point_value, ',' ORDER BY name) AS x FROM shop_products WHERE name IN ('기본 티셔츠', '운동화', '청바지')")" "기본 티셔츠=fixed/500,운동화=rate/5,청바지=default/0"
contains "  적립을 옮긴 상품 수를 알린다" "$RUN" "상품 2개의 상품별 구매 적립"
# 쿠폰 적용 제외 — 청바지(it_nocoupon) · 신발 분류(ca_nocoupon). 분류에 표시하면 운동화도 빠진다(쇼핑몰이 위 분류까지 본다)
check "쿠폰 적용 제외 상품 · 분류를 옮긴다" "$(psql_q "SELECT (SELECT string_agg(name, ',' ORDER BY name) FROM shop_products WHERE no_coupon) || '|' || (SELECT string_agg(name, ',' ORDER BY name) FROM shop_categories WHERE no_coupon) AS x")" "청바지|신발"
contains "  옮긴 수를 알린다" "$RUN" "쿠폰 적용 제외로 정한 분류 · 상품 2개"
LIST_PRICE="$(psql_q "SELECT list_price FROM shop_products WHERE name = '청바지'")"
check "정가가 판매가보다 낮으면 버림 (할인 표시가 거꾸로 된다)" "$LIST_PRICE" ""
SLUG="$(psql_q "SELECT slug FROM shop_products WHERE name = '기본 티셔츠'")"
contains "한글 상품명은 id 로 slug 생성" "$SLUG" "item-"
CAT_LINK="$(psql_q "SELECT c.name FROM shop_products p JOIN shop_categories c ON c.id = p.category_id WHERE p.name = '기본 티셔츠'")"
check "상품이 분류에 연결" "$CAT_LINK" "상의"
IMGS="$(psql_q "SELECT image_url, images FROM shop_products WHERE name = '기본 티셔츠'")"
contains "대표 이미지 경로 (주소 변환됨)" "$IMGS" "/uploads/item/tshirt1.jpg"
contains "추가 이미지도" "$IMGS" "tshirt2.jpg"
HIT="$(psql_q "SELECT view_count FROM shop_products WHERE name = '기본 티셔츠'")"
check "조회수 이어짐" "$HIT" "342"

echo "── 옵션 (조합형을 한 줄로 펼친다)"
OPTS="$(psql_q "SELECT name, extra_price, stock FROM shop_product_options ORDER BY sort_order")"
contains "조합 옵션 그대로" "$OPTS" "흰색,M|0|15"
contains "추가금 있는 옵션" "$OPTS" "검정,L|1000|5"
OPT_N="$(psql_q "SELECT count(*) FROM shop_product_options")"
check "io_use=0 은 제외 (4개)" "$OPT_N" "4"
echo "── 추가옵션 (io_type 1) 은 추가옵션으로 — 선택옵션으로 옮기면 쇼핑백이 상품가 + 1,000원짜리 변형이 된다"
check "  쇼핑백은 추가옵션, 값 그대로" "$(psql_q "SELECT kind || '|' || extra_price || '|' || stock AS x FROM shop_product_options WHERE name = '쇼핑백'")" "supply|1000|100"
check "  선택옵션은 그대로 choice" "$(psql_q "SELECT string_agg(DISTINCT kind, ',') AS x FROM shop_product_options WHERE name <> '쇼핑백'")" "choice"
contains "  추가옵션 경고" "$RUN" "추가옵션 1개를 옮겼습니다"

echo "── 주문"
ORDERS="$(psql_q "SELECT order_no, status, payment_status, subtotal, discount, shipping_fee, total FROM shop_orders ORDER BY order_no")"
contains "완료 주문" "$ORDERS" "20210601-0000001|delivered|paid|19000|0|3000|22000"
contains "입금 주문" "$ORDERS" "20210602-0000002|paid|paid|39000|0|5000|44000"
contains "취소 주문은 미결제" "$ORDERS" "20210604-0000004|cancelled|unpaid"
contains "알 수 없는 상태는 입금대기" "$ORDERS" "20210605-0000005|pending|unpaid"
# 금액이 맞지 않는 주문: 89000 + 0 = 89000 인데 실제로 받은 것은 85000 → 차액 4000 을 할인으로
MISMATCH="$(psql_q "SELECT subtotal, discount, shipping_fee, total FROM shop_orders WHERE order_no = '20210603-0000003'")"
check "금액 불일치는 할인으로 흡수 (실제로 받은 돈이 총액이다)" "$MISMATCH" "89000|4000|0|85000"
ORDER_NO_KEPT="$(psql_q "SELECT count(*) FROM shop_orders WHERE order_no = '20210601-0000001'")"
check "영카트 주문번호를 그대로 쓴다 (고객이 아는 번호)" "$ORDER_NO_KEPT" "1"
LINKED="$(psql_q "SELECT u.email FROM shop_orders o JOIN users u ON u.id = o.user_id WHERE o.order_no = '20210601-0000001'")"
check "회원 주문이 이전된 회원에 연결" "$LINKED" "hong@old.test"
GUEST="$(psql_q "SELECT user_id IS NULL FROM shop_orders WHERE order_no = '20210603-0000003'")"
check "비회원 주문은 회원 연결 없음" "$GUEST" "true"
PAID_AT="$(psql_q "SELECT paid_at IS NOT NULL FROM shop_orders WHERE order_no = '20210601-0000001'")"
check "결제된 주문은 결제 시각 기록" "$PAID_AT" "true"
UNPAID_AT="$(psql_q "SELECT paid_at IS NULL FROM shop_orders WHERE order_no = '20210604-0000004'")"
check "미결제 주문은 결제 시각 없음" "$UNPAID_AT" "true"
METHOD="$(psql_q "SELECT payment_method FROM shop_orders WHERE order_no = '20210601-0000001'")"
check "결제수단 원문 보존 (통계에 쓴다)" "$METHOD" "카드"

echo "── 옮겨 온 옛 주문은 미결제 자동 취소가 건드리지 않는다"
# 영카트의 '주문'(미입금)·알 수 없는 상태는 결제대기로 옮겨진다. 몇 년 전 것이라 자동 취소가
# 첫 정리에서 한꺼번에 취소하면, 차감한 적 없는 재고를 되돌려 재고가 부풀고 옛 손님에게
# 취소 메일이 한꺼번에 간다.
check "옮겨 온 주문에 모두 표시가 남는다" \
  "$(psql_q "SELECT count(*) FROM shop_orders WHERE imported_from IS NULL")" "0"
absent "옮겨 온 옛 미입금 주문은 자동 취소되지 않는다" \
  "$(curl -s -b "$CK" -X POST "$API/api/plugins/brick-shop/admin/orders/unpaid-sweep")" "20210605-0000005"
check "그 주문은 결제대기 그대로" "$(psql_q "SELECT status FROM shop_orders WHERE order_no='20210605-0000005'")" "pending"
# 이 표시가 생기기 **전에** 옮긴 사이트 — 0021 이 찾아서 채워야 한다. 주문번호 모양으로는
# 가릴 수 없다(이 시험 데이터부터 우리 번호와 같은 YYYYMMDD-NNNNNNN 이다). id(UUIDv7)에 든
# 행을 넣은 시각과 원래 주문일의 차이로 찾는다.
psql_q "UPDATE shop_orders SET imported_from = NULL" >/dev/null
psql_q "$(sed -n '/^UPDATE shop_orders SET imported_from/,/;$/p' "$ROOT/plugins/brick-shop/migrations/0021_order_origin.sql")" >/dev/null
check "표시 전에 옮긴 주문도 0021 이 찾아낸다 (id 시각 ≫ 주문일)" \
  "$(psql_q "SELECT count(*) FROM shop_orders WHERE imported_from IS NULL")" "0"

echo "── 우편번호와 주소"
ZIP_OLD="$(psql_q "SELECT postcode FROM shop_orders WHERE order_no = '20210601-0000001'")"
check "구버전 우편번호 (od_zip1+od_zip2)" "$ZIP_OLD" "063-000"
ZIP_NEW="$(psql_q "SELECT postcode FROM shop_orders WHERE order_no = '20210603-0000003'")"
check "5자리 우편번호" "$ZIP_NEW" "12345"
ADDR="$(psql_q "SELECT address1, address2 FROM shop_orders WHERE order_no = '20210601-0000001'")"
check "주소 세 칸을 합침" "$ADDR" "서울시 강남구|101동 202호 문앞"
RECEIVER="$(psql_q "SELECT receiver_name, receiver_phone FROM shop_orders WHERE order_no = '20210602-0000002'")"
check "받는 사람 정보" "$RECEIVER" "받는사람|010-7777-6666"
MEMO="$(psql_q "SELECT delivery_memo FROM shop_orders WHERE order_no = '20210601-0000001'")"
check "배송 메모" "$MEMO" "부재시 경비실"

echo "── 주문 항목"
ITEMS="$(psql_q "SELECT count(*) FROM shop_order_items")"
check "주문 항목 6개 (장바구니 제외)" "$ITEMS" "6"
check "추가옵션 항목은 io_price 만이 단가 (19000+1000 이 아니다) · 추가옵션 표시" "$(psql_q "SELECT unit_price || '|' || line_total || '|' || is_supply AS x FROM shop_order_items WHERE option_name = '쇼핑백'")" "1000|1000|true"
check "선택옵션 항목은 추가옵션이 아님" "$(psql_q "SELECT count(*) FROM shop_order_items WHERE is_supply AND option_name <> '쇼핑백'")" "0"
ITEM="$(psql_q "SELECT product_name, option_name, unit_price, quantity, line_total FROM shop_order_items oi JOIN shop_orders o ON o.id=oi.order_id WHERE o.order_no='20210601-0000001'")"
check "항목 내용" "$ITEM" "기본 티셔츠|흰색,M|19000|1|19000"
OPT_PRICE="$(psql_q "SELECT unit_price FROM shop_order_items oi JOIN shop_orders o ON o.id=oi.order_id WHERE o.order_no='20210604-0000004'")"
check "옵션 추가금이 단가에 더해짐 (19000+1000)" "$OPT_PRICE" "20000"
LINKED_ITEM="$(psql_q "SELECT p.name FROM shop_order_items oi JOIN shop_products p ON p.id = oi.product_id JOIN shop_orders o ON o.id=oi.order_id WHERE o.order_no='20210602-0000002'")"
check "항목이 상품에 연결" "$LINKED_ITEM" "청바지"
CART_ONLY="$(psql_q "SELECT count(*) FROM shop_order_items WHERE quantity = 2")"
check "주문되지 않은 장바구니는 옮기지 않음" "$CART_ONLY" "0"

echo "── 판매수량은 취소·반품을 제외하고 다시 센다"
SOLD="$(psql_q "SELECT sold_count FROM shop_products WHERE name = '기본 티셔츠'")"
check "티셔츠 판매 2개 (완료1 + 이상한상태1, 취소 · 쇼핑백 제외)" "$SOLD" "2"
SOLD_JEANS="$(psql_q "SELECT sold_count FROM shop_products WHERE name = '청바지'")"
check "청바지 판매 1개" "$SOLD_JEANS" "1"

echo "── 과거 주문을 옮겨도 재고가 줄지 않는다"
# 이미 팔린 것은 영카트 재고에 반영되어 있고 그 최종값을 가져온다.
# 여기서 또 차감하면 재고가 음수가 된다.
STOCK="$(psql_q "SELECT stock FROM shop_products WHERE name = '기본 티셔츠'")"
check "재고는 영카트 값 그대로 (50)" "$STOCK" "50"

echo "── 옛 주소 잇기 (검색엔진 · 외부 링크의 그누보드 주소가 404 가 되지 않는다)"
# 렌더는 5분 캐시된다 — 요청마다 nonce 를 붙인다
legacy() { curl -s "$API/api/render/page?path=$1&_=$RANDOM$RANDOM"; }
SECRET_ID="$(psql_q "SELECT id FROM board_posts WHERE title = '비밀글입니다'")"
GUEST_ID="$(psql_q "SELECT id FROM board_posts WHERE title = '비회원이 쓴 글'")"
contains "옮긴 결과가 이은 수를 알린다" "$RUN" '"legacyUrls":'
contains "옛 글 주소 → 새 글 (301)" "$(legacy 'bbs/board.php&bo_table=free&wr_id=2')" "\"status\":301,\"location\":\"/board/free/$SECRET_ID\""
contains "bo_table 대소문자를 가리지 않는다 (그누보드처럼)" "$(legacy 'bbs/board.php&bo_table=FREE&wr_id=2')" "/board/free/$SECRET_ID"
contains "목록 주소는 게시판으로 (page 같은 인자는 버린다)" "$(legacy 'bbs/board.php&bo_table=free&page=3')" '"location":"/board/free"'
contains "짧은 주소 /free/2 도" "$(legacy 'free/2')" "/board/free/$SECRET_ID"
contains "짧은 주소 /free 도" "$(legacy 'free')" '"location":"/board/free"'
contains "내용관리 주소 → 옮긴 페이지" "$(legacy 'bbs/content.php&co_id=company')" '"location":"/company"'
ITEM_SLUG="$(psql_q "SELECT slug FROM shop_products WHERE name = '기본 티셔츠'")"
contains "상품 주소 → 옮긴 상품" "$(legacy 'shop/item.php&it_id=20200101120000')" "\"location\":\"/shop/$ITEM_SLUG\""
contains "첫 화면 index.php → /" "$(legacy 'index.php')" '"location":"/"'
# 빈 사이트(스타터 없이 설치)에 옮겼다 — /board · /shop 을 그릴 페이지가 없으면 이어 봐야 404 다
contains "게시판을 그릴 /board 페이지가 없어 만들었다고 알린다" "$RUN" "/board 페이지가 없어 만들었습니다"
contains "상품을 그릴 /shop 페이지도" "$RUN" "/shop 페이지가 없어 만들었습니다"
contains "이어진 새 글 주소가 실제로 열린다" "$(legacy "board/free/$GUEST_ID")" '"status":200'
contains "이어진 새 게시판 주소도" "$(legacy 'board/free')" '"status":200'
contains "이어진 새 상품 주소도" "$(legacy "shop/$ITEM_SLUG")" '"status":200'
contains "영카트 기획전 주소 → 옮긴 기획전" "$(legacy 'shop/event.php&ev_id=1')" '"location":"/shop/event/event-1"'
contains "영카트 히트상품 주소 → 히트상품 기획전" "$(legacy 'shop/listtype.php&type=1')" '"location":"/shop/event/hit"'
absent "  상품이 없던 유형의 주소는 어디로도 잇지 않는다 (없는 기획전으로 보내지 않는다)" "$(legacy 'shop/listtype.php&type=3')" '"location"'
contains "  번호 없는 기획전 주소 → 기획전 목록" "$(legacy 'shop/event.php')" '"location":"/shop/event"'
HIT_PAGE="$(legacy 'shop/event/hit')"
contains "  이어진 히트상품이 실제로 열린다" "$HIT_PAGE" "히트상품"
contains "  상품이 보인다" "$HIT_PAGE" "청바지"
absent "  팔지 않는 상품은 보이지 않는다" "$HIT_PAGE" "단종된 상품"
ITEM_PAGE="$(legacy "shop/$ITEM_SLUG")"
contains "  옮긴 고시가 상품 화면에 — 영카트 키에 법정 항목 이름을 붙여" "$ITEM_PAGE" '<th scope=\"row\">제품소재</th><td>면 100%</td>'
contains "  A/S 항목도" "$ITEM_PAGE" 'A/S 책임자와 전화번호</th><td>달빛상회 02-1234-5678'
contains "  옮긴 값도 이스케이프한다" "$ITEM_PAGE" '찬물 손세탁 &lt;주의&gt;'
contains "영카트 쿠폰존 주소 → 새 쿠폰존" "$(legacy 'shop/couponzone.php')" '"location":"/shop/coupon-zone"'
contains "영카트 사용후기 모아보기 → 새 후기 모아보기" "$(legacy 'shop/itemuselist.php')" '"location":"/shop/reviews"'
contains "영카트 상품문의 모아보기 → 새 문의 모아보기" "$(legacy 'shop/itemqalist.php')" '"location":"/shop/qna"'
contains "  이어진 쿠폰존이 실제로 열린다 (옮겨 만든 shop 페이지가 상품 slug 로 집지 않는다)" "$(legacy 'shop/coupon-zone')" 'id=\"brick-zone\"'
contains "  이어진 후기 모아보기가 실제로 열린다 (shop 페이지가 상품 slug 로 집지 않는다)" "$(legacy 'shop/reviews')" 'id=\"brick-review-board\"'
contains "  이어진 문의 모아보기가 실제로 열린다" "$(legacy 'shop/qna')" 'id=\"brick-qna-board\"'
RB_HTML="$(legacy 'shop/reviews')"
contains "  후기 모아보기에 옮긴 후기가 보인다" "$RB_HTML" "정말 편해요"
contains "  옮긴 주문으로 확인한 후기에 구매확인 표시" "$RB_HTML" "구매확인"
absent "  승인 전 후기는 보이지 않는다" "$RB_HTML" "색이 사진과 달라요"
QNA_HTML="$(legacy 'shop/qna')"
contains "  문의 모아보기에 옮긴 공개 문의가 보인다" "$QNA_HTML" "세탁 방법이 궁금해요"
absent "  옮긴 비밀 문의의 본문은 손님에게 가지 않는다" "$QNA_HTML" "서울시 강남구 101동"
absent "  비회원 비밀 문의의 연락처도" "$QNA_HTML" "010-9090-8080"
# 그누보드 5.4 의 "글 제목 주소"(cf_bbs_rewrite 2) — 주소에 글 번호가 없다 (wr_seo_title · co_seo_title)
IMG_ID="$(psql_q "SELECT id FROM board_posts WHERE title = '이미지가 있는 글'")"
contains "제목 주소 /free/비회원이-쓴-글 → 그 글" "$(legacy 'free/%EB%B9%84%ED%9A%8C%EC%9B%90%EC%9D%B4-%EC%93%B4-%EA%B8%80')" "\"location\":\"/board/free/$GUEST_ID\""
contains "  프록시가 인코딩된 채로 넘겨도" "$(legacy 'free/%25EB%25B9%2584%25ED%259A%258C%25EC%259B%2590%25EC%259D%25B4-%25EC%2593%25B4-%25EA%25B8%2580')" "/board/free/$GUEST_ID"
contains "  제목 주소의 대소문자를 가리지 않는다" "$(legacy 'free/IMAGE-POST')" "/board/free/$IMG_ID"
contains "  내용관리의 제목 주소 /content/회사-소개" "$(legacy 'content/%ED%9A%8C%EC%82%AC-%EC%86%8C%EA%B0%9C')" '"location":"/company"'
contains "  /content/<co_id> 도" "$(legacy 'content/company')" '"location":"/company"'
contains "  없는 제목은 404 그대로" "$(legacy 'free/%EC%97%86%EB%8A%94-%EA%B8%80')" '"status":404'
contains "없는 글 번호는 404 그대로" "$(legacy 'bbs/board.php&bo_table=free&wr_id=999')" '"status":404'
absent "이동 응답에 내부 키를 싣지 않는다" "$(legacy 'bbs/board.php&bo_table=free&wr_id=2')" "legacyKey"
sleep 1
HITS="$(psql_q "SELECT hits FROM legacy_urls WHERE source = 'board:free:2'")"
[[ "${HITS:-0}" -ge 3 ]] && ok "옛 주소로 들어온 횟수를 센다 ($HITS)" || bad "옛 주소로 들어온 횟수를 센다 (기대 3 이상, 실제 $HITS)"
psql_q "INSERT INTO legacy_urls (source, target) VALUES ('board:evil', '//evil.example/x'), ('board:evil2', '/ok' || chr(10) || 'x')" >/dev/null
contains "다른 도메인으로는 보내지 않는다 (열린 리다이렉트)" "$(legacy 'bbs/board.php&bo_table=evil')" '"status":404'
contains "줄바꿈이 든 주소도 보내지 않는다" "$(legacy 'bbs/board.php&bo_table=evil2')" '"status":404'
psql_q "INSERT INTO pages (id, slug, title, blocks, plain_text, status, seo, published_at) VALUES (gen_random_uuid(), 'free', '운영자 페이지', '[]'::jsonb, '', 'published', '{}'::jsonb, now())" >/dev/null
contains "운영자가 만든 페이지가 옛 주소보다 먼저다" "$(legacy 'free')" '"status":200'
psql_q "DELETE FROM pages WHERE slug = 'free'" >/dev/null

echo "── 멱등성 (다시 실행해도 중복이 없다)"
# 대응표가 생기기 전에 옮긴 사이트를 흉내 낸다 — 글 하나의 대응을 지우고 다시 실행해도 그 글이 두 벌이 되지 않아야 한다
psql_q "DELETE FROM legacy_urls WHERE source = 'board:free:2'" >/dev/null
WALLET1="$(psql_q "SELECT count(*) AS n FROM shop_user_coupons")"
RUN2="$(curl -s -b "$CK" -X POST "$MG/run" -H 'content-type: application/json' --data-binary "@$TMP/body.json")"
contains "두 번째 실행은 회원을 건너뜀" "$RUN2" '"created":0'
contains "게시판도 건너뜀" "$RUN2" '"boards":{"created":0'
DUP_MEMBERS="$(psql_q "SELECT count(*) FROM users WHERE email = 'hong@old.test'")"
check "회원 중복 없음" "$DUP_MEMBERS" "1"
DUP_BOARDS="$(psql_q "SELECT count(*) FROM board_boards WHERE slug = 'notice'")"
check "게시판 중복 없음" "$DUP_BOARDS" "1"
check "게시글 중복 없음 (게시판이 이미 있어도 글을 다시 넣지 않는다)" "$(psql_q "SELECT count(*) AS n FROM board_posts WHERE title = '비밀글입니다'")" "1"
check "댓글 중복 없음 (이미 옮긴 글의 댓글을 다시 붙이지 않는다)" "$(psql_q "SELECT count(*) AS n FROM board_comments")" "2"
check "첨부 중복 없음" "$(psql_q "SELECT count(*) AS n FROM board_attachments")" "3"
contains "다시 실행하면 이미 옮긴 글은 건너뛴다" "$RUN2" '"posts":{"created":0,"skipped":6}'
absent "다시 실행해도 같은 배송비면 조용하다" "$RUN2" "배송비를 덮지 않았습니다"
absent "  희망배송일도" "$RUN2" "켜지 않았습니다"
absent "  장바구니 보관 기간도" "$RUN2" "맞추지 않았습니다"
absent "  다시 옮겼다고 하지 않는다" "$RUN2" "옮겼습니다 — 담은 지"
# 운영자가 쇼핑몰 설정에서 배송비를 고친 뒤 다시 실행해도 덮지 않는다
curl -s -b "$CK" "$API/api/plugins/brick-shop/admin/settings" | python3 -c "import json,sys;d=json.load(sys.stdin);d['shippingFee']=2500;d['shippingSteps']='';d['hopeDateUse']=False;d['cartKeepDays']=7;print(json.dumps(d))" > "$TMP/shopset.json"
curl -s -b "$CK" -X PUT "$API/api/plugins/brick-shop/admin/settings" -H 'content-type: application/json' --data-binary "@$TMP/shopset.json" -o /dev/null
RUN4="$(curl -s -b "$CK" -X POST "$MG/run" -H 'content-type: application/json' --data-binary "@$TMP/body.json")"
check "운영자가 고친 배송비는 다시 실행해도 그대로" "$(SHOPSET)" "2500||50000"
contains "  덮지 않고 영카트의 값을 알린다" "$RUN4" "배송비를 덮지 않았습니다. 영카트의 배송비는 기본 4,000원"
check "운영자가 끈 희망배송일은 다시 켜지 않는다" "$(psql_q "SELECT value->>'hopeDateUse' AS x FROM site_settings WHERE key = 'plugin:brick-shop:settings'")" "false"
contains "  영카트는 받았다고 알린다" "$RUN4" "희망배송일(3일 뒤부터 7일)을 켜지 않았습니다"
check "운영자가 고친 장바구니 보관 기간은 그대로" "$(psql_q "SELECT value->>'cartKeepDays' AS x FROM site_settings WHERE key = 'plugin:brick-shop:settings'")" "7"
contains "  영카트의 값을 알린다" "$RUN4" "장바구니 보관 기간(10일)을 맞추지 않았습니다"
# 운영자가 희망배송일을 켜 둔 채 며칠 뒤만 바꿨다면 그 가게의 선택이다 — 다시 실행해도 알리지 않는다
curl -s -b "$CK" "$API/api/plugins/brick-shop/admin/settings" | python3 -c "import json,sys;d=json.load(sys.stdin);d['hopeDateUse']=True;d['hopeDateAfter']=1;print(json.dumps(d))" > "$TMP/shopset2.json"
curl -s -b "$CK" -X PUT "$API/api/plugins/brick-shop/admin/settings" -H 'content-type: application/json' --data-binary "@$TMP/shopset2.json" -o /dev/null
RUN5="$(curl -s -b "$CK" -X POST "$MG/run" -H 'content-type: application/json' --data-binary "@$TMP/body.json")"
absent "희망배송일을 켜 둔 가게는 며칠 뒤가 달라도 조용하다" "$RUN5" "희망배송일(3일 뒤부터 7일)을 켜지 않았습니다"
absent "다시 실행해도 지난번에 옮긴 메뉴를 '이미 있다' 고 하지 않는다" "$RUN2" "머리 메뉴가 이미 있어"
contains "옛 주소는 지운 하나만 새로 센다 (나머지는 이미 이어져 있다)" "$RUN2" '"legacyUrls":1,'
check "대응표가 생기기 전에 옮긴 글도 알아보고 옛 주소를 다시 잇는다" "$(psql_q "SELECT l.target_id::text = p.id::text AS same FROM legacy_urls l JOIN board_posts p ON p.title = '비밀글입니다' WHERE l.source = 'board:free:2'")" "true"
PT_AFTER="$(psql_q "SELECT sum(remaining) FROM point_ledger pl JOIN users u ON u.id = pl.user_id WHERE u.email = 'admin@old.test'")"
check "포인트가 두 배로 늘지 않음" "$PT_AFTER" "800"
contains "상품도 건너뜀" "$RUN2" '"products":0'
contains "주문도 건너뜀" "$RUN2" '"orders":0'
DUP_PRODUCTS="$(psql_q "SELECT count(*) FROM shop_products WHERE name = '기본 티셔츠'")"
check "상품 중복 없음" "$DUP_PRODUCTS" "1"
DUP_ORDERS="$(psql_q "SELECT count(*) FROM shop_orders WHERE order_no = '20210601-0000001'")"
check "주문 중복 없음" "$DUP_ORDERS" "1"
DUP_ITEMS="$(psql_q "SELECT count(*) FROM shop_order_items")"
check "주문 항목 중복 없음" "$DUP_ITEMS" "6"
contains "FAQ 도 건너뜀 (이미 옮긴 분류의 질문은 다시 넣지 않는다)" "$RUN2" '"faqs":{"categories":0,"created":0}'
contains "1:1 문의도 건너뜀" "$RUN2" '"tickets":{"created":0,"replies":0}'
contains "상품 후기 · 문의도 건너뜀 (비회원 글도 원래 번호로 알아본다)" "$RUN2" '"itemReviews":{"created":0,"verified":0},"itemInquiries":{"created":0}'
contains "쿠폰도 건너뛴다 (같은 번호가 있으면 건드리지 않는다)" "$RUN2" '"coupons":{"created":0,"issued":0}'
check "쿠폰함 중복 없음" "$(psql_q "SELECT count(*) AS n FROM shop_user_coupons")" "$WALLET1"
contains "기획전도 건너뛰고 (같은 주소가 있으면 건드리지 않는다)" "$RUN2" '"collections":{"created":0,"items":0}'
check "기획전 상품 중복 없음" "$(psql_q "SELECT count(*) AS n FROM shop_collection_items")" "8"
check "상품 후기 · 문의 중복 없음" "$(psql_q "SELECT (SELECT count(*) FROM shop_reviews) || '|' || (SELECT count(*) FROM shop_inquiries) AS x")" "4|4"
check "후기 수도 그대로" "$(psql_q "SELECT review_count || '/' || rating_sum AS x FROM shop_products WHERE name = '기본 티셔츠'")" "2/7"
check "1:1 문의·답변 중복 없음" "$(psql_q "SELECT count(*) AS n FROM help_replies r JOIN help_tickets t ON t.id = r.ticket_id WHERE t.ticket_no='G000001'")" "1"
check "FAQ 중복 없음" "$(psql_q "SELECT count(*) AS n FROM help_faqs WHERE question = '비밀번호를 잊었어요'")" "1"

echo "── 선택 이전 (게시판 골라 옮기기)"
node "$ROOT/scripts/reset-test-db.mjs" >/dev/null
# 서버를 재시작해 새 DB로 붙인다
kill "$API_PID" 2>/dev/null || true
sleep 2
node "$ROOT/apps/api/dist/main.js" > "$TMP/api2.log" 2>&1 &
API_PID=$!
for i in $(seq 1 60); do curl -fsS "$API/readyz" >/dev/null 2>&1 && break; sleep 1; done
curl -s -X POST "$API/api/install" -H 'content-type: application/json' \
  -d '{"siteName":"이전2","adminEmail":"a2@brick.test","adminPassword":"adminpass123"}' >/dev/null
curl -s -c "$CK" -X POST "$API/api/auth/login" -H 'content-type: application/json' \
  -d '{"email":"a2@brick.test","password":"adminpass123"}' >/dev/null
curl -s -b "$CK" -X POST "$API/api/plugins/brick-board/activate" >/dev/null

# 운영자가 이미 만든 머리 메뉴는 덮지 않는다
printf '%s' '{"items":[{"label":"운영자 메뉴","url":"/"}]}' > "$TMP/menu.json"
curl -s -b "$CK" -X PUT "$API/api/menus/header" -H 'content-type: application/json' --data-binary "@$TMP/menu.json" >/dev/null
make_body "$TMP/sel.json" 'boards=["notice"]' 'points=false'
RUN3="$(curl -s -b "$CK" -X POST "$MG/run" -H 'content-type: application/json' --data-binary "@$TMP/sel.json")"
contains "고른 게시판만 생성" "$RUN3" '"boards":{"created":1'
contains "운영자가 만든 머리 메뉴는 덮지 않고 알린다" "$RUN3" "머리 메뉴가 이미 있어"
HDR="$(curl -s "$API/api/menus/header")"
contains "  머리 메뉴는 그대로" "$HDR" '"label":"운영자 메뉴"'
absent "  그누보드 메뉴가 섞이지 않는다" "$HDR" "공지사항"
ONLY="$(psql_q "SELECT count(*) FROM board_boards")"
check "게시판 1개만" "$ONLY" "1"
NO_POINT="$(psql_q "SELECT to_regclass('point_ledger') IS NULL")"
check "포인트 플러그인이 없으면 테이블도 없음" "$NO_POINT" "true"
# 사용자가 points=false 로 명시적으로 껐으므로 경고할 것이 없다.
# 경고를 내면 "내가 끈 것"에 대해 잔소리하는 셈이다.
absent "명시적으로 끈 포인트에는 경고하지 않음" "$RUN3" "포인트 플러그인이 활성화"
contains "고르지 않은 게시판의 글은 이전되지 않음" "$RUN3" '"posts":{"created":2,"skipped":0}' 

echo "── 감사 로그"
AUDIT="$(psql_q "SELECT count(*) FROM audit_logs WHERE action = 'migrate.gnuboard'")"
[[ "$AUDIT" -ge 1 ]] && ok "이전 작업이 감사 로그에 남음" || bad "이전 작업이 감사 로그에 남음"

echo "── 문서가 말하는 크기의 덤프를 실제로 받는가"
# 컨트롤러와 문서는 64MB 까지 받는다고 하는데 파서가 2MB 에서 끊고 있었다 —
# 3.43MB 덤프가 영어로 "Request body is too large" 를 뱉었다. 실제 그누보드
# 덤프는 거의 이보다 크므로, 문서가 안내하는 화면 업로드는 되는 일이 없었다.
python3 -c "
import json, io, sys
body = open('$TMP/body.json', encoding='utf-8')
d = json.load(body)['dump']
# 주석 줄로 3MB 넘게 부풀린다 — 내용은 그대로라 분석 결과가 달라지지 않는다
d = d + '\n' + ('-- filler\n' * 320000)
io.open('$TMP/big.json','w',encoding='utf-8').write(json.dumps({'dump': d}))
print('덤프 %.2fMB' % (len(d)/1024/1024))"
BIG="$(curl -s -b "$CK" -X POST "$MG/analyze" -H 'content-type: application/json' --data-binary "@$TMP/big.json")"
contains "2MB 를 넘는 덤프도 분석한다" "$BIG" '"prefix"'
absent   "본문 크기로 막히지 않는다" "$BIG" "too large"
# 그 예외는 이전 경로에만 준다 — 다른 API 까지 64MB 를 받으면 그냥 넓어진 구멍이다
OTHER="$(curl -s -o "$TMP/other.json" -w '%{http_code}' -b "$CK" -X PUT "$API/api/settings" \
  -H 'content-type: application/json' --data-binary "@$TMP/big.json")"
check "다른 API 는 여전히 2MB 에서 막는다" "$OTHER" "413"
contains "그 거절을 한국어로 말한다" "$(cat "$TMP/other.json")" "요청 본문이 너무 큽니다"

echo
echo "결과: ${PASS}개 통과, ${FAIL}개 실패"
# 실측을 남긴다(설정됐을 때만) — README 의 표가 실제와 같은지 CI 가 대조한다.
# 표의 숫자는 조용히 썩는다: 단언을 더해도 아무도 그 줄을 고치지 않는다.
[[ -n "${BRICK_SMOKE_LOG:-}" ]] && echo "$(basename "${BASH_SOURCE[0]}") ${PASS} ${FAIL}" >> "$BRICK_SMOKE_LOG"
[[ $FAIL -eq 0 ]] || { echo; echo "── 서버 로그 ──"; tail -40 "$TMP/api.log"; exit 1; }
