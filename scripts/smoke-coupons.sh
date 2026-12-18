#!/usr/bin/env bash
#
# 쿠폰 고도화 E2E 스모크 — 조건과 발급형.
#
# 쿠폰은 돈이 걸린 자동 할인이고, 조건이 틀리면 **비용이 새거나 손님이 막힌다**:
#   - 1인 제한이 없으면 한 사람이 전체 한도를 다 쓴다
#   - 첫 구매 전용이 새면 신규 유치 비용이 기존 회원에게 나간다
#   - 발급형이 새면 코드가 커뮤니티에 퍼졌을 때 통제가 없다
#
# 못박는 것:
#   - 1인당 한도가 (취소 제외) 주문 이력으로 세어지는가
#   - 첫 구매 전용이 결제 이력 기준인가 (미결제 주문은 첫 구매를 막지 않는가)
#   - 등급 전용이 실제 배정 기준인가
#   - 발급형: 지급받지 않으면 못 쓰고, 한 장이 한 번만 쓰이는가
#   - 주문 취소 시 발급형 쿠폰이 반환되는가 · **환불에는 반환되지 않는가**
#   - 회원 조건 쿠폰을 비회원이 쓰면 로그인 안내가 나오는가
#   - 재발급이 중복 지급되지 않는가 (두 번 눌러도 빠진 사람만)
#
# 사용법: DATABASE_URL=postgresql://... bash scripts/smoke-coupons.sh
set -euo pipefail

ROOT="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
# shellcheck source=scripts/lib-smoke.sh
source "$ROOT/scripts/lib-smoke.sh"
API_PORT="${BRICK_API_PORT:-3001}"
API="http://127.0.0.1:${API_PORT}"
SHOP="$API/api/plugins/brick-shop"
TMP="$(mktemp -d)"
CK="$TMP/admin.txt"
PASS=0; FAIL=0

cleanup() {
  local rc=$?
  if [[ -n "${API_PID:-}" ]]; then kill "$API_PID" 2>/dev/null || true; wait "$API_PID" 2>/dev/null || true; fi
  rm -rf "$TMP"
  exit "$rc"
}
trap cleanup EXIT

ok()  { PASS=$((PASS+1)); echo "  ✅ $1"; }
# CI(GitHub Actions)에서는 실패한 단언을 주석(::error::)으로도 남긴다 — 로그를 못 보는 계정도 어느 단언이 깨졌는지 볼 수 있다
bad() { FAIL=$((FAIL+1)); echo "  ❌ $1"; [[ -z "${GITHUB_ACTIONS:-}" ]] || { local m="${1//$'\n'/ }"; echo "::error title=${0##*/}::${m:0:400}"; }; }
check()    { [[ "$2" == "$3" ]] && ok "$1" || bad "$1 (기대 $3, 실제 $2)"; }
contains() { [[ "$2" == *"$3"* ]] && ok "$1" || bad "$1 (\"$3\" 없음: ${2:0:220})"; }
absent()   { [[ "$2" != *"$3"* ]] && ok "$1" || bad "$1 (\"$3\" 가 있음)"; }
code()     { curl -s -o /dev/null -w "%{http_code}" "$@"; }
jq_get()   { python3 -c "import sys,json;d=json.load(sys.stdin);print(d$1)" 2>/dev/null || echo ""; }

echo "▶ 쿠폰 고도화 스모크 테스트"

if [[ "${BRICK_SMOKE_KEEP_DB:-}" != "1" ]]; then
  node "$ROOT/scripts/reset-test-db.mjs" || exit 1
fi

export BRICK_PLUGINS_DIR="$ROOT/plugins"
export BRICK_THEMES_DIR="$ROOT/themes"
export BRICK_UPLOADS_DIR="$TMP/uploads"
export BRICK_MIGRATIONS_DIR="$ROOT/packages/database/migrations"
export BRICK_SECRET="${BRICK_SECRET:-smoke-coupons-secret-va}"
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

CONSENT='"agreements":{"terms":true,"privacy":true},'
if [[ "$(curl -s "$API/api/install/status")" == *not_installed* ]]; then
  curl -s -X POST "$API/api/install" -H 'content-type: application/json' \
    -d '{"siteName":"쿠폰","adminEmail":"admin@cp.test","adminPassword":"adminpass123"}' >/dev/null
fi
curl -s -c "$CK" -X POST "$API/api/auth/login" -H 'content-type: application/json' \
  -d '{"email":"admin@cp.test","password":"adminpass123"}' >/dev/null
contains "쇼핑몰 활성화" "$(curl -s -b "$CK" -X POST "$API/api/plugins/brick-shop/activate")" '"ok":true'

for n in 1 2; do
  printf '{"email":"c%s@cp.test","password":"password123",%s"displayName":"손님%s"}' "$n" "$CONSENT" "$n" > "$TMP/r$n.json"
  curl -s -X POST "$API/api/register" -H 'content-type: application/json' --data-binary "@$TMP/r$n.json" >/dev/null
  printf '{"email":"c%s@cp.test","password":"password123"}' "$n" > "$TMP/l$n.json"
  curl -s -c "$TMP/c$n.txt" -X POST "$API/api/auth/login" -H 'content-type: application/json' --data-binary "@$TMP/l$n.json" >/dev/null
done
C1="$TMP/c1.txt"; C2="$TMP/c2.txt"

P="$(curl -s -b "$CK" -X POST "$SHOP/admin/products" -H 'content-type: application/json' \
  -d '{"slug":"cp-item","name":"쿠폰테스트 상품","price":10000,"stock":999,"status":"selling"}' | jq_get "['id']")"
[[ -n "$P" ]] && ok "상품 등록" || bad "상품 등록"

# 빈 배열 + set -u 는 macOS 기본 bash 3.2 에서 unbound variable 로 죽는다 —
# 배열 대신 쿠키 파일을 그대로 넘기고, "-" 는 빈 쿠키 파일로 처리한다
: > "$TMP/nocookie.txt"
ck_file() { [[ "$1" == "-" ]] && echo "$TMP/nocookie.txt" || echo "$1"; }
order_with() {  # order_with <쿠키|-> <쿠폰코드|""> → 응답 전체
  local coupon=""; [[ -n "$2" ]] && coupon=",\"couponCode\":\"$2\""
  printf '{"items":[{"productId":"%s","quantity":1}]%s,"orderer":{"ordererName":"손님","ordererPhone":"010-1111-2222","postcode":"06236","address1":"서울"}}' "$P" "$coupon" > "$TMP/mk.json"
  curl -s -b "$(ck_file "$1")" -X POST "$SHOP/orders" -H 'content-type: application/json' --data-binary "@$TMP/mk.json"
}
quote_with() {  # quote_with <쿠키|-> <쿠폰코드>
  printf '{"items":[{"productId":"%s","quantity":1}],"couponCode":"%s","postcode":"06236"}' "$P" "$2" > "$TMP/q.json"
  curl -s -b "$(ck_file "$1")" -X POST "$SHOP/quote" -H 'content-type: application/json' --data-binary "@$TMP/q.json"
}

echo "══ 1인당 한도 ══"
curl -s -b "$CK" -X POST "$SHOP/admin/coupons" -H 'content-type: application/json' \
  -d '{"code":"ONCE","name":"1인 1회","discount_type":"fixed","discount_value":1000,"per_user_limit":1}' >/dev/null
check "1인당 한도 저장" "$(psql_q "SELECT per_user_limit FROM shop_coupons WHERE code='ONCE'")" "1"
check "0 이하 한도는 400" \
  "$(code -b "$CK" -X POST "$SHOP/admin/coupons" -H 'content-type: application/json' \
      -d '{"code":"BADLIM","name":"x","discount_type":"fixed","discount_value":1000,"per_user_limit":0}')" "400"

contains "비회원은 로그인 안내 (신원을 셀 수 없다)" "$(order_with - "ONCE")" "로그인 후 사용할 수 있는 쿠폰"
O1="$(order_with "$C1" "ONCE" | jq_get "['orderNo']")"
[[ -n "$O1" ]] && ok "첫 사용 성공 ($O1)" || bad "첫 사용"
contains "두 번째는 거절 (같은 회원)" "$(order_with "$C1" "ONCE")" "1인당 사용 한도"
O2="$(order_with "$C2" "ONCE" | jq_get "['orderNo']")"
[[ -n "$O2" ]] && ok "다른 회원은 사용 가능" || bad "다른 회원 사용"

echo "── 취소된 주문은 사용으로 치지 않는다"
psql_q "UPDATE shop_orders SET status='cancelled' WHERE order_no='$O1'" >/dev/null
O1B="$(order_with "$C1" "ONCE" | jq_get "['orderNo']")"
[[ -n "$O1B" ]] && ok "취소 후 다시 사용 가능 (결제 실패가 쿠폰을 먹으면 안 된다)" || bad "취소 후 재사용"

echo "══ 첫 구매 전용 ══"
curl -s -b "$CK" -X POST "$SHOP/admin/coupons" -H 'content-type: application/json' \
  -d '{"code":"WELCOME","name":"신규 환영","discount_type":"percent","discount_value":20,"first_purchase_only":true}' >/dev/null
