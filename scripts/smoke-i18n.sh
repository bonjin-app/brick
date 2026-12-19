#!/usr/bin/env bash
#
# 다국어(i18n) E2E 스모크 — 카탈로그 규칙 + 코어 공개 화면 + 플러그인 공개
# 문자열(ctx.t) + 플러그인 관리 선언 라벨(gettext, 서빙 시점 번역).
#
# 못박는 것:
#   - site.locale 이 실제 렌더를 바꾸는가 (404 문구 · 테마 푸터 라벨 · lang)
#   - 지원하지 않는 언어는 저장이 거부되는가 ("설정했는데 그대로"가 없게)
#   - 언어를 바꾸면 **즉시** 반영되는가 (렌더 캐시 무효화 + 로더 캐시 훅)
#   - 빠진 키는 ko 로 폴백하고, ko 에도 없으면 키를 돌려주는가
#     (조용한 빈 문자열이 없어야 한다)
#   - 값(사업자 상호 등)은 번역되지 않고 라벨만 번역되는가
#
# 사용법: DATABASE_URL=postgresql://... bash scripts/smoke-i18n.sh
set -euo pipefail

ROOT="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
# shellcheck source=scripts/lib-smoke.sh
source "$ROOT/scripts/lib-smoke.sh"
API_PORT="${BRICK_API_PORT:-3001}"
API="http://127.0.0.1:${API_PORT}"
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

echo "▶ 다국어 스모크 테스트"

echo "── 번역기 규칙 (폴백은 조용하면 안 된다)"
node - "$ROOT" <<'JS'
const { makeTranslator } = await import(`file://${process.argv[2]}/packages/core/dist/i18n.js`);
const missing = [];
const t = makeTranslator({
  locale: "en",
  catalogs: { ko: { a: "가 {n}", b: "나" }, en: { a: "A {n}" } },
  onMissing: (k, l) => missing.push(`${l}:${k}`),
});
const fail = (m) => { console.error("FAIL:", m); process.exit(1); };
if (t("a", { n: 1 }) !== "A 1") fail("en 카탈로그 우선");
if (t("b") !== "나") fail("en 에 없으면 ko 폴백");
if (t("c") !== "c") fail("둘 다 없으면 키 자체 (빈 문자열 금지)");
if (t("a", {}) !== "A {n}") fail("없는 파라미터는 그대로 (조용히 지우지 않는다)");
if (!missing.includes("en:b")) fail("ko 폴백이 로그된다");
if (!missing.includes("en:c")) fail("완전 부재가 로그된다");
console.log("OK");
JS
[[ $? -eq 0 ]] && ok "폴백·파라미터·로그 규칙" || bad "번역기 규칙"

echo "── 테마 템플릿 엔진 규칙 (같은 종류 중첩 · 주석 · 주입 금지 · fail-closed)"
node - "$ROOT" <<'JS'
const { renderTemplate } = await import(`file://${process.argv[2]}/packages/theme-sdk/dist/index.js`);
const fail = (m, got) => { console.error("FAIL:", m, JSON.stringify(got)); process.exit(1); };
let r = renderTemplate("A{{#if biz}}X{{#if biz.a}}B{{/if}}Y{{/if}}Z", {});
if (r !== "AZ") fail("같은 종류 중첩 — 바깥 falsy 면 통째로 사라진다", r);
r = renderTemplate("{{#if biz}}[{{#if biz.a}}{{ biz.a }}{{/if}}{{#if biz.b}}·{{ biz.b }}{{/if}}]{{/if}}", { biz: { a: "가" } });
if (r !== "[가]") fail("같은 종류 중첩 — 바깥 truthy + 안쪽 선택", r);
r = renderTemplate("A{{!-- 비밀 메모 --}}B", {});
if (r !== "AB") fail("주석은 응답에도 없다", r);
r = renderTemplate("{{#each items}}{{#if on}}{{ name }} {{/if}}{{/each}}", { items: [{ name: "x", on: true }, { name: "y", on: false }] });
if (r !== "x ") fail("each 안 if 중첩", r);
// 삽입된 값은 다시 파싱하지 않는다 — 게시글 본문의 "{{ site.name }}" 이 값으로 바뀌면 주입이다
r = renderTemplate("{{{ content }}}|{{ title }}", { content: "본문 {{ secret }}", title: "제목 {{ secret }}", secret: "유출" });
if (r !== "본문 {{ secret }}|제목 {{ secret }}") fail("값 안의 {{ }} 는 재치환되지 않는다", r);
// 짝 없는 여는 태그는 fail-closed — 감싸려던 내용이 조건 없이 노출되면 안 된다
r = renderTemplate("공개{{#if admin}}비밀{{#if x}}y{{/if}}", { x: true });
if (r.includes("비밀") || r.includes("y")) fail("짝 없는 블록의 내용은 렌더되지 않는다", r);
if (!r.includes("{{#if admin}}")) fail("짝 없는 태그는 화면에 남아 오류가 보인다", r);
console.log("OK");
JS
[[ $? -eq 0 ]] && ok "중첩·주석·주입 금지·fail-closed" || bad "테마 엔진 규칙"

if [[ "${BRICK_SMOKE_KEEP_DB:-}" != "1" ]]; then
  node "$ROOT/scripts/reset-test-db.mjs" || exit 1
fi

