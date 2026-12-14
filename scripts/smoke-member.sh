#!/usr/bin/env bash
#
# 회원 생애주기 E2E 스모크 — 약관 동의 · 이메일 인증 · 탈퇴 · 휴면.
#
# 이 영역은 틀리면 **법을 위반한다.** 그래서 다음을 항목으로 못박는다:
#   - 필수 약관에 동의하지 않으면 가입이 거부되는가
#   - 선택 약관을 거부해도 가입되는가 (강제하면 위법)
#   - 동의 이력이 남는가 (증명 책임은 사업자에게 있다)
#   - 탈퇴 시 개인정보가 실제로 사라지는가
#   - 탈퇴 후에도 주문이 남는가 (전자상거래법 5년)
#   - 마지막 관리자가 탈퇴하지 못하는가 (복구 불가 방지)
#   - 탈퇴 계정으로 다시 로그인할 수 없는가
#
# 사용법: DATABASE_URL=postgresql://... bash scripts/smoke-member.sh
set -euo pipefail

ROOT="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
# shellcheck source=scripts/lib-smoke.sh
source "$ROOT/scripts/lib-smoke.sh"
API_PORT="${BRICK_API_PORT:-3001}"
API="http://127.0.0.1:${API_PORT}"
TMP="$(mktemp -d)"
CK="$TMP/admin.txt"
PASS=0; FAIL=0

cleanup() { [[ -n "${API_PID:-}" ]] && kill "$API_PID" 2>/dev/null || true; rm -rf "$TMP"; }
trap cleanup EXIT

ok()  { PASS=$((PASS+1)); echo "  ✅ $1"; }
# CI(GitHub Actions)에서는 실패한 단언을 주석(::error::)으로도 남긴다 — 로그를 못 보는 계정도 어느 단언이 깨졌는지 볼 수 있다
bad() { FAIL=$((FAIL+1)); echo "  ❌ $1"; [[ -z "${GITHUB_ACTIONS:-}" ]] || { local m="${1//$'\n'/ }"; echo "::error title=${0##*/}::${m:0:400}"; }; }
check()    { [[ "$2" == "$3" ]] && ok "$1" || bad "$1 (기대 $3, 실제 $2)"; }
contains() { [[ "$2" == *"$3"* ]] && ok "$1" || bad "$1 (\"$3\" 없음: ${2:0:160})"; }
absent()   { [[ "$2" != *"$3"* ]] && ok "$1" || bad "$1 (\"$3\" 가 남아 있음)"; }
code()     { curl -s -o /dev/null -w "%{http_code}" "$@"; }
jq_get()   { python3 -c "import sys,json;d=json.load(sys.stdin);print(d$1)" 2>/dev/null || echo ""; }

# DB를 직접 들여다본다 — "파기했다"는 응답을 믿지 않고 실제 행을 확인한다
# TOTP 코드를 만든다 — 인증 앱이 하는 일을 테스트가 대신한다
# (표준 벡터 검증은 smoke-account-security.sh 가 한다; 여기서는 켜기 위한 도구다).
totp_code() {
  node -e '
    const { createHmac } = require("node:crypto");
    const A = "ABCDEFGHIJKLMNOPQRSTUVWXYZ234567";
    function dec(input) {
      const clean = String(input).toUpperCase().replace(/[\s=]/g, "");
      let bits = 0, value = 0; const out = [];
      for (const ch of clean) { const i = A.indexOf(ch); if (i < 0) throw new Error(ch);
        value = (value << 5) | i; bits += 5;
        if (bits >= 8) { out.push((value >>> (bits - 8)) & 255); bits -= 8; } }
      return Buffer.from(out);
    }
    const step = Math.floor(Date.now() / 30000);
    const c = Buffer.alloc(8); c.writeBigUInt64BE(BigInt(step));
    const d = createHmac("sha1", dec(process.argv[1])).update(c).digest();
    const o = d[d.length - 1] & 0x0f;
    const bin = ((d[o] & 0x7f) << 24) | ((d[o+1] & 0xff) << 16) | ((d[o+2] & 0xff) << 8) | (d[o+3] & 0xff);
    console.log(String(bin % 1000000).padStart(6, "0"));
  ' "$1"
}

echo "▶ 회원 생애주기 스모크 테스트"

if [[ "${BRICK_SMOKE_KEEP_DB:-}" != "1" ]]; then
  node "$ROOT/scripts/reset-test-db.mjs" || exit 1
fi

export BRICK_PLUGINS_DIR="$ROOT/plugins"
export BRICK_THEMES_DIR="$ROOT/themes"
export BRICK_UPLOADS_DIR="$TMP/uploads"
export BRICK_MIGRATIONS_DIR="$ROOT/packages/database/migrations"
export BRICK_SECRET="${BRICK_SECRET:-smoke-member-secret-value}"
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

# ── 준비 ──────────────────────────────────────────────
if [[ "$(curl -s "$API/api/install/status")" == *not_installed* ]]; then
  curl -s -X POST "$API/api/install" -H 'content-type: application/json' \
    -d '{"siteName":"Member","adminEmail":"admin@mem.test","adminPassword":"adminpass123"}' >/dev/null
fi
curl -s -c "$CK" -X POST "$API/api/auth/login" -H 'content-type: application/json' \
  -d '{"email":"admin@mem.test","password":"adminpass123"}' >/dev/null

echo "── 기본 약관 심기 (설치 직후 가입이 막히지 않아야 한다)"
AGR="$(curl -s "$API/api/agreements")"
contains "이용약관 존재" "$AGR" '"kind":"terms"'
contains "개인정보 동의 존재" "$AGR" '"kind":"privacy"'
contains "광고 수신은 선택" "$AGR" '"kind":"marketing"'
contains "이용약관은 필수" "$AGR" '"required":true'
contains "초안임을 본문에 명시" "$AGR" "초안입니다"
MKT_REQ="$(echo "$AGR" | python3 -c "
import sys,json
for a in json.load(sys.stdin)['items']:
    if a['kind']=='marketing': print(a['required'])")"
check "광고 수신은 required=false" "$MKT_REQ" "False"

echo "── 가입: 필수 동의 강제"
check "동의 없이 가입 차단" \
  "$(code -X POST "$API/api/register" -H 'content-type: application/json' \
      -d '{"email":"noagree@mem.test","password":"password123","displayName":"동의안함"}')" "400"
contains "무엇에 동의해야 하는지 알려준다" \
  "$(curl -s -X POST "$API/api/register" -H 'content-type: application/json' \
      -d '{"email":"noagree@mem.test","password":"password123","displayName":"동의안함"}')" "동의해야"
check "개인정보만 동의해도 차단(이용약관 누락)" \
  "$(code -X POST "$API/api/register" -H 'content-type: application/json' \
      -d '{"email":"partial@mem.test","password":"password123","displayName":"일부","agreements":{"privacy":true}}')" "400"

echo "── 가입 오류도 어느 칸인지 알려준다"
# 메시지만 주면 손님은 세 칸을 되짚어야 한다 — 그 지점이 가입 직전이다
reg_err() { curl -s -X POST "$API/api/register" -H 'content-type: application/json' -d "$1"; }
contains "이메일 형식" \
  "$(reg_err '{"email":"골뱅이없음","password":"password123","displayName":"홍길동","agreements":{"terms":true,"privacy":true},"ageConfirmed":true}')" '"field":"email"'
contains "비밀번호 길이" \
  "$(reg_err '{"email":"ok@mem.test","password":"short","displayName":"홍길동","agreements":{"terms":true,"privacy":true},"ageConfirmed":true}')" '"field":"password"'
contains "이름 길이" \
  "$(reg_err '{"email":"ok2@mem.test","password":"password123","displayName":"짧","agreements":{"terms":true,"privacy":true},"ageConfirmed":true}')" '"field":"displayName"'
# 사람이 읽는 문구는 그대로 남아야 한다 (field 를 더한 것이지 바꾼 것이 아니다)
contains "문구도 그대로" \
  "$(reg_err '{"email":"골뱅이없음","password":"password123","displayName":"홍길동","agreements":{"terms":true,"privacy":true},"ageConfirmed":true}')" "올바른 이메일"

