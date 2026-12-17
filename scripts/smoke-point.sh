#!/usr/bin/env bash
#
# brick-point 포인트 E2E 스모크 테스트.
#
# 포인트는 돈에 준하므로 다음을 반드시 검증한다:
#   - 원장 무결성 (잔액 == 증감 총합)
#   - 멱등성 (같은 원인으로 두 번 적립되지 않음)
#   - 원자성 (주문 실패 시 포인트가 차감되지 않음)
#   - FIFO 소비와 만료
#   - 플러그인 간 협력 (게시판·쇼핑몰 연동, 포인트 없이도 각자 동작)
#
# 사용법: DATABASE_URL=postgresql://... bash scripts/smoke-point.sh
set -euo pipefail

ROOT="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
# shellcheck source=scripts/lib-smoke.sh
source "$ROOT/scripts/lib-smoke.sh"
export DATABASE_URL="${DATABASE_URL:?DATABASE_URL이 필요합니다}"
API_PORT="${BRICK_API_PORT:-3001}"
API="http://127.0.0.1:${API_PORT}"
PT="$API/api/plugins/brick-point"
BD="$API/api/plugins/brick-board"
SH="$API/api/plugins/brick-shop"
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
absent()   { [[ "$2" != *"$3"* ]] && ok "$1" || bad "$1 (\"$3\" 가 있어서는 안 됨)"; }
code()     { curl -s -o /dev/null -w "%{http_code}" "$@"; }
jpost()    { curl -s -X POST "$1" -H 'content-type: application/json' --data-binary "@$2"; }
balance()  { curl -s -b "$MEMBER" "$PT/my" | python3 -c 'import sys,json;print(json.load(sys.stdin)["balance"])'; }
psql_one() { node -e "
const pg = require('$ROOT/apps/api/node_modules/pg');
(async () => {
  const c = new pg.Client({ connectionString: process.env.DATABASE_URL });
  await c.connect();
  const { rows } = await c.query(process.argv[1]);
  console.log(Object.values(rows[0] ?? {}).join('|'));
  await c.end();
})();
" "$1"; }

echo "▶ brick-point 포인트 스모크 테스트"

if [[ "${BRICK_SMOKE_KEEP_DB:-}" != "1" ]]; then
  node "$ROOT/scripts/reset-test-db.mjs" || exit 1
fi

export BRICK_PLUGINS_DIR="$ROOT/plugins"
export BRICK_THEMES_DIR="$ROOT/themes"
export BRICK_UPLOADS_DIR="$TMP/uploads"
export BRICK_MIGRATIONS_DIR="$ROOT/packages/database/migrations"
export BRICK_SECRET="${BRICK_SECRET:-smoke-point-secret-value}"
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

# ── 준비 ────────────────────────────────────────────
printf '{"siteName":"Point","adminEmail":"admin@pt.test","adminPassword":"ptpass1234"}' > "$TMP/i.json"
jpost "$API/api/install" "$TMP/i.json" >/dev/null
printf '{"email":"admin@pt.test","password":"ptpass1234"}' > "$TMP/la.json"
curl -s -c "$ADMIN" -X POST "$API/api/auth/login" -H 'content-type: application/json' --data-binary "@$TMP/la.json" >/dev/null

echo "── 플러그인 간 서비스 (활성화 순서에 무관해야 한다)"
# 쇼핑몰을 먼저 켠다 — 이 시점에 포인트 서비스는 없다
curl -s -b "$ADMIN" -X POST "$API/api/plugins/brick-shop/activate" >/dev/null
contains "포인트 없이 쇼핑몰 동작" "$(curl -s "$SH/payment-methods")" '"pointsAvailable":false'
# 그다음 포인트를 켠다 — 쇼핑몰이 사용 시점에 조회하므로 즉시 반영되어야 한다
contains "포인트 플러그인 활성화" "$(curl -s -b "$ADMIN" -X POST "$API/api/plugins/brick-point/activate")" '"ok":true'

echo "── 내 포인트 화면 (잔액 위젯 + 내역)"
# 잔액만 보여주고 내역 화면이 없으면 포인트를 신뢰할 수 없다 (그누보드의 포인트 내역 자리)
BLK="$(curl -s "$API/api/blocks")"
contains "포인트 위젯 블록" "$BLK" "brick-point/my-points"
contains "포인트 내역 블록" "$BLK" "brick-point/my-point-history"
contains "서비스 공개 로그" "$(cat "$TMP/api.log")" 'provides service "points"'
contains "쇼핑몰이 포인트를 인식" "$(curl -s "$SH/payment-methods")" '"pointsAvailable":true'
curl -s -b "$ADMIN" -X POST "$API/api/plugins/brick-board/activate" >/dev/null

echo "── 회원가입 적립"
printf '{"email":"member@pt.test","password":"memberpass1","agreements":{"terms":true,"privacy":true,"third_party":true},"displayName":"회원"}' > "$TMP/reg.json"
jpost "$API/api/register" "$TMP/reg.json" >/dev/null
printf '{"email":"member@pt.test","password":"memberpass1"}' > "$TMP/lm.json"
curl -s -c "$MEMBER" -X POST "$API/api/auth/login" -H 'content-type: application/json' --data-binary "@$TMP/lm.json" >/dev/null
sleep 1
check "가입 적립 1000" "$(balance)" "1000"
contains "적립 내역 표시" "$(curl -s -b "$MEMBER" "$PT/my")" "회원가입 축하"
check "비로그인 조회 401" "$(code "$PT/my")" "401"

echo "── 게시판 활동 적립 (훅 연동)"
printf '{"slug":"free","title":"자유","write_role":"member","comment_role":"member","write_interval":0}' > "$TMP/b.json"
curl -s -b "$ADMIN" -X POST "$BD/admin/boards" -H 'content-type: application/json' --data-binary "@$TMP/b.json" >/dev/null
printf '{"title":"글","content":"<p>본문</p>"}' > "$TMP/p.json"
PID="$(curl -s -b "$MEMBER" -X POST "$BD/boards/free/posts" -H 'content-type: application/json' --data-binary "@$TMP/p.json" | python3 -c 'import sys,json;print(json.load(sys.stdin).get("id",""))')"
sleep 1
check "글쓰기 적립 (+10)" "$(balance)" "1010"
printf '{"content":"댓글"}' > "$TMP/c.json"
curl -s -b "$MEMBER" -X POST "$BD/posts/$PID/comments" -H 'content-type: application/json' --data-binary "@$TMP/c.json" >/dev/null
sleep 1
check "댓글 적립 (+5)" "$(balance)" "1015"
# 같은 글로 두 번 적립되지 않아야 한다 (멱등 인덱스)
check "글 적립은 1회만 기록" "$(psql_one "SELECT count(*) FROM point_ledger WHERE ref_type='board.post'")" "1"

echo "── 사용 가능액 계산 (주문 한도)"
USABLE="$(curl -s -b "$MEMBER" "$PT/usable?amount=20000")"
contains "잔액 노출" "$USABLE" '"balance":1015'
contains "적립률 노출" "$USABLE" '"earnRate"'
# 한도 50%: 20000의 50% = 10000 > 잔액 1015 → 1015
contains "한도 내 사용 가능액" "$USABLE" '"usable":1015'
# 최소 사용액 미달이면 0
contains "최소 사용액 미달 시 0" "$(curl -s -b "$MEMBER" "$PT/usable?amount=100")" '"usable":0'

echo "── 쇼핑몰 포인트 결제"
printf '{"slug":"item","name":"테스트 상품","price":20000,"stock":10,"status":"selling"}' > "$TMP/prod.json"
PROD="$(curl -s -b "$ADMIN" -X POST "$SH/admin/products" -H 'content-type: application/json' --data-binary "@$TMP/prod.json" | python3 -c 'import sys,json;print(json.load(sys.stdin).get("id",""))')"
printf '{"items":[{"productId":"%s","quantity":1}],"pointUsed":1000}' "$PROD" > "$TMP/q.json"
QUOTE="$(curl -s -b "$MEMBER" -X POST "$SH/quote" -H 'content-type: application/json' --data-binary "@$TMP/q.json")"
contains "견적에 포인트 반영" "$QUOTE" '"pointUsed":1000'
contains "총액에서 차감 (20000-1000+3000)" "$QUOTE" '"total":22000'
# 잔액을 넘는 요청은 상한이 적용되어야 한다
printf '{"items":[{"productId":"%s","quantity":1}],"pointUsed":99999}' "$PROD" > "$TMP/q2.json"
contains "잔액 초과 요청은 상한 적용" "$(curl -s -b "$MEMBER" -X POST "$SH/quote" -H 'content-type: application/json' --data-binary "@$TMP/q2.json")" '"pointUsed":1015'
# 비회원은 포인트를 쓸 수 없다
printf '{"items":[{"productId":"%s","quantity":1}],"pointUsed":500,"orderer":{"ordererName":"손님","ordererPhone":"010-0000-0000","postcode":"06236","address1":"서울"}}' "$PROD" > "$TMP/guest.json"
check "비회원 포인트 사용 차단" "$(code -X POST "$SH/orders" -H 'content-type: application/json' --data-binary "@$TMP/guest.json")" "400"

printf '{"items":[{"productId":"%s","quantity":1}],"pointUsed":1000,"orderer":{"ordererName":"회원","ordererPhone":"010-1111-2222","postcode":"06236","address1":"서울"}}' "$PROD" > "$TMP/o.json"
ORDER="$(curl -s -b "$MEMBER" -X POST "$SH/orders" -H 'content-type: application/json' --data-binary "@$TMP/o.json")"
ONO="$(echo "$ORDER" | python3 -c 'import sys,json;print(json.load(sys.stdin).get("orderNo",""))')"
[[ -n "$ONO" ]] && ok "포인트 사용 주문 생성" || bad "포인트 사용 주문 생성"
check "주문 시 즉시 차감 (1015-1000)" "$(balance)" "15"
contains "사용 내역 기록" "$(curl -s -b "$MEMBER" "$PT/my")" "주문 결제"

# 서버만 되고 화면이 없으면 회원은 포인트를 한 점도 못 쓴다.
#
# 서버는 처음부터 포인트로 결제할 수 있었고 `pointsAvailable` 이라는 필드까지
# "주문서에 포인트 사용 UI 를 띄운다" 는 주석과 함께 있었다. 그런데 그것을 읽는
# 화면이 없었다 — 회원은 포인트를 쌓기만 하고 쇼핑에는 쓸 수 없었다.
# 주문서가 칸을 띄우려면 장바구니 응답이 **쓸 수 있는지와 얼마나 있는지**를
# 알려줘야 한다.
CARTINFO="$(curl -s -b "$MEMBER" "$SH/cart")"
contains "장바구니가 포인트 사용 가능 여부를 알려준다" "$CARTINFO" '"pointsAvailable":true'
contains "잔액도 함께 알려준다" "$CARTINFO" '"pointBalance"'
# 비회원에게는 켜지 않는다 — 로그인해야 쓸 수 있다
contains "비회원에게는 포인트 칸을 띄우지 않는다" "$(curl -s "$SH/cart")" '"pointsAvailable":false'
# 주문서 화면이 그 칸을 실제로 그린다
CO_PAGE="$(curl -s "$API/api/render/page?path=shop/checkout")"
# id 문자열은 스크립트에도 있다 — **입력 칸 자체**를 본다(역검증에서 걸렸다)
contains "주문서에 포인트 입력 칸이 있다" "$CO_PAGE" 'name=\"pointUsed\"'
contains "모두 사용 버튼도" "$CO_PAGE" 'id=\"brick-co-points-all\"'

echo "── 결제 완료 적립"
printf '{"orderNo":"%s","provider":"bank_transfer","providerTid":"tid-1","amount":22000}' "$ONO" > "$TMP/pay.json"
contains "결제 승인" "$(curl -s -b "$ADMIN" -X POST "$SH/payments/confirm" -H 'content-type: application/json' --data-binary "@$TMP/pay.json")" '"ok":true'
sleep 1
# 22000의 1% = 220
check "구매 적립 (+220)" "$(balance)" "235"
check "같은 주문 적립은 1회만" "$(psql_one "SELECT count(*) FROM point_ledger WHERE kind='earn' AND ref_type='shop.order'")" "1"

echo "── 후기 작성 적립 (구매 검증과 연동)"
# 결제가 확인된 주문이므로 후기 자격이 생긴다 (brick-shop이 검증)
RVID="$(curl -s -b "$MEMBER" -X POST "$SH/products/$PROD/reviews" -H 'content-type: application/json' \
  -d '{"rating":5,"content":"포인트도 받고 상품도 좋습니다."}' | python3 -c 'import sys,json;print(json.load(sys.stdin).get("id",""))')"
[[ -n "$RVID" ]] && ok "후기 작성" || bad "후기 작성"
sleep 1
check "후기 적립 (+100)" "$(balance)" "335"
check "후기 적립도 1회만" "$(psql_one "SELECT count(*) FROM point_ledger WHERE ref_type='shop.review.product'")" "1"
contains "적립 내역에 후기 표시" "$(curl -s -b "$MEMBER" "$PT/my")" "상품 후기 작성"
# 후기를 쓰고 지우고 다시 쓰기를 되풀이하면 매번 새 후기 id 로 적립됐다 — 적립의 기준은 회원 × 상품이다
B1="$(balance)"
curl -s -o /dev/null -b "$MEMBER" -X DELETE "$SH/reviews/$RVID"
RV2="$(curl -s -b "$MEMBER" -X POST "$SH/products/$PROD/reviews" -H 'content-type: application/json' \
  -d '{"rating":4,"content":"다시 쓴 후기입니다."}' | python3 -c 'import sys,json;print(json.load(sys.stdin).get("id",""))')"
sleep 1
[[ -n "$RV2" ]] && ok "후기를 지우고 다시 쓴다" || bad "후기 다시 쓰기"
check "같은 상품의 후기를 다시 써도 또 적립되지 않는다" "$(balance)" "$B1"

echo "── 마이페이지 첫머리 요약 (확장이 낸 그 회원의 숫자)"
# 마이페이지가 설정 화면이었다 — 손님이 들어오는 가장 흔한 이유("내 주문이 어디쯤인가")에 답하는 줄이 없었다
check "요약은 로그인한 회원만" "$(curl -s -o /dev/null -w '%{http_code}' "$API/api/member/summary")" "401"
MS="$(curl -s -b "$MEMBER" "$API/api/member/summary")"
NOW_BAL="$(balance)"
NOW_BAL_FMT="$(python3 -c "import sys;print(f'{int(sys.argv[1]):,}')" "$NOW_BAL")"
contains "포인트 칸 — 지금 잔액 (${NOW_BAL_FMT}점)" "$MS" "\"value\":\"${NOW_BAL_FMT}점\""
contains "포인트 칸은 내역으로 간다" "$MS" '"link":"/points"'
contains "쿠폰 칸" "$MS" '"label":"쿠폰"'
# 흐름의 숫자 = 그 회원 주문의 상태별 건수 (DB) — 입금대기 · 결제완료 · 상품준비중 · 배송중 · 배송완료
FLOW_DB="$(psql_one "SELECT count(*) FILTER (WHERE o.status = 'pending') || ',' || count(*) FILTER (WHERE o.status = 'paid') || ',' || count(*) FILTER (WHERE o.status = 'preparing') || ',' || count(*) FILTER (WHERE o.status = 'shipped') || ',' || count(*) FILTER (WHERE o.status = 'delivered') AS f FROM shop_orders o JOIN users u ON u.id = o.user_id WHERE u.email = 'member@pt.test'")"
FLOW_API="$(echo "$MS" | python3 -c "import sys,json;d=json.load(sys.stdin);print(','.join(str(s['value']) for s in d['flows'][0]['steps']))")"
check "주문 처리 현황 = 그 회원의 상태별 주문 수 ($FLOW_DB)" "$FLOW_API" "$FLOW_DB"
check "결제완료 칸에 그 주문이 있다 (위 단언이 0 끼리 헛돌지 않는다)" "$(echo "$FLOW_DB" | python3 -c "import sys;print(int(sys.stdin.read().split(',')[1]) >= 1)")" "True"
check "다른 회원(관리자)의 요약에는 그 주문이 없다" \
  "$(curl -s -b "$ADMIN" "$API/api/member/summary" | python3 -c "import sys,json;d=json.load(sys.stdin);print(sum(s['value'] for s in d['flows'][0]['steps']))")" "0"
# 단계를 누르면 같은 기간 · 그 상태의 주문만 — 숫자를 보고 눌렀는데 전체 주문이 나왔다
contains "결제완료 단계는 그 상태 · 최근 3개월 목록으로" "$MS" '"link":"/shop/orders?status=paid&period=3m"'
MO="$(curl -s -b "$MEMBER" "$SH/my/orders?status=paid&period=3m")"
check "거른 목록은 그 상태만 · 수 = 상태별 건수" "$(echo "$MO" | python3 -c "import sys,json;d=json.load(sys.stdin);print(all(o['status']=='paid' for o in d['items']) and len(d['items'])==d['counts'].get('paid',0)>=1)")" "True"
check "목록의 상태별 건수 = 마이페이지의 숫자" "$(echo "$MO" | python3 -c "import sys,json;c=json.load(sys.stdin)['counts'];print(','.join(str(c.get(s,0)) for s in ['pending','paid','preparing','shipped','delivered']))")" "$FLOW_API"
check "다른 상태로 거르면 그 주문은 없다" "$(curl -s -b "$MEMBER" "$SH/my/orders?status=shipped" | python3 -c "import sys,json;print(len(json.load(sys.stdin)['items']))")" "0"
contains "주문 목록 화면이 상태 탭을 그린다" "$(curl -s "$API/api/render/page?path=shop/orders&_=$RANDOM")" 'brick-o-tabs'
check "모르는 상태 값은 거르지 않는다 (전체)" "$(curl -s -b "$MEMBER" "$SH/my/orders?status=bogus" | python3 -c "import sys,json;d=json.load(sys.stdin);print(d['status'] is None and len(d['items'])>=1)")" "True"

echo "── 환불 시 포인트 복원"
printf '{"orderNo":"%s","reason":"고객 요청"}' "$ONO" > "$TMP/rf.json"
contains "전액 환불" "$(curl -s -b "$ADMIN" -X POST "$SH/admin/payments/refund" -H 'content-type: application/json' --data-binary "@$TMP/rf.json")" '"remaining":0'
sleep 1
# 쓴 포인트는 돌려주고(+1000) 그 주문의 구매 적립은 거둔다(−220) — 전에는 적립이 남아 사고 환불하기를 되풀이하면 쌓였다
check "사용 포인트 복원·구매 적립 회수 (335+1000−220)" "$(balance)" "1115"
check "회수 기록이 한 번 남는다" "$(psql_one "SELECT count(*) FROM point_ledger WHERE kind='revoke' AND ref_type='shop.order' AND ref_id='$ONO'")" "1"
contains "복원 내역 표시" "$(curl -s -b "$MEMBER" "$PT/my")" "포인트 반환"
# 재환불은 결제 내역이 없어 거부되고, 포인트도 중복 복원되지 않아야 한다
curl -s -b "$ADMIN" -X POST "$SH/admin/payments/refund" -H 'content-type: application/json' --data-binary "@$TMP/rf.json" >/dev/null
check "재환불에도 잔액 유지 (다시 거두지 않는다)" "$(balance)" "1115"

echo "── 원자성 (주문 실패 시 차감되지 않는다)"
printf '{"slug":"scarce","name":"희귀상품","price":50000,"stock":1,"status":"selling"}' > "$TMP/scarce.json"
PROD2="$(curl -s -b "$ADMIN" -X POST "$SH/admin/products" -H 'content-type: application/json' --data-binary "@$TMP/scarce.json" | python3 -c 'import sys,json;print(json.load(sys.stdin).get("id",""))')"
BEFORE="$(balance)"
PIDS=()
for i in 1 2 3; do
  printf '{"items":[{"productId":"%s","quantity":1}],"pointUsed":500,"orderer":{"ordererName":"회원%s","ordererPhone":"010-0000-0000","postcode":"06236","address1":"서울"}}' "$PROD2" "$i" > "$TMP/cc$i.json"
  curl -s -b "$MEMBER" -X POST "$SH/orders" -H 'content-type: application/json' --data-binary "@$TMP/cc$i.json" -o "$TMP/cr$i.json" &
  PIDS+=($!)
done
for pid in "${PIDS[@]}"; do wait "$pid" || true; done
# grep 은 매칭이 없으면 1을 반환한다 — pipefail 아래에서 스크립트가 죽어
# "0건 성공"이라는 회귀를 보고하지 못하고 조용히 중단된다
SUCCESS="$( { grep -l orderNo "$TMP"/cr*.json 2>/dev/null | wc -l | tr -d ' '; } || true )"
check "재고 1개에 동시 3주문 → 1건 성공" "$SUCCESS" "1"
AFTER="$(balance)"
check "실패한 주문은 포인트 미차감" "$((BEFORE - AFTER))" "500"

echo "── 원장 무결성"
# 잔액(만료 안 된 remaining 합) == 증감 총합. 어긋나면 어디선가 원장과 잔액이 분리되었다는 뜻
INTEGRITY="$(psql_one "SELECT (SELECT coalesce(sum(remaining),0) FROM point_ledger WHERE amount>0 AND remaining>0 AND (expires_at IS NULL OR expires_at>now())) = (SELECT coalesce(sum(amount),0) FROM point_ledger) AS same")"
check "잔액 == 증감 총합" "$INTEGRITY" "true"

echo "── FIFO 소비 (만료 임박한 것부터)"
# 만료일이 다른 두 적립을 만들고, 사용 시 이른 것부터 깎이는지 본다
MEMBER_ID="$(psql_one "SELECT id FROM users WHERE email='member@pt.test'")"
node -e "
const pg = require('$ROOT/apps/api/node_modules/pg');
(async () => {
  const c = new pg.Client({ connectionString: process.env.DATABASE_URL });
  await c.connect();
  await c.query(\"DELETE FROM point_ledger WHERE user_id = \$1\", ['$MEMBER_ID']);
  await c.query(\`INSERT INTO point_ledger (id, user_id, amount, remaining, kind, reason, expires_at)
    VALUES (gen_random_uuid(), \$1, 300, 300, 'earn', '먼저 만료', now() + interval '5 days'),
           (gen_random_uuid(), \$1, 300, 300, 'earn', '나중 만료', now() + interval '300 days')\`, ['$MEMBER_ID']);
  await c.end();
})();
"
printf '{"adjust":-200,"reason":"FIFO 확인"}' > "$TMP/adj.json"
curl -s -b "$ADMIN" -X PUT "$PT/admin/balances/$MEMBER_ID" -H 'content-type: application/json' --data-binary "@$TMP/adj.json" >/dev/null
FIFO="$(psql_one "SELECT remaining FROM point_ledger WHERE reason='먼저 만료'")"
check "만료 임박한 적립부터 소비 (300-200)" "$FIFO" "100"
LATER="$(psql_one "SELECT remaining FROM point_ledger WHERE reason='나중 만료'")"
check "나중 만료 적립은 그대로" "$LATER" "300"

echo "── 만료 처리"
node -e "
const pg = require('$ROOT/apps/api/node_modules/pg');
(async () => {
  const c = new pg.Client({ connectionString: process.env.DATABASE_URL });
  await c.connect();
  // 이미 만료된 적립을 넣는다
  await c.query(\`INSERT INTO point_ledger (id, user_id, amount, remaining, kind, reason, expires_at)
    VALUES (gen_random_uuid(), \$1, 500, 500, 'earn', '만료된 적립', now() - interval '1 day')\`, ['$MEMBER_ID']);
  await c.end();
})();
"
EXPIRED_BALANCE="$(curl -s -b "$MEMBER" "$PT/my" | python3 -c 'import sys,json;print(json.load(sys.stdin)["balance"])')"
check "만료된 적립은 잔액에서 제외 (100+300)" "$EXPIRED_BALANCE" "400"

echo "── 관리자 기능"
check "비관리자 잔액 목록 차단" "$(code -b "$MEMBER" "$PT/admin/balances")" "403"
contains "회원별 잔액 목록" "$(curl -s -b "$ADMIN" "$PT/admin/balances")" '"balance"'
printf '{"adjust":1000,"reason":"이벤트 지급"}' > "$TMP/grant.json"
contains "관리자 수동 지급" "$(curl -s -b "$ADMIN" -X PUT "$PT/admin/balances/$MEMBER_ID" -H 'content-type: application/json' --data-binary "@$TMP/grant.json")" '"ok":true'
check "지급 반영 (400+1000)" "$(balance)" "1400"
printf '{"adjust":-99999,"reason":"과다 차감"}' > "$TMP/over.json"
check "잔액 초과 차감 거부" "$(code -b "$ADMIN" -X PUT "$PT/admin/balances/$MEMBER_ID" -H 'content-type: application/json' --data-binary "@$TMP/over.json")" "400"
check "거부 후 잔액 유지" "$(balance)" "1400"
contains "관리자 원장 조회" "$(curl -s -b "$ADMIN" "$PT/admin/ledger/$MEMBER_ID")" '"kind"'

echo "── 설정"
contains "설정 조회" "$(curl -s -b "$ADMIN" "$PT/admin/settings")" '"purchaseRate"'
printf '{"postPoint":50,"purchaseRate":3,"maxUseRate":30}' > "$TMP/set.json"
contains "설정 저장" "$(curl -s -b "$ADMIN" -X PUT "$PT/admin/settings" -H 'content-type: application/json' --data-binary "@$TMP/set.json")" '"postPoint":50'
# 상품 상세의 "적립" 줄 — 쌓이는 것은 고를 때 보여야 쓴다(주문서에서야 처음 보였다). 값은 설정을 따른다(20,000원의 3%)
contains "상품 상세에 적립 예정 (설정의 적립률)" "$(curl -s "$API/api/render/page?path=shop/item&_=$RANDOM")" "구매 시 600점"
printf '{"purchaseRate":0}' > "$TMP/rate0.json"
curl -s -o /dev/null -b "$ADMIN" -X PUT "$PT/admin/settings" -H 'content-type: application/json' --data-binary "@$TMP/rate0.json"
absent "적립률 0 이면 적립 줄을 내지 않는다" "$(curl -s "$API/api/render/page?path=shop/item&_=$RANDOM")" "brick-detail-earn"
curl -s -o /dev/null -b "$ADMIN" -X PUT "$PT/admin/settings" -H 'content-type: application/json' --data-binary "@$TMP/set.json"
printf '{"purchaseRate":999}' > "$TMP/badset.json"
check "범위 밖 설정 거부" "$(code -b "$ADMIN" -X PUT "$PT/admin/settings" -H 'content-type: application/json' --data-binary "@$TMP/badset.json")" "400"
# 빠진 값은 **현재 설정**을 유지한다. 예전에는 기본값으로 되돌렸고, 그래서 필드 하나만
# 보내면 나머지 여덜 개가 조용히 초기화됐다 — 같은 로직이 두 벌로 갈라져 있던 탓이다.
contains "필드 하나만 보내도 나머지는 남는다" \
  "$(curl -s -b "$ADMIN" -X PUT "$PT/admin/settings" -H 'content-type: application/json' -d '{"commentPoint":7}')" '"postPoint":50'
# 설정 화면은 선언으로 그려진다 — API 만 있고 화면이 없으면 curl 로만 바꿀 수 있다
contains "설정 화면이 선언되어 있다" \
  "$(curl -s -b "$ADMIN" "$API/api/admin/resources/brick-point/settings")" '"kind":"settings"'

echo "── 회원이 자기 포인트 내역에 닿는가"
# 블록만 있으면 운영자가 페이지를 만들어야 도달할 수 있고, 어떤 스타터도 만들지
# 않으므로 사실상 묻힌다. 적립은 되는데 내역을 볼 수 없으면 포인트를 신뢰할 수 없다.
contains "회원 메뉴에 나온다" "$(curl -s "$API/api/member/menu")" '"path":"/points"'
PTS_PAGE="$(curl -s -b "$MEMBER" "$API/api/render/page?path=points" | /usr/bin/python3 -c 'import sys,json;print(json.load(sys.stdin).get("html",""))')"
contains "페이지 없이도 화면이 열린다" "$PTS_PAGE" "brick-point"
contains "제목이 붙는다" "$PTS_PAGE" "내 포인트"

echo "── 관리 화면 · 블록"
NAV="$(curl -s -b "$ADMIN" "$API/api/admin/nav")"
contains "포인트 리소스 등록" "$NAV" '"name":"balances"'
contains "설정 리소스 등록" "$NAV" '"name":"settings"'
contains "내 포인트 블록" "$(curl -s "$API/api/blocks")" "brick-point/my-points"

echo "── 쓰고 지우기를 되풀이해 포인트를 쌓을 수 없다 (지우면 적립을 거둔다)"
# 전에는 지워도 적립이 남아, 글을 쓰고 지우기를 되풀이하면 포인트가 끝없이 쌓였다(후기는 쓰고 지우고 다시 쓰기)
newpost() { printf '{"title":"%s","content":"<p>본문</p>"}' "$1" > "$TMP/np.json"; curl -s -b "$MEMBER" -X POST "$BD/boards/free/posts" -H 'content-type: application/json' --data-binary "@$TMP/np.json" | python3 -c 'import sys,json;print(json.load(sys.stdin).get("id",""))'; }
newcmt() { curl -s -b "$MEMBER" -X POST "$BD/posts/$1/comments" -H 'content-type: application/json' -d '{"content":"댓글입니다"}' | python3 -c 'import sys,json;print(json.load(sys.stdin).get("id",""))'; }
B0="$(balance)"
F1="$(newpost "지울 글")"; sleep 1
check "글을 쓰면 적립 (+50)" "$(balance)" "$((B0 + 50))"
curl -s -o /dev/null -b "$MEMBER" -X DELETE "$BD/posts/$F1"; sleep 1
check "글을 지우면 그 적립을 거둔다" "$(balance)" "$B0"
F2="$(newpost "남길 글")"; C2="$(newcmt "$F2")"; sleep 1
check "글과 댓글 적립 (+50 +7)" "$(balance)" "$((B0 + 57))"
curl -s -o /dev/null -b "$MEMBER" -X DELETE "$BD/comments/$C2"; sleep 1
check "댓글을 지우면 댓글 적립만 거둔다" "$(balance)" "$((B0 + 50))"
F3="$(newpost "댓글 달린 글")"; newcmt "$F3" >/dev/null; sleep 1
curl -s -o /dev/null -b "$MEMBER" -X DELETE "$BD/posts/$F3"; sleep 1
check "글을 지우면 그 글에 단 내 댓글의 적립도 거둔다 (글 +50·댓글 +7 모두)" "$(balance)" "$((B0 + 50))"
check "같은 원인은 한 번만 거둔다 (원장)" "$(psql_one "SELECT count(*) FROM point_ledger WHERE kind='revoke' AND ref_id='$F1'")" "1"

echo "── 운영자가 주문 화면에서 결제완료로 바꿔도 구매 적립 (무통장 입금 확인)"
# 전에는 PG 결제 확정만 적립을 알려, 관리 화면에서 상태를 바꾸는 흔한 입금 확인에는 적립이 붙지 않았다
B2="$(balance)"
printf '{"items":[{"productId":"%s","quantity":1}],"orderer":{"ordererName":"회원","ordererPhone":"010-0000-0000","postcode":"06236","address1":"서울"}}' "$PROD" > "$TMP/om.json"
MNO="$(curl -s -b "$MEMBER" -X POST "$SH/orders" -H 'content-type: application/json' --data-binary "@$TMP/om.json" | python3 -c 'import sys,json;print(json.load(sys.stdin).get("orderNo",""))')"
MID="$(psql_one "SELECT id FROM shop_orders WHERE order_no='$MNO'")"
MTOTAL="$(psql_one "SELECT total FROM shop_orders WHERE order_no='$MNO'")"
curl -s -o /dev/null -b "$ADMIN" -X PUT "$SH/admin/orders/$MID" -H 'content-type: application/json' -d '{"status":"paid"}'
sleep 1
RATE="$(curl -s -b "$ADMIN" "$PT/admin/settings" | python3 -c 'import sys,json;print(json.load(sys.stdin)["purchaseRate"])')"
check "상태를 결제완료로 바꾸면 구매 적립 (결제금액 × ${RATE}%)" "$(balance)" "$((B2 + MTOTAL * RATE / 100))"
check "그 주문의 적립은 한 번만" "$(psql_one "SELECT count(*) FROM point_ledger WHERE kind='earn' AND ref_type='shop.order' AND ref_id='$MNO'")" "1"

echo "── 결제완료 알림이 빠진 주문은 재처리가 메운다 (서버가 멈췄거나 구독자가 실패한 경우)"
# 결제완료 전이는 커밋됐는데 알림이 돌기 전에 죽은 상태를 DB 로 만든다 — 상태는 paid, paid_announced_at 은 비어 있다
mk_order() { curl -s -b "$MEMBER" -X POST "$SH/orders" -H 'content-type: application/json' --data-binary "@$TMP/om.json" | python3 -c 'import sys,json;print(json.load(sys.stdin).get("orderNo",""))'; }
LNO="$(mk_order)"; CNO="$(mk_order)"; ONO="$(mk_order)"; FNO="$(mk_order)"
LTOTAL="$(psql_one "SELECT total FROM shop_orders WHERE order_no='$LNO'")"
BL="$(balance)"
psql_q "UPDATE shop_orders SET status='paid', paid_at=now() - interval '10 minutes', paid_announced_at=NULL WHERE order_no='$LNO'" >/dev/null
psql_q "UPDATE shop_orders SET status='cancelled', paid_at=now() - interval '10 minutes', paid_announced_at=NULL WHERE order_no='$CNO'" >/dev/null
psql_q "UPDATE shop_orders SET status='paid', paid_at=now() - interval '10 days', paid_announced_at=NULL WHERE order_no='$ONO'" >/dev/null
psql_q "UPDATE shop_orders SET status='paid', paid_at=now() - interval '1 minute', paid_announced_at=NULL WHERE order_no='$FNO'" >/dev/null
check "알림이 빠진 주문에는 아직 적립이 없다" "$(balance)" "$BL"
curl -s -o /dev/null -b "$ADMIN" -X POST "$SH/admin/orders/paid-sweep"
sleep 1
check "재처리가 빠진 구매 적립을 메운다 (결제금액 × ${RATE}%)" "$(balance)" "$((BL + LTOTAL * RATE / 100))"
check "메운 주문은 알림 완료로 기록된다" "$(psql_one "SELECT paid_announced_at IS NOT NULL FROM shop_orders WHERE order_no='$LNO'")" "true"
check "그 사이 취소된 주문에는 적립하지 않고, 완료로 적어 다시 보지 않는다" \
  "$(psql_one "SELECT (paid_announced_at IS NOT NULL)::text || '/' || (SELECT count(*) FROM point_ledger WHERE ref_type='shop.order' AND ref_id='$CNO') FROM shop_orders WHERE order_no='$CNO'")" "true/0"
check "기간(3일)을 넘긴 주문은 건드리지 않는다 (영구 실패가 끝없이 돌지 않게)" \
  "$(psql_one "SELECT (paid_announced_at IS NULL)::text || '/' || (SELECT count(*) FROM point_ledger WHERE ref_type='shop.order' AND ref_id='$ONO') FROM shop_orders WHERE order_no='$ONO'")" "true/0"
check "방금 결제된 주문은 원래 경로가 도는 중일 수 있어 기다린다 (유예 5분)" \
  "$(psql_one "SELECT (paid_announced_at IS NULL)::text || '/' || (SELECT count(*) FROM point_ledger WHERE ref_type='shop.order' AND ref_id='$FNO') FROM shop_orders WHERE order_no='$FNO'")" "true/0"
curl -s -o /dev/null -b "$ADMIN" -X POST "$SH/admin/orders/paid-sweep"; sleep 1
check "다시 돌려도 한 번만 쌓인다 (멱등)" "$(psql_one "SELECT count(*) FROM point_ledger WHERE kind='earn' AND ref_type='shop.order' AND ref_id='$LNO'")" "1"
check "손님은 재처리를 부를 수 없다" "$(code -X POST "$SH/admin/orders/paid-sweep")" "403"

echo "── 운영자 삭제 · 일괄 삭제도 적립을 거둔다 (작성자 삭제만 시험하던 자리)"
BA="$(balance)"
A1="$(newpost "운영자가 지울 글")"; A2="$(newpost "일괄로 지울 글")"; A3="$(newpost "일괄로 지울 글 둘")"; sleep 1
check "글 셋 적립 (+150)" "$(balance)" "$((BA + 150))"
curl -s -o /dev/null -b "$ADMIN" -X DELETE "$BD/admin/posts/$A1"; sleep 1
check "관리자 삭제도 거둔다" "$(balance)" "$((BA + 100))"
# 합계만 맞으면 어느 행에서 깎았는지는 모른다 — 거둔 몫은 그 적립분에서 나가야 한다 (다른 적립을 먼저 깎으면 그 글의 적립이 남는다)
check "거둔 몫은 그 적립분에서 먼저 나간다 (다른 적립을 깎지 않는다)" \
  "$(psql_one "SELECT remaining FROM point_ledger WHERE kind='earn' AND ref_type='board.post' AND ref_id='$A1'")" "0"
printf '{"action":"delete","ids":["%s","%s"]}' "$A2" "$A3" > "$TMP/bulk.json"
curl -s -o /dev/null -b "$ADMIN" -X POST "$BD/admin/posts/bulk" -H 'content-type: application/json' --data-binary "@$TMP/bulk.json"; sleep 1
check "일괄 삭제도 거둔다" "$(balance)" "$BA"

echo "── 적립을 이미 다 썼다면 있는 만큼만 거둔다 (잔액은 음수가 되지 않는다)"
SF="$(newpost "다 쓰고 지울 글")"; sleep 1
printf '{"adjust":-%s,"reason":"전부 사용"}' "$(balance)" > "$TMP/spendall.json"
curl -s -o /dev/null -b "$ADMIN" -X PUT "$PT/admin/balances/$MEMBER_ID" -H 'content-type: application/json' --data-binary "@$TMP/spendall.json"
check "잔액을 모두 썼다" "$(balance)" "0"
curl -s -o /dev/null -b "$MEMBER" -X DELETE "$BD/posts/$SF"; sleep 1
check "쓴 적립은 거둘 수 없다 — 잔액은 0 에 머문다" "$(balance)" "0"
check "거둔 것이 없으면 내역에는 싣지 않는다" \
  "$(curl -s -b "$MEMBER" "$PT/my" | python3 -c "import sys,json;print(sum(1 for i in json.load(sys.stdin)['items'] if i['kind']=='revoke' and i['amount']==0))")" "0"
check "원장에는 표지가 남는다 (같은 원인을 다시 거두지 않게)" \
  "$(psql_one "SELECT count(*) FROM point_ledger WHERE kind='revoke' AND ref_id='$SF' AND amount=0")" "1"
printf '{"adjust":1000,"reason":"시험 복구"}' > "$TMP/restore.json"
curl -s -o /dev/null -b "$ADMIN" -X PUT "$PT/admin/balances/$MEMBER_ID" -H 'content-type: application/json' --data-binary "@$TMP/restore.json"

echo "── 결제완료 직후 취소해도 취소된 주문에 적립이 남지 않는다 (경합)"
# 결제완료 알림은 커밋 뒤에 따로 돈다 — 곧바로 취소가 들어오면 취소의 회수가 적립보다 먼저 돌아 아무것도 못 거두고,
# 적립이 뒤늦게 붙어 취소된 주문이 적립을 가져갔다. 끼어드는 시각과 상관없이 끝 잔액이 같아야 한다.
B3="$(balance)"
for i in 1 2 3 4 5 6; do
  RN="$(curl -s -b "$MEMBER" -X POST "$SH/orders" -H 'content-type: application/json' --data-binary "@$TMP/om.json" | python3 -c 'import sys,json;print(json.load(sys.stdin).get("orderNo",""))')"
  RID="$(psql_one "SELECT id FROM shop_orders WHERE order_no='$RN'")"
  curl -s -o /dev/null -b "$ADMIN" -X PUT "$SH/admin/orders/$RID" -H 'content-type: application/json' -d '{"status":"paid"}'
  curl -s -o /dev/null -b "$ADMIN" -X PUT "$SH/admin/orders/$RID" -H 'content-type: application/json' -d '{"status":"cancelled"}'
done
sleep 3
check "여섯 번 반복해도 적립이 남지 않는다" "$(balance)" "$B3"
check "취소된 주문에 구매 적립이 남아 있지 않다 (원장)" \
  "$(psql_one "SELECT coalesce(sum(amount),0) FROM point_ledger WHERE ref_type='shop.order' AND kind IN ('earn','revoke') AND user_id='$MEMBER_ID' AND ref_id IN (SELECT order_no FROM shop_orders WHERE status='cancelled')")" "0"

echo "── 탈퇴하며 글을 지우면 그 글에 다른 회원이 단 댓글의 적립도 거둔다 (탈퇴 커밋 뒤)"
for u in leaver third; do
  printf '{"email":"%s@pt.test","password":"memberpass1","agreements":{"terms":true,"privacy":true,"third_party":true},"displayName":"%s"}' "$u" "$u" > "$TMP/reg-$u.json"
  jpost "$API/api/register" "$TMP/reg-$u.json" >/dev/null
  printf '{"email":"%s@pt.test","password":"memberpass1"}' "$u" > "$TMP/l-$u.json"
  curl -s -o /dev/null -c "$TMP/$u.txt" -X POST "$API/api/auth/login" -H 'content-type: application/json' --data-binary "@$TMP/l-$u.json"
done
tbal() { curl -s -b "$TMP/third.txt" "$PT/my" | python3 -c 'import sys,json;print(json.load(sys.stdin)["balance"])'; }
sleep 1
TB0="$(tbal)"
printf '{"title":"떠날 회원의 글","content":"<p>본문</p>"}' > "$TMP/lp.json"
LPOST="$(curl -s -b "$TMP/leaver.txt" -X POST "$BD/boards/free/posts" -H 'content-type: application/json' --data-binary "@$TMP/lp.json" | python3 -c 'import sys,json;print(json.load(sys.stdin).get("id",""))')"
curl -s -o /dev/null -b "$TMP/third.txt" -X POST "$BD/posts/$LPOST/comments" -H 'content-type: application/json' -d '{"content":"남의 글에 단 댓글"}'
sleep 1
check "다른 회원이 그 글에 댓글을 달면 적립 (+7)" "$(tbal)" "$((TB0 + 7))"
contains "떠나는 회원이 글까지 지우며 탈퇴" "$(curl -s -b "$TMP/leaver.txt" -X POST "$API/api/me/withdraw" -H 'content-type: application/json' -d '{"password":"memberpass1","deletePosts":true}')" '"ok":true'
sleep 2
check "글이 실제로 지워졌다" "$(code "$BD/posts/$LPOST")" "404"
check "그 글에 단 다른 회원의 댓글 적립도 거둔다" "$(tbal)" "$TB0"

echo "── 게시판별 글쓰기 · 댓글 적립 (그누보드 bo_write_point · bo_comment_point)"
# 사이트 하나의 값으로는 "질문 게시판은 후하게, 잡담은 주지 않음" 을 할 수 없었다. 비우면 사이트 공통, 0 이면 적립 없음
printf '{"slug":"qna","title":"질문","write_role":"member","comment_role":"member","write_interval":0,"write_point":70,"comment_point":0}' > "$TMP/qna.json"
curl -s -o /dev/null -b "$ADMIN" -X POST "$BD/admin/boards" -H 'content-type: application/json' --data-binary "@$TMP/qna.json"
printf '{"slug":"chat","title":"잡담","write_role":"member","comment_role":"member","write_interval":0}' > "$TMP/chat.json"
curl -s -o /dev/null -b "$ADMIN" -X POST "$BD/admin/boards" -H 'content-type: application/json' --data-binary "@$TMP/chat.json"
check "게시판마다 값을 저장한다 (적지 않으면 사이트 공통)" \
  "$(psql_one "SELECT string_agg(slug || ':' || coalesce(write_point::text, '공통') || '/' || coalesce(comment_point::text, '공통'), ',' ORDER BY slug) FROM board_boards WHERE slug IN ('qna','chat')")" "chat:공통/공통,qna:70/0"
printf '{"slug":"neg","title":"음수","write_point":-10}' > "$TMP/neg.json"
check "음수는 받지 않는다 (글쓰기 차감은 두지 않는다)" "$(code -b "$ADMIN" -X POST "$BD/admin/boards" -H 'content-type: application/json' --data-binary "@$TMP/neg.json")" "400"
# 사이트 공통 값은 앞 절에서 바뀌었을 수 있다 — 설정에서 읽는다(게시판 값과 같으면 무엇으로 적립했는지 가릴 수 없다)
SITE_PP="$(curl -s -b "$ADMIN" "$PT/admin/settings" | python3 -c 'import sys,json;print(json.load(sys.stdin)["postPoint"])')"
check "사이트 공통 값과 게시판 값이 달라야 시험이 된다" "$([[ "$SITE_PP" != 70 ]] && echo 다름)" "다름"
EB="$(balance)"
printf '{"title":"질문 글","content":"<p>질문</p>"}' > "$TMP/q1.json"
QP="$(curl -s -b "$MEMBER" -X POST "$BD/boards/qna/posts" -H 'content-type: application/json' --data-binary "@$TMP/q1.json" | python3 -c 'import sys,json;print(json.load(sys.stdin).get("id",""))')"
sleep 1
check "질문 게시판 글은 그 게시판의 값으로 (+70)" "$(balance)" "$((EB + 70))"
QC="$(curl -s -b "$MEMBER" -X POST "$BD/posts/$QP/comments" -H 'content-type: application/json' -d '{"content":"댓글"}' | python3 -c 'import sys,json;print(json.load(sys.stdin).get("id",""))')"
sleep 1
check "댓글 적립 0 인 게시판은 적립하지 않는다" "$(balance)" "$((EB + 70))"
check "원장에도 남기지 않는다" "$(psql_one "SELECT count(*) FROM point_ledger WHERE ref_type='board.comment' AND ref_id='$QC'")" "0"
printf '{"title":"잡담 글","content":"<p>잡담</p>"}' > "$TMP/c1.json"
curl -s -o /dev/null -b "$MEMBER" -X POST "$BD/boards/chat/posts" -H 'content-type: application/json' --data-binary "@$TMP/c1.json"
sleep 1
check "값을 적지 않은 게시판은 사이트 공통" "$(balance)" "$((EB + 70 + SITE_PP))"
curl -s -o /dev/null -b "$MEMBER" -X DELETE "$BD/posts/$QP"; sleep 1
check "지우면 그 게시판에서 받은 만큼 거둔다 (-70)" "$(balance)" "$((EB + SITE_PP))"
# 관리 화면에서 칸을 비우면 다시 사이트 공통으로 — 0 과 다르다
QBID="$(psql_one "SELECT id FROM board_boards WHERE slug='qna'")"
printf '{"slug":"qna","title":"질문","write_role":"member","comment_role":"member","write_interval":0,"write_point":null,"comment_point":""}' > "$TMP/qna2.json"
curl -s -o /dev/null -b "$ADMIN" -X PUT "$BD/admin/boards/$QBID" -H 'content-type: application/json' --data-binary "@$TMP/qna2.json"
check "비운 칸은 사이트 공통으로 돌아간다 (0 이 아니다)" "$(psql_one "SELECT coalesce(write_point::text, '공통') || '/' || coalesce(comment_point::text, '공통') FROM board_boards WHERE slug='qna'")" "공통/공통"
curl -s -o /dev/null -b "$MEMBER" -X POST "$BD/boards/qna/posts" -H 'content-type: application/json' --data-binary "@$TMP/q1.json"
sleep 1
check "그 뒤로는 사이트 공통" "$(balance)" "$((EB + 2 * SITE_PP))"

echo "── 게시판 글 읽기 · 첨부 내려받기 포인트 (그누보드 bo_read_point · bo_download_point)"
# 자료실·유료 정보 게시판. 그누보드는 글을 여는 순간 말없이 빼고, 비회원은 뺄 계정이 없어 공짜로 읽었다.
# 여기서는 값을 보고 눌러야 쓰고(한 글은 한 번), 비회원은 로그인해야 읽는다. 글쓴이·운영진은 내지 않는다.
render_html() { curl -s "$@" | python3 -c "import sys,json;print(json.load(sys.stdin).get('html',''))"; }
# 게시판 화면 — /board/<slug>/<글> 을 그리는 페이지
printf '{"slug":"board","title":"게시판","status":"published","blocks":[{"block":"brick-board/board","props":{}}]}' > "$TMP/router.json"
curl -s -o /dev/null -b "$ADMIN" -X POST "$API/api/pages" -H 'content-type: application/json' --data-binary "@$TMP/router.json"
printf '{"slug":"paid","title":"자료실","read_role":"guest","write_role":"member","comment_role":"member","download_role":"member","write_interval":0,"list_style":"webzine","allow_upload":true,"max_files":3,"read_point":30,"download_point":50}' > "$TMP/paid.json"
curl -s -o /dev/null -b "$ADMIN" -X POST "$BD/admin/boards" -H 'content-type: application/json' --data-binary "@$TMP/paid.json"
contains "관리 화면이 값을 저장하고 돌려준다" "$(curl -s -b "$ADMIN" "$BD/admin/boards")" '"read_point":30,"download_point":50'
printf '{"slug":"bad","title":"음수","read_point":-5}' > "$TMP/badpt.json"
check "음수는 받지 않는다 (적립으로 읽히지 않게)" "$(code -b "$ADMIN" -X POST "$BD/admin/boards" -H 'content-type: application/json' --data-binary "@$TMP/badpt.json")" "400"
printf '{"title":"유료 자료","content":"<p>유료본문비밀문장</p>"}' > "$TMP/pp.json"
PP="$(curl -s -b "$TMP/third.txt" -X POST "$BD/boards/paid/posts" -H 'content-type: application/json' --data-binary "@$TMP/pp.json" | python3 -c 'import sys,json;print(json.load(sys.stdin).get("id",""))')"
printf 'attachment body' > "$TMP/doc.txt"
contains "글쓴이가 첨부를 올린다" "$(curl -s -b "$TMP/third.txt" -X POST "$BD/posts/$PP/files" -F "file=@$TMP/doc.txt;type=text/plain")" '"saved":1'
FID="$(psql_one "SELECT id FROM board_attachments WHERE post_id='$PP'")"

# 비회원 — 낼 계정이 없으므로 읽지도 받지도 못한다 (그누보드는 여기서 공짜로 통과시켰다)
check "비회원 글 API 401" "$(code "$BD/posts/$PP")" "401"
contains "무엇이 필요한지 말한다" "$(curl -s "$BD/posts/$PP")" "30 포인트"
G_HTML="$(render_html "$API/api/render/page?path=board%2Fpaid%2F$PP&_=$RANDOM")"
contains "비회원 화면은 값과 로그인을 안내한다" "$G_HTML" "30 포인트를 쓰고 읽는 글입니다"
contains "로그인 뒤 이 글로 돌아온다" "$G_HTML" "/login?next=%2Fboard%2Fpaid%2F$PP"
absent "비회원 화면에 본문이 없다" "$G_HTML" "유료본문비밀문장"
check "비회원 첨부 401" "$(code "$BD/files/$FID")" "401"

# 회원 — 내기 전에는 본문·첨부·조회수가 없다. 여는 것만으로는 빠지지 않는다
PB0="$(balance)"
check "회원 글 API 402 (내기 전)" "$(code -b "$MEMBER" "$BD/posts/$PP")" "402"
M_HTML="$(render_html -b "$MEMBER" "$API/api/render/page?path=board%2Fpaid%2F$PP&_=$RANDOM")"
contains "값을 보이고 누르게 한다" "$M_HTML" 'data-buy-pass="read"'
contains "잔액을 함께 보인다" "$M_HTML" "보유 포인트: $(python3 -c "print(f'{$PB0:,}')")"
absent "내기 전 회원 화면에 본문이 없다" "$M_HTML" "유료본문비밀문장"
absent "조회수를 세는 글 화면이 아니다 (읽지 않았다)" "$M_HTML" 'brick-post"'
check "화면을 열기만 해서는 빠지지 않는다" "$(balance)" "$PB0"
check "읽지 않은 글은 조회수를 세지 않는다 (402)" "$(code -b "$MEMBER" -X POST "$BD/posts/$PP/view")" "402"
check "조회수 그대로" "$(psql_one "SELECT view_count FROM board_posts WHERE id='$PP'")" "0"
check "읽기 전에는 첨부도 못 받는다" "$(code -b "$MEMBER" "$BD/files/$FID")" "402"

contains "누르면 쓴다" "$(curl -s -b "$MEMBER" -X POST "$BD/posts/$PP/pass" -H 'content-type: application/json' -d '{"kind":"read"}')" '"charged":true'
check "30 빠졌다" "$(balance)" "$((PB0 - 30))"
contains "두 번 눌러도 다시 쓰지 않는다" "$(curl -s -b "$MEMBER" -X POST "$BD/posts/$PP/pass" -H 'content-type: application/json' -d '{"kind":"read"}')" '"charged":false'
check "잔액 그대로" "$(balance)" "$((PB0 - 30))"
check "내역에 무엇을 읽었는지 남는다" "$(psql_one "SELECT count(*) FROM point_ledger WHERE kind='spend' AND ref_type='board.read' AND ref_id='$PP' AND amount=-30 AND reason LIKE '자료실 글 읽기%'")" "1"
PG="$(curl -s -b "$MEMBER" "$BD/posts/$PP")"
contains "낸 뒤에는 본문을 읽는다" "$PG" "유료본문비밀문장"
contains "첨부를 받을 때 낼 값을 미리 알린다" "$PG" '"downloadPoint":50'
M_HTML2="$(render_html -b "$MEMBER" "$API/api/render/page?path=board%2Fpaid%2F$PP&_=$RANDOM")"
contains "낸 뒤 화면에는 본문" "$M_HTML2" "유료본문비밀문장"
contains "첨부 상자가 값을 들고 있어 누르면 먼저 묻는다" "$M_HTML2" 'data-download-cost="50"'
check "다시 열어도 빠지지 않는다" "$(balance)" "$((PB0 - 30))"

check "내려받기 포인트를 내기 전 402" "$(code -b "$MEMBER" "$BD/files/$FID")" "402"
contains "내려받기를 낸다" "$(curl -s -b "$MEMBER" -X POST "$BD/posts/$PP/pass" -H 'content-type: application/json' -d '{"kind":"download"}')" '"charged":true'
check "50 빠졌다" "$(balance)" "$((PB0 - 80))"
contains "그 뒤로 첨부를 받는다" "$(curl -s -b "$MEMBER" "$BD/files/$FID")" '"url"'
contains "다시 받아도 빠지지 않는다 (글 하나에 한 번)" "$(curl -s -b "$MEMBER" "$BD/files/$FID")" '"url"'
check "잔액 그대로" "$(balance)" "$((PB0 - 80))"
contains "낸 뒤에는 낼 값이 0" "$(curl -s -b "$MEMBER" "$BD/posts/$PP")" '"downloadPoint":0'

# 글쓴이 · 운영진은 내지 않는다
TB1="$(tbal)"
check "글쓴이는 그냥 읽는다" "$(code -b "$TMP/third.txt" "$BD/posts/$PP")" "200"
check "글쓴이는 그냥 받는다" "$(code -b "$TMP/third.txt" "$BD/files/$FID")" "200"
check "운영진은 그냥 읽는다" "$(code -b "$ADMIN" "$BD/posts/$PP")" "200"
check "글쓴이 잔액 그대로" "$(tbal)" "$TB1"
check "그들에게는 이용권을 만들지 않는다" "$(psql_one "SELECT count(*) FROM board_point_passes WHERE post_id='$PP'")" "2"

# 잔액이 모자라면 아무것도 남기지 않는다 — 이용권만 남고 포인트가 안 빠지면 공짜 길이 된다
printf '{"email":"poor@pt.test","password":"memberpass1","agreements":{"terms":true,"privacy":true,"third_party":true},"displayName":"poor"}' > "$TMP/reg-poor.json"
jpost "$API/api/register" "$TMP/reg-poor.json" >/dev/null
printf '{"email":"poor@pt.test","password":"memberpass1"}' > "$TMP/l-poor.json"
curl -s -o /dev/null -c "$TMP/poor.txt" -X POST "$API/api/auth/login" -H 'content-type: application/json' --data-binary "@$TMP/l-poor.json"
sleep 1
POOR_ID="$(psql_one "SELECT id FROM users WHERE email='poor@pt.test'")"
printf '{"adjust":-%s,"reason":"시험"}' "$(curl -s -b "$TMP/poor.txt" "$PT/my" | python3 -c 'import sys,json;print(json.load(sys.stdin)["balance"] - 10)')" > "$TMP/poor-adj.json"
curl -s -o /dev/null -b "$ADMIN" -X PUT "$PT/admin/balances/$POOR_ID" -H 'content-type: application/json' --data-binary "@$TMP/poor-adj.json"
contains "모자라면 단추 대신 안내" "$(render_html -b "$TMP/poor.txt" "$API/api/render/page?path=board%2Fpaid%2F$PP&_=$RANDOM")" "포인트가 모자라 읽을 수 없습니다"
POOR_RES="$(curl -s -b "$TMP/poor.txt" -X POST "$BD/posts/$PP/pass" -H 'content-type: application/json' -d '{"kind":"read"}')"
contains "모자라면 거절하고 얼마인지 말한다" "$POOR_RES" "필요 30, 보유 10"
check "이용권을 남기지 않는다" "$(psql_one "SELECT count(*) FROM board_point_passes WHERE user_id='$POOR_ID'")" "0"
check "그래서 여전히 못 읽는다" "$(code -b "$TMP/poor.txt" "$BD/posts/$PP")" "402"

# 두 창에서 동시에 눌러도 한 번만 쓴다 — 이용권 기본키가 먼저 받는다
printf '{"email":"dbl@pt.test","password":"memberpass1","agreements":{"terms":true,"privacy":true,"third_party":true},"displayName":"dbl"}' > "$TMP/reg-dbl.json"
jpost "$API/api/register" "$TMP/reg-dbl.json" >/dev/null
printf '{"email":"dbl@pt.test","password":"memberpass1"}' > "$TMP/l-dbl.json"
curl -s -o /dev/null -c "$TMP/dbl.txt" -X POST "$API/api/auth/login" -H 'content-type: application/json' --data-binary "@$TMP/l-dbl.json"
sleep 1
DBL_ID="$(psql_one "SELECT id FROM users WHERE email='dbl@pt.test'")"
# (그냥 wait 하면 백그라운드로 띄운 API 서버까지 기다려 멈춘다 — 띄운 curl 만 기다린다)
DBL_PIDS=""
for i in 1 2 3 4 5; do
  curl -s -o /dev/null -b "$TMP/dbl.txt" -X POST "$BD/posts/$PP/pass" -H 'content-type: application/json' -d '{"kind":"read"}' &
  DBL_PIDS="$DBL_PIDS $!"
done
for p in $DBL_PIDS; do wait "$p"; done
check "다섯 번 동시에 눌러도 한 번만 쓴다" "$(psql_one "SELECT coalesce(sum(amount),0) FROM point_ledger WHERE user_id='$DBL_ID' AND ref_type='board.read'")" "-30"

# 본문이 새어 나가는 다른 통로 — 목록 요약 · 통합검색 요약 · RSS · 사이트맵
L_HTML="$(render_html "$API/api/render/page?path=board%2Fpaid&_=$RANDOM")"
contains "목록 머리에 값을 알린다 (들어가 보고서야 알지 않게)" "$L_HTML" "30 포인트를 쓰고 읽습니다"
contains "목록에 제목은 나온다 (대조군)" "$L_HTML" "유료 자료"
absent "웹진 목록 요약에 본문이 없다" "$L_HTML" "유료본문비밀문장"
SR="$(curl -s -G "$API/api/search" --data-urlencode "q=유료본문비밀문장")"
contains "통합검색은 제목을 낸다 (대조군)" "$SR" "유료 자료"
# 응답은 검색어를 되돌려 주므로 요약 칸만 본다 — 결과 수와 요약을 따로 꺼낸다(빈 요약을 "결과 없음" 으로 읽지 않게)
SR_N="$(python3 -c "
import json,sys
d=json.load(sys.stdin)
print(sum(1 for g in d.get('groups',[]) for x in g.get('items',[]) if x.get('title')=='유료 자료'))" <<< "$SR")"
SR_EX="$(python3 -c "
import json,sys
d=json.load(sys.stdin)
print('|'.join(x.get('excerpt') or '' for g in d.get('groups',[]) for x in g.get('items',[]) if x.get('title')=='유료 자료'))" <<< "$SR")"
check "그 결과가 있다 (요약 칸을 실제로 본다)" "$SR_N" "1"
absent "통합검색 요약에 본문이 없다" "$SR_EX" "유료본문비밀문장"
check "RSS 는 내지 않는다 (로그인 없이 본문을 내보낸다)" "$(code "$BD/boards/paid/rss")" "403"
SM_IDX="$(curl -s "$API/sitemap.xml")"; SM_ALL="$SM_IDX"
for u in $(echo "$SM_IDX" | grep -o '<loc>[^<]*</loc>' | sed -E 's#</?loc>##g; s#^https?://[^/]+##'); do SM_ALL="$SM_ALL$(curl -s "$API$u")"; done
contains "사이트맵에 공개 글은 실린다 (대조군)" "$SM_ALL" "/board/free/"
absent "사이트맵에 싣지 않는다 (검색엔진은 로그인 안내만 본다)" "$SM_ALL" "/board/paid/"

# 탈퇴 — 어느 글을 사서 읽었는지는 열람 기록이다
contains "탈퇴" "$(curl -s -b "$TMP/dbl.txt" -X POST "$API/api/me/withdraw" -H 'content-type: application/json' -d '{"password":"memberpass1"}')" '"ok":true'
check "탈퇴하면 열람 기록을 지운다" "$(psql_one "SELECT count(*) FROM board_point_passes WHERE user_id='$DBL_ID'")" "0"

echo "── 추천인 (그누보드 mb_recommend · cf_recommend_point)"
# 요청 본문은 파일로 — bash 3.2 는 인자 속 {"a","b"} 를 중괄호 확장한다
regu() {
  local extra=""
  [[ -n "${2:-}" ]] && extra=",\"referralCode\":\"$2\""
  printf '{"email":"%s@pt.test","password":"memberpass1","agreements":{"terms":true,"privacy":true,"third_party":true},"displayName":"%s"%s}' "$1" "$1" "$extra" > "$TMP/rr-$1.json"
  jpost "$API/api/register" "$TMP/rr-$1.json"
}
logu() { printf '{"email":"%s@pt.test","password":"memberpass1"}' "$1" > "$TMP/rl-$1.json"; curl -s -o /dev/null -c "$TMP/$1.txt" -X POST "$API/api/auth/login" -H 'content-type: application/json' --data-binary "@$TMP/rl-$1.json"; }
ubal() { curl -s -b "$TMP/$1.txt" "$PT/my" | python3 -c 'import sys,json;print(json.load(sys.stdin)["balance"])'; }
uid()  { psql_one "SELECT id FROM users WHERE email='$1@pt.test'"; }
contains "끈 사이트는 가입 화면에 추천인 칸이 없다" "$(curl -s "$API/api/register/options")" '"referral":false'
regu rfa >/dev/null; logu rfa
contains "끈 사이트는 내 추천 코드도 없다" "$(curl -s -b "$TMP/rfa.txt" "$API/api/me/referral")" '"enabled":false'
check "끈 사이트는 코드를 만들지 않는다" "$(psql_one "SELECT count(*) FROM users WHERE referral_code IS NOT NULL")" "0"
contains "끈 사이트는 옛 추천 링크의 코드를 보지 않는다 (가입은 된다)" "$(regu rfoff NOPE2345)" '"id"'
check "  추천인은 적히지 않는다" "$(psql_one "SELECT count(*) FROM users WHERE email='rfoff@pt.test' AND referred_by IS NOT NULL")" "0"

printf '{"member.use_referral":true}' > "$TMP/useref.json"
curl -s -o /dev/null -b "$ADMIN" -X PUT "$API/api/settings" -H 'content-type: application/json' --data-binary "@$TMP/useref.json"
printf '{"referralPoint":300}' > "$TMP/refpt.json"
contains "추천인 적립 설정" "$(curl -s -b "$ADMIN" -X PUT "$PT/admin/settings" -H 'content-type: application/json' --data-binary "@$TMP/refpt.json")" '"referralPoint":300'
contains "켜면 가입 화면에 칸이 생긴다" "$(curl -s "$API/api/register/options")" '"referral":true'
check "내 추천 코드는 로그인해야 본다" "$(code "$API/api/me/referral")" "401"
RF1="$(curl -s -b "$TMP/rfa.txt" "$API/api/me/referral")"
RCODE="$(python3 -c 'import sys,json;print(json.load(sys.stdin).get("code",""))' <<< "$RF1")"
check "처음 열면 8자 코드를 만든다" "${#RCODE}" "8"
contains "  추천으로 온 회원은 아직 없다" "$RF1" '"count":0'
check "다시 열어도 같은 코드" "$(curl -s -b "$TMP/rfa.txt" "$API/api/me/referral" | python3 -c 'import sys,json;print(json.load(sys.stdin).get("code",""))')" "$RCODE"
RB0="$(ubal rfa)"
RBAD="$(regu rfbad ZZZZ2222)"
contains "없는 코드는 그 칸을 가리켜 거절한다 (조용히 버리면 추천한 사람이 적립을 못 받는다)" "$RBAD" '"field":"referralCode"'
check "  거절된 가입은 계정을 만들지 않는다" "$(psql_one "SELECT count(*) FROM users WHERE email='rfbad@pt.test'")" "0"
LOWER="$(tr 'A-Z' 'a-z' <<< "$RCODE")"
contains "소문자로 적어도 받는다 (링크를 손으로 옮겨 적는다)" "$(regu rfb "$LOWER")" '"id"'
check "  가입한 회원에 추천인이 적힌다" "$(psql_one "SELECT count(*) FROM users WHERE email='rfb@pt.test' AND referred_by='$(uid rfa)'")" "1"
sleep 1
check "추천한 회원이 300 받는다" "$(ubal rfa)" "$((RB0 + 300))"
contains "  내역에 '회원 추천'" "$(curl -s -b "$TMP/rfa.txt" "$PT/my")" "회원 추천"
logu rfb
check "가입한 회원은 가입 적립만 받는다" "$(ubal rfb)" "1000"
check "같은 가입으로 두 번 주지 않는다 (원장에 한 줄)" "$(psql_one "SELECT count(*) FROM point_ledger WHERE ref_type='user.referral' AND ref_id='$(uid rfb)'")" "1"
contains "내 추천으로 가입한 수" "$(curl -s -b "$TMP/rfa.txt" "$API/api/me/referral")" '"count":1'
absent "  누가 가입했는지는 주지 않는다" "$(curl -s -b "$TMP/rfa.txt" "$API/api/me/referral")" "rfb"
# 가입한 회원이 떠나면 — 그 사람과의 연결을 지우고, 추천 수에서도 빠진다
RFB_ID="$(uid rfb)"
printf '{"password":"memberpass1"}' > "$TMP/wd-rfb.json"
contains "추천으로 온 회원이 탈퇴" "$(curl -s -b "$TMP/rfb.txt" -X POST "$API/api/me/withdraw" -H 'content-type: application/json' --data-binary "@$TMP/wd-rfb.json")" '"ok":true'
check "  탈퇴하면 추천인 연결을 지운다" "$(psql_one "SELECT count(*) FROM users WHERE id='$RFB_ID' AND referred_by IS NOT NULL")" "0"
contains "  추천 수에서 빠진다" "$(curl -s -b "$TMP/rfa.txt" "$API/api/me/referral")" '"count":0'
# 추천한 회원이 떠나면 — 그 코드로는 더 가입이 이어지지 않는다
printf '{"password":"memberpass1"}' > "$TMP/wd-rfa.json"
RFA_ID="$(uid rfa)"
contains "추천한 회원이 탈퇴" "$(curl -s -b "$TMP/rfa.txt" -X POST "$API/api/me/withdraw" -H 'content-type: application/json' --data-binary "@$TMP/wd-rfa.json")" '"ok":true'
check "  탈퇴하면 추천 코드를 지운다" "$(psql_one "SELECT count(*) FROM users WHERE id='$RFA_ID' AND referral_code IS NOT NULL")" "0"
contains "  떠난 사람의 링크로는 가입이 거절된다" "$(regu rfc "$RCODE")" '"field":"referralCode"'

echo "── 상품별 구매 적립 (영카트 it_point_type · it_point)"
printf '{"purchaseRate":5}' > "$TMP/rate5.json"
curl -s -o /dev/null -b "$ADMIN" -X PUT "$PT/admin/settings" -H 'content-type: application/json' --data-binary "@$TMP/rate5.json"
mkp() { # slug 가격 추가JSON → id
  printf '{"slug":"%s","name":"%s","price":%s,"stock":50,"status":"selling"%s}' "$1" "$1" "$2" "$3" > "$TMP/pp-$1.json"
  curl -s -b "$ADMIN" -X POST "$SH/admin/products" -H 'content-type: application/json' --data-binary "@$TMP/pp-$1.json" | python3 -c 'import sys,json;print(json.load(sys.stdin).get("id",""))'
}
PFIX="$(mkp pt-fixed 10000 ',"point_mode":"fixed","point_value":700')"
PRAT="$(mkp pt-rate 20000 ',"point_mode":"rate","point_value":10')"
PDEF="$(mkp pt-default 8000 '')"
contains "상품 화면의 적립 예정은 상품별 적립 (정한 점수 700 — 적립률 5% 면 500)" "$(curl -s "$API/api/render/page?path=shop/pt-fixed&_=$RANDOM")" "구매 시 700점"
contains "  비율은 판매가의 % (20,000 × 10% = 2,000)" "$(curl -s "$API/api/render/page?path=shop/pt-rate&_=$RANDOM")" "구매 시 2,000점"
paid_order() { # 주문 JSON 파일 → 주문번호 (운영자가 결제완료로)
  local no id
  no="$(curl -s -b "$MEMBER" -X POST "$SH/orders" -H 'content-type: application/json' --data-binary "@$1" | python3 -c 'import sys,json;print(json.load(sys.stdin).get("orderNo",""))')"
  id="$(psql_one "SELECT id FROM shop_orders WHERE order_no='$no'")"
  [[ -n "${2:-}" ]] && eval "$2"
  curl -s -o /dev/null -b "$ADMIN" -X PUT "$SH/admin/orders/$id" -H 'content-type: application/json' -d '{"status":"paid"}'
  echo "$no"
}
earn_of() { psql_one "SELECT coalesce(sum(amount), 0) FROM point_ledger WHERE kind='earn' AND ref_type='shop.order' AND ref_id='$1'"; }
# 정한 점수 700 × 2 + 비율 10% × 20,000 + 나머지(쇼핑몰 적립률 5%) — 주문한 뒤 상품 설정을 바꿔도 주문할 때 본 그대로
printf '{"items":[{"productId":"%s","quantity":2},{"productId":"%s","quantity":1},{"productId":"%s","quantity":1}],"orderer":{"ordererName":"회원","ordererPhone":"010-0000-0000","postcode":"06236","address1":"서울"}}' "$PFIX" "$PRAT" "$PDEF" > "$TMP/pp1.json"
PNO1="$(paid_order "$TMP/pp1.json" 'printf "{\"slug\":\"pt-fixed\",\"name\":\"pt-fixed\",\"price\":10000,\"stock\":50,\"status\":\"selling\",\"point_mode\":\"fixed\",\"point_value\":9999}" > "$TMP/pfx.json"; curl -s -o /dev/null -b "$ADMIN" -X PUT "$SH/admin/products/$PFIX" -H "content-type: application/json" --data-binary "@$TMP/pfx.json"')"
sleep 1
PT1="$(psql_one "SELECT total FROM shop_orders WHERE order_no='$PNO1'")"
check "정한 점수 · 비율 · 나머지는 적립률 (700×2 + 2,000 + (결제금액−40,000)×5%)" "$(earn_of "$PNO1")" "$((1400 + 2000 + (PT1 - 40000) * 5 / 100))"
check "  주문할 때 정한 적립이 남는다 (상품을 9,999점으로 바꿔도)" "$(psql_one "SELECT string_agg(coalesce(point_earn::text, '-'), ',' ORDER BY unit_price) FROM shop_order_items oi JOIN shop_orders o ON o.id = oi.order_id WHERE o.order_no='$PNO1'")" "-,1400,2000"
# 비율은 실제로 낸 금액에 — 포인트 1,000 을 쓰면 그 몫을 뺀 19,000 의 10% = 1,900, 나머지(배송비 3,000)는 5%
printf '{"items":[{"productId":"%s","quantity":1}],"pointUsed":1000,"orderer":{"ordererName":"회원","ordererPhone":"010-0000-0000","postcode":"06236","address1":"서울"}}' "$PRAT" > "$TMP/pp2.json"
PNO2="$(paid_order "$TMP/pp2.json")"
sleep 1
check "비율은 할인 · 포인트 사용 몫을 뺀 금액에 (1,900 + 배송비 3,000 × 5%)" "$(earn_of "$PNO2")" "$((1900 + 3000 * 5 / 100))"
printf '{"items":[{"productId":"%s","quantity":1}],"orderer":{"ordererName":"회원","ordererPhone":"010-0000-0000","postcode":"06236","address1":"서울"}}' "$PDEF" > "$TMP/pp3.json"
PNO3="$(paid_order "$TMP/pp3.json")"
sleep 1
check "상품별 적립 없는 주문은 예전과 같다 (결제금액 × 5%)" "$(earn_of "$PNO3")" "$(( $(psql_one "SELECT total FROM shop_orders WHERE order_no='$PNO3'") * 5 / 100 ))"
check "비율은 100% 를 넘을 수 없다" "$(code -b "$ADMIN" -X POST "$SH/admin/products" -H 'content-type: application/json' -d '{"slug":"pt-bad","name":"x","price":100,"status":"selling","point_mode":"rate","point_value":101}')" "400"

echo "── 플러그인 비활성화 시 서비스 해제"
# 끄기 전에 선언 화면이 열리는 것을 확인해 둔다 (끈 뒤와 대조하기 위해)
check "끄기 전 내역 화면은 200" \
  "$(curl -s "$API/api/render/page?path=points" | /usr/bin/python3 -c 'import sys,json;print(json.load(sys.stdin).get("status"))')" "200"
curl -s -b "$ADMIN" -X POST "$API/api/plugins/brick-point/deactivate" >/dev/null
contains "포인트 비활성화 후 쇼핑몰은 계속 동작" "$(curl -s "$SH/payment-methods")" '"pointsAvailable":false'
check "포인트 API는 사라짐" "$(code "$PT/my")" "404"
# 끈 플러그인의 흔적이 남으면 안 된다 — 경로는 매칭되는데 그릴 블록이 없으면
# 손님은 404 대신 깨진 화면을 본다 (registerScreen 을 더하면서 실제로 잊었다)
check "선언 화면도 사라짐 (404)" \
  "$(curl -s "$API/api/render/page?path=points" | /usr/bin/python3 -c 'import sys,json;print(json.load(sys.stdin).get("status"))')" "404"
absent "회원 메뉴에서도 사라짐" "$(curl -s "$API/api/member/menu")" '"path":"/points"'
absent "블록도 사라짐" "$(curl -s "$API/api/blocks")" "brick-point/my-point-history"
# 포인트를 끄면 읽기·내려받기 포인트를 받을 길이 없다 — 게시판을 통째로 막지 않고 무료로 연다(그누보드의 포인트 사용 끔과 같다)
check "포인트를 끄면 유료 글이 무료로 열린다 (막히지 않는다)" "$(code -b "$TMP/poor.txt" "$BD/posts/$PP")" "200"

echo
echo "결과: ${PASS}개 통과, ${FAIL}개 실패"
# 실측을 남긴다(설정됐을 때만) — README 의 표가 실제와 같은지 CI 가 대조한다.
# 표의 숫자는 조용히 썩는다: 단언을 더해도 아무도 그 줄을 고치지 않는다.
[[ -n "${BRICK_SMOKE_LOG:-}" ]] && echo "$(basename "${BASH_SOURCE[0]}") ${PASS} ${FAIL}" >> "$BRICK_SMOKE_LOG"
[[ $FAIL -eq 0 ]] || { echo; echo "── 서버 로그 ──"; tail -40 "$TMP/api.log"; exit 1; }
