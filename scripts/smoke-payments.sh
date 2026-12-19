#!/usr/bin/env bash
#
# 결제 게이트웨이 E2E 스모크 — 스텁 PG 로 **실제로 무엇이 나가는지** 본다.
#
# 왜 이 수트가 필요한가: 부분 환불 금액이 PG 에 전달되는 경로는 있었지만
# **검증이 없었다.** 무통장 게이트웨이의 cancel() 은 인자를 무시하고 성공을
# 반환하고, 모든 수트가 무통장만 썼다. 그래서 "10,000원 반품에 22,000원을
# 환불 요청" 같은 버그가 있어도 전부 통과했을 것이다.
#
# 못박는 것:
#   - 부분 환불에 **정확한 금액**이 PG 로 가는가
#   - 전액 환불에는 금액을 **보내지 않는가** (토스 규약: 없으면 전액)
#   - 누적 환불이 승인 금액을 넘지 않는가 (PG 가 거절하기 전에 우리가 막는가)
#   - PG 가 다른 금액을 승인하면 결제를 거부하는가 (금액 위조 방어)
#   - 멱등키를 보내는가 (재시도로 이중 승인/이중 취소되지 않게)
#   - 시크릿 키가 응답이나 로그로 새지 않는가
#   - https 아닌 PG 주소를 운영에서 거부하는가
#
# 개인결제(주문서 없는 청구)도 여기서 본다:
#   - 결제하면 **주문이 만들어지는가** (안 만들면 매출·세금 자료에서 빠진다)
#   - 링크 토큰이 추측 불가능한가 (청구번호로는 남의 청구서를 열 수 있다)
#   - 만료·취소된 청구서로 결제할 수 없는가
#   - 새로고침으로 주문이 여러 개 생기지 않는가
#   - 재고를 건드리지 않는가 (상품이 없는 주문이다)
#
# 사용법: DATABASE_URL=postgresql://... bash scripts/smoke-payments.sh
set -euo pipefail

ROOT="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
# shellcheck source=scripts/lib-smoke.sh
source "$ROOT/scripts/lib-smoke.sh"
API_PORT="${BRICK_API_PORT:-3001}"
API="http://127.0.0.1:${API_PORT}"
SHOP="$API/api/plugins/brick-shop"
TOSS="$API/api/plugins/brick-pay-toss"
PG_PORT=42625
TMP="$(mktemp -d)"
CK="$TMP/admin.txt"
PGLOG="$TMP/pg.jsonl"
PASS=0; FAIL=0

