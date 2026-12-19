#!/usr/bin/env bash
#
# brick-shop 커머스 E2E 스모크 테스트.
#
# 커머스는 틀리면 돈이 새는 영역이므로 다음을 반드시 검증한다:
#   - 가격 조작 방어 (클라이언트 금액을 신뢰하지 않는가)
#   - 재고 동시성 (초과판매가 없는가)
#   - 취소/환불 시 재고 복원
#   - 주문 상태 전이 규칙
#
# 사용법: DATABASE_URL=postgresql://... bash scripts/smoke-shop.sh
set -euo pipefail

ROOT="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
# shellcheck source=scripts/lib-smoke.sh
source "$ROOT/scripts/lib-smoke.sh"
API_PORT="${BRICK_API_PORT:-3001}"
API="http://127.0.0.1:${API_PORT}"
SHOP="$API/api/plugins/brick-shop"
TMP="$(mktemp -d)"
CK="$TMP/cookies.txt"
PASS=0; FAIL=0

cleanup() { [[ -n "${API_PID:-}" ]] && kill "$API_PID" 2>/dev/null || true; rm -rf "$TMP"; }
trap cleanup EXIT

ok()  { PASS=$((PASS+1)); echo "  ✅ $1"; }
# CI(GitHub Actions)에서는 실패한 단언을 주석(::error::)으로도 남긴다 — 로그를 못 보는 계정도 어느 단언이 깨졌는지 볼 수 있다
bad() { FAIL=$((FAIL+1)); echo "  ❌ $1"; [[ -z "${GITHUB_ACTIONS:-}" ]] || { local m="${1//$'\n'/ }"; echo "::error title=${0##*/}::${m:0:400}"; }; }
check()    { [[ "$2" == "$3" ]] && ok "$1" || bad "$1 (기대 $3, 실제 $2)"; }
contains() { [[ "$2" == *"$3"* ]] && ok "$1" || bad "$1 (\"$3\" 없음: ${2:0:140})"; }
absent()   { [[ "$2" != *"$3"* ]] && ok "$1" || bad "$1 (\"$3\" 가 있음)"; }
# DB 를 직접 보거나 고칠 때 쓴다 (읽는 쪽을 보는 시험에서 설정을 짧게 하기 위해)
code()     { curl -s -o /dev/null -w "%{http_code}" "$@"; }
jq_get()   { python3 -c "import sys,json;d=json.load(sys.stdin);print(d$1)" 2>/dev/null || echo ""; }

echo "▶ brick-shop 커머스 스모크 테스트"

# 매번 빈 DB에서 시작한다 — 스모크 테스트는 "설치 전" 상태를 전제로 한다.
# (로컬 반복 실행 시 이전 데이터가 남아 실패하는 것을 막는다)
if [[ "${BRICK_SMOKE_KEEP_DB:-}" != "1" ]]; then
  node "$ROOT/scripts/reset-test-db.mjs" || exit 1
fi


export BRICK_PLUGINS_DIR="$ROOT/plugins"
export BRICK_THEMES_DIR="$ROOT/themes"
export BRICK_UPLOADS_DIR="$TMP/uploads"
export BRICK_MIGRATIONS_DIR="$ROOT/packages/database/migrations"
export BRICK_SECRET="${BRICK_SECRET:-smoke-shop-secret-value}"
# 후기 작성자를 회원으로 등록해야 하므로 캡차는 끈다 (캡차 자체는 보안 스모크가 검증)
export BRICK_CAPTCHA=off

node "$ROOT/apps/api/dist/main.js" > "$TMP/api.log" 2>&1 &
API_PID=$!
for i in $(seq 1 60); do
  curl -fsS "$API/readyz" >/dev/null 2>&1 && break
  kill -0 "$API_PID" 2>/dev/null || { echo "서버 종료:"; cat "$TMP/api.log"; exit 1; }
  sleep 1
done
# 우리가 띄운 서버와 이야기하는지 확인한다 (scripts/lib-smoke.sh 의 설명 참고)
assert_own_api "$API_PID" "$API_PORT" "$TMP/api.log"

# ── 준비: 설치 · 로그인 · 플러그인 활성화 ──────────────
if [[ "$(curl -s "$API/api/install/status")" == *not_installed* ]]; then
  curl -s -X POST "$API/api/install" -H 'content-type: application/json' \
    -d '{"siteName":"Shop","adminEmail":"admin@shop.test","adminPassword":"shoppass123"}' >/dev/null
fi
curl -s -c "$CK" -X POST "$API/api/auth/login" -H 'content-type: application/json' \
  -d '{"email":"admin@shop.test","password":"shoppass123"}' >/dev/null
contains "쇼핑몰 플러그인 활성화" \
  "$(curl -s -b "$CK" -X POST "$API/api/plugins/brick-shop/activate")" '"ok":true'

echo "── 관리자 리소스 자동 등록"
NAV="$(curl -s -b "$CK" "$API/api/admin/nav")"
contains "주문 리소스" "$NAV" '"name":"orders"'
contains "상품 리소스" "$NAV" '"name":"products"'
contains "쿠폰 리소스" "$NAV" '"name":"coupons"'
contains "리소스 스키마 조회" \
  "$(curl -s -b "$CK" "$API/api/admin/resources/brick-shop/products")" '"basePath":"/admin/products"'

echo "── 상품"
PID="$(curl -s -b "$CK" -X POST "$SHOP/admin/products" -H 'content-type: application/json' \
  -d '{"slug":"smoke-item","name":"스모크 상품","price":20000,"list_price":25000,"stock":3,"status":"selling"}' \
  | jq_get "['id']")"
[[ -n "$PID" ]] && ok "상품 등록" || bad "상품 등록"
check "slug 중복 차단" \
  "$(code -b "$CK" -X POST "$SHOP/admin/products" -H 'content-type: application/json' \
      -d '{"slug":"smoke-item","name":"중복","price":100,"status":"selling"}')" "409"
check "음수 가격 차단" \
  "$(code -b "$CK" -X POST "$SHOP/admin/products" -H 'content-type: application/json' \
      -d '{"slug":"neg","name":"음수","price":-1,"status":"selling"}')" "400"
check "비관리자 상품 등록 차단" \
  "$(code -X POST "$SHOP/admin/products" -H 'content-type: application/json' \
      -d '{"slug":"x","name":"x","price":100}')" "403"
contains "공개 상품 목록" "$(curl -s "$SHOP/products")" "스모크 상품"
contains "상품 상세(조회수 증가)" "$(curl -s "$SHOP/products/smoke-item")" '"view_count"'

echo "── 금액 계산 (서버 재계산)"
printf '{"items":[{"productId":"%s","quantity":2}]}' "$PID" > "$TMP/q2.json"
Q="$(curl -s -X POST "$SHOP/quote" -H 'content-type: application/json' --data-binary "@$TMP/q2.json")"
contains "상품금액 40000" "$Q" '"subtotal":40000'
contains "배송비 3000" "$Q" '"shippingFee":3000'
# 무료배송 기준(50000) 초과
printf '{"items":[{"productId":"%s","quantity":3}]}' "$PID" > "$TMP/q3.json"
Q3="$(curl -s -X POST "$SHOP/quote" -H 'content-type: application/json' --data-binary "@$TMP/q3.json")"
contains "기준 초과 시 무료배송" "$Q3" '"shippingFee":0'

echo "── 쿠폰"
curl -s -b "$CK" -X POST "$SHOP/admin/coupons" -H 'content-type: application/json' \
  -d '{"code":"smoke10","name":"10%","discount_type":"percent","discount_value":10,"max_discount":3000}' >/dev/null
printf '{"items":[{"productId":"%s","quantity":2}],"couponCode":"smoke10"}' "$PID" > "$TMP/qc.json"
contains "정률 할인 상한 적용(4000→3000)" \
  "$(curl -s -X POST "$SHOP/quote" -H 'content-type: application/json' --data-binary "@$TMP/qc.json")" '"discount":3000'
printf '{"items":[{"productId":"%s","quantity":1}],"couponCode":"NOPE"}' "$PID" > "$TMP/qn.json"
check "없는 쿠폰 차단" \
  "$(code -X POST "$SHOP/quote" -H 'content-type: application/json' --data-binary "@$TMP/qn.json")" "400"
check "100% 초과 정률 쿠폰 차단" \
  "$(code -b "$CK" -X POST "$SHOP/admin/coupons" -H 'content-type: application/json' \
      -d '{"code":"bad999","name":"x","discount_type":"percent","discount_value":999}')" "400"

echo "── 장바구니 (비회원)"
printf '{"productId":"%s","quantity":1}' "$PID" > "$TMP/c1.json"
CART="$(curl -s -X POST "$SHOP/cart" -H 'content-type: application/json' --data-binary "@$TMP/c1.json")"
GT="$(echo "$CART" | jq_get "['guestToken']")"
[[ -n "$GT" ]] && ok "비회원 토큰 발급" || bad "비회원 토큰 발급"
printf '{"productId":"%s","quantity":1,"guestToken":"%s"}' "$PID" "$GT" > "$TMP/c2.json"
curl -s -X POST "$SHOP/cart" -H 'content-type: application/json' --data-binary "@$TMP/c2.json" >/dev/null
contains "같은 상품 수량 합산" "$(curl -s "$SHOP/cart?guest=$GT")" '"quantity":2'

echo "── 재고 동시성 (핵심)"
# 재고 3개에 동시 주문 6건 → 정확히 3건만 성공해야 한다
ORDER_BODY_FILE="$TMP/order-body.json"
PIDS=()
for i in $(seq 1 6); do
  printf '{"items":[{"productId":"%s","quantity":1}],"orderer":{"ordererName":"손님%s","ordererPhone":"010-1111-2222","postcode":"06236","address1":"서울시"}}' "$PID" "$i" > "$ORDER_BODY_FILE.$i"
  curl -s -X POST "$SHOP/orders" -H 'content-type: application/json' \
    --data-binary "@$ORDER_BODY_FILE.$i" -o "$TMP/o$i.json" &
  PIDS+=($!)
done
# API 서버도 백그라운드 작업이므로 bare `wait` 는 영원히 멈춘다 — curl PID만 기다린다
for pid in "${PIDS[@]}"; do wait "$pid" || true; done
# grep 은 매칭이 없으면 1을 반환한다 — pipefail 아래에서 스크립트가 죽어
# "0건 성공"이라는 회귀를 보고하지 못하고 조용히 중단된다
SUCCESS="$( { grep -l orderNo "$TMP"/o*.json 2>/dev/null | wc -l | tr -d ' '; } || true )"
check "동시 주문 6건 중 3건만 성공 (초과판매 없음)" "$SUCCESS" "3"
# 문구는 **경쟁 결과에 따라 갈린다**: 재고가 남은 것을 보고 밀린 주문은 "재고가 N개만
# 남았습니다", 이미 0이 된 뒤에 도착한 주문은 "품절되었습니다". 둘 다 맞는 말이므로 어느
# 쪽이든 통과시킨다 — 하나만 못박으면 타이밍에 따라 CI 가 붉어진다(실제로 그랬다).
FAILMSG="$(cat "$TMP"/o*.json)"
{ [[ "$FAILMSG" == *"재고가"* || "$FAILMSG" == *"품절"* ]]; } \
  && ok "실패는 명확한 재고 메시지" || bad "실패는 명확한 재고 메시지 (${FAILMSG:0:160})"
contains "주문번호 중복 없음(시퀀스)" "$(curl -s -b "$CK" "$SHOP/admin/orders")" '"total":3'

echo "── 관리자 대시보드 — 오늘의 사이트 (registerDashboardCard)"
DASH="$(curl -s -b "$CK" "$API/api/admin/dashboard")"
contains "오늘 주문 카드" "$DASH" '"title":"오늘 주문"'
contains "오늘 주문 3건" "$DASH" '"value":3'
# 오늘 숫자는 어제와 나란히 놓을 때만 뜻이 생긴다. 입금대기는 "처리 대기" 카드가 말한다 —
# 두 카드가 같은 숫자를 말하면 하나는 자리만 차지한다
contains "어제와 견주는 부가문구 (ctx.t)" "$DASH" "어제 0건"
# 카드만 본다 — 대시보드 판(주문 흐름)에는 "입금대기" 칸이 있다. 판은 흐름을, 카드는 숫자를 말한다
absent "입금대기를 두 카드가 말하지 않는다" "$(echo "$DASH" | /usr/bin/python3 -c "import sys,json;print(json.dumps(json.load(sys.stdin)['cards'], ensure_ascii=False))")" "입금대기"
contains "코어 회원 통계" "$DASH" '"members":'
contains "카드는 관리 화면으로 연결" "$DASH" '"link":"/admin/x/brick-shop/orders"'
check "비로그인은 대시보드 불가" "$(code "$API/api/admin/dashboard")" "401"

# 정보가 아니라 **할 일**이 보여야 한다 — 운영자는 밀린 일을 처리하러 관리자를 연다
contains "처리 대기 카드" "$DASH" '"title":"처리 대기"'
contains "입금 확인이 할 일에 잡힌다" "$DASH" "입금 확인 3"
# 이 시점에는 결제된 주문이 없다 — 없는 항목은 문구에 넣지 않는다(0을 늘어놓으면 소음이다)
absent "0 인 항목은 문구에 없다" "$DASH" "발송 0"

echo "── 주문 일괄 처리 (열두 건이면 열두 번 폼을 열어야 했다)"
# 이 절은 주문 상태를 바꾼다 — **자기 상품과 자기 주문**을 만들어 쓴다. 앞 절이 만든
# 주문을 빌려 쓰면 뒷 절("잘못된 전이 차단" 등)이 이미 배송중인 주문을 보게 되어 깨진다
# (실제로 그랬다). 스모크는 순서 의존적이므로 상태를 바꾸는 검사는 자기 것만 만진다.
printf '{"slug":"bulk-item","name":"일괄 상품","price":5000,"stock":50,"status":"selling"}' > "$TMP/bp.json"
curl -s -b "$CK" -X POST "$SHOP/admin/products" -H 'content-type: application/json' --data-binary "@$TMP/bp.json" -o /dev/null
BULK_PID="$(psql_q "SELECT id FROM shop_products WHERE slug = 'bulk-item'")"
BULK_IDS="$(/usr/bin/python3 -c "
import json, subprocess, sys
ids = []
for i in range(3):
    body = json.dumps({
        'items': [{'productId': sys.argv[1], 'quantity': 1}],
        'orderer': {'ordererName': f'일괄손님{i}', 'ordererPhone': '010-9999-8888',
                    'postcode': '06236', 'address1': '서울'},
    })
    out = subprocess.run(['curl', '-s', '-X', 'POST', sys.argv[2] + '/orders',
                          '-H', 'content-type: application/json', '-d', body],
                         capture_output=True, text=True).stdout
    ids.append(json.loads(out)['id'])
print(json.dumps(ids))
" "$BULK_PID" "$SHOP")"
BULK_N="$(echo "$BULK_IDS" | /usr/bin/python3 -c "import sys,json;print(len(json.load(sys.stdin)))")"
check "일괄 시험용 주문 3건" "$BULK_N" "3"
printf '{"action":"mark-paid","ids":%s}' "$BULK_IDS" > "$TMP/bulk.json"
BULK_RES="$(curl -s -b "$CK" -X POST "$SHOP/admin/orders/bulk" -H 'content-type: application/json' --data-binary "@$TMP/bulk.json")"
contains "일괄 입금 확인이 처리 건수를 알려준다" "$BULK_RES" "\"affected\":${BULK_N}"
check "실제로 결제완료가 되었다" "$(psql_q "SELECT count(*) FROM shop_orders o JOIN shop_order_items i ON i.order_id = o.id WHERE i.product_id = '$BULK_PID'::uuid AND o.status = 'paid'")" "$BULK_N"
# 멱등 — 두 번 눌러도 "0건"이라고 하지 않는다
contains "다시 눌러도 같은 건수" "$(curl -s -b "$CK" -X POST "$SHOP/admin/orders/bulk" -H 'content-type: application/json' --data-binary "@$TMP/bulk.json")" "\"affected\":${BULK_N}"
# 발송 처리 — 결제완료 → 배송중은 준비중을 거쳐야 하는데, 운영자에게 두 번 누르게 하지 않는다
BULK_RES2="$(curl -s -b "$CK" -X POST "$SHOP/admin/orders/bulk" -H 'content-type: application/json' -d "$(printf '{"action":"mark-shipped","ids":%s}' "$BULK_IDS")")"
contains "일괄 발송 처리 (준비중을 거쳐 간다)" "$BULK_RES2" "\"affected\":${BULK_N}"
check "배송중이 되었다" "$(psql_q "SELECT count(*) FROM shop_orders o JOIN shop_order_items i ON i.order_id = o.id WHERE i.product_id = '$BULK_PID'::uuid AND o.status = 'shipped'")" "$BULK_N"
# 이력에는 거쳐 간 단계가 사실대로 남는다 (준비중 + 배송중)
FIRST_BULK_ID="$(echo "$BULK_IDS" | /usr/bin/python3 -c "import sys,json;print(json.load(sys.stdin)[0])")"
check "이력에 준비중도 남는다" "$(psql_q "SELECT count(*) FROM shop_order_events WHERE order_id = '$FIRST_BULK_ID' AND to_status = 'preparing'")" "1"
# 전이할 수 없는 건은 건너뛰고 나머지를 막지 않는다 (배송중 → 결제완료는 불가)
SKIP_RES="$(curl -s -b "$CK" -X POST "$SHOP/admin/orders/bulk" -H 'content-type: application/json' -d "$(printf '{"action":"mark-paid","ids":%s}' "$BULK_IDS")")"
contains "전이 불가는 건너뛴다" "$SKIP_RES" "\"skipped\":${BULK_N}"
contains "건너뛰어도 오류가 아니다" "$SKIP_RES" '"ok":true'
# 위험한 것은 일괄로 주지 않는다 — 취소·환불은 재고·포인트를 되돌리고 복구할 수 없다
# 위험한 것은 일괄로 주지 않는다 — 취소·환불은 재고·포인트를 되돌리고 복구할 수 없다
ORDER_BULK="$(curl -s -b "$CK" "$API/api/admin/resources/brick-shop/orders" | /usr/bin/python3 -c "
import sys, json
print(json.dumps(json.load(sys.stdin).get('bulkActions', []), ensure_ascii=False))
")"
contains "발송 처리가 일괄 작업에 있다" "$ORDER_BULK" '"mark-shipped"'
absent "취소는 일괄 작업에 없다" "$ORDER_BULK" "cancel"
absent "환불도 일괄 작업에 없다" "$ORDER_BULK" "refund"
check "선택이 없으면 거부" "$(code -b "$CK" -X POST "$SHOP/admin/orders/bulk" -H 'content-type: application/json' -d '{"action":"mark-paid","ids":[]}')" "400"
check "모르는 작업은 거부" "$(code -b "$CK" -X POST "$SHOP/admin/orders/bulk" -H 'content-type: application/json' -d "$(printf '{"action":"drop-all","ids":%s}' "$BULK_IDS")")" "400"
check "비관리자는 일괄 처리 불가" "$(code -X POST "$SHOP/admin/orders/bulk" -H 'content-type: application/json' -d '{"action":"mark-paid","ids":["00000000-0000-0000-0000-000000000000"]}')" "403"

echo "── 송장번호 일괄 입력 (택배사 목록을 그대로 붙여넣는다)"
# 새 주문 두 건을 만들어 입금 확인까지 해 둔다 (발송 직전 상태)
TRK_IDS="$(/usr/bin/python3 -c "
import json, subprocess, sys
ids = []
for i in range(2):
    body = json.dumps({
        'items': [{'productId': sys.argv[1], 'quantity': 1}],
        'orderer': {'ordererName': f'송장손님{i}', 'ordererPhone': '010-7777-6666',
                    'postcode': '06236', 'address1': '서울'},
    })
    out = subprocess.run(['curl', '-s', '-X', 'POST', sys.argv[2] + '/orders',
                          '-H', 'content-type: application/json', '-d', body],
                         capture_output=True, text=True).stdout
    ids.append(json.loads(out)['id'])
print(json.dumps(ids))
" "$BULK_PID" "$SHOP")"
curl -s -b "$CK" -X POST "$SHOP/admin/orders/bulk" -H 'content-type: application/json' \
  -d "$(printf '{"action":"mark-paid","ids":%s}' "$TRK_IDS")" -o /dev/null
# 주문번호를 읽어 택배사 파일 흉내를 만든다 — 쉼표·탭·공백을 섞어 넣는다
TRK_TEXT="$(/usr/bin/python3 -c "
import json, subprocess, sys
ids = json.loads(sys.argv[1])
out = subprocess.run(['curl', '-s', '-b', sys.argv[3], sys.argv[2] + '/admin/orders'],
                     capture_output=True, text=True).stdout
byid = {o['id']: o['order_no'] for o in json.loads(out)['items']}
seps = [', ', '\t']
lines = [byid[i] + seps[n % 2] + f'99900{n}' for n, i in enumerate(ids)]
lines.append('20000101-999999, 없는주문송장')   # 선택 밖의 주문번호가 섞여 있어도 무해해야 한다
print('\n'.join(lines))
" "$TRK_IDS" "$SHOP" "$CK")"
printf '{"action":"set-tracking","ids":%s,"params":{"tracking":%s}}' \
  "$TRK_IDS" "$(/usr/bin/python3 -c "import json,sys;print(json.dumps(sys.argv[1]))" "$TRK_TEXT")" > "$TMP/trk.json"
TRK_RES="$(curl -s -b "$CK" -X POST "$SHOP/admin/orders/bulk" -H 'content-type: application/json' --data-binary "@$TMP/trk.json")"
contains "두 건에 송장이 들어갔다" "$TRK_RES" '"affected":2'
TRK_FIRST="$(echo "$TRK_IDS" | /usr/bin/python3 -c "import sys,json;print(json.load(sys.stdin)[0])")"
check "송장번호가 저장됐다" "$(psql_q "SELECT tracking_no FROM shop_orders WHERE id = '$TRK_FIRST'::uuid")" "999000"
check "발송까지 함께 넘어갔다" "$(psql_q "SELECT status FROM shop_orders WHERE id = '$TRK_FIRST'::uuid")" "shipped"
# 탭으로 구분한 줄도 받는다 (택배사마다 파일 모양이 다르다)
TRK_SECOND="$(echo "$TRK_IDS" | /usr/bin/python3 -c "import sys,json;print(json.load(sys.stdin)[1])")"
check "탭 구분도 읽는다" "$(psql_q "SELECT tracking_no FROM shop_orders WHERE id = '$TRK_SECOND'::uuid")" "999001"
# 선택 밖의 주문번호가 섞여 있어도 다른 주문을 건드리지 않는다
check "선택 밖 주문번호는 무시" "$(psql_q "SELECT count(*) FROM shop_orders WHERE tracking_no = '없는주문송장'")" "0"
# 목록에 없는 선택은 건너뛴다 (송장을 못 받은 주문)
SKIP_TRK="$(curl -s -b "$CK" -X POST "$SHOP/admin/orders/bulk" -H 'content-type: application/json' \
  -d "$(printf '{"action":"set-tracking","ids":%s,"params":{"tracking":"20000101-000001, 111"}}' "$TRK_IDS")")"
contains "송장을 못 받은 주문은 건너뛴다" "$SKIP_TRK" '"skipped":2'
check "빈 입력은 거부" "$(code -b "$CK" -X POST "$SHOP/admin/orders/bulk" -H 'content-type: application/json' -d "$(printf '{"action":"set-tracking","ids":%s,"params":{"tracking":"   "}}' "$TRK_IDS")")" "400"
# 화면이 붙여넣는 칸을 그릴 수 있어야 한다 (선택지가 아니라 자유 입력).
# 문자열로 찾지 않는다 — json.dumps 의 공백 유무에 검사가 걸린다(실제로 걸렸다)
TRK_INPUT_TYPE="$(echo "$ORDER_BULK" | /usr/bin/python3 -c "
import sys, json
for a in json.load(sys.stdin):
    if a.get('code') == 'set-tracking': print((a.get('input') or {}).get('type', ''))
")"
check "송장 작업은 붙여넣는 입력" "$TRK_INPUT_TYPE" "textarea"

echo "── 목록 좁히기 (대시보드가 보낸 그 건들만 보여야 한다)"
ALL_N="$(curl -s -b "$CK" "$SHOP/admin/orders" | jq_get "['total']")"
SHIPPED_N="$(curl -s -b "$CK" "$SHOP/admin/orders?status=shipped" | jq_get "['total']")"
PENDING_N="$(curl -s -b "$CK" "$SHOP/admin/orders?status=pending" | jq_get "['total']")"
[[ "$SHIPPED_N" -gt 0 && "$SHIPPED_N" -lt "$ALL_N" ]] \
  && ok "상태로 좁힌다 (전체 ${ALL_N} → 배송중 ${SHIPPED_N})" || bad "상태로 좁힌다 (전체 ${ALL_N}, 배송중 ${SHIPPED_N})"
# total 과 items 가 같은 조건을 써야 한다 — 다르면 "37건"이라 표시하고 20건만 보여준다
ITEMS_N="$(curl -s -b "$CK" "$SHOP/admin/orders?status=shipped" | /usr/bin/python3 -c "import sys,json;print(len(json.load(sys.stdin)['items']))")"
check "총 개수와 목록이 같은 조건" "$ITEMS_N" "$SHIPPED_N"
ONLY_SHIPPED="$(curl -s -b "$CK" "$SHOP/admin/orders?status=shipped" | /usr/bin/python3 -c "
import sys, json
print('yes' if all(o['status'] == 'shipped' for o in json.load(sys.stdin)['items']) else 'no')")"
check "걸러진 것만 나온다" "$ONLY_SHIPPED" "yes"
# 모르는 값은 전체 (쿼리스트링을 그대로 믿지 않는다)
check "모르는 상태는 전체" "$(curl -s -b "$CK" "$SHOP/admin/orders?status=../etc" | jq_get "['total']")" "$ALL_N"
# 상품 목록도 좁힌다
PROD_ALL="$(curl -s -b "$CK" "$SHOP/admin/products" | jq_get "['total']")"
PROD_SELL="$(curl -s -b "$CK" "$SHOP/admin/products?status=selling" | jq_get "['total']")"
[[ "$PROD_SELL" -le "$PROD_ALL" && "$PROD_SELL" -gt 0 ]] && ok "상품도 상태로 좁힌다" || bad "상품도 상태로 좁힌다 ($PROD_SELL / $PROD_ALL)"
check "분류 값이 uuid 가 아니면 무시" "$(curl -s -b "$CK" "$SHOP/admin/products?category=notauuid" | jq_get "['total']")" "$PROD_ALL"
# 화면이 드롭다운을 그릴 수 있어야 한다
ORDER_FILTERS="$(curl -s -b "$CK" "$API/api/admin/resources/brick-shop/orders" | /usr/bin/python3 -c "
import sys, json
print(json.dumps([f['name'] for f in json.load(sys.stdin).get('filters', [])]))")"
contains "주문 목록에 상태 필터 선언" "$ORDER_FILTERS" '"status"'
# 대시보드 카드가 그 목록으로 곧바로 보낸다
DASH3="$(curl -s -b "$CK" "$API/api/admin/dashboard")"
QUEUE_LINK="$(echo "$DASH3" | /usr/bin/python3 -c "
import sys, json
for c in json.load(sys.stdin).get('cards', []):
    if c['title'] == '처리 대기': print(c.get('link') or '')")"
contains "처리 대기 카드가 급한 목록으로 보낸다" "$QUEUE_LINK" "status="

