#!/usr/bin/env bash
#
# 정기결제 E2E 스모크 — 스텁 PG · 스텁 SMTP 로 실제로 나가는 것을 본다.
#
# 못박는 것:
#   - 카드번호가 이 시스템을 지나가지 않는가 (빌링키만 저장)
#   - 첫 결제 실패 = 가입 실패인가 (주문 취소 · 재고 복원 · 구독 없음)
#   - **청구액이 가입 시점과 달라지면 결제하지 않고 멈추는가** —
#     동의 없이 인상된 금액을 청구하면 안 된다
#   - 3회 연속 실패 시 멈추고 알리는가 · 성공하면 실패 카운트가 리셋되는가
#   - **해지는 항상, 즉시** — 해지 후 시간이 지나도 청구가 없는가
#   - 카드 삭제가 그 카드의 구독을 즉시 멈추는가
#   - 밀린 회차를 몰아 청구하지 않는가 (석 달 밀려도 1건)
#   - 남의 카드·남의 구독을 만질 수 없는가
#   - 같은 회차가 두 번 청구되지 않는가 (멱등키가 PG 로 가는가)
#
# 사용법: DATABASE_URL=postgresql://... bash scripts/smoke-subscriptions.sh
set -euo pipefail

ROOT="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
# shellcheck source=scripts/lib-smoke.sh
source "$ROOT/scripts/lib-smoke.sh"
API_PORT="${BRICK_API_PORT:-3001}"
API="http://127.0.0.1:${API_PORT}"
SHOP="$API/api/plugins/brick-shop"
TOSS="$API/api/plugins/brick-pay-toss"
PG_PORT=42627
SMTP_PORT=42728
TMP="$(mktemp -d)"
CK="$TMP/admin.txt"
PGLOG="$TMP/pg.jsonl"
MAILBOX="$TMP/mails.jsonl"
PASS=0; FAIL=0