cleanup() {
  # 진입 시점의 종료 코드를 보존한다.
  #
  # kill 한 백그라운드 프로세스를 `wait` 하면 그 종료 코드(143 = SIGTERM)가
  # 스크립트의 종료 코드가 되고, 뒤에서 `exit 0` 을 해도 덮이지 않는다.
  local rc=$?
  if [[ -n "${API_PID:-}" ]]; then kill "$API_PID" 2>/dev/null || true; wait "$API_PID" 2>/dev/null || true; fi
  if [[ -n "${PG_PID:-}" ]]; then kill "$PG_PID" 2>/dev/null || true; wait "$PG_PID" 2>/dev/null || true; fi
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

# PG 로 나간 요청을 읽는다
pg_calls() { python3 -c "
import json, sys
for line in open('$PGLOG', encoding='utf-8'):
    m = json.loads(line)
    if m.get('kind') in ('confirm', 'cancel'):
        print(json.dumps(m, ensure_ascii=False))
"; }
pg_last() {  # pg_last <kind> <필드>
  python3 -c "
import json, sys
found = None
for line in open('$PGLOG', encoding='utf-8'):
    m = json.loads(line)
    if m.get('kind') == sys.argv[1]:
        found = m
print('' if found is None else found.get(sys.argv[2], ''))
" "$1" "$2"
}
pg_count() { python3 -c "
import json
n = 0
for line in open('$PGLOG', encoding='utf-8'):
    if json.loads(line).get('kind') == '$1': n += 1
print(n)
"; }

echo "▶ 결제 게이트웨이 스모크 테스트"

if [[ "${BRICK_SMOKE_KEEP_DB:-}" != "1" ]]; then
  node "$ROOT/scripts/reset-test-db.mjs" || exit 1
fi

# ════════════════════════════════════════════════════
#
# 스텁을 띄우는 일 자체를 먼저 못박는다 (scripts/lib-smoke.sh).
#
# 고정 포트 하나만 시도하던 시절, 그 포트가 막힌 날 스텁은 뜨지 못했는데 수트는
# 계속 달려 **59개가 무의미하게 실패**했다. 진짜 원인 한 줄은 그 목록 맨 위에
# 묻혔다. 지금은 옆 포트로 비키고, 비킬 수 없는 자리(API 가 주소를 이미 고정한
# 뒤)에서는 그 자리에서 멈춘다.
echo "── 스텁 포트를 남이 쥐고 있을 때"
BUSY_PORT=$((PG_PORT + 20))
# 이 번호대(42xxx)는 리눅스의 임시 포트 범위(32768~60999)다 — CI 러너의 연결이 우연히 그 포트를 쥐고 있으면 "남이 쥔
# 포트" 를 만들지 못해 이 시험이 깨진다(맥은 49152 부터라 로컬에서는 절대 겪지 않는다). 뜨지 못하면 다른 포트로 다시 시도한다
BUSY_PID=""
for attempt in 1 2 3 4 5 6; do
  node -e 'require("net").createServer().listen(Number(process.argv[1]), "127.0.0.1", () => setInterval(() => {}, 1e9))' \
    "$BUSY_PORT" > "$TMP/busy.log" 2>&1 &
  BUSY_PID=$!
  for i in $(seq 1 20); do [[ -n "$(pids_on_port "$BUSY_PORT")" ]] && break; sleep 0.3; done
  kill -0 "$BUSY_PID" 2>/dev/null && [[ -n "$(pids_on_port "$BUSY_PORT")" ]] && break
  kill "$BUSY_PID" 2>/dev/null || true
  BUSY_PORT=$((BUSY_PORT + 10))
done
SHIFT_INFO="$(start_stub scripts/pg-stub.mjs "$BUSY_PORT" "$TMP/shift.log" --out "$TMP/shift.jsonl")" \
  || SHIFT_INFO="실패"
# 옆 포트도 우연히 쥐어져 있을 수 있다 — start_stub 은 다섯 칸까지 비키므로, 막힌 포트에는 붙지 않고 가까운 옆에 붙으면 된다
SHIFTED="${SHIFT_INFO%% *}"
check "막힌 포트를 만나면 옆으로 비킨다 (:$BUSY_PORT 이 아니라 그 옆 다섯 칸 안)" \
  "$([[ "$SHIFTED" =~ ^[0-9]+$ ]] && (( SHIFTED > BUSY_PORT && SHIFTED <= BUSY_PORT + 4 )) && echo yes || echo "$SHIFT_INFO")" "yes"
kill -0 "$BUSY_PID" 2>/dev/null && ok "남의 프로세스를 죽이지 않는다" \
  || bad "남의 프로세스를 죽였다 (포트를 쥐었다는 이유로 kill 하면 안 된다)"
kill "${SHIFT_INFO#* }" 2>/dev/null || true

# 되살리기는 비킬 수 없다 — API 는 스텁 주소를 프로세스 시작 때 고정하므로,
# 다른 포트에 되살리면 API 는 계속 빈 포트를 두드린다. 예전에는 되살릴 때도
# 비키는 쪽을 썼고, "같은 포트로 되살린다"고 적힌 주석과 다른 일을 할 수 있었다.
restart_stub scripts/pg-stub.mjs "$BUSY_PORT" "$TMP/pin.log" --out "$TMP/pin.jsonl" >/dev/null 2>&1 \
  && bad "고정 포트에 못 붙었는데 성공했다고 한다" \
  || ok "고정 포트를 못 되찾으면 멈춘다"
check "옆 포트에 몰래 되살아나지 않는다" "$({ for k in 1 2 3 4; do pids_on_port "$((BUSY_PORT + k))"; done; } | grep -c . || true)" "0"
kill "$BUSY_PID" 2>/dev/null || true
wait "$BUSY_PID" 2>/dev/null || true

echo "── 스텁 PG 시작"
# 포트를 남이 쥐고 있으면 옆으로 비킨다 — start_stub 은 scripts/lib-smoke.sh 에 있다
PG_INFO="$(start_stub scripts/pg-stub.mjs "$PG_PORT" "$TMP/pg.log" --out "$PGLOG")" \
  || { bad "PG 스텁 시작 실패: $(tail -5 "$TMP/pg.log" 2>/dev/null)"; exit 1; }
PG_PORT="${PG_INFO% *}"; PG_PID="${PG_INFO#* }"
ok "스텁 PG 시작 (:$PG_PORT — 우리 프로세스가 듣고 있다)"

export BRICK_PLUGINS_DIR="$ROOT/plugins"
export BRICK_THEMES_DIR="$ROOT/themes"
export BRICK_UPLOADS_DIR="$TMP/uploads"
export BRICK_MIGRATIONS_DIR="$ROOT/packages/database/migrations"
export BRICK_SECRET="${BRICK_SECRET:-smoke-pay-secret-value}"
export BRICK_CAPTCHA=off
export BRICK_TIMEZONE="Asia/Seoul"
# 테스트 전용 — 스텁 PG 로 돌린다
export BRICK_TOSS_API_BASE="http://127.0.0.1:${PG_PORT}/v1"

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
    -d '{"siteName":"결제","adminEmail":"admin@pay.test","adminPassword":"adminpass123"}' >/dev/null
fi
curl -s -c "$CK" -X POST "$API/api/auth/login" -H 'content-type: application/json' \
  -d '{"email":"admin@pay.test","password":"adminpass123"}' >/dev/null
for pl in brick-shop brick-pay-toss; do
  contains "$pl 활성화" "$(curl -s -b "$CK" -X POST "$API/api/plugins/$pl/activate")" '"ok":true'
done

printf '{"email":"b@pay.test","password":"password123",%s"displayName":"구매자"}' "$CONSENT" > "$TMP/reg.json"
curl -s -X POST "$API/api/register" -H 'content-type: application/json' --data-binary "@$TMP/reg.json" >/dev/null
curl -s -c "$TMP/b.txt" -X POST "$API/api/auth/login" -H 'content-type: application/json' \
  -d '{"email":"b@pay.test","password":"password123"}' >/dev/null
B="$TMP/b.txt"

echo "── 토스 설정 (키를 넣기 전에는 결제수단으로 뜨지 않는다)"
METHODS="$(curl -s "$SHOP/payment-methods")"
absent "설정 전에는 목록에 없다" "$METHODS" '"toss"'
# 설정 화면(kind: "settings")은 저장 결과를 그대로 폼에 다시 채우므로
# PUT 은 GET 과 같은 모양을 돌려준다 — 시크릿 키는 양쪽 모두 빈 값이다.
TOSS_PUT="$(curl -s -b "$CK" -X PUT "$TOSS/admin/config" -H 'content-type: application/json' \
  -d '{"secretKey":"test_sk_SECRET_VALUE_DO_NOT_LEAK","clientKey":"test_ck_public","enabled":true}')"
contains "설정" "$TOSS_PUT" '"secretKeyConfigured":true'
absent   "저장 응답에도 시크릿 키가 없다" "$TOSS_PUT" "SECRET_VALUE_DO_NOT_LEAK"
contains "GET 과 같은 모양" "$TOSS_PUT" '"clientKey":"test_ck_public"'
METHODS="$(curl -s "$SHOP/payment-methods")"
contains "설정 후 목록에 뜬다" "$METHODS" '"toss"'
# 주문서는 이 값으로 "주문 뒤 결제창으로 넘겨야 하는 수단" 을 가른다.
# 무통장입금은 나중에 입금하므로 false, 카드는 그 자리에서 승인이 나야 하므로 true.
contains "카드는 그 자리에서 승인이 필요하다고 알린다" "$METHODS" '"online":true'
contains "무통장입금은 아니다" "$METHODS" '"online":false'

echo "── 시크릿 키가 새지 않는다"
PUB="$(curl -s "$TOSS/config")"
contains "공개 설정에 클라이언트 키는 있다" "$PUB" "test_ck_public"
absent "시크릿 키는 없다" "$PUB" "SECRET_VALUE_DO_NOT_LEAK"
ADMIN_CFG="$(curl -s -b "$CK" "$TOSS/admin/config")"
absent "관리 조회에도 시크릿 원문이 없다" "$ADMIN_CFG" "SECRET_VALUE_DO_NOT_LEAK"
absent "서버 로그에도 없다" "$(cat "$TMP/api.log")" "SECRET_VALUE_DO_NOT_LEAK"
absent "PG 기록에도 키 값이 없다" "$(cat "$PGLOG")" "SECRET_VALUE_DO_NOT_LEAK"

echo "── 준비: 상품과 주문"
P="$(curl -s -b "$CK" -X POST "$SHOP/admin/products" -H 'content-type: application/json' \
  -d '{"slug":"pay-item","name":"결제테스트 상품","price":11000,"stock":100,"status":"selling"}' | jq_get "['id']")"
[[ -n "$P" ]] && ok "상품 등록" || bad "상품 등록"

mkorder() {  # mkorder <수량> → orderNo
  printf '{"items":[{"productId":"%s","quantity":%s}],"orderer":{"ordererName":"구매자","ordererPhone":"010-1111-2222","postcode":"06236","address1":"서울"}}' "$P" "$1" > "$TMP/mk.json"
  curl -s -b "$B" -X POST "$SHOP/orders" -H 'content-type: application/json' --data-binary "@$TMP/mk.json" | jq_get "['orderNo']"
}

echo "── 등록된 결제수단은 주문에 실을 수 있다"
# 예전에는 orders.ts 가 ["bank_transfer"] 배열로 검사해서, PG 를 깔고 키를 넣어도
# 카드로 주문하면 "지원하지 않는 결제수단입니다: toss" 로 거절됐다 —
# 주문서에 결제수단 선택이 아예 없어서 아무도 밟지 않던 길이다.
#
# 상품을 따로 쓴다: 아래 승인·환불 절들이 $P 의 재고 숫자를 못박아 검사하므로,
# 여기서 한 개를 팔면 그쪽이 1씩 어긋난다(실제로 어긋나서 알았다).
PM="$(curl -s -b "$CK" -X POST "$SHOP/admin/products" -H 'content-type: application/json' \
  -d '{"slug":"pay-method-item","name":"결제수단 시험 상품","price":9000,"stock":50,"status":"selling"}' | jq_get "['id']")"
printf '{"items":[{"productId":"%s","quantity":1}],"orderer":{"ordererName":"구매자","ordererPhone":"010-1111-2222","postcode":"06236","address1":"서울","paymentMethod":"toss"}}' "$PM" > "$TMP/mkcard.json"
CARD_ORDER="$(curl -s -b "$B" -X POST "$SHOP/orders" -H 'content-type: application/json' --data-binary "@$TMP/mkcard.json")"
contains "카드로 주문할 수 있다" "$CARD_ORDER" '"orderNo"'
absent   "거절되지 않는다" "$CARD_ORDER" "지원하지 않는 결제수단"
# 결제창에 뜨는 이름 — 주문번호만 보내면 손님은 무엇을 사는지 알 수 없다
contains "결제창에 쓸 주문명을 준다" "$CARD_ORDER" '"orderName":"결제수단 시험 상품"'
# 입금 계좌는 무통장입금일 때만 — 카드 손님이 계좌를 보면 한 번 더 보낸다
absent "카드 주문에는 입금 계좌를 주지 않는다" "$CARD_ORDER" '"bankAccount"'
CARD_NO="$(printf '%s' "$CARD_ORDER" | jq_get "['orderNo']")"
check "주문에 결제수단이 남는다" "$(psql_q "SELECT payment_method FROM shop_orders WHERE order_no='$CARD_NO'")" "toss"

echo "── 등록되지 않은 결제수단은 거절한다"
printf '{"items":[{"productId":"%s","quantity":1}],"orderer":{"ordererName":"구매자","ordererPhone":"010-1111-2222","postcode":"06236","address1":"서울","paymentMethod":"nosuchpg"}}' "$PM" > "$TMP/mkbad.json"
contains "모르는 결제수단은 400" "$(curl -s -b "$B" -X POST "$SHOP/orders" -H 'content-type: application/json' --data-binary "@$TMP/mkbad.json")" "지원하지 않는 결제수단"

echo "══ 승인: PG 응답 금액을 신뢰하지 않는다 ══"
# 11,000 × 2 = 22,000 + 배송비 3,000 = 25,000
O1="$(mkorder 2)"
check "주문 금액 25000" "$(psql_q "SELECT total FROM shop_orders WHERE order_no='$O1'")" "25000"

echo "── PG 가 승인한 금액이 주문 금액과 다르면 결제를 취소한다 (금액 위조 방어)"
# 클라이언트가 낮은 금액을 주장하면 PG 는 그 금액으로 승인한다.
# 그것을 그대로 받으면 25,000원짜리를 1,000원에 팔게 된다.
# brick-shop 은 PG 응답 금액을 **DB 의 주문 금액과 대조**하고, 다르면
# 승인된 결제를 즉시 취소해야 한다 — 돈만 받고 주문은 미결제로 남으면 안 된다.
CONF_LOW="$(curl -s -b "$B" -X POST "$SHOP/payments/confirm" -H 'content-type: application/json' \
  -d "{\"orderNo\":\"$O1\",\"provider\":\"toss\",\"providerTid\":\"pk_low\",\"amount\":1000}")"
contains "금액 불일치를 거부한다" "$CONF_LOW" "일치하지 않습니다"
contains "승인된 결제를 취소했다고 알린다" "$CONF_LOW" "결제를 취소했습니다"
check "PG 로 1000 이 갔다 (클라이언트가 주장한 금액)" "$(pg_last confirm requestedAmount)" "1000"
# 그리고 즉시 취소되었어야 한다 — 안 하면 손님 돈 1,000원이 사업자에게 남는다
check "잘못 승인된 결제를 취소했다" "$(pg_last cancel paymentKey)" "pk_low"
check "주문은 미결제 그대로" "$(psql_q "SELECT payment_status FROM shop_orders WHERE order_no='$O1'")" "unpaid"

echo "── 정상 승인"
BEFORE_CONFIRMS="$(pg_count confirm)"
CONF="$(curl -s -b "$B" -X POST "$SHOP/payments/confirm" -H 'content-type: application/json' \
  -d "{\"orderNo\":\"$O1\",\"provider\":\"toss\",\"providerTid\":\"pk_o1\",\"amount\":25000}")"
contains "승인됨" "$CONF" '"ok":true'
contains "금액을 돌려준다" "$CONF" '"amount":25000'
check "PG 에 승인 요청이 갔다" "$(pg_count confirm)" "$((BEFORE_CONFIRMS + 1))"
check "PG 로 보낸 금액이 주문 금액과 같다" "$(pg_last confirm requestedAmount)" "25000"
check "인증 헤더를 보냈다" "$(pg_last confirm hasAuth)" "True"
IDEM="$(pg_last confirm idemKey)"
[[ -n "$IDEM" && "$IDEM" != "None" ]] && ok "멱등키를 보냈다 ($IDEM)" || bad "멱등키를 보냈다"
PAID="$(psql_q "SELECT payment_status, paid_at IS NOT NULL, status FROM shop_orders WHERE order_no='$O1'")"
check "주문이 결제완료로 전이" "$PAID" "paid|true|paid"
check "결제 기록 저장" "$(psql_q "SELECT provider, amount, refunded_amount, status FROM shop_payments WHERE provider_tid='pk_o1'")" "toss|25000|0|paid"

echo "── 같은 주문을 두 번 승인할 수 없다 (이중 승인)"
DUP="$(curl -s -b "$B" -X POST "$SHOP/payments/confirm" -H 'content-type: application/json' \
  -d "{\"orderNo\":\"$O1\",\"provider\":\"toss\",\"providerTid\":\"pk_o1_again\",\"amount\":25000}")"
contains "거부한다" "$DUP" "이미"
check "PG 를 다시 부르지 않았다" "$(pg_count confirm)" "$((BEFORE_CONFIRMS + 1))"

echo "── 결제창에 있는 사이 주문이 취소되면 승인된 돈을 돌려준다"
# 손님이 결제창에 머무는 동안 운영자가 그 주문을 취소할 수 있다. 그러면 PG 는 승인했는데
# 주문은 결제 상태가 될 수 없다. 전에는 결제 기록만 '승인' 으로 남고 주문은 취소 그대로,
# 환불은 없었다 — 손님은 결제되고 받을 것이 없으며 어느 화면도 "결제됨" 이라고 말하지
# 않는다. 정기결제가 이 모양으로 사고를 냈다. PG 응답을 늦춰 그 틈을 만든다.
O_RACE="$(mkorder 1)"
O_RACE_ID="$(psql_q "SELECT id FROM shop_orders WHERE order_no='$O_RACE'")"
curl -s -X POST "http://127.0.0.1:$PG_PORT/__control" -H 'content-type: application/json' -d '{"confirmDelayMs":1500}' >/dev/null
curl -s -b "$B" -X POST "$SHOP/payments/confirm" -H 'content-type: application/json' \
  -d "{\"orderNo\":\"$O_RACE\",\"provider\":\"toss\",\"providerTid\":\"pk_race\",\"amount\":14000}" > "$TMP/race.json" &
RACE_PID=$!
sleep 0.4
contains "그 사이 운영자가 주문을 취소한다" "$(curl -s -b "$CK" -X PUT "$SHOP/admin/orders/$O_RACE_ID" \
  -H 'content-type: application/json' -d '{"status":"cancelled","note":"재고 문제로 취소"}')" '"ok":true'
wait "$RACE_PID"
curl -s -X POST "http://127.0.0.1:$PG_PORT/__control" -H 'content-type: application/json' -d '{"confirmDelayMs":0}' >/dev/null
contains "손님에게 결제를 취소했다고 말한다" "$(cat "$TMP/race.json")" "결제를 취소했습니다"
check "승인된 결제를 PG 에서 취소했다" "$(pg_last cancel paymentKey)" "pk_race"
check "결제 기록은 전액 환불로 남는다" \
  "$(psql_q "SELECT status, refunded_amount = amount FROM shop_payments WHERE provider_tid='pk_race'")" "refunded|true"
check "주문은 취소 그대로" "$(psql_q "SELECT status FROM shop_orders WHERE order_no='$O_RACE'")" "cancelled"
check "승인된 결제인데 주문이 결제되지 않은 기록이 없다 (긁혔는데 받을 것이 없는 손님)" \
  "$(psql_q "SELECT count(*) FROM shop_payments p JOIN shop_orders o ON o.id = p.order_id
             WHERE p.status = 'paid' AND o.payment_status <> 'paid'")" "0"

echo "══ 부분 환불: 정확한 금액이 PG 로 가는가 ══"
# 이것이 이 수트의 존재 이유다. 지금까지 아무도 확인하지 않았다.
RES="$(curl -s -b "$CK" -X POST "$SHOP/admin/payments/refund" -H 'content-type: application/json' \
  -d "{\"orderNo\":\"$O1\",\"amount\":11000,\"reason\":\"부분 환불 검증\"}")"
contains "부분 환불 성공" "$RES" '"refundedNow":11000'
contains "누적도 11000" "$RES" '"refunded":11000'
contains "남은 금액을 알려준다" "$RES" '"remaining":14000'
PART_CANCELS="$(pg_count cancel)"
[[ "$PART_CANCELS" -ge 2 ]] && ok "PG 에 취소 요청이 갔다" || bad "PG 에 취소 요청이 갔다 ($PART_CANCELS)"
check "PG 로 보낸 취소 금액이 정확히 11000" "$(pg_last cancel cancelAmount)" "11000"
contains "사유도 전달했다" "$(pg_last cancel cancelReason)" "부분 환불 검증"
check "결제 기록에 누적" "$(psql_q "SELECT refunded_amount, status FROM shop_payments WHERE provider_tid='pk_o1'")" "11000|partial_refunded"
check "주문은 환불 상태가 아니다 (부분이므로)" "$(psql_q "SELECT status FROM shop_orders WHERE order_no='$O1'")" "paid"

echo "── 남은 금액을 넘는 환불은 PG 를 부르기 전에 막는다"
BEFORE_CANCELS="$(pg_count cancel)"
OVER="$(curl -s -b "$CK" -X POST "$SHOP/admin/payments/refund" -H 'content-type: application/json' \
  -d "{\"orderNo\":\"$O1\",\"amount\":99000,\"reason\":\"초과\"}")"
contains "초과를 거부한다" "$OVER" "초과"
contains "가능 금액을 알려준다" "$OVER" "14,000"
check "PG 를 부르지 않았다 (부르면 PG 가 거절하고 로그가 더러워진다)" "$(pg_count cancel)" "$BEFORE_CANCELS"

echo "── 전액 환불에는 금액을 보내지 않는다 (토스 규약: 없으면 전액)"
FULL="$(curl -s -b "$CK" -X POST "$SHOP/admin/payments/refund" -H 'content-type: application/json' \
  -d "{\"orderNo\":\"$O1\",\"reason\":\"나머지 전액\"}")"
contains "이번에 나간 금액은 14000" "$FULL" '"refundedNow":14000'
contains "누적은 25000" "$FULL" '"refunded":25000'
check "PG 취소 요청이 한 번 늘었다" "$(pg_count cancel)" "$((PART_CANCELS + 1))"
# 금액을 명시하면 PG 가 "부분 취소"로 처리하고 잔액이 남을 수 있다.
# 남은 전액일 때는 생략하는 것이 맞다.
check "마지막 취소에는 금액이 없다 (null = 전액)" "$(pg_last cancel cancelAmount)" "None"
check "결제가 전액 환불 상태" "$(psql_q "SELECT refunded_amount, status FROM shop_payments WHERE provider_tid='pk_o1'")" "25000|refunded"
check "주문도 환불 상태로 전이" "$(psql_q "SELECT status FROM shop_orders WHERE order_no='$O1'")" "refunded"
check "재고가 복원됨 (100)" "$(psql_q "SELECT stock FROM shop_products WHERE id='$P'")" "100"

echo "── 다 환불한 뒤에는 더 환불할 수 없다"
BEFORE_CANCELS="$(pg_count cancel)"
NOMORE="$(curl -s -b "$CK" -X POST "$SHOP/admin/payments/refund" -H 'content-type: application/json' \
  -d "{\"orderNo\":\"$O1\",\"amount\":1000,\"reason\":\"또\"}")"
contains "환불할 내역이 없다고 한다" "$NOMORE" "환불"
check "PG 를 부르지 않았다" "$(pg_count cancel)" "$BEFORE_CANCELS"

echo "══ 반품이 PG 에 보내는 금액 ══"
# 반품 흐름은 내부에서 금액을 계산해 refundPayment 로 넘긴다.
# 할인이 있으면 안분되므로, 그 값이 그대로 PG 에 가는지 본다.
curl -s -b "$CK" -X POST "$SHOP/admin/coupons" -H 'content-type: application/json' \
  -d '{"code":"pay2000","name":"2천원","discount_type":"fixed","discount_value":2000}' >/dev/null
printf '{"items":[{"productId":"%s","quantity":2}],"couponCode":"pay2000","orderer":{"ordererName":"구매자","ordererPhone":"010-1111-2222","postcode":"06236","address1":"서울"}}' "$P" > "$TMP/o2.json"
O2="$(curl -s -b "$B" -X POST "$SHOP/orders" -H 'content-type: application/json' --data-binary "@$TMP/o2.json" | jq_get "['orderNo']")"
# 22,000 − 2,000 + 3,000 = 23,000
check "할인 주문 금액 23000" "$(psql_q "SELECT subtotal, discount, total FROM shop_orders WHERE order_no='$O2'")" "22000|2000|23000"
curl -s -b "$B" -X POST "$SHOP/payments/confirm" -H 'content-type: application/json' \
  -d "{\"orderNo\":\"$O2\",\"provider\":\"toss\",\"providerTid\":\"pk_o2\",\"amount\":23000}" >/dev/null
psql_q "UPDATE shop_orders SET status='delivered', delivered_at=now() WHERE order_no='$O2'" >/dev/null

ITEM2="$(psql_q "SELECT oi.id FROM shop_order_items oi JOIN shop_orders o ON o.id=oi.order_id WHERE o.order_no='$O2'")"
printf '{"kind":"return","reasonCode":"defect","items":[{"orderItemId":"%s","quantity":1}]}' "$ITEM2" > "$TMP/ret.json"
RID="$(curl -s -b "$B" -X POST "$SHOP/orders/$O2/returns" -H 'content-type: application/json' --data-binary "@$TMP/ret.json" | jq_get "['id']")"
# 할인 안분: 2개 중 1개 → 11,000 − 1,000 = 10,000
check "반품 예정 환불액 10000 (할인 안분)" "$(psql_q "SELECT refund_amount FROM shop_returns WHERE id='$RID'")" "10000"
BEFORE_CANCELS="$(pg_count cancel)"
for st in approved picked_up received completed; do
  curl -s -b "$CK" -X PUT "$SHOP/admin/returns/$RID" -H 'content-type: application/json' \
    -d "{\"status\":\"$st\"}" >/dev/null
done
check "PG 취소 요청이 한 번 늘었다" "$(pg_count cancel)" "$((BEFORE_CANCELS + 1))"
check "PG 로 간 금액이 정확히 10000 (11000 이 아니다)" "$(pg_last cancel cancelAmount)" "10000"
check "결제 기록에도 10000" "$(psql_q "SELECT refunded_amount, status FROM shop_payments WHERE provider_tid='pk_o2'")" "10000|partial_refunded"
check "주문은 배송완료 그대로 (부분 반품)" "$(psql_q "SELECT status FROM shop_orders WHERE order_no='$O2'")" "delivered"

echo "── 남은 1개도 반품하면 나머지가 나간다"
printf '{"kind":"return","reasonCode":"defect","items":[{"orderItemId":"%s","quantity":1}]}' "$ITEM2" > "$TMP/ret2.json"
RID2="$(curl -s -b "$B" -X POST "$SHOP/orders/$O2/returns" -H 'content-type: application/json' --data-binary "@$TMP/ret2.json" | jq_get "['id']")"
for st in approved picked_up received completed; do
  curl -s -b "$CK" -X PUT "$SHOP/admin/returns/$RID2" -H 'content-type: application/json' \
    -d "{\"status\":\"$st\"}" >/dev/null
done
check "두 번째도 10000" "$(pg_last cancel cancelAmount)" "10000"
# 23,000 중 20,000 을 환불했다 — 배송비 3,000 은 남는다(상품은 배송되었다)
check "누적 환불 20000, 배송비는 남는다" "$(psql_q "SELECT refunded_amount FROM shop_payments WHERE provider_tid='pk_o2'")" "20000"
SUM_CHECK="$(psql_q "SELECT (SELECT sum(refund_amount) FROM shop_returns WHERE order_id=(SELECT id FROM shop_orders WHERE order_no='$O2') AND status='completed') = (SELECT refunded_amount FROM shop_payments WHERE provider_tid='pk_o2')")"
check "반품 환불액 합계 == PG 환불 누적 (어긋나면 돈이 새거나 남는다)" "$SUM_CHECK" "true"

echo "══ 멱등키: 재시도로 이중 취소되지 않는다 ══"
# 같은 금액의 같은 결제에 대한 취소는 같은 키를 쓴다 —
# 네트워크 재시도로 두 번 가도 PG 가 한 번만 처리한다
KEYS="$(python3 -c "
import json
keys = [json.loads(l).get('idemKey') for l in open('$PGLOG', encoding='utf-8')
        if json.loads(l).get('kind') == 'cancel']
print('있음' if all(k for k in keys) else '없음')
")"
check "모든 취소 요청에 멱등키가 있다" "$KEYS" "있음"
# 이 수트의 취소는 모두 **서로 다른 동작**이다. 키가 겹치면 PG 가 뒤의 것을
# 재생하고, 우리는 환불했다고 기록한다 — 돌려줘야 할 돈이 사업자에게 남는다.
# (같은 금액을 두 번 환불하는 경우가 실제로 이 수트에 있다: 같은 가격 상품
#  두 개를 따로 반품)
DISTINCT="$(python3 -c "
import json
keys = [json.loads(l)['idemKey'] for l in open('$PGLOG', encoding='utf-8')
        if json.loads(l).get('kind') == 'cancel']
dupes = [k for k in set(keys) if keys.count(k) > 1]
print('모두 다름' if not dupes else f'중복 {dupes}')
")"
check "서로 다른 취소는 서로 다른 멱등키" "$DISTINCT" "모두 다름"
# 같은 금액의 두 취소가 실제로 있었는지 확인한다 — 없으면 위 검증이 헛돈다
SAME_AMOUNT="$(python3 -c "
import json
amts = [json.loads(l)['cancelAmount'] for l in open('$PGLOG', encoding='utf-8')
        if json.loads(l).get('kind') == 'cancel']
print('있음' if any(amts.count(a) > 1 for a in amts if a is not None) else '없음')
")"
check "같은 금액의 취소가 두 번 있었다 (검증이 헛돌지 않는다)" "$SAME_AMOUNT" "있음"

echo "══ PG 주소 재정의 안전장치 ══"
# 운영에서 이 변수가 잘못 설정되면 카드 정보가 평문으로 나간다
BASE_TEST="$(node -e '
function resolve(override) {
  const DEFAULT = "https://api.tosspayments.com/v1";
  if (!override) return DEFAULT;
  try {
    const url = new URL(override);
    const isLocal = url.hostname === "localhost" || url.hostname === "127.0.0.1";
    if (url.protocol !== "https:" && !isLocal) return DEFAULT;
    return override.replace(/\/$/, "");
  } catch { return DEFAULT; }
}
const cases = [
  ["", "default"],
  ["http://evil.example.com/v1", "default"],
  ["http://127.0.0.1:1234/v1", "override"],
  ["http://localhost:1234/v1", "override"],
  ["https://sandbox.example.com/v1", "override"],
  ["not-a-url", "default"],
];
const D = "https://api.tosspayments.com/v1";
const bad = cases.filter(([input, want]) => {
  const got = resolve(input);
  return want === "default" ? got !== D : got === D;
});
console.log(bad.length === 0 ? "모두 통과" : `실패 ${bad.length}건: ${JSON.stringify(bad)}`);
')"
check "http 는 localhost 만 허용한다" "$BASE_TEST" "모두 통과"

echo "══ PG 가 닿지 않으면 손님에게 무엇을 보여주는가 ══"
#
# PG 가 준 실패 이유가 그대로 402 의 문장이었다. 결제 서버가 닿지 않으면
# 손님 화면에 `TypeError: fetch failed` 가 떴다 — 무엇을 해야 하는지 알 수 없고
# 서버 사정이 밖으로 샌다. 자세한 이유는 결제 기록에만 남긴다.
ODOWN="$(mkorder 1)"
kill "$PG_PID" 2>/dev/null || true; wait "$PG_PID" 2>/dev/null || true
LEAK="$(curl -s -b "$B" -X POST "$SHOP/payments/confirm" -H 'content-type: application/json' \
  -d "{\"orderNo\":\"$ODOWN\",\"provider\":\"toss\",\"providerTid\":\"pk_down\",\"amount\":14000}")"
absent   "내부 오류를 손님에게 보여주지 않는다" "$LEAK" "fetch failed"
absent   "라이브러리 이름도 흘리지 않는다" "$LEAK" "TypeError"
absent   "서버 주소도 흘리지 않는다" "$LEAK" "127.0.0.1"
contains "손님이 할 수 있는 일을 알려준다" "$LEAK" "다시 시도"
contains "기록에는 자세한 이유가 남는다 (운영자가 원인을 알아야 한다)" \
  "$(psql_q "SELECT failure_reason FROM shop_payments WHERE provider_tid='pk_down'")" "fetch failed"
check "주문은 결제대기로 남는다" "$(psql_q "SELECT status FROM shop_orders WHERE order_no='$ODOWN'")" "pending"
# 이 주문은 결제되지 않았으므로 취소해 재고를 되돌린다 (뒤의 재고 단언이 본다)
ODOWN_ID="$(psql_q "SELECT id FROM shop_orders WHERE order_no='$ODOWN'")"
curl -s -b "$CK" -X PUT "$SHOP/admin/orders/$ODOWN_ID" -H 'content-type: application/json' \
  -d '{"status":"cancelled","note":"PG 미도달 검증"}' >/dev/null

# 스텁을 **같은 포트로** 되살린다 (BRICK_TOSS_API_BASE 는 프로세스 시작 때 고정된다).
# 옆 포트로 비키면 API 는 계속 빈 포트를 두드린다 — restart_stub 이 그것을 막는다.
PG_PID="$(restart_stub scripts/pg-stub.mjs "$PG_PORT" "$TMP/pg2.log" --out "$PGLOG")" \
  || { bad "PG 스텁 재시작 실패"; exit 1; }

echo "══ PG 가 실패하면 ══"
O3="$(mkorder 1)"
# 존재하지 않는 결제를 취소하면 스텁이 404 를 준다
curl -s -b "$B" -X POST "$SHOP/payments/confirm" -H 'content-type: application/json' \
  -d "{\"orderNo\":\"$O3\",\"provider\":\"toss\",\"providerTid\":\"pk_o3\",\"amount\":14000}" >/dev/null
psql_q "UPDATE shop_payments SET provider_tid='pk_nonexistent' WHERE provider_tid='pk_o3'" >/dev/null
FAILED_CODE="$(code -b "$CK" -X POST "$SHOP/admin/payments/refund" -H 'content-type: application/json' \
  -d "{\"orderNo\":\"$O3\",\"amount\":1000,\"reason\":\"실패 검증\"}")"
FAILED_REFUND="$(curl -s -b "$CK" -X POST "$SHOP/admin/payments/refund" -H 'content-type: application/json' \
  -d "{\"orderNo\":\"$O3\",\"amount\":1000,\"reason\":\"실패 검증\"}")"
check "실패를 402 로 알린다" "$FAILED_CODE" "402"
contains "PG 가 준 사유를 그대로 올린다 (운영자가 원인을 알아야 한다)" \
  "$FAILED_REFUND" "존재하지 않는 결제입니다"
check "환불 누적이 늘지 않았다 (실패했는데 성공으로 기록하면 돈이 사라진다)" \
  "$(psql_q "SELECT refunded_amount FROM shop_payments WHERE provider_tid='pk_nonexistent'")" "0"
check "주문 상태도 그대로" "$(psql_q "SELECT status FROM shop_orders WHERE order_no='$O3'")" "paid"

echo "── 비관리자는 환불할 수 없다"
check "일반 회원 403" \
  "$(code -b "$B" -X POST "$SHOP/admin/payments/refund" -H 'content-type: application/json' \
      -d "{\"orderNo\":\"$O3\",\"amount\":1000,\"reason\":\"x\"}")" "403"
check "비로그인 403" \
  "$(code -X POST "$SHOP/admin/payments/refund" -H 'content-type: application/json' \
      -d "{\"orderNo\":\"$O3\",\"amount\":1000,\"reason\":\"x\"}")" "403"

echo "══ 개인결제 (주문서 없는 청구) ══"

echo "── 관리 화면 등록"
contains "청구 리소스" "$(curl -s -b "$CK" "$API/api/admin/nav")" '"name":"payment-requests"'
PRF="$(curl -s -b "$CK" "$API/api/admin/resources/brick-shop/payment-requests")"
contains "결제 링크 필드" "$PRF" '"name":"pay_path"'
contains "금액 수정을 막았음을 설명한다" "$PRF" "취소하고 새로 청구"
check "수정 불가로 선언" "$(echo "$PRF" | python3 -c "
import sys,json; print(json.load(sys.stdin)['can']['update'])")" "False"

echo "── 검증"
check "제목 없으면 400" \
  "$(code -b "$CK" -X POST "$SHOP/admin/payment-requests" -H 'content-type: application/json' \
      -d '{"amount":10000}')" "400"
check "금액 0 은 400" \
  "$(code -b "$CK" -X POST "$SHOP/admin/payment-requests" -H 'content-type: application/json' \
      -d '{"title":"x","amount":0}')" "400"
check "음수도 400" \
  "$(code -b "$CK" -X POST "$SHOP/admin/payment-requests" -H 'content-type: application/json' \
      -d '{"title":"x","amount":-5000}')" "400"
contains "1억 초과는 거부 (0 을 하나 더 붙이는 실수)" \
  "$(curl -s -b "$CK" -X POST "$SHOP/admin/payment-requests" -H 'content-type: application/json' \
      -d '{"title":"x","amount":200000000}')" "너무 큽니다"
check "잘못된 이메일 400" \
  "$(code -b "$CK" -X POST "$SHOP/admin/payment-requests" -H 'content-type: application/json' \
      -d '{"title":"x","amount":10000,"customerEmail":"not-an-email"}')" "400"
check "유효기간 0 은 400" \
  "$(code -b "$CK" -X POST "$SHOP/admin/payment-requests" -H 'content-type: application/json' \
      -d '{"title":"x","amount":10000,"expireDays":0}')" "400"
check "비관리자는 청구할 수 없다" \
  "$(code -b "$B" -X POST "$SHOP/admin/payment-requests" -H 'content-type: application/json' \
      -d '{"title":"x","amount":10000}')" "403"

echo "── 청구서 만들기"
PR="$(curl -s -b "$CK" -X POST "$SHOP/admin/payment-requests" -H 'content-type: application/json' \
  -d '{"title":"맞춤 제작 티셔츠 30장","description":"디자인 확정 후 잔금","amount":450000,"customerName":"김철수","customerPhone":"010-9999-8888"}')"
PR_TOKEN="$(echo "$PR" | jq_get "['token']")"
PR_NO="$(echo "$PR" | jq_get "['requestNo']")"
[[ -n "$PR_TOKEN" ]] && ok "청구서 생성 ($PR_NO)" || bad "청구서 생성 ($PR)"
contains "청구번호는 PR- 접두 (주문번호와 구분)" "$PR_NO" "PR-"
contains "결제 링크를 준다" "$PR" '"payPath":"/shop/pay/'
# 링크만으로 결제되므로 추측 불가능해야 한다
[[ "${#PR_TOKEN}" -ge 40 ]] && ok "토큰이 충분히 길다 (${#PR_TOKEN}자)" || bad "토큰 길이 (${#PR_TOKEN}자)"
check "만료 시각이 설정됨" "$(psql_q "SELECT expires_at IS NOT NULL FROM shop_payment_requests WHERE request_no='$PR_NO'")" "true"

echo "── 손님이 보는 청구서 (로그인 불필요)"
VIEW="$(curl -s "$SHOP/pay/$PR_TOKEN")"
contains "제목" "$VIEW" "맞춤 제작 티셔츠 30장"
contains "금액" "$VIEW" '"amount":450000'
contains "설명" "$VIEW" "디자인 확정 후 잔금"
contains "결제 가능" "$VIEW" '"payable":true'
absent "토큰을 되돌려주지 않는다" "$VIEW" "$PR_TOKEN"
check "청구번호로는 열 수 없다 (순차적이라 남의 것을 볼 수 있다)" \
  "$(code "$SHOP/pay/$PR_NO")" "404"
check "틀린 토큰은 404" "$(code "$SHOP/pay/wrong-token-value")" "404"

echo "── 결제 준비: 주문이 만들어진다"
# 청구서에 받는 분을 안 적었고 손님도 안 넣으면 연락할 방법이 없다.
# 전자상거래법상 거래 기록에도 필요하다.
PR_NOINFO="$(curl -s -b "$CK" -X POST "$SHOP/admin/payment-requests" -H 'content-type: application/json' \
  -d '{"title":"연락처 없는 청구","amount":5000}')"
NOINFO_TOKEN="$(echo "$PR_NOINFO" | jq_get "['token']")"
check "양쪽 다 없으면 400" \
  "$(code -X POST "$SHOP/pay/$NOINFO_TOKEN/prepare" -H 'content-type: application/json' -d '{}')" "400"
contains "무엇이 필요한지 알려준다" \
  "$(curl -s -X POST "$SHOP/pay/$NOINFO_TOKEN/prepare" -H 'content-type: application/json' -d '{}')" \
  "이름을 입력해주세요"
check "이름만 있고 연락처가 없어도 400" \
  "$(code -X POST "$SHOP/pay/$NOINFO_TOKEN/prepare" -H 'content-type: application/json' \
      -d '{"ordererName":"손님"}')" "400"
contains "손님이 직접 넣으면 통과" \
  "$(curl -s -X POST "$SHOP/pay/$NOINFO_TOKEN/prepare" -H 'content-type: application/json' \
      -d '{"ordererName":"손님","ordererPhone":"010-0000-0000"}')" '"orderNo"'

# 청구서에 담긴 값을 기본으로 쓴다 (빈 값을 보내도 대체된다)
PREP="$(curl -s -X POST "$SHOP/pay/$PR_TOKEN/prepare" -H 'content-type: application/json' -d '{}')"
PR_ORDER="$(echo "$PREP" | jq_get "['orderNo']")"
[[ -n "$PR_ORDER" ]] && ok "주문 생성 ($PR_ORDER)" || bad "주문 생성 ($PREP)"
contains "금액이 청구액과 같다" "$PREP" '"amount":450000'
ORD="$(psql_q "SELECT total, is_direct_payment, orderer_name, payment_status FROM shop_orders WHERE order_no='$PR_ORDER'")"
check "주문 금액·개인결제 표시·주문자" "$ORD" "450000|true|김철수|unpaid"
ITEM="$(psql_q "SELECT product_id IS NULL, product_name, line_total FROM shop_order_items WHERE order_id=(SELECT id FROM shop_orders WHERE order_no='$PR_ORDER')")"
check "상품 없는 항목 하나 (제목이 상품명)" "$ITEM" "true|맞춤 제작 티셔츠 30장|450000"

echo "── 새로고침해도 주문이 늘지 않는다"
PREP2="$(curl -s -X POST "$SHOP/pay/$PR_TOKEN/prepare" -H 'content-type: application/json' -d '{}')"
check "같은 주문번호를 돌려준다" "$(echo "$PREP2" | jq_get "['orderNo']")" "$PR_ORDER"
check "이 청구서의 주문은 하나뿐" \
  "$(psql_q "SELECT count(*) FROM shop_orders WHERE order_no='$PR_ORDER'")" "1"

echo "── 결제는 일반 주문과 같은 경로를 쓴다 (금액 위조 방어를 두 번 만들지 않는다)"
BEFORE_CONFIRMS="$(pg_count confirm)"
LOW="$(curl -s -X POST "$SHOP/payments/confirm" -H 'content-type: application/json' \
  -d "{\"orderNo\":\"$PR_ORDER\",\"provider\":\"toss\",\"providerTid\":\"pk_pr_low\",\"amount\":1000}")"
contains "낮은 금액 주장을 거부한다" "$LOW" "일치하지 않습니다"
check "청구서는 여전히 대기" "$(psql_q "SELECT status FROM shop_payment_requests WHERE request_no='$PR_NO'")" "pending"

PRPAY="$(curl -s -X POST "$SHOP/payments/confirm" -H 'content-type: application/json' \
  -d "{\"orderNo\":\"$PR_ORDER\",\"provider\":\"toss\",\"providerTid\":\"pk_pr\",\"amount\":450000}")"
contains "결제 성공" "$PRPAY" '"ok":true'
check "PG 로 정확한 금액이 갔다" "$(pg_last confirm requestedAmount)" "450000"
check "청구서가 결제완료" "$(psql_q "SELECT status, paid_at IS NOT NULL FROM shop_payment_requests WHERE request_no='$PR_NO'")" "paid|true"
check "주문도 결제완료" "$(psql_q "SELECT payment_status, paid_at IS NOT NULL FROM shop_orders WHERE order_no='$PR_ORDER'")" "paid|true"

echo "── 매출과 세금 자료에 포함된다 (이게 그림자 주문을 만드는 이유다)"
TODAY="$(psql_q "SELECT to_char(now() AT TIME ZONE 'Asia/Seoul', 'YYYY-MM-DD')")"
SALES="$(curl -s -b "$CK" "$SHOP/admin/reports/sales?from=$TODAY&to=$TODAY")"
python3 -c "
import json, sys
d = json.load(sys.stdin)
print('포함' if d['total']['net'] >= 450000 else f\"누락 (net={d['total']['net']})\")
" <<< "$SALES" > "$TMP/sales.txt"
check "판매 리포트에 잡힌다" "$(cat "$TMP/sales.txt")" "포함"
PRODS="$(curl -s -b "$CK" "$SHOP/admin/reports/products?from=$TODAY&to=$TODAY")"
contains "상품별 리포트에 청구 제목으로 나온다" "$PRODS" "맞춤 제작 티셔츠 30장"
VAT="$(curl -s -b "$CK" "$SHOP/admin/reports/vat?year=$(date +%Y)&period=2-full")"
python3 -c "
import json, sys
d = json.load(sys.stdin)
print('포함' if d['total']['total'] >= 450000 else f\"누락 ({d['total']['total']})\")
" <<< "$VAT" > "$TMP/vat.txt"
check "부가세 신고 자료에도 잡힌다" "$(cat "$TMP/vat.txt")" "포함"

echo "── 재고를 건드리지 않는다 (상품이 없는 주문이다)"
check "상품 재고는 그대로 (99: 앞의 O3 하나만 팔렸다)" "$(psql_q "SELECT stock FROM shop_products WHERE id='$P'")" "99"

echo "── 이미 결제된 청구서"
check "다시 결제 준비하면 409" \
  "$(code -X POST "$SHOP/pay/$PR_TOKEN/prepare" -H 'content-type: application/json' -d '{}')" "409"
PAID_VIEW="$(curl -s "$SHOP/pay/$PR_TOKEN")"
contains "결제 완료라고 알려준다 (404 를 주면 링크가 잘못된 줄 안다)" "$PAID_VIEW" "이미 결제가 완료되었습니다"
contains "결제 불가" "$PAID_VIEW" '"payable":false'
contains "주문번호를 보여준다" "$PAID_VIEW" "$PR_ORDER"
contains "결제된 청구서는 취소할 수 없다 (환불과 혼동된다)" \
  "$(curl -s -b "$CK" -X PUT "$SHOP/admin/payment-requests/$(echo "$PR" | jq_get "['id']")" \
      -H 'content-type: application/json' -d '{"status":"cancelled","reason":"x"}')" "환불은 결제 관리에서"

echo "── 취소한 청구서"
PR2="$(curl -s -b "$CK" -X POST "$SHOP/admin/payment-requests" -H 'content-type: application/json' \
  -d '{"title":"취소할 청구","amount":20000,"customerName":"이영희","customerPhone":"010-1111-2222"}')"
PR2_ID="$(echo "$PR2" | jq_get "['id']")"
PR2_TOKEN="$(echo "$PR2" | jq_get "['token']")"
contains "취소" "$(curl -s -b "$CK" -X PUT "$SHOP/admin/payment-requests/$PR2_ID" \
  -H 'content-type: application/json' -d '{"status":"cancelled","reason":"금액 변경"}')" '"ok":true'
CANCELLED_VIEW="$(curl -s "$SHOP/pay/$PR2_TOKEN")"
contains "사유를 알려준다" "$CANCELLED_VIEW" "판매자가 취소한 청구서입니다"
contains "결제 불가" "$CANCELLED_VIEW" '"payable":false'
check "결제 준비도 막힌다" \
  "$(code -X POST "$SHOP/pay/$PR2_TOKEN/prepare" -H 'content-type: application/json' -d '{}')" "400"
contains "취소 사유가 메모에 남는다" "$(psql_q "SELECT memo FROM shop_payment_requests WHERE id='$PR2_ID'")" "금액 변경"

echo "── 기한이 지난 청구서"
PR3="$(curl -s -b "$CK" -X POST "$SHOP/admin/payment-requests" -H 'content-type: application/json' \
  -d '{"title":"기한 지난 청구","amount":30000,"customerName":"박민수","customerPhone":"010-3333-4444"}')"
PR3_TOKEN="$(echo "$PR3" | jq_get "['token']")"
psql_q "UPDATE shop_payment_requests SET expires_at = now() - interval '1 day' WHERE id='$(echo "$PR3" | jq_get "['id']")'" >/dev/null
EXPIRED_VIEW="$(curl -s "$SHOP/pay/$PR3_TOKEN")"
contains "기한이 지났다고 알려준다" "$EXPIRED_VIEW" "유효 기간이 지났습니다"
contains "상태가 expired" "$EXPIRED_VIEW" '"status":"expired"'
check "결제 준비가 막힌다 (옛 링크로 틀린 금액이 결제되면 안 된다)" \
  "$(code -X POST "$SHOP/pay/$PR3_TOKEN/prepare" -H 'content-type: application/json' -d '{}')" "400"
# 배치로 상태를 바꾸지 않으므로 DB 는 pending 그대로다 — 계산해서 판단한다
check "DB 상태는 pending 이지만 만료로 취급" \
  "$(psql_q "SELECT status FROM shop_payment_requests WHERE token='$PR3_TOKEN'")" "pending"

echo "── 목록"
LIST="$(curl -s -b "$CK" "$SHOP/admin/payment-requests")"
contains "결제완료 라벨" "$LIST" '"status_label":"결제완료"'
contains "기한 지남 라벨 (배치 없이 계산한다)" "$LIST" '"status_label":"기한 지남"'
contains "취소 라벨" "$LIST" '"status_label":"취소"'
contains "결제 링크를 준다" "$LIST" '"pay_path":"/shop/pay/'
check "비관리자는 목록을 볼 수 없다" "$(code "$SHOP/admin/payment-requests")" "403"
PAID_ONLY="$(curl -s -b "$CK" "$SHOP/admin/payment-requests?status=paid")"
check "상태 필터" "$(echo "$PAID_ONLY" | jq_get "['total']")" "1"

echo "══ 면세 금액을 PG 에 알린다 (복합과세 · 영카트 od_free_mny) ══"
# 결제창 · 취소 요청에 면세 금액이 없어서, 복합과세 가맹점이라도 PG 는 카드 매출 전체를 과세로 받았다 —
# 우리가 현금영수증 · 부가세 신고에 적는 면세 금액(orderTaxFreeSql)과 갈라졌다.
BOOK="$(curl -s -b "$CK" -X POST "$SHOP/admin/products" -H 'content-type: application/json' \
  -d '{"slug":"pay-book","name":"면세 도서","price":10000,"stock":100,"status":"selling","tax_free":true}' | jq_get "['id']")"
tforder() {  # tforder <도서 수량> <과세 상품 수량> → 주문 응답
  if [[ "$2" == "0" ]]; then
    printf '{"items":[{"productId":"%s","quantity":%s}],"orderer":{"ordererName":"구매자","ordererPhone":"010-1111-2222","postcode":"06236","address1":"서울","paymentMethod":"toss"}}' "$BOOK" "$1" > "$TMP/tf.json"
  else
    printf '{"items":[{"productId":"%s","quantity":%s},{"productId":"%s","quantity":%s}],"orderer":{"ordererName":"구매자","ordererPhone":"010-1111-2222","postcode":"06236","address1":"서울","paymentMethod":"toss"}}' "$BOOK" "$1" "$PM" "$2" > "$TMP/tf.json"
  fi
  curl -s -b "$B" -X POST "$SHOP/orders" -H 'content-type: application/json' --data-binary "@$TMP/tf.json"
}
tfpay() {  # tfpay <주문번호> <결제창이 실어 보낸 면세 금액> <거래 키> — 결제창 흉내 뒤 승인
  printf '{"taxFree":{"%s":%s}}' "$1" "$2" > "$TMP/tfc.json"
  curl -s -X POST "http://127.0.0.1:$PG_PORT/__control" -H 'content-type: application/json' --data-binary "@$TMP/tfc.json" >/dev/null
  local total; total="$(psql_q "SELECT total FROM shop_orders WHERE order_no='$1'")"
  curl -s -b "$B" -X POST "$SHOP/payments/confirm" -H 'content-type: application/json' \
    -d "{\"orderNo\":\"$1\",\"provider\":\"toss\",\"providerTid\":\"$3\",\"amount\":$total}"
}

echo "── 주문서 · 다시 결제가 결제창에 면세 금액을 넘긴다"
TF1_RES="$(tforder 1 1)"
contains "주문 응답에 면세 금액 (도서 10,000)" "$TF1_RES" '"taxFreeAmount":10000'
TF1="$(printf '%s' "$TF1_RES" | jq_get "['orderNo']")"
contains "주문 상세(다시 결제)에도 같은 면세 금액" "$(curl -s -b "$B" "$SHOP/orders/$TF1")" '"taxFreeAmount":10000'
# 토스 결제창 스크립트를 실제로 돌려 requestPayment 에 무엇이 실리는지 본다 (SDK 와 설정 조회는 흉내)
curl -s -b "$CK" -X POST "$API/api/pages" -H 'content-type: application/json' \
  -d '{"slug":"shop","title":"쇼핑몰","status":"published","blocks":[{"block":"brick-shop/storefront","props":{}}]}' >/dev/null
CHECKOUT_HTML="$(curl -s -b "$B" "$API/api/render/page?path=shop/checkout&_=$RANDOM" | python3 -c 'import sys,json;print(json.load(sys.stdin).get("html",""))')"
contains "주문서가 주문 응답의 면세 금액을 결제창에 넘긴다" "$CHECKOUT_HTML" "taxFreeAmount: Number(d.taxFreeAmount || 0)"
TOSS_REQ="$(node -e '
  const html = process.argv[1];
  const at = html.indexOf("js.tosspayments.com/v2/standard");
  const i = html.lastIndexOf("<script>", at) + 8, j = html.indexOf("</script>", at);
  const vm = require("node:vm");
  const seen = [];
  const TossPayments = () => ({ payment: () => ({ requestPayment: (a) => { seen.push("taxFreeAmount" in a ? a.taxFreeAmount : "none"); return Promise.resolve(); } }) });
  const window = { TossPayments };
  const fetch = () => Promise.resolve({ json: () => ({ enabled: true, clientKey: "ck" }) });
  vm.runInNewContext(html.slice(i, j), { window, fetch, document: {}, Promise });
  const o = (tf) => ({ orderNo: "1", amount: 24000, taxFreeAmount: tf, orderName: "x", returnUrl: "/" });
  Promise.all([window.brickPay.toss(o(10000)), window.brickPay.toss(o(0))]).then(() => console.log(seen.join(",")));
' "$CHECKOUT_HTML")"
check "토스 결제창에 면세 금액이 실린다 (0 이면 칸 자체를 싣지 않는다)" "$TOSS_REQ" "10000,none"

echo "── 승인: PG 가 기록한 면세 금액을 남긴다"
contains "승인" "$(tfpay "$TF1" 10000 pk_tf1)" '"ok":true'
check "결제 기록에 PG 의 면세 금액" "$(psql_q "SELECT tax_free_amount, tax_free_refunded FROM shop_payments WHERE provider_tid='pk_tf1'")" "10000|0"
absent "값이 같으면 이력에 아무것도 남기지 않는다" \
  "$(psql_q "SELECT string_agg(note, ' / ') FROM shop_order_events e JOIN shop_orders o ON o.id=e.order_id WHERE o.order_no='$TF1'")" "면세 금액"

echo "── 면세 상품 반품 → 취소 요청에 면세 몫"
psql_q "UPDATE shop_orders SET status='delivered', delivered_at=now() WHERE order_no='$TF1'" >/dev/null
BOOK_ITEM="$(psql_q "SELECT oi.id FROM shop_order_items oi JOIN shop_orders o ON o.id=oi.order_id WHERE o.order_no='$TF1' AND oi.tax_free")"
printf '{"kind":"return","reasonCode":"defect","items":[{"orderItemId":"%s","quantity":1}]}' "$BOOK_ITEM" > "$TMP/tfret.json"
TF_RID="$(curl -s -b "$B" -X POST "$SHOP/orders/$TF1/returns" -H 'content-type: application/json' --data-binary "@$TMP/tfret.json" | jq_get "['id']")"
for st in approved picked_up received completed; do
  curl -s -b "$CK" -X PUT "$SHOP/admin/returns/$TF_RID" -H 'content-type: application/json' -d "{\"status\":\"$st\"}" >/dev/null
done
check "반품 환불 10000 이 PG 로 갔다" "$(pg_last cancel cancelAmount)" "10000"
# 예전에는 이 칸이 없었다 — 토스는 0 으로 쳐서 도서 반품을 과세 취소로 기록했다
check "그중 면세 몫 10000" "$(pg_last cancel taxFreeAmount)" "10000"
check "누적 면세 취소를 남긴다" "$(psql_q "SELECT refunded_amount, tax_free_refunded FROM shop_payments WHERE provider_tid='pk_tf1'")" "10000|10000"

echo "── 상품과 묶이지 않은 환불(금액만)은 과세 몫이다 — 부가세 신고도 같게 센다"
# 본문은 파일로 넘긴다 — 단언의 인자 속 "{…,…}" 는 bash 3.2 가 중괄호 확장해 요청이 쪼개지고 단언이 헛통과한다
printf '{"orderNo":"%s","amount":2000,"reason":"배송 지연 보상"}' "$TF1" > "$TMP/tfr.json"
contains "부분 환불" "$(curl -s -b "$CK" -X POST "$SHOP/admin/payments/refund" -H 'content-type: application/json' \
  --data-binary "@$TMP/tfr.json")" '"refundedNow":2000'
check "면세 몫 0" "$(pg_last cancel taxFreeAmount)" "0"

echo "── 결제된 주문을 통째로 취소하면 면세 잔액도 전부"
TF2="$(tforder 2 0 | jq_get "['orderNo']")"
contains "승인" "$(tfpay "$TF2" 20000 pk_tf2)" '"ok":true'
TF2_ID="$(psql_q "SELECT id FROM shop_orders WHERE order_no='$TF2'")"
contains "관리자 취소" "$(curl -s -b "$CK" -X PUT "$SHOP/admin/orders/$TF2_ID" -H 'content-type: application/json' -d '{"status":"cancelled"}')" '"ok":true'
check "전액 취소 (금액 없이)" "$(pg_last cancel cancelAmount)" "None"
check "면세 잔액 20000 을 함께 취소" "$(pg_last cancel taxFreeAmount)" "20000"

echo "── 결제창이 다른 면세 금액을 실었다면 PG 의 값을 따르고 운영자에게 남긴다"
# 결제창은 손님 브라우저가 연다 — 면세 금액을 바꿔 보낼 수 있다. 손님이 내는 돈은 같으므로 결제를 되돌리지는
# 않는다. 다만 뒤의 취소는 PG 의 잔액을 넘으면 거절되므로 PG 가 기록한 값을 기준으로 삼아야 한다.
TF3="$(tforder 1 0 | jq_get "['orderNo']")"
contains "승인" "$(tfpay "$TF3" 7000 pk_tf3)" '"ok":true'
check "PG 가 기록한 7000 을 남긴다" "$(psql_q "SELECT tax_free_amount FROM shop_payments WHERE provider_tid='pk_tf3'")" "7000"
contains "주문 이력에 어긋남을 남긴다" \
  "$(psql_q "SELECT string_agg(note, ' / ') FROM shop_order_events e JOIN shop_orders o ON o.id=e.order_id WHERE o.order_no='$TF3'")" \
  "PG 에 기록된 면세 금액 7,000원이 주문의 면세 금액 10,000원과 다릅니다"
printf '{"orderNo":"%s","reason":"전액"}' "$TF3" > "$TMP/tfr.json"
contains "전액 환불" "$(curl -s -b "$CK" -X POST "$SHOP/admin/payments/refund" -H 'content-type: application/json' \
  --data-binary "@$TMP/tfr.json")" '"remaining":0'
check "PG 의 면세 잔액 7000 으로 취소한다 (10000 이면 PG 가 거절한다)" "$(pg_last cancel taxFreeAmount)" "7000"

echo "── 면세 금액을 모르는 옛 결제는 예전처럼 싣지 않는다"
TF4="$(tforder 1 0 | jq_get "['orderNo']")"
tfpay "$TF4" 10000 pk_tf4 >/dev/null
psql_q "UPDATE shop_payments SET tax_free_amount = NULL WHERE provider_tid='pk_tf4'" >/dev/null
curl -s -b "$CK" -X POST "$SHOP/admin/payments/refund" -H 'content-type: application/json' \
  -d "{\"orderNo\":\"$TF4\",\"amount\":1000,\"reason\":\"옛 결제\"}" >/dev/null
check "취소 금액은 간다" "$(pg_last cancel cancelAmount)" "1000"
check "면세 몫 칸은 보내지 않는다" "$(pg_last cancel taxFreeAmount)" "None"

echo "── 개인결제 손님도 결제 안내를 받는다 (**맨 끝** — 청구를 하나 더 만들므로)"
# 앞 절의 리포트·상태 필터가 청구 건수를 세므로 여기서 만든다 — 앞에 두면 그 숫자가
# 어긋난다(이 세션에서 두 번 겪은 순서 의존성이다).
# 주문 안내 메일은 changeOrderStatus 의 전이 지점 하나에서 나간다. 개인결제는
# 주문서를 거치지 않는 별도 경로이므로, 그 경로에서도 실제로 닿는지 확인한다 —
# 손님이 링크로 결제하고 아무 소식도 못 받으면 "결제가 된 건가" 하고 다시 누른다.
PR_MAIL="$(curl -s -b "$CK" -X POST "$SHOP/admin/payment-requests" -H 'content-type: application/json' \
  -d '{"title":"안내메일 청구","amount":30000,"customerName":"메일손님","customerPhone":"010-2222-3333","customerEmail":"pr@mail.test"}')"
PRM_TOKEN="$(echo "$PR_MAIL" | jq_get "['token']")"
PRM_ORDER="$(curl -s -X POST "$SHOP/pay/$PRM_TOKEN/prepare" -H 'content-type: application/json' -d '{}' | jq_get "['orderNo']")"
curl -s -X POST "$SHOP/payments/confirm" -H 'content-type: application/json' \
  -d "{\"orderNo\":\"$PRM_ORDER\",\"provider\":\"toss\",\"providerTid\":\"pk_prm\",\"amount\":30000}" -o /dev/null
sleep 1
PRM_LOG="$(cat "$TMP/api.log")"
contains "청구서에 적은 주소로 간다" "$PRM_LOG" "to: pr@mail.test"
contains "결제 확인 안내" "$PRM_LOG" "결제가 확인되었습니다 ($PRM_ORDER)"

echo
echo "결과: ${PASS}개 통과, ${FAIL}개 실패"
# 실측을 남긴다(설정됐을 때만) — README 의 표가 실제와 같은지 CI 가 대조한다.
# 표의 숫자는 조용히 썩는다: 단언을 더해도 아무도 그 줄을 고치지 않는다.
[[ -n "${BRICK_SMOKE_LOG:-}" ]] && echo "$(basename "${BASH_SOURCE[0]}") ${PASS} ${FAIL}" >> "$BRICK_SMOKE_LOG"
[[ $FAIL -eq 0 ]] || { echo; echo "── PG 로 나간 요청 ──"; pg_calls; echo "── 서버 로그 ──"; tail -40 "$TMP/api.log"; exit 1; }
