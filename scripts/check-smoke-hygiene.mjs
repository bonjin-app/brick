#!/usr/bin/env node
/*
 * 스모크 자체의 함정 — **단언은 전부 통과인데 CI 만 빨개지는** 것들.
 *
 * ── 1. 미래 날짜를 못박아 두지 않았는가
 *
 * 왜 필요했나: 판매 리포트 수트가 주문의 결제 시각을 `2026-09-15` 로 적어 두고
 * 그 하루만 조회해 금액을 단언하고 있었다. 적을 때는 먼 미래라 안전했다.
 * **그날이 오자** 수트가 그날 만든 다른 주문들과 같은 버킷에 섞여 순매출이
 * 어긋났다(기대 20000, 실제 56000). 내가 건드리지 않은 수트가 CI 에서 갑자기
 * 빨개진 이유가 그것이었다 — 코드가 바뀐 것이 아니라 날짜가 도착한 것이다.
 *
 * 검사하는 것은 **하루짜리 창**뿐이다:
 *   - `paid_at='YYYY-MM-DD …'` 처럼 시각을 심는 리터럴
 *   - `from=X&to=X` 처럼 같은 날 하루만 조회하는 창
 *
 * 범위의 끝(`to=2026-12-31`)은 보지 않는다 — 미래여도 해롭지 않고, 오히려
 * "지금까지 전부"를 뜻하는 흔한 표현이다.
 *
 * ── 2. 정리(cleanup)에서 kill 을 맨손으로 부르지 않았는가
 *
 * ── 3. 자기가 띄운 서버와 이야기하는지 확인하는가
 *
 * 수트는 자기 API 를 :3001 에 띄운다. 그 포트를 다른 프로세스가 쥐고 있으면
 * 우리 서버는 EADDRINUSE 로 죽는데 `curl /readyz` 는 **그 남의 서버**에 붙어
 * 성공한다 — 수트는 남의 서버를 검사하며 뜻 모를 실패를 쏟는다(개발용으로 띄워
 * 둔 API 때문에 실제로 그랬고, DB 까지 초기화됐다). 대기 루프의 `kill -0` 로는
 * 못 잡는다: curl 이 먼저 성공해 break 하기 때문이다. 그래서 포트의 주인이
 * 우리인지 따로 확인해야 한다(`assert_own_api`, scripts/lib-smoke.sh).
 *
 * ── 5. 인자로 넘기는 "$(…)" 안에 쉼표 JSON 을 쓰지 않았는가 (bash 3.2 중괄호 확장 — 아래)
 *
 * ── 6. pipefail 아래에서 `| head` 로 파이프를 먼저 닫지 않았는가 (아래)
 *
 * ── 7. 인자 없는 `wait` 를 쓰지 않았는가 (아래)
 */
import { readFileSync, readdirSync } from "node:fs";
import { join } from "node:path";

const ROOT = new URL("..", import.meta.url).pathname;
const today = new Date();
today.setHours(0, 0, 0, 0);

const parse = (y, m, d) => {
  const dt = new Date(Number(y), Number(m) - 1, Number(d));
  return dt.getFullYear() === Number(y) && dt.getMonth() === Number(m) - 1 && dt.getDate() === Number(d) ? dt : null;
};