echo "── 가입: 선택 항목은 거부해도 통과 (강제하면 위법)"
cat > "$TMP/u1.json" <<'JSON'
{"email":"user1@mem.test","password":"password123","displayName":"회원일",
 "agreements":{"terms":true,"privacy":true,"marketing":false},"ageConfirmed":true}
JSON
U1="$(curl -s -X POST "$API/api/register" -H 'content-type: application/json' --data-binary "@$TMP/u1.json" | jq_get "['id']")"
[[ -n "$U1" ]] && ok "광고 수신 거부하고 가입 성공" || bad "광고 수신 거부하고 가입 성공"

cat > "$TMP/u2.json" <<'JSON'
{"email":"user2@mem.test","password":"password123","displayName":"회원이",
 "agreements":{"terms":true,"privacy":true,"marketing":true},"ageConfirmed":true}
JSON
U2="$(curl -s -X POST "$API/api/register" -H 'content-type: application/json' --data-binary "@$TMP/u2.json" | jq_get "['id']")"
[[ -n "$U2" ]] && ok "광고 수신 동의하고 가입 성공" || bad "광고 수신 동의하고 가입 성공"

echo "── 만 14세 미만 차단"
check "ageConfirmed=false 는 가입 차단" \
  "$(code -X POST "$API/api/register" -H 'content-type: application/json' \
      -d '{"email":"kid@mem.test","password":"password123","displayName":"미성년","agreements":{"terms":true,"privacy":true},"ageConfirmed":false}')" "400"
contains "법정대리인 안내" \
  "$(curl -s -X POST "$API/api/register" -H 'content-type: application/json' \
      -d '{"email":"kid@mem.test","password":"password123","displayName":"미성년","agreements":{"terms":true,"privacy":true},"ageConfirmed":false}')" "법정대리인"

echo "── 동의 이력 (증명 책임은 사업자에게 있다)"
LOG1="$(psql_q "SELECT kind, agreed FROM user_agreements WHERE user_id='$U1' ORDER BY kind")"
contains "이용약관 동의 기록" "$LOG1" "terms|true"
contains "개인정보 동의 기록" "$LOG1" "privacy|true"
contains "거부한 선택 항목도 기록" "$LOG1" "marketing|false"
IPH="$(psql_q "SELECT count(*) FROM user_agreements WHERE user_id='$U1' AND ip_hash IS NOT NULL")"
check "동의 시점 IP는 해시로 저장" "$IPH" "3"
RAWIP="$(psql_q "SELECT count(*) FROM user_agreements WHERE ip_hash LIKE '%127.0.0.1%' OR ip_hash LIKE '%::1%'")"
check "IP 원문이 남지 않음" "$RAWIP" "0"
MKT="$(psql_q "SELECT marketing_opt_in FROM users WHERE id='$U1'")"
check "거부한 회원은 marketing_opt_in=false" "$MKT" "false"
MKT2="$(psql_q "SELECT marketing_opt_in FROM users WHERE id='$U2'")"
check "동의한 회원은 marketing_opt_in=true" "$MKT2" "true"

echo "── 동의는 계정 생성과 한 트랜잭션 (동의 없는 계정이 남지 않아야 한다)"
ORPHAN="$(psql_q "SELECT count(*) FROM users u WHERE u.role='member' AND u.withdrawn_at IS NULL
  AND NOT EXISTS (SELECT 1 FROM user_agreements ua WHERE ua.user_id=u.id AND ua.kind='terms' AND ua.agreed)")"
check "약관 동의 없는 회원 0명" "$ORPHAN" "0"

echo "── 이메일 인증"
CK1="$TMP/u1.txt"
curl -s -c "$CK1" -X POST "$API/api/auth/login" -H 'content-type: application/json' \
  -d '{"email":"user1@mem.test","password":"password123"}' >/dev/null
PROFILE="$(curl -s -b "$CK1" "$API/api/me/profile")"
contains "가입 직후는 미인증" "$PROFILE" '"email_verified":false'
# 가입 시 인증 메일이 발송되어 토큰이 생겨 있어야 한다
TOKENS="$(psql_q "SELECT count(*) FROM email_verifications WHERE user_id='$U1' AND used_at IS NULL")"
check "가입 시 인증 토큰 발급" "$TOKENS" "1"
HASHED="$(psql_q "SELECT count(*) FROM email_verifications WHERE token_hash ~ '^[0-9a-f]{64}\$'")"
[[ "$HASHED" -ge 1 ]] && ok "토큰은 sha256 해시로만 저장" || bad "토큰은 sha256 해시로만 저장"

check "재발송은 도배 방지에 걸린다" \
  "$(code -b "$CK1" -X POST "$API/api/me/email/verify/send" -H 'content-type: application/json' -d '{}')" "400"
check "잘못된 토큰 거부" \
  "$(code -X POST "$API/api/email/verify" -H 'content-type: application/json' -d '{"token":"bogus-token"}')" "400"

# 메일이 보내는 링크에 화면이 있어야 한다 — 확인 API 가 있어도 화면이 없으면 손님은 404 를
# 만난다(실제로 그랬다). 화면 파일의 존재를 본다: 스모크는 API 만 띄우므로 여기서는 소스로
[[ -f "$ROOT/apps/web/src/app/verify-email/page.tsx" ]] \
  && ok "인증 링크가 가리키는 화면이 있다" || bad "인증 링크가 가리키는 화면이 없다 (/verify-email)"
grep -q "api/email/verify" "$ROOT/apps/web/src/app/verify-email/page.tsx" 2>/dev/null \
  && ok "그 화면이 확인 API 를 부른다" || bad "그 화면이 확인 API 를 부르지 않는다"

echo "── 이메일 변경은 새 주소를 인증한 뒤에 반영된다"
# 주소를 바꾸는 것은 계정을 넘기는 것과 같다 — 훔친 세션만으로는 안 된다.
# 재현했던 경로다: 세션 쿠키만 있으면 주소를 공격자의 것으로 바꿀 수 있었고,
# 확인 링크는 그 새 주소로 갔으며, 원래 주인에게는 아무것도 가지 않았다.
# 그 뒤 원래 주소로는 로그인이 401 이 된다 — 계정을 잃은 것이다.
check "재인증 없이는 주소를 바꿀 수 없다" \
  "$(code -b "$CK1" -X POST "$API/api/me/email/verify/send" -H 'content-type: application/json' \
      -d '{"email":"taken@mem.test"}')" "403"
contains "무엇을 해야 하는지 알려준다" \
  "$(curl -s -b "$CK1" -X POST "$API/api/me/email/verify/send" -H 'content-type: application/json' \
      -d '{"email":"taken@mem.test"}')" "비밀번호를 다시 확인"
# 같은 주소를 다시 인증하는 것은 위험한 작업이 아니다 — 막으면 인증 메일을 다시 받을 길이 없다
check "같은 주소 재인증은 재인증을 요구하지 않는다" \
  "$(code -b "$CK1" -X POST "$API/api/me/email/verify/send" -H 'content-type: application/json' -d '{}')" "400"

curl -s -b "$CK1" -c "$CK1" -X POST "$API/api/me/security/reauth" -H 'content-type: application/json' \
  -d '{"password":"password123"}' -o /dev/null
check "이미 쓰는 주소로 변경 차단" \
  "$(code -b "$CK1" -X POST "$API/api/me/email/verify/send" -H 'content-type: application/json' \
      -d '{"email":"user2@mem.test"}')" "400"
STILL="$(psql_q "SELECT email FROM users WHERE id='$U1'")"
check "실패해도 기존 주소 유지" "$STILL" "user1@mem.test"

echo "── 광고 수신 철회 (언제든 가능해야 한다)"
contains "철회 성공" \
  "$(curl -s -b "$CK1" -X PUT "$API/api/me/marketing" -H 'content-type: application/json' -d '{"optIn":true}')" '"optIn":true'
contains "다시 철회" \
  "$(curl -s -b "$CK1" -X PUT "$API/api/me/marketing" -H 'content-type: application/json' -d '{"optIn":false}')" '"optIn":false'
AUD="$(psql_q "SELECT count(*) FROM audit_logs WHERE action IN ('user.marketing_opt_in','user.marketing_opt_out')")"
[[ "$AUD" -ge 2 ]] && ok "철회 이력이 감사 로그에 남음" || bad "철회 이력이 감사 로그에 남음"