# c2 는 미결제 주문(O2)만 있다 — 결제 이력이 기준이므로 아직 첫 구매다
Q2="$(quote_with "$C2" "WELCOME")"
check "미결제 주문만 있으면 아직 첫 구매 (20% = 2000)" "$(echo "$Q2" | jq_get "['couponDiscount']")" "2000"
# 결제하면 더는 첫 구매가 아니다
psql_q "UPDATE shop_orders SET payment_status='paid', status='paid', paid_at=now() WHERE order_no='$O2'" >/dev/null
contains "결제 이력이 생기면 거절" "$(order_with "$C2" "WELCOME")" "첫 구매 고객만"
Q1W="$(quote_with "$C1" "WELCOME")"
check "결제 이력 없는 c1 은 사용 가능" "$(echo "$Q1W" | jq_get "['couponDiscount']")" "2000"
contains "비회원은 로그인 안내" "$(order_with - "WELCOME")" "로그인 후"
echo "── 첫 구매 쿠폰은 입금 대기 주문으로 두 번 쓸 수 없다 (결제 이력만 세던 구멍)"
W1="$(order_with "$C1" "WELCOME" | jq_get "['orderNo']")"
[[ -n "$W1" ]] && ok "첫 구매 쿠폰으로 주문한다 (아직 입금 전)" || bad "첫 구매 쿠폰 주문"
contains "입금 전이어도 같은 회원의 두 번째 사용은 거절" "$(order_with "$C1" "WELCOME")" "첫 구매 고객만"
psql_q "UPDATE shop_orders SET status='cancelled' WHERE order_no='$W1'" >/dev/null
W2="$(order_with "$C1" "WELCOME" | jq_get "['orderNo']")"
[[ -n "$W2" ]] && ok "앞의 주문이 취소되면 다시 쓴다" || bad "취소 후 첫 구매 쿠폰"
psql_q "UPDATE shop_orders SET status='cancelled' WHERE order_no='$W2'" >/dev/null

echo "── 1인당 한도는 동시 주문에도 지켜진다 (견적 단계에서만 세던 구멍)"
curl -s -b "$CK" -X POST "$SHOP/admin/coupons" -H 'content-type: application/json' \
  -d '{"code":"RACEONE","name":"동시 시험","discount_type":"fixed","discount_value":1000,"per_user_limit":1}' >/dev/null
printf '{"items":[{"productId":"%s","quantity":1}],"couponCode":"RACEONE","orderer":{"ordererName":"손님","ordererPhone":"010-1111-2222","postcode":"06236","address1":"서울"}}' "$P" > "$TMP/race.json"
# 띄운 curl 만 기다린다 — 인자 없는 wait 는 이 수트가 띄운 API 서버까지 기다려 끝나지 않는다
CPN_PIDS=""
for i in 1 2 3 4 5 6; do
  curl -s --max-time 30 -o "$TMP/race-$i.out" -b "$C2" -X POST "$SHOP/orders" -H 'content-type: application/json' --data-binary "@$TMP/race.json" &
  CPN_PIDS="$CPN_PIDS $!"
done
for pid in $CPN_PIDS; do wait "$pid" || true; done
check "여섯 건을 동시에 넣어도 한 건만 쿠폰을 쓴다" \
  "$(psql_q "SELECT count(*) FROM shop_orders o JOIN users u ON u.id = o.user_id WHERE u.email='c2@cp.test' AND o.coupon_code='RACEONE' AND o.status <> 'cancelled'")" "1"
# 응답에는 줄바꿈이 없다 — 이어 붙이면 한 줄이 되므로 줄이 아니라 나온 횟수를 센다
N_LIMIT="$(cat "$TMP"/race-*.out | { grep -o "1인당 사용 한도" || true; } | wc -l | tr -d ' ')"
[[ "$N_LIMIT" == "5" ]] && ok "나머지는 한도를 말하고 거절된다" || bad "나머지 다섯 건 ($N_LIMIT건만 한도 거절: $(cat "$TMP"/race-*.out | cut -c1-120 | tr '\n' ' '))"
# 첫 구매 쿠폰이 둘이면 쿠폰 행 잠금으로는 줄이 서지 않는다 — 회원을 잠가야 한 건만 통과한다.
# 재고가 없는(무제한) 상품으로 한다: 같은 상품의 재고 차감이 행을 잠가 우연히 줄을 세우면 이 검사는 헛돈다
PU="$(curl -s -b "$CK" -X POST "$SHOP/admin/products" -H 'content-type: application/json' \
  -d '{"slug":"cp-unlimited","name":"재고 무제한 상품","price":10000,"status":"selling"}' | jq_get "['id']")"
[[ -n "$PU" ]] && ok "재고 무제한 상품 등록" || bad "재고 무제한 상품 등록"
curl -s -b "$CK" -X POST "$SHOP/admin/coupons" -H 'content-type: application/json' \
  -d '{"code":"WELCOME2","name":"앱 첫 구매","discount_type":"fixed","discount_value":1500,"first_purchase_only":true}' >/dev/null
FP_PIDS=""
for i in 1 2 3 4 5 6; do
  code_i="WELCOME"; [[ $((i % 2)) -eq 0 ]] && code_i="WELCOME2"
  printf '{"items":[{"productId":"%s","quantity":1}],"couponCode":"%s","orderer":{"ordererName":"손님","ordererPhone":"010-1111-2222","postcode":"06236","address1":"서울"}}' "$PU" "$code_i" > "$TMP/fp-$i.json"
done
for i in 1 2 3 4 5 6; do
  curl -s --max-time 30 -o "$TMP/fp-$i.out" -b "$C1" -X POST "$SHOP/orders" -H 'content-type: application/json' --data-binary "@$TMP/fp-$i.json" &
  FP_PIDS="$FP_PIDS $!"
done
for pid in $FP_PIDS; do wait "$pid" || true; done
check "서로 다른 첫 구매 쿠폰 둘을 동시에 써도 한 건만 통과한다" \
  "$(psql_q "SELECT count(*) FROM shop_orders o JOIN users u ON u.id = o.user_id WHERE u.email='c1@cp.test' AND o.coupon_code IN ('WELCOME','WELCOME2') AND o.status <> 'cancelled'")" "1"
psql_q "UPDATE shop_orders SET status='cancelled' WHERE coupon_code IN ('WELCOME','WELCOME2') AND user_id = (SELECT id FROM users WHERE email='c1@cp.test')" >/dev/null

echo "── 회원 조건 검사는 회원 잠금 뒤에 이뤄진다 (결정적 — 시간 맞물림에 기대지 않는다)"
# 위의 동시 주문 검사는 잠금을 빼도 운 좋게 통과할 수 있다(변이 실험에서 잡히지 않았다). 여기서는 다른 연결이
# 그 회원의 잠금을 4초 쥐고 있게 한 뒤, 같은 회원의 주문이 잠금이 풀릴 때까지 **기다리는지** 본다 —
# 잠금이 없으면 주문은 바로 끝난다. 시간은 하한만 본다(느린 기계에서도 거짓 실패가 나지 않는다).
curl -s -b "$CK" -X POST "$SHOP/admin/coupons" -H 'content-type: application/json' \
  -d '{"code":"LOCKONE","name":"잠금 시험","discount_type":"fixed","discount_value":1000,"per_user_limit":1}' >/dev/null
C2ID="$(psql_q "SELECT id FROM users WHERE email='c2@cp.test'")"
printf '{"items":[{"productId":"%s","quantity":1}],"couponCode":"LOCKONE","orderer":{"ordererName":"손님","ordererPhone":"010-1111-2222","postcode":"06236","address1":"서울"}}' "$PU" > "$TMP/lock.json"
node -e '
  const { Client } = require("'"$ROOT"'/apps/api/node_modules/pg");
  (async () => {
    const c = new Client(process.env.DATABASE_URL); await c.connect();
    await c.query("BEGIN");
    await c.query("SELECT pg_advisory_xact_lock(hashtext($1))", ["shop-coupon-member:" + process.argv[1]]);
    console.log("HELD");
    await new Promise((r) => setTimeout(r, 4000));
    await c.query("COMMIT"); await c.end();
  })().catch((e) => { console.error(e.message); process.exit(1); });
' "$C2ID" > "$TMP/holder.out" &
HOLDER_PID=$!
for _ in $(seq 1 50); do grep -q HELD "$TMP/holder.out" 2>/dev/null && break; sleep 0.1; done
T0=$(node -e 'console.log(Date.now())')
curl -s --max-time 30 -o "$TMP/lock.res" -b "$C2" -X POST "$SHOP/orders" -H 'content-type: application/json' --data-binary "@$TMP/lock.json" &
LOCK_PID=$!
sleep 1.5
check "잠금이 잡혀 있는 동안 주문은 만들어지지 않는다" \
  "$(psql_q "SELECT count(*) FROM shop_orders WHERE user_id='$C2ID' AND coupon_code='LOCKONE'")" "0"