echo "── 상품 붙여넣기 등록 (엑셀에서 옮겨 오는 길)"
imp() {  # imp <붙여넣을 텍스트>
  /usr/bin/python3 -c "
import json, subprocess, sys
body = json.dumps({'text': sys.argv[1]})
print(subprocess.run(['curl', '-s', '-b', sys.argv[3], '-X', 'POST', sys.argv[2] + '/admin/products/import',
                      '-H', 'content-type: application/json', '-d', body],
                     capture_output=True, text=True).stdout)
" "$1" "$SHOP" "$CK"
}
# 엑셀에서 복사하면 탭으로 구분된다
IMP1="$(imp "$(printf '주소\t상품명\t판매가\t재고\t상태\nimp-a\t가져온 상품 A\t11000\t5\t판매중\nimp-b\t가져온 상품 B\t22000\t0\t품절')")"
contains "탭 구분 표를 등록한다" "$IMP1" '"created":2'
check "실제로 들어갔다" "$(psql_q "SELECT count(*) FROM shop_products WHERE slug LIKE 'imp-%'")" "2"
check "한글 상태 표기도 읽는다" "$(psql_q "SELECT status FROM shop_products WHERE slug = 'imp-b'")" "soldout"
# 같은 표를 다시 붙여도 두 벌이 되지 않는다 (주소가 있으면 수정)
IMP2="$(imp "$(printf '주소\t상품명\t판매가\t재고\nimp-a\t가져온 상품 A (수정)\t13000\t7')")"
contains "이미 있는 주소는 수정" "$IMP2" '"updated":1'
check "상품이 늘지 않았다" "$(psql_q "SELECT count(*) FROM shop_products WHERE slug LIKE 'imp-%'")" "2"
check "값이 바뀌었다" "$(psql_q "SELECT price FROM shop_products WHERE slug = 'imp-a'")" "13000"
# 쉼표 구분과 따옴표 (상품명에 쉼표가 들어간다)
IMP3="$(imp "$(printf '주소,상품명,판매가\nimp-c,\"머그컵, 화이트\",9000')")"
contains "쉼표 구분도 읽는다" "$IMP3" '"created":1'
check "따옴표 안의 쉼표를 지킨다" "$(psql_q "SELECT name FROM shop_products WHERE slug = 'imp-c'")" "머그컵, 화이트"
# 실패한 줄만 건너뛰고 나머지는 넣는다 — 오타 하나로 이백 줄을 막지 않는다
IMP4="$(imp "$(printf '주소\t상품명\t판매가\nimp-d\t정상 상품\t5000\n\t이름만 있음\t5000\nimp-e\t가격이 글자\t오천원\nUPPER\t대문자 주소\t5000')")"
contains "정상인 줄은 들어간다" "$IMP4" '"created":1'
contains "실패한 줄을 알려준다" "$IMP4" '"line":3'
contains "실패 이유도 알려준다" "$IMP4" "숫자가 아닙니다"
contains "주소 규칙 위반도 잡는다" "$IMP4" "영문 소문자"
check "정상인 줄만 저장됐다" "$(psql_q "SELECT count(*) FROM shop_products WHERE slug IN ('imp-d','imp-e')")" "1"
# 없는 분류는 조용히 넘어가지 않는다 (오타를 삼키면 분류 없는 상품이 쌓인다)
contains "없는 분류는 실패로" "$(imp "$(printf '주소\t상품명\t판매가\t분류\nimp-f\t분류 오타\t5000\t없는분류')")" "없는 분류입니다"
# 머리글이 없으면 무엇이 무엇인지 알 수 없다
contains "머리글이 없으면 거부" "$(imp "$(printf 'imp-g\t머리글 없음\t5000')")" "머리글"
# 수정은 머리글에 있는 칸만 바꾼다 — 전에는 없는 칸을 빈 값으로 덮어써서 가격만 고치면 설명 · 이미지가 지워지고
# 재고가 무제한, 숨긴 상품이 판매중이 됐다(재고만 고치면 판매가가 0원)
imp "$(printf '주소\t상품명\t판매가\t재고\t상태\t설명\t대표이미지\t상품별배송비\t착불\nimp-keep\t지켜질 상품\t12000\t4\t숨김\t긴 설명\t/uploads/keep.jpg\t3000\t1')" > /dev/null
imp "$(printf '주소\t상품명\t판매가\nimp-keep\t지켜질 상품\t15000')" > /dev/null
check "가격만 붙여넣으면 가격만 바뀐다 (설명 · 이미지 · 상태 · 재고 · 배송비 · 착불은 그대로)" "$(psql_q "SELECT price || '|' || description || '|' || image_url || '|' || status || '|' || stock || '|' || shipping_fee || '|' || shipping_cod AS x FROM shop_products WHERE slug = 'imp-keep'")" "15000|긴 설명|/uploads/keep.jpg|hidden|4|3000|true"
imp "$(printf '주소\t상품명\t재고\nimp-keep\t지켜질 상품\t9')" > /dev/null
check "  재고만 붙여넣어도 판매가가 0원이 되지 않는다" "$(psql_q "SELECT price || '|' || stock AS x FROM shop_products WHERE slug = 'imp-keep'")" "15000|9"
check "  빈 재고 칸은 관리 화면처럼 무제한" "$(imp "$(printf '주소\t상품명\t재고\nimp-keep\t지켜질 상품\t')" > /dev/null; psql_q "SELECT coalesce(stock::text, '무제한') AS x FROM shop_products WHERE slug = 'imp-keep'")" "무제한"
# 영카트 엑셀 일괄등록의 칸(적립 · 최소 · 최대 구매수량 · 면세)과 Brick 의 상품별 칸 — 머리글은 띄어 써도 된다
IMP5="$(imp "$(printf '주소\t상품명\t판매가\t적립\t최소 구매수량\t최대 구매수량\t면세\t쿠폰제외\t성인\t상품별 배송비\t무료배송기준\t몇개마다배송비\t착불\t추가이미지\nimp-full\t모든 칸\t30000\t5%%\t2\t5\t1\t예\t0\t2500\t50000\t3\t착불\t/uploads/a.jpg|/uploads/b.jpg\nimp-pt\t정한 점수\t1000\t500\t\t\t0\t\t\t\t\t\t\t')")"
contains "새 칸을 모두 읽는다" "$IMP5" '"created":2'
check "  적립 5% · 구매수량 2~5 · 면세 · 쿠폰 제외 · 상품별 배송비 2,500 (50,000 이상 무료 · 3개마다) · 착불" "$(psql_q "SELECT point_mode || '/' || point_value || '|' || buy_min_qty || '-' || buy_max_qty || '|' || tax_free || '|' || no_coupon || '|' || adult_only || '|' || shipping_fee || '/' || shipping_free_over || '/' || shipping_per_qty || '|' || shipping_cod AS x FROM shop_products WHERE slug = 'imp-full'")" "rate/5|2-5|true|true|false|2500/50000/3|true"
check "  추가이미지는 | 로 나누고, 대표이미지가 없으면 첫 장" "$(psql_q "SELECT image_url || '|' || jsonb_array_length(images) AS x FROM shop_products WHERE slug = 'imp-full'")" "/uploads/a.jpg|2"
check "  적립 500 은 1개마다 500점" "$(psql_q "SELECT point_mode || '/' || point_value AS x FROM shop_products WHERE slug = 'imp-pt'")" "fixed/500"
imp "$(printf '주소\t상품명\t적립\nimp-pt\t정한 점수\t기본')" > /dev/null
check "  적립 \"기본\" 은 쇼핑몰 적립률" "$(psql_q "SELECT point_mode || '/' || point_value AS x FROM shop_products WHERE slug = 'imp-pt'")" "default/0"
# 관리 화면의 저장과 같은 검사 — 붙여넣기로만 들어가던 값이 없다
IMP6="$(imp "$(printf '주소\t상품명\t판매가\t면세\t최소구매수량\t최대구매수량\t대표이미지\t상품별배송비\t착불\nimp-yn\t면세 오타\t1000\t모름\t\t\t\t\t\nimp-mm\t수량 거꾸로\t1000\t\t5\t2\t\t\t\nimp-js\t이상한 이미지\t1000\t\t\t\tjavascript:alert(1)\t\t\nimp-cod\t배송비 없는 착불\t1000\t\t\t\t\t\t1\n-lead\t하이픈 주소\t1000\t\t\t\t\t\t\nimp-keep\t지켜질 상품\t\t\t\t\t\t\t')")"
contains "  모르는 예 · 아니오 값은 실패로 (과세로 삼키지 않는다)" "$IMP6" "예 · 아니오"
contains "  최소가 최대보다 크면 실패" "$IMP6" "최소 구매수량이 최대 구매수량보다 큽니다"
contains "  이미지 주소 규칙도 같다" "$IMP6" "이미지 주소가 올바르지 않습니다"
contains "  주소 규칙도 같다 (하이픈으로 시작하는 주소)" "$IMP6" '"line":6'
check "  상품별 배송비가 없으면 착불을 켜지 않는다" "$(psql_q "SELECT shipping_cod::text AS x FROM shop_products WHERE slug = 'imp-cod'")" "false"
contains "  판매가 칸을 비우면 실패 (전에는 0원으로 들어갔다)" "$IMP6" '"line":7'
check "  그 상품의 판매가는 그대로" "$(psql_q "SELECT price FROM shop_products WHERE slug = 'imp-keep'")" "15000"
check "  실패한 줄은 들어가지 않았다" "$(psql_q "SELECT count(*) FROM shop_products WHERE slug IN ('imp-yn', 'imp-mm', 'imp-js', '-lead')")" "0"
contains "모르는 상태는 실패로 (초안으로 삼키지 않는다)" "$(imp "$(printf '주소\t상품명\t판매가\t상태\nimp-st\t상태 오타\t1000\t판매줌')")" "판매줌"
contains "새 상품에 판매가가 없으면 실패 (0원 상품을 만들지 않는다)" "$(imp "$(printf '주소\t상품명\nimp-noprice\t가격 없음')")" "새 상품에는 판매가가 필요합니다"
check "한 줄만 있으면 거부" "$(code -b "$CK" -X POST "$SHOP/admin/products/import" -H 'content-type: application/json' -d '{"text":"주소\t상품명"}')" "400"
check "비관리자는 가져올 수 없다" "$(code -X POST "$SHOP/admin/products/import" -H 'content-type: application/json' -d '{"text":"x"}')" "403"
# 화면이 붙여넣기 버튼을 그릴 수 있어야 한다
IMPORT_SPEC="$(curl -s -b "$CK" "$API/api/admin/resources/brick-shop/products" | /usr/bin/python3 -c "
import sys, json
print(json.dumps(json.load(sys.stdin).get('importFrom') or {}, ensure_ascii=False))")"
contains "상품 리소스가 가져오기를 선언" "$IMPORT_SPEC" '"/import"'
contains "예시도 함께 준다" "$IMPORT_SPEC" "mug-white"

echo "── 상품 내려받기 (엑셀에서 고쳐 다시 붙여넣는 왕복)"
imp_file() {  # imp_file <파일> — 긴 표는 인자로 넘기지 않는다
  /usr/bin/python3 -c "
import json, subprocess, sys
body = json.dumps({'text': open(sys.argv[1], encoding='utf-8').read()})
print(subprocess.run(['curl', '-s', '-b', sys.argv[3], '-X', 'POST', sys.argv[2] + '/admin/products/import',
                      '-H', 'content-type: application/json', '--data-binary', '@-'],
                     input=body, capture_output=True, text=True).stdout)
" "$1" "$SHOP" "$CK"
}
# 내려받은 CSV 의 한 상품 — 칸 이름: 값 을 JSON 으로
exp_row() {  # exp_row <파일> <주소>
  /usr/bin/python3 -c "
import csv, json, sys
rows = list(csv.reader(open(sys.argv[1], encoding='utf-8-sig', newline='')))
for r in rows[1:]:
    if r[0] == sys.argv[2]: print(json.dumps(dict(zip(rows[0], r)), ensure_ascii=False))
" "$1" "$2"
}
# 이름이 같은 분류 둘(왕복의류 > 왕복상의 · 왕복잡화 > 왕복상의)과 엑셀이 망가뜨리기 쉬운 값
psql_q "INSERT INTO shop_categories (id, slug, name, parent_id) VALUES
  ('00000000-0000-4000-8000-0000000000c1', 'rt-wear', '왕복의류', NULL),
  ('00000000-0000-4000-8000-0000000000c2', 'rt-goods', '왕복잡화', NULL),
  ('00000000-0000-4000-8000-0000000000c3', 'rt-wear-top', '왕복상의', '00000000-0000-4000-8000-0000000000c1'),
  ('00000000-0000-4000-8000-0000000000c4', 'rt-goods-top', '왕복상의', '00000000-0000-4000-8000-0000000000c2')" >/dev/null
imp "$(printf '주소\t상품명\t판매가\nimp-rt\t왕복 상품\t8000')" >/dev/null
psql_q "UPDATE shop_products SET name = '=1+2 특가', summary = '@요약', list_price = 9000, stock = NULL,
          description = E'- 면 100%\n\"특가\", 세일\t탭\n',
          category_id = '00000000-0000-4000-8000-0000000000c4', point_mode = 'rate', point_value = 3,
          image_url = '/uploads/rt0.jpg', images = '[\"/uploads/rt1.jpg\", \"/uploads/rt2.jpg\"]'::jsonb
        WHERE slug = 'imp-rt'" >/dev/null