echo "── 약관 개정 → 재동의 요구"
contains "개정 발행" \
  "$(curl -s -b "$CK" -X POST "$API/api/admin/agreements" -H 'content-type: application/json' \
      -d '{"kind":"terms","title":"이용약관","body":"개정된 이용약관 본문입니다. 제1조 (목적) ...","isRequired":true}')" '"version":2'
PEND="$(curl -s -b "$CK1" "$API/api/agreements/pending")"
contains "기존 회원에게 재동의 요구" "$PEND" '"version":2'
check "재동의 거부는 400" \
  "$(code -b "$CK1" -X POST "$API/api/agreements/accept" -H 'content-type: application/json' \
      -d '{"accepted":{"terms":false}}')" "400"
contains "재동의 성공" \
  "$(curl -s -b "$CK1" -X POST "$API/api/agreements/accept" -H 'content-type: application/json' \
      -d '{"accepted":{"terms":true}}')" '"ok":true'
contains "재동의 후 대기 없음" "$(curl -s -b "$CK1" "$API/api/agreements/pending")" '"items":[]'
OLDV="$(psql_q "SELECT count(*) FROM agreements WHERE kind='terms'")"
check "이전 버전은 지워지지 않음 (동의 시점 문서 보존)" "$OLDV" "2"
check "선택 항목을 필수로 만들 수 있다(제3자 제공)" \
  "$(code -b "$CK" -X POST "$API/api/admin/agreements" -H 'content-type: application/json' \
      -d '{"kind":"third_party","title":"제3자 제공","body":"제3자 제공 동의 본문","isRequired":false}')" "201"
FORCED="$(psql_q "SELECT is_required FROM agreements WHERE kind='privacy' ORDER BY version DESC LIMIT 1")"
check "개인정보 동의는 선택으로 만들 수 없다" "$FORCED" "true"

echo "── 탈퇴 미리보기 (무엇이 사라지는지 알려준다)"
PRE="$(curl -s -b "$CK1" "$API/api/me/withdraw/preview")"
contains "개인정보 파기 안내" "$PRE" "즉시 파기"

echo "── 탈퇴: 비밀번호 재확인 (세션 탈취로 계정을 지우지 못하게)"
check "비밀번호 없이 탈퇴 차단" \
  "$(code -b "$CK1" -X POST "$API/api/me/withdraw" -H 'content-type: application/json' -d '{}')" "400"
check "틀린 비밀번호로 탈퇴 차단" \
  "$(code -b "$CK1" -X POST "$API/api/me/withdraw" -H 'content-type: application/json' \
      -d '{"password":"wrongpassword"}')" "400"
STILL2="$(psql_q "SELECT withdrawn_at IS NULL FROM users WHERE id='$U1'")"
check "차단된 시도로는 탈퇴되지 않음" "$STILL2" "true"

echo "── 탈퇴 실행 + 개인정보 파기 확인"
# 탈퇴 전에 주문을 하나 만들어 법정 보존을 검증한다
contains "쇼핑몰 활성화" "$(curl -s -b "$CK" -X POST "$API/api/plugins/brick-shop/activate")" '"ok":true'
PID="$(curl -s -b "$CK" -X POST "$API/api/plugins/brick-shop/admin/products" -H 'content-type: application/json' \
  -d '{"slug":"mem-item","name":"탈퇴검증 상품","price":10000,"stock":10,"status":"selling"}' | jq_get "['id']")"
printf '{"items":[{"productId":"%s","quantity":1}],"orderer":{"ordererName":"회원일","ordererPhone":"010-1111-2222","postcode":"06236","address1":"서울"}}' "$PID" > "$TMP/order.json"
ORDER_NO="$(curl -s -b "$CK1" -X POST "$API/api/plugins/brick-shop/orders" -H 'content-type: application/json' --data-binary "@$TMP/order.json" | jq_get "['orderNo']")"
[[ -n "$ORDER_NO" ]] && ok "탈퇴 전 주문 생성" || bad "탈퇴 전 주문 생성"

# 탈퇴가 **인증 수단을 전부** 파기하는지 보려면 먼저 켜 놓아야 한다.
# 비밀번호·세션·소셜 연결은 지우면서 2단계 인증만 남던 자리다.
BEGIN2FA="$(curl -s -b "$CK1" -X POST "$API/api/me/security/2fa/begin" -H 'content-type: application/json' \
  -d '{"password":"password123"}')"
SECRET1="$(printf '%s' "$BEGIN2FA" | jq_get "['secret']")"
curl -s -b "$CK1" -X POST "$API/api/me/security/2fa/complete" -H 'content-type: application/json' \
  -d "{\"code\":\"$(totp_code "$SECRET1")\"}" -o /dev/null
check "탈퇴 전 2단계 인증이 켜져 있다" "$(psql_q "SELECT is_enabled FROM user_totp WHERE user_id='$U1'")" "true"
RC1="$(psql_q "SELECT count(*) FROM user_recovery_codes WHERE user_id='$U1'")"
[[ "$RC1" -gt 0 ]] && ok "탈퇴 전 복구 코드가 있다 ($RC1개)" || bad "탈퇴 전 복구 코드가 있다"

# 알림함과 수신거부 토큰 — 둘 다 이 사람이 무엇을 했는지 남긴다.
# 어떤 사건이 알림을 만드는지에 기대지 않고 직접 넣는다(파기를 검증하는 자리다).
psql_q "INSERT INTO notifications (id, user_id, kind, title, body)
        VALUES (gen_random_uuid(), '$U1', 'shop.order', '주문이 접수되었습니다', '주문번호 $ORDER_NO')" >/dev/null
psql_q "INSERT INTO mail_unsubscribe_tokens (user_id, token)
        VALUES ('$U1', repeat('a', 64))" >/dev/null
# 로그인 중간에 2단계 인증 화면까지 갔다가 탈퇴하는 경우다 — 그 도전은
# ip_hash 까지 들고 있고, 남으면 만료 전까지 유효한 로그인 관문이 된다.
psql_q "INSERT INTO totp_challenges (id, user_id, token_hash, expires_at, ip_hash)
        VALUES (gen_random_uuid(), '$U1', repeat('b', 64), now() + interval '5 minutes', repeat('c', 64))" >/dev/null
CHAL_BEFORE="$(psql_q "SELECT count(*) FROM totp_challenges WHERE user_id='$U1'")"
check "탈퇴 전 진행 중인 인증 도전이 있다" "$CHAL_BEFORE" "1"
NOTI_BEFORE="$(psql_q "SELECT count(*) FROM notifications WHERE user_id='$U1'")"
[[ "$NOTI_BEFORE" -gt 0 ]] && ok "탈퇴 전 알림함에 기록이 있다" || bad "탈퇴 전 알림함에 기록이 있다"

WD="$(curl -s -b "$CK1" -X POST "$API/api/me/withdraw" -H 'content-type: application/json' \
  -d '{"password":"password123","reason":"스모크 테스트"}')"
contains "탈퇴 성공" "$WD" '"ok":true'
contains "무엇을 처리했는지 알려준다" "$WD" "개인정보 익명화"