wait "$LOCK_PID" || true; wait "$HOLDER_PID" || true
T1=$(node -e 'console.log(Date.now())')
[[ $((T1 - T0)) -ge 2500 ]] && ok "잠금이 풀릴 때까지 기다렸다 ($((T1 - T0))ms)" || bad "기다리지 않았다 ($((T1 - T0))ms) — 회원 잠금이 없다"
check "풀린 뒤에는 주문이 만들어진다" \
  "$(psql_q "SELECT count(*) FROM shop_orders WHERE user_id='$C2ID' AND coupon_code='LOCKONE' AND status <> 'cancelled'")" "1"

echo "══ 등급 전용 ══"
curl -s -b "$CK" -X POST "$SHOP/admin/grades" -H 'content-type: application/json' \
  -d '{"name":"일반","min_amount":0,"discount_rate":0}' >/dev/null
GOLD="$(curl -s -b "$CK" -X POST "$SHOP/admin/grades" -H 'content-type: application/json' \
  -d '{"name":"골드","min_amount":5000,"discount_rate":0}' | jq_get "['id']")"
printf '{"code":"GOLDONLY","name":"골드 전용","discount_type":"fixed","discount_value":3000,"grade_id":"%s"}' "$GOLD" > "$TMP/gc.json"
curl -s -b "$CK" -X POST "$SHOP/admin/coupons" -H 'content-type: application/json' --data-binary "@$TMP/gc.json" >/dev/null
curl -s -b "$CK" -X POST "$SHOP/admin/grades/recompute" >/dev/null
# c2 는 1만원 결제 이력 → 골드, c1 은 결제 이력 없음 → 일반
check "c2 골드 배정" "$(psql_q "SELECT g.name FROM shop_user_grades ug JOIN shop_grades g ON g.id=ug.grade_id JOIN users u ON u.id=ug.user_id WHERE u.email='c2@cp.test'")" "골드"
contains "일반 등급은 거절 + 어느 등급 전용인지 알려준다" "$(order_with "$C1" "GOLDONLY")" "골드 등급 전용"
QG="$(quote_with "$C2" "GOLDONLY")"
check "골드는 사용 가능" "$(echo "$QG" | jq_get "['couponDiscount']")" "3000"

echo "── 쿠폰 폼이 등급 선택지를 라우트에서 받는다"
GOPT="$(curl -s -b "$CK" "$SHOP/admin/options/grades")"
contains "등급 선택지" "$GOPT" "골드"
CFIELDS="$(curl -s -b "$CK" "$API/api/admin/resources/brick-shop/coupons")"
contains "폼에 등급 필드" "$CFIELDS" '"optionsFrom":"/admin/options/grades"'

echo "══ 발급형 (쿠폰함) ══"
ISSUED_ID="$(curl -s -b "$CK" -X POST "$SHOP/admin/coupons" -H 'content-type: application/json' \
  -d '{"code":"VIPGIFT","name":"VIP 선물","discount_type":"fixed","discount_value":5000,"requires_issue":true}' | jq_get "['id']")"
[[ -n "$ISSUED_ID" ]] && ok "발급형 쿠폰 생성" || bad "발급형 쿠폰 생성"

contains "지급받지 않으면 코드가 있어도 못 쓴다" "$(order_with "$C1" "VIPGIFT")" "지급받은 회원만"

echo "── 지급"
ISSUE="$(curl -s -b "$CK" -X POST "$SHOP/admin/coupons/$ISSUED_ID/issue" -H 'content-type: application/json' \
  -d '{"emails":["c1@cp.test"]}')"
contains "1명 지급" "$ISSUE" '"issued":1'
ISSUE2="$(curl -s -b "$CK" -X POST "$SHOP/admin/coupons/$ISSUED_ID/issue" -H 'content-type: application/json' \
  -d '{"emails":["c1@cp.test"]}')"
contains "다시 눌러도 중복 지급 없음 (빠진 사람만 채운다)" "$ISSUE2" '"issued":0'
check "쿠폰함에 한 장" "$(psql_q "SELECT count(*) FROM shop_user_coupons")" "1"

echo "── 쿠폰함 조회"
WALLET="$(curl -s -b "$C1" "$SHOP/me/coupons")"
contains "지급받은 쿠폰" "$WALLET" '"code":"VIPGIFT"'
contains "사용 가능 상태" "$WALLET" '"status":"usable"'
check "비로그인 401" "$(code "$SHOP/me/coupons")" "401"
EMPTY_WALLET="$(curl -s -b "$C2" "$SHOP/me/coupons")"
check "지급 안 받은 회원의 쿠폰함은 비어 있다" "$(echo "$EMPTY_WALLET" | python3 -c "
import sys,json; print(len(json.load(sys.stdin)['items']))")" "0"

echo "── 쿠폰함 화면 (받은 쿠폰을 볼 곳)"
# 이 API 는 상태(usable/used/expired/inactive)까지 계산해 주고 있었고 그 주석은
# "화면이 '왜 못 쓰는지'를 보여줘야 한다"고 적고 있었다 — 그런데 화면이 없었다.
# 그 사이 생일 쿠폰 스윕은 쿠폰함에 쿠폰을 자동으로 넣고 있었다: 받은 사람은
# 코드를 알 길이 없어 쓸 수 없었다.
contains "쿠폰함 블록 등록" "$(curl -s "$API/api/blocks")" "brick-shop/my-coupons"
contains "회원 메뉴에 나온다" "$(curl -s "$API/api/member/menu")" '"path":"/shop/coupons"'
COUPON_SCREEN="$(curl -s -b "$C1" "$API/api/render/page?path=shop/coupons" | /usr/bin/python3 -c 'import sys,json;print(json.load(sys.stdin).get("html",""))')"
contains "화면이 열린다" "$COUPON_SCREEN" "brick-coupons"
contains "제목이 붙는다" "$COUPON_SCREEN" "쿠폰함"
# 내용은 회원별이라 서버 렌더에 담지 않는다 — 비로그인 렌더만 캐시되므로
# 담으면 남의 쿠폰 코드가 캐시로 새어 나간다
absent "쿠폰 코드가 서버 렌더에 없다" "$COUPON_SCREEN" "VIPGIFT"
contains "비로그인은 로그인 안내" \
  "$(curl -s "$API/api/render/page?path=shop/coupons" | /usr/bin/python3 -c 'import sys,json;print(json.load(sys.stdin).get("html",""))')" \
  "로그인 후 이용"

echo "── 사용: 한 장이 한 번만"
OV="$(order_with "$C1" "VIPGIFT" | jq_get "['orderNo']")"
[[ -n "$OV" ]] && ok "지급받은 쿠폰으로 주문 ($OV)" || bad "발급형 사용"
USED="$(psql_q "SELECT used_at IS NOT NULL, used_order_no FROM shop_user_coupons LIMIT 1")"
check "쿠폰함에서 소진 + 주문번호 기록" "$USED" "true|$OV"
contains "같은 쿠폰을 또 쓰면 거절 (한 장뿐)" "$(order_with "$C1" "VIPGIFT")" "지급받은 회원만"
WALLET2="$(curl -s -b "$C1" "$SHOP/me/coupons")"
contains "쿠폰함에 사용됨 표시" "$WALLET2" '"status":"used"'

echo "── 주문 취소 → 쿠폰 반환"
OV_ID="$(psql_q "SELECT id FROM shop_orders WHERE order_no='$OV'")"
ucount() { psql_q "SELECT used_count FROM shop_coupons WHERE code='$1'"; }
U0="$(ucount VIPGIFT)"
CANCEL_RES="$(curl -s -b "$CK" -X PUT "$SHOP/admin/orders/$OV_ID" -H 'content-type: application/json' \
  -d '{"status":"cancelled","note":"결제 실패"}')"
check "주문 취소됨" "$(psql_q "SELECT status FROM shop_orders WHERE order_no='$OV'")" "cancelled"
check "쿠폰이 쿠폰함으로 반환 (결제 실패가 쿠폰을 먹으면 안 된다)" \
  "$(psql_q "SELECT used_at IS NULL FROM shop_user_coupons LIMIT 1")" "true"
check "쿠폰의 전체 사용 수도 되돌린다" "$(ucount VIPGIFT)" "$((U0 - 1))"

echo "── 환불에는 반환하지 않는다 (쿠폰으로 사고 반품하기 반복 차단)"
# 다시 쿠폰으로 주문 → 결제 → 환불
OR="$(order_with "$C1" "VIPGIFT" | jq_get "['orderNo']")"
[[ -n "$OR" ]] && ok "반환된 쿠폰으로 재주문" || bad "재주문"
psql_q "UPDATE shop_orders SET payment_status='paid', status='paid', paid_at=now() WHERE order_no='$OR'" >/dev/null
OR_ID="$(psql_q "SELECT id FROM shop_orders WHERE order_no='$OR'")"
curl -s -b "$CK" -X PUT "$SHOP/admin/orders/$OR_ID" -H 'content-type: application/json' \
  -d '{"status":"refunded","note":"환불"}' >/dev/null
check "주문 환불됨" "$(psql_q "SELECT status FROM shop_orders WHERE order_no='$OR'")" "refunded"
check "쿠폰은 소진된 채 남는다" \
  "$(psql_q "SELECT used_at IS NOT NULL FROM shop_user_coupons WHERE used_order_no='$OR'")" "true"