export BRICK_PLUGINS_DIR="$ROOT/plugins"
export BRICK_THEMES_DIR="$ROOT/themes"
export BRICK_UPLOADS_DIR="$TMP/uploads"
export BRICK_MIGRATIONS_DIR="$ROOT/packages/database/migrations"
export BRICK_SECRET="${BRICK_SECRET:-smoke-i18n-secret-val}"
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
    -d '{"siteName":"다국어","adminEmail":"admin@i18n.test","adminPassword":"adminpass123"}' >/dev/null
fi
curl -s -c "$CK" -X POST "$API/api/auth/login" -H 'content-type: application/json' \
  -d '{"email":"admin@i18n.test","password":"adminpass123"}' >/dev/null

# 사업자정보 설정 **전** — 바깥 {{#if site.business}} 가 falsy 인 경로.
# 같은 종류 블록 중첩을 non-greedy 로 자르던 엔진 버그가 정확히 여기서
# {{/if}} 와 {{!-- --}} 주석을 화면에 노출시켰다.
PRE="$(curl -s "$API/api/render/page?path=no-such-page")"
absent "설정 전 푸터에 템플릿 잔해 없음" "$PRE" "{{"
absent "템플릿 주석은 응답에도 없다" "$PRE" "전자상거래법 제24조"

# 푸터 라벨 검증용 사업자정보 (값은 번역되면 안 된다)
curl -s -b "$CK" -X PUT "$API/api/business-info" -H 'content-type: application/json' \
  -d '{"companyName":"브릭상사","representative":"홍길동","phone":"02-1234-5678"}' >/dev/null

echo "── 설정 검증"
contains "지원하지 않는 언어는 거부" \
  "$(curl -s -b "$CK" -X PUT "$API/api/settings" -H 'content-type: application/json' \
      -d '{"site.locale":"xx"}')" "지원하지 않는 언어"
check "비로그인은 설정 불가" \
  "$(code -X PUT "$API/api/settings" -H 'content-type: application/json' -d '{"site.locale":"en"}')" "401"

echo "── 기본은 한국어"
contains "locale 기본값 ko" "$(curl -s "$API/api/i18n")" '"locale":"ko"'
KO404="$(curl -s "$API/api/render/page?path=no-such-page")"
contains "404 문구" "$KO404" "페이지를 찾을 수 없습니다"
contains "lang 속성" "$KO404" 'lang=\"ko\"'
contains "푸터 라벨" "$KO404" "상호 <b>브릭상사</b>"
contains "대표 라벨" "$KO404" "대표 홍길동"
absent  "설정 후에도 템플릿 잔해 없음" "$KO404" "{{"

echo "── 헤더 유틸 — 로그인 상태를 테마가 안다"
contains "비로그인 헤더에 로그인 링크" "$KO404" ">로그인</a>"
contains "비로그인 헤더에 회원가입" "$KO404" ">회원가입</a>"
contains "테마 CSS 캐시버스터 (버전 쿼리)" "$KO404" "style.css?v="
AUTHED="$(curl -s -b "$CK" "$API/api/render/page?path=no-such-page")"
contains "로그인 헤더에 이름" "$AUTHED" "관리자"
contains "로그인 헤더에 로그아웃 (POST 폼)" "$AUTHED" "/api/auth/logout"
absent  "로그인 상태에 로그인 링크 없음" "$AUTHED" ">로그인</a>"

echo "── 영어로 전환 — 즉시 반영되어야 한다"
contains "언어 저장" "$(curl -s -b "$CK" -X PUT "$API/api/settings" -H 'content-type: application/json' \
  -d '{"site.locale":"en"}')" '"ok":true'
contains "공개 locale 엔드포인트 (웹 로그인·가입 화면이 쓴다)" "$(curl -s "$API/api/i18n")" '"locale":"en"'
EN404="$(curl -s "$API/api/render/page?path=no-such-page")"
contains "404 문구가 영어" "$EN404" "There is no page at /no-such-page."
contains "헤더 유틸도 영어" "$EN404" ">Log in</a>"
contains "제목도 영어" "$EN404" "Page not found"
contains "lang 속성" "$EN404" 'lang=\"en\"'
contains "푸터 라벨이 영어" "$EN404" "Company <b>브릭상사</b>"
contains "전화 라벨" "$EN404" "Tel 02-1234-5678"
absent  "값은 번역되지 않는다 (상호는 그대로)" "$EN404" "Brick Trading"
absent  "한국어 라벨이 남지 않는다" "$EN404" "사업자등록번호"

echo "── 플러그인(게시판)도 언어를 따라간다 — 동봉 카탈로그"
curl -s -b "$CK" -X POST "$API/api/plugins/brick-board/activate" >/dev/null
curl -s -b "$CK" -X POST "$API/api/pages" -H 'content-type: application/json' \
  -d '{"slug":"board","title":"게시판","status":"published","blocks":[{"block":"brick-board/board","props":{}}]}' >/dev/null
BOARD_EN="$(curl -s "$API/api/render/page?path=board")"
contains "게시판 빈 안내가 영어" "$BOARD_EN" "There are no boards yet."
absent  "한국어가 남지 않는다" "$BOARD_EN" "아직 게시판이"
# 게시판 하나 만들면 목록 헤더도 영어여야 한다
curl -s -b "$CK" -X POST "$API/api/plugins/brick-board/admin/boards" -H 'content-type: application/json' \
  -d '{"slug":"news","title":"News","read_role":"guest","write_role":"member"}' >/dev/null