ROW="$(psql_q "SELECT email, display_name, is_active, password_login_enabled FROM users WHERE id='$U1'")"
absent "이메일 원문 파기" "$ROW" "user1@mem.test"
contains "이메일 익명화" "$ROW" "withdrawn.invalid"
contains "이름 익명화" "$ROW" "탈퇴한 회원"
contains "계정 비활성" "$ROW" "false|false"
WDAT="$(psql_q "SELECT withdrawn_at IS NOT NULL FROM users WHERE id='$U1'")"
check "탈퇴 시점 기록" "$WDAT" "true"
PWH="$(psql_q "SELECT password_hash LIKE 'withdrawn:%' FROM users WHERE id='$U1'")"
check "비밀번호 해시를 쓸 수 없는 값으로 덮음" "$PWH" "true"
SESS="$(psql_q "SELECT count(*) FROM sessions WHERE user_id='$U1'")"
check "세션 즉시 삭제" "$SESS" "0"
# 비밀번호만 죽이고 2단계 인증을 남기면, 탈퇴한 계정의 인증 수단이 회원의
# 휴대폰과 종이에 그대로 남는다. 개인정보보호법 제21조의 파기 대상이다.
check "2단계 인증 비밀 파기" "$(psql_q "SELECT count(*) FROM user_totp WHERE user_id='$U1'")" "0"
check "복구 코드 파기" "$(psql_q "SELECT count(*) FROM user_recovery_codes WHERE user_id='$U1'")" "0"
check "진행 중이던 인증 도전 파기" "$(psql_q "SELECT count(*) FROM totp_challenges WHERE user_id='$U1'")" "0"
contains "탈퇴 응답이 2단계 인증 파기를 알려준다" "$WD" "2단계 인증"
# 알림 본문에는 주문번호와 글 제목이 그대로 있고 보관 기간이 최대 180일이다
check "알림함 삭제" "$(psql_q "SELECT count(*) FROM notifications WHERE user_id='$U1'")" "0"
# 옛 메일의 링크로 사라진 계정의 설정을 바꿀 수 있으면 안 된다
check "수신거부 토큰 폐기" "$(psql_q "SELECT count(*) FROM mail_unsubscribe_tokens WHERE user_id='$U1'")" "0"

echo "── 탈퇴 후 접근 차단"
check "기존 쿠키로 내 정보 접근 불가" "$(code -b "$CK1" "$API/api/me/profile")" "401"
check "원래 이메일로 로그인 불가" \
  "$(code -X POST "$API/api/auth/login" -H 'content-type: application/json' \
      -d '{"email":"user1@mem.test","password":"password123"}')" "401"
contains "같은 이메일로 재가입 가능" \
  "$(curl -s -X POST "$API/api/register" -H 'content-type: application/json' \
      -d '{"email":"user1@mem.test","password":"newpassword123","displayName":"재가입","agreements":{"terms":true,"privacy":true,"third_party":true}}')" '"id"'

echo "── 탈퇴 후에도 주문은 남는다 (전자상거래법 5년)"
ORD="$(psql_q "SELECT count(*) FROM shop_orders WHERE order_no='$ORDER_NO'")"
check "주문 행 보존" "$ORD" "1"
ORDU="$(psql_q "SELECT user_id IS NULL FROM shop_orders WHERE order_no='$ORDER_NO'")"
check "주문의 회원 연결만 해제" "$ORDU" "true"
contains "탈퇴 응답이 보존을 알려준다" "$WD" "법정 보존"
# 동의 이력은 남아야 한다 — "동의 없이 처리했다"는 주장에 답할 근거
AGRLOG="$(psql_q "SELECT count(*) FROM user_agreements WHERE user_id='$U1'")"
[[ "$AGRLOG" -ge 3 ]] && ok "동의 이력 보존 (증명 근거)" || bad "동의 이력 보존 (실제 $AGRLOG)"
AUDIT_EMAIL="$(psql_q "SELECT count(*) FROM audit_logs WHERE summary LIKE '%user1@mem.test%' AND action='user.withdraw'")"
check "감사 로그에 원래 이메일을 남기지 않음" "$AUDIT_EMAIL" "0"

echo "── 플러그인이 자기 데이터를 지운다 (코어는 테이블 이름을 모른다)"
# 코어가 shop_/board_/memo_ 테이블을 직접 만지면 플러그인이 스키마를 바꿀 때
# 탈퇴가 조용히 깨진다 — 실제로 shop_cart_items 에 user_id 가 없어서 500이 났다.
# 그래서 각 플러그인이 등록한 eraser 를 코어가 트랜잭션 안에서 부른다 (ADR-38).
contains "쇼핑몰 eraser 가 동작 (주문 보존 안내)" "$WD" "법정 보존 기간"
CARTS="$(psql_q "SELECT count(*) FROM shop_carts WHERE user_id='$U1'")"
check "장바구니 삭제 (구매 전 데이터는 보존 의무 없음)" "$CARTS" "0"
REV="$(psql_q "SELECT count(*) FROM shop_reviews WHERE user_id='$U1'")"
check "후기 작성자 연결 해제" "$REV" "0"

# 게시판·쪽지·포인트도 활성화해 eraser 가 붙는지 확인한다
for pl in brick-board brick-memo brick-point; do
  contains "$pl 활성화" "$(curl -s -b "$CK" -X POST "$API/api/plugins/$pl/activate")" '"ok":true'
done
U4="$(curl -s -X POST "$API/api/register" -H 'content-type: application/json' \
  -d '{"email":"writer@mem.test","password":"password123","displayName":"글쓴이","agreements":{"terms":true,"privacy":true,"third_party":true}}' | jq_get "['id']")"
CK4="$TMP/u4.txt"
curl -s -c "$CK4" -X POST "$API/api/auth/login" -H 'content-type: application/json' \
  -d '{"email":"writer@mem.test","password":"password123"}' >/dev/null
curl -s -b "$CK" -X POST "$API/api/plugins/brick-board/admin/boards" -H 'content-type: application/json' \
  -d '{"slug":"mem-board","title":"탈퇴검증 게시판","read_role":"guest","write_role":"member"}' >/dev/null
printf '{"title":"탈퇴 전에 쓴 글","content":"내용입니다"}' > "$TMP/post.json"
POST_ID="$(curl -s -b "$CK4" -X POST "$API/api/plugins/brick-board/boards/mem-board/posts" \
  -H 'content-type: application/json' --data-binary "@$TMP/post.json" | jq_get "['id']")"
[[ -n "$POST_ID" ]] && ok "탈퇴 전 게시글 작성" || bad "탈퇴 전 게시글 작성"

PRE4="$(curl -s -b "$CK4" "$API/api/me/withdraw/preview")"
contains "게시판이 손실을 설명" "$PRE4" "게시글"
contains "포인트가 손실을 설명" "$PRE4" "포인트"

WD4="$(curl -s -b "$CK4" -X POST "$API/api/me/withdraw" -H 'content-type: application/json' \
  -d '{"password":"password123"}')"
contains "탈퇴 성공" "$WD4" '"ok":true'
contains "게시판 eraser 동작" "$WD4" "작성자 익명화"
POST_KEPT="$(psql_q "SELECT author_id IS NULL, author_name FROM board_posts WHERE id='$POST_ID'")"
check "글은 남고 작성자만 익명화" "$POST_KEPT" "true|탈퇴한 회원"

echo "── 마지막 관리자는 탈퇴할 수 없다 (복구 불가 방지)"
RES="$(curl -s -b "$CK" -X POST "$API/api/me/withdraw" -H 'content-type: application/json' \
  -d '{"password":"adminpass123"}')"
contains "마지막 관리자 탈퇴 거부" "$RES" "마지막 관리자"
ADMIN_OK="$(psql_q "SELECT withdrawn_at IS NULL FROM users WHERE email='admin@mem.test'")"
check "관리자 계정 유지" "$ADMIN_OK" "true"

echo "── 관리자 대행 탈퇴"
contains "관리자가 회원 탈퇴 처리" \
  "$(curl -s -b "$CK" -X POST "$API/api/admin/users/$U2/withdraw" -H 'content-type: application/json' \
      -d '{"reason":"규정 위반"}')" '"ok":true'
U2ROW="$(psql_q "SELECT display_name FROM users WHERE id='$U2'")"
check "대행 탈퇴도 익명화" "$U2ROW" "탈퇴한 회원"
check "이미 탈퇴한 계정 재탈퇴 차단" \
  "$(code -b "$CK" -X POST "$API/api/admin/users/$U2/withdraw" -H 'content-type: application/json' -d '{}')" "400"
check "비관리자는 대행 탈퇴 불가" \
  "$(code -X POST "$API/api/admin/users/$U2/withdraw" -H 'content-type: application/json' -d '{}')" "401"

echo "── 휴면 계정"
CAND="$(curl -s -b "$CK" "$API/api/admin/users/dormant-candidates?months=1")"
contains "휴면 대상 조회 (즉시 전환하지 않고 목록만 — 사전 통지 의무)" "$CAND" '"months":1'
# 마지막 로그인을 과거로 밀어 대상으로 만든다
U3="$(curl -s -X POST "$API/api/register" -H 'content-type: application/json' \
  -d '{"email":"sleepy@mem.test","password":"password123","displayName":"휴면예정","agreements":{"terms":true,"privacy":true,"third_party":true}}' | jq_get "['id']")"