check "환불은 사용 수를 되돌리지 않는다 (쓰인 쿠폰이다)" "$(ucount VIPGIFT)" "$U0"

echo "── 선착순 쿠폰 — 취소된 주문이 한도를 먹지 않는다"
curl -s -b "$CK" -X POST "$SHOP/admin/coupons" -H 'content-type: application/json' \
  -d '{"code":"FIRSTONE","name":"선착순 1장","discount_type":"fixed","discount_value":1000,"usage_limit":1}' >/dev/null
F1="$(order_with "$C1" "FIRSTONE" | jq_get "['orderNo']")"
[[ -n "$F1" ]] && ok "첫 손님이 선착순 쿠폰으로 주문한다" || bad "선착순 쿠폰 주문"
contains "한 장이 다 쓰이면 다음 손님은 거절" "$(order_with "$C2" "FIRSTONE")" "소진"
F1_ID="$(psql_q "SELECT id FROM shop_orders WHERE order_no='$F1'")"
curl -s -o /dev/null -b "$CK" -X PUT "$SHOP/admin/orders/$F1_ID" -H 'content-type: application/json' -d '{"status":"cancelled","note":"입금 기한 초과"}'
F2="$(order_with "$C2" "FIRSTONE" | jq_get "['orderNo']")"
[[ -n "$F2" ]] && ok "앞 주문이 취소되면 다음 손님이 쓴다 (전에는 영구히 소진)" || bad "취소 뒤 선착순 쿠폰"

echo "── 등급 전체 지급"
GISSUE="$(curl -s -b "$CK" -X POST "$SHOP/admin/coupons/$ISSUED_ID/issue" -H 'content-type: application/json' \
  -d "{\"gradeId\":\"$GOLD\"}")"
contains "골드 전체(c2) 지급" "$GISSUE" '"issued":1'
check "쿠폰함 2장 (c1 반환분 + c2 신규)" "$(psql_q "SELECT count(*) FROM shop_user_coupons")" "2"

echo "── 코드형 쿠폰에는 발급이 의미가 없다"
NORMAL_ID="$(psql_q "SELECT id FROM shop_coupons WHERE code='ONCE'")"
contains "발급형이 아니면 거절 + 안내" \
  "$(curl -s -b "$CK" -X POST "$SHOP/admin/coupons/$NORMAL_ID/issue" -H 'content-type: application/json' \
      -d '{"all":true}')" "발급형 쿠폰이 아닙니다"
check "대상 없이 부르면 400" \
  "$(code -b "$CK" -X POST "$SHOP/admin/coupons/$ISSUED_ID/issue" -H 'content-type: application/json' -d '{}')" "400"
check "비관리자는 지급 불가" \
  "$(code -b "$C1" -X POST "$SHOP/admin/coupons/$ISSUED_ID/issue" -H 'content-type: application/json' \
      -d '{"all":true}')" "403"

echo "── 탈퇴하면 쿠폰함이 지워진다"
WD="$(curl -s -b "$C1" -X POST "$API/api/me/withdraw" -H 'content-type: application/json' \
  -d '{"password":"password123","deletePosts":false,"reason":"검증"}')"
contains "탈퇴 성공" "$WD" '"ok":true'
check "c1 쿠폰함 삭제 (c2 것만 남는다)" "$(psql_q "SELECT count(*) FROM shop_user_coupons")" "1"

echo "── 생일 쿠폰 (월·일만 — 연도는 최소수집 원칙으로 받지 않는다)"
# c2 가 생일을 등록한다 — 오늘(KST)로. 검증도 함께 본다.
check "잘못된 날짜는 400 (2월 30일)" \
  "$(code -b "$C2" -X PUT "$API/api/me" -H 'content-type: application/json' \
      -d '{"birthMonth":2,"birthDay":30}')" "400"
TODAY_MD="$(psql_q "SELECT EXTRACT(MONTH FROM now() AT TIME ZONE 'Asia/Seoul')::int || ',' || EXTRACT(DAY FROM now() AT TIME ZONE 'Asia/Seoul')::int")"
TM="${TODAY_MD%,*}"; TD="${TODAY_MD#*,}"
# 중첩 따옴표 JSON 은 bash 3.2 의 명령 치환 안에서 깨진다 — 파일로 보낸다
printf '{"birthMonth":%s,"birthDay":%s}' "$TM" "$TD" > "$TMP/bday.json"
contains "생일 등록" "$(curl -s -b "$C2" -X PUT "$API/api/me" -H 'content-type: application/json' \
  --data-binary "@$TMP/bday.json")" '"ok":true'
contains "프로필에서 보인다" "$(curl -s -b "$C2" "$API/api/me/profile")" "\"birth_month\":$TM"

BDAY="$(curl -s -b "$CK" -X POST "$SHOP/admin/coupons" -H 'content-type: application/json' \
  -d '{"code":"BDAY2026","name":"생일 축하","discount_type":"fixed","discount_value":3000,"birthday_auto":true}')"
check "생일 쿠폰은 발급형이 강제된다" \
  "$(psql_q "SELECT requires_issue || '|' || birthday_auto FROM shop_coupons WHERE code='BDAY2026'")" "true|true"

SWEEP1="$(curl -s -b "$CK" -X POST "$SHOP/admin/coupons/birthday-sweep")"
contains "오늘이 생일인 회원에게 지급" "$SWEEP1" '"issued":1'
contains "쿠폰함에 담겼다" "$(curl -s -b "$C2" "$SHOP/me/coupons")" "BDAY2026"
contains "다시 돌려도 두 장이 가지 않는다 (멱등)" \
  "$(curl -s -b "$CK" -X POST "$SHOP/admin/coupons/birthday-sweep")" '"issued":0'

# 생일이 다른 회원은 못 받는다 — c3 을 어제 생일로
printf '{"email":"c3@cp.test","password":"password123",%s"displayName":"손님3"}' "$CONSENT" > "$TMP/r3.json"
curl -s -X POST "$API/api/register" -H 'content-type: application/json' --data-binary "@$TMP/r3.json" >/dev/null
curl -s -c "$TMP/c3.txt" -X POST "$API/api/auth/login" -H 'content-type: application/json' \
  -d '{"email":"c3@cp.test","password":"password123"}' >/dev/null
YEST="$(psql_q "SELECT EXTRACT(MONTH FROM (now() AT TIME ZONE 'Asia/Seoul') - interval '1 day')::int || ',' || EXTRACT(DAY FROM (now() AT TIME ZONE 'Asia/Seoul') - interval '1 day')::int")"
curl -s -b "$TMP/c3.txt" -X PUT "$API/api/me" -H 'content-type: application/json' \
  -d "{\"birthMonth\":${YEST%,*},\"birthDay\":${YEST#*,}}" >/dev/null
contains "생일이 아닌 회원에게는 안 간다" \
  "$(curl -s -b "$CK" -X POST "$SHOP/admin/coupons/birthday-sweep")" '"issued":0'

echo "── 생일 삭제권과 탈퇴 파기"
contains "회원이 스스로 지운다" "$(curl -s -b "$C2" -X PUT "$API/api/me" -H 'content-type: application/json' \
  -d '{"birthMonth":null,"birthDay":null}')" '"ok":true'
check "지워졌다" "$(psql_q "SELECT birth_month IS NULL FROM users WHERE email='c2@cp.test'")" "true"
curl -s -b "$TMP/c3.txt" -X POST "$API/api/me/withdraw" -H 'content-type: application/json' \
  -d '{"password":"password123"}' >/dev/null
check "탈퇴하면 생일도 파기된다" \
  "$(psql_q "SELECT birth_month IS NULL AND birth_day IS NULL FROM users WHERE display_name='탈퇴한 회원' ORDER BY updated_at DESC LIMIT 1" | head -1)" "true"

echo
echo "── 쿠폰 목록 검색·쪽나눔"
#
# 전에는 LIMIT 100 에 total 로 그 개수를 돌려줬다 — 쿠폰이 백 개를 넘으면
# 101번째부터는 화면에서 닿을 수 없고, 화면은 "100건" 이라 적어 그 사실조차 숨겼다.
# 생일 쿠폰이 매일 자동 발급되는 사이트에서는 금방 넘는 숫자다.
urlenc() { /usr/bin/python3 -c "import sys,urllib.parse;print(urllib.parse.quote(sys.argv[1]))" "$1"; }
CLIST="$(curl -s -b "$CK" "$SHOP/admin/coupons")"
contains "총계를 따로 센다 (목록 길이가 아니라)" "$CLIST" '"pageSize":30'
check "총계는 실제 개수다" "$(echo "$CLIST" | jq_get "['total']")" "$(psql_q "SELECT count(*) FROM shop_coupons")"
contains "코드로 찾는다" "$(curl -s -b "$CK" "$SHOP/admin/coupons?q=WELCOME")" '"code":"WELCOME"'
contains "이름으로도 찾는다" "$(curl -s -b "$CK" "$SHOP/admin/coupons?q=$(urlenc '신규')")" '"code":"WELCOME"' 
check "없는 코드는 0건" "$(curl -s -b "$CK" "$SHOP/admin/coupons?q=$(urlenc 'zzz없는쿠폰')" | jq_get "['total']")" "0"
check "%% 는 와일드카드가 아니다" "$(curl -s -b "$CK" "$SHOP/admin/coupons?q=%25" | jq_get "['total']")" "0"