LIST_EN="$(curl -s "$API/api/render/page?path=board/news")"
contains "목록 헤더가 영어" "$LIST_EN" ">Title</th>"
contains "빈 목록 안내가 영어" "$LIST_EN" "Be the first to write a post."
contains "글 수가 영어" "$LIST_EN" "0 posts"

echo "── 플러그인(쇼핑몰)도 언어를 따라간다"
SHOP_API="$API/api/plugins/brick-shop"
curl -s -b "$CK" -X POST "$API/api/plugins/brick-shop/activate" >/dev/null
curl -s -b "$CK" -X POST "$API/api/pages" -H 'content-type: application/json' \
  -d '{"slug":"shop","title":"쇼핑몰","status":"published","blocks":[{"block":"brick-shop/storefront","props":{}}]}' >/dev/null
SHOP_EN="$(curl -s "$API/api/render/page?path=shop")"
contains "빈 상품 안내가 영어" "$SHOP_EN" "No products yet."
contains "기획전 목록도 영어" "$(curl -s "$API/api/render/page?path=shop/event")" "No events running."
curl -s -b "$CK" -X POST "$API/api/plugins/brick-shop/admin/products" -H 'content-type: application/json' \
  -d '{"slug":"tea","name":"Green Tea","price":9000,"stock":0,"status":"selling","free_shipping":true}' >/dev/null
DETAIL_EN="$(curl -s "$API/api/render/page?path=shop/tea")"
contains "품절 배지가 영어" "$DETAIL_EN" "Sold out"
# 재고 있는 상품 — 바로 구매의 장바구니 이동이 상점 페이지 slug 를 따른다
# ('/cart' 하드코딩이었다: slug 가 'shop' 이면 존재하지 않는 경로였다)
curl -s -b "$CK" -X POST "$API/api/plugins/brick-shop/admin/products" -H 'content-type: application/json' \
  -d '{"slug":"mug","name":"Mug","price":12000,"stock":5,"status":"selling"}' >/dev/null
contains "장바구니 경로가 상점 slug 기준" \
  "$(curl -s "$API/api/render/page?path=shop/mug")" "/shop/cart"
contains "재입고 폼이 영어" "$DETAIL_EN" "Notify me on restock"
contains "후기 탭이 영어" "$DETAIL_EN" "Reviews"

# 금액 표기도 언어를 따라간다. 날짜는 localeTag() 로 따라갔는데 금액은
# toLocaleString("ko-KR") + "원" 으로 못박혀 있어서, 영어 사이트의 상품·장바구니·
# 주문서·주문 메일이 전부 "12,000원" 이었다. 통화는 원화 그대로고 표기만 따라간다.
MUG_EN="$(curl -s "$API/api/render/page?path=shop/mug")"
contains "금액이 영어 표기" "$MUG_EN" "12,000 KRW"
absent   "한국어 표기가 남지 않는다" "$MUG_EN" "12,000원"
# 클라이언트 스크립트도 서버와 같은 규칙을 쓴다 (한 화면에서 표기가 갈라지면 안 된다)
contains "장바구니 스크립트의 포맷터도 영어" "$(curl -s "$API/api/render/page?path=shop/cart")" "en-US"
# 날짜 태그도 심는다 — 비워 두면 **브라우저** 언어를 따라가고, 같은 화면을 두 사람이
# 다르게 본다(서버에서 ko-KR 날짜를 포맷하면 오전/오후가 "PM" 으로 나오는 별개의
# 함정이 있어서, 태그만 심고 포맷은 브라우저가 한다)
# 이 응답은 JSON 이므로 큰따옴표가 \" 로 온다 — 검사 문자열도 그 모양이어야 한다
contains "주문내역 스크립트에 날짜 태그" "$(curl -s "$API/api/render/page?path=shop/orders")" 'var TAG = \"en-US\"'

echo "── 페이지 빌더의 블록 서랍도 언어를 따라간다"
#
# 관리 화면은 전부 번역돼 있는데 **사이트를 만드는 첫 화면**인 블록 서랍만
# 한국어였다 — 빌더는 서버가 준 displayName·속성 title 을 그대로 그린다.
BLOCKS_EN="$(curl -s "$API/api/blocks")"
contains "코어 블록 이름이 영어" "$BLOCKS_EN" '"displayName":"Hero (large headline area)"'
contains "코어 블록 속성 제목도 영어" "$BLOCKS_EN" '"title":"Background image URL (text is laid over it)"'
contains "플러그인 블록 이름도 영어" "$BLOCKS_EN" '"displayName":"Product detail"'
absent   "한국어 블록 이름이 남지 않는다" "$BLOCKS_EN" '"displayName":"문단"'
# 키·타입은 데이터다 — 번역되면 저장된 페이지의 props 가 붙을 곳을 잃는다
contains "속성 키는 그대로" "$BLOCKS_EN" '"eyebrow"'