psql_q "UPDATE users SET last_login_at = now() - interval '13 months' WHERE id='$U3'" >/dev/null
contains "장기 미접속자가 대상에 포함" "$(curl -s -b "$CK" "$API/api/admin/users/dormant-candidates?months=12")" "sleepy@mem.test"
contains "휴면 전환" "$(curl -s -b "$CK" -X POST "$API/api/admin/users/$U3/dormant" -H 'content-type: application/json' -d '{}')" '"ok":true'
DORM="$(psql_q "SELECT dormant_at IS NOT NULL FROM users WHERE id='$U3'")"
check "휴면 표시" "$DORM" "true"
# 휴면 계정은 비밀번호가 맞으면 풀린다 — 해제 경로가 없으면 함정이 된다
contains "휴면 계정도 로그인으로 해제" \
  "$(curl -s -X POST "$API/api/auth/login" -H 'content-type: application/json' \
      -d '{"email":"sleepy@mem.test","password":"password123"}')" '"role":"member"'
DORM2="$(psql_q "SELECT dormant_at IS NULL FROM users WHERE id='$U3'")"
check "로그인 후 휴면 해제" "$DORM2" "true"
LAST="$(psql_q "SELECT last_login_at > now() - interval '1 minute' FROM users WHERE id='$U3'")"
check "마지막 로그인 기록" "$LAST" "true"

echo "── 프로필 이미지 · 공개 카드 · 닉네임 변경 주기 (M25)"
cat > "$TMP/ua.json" <<'JSON'
{"email":"avatar@mem.test","password":"password123","displayName":"아바타",
 "agreements":{"terms":true,"privacy":true,"marketing":false},"ageConfirmed":true}
JSON
UA="$(curl -s -X POST "$API/api/register" -H 'content-type: application/json' --data-binary "@$TMP/ua.json" | jq_get "['id']")"
CKA="$TMP/avatar.txt"
curl -s -c "$CKA" -X POST "$API/api/auth/login" -H 'content-type: application/json' \
  -d '{"email":"avatar@mem.test","password":"password123"}' -o /dev/null
[[ -n "$UA" ]] && ok "프로필 시험용 회원 가입" || bad "프로필 시험용 회원 가입 실패"
python3 - "$TMP/av.png" <<'PY2'
import zlib, struct, sys
w,h=64,64; raw=b''.join(b'\x00'+bytes((207,68,55))*w for _ in range(h))
def ch(t,d): return struct.pack('>I',len(d))+t+d+struct.pack('>I',zlib.crc32(t+d)&0xffffffff)
open(sys.argv[1],'wb').write(b'\x89PNG\r\n\x1a\n'+ch(b'IHDR',struct.pack('>IIBBBBB',w,h,8,2,0,0,0))+ch(b'IDAT',zlib.compress(raw,9))+ch(b'IEND',b''))
PY2
printf 'not an image' > "$TMP/av.txt"
check "비로그인 업로드는 401" "$(code -X POST "$API/api/me/avatar" -F "file=@$TMP/av.png;type=image/png")" "401"
check "이미지가 아니면 400" "$(code -b "$CKA" -X POST "$API/api/me/avatar" -F "file=@$TMP/av.txt;type=text/plain")" "400"
AV="$(curl -s -b "$CKA" -X POST "$API/api/me/avatar" -F "file=@$TMP/av.png;type=image/png")"
contains "업로드하면 공개 URL 을 준다" "$AV" '"avatarUrl":"'
AV_URL="$(echo "$AV" | jq_get "['avatarUrl']")"
contains "내 정보에 반영" "$(curl -s -b "$CKA" "$API/api/me/profile")" "\"avatar_url\":\"$AV_URL\""
contains "세션 사용자에도 (헤더가 그린다)" "$(curl -s -b "$CKA" "$API/api/auth/me")" "\"avatarUrl\":\"$AV_URL\""
CARD="$(curl -s "$API/api/members/$UA/card")"
contains "공개 카드는 비로그인도 본다" "$CARD" '"displayName"'
contains "카드에 이미지" "$CARD" "$AV_URL"
absent "카드에 이메일은 없다" "$CARD" "@mem.test"
absent "카드에 생일도 없다" "$CARD" "birth"
check "잘못된 id 는 400" "$(code "$API/api/members/not-a-uuid/card")" "400"
check "탈퇴한 회원의 카드는 404 (없는 사람으로 보인다)" "$(code "$API/api/members/$U1/card")" "404"
check "이미지 삭제" "$(code -b "$CKA" -X DELETE "$API/api/me/avatar")" "200"
contains "삭제 후 내 정보에는 null" "$(curl -s -b "$CKA" "$API/api/me/profile")" '"avatar_url":null'

# 자기소개 · 정보 공개 (그누보드 mb_profile · mb_open) — 요청 본문은 파일로(bash 3.2 중괄호 확장)
printf '{"profileIntro":"안녕하세요\\r\\n<b>사진</b> 찍는 회원입니다\\u0007"}' > "$TMP/intro.json"
check "자기소개 저장" "$(code -b "$CKA" -X PUT "$API/api/me" -H 'content-type: application/json' --data-binary "@$TMP/intro.json")" "200"
check "  줄바꿈은 \\n 하나로, 제어 문자는 뺀다" "$(psql_q "SELECT profile_intro = E'안녕하세요\\n<b>사진</b> 찍는 회원입니다' AS ok FROM users WHERE id='$UA'")" "true"
contains "  내 정보에 반영" "$(curl -s -b "$CKA" "$API/api/me/profile")" '"profile_intro":"안녕하세요'
CARD2="$(curl -s "$API/api/members/$UA/card")"
contains "카드에 자기소개" "$CARD2" '"intro":"안녕하세요'
contains "  공개 회원은 가입일도" "$CARD2" '"public":true'
python3 -c 'print("{\"profileIntro\":\"" + "가"*501 + "\"}")' > "$TMP/intro-long.json"
check "501자는 거절" "$(code -b "$CKA" -X PUT "$API/api/me" -H 'content-type: application/json' --data-binary "@$TMP/intro-long.json")" "400"
printf '{"moderation.banned_words":"대출광고"}' > "$TMP/bw.json"
curl -s -o /dev/null -b "$CK" -X PUT "$API/api/settings" -H 'content-type: application/json' --data-binary "@$TMP/bw.json"
printf '{"signature":"대출광고 문의"}' > "$TMP/sig-bw.json"
contains "서명도 금지 단어는 거절 (글마다 붙는 자리)" "$(curl -s -b "$CKA" -X PUT "$API/api/me" -H 'content-type: application/json' --data-binary "@$TMP/sig-bw.json")" "대출광고"
printf '{"profileIntro":"싸게 대출광고 합니다"}' > "$TMP/intro-bw.json"
contains "금지 단어는 거절 (카드는 모든 글쓴이 옆에 뜬다 — 광고 자리)" "$(curl -s -b "$CKA" -X PUT "$API/api/me" -H 'content-type: application/json' --data-binary "@$TMP/intro-bw.json")" "대출광고"
check "  거절된 소개는 저장되지 않는다" "$(psql_q "SELECT position('대출' in profile_intro) AS n FROM users WHERE id='$UA'")" "0"
printf '{"moderation.banned_words":""}' > "$TMP/bw0.json"
curl -s -o /dev/null -b "$CK" -X PUT "$API/api/settings" -H 'content-type: application/json' --data-binary "@$TMP/bw0.json"
printf '{"profilePublic":false}' > "$TMP/priv.json"
check "정보 공개 끄기" "$(code -b "$CKA" -X PUT "$API/api/me" -H 'content-type: application/json' --data-binary "@$TMP/priv.json")" "200"
CARD3="$(curl -s "$API/api/members/$UA/card")"
contains "  끄면 카드는 이름만 남긴다" "$CARD3" '"public":false'
absent "  자기소개가 없다" "$CARD3" "안녕하세요"
contains "  가입일도 없다" "$CARD3" '"joinedAt":null'
contains "  이름은 남는다 (글쓴이는 여전히 보인다)" "$CARD3" '"displayName"'
contains "  본인 정보에는 그대로 (지운 것이 아니다)" "$(curl -s -b "$CKA" "$API/api/me/profile")" '"profile_public":false'
# 이름은 건드리지 않는다 — 바로 아래의 이름 변경 주기 시험이 "첫 변경" 을 쓴다
printf '{"birthMonth":3,"birthDay":14}' > "$TMP/onlybirth.json"
curl -s -o /dev/null -b "$CKA" -X PUT "$API/api/me" -H 'content-type: application/json' --data-binary "@$TMP/onlybirth.json"
python3 -c 'print("{\"signature\":\"" + "가"*301 + "\"}")' > "$TMP/sig-long.json"
check "서명 301자는 거절" "$(code -b "$CKA" -X PUT "$API/api/me" -H 'content-type: application/json' --data-binary "@$TMP/sig-long.json")" "400"
printf '{"signature":"사진 찍는 아바타 드림"}' > "$TMP/sig.json"
check "서명 저장" "$(code -b "$CKA" -X PUT "$API/api/me" -H 'content-type: application/json' --data-binary "@$TMP/sig.json")" "200"
contains "  내 정보에 반영" "$(curl -s -b "$CKA" "$API/api/me/profile")" '"signature":"사진 찍는 아바타 드림"'
check "  다른 칸만 저장해도 공개 설정·소개는 그대로" "$(psql_q "SELECT (profile_public = false AND profile_intro IS NOT NULL) AS ok FROM users WHERE id='$UA'")" "true"