cleanup() {
  local rc=$?
  if [[ -n "${API_PID:-}" ]]; then kill "$API_PID" 2>/dev/null || true; wait "$API_PID" 2>/dev/null || true; fi
  if [[ -n "${PG_PID:-}" ]]; then kill "$PG_PID" 2>/dev/null || true; wait "$PG_PID" 2>/dev/null || true; fi
  if [[ -n "${SINK_PID:-}" ]]; then kill "$SINK_PID" 2>/dev/null || true; wait "$SINK_PID" 2>/dev/null || true; fi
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

pg_charge_count() { python3 -c "
import json
n = 0
try:
  for line in open('$PGLOG', encoding='utf-8'):
    if json.loads(line).get('kind') == 'billing-charge': n += 1
except FileNotFoundError: pass
print(n)
"; }
pg_last_charge() {  # pg_last_charge <필드>
  python3 -c "
import json, sys
found = None
for line in open('$PGLOG', encoding='utf-8'):
    m = json.loads(line)
    if m.get('kind') == 'billing-charge': found = m
print('' if found is None else found.get(sys.argv[1], ''))
" "$1"
}
mails_containing() { python3 -c "
import json
n = 0
try:
  for line in open('$MAILBOX', encoding='utf-8'):
    m = json.loads(line)
    if '$1' in (m.get('subject') or '') or '$1' in (m.get('text') or m.get('body') or ''): n += 1
except FileNotFoundError: pass
print(n)
"; }
stub_fail_next() {  # stub_fail_next <n> — 다음 n 건의 청구를 실패시킨다
  curl -s -X POST "http://127.0.0.1:$PG_PORT/__control" -H 'content-type: application/json' \
    -d "{\"failNextCharges\":$1}" >/dev/null
}
sweep() { curl -s -b "$CK" -X POST "$SHOP/admin/subscriptions/sweep"; }
stub_delay() {  # stub_delay <ms> — 빌링 청구 응답을 늦춘다 (실제 PG 는 1~3초 걸린다)
  curl -s -X POST "http://127.0.0.1:$PG_PORT/__control" -H 'content-type: application/json' \
    -d "{\"chargeDelayMs\":$1}" >/dev/null
}
time_travel() {  # time_travel <slug 무관: 구독 id> <interval SQL>
  psql_q "UPDATE shop_subscriptions SET next_charge_at = now() - interval '$2' WHERE id = '$1'" >/dev/null
}

echo "▶ 정기결제 스모크 테스트"

if [[ "${BRICK_SMOKE_KEEP_DB:-}" != "1" ]]; then
  node "$ROOT/scripts/reset-test-db.mjs" || exit 1
fi


echo "── 스텁 시작 (PG · SMTP)"
# 포트를 남이 쥐고 있으면 옆으로 비킨다 — start_stub 은 scripts/lib-smoke.sh 에 있다
PG_INFO="$(start_stub scripts/pg-stub.mjs "$PG_PORT" "$TMP/pg.log" --out "$PGLOG")" \
  || { bad "PG 스텁 시작 실패: $(tail -5 "$TMP/pg.log" 2>/dev/null)"; exit 1; }
PG_PORT="${PG_INFO% *}"; PG_PID="${PG_INFO#* }"
SMTP_INFO="$(start_stub scripts/smtp-sink.mjs "$SMTP_PORT" "$TMP/sink.log" --out "$MAILBOX")" \
  || { bad "SMTP 스텁 시작 실패: $(tail -5 "$TMP/sink.log" 2>/dev/null)"; exit 1; }
SMTP_PORT="${SMTP_INFO% *}"; SINK_PID="${SMTP_INFO#* }"
ok "스텁 2개 시작 (PG :$PG_PORT · SMTP :$SMTP_PORT — 우리 프로세스가 듣고 있다)"

export BRICK_PLUGINS_DIR="$ROOT/plugins"
export BRICK_THEMES_DIR="$ROOT/themes"
export BRICK_UPLOADS_DIR="$TMP/uploads"
export BRICK_MIGRATIONS_DIR="$ROOT/packages/database/migrations"
export BRICK_SECRET="${BRICK_SECRET:-smoke-subs-secret-val}"
export BRICK_CAPTCHA=off
export BRICK_TOSS_API_BASE="http://127.0.0.1:${PG_PORT}/v1"
export SMTP_HOST=127.0.0.1
export SMTP_PORT="$SMTP_PORT"
export SMTP_FROM="정기배송 <noreply@subs.test>"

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
    -d '{"siteName":"정기배송","adminEmail":"admin@subs.test","adminPassword":"adminpass123"}' >/dev/null
fi
curl -s -c "$CK" -X POST "$API/api/auth/login" -H 'content-type: application/json' \
  -d '{"email":"admin@subs.test","password":"adminpass123"}' >/dev/null
for pl in brick-shop brick-pay-toss; do
  curl -s -b "$CK" -X POST "$API/api/plugins/$pl/activate" >/dev/null
done
curl -s -b "$CK" -X PUT "$TOSS/admin/config" -H 'content-type: application/json' \
  -d '{"secretKey":"test_sk_SECRET","clientKey":"test_ck_public","enabled":true}' >/dev/null

# 회원 둘 — 남의 것을 만질 수 없는지 보려면 둘이 필요하다
for u in a b; do
  printf '{"email":"%s@subs.test","password":"password123",%s"displayName":"회원%s"}' "$u" "$CONSENT" "$u" > "$TMP/reg.json"
  curl -s -X POST "$API/api/register" -H 'content-type: application/json' --data-binary "@$TMP/reg.json" >/dev/null
  curl -s -c "$TMP/$u.txt" -X POST "$API/api/auth/login" -H 'content-type: application/json' \
    -d "{\"email\":\"$u@subs.test\",\"password\":\"password123\"}" >/dev/null
done
A="$TMP/a.txt"; B="$TMP/b.txt"

# 상품: 정기배송(월) 하나, 일반 하나. 무료배송으로 두어 금액 계산을 단순하게.
curl -s -b "$CK" -X POST "$SHOP/admin/products" -H 'content-type: application/json' \
  -d '{"slug":"milk","name":"우유 구독","price":12000,"stock":50,"status":"selling","free_shipping":true,"sub_interval":"month"}' >/dev/null
curl -s -b "$CK" -X POST "$SHOP/admin/products" -H 'content-type: application/json' \
  -d '{"slug":"cup","name":"컵","price":5000,"stock":10,"status":"selling","free_shipping":true}' >/dev/null
ok "상품 2개 (정기배송 1 · 일반 1)"

ORDERER='{"ordererName":"회원a","ordererPhone":"010-1111-2222","postcode":"04524","address1":"서울 중구 세종대로 110"}'

echo "── 카드 등록 (빌링키)"
contains "정기결제 지원 결제수단 목록" "$(curl -s "$SHOP/billing/providers")" '"toss"'
check "비로그인 등록 불가" "$(code -X POST "$SHOP/me/billing-keys" -H 'content-type: application/json' -d '{}')" "401"
CUST_A="$(curl -s -b "$A" -X POST "$SHOP/me/billing-keys/prepare" | jq_get "['customerKey']")"
[[ "$CUST_A" == cust-* ]] && ok "고객 키 발급 (내부 id 가 아니다)" || bad "고객 키 발급 ($CUST_A)"
check "잘못된 authKey 는 402" \
  "$(code -b "$A" -X POST "$SHOP/me/billing-keys" -H 'content-type: application/json' \
      -d "{\"provider\":\"toss\",\"authKey\":\"auth-bad\",\"customerKey\":\"$CUST_A\"}")" "402"
KEY_A="$(curl -s -b "$A" -X POST "$SHOP/me/billing-keys" -H 'content-type: application/json' \
  -d "{\"provider\":\"toss\",\"authKey\":\"auth-ok-a\",\"customerKey\":\"$CUST_A\"}")"
KEY_A_ID="$(echo "$KEY_A" | jq_get "['id']")"
contains "카드 등록 성공 · 표시는 마스킹" "$KEY_A" "****1234"
contains "내 카드 목록" "$(curl -s -b "$A" "$SHOP/me/billing-keys")" "$KEY_A_ID"
check "카드번호가 DB 에 없다 (빌링키 토큰만)" \
  "$(psql_q "SELECT count(*) FROM shop_billing_keys WHERE billing_key LIKE '%1234%' OR billing_key ~ '[0-9]{12}'")" "0"

echo "── 가입 — 첫 회차 즉시 결제"
# 희망배송일을 켠 가게에서도 정기결제는 돈다 — 회차마다 손님이 날짜를 고를 수 없으니 정기결제 주문은 희망배송일을 받지 않는다.
# 이 줄 아래의 가입 · 회차 청구가 모두 이 설정에서 돈다(받으면 "희망배송일을 골라 주세요" 로 가입도 갱신도 멈춘다).
psql_q "INSERT INTO site_settings (key, value) VALUES ('plugin:brick-shop:settings', '{\"hopeDateUse\":true,\"hopeDateAfter\":2,\"hopeDateDays\":7}'::jsonb)
        ON CONFLICT (key) DO UPDATE SET value = site_settings.value || EXCLUDED.value" > /dev/null
check "일반 상품은 구독 불가" \
  "$(code -b "$A" -X POST "$SHOP/subscriptions" -H 'content-type: application/json' \
      -d "{\"productSlug\":\"cup\",\"billingKeyId\":\"$KEY_A_ID\",\"orderer\":$ORDERER}")" "400"
check "남의 카드로는 가입 불가" \
  "$(code -b "$B" -X POST "$SHOP/subscriptions" -H 'content-type: application/json' \
      -d "{\"productSlug\":\"milk\",\"billingKeyId\":\"$KEY_A_ID\",\"orderer\":$ORDERER}")" "404"

SUB="$(curl -s -b "$A" -X POST "$SHOP/subscriptions" -H 'content-type: application/json' \
  -d "{\"productSlug\":\"milk\",\"billingKeyId\":\"$KEY_A_ID\",\"orderer\":$ORDERER}")"
SUB_ID="$(echo "$SUB" | jq_get "['id']")"
ORDER1="$(echo "$SUB" | jq_get "['orderNo']")"
[[ -n "$SUB_ID" ]] && ok "가입 성공" || bad "가입 성공 ($SUB)"
check "청구액 = 주문 총액" "$(echo "$SUB" | jq_get "['total']")" "12000"
check "첫 주문이 결제 완료다" "$(psql_q "SELECT status FROM shop_orders WHERE order_no='$ORDER1'")" "paid"
check "재고 차감" "$(psql_q "SELECT stock FROM shop_products WHERE slug='milk'")" "49"
check "스텁 PG 에 나간 청구 금액" "$(pg_last_charge amount)" "12000"
check "과세 상품이면 면세 금액을 싣지 않는다" "$(pg_last_charge taxFreeAmount)" "None"
contains "회차 멱등키가 PG 로 간다" "$(pg_last_charge idemKey)" "sub-${SUB_ID}-c1"
check "고객 키 짝이 맞는다" "$(pg_last_charge customerKey)" "$CUST_A"
MY="$(curl -s -b "$A" "$SHOP/me/subscriptions")"
contains "내 구독 목록 · 진행 중" "$MY" '"status":"active"'
contains "다음 결제일이 잡혔다" "$MY" '"nextChargeAt":"2'
check "남의 구독 목록에는 없다" "$(curl -s -b "$B" "$SHOP/me/subscriptions" | jq_get "['items'].__len__()")" "0"

echo "── 첫 결제 실패 = 가입 실패 (주문 취소 · 재고 복원 · 구독 없음)"
stub_fail_next 1
FAILSUB_CODE="$(code -b "$A" -X POST "$SHOP/subscriptions" -H 'content-type: application/json' \
  -d "{\"productSlug\":\"milk\",\"billingKeyId\":\"$KEY_A_ID\",\"orderer\":$ORDERER}")"
check "402 로 거절" "$FAILSUB_CODE" "402"
check "재고 복원 (차감된 채 남지 않는다)" "$(psql_q "SELECT stock FROM shop_products WHERE slug='milk'")" "49"
check "구독이 만들어지지 않았다" "$(psql_q "SELECT count(*) FROM shop_subscriptions WHERE user_id=(SELECT id FROM users WHERE email='a@subs.test')")" "1"

echo "── 회차 청구 (스윕)"
BEFORE="$(pg_charge_count)"
contains "결제일 전에는 청구하지 않는다" "$(sweep)" '"due":0'
time_travel "$SUB_ID" "1 hour"
SWEEP1="$(sweep)"
contains "결제일이 되면 청구한다" "$SWEEP1" '"charged":1'
check "청구가 1건 늘었다" "$(pg_charge_count)" "$((BEFORE + 1))"
contains "2회차 멱등키" "$(pg_last_charge idemKey)" "sub-${SUB_ID}-c2"
check "회차 전진" "$(psql_q "SELECT cycle_no FROM shop_subscriptions WHERE id='$SUB_ID'")" "2"
check "2회차 주문도 결제 완료" "$(psql_q "SELECT count(*) FROM shop_orders WHERE user_id=(SELECT id FROM users WHERE email='a@subs.test') AND status='paid'")" "2"
contains "같은 회차를 다시 청구하지 않는다 (스윕 재실행)" "$(sweep)" '"due":0'
check "  희망배송일을 켠 가게의 정기결제 주문에는 희망배송일이 없다" "$(psql_q "SELECT count(*) AS n FROM shop_orders WHERE user_id=(SELECT id FROM users WHERE email='a@subs.test') AND status='paid' AND hope_date IS NULL")" "2"

echo "── 밀린 회차를 몰아 청구하지 않는다"
psql_q "UPDATE shop_subscriptions SET next_charge_at = now() - interval '3 months' WHERE id='$SUB_ID'" >/dev/null
B2="$(pg_charge_count)"
contains "석 달 밀려도 1건" "$(sweep)" '"charged":1'
check "청구는 1건뿐" "$(pg_charge_count)" "$((B2 + 1))"
NEXT_FUTURE="$(psql_q "SELECT (next_charge_at > now()) FROM shop_subscriptions WHERE id='$SUB_ID'")"
check "다음 결제일이 미래다" "$NEXT_FUTURE" "true"

echo "── 청구가 동시에 두 번 돌아도 회차는 한 번만 전진한다"
# 겹치는 길은 흔하다: 관리자의 "지금 청구" 버튼과 10분 주기 작업, 서버 두 대,
# 그리고 부팅할 때마다 하나씩 늘어나던 주기 작업 사슬. 멱등키 덕분에 카드는 한 번만
# 긁히지만, 그 뒤가 문제다 — 두 번째 스윕은 같은 구독을 이미 읽어 두었으므로 회차를
# **한 번 더** 전진시킨다(다음 결제일이 두 주기 뒤로 간다 = 손님이 한 달을 건너뛴다).
# 실제 PG 호출은 1~3초가 걸리므로 그만큼 늦춰 겹침을 확실히 만든다.
time_travel "$SUB_ID" "1 hour"
B_NEXT="$(psql_q "SELECT next_charge_at::text FROM shop_subscriptions WHERE id='$SUB_ID'")"
B_CYCLE="$(psql_q "SELECT cycle_no FROM shop_subscriptions WHERE id='$SUB_ID'")"
B_OK="$(psql_q "SELECT count(*) FROM shop_orders WHERE user_id=(SELECT id FROM users WHERE email='a@subs.test') AND payment_status='paid'")"
stub_delay 1500
sweep > "$TMP/sweep-a.json" & SW_A=$!
sleep 0.3
sweep > "$TMP/sweep-b.json" & SW_B=$!
wait "$SW_A" "$SW_B"
stub_delay 0
check "회차는 한 번만 전진한다" \
  "$(psql_q "SELECT cycle_no FROM shop_subscriptions WHERE id='$SUB_ID'")" "$((B_CYCLE + 1))"
check "다음 결제일도 한 주기만 밀린다 (한 달을 건너뛰지 않는다)" \
  "$(psql_q "SELECT next_charge_at = '$B_NEXT'::timestamptz + CASE interval_unit WHEN 'week' THEN interval '7 days' ELSE interval '1 month' END FROM shop_subscriptions WHERE id='$SUB_ID'")" "true"
check "겹친 쪽을 실패로 세지 않는다 (구독이 멈추지 않는다)" \
  "$(psql_q "SELECT status, fail_count FROM shop_subscriptions WHERE id='$SUB_ID'")" "active|0"
check "결제된 회차 주문이 정확히 하나 늘었다" \
  "$(psql_q "SELECT count(*) FROM shop_orders WHERE user_id=(SELECT id FROM users WHERE email='a@subs.test') AND payment_status='paid'")" "$((B_OK + 1))"
CYC_ORDER="$(psql_q "SELECT order_no FROM shop_subscription_events WHERE subscription_id='$SUB_ID' AND kind='charged' AND cycle_no=$((B_CYCLE + 1))")"
check "그 회차 주문은 결제 완료 상태 그대로 (겹친 쪽이 취소하지 않는다)" \
  "$(psql_q "SELECT payment_status FROM shop_orders WHERE order_no='$CYC_ORDER'")" "paid"
# 가장 중요한 불변식 — 돈이 움직였으면 주문도 결제되어 있어야 한다. 이번 사고는
# 정확히 이것을 깼다: PG 승인 기록(shop_payments.paid)은 있는데 주문은 취소·미결제였고
# 환불도 없었다. 어느 층의 방어가 뚫리더라도 이 줄은 남아야 한다.
check "승인된 결제인데 주문이 결제되지 않은 기록이 없다 (긁혔는데 받을 것이 없는 손님)" \
  "$(psql_q "SELECT count(*) FROM shop_payments p JOIN shop_orders o ON o.id = p.order_id
             WHERE p.status = 'paid' AND o.payment_status <> 'paid'")" "0"

echo "── 청구액이 달라지면 결제하지 않고 멈춘다"
PRODUCT_ID="$(psql_q "SELECT id FROM shop_products WHERE slug='milk'")"
curl -s -b "$CK" -X PUT "$SHOP/admin/products/$PRODUCT_ID" -H 'content-type: application/json' \
  -d '{"slug":"milk","name":"우유 구독","price":15000,"stock":50,"status":"selling","free_shipping":true,"sub_interval":"month"}' >/dev/null
check "정기배송 주기가 수정에도 유지된다" "$(psql_q "SELECT sub_interval FROM shop_products WHERE slug='milk'")" "month"
time_travel "$SUB_ID" "1 hour"
B3="$(pg_charge_count)"
SWEEP_PAUSE="$(sweep)"
contains "멈춘다" "$SWEEP_PAUSE" '"paused":1'
check "PG 청구는 없다 (돈이 움직이지 않았다)" "$(pg_charge_count)" "$B3"
ST="$(curl -s -b "$A" "$SHOP/me/subscriptions")"
contains "중지 상태 · 사유에 금액" "$ST" "12,000"
contains "회차 주문은 취소됐다" "$(psql_q "SELECT status FROM shop_orders WHERE user_id=(SELECT id FROM users WHERE email='a@subs.test') ORDER BY created_at DESC LIMIT 1")" "cancelled"
sleep 1
check "중지 알림 메일 발송" "$(mails_containing '정기배송 중지')" "1"

echo "── 재개 — 가격을 되돌리면 다시 돈다"
curl -s -b "$CK" -X PUT "$SHOP/admin/products/$PRODUCT_ID" -H 'content-type: application/json' \
  -d '{"slug":"milk","name":"우유 구독","price":12000,"stock":50,"status":"selling","free_shipping":true,"sub_interval":"month"}' >/dev/null
contains "재개" "$(curl -s -b "$A" -X POST "$SHOP/me/subscriptions/$SUB_ID/resume" -H 'content-type: application/json' -d '{}')" '"ok":true'
contains "재개 즉시 청구 대상이 된다" "$(sweep)" '"charged":1'
# 가입(1) · 스윕(2) · 밀린 회차(3) · 겹친 청구(4) · 재개(5)
check "회차 5" "$(psql_q "SELECT cycle_no FROM shop_subscriptions WHERE id='$SUB_ID'")" "5"

echo "── 결제 실패: 재시도 → 3연속이면 중지"
stub_fail_next 9
time_travel "$SUB_ID" "1 hour"
contains "1회 실패" "$(sweep)" '"failed":1'
check "실패 카운트 1" "$(psql_q "SELECT fail_count FROM shop_subscriptions WHERE id='$SUB_ID'")" "1"
check "재시도는 하루 뒤 (즉시 재청구하지 않는다)" \
  "$(psql_q "SELECT (next_charge_at > now() + interval '20 hours') FROM shop_subscriptions WHERE id='$SUB_ID'")" "true"
time_travel "$SUB_ID" "1 hour"; sweep >/dev/null
time_travel "$SUB_ID" "1 hour"; sweep >/dev/null
check "3연속 실패 → 중지" "$(psql_q "SELECT status FROM shop_subscriptions WHERE id='$SUB_ID'")" "paused"
sleep 1
# "3회 연속" 은 실패 예고 메일에도 들어간다 — 중지 메일만의 문구로 센다
check "중지 알림 메일 (실패 사유 포함)" "$(mails_containing '연속 실패하여')" "1"
check "실패마다 예고 메일" "$(mails_containing '다시 시도합니다')" "2"
stub_fail_next 0

echo "── 성공은 실패 카운트를 리셋한다"
contains "재개" "$(curl -s -b "$A" -X POST "$SHOP/me/subscriptions/$SUB_ID/resume" -H 'content-type: application/json' -d '{}')" '"ok":true'
contains "청구 성공" "$(sweep)" '"charged":1'
check "실패 카운트 0" "$(psql_q "SELECT fail_count FROM shop_subscriptions WHERE id='$SUB_ID'")" "0"

echo "── 해지 — 항상, 즉시, 조건 없이"
check "남의 구독은 해지 불가" "$(code -b "$B" -X POST "$SHOP/me/subscriptions/$SUB_ID/cancel")" "404"
contains "회원 해지" "$(curl -s -b "$A" -X POST "$SHOP/me/subscriptions/$SUB_ID/cancel")" '"ok":true'
contains "두 번 눌러도 오류가 아니다" "$(curl -s -b "$A" -X POST "$SHOP/me/subscriptions/$SUB_ID/cancel")" '"ok":true'
psql_q "UPDATE shop_subscriptions SET next_charge_at = now() - interval '1 day' WHERE id='$SUB_ID'" >/dev/null
B4="$(pg_charge_count)"
contains "해지 뒤에는 청구 대상이 아니다" "$(sweep)" '"due":0'
check "청구 없음" "$(pg_charge_count)" "$B4"
EV="$(curl -s -b "$A" "$SHOP/me/subscriptions/$SUB_ID/events")"
contains "이벤트 이력에 해지가 남는다" "$EV" "회원 해지"

echo "── 카드 삭제는 그 카드의 구독을 즉시 멈춘다"
CUST_B="$(curl -s -b "$B" -X POST "$SHOP/me/billing-keys/prepare" | jq_get "['customerKey']")"
KEY_B_ID="$(curl -s -b "$B" -X POST "$SHOP/me/billing-keys" -H 'content-type: application/json' \
  -d "{\"provider\":\"toss\",\"authKey\":\"auth-ok-b\",\"customerKey\":\"$CUST_B\"}" | jq_get "['id']")"
SUB_B_ID="$(curl -s -b "$B" -X POST "$SHOP/subscriptions" -H 'content-type: application/json' \
  -d "{\"productSlug\":\"milk\",\"billingKeyId\":\"$KEY_B_ID\",\"orderer\":{\"ordererName\":\"회원b\",\"ordererPhone\":\"010-3333-4444\",\"postcode\":\"04524\",\"address1\":\"서울\"}}" | jq_get "['id']")"
check "남의 카드는 삭제 불가" "$(code -b "$A" -X DELETE "$SHOP/me/billing-keys/$KEY_B_ID")" "404"
contains "카드 삭제 → 구독 1개 중지" \
  "$(curl -s -b "$B" -X DELETE "$SHOP/me/billing-keys/$KEY_B_ID")" '"pausedSubscriptions":1'
check "중지됨" "$(psql_q "SELECT status FROM shop_subscriptions WHERE id='$SUB_B_ID'")" "paused"
check "삭제된 카드로는 재개 불가" \
  "$(code -b "$B" -X POST "$SHOP/me/subscriptions/$SUB_B_ID/resume" -H 'content-type: application/json' -d '{}')" "400"
CUST_B2="$(curl -s -b "$B" -X POST "$SHOP/me/billing-keys/prepare" | jq_get "['customerKey']")"
KEY_B2_ID="$(curl -s -b "$B" -X POST "$SHOP/me/billing-keys" -H 'content-type: application/json' \
  -d "{\"provider\":\"toss\",\"authKey\":\"auth-ok-b2\",\"customerKey\":\"$CUST_B2\"}" | jq_get "['id']")"
contains "새 카드로 재개" "$(curl -s -b "$B" -X POST "$SHOP/me/subscriptions/$SUB_B_ID/resume" \
  -H 'content-type: application/json' -d "{\"billingKeyId\":\"$KEY_B2_ID\"}")" '"ok":true'
contains "새 카드로 청구된다" "$(sweep)" '"charged":1'
check "새 고객 키가 PG 로 갔다" "$(pg_last_charge customerKey)" "$CUST_B2"

echo "── 관리자"
ADM="$(curl -s -b "$CK" "$SHOP/admin/subscriptions")"
contains "관리자 목록 (회원 이메일)" "$ADM" "b@subs.test"
contains "관리자 해지" "$(curl -s -b "$CK" -X DELETE "$SHOP/admin/subscriptions/$SUB_B_ID")" '"ok":true'
check "해지됨" "$(psql_q "SELECT status FROM shop_subscriptions WHERE id='$SUB_B_ID'")" "cancelled"
check "비관리자는 목록 불가" "$(code -b "$A" "$SHOP/admin/subscriptions")" "403"
check "관리 화면 등록" "$(curl -s -b "$CK" "$API/api/admin/nav" | python3 -c "
import sys,json
d=json.load(sys.stdin)
print(any(r['name']=='subscriptions' for r in d['resources']))")" "True"

echo "── 신청 화면이 보여 줄 금액 (보여 준 금액과 빠져나가는 금액이 같은가)"
#
# 가입은 등급 할인·쿠폰·포인트를 얹지 않는다(청구액을 고정해야 하므로).
# 그런데 신청 화면이 일반 견적(`POST /quote`)으로 금액을 보여 주면, 등급이 있는
# 회원은 **할인된 금액을 보고 정가를 청구당한다.** 그래서 가입 전용 견적이 있다.
SQ="$(curl -s -X POST "$SHOP/subscriptions/quote" -H 'content-type: application/json' \
  -d '{"productSlug":"milk","quantity":2}')"
contains "가입 견적: 상품 금액" "$SQ" '"subtotal":24000'
contains "가입 견적: 주기를 함께 준다" "$SQ" '"interval":"month"'
check "정기배송이 아닌 상품은 견적도 거절" \
  "$(code -X POST "$SHOP/subscriptions/quote" -H 'content-type: application/json' -d '{"productSlug":"cup","quantity":1}')" "400"
check "없는 상품은 404" \
  "$(code -X POST "$SHOP/subscriptions/quote" -H 'content-type: application/json' -d '{"productSlug":"nope","quantity":1}')" "404"

curl -s -b "$CK" -X POST "$SHOP/admin/grades" -H 'content-type: application/json' \
  -d '{"name":"골드","min_amount":0,"discount_rate":10}' >/dev/null
curl -s -b "$CK" -X POST "$SHOP/admin/grades/recompute" >/dev/null
GRADE_A="$(psql_q "SELECT g.name FROM shop_user_grades ug JOIN shop_grades g ON g.id=ug.grade_id JOIN users u ON u.id=ug.user_id WHERE u.email='a@subs.test'")"
check "회원 a 에게 10% 할인 등급이 붙었다" "$GRADE_A" "골드"
MILK_ID="$(psql_q "SELECT id FROM shop_products WHERE slug='milk'")"
printf '{"items":[{"productId":"%s","quantity":2}]}' "$MILK_ID" > "$TMP/gq.json"
contains "일반 견적은 등급 할인을 얹는다 (그래서 이것을 쓰면 안 된다)" \
  "$(curl -s -b "$A" -X POST "$SHOP/quote" -H 'content-type: application/json' --data-binary "@$TMP/gq.json")" '"gradeDiscount":2400'
contains "가입 견적은 등급 할인을 얹지 않는다" \
  "$(curl -s -b "$A" -X POST "$SHOP/subscriptions/quote" -H 'content-type: application/json' \
      -d '{"productSlug":"milk","quantity":2}')" '"total":24000'
GSUB="$(curl -s -b "$A" -X POST "$SHOP/subscriptions" -H 'content-type: application/json' \
  -d "{\"productSlug\":\"milk\",\"quantity\":2,\"billingKeyId\":\"$KEY_A_ID\",\"orderer\":$ORDERER}")"
GSUB_ID="$(echo "$GSUB" | jq_get "['id']")"
check "실제로 빠져나간 금액이 가입 견적과 같다" \
  "$(psql_q "SELECT agreed_total FROM shop_subscriptions WHERE id='$GSUB_ID'")" "24000"
check "PG 로 간 청구액도 같다" "$(pg_last_charge amount)" "24000"
curl -s -b "$A" -X POST "$SHOP/me/subscriptions/$GSUB_ID/cancel" >/dev/null

echo "── 면세 상품의 정기배송은 청구에 면세 금액을 싣는다 (복합과세)"
# 일반 결제와 같은 정의(orderTaxFreeSql)로 PG 에 알린다 — 없으면 PG 는 전부 과세로 기록한다
curl -s -b "$CK" -X POST "$SHOP/admin/products" -H 'content-type: application/json' \
  -d '{"slug":"paper","name":"신문 구독","price":9000,"stock":50,"status":"selling","free_shipping":true,"sub_interval":"month","tax_free":true}' >/dev/null
printf '{"productSlug":"paper","billingKeyId":"%s","orderer":%s}' "$KEY_A_ID" "$ORDERER" > "$TMP/paper.json"
PAPER="$(curl -s -b "$A" -X POST "$SHOP/subscriptions" -H 'content-type: application/json' --data-binary "@$TMP/paper.json")"
PAPER_ID="$(echo "$PAPER" | jq_get "['id']")"
[[ -n "$PAPER_ID" ]] && ok "면세 상품 가입" || bad "면세 상품 가입 (${PAPER:0:200})"
check "PG 로 간 청구 · 면세 금액" "$(pg_last_charge amount)|$(pg_last_charge taxFreeAmount)" "9000|9000"
check "결제 기록에 PG 가 기록한 면세 금액" \
  "$(psql_q "SELECT p.tax_free_amount FROM shop_payments p JOIN shop_orders o ON o.id=p.order_id WHERE o.order_no='$(echo "$PAPER" | jq_get "['orderNo']")' AND p.status='paid'")" "9000"
curl -s -b "$A" -X POST "$SHOP/me/subscriptions/$PAPER_ID/cancel" >/dev/null

echo "── PG 가 닿지 않을 때 손님에게 무엇을 보여주는가"
#
# PG 가 준 실패 이유는 그대로 402 의 문장이 되어 손님에게 갔다. 결제 서버가
# 닿지 않으면 그 자리에 `TypeError: fetch failed` 가 떴다 — 손님은 자기가 무엇을
# 해야 하는지 알 수 없고(카드 문제인가? 다시 눌러야 하나?), 우리는 서버 사정을
# 밖으로 흘린다. 자세한 이유는 **기록에** 남고, 손님은 할 수 있는 일을 듣는다.
kill "$PG_PID" 2>/dev/null || true; wait "$PG_PID" 2>/dev/null || true
DOWN="$(curl -s -b "$A" -X POST "$SHOP/subscriptions" -H 'content-type: application/json' \
  -d "{\"productSlug\":\"milk\",\"billingKeyId\":\"$KEY_A_ID\",\"orderer\":$ORDERER}")"
absent   "내부 오류를 손님에게 보여주지 않는다" "$DOWN" "fetch failed"
absent   "라이브러리 이름도 흘리지 않는다" "$DOWN" "TypeError"
absent   "서버 주소도 흘리지 않는다" "$DOWN" "127.0.0.1"
contains "손님이 할 수 있는 일을 알려준다" "$DOWN" "다시 시도"
contains "기록에는 자세한 이유가 남는다 (운영자가 원인을 알아야 한다)" \
  "$(psql_q "SELECT failure_reason FROM shop_payments WHERE status='failed' ORDER BY created_at DESC LIMIT 1")" "fetch failed"
check "구독이 만들어지지 않았다" \
  "$(psql_q "SELECT count(*) FROM shop_subscriptions WHERE status='active' AND product_name='우유 구독'")" "0"

# 스텁을 **같은 포트로** 되살린다 (BRICK_TOSS_API_BASE 는 프로세스 시작 때 고정된다).
# 옆 포트로 비키면 API 는 계속 빈 포트를 두드린다 — restart_stub 이 그것을 막는다.
PG_PID="$(restart_stub scripts/pg-stub.mjs "$PG_PORT" "$TMP/pg2.log" --out "$PGLOG")" \
  || { bad "PG 스텁 재시작 실패"; exit 1; }

# 되살린 스텁은 빌링키를 기억하지 못한다(메모리에 있다) — 카드를 다시 등록한다
CUST_A2="$(curl -s -b "$A" -X POST "$SHOP/me/billing-keys/prepare" | jq_get "['customerKey']")"
KEY_A2_ID="$(curl -s -b "$A" -X POST "$SHOP/me/billing-keys" -H 'content-type: application/json' \
  -d "{\"provider\":\"toss\",\"authKey\":\"auth-ok-a2\",\"customerKey\":\"$CUST_A2\"}" | jq_get "['id']")"

# PG 가 **손님이 고칠 수 있는 사유**를 주면 그대로 전한다 — 뭉뚱그리면 정보가 사라진다
stub_fail_next 1
DECLINED="$(curl -s -b "$A" -X POST "$SHOP/subscriptions" -H 'content-type: application/json' \
  -d "{\"productSlug\":\"milk\",\"billingKeyId\":\"$KEY_A2_ID\",\"orderer\":$ORDERER}")"
contains "카드 거절 사유는 그대로 보여준다" "$DECLINED" "한도 초과"

echo
echo "결과: ${PASS}개 통과, ${FAIL}개 실패"
# 실측을 남긴다(설정됐을 때만) — README 의 표가 실제와 같은지 CI 가 대조한다.
# 표의 숫자는 조용히 썩는다: 단언을 더해도 아무도 그 줄을 고치지 않는다.
[[ -n "${BRICK_SMOKE_LOG:-}" ]] && echo "$(basename "${BASH_SOURCE[0]}") ${PASS} ${FAIL}" >> "$BRICK_SMOKE_LOG"
[[ $FAIL -eq 0 ]] || { echo; echo "── 서버 로그 ──"; tail -40 "$TMP/api.log"; exit 1; }