echo "── 서버 오류 메시지도 언어를 따라간다"
#
# 화면은 전부 영어인데 주문 버튼을 누르면 "재고가 부족합니다." 가 떴다 —
# 영어 사이트의 손님은 **가장 중요한 순간에만** 못 읽는 글자를 본다.
# 선언 라벨과 같은 gettext 규칙이다: 원문(한국어)이 곧 키, 번역이 없으면 원문.
ERR_404="$(curl -s "$SHOP_API/products/no-such-product")"
contains "없는 상품 오류가 영어" "$ERR_404" "Product not found."
absent   "한국어가 남지 않는다" "$ERR_404" "상품을 찾을 수 없습니다"
ERR_CART="$(curl -s -X POST "$SHOP_API/cart" -H 'content-type: application/json' -d '{"productId":"00000000-0000-0000-0000-000000000000","quantity":1}')"
contains "장바구니 담기 오류도 영어" "$ERR_CART" "Product not found."
# 코어가 던지는 문장도 같은 규칙을 탄다 — 플러그인만 고치면 로그인·회원 화면이 남는다
ERR_LOGIN="$(curl -s -X POST "$API/api/auth/login" -H 'content-type: application/json' \
  -d '{"email":"nobody@nowhere.test","password":"wrong-password"}')"
absent "로그인 실패 문장에 한국어가 없다" "$ERR_LOGIN" "올바르지 않습니다"
ERR_PAGE="$(curl -s -b "$CK" -X POST "$API/api/pages" -H 'content-type: application/json' \
  -d '{"title":"x","slug":"BAD SLUG"}')"
contains "코어 검증 오류도 영어" "$ERR_PAGE" "only lowercase letters"
# 코어의 **값이 들어가는** 문장은 키와 값으로 던져 응답 경계에서 조립한다
curl -s -b "$CK" -X POST "$API/api/pages" -H 'content-type: application/json' \
  -d '{"title":"dup","slug":"dup-check"}' >/dev/null
ERR_SLUG="$(curl -s -b "$CK" -X POST "$API/api/pages" -H 'content-type: application/json' \
  -d '{"title":"dup","slug":"dup-check"}')"
contains "값이 들어가는 코어 문장도 영어" "$ERR_SLUG" "already in use"
absent   "조립용 재료는 응답에 실리지 않는다" "$ERR_SLUG" "messageKey"
absent   "한국어가 남지 않는다" "$ERR_SLUG" "이미 쓰이고"

# 한국어 사이트로 돌리면 원문이 그대로 나온다 (번역은 덮어쓰기가 아니라 치환이다)
curl -s -b "$CK" -X PUT "$API/api/settings" -H 'content-type: application/json' -d '{"site.locale":"ko"}' >/dev/null
contains "ko 로 되돌리면 한국어" "$(curl -s "$SHOP_API/products/no-such-product")" "상품을 찾을 수 없습니다"
contains "블록 서랍도 ko 로 되돌아온다" "$(curl -s "$API/api/blocks")" '"displayName":"문단"'
KO_SLUG="$(curl -s -b "$CK" -X POST "$API/api/pages" -H 'content-type: application/json' -d '{"title":"dup","slug":"dup-check"}')"
contains "값이 들어가는 문장도 ko 로" "$KO_SLUG" "이미 쓰이고 있습니다"
absent   "ko 에서도 재료는 실리지 않는다" "$KO_SLUG" "messageKey"
contains "코어 문장도 ko 로 되돌아온다" \
  "$(curl -s -b "$CK" -X POST "$API/api/pages" -H 'content-type: application/json' -d '{"title":"x","slug":"BAD SLUG"}')" \
  "소문자/숫자/하이픈"
curl -s -b "$CK" -X PUT "$API/api/settings" -H 'content-type: application/json' -d '{"site.locale":"en"}' >/dev/null

echo "── 주문 안내 메일도 언어를 따라간다"
# 금액만 영어고 문장은 한국어면 반쪽이다 — 둘 중 하나로 통일된 것보다 나쁘다
curl -s -b "$CK" -X PUT "$SHOP_API/admin/settings" -H 'content-type: application/json' \
  -d '{"bankAccount":"KB 123-456","shippingFee":3000,"freeShippingOver":50000,"returnShippingFee":3000,"pageSize":20,"notifyOrderMail":true}' >/dev/null
MUG_ID="$(curl -s -b "$CK" "$SHOP_API/admin/products" | /usr/bin/python3 -c "
import sys, json
for p in json.load(sys.stdin)['items']:
    if p['slug'] == 'mug': print(p['id'])")"
printf '{"items":[{"productId":"%s","quantity":1}],"orderer":{"ordererName":"Jane Doe","ordererPhone":"010-1111-2222","ordererEmail":"en@mail.test","postcode":"06236","address1":"Seoul"}}' "$MUG_ID" > "$TMP/en-order.json"
curl -s -X POST "$SHOP_API/orders" -H 'content-type: application/json' --data-binary "@$TMP/en-order.json" >/dev/null
sleep 1
MAIL_EN="$(cat "$TMP/api.log")"
contains "제목이 영어" "$MAIL_EN" "We received your order"
contains "본문이 영어" "$MAIL_EN" "Order number:"
contains "입금 안내도 영어" "$MAIL_EN" "Bank account: KB 123-456"
contains "메일의 금액도 영어 표기" "$MAIL_EN" "Total: 15,000 KRW"
absent   "한국어 문구가 남지 않는다" "$MAIL_EN" "결제 금액:"

# 칸을 알려주는 오류는 **메시지만** 번역되고 field 는 코드 그대로여야 한다 —
# 화면이 그 값으로 입력 칸을 찾아 손님을 데려간다(번역되면 못 찾는다)
ERR_FIELD="$(curl -s -X POST "$SHOP_API/orders" -H 'content-type: application/json' \
  -d '{"items":[{"productId":"'"$MUG_ID"'","quantity":1}],"orderer":{"ordererName":"","ordererPhone":"010-1111-2222","postcode":"04524","address1":"Seoul"}}')"