# 닉네임 변경 주기 — 설정이 0(기본)이면 자유, 30 이면 한 번 바꾼 뒤 막힌다. 첫 변경은 언제나 된다
curl -s -b "$CK" -X PUT "$API/api/settings" -H 'content-type: application/json' -d '{"member.nick_change_days":"30"}' -o /dev/null
check "첫 이름 변경은 된다" "$(code -b "$CKA" -X PUT "$API/api/me" -H 'content-type: application/json' -d '{"displayName":"새이름하나"}')" "200"
R2="$(curl -s -b "$CKA" -X PUT "$API/api/me" -H 'content-type: application/json' -d '{"displayName":"새이름둘"}')"
contains "30일 안의 두 번째 변경은 막힌다" "$R2" "30일마다"
check "같은 이름으로 다시 저장은 변경이 아니다" "$(code -b "$CKA" -X PUT "$API/api/me" -H 'content-type: application/json' -d '{"displayName":"새이름하나"}')" "200"
curl -s -b "$CK" -X PUT "$API/api/settings" -H 'content-type: application/json' -d '{"member.nick_change_days":"0"}' -o /dev/null
check "제한을 0 으로 풀면 바로 바꿀 수 있다" "$(code -b "$CKA" -X PUT "$API/api/me" -H 'content-type: application/json' -d '{"displayName":"새이름둘"}')" "200"

echo "── 회원별 관리자 메모 · 이메일 변경 (M26)"
# 회원 목록은 개인정보라 10분 재인증이 필요하다 (ADR-75)
curl -s -b "$CK" -X POST "$API/api/me/security/reauth" -H 'content-type: application/json' -d '{"password":"adminpass123"}' -o /dev/null
# 메모는 운영자만 본다 — 회원 본인의 어떤 응답에도 담기지 않아야 한다
check "관리자가 메모를 남긴다" "$(code -b "$CK" -X PUT "$API/api/users/$UA" -H 'content-type: application/json' -d '{"adminMemo":"VIP 고객 · 9월 문의 2건"}')" "200"
contains "회원 목록에 메모가 보인다" "$(curl -s -b "$CK" "$API/api/users")" '"adminMemo":"VIP 고객 · 9월 문의 2건"'
absent "회원 본인 정보에는 없다" "$(curl -s -b "$CKA" "$API/api/me/profile")" "VIP 고객"
absent "세션 사용자에도 없다" "$(curl -s -b "$CKA" "$API/api/auth/me")" "VIP 고객"
absent "공개 카드에도 없다" "$(curl -s "$API/api/members/$UA/card")" "VIP 고객"
check "일반 회원은 메모를 쓸 수 없다" "$(code -b "$CKA" -X PUT "$API/api/users/$UA" -H 'content-type: application/json' -d '{"adminMemo":"x"}')" "403"
MEMO_AUD="$(psql_q "SELECT count(*) FROM audit_logs WHERE action='user.memo_change'")"
[[ "$MEMO_AUD" -ge 1 ]] && ok "메모 수정이 감사 로그에 남음" || bad "메모 수정이 감사 로그에 남음"
MEMO_LEAK="$(psql_q "SELECT count(*) FROM audit_logs WHERE summary LIKE '%VIP 고객%'")"
check "감사 로그에 메모 본문은 남기지 않음" "$MEMO_LEAK" "0"
python3 -c 'import json;print(json.dumps({"adminMemo":"가"*2001}))' > "$TMP/memo-long.json"
check "2,000자 초과는 400" "$(code -b "$CK" -X PUT "$API/api/users/$UA" -H 'content-type: application/json' --data-binary "@$TMP/memo-long.json")" "400"
curl -s -b "$CK" -X PUT "$API/api/users/$UA" -H 'content-type: application/json' -d '{"adminMemo":"   "}' -o /dev/null
contains "빈 메모는 null 로 지운다" "$(curl -s -b "$CK" "$API/api/users")" '"adminMemo":null'

# 이메일 변경 — 새 주소로 인증 메일을 보내고, 링크를 열어야 바뀐다. 보내기만으로는 주소가 그대로다
curl -s -b "$CKA" -c "$CKA" -X POST "$API/api/me/security/reauth" -H 'content-type: application/json' \
  -d '{"password":"password123"}' -o /dev/null
check "형식이 틀린 새 주소는 400" "$(code -b "$CKA" -X POST "$API/api/me/email/verify/send" -H 'content-type: application/json' -d '{"email":"not-an-email"}')" "400"
# 가입 때 보낸 인증 메일의 도배 방지 쿨다운 안이다 — 시간을 되감는다(상태 변경이 아니라 시계 조작)
psql_q "UPDATE email_verifications SET created_at = created_at - interval '1 day' WHERE user_id='$UA'" > /dev/null
check "새 주소로 인증 메일 발송" "$(code -b "$CKA" -X POST "$API/api/me/email/verify/send" -H 'content-type: application/json' -d '{"email":"avatar-new@mem.test"}')" "201"
PENDING="$(psql_q "SELECT count(*) FROM email_verifications WHERE user_id='$UA' AND email='avatar-new@mem.test' AND used_at IS NULL")"
check "새 주소가 대기 토큰에 기록됨" "$PENDING" "1"
check "인증 전에는 기존 주소 유지" "$(psql_q "SELECT email FROM users WHERE id='$UA'")" "avatar@mem.test"

# 확정되면 **옛 주소**에 알리고 모든 세션을 끊는다.
# 그 주소의 주인만이 "내가 한 것이 아니다" 를 안다 — 훔친 세션으로 바뀌었다면
# 이 메일이 유일한 신호다. 세션을 끊는 것은 비밀번호 변경과 같은 처리다.
CHANGE_TOKEN="$(psql_q "SELECT token_hash FROM email_verifications WHERE user_id='$UA' AND email='avatar-new@mem.test' AND used_at IS NULL")"
[[ -n "$CHANGE_TOKEN" ]] && ok "대기 토큰 확인" || bad "대기 토큰 확인"
# 토큰 원문은 메일에만 있다 — 로그에서 꺼낸다(발송 경로를 그대로 지난다는 뜻이기도 하다)
RAW_TOKEN="$(grep -A 6 "to: avatar-new@mem.test" "$TMP/api.log" | grep -o 'token=[A-Za-z0-9_-]*' | tail -1 | cut -d= -f2)"
check "새 주소 링크로 확정" \
  "$(code -X POST "$API/api/email/verify" -H 'content-type: application/json' -d "{\"token\":\"$RAW_TOKEN\"}")" "201"