let checked = 0;
const bad = [];
for (const name of readdirSync(join(ROOT, "scripts"))) {
  if (!name.endsWith(".sh")) continue;
  const rel = `scripts/${name}`;
  const lines = readFileSync(join(ROOT, rel), "utf8").split("\n");
  lines.forEach((line, i) => {
    // 시각을 심는 리터럴
    for (const m of line.matchAll(/_at\s*=\s*'(\d{4})-(\d{2})-(\d{2})/g)) {
      checked++;
      const d = parse(m[1], m[2], m[3]);
      if (d && d >= today) bad.push([`${rel}:${i + 1}`, `${m[1]}-${m[2]}-${m[3]}`, "심는 시각이 오늘이거나 미래입니다"]);
    }
    // 하루짜리 조회 창
    for (const m of line.matchAll(/from=(\d{4})-(\d{2})-(\d{2})&to=(\d{4})-(\d{2})-(\d{2})/g)) {
      if (`${m[1]}${m[2]}${m[3]}` !== `${m[4]}${m[5]}${m[6]}`) continue;
      checked++;
      const d = parse(m[1], m[2], m[3]);
      if (d && d >= today) bad.push([`${rel}:${i + 1}`, `${m[1]}-${m[2]}-${m[3]}`, "하루짜리 조회 창이 오늘이거나 미래입니다"]);
    }
  });
}

/*
 * ── 2. 정리(trap)에서 맨손으로 kill 하지 않았는가
 *
 * 이미 죽은 프로세스를 `kill` 하면 실패한다. 트랩 본문도 `set -e` 아래에서
 * 돌기 때문에, 그 실패가 그대로 스크립트를 1 로 끝낸다 — 단언이 전부
 * 통과했는데 CI 만 빨개진다. 실제로 그렇게 한 번 속았다(85개 통과 0개 실패,
 * 종료코드 1). 원인을 찾는 데 드는 시간이 고치는 데 드는 시간의 몇 배다.
 */
for (const name of readdirSync(join(ROOT, "scripts"))) {
  if (!name.endsWith(".sh")) continue;
  const rel = `scripts/${name}`;
  const src = readFileSync(join(ROOT, rel), "utf8");
  const m = /cleanup\(\)\s*\{/.exec(src);
  if (!m) continue;
  let depth = 1, j = m.index + m[0].length;
  while (j < src.length && depth) {
    if (src[j] === "{") depth++;
    else if (src[j] === "}") depth--;
    j++;
  }
  const body = src.slice(m.index + m[0].length, j);
  const startLine = src.slice(0, m.index).split("\n").length;
  body.split("\n").forEach((line, k) => {
    for (const cmd of ["kill", "wait", "pkill"]) {
      const re = new RegExp(`\\b${cmd}\\b[^;&|\n]*`, "g");
      for (const hit of line.matchAll(re)) {
        const rest = line.slice(hit.index + hit[0].length);
        if (/^\s*(\|\||\)|$)/.test(rest)) continue;
        checked++;
        bad.push([`${rel}:${startLine + k}`, cmd, "정리에서 맨손으로 부릅니다 — 실패하면 트랩이 스크립트를 1 로 끝냅니다 (|| true 를 붙이세요)"]);
      }
    }
  });
}

/*
 * 3. API 를 띄우는 수트는 **그 서버가 우리 것인지** 확인해야 한다.
 *
 * 예외: smoke-starter 는 자기만의 재시작 흐름 때문에 같은 확인을 직접 들고 있고,
 * smoke-release 는 런처가 자식으로 서버를 띄워 포트 주인이 런처 PID 와 다르다.
 */
const OWN_API_EXEMPT = new Set(["smoke-starter.sh", "smoke-release.sh"]);
for (const name of readdirSync(join(ROOT, "scripts"))) {
  if (!name.startsWith("smoke-") || !name.endsWith(".sh")) continue;
  if (OWN_API_EXEMPT.has(name)) continue;
  /*
   * 주석은 지우고 본다 — 주석에 적힌 이름 때문에 **부르지 않아도 통과**하면
   * 검사가 거짓말을 한다(이 저장소에서 이미 두 번 당한 함정이다).
   */
  const src = readFileSync(join(ROOT, "scripts", name), "utf8")
    .split("\n").map((l) => l.replace(/^\s*#.*$/, "")).join("\n");
  if (!/apps\/api\/dist\/main\.js/.test(src)) continue;
  checked++;
  if (!/assert_own_api\s/.test(src)) {
    bad.push([`scripts/${name}`, "assert_own_api", "자기가 띄운 서버인지 확인하지 않습니다 — 포트를 남이 쥐고 있으면 남의 서버를 검사합니다"]);
  }
}

/*
 * 4. 스텁(PG·SMTP·OIDC)을 **맨손으로 띄우지 않았는가**.
 *
 * 고정 포트 하나에 직접 `node scripts/pg-stub.mjs --port …` 하던 시절, 그 포트가
 * 막힌 날 스텁은 뜨지 못했는데 수트는 계속 달려 **59개가 무의미하게 실패**했다.
 * 진짜 원인 한 줄은 그 목록 맨 위에 묻혔다. `start_stub`(scripts/lib-smoke.sh)은
 * 옆 포트로 비키고, 우리 프로세스가 그 포트를 잡았는지 확인하고, 못 잡으면
 * 부르는 쪽이 멈출 수 있게 0 이 아닌 값을 준다.
 *
 * 수트 중간에 **같은 포트로** 되살릴 때는 `restart_stub` 을 쓴다 — API 는 스텁
 * 주소를 시작할 때 고정하므로 그 자리에서는 비킬 수 없다.
 */
for (const name of readdirSync(join(ROOT, "scripts"))) {
  if (!name.startsWith("smoke-") || !name.endsWith(".sh")) continue;
  // 주석은 지우고 본다 (위 3번과 같은 이유 — 주석의 이름으로 통과하면 검사가 거짓말이다)
  const src = readFileSync(join(ROOT, "scripts", name), "utf8")
    .split("\n").map((l) => l.replace(/^\s*#.*$/, "")).join("\n");
  src.split("\n").forEach((line, i) => {
    const m = /node\s+"?\$\{?ROOT\}?\/?"?\/?scripts\/([\w-]+(?:stub|sink)\.mjs)/.exec(line);
    if (!m) return;
    checked++;
    bad.push([`scripts/${name}:${i + 1}`, m[1],
      "스텁을 맨손으로 띄웁니다 — start_stub/restart_stub 을 쓰세요 (포트가 막히면 수트 전체가 헛돕니다)"]);
  });
}

/*
 * 5. 함수 인자로 넘기는 "$(…)" 안에 **쉼표가 든 \"…\" JSON** 을 쓰지 않았는가.
 *
 * macOS 기본 bash(3.2)는 `check "이름" "$(curl … -d "{\"a\":1,\"b\":2}")"` 에서 안쪽 따옴표를
 * 따옴표로 보지 않아 **중괄호를 확장한다** — curl 이 두 번 돌고, check 는 빈 값 두 개를 받아
 * `'' == ''` 로 **무조건 통과**한다. 가상계좌 웹훅의 "다른 상점의 통지는 무시" 가 그렇게 헛돌고
 * 있었다(되돌려 봐도 통과해서 set -x 로 찾았다). 변수에 받는 것(`R="$(…)"`)은 멀쩡하다.
 * JSON 은 printf 로 변수에 만들어 `-d "$BODY"` 로 넘긴다.
 */
for (const name of readdirSync(join(ROOT, "scripts"))) {
  if (!name.endsWith(".sh")) continue;
  const lines = readFileSync(join(ROOT, "scripts", name), "utf8").split("\n");
  lines.forEach((line, i) => {
    if (/^\s*#/.test(line)) return;
    // 변수 대입 한 줄(`X="$(…)"`)은 안전하다 — 함수·명령의 인자로 넘길 때만 확장된다
    if (/^\s*(local\s+)?[A-Za-z_][A-Za-z0-9_]*="\$\(/.test(line)) return;
    if (!/"\$\(/.test(line)) return;
    // 큰따옴표 문자열 `-d "{\"…"` 안 어디든 쉼표가 있으면 — 값 뒤(`\"a\":1,`)·변수 뒤(`$IDS,`)의 쉼표도 확장된다.
    // 전에는 `\",` 꼴만 봐서 이 주석의 예(`{\"a\":1,\"b\":2}`)도, 회원 레벨 한꺼번에 바꾸기의 `{\"ids\":$IDS,…}` 도 놓쳤다
    if (!/-d "\{\\"(?:[^"\\]|\\.)*,/.test(line)) return;
    checked++;
    bad.push([`scripts/${name}:${i + 1}`, "-d \"{\\\"…\\\",…}\"",
      "인자로 넘기는 \"$(…)\" 안의 쉼표 JSON — bash 3.2 가 중괄호를 확장해 단언이 무조건 통과합니다 (printf 로 변수에 만드세요)"]);
  });
}

/*
 * 6. `set -o pipefail` 아래에서 **`| head`** 가 대입이나 단독 명령의 파이프라인에 있지 않은가.
 *
 * head 는 필요한 줄만 읽고 파이프를 닫는다. 앞의 명령이 아직 쓰는 중이면 SIGPIPE 로 죽고(141),
 * pipefail 은 그것을 파이프라인의 실패로 올리며, `set -e` 는 **아무 말 없이 수트를 끝낸다** — 로그에는
 * `echo: write error: Broken pipe` 한 줄뿐이고 결과 줄도 없다. 앞의 명령이 언제 쓰기를 마치느냐에 달려
 * **가끔만** 난다: 업그레이드 수트가 부하가 걸린 날 그렇게 멈췄다(다시 돌리면 통과). 입력을 끝까지 읽는
 * `sed -n 1p` / `sed -n "1,${N}p"` 로 쓴다. 인자·조건 안의 "$(…)" 는 상태가 버려지므로 안전하다.
 */
for (const name of readdirSync(join(ROOT, "scripts"))) {
  if (!name.endsWith(".sh")) continue;
  const text = readFileSync(join(ROOT, "scripts", name), "utf8");
  if (!/^\s*set\s+-[a-z]*o\s+pipefail|^\s*set\s+-o\s+pipefail/m.test(text)) continue;
  text.split("\n").forEach((line, i) => {
    if (/^\s*#/.test(line) || !/\|\s*head\b/.test(line)) return;
    const assign = /^\s*[A-Za-z_][A-Za-z0-9_]*="\$\(/.test(line);
    const bare = !line.includes("$(") && !/^\s*(if|while|until|\[\[)\b/.test(line) && !/\|\|/.test(line);
    if (!assign && !bare) return;
    checked++;
    bad.push([`scripts/${name}:${i + 1}`, "| head",
      "pipefail 아래에서 head 가 파이프를 먼저 닫으면 앞 명령이 SIGPIPE 로 죽고 set -e 가 수트를 조용히 끝냅니다 (sed -n 1p 를 쓰세요)"]);
  });
}

/*
 * 7. 인자 없는 **`wait`** — 수트는 자기 API 서버를 `&` 로 띄워 둔다. 동시 요청 몇 개를 띄우고 `wait` 하면
 * 그 서버가 끝나기를 **영원히** 기다린다(쿠폰 동시 주문 검사가 그렇게 10분을 넘겨 멈췄다 — 요청은 모두 끝났는데
 * 결과 줄이 나오지 않는다). 띄운 것의 pid 를 모아 `wait "$pid"` 로 기다린다.
 */
for (const name of readdirSync(join(ROOT, "scripts"))) {
  if (!name.startsWith("smoke-") || !name.endsWith(".sh")) continue;
  readFileSync(join(ROOT, "scripts", name), "utf8").split("\n").forEach((line, i) => {
    if (/^\s*#/.test(line)) return;
    // `$(… & … & wait)` 처럼 명령 치환을 닫는 괄호 앞의 wait 도 같다 — 처음 정규식이 `)` 를 빠뜨려 그 줄을 놓쳤고,
    // 러너의 bash 가 바뀌자(ubuntu-26.04) 그 줄이 "not a child of this shell" 을 끝없이 찍어 로그가 수백 MB 로 불어나 러너가 끊겼다
    if (!/(^|[;&|(]\s*|\s)wait\s*($|;|\)|&&|\|\|)/.test(line)) return;
    checked++;
    bad.push([`scripts/${name}:${i + 1}`, "wait",
      "인자 없는 wait 는 수트가 띄운 API 서버까지 기다려 끝나지 않습니다 (띄운 것의 pid 를 wait 하세요)"]);
  });
}

console.log("▶ 스모크가 스스로 함정을 만들지 않았다");
if (!checked) { console.log("  ❌ 날짜 리터럴을 하나도 찾지 못했습니다 (검사가 고장났을 수 있습니다)"); process.exit(1); }
const todayLabel = `${today.getFullYear()}-${String(today.getMonth() + 1).padStart(2, "0")}-${String(today.getDate()).padStart(2, "0")}`;
console.log(`  ✅ 검사한 날짜: ${checked}건 (오늘 ${todayLabel} 기준)`);
for (const [where, what, why] of bad) console.log(`  ❌ ${where}  ${what} — ${why}`);
console.log(bad.length
  ? "\n코드가 바뀌지 않았는데 CI 가 빨개지는 길입니다 — 원인을 찾는 데 드는 시간이 고치는 시간의 몇 배입니다."
  : "\n함정 없음.");
process.exit(bad.length ? 1 : 0);