contains "어느 칸인지는 코드 그대로" "$ERR_FIELD" '"field":"ordererName"'
# 칸 이름이 문장 안에 들어가는 오류는 조각을 카탈로그에서 꺼내 맞춘다
contains "칸 이름이 든 문장도 영어" "$ERR_FIELD" "Please enter the orderer's name."

# 값이 들어가는 문장도 번역된다 — 예전에는 문장이 코드에 박혀 있어 통째로 한국어였다
ERR_QTY="$(curl -s -X POST "$SHOP_API/cart" -H 'content-type: application/json' \
  -d "{\"productId\":\"$MUG_ID\",\"quantity\":0}")"
contains "값이 들어가는 문장도 영어" "$ERR_QTY" "between 1 and 999"
# 문장 **안의 낱말**(주문 상태)도 같은 카탈로그를 탄다 — 반쪽 번역이 가장 나쁘다
ORDER_ID="$(curl -s -b "$CK" "$SHOP_API/admin/orders" | /usr/bin/python3 -c "
import sys, json
items = json.load(sys.stdin)['items']
print(items[0]['id'] if items else '')")"
ERR_TRANS="$(curl -s -b "$CK" -X PUT "$SHOP_API/admin/orders/$ORDER_ID" -H 'content-type: application/json' \
  -d '{"status":"delivered"}')"
contains "문장 안의 상태 이름도 영어" "$ERR_TRANS" "Awaiting payment"
absent   "한국어 상태 이름이 남지 않는다" "$ERR_TRANS" "입금대기"


echo "── 코어와 다른 플러그인의 메일도 언어를 따라간다"
curl -s -b "$CK" -X POST "$API/api/plugins/brick-helpdesk/activate" >/dev/null
# 주문 메일만 카탈로그를 타고 있었다. 비밀번호 재설정·이메일 인증(코어)과
# 문의 답변·재입고(플러그인)는 한국어가 박혀 있었다 — 영어 사이트 회원이
# 비밀번호를 잃어버리면 한국어 메일을 받는다. **메일은 사이트 밖에서 혼자
# 읽힌다**: 옆에 번역된 화면이 없으므로 화면보다 더 티가 난다.
# 재입고 메일은 가격 줄만 번역되어 있어 더 나빴다 — 반쪽으로 섞인 메일은
# 통째로 한 언어인 것보다 나쁘다.
MAIL_BEFORE="$(wc -c < "$TMP/api.log" | tr -d " ")"
curl -s -X POST "$API/api/auth/password/forgot" -H 'content-type: application/json' \
  -d '{"email":"admin@i18n.test"}' >/dev/null
curl -s -b "$CK" -X POST "$API/api/me/email/verify/send" -H 'content-type: application/json' -d '{}' >/dev/null
sleep 1
CORE_MAIL="$(tail -c "+$MAIL_BEFORE" "$TMP/api.log")"
contains "재설정 메일 제목이 영어" "$CORE_MAIL" "Reset your password"
contains "재설정 메일 본문이 영어" "$CORE_MAIL" "valid for"
absent   "재설정 메일에 한국어가 남지 않는다" "$CORE_MAIL" "비밀번호를 재설정하려면"
contains "인증 메일도 영어" "$CORE_MAIL" "verify your email"
absent   "인증 메일에 한국어가 남지 않는다" "$CORE_MAIL" "이메일 인증이 완료됩니다"

# 문의 답변 — 비회원 문의를 받고 관리자가 답한다
curl -s -b "$CK" -X PUT "$API/api/plugins/brick-helpdesk/admin/settings" -H 'content-type: application/json' \
  -d '{"allowGuest":true,"categoriesText":"General","notifyOnAnswer":true,"pageSize":20}' >/dev/null
TK="$(curl -s -X POST "$API/api/plugins/brick-helpdesk/tickets" -H 'content-type: application/json' \
  -d '{"category":"General","title":"Where is my order","content":"Please check my order status","guestName":"Jane","guestEmail":"jane@mail.test","guestPassword":"guestpass123"}' \
  | /usr/bin/python3 -c "import json,sys
try: print(json.load(sys.stdin).get('id',''))
except Exception: print('')")"
HELP_BEFORE="$(wc -c < "$TMP/api.log" | tr -d " ")"
if [[ -n "$TK" ]]; then
  curl -s -b "$CK" -X PUT "$API/api/plugins/brick-helpdesk/admin/tickets/$TK" -H 'content-type: application/json' \
    -d '{"reply":"We shipped it today."}' >/dev/null
  sleep 1
  HELP_MAIL="$(tail -c "+$HELP_BEFORE" "$TMP/api.log")"
  contains "문의 답변 메일이 영어" "$HELP_MAIL" "has been answered"
  absent   "문의 답변 메일에 한국어가 남지 않는다" "$HELP_MAIL" "답변이 등록되었습니다"
else
  bad "문의를 접수하지 못해 답변 메일을 확인할 수 없다"
fi

# 재입고 — 품절 상품에 알림을 신청하고 재고를 채운 뒤 스윕
SHOP_ADM="$API/api/plugins/brick-shop/admin"
OUT_ID="$(curl -s -b "$CK" -X POST "$SHOP_ADM/products" -H 'content-type: application/json' \
  -d '{"slug":"soldout-en","name":"Sold Out Tea","price":9000,"stock":0,"status":"soldout","is_visible":true}' \
  | /usr/bin/python3 -c "import json,sys