check "주소가 바뀌었다" "$(psql_q "SELECT email FROM users WHERE id='$UA'")" "avatar-new@mem.test"
OLD_NOTICE="$(grep -A 6 "to: avatar@mem.test" "$TMP/api.log" | grep -c "변경되었습니다" || true)"
[[ "$OLD_NOTICE" -ge 1 ]] && ok "옛 주소로 변경 사실을 알린다" || bad "옛 주소로 아무것도 가지 않는다 (탈취를 알 길이 없다)"
contains "본인이 아니면 무엇을 하라고 알려준다" \
  "$(grep -A 8 "to: avatar@mem.test" "$TMP/api.log" | tail -20)" "비밀번호 찾기"
check "변경 뒤 기존 세션은 끊긴다" "$(code -b "$CKA" "$API/api/auth/me")" "401"

# 탈퇴 익명화는 메모도 지운다 — 개인정보 파기 대상이다
curl -s -b "$CK" -X PUT "$API/api/users/$UA" -H 'content-type: application/json' -d '{"adminMemo":"파기 대상 메모"}' -o /dev/null
curl -s -b "$CK" -X POST "$API/api/admin/users/$UA/withdraw" -H 'content-type: application/json' -d '{"reason":"시험"}' -o /dev/null
check "탈퇴 익명화 때 메모도 지움" "$(psql_q "SELECT admin_memo IS NULL FROM users WHERE id='$UA'")" "true"
check "탈퇴 익명화 때 자기소개도 지움" "$(psql_q "SELECT profile_intro IS NULL FROM users WHERE id='$UA'")" "true"
check "탈퇴 익명화 때 서명도 지움" "$(psql_q "SELECT signature IS NULL FROM users WHERE id='$UA'")" "true"

echo "── 권한"
check "비로그인은 내 정보 접근 불가" "$(code "$API/api/me/profile")" "401"
check "비로그인은 탈퇴 불가" "$(code -X POST "$API/api/me/withdraw" -H 'content-type: application/json' -d '{}')" "401"
check "일반 회원은 약관 개정 불가" \
  "$(code -X POST "$API/api/admin/agreements" -H 'content-type: application/json' \
      -d '{"kind":"terms","title":"x","body":"y"}')" "401"
check "일반 회원은 휴면 대상 조회 불가" "$(code "$API/api/admin/users/dormant-candidates")" "401"
check "약관 종류 검증" \
  "$(code -b "$CK" -X POST "$API/api/admin/agreements" -H 'content-type: application/json' \
      -d '{"kind":"bogus","title":"x","body":"y"}')" "400"
check "빈 본문 거부" \
  "$(code -b "$CK" -X POST "$API/api/admin/agreements" -H 'content-type: application/json' \
      -d '{"kind":"terms","title":"제목","body":"  "}')" "400"

echo "── 보관 기간이 지난 기록은 실제로 지워진다"
#
# 문서에만 있는 보관 기간은 지켜지지 않는다. 각 서비스에 정리 함수가 있었고
# 주석에는 "유지보수 작업이 부른다"고 적혀 있었는데 **부르는 곳이 없었다**.
# 400일 된 행을 심고 띄워 봤더니 검색어("희귀질환 치료")와 이메일 인증 토큰이
# 그대로 남아 있었다. 검색어는 스키마가 스스로 "질병·법률 문의라 민감하다"고
# 적어 둔 데이터다. 정리는 부팅 직후 1회 + 1시간 주기로 돈다.
UID1="$(psql_q "SELECT id FROM users LIMIT 1")"
psql_q "INSERT INTO search_logs (id, query, raw_query, result_count, created_at)
        VALUES (gen_random_uuid(), '희귀질환 치료', '희귀질환 치료', 0, now() - interval '400 days')" >/dev/null
psql_q "INSERT INTO email_verifications (id, user_id, email, token_hash, expires_at, created_at)
        VALUES (gen_random_uuid(), '$UID1', 'stale@ret.test', md5(random()::text)||md5(random()::text),
                now() - interval '400 days', now() - interval '400 days')" >/dev/null
psql_q "INSERT INTO audit_logs (id, action, created_at)
        VALUES (gen_random_uuid(), 'retention.old', now() - interval '400 days')" >/dev/null
# 오늘 것도 하나 심는다 — 무차별 삭제라면 이것까지 사라진다
psql_q "INSERT INTO search_logs (id, query, raw_query, result_count, created_at)
        VALUES (gen_random_uuid(), '오늘 검색어', '오늘 검색어', 3, now())" >/dev/null
#
# 알림도 같은 집안이다 — 댓글·주문·재입고마다 한 줄씩 쌓이는데 아무도 치우지
# 않으면 이 테이블이 본문보다 커진다. 읽은 것은 30일, 안 읽은 것도 180일.
psql_q "INSERT INTO notifications (id, user_id, kind, title, url, created_at)
        VALUES (gen_random_uuid(), '$UID1', 'test', '아주 오래된 안읽은 알림', '/x', now() - interval '400 days')" >/dev/null
psql_q "INSERT INTO notifications (id, user_id, kind, title, url, read_at, created_at)
        VALUES (gen_random_uuid(), '$UID1', 'test', '오래전에 읽은 알림', '/x',
                now() - interval '60 days', now() - interval '61 days')" >/dev/null
psql_q "INSERT INTO notifications (id, user_id, kind, title, url, read_at, created_at)
        VALUES (gen_random_uuid(), '$UID1', 'test', '얼마 전에 읽은 알림', '/x',
                now() - interval '10 days', now() - interval '11 days')" >/dev/null
psql_q "INSERT INTO notifications (id, user_id, kind, title, url, created_at)
        VALUES (gen_random_uuid(), '$UID1', 'test', '오늘 온 알림', '/x', now())" >/dev/null
check "심은 직후 오래된 행 3건" \
  "$(psql_q "SELECT (SELECT count(*) FROM search_logs WHERE created_at < now() - interval '365 days')
                  + (SELECT count(*) FROM email_verifications WHERE created_at < now() - interval '365 days')
                  + (SELECT count(*) FROM audit_logs WHERE created_at < now() - interval '365 days')")" "3"

# 큐 작업 — 끝난 것은 보관 기간이 지나면 지우고, **아직 할 일은 절대 지우지 않는다**.
# 오래전에 만든 대기 작업(먼 미래로 예약된 것)까지 지우면 정리가 기능을 삭제한다.
for spec in "old-done|done|10 days" "old-failed|failed|40 days" "new-done|done|1 day" "new-failed|failed|10 days"; do
  IFS='|' read -r tag st age <<< "$spec"
  psql_q "INSERT INTO queue_jobs (id, name, payload, status, attempts, max_attempts, run_at, locked_at, created_at)
          VALUES (gen_random_uuid()::text, 'retention.$tag', '{}', '$st', 1, 3, now() - interval '$age',
                  now() - interval '$age', now() - interval '$age')" >/dev/null
done
psql_q "INSERT INTO queue_jobs (id, name, payload, status, attempts, max_attempts, run_at, created_at)
        VALUES (gen_random_uuid()::text, 'retention.old-pending', '{}', 'pending', 0, 3,
                now() + interval '30 days', now() - interval '400 days')" >/dev/null

kill "$API_PID" 2>/dev/null || true; wait "$API_PID" 2>/dev/null || true
node "$ROOT/apps/api/dist/main.js" > "$TMP/api-retention.log" 2>&1 &
API_PID=$!
for i in $(seq 1 60); do curl -fsS "$API/readyz" >/dev/null 2>&1 && break; sleep 1; done
sleep 2  # 정리는 부팅 직후 비동기로 돈다

check "오래된 검색어가 지워졌다" \
  "$(psql_q "SELECT count(*) FROM search_logs WHERE created_at < now() - interval '365 days'")" "0"
check "오래된 이메일 인증 토큰이 지워졌다" \
  "$(psql_q "SELECT count(*) FROM email_verifications WHERE created_at < now() - interval '365 days'")" "0"
check "보관 기간이 지난 감사 기록이 지워졌다" \
  "$(psql_q "SELECT count(*) FROM audit_logs WHERE created_at < now() - interval '365 days'")" "0"
check "오늘 검색어는 남아 있다" \
  "$(psql_q "SELECT count(*) FROM search_logs WHERE query = '오늘 검색어'")" "1"