echo "── 쿠폰함의 한 장은 동시 주문에서도 한 번만 쓰인다"
# 두 탭에서 같은 쿠폰으로 동시에 주문하는 모습이다. 쿠폰함 소비 SQL 의 조건이 하위 쿼리
# 안에만 있어서, 그 단계 혼자로는 한 장이 두 번 쓰일 수 있었다(쿠폰 행 잠금을 빼고 재 보면
# 두 건이 할인됐다). 지금은 앞 단계의 잠금과 그 단계 자신의 조건이 둘 다 막는다 — 이 절은
# 결과만 본다: **둘 다** 빠지면 여기서 걸린다(하나만 빠지면 남은 쪽이 막아 통과한다).
RACE_C="$(curl -s -b "$CK" -X POST "$SHOP/admin/coupons" -H 'content-type: application/json' \
  -d '{"code":"RACEGIFT","name":"동시 사용 시험","discount_type":"fixed","discount_value":5000,"requires_issue":true}' | jq_get "['id']")"
contains "c2 에게 한 장 지급" "$(curl -s -b "$CK" -X POST "$SHOP/admin/coupons/$RACE_C/issue" \
  -H 'content-type: application/json' -d '{"emails":["c2@cp.test"]}')" '"issued":1'
# 주문마다 **다른 상품**을 산다. 같은 상품이면 재고 차감이 그 상품 행을 잠가 주문들을
# 한 줄로 세우므로, 쿠폰 쪽 보호가 없어도 통과해 버린다(처음에 그렇게 통과했다).
RACE_PIDS=()
for i in 1 2 3 4 5 6; do
  RP="$(curl -s -b "$CK" -X POST "$SHOP/admin/products" -H 'content-type: application/json' \
    -d "{\"slug\":\"race-coupon-$i\",\"name\":\"동시 쿠폰 상품 $i\",\"price\":20000,\"stock\":5,\"status\":\"selling\"}" | jq_get "['id']")"
  printf '{"items":[{"productId":"%s","quantity":1}],"couponCode":"RACEGIFT","orderer":{"ordererName":"손님","ordererPhone":"010-1111-2222","postcode":"06236","address1":"서울"}}' "$RP" > "$TMP/race-$i.json"
done
for i in 1 2 3 4 5 6; do
  curl -s -b "$C2" -X POST "$SHOP/orders" -H 'content-type: application/json' --data-binary "@$TMP/race-$i.json" > "$TMP/race-$i.out" &
  RACE_PIDS+=($!)
done
# 그 요청들만 기다린다 — 인자 없는 wait 는 수트가 띄운 API 서버까지 기다려 끝나지 않는다
wait "${RACE_PIDS[@]}"
check "쿠폰이 붙은 주문은 한 건뿐 (한 장으로 여러 번 할인받지 않는다)" \
  "$(psql_q "SELECT count(*) FROM shop_orders WHERE coupon_code = 'RACEGIFT'")" "1"
check "쿠폰 사용 수도 1" "$(psql_q "SELECT used_count FROM shop_coupons WHERE code = 'RACEGIFT'")" "1"
check "쿠폰함의 그 장은 그 한 건의 주문을 가리킨다" \
  "$(psql_q "SELECT uc.used_order_no = o.order_no FROM shop_user_coupons uc JOIN shop_coupons c ON c.id = uc.coupon_id
             JOIN shop_orders o ON o.coupon_code = 'RACEGIFT' WHERE c.code = 'RACEGIFT'")" "true"

echo "── 쿠폰존 (영카트 shop/couponzone.php — 회원이 스스로 받는다)"
TODAY="$(python3 -c "from datetime import datetime;from zoneinfo import ZoneInfo;print(datetime.now(ZoneInfo('Asia/Seoul')).strftime('%Y-%m-%d'))")"
YESTERDAY="$(python3 -c "from datetime import datetime,timedelta;from zoneinfo import ZoneInfo;print((datetime.now(ZoneInfo('Asia/Seoul'))-timedelta(days=1)).strftime('%Y-%m-%d'))")"
# c1 은 앞에서 탈퇴했다 — 이 구간은 새 회원(c4, 등급 없음)으로 받는다
printf '{"email":"c4@cp.test","password":"password123",%s"displayName":"손님4"}' "$CONSENT" > "$TMP/r4.json"
curl -s -X POST "$API/api/register" -H 'content-type: application/json' --data-binary "@$TMP/r4.json" >/dev/null
printf '{"email":"c4@cp.test","password":"password123"}' > "$TMP/l4.json"
curl -s -c "$TMP/c4.txt" -X POST "$API/api/auth/login" -H 'content-type: application/json' --data-binary "@$TMP/l4.json" >/dev/null
C1="$TMP/c4.txt"
zone_coupon() {  # zone_coupon <코드> <추가 JSON 조각> → id
  printf '{"code":"%s","name":"%s 쿠폰","discount_type":"fixed","discount_value":2000%s}' "$1" "$1" "$2" > "$TMP/zc.json"
  curl -s -b "$CK" -X POST "$SHOP/admin/coupons" -H 'content-type: application/json' --data-binary "@$TMP/zc.json" | jq_get "['id']"
}
ZF="$(zone_coupon ZONEFREE ',"zone_listed":true')"
[[ -n "$ZF" ]] && ok "쿠폰존 쿠폰 등록" || bad "쿠폰존 쿠폰 등록 실패"
check "쿠폰존에 걸면 발급형이 함께 켜진다 (코드를 아는 누구나 쓰면 받는 뜻이 없다)" "$(psql_q "SELECT requires_issue FROM shop_coupons WHERE id='$ZF'")" "true"
ZGUEST="$(curl -s "$SHOP/coupon-zone")"
contains "누구나 쿠폰존 목록을 본다" "$ZGUEST" "ZONEFREE 쿠폰"
absent "  코드는 내지 않는다 (받기 전에 코드가 새면 발급형이 무너진다)" "$ZGUEST" '"code"'
check "비회원은 받을 수 없다" "$(code -X POST "$SHOP/coupon-zone/$ZF/claim")" "401"
check "회원이 받는다" "$(code -b "$C1" -X POST "$SHOP/coupon-zone/$ZF/claim")" "200"
check "  두 번 받지 못한다" "$(code -b "$C1" -X POST "$SHOP/coupon-zone/$ZF/claim")" "409"
contains "  받은 쿠폰은 쿠폰함에 (주문서에서 고를 수 있다)" "$(curl -s -b "$C1" "$SHOP/me/coupons")" '"code":"ZONEFREE"'
# 단추 문구는 인라인 스크립트에도 있다 — 문구가 아니라 단추 마크업으로 본다
contains "  쿠폰존 화면은 받았다고 알린다" "$(curl -s -b "$C1" "$API/api/render/page?path=shop/coupon-zone&_=$RANDOM")" 'class=\"brick-zone-btn is-done\" href=\"/shop/coupons\"'
absent "  (비회원 화면에는 그 단추가 없다)" "$(curl -s "$API/api/render/page?path=shop/coupon-zone&_=$RANDOM")" 'brick-zone-btn is-done\"' 
contains "비회원의 쿠폰존 화면은 로그인으로 안내한다" "$(curl -s "$API/api/render/page?path=shop/coupon-zone&_=$RANDOM")" "로그인하고 받기"
ZN="$(zone_coupon ZONENOT ',"requires_issue":true')"
check "쿠폰존에 걸지 않은 발급형 쿠폰은 받을 수 없다" "$(code -b "$C1" -X POST "$SHOP/coupon-zone/$ZN/claim")" "404"
ZO="$(zone_coupon ZONEOLD ",\"zone_listed\":true,\"ends_at\":\"$YESTERDAY\"")"
absent "기간이 지난 쿠폰은 목록에 없다" "$(curl -s "$SHOP/coupon-zone")" "ZONEOLD 쿠폰"
check "  받을 수도 없다" "$(code -b "$C1" -X POST "$SHOP/coupon-zone/$ZO/claim")" "404"
ZT="$(zone_coupon ZONETODAY ",\"zone_listed\":true,\"ends_at\":\"$TODAY\"")"
contains "종료일이 오늘이면 오늘 끝까지 받는다" "$(curl -s "$SHOP/coupon-zone")" "ZONETODAY 쿠폰"
check "  종료 시각은 사이트 시간대의 그날 끝" "$(psql_q "SELECT to_char(ends_at AT TIME ZONE 'Asia/Seoul', 'YYYY-MM-DD HH24:MI:SS') AS x FROM shop_coupons WHERE id='$ZT'")" "$TODAY 23:59:59"
contains "  관리 폼에는 그 날짜 그대로" "$(curl -s -b "$CK" "$SHOP/admin/coupons?q=ZONETODAY")" "\"ends_at\":\"$TODAY\""
printf '{"code":"ZONEBAD","name":"x","discount_type":"fixed","discount_value":1000,"ends_at":"2026-02-31"}' > "$TMP/zbad.json"
check "없는 날짜(2월 31일)는 400 (DB 오류 500 이 아니라)" "$(code -b "$CK" -X POST "$SHOP/admin/coupons" -H 'content-type: application/json' --data-binary "@$TMP/zbad.json")" "400"
printf '{"code":"ZONEBAD","name":"x","discount_type":"fixed","discount_value":1000,"starts_at":"%s","ends_at":"%s"}' "$TODAY" "$YESTERDAY" > "$TMP/zbad.json"
check "종료일이 시작일보다 앞서면 400" "$(code -b "$CK" -X POST "$SHOP/admin/coupons" -H 'content-type: application/json' --data-binary "@$TMP/zbad.json")" "400"
ZG="$(zone_coupon ZONEGOLD ",\"zone_listed\":true,\"grade_id\":\"$GOLD\"")"
check "등급 전용 쿠폰은 그 등급이 아니면 못 받는다" "$(code -b "$C1" -X POST "$SHOP/coupon-zone/$ZG/claim")" "403"
check "  그 등급 회원은 받는다" "$(code -b "$C2" -X POST "$SHOP/coupon-zone/$ZG/claim")" "200"
ZL="$(zone_coupon ZONELAST ',"zone_listed":true,"zone_limit":1')"
# wait 에 pid 를 준다 — 그냥 wait 하면 이 스크립트가 띄운 API 서버까지 기다려 멈춘다
( code -b "$C1" -X POST "$SHOP/coupon-zone/$ZL/claim" > "$TMP/zl1.txt" ) & ZW1=$!
( code -b "$C2" -X POST "$SHOP/coupon-zone/$ZL/claim" > "$TMP/zl2.txt" ) & ZW2=$!
wait "$ZW1" "$ZW2"
check "남은 한 장을 둘이 동시에 받으면 한 사람만 (쿠폰 행을 잠근다)" "$(printf '%s\n%s\n' "$(cat "$TMP/zl1.txt")" "$(cat "$TMP/zl2.txt")" | sort | tr '\n' ' ')" "200 409 "
check "  나간 장수도 하나" "$(psql_q "SELECT count(*) AS n FROM shop_user_coupons WHERE coupon_id='$ZL'")" "1"
contains "  다 나가면 화면이 그렇다고 알린다" "$(curl -s -b "$C1" "$API/api/render/page?path=shop/coupon-zone&_=$RANDOM")$(curl -s -b "$C2" "$API/api/render/page?path=shop/coupon-zone&_=$RANDOM")" "모두 나감"
contains "포인트 플러그인 활성화" "$(curl -s -b "$CK" -X POST "$API/api/plugins/brick-point/activate")" '"ok":true'
ZP="$(zone_coupon ZONEPOINT ',"zone_listed":true,"zone_point":500')"
contains "포인트 교환 쿠폰은 값을 알린다" "$(curl -s "$SHOP/coupon-zone")" '"point":500'
check "포인트가 모자라면 못 받는다" "$(code -b "$C1" -X POST "$SHOP/coupon-zone/$ZP/claim")" "400"
check "  그리고 쿠폰도 들어가지 않는다" "$(psql_q "SELECT count(*) AS n FROM shop_user_coupons WHERE coupon_id='$ZP'")" "0"
C1_ID="$(psql_q "SELECT id FROM users WHERE email='c4@cp.test'")"
printf '{"adjust":800,"reason":"쿠폰존 시험"}' > "$TMP/zadj.json"
curl -s -b "$CK" -X PUT "$API/api/plugins/brick-point/admin/balances/$C1_ID" -H 'content-type: application/json' --data-binary "@$TMP/zadj.json" >/dev/null
check "포인트가 있으면 내고 받는다" "$(code -b "$C1" -X POST "$SHOP/coupon-zone/$ZP/claim")" "200"
check "  잔액이 그만큼 준다 (800 → 300)" "$(psql_q "SELECT sum(remaining) AS n FROM point_ledger WHERE user_id='$C1_ID'")" "300"
check "  포인트 내역에 쿠폰 교환으로 남는다" "$(psql_q "SELECT count(*) AS n FROM point_ledger WHERE user_id='$C1_ID' AND ref_type='shop.coupon_zone' AND ref_id='$ZP' AND amount = -500")" "1"
check "  다시 누르면 409 — 포인트는 두 번 빠지지 않는다" "$(code -b "$C1" -X POST "$SHOP/coupon-zone/$ZP/claim"; echo -n " "; psql_q "SELECT sum(remaining) AS n FROM point_ledger WHERE user_id='$C1_ID'")" "409 300"
printf '{"slug":"shop","title":"쇼핑몰","status":"published","blocks":[{"block":"brick-shop/storefront","props":{}}]}' > "$TMP/shoppage.json"
curl -s -b "$CK" -X POST "$API/api/pages" -H 'content-type: application/json' --data-binary "@$TMP/shoppage.json" >/dev/null
contains "shop 페이지가 있는 사이트에서도 /shop/coupon-zone 은 쿠폰존이다 (상품 slug 로 읽지 않는다)" "$(curl -s "$API/api/render/page?path=shop/coupon-zone&_=$RANDOM")" "ZONEFREE 쿠폰"