EXP_HDR="$(curl -s -b "$CK" -D - -o "$TMP/export.csv" "$SHOP/admin/products/export")"
contains "내려받기는 CSV 첨부" "$EXP_HDR" "text/csv"
contains "  파일 이름에 날짜" "$EXP_HDR" 'filename="products-'
check "비관리자는 내려받을 수 없다" "$(code "$SHOP/admin/products/export")" "403"
contains "머리글은 붙여넣기가 읽는 칸 이름" "$(head -1 "$TMP/export.csv")" '"주소","상품명","판매가","정가"'
RT_ROW="$(exp_row "$TMP/export.csv" imp-rt)"
jrt() { echo "$RT_ROW" | jq_get "['$1']"; }
check "수식으로 읽힐 상품명은 ' 를 붙인다 (CSV 수식 주입)" "$(jrt 상품명)" "'=1+2 특가"
check "  @ 로 시작하는 요약도" "$(jrt 요약)" "'@요약"
contains "  - 로 시작하는 설명도 (엑셀이 #NAME? 으로 바꾼다)" "$(jrt 설명)" "'- 면 100%"
check "이름이 겹치는 분류는 경로로" "$(jrt 분류)" "왕복잡화 > 왕복상의"
check "적립 · 추가이미지 · 빈 재고 · 상태를 붙여넣기의 표기로" "$(jrt 적립)|$(jrt 추가이미지)|$(jrt 재고)|$(jrt 상태)|$(jrt 쿠폰제외)" "3%|/uploads/rt1.jpg | /uploads/rt2.jpg||판매중|0"
check "관리 목록의 조건대로 좁힌다 (검색어)" "$(curl -s -b "$CK" "$SHOP/admin/products/export?q=imp-rt" | /usr/bin/python3 -c "
import csv, sys
print(len(list(csv.reader(sys.stdin))) - 1)")" "1"
check "  상태로도" "$(curl -s -b "$CK" "$SHOP/admin/products/export?status=hidden" | /usr/bin/python3 -c "
import csv, sys
print(len(list(csv.reader(sys.stdin))) - 1)")" "$(psql_q "SELECT count(*) FROM shop_products WHERE status = 'hidden'")"
# 왕복 — 내려받은 그대로 붙여넣으면 바뀌는 것이 없어야 한다 (모든 상품, 모든 칸)
SNAP_SQL="SELECT md5(string_agg((to_jsonb(p) - 'updated_at')::text, ',' ORDER BY slug)) AS h FROM shop_products p"
SNAP0="$(psql_q "$SNAP_SQL")"
N_PROD="$(psql_q "SELECT count(*) FROM shop_products")"
RT1="$(imp_file "$TMP/export.csv")"
contains "내려받은 CSV 를 그대로 붙여넣으면 모두 수정으로 ($N_PROD 개)" "$RT1" "\"updated\":$N_PROD"
contains "  실패한 줄이 없다" "$RT1" '"failed":[]'
check "  바뀐 것이 없다 (설명의 줄바꿈 · 따옴표 · 탭, 겹치는 분류, 적립, 이미지)" "$(psql_q "$SNAP_SQL")" "$SNAP0"
# 엑셀에서 열어 고친 뒤 복사한 것 — 탭 구분, 줄바꿈이 든 칸만 따옴표로 감싼다. ' 는 엑셀이 떼어 낸다
/usr/bin/python3 -c "
import csv, sys
rows = list(csv.reader(open(sys.argv[1], encoding='utf-8-sig', newline='')))
def xl(c):
    if c.startswith(\"'\"): c = c[1:]
    return '\"' + c.replace('\"', '\"\"') + '\"' if any(ch in c for ch in '\t\n\r') else c
out = []
for r in rows:
    if r[0] == 'imp-rt': r[2] = '7777'
    out.append('\t'.join(xl(c) for c in r))
open(sys.argv[2], 'w', encoding='utf-8').write('\r\n'.join(out) + '\r\n')
" "$TMP/export.csv" "$TMP/excel.tsv"
SNAP_EXCEPT_SQL="SELECT md5(string_agg((to_jsonb(p) - 'updated_at' - CASE WHEN slug = 'imp-rt' THEN 'price' ELSE '' END)::text, ',' ORDER BY slug)) AS h FROM shop_products p"
SNAP1="$(psql_q "$SNAP_EXCEPT_SQL")"
RT2="$(imp_file "$TMP/excel.tsv")"
contains "엑셀에서 고쳐 복사한 표(탭 · 줄바꿈 칸은 따옴표)도 실패 없이" "$RT2" '"failed":[]'
check "  고친 판매가만 바뀐다" "$(psql_q "SELECT price FROM shop_products WHERE slug = 'imp-rt'")" "7777"
check "  줄을 바꿔 적은 설명이 한 칸으로 돌아온다 (전에는 줄마다 부서졌다)" "$(psql_q "SELECT md5(description) AS x FROM shop_products WHERE slug = 'imp-rt'")" "$(psql_q "SELECT md5(E'- 면 100%\n\"특가\", 세일\t탭\n') AS x")"
check "  나머지는 그대로" "$(psql_q "$SNAP_EXCEPT_SQL")" "$SNAP1"
# 분류 이름이 겹치면 아무 쪽으로나 넣지 않는다
contains "이름이 겹치는 분류는 실패로 (전에는 나중에 읽힌 쪽으로 조용히 들어갔다)" "$(imp "$(printf '주소\t상품명\t분류\nimp-rt\t=1+2 특가\t왕복상의')")" "왕복의류 > 왕복상의"
imp "$(printf '주소\t상품명\t분류\nimp-rt\t=1+2 특가\t왕복의류 > 왕복상의')" >/dev/null
check "  경로로 적으면 그 분류" "$(psql_q "SELECT category_id FROM shop_products WHERE slug = 'imp-rt'")" "00000000-0000-4000-8000-0000000000c3"
imp "$(printf '주소\t상품명\t판매가\nimp-q\t"특가" 머그\t1000')" >/dev/null
check "따옴표로 시작하기만 한 칸은 글자 그대로" "$(psql_q "SELECT name FROM shop_products WHERE slug = 'imp-q'")" '"특가" 머그'
contains "상품 리소스가 내려받기를 선언" "$(curl -s -b "$CK" "$API/api/admin/resources/brick-shop/products")" '"exportTo":{"path":"/export"'

echo "── 답변 대기만 보기 (대시보드가 보낸 그 후기·문의)"
REV_ALL="$(curl -s -b "$CK" "$SHOP/admin/reviews" | jq_get "['total']")"
REV_WAIT="$(curl -s -b "$CK" "$SHOP/admin/reviews?reply=waiting" | jq_get "['total']")"
REV_DONE="$(curl -s -b "$CK" "$SHOP/admin/reviews?reply=done" | jq_get "['total']")"
[[ $((REV_WAIT + REV_DONE)) -eq "$REV_ALL" ]] \
  && ok "답변 대기 + 완료 = 전체 (${REV_WAIT} + ${REV_DONE} = ${REV_ALL})" || bad "답변 대기 + 완료 = 전체 (${REV_WAIT}+${REV_DONE} vs ${REV_ALL})"
ONLY_WAIT="$(curl -s -b "$CK" "$SHOP/admin/reviews?reply=waiting" | /usr/bin/python3 -c "
import sys, json
print('yes' if all(not r['admin_reply'] for r in json.load(sys.stdin)['items']) else 'no')")"
check "답변 대기만 나온다" "$ONLY_WAIT" "yes"
# 좁히지 않아도 할 일이 위로 온다
FIRST_UNANSWERED="$(curl -s -b "$CK" "$SHOP/admin/reviews" | /usr/bin/python3 -c "
import sys, json
items = json.load(sys.stdin)['items']
print('yes' if not items or not items[0]['admin_reply'] else 'no')")"
check "답변 대기가 먼저 온다" "$FIRST_UNANSWERED" "yes"
check "표시 여부로도 좁힌다" "$(curl -s -b "$CK" "$SHOP/admin/reviews?visible=off" | /usr/bin/python3 -c "
import sys, json
print('yes' if all(r['is_visible'] is False for r in json.load(sys.stdin)['items']) else 'no')")" "yes"
INQ_WAIT="$(curl -s -b "$CK" "$SHOP/admin/inquiries?reply=waiting" | /usr/bin/python3 -c "
import sys, json
print('yes' if all(not q['admin_reply'] for q in json.load(sys.stdin)['items']) else 'no')")"
check "문의도 답변 대기만" "$INQ_WAIT" "yes"

echo "── 자주 여는 목록이 인덱스를 타는가 (규모에서 무너지지 않게)"
# 계획을 직접 본다. 개수가 적은 시험 DB 에서는 순차 스캔이 더 빠를 수 있으므로
# enable_seqscan 을 끄고 **인덱스가 존재해 쓸 수 있는지**를 확인한다.
plan_of() {
  node -e '
    const { Client } = require("'"$ROOT"'/apps/api/node_modules/pg");
    (async () => {
      const c = new Client(process.env.DATABASE_URL); await c.connect();
      await c.query("SET enable_seqscan = off");
      const r = await c.query("EXPLAIN (FORMAT JSON) " + process.argv[1]);
      console.log(JSON.stringify(r.rows[0]["QUERY PLAN"][0].Plan));
      await c.end();
    })().catch((e) => { console.error(e.message); process.exit(1); });
  ' "$1"
}
contains "관리 주문 첫 화면이 인덱스를 쓴다" \
  "$(plan_of "SELECT o.id FROM shop_orders o ORDER BY o.created_at DESC LIMIT 30")" "shop_orders_recent_idx"
contains "후기 관리 정렬이 인덱스를 쓴다" \
  "$(plan_of "SELECT r.id FROM shop_reviews r ORDER BY (r.admin_reply IS NULL) DESC, r.created_at DESC LIMIT 30")" "shop_reviews_admin_idx"
contains "손님 상품 목록이 인덱스를 쓴다" \
  "$(plan_of "SELECT p.slug FROM shop_products p WHERE p.status IN ('selling','soldout') ORDER BY p.sort_order, p.created_at DESC LIMIT 24")" "shop_products_public_idx"
# 가격대 눈금도 같은 인덱스를 쓴다(price 를 INCLUDE 했다). **계획 종류는 못박지 않는다** —
# 행이 적은 시험 DB 에서는 옵티마이저가 Bitmap 을 고르는 것이 맞고, 규모가 커지면
# Index Only Scan 이 된다. 우리가 보장할 것은 인덱스가 쓸 수 있는 모양이라는 것뿐이다
contains "가격 눈금도 같은 인덱스를 쓴다" \
  "$(plan_of "SELECT min(p.price), max(p.price) FROM shop_products p WHERE p.status IN ('selling','soldout')")" "shop_products_public_idx"

echo "── 목록은 목록에 필요한 것만 (폼에 필요한 것은 단건에서)"
# 상세 HTML 을 목록에 실으면 응답의 대부분이 그것이 된다 — 사진·표가 든 실제 상품이면
# 한 화면이 수 MB 다. 수정은 한 번에 하나이므로 그때 받아 오면 된다
psql_q "UPDATE shop_products SET description = repeat('가나다라마바사아자차카타파하', 400) WHERE slug LIKE 'imp-%' OR slug LIKE 'sample-%'" >/dev/null
LIST_SIZE="$(curl -s -b "$CK" -o /dev/null -w '%{size_download}' "$SHOP/admin/products")"
LIST_HAS_DESC="$(curl -s -b "$CK" "$SHOP/admin/products" | /usr/bin/python3 -c "
import sys, json
print('yes' if any('description' in it for it in json.load(sys.stdin)['items']) else 'no')")"
check "목록에 상세 HTML 을 싣지 않는다" "$LIST_HAS_DESC" "no"
[[ "$LIST_SIZE" -lt 20000 ]] && ok "목록 응답이 가볍다 (${LIST_SIZE} bytes)" || bad "목록 응답이 무겁다 (${LIST_SIZE} bytes)"
# 단건에는 폼에 필요한 것이 다 있어야 한다 — 없으면 수정할 때 값이 날아간다
# 특정 slug 에 기대지 않는다 — 이 수트가 만드는 상품은 앞 절에 따라 달라진다
ONE_ID="$(curl -s -b "$CK" "$SHOP/admin/products" | /usr/bin/python3 -c "
import sys, json
print(json.load(sys.stdin)['items'][0]['id'])")"
ONE="$(curl -s -b "$CK" "$SHOP/admin/products/$ONE_ID")"
for f in description images_text options_text related_text slug name price; do
  contains "단건에 $f" "$ONE" "\"$f\""
done
check "없는 상품은 404" "$(code -b "$CK" "$SHOP/admin/products/00000000-0000-0000-0000-000000000000")" "404"
check "비관리자는 단건도 못 본다" "$(code "$SHOP/admin/products/$ONE_ID")" "403"

echo "── 주문서 오류는 어느 칸인지 알려준다 (결제 직전에 막히면 판매가 끝난다)"
# 손님이 여덟 칸 중 어디를 고쳐야 하는지 메시지만으로는 알 수 없다
BADCART="$(curl -s -X POST "$SHOP/cart" -H 'content-type: application/json' -d "{\"productId\":\"$BULK_PID\",\"quantity\":1}")"
BADGT="$(echo "$BADCART" | jq_get "['guestToken']")"
err_field() {  # err_field <주문자 JSON 조각>
  printf '{"guestToken":"%s","orderer":%s}' "$BADGT" "$1" > "$TMP/badorder.json"
  curl -s -X POST "$SHOP/orders" -H 'content-type: application/json' --data-binary "@$TMP/badorder.json"
}
PHONE_ERR="$(err_field '{"ordererName":"홍길동","ordererPhone":"전화가아님","postcode":"06236","address1":"서울"}')"
contains "형식 오류에 칸 이름" "$PHONE_ERR" '"field":"ordererPhone"'
contains "사람이 읽는 문구도 그대로" "$PHONE_ERR" "연락처 형식"
NAME_ERR="$(err_field '{"ordererName":"","ordererPhone":"010-1111-2222","postcode":"06236","address1":"서울"}')"
contains "빈 칸도 어느 칸인지" "$NAME_ERR" '"field":"ordererName"'
MAIL_ERR="$(err_field '{"ordererName":"홍길동","ordererPhone":"010-1111-2222","ordererEmail":"골뱅이없음","postcode":"06236","address1":"서울"}')"
contains "이메일도" "$MAIL_ERR" '"field":"ordererEmail"'
# 칸을 특정할 수 없는 오류는 field 없이 온다 (화면이 메시지로 안내한다)
absent "칸을 모르는 오류에는 field 가 없다" "$(curl -s -X POST "$SHOP/orders" -H 'content-type: application/json' -d '{"orderer":{"ordererName":"홍","ordererPhone":"010-1111-2222","postcode":"06236","address1":"서울"}}')" '"field"'
# 화면이 그 칸으로 데려갈 준비가 되어 있는가
CO_HTML="$(curl -s -X POST "$API/api/blocks/render" -H 'content-type: application/json' \
  -d '{"name":"brick-shop/checkout"}' | /usr/bin/python3 -c "import sys,json;print(json.load(sys.stdin).get('html',''))")"
contains "오류 칸에 표시를 건다" "$CO_HTML" "aria-invalid"
contains "그 칸으로 포커스를 옮긴다" "$CO_HTML" "bad.focus()"
contains "오류는 즉시 읽힌다 (status 가 아니라 alert)" "$CO_HTML" 'class="brick-buy-msg" role="alert"'
contains "눈으로도 보이게" "$CO_HTML" '[aria-invalid="true"]'

echo "── 재고 소진 후"
printf '{"items":[{"productId":"%s","quantity":1}],"orderer":{"ordererName":"늦은손님","ordererPhone":"010-0000-0000","postcode":"06236","address1":"서울"}}' "$PID" > "$TMP/late.json"
check "품절 상품 주문 차단" \
  "$(code -X POST "$SHOP/orders" -H 'content-type: application/json' --data-binary "@$TMP/late.json")" "409"
# 장바구니는 여전히 조회 가능해야 한다 (재고 부족을 표시만)
LENIENT="$(curl -s "$SHOP/cart?guest=$GT")"
contains "품절이어도 장바구니 조회 가능" "$LENIENT" '"available":false'
contains "품절 사유 표시" "$LENIENT" '"issue"'

echo "── 주문 상태 전이"
# "목록 첫 항목"으로 집으면 앞 절이 주문을 하나 더 만들 때마다 깨진다(실제로 그랬다) —
# 이 검사가 필요한 것은 **입금대기 주문**이므로 그것을 명시적으로 고른다
OID="$(curl -s -b "$CK" "$SHOP/admin/orders" | python3 -c "
import sys,json
for o in json.load(sys.stdin)['items']:
    if o['status'] == 'pending': print(o['id']); break")"
[[ -n "$OID" ]] && ok "전이 시험용 입금대기 주문" || bad "전이 시험용 입금대기 주문이 없다"
check "잘못된 전이 차단(pending→delivered)" \
  "$(code -b "$CK" -X PUT "$SHOP/admin/orders/$OID" -H 'content-type: application/json' \
      -d '{"status":"delivered"}')" "400"
# 거절 메시지는 **화면이 쓰는 말**로 해야 한다.
#
# 전에는 `"pending" 상태에서 "delivered" 로 변경할 수 없습니다` 였다. 운영자는
# 화면에서 "입금대기"·"배송완료" 를 골랐는데 오류만 내부 코드로 말하니 자기가
# 무엇을 눌렀는지조차 헷갈린다. 그리고 **다음에 무엇을 할 수 있는지** 말해야
# 한다 — 그것이 없으면 운영자는 일곱 개를 하나씩 눌러 본다.
BADMOVE="$(curl -s -b "$CK" -X PUT "$SHOP/admin/orders/$OID" -H 'content-type: application/json' \
  -d '{"status":"delivered"}')"
absent  "거절 메시지에 내부 코드가 없다" "$BADMOVE" "pending"
contains "화면이 쓰는 말로 말한다" "$BADMOVE" "입금대기에서"
contains "지금 바꿀 수 있는 상태를 알려준다" "$BADMOVE" "지금 바꿀 수 있는 상태"
# 조사: ㄹ 받침은 "으로" 가 아니라 "로" 다 (환불로 · 서울로). 코어 josa 가 다룬다.
contains "ㄹ 받침 조사가 맞다" "$(curl -s -b "$CK" -X PUT "$SHOP/admin/orders/$OID" \
  -H 'content-type: application/json' -d '{"status":"refunded"}')" "환불로"
contains "정상 전이(pending→paid)" \
  "$(curl -s -b "$CK" -X PUT "$SHOP/admin/orders/$OID" -H 'content-type: application/json' \
      -d '{"status":"paid"}')" '"ok":true'

echo "── 취소 시 재고 복원"
OID2="$(curl -s -b "$CK" "$SHOP/admin/orders" | python3 -c "
import sys,json
for o in json.load(sys.stdin)['items']:
    if o['status'] == 'pending': print(o['id']); break")"
if [[ -n "$OID2" ]]; then
  curl -s -b "$CK" -X PUT "$SHOP/admin/orders/$OID2" -H 'content-type: application/json' \
    -d '{"status":"cancelled","note":"스모크 취소"}' >/dev/null
  contains "취소 후 재고 복원(1개)" "$(curl -s "$SHOP/products/smoke-item")" '"stock":1'
  check "취소된 주문은 전이 불가" \
    "$(code -b "$CK" -X PUT "$SHOP/admin/orders/$OID2" -H 'content-type: application/json' \
        -d '{"status":"paid"}')" "400"
else
  bad "취소 대상 주문 없음"
fi

echo "── 옵션·다중 이미지 (관리 텍스트 편집)"
cat > "$TMP/optprod.json" <<'JSON'
{"slug":"opt-item","name":"옵션 상품","price":10000,"status":"selling","stock":100,
 "images_text":"/uploads/a.jpg\n/uploads/b.jpg",
 "options_text":"색상: 빨강|1000|5\n색상: 파랑||3\n무광"}
JSON
OPID="$(curl -s -b "$CK" -X POST "$SHOP/admin/products" -H 'content-type: application/json' \
  --data-binary "@$TMP/optprod.json" | jq_get "['id']")"
[[ -n "$OPID" ]] && ok "옵션·이미지 포함 상품 등록" || bad "옵션·이미지 포함 상품 등록"
OPDETAIL="$(curl -s "$SHOP/products/opt-item")"
contains "옵션 3개 생성" "$OPDETAIL" '"무광"'
contains "옵션 추가금 반영" "$OPDETAIL" '"extra_price":1000'
contains "다중 이미지 저장" "$OPDETAIL" '/uploads/b.jpg'
contains "대표 이미지 자동 지정(첫 줄)" "$OPDETAIL" '"image_url":"/uploads/a.jpg"'

# 폼이 편집할 수 있는 형태(배열 → 텍스트)로 되돌려 주는 것은 **단건**의 일이다.
# 목록은 목록에 필요한 것만 싣는다(상세 HTML 을 30건 실으면 한 화면이 수 MB 다)
OPID_ADMIN="$(psql_q "SELECT id FROM shop_products WHERE slug = 'opt-item'")"
ADMIN_ONE="$(curl -s -b "$CK" "$SHOP/admin/products/$OPID_ADMIN")"
contains "옵션 텍스트 역변환" "$ADMIN_ONE" '색상: 빨강|1000|5'
contains "이미지 텍스트 역변환" "$ADMIN_ONE" '/uploads/a.jpg'

check "옵션 이름 중복 차단" \
  "$(code -b "$CK" -X POST "$SHOP/admin/products" -H 'content-type: application/json' \
      -d '{"slug":"dup-opt","name":"x","price":100,"status":"selling","options_text":"빨강|0|1\n빨강|0|2"}')" "400"
check "옵션 재고 음수 차단" \
  "$(code -b "$CK" -X POST "$SHOP/admin/products" -H 'content-type: application/json' \
      -d '{"slug":"neg-opt","name":"x","price":100,"status":"selling","options_text":"빨강|0|-5"}')" "400"
check "javascript: 이미지 주소 차단" \
  "$(code -b "$CK" -X POST "$SHOP/admin/products" -H 'content-type: application/json' \
      -d '{"slug":"js-img","name":"x","price":100,"status":"selling","images_text":"javascript:alert(1)"}')" "400"

# 옵션 id 유지: 장바구니가 조용히 망가지지 않아야 한다
RED_ID="$(echo "$OPDETAIL" | python3 -c "
import sys,json
for o in json.load(sys.stdin)['options']:
    if '빨강' in o['name']: print(o['id']); break")"
printf '{"productId":"%s","optionId":"%s","quantity":1}' "$OPID" "$RED_ID" > "$TMP/optcart.json"
OGT="$(curl -s -X POST "$SHOP/cart" -H 'content-type: application/json' --data-binary "@$TMP/optcart.json" | jq_get "['guestToken']")"
contains "옵션 담기(추가금 11000원)" "$(curl -s "$SHOP/cart?guest=$OGT")" '"unitPrice":11000'
# 이름을 그대로 두고 하나만 지운 뒤에도 빨강의 id는 살아 있어야 한다
cat > "$TMP/optprod2.json" <<'JSON'
{"slug":"opt-item","name":"옵션 상품","price":10000,"status":"selling","stock":100,
 "images_text":"/uploads/a.jpg",
 "options_text":"색상: 빨강|2000|5\n색상: 파랑||3"}
JSON
curl -s -b "$CK" -X PUT "$SHOP/admin/products/$OPID" -H 'content-type: application/json' \
  --data-binary "@$TMP/optprod2.json" >/dev/null
NEW_RED="$(curl -s "$SHOP/products/opt-item" | python3 -c "
import sys,json
for o in json.load(sys.stdin)['options']:
    if '빨강' in o['name']: print(o['id']); break")"
check "옵션 수정 후 id 유지(장바구니 보존)" "$NEW_RED" "$RED_ID"
OPT_NAMES="$(curl -s "$SHOP/products/opt-item")"
[[ "$OPT_NAMES" != *"무광"* ]] && ok "목록에서 뺀 옵션 삭제" || bad "목록에서 뺀 옵션 삭제"
contains "수정된 추가금 반영" "$(curl -s "$SHOP/cart?guest=$OGT")" '"unitPrice":12000'

echo "── 상품 후기 (구매 검증)"
BCK="$TMP/buyer.txt"
curl -s -X POST "$API/api/register" -H 'content-type: application/json' \
  -d '{"email":"buyer@shop.test","password":"buyerpass123","agreements":{"terms":true,"privacy":true,"third_party":true},"displayName":"구매자"}' >/dev/null
curl -s -c "$BCK" -X POST "$API/api/auth/login" -H 'content-type: application/json' \
  -d '{"email":"buyer@shop.test","password":"buyerpass123"}' >/dev/null

check "비로그인 후기 작성 차단" \
  "$(code -X POST "$SHOP/products/$OPID/reviews" -H 'content-type: application/json' \
      -d '{"rating":5,"content":"좋아요 정말 좋아요"}')" "401"
contains "미구매 회원은 자격 없음" \
  "$(curl -s -b "$BCK" "$SHOP/products/$OPID/reviews/eligibility")" '"reason":"not_purchased"'
check "미구매 회원 후기 작성 차단(핵심)" \
  "$(code -b "$BCK" -X POST "$SHOP/products/$OPID/reviews" -H 'content-type: application/json' \
      -d '{"rating":5,"content":"안 사고 쓰는 후기"}')" "403"

# 회원 주문 → 결제 확인까지
printf '{"items":[{"productId":"%s","quantity":1}],"orderer":{"ordererName":"구매자","ordererPhone":"010-2222-3333","postcode":"06236","address1":"서울"}}' "$OPID" > "$TMP/border.json"
BORDER="$(curl -s -b "$BCK" -X POST "$SHOP/orders" -H 'content-type: application/json' --data-binary "@$TMP/border.json")"
BORDER_NO="$(echo "$BORDER" | jq_get "['orderNo']")"
[[ -n "$BORDER_NO" ]] && ok "회원 주문 생성" || bad "회원 주문 생성"
BOID="$(curl -s -b "$CK" "$SHOP/admin/orders" | python3 -c "
import sys,json
for o in json.load(sys.stdin)['items']:
    if o['order_no'] == '$BORDER_NO': print(o['id']); break")"
contains "입금대기 상태에서는 자격 없음" \
  "$(curl -s -b "$BCK" "$SHOP/products/$OPID/reviews/eligibility")" '"reason":"not_purchased"'
curl -s -b "$CK" -X PUT "$SHOP/admin/orders/$BOID" -H 'content-type: application/json' \
  -d '{"status":"paid"}' >/dev/null
contains "결제 확인 후 자격 획득" \
  "$(curl -s -b "$BCK" "$SHOP/products/$OPID/reviews/eligibility")" '"canWrite":true'

echo "── 사진 후기 (카페24 후기의 핵심)"
# 사진을 만든다 — sharp 는 API 에 들어 있으므로 그것으로
node -e '
const sharp = require("'"$ROOT"'/apps/api/node_modules/sharp");
const w=1800,h=1200, buf=Buffer.alloc(w*h*3);
for (let y=0;y<h;y++) for (let x=0;x<w;x++){const i=(y*w+x)*3;buf[i]=(x*255/w)|0;buf[i+1]=140;buf[i+2]=(y*255/h)|0;}
sharp(buf,{raw:{width:w,height:h,channels:3}}).withExif({IFD0:{Make:"Brick"},GPS:{GPSLatitudeRef:"N"}}).jpeg({quality:95}).toFile(process.argv[1]);
' "$TMP/review.jpg" 2>/dev/null || echo "(sharp 없음 — 이 절은 건너뜁니다)"
if [[ -f "$TMP/review.jpg" ]]; then
  # 비구매자는 업로드조차 못 한다 — 그러지 않으면 아무 회원이나 스토리지에 파일을 쌓는다
  NCK="$TMP/nonbuyer.txt"
  curl -s -X POST "$API/api/register" -H 'content-type: application/json' \
    -d '{"email":"nonbuyer@shop.test","password":"nonbuyer123","agreements":{"terms":true,"privacy":true,"third_party":true},"displayName":"비구매자"}' >/dev/null
  curl -s -c "$NCK" -X POST "$API/api/auth/login" -H 'content-type: application/json' \
    -d '{"email":"nonbuyer@shop.test","password":"nonbuyer123"}' >/dev/null
  check "비구매자는 사진을 올릴 수 없다" \
    "$(code -b "$NCK" -X POST "$SHOP/products/$OPID/reviews/images" -F "files=@$TMP/review.jpg;type=image/jpeg")" "403"
  check "비로그인도 막는다" \
    "$(code -X POST "$SHOP/products/$OPID/reviews/images" -F "files=@$TMP/review.jpg;type=image/jpeg")" "401"
  # 구매자는 올릴 수 있다
  UP="$(curl -s -b "$BCK" -X POST "$SHOP/products/$OPID/reviews/images" -F "files=@$TMP/review.jpg;type=image/jpeg")"
  contains "구매자는 사진을 올린다" "$UP" '"urls":["/uploads/shop/reviews/'
  RURL="$(echo "$UP" | jq_get "['urls'][0]")"
  check "올린 사진이 서빙된다" "$(code "$API$RURL")" "200"
  # 코어 이미지 파이프라인을 거친다 — 1600px 로 줄고 EXIF(촬영 위치)가 지워진다
  curl -s "$API$RURL" -o "$TMP/review-saved.jpg"
  META="$(node -e '
const sharp = require("'"$ROOT"'/apps/api/node_modules/sharp");
sharp(process.argv[1]).metadata().then(m => console.log(m.width + " " + (m.exif ? "exif" : "clean")));
' "$TMP/review-saved.jpg" 2>/dev/null)"
  check "1600px 로 줄인다" "${META%% *}" "1600"
  check "EXIF(촬영 위치)를 지운다" "${META##* }" "clean"
  # 이미지가 아닌 파일과 장수 제한
  check "이미지가 아니면 거부" "$(printf 'x' > "$TMP/r.txt"; code -b "$BCK" -X POST "$SHOP/products/$OPID/reviews/images" -F "files=@$TMP/r.txt;type=text/plain")" "400"
  check "네 장 이상은 거부" "$(code -b "$BCK" -X POST "$SHOP/products/$OPID/reviews/images" \
    -F "files=@$TMP/review.jpg;type=image/jpeg" -F "files=@$TMP/review.jpg;type=image/jpeg" \
    -F "files=@$TMP/review.jpg;type=image/jpeg" -F "files=@$TMP/review.jpg;type=image/jpeg")" "400"
  # 후기에 붙여 저장하면 목록에 사진이 나온다
  printf '{"rating":5,"content":"사진과 함께 남기는 후기입니다.","images":["%s"]}' "$RURL" > "$TMP/rphoto.json"
  RPOST="$(curl -s -b "$BCK" -X POST "$SHOP/products/$OPID/reviews" -H 'content-type: application/json' --data-binary "@$TMP/rphoto.json")"
  contains "사진 후기 등록" "$RPOST" '"id"'
  contains "목록 응답에 사진이 담긴다" "$(curl -s "$SHOP/products/$OPID/reviews")" "$RURL"
  # 같은 사람은 한 번만 쓴다(기존 규칙) — 아래 검사들이 이 후기를 쓰지 않게 지운다
  RID="$(curl -s -b "$BCK" "$SHOP/products/$OPID/reviews/eligibility" | jq_get "['reviewId']")"
  [[ -n "$RID" ]] && curl -s -b "$BCK" -X DELETE "$SHOP/reviews/$RID" -o /dev/null
fi

check "짧은 후기 차단" \
  "$(code -b "$BCK" -X POST "$SHOP/products/$OPID/reviews" -H 'content-type: application/json' \
      -d '{"rating":5,"content":"굿"}')" "400"
check "범위 밖 별점 차단" \
  "$(code -b "$BCK" -X POST "$SHOP/products/$OPID/reviews" -H 'content-type: application/json' \
      -d '{"rating":9,"content":"별점 조작 시도입니다"}')" "400"
RID="$(curl -s -b "$BCK" -X POST "$SHOP/products/$OPID/reviews" -H 'content-type: application/json' \
  -d '{"rating":4,"content":"배송이 빠르고 품질이 좋았습니다."}' | jq_get "['id']")"
[[ -n "$RID" ]] && ok "구매자 후기 작성" || bad "구매자 후기 작성"
check "같은 상품 재작성 차단" \
  "$(code -b "$BCK" -X POST "$SHOP/products/$OPID/reviews" -H 'content-type: application/json' \
      -d '{"rating":1,"content":"두 번째 후기 시도입니다"}')" "409"
contains "이미 작성 상태 안내" \
  "$(curl -s -b "$BCK" "$SHOP/products/$OPID/reviews/eligibility")" '"reason":"already_written"'

# 별점은 **키보드로도 매길 수 있어야 한다.**
#
# <b> 다섯 개에 클릭만 붙여 두었더니 Tab 으로 닿지 않았고, 스크린리더에는
# "★"가 뜻 없이 다섯 번 읽혔다. 버튼이어야 하고, 몇 점인지(aria-label)와
# 지금 고른 값(aria-pressed)을 말해야 한다.
STARS="$(curl -s "$API/api/render/page?path=shop/opt-item")"
contains "별점 선택기가 실려 나간다" "$STARS" "brick-rating-pick"
contains "별점이 지금 고른 값을 알린다" "$STARS" "aria-pressed"
absent   "별점에 <b> 를 쓰지 않는다" "$STARS" ">★</b>"
# 후기·문의 폼의 실패 안내도 **읽혀야** 한다. 색만 바꾸면 스크린리더에는 버튼을
# 눌렀는데 아무 일도 일어나지 않은 화면이다 — 로그인 화면이 그랬고, 여기 둘이
# 같은 상태였다(색은 danger 로 고정인데 role 이 없었다).
contains "후기 폼의 실패 안내가 읽힌다" "$STARS" 'brick-write-msg\" role=\"alert\"'

# 주문 상세가 **페이지 없이 선언 화면만 있는 사이트에서도** 열려야 한다.
#
# 주문번호는 `/shop` 라우터가 props 로 주는 길과 선언 화면(shop/orders)의
# pathTail 로 오는 길, 둘이 있다. 두 번째를 읽지 않아서 이 사이트에서는 상세가
# 아예 열리지 않았다 — 주소를 정확히 쳐도 목록이 다시 나왔고, 목록의 링크는
# /shop/orders/orders/… 라는 없는 주소를 가리켰다. 상세에 붙어 있는 것(입금
# 계좌·청약철회·현금영수증)도 전부 닿지 않았다.
ODETAIL="$(curl -s "$API/api/render/page?path=shop/orders/$BORDER_NO")"
contains "주문 상세가 열린다 (선언 화면만 있는 사이트)" "$ODETAIL" 'id=\"brick-order-detail\"'
contains "그 주문번호로 열린다" "$ODETAIL" "data-order-no=\\\"$BORDER_NO\\\""
contains "돌아갈 목록 주소가 자기 경로다" "$ODETAIL" 'data-base=\"/shop/orders\"'
OLIST="$(curl -s "$API/api/render/page?path=shop/orders")"
contains "목록도 열린다" "$OLIST" 'id=\"brick-order-list\"'
contains "목록 링크의 기준이 자기 경로다" "$OLIST" 'data-base=\"/shop/orders\"'
# 기준이 맞아도 거기에 '/orders' 를 덧붙이면 /shop/orders/orders/… 가 된다.
# 손님이 목록에서 주문을 누르면 목록이 다시 나오던 것이 정확히 이것이었다.
absent "그 기준에 경로를 한 번 더 덧붙이지 않는다" "$OLIST" "/orders/' + encodeURIComponent"


REVIEWS="$(curl -s "$SHOP/products/$OPID/reviews")"
contains "후기 목록 공개" "$REVIEWS" "배송이 빠르고"
contains "구매확인 배지" "$REVIEWS" '"verified":true'
[[ "$REVIEWS" != *'"order_no"'* ]] && ok "주문번호 비노출" || bad "주문번호가 노출됨"
contains "평균 별점 집계" "$REVIEWS" '"average":4'
contains "별점 분포" "$REVIEWS" '"distribution"'
contains "상품에 후기 수 반영" "$(curl -s "$SHOP/products/opt-item")" '"review_count":1'
contains "상품 평점 반영" "$(curl -s "$SHOP/products/opt-item")" '"rating_avg":4'

echo "── 후기 관리 (판매자)"
contains "관리 목록에 후기" "$(curl -s -b "$CK" "$SHOP/admin/reviews")" '"verified":true'
contains "판매자 답변 저장" \
  "$(curl -s -b "$CK" -X PUT "$SHOP/admin/reviews/$RID" -H 'content-type: application/json' \
      -d '{"admin_reply":"이용해 주셔서 감사합니다.","is_visible":true}')" '"ok":true'
contains "답변이 고객에게 보임" "$(curl -s "$SHOP/products/$OPID/reviews")" "감사합니다"
curl -s -b "$CK" -X PUT "$SHOP/admin/reviews/$RID" -H 'content-type: application/json' \
  -d '{"admin_reply":"이용해 주셔서 감사합니다.","is_visible":false}' >/dev/null
HIDDEN="$(curl -s "$SHOP/products/$OPID/reviews")"
contains "숨긴 후기는 목록에서 제외" "$HIDDEN" '"total":0'
contains "숨김 시 평점에서 제외" "$(curl -s "$SHOP/products/opt-item")" '"review_count":0'
contains "관리자는 숨긴 후기도 조회" \
  "$(curl -s -b "$CK" "$SHOP/products/$OPID/reviews")" '"is_visible":false'
curl -s -b "$CK" -X PUT "$SHOP/admin/reviews/$RID" -H 'content-type: application/json' \
  -d '{"admin_reply":"","is_visible":true}' >/dev/null
contains "표시 복구 후 평점 재계산" "$(curl -s "$SHOP/products/opt-item")" '"review_count":1'

echo "── 상품 문의"
check "비로그인 문의 차단" \
  "$(code -X POST "$SHOP/products/$OPID/inquiries" -H 'content-type: application/json' \
      -d '{"title":"질문","content":"내용"}')" "401"
check "제목 없는 문의 차단" \
  "$(code -b "$BCK" -X POST "$SHOP/products/$OPID/inquiries" -H 'content-type: application/json' \
      -d '{"title":"","content":"내용만 있음"}')" "400"
QID="$(curl -s -b "$BCK" -X POST "$SHOP/products/$OPID/inquiries" -H 'content-type: application/json' \
  -d '{"title":"배송 기간 문의","content":"언제 도착하나요?"}' | jq_get "['id']")"
[[ -n "$QID" ]] && ok "공개 문의 작성" || bad "공개 문의 작성"
SQID="$(curl -s -b "$BCK" -X POST "$SHOP/products/$OPID/inquiries" -H 'content-type: application/json' \
  -d '{"title":"주소 변경","content":"연락처 010-9999-8888로 변경해주세요","isSecret":true}' | jq_get "['id']")"
[[ -n "$SQID" ]] && ok "비밀 문의 작성" || bad "비밀 문의 작성"

PUBQ="$(curl -s "$SHOP/products/$OPID/inquiries")"
contains "공개 문의는 누구나 봄" "$PUBQ" "언제 도착하나요"
contains "비밀 문의 제목 가림" "$PUBQ" "비밀 문의입니다"
[[ "$PUBQ" != *"010-9999-8888"* ]] && ok "비밀 문의 내용 비노출(개인정보)" || bad "비밀 문의 내용 노출"
contains "작성자는 자기 비밀 문의 열람" \
  "$(curl -s -b "$BCK" "$SHOP/products/$OPID/inquiries")" "010-9999-8888"
contains "관리자는 비밀 문의 열람" \
  "$(curl -s -b "$CK" "$SHOP/products/$OPID/inquiries")" "010-9999-8888"
contains "상품에 문의 수 반영" "$(curl -s "$SHOP/products/opt-item")" '"inquiry_count":2'

contains "관리 목록에 미답변 표시" "$(curl -s -b "$CK" "$SHOP/admin/inquiries")" '"status_label":"미답변"'
contains "문의 답변 저장" \
  "$(curl -s -b "$CK" -X PUT "$SHOP/admin/inquiries/$QID" -H 'content-type: application/json' \
      -d '{"admin_reply":"주문 후 2~3일 내 도착합니다."}')" '"ok":true'
contains "답변 후 상태 변경" "$(curl -s "$SHOP/products/$OPID/inquiries")" '"status":"answered"'
contains "답변 내용 공개" "$(curl -s "$SHOP/products/$OPID/inquiries")" "2~3일"

echo "── 후기·문의 권한"
CCK="$TMP/other.txt"
curl -s -X POST "$API/api/register" -H 'content-type: application/json' \
  -d '{"email":"other@shop.test","password":"otherpass123","agreements":{"terms":true,"privacy":true,"third_party":true},"displayName":"제3자"}' >/dev/null
curl -s -c "$CCK" -X POST "$API/api/auth/login" -H 'content-type: application/json' \
  -d '{"email":"other@shop.test","password":"otherpass123"}' >/dev/null
check "남의 후기 수정 차단" \
  "$(code -b "$CCK" -X PUT "$SHOP/reviews/$RID" -H 'content-type: application/json' \
      -d '{"rating":1,"content":"남의 후기를 조작합니다"}')" "403"
check "남의 후기 삭제 차단" "$(code -b "$CCK" -X DELETE "$SHOP/reviews/$RID")" "403"
check "남의 문의 삭제 차단" "$(code -b "$CCK" -X DELETE "$SHOP/inquiries/$QID")" "403"
contains "본인 후기 수정" \
  "$(curl -s -b "$BCK" -X PUT "$SHOP/reviews/$RID" -H 'content-type: application/json' \
      -d '{"rating":5,"content":"다시 써보니 더 좋습니다."}')" '"ok":true'
contains "수정 후 평점 재계산" "$(curl -s "$SHOP/products/opt-item")" '"rating_avg":5'

echo "── 후기 XSS (저장형)"
XCK="$TMP/xss.txt"
curl -s -X POST "$API/api/register" -H 'content-type: application/json' \
  -d '{"email":"xss@shop.test","password":"xsspass123","agreements":{"terms":true,"privacy":true,"third_party":true},"displayName":"<img src=x onerror=alert(1)>"}' >/dev/null
curl -s -c "$XCK" -X POST "$API/api/auth/login" -H 'content-type: application/json' \
  -d '{"email":"xss@shop.test","password":"xsspass123"}' >/dev/null
printf '{"items":[{"productId":"%s","quantity":1}],"orderer":{"ordererName":"엑","ordererPhone":"010-3333-4444","postcode":"06236","address1":"서울"}}' "$OPID" > "$TMP/xorder.json"
XNO="$(curl -s -b "$XCK" -X POST "$SHOP/orders" -H 'content-type: application/json' --data-binary "@$TMP/xorder.json" | jq_get "['orderNo']")"
XOID="$(curl -s -b "$CK" "$SHOP/admin/orders" | python3 -c "
import sys,json
for o in json.load(sys.stdin)['items']:
    if o['order_no'] == '$XNO': print(o['id']); break")"
curl -s -b "$CK" -X PUT "$SHOP/admin/orders/$XOID" -H 'content-type: application/json' -d '{"status":"paid"}' >/dev/null
curl -s -b "$XCK" -X POST "$SHOP/products/$OPID/reviews" -H 'content-type: application/json' \
  -d '{"rating":3,"content":"<script>alert(1)</script>","images":["javascript:alert(1)","/uploads/ok.jpg"]}' >/dev/null
XREV="$(curl -s "$SHOP/products/$OPID/reviews")"
contains "후기 이미지 스킴 필터" "$XREV" '/uploads/ok.jpg'
[[ "$XREV" != *"javascript:alert"* ]] && ok "javascript: 이미지 제거" || bad "javascript: 이미지 통과"
# 렌더 시점 이스케이프 — 상세 블록 안의 클라이언트 스크립트가 esc()를 통과시킨다
contains "후기 영역 서버 렌더 포함" \
  "$(curl -s -X POST "$API/api/blocks/render" -H 'content-type: application/json' \
      -d '{"name":"brick-shop/product-detail","props":{"slug":"opt-item"}}')" "brick-pd-tabs"

echo "── 후기 정렬 · 사진 후기만 보기"
psql_q "INSERT INTO shop_reviews (id, product_id, author_name, rating, content, images, created_at)
        VALUES (gen_random_uuid(), '$OPID', '사진고객', 5, '실물 사진 올립니다', '[\"/uploads/a.jpg\",\"/uploads/b.jpg\"]', now() - interval '3 days'),
               (gen_random_uuid(), '$OPID', '불만고객', 1, '기대와 달랐습니다', '[]', now() + interval '1 minute')" >/dev/null
rating_first() { python3 -c "import sys,json;d=json.load(sys.stdin);print(d['items'][0]['rating'] if d['items'] else '')"; }
ratings_of()   { python3 -c "import sys,json;d=json.load(sys.stdin);print(','.join(str(i['rating']) for i in d['items']))"; }
photos_all()   { python3 -c "import sys,json;d=json.load(sys.stdin);print('yes' if d['items'] and all(i['images'] for i in d['items']) else 'no')"; }

RL_DEFAULT="$(curl -s "$SHOP/products/$OPID/reviews")"
check "기본은 최신순 (방금 넣은 1점이 먼저)" "$(echo "$RL_DEFAULT" | rating_first)" "1"
contains "사진 후기 수를 알려준다" "$RL_DEFAULT" '"photoCount":2'
check "별점 높은순" "$(curl -s "$SHOP/products/$OPID/reviews?sort=high" | rating_first)" "5"
check "별점 낮은순" "$(curl -s "$SHOP/products/$OPID/reviews?sort=low" | rating_first)" "1"
# 첫 항목만 보면 나머지가 뒤섞여도 통과한다 — 전체가 정렬되어 있는지 본다
# (구체적인 별점을 박지 않는다: 위의 "본인 후기 수정" 시험이 별점을 바꾼다)
sorted_check() { python3 -c "
import sys, json
r = [i['rating'] for i in json.load(sys.stdin)['items']]
print('desc' if r == sorted(r, reverse=True) else 'asc' if r == sorted(r) else 'mixed', len(r))
"; }
check "별점 높은순은 전체가 내림차순" "$(curl -s "$SHOP/products/$OPID/reviews?sort=high" | sorted_check)" "desc 4"
check "별점 낮은순은 전체가 오름차순" "$(curl -s "$SHOP/products/$OPID/reviews?sort=low" | sorted_check)" "asc 4"
check "모르는 정렬 값은 기본으로" "$(curl -s "$SHOP/products/$OPID/reviews?sort=../etc" | rating_first)" "1"
RL_PHOTO="$(curl -s "$SHOP/products/$OPID/reviews?photo=1")"
check "사진 후기만 — 전부 사진이 있다" "$(echo "$RL_PHOTO" | photos_all)" "yes"
contains "사진 후기만 — 총 개수가 2" "$RL_PHOTO" '"total":2'
# 필터를 켠 응답에도 photoCount 가 남아야 스위치를 다시 끌 수 있다
contains "사진 필터를 켜도 스위치가 남는다" "$RL_PHOTO" '"photoCount":2'
check "사진 필터와 정렬을 함께" "$(curl -s "$SHOP/products/$OPID/reviews?photo=1&sort=high" | ratings_of)" "5,3"
# 별점이 같으면 최신순 — 정해지지 않으면 "더 보기"에서 같은 후기가 두 번 보인다
psql_q "INSERT INTO shop_reviews (id, product_id, author_name, rating, content, created_at)
        VALUES (gen_random_uuid(), '$OPID', '동점고객', 5, '같은 별점 최신', now() + interval '2 minutes')" >/dev/null
contains "같은 별점 안에서는 최신 먼저" \
  "$(curl -s "$SHOP/products/$OPID/reviews?sort=high" | python3 -c "import sys,json;print(json.load(sys.stdin)['items'][0]['content'])")" "같은 별점 최신"
# 화면에 도구 자리가 있는가 (목록은 스크립트가 채우므로 자리와 문구를 본다)
# 블록 렌더는 JSON 을 돌려준다 — 따옴표가 이스케이프된 채로 찾으면 늘 어긋난다
render_block() { curl -s -X POST "$API/api/blocks/render" -H 'content-type: application/json' -d "$1" \
  | python3 -c "import sys,json;print(json.load(sys.stdin).get('html',''))"; }
DETAIL_HTML="$(render_block '{"name":"brick-shop/product-detail","props":{"slug":"opt-item"}}')"
contains "후기 도구 자리" "$DETAIL_HTML" 'data-review-tools'
contains "정렬 문구가 실려 있다" "$DETAIL_HTML" '별점 높은순'
contains "사진 후기만 문구" "$DETAIL_HTML" '사진 후기만'

# 후기·문의도 할 일이다 — 답변을 기다리는 것이 대시보드에 잡혀야 한다
DASH2="$(curl -s -b "$CK" "$API/api/admin/dashboard")"
contains "답변 안 한 후기가 할 일에 잡힌다" "$DASH2" "답변 "

echo "── 후기 · 문의 모아보기 (영카트 itemuselist · itemqalist)"
# 상품 상세 안에서만 보이던 후기 · 문의를 한 화면에. 손님 화면은 캐시되므로 DB 를 고친 뒤에는 nonce 를 붙인다
page_html() { # 경로 [쿠키]
  if [[ -n "${2:-}" ]]; then curl -s -b "$2" "$API/api/render/page?path=$1&_=$RANDOM$RANDOM"
  else curl -s "$API/api/render/page?path=$1&_=$RANDOM$RANDOM"; fi \
    | python3 -c "import sys,json;print(json.load(sys.stdin).get('html',''))"
}
first_of() { # html 낱말A 낱말B → 먼저 나오는 쪽
  python3 -c "
import sys
h=sys.stdin.read(); a=h.find(sys.argv[1]); b=h.find(sys.argv[2])
print('none' if a<0 or b<0 else ('A' if a<b else 'B'))" "$1" "$2"
}
RB="$(page_html 'shop/reviews')"
contains "후기 모아보기가 열린다" "$RB" 'id="brick-review-board"'
contains "여러 후기가 한 화면에" "$RB" '실물 사진 올립니다'
contains "후기마다 상품으로 가는 링크" "$RB" 'href="/shop/opt-item"'
contains "구매 확인 배지" "$RB" 'class="brick-verified"'
contains "후기 사진" "$RB" '/uploads/a.jpg'
absent "후기 본문은 이스케이프된다 (저장형 XSS)" "$RB" '<script>alert(1)</script>'
contains "  이스케이프된 채로 보인다" "$RB" '&lt;script&gt;alert(1)'
check "기본은 최신순" "$(echo "$RB" | first_of '같은 별점 최신' '실물 사진 올립니다')" "A"
check "별점 낮은순" "$(page_html 'shop/reviews&sort=low' | first_of '기대와 달랐습니다' '실물 사진 올립니다')" "A"
check "별점 높은순" "$(page_html 'shop/reviews&sort=high' | first_of '기대와 달랐습니다' '실물 사진 올립니다')" "B"
RBP="$(page_html 'shop/reviews&photo=1')"
contains "사진 후기만" "$RBP" '실물 사진 올립니다'
absent "  사진 없는 후기는 빠진다" "$RBP" '기대와 달랐습니다'
contains "  사진 후기 수를 알려 준다" "$RB" '사진 후기 2'
RBQ="$(page_html 'shop/reviews&q=%EA%B8%B0%EB%8C%80')"
contains "후기 내용으로 찾는다" "$RBQ" '기대와 달랐습니다'
absent "  찾지 않은 후기는 빠진다" "$RBQ" '실물 사진 올립니다'
contains "  검색어가 칸에 남는다" "$RBQ" 'value="기대"'
psql_q "UPDATE shop_reviews SET is_visible = false WHERE author_name = '불만고객'" >/dev/null
absent "숨긴 후기는 모아보기에도 없다" "$(page_html 'shop/reviews')" '기대와 달랐습니다'
psql_q "UPDATE shop_reviews SET is_visible = true WHERE author_name = '불만고객'" >/dev/null
# 목록에 없는 상품(판매 중지)과 성인 상품의 후기는 모아보기로 드러나지 않는다
printf '{"slug":"rb-stopped","name":"판매중지 상품","price":1000,"status":"draft"}' > "$TMP/rb1.json"
RBS="$(curl -s -b "$CK" -X POST "$SHOP/admin/products" -H 'content-type: application/json' --data-binary "@$TMP/rb1.json" | jq_get "['id']")"
printf '{"slug":"rb-adult","name":"성인 모아보기 상품","price":1000,"status":"selling","adult_only":true}' > "$TMP/rb2.json"
RBA="$(curl -s -b "$CK" -X POST "$SHOP/admin/products" -H 'content-type: application/json' --data-binary "@$TMP/rb2.json" | jq_get "['id']")"
psql_q "INSERT INTO shop_reviews (id, product_id, author_name, rating, content)
        VALUES (gen_random_uuid(), '$RBS', '가', 4, '판매중지상품후기'), (gen_random_uuid(), '$RBA', '나', 4, '성인상품후기')" >/dev/null
psql_q "INSERT INTO shop_inquiries (id, product_id, author_name, title, content)
        VALUES (gen_random_uuid(), '$RBS', '가', '판매중지상품문의', '내용'), (gen_random_uuid(), '$RBA', '나', '성인상품문의', '내용')" >/dev/null
RB2="$(page_html 'shop/reviews')"
absent "판매하지 않는 상품의 후기는 없다" "$RB2" '판매중지상품후기'
absent "성인 상품의 후기는 없다" "$RB2" '성인상품후기'

QB="$(page_html 'shop/qna')"
contains "문의 모아보기가 열린다" "$QB" 'id="brick-qna-board"'
contains "공개 문의의 제목" "$QB" '배송 기간 문의'
contains "  답변이 함께 있다" "$QB" '2~3일'
contains "  답변 상태 표시" "$QB" 'brick-rb-status is-done'
contains "비밀 문의는 자리만 보인다" "$QB" '비밀 문의입니다.'
absent "  비밀 문의의 내용은 싣지 않는다 (개인정보)" "$QB" '010-9999-8888'
absent "  비밀 문의의 제목도 싣지 않는다" "$QB" '주소 변경'
absent "판매하지 않는 상품의 문의는 없다" "$QB" '판매중지상품문의'
absent "성인 상품의 문의는 없다" "$QB" '성인상품문의'
# 제목을 가려도 그 낱말로 찾아 한 줄이 나오면 "누군가 그 말을 썼다" 가 샌다
QBQ="$(page_html 'shop/qna&q=010-9999')"
absent "비밀 문의의 내용으로는 찾아지지 않는다" "$QBQ" '비밀 문의입니다.'
contains "  빈 결과 안내" "$QBQ" '조건에 맞는 글이 없습니다'
QBB="$(page_html 'shop/qna' "$BCK")"
contains "작성자는 자기 비밀 문의를 본다" "$QBB" '010-9999-8888'
contains "  제목도" "$QBB" '주소 변경'
contains "작성자는 자기 비밀 문의를 찾는다" "$(page_html 'shop/qna&q=010-9999' "$BCK")" '주소 변경'
absent "다른 회원은 남의 비밀 문의를 못 본다" "$(page_html 'shop/qna' "$CCK")" '010-9999-8888'
contains "관리자는 비밀 문의를 본다" "$(page_html 'shop/qna' "$CK")" '010-9999-8888'
QBA="$(page_html 'shop/qna&status=answered')"
contains "답변완료만" "$QBA" '배송 기간 문의'
absent "  답을 기다리는 문의는 빠진다" "$QBA" '비밀 문의입니다.'
absent "답변대기만 — 답한 문의는 빠진다" "$(page_html 'shop/qna&status=open')" '배송 기간 문의'
contains "로그인하면 '내 문의' 가 있다" "$QBB" 'mine=1'
absent "  손님에게는 없다" "$QB" 'mine=1'
absent "내 문의 — 남의 문의는 빠진다" "$(page_html 'shop/qna&mine=1' "$CCK")" '배송 기간 문의'
contains "내 문의 — 내 것은 있다" "$(page_html 'shop/qna&mine=1' "$BCK")" '배송 기간 문의'

echo "── 상품정보 제공고시 (전자상거래법 제13조 제4항 · 영카트 it_info_gubun)"
# 칸이 없어서 운영자가 상세 설명 HTML 에 표를 손으로 그려야 했다
python3 -c 'import json;print(json.dumps({"slug":"info-shirt","name":"고시 티셔츠","price":10000,"status":"selling","info_type":"wear","info_text":"색상: 흰색\n제품소재 : 면 100%\n세탁 팁: <b>손세탁</b>\n색상: 흰색, 검정"}))' > "$TMP/info.json"
INFO_ID="$(curl -s -b "$CK" -X POST "$SHOP/admin/products" -H 'content-type: application/json' --data-binary "@$TMP/info.json" | jq_get "['id']")"
[[ -n "$INFO_ID" ]] && ok "품목과 항목을 적어 상품 등록" || bad "품목과 항목을 적어 상품 등록"
INFO_GET="$(curl -s -b "$CK" "$SHOP/admin/products/$INFO_ID")"
check "  수정 폼에 품목이 돌아온다" "$(printf '%s' "$INFO_GET" | jq_get "['info_type']")" "wear"
check "  법정 항목이 고시 순서대로 모두 · 적지 않은 항목은 '상품 상세설명 참조' · 더 적은 항목은 뒤에 · 같은 항목은 나중 것" \
  "$(printf '%s' "$INFO_GET" | python3 -c "import sys,json;print(json.load(sys.stdin)['info_text'].replace(chr(10),' / '))")" \
  "제품소재: 면 100% / 색상: 흰색, 검정 / 치수: 상품 상세설명 참조 / 제조자: 상품 상세설명 참조 / 세탁방법 및 취급시 주의사항: 상품 상세설명 참조 / 제조연월: 상품 상세설명 참조 / 품질보증기준: 상품 상세설명 참조 / A/S 책임자와 전화번호: 상품 상세설명 참조 / 세탁 팁: <b>손세탁</b>"
INFO_HTML="$(page_html 'shop/info-shirt')"
contains "  상품 화면에 고시 표가 나온다" "$INFO_HTML" 'class="brick-info-notice"'
contains "  항목과 내용" "$INFO_HTML" '<th scope="row">제품소재</th><td>면 100%</td>'
contains "  운영자가 적은 글은 이스케이프한다" "$INFO_HTML" '&lt;b&gt;손세탁&lt;/b&gt;'
absent "  태그가 그대로 나가지 않는다" "$INFO_HTML" '<b>손세탁</b>'
check "  상세 설명 다음에 고시 (상세 → 고시 → 후기)" "$(printf '%s' "$INFO_HTML" | first_of 'id="brick-pd-desc"' 'class="brick-info-notice"')" "A"
contains "  공개 API 도 이름 붙은 줄로" "$(curl -s "$SHOP/products/info-shirt")" '"info_notice":[{"label":"제품소재","value":"면 100%"}'
check "  모르는 품목은 400" "$(code -b "$CK" -X PUT "$SHOP/admin/products/$INFO_ID" -H 'content-type: application/json' \
  -d '{"slug":"info-shirt","name":"고시 티셔츠","price":10000,"status":"selling","info_type":"nope"}')" "400"
python3 -c 'import json;print(json.dumps({"slug":"info-shirt","name":"고시 티셔츠","price":10000,"status":"selling","info_type":"","info_text":"제품소재 면 100%"}))' > "$TMP/info-bad.json"
INFO_BAD="$(curl -s -b "$CK" -X PUT "$SHOP/admin/products/$INFO_ID" -H 'content-type: application/json' --data-binary "@$TMP/info-bad.json")"
contains "  '항목: 내용' 이 아닌 줄은 400 (무엇이 틀렸는지 말한다)" "$INFO_BAD" '항목: 내용'
check "  비우면 고시가 사라진다" "$(code -b "$CK" -X PUT "$SHOP/admin/products/$INFO_ID" -H 'content-type: application/json' \
  -d '{"slug":"info-shirt","name":"고시 티셔츠","price":10000,"status":"selling","info_type":"","info_text":""}')" "200"
absent "  비운 상품에는 표가 없다" "$(page_html 'shop/info-shirt')" 'class="brick-info-notice"'
contains "  관리 폼에 품목 35가지" "$(curl -s -b "$CK" "$API/api/admin/resources/brick-shop/products")" '"value":"digital_contents"'

echo "── 모바일 하단 구매 바 (내려 읽는 동안 살 수 있어야 한다)"
contains "하단 바가 있다" "$DETAIL_HTML" 'class="brick-buybar"'
contains "하단 바에 가격이 있다" "$DETAIL_HTML" 'class="brick-buybar-info"'
contains "하단 바에도 두 버튼" "$DETAIL_HTML" 'class="brick-buybar-msg"'
# 폼 **안**에 있어야 구매 스크립트가 묶는다 — 밖으로 나가면 눌러도 아무 일이 없다
inside_form() { /usr/bin/python3 -c "
import sys, re
h = sys.stdin.read()
m = re.search(r'<form class=\"brick-buy-form\".*?</form>', h, re.S)
print('yes' if m and 'brick-buybar' in m.group(0) else 'no')
"; }
check "하단 바가 구매 폼 안에 있다" "$(echo "$DETAIL_HTML" | inside_form)" "yes"
inside_form_acts() { /usr/bin/python3 -c "
import sys, re
m = re.search(r'<form class=.brick-buy-form.*?</form>', sys.stdin.read(), re.S)
print(m.group(0).count('data-act=') if m else 0)
"; }
# 버튼 수: 폼 안의 data-act 가 네 개(원래 둘 + 하단 둘)여야 스크립트가 넷 다 묶는다
# 재입고 알림 버튼(폼 밖)도 같은 속성을 쓰므로 전체를 세면 안 된다 — 폼 안만 센다
check "폼 안의 data-act 버튼이 네 개" "$(echo "$DETAIL_HTML" | inside_form_acts)" "4"
contains "좁은 화면에서만 나온다" "$DETAIL_HTML" '@media(max-width:640px)'
contains "테마가 비켜설 훅" "$DETAIL_HTML" '.brick-buybar-on .brick-quick'
# 품절 상품에는 구매 폼이 없으므로 바도 없다
psql_q "UPDATE shop_products SET status = 'soldout' WHERE slug = 'smoke-item'" >/dev/null
SOLDOUT_HTML="$(render_block '{"name":"brick-shop/product-detail","props":{"slug":"smoke-item"}}')"
contains "품절이면 재입고 알림 화면" "$SOLDOUT_HTML" 'brick-soldout-notice'
absent "품절 상품에는 하단 바가 없다" "$SOLDOUT_HTML" 'class="brick-buybar"'
psql_q "UPDATE shop_products SET status = 'selling' WHERE slug = 'smoke-item'" >/dev/null

echo "── 목록은 썸네일을, 상세는 원본을 (64px 칸에 2400px 사진을 내려보내지 않는다)"
# 관리자가 미디어에서 고른 것은 **원본** 주소다. 저장할 때 대응하는 썸네일을 함께 적어 둔다.
# 실제 업로드 경로로 사진을 하나 넣는다 — 미디어가 썸네일을 만드는 그 경로여야 의미가 있다
PNG_B64="iVBORw0KGgoAAAANSUhEUgAAAAgAAAAIAQMAAAD+wSzIAAAABlBMVEX///+/v7+jQ3Y5AAAADklEQVQI12P4AIX8EAgALgAD/aNpbtEAAAAASUVORK5CYII="
/usr/bin/python3 -c "
import base64, sys
open(sys.argv[1], 'wb').write(base64.b64decode(sys.argv[2]))
" "$TMP/pic.png" "$PNG_B64"
MEDIA="$(curl -s -b "$CK" -X POST "$API/api/media/upload" -F "file=@$TMP/pic.png;type=image/png")"
MEDIA_URL="$(echo "$MEDIA" | jq_get "['url']")"
MEDIA_THUMB="$(echo "$MEDIA" | jq_get "['thumbUrl']")"
[[ -n "$MEDIA_URL" ]] && ok "미디어 업로드" || bad "미디어 업로드 ($MEDIA)"
[[ "$MEDIA_THUMB" != "$MEDIA_URL" ]] && ok "미디어가 썸네일을 만든다" || bad "미디어가 썸네일을 만든다 ($MEDIA_THUMB)"
# 그 원본 주소로 상품을 만든다 — 상품은 목록용 주소를 스스로 찾아 적어야 한다
printf '{"slug":"thumb-item","name":"썸네일 상품","price":9000,"stock":5,"status":"selling","image_url":"%s"}' "$MEDIA_URL" > "$TMP/tp.json"
curl -s -b "$CK" -X POST "$SHOP/admin/products" -H 'content-type: application/json' --data-binary "@$TMP/tp.json" -o /dev/null
check "저장할 때 썸네일 주소를 찾아 적는다" "$(psql_q "SELECT thumb_url FROM shop_products WHERE slug = 'thumb-item'")" "$MEDIA_THUMB"
# 목록 API 는 썸네일을, 상세 API 는 원본을 준다
contains "목록은 썸네일" "$(curl -s "$SHOP/products?limit=50")" "$MEDIA_THUMB"
contains "상세는 원본" "$(curl -s "$SHOP/products/thumb-item")" "$MEDIA_URL"
# 검색 결과도 목록이다
contains "검색 결과도 썸네일" "$(curl -s -G "$API/api/search" --data-urlencode "q=썸네일")" "$MEDIA_THUMB"
# 외부 URL 을 직접 붙인 상품은 썸네일이 없다 — 그때는 원본을 쓰므로 화면은 깨지지 않는다
printf '{"slug":"ext-item","name":"외부사진 상품","price":9000,"stock":5,"status":"selling","image_url":"https://example.test/a.jpg"}' > "$TMP/ep.json"
curl -s -b "$CK" -X POST "$SHOP/admin/products" -H 'content-type: application/json' --data-binary "@$TMP/ep.json" -o /dev/null
check "외부 URL 은 썸네일이 없다" "$(psql_q "SELECT coalesce(thumb_url, 'NULL') FROM shop_products WHERE slug = 'ext-item'")" "NULL"
contains "그때는 목록도 원본을 쓴다" "$(curl -s "$SHOP/products?limit=50")" "https://example.test/a.jpg"
# 대표 사진을 바꾸면 목록용 주소도 따라 바뀐다 (안 하면 옛 썸네일이 남는다)
printf '{"slug":"thumb-item","name":"썸네일 상품","price":9000,"stock":5,"status":"selling","image_url":"https://example.test/b.jpg"}' > "$TMP/tp2.json"
TID="$(psql_q "SELECT id FROM shop_products WHERE slug = 'thumb-item'")"
curl -s -b "$CK" -X PUT "$SHOP/admin/products/$TID" -H 'content-type: application/json' --data-binary "@$TMP/tp2.json" -o /dev/null
check "사진을 바꾸면 썸네일도 갱신" "$(psql_q "SELECT coalesce(thumb_url, 'NULL') FROM shop_products WHERE slug = 'thumb-item'")" "NULL"

# 관리 화면은 **편집 원본**을 받아야 한다. 여기서 썸네일을 내려주면 운영자가 저장하는
# 순간 원본 자리에 썸네일이 박히고, 상세의 큰 사진이 400px 로 흐려진다(실제로 그랬다).
printf '{"slug":"trip-item","name":"왕복 상품","price":9000,"stock":5,"status":"selling","image_url":"%s"}' "$MEDIA_URL" > "$TMP/rt.json"
curl -s -b "$CK" -X POST "$SHOP/admin/products" -H 'content-type: application/json' --data-binary "@$TMP/rt.json" -o /dev/null
ADMIN_IMG="$(curl -s -b "$CK" "$SHOP/admin/products" | /usr/bin/python3 -c "
import sys, json
for it in json.load(sys.stdin)['items']:
    if it['slug'] == 'trip-item': print(it.get('image_url') or ''); break")"
check "관리 목록은 편집 원본을 준다" "$ADMIN_IMG" "$MEDIA_URL"
# 공유 미리보기(og:image) — 상품 링크를 카카오톡에 붙이면 그 상품 사진이 떠야 한다(전에는 사이트 공통 이미지였다)
# 렌더마다 다른 쿼리 값을 붙여 손님용 렌더 캐시(5분)를 우회한다 — DB 를 직접 고친 뒤에도 새로 그리게
og_img() { curl -s "$API/api/render/page?path=$1&_=$RANDOM$RANDOM" | python3 -c 'import sys,json,re;h=json.load(sys.stdin).get("html","");m=re.search(r"property=\"og:image\" content=\"([^\"]*)\"",h);print(m.group(1) if m else "NONE")'; }
check "상품을 공유하면 그 상품 사진이 미리보기로 나간다" "$(og_img shop/ext-item)" "https://example.test/a.jpg"
R="$(og_img shop/trip-item)"
[[ "$R" == http*"$MEDIA_URL" ]] && ok "올린 사진은 절대 주소로 낸다 (og:image 는 절대 주소여야 한다)" || bad "올린 사진의 og:image ($R)"
check "상품이 아닌 화면에는 상품 사진이 없다" "$(og_img shop/cart)" "NONE"
check "사이트맵에 상품 사진이 실린다" "$(sitemap_images_of "/shop/ext-item")" "https://example.test/a.jpg"
# 상한(10장)·중복·위험한 값 — 12장 중 //남의주소·javascript:·대표 사진과 같은 것을 빼고 10장
IMGS='["//evil.test/x.jpg","javascript:alert(1)","https://example.test/a.jpg","/i1.jpg","/i2.jpg","/i3.jpg","/i4.jpg","/i5.jpg","/i6.jpg","/i7.jpg","/i8.jpg","/i9.jpg","/i10.jpg","/i11.jpg"]'
psql_q "UPDATE shop_products SET images = '$IMGS'::jsonb WHERE slug = 'ext-item'" >/dev/null
SMI="$(sitemap_images_of "/shop/ext-item")"
check "사이트맵 상품 이미지는 10장까지" "$(echo "$SMI" | tr ',' '\n' | wc -l | tr -d ' ')" "10"
absent "//남의주소는 싣지 않는다" "$SMI" "evil.test"
absent "javascript: 는 싣지 않는다" "$SMI" "javascript"
check "같은 사진은 한 번만" "$(echo "$SMI" | tr ',' '\n' | sort | uniq -d | wc -l | tr -d ' ')" "0"
psql_q "UPDATE shop_products SET images = '[]'::jsonb WHERE slug = 'ext-item'" >/dev/null
R="$(sitemap_images_of "/shop/trip-item")"
[[ "$R" == http*"$MEDIA_URL" ]] && ok "올린 사진은 사이트맵에도 절대 주소로" || bad "사이트맵의 올린 사진 ($R)"
# 그 값을 그대로 되돌려 저장한다 — 화면이 하는 일과 같다
RTID="$(psql_q "SELECT id FROM shop_products WHERE slug = 'trip-item'")"
printf '{"slug":"trip-item","name":"왕복 상품","price":9000,"stock":5,"status":"selling","image_url":"%s"}' "$ADMIN_IMG" > "$TMP/rt2.json"
curl -s -b "$CK" -X PUT "$SHOP/admin/products/$RTID" -H 'content-type: application/json' --data-binary "@$TMP/rt2.json" -o /dev/null
check "관리 왕복이 대표 사진을 바꾸지 않는다" "$(psql_q "SELECT image_url FROM shop_products WHERE slug = 'trip-item'")" "$MEDIA_URL"
check "왕복 뒤에도 목록용 주소가 남는다" "$(psql_q "SELECT thumb_url FROM shop_products WHERE slug = 'trip-item'")" "$MEDIA_THUMB"

echo "── 쇼핑몰 설정 화면 (운영자가 배송비·입금 계좌를 바꿀 수 있는가)"
# 이 화면이 없던 동안 API 는 있는데 부르는 화면이 없어서, 계좌를 채우려면 curl 을 써야
# 했다 — 계좌가 비면 주문 완료 화면에 입금할 곳이 나오지 않는다.
SET_RES="$(curl -s -b "$CK" "$API/api/admin/resources/brick-shop/settings")"
contains "설정 화면이 선언되어 있다" "$SET_RES" '"kind":"settings"'
contains "입금 계좌 칸" "$SET_RES" '"name":"bankAccount"'
contains "배송비 칸" "$SET_RES" '"name":"shippingFee"'
SET_GET="$(curl -s -b "$CK" "$SHOP/admin/settings")"
printf '{"bankAccount":"○○은행 123-456 (예금주: 스모크)","shippingFee":4500,"freeShippingOver":30000,"returnShippingFee":3500,"pageSize":24}' > "$TMP/shopset.json"
SET_PUT="$(curl -s -b "$CK" -X PUT "$SHOP/admin/settings" -H 'content-type: application/json' --data-binary "@$TMP/shopset.json")"
contains "저장된다" "$SET_PUT" '"shippingFee":4500'
contains "계좌도 저장된다" "$SET_PUT" "예금주: 스모크"
# 설정 화면은 저장 결과를 그대로 폼에 다시 채운다 — GET 과 PUT 의 키가 같아야 한다.
# 다르면 저장 직후 그 칸이 빈칸이 되고, 한 번 더 누르면 값이 사라진 것처럼 보인다.
SHAPE="$(/usr/bin/python3 -c "
import json,sys
a=set(json.loads(sys.argv[1])); b=set(json.loads(sys.argv[2]))
print('same' if a==b else 'GET-'+','.join(sorted(a-b))+' PUT-'+','.join(sorted(b-a)))" "$SET_GET" "$SET_PUT")"
check "GET 과 PUT 의 모양이 같다" "$SHAPE" "same"
contains "손님 화면에 반영된다 (배송비)" \
  "$(curl -s -X POST "$API/api/blocks/render" -H 'content-type: application/json' \
      -d '{"name":"brick-shop/product-detail","props":{"slug":"smoke-item"}}')" "4,500원"
# 원래대로 되돌린다 — 뒤 절이 배송비를 전제한다
printf '{"bankAccount":"","shippingFee":3000,"freeShippingOver":50000,"returnShippingFee":3000,"pageSize":20}' > "$TMP/shopset0.json"
curl -s -b "$CK" -X PUT "$SHOP/admin/settings" -H 'content-type: application/json' --data-binary "@$TMP/shopset0.json" -o /dev/null

echo "── 스토어프론트 블록"
BLOCKS="$(curl -s "$API/api/blocks")"
contains "상품목록 블록" "$BLOCKS" "brick-shop/product-list"
contains "장바구니 블록" "$BLOCKS" "brick-shop/cart"
# 화면이 없으면 손님이 못 쓰는 기능이다 — 담아둔 상품을 다시 볼 화면
contains "위시리스트 블록" "$BLOCKS" "brick-shop/wishlist"
contains "최근 본 상품 블록" "$BLOCKS" "brick-shop/recent-views"
DETAIL="$(curl -s -X POST "$API/api/blocks/render" -H 'content-type: application/json' \
  -d '{"name":"brick-shop/product-detail","props":{"slug":"smoke-item"}}')"
contains "상품 상세 서버 렌더" "$DETAIL" "스모크 상품"
contains "JSON-LD 구조화 데이터(SEO)" "$DETAIL" "schema.org"
contains "상품명 XSS 이스케이프 준비" "$DETAIL" "brick-product-detail"
contains "후기·문의 탭 렌더" "$DETAIL" "상품후기"
GAL="$(curl -s -X POST "$API/api/blocks/render" -H 'content-type: application/json' \
  -d '{"name":"brick-shop/product-detail","props":{"slug":"opt-item"}}')"
contains "평점 별 표시" "$GAL" "brick-detail-rating"
contains "aggregateRating(SEO)" "$GAL" "AggregateRating"

echo "── 통계"
contains "매출 통계" "$(curl -s -b "$CK" "$SHOP/admin/stats")" "revenue"
contains "재고 부족 알림" "$(curl -s -b "$CK" "$SHOP/admin/stats")" "lowStock"

echo "── 주문 안내 메일 (주문서가 \"주문 안내를 받습니다\"라고 약속한다)"
# 그 약속을 서버가 지키지 않고 있었다 — 이메일 칸을 받아 두고 아무것도 보내지 않았다.
# SMTP 가 없으면 LogMailProvider 가 서버 로그에 본문을 찍으므로 내용까지 확인한다.
# 자기 상품·주문을 만든다 — 앞 절의 주문을 빌려 상태를 바꾸면 뒷 절이 깨진다.
printf '{"bankAccount":"○○은행 111-222-333 (예금주: 스모크)","shippingFee":3000,"freeShippingOver":50000,"returnShippingFee":3000,"pageSize":20,"notifyOrderMail":true}' > "$TMP/mailset.json"
curl -s -b "$CK" -X PUT "$SHOP/admin/settings" -H 'content-type: application/json' --data-binary "@$TMP/mailset.json" -o /dev/null
printf '{"slug":"mail-item","name":"안내메일 상품","price":12000,"stock":5,"status":"selling"}' > "$TMP/mp.json"
MPID="$(curl -s -b "$CK" -X POST "$SHOP/admin/products" -H 'content-type: application/json' \
  --data-binary "@$TMP/mp.json" | /usr/bin/python3 -c "import sys,json;print(json.load(sys.stdin)['id'])")"
printf '{"items":[{"productId":"%s","quantity":1}],"orderer":{"ordererName":"손님","ordererPhone":"010-3333-4444","ordererEmail":"guest@mail.test","postcode":"06236","address1":"서울"}}' "$MPID" > "$TMP/mo.json"
MORD="$(curl -s -X POST "$SHOP/orders" -H 'content-type: application/json' --data-binary "@$TMP/mo.json")"
MNO="$(echo "$MORD" | /usr/bin/python3 -c "import sys,json;print(json.load(sys.stdin)['orderNo'])")"
sleep 1
MLOG="$(cat "$TMP/api.log")"
contains "접수 안내가 나간다" "$MLOG" "to: guest@mail.test"
contains "제목에 주문번호" "$MLOG" "주문이 접수되었습니다 ($MNO)"
contains "무통장이면 입금 계좌를 알려준다" "$MLOG" "입금 계좌: ○○은행 111-222-333"
# 비회원은 주문번호를 옮겨 적지 않으면 다시 찾을 길이 없다 — 링크에 토큰을 실어야 한다
contains "비회원 조회 링크에 토큰" "$MLOG" "/shop/orders/$MNO?token="
contains "품목과 금액" "$MLOG" "안내메일 상품 × 1"

# 계좌는 메일에만 있으면 안 된다.
#
# 주문 완료 화면은 계좌를 보여 주지만, 그 화면을 닫고 나면 다시 볼 곳이 없었다.
# 무통장 입금은 보통 나중에 한다 — 은행 앱을 열고, 밤에, 다음 날. 그때 손님이
# 보는 화면이 주문 상세이고, 거기에는 "입금대기" 라고만 적혀 있었다. 브라우저로
# 확인했다: 계좌를 설정해 두어도 그 화면에는 나오지 않았다.
# 게다가 주문서의 이메일 칸은 **선택**이고, SMTP 가 없으면 메일 자체가 안 나간다.
MTOKEN="$(psql_q "SELECT guest_token FROM shop_orders WHERE order_no='$MNO'")"
ODETAIL="$(curl -s "$SHOP/orders/$MNO?token=$MTOKEN")"
contains "입금대기 주문을 조회하면 계좌가 함께 온다" "$ODETAIL" "○○은행 111-222-333"
# 다 낸 사람에게 계좌를 다시 보여 주면 한 번 더 내야 하나 싶게 만든다 — 아래 결제 확인 뒤에 본다

printf '{"orderNo":"%s","provider":"bank_transfer","providerTid":"mail-1","amount":15000}' "$MNO" > "$TMP/mpay.json"
curl -s -b "$CK" -X POST "$SHOP/payments/confirm" -H 'content-type: application/json' --data-binary "@$TMP/mpay.json" -o /dev/null
sleep 1
contains "입금 확인도 알린다" "$(cat "$TMP/api.log")" "결제가 확인되었습니다 ($MNO)"
absent "결제가 끝나면 계좌는 더 보여 주지 않는다" "$(curl -s "$SHOP/orders/$MNO?token=$MTOKEN")" "○○은행 111-222-333"

# 발송은 송장번호가 본체다. 전이 규칙상 preparing 을 지나야 shipped 가 된다.
MOID="$(curl -s -b "$CK" "$SHOP/admin/orders?status=paid" | /usr/bin/python3 -c "
import sys, json
for o in json.load(sys.stdin)['items']:
    if o['order_no'] == '$MNO': print(o['id'])")"
curl -s -b "$CK" -X PUT "$SHOP/admin/orders/$MOID" -H 'content-type: application/json' \
  -d '{"status":"preparing"}' -o /dev/null
curl -s -b "$CK" -X PUT "$SHOP/admin/orders/$MOID" -H 'content-type: application/json' \
  -d '{"status":"shipped","tracking_no":"1234567890"}' -o /dev/null
sleep 1

# 송장은 **나중에** 붙는 일이 더 많다.
#
# 한국 쇼핑몰의 실제 운영이 그렇다: 오전에 택배사에 넘기고 발송 처리, 송장은
# 저녁에 일괄 등록. 관리 화면도 "발송 처리" 와 "송장번호 입력 + 발송" 을 따로
# 두고 그 흐름을 인정한다. 그런데 나중에 붙인 송장은 아무것도 알리지 않아서,
# 손님은 송장 없는 발송 메일만 받고 주문 조회를 새로고침하게 된다.
BEFORE_TRK="$(grep -c "운송장 번호가 등록" "$TMP/api.log" || true)"
curl -s -b "$CK" -X PUT "$SHOP/admin/orders/$MOID" -H 'content-type: application/json' \
  -d '{"tracking_no":"9876543210"}' -o /dev/null
sleep 1
AFTER_TRK="$(grep -c "운송장 번호가 등록" "$TMP/api.log" || true)"
[[ "$AFTER_TRK" -gt "$BEFORE_TRK" ]] && ok "나중에 붙인 송장을 손님에게 알린다" \
  || bad "나중에 붙인 송장이 조용히 지나간다 (손님은 알 길이 없다)"
contains "그 메일에 송장이 실린다" "$(cat "$TMP/api.log")" "9876543210"
# 같은 값을 다시 저장하는 것은 알림이 아니다 — 목록을 통째로 다시 붙여넣는 일이 흔하다
curl -s -b "$CK" -X PUT "$SHOP/admin/orders/$MOID" -H 'content-type: application/json' \
  -d '{"tracking_no":"9876543210"}' -o /dev/null
sleep 1
check "같은 송장을 다시 저장하면 다시 알리지 않는다" \
  "$(grep -c "운송장 번호가 등록" "$TMP/api.log")" "$AFTER_TRK"
MLOG2="$(cat "$TMP/api.log")"
contains "발송도 알린다" "$MLOG2" "상품이 발송되었습니다 ($MNO)"
contains "송장번호가 들어간다" "$MLOG2" "송장번호: 1234567890"

# 취소·환불도 알린다. 손님이 가장 알고 싶은 두 시점이고, changeOrderStatus 를
# 부르는 자리가 여덜 곳이라 한 곳만 배선하면 나머지는 조용해진다.
printf '{"items":[{"productId":"%s","quantity":1}],"orderer":{"ordererName":"취소 손님","ordererPhone":"010-9999-0000","ordererEmail":"cancel@mail.test","postcode":"06236","address1":"서울"}}' "$MPID" > "$TMP/mo3.json"
CNO="$(curl -s -X POST "$SHOP/orders" -H 'content-type: application/json' --data-binary "@$TMP/mo3.json" | /usr/bin/python3 -c "import sys,json;print(json.load(sys.stdin)['orderNo'])")"
COID="$(curl -s -b "$CK" "$SHOP/admin/orders?status=pending" | /usr/bin/python3 -c "
import sys, json
for o in json.load(sys.stdin)['items']:
    if o['order_no'] == '$CNO': print(o['id'])")"
curl -s -b "$CK" -X PUT "$SHOP/admin/orders/$COID" -H 'content-type: application/json' \
  -d '{"status":"cancelled","note":"재고 부족"}' -o /dev/null
sleep 1
contains "취소도 알린다" "$(cat "$TMP/api.log")" "주문이 취소되었습니다 ($CNO)"

# 같은 상태로 다시 바꾸면 멱등 반환이므로 메일이 두 번 가지 않는다
curl -s -b "$CK" -X PUT "$SHOP/admin/orders/$COID" -H 'content-type: application/json' \
  -d '{"status":"cancelled"}' -o /dev/null
sleep 1
CANCEL_MAILS="$(grep -c "주문이 취소되었습니다 ($CNO)" "$TMP/api.log" || true)"
check "멱등 변경에는 메일이 다시 가지 않는다" "$CANCEL_MAILS" "1"

# 끌 수 있어야 한다 — 자기 메일 서버로 보내고 싶지 않은 운영자가 있다
printf '{"bankAccount":"","shippingFee":3000,"freeShippingOver":50000,"returnShippingFee":3000,"pageSize":20,"notifyOrderMail":false}' > "$TMP/mailoff.json"
curl -s -b "$CK" -X PUT "$SHOP/admin/settings" -H 'content-type: application/json' --data-binary "@$TMP/mailoff.json" -o /dev/null
printf '{"items":[{"productId":"%s","quantity":1}],"orderer":{"ordererName":"손님둘","ordererPhone":"010-5555-6666","ordererEmail":"off@mail.test","postcode":"06236","address1":"서울"}}' "$MPID" > "$TMP/mo2.json"
curl -s -X POST "$SHOP/orders" -H 'content-type: application/json' --data-binary "@$TMP/mo2.json" -o /dev/null
sleep 1
absent "끄면 보내지 않는다" "$(cat "$TMP/api.log")" "to: off@mail.test"

echo "── 결제하지 않은 주문은 재고를 영원히 붙잡지 않는다"
# 주문은 만들 때 재고를 잡는다(초과판매 방지). 그런데 입금하지 않은 무통장 주문,
# 결제창을 그냥 닫은 주문은 결제대기로 남아 **그 재고를 영원히 붙잡았다** — 되돌리는 길은
# 운영자가 하나씩 취소하는 것뿐이었다. 한정 수량이면 사지 않은 한 사람 때문에 다른
# 손님에게 품절로 보인다.
printf '{"slug":"hold-item","name":"한정 상품","price":9000,"stock":1,"status":"selling"}' > "$TMP/hp.json"
HPID="$(curl -s -b "$CK" -X POST "$SHOP/admin/products" -H 'content-type: application/json' \
  --data-binary "@$TMP/hp.json" | /usr/bin/python3 -c "import sys,json;print(json.load(sys.stdin)['id'])")"
hold_order() {  # hold_order <이메일> → 주문번호
  printf '{"items":[{"productId":"%s","quantity":1}],"orderer":{"ordererName":"보류손님","ordererPhone":"010-5555-6666","ordererEmail":"%s","postcode":"06236","address1":"서울"}}' "$HPID" "$1" > "$TMP/ho.json"
  curl -s -X POST "$SHOP/orders" -H 'content-type: application/json' --data-binary "@$TMP/ho.json" \
    | /usr/bin/python3 -c "import sys,json;print(json.load(sys.stdin).get('orderNo',''))"
}
unpaid_sweep() { curl -s -b "$CK" -X POST "$SHOP/admin/orders/unpaid-sweep"; }
# 그 주문번호의 메일만 본다 — 로그 전체에서 문구를 찾으면 **다른 주문의 메일**을 보고
# 통과한다(처음에 그랬다: 앞 절이 메일을 꺼 둔 채라 이 절의 주문엔 메일이 없었는데도 통과).
mail_of() {  # mail_of <주문번호> <제목 조각>
  /usr/bin/python3 - "$TMP/api.log" "$1" "$2" <<'PYM'
import re, sys
log = re.sub(r"\x1b\[[0-9;]*m", "", open(sys.argv[1], encoding="utf-8").read())
for block in log.split("[brick:mail]")[1:]:
    head = block.split("\n", 3)
    if f"({sys.argv[2]})" in block[:400] and sys.argv[3] in block[:400]:
        print(block[:1500])
PYM
}
# 앞 절("끄면 보내지 않는다")이 주문 메일을 꺼 둔 채 끝난다 — 이 절은 메일을 본다
curl -s -b "$CK" -X PUT "$SHOP/admin/settings" -H 'content-type: application/json' --data-binary "@$TMP/mailset.json" -o /dev/null
# 0021 의 채우기가 **우리 주문**을 옮겨 온 것으로 읽으면 그 주문들은 영원히
# 자동 취소에서 빠진다. 앞 절들이 만든 주문은 전부 그대로여야 한다. 아래에서 기한 경과를
# 흉내 내려고 created_at 을 과거로 돌리기 **전에** 본다 — 돌린 주문은 id 시각과 주문일이
# 벌어져 옮겨 온 것처럼 보인다(실제 코드는 주문일을 바꾸지 않는다).
psql_q "$(sed -n '/^UPDATE shop_orders SET imported_from/,/;$/p' "$ROOT/plugins/brick-shop/migrations/0021_order_origin.sql")" >/dev/null
check "0021 의 채우기는 우리가 만든 주문을 건드리지 않는다" \
  "$(psql_q "SELECT count(*) FROM shop_orders WHERE imported_from IS NOT NULL")" "0"
HNO="$(hold_order hold@mail.test)"
[[ -n "$HNO" ]] && ok "한정 상품 주문 (무통장)" || bad "한정 상품 주문"
contains "주문하면 재고를 잡는다" "$(curl -s "$SHOP/products/hold-item")" '"stock":0'
check "다른 손님에게는 품절" "$(code -X POST "$SHOP/orders" -H 'content-type: application/json' --data-binary "@$TMP/ho.json")" "409"
# 알리지 않은 기한으로 취소하면 안 된다 — 메일과 주문 조회가 기한을 말해야 한다
sleep 1
contains "접수 메일에 입금 기한" "$(mail_of "$HNO" "접수")" "입금 기한:"
HTOKEN="$(psql_q "SELECT guest_token FROM shop_orders WHERE order_no='$HNO'")"
contains "주문 조회에도 입금 기한" "$(curl -s "$SHOP/orders/$HNO?token=$HTOKEN")" '"depositDue"'
absent "기한 전에는 취소하지 않는다" "$(unpaid_sweep)" "$HNO"
check "기한 전 주문은 그대로 결제대기" "$(psql_q "SELECT status FROM shop_orders WHERE order_no='$HNO'")" "pending"

# 기한(기본 3일)이 지났다
psql_q "UPDATE shop_orders SET created_at = now() - interval '4 days' WHERE order_no='$HNO'" >/dev/null
contains "기한이 지나면 취소한다" "$(unpaid_sweep)" "$HNO"
check "주문은 취소 상태" "$(psql_q "SELECT status FROM shop_orders WHERE order_no='$HNO'")" "cancelled"
contains "왜 취소됐는지 이력에 남는다" "$(psql_q "SELECT cancelled_reason FROM shop_orders WHERE order_no='$HNO'")" "입금 기한"
contains "재고가 돌아왔다" "$(curl -s "$SHOP/products/hold-item")" '"stock":1'
H2="$(hold_order next@mail.test)"
[[ -n "$H2" ]] && ok "이제 다른 손님이 살 수 있다" || bad "이제 다른 손님이 살 수 있다"
sleep 1
contains "손님에게 자동 취소를 알린다 (내가 취소하지 않았는데 로 읽지 않게)" "$(mail_of "$HNO" "취소")" "입금 기한이 지나 주문이 자동으로 취소"

# 끄면 취소하지 않는다
printf '{"bankAccount":"○○은행 111-222-333 (예금주: 스모크)","shippingFee":3000,"freeShippingOver":50000,"returnShippingFee":3000,"pageSize":20,"notifyOrderMail":true,"depositDays":0}' > "$TMP/off.json"
curl -s -b "$CK" -X PUT "$SHOP/admin/settings" -H 'content-type: application/json' --data-binary "@$TMP/off.json" -o /dev/null
psql_q "UPDATE shop_orders SET created_at = now() - interval '40 days' WHERE order_no='$H2'" >/dev/null
absent "입금 기한을 0 으로 두면 취소하지 않는다" "$(unpaid_sweep)" "$H2"
curl -s -b "$CK" -X PUT "$SHOP/admin/settings" -H 'content-type: application/json' --data-binary "@$TMP/mailset.json" -o /dev/null

# 결제가 진행 중인 주문은 건드리지 않는다 — PG 승인을 기다리는 사이 취소하면 그 뒤
# 승인된 돈이 갈 곳이 없다(정기결제에서 실제로 났던 사고)
H2ID="$(psql_q "SELECT id FROM shop_orders WHERE order_no='$H2'")"
psql_q "INSERT INTO shop_payments (id, order_id, provider, status, amount)
        VALUES (gen_random_uuid(), '$H2ID', 'toss', 'requested', 12000)" >/dev/null
absent "결제 승인을 기다리는 주문은 취소하지 않는다" "$(unpaid_sweep)" "$H2"
psql_q "DELETE FROM shop_payments WHERE order_id='$H2ID' AND status='requested'" >/dev/null

# 개인결제 주문 — 재고가 없고 청구서가 자기 기한을 갖는다. 게다가 청구서는 만들어 둔 주문을
# 재사용하므로, 취소하면 그 청구서로는 영원히 결제할 수 없다
psql_q "UPDATE shop_orders SET is_direct_payment = true WHERE order_no='$H2'" >/dev/null
absent "개인결제 주문은 취소하지 않는다" "$(unpaid_sweep)" "$H2"
psql_q "UPDATE shop_orders SET is_direct_payment = false WHERE order_no='$H2'" >/dev/null

# 옮겨 온 주문 — 영카트의 몇 년 전 미입금 주문. 취소하면 차감한 적 없는 재고를 되돌리고
# 옛 손님에게 취소 메일이 한꺼번에 간다
psql_q "UPDATE shop_orders SET imported_from = 'youngcart' WHERE order_no='$H2'" >/dev/null
absent "옮겨 온 옛 주문은 취소하지 않는다" "$(unpaid_sweep)" "$H2"
psql_q "UPDATE shop_orders SET imported_from = NULL WHERE order_no='$H2'" >/dev/null
contains "표시를 걷으면 그제야 취소된다 (위의 셋이 조건 때문에 남았다는 증거)" "$(unpaid_sweep)" "$H2"

echo
echo "── 할 일이 답변만 남았을 때 (주문 상태를 통째로 바꾸므로 **맨 끝**에 둔다)"
# 앞 절의 주문을 빌려 쓰지 않고 상태를 바꾸는 검사는 뒷 절을 깨뜨린다 — 두 번 겪었다
psql_q "UPDATE shop_orders SET status = 'delivered' WHERE status IN ('pending','paid','preparing','shipped')" >/dev/null
psql_q "UPDATE shop_reviews SET admin_reply = NULL" >/dev/null
QUEUE_LINK2="$(curl -s -b "$CK" "$API/api/admin/dashboard" | /usr/bin/python3 -c "
import sys, json
for c in json.load(sys.stdin).get('cards', []):
    if c['title'] == '처리 대기': print(c.get('link') or '')")"
contains "주문이 없으면 답변 대기로 보낸다" "$QUEUE_LINK2" "reply=waiting"

echo "── 배송지 (열 번을 사도 열 번 적게 하지 않는다)"
#
# 주문서는 이름·연락처·우편번호·주소를 매번 처음부터 받았다. 회원으로 열 번을
# 사도 열 번을 적는다 — 장바구니 다음으로 이탈이 잦은 자리다.
A1='{"label":"집","receiverName":"구매자","receiverPhone":"010-1111-2222","postcode":"06236","address1":"서울 강남구 테헤란로 1","address2":"101호"}'
ADDR1="$(curl -s -b "$BCK" -X POST "$SHOP/me/addresses" -H 'content-type: application/json' -d "$A1")"
ADDR1_ID="$(echo "$ADDR1" | jq_get "['id']")"
[[ -n "$ADDR1_ID" ]] && ok "배송지 저장" || bad "배송지 저장 ($ADDR1)"
contains "첫 배송지는 자동으로 기본이 된다 (기본이 없으면 주문서가 고를 것이 없다)" "$ADDR1" '"isDefault":true'
check "비회원은 저장할 수 없다" "$(code -X POST "$SHOP/me/addresses" -H 'content-type: application/json' -d "$A1")" "401"
check "연락처 형식은 검사한다 (주문서와 같은 규칙)" \
  "$(code -b "$BCK" -X POST "$SHOP/me/addresses" -H 'content-type: application/json' \
      -d '{"receiverName":"구매자","receiverPhone":"없음","postcode":"06236","address1":"서울"}')" "400"

A2='{"label":"회사","receiverName":"구매자","receiverPhone":"010-3333-4444","postcode":"63000","address1":"제주시 첨단로 242"}'
ADDR2_ID="$(curl -s -b "$BCK" -X POST "$SHOP/me/addresses" -H 'content-type: application/json' -d "$A2" | jq_get "['id']")"
contains "두 번째는 기본이 아니다" "$(curl -s -b "$BCK" "$SHOP/me/addresses")" '"isDefault":false'
contains "기본을 옮길 수 있다" "$(curl -s -b "$BCK" -X POST "$SHOP/me/addresses/$ADDR2_ID/default")" '"ok":true'
check "기본은 회원당 하나뿐이다 (DB 가 지킨다)" \
  "$(psql_q "SELECT count(*) FROM shop_addresses WHERE is_default AND user_id=(SELECT id FROM users WHERE email='buyer@shop.test')")" "1"

# 같은 주소를 열 번 주문하면 목록이 열 줄이 된다 — 그 목록은 안 쓰느니만 못하다
REM='{"receiverName":"구매자","receiverPhone":"010-1111-2222","postcode":"06236","address1":"서울 강남구 테헤란로 1","address2":"101호"}'
contains "이미 있는 주소는 다시 만들지 않는다" \
  "$(curl -s -b "$BCK" -X POST "$SHOP/me/addresses/remember" -H 'content-type: application/json' -d "$REM")" '"saved":false'
check "목록은 그대로 2개" "$(psql_q "SELECT count(*) FROM shop_addresses WHERE user_id=(SELECT id FROM users WHERE email='buyer@shop.test')")" "2"

# 기본 배송지를 지우면 다음 것이 기본이 된다 — 기본 없는 목록은 주문서가 고를 것이 없다
curl -s -b "$BCK" -X DELETE "$SHOP/me/addresses/$ADDR2_ID" >/dev/null
check "지운 뒤에도 기본이 하나 있다" \
  "$(psql_q "SELECT count(*) FROM shop_addresses WHERE is_default AND user_id=(SELECT id FROM users WHERE email='buyer@shop.test')")" "1"


echo "── 관리 목록 검색 (손님이 전화로 물을 때 운영자가 하는 일)"
#
# 검색이 없으면 상태로 좁힌 뒤 서른 건씩 넘기며 이름을 눈으로 찾는다 —
# 그 시간에 손님은 기다린다. 주문이 오천 건인 가게에서는 못 찾는다.
# 한글 검색어는 주소에 그대로 넣을 수 없다 (서버가 400 으로 거절한다)
urlenc() { /usr/bin/python3 -c "import sys,urllib.parse;print(urllib.parse.quote(sys.argv[1]))" "$1"; }
SEARCH_ORDERS="$(curl -s -b "$CK" "$SHOP/admin/orders?q=$(urlenc '구매자')")"
contains "주문자 이름으로 찾는다" "$SEARCH_ORDERS" '"orderer_name":"구매자"'
NOHIT="$(curl -s -b "$CK" "$SHOP/admin/orders?q=$(urlenc '없는이름zzz')")"
contains "없는 이름은 0건" "$NOHIT" '"total":0'
# 표시된 건수와 실제 목록이 같은 조건을 써야 한다 — 다르면 "37건" 이라 적고 20건만 보여준다
check "건수와 목록이 같은 조건을 쓴다" \
  "$(echo "$NOHIT" | /usr/bin/python3 -c "
import sys, json
d = json.load(sys.stdin)
print('ok' if d['total'] == len(d['items']) else f\"{d['total']} vs {len(d['items'])}\")")" "ok"
# 연락처는 하이픈 없이 적는 운영자가 많다
contains "하이픈 없는 연락처로도 찾는다" \
  "$(curl -s -b "$CK" "$SHOP/admin/orders?q=01011112222")" '"order_no"'
#
# 주문번호는 통째로 붙여넣는 것이 가장 흔하다. 20만 건에서 재 보니 이름·연락처까지
# 함께 훑으면 278.6ms 였고, **주문번호만** 접두사로 맞추면 0.4ms 다(unique 인덱스).
# 다만 빠른 것보다 맞는 것이 먼저다 — 아래 셋이 그것을 지킨다.
ONE_NO="$(curl -s -b "$CK" "$SHOP/admin/orders" | /usr/bin/python3 -c "
import sys, json
print(json.load(sys.stdin)['items'][0]['order_no'])")"
contains "주문번호 전체로 찾는다" "$(curl -s -b "$CK" "$SHOP/admin/orders?q=$ONE_NO")" "\"order_no\":\"$ONE_NO\""
contains "주문번호 앞부분으로도 찾는다" \
  "$(curl -s -b "$CK" "$SHOP/admin/orders?q=${ONE_NO%%-*}")" "\"order_no\":\"$ONE_NO\""
# 열한 자리 숫자는 **주문번호가 아니라 휴대폰**이다 — 여기서 갈라지지 않으면 찾던 주문이 안 나온다
contains "열한 자리 숫자는 연락처로 본다" \
  "$(curl -s -b "$CK" "$SHOP/admin/orders?q=01011112222")" '"order_no"'
# 검색어의 % 는 글자다 — 이스케이프하지 않으면 그 한 글자로 전체가 나온다
check "%% 는 와일드카드가 아니다" \
  "$(curl -s -b "$CK" "$SHOP/admin/orders?q=%25" | jq_get "['total']")" "0"
contains "상품은 이름으로 찾는다" "$(curl -s -b "$CK" "$SHOP/admin/products?q=$(urlenc '머그')")" '"name"'
check "상품 검색도 없는 말은 0건" "$(curl -s -b "$CK" "$SHOP/admin/products?q=$(urlenc 'zzz없음')" | jq_get "['total']")" "0"
contains "관리 선언에 검색칸이 있다 (화면이 그것을 보고 그린다)" \
  "$(curl -s -b "$CK" "$API/api/admin/resources/brick-shop/orders")" '"searchable"'


echo
echo "── 관리자 첫 화면과 사이드바 — 일로 나눈다 (카페24 관리자의 주문·상품·고객)"
#
# 사이드바: 플러그인 열 개의 화면 서른 개가 한 줄에 섰다. 화면마다 묶음(section)을 선언한다.
NAV="$(curl -s -b "$CK" "$API/api/admin/nav")"
nav_section() { echo "$NAV" | /usr/bin/python3 -c "
import sys, json
for r in json.load(sys.stdin)['resources']:
    if r['plugin'] == 'brick-shop' and r['name'] == sys.argv[1]: print(r.get('section') or '-')" "$1"; }
check "주문은 주문 묶음" "$(nav_section orders)" "order"
check "취소·반품도 주문 묶음" "$(nav_section returns)" "order"
check "상품은 상품 묶음" "$(nav_section products)" "product"
check "쿠폰은 프로모션 묶음" "$(nav_section coupons)" "promotion"
check "쇼핑몰 설정은 설정 묶음" "$(nav_section settings)" "settings"

# 상태가 섞여 있어야 단언이 뜻을 갖는다 — 앞 절이 열린 주문을 전부 배송완료로 바꿔 두었다(0 = 0 은 아무것도 시험하지 않는다)
FLOW_NOS=($(psql_q "SELECT order_no FROM shop_orders ORDER BY created_at DESC LIMIT 3"))
psql_q "UPDATE shop_orders SET status = 'pending' WHERE order_no = '${FLOW_NOS[0]}'" >/dev/null
psql_q "UPDATE shop_orders SET status = 'shipped' WHERE order_no IN ('${FLOW_NOS[1]}', '${FLOW_NOS[2]}')" >/dev/null
DASHP="$(curl -s -b "$CK" "$API/api/admin/dashboard")"
# 판 하나를 꺼내 파이썬 식 하나를 돌린다 — 판이 없거나 실패면 'none'
panel_eval() { echo "$DASHP" | /usr/bin/python3 -c "
import sys, json
d = json.load(sys.stdin)
p = next((p for p in d.get('panels', []) if p['title'] == sys.argv[1]), None)
if not p or p['error']: print('none')
else:
    data = p['data']
    print(eval(sys.argv[2]))" "$1" "$2"; }
check "주문 현황 판은 단계 모양" "$(panel_eval '주문 현황' "data['kind']")" "steps"
step_value() { panel_eval '주문 현황' "next(s['value'] for s in data['groups'][0]['steps'] if s['link'].endswith('status=$1'))"; }
check "입금대기 칸 = 입금대기 주문 수" "$(step_value pending)" "$(psql_q "SELECT count(*) FROM shop_orders WHERE status = 'pending'")"
check "배송중 칸 = 배송중 주문 수 (둘 이상)" "$(step_value shipped)" "$(psql_q "SELECT count(*) FROM shop_orders WHERE status = 'shipped'")"
[[ "$(step_value shipped)" -ge 2 ]] && ok "배송중 칸이 0 이 아니다 (헛통과가 아니다)" || bad "배송중 칸이 0 이다"
# 칸의 링크는 그 건들만 보이는 목록이다 — 눌러서 전체가 나오면 운영자는 눈으로 찾는다
contains "입금대기 칸은 입금대기 목록으로" "$(panel_eval '주문 현황' "data['groups'][0]['steps'][0]['link']")" "orders?status=pending"

# 매출 막대는 판매 리포트와 **같은 정의**여야 한다 — 두 화면의 매출이 다르면 아무도 믿지 않는다
check "매출 추이는 막대 14개" "$(panel_eval '매출 추이' "len(data['points'])")" "14"
FROM14="$(psql_q "SELECT to_char((now() AT TIME ZONE 'Asia/Seoul')::date - 13, 'YYYY-MM-DD') AS d")"
TO14="$(psql_q "SELECT to_char((now() AT TIME ZONE 'Asia/Seoul')::date, 'YYYY-MM-DD') AS d")"
REPORT_NET="$(curl -s -b "$CK" "$SHOP/admin/reports/sales?from=$FROM14&to=$TO14&groupBy=day" | jq_get "['total']['net']")"
check "막대의 합 = 같은 기간 판매 리포트의 순매출" "$(panel_eval '매출 추이' "sum(x['value'] for x in data['points'])")" "$REPORT_NET"
[[ "${REPORT_NET:-0}" -gt 0 ]] && ok "그 기간에 매출이 있다 (0 = 0 이 아니다)" || bad "기간 매출이 0 이다 ($REPORT_NET)"
check "최근 주문 판의 첫 줄은 가장 최근 주문" \
  "$(panel_eval '최근 주문' "data['rows'][0]['link'].split('q=')[1]")" "$(psql_q "SELECT order_no FROM shop_orders ORDER BY created_at DESC LIMIT 1")"
check "최근 주문은 다섯 건까지" "$(panel_eval '최근 주문' "len(data['rows']) <= 5")" "True"
# 판이 실패하면 오류로 보인다 — 0 으로 보이는 것이 최악이다(카드와 같은 원칙)
check "판마다 실패 표시가 있다" "$(echo "$DASHP" | /usr/bin/python3 -c "import sys,json;print(all('error' in p for p in json.load(sys.stdin)['panels']))")" "True"

echo "── 주문 목록의 상태 탭 (입금대기 3 · 배송중 2 — 탭이 숫자를 말한다)"
facet() { curl -s -b "$CK" "$SHOP/admin/orders$1" | /usr/bin/python3 -c "
import sys, json
f = json.load(sys.stdin).get('facets', {}).get('status', {})
print(eval(sys.argv[1]))" "$2"; }
check "탭의 입금대기 수 = DB" "$(facet '' "f.get('pending', 0)")" "$(psql_q "SELECT count(*) FROM shop_orders WHERE status = 'pending'")"
# 건수는 상태 필터를 빼고 센다 — 배송중 탭을 보는 중에도 입금대기 탭의 숫자는 그대로여야 한다
check "다른 탭을 보는 중에도 건수는 같다" "$(facet '?status=shipped' "f.get('pending', 0)")" "$(facet '' "f.get('pending', 0)")"
# 검색어는 건수에도 걸린다 — 주문번호로 찾았으면 탭의 합은 1
check "검색하면 탭 건수도 그 검색 결과만" "$(facet "?q=${FLOW_NOS[0]}" "sum(f.values())")" "1"
contains "주문 상태 필터는 탭으로 그린다" "$(curl -s -b "$CK" "$API/api/admin/resources/brick-shop/orders")" '"display":"tabs"'

echo "── 상품 목록에 사진 (글자만 있는 목록은 이름을 읽어야 상품을 알아본다)"
check "대표 이미지가 목록 열이다" "$(curl -s -b "$CK" "$API/api/admin/resources/brick-shop/products" | /usr/bin/python3 -c "
import sys, json
print(next((f.get('inList') is True and f['type'] == 'image') for f in json.load(sys.stdin)['fields'] if f['name'] == 'image_url'))")" "True"

echo "── 잘못된 상품 id 는 500 이 아니라 '없는 상품' 이다"
# 빈 productId 하나로 PG 가 uuid 캐스팅에 실패해 500 이 났다 — 손님이 고칠 수 있는 입력 오류다
BAD_PID_BODY='{"items":[{"productId":"","quantity":1}],"orderer":{"ordererName":"손님","ordererPhone":"010-1111-2222","postcode":"06236","address1":"서울시"}}'
check "빈 상품 id 로 주문하면 404" "$(code -X POST "$SHOP/orders" -H 'content-type: application/json' -d "$BAD_PID_BODY")" "404"
BAD_OPT_BODY="{\"items\":[{\"productId\":\"$PID\",\"optionId\":\"not-a-uuid\",\"quantity\":1}],\"orderer\":{\"ordererName\":\"손님\",\"ordererPhone\":\"010-1111-2222\",\"postcode\":\"06236\",\"address1\":\"서울시\"}}"
check "uuid 가 아닌 옵션 id 도 404" "$(code -X POST "$SHOP/orders" -H 'content-type: application/json' -d "$BAD_OPT_BODY")" "404"
echo "── 매출 통계 화면 (리포트 API 는 있었는데 화면이 없었다 — 카페24의 \"통계\")"
RES_REP="$(curl -s -b "$CK" "$API/api/admin/resources/brick-shop/reports")"
check "통계 화면은 report 종류" "$(echo "$RES_REP" | jq_get "['kind']")" "report"
check "보기 셋 (기간별·상품별·분류별)" "$(echo "$RES_REP" | /usr/bin/python3 -c "import sys,json;print([v['code'] for v in json.load(sys.stdin)['reportViews']])")" "['sales', 'products', 'categories']"
check "통계는 통계 묶음" "$(nav_section reports)" "stats"
REP="$(curl -s -b "$CK" "$SHOP/admin/reports/view?view=sales&from=$FROM14&to=$TO14&groupBy=day")"
# 화면의 숫자는 리포트와 **같은 함수**에서 온다 — 다시 세면 두 화면이 갈라진다
check "기간별 표의 순매출 합 = 판매 리포트 순매출" "$(echo "$REP" | /usr/bin/python3 -c "import sys,json;print(sum(r['net'] for r in json.load(sys.stdin)['rows']))")" "$REPORT_NET"
check "일별 막대는 날마다 한 칸 (주문 없는 날도)" "$(echo "$REP" | /usr/bin/python3 -c "import sys,json;print(len(json.load(sys.stdin)['chart']['points']))")" "14"
check "요약의 첫 숫자는 순매출" "$(echo "$REP" | /usr/bin/python3 -c "import sys,json;print(json.load(sys.stdin)['summary'][0]['label'])")" "순매출"
contains "CSV 는 같은 기간의 리포트 경로" "$(echo "$REP" | jq_get "['csv']")" "/admin/reports/sales?from=$FROM14&to=$TO14"
check "CSV 경로가 실제로 CSV 를 준다" "$(curl -s -b "$CK" -o /dev/null -w '%{content_type}' "$SHOP$(echo "$REP" | jq_get "['csv']")")" "text/csv; charset=utf-8"
REP_P="$(curl -s -b "$CK" "$SHOP/admin/reports/view?view=products&from=$FROM14&to=$TO14")"
check "상품별 표의 순매출 합 = 상품 리포트 순매출 합" "$(echo "$REP_P" | /usr/bin/python3 -c "import sys,json;print(sum(r['net'] for r in json.load(sys.stdin)['rows']))")" \
  "$(curl -s -b "$CK" "$SHOP/admin/reports/products?from=$FROM14&to=$TO14&limit=50" | /usr/bin/python3 -c "import sys,json;print(sum(p['net'] for p in json.load(sys.stdin)['products']))")"
check "잘못된 날짜는 400 (500 이 아니다)" "$(code -b "$CK" "$SHOP/admin/reports/view?from=2026-02-30&to=2026-03-01")" "400"
check "비로그인은 통계를 못 본다 (쇼핑몰 관리 라우트의 관례대로 403)" "$(code "$SHOP/admin/reports/view")" "403"

echo "── 네이버쇼핑 상품 정보(EP) — 영카트 shop/price/naver.php · naver_summary.php 자리"
# 네이버가 이 주소를 읽어야 가게가 네이버쇼핑에 나온다. 켜지 않으면 없는 주소다
check "켜기 전에는 없다 (404)" "$(code "$SHOP/ep/naver")" "404"
SET_NOW="$(curl -s -b "$CK" "$SHOP/admin/settings")"
EP_ON="$(/usr/bin/python3 -c "import json,sys;d=json.loads(sys.argv[1]);d['naverEp']=True;print(json.dumps(d))" "$SET_NOW")"
printf '%s' "$EP_ON" > "$TMP/ep-on.json"
check "설정에서 켠다" "$(curl -s -b "$CK" -X PUT "$SHOP/admin/settings" -H 'content-type: application/json' --data-binary "@$TMP/ep-on.json" | jq_get "['naverEp']")" "True"
# 분류 세 단계 — category_name1 이 가장 큰 분류다
EPC1="$(curl -s -b "$CK" -X POST "$SHOP/admin/categories" -H 'content-type: application/json' -d '{"slug":"ep-c1","name":"생활"}' | jq_get "['id']")"
printf '{"slug":"ep-c2","name":"주방","parent_id":"%s"}' "$EPC1" > "$TMP/epc2.json"
EPC2="$(curl -s -b "$CK" -X POST "$SHOP/admin/categories" -H 'content-type: application/json' --data-binary "@$TMP/epc2.json" | jq_get "['id']")"
printf '{"slug":"ep-c3","name":"냄비","parent_id":"%s"}' "$EPC2" > "$TMP/epc3.json"
EPC3="$(curl -s -b "$CK" -X POST "$SHOP/admin/categories" -H 'content-type: application/json' --data-binary "@$TMP/epc3.json" | jq_get "['id']")"
mkprod() { # slug 이름 가격 추가JSON
  printf '{"slug":"%s","name":"%s","price":%s,"status":"selling","image_url":"/uploads/%s.jpg"%s}' "$1" "$2" "$3" "$1" "$4" > "$TMP/ep-$1.json"
  curl -s -b "$CK" -X POST "$SHOP/admin/products" -H 'content-type: application/json' --data-binary "@$TMP/ep-$1.json" | jq_get "['id']"
}
EPA="$(mkprod ep-pot '스텐\t냄비' 40000 ",\"category_id\":\"$EPC3\",\"info_type\":\"kitchenware\",\"info_text\":\"제조자: 달빛키친\\n제조국: 대한민국\"")"
EPB="$(mkprod ep-free '무료배송 수저' 9000 ',"free_shipping":true')"
EPN="$(mkprod ep-cheap '행주' 5000 ',"info_type":"etc"')"
mkprod ep-adult '성인 상품' 30000 ',"adult_only":true' >/dev/null
mkprod ep-out '재고 없음' 8000 ',"stock":0' >/dev/null
mkprod ep-opt '옵션 다 품절' 8000 ',"options_text":"빨강|0|0\n파랑|0|0"' >/dev/null
mkprod ep-hidden '숨긴 상품' 8000 '' >/dev/null
printf '{"slug":"ep-noimg","name":"사진 없음","price":8000,"status":"selling"}' > "$TMP/ep-noimg.json"
curl -s -b "$CK" -X POST "$SHOP/admin/products" -H 'content-type: application/json' --data-binary "@$TMP/ep-noimg.json" -o /dev/null
psql_q "UPDATE shop_products SET status = 'hidden' WHERE slug = 'ep-hidden'" >/dev/null
# 상품별 배송비 (영카트 it_sc_type 3 유료 · 4 수량별 · 2 조건부 무료) — 아래 "상품별 배송비" 에서 주문서 · 화면을 본다
SHA="$(mkprod ship-sofa '소파' 30000 ',"shipping_fee":20000')"
SHB="$(mkprod ship-water '생수' 5000 ',"shipping_fee":3000,"shipping_per_qty":2,"options_text":"500ml|0|\n2L|0|"')"
SHC="$(mkprod ship-rice '쌀' 30000 ',"shipping_fee":4000,"shipping_free_over":60000')"
SHD="$(mkprod ship-towel '수건' 5000 '')"
SHF="$(mkprod ship-spoon '젓가락' 9000 ',"free_shipping":true,"shipping_fee":7000')"
EPF="$(curl -s "$SHOP/ep/naver")"
check "탭으로 나눈 글 (text/plain)" "$(curl -s -o /dev/null -w '%{content_type}' "$SHOP/ep/naver")" "text/plain; charset=utf-8"
check "첫 줄은 칸 이름 (필수 칸이 영카트와 같은 이름)" "$(head -1 <<< "$EPF" | tr '\t' ',')" "id,title,price_pc,link,image_link,category_name1,category_name2,category_name3,category_name4,point,review_count,shipping,maker,origin"
# 한 줄을 칸 이름으로 읽는다 — 칸 수가 머리와 다르면 그 줄은 네이버가 버린다
ep_row() { /usr/bin/python3 -c "
import sys
lines=sys.argv[1].rstrip('\n').split('\n'); head=lines[0].split('\t')
for l in lines[1:]:
  c=l.split('\t')
  if len(c)!=len(head): print('칸수',len(c)); sys.exit()
  r=dict(zip(head,c))
  if r['id']==sys.argv[2]: print(eval(sys.argv[3])); sys.exit()
print('없음')" "$1" "$2" "$3"; }
check "상품명의 탭은 공백으로 (칸이 밀리지 않는다)" "$(ep_row "$EPF" "$EPA" "r['title']+'|'+r['price_pc']")" "스텐 냄비|40000"
check "주소는 절대 주소 (네이버는 사이트 안 경로를 열 수 없다)" "$(ep_row "$EPF" "$EPA" "r['link'].startswith('http') and r['link'].endswith('/shop/ep-pot') and r['image_link'].startswith('http') and r['image_link'].endswith('/uploads/ep-pot.jpg')")" "True"
check "분류는 큰 분류부터 세 단계" "$(ep_row "$EPF" "$EPA" "'/'.join([r['category_name1'],r['category_name2'],r['category_name3'],r['category_name4']])")" "생활/주방/냄비/"
check "분류 없는 상품도 category_name1 은 채운다 (필수)" "$(ep_row "$EPF" "$EPN" "r['category_name1']!=''")" "True"
# 배송비 — 주문서와 같은 규칙: 무료배송 상품 0, 기준(50,000) 이상 0, 아니면 기본 배송비
# 제조사 · 원산지 — 운영자가 상품정보 제공고시에 이미 적은 것을 쓴다 (두 번 적지 않게)
check "제조사 · 원산지는 고시의 제조자 · 제조국에서" "$(ep_row "$EPF" "$EPA" "r['maker']+'|'+r['origin']")" "달빛키친|대한민국"
check "  '상품 상세설명 참조' 는 값이 아니라 비운다 (품목만 고르고 적지 않은 상품)" "$(ep_row "$EPF" "$EPN" "r['maker']+'|'+r['origin']+'|'")" "||"
check "무료배송 상품은 0" "$(ep_row "$EPF" "$EPB" "r['shipping']")" "0"
check "기본 배송비" "$(ep_row "$EPF" "$EPN" "r['shipping']")" "3000"
check "상품별 배송비 상품은 그 배송비 (소파 20,000 · 생수 3,000 · 조건부 무료 기준 미만인 쌀 4,000)" "$(ep_row "$EPF" "$SHA" "r['shipping']")|$(ep_row "$EPF" "$SHB" "r['shipping']")|$(ep_row "$EPF" "$SHC" "r['shipping']")" "20000|3000|4000"
CNT_IDS="$(/usr/bin/python3 -c "
import sys;print(sorted(l.split('\t')[1] for l in sys.argv[1].rstrip('\n').split('\n')[1:] if l.split('\t')[1] in sys.argv[2].split(',')))" "$EPF" "성인 상품,재고 없음,옵션 다 품절,숨긴 상품,사진 없음,스텐 냄비,행주")"
check "팔 수 없는 상품은 싣지 않는다 (성인·재고 0·옵션 전부 품절·숨김·사진 없음)" "$CNT_IDS" "['스텐 냄비', '행주']"
# 요약 EP — 바뀐 것만, class(I/U/D)·update_time 을 붙여
psql_q "UPDATE shop_products SET created_at = now() - interval '3 days' WHERE slug = 'ep-free'" >/dev/null
EPS="$(curl -s "$SHOP/ep/naver/summary")"
check "요약 EP 의 칸 이름" "$(head -1 <<< "$EPS" | tr '\t' ',')" "id,title,price_pc,link,image_link,category_name1,category_name2,category_name3,category_name4,point,shipping,maker,origin,class,update_time"
check "새 상품은 I" "$(ep_row "$EPS" "$EPA" "r['class']")" "I"
check "전부터 있던 상품은 U" "$(ep_row "$EPS" "$EPB" "r['class']")" "U"
check "update_time 은 '연-월-일 시:분:초'" "$(ep_row "$EPS" "$EPA" "__import__('re').fullmatch(r'\d{4}-\d\d-\d\d \d\d:\d\d:\d\d', r['update_time']) is not None")" "True"
# 품절은 주문이 재고를 줄여도 수정 시각이 안 바뀐다 — 그래도 D 로 알려야 네이버에서 내려간다
psql_q "UPDATE shop_products SET stock = 0, updated_at = now() - interval '5 days' WHERE id = '$EPN'" >/dev/null
check "재고가 0 이 된 판매 중 상품은 D (수정 시각과 상관없이)" "$(ep_row "$(curl -s "$SHOP/ep/naver/summary")" "$EPN" "r['class']")" "D"
check "전체 EP 에서는 빠진다" "$(ep_row "$(curl -s "$SHOP/ep/naver")" "$EPN" "r['id']")" "없음"
printf '{"slug":"ep-free","name":"무료배송 수저","price":9000,"status":"soldout","free_shipping":true,"image_url":"/uploads/ep-free.jpg"}' > "$TMP/ep-free2.json"
curl -s -b "$CK" -X PUT "$SHOP/admin/products/$EPB" -H 'content-type: application/json' --data-binary "@$TMP/ep-free2.json" -o /dev/null
check "품절로 바꾸면 D" "$(ep_row "$(curl -s "$SHOP/ep/naver/summary")" "$EPB" "r['class']")" "D"
curl -s -b "$CK" -X DELETE "$SHOP/admin/products/$EPA" -o /dev/null
check "지운 상품도 D (행이 없어도 남긴 기록으로)" "$(ep_row "$(curl -s "$SHOP/ep/naver/summary")" "$EPA" "r['class']+'|'+r['title']")" "D|스텐 냄비"
check "지운 기록에 개인정보는 없다 (id·주소·이름·값만)" "$(psql_q "SELECT string_agg(column_name, ',' ORDER BY ordinal_position) AS c FROM information_schema.columns WHERE table_name = 'shop_ep_removed'")" "product_id,slug,name,price,removed_at"
EPO="$(mkprod ep-old '세 시간 전에 고친 상품' 7000 '')"
psql_q "UPDATE shop_products SET created_at = now() - interval '9 days', updated_at = now() - interval '3 hours' WHERE id = '$EPO'" >/dev/null
check "기본(24시간)에는 세 시간 전 변경이 있다" "$(ep_row "$(curl -s "$SHOP/ep/naver/summary")" "$EPO" "r['class']")" "U"
check "hours=1 이면 빠진다" "$(ep_row "$(curl -s "$SHOP/ep/naver/summary?hours=1")" "$EPO" "r['id']")" "없음"
# 끈다 — 다시 없는 주소
SET_NOW="$(curl -s -b "$CK" "$SHOP/admin/settings")"
/usr/bin/python3 -c "import json,sys;d=json.loads(sys.argv[1]);d['naverEp']=False;print(json.dumps(d))" "$SET_NOW" > "$TMP/ep-off.json"
curl -s -b "$CK" -X PUT "$SHOP/admin/settings" -H 'content-type: application/json' --data-binary "@$TMP/ep-off.json" -o /dev/null
check "끄면 요약 EP 도 없다" "$(code "$SHOP/ep/naver/summary")" "404"

echo "── 상품별 배송비 (영카트 조건부 무료 · 유료 · 수량별)"
# 쇼핑몰: 기본 3,000 · 50,000 이상 무료. 소파 20,000(따로) · 생수 2개마다 3,000 · 쌀 4,000(60,000 이상 무료) · 수건은 기본 · 젓가락은 무료배송
shipq() { # 상품ID:수량[:옵션ID] ... → 견적의 배송비|무료배송까지
  /usr/bin/python3 -c "
import json,sys
items=[]
for a in sys.argv[1:]:
  p=a.split(':'); it={'productId':p[0],'quantity':int(p[1])}
  if len(p)>2: it['optionId']=p[2]
  items.append(it)
print(json.dumps({'items':items}))" "$@" > "$TMP/shipq.json"
  curl -s -X POST "$SHOP/quote" -H 'content-type: application/json' --data-binary "@$TMP/shipq.json" \
    | python3 -c "import sys,json;d=json.load(sys.stdin);print(str(d['shippingFee'])+'|'+str(d['freeShippingRemaining']))"
}
check "유료: 상품별 배송비를 따로 받는다 (기본 배송비는 받지 않는다)" "$(shipq "$SHA:1")" "20000|0"
check "수량별: 2개마다 3,000 — 2개는 한 번, 3개는 두 번" "$(shipq "$SHB:2")/$(shipq "$SHB:3")" "3000|0/6000|0"
WOPTS="$(curl -s "$SHOP/products/ship-water" | python3 -c "import sys,json;d=json.load(sys.stdin);print(' '.join(o['id'] for o in d['options']))")"
read -r WO1 WO2 <<< "$WOPTS"
check "  옵션이 달라도 한 상품으로 센다 (500ml 1 + 2L 1 = 2개 → 한 번)" "$(shipq "$SHB:1:$WO1" "$SHB:1:$WO2")" "3000|0"
check "조건부 무료: 그 상품을 60,000 이상 사면 받지 않는다 (1개 4,000 · 2개 0)" "$(shipq "$SHC:1")/$(shipq "$SHC:2")" "4000|0/0|0"
check "기본 배송비 상품과 섞이면 더한다 (소파 20,000 + 수건 기본 3,000)" "$(shipq "$SHA:1" "$SHD:1")" "23000|45000"
# 영카트처럼 상품별 배송비 상품은 무료배송 기준 금액에 넣지 않는다 — 넣으면 소파 둘(60,000)로 행주 배송비까지 사라진다
check "  상품별 배송비 상품은 쇼핑몰 무료배송 기준 금액에 넣지 않는다 (소파 2 + 수건 1 → 기본 3,000 도 받는다)" "$(shipq "$SHA:2" "$SHD:1")" "23000|45000"
check "  무료배송 상품과 섞이면 상품별 배송비만 (무료배송을 켠 상품은 적어 둔 배송비가 있어도 받지 않는다)" "$(shipq "$SHA:1" "$SHF:1")" "20000|0"
check "기존처럼 기본 배송비 상품만이면 변함없다 (수건 1 → 3,000 · 무료배송까지 45,000)" "$(shipq "$SHD:1")" "3000|45000"
# 주문도 같은 계산으로 저장된다
printf '{"items":[{"productId":"%s","quantity":3}],"orderer":{"ordererName":"구매자","ordererPhone":"010-2222-3333","postcode":"06236","address1":"서울"}}' "$SHB" > "$TMP/shiporder.json"
SHIP_NO="$(curl -s -b "$BCK" -X POST "$SHOP/orders" -H 'content-type: application/json' --data-binary "@$TMP/shiporder.json" | jq_get "['orderNo']")"
check "주문에 상품별 배송비가 남는다 (생수 3개 → 6,000)" "$(psql_q "SELECT shipping_fee || '|' || total AS x FROM shop_orders WHERE order_no = '$SHIP_NO'")" "6000|21000"
# 상품 화면 · 구매 안내 — 주문서가 받는 그대로 적는다
WPAGE="$(page_html shop/ship-water)"
contains "상품 화면에 상품별 배송비 · 몇 개마다" "$WPAGE" "3,000원 (2개마다)"
contains "  구매 안내도 같은 말을 한다" "$WPAGE" "2개마다 한 번씩 받습니다"
RPAGE="$(page_html shop/ship-rice)"
contains "조건부 무료는 그 상품의 기준을 적는다 (쇼핑몰 기준 50,000 이 아니다)" "$RPAGE" "4,000원 (60,000원 이상 무료)"
contains "  구매 안내" "$RPAGE" "이 상품을 60,000원 이상 구매하시면 배송비가 없습니다"
check "잘못된 값은 막는다 (음수)" "$(code -b "$CK" -X POST "$SHOP/admin/products" -H 'content-type: application/json' -d '{"slug":"ship-bad","name":"x","price":100,"status":"selling","shipping_fee":-1}')" "400"
check "관리 화면에서 다시 읽는다" "$(curl -s -b "$CK" "$SHOP/admin/products/$SHB" | python3 -c "import sys,json;d=json.load(sys.stdin);print(d['shipping_fee'],d['shipping_free_over'],d['shipping_per_qty'])")" "3000 0 2"

echo "── 최소 · 최대 구매수량 (영카트 it_buy_min_qty · it_buy_max_qty)"
printf '{"slug":"qty-socks","name":"양말 묶음","price":3000,"status":"selling","buy_min_qty":2,"buy_max_qty":5,"options_text":"흰색|0|\\n검정|0|"}' > "$TMP/qs.json"
QS="$(curl -s -b "$CK" -X POST "$SHOP/admin/products" -H 'content-type: application/json' --data-binary "@$TMP/qs.json" | jq_get "['id']")"
read -r QO1 QO2 <<< "$(curl -s "$SHOP/products/qty-socks" | python3 -c "import sys,json;print(' '.join(o['id'] for o in json.load(sys.stdin)['options']))")"
qtyq() { # 옵션1수량 옵션2수량 → 견적 상태코드
  printf '{"items":[{"productId":"%s","optionId":"%s","quantity":%s},{"productId":"%s","optionId":"%s","quantity":%s}]}' "$QS" "$QO1" "$1" "$QS" "$QO2" "$2" > "$TMP/qq.json"
  code -X POST "$SHOP/quote" -H 'content-type: application/json' --data-binary "@$TMP/qq.json"
}
check "최소보다 적으면 주문할 수 없다 (흰색 1 + 검정 0)" "$(printf '{"items":[{"productId":"%s","optionId":"%s","quantity":1}]}' "$QS" "$QO1" > "$TMP/qq1.json"; code -X POST "$SHOP/quote" -H 'content-type: application/json' --data-binary "@$TMP/qq1.json")" "400"
check "  옵션을 더해 센다 (흰색 1 + 검정 1 = 2 → 된다)" "$(qtyq 1 1)" "200"
check "최대까지는 된다 (3 + 2 = 5)" "$(qtyq 3 2)" "200"
check "  최대를 넘으면 막는다 (3 + 3 = 6 — 옵션마다 보면 둘 다 5 이하라 통과한다)" "$(qtyq 3 3)" "400"
printf '{"items":[{"productId":"%s","optionId":"%s","quantity":1}],"orderer":{"ordererName":"구매자","ordererPhone":"010-2222-3333","postcode":"06236","address1":"서울"}}' "$QS" "$QO1" > "$TMP/qorder.json"
QERR="$(curl -s -b "$BCK" -X POST "$SHOP/orders" -H 'content-type: application/json' --data-binary "@$TMP/qorder.json")"
contains "주문도 막고 까닭을 말한다" "$QERR" "최소 2개 이상 주문해야 합니다"
# 장바구니는 보여 주되 그 상품을 살 수 없음으로 두고 까닭을 적는다 — 손님이 수량을 고친다
printf '{"productId":"%s","optionId":"%s","quantity":1}' "$QS" "$QO1" > "$TMP/qc1.json"
QGT="$(curl -s -X POST "$SHOP/cart" -H 'content-type: application/json' --data-binary "@$TMP/qc1.json" | jq_get "['guestToken']")"
check "장바구니: 살 수 없음 · 까닭 · 합계에서 뺀다" "$(curl -s "$SHOP/cart?guest=$QGT" | python3 -c "import sys,json;d=json.load(sys.stdin);i=d['items'][0];print(i['available'],i['issue'],d['subtotal'])")" "False 최소 2개 이상 주문해야 합니다 0"
QPAGE="$(page_html shop/qty-socks)"
contains "상품 화면: 수량 칸은 최소부터 · 최대까지" "$QPAGE" 'value="2" min="2" max="5"'
contains "  구매 수량을 적는다" "$QPAGE" "최소 2개 · 최대 5개"
check "최소가 최대보다 크면 저장하지 않는다" "$(code -b "$CK" -X POST "$SHOP/admin/products" -H 'content-type: application/json' -d '{"slug":"qty-bad","name":"x","price":100,"status":"selling","buy_min_qty":6,"buy_max_qty":5}')" "400"
check "기존 상품은 제한이 없다 (0/0)" "$(psql_q "SELECT buy_min_qty || '/' || buy_max_qty AS x FROM shop_products WHERE slug = 'smoke-item'")" "0/0"

echo "── 추가옵션 (영카트 io_type 1 — 쇼핑백 · 선물 포장)"
# 상품가 20,000 · 재고 10 · 최대 3개 · 2개마다 배송비 3,000 · 1개마다 500점 — 추가옵션은 이 어느 것에도 세지 않는다
printf '{"slug":"sup-shirt","name":"선물 셔츠","price":20000,"stock":10,"status":"selling","buy_max_qty":3,"shipping_fee":3000,"shipping_per_qty":2,"point_mode":"fixed","point_value":500,"options_text":"S|0|\\nM|0|4","supply_options_text":"쇼핑백|1000|5\\n선물 포장|2000|"}' > "$TMP/sup.json"
SUP="$(curl -s -b "$CK" -X POST "$SHOP/admin/products" -H 'content-type: application/json' --data-binary "@$TMP/sup.json" | jq_get "['id']")"
check "관리 화면: 선택옵션 · 추가옵션 칸을 따로 읽는다" "$(curl -s -b "$CK" "$SHOP/admin/products/$SUP" | python3 -c "import sys,json;d=json.load(sys.stdin);print(repr(d['options_text'])+'|'+repr(d['supply_options_text']))")" "'S\nM|0|4'|'쇼핑백|1000|5\n선물 포장|2000|'"
check "  추가옵션 가격이 음수면 저장하지 않는다" "$(code -b "$CK" -X POST "$SHOP/admin/products" -H 'content-type: application/json' -d '{"slug":"sup-bad","name":"x","price":100,"status":"selling","supply_options_text":"쇼핑백|-500|"}')" "400"
read -r SUP_S SUP_M SUP_BAG SUP_WRAP <<< "$(curl -s "$SHOP/products/sup-shirt" | python3 -c "
import sys,json;d=json.load(sys.stdin)
print(' '.join([o['id'] for o in d['options']] + [o['id'] for o in d['supplyOptions']]))")"
check "상품 API: 선택옵션과 추가옵션을 나눠 준다" "$(curl -s "$SHOP/products/sup-shirt" | python3 -c "
import sys,json;d=json.load(sys.stdin)
print(','.join(o['name'] for o in d['options'])+'|'+','.join(o['name'] for o in d['supplyOptions']))")" "S,M|쇼핑백,선물 포장"
supq() { # 옵션ID:수량 ... → 견적 JSON (상품은 선물 셔츠)
  /usr/bin/python3 -c "
import json,sys
print(json.dumps({'items':[{'productId':sys.argv[1],'optionId':a.split(':')[0],'quantity':int(a.split(':')[1])} for a in sys.argv[2:]]}))" "$SUP" "$@" > "$TMP/supq.json"
  curl -s -X POST "$SHOP/quote" -H 'content-type: application/json' --data-binary "@$TMP/supq.json"
}
check "추가옵션은 그 금액만 (셔츠 20,000 + 쇼핑백 1,000 × 2 = 22,000 — 상품가에 더하면 62,000)" "$(supq "$SUP_S:1" "$SUP_BAG:2" | python3 -c "
import sys,json;d=json.load(sys.stdin);b=[l for l in d['lines'] if l['optionId']=='$SUP_BAG'][0]
print(str(b['unitPrice'])+'|'+str(b['supply'])+'|'+str(d['subtotal']))")" "1000|True|22000"
SUPERR="$(supq "$SUP_BAG:1")"
contains "추가옵션만으로는 주문할 수 없다" "$SUPERR" "추가옵션은 상품과 함께 주문할 수 있습니다"
check "  상품과 함께면 된다" "$(supq "$SUP_M:1" "$SUP_WRAP:1" | jq_get "['subtotal']")" "22000"
check "최대 구매수량은 상품만 센다 (셔츠 3 + 쇼핑백 2 — 더하면 5개로 3개를 넘는다)" "$(supq "$SUP_S:3" "$SUP_BAG:2" | jq_get "['subtotal']")" "62000"
check "수량별 배송비도 상품만 센다 (셔츠 2 + 쇼핑백 2 → 3,000 한 번 — 더하면 6,000)" "$(shipq "$SUP:2:$SUP_S" "$SUP:2:$SUP_BAG")" "3000|0"
check "상품별 적립(1개마다 500점)은 상품에만 — 쇼핑백은 쇼핑몰 적립률을 따른다" "$(supq "$SUP_S:1" "$SUP_BAG:1" | python3 -c "
import sys,json;d=json.load(sys.stdin);print(','.join(l['pointMode'] for l in d['lines']))")" "fixed,default"
echo "── 추가옵션: 장바구니"
printf '{"productId":"%s","optionId":"%s","quantity":1}' "$SUP" "$SUP_BAG" > "$TMP/supc-bag.json"
contains "상품 없이 추가옵션만 담지 못한다" "$(curl -s -X POST "$SHOP/cart" -H 'content-type: application/json' --data-binary "@$TMP/supc-bag.json")" "추가옵션은 상품을 먼저 담은 뒤 고를 수 있습니다"
printf '{"productId":"%s","optionId":"%s","quantity":1}' "$SUP" "$SUP_S" > "$TMP/supc-s.json"
SGT="$(curl -s -X POST "$SHOP/cart" -H 'content-type: application/json' --data-binary "@$TMP/supc-s.json" | jq_get "['guestToken']")"
printf '{"productId":"%s","optionId":"%s","quantity":2,"guestToken":"%s"}' "$SUP" "$SUP_BAG" "$SGT" > "$TMP/supc-bag2.json"
check "  상품을 담은 뒤에는 담긴다" "$(code -X POST "$SHOP/cart" -H 'content-type: application/json' --data-binary "@$TMP/supc-bag2.json")" "200"
check "  장바구니: 쇼핑백 줄은 추가옵션 · 1,000원 · 합계 22,000" "$(curl -s "$SHOP/cart?guest=$SGT" | python3 -c "
import sys,json;d=json.load(sys.stdin);b=[i for i in d['items'] if i['supply']][0];print(b['optionName'],b['unitPrice'],d['subtotal'])")" "쇼핑백 1000 22000"
SMAIN="$(curl -s "$SHOP/cart?guest=$SGT" | python3 -c "import sys,json;print([i['id'] for i in json.load(sys.stdin)['items'] if not i['supply']][0])")"
curl -s -X DELETE "$SHOP/cart/$SMAIN?guest=$SGT" -o /dev/null
check "상품을 지우면 딸린 추가옵션도 지운다 (쇼핑백만 남지 않는다)" "$(curl -s "$SHOP/cart?guest=$SGT" | python3 -c "import sys,json;print(len(json.load(sys.stdin)['items']))")" "0"
echo "── 추가옵션: 주문 · 취소"
printf '{"items":[{"productId":"%s","optionId":"%s","quantity":1},{"productId":"%s","optionId":"%s","quantity":2}],"orderer":{"ordererName":"구매자","ordererPhone":"010-2222-3333","postcode":"06236","address1":"서울"}}' "$SUP" "$SUP_S" "$SUP" "$SUP_BAG" > "$TMP/suporder.json"
SUP_NO="$(curl -s -b "$BCK" -X POST "$SHOP/orders" -H 'content-type: application/json' --data-binary "@$TMP/suporder.json" | jq_get "['orderNo']")"
check "주문 금액 (22,000 + 배송비 3,000)" "$(psql_q "SELECT subtotal || '|' || total AS x FROM shop_orders WHERE order_no = '$SUP_NO'")" "22000|25000"
check "  주문 항목에 추가옵션을 적는다" "$(psql_q "SELECT string_agg(coalesce(option_name, '-') || ':' || unit_price || ':' || is_supply, ',' ORDER BY is_supply) AS x FROM shop_order_items oi JOIN shop_orders o ON o.id = oi.order_id WHERE o.order_no = '$SUP_NO'")" "S:20000:false,쇼핑백:1000:true"
# S 는 옵션 재고를 비웠다 — 상품 재고로 판다. 예전에는 견적은 상품 재고로 보고 주문은 옵션에서 깎으려다 "재고 부족" 으로 막혔다
check "  재고: 셔츠 10 → 9 (S 는 상품 재고 · 쇼핑백이 상품 재고를 깎지 않는다) · 쇼핑백 5 → 3 · 판매수량 1" "$(psql_q "SELECT p.stock || '|' || o.stock || '|' || p.sold_count AS x FROM shop_products p JOIN shop_product_options o ON o.product_id = p.id WHERE o.id = '$SUP_BAG'")" "9|3|1"
SUP_OID="$(psql_q "SELECT id FROM shop_orders WHERE order_no = '$SUP_NO'")"
curl -s -b "$CK" -X PUT "$SHOP/admin/orders/$SUP_OID" -H 'content-type: application/json' -d '{"status":"cancelled","note":"추가옵션 취소"}' -o /dev/null
check "취소하면 되돌린다: 셔츠 10 · 쇼핑백 5 · 판매수량 0 (쇼핑백 2개가 상품 재고에 더해지지 않는다)" "$(psql_q "SELECT p.stock || '|' || o.stock || '|' || p.sold_count AS x FROM shop_products p JOIN shop_product_options o ON o.product_id = p.id WHERE o.id = '$SUP_BAG'")" "10|5|0"
# 옵션 재고가 있는 옵션은 옵션에서만 깎고 옵션으로만 되돌린다 — 예전에는 취소하면 깎은 적 없는 상품 재고까지 늘었다
printf '{"items":[{"productId":"%s","optionId":"%s","quantity":1}],"orderer":{"ordererName":"구매자","ordererPhone":"010-2222-3333","postcode":"06236","address1":"서울"}}' "$SUP" "$SUP_M" > "$TMP/supm.json"
SUP_NOM="$(curl -s -b "$BCK" -X POST "$SHOP/orders" -H 'content-type: application/json' --data-binary "@$TMP/supm.json" | jq_get "['orderNo']")"
check "옵션 재고가 있는 M 은 옵션에서 깎는다 (M 4 → 3 · 셔츠 10 그대로)" "$(psql_q "SELECT o.stock || '|' || p.stock AS x FROM shop_product_options o JOIN shop_products p ON p.id = o.product_id WHERE o.id = '$SUP_M'")" "3|10"
curl -s -b "$CK" -X PUT "$SHOP/admin/orders/$(psql_q "SELECT id FROM shop_orders WHERE order_no = '$SUP_NOM'")" -H 'content-type: application/json' -d '{"status":"cancelled"}' -o /dev/null
check "  취소하면 옵션으로만 되돌린다 (M 4 · 셔츠 10 — 11 이 아니다)" "$(psql_q "SELECT o.stock || '|' || p.stock AS x FROM shop_product_options o JOIN shop_products p ON p.id = o.product_id WHERE o.id = '$SUP_M'")" "4|10"
# 재고를 비운(무한) 추가옵션도 상품 재고로 되돌리지 않는다 — 쇼핑백은 제 재고가 있어 옵션 쪽으로 가므로 이것으로 본다
printf '{"items":[{"productId":"%s","optionId":"%s","quantity":1},{"productId":"%s","optionId":"%s","quantity":2}],"orderer":{"ordererName":"구매자","ordererPhone":"010-2222-3333","postcode":"06236","address1":"서울"}}' "$SUP" "$SUP_S" "$SUP" "$SUP_WRAP" > "$TMP/supw.json"
SUP_NOW="$(curl -s -b "$BCK" -X POST "$SHOP/orders" -H 'content-type: application/json' --data-binary "@$TMP/supw.json" | jq_get "['orderNo']")"
curl -s -b "$CK" -X PUT "$SHOP/admin/orders/$(psql_q "SELECT id FROM shop_orders WHERE order_no = '$SUP_NOW'")" -H 'content-type: application/json' -d '{"status":"cancelled"}' -o /dev/null
check "선물 포장(재고 무한) 주문을 취소해도 셔츠 재고는 10 (12 가 아니다)" "$(psql_q "SELECT stock FROM shop_products WHERE id = '$SUP'")" "10"
# 교환은 같은 종류로만 — 셔츠를 쇼핑백으로 바꾸면 20,000원짜리를 1,000원짜리로 받는다
SUP_NO2="$(curl -s -b "$BCK" -X POST "$SHOP/orders" -H 'content-type: application/json' --data-binary "@$TMP/suporder.json" | jq_get "['orderNo']")"
SUP_OID2="$(psql_q "SELECT id FROM shop_orders WHERE order_no = '$SUP_NO2'")"
for st in paid preparing shipped delivered; do
  curl -s -b "$CK" -X PUT "$SHOP/admin/orders/$SUP_OID2" -H 'content-type: application/json' -d "{\"status\":\"$st\"}" -o /dev/null
done
SUP_ITEM="$(psql_q "SELECT oi.id FROM shop_order_items oi WHERE oi.order_id = '$SUP_OID2' AND NOT oi.is_supply")"
printf '{"kind":"exchange","reasonCode":"size_or_color","items":[{"orderItemId":"%s","quantity":1,"exchangeOptionId":"%s"}]}' "$SUP_ITEM" "$SUP_WRAP" > "$TMP/supex.json"
check "교환: 상품을 추가옵션으로 바꾸지 못한다" "$(code -b "$BCK" -X POST "$SHOP/orders/$SUP_NO2/returns" -H 'content-type: application/json' --data-binary "@$TMP/supex.json")" "400"
printf '{"kind":"exchange","reasonCode":"size_or_color","items":[{"orderItemId":"%s","quantity":1,"exchangeOptionId":"%s"}]}' "$SUP_ITEM" "$SUP_M" > "$TMP/supex2.json"
check "  같은 종류(S → M)는 된다" "$(code -b "$BCK" -X POST "$SHOP/orders/$SUP_NO2/returns" -H 'content-type: application/json' --data-binary "@$TMP/supex2.json")" "200"
echo "── 추가옵션: 상품 화면"
SPAGE="$(page_html shop/sup-shirt)"
contains "추가옵션은 수량 칸으로 (그 금액)" "$SPAGE" "data-supply=\"$SUP_BAG\" data-price=\"1000\""
absent "  선택옵션 고르는 칸에 넣지 않는다" "$SPAGE" "<option value=\"$SUP_BAG\""
contains "  선택옵션은 그대로 고르는 칸에" "$SPAGE" "<option value=\"$SUP_S\""
check "상품별 매출의 수량은 상품만 (배송완료 주문: S 1 + 쇼핑백 2 → 1)" "$(curl -s -b "$CK" "$SHOP/admin/reports/products?from=$(psql_q "SELECT to_char(now() AT TIME ZONE 'Asia/Seoul', 'YYYY-MM-DD')")&to=$(psql_q "SELECT to_char(now() AT TIME ZONE 'Asia/Seoul', 'YYYY-MM-DD')")&limit=500" | python3 -c "
import sys,json;print([p['qty'] for p in json.load(sys.stdin)['products'] if p['productName']=='선물 셔츠'][0])")" "1"
# 선택옵션이 모두 품절이면 쇼핑백이 남아도 팔 수 없다 — EP 에 올리지 않고 재입고 알림은 상품 단위로 받는다
SUPOUT="$(mkprod sup-out '품절 셔츠' 20000 ',"options_text":"S|0|0","supply_options_text":"쇼핑백|1000|"')"
# 위에서 EP 를 껐다 — 켜지 않고 보면 404 라 "없음" 이 저절로 맞는다(역검증이 잡았다). 올라가는 상품을 함께 본다
curl -s -b "$CK" "$SHOP/admin/settings" | /usr/bin/python3 -c "import json,sys;d=json.load(sys.stdin);d['naverEp']=True;print(json.dumps(d))" > "$TMP/ep-on2.json"
curl -s -b "$CK" -X PUT "$SHOP/admin/settings" -H 'content-type: application/json' --data-binary "@$TMP/ep-on2.json" -o /dev/null
SUPIN="$(mkprod sup-in '재고 셔츠' 20000 ',"options_text":"S|0|3","supply_options_text":"쇼핑백|1000|"')"
SUPEP="$(curl -s "$SHOP/ep/naver")"
check "EP: 선택옵션이 남으면 올리고, 모두 품절이면 추가옵션이 남아도 올리지 않는다" "$(ep_row "$SUPEP" "$SUPIN" "r['title']")|$(ep_row "$SUPEP" "$SUPOUT" "r['title']")" "재고 셔츠|없음"
mkprod sup-only '쇼핑백만 있는 상품' 20000 ',"stock":0,"supply_options_text":"쇼핑백|1000|"' >/dev/null
contains "재입고 알림: 추가옵션만 있는 품절 상품은 상품 단위로 받는다 (옵션을 고르라고 하지 않는다)" "$(curl -s -X POST "$SHOP/products/sup-only/restock-alert" -H 'content-type: application/json' -d '{"email":"sup@x.test"}')" '"productName":"쇼핑백만 있는 상품","optionName":null'
check "추가옵션 없는 상품의 옵션은 그대로 선택옵션 (기존 데이터)" "$(psql_q "SELECT count(*) FROM shop_product_options WHERE kind = 'supply' AND product_id NOT IN (SELECT id FROM shop_products WHERE slug LIKE 'sup-%')")" "0"


echo "── 착불 배송 (영카트 it_sc_method 1)"
# 소파: 상품별 배송비 30,000 착불 · 의자: 10,000 착불이고 100,000 이상이면 무료 · 수건(SHD): 쇼핑몰 기본 배송비
CODA="$(mkprod cod-sofa '착불 소파' 300000 ',"shipping_fee":30000,"shipping_cod":true')"
CODB="$(mkprod cod-chair '착불 의자' 60000 ',"shipping_fee":10000,"shipping_free_over":100000,"shipping_cod":true')"
check "관리 화면에서 다시 읽는다" "$(curl -s -b "$CK" "$SHOP/admin/products/$CODA" | jq_get "['shipping_cod']")" "True"
check "  상품별 배송비가 없으면 착불을 켜지 않는다 (기본 배송비는 주문에 한 번 받는다)" "$(curl -s -b "$CK" "$SHOP/admin/products/$(mkprod cod-none '배송비 없는 착불' 1000 ',"shipping_cod":true')" | jq_get "['shipping_cod']")" "False"
codq() { # 상품ID:수량 ... → 배송비|착불 배송비|합계
  /usr/bin/python3 -c "
import json,sys
print(json.dumps({'items':[{'productId':a.split(':')[0],'quantity':int(a.split(':')[1])} for a in sys.argv[1:]]}))" "$@" > "$TMP/codq.json"
  curl -s -X POST "$SHOP/quote" -H 'content-type: application/json' --data-binary "@$TMP/codq.json" \
    | python3 -c "import sys,json;d=json.load(sys.stdin);print(str(d['shippingFee'])+'|'+str(d['codShippingFee'])+'|'+str(d['total']))"
}
check "착불 배송비는 결제에 넣지 않고 따로 알린다 (소파 300,000 · 착불 30,000)" "$(codq "$CODA:1")" "0|30000|300000"
check "  선불 상품과 섞이면 선불만 결제에 (수건 기본 3,000 + 소파 착불 30,000)" "$(codq "$CODA:1" "$SHD:1")" "3000|30000|308000"
check "  착불도 조건부 무료를 따른다 (의자 1개 10,000 · 2개 120,000 이상이라 0)" "$(codq "$CODB:1")/$(codq "$CODB:2")" "0|10000|60000/0|0|120000"
printf '{"productId":"%s","quantity":1}' "$CODA" > "$TMP/codc.json"
CGT="$(curl -s -X POST "$SHOP/cart" -H 'content-type: application/json' --data-binary "@$TMP/codc.json" | jq_get "['guestToken']")"
check "장바구니도 착불 배송비를 준다" "$(curl -s "$SHOP/cart?guest=$CGT" | python3 -c "import sys,json;d=json.load(sys.stdin);print(d['shippingFee'],d['codShippingFee'],d['total'])")" "0 30000 300000"
printf '{"items":[{"productId":"%s","quantity":1}],"orderer":{"ordererName":"착불손님","ordererPhone":"010-5555-6666","ordererEmail":"cod@mail.test","postcode":"06236","address1":"서울"}}' "$CODA" > "$TMP/codo.json"
CORD="$(curl -s -X POST "$SHOP/orders" -H 'content-type: application/json' --data-binary "@$TMP/codo.json")"
CNO2="$(echo "$CORD" | jq_get "['orderNo']")"
check "주문에 착불 배송비를 적고 결제금액에는 넣지 않는다" "$(psql_q "SELECT shipping_fee || '|' || cod_shipping_fee || '|' || total AS x FROM shop_orders WHERE order_no = '$CNO2'")" "0|30000|300000"
CTOK="$(psql_q "SELECT guest_token FROM shop_orders WHERE order_no = '$CNO2'")"
check "  주문 조회가 착불 배송비를 준다" "$(curl -s "$SHOP/orders/$CNO2?token=$CTOK" | python3 -c "import sys,json;print(json.load(sys.stdin)['order']['cod_shipping_fee'])")" "30000"
sleep 1
contains "  접수 메일의 상품 목록에 착불 배송비를 적는다" "$(cat "$TMP/api.log")" "착불 배송비 — 30,000원 (받을 때 냅니다)"
check "  관리자 주문 목록에도" "$(curl -s -b "$CK" "$SHOP/admin/orders?q=$CNO2" | python3 -c "import sys,json;print(json.load(sys.stdin)['items'][0]['cod_shipping_fee'])")" "30000"
CPAGE="$(page_html shop/cod-sofa)"
contains "상품 화면: 배송비 옆에 착불" "$CPAGE" '30,000원 <span class="brick-cod">착불</span>'
contains "  구매 안내도 착불이라고 말한다" "$CPAGE" "배송비는 착불입니다"
absent "  선불 상품에는 없다" "$(page_html shop/ship-sofa)" 'class="brick-cod"'
# 고쳐 저장해도 착불을 끌 수 있다 — 의자를 선불로 바꾸면 결제에 들어간다
curl -s -b "$CK" "$SHOP/admin/products/$CODB" | python3 -c "import sys,json;d=json.load(sys.stdin);d['shipping_cod']=False;print(json.dumps(d))" > "$TMP/codput.json"
curl -s -b "$CK" -X PUT "$SHOP/admin/products/$CODB" -H 'content-type: application/json' --data-binary "@$TMP/codput.json" -o /dev/null
check "  고쳐 저장해 착불을 끄면 선불로 결제에 넣는다" "$(codq "$CODB:1")" "10000|0|70000"
check "EP: 착불 상품의 배송비는 -1 (네이버 EP 의 착불) · 선불로 바꾼 의자 · 선불 상품은 그대로" "$(EPC="$(curl -s "$SHOP/ep/naver")"; echo "$(ep_row "$EPC" "$CODA" "r['shipping']")|$(ep_row "$EPC" "$CODB" "r['shipping']")|$(ep_row "$EPC" "$SHA" "r['shipping']")")" "-1|10000|20000"

echo "── 배송비 결제를 손님이 고른다 (영카트 it_sc_method 2 사용자선택)"
# 책장: 상품별 배송비 20,000 · 손님이 선불 · 착불을 고른다. 영카트는 상품 화면에 고르는 칸을 두지만 장바구니에 담을 때
# 그 값을 읽지 않아(cartupdate.php 의 ct_send_cost) 무엇을 골라도 선불이었다.
CHA="$(mkprod choice-shelf '고르는 책장' 100000 ',"shipping_fee":20000,"shipping_choice":true')"
check "관리 화면에서 다시 읽는다" "$(curl -s -b "$CK" "$SHOP/admin/products/$CHA" | jq_get "['shipping_choice']")" "True"
check "  상품별 배송비가 없으면 켜지 않는다" "$(curl -s -b "$CK" "$SHOP/admin/products/$(mkprod choice-none '배송비 없는 선택' 1000 ',"shipping_choice":true')" | jq_get "['shipping_choice']")" "False"
printf '{"slug":"choice-both","name":"둘 다","price":1000,"status":"selling","shipping_fee":5000,"shipping_cod":true,"shipping_choice":true}' > "$TMP/chboth.json"
contains "  착불과 함께 켤 수 없다" "$(curl -s -b "$CK" -X POST "$SHOP/admin/products" -H 'content-type: application/json' --data-binary "@$TMP/chboth.json")" "함께 켤 수 없습니다"
chq() { # 착불로 고른 상품ID(쉼표) 상품ID:수량 ... → 배송비|착불 배송비|합계
  local pick="$1"; shift
  /usr/bin/python3 -c "
import json,sys
print(json.dumps({'items':[{'productId':a.split(':')[0],'quantity':int(a.split(':')[1])} for a in sys.argv[2:]],
                  'codChoice':[x for x in sys.argv[1].split(',') if x]}))" "$pick" "$@" > "$TMP/chq.json"
  curl -s -X POST "$SHOP/quote" -H 'content-type: application/json' --data-binary "@$TMP/chq.json" \
    | python3 -c "import sys,json;d=json.load(sys.stdin);print(str(d['shippingFee'])+'|'+str(d['codShippingFee'])+'|'+str(d['total']))"
}
check "고르지 않으면 선불 — 결제에 넣는다 (영카트의 첫 선택)" "$(chq "" "$CHA:1")" "20000|0|120000"
check "  착불을 고르면 결제에서 빼고 받을 때 낸다" "$(chq "$CHA" "$CHA:1")" "0|20000|100000"
check "  선불 상품(소파)의 id 를 보내도 착불이 되지 않는다" "$(chq "$SHA" "$SHA:1")" "20000|0|50000"
check "  착불 상품(소파 착불)은 보내지 않아도 착불이다" "$(chq "" "$CODA:1")" "0|30000|300000"
check "  고른 상품만 — 기본 배송비 상품(수건)은 그대로 결제에" "$(chq "$CHA" "$CHA:1" "$SHD:1")" "3000|20000|108000"
printf '{"productId":"%s","quantity":1}' "$CHA" > "$TMP/chc.json"
CHGT="$(curl -s -X POST "$SHOP/cart" -H 'content-type: application/json' --data-binary "@$TMP/chc.json" | jq_get "['guestToken']")"
check "장바구니 항목이 고를 수 있는 상품이라고 알린다 (주문서가 고르는 칸을 그린다)" "$(curl -s "$SHOP/cart?guest=$CHGT" | python3 -c "import sys,json;d=json.load(sys.stdin);print(d['items'][0]['shippingChoice'],d['items'][0]['shippingCod'])")" "True False"
chorder() { # 착불로 고른 상품ID → 주문번호
  printf '{"items":[{"productId":"%s","quantity":1},{"productId":"%s","quantity":1}],"codChoice":[%s],"orderer":{"ordererName":"고르는손님","ordererPhone":"010-5555-7777","ordererEmail":"choice@mail.test","postcode":"06236","address1":"서울"}}' \
    "$CHA" "$SHD" "$1" > "$TMP/cho.json"
  curl -s -X POST "$SHOP/orders" -H 'content-type: application/json' --data-binary "@$TMP/cho.json" | jq_get "['orderNo']"
}
CHN1="$(chorder "\"$CHA\"")"
check "착불을 골라 주문하면 결제금액에서 빼고 착불 배송비로 적는다" "$(psql_q "SELECT shipping_fee || '|' || cod_shipping_fee || '|' || total AS x FROM shop_orders WHERE order_no = '$CHN1'")" "3000|20000|108000"
check "  어느 상품이 착불인지 주문 항목에 남는다 (책장만)" "$(psql_q "SELECT string_agg(product_name || '=' || shipping_cod, ',' ORDER BY product_name) AS x FROM shop_order_items i JOIN shop_orders o ON o.id = i.order_id WHERE o.order_no = '$CHN1'")" "고르는 책장=true,수건=false"
CHN2="$(chorder "")"
check "  고르지 않고 주문하면 선불" "$(psql_q "SELECT shipping_fee || '|' || cod_shipping_fee || '|' || total AS x FROM shop_orders WHERE order_no = '$CHN2'")|$(psql_q "SELECT bool_or(i.shipping_cod)::text AS x FROM shop_order_items i JOIN shop_orders o ON o.id = i.order_id WHERE o.order_no = '$CHN2'")" "23000|0|128000|false"
CHTOK="$(psql_q "SELECT guest_token FROM shop_orders WHERE order_no = '$CHN1'")"
check "  주문 조회가 착불 항목을 알린다" "$(curl -s "$SHOP/orders/$CHN1?token=$CHTOK" | python3 -c "import sys,json;print(','.join(str(i['shipping_cod']) for i in sorted(json.load(sys.stdin)['items'],key=lambda i:i['product_name'])))")" "True,False"
contains "  관리자 주문 목록이 착불로 보낼 상품을 표시한다" "$(curl -s -b "$CK" "$SHOP/admin/orders?q=$CHN1")" "고르는 책장 x1 (착불)"
CHPAGE="$(page_html shop/choice-shelf)"
contains "상품 화면: 배송비 옆에 선불 · 착불 선택" "$CHPAGE" '20,000원 <span class="brick-cod">선불 · 착불 선택</span>'
contains "  구매 안내도 고를 수 있다고 말한다" "$CHPAGE" "주문서에서 고를 수 있습니다"
contains "주문서가 고르는 칸을 그리고 견적에 보낸다" "$CO_HTML" "data-cod-pid"
contains "  견적에 보낸다" "$CO_HTML" "codChoice: codChoice()"
contains "  주문에도 같은 선택을 보낸다" "$CO_HTML" "body.codChoice = cod"
# 주문서 스크립트를 실제로 돌린다 — 고르는 칸은 고를 수 있는 상품에만, 옵션 · 추가옵션 줄이 여럿이어도 상품마다 한 번
printf '%s' "$CO_HTML" > "$TMP/co.html"
cat > "$TMP/co-run.cjs" <<'JS'
const vm = require("vm"), fs = require("fs");
const html = fs.readFileSync(process.argv[2], "utf8");
const scripts = [...html.matchAll(/<script>([\s\S]*?)<\/script>/g)].map((m) => m[1]);
const el = () => ({ innerHTML: "", hidden: true, value: "", textContent: "", dataset: { shopBase: "/shop", user: "0" },
  classList: { add() {}, remove() {} }, style: {}, addEventListener() {}, querySelector: () => el(), querySelectorAll: () => [],
  setAttribute() {}, removeAttribute() {}, getAttribute: () => null, focus() {} });
const els = {};
const none = new Set(["brick-co-points-row", "brick-co-addrs", "brick-co-save-addr"]);
const document = { getElementById: (id) => (none.has(id) ? null : (els[id] ||= el())), querySelector: () => null, querySelectorAll: () => [], addEventListener() {} };
const line = (pid, extra) => Object.assign({ productId: pid, productName: pid, quantity: 1, lineTotal: 1000, supply: false, shippingChoice: false, shippingCod: false }, extra);
const cart = { items: [
  line("P-CHOICE", { shippingChoice: true, optionName: "S" }), line("P-CHOICE", { shippingChoice: true, optionName: "M" }),
  line("P-CHOICE", { shippingChoice: true, supply: true }), line("P-COD", { shippingCod: true }), line("P-PRE", {}),
], subtotal: 5000, discount: 0, shippingFee: 0, codShippingFee: 0, total: 5000 };
const ctx = { document, localStorage: { getItem: () => null, setItem() {} }, location: { search: "", href: "http://x/", origin: "http://x", pathname: "/" },
  URL, URLSearchParams, crypto: { randomUUID: () => "u" }, setTimeout, clearTimeout, FormData: function () { this.get = () => null; },
  fetch: () => Promise.resolve({ ok: true, json: () => Promise.resolve(cart) }) };
ctx.window = ctx;
vm.createContext(ctx);
for (const s of scripts) { try { vm.runInContext(s, ctx); } catch (e) { if (s.includes("brick-co-items")) throw e; } }
setTimeout(() => console.log((els["brick-co-items"].innerHTML.match(/data-cod-pid="[^"]+"/g) || []).join(",") || "없음"), 100);
JS
check "  주문서가 고르는 칸을 고를 수 있는 상품에만 상품마다 한 번 그린다 (스크립트를 돌려)" "$(node "$TMP/co-run.cjs" "$TMP/co.html" 2>&1)" 'data-cod-pid="P-CHOICE"'
# 고쳐 저장해 끌 수 있다 — 끄면 착불을 보내도 선불
curl -s -b "$CK" "$SHOP/admin/products/$CHA" | python3 -c "import sys,json;d=json.load(sys.stdin);d['shipping_choice']=False;print(json.dumps(d))" > "$TMP/chput.json"
curl -s -b "$CK" -X PUT "$SHOP/admin/products/$CHA" -H 'content-type: application/json' --data-binary "@$TMP/chput.json" -o /dev/null
check "  고쳐 저장해 끄면 착불을 골라 보내도 선불로 결제에 넣는다" "$(chq "$CHA" "$CHA:1")" "20000|0|120000"
sed 's/"shipping_choice": false/"shipping_choice": true/' "$TMP/chput.json" > "$TMP/chput2.json"
curl -s -b "$CK" -X PUT "$SHOP/admin/products/$CHA" -H 'content-type: application/json' --data-binary "@$TMP/chput2.json" -o /dev/null
check "  다시 켜면 다시 고를 수 있다" "$(chq "$CHA" "$CHA:1")" "0|20000|100000"
check "EP: 고르는 상품은 선불 배송비 (영카트 get_item_sendcost2 와 같다)" "$(ep_row "$(curl -s "$SHOP/ep/naver")" "$CHA" "r['shipping']")" "20000"
imp "$(printf '주소\t상품명\t판매가\t상품별배송비\t배송비선택\nimp-choice\t붙여넣은 선택\t9000\t4000\t예')" > /dev/null
check "붙여넣기의 배송비선택 칸" "$(psql_q "SELECT shipping_choice::text AS x FROM shop_products WHERE slug = 'imp-choice'")" "true"
contains "  내려받기에도 같은 칸" "$(curl -s -b "$CK" "$SHOP/admin/products/export?q=imp-choice" | head -1)" '"배송비선택"'

echo "── 금액별 차등 배송비 (영카트 de_send_cost_case 차등)"
# 기본 3,000 · 2만 원부터 2,500 · 3만 원부터 2,000 · 5만 원부터 무료. 순서를 뒤섞고 쉼표 · "원" 을 섞어 적어도 읽는다
setship() { # setship <구간 텍스트> → 응답
  curl -s -b "$CK" "$SHOP/admin/settings" | /usr/bin/python3 -c "import json,sys;d=json.load(sys.stdin);d['shippingFee']=3000;d['freeShippingOver']=50000;d['shippingSteps']=sys.argv[1];print(json.dumps(d))" "$1" > "$TMP/steps.json"
  curl -s -b "$CK" -X PUT "$SHOP/admin/settings" -H 'content-type: application/json' --data-binary "@$TMP/steps.json"
}
setship "$(printf '30,000|2000\n\n20000원 | 2,500원')" > /dev/null
check "저장할 때 금액 순 \"금액|배송비\" 로 고쳐 둔다" "$(curl -s -b "$CK" "$SHOP/admin/settings" | /usr/bin/python3 -c "import json,sys;print(json.load(sys.stdin)['shippingSteps'].replace(chr(10),';'))")" "20000|2500;30000|2000"
check "구간마다 배송비 (5천 3,000 · 2만 2,500 · 2만 5천 2,500 · 3만 2,000 · 5만 무료)" "$(for n in 1 4 5 6 10; do codq "$SHD:$n" | cut -d'|' -f1; done | tr '\n' ',')" "3000,2500,2500,2000,0,"
check "  상품별 배송비 상품은 구간에 넣지 않는다 (소파 20,000 + 수건 5,000 → 기본 3,000)" "$(codq "$SHA:1" "$SHD:1" | cut -d'|' -f1)" "23000"
STPAGE="$(page_html shop/ship-towel)"
contains "상품 화면이 구간을 적는다" "$STPAGE" "3,000원 · 20,000원 이상 2,500원 · 30,000원 이상 2,000원 (50,000원 이상 무료)"
contains "  구매 안내도" "$STPAGE" "주문 금액이 20,000원 이상이면 2,500원, 30,000원 이상이면 2,000원입니다."
contains "읽지 못한 줄은 거절하고 몇 번째 줄인지 알린다" "$(setship "$(printf '20000|2500\n삼만|2000')")" "2번째 줄을 읽지 못했습니다"
contains "  무료배송 기준 이상의 구간은 거절한다 (쓰이지 않는다)" "$(setship "$(printf '20000|2500\n60000|1000')")" "무료배송 기준 금액보다 작아야"
contains "  같은 금액 둘도" "$(setship "$(printf '20000|2500\n20,000|2000')")" "같은 금액이 두 번"
check "  거절된 저장은 구간을 바꾸지 않는다" "$(codq "$SHD:4" | cut -d'|' -f1)" "2500"
setship "" > /dev/null
check "비우면 기본 배송비 하나 (2만 원도 3,000)" "$(codq "$SHD:4" | cut -d'|' -f1)" "3000"

echo "── 희망배송일 (영카트 de_hope_date_use · od_hope_date)"
# 날짜는 쇼핑몰 시간대(Asia/Seoul)로 센다 — UTC 로 세면 오전 9시 전에 하루가 밀린다
kday() { /usr/bin/python3 -c "import sys;from datetime import datetime,timedelta;from zoneinfo import ZoneInfo;print(datetime.now(ZoneInfo('Asia/Seoul')).date()+timedelta(int(sys.argv[1])))" "$1"; }
sethope() { # sethope <켬 true|false> <며칠 뒤> <날 수>
  curl -s -b "$CK" "$SHOP/admin/settings" | /usr/bin/python3 -c "import json,sys;d=json.load(sys.stdin);d['hopeDateUse']=sys.argv[1]=='true';d['hopeDateAfter']=int(sys.argv[2]);d['hopeDateDays']=int(sys.argv[3]);d['notifyOrderMail']=True;print(json.dumps(d))" "$1" "$2" "$3" > "$TMP/hope.json"
  curl -s -b "$CK" -X PUT "$SHOP/admin/settings" -H 'content-type: application/json' --data-binary "@$TMP/hope.json" -o /dev/null
}
hopeorder() { # hopeorder <희망배송일 JSON 값 또는 빈칸> → 응답
  printf '{"items":[{"productId":"%s","quantity":1}],"orderer":{"ordererName":"꽃 손님","ordererPhone":"010-3333-4444","ordererEmail":"hope@mail.test","postcode":"06236","address1":"서울"%s}}' "$SHD" "${1:+,\"hopeDate\":$1}" > "$TMP/hopeo.json"
  curl -s -X POST "$SHOP/orders" -H 'content-type: application/json' --data-binary "@$TMP/hopeo.json"
}
cohtml() { curl -s -X POST "$API/api/blocks/render" -H 'content-type: application/json' -d '{"name":"brick-shop/checkout"}' | /usr/bin/python3 -c "import sys,json;print(json.load(sys.stdin).get('html',''))"; }
absent "끈 가게의 주문서에는 희망배송일 칸이 없다" "$(cohtml)" 'name="hopeDate"'
sethope true 2 3
check "설정 저장 (모레부터 사흘)" "$(curl -s -b "$CK" "$SHOP/admin/settings" | /usr/bin/python3 -c "import json,sys;d=json.load(sys.stdin);print(d['hopeDateUse'],d['hopeDateAfter'],d['hopeDateDays'])")" "True 2 3"
H0="$(kday 0)"; H1="$(kday 1)"; H2="$(kday 2)"; H3="$(kday 3)"; H4="$(kday 4)"; H5="$(kday 5)"
HOPECO="$(cohtml)"
contains "주문서가 달력 칸을 그린다 (모레부터 사흘 — 서버와 같은 범위)" "$HOPECO" "name=\"hopeDate\" required min=\"$H2\" max=\"$H4\""
contains "  고를 수 있는 날을 적는다" "$HOPECO" "${H2}부터 ${H4}까지 고를 수 있습니다."
contains "  보낼 때 함께 싣는다" "$HOPECO" "'deliveryMemo','hopeDate'"
NOHOPE="$(hopeorder "")"
contains "고르지 않으면 거절 (그 칸으로)" "$NOHOPE" '"field":"hopeDate"'
contains "  무엇을 해야 하는지" "$NOHOPE" "희망배송일을 골라 주세요."
contains "달력 밖의 날(내일)은 서버도 거절한다 — 영카트는 보낸 글자를 그대로 저장했다" "$(hopeorder "\"$H1\"")" "희망배송일은 ${H2}부터 ${H4} 사이에서 골라 주세요."
contains "  마지막 날 다음날도" "$(hopeorder "\"$H5\"")" '"field":"hopeDate"'
contains "  오늘도" "$(hopeorder "\"$H0\"")" '"field":"hopeDate"'
contains "  날짜가 아닌 글자도" "$(hopeorder '"다음주 화요일"')" '"field":"hopeDate"'
HOPEOK="$(hopeorder "\"$H4\"")"
HNO="$(echo "$HOPEOK" | jq_get "['orderNo']")"; HGT="$(echo "$HOPEOK" | jq_get "['guestToken']")"
check "범위의 마지막 날은 받는다 (첫날 · 마지막 날 포함)" "$(curl -s "$SHOP/orders/$HNO?token=$HGT" | /usr/bin/python3 -c "import json,sys;print(json.load(sys.stdin)['order']['hope_date'])")" "$H4"
contains "관리자 주문 목록이 희망배송일을 보여 준다" "$(curl -s -b "$CK" "$SHOP/admin/orders?q=$HNO")" "\"hope_date\":\"$H4\""
sleep 1
HWD="$(/usr/bin/python3 -c "import sys,datetime;print('월화수목금토일'[datetime.date.fromisoformat(sys.argv[1]).weekday()])" "$H4")"
contains "주문 안내 메일에 요일과 함께 적힌다" "$(cat "$TMP/api.log")" "희망배송일 — $H4 ($HWD)"
OVHTML="$(curl -s -X POST "$API/api/blocks/render" -H 'content-type: application/json' -d "{\"name\":\"brick-shop/orders\",\"props\":{\"orderNo\":\"$HNO\"}}" | /usr/bin/python3 -c "import sys,json;print(json.load(sys.stdin).get('html',''))")"
contains "주문 조회 화면이 희망배송일을 요일과 함께 그린다 (UTC 자정으로 읽어 하루 밀리지 않게)" "$OVHTML" "o.hope_date ? '<dt>' + \"희망배송일\""
contains "  요일은 시간대를 옮기지 않고 읽는다" "$OVHTML" "new Date(o.hope_date + 'T00:00:00Z').toLocaleDateString(TAG, { weekday: 'short', timeZone: 'UTC' })"
sethope false 2 3
NOUSE="$(hopeorder '"다음주 화요일"')"
NNO="$(echo "$NOUSE" | jq_get "['orderNo']")"; NGT="$(echo "$NOUSE" | jq_get "['guestToken']")"
check "끄면 보낸 값을 버린다 (주문은 받는다)" "$(curl -s "$SHOP/orders/$NNO?token=$NGT" | /usr/bin/python3 -c "import json,sys;print(json.load(sys.stdin)['order']['hope_date'])")" "None"
sethope true 99 0
check "며칠 뒤는 60일까지, 날 수는 1일 이상" "$(curl -s -b "$CK" "$SHOP/admin/settings" | /usr/bin/python3 -c "import json,sys;d=json.load(sys.stdin);print(d['hopeDateAfter'],d['hopeDateDays'])")" "60 7"
sethope false 2 7

echo "── 장바구니 보관 기간 (영카트 de_cart_keep_term)"
setkeep() { # setkeep <일>
  curl -s -b "$CK" "$SHOP/admin/settings" | /usr/bin/python3 -c "import json,sys;d=json.load(sys.stdin);d['cartKeepDays']=int(sys.argv[1]);print(json.dumps(d))" "$1" > "$TMP/keep.json"
  curl -s -b "$CK" -X PUT "$SHOP/admin/settings" -H 'content-type: application/json' --data-binary "@$TMP/keep.json" -o /dev/null
}
keepget() { curl -s -b "$CK" "$SHOP/admin/settings" | /usr/bin/python3 -c "import json,sys;print(json.load(sys.stdin)['cartKeepDays'])"; }
carthtml() { curl -s -X POST "$API/api/blocks/render" -H 'content-type: application/json' -d '{"name":"brick-shop/cart"}' | /usr/bin/python3 -c "import sys,json;print(json.load(sys.stdin).get('html',''))"; }
guestcart() { # 비회원 장바구니 하나 → 토큰
  printf '{"productId":"%s","quantity":1}' "$SHD" > "$TMP/kc.json"
  curl -s -X POST "$SHOP/cart" -H 'content-type: application/json' --data-binary "@$TMP/kc.json" | jq_get "['guestToken']"
}
cartn() { curl -s "$SHOP/cart?guest=$1" | /usr/bin/python3 -c "import json,sys;print(len(json.load(sys.stdin)['items']))"; }
check "기본은 끔 (이미 돌던 가게의 장바구니를 소급해 비우지 않는다)" "$(keepget)" "0"
absent "  끈 가게의 장바구니 화면은 보관 기간을 말하지 않는다" "$(carthtml)" 'class="brick-cart-keep"'
KOLD="$(guestcart)"; KNEW="$(guestcart)"; KEMPTY="$(guestcart)"
# 담은 때를 되돌린다 — 16일 전(빠진다) · 14일 전(남는다). 빈 비회원 장바구니 하나는 20일 동안 아무도 쓰지 않았다
psql_q "UPDATE shop_cart_items i SET created_at = now() - interval '16 days' FROM shop_carts c WHERE i.cart_id = c.id AND c.guest_token = '$KOLD'" > /dev/null
psql_q "UPDATE shop_cart_items i SET created_at = now() - interval '14 days' FROM shop_carts c WHERE i.cart_id = c.id AND c.guest_token = '$KNEW'" > /dev/null
psql_q "DELETE FROM shop_cart_items i USING shop_carts c WHERE i.cart_id = c.id AND c.guest_token = '$KEMPTY'" > /dev/null
psql_q "UPDATE shop_carts SET updated_at = now() - interval '20 days' WHERE guest_token = '$KEMPTY'" > /dev/null
# 14일 된 상품이 든 장바구니 행은 오래 손대지 않았어도 남아야 한다 — 비어 있을 때만 행을 지운다
psql_q "UPDATE shop_carts SET updated_at = now() - interval '20 days' WHERE guest_token = '$KNEW'" > /dev/null
# 회원 장바구니 행은 회원마다 하나라 비어서 오래돼도 남긴다 — 운영자 계정으로 하나 만들고 비운 뒤 되돌린다
printf '{"productId":"%s","quantity":1}' "$SHD" > "$TMP/kcm.json"
curl -s -b "$CK" -X POST "$SHOP/cart" -H 'content-type: application/json' --data-binary "@$TMP/kcm.json" -o /dev/null
psql_q "DELETE FROM shop_cart_items i USING shop_carts c WHERE i.cart_id = c.id AND c.user_id IS NOT NULL" > /dev/null
psql_q "UPDATE shop_carts SET updated_at = now() - interval '20 days' WHERE user_id IS NOT NULL" > /dev/null
KMEM="$(psql_q "SELECT count(*) AS n FROM shop_carts WHERE user_id IS NOT NULL")"
contains "끈 가게는 아무것도 지우지 않는다" "$(curl -s -b "$CK" -X POST "$SHOP/admin/carts/expire-sweep")" '"items":0,"carts":0'
check "  16일 묵은 상품도 그대로" "$(cartn "$KOLD")" "1"
setkeep 15
check "보관 기간 저장 (영카트 기본 15일)" "$(keepget)" "15"
contains "장바구니 화면이 미리 알린다 (위시리스트로 안내)" "$(carthtml)" "장바구니에 담은 지 15일이 지난 상품은 장바구니에서 빠집니다."
check "운영자만 정리를 부른다" "$(code -X POST "$SHOP/admin/carts/expire-sweep")" "403"
KSWEEP="$(curl -s -b "$CK" -X POST "$SHOP/admin/carts/expire-sweep")"
check "담은 지 15일이 지난 상품을 뺀다" "$(cartn "$KOLD")" "0"
check "  14일은 남는다" "$(cartn "$KNEW")" "1"
check "  20일 동안 비어 있던 비회원 장바구니는 행까지 지운다" "$(psql_q "SELECT count(*) AS n FROM shop_carts WHERE guest_token = '$KEMPTY'")" "0"
check "  상품이 든 장바구니는 오래 손대지 않았어도 행을 남긴다" "$(psql_q "SELECT count(*) AS n FROM shop_carts WHERE guest_token = '$KNEW'")" "1"
check "  비어서 오래된 회원 장바구니 행은 남긴다 (회원마다 하나)" "$(psql_q "SELECT count(*) AS n FROM shop_carts WHERE user_id IS NOT NULL")" "$KMEM"
check "  방금 비워진 장바구니는 행을 남긴다 (손님이 바로 다시 담는다)" "$(psql_q "SELECT count(*) AS n FROM shop_carts WHERE guest_token = '$KOLD'")" "1"
contains "  몇 개를 정리했는지 돌려준다" "$KSWEEP" '"carts":1'
setkeep 400
check "보관 기간은 1년까지" "$(keepget)" "365"
setkeep 0

echo "결과: ${PASS}개 통과, ${FAIL}개 실패"
# 실측을 남긴다(설정됐을 때만) — README 의 표가 실제와 같은지 CI 가 대조한다.
# 표의 숫자는 조용히 썩는다: 단언을 더해도 아무도 그 줄을 고치지 않는다.
[[ -n "${BRICK_SMOKE_LOG:-}" ]] && echo "$(basename "${BASH_SOURCE[0]}") ${PASS} ${FAIL}" >> "$BRICK_SMOKE_LOG"
[[ $FAIL -eq 0 ]] || { echo; echo "── 서버 로그 ──"; tail -40 "$TMP/api.log"; exit 1; }