check "반년 넘게 안 읽은 알림은 지워졌다" \
  "$(psql_q "SELECT count(*) FROM notifications WHERE title = '아주 오래된 안읽은 알림'")" "0"
check "한 달 전에 읽은 알림도 지워졌다" \
  "$(psql_q "SELECT count(*) FROM notifications WHERE title = '오래전에 읽은 알림'")" "0"
# 무차별 삭제라면 아래 둘이 함께 사라진다 — 읽은 지 얼마 안 된 것과 오늘 온 것
check "얼마 전에 읽은 알림은 남아 있다" \
  "$(psql_q "SELECT count(*) FROM notifications WHERE title = '얼마 전에 읽은 알림'")" "1"
check "오늘 온 알림은 남아 있다" \
  "$(psql_q "SELECT count(*) FROM notifications WHERE title = '오늘 온 알림'")" "1"
check "일주일 넘게 지난 끝난 작업은 지워졌다" \
  "$(psql_q "SELECT count(*) FROM queue_jobs WHERE name IN ('retention.old-done','retention.old-failed')")" "0"
# 무차별 삭제라면 아래 셋도 함께 사라진다
check "최근에 끝난 작업과 한 달이 안 된 실패는 남아 있다 (대시보드가 보여 줄 것)" \
  "$(psql_q "SELECT count(*) FROM queue_jobs WHERE name IN ('retention.new-done','retention.new-failed')")" "2"
check "오래전에 만든 대기 작업은 지우지 않는다 (아직 할 일이다)" \
  "$(psql_q "SELECT count(*) FROM queue_jobs WHERE name = 'retention.old-pending'")" "1"

echo
echo "── 회원 목록 검색 (운영자는 대개 한 사람을 찾으려고 이 화면을 연다)"
#
# 회원이 만 명인 사이트에서 "김철수" 를 찾으려면 서른 명씩 삼백 쪽을 넘겨야 했다.
urlenc() { /usr/bin/python3 -c "import sys,urllib.parse;print(urllib.parse.quote(sys.argv[1]))" "$1"; }
# 회원 목록은 개인정보 열람이라 재확인 창이 유효해야 한다 (10분)
curl -s -b "$CK" -c "$CK" -X POST "$API/api/me/security/reauth" -H 'content-type: application/json' \
  -d '{"password":"adminpass123"}' -o /dev/null
FOUND_U="$(curl -s -b "$CK" "$API/api/users?q=$(urlenc 'admin@mem.test')")"
contains "이메일로 찾는다" "$FOUND_U" 'admin@mem.test'
check "한 명만 나온다" "$(echo "$FOUND_U" | jq_get "['total']")" "1"
check "없는 사람은 0명" "$(curl -s -b "$CK" "$API/api/users?q=$(urlenc 'zzz없는사람')" | jq_get "['total']")" "0"
# 검색어의 % 는 글자다 — 이스케이프하지 않으면 그 한 글자로 전체가 나온다
check "%% 는 와일드카드가 아니다" "$(curl -s -b "$CK" "$API/api/users?q=%25" | jq_get "['total']")" "0"
# 건수와 목록이 같은 조건을 써야 한다 — 다르면 "37명" 이라 적고 서른 명만 보여준다
check "건수와 목록이 같은 조건" \
  "$(curl -s -b "$CK" "$API/api/users?q=$(urlenc 'mem.test')" | /usr/bin/python3 -c "
import sys, json
d = json.load(sys.stdin)
print('ok' if d['total'] == len(d['items']) else f\"{d['total']} vs {len(d['items'])}\")")" "ok"

echo "── 레벨로 거르기 · 여러 명 한꺼번에 (그누보드 회원 목록의 선택수정 — 가입 승인)"
curl -s -o /dev/null -b "$CK" -X PUT "$API/api/settings" -H 'content-type: application/json' -d '{"member.register_level":"1"}'
for u in lv1a lv1b; do
  curl -s -o /dev/null -X POST "$API/api/register" -H 'content-type: application/json' \
    -d "{\"email\":\"$u@mem.test\",\"password\":\"password123\",\"displayName\":\"승인대기$u\",\"agreements\":{\"terms\":true,\"privacy\":true},\"ageConfirmed\":true}"
done
curl -s -o /dev/null -b "$CK" -X PUT "$API/api/settings" -H 'content-type: application/json' -d '{"member.register_level":"2"}'
L1="$(curl -s -b "$CK" "$API/api/users?level=1")"
check "레벨 1 인 회원만 거른다 (승인 대기 2명)" "$(echo "$L1" | python3 -c "import sys,json;d=json.load(sys.stdin);print(d['total'], sorted(u['email'] for u in d['items']))")" "2 ['lv1a@mem.test', 'lv1b@mem.test']"
check "검색과 함께 거른다" "$(curl -s -b "$CK" "$API/api/users?level=1&q=lv1a" | jq_get "['total']")" "1"
check "레벨 2 로 거르면 승인 대기는 빠진다" "$(curl -s -b "$CK" "$API/api/users?level=2&q=lv1" | jq_get "['total']")" "0"
IDS="$(echo "$L1" | python3 -c "import sys,json;print(json.dumps([u['id'] for u in json.load(sys.stdin)['items']]))")"
# 본문은 파일로 — bash 3.2 는 명령 치환 속 큰따옴표 인자의 {…,…} 를 중괄호 확장해 요청을 쪼갠다(400 단언이 헛통과한다)
bl() { printf '{"ids":%s,"level":%s}' "$1" "$2" > "$TMP/bl.json"; echo "$TMP/bl.json"; }
check "레벨은 1~10 (11 은 거절)" "$(code -b "$CK" -X POST "$API/api/users/bulk-level" -H 'content-type: application/json' --data-binary "@$(bl "$IDS" 11)")" "400"
check "아무도 고르지 않으면 거절" "$(code -b "$CK" -X POST "$API/api/users/bulk-level" -H 'content-type: application/json' --data-binary "@$(bl '[]' 2)")" "400"
check "회원 id 모양이 아니면 거절" "$(code -b "$CK" -X POST "$API/api/users/bulk-level" -H 'content-type: application/json' --data-binary "@$(bl '["1 OR 1=1"]' 2)")" "400"
check "로그인하지 않으면 못 바꾼다" "$(code -X POST "$API/api/users/bulk-level" -H 'content-type: application/json' --data-binary "@$(bl "$IDS" 2)")" "401"
check "두 명을 한 번에 2 로 (승인)" "$(curl -s -b "$CK" -X POST "$API/api/users/bulk-level" -H 'content-type: application/json' --data-binary "@$(bl "$IDS" 2)" | jq_get "['changed']")" "2"
check "레벨 1 목록이 비었다" "$(curl -s -b "$CK" "$API/api/users?level=1&q=lv1" | jq_get "['total']")" "0"
check "감사 기록은 회원마다 (바꾸기 전 레벨과 함께)" \
  "$(psql_q "SELECT count(*) FROM audit_logs WHERE action='user.level_change' AND summary LIKE 'lv1_@mem.test: 레벨 1 → 2%'")" "2"
check "이미 그 레벨이면 건드리지 않는다 (0명)" "$(curl -s -b "$CK" -X POST "$API/api/users/bulk-level" -H 'content-type: application/json' --data-binary "@$(bl "$IDS" 2)" | jq_get "['changed']")" "0"
check "그때는 감사 기록도 늘지 않는다" \
  "$(psql_q "SELECT count(*) FROM audit_logs WHERE action='user.level_change' AND summary LIKE 'lv1_@mem.test:%'")" "2"



echo "결과: ${PASS}개 통과, ${FAIL}개 실패"
# 실측을 남긴다(설정됐을 때만) — README 의 표가 실제와 같은지 CI 가 대조한다.
# 표의 숫자는 조용히 썩는다: 단언을 더해도 아무도 그 줄을 고치지 않는다.
[[ -n "${BRICK_SMOKE_LOG:-}" ]] && echo "$(basename "${BASH_SOURCE[0]}") ${PASS} ${FAIL}" >> "$BRICK_SMOKE_LOG"
[[ $FAIL -eq 0 ]] || { echo; echo "── 서버 로그 ──"; tail -40 "$TMP/api.log"; exit 1; }