echo "══ 상품 · 분류 쿠폰 (영카트 상품쿠폰 · 분류쿠폰) ══"
# 주방 > 냄비 분류에 냄비(20,000), 분류 없는 컵(10,000)
TCAT="$(curl -s -b "$CK" -X POST "$SHOP/admin/categories" -H 'content-type: application/json' -d '{"slug":"tg-kitchen","name":"주방"}' | jq_get "['id']")"
printf '{"slug":"tg-pot-cat","name":"냄비류","parent_id":"%s"}' "$TCAT" > "$TMP/tgc2.json"
TSUB="$(curl -s -b "$CK" -X POST "$SHOP/admin/categories" -H 'content-type: application/json' --data-binary "@$TMP/tgc2.json" | jq_get "['id']")"
printf '{"slug":"tg-pot","name":"냄비","price":20000,"stock":99,"status":"selling","category_id":"%s"}' "$TSUB" > "$TMP/tgp.json"
PA="$(curl -s -b "$CK" -X POST "$SHOP/admin/products" -H 'content-type: application/json' --data-binary "@$TMP/tgp.json" | jq_get "['id']")"
PB="$(curl -s -b "$CK" -X POST "$SHOP/admin/products" -H 'content-type: application/json' -d '{"slug":"tg-cup","name":"컵","price":10000,"stock":99,"status":"selling"}' | jq_get "['id']")"
[[ -n "$PA" && -n "$PB" ]] && ok "대상 상품 준비" || bad "대상 상품 준비"
tcoupon() { # tcoupon <코드> <추가 JSON 조각> → HTTP 코드
  printf '{"code":"%s","name":"%s","discount_type":"fixed","discount_value":3000%s}' "$1" "$1" "$2" > "$TMP/tc-$1.json"
  code -b "$CK" -X POST "$SHOP/admin/coupons" -H 'content-type: application/json' --data-binary "@$TMP/tc-$1.json"
}
check "상품 쿠폰 저장" "$(tcoupon ITEM3000 ",\"target_type\":\"product\",\"target_product_id\":\"$PA\"")" "200"
check "  대상 상품을 고르지 않으면 400" "$(tcoupon ITEMNONE ',"target_type":"product"')" "400"
check "  고른 상품은 할인 대상을 바꿔도 남는다 (운영자가 고른 값을 버리지 않는다)" "$(tcoupon ORDERX ",\"target_type\":\"order\",\"target_product_id\":\"$PA\"" >/dev/null; psql_q "SELECT target_type || '|' || (target_product_id::text = '$PA') AS x FROM shop_coupons WHERE code = 'ORDERX'")" "order|true"
contains "  관리 화면에 대상 상품이 다시 보인다" "$(curl -s -b "$CK" "$SHOP/admin/coupons?q=ITEM3000")" "\"target_product_id\":\"$PA\""
tquote() { # tquote <냄비 수> <컵 수> <쿠폰>
  printf '{"items":[{"productId":"%s","quantity":%s},{"productId":"%s","quantity":%s}],"couponCode":"%s","postcode":"06236"}' "$PA" "$1" "$PB" "$2" "$3" > "$TMP/tq.json"
  curl -s -X POST "$SHOP/quote" -H 'content-type: application/json' --data-binary "@$TMP/tq.json"
}
TQ="$(tquote 1 1 ITEM3000)"
check "상품 쿠폰은 그 상품 금액에서 (3,000)" "$(echo "$TQ" | jq_get "['couponDiscount']")" "3000"
check "  할인은 그 항목에 적힌다 (냄비 3000 · 컵 0)" "$(python3 -c "import sys,json;print([str(l.get('couponDiscount', 0)) for l in json.loads(sys.argv[1])['lines']])" "$TQ")" "['3000', '0']"
printf '{"items":[{"productId":"%s","quantity":2}],"couponCode":"ITEM3000"}' "$PB" > "$TMP/tq0.json"
contains "대상 상품이 장바구니에 없으면 쓸 수 없다" "$(curl -s -X POST "$SHOP/quote" -H 'content-type: application/json' --data-binary "@$TMP/tq0.json")" "냄비 상품에만 쓸 수 있는 쿠폰"
check "정률 상품 쿠폰은 대상 금액의 %" "$(tcoupon ITEMPCT ",\"target_type\":\"product\",\"target_product_id\":\"$PA\"" >/dev/null; psql_q "UPDATE shop_coupons SET discount_type = 'percent', discount_value = 10 WHERE code = 'ITEMPCT'" >/dev/null; tquote 2 3 ITEMPCT | jq_get "['couponDiscount']")" "4000"
check "최소 주문금액은 대상 금액으로 본다 (냄비 20,000 < 30,000 — 주문은 70,000 이어도)" "$(tcoupon ITEMMIN ",\"target_type\":\"product\",\"target_product_id\":\"$PA\",\"min_amount\":30000" >/dev/null; printf '{"items":[{"productId":"%s","quantity":1},{"productId":"%s","quantity":5}],"couponCode":"ITEMMIN"}' "$PA" "$PB" > "$TMP/tqm.json"; code -X POST "$SHOP/quote" -H 'content-type: application/json' --data-binary "@$TMP/tqm.json")" "400"
check "분류 쿠폰은 아래 분류의 상품까지 (주방 > 냄비류 의 냄비)" "$(tcoupon CAT10 ",\"target_type\":\"category\",\"target_category_id\":\"$TCAT\"" >/dev/null; psql_q "UPDATE shop_coupons SET discount_type = 'percent', discount_value = 10 WHERE code = 'CAT10'" >/dev/null; tquote 1 1 CAT10 | jq_get "['couponDiscount']")" "2000"
printf '{"items":[{"productId":"%s","quantity":1}],"couponCode":"CAT10"}' "$PB" > "$TMP/tqc.json"
contains "  분류 밖 상품만 있으면 쓸 수 없다" "$(curl -s -X POST "$SHOP/quote" -H 'content-type: application/json' --data-binary "@$TMP/tqc.json")" "주방 분류 상품에만"
GONE="$(curl -s -b "$CK" -X POST "$SHOP/admin/products" -H 'content-type: application/json' -d '{"slug":"tg-gone","name":"사라질 상품","price":5000,"status":"selling"}' | jq_get "['id']")"
tcoupon ITEMGONE ",\"target_type\":\"product\",\"target_product_id\":\"$GONE\"" >/dev/null
curl -s -b "$CK" -X DELETE "$SHOP/admin/products/$GONE" -o /dev/null
contains "대상 상품이 지워지면 쓸 수 없다 (주문 전체로 넓어지지 않는다)" "$(tquote 1 1 ITEMGONE)" "대상 상품이나 분류가 없어져"
printf '{"items":[{"productId":"%s","quantity":1}],"couponCode":"ORDERX"}' "$PB" > "$TMP/tqx.json"
check "  할인 대상이 주문 전체면 남은 상품 칸은 보지 않는다 (냄비 없이 컵만 사도 3,000)" "$(curl -s -X POST "$SHOP/quote" -H 'content-type: application/json' --data-binary "@$TMP/tqx.json" | jq_get "['couponDiscount']")" "3000"
check "주문 전체 쿠폰은 예전처럼 (상품 합계에서, 항목에 적지 않는다)" "$(curl -s -b "$CK" -X POST "$SHOP/admin/coupons" -H 'content-type: application/json' -d '{"code":"ALL3000","name":"전체","discount_type":"fixed","discount_value":3000}' >/dev/null; python3 -c "import sys,json;d=json.load(sys.stdin);print([d['couponDiscount'], d['itemCouponDiscount']])" <<< "$(tquote 1 1 ALL3000)")" "[3000, 0]"