try: print(json.load(sys.stdin).get('id',''))
except Exception: print('')")"
if [[ -n "$OUT_ID" ]]; then
  curl -s -X POST "$API/api/plugins/brick-shop/products/soldout-en/restock-alert" \
    -H 'content-type: application/json' -d '{"email":"restock@mail.test"}' >/dev/null
  curl -s -b "$CK" -X PUT "$SHOP_ADM/products/$OUT_ID" -H 'content-type: application/json' \
    -d '{"slug":"soldout-en","name":"Sold Out Tea","price":9000,"stock":5,"status":"selling","is_visible":true}' >/dev/null
  RS_BEFORE="$(wc -c < "$TMP/api.log" | tr -d " ")"
  curl -s -b "$CK" -X POST "$SHOP_ADM/restock-sweep" -H 'content-type: application/json' -d '{}' >/dev/null
  sleep 1
  RS_MAIL="$(tail -c "+$RS_BEFORE" "$TMP/api.log")"
  contains "재입고 메일이 영어" "$RS_MAIL" "back in stock"
  absent   "재입고 메일에 한국어가 남지 않는다" "$RS_MAIL" "재입고되었습니다"
  absent   "재입고 메일의 안내문도 한국어가 아니다" "$RS_MAIL" "알림을 해지해주세요"
else
  bad "품절 상품을 만들지 못해 재입고 메일을 확인할 수 없다"
fi

# 상품 내려받기 — 영어 사이트는 붙여넣기의 영문 별칭 머리글과 상태 코드로 쓰고, 그대로 붙여넣으면 돌아간다
EXP_EN="$(curl -s -b "$CK" "$SHOP_ADM/products/export?q=soldout-en")"
contains "상품 내려받기 머리글이 영어 (붙여넣기가 읽는 영문 별칭)" "$EXP_EN" '"slug","name","price","list_price"'
contains "  상태는 코드, 적립은 default" "$EXP_EN" '"selling","","","","","","0","0","default"'
absent   "  한국어 표기가 남지 않는다" "$EXP_EN" "판매중"
EXP_EN_RT="$(echo "$EXP_EN" | /usr/bin/python3 -c "
import json, subprocess, sys
body = json.dumps({'text': sys.stdin.read()})
print(subprocess.run(['curl', '-s', '-b', sys.argv[1], '-X', 'POST', sys.argv[2] + '/products/import',
                      '-H', 'content-type: application/json', '--data-binary', '@-'],
                     input=body, capture_output=True, text=True).stdout)" "$CK" "$SHOP_ADM")"
contains "  그대로 붙여넣으면 돌아간다" "$EXP_EN_RT" '"updated":1,"failed":[]'

echo "── 관리 선언 라벨도 언어를 따라간다 (gettext — 원문이 키, 서빙 시점 번역)"
NAV_EN="$(curl -s -b "$CK" "$API/api/admin/nav")"
contains "리소스 제목이 영어 (주문→Orders)" "$NAV_EN" '"title":"Orders"'
contains "게시판도 영어 (게시판→Boards)" "$NAV_EN" '"title":"Boards"'
absent  "원문이 남지 않는다" "$NAV_EN" '"title":"주문"'
RES_EN="$(curl -s -b "$CK" "$API/api/admin/resources/brick-shop/orders")"
contains "필드 라벨이 영어" "$RES_EN" '"label":"Order no."'
contains "옵션 라벨이 영어" "$RES_EN" '"label":"Paid"'
contains "설명(help)도 영어" "$RES_EN" "restores stock automatically"
# 관리 화면의 금액·숫자·날짜도 사이트 언어를 따른다. 손님 화면은 고쳤는데 관리
# 화면만 ko-KR 로 못박혀 있어서, 영어로 쓰는 운영자가 "12,000원" 과 한국식 날짜를
# 봤다. 표기는 코어 관리 셸이 하므로 계약(필드 type)과 문구만 서버가 낸다.
contains "금액 접미사가 영어 (관리 셸이 이 문구로 그린다)" \
  "$(curl -s -b "$CK" "$API/api/i18n")" '"locale":"en"'
contains "금액 필드 선언 (type: money → 셸이 접미사를 붙인다)" "$RES_EN" '"type":"money"'
DASH_EN="$(curl -s -b "$CK" "$API/api/admin/dashboard")"
contains "대시보드 카드 제목도 영어" "$DASH_EN" '"title":"Orders today"'
contains "카드 부가문구(ctx.t)도 영어" "$DASH_EN" "Yesterday 0"

# 블록 **안쪽** 문구 두 종류가 검사를 빠져나갔다: 보간 안의 중첩 템플릿에 든 "더보기",
# 그리고 따옴표 문자열에 담았다가 HTML 에 끼우는 방문자 라벨("오늘" — 영어 카탈로그에
# 번역까지 있었는데 코드가 부르지 않았다). 실제로 그려서 본다.
# 방문자 블록은 brick-site 가 켜져 있어야 그려진다 — 처음엔 켜지 않아 블록이 아예 없었고,
# "한국어 라벨이 남지 않는다" 가 **빈 화면을 보고** 통과했다.
curl -s -b "$CK" -X POST "$API/api/plugins/brick-site/activate" >/dev/null
curl -s -b "$CK" -X POST "$API/api/pages" -H 'content-type: application/json' \
  -d '{"slug":"home-en","title":"홈","status":"published","blocks":[{"block":"brick-board/latest-multi","props":{"boards":"news"}},{"block":"brick-site/visit-counter","props":{"style":"box","showBest":true}}]}' >/dev/null