echo "── 부분 취소 · 매출: 상품 쿠폰 할인은 그 상품이 진다"
printf '{"items":[{"productId":"%s","quantity":1},{"productId":"%s","quantity":1}],"couponCode":"ITEM3000","orderer":{"ordererName":"손님","ordererPhone":"010-1111-2222","postcode":"06236","address1":"서울"}}' "$PA" "$PB" > "$TMP/to.json"
TNO="$(curl -s -b "$C1" -X POST "$SHOP/orders" -H 'content-type: application/json' --data-binary "@$TMP/to.json" | jq_get "['orderNo']")"
check "주문에 적힌다 — 항목(냄비 3000 · 컵 0) · 주문(합 3000)" "$(psql_q "SELECT string_agg(i.product_name || '=' || i.coupon_discount, ',' ORDER BY i.product_name) || '|' || max(o.item_coupon_discount) || '|' || max(o.discount) AS x FROM shop_order_items i JOIN shop_orders o ON o.id = i.order_id WHERE o.order_no = '$TNO'")" "냄비=3000,컵=0|3000|3000"
titem() { psql_q "SELECT i.id FROM shop_order_items i JOIN shop_orders o ON o.id = i.order_id WHERE o.order_no = '$TNO' AND i.product_name = '$1'"; }
printf '{"kind":"cancel","reasonCode":"change_of_mind","items":[{"orderItemId":"%s","quantity":1}]}' "$(titem 컵)" > "$TMP/tr1.json"
TR1="$(curl -s -b "$C1" -X POST "$SHOP/orders/$TNO/returns" -H 'content-type: application/json' --data-binary "@$TMP/tr1.json")"
# 예전 계산(할인을 금액 비율로): 10000 − 3000×10000/30000 = 9,000 — 냄비 쿠폰의 할인을 컵 손님이 졌다
contains "쿠폰과 상관없는 컵을 취소하면 10,000 전부 (9,000 이 아니다)" "$TR1" '"refundAmount":10000'
curl -s -b "$C1" -X POST "$SHOP/returns/$(psql_q "SELECT r.id FROM shop_returns r JOIN shop_orders o ON o.id = r.order_id WHERE o.order_no = '$TNO'")/cancel" -o /dev/null
printf '{"kind":"cancel","reasonCode":"change_of_mind","items":[{"orderItemId":"%s","quantity":1}]}' "$(titem 냄비)" > "$TMP/tr2.json"
contains "냄비를 취소하면 20,000 − 3,000 = 17,000" "$(curl -s -b "$C1" -X POST "$SHOP/orders/$TNO/returns" -H 'content-type: application/json' --data-binary "@$TMP/tr2.json")" '"refundAmount":17000'
psql_q "UPDATE shop_returns SET status = 'cancelled' WHERE order_id = (SELECT id FROM shop_orders WHERE order_no = '$TNO')" >/dev/null
psql_q "UPDATE shop_orders SET status = 'paid', payment_status = 'paid', paid_at = now() WHERE order_no = '$TNO'" >/dev/null
TTODAY="$(TZ=Asia/Seoul date +%F)"
TPR="$(curl -s -b "$CK" "$SHOP/admin/reports/products?from=$TTODAY&to=$TTODAY&limit=100")"
check "상품별 매출도 같은 정의 — 냄비 17,000 · 컵 10,000" "$(python3 -c "
import sys,json
p={x['productName']:x['net'] for x in json.loads(sys.argv[1])['products']}
print(p.get('냄비'), p.get('컵'))" "$TPR")" "17000 10000"
tcoupon ITEMISSUE ",\"target_type\":\"product\",\"target_product_id\":\"$PA\",\"requires_issue\":true,\"zone_listed\":true" >/dev/null
curl -s -b "$CK" -X POST "$SHOP/admin/coupons/$(psql_q "SELECT id FROM shop_coupons WHERE code = 'ITEMISSUE'")/issue" -H 'content-type: application/json' -d '{"emails":["c2@cp.test"]}' >/dev/null
contains "쿠폰함에 대상을 알린다" "$(curl -s -b "$C2" "$SHOP/me/coupons")" '"target":"냄비 상품에만"'
contains "쿠폰존에도" "$(curl -s "$SHOP/coupon-zone")" '"target":"냄비 상품에만"'

echo "══ 쿠폰 적용 제외 (영카트 it_nocoupon · ca_nocoupon) ══"
# 상품권 50,000(제외) · 상품권 분류(제외) > 모바일 상품권 분류 의 문화상품권 10,000 · 주방 > 냄비류 의 냄비 받침 30,000(제외)
printf '{"slug":"nc-gift","name":"상품권","price":50000,"stock":99,"status":"selling","no_coupon":true}' > "$TMP/nc1.json"
NCG="$(curl -s -b "$CK" -X POST "$SHOP/admin/products" -H 'content-type: application/json' --data-binary "@$TMP/nc1.json" | jq_get "['id']")"
check "상품에 쿠폰 적용 제외를 저장하고 관리 폼에 다시 보인다" "$(curl -s -b "$CK" "$SHOP/admin/products/$NCG" | jq_get "['no_coupon']")" "True"
NCCAT="$(curl -s -b "$CK" -X POST "$SHOP/admin/categories" -H 'content-type: application/json' -d '{"slug":"nc-cat","name":"상품권류","no_coupon":true}' | jq_get "['id']")"
check "  분류에도 — 목록이 수정 폼을 채우니 목록에 다시 보인다" "$(python3 -c "import sys,json;print([c.get('no_coupon') for c in json.loads(sys.argv[1])['items'] if c['slug']=='nc-cat'])" "$(curl -s -b "$CK" "$SHOP/admin/categories")")" "[True]"
printf '{"slug":"nc-sub","name":"모바일 상품권","parent_id":"%s"}' "$NCCAT" > "$TMP/nc2.json"
NCSUB="$(curl -s -b "$CK" -X POST "$SHOP/admin/categories" -H 'content-type: application/json' --data-binary "@$TMP/nc2.json" | jq_get "['id']")"
printf '{"slug":"nc-culture","name":"문화상품권","price":10000,"stock":99,"status":"selling","category_id":"%s"}' "$NCSUB" > "$TMP/nc3.json"
NCS="$(curl -s -b "$CK" -X POST "$SHOP/admin/products" -H 'content-type: application/json' --data-binary "@$TMP/nc3.json" | jq_get "['id']")"
printf '{"slug":"nc-trivet","name":"냄비 받침","price":30000,"stock":99,"status":"selling","category_id":"%s","no_coupon":true}' "$TSUB" > "$TMP/nc4.json"
NCK="$(curl -s -b "$CK" -X POST "$SHOP/admin/products" -H 'content-type: application/json' --data-binary "@$TMP/nc4.json" | jq_get "['id']")"
[[ -n "$NCG" && -n "$NCS" && -n "$NCK" ]] && ok "제외 상품 준비" || bad "제외 상품 준비"
curl -s -b "$CK" -X POST "$SHOP/admin/coupons" -H 'content-type: application/json' -d '{"code":"NC10","name":"전체 10%","discount_type":"percent","discount_value":10}' >/dev/null
curl -s -b "$CK" -X POST "$SHOP/admin/coupons" -H 'content-type: application/json' -d '{"code":"NCMIN","name":"3만 원 이상","discount_type":"fixed","discount_value":2000,"min_amount":30000}' >/dev/null
ncquote() { # ncquote <쿠폰> <상품id:수량>... → 견적 JSON
  local code="$1"; shift
  python3 -c "import sys,json;print(json.dumps({'items':[{'productId':a.split(':')[0],'quantity':int(a.split(':')[1])} for a in sys.argv[2:]],'couponCode':sys.argv[1],'postcode':'06236'}))" "$code" "$@" > "$TMP/ncq.json"
  curl -s -X POST "$SHOP/quote" -H 'content-type: application/json' --data-binary "@$TMP/ncq.json"
}
NQ="$(ncquote NC10 "$NCG:1" "$PB:1")"
# 예전: (50,000 + 10,000) × 10% = 6,000 — 상품권까지 깎았다
check "주문 전체 쿠폰도 제외 상품은 깎지 않는다 (컵 10,000 의 10% = 1,000)" "$(echo "$NQ" | jq_get "['couponDiscount']")" "1000"
check "  할인은 남은 항목에 적힌다 (상품권 0 · 컵 1000 · 합 1000)" "$(python3 -c "import sys,json;d=json.loads(sys.argv[1]);print([l.get('couponDiscount',0) for l in d['lines']], d['itemCouponDiscount'])" "$NQ")" "[0, 1000] 1000"
check "  견적이 어느 항목이 제외인지 알린다 (장바구니가 표시한다)" "$(python3 -c "import sys,json;print([l['couponExcluded'] for l in json.loads(sys.argv[1])['lines']])" "$NQ")" "[True, False]"
contains "최소 주문 금액도 남은 금액으로 본다 (컵 10,000 < 30,000 — 주문은 60,000 이어도)" "$(ncquote NCMIN "$NCG:1" "$PB:1")" "30,000"
check "  남은 금액이 넘으면 쓴다 (컵 3개 30,000)" "$(ncquote NCMIN "$NCG:1" "$PB:3" | jq_get "['couponDiscount']")" "2000"
check "위 분류에 표시하면 아래 분류의 상품도 빠진다 (문화상품권 · 컵 → 1,000)" "$(ncquote NC10 "$NCS:1" "$PB:1" | jq_get "['couponDiscount']")" "1000"
contains "제외 상품만 담으면 쓸 수 없다" "$(ncquote NC10 "$NCG:1" "$NCS:2")" "쿠폰 적용 제외 상품에는 쓸 수 없는 쿠폰"
check "분류 쿠폰도 그 분류의 제외 상품은 깎지 않는다 (주방 10% — 냄비 20,000 만 → 2,000)" "$(ncquote CAT10 "$PA:1" "$NCK:1" | jq_get "['couponDiscount']")" "2000"
check "제외 상품을 상품 쿠폰 대상으로 고르면 400" "$(tcoupon NCITEM ",\"target_type\":\"product\",\"target_product_id\":\"$NCG\"")" "400"
check "  제외 분류의 아래 분류를 분류 쿠폰 대상으로 골라도 400" "$(tcoupon NCCATC ",\"target_type\":\"category\",\"target_category_id\":\"$NCSUB\"")" "400"
check "  할인 대상이 주문 전체면 남은 상품 칸은 보지 않는다 (저장된다)" "$(tcoupon NCORDER ",\"target_type\":\"order\",\"target_product_id\":\"$NCG\"")" "200"
NCLATE="$(curl -s -b "$CK" -X POST "$SHOP/admin/products" -H 'content-type: application/json' -d '{"slug":"nc-late","name":"나중에 뺄 상품","price":8000,"stock":99,"status":"selling"}' | jq_get "['id']")"
tcoupon NCLATE3000 ",\"target_type\":\"product\",\"target_product_id\":\"$NCLATE\"" >/dev/null
psql_q "UPDATE shop_products SET no_coupon = true WHERE id = '$NCLATE'" >/dev/null
contains "상품 쿠폰을 만든 뒤 그 상품을 빼면 쓸 수 없다" "$(ncquote NCLATE3000 "$NCLATE:1")" "쿠폰 적용 제외 상품에는 쓸 수 없는 쿠폰"
echo "── 부분 취소: 제외 상품은 쿠폰 할인을 지지 않는다"
printf '{"items":[{"productId":"%s","quantity":1},{"productId":"%s","quantity":1}],"couponCode":"NC10","orderer":{"ordererName":"손님","ordererPhone":"010-1111-2222","postcode":"06236","address1":"서울"}}' "$NCG" "$PB" > "$TMP/nco.json"
NCNO="$(curl -s -b "$C1" -X POST "$SHOP/orders" -H 'content-type: application/json' --data-binary "@$TMP/nco.json" | jq_get "['orderNo']")"
check "주문에 적힌다 — 상품권 0 · 컵 1000 · 주문 1000" "$(psql_q "SELECT string_agg(i.product_name || '=' || i.coupon_discount, ',' ORDER BY i.product_name) || '|' || max(o.item_coupon_discount) || '|' || max(o.discount) AS x FROM shop_order_items i JOIN shop_orders o ON o.id = i.order_id WHERE o.order_no = '$NCNO'")" "상품권=0,컵=1000|1000|1000"
printf '{"kind":"cancel","reasonCode":"change_of_mind","items":[{"orderItemId":"%s","quantity":1}]}' "$(psql_q "SELECT i.id FROM shop_order_items i JOIN shop_orders o ON o.id = i.order_id WHERE o.order_no = '$NCNO' AND i.product_name = '상품권'")" > "$TMP/ncr.json"
# 할인을 금액 비율로 나누면 50,000 − 1,000 × 50,000/60,000 = 49,167 — 깎이지 않은 상품권이 할인을 졌다
contains "상품권을 취소하면 50,000 전부" "$(curl -s -b "$C1" -X POST "$SHOP/orders/$NCNO/returns" -H 'content-type: application/json' --data-binary "@$TMP/ncr.json")" '"refundAmount":50000'
contains "상품 화면이 쿠폰 적용 제외를 알린다" "$(curl -s "$API/api/render/page?path=shop/nc-gift&_=$RANDOM")" "쿠폰 적용 제외 상품"
absent "  제외가 아닌 상품에는 없다" "$(curl -s "$API/api/render/page?path=shop/tg-cup&_=$RANDOM")" "brick-detail-nocoupon"
contains "  위 분류에서 빠진 상품에도" "$(curl -s "$API/api/render/page?path=shop/nc-culture&_=$RANDOM")" "brick-detail-nocoupon"

echo "결과: ${PASS}개 통과, ${FAIL}개 실패"
# 실측을 남긴다(설정됐을 때만) — README 의 표가 실제와 같은지 CI 가 대조한다.
# 표의 숫자는 조용히 썩는다: 단언을 더해도 아무도 그 줄을 고치지 않는다.
[[ -n "${BRICK_SMOKE_LOG:-}" ]] && echo "$(basename "${BASH_SOURCE[0]}") ${PASS} ${FAIL}" >> "$BRICK_SMOKE_LOG"
[[ $FAIL -eq 0 ]] || { echo; echo "── 서버 로그 ──"; tail -40 "$TMP/api.log"; exit 1; }