HOME_EN="$(curl -s "$API/api/render/page?path=home-en")"
contains "최신글 모아보기의 더보기 링크가 영어" "$HOME_EN" ">More</a>"
contains "방문자 블록이 그려졌다 (아래 두 줄이 빈 화면을 보고 통과하지 않게)" "$HOME_EN" "brick-visit-box"
contains "방문자 블록 라벨이 영어" "$HOME_EN" "<dt>Today</dt>"
absent "방문자 블록에 한국어 라벨이 남지 않는다" "$HOME_EN" "<dt>어제</dt>"
# 카드 제목은 **선언 문자열**이다(원문이 번역 키) — locales/en.json 에 넣는 것을 잊으면
# 영어 사이트에 한국어 제목이 뜬다. 카드를 새로 만들 때마다 실제로 잊는다(그래서 전수로 본다).
KO_TITLES="$(echo "$DASH_EN" | /usr/bin/python3 -c "
import sys, json, re
d = json.load(sys.stdin)
bad = [c['title'] for c in d.get('cards', []) if re.search(r'[가-힣]', c.get('title') or '')]
print(','.join(bad))
")"
[[ -z "$KO_TITLES" ]] && ok "모든 카드 제목이 번역되어 있다" || bad "번역 안 된 카드 제목: $KO_TITLES"

# 리소스도 같은 종류다 — 제목·필드 라벨·설명이 전부 선언 문자열이다.
# 카드에서 잊는 실수를 리소스에서도 한다(설정 화면 셋을 새로 만들면서 실제로 그랬다).
#
# 범위를 두 번 넓혔다. 처음엔 **이 스모크가 켠 세 플러그인**의
# title/description/label/help 만 봤는데, 둘 다 실제와 달랐다:
#   - localizeAdminResource 가 번역하는 필드는 그보다 많다 — placeholder,
#     select 의 options[].label, bulkActions(label·confirm·input), filters,
#     importFrom 까지. 검사하지 않는 필드는 번역이 빠져도 아무도 모른다.
#   - 켜지 않은 플러그인(헬프데스크·쪽지·설문·사이트·결제)은 아예 보지 않았다.
# 그래서 **있는 플러그인을 전부 켜고**, **번역되는 필드를 전부** 본다.
for P in $(ls "$ROOT/plugins"); do
  curl -s -b "$CK" -X POST "$API/api/plugins/$P/activate" >/dev/null || true
done
KO_RES="$(/usr/bin/python3 - "$API" "$CK" <<'PYEOF'
import json, re, subprocess, sys
api, ck = sys.argv[1], sys.argv[2]
def get(path):
    out = subprocess.run(["curl", "-s", "-b", ck, api + path], capture_output=True, text=True).stdout
    try: return json.loads(out)
    except Exception: return {}
bad = []
def look(where, text):
    if text and re.search(r"[가-힣]", str(text)):
        bad.append(where)
res = get("/api/admin/nav").get("resources", [])
for r in res:
    full = get(f"/api/admin/resources/{r['plugin']}/{r['name']}")
    tag = f"{r['plugin']}/{r['name']}"
    look(f"{tag} title", full.get("title"))
    look(f"{tag} itemLabel", full.get("itemLabel"))
    look(f"{tag} description", full.get("description"))
    for f in full.get("fields", []):
        n = f.get("name")
        look(f"{tag} {n}.label", f.get("label"))
        look(f"{tag} {n}.help", f.get("help"))
        look(f"{tag} {n}.placeholder", f.get("placeholder"))
        for o in f.get("options") or []:
            look(f"{tag} {n}.option[{o.get('value')}]", o.get("label"))
    for a in full.get("bulkActions") or []:
        look(f"{tag} bulk[{a.get('name')}].label", a.get("label"))
        look(f"{tag} bulk[{a.get('name')}].confirm", a.get("confirm"))
        inp = a.get("input") or {}
        look(f"{tag} bulk[{a.get('name')}].input.label", inp.get("label"))
        look(f"{tag} bulk[{a.get('name')}].input.help", inp.get("help"))
    for f in full.get("filters") or []:
        look(f"{tag} filter[{f.get('name')}].label", f.get("label"))
        for o in f.get("options") or []:
            look(f"{tag} filter[{f.get('name')}].option[{o.get('value')}]", o.get("label"))
    imp = full.get("importFrom") or {}
    look(f"{tag} importFrom.label", imp.get("label"))
    look(f"{tag} importFrom.help", imp.get("help"))
    look(f"{tag} exportTo.label", (full.get("exportTo") or {}).get("label"))
print(f"RES={len(res)}")
print(",".join(bad[:15]))
PYEOF
)"
RES_N="$(sed -n 's/^RES=//p' <<<"$KO_RES")"
KO_RES="$(sed -n '2p' <<<"$KO_RES")"
[[ "${RES_N:-0}" -ge 20 ]] && ok "전수 대상이 실제로 넓다 (리소스 ${RES_N}개)" || bad "리소스가 너무 적다 — 플러그인이 안 켜졌다 (${RES_N:-0}개)"
[[ -z "$KO_RES" ]] && ok "모든 리소스의 모든 선언 문자열이 번역되어 있다" || bad "번역 안 된 리소스 문자열: $KO_RES"

# 선언 문자열은 **관리 리소스만이 아니다.**
#
# 회원 메뉴(registerScreen 의 title)와 결제수단 이름은 **손님이 읽는다.** 리소스만
# 보고 있던 동안 영어 사이트의 마이페이지에는 "재입고 알림 · 내 포인트 · 내 스크랩"
# 이 한국어로 떴고, 주문서의 결제수단은 "무통장입금" 이었다 — 그쪽은 번역을
# 거치지도 않고 원문을 그대로 내보내고 있었다.
KO_MENU="$(curl -s -b "$CK" "$API/api/member/menu" | /usr/bin/python3 -c "
import sys, json, re
d = json.load(sys.stdin)
print(','.join(i['label'] for i in d.get('items', []) if re.search(r'[가-힣]', i.get('label') or '')))
")"
[[ -z "$KO_MENU" ]] && ok "회원 메뉴의 화면 제목이 모두 번역되어 있다" || bad "번역 안 된 회원 메뉴: $KO_MENU"

KO_PAY="$(curl -s "$API/api/plugins/brick-shop/payment-methods" | /usr/bin/python3 -c "
import sys, json, re
d = json.load(sys.stdin)
print(','.join(m['displayName'] for m in d.get('methods', []) if re.search(r'[가-힣]', m.get('displayName') or '')))
")"
[[ -z "$KO_PAY" ]] && ok "결제수단 이름이 번역되어 있다 (손님이 주문서에서 읽는다)" || bad "번역 안 된 결제수단: $KO_PAY"

echo "── 코어 경로가 쓰는 플러그인 문구도 언어를 따라간다"
# 탈퇴 화면의 "무엇을 잃는가" 는 플러그인이 describe 로 만들고 코어가 모은다.
# 그 경로는 언어 캐시를 갱신하지 않아서 옛 언어로 남았고(설정 변경 훅이 무효화만
# 했다), 코어가 더하는 "개인정보" 항목은 아예 번역되지 않았다 — 한 화면에 두
# 언어가 섞여 보였다.
curl -s -b "$CK" -X POST "$API/api/plugins/brick-point/activate" >/dev/null
# 탈퇴 안내는 회원 자신만 볼 수 있다 (캡차는 이 수트에서 꺼져 있다)
MEMBER_CK="$TMP/member.txt"
curl -s -X POST "$API/api/register" -H 'content-type: application/json' \
  -d '{"email":"loss@i18n.test","password":"memberpass123","displayName":"Loss Member","agreements":{"terms":true,"privacy":true,"marketing":false},"ageConfirmed":true}' >/dev/null
curl -s -c "$MEMBER_CK" -X POST "$API/api/auth/login" -H 'content-type: application/json' \
  -d '{"email":"loss@i18n.test","password":"memberpass123"}' >/dev/null
LOSS_EN="$(curl -s -b "$MEMBER_CK" "$API/api/me/withdraw/preview")"
contains "코어 항목이 영어" "$LOSS_EN" "Personal information"
absent   "코어 항목에 한국어가 남지 않는다" "$LOSS_EN" "개인정보"
contains "플러그인 항목도 영어" "$LOSS_EN" '"label":"Points"'

echo "── 웹 번역 함수는 값을 글자 그대로 끼운다"
# 전에는 replace(문자열, 값) 이라 값 안의 $&·$'·$$ 가 치환 패턴으로 해석되고 첫 자리만
# 바뀌었다. 값은 상품명·회원 이름·서버 오류 원문이다. (Node 의 타입 제거로 실제 함수를 부른다)
check "같은 자리표시자 두 번 · \$\$ · \$' · \$& 가 모두 그대로" \
  "$(node --experimental-strip-types --no-warnings "$ROOT/scripts/web-translator-probe.ts")" \
  '["홍길동 님, 홍길동 님의 주문","상품: $$ 특가 — 끝","상품: A$'"'"'B — 끝","상품: X$&Y — 끝"]'

echo "── 한국어로 복귀"
curl -s -b "$CK" -X PUT "$API/api/settings" -H 'content-type: application/json' \
  -d '{"site.locale":"ko"}' >/dev/null
BACK="$(curl -s "$API/api/render/page?path=no-such-page")"
contains "다시 한국어" "$BACK" "페이지를 찾을 수 없습니다"
contains "게시판도 한국어 복귀" "$(curl -s "$API/api/render/page?path=board/news")" "첫 글을 작성해보세요."
contains "쇼핑몰도 한국어 복귀" "$(curl -s "$API/api/render/page?path=shop/tea")" "재입고 알림 신청"
contains "lang 복귀" "$BACK" 'lang=\"ko\"'
contains "관리 라벨도 원문 복귀" "$(curl -s -b "$CK" "$API/api/admin/nav")" '"title":"주문"'

echo
echo "결과: ${PASS}개 통과, ${FAIL}개 실패"
# 실측을 남긴다(설정됐을 때만) — README 의 표가 실제와 같은지 CI 가 대조한다.
# 표의 숫자는 조용히 썩는다: 단언을 더해도 아무도 그 줄을 고치지 않는다.
[[ -n "${BRICK_SMOKE_LOG:-}" ]] && echo "$(basename "${BASH_SOURCE[0]}") ${PASS} ${FAIL}" >> "$BRICK_SMOKE_LOG"
[[ $FAIL -eq 0 ]] || { echo; echo "── 서버 로그 ──"; tail -30 "$TMP/api.log"; exit 1; }
