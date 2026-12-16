/**
 * 그누보드 옛 주소 → 대응표(`legacy_urls`) 키.
 *
 * 그누보드에서 옮긴 사이트는 검색엔진 색인 · 블로그 · 카페에 걸린 링크가 모두 옛 주소다
 * (`/bbs/board.php?bo_table=free&wr_id=12`). 옮긴 날부터 그 손님이 전부 404 를 보면 검색 유입이
 * 끊기고, 색인은 몇 주에 걸쳐 빠진다. 이전 도구가 옛 주소마다 새 주소를 적어 두고, 손님 화면은
 * 페이지를 못 찾았을 때만 이 표를 본다 — 운영자가 만든 페이지가 언제나 먼저다.
 *
 * 키를 만드는 규칙은 **여기 한 곳**에 둔다. 채우는 쪽(이전)과 찾는 쪽(렌더)이 따로 적으면
 * 언젠가 어긋나고, 어긋난 순간 모든 옛 주소가 소리 없이 404 가 된다.
 *
 * 그누보드는 MySQL 의 대소문자를 가리지 않는 비교로 `bo_table=Free` 도 열었으므로 키는 소문자로 맞춘다.
 */

/** 키는 대응표의 칸(varchar 300)에 맞춘다 — 넣을 때와 찾을 때 같은 길이로 잘라야 긴 제목 주소도 맞는다 */
const clip = (key: string) => key.slice(0, 300);
/** 글 제목 주소 — 대소문자 · 유니코드 정규형(macOS 의 자모 분리)을 맞춘다 */
const seo = (title: string) => title.trim().normalize("NFC").toLowerCase();

export const legacyKey = {
  board: (boTable: string) => `board:${boTable.trim().toLowerCase()}`,
  post: (boTable: string, wrId: string | number) => `board:${boTable.trim().toLowerCase()}:${String(wrId).trim()}`,
  /** 그누보드 5.4 의 "글 제목 주소"(`cf_bbs_rewrite` 2) — `/free/글-제목` 에는 글 번호가 없다 (`wr_seo_title`) */
  postSeo: (boTable: string, title: string) => clip(`boardseo:${boTable.trim().toLowerCase()}:${seo(title)}`),
  content: (coId: string) => `content:${coId.trim().toLowerCase()}`,
  /** 내용관리의 제목 주소 — `/content/회사-소개` (`co_seo_title`) */
  contentSeo: (title: string) => clip(`contentseo:${seo(title)}`),
  item: (itId: string) => `item:${itId.trim().toLowerCase()}`,
  shopCategory: (caId: string) => `shopcat:${caId.trim().toLowerCase()}`,
  /** 영카트 기획전 `shop/event.php?ev_id=3` */
  shopEvent: (evId: string | number) => `shopevent:${String(evId).trim()}`,
  /** 영카트 유형별 진열 `shop/listtype.php?type=1` (히트 · 추천 · 최신 · 인기 · 할인) */
  shopType: (type: string | number) => `shoptype:${String(type).trim()}`,
  /** 고정 화면 — `index.php` · `bbs/login.php` 처럼 인자가 없는 주소 */
  path: (path: string) => `path:${path.replace(/^\/+|\/+$/g, "").toLowerCase()}`,
};

/** 게시판 이름(bo_table) 모양 — 짧은 주소(`/free/12`)를 알아볼 때만 쓴다 */
const BO_TABLE = /^[a-z0-9_]{1,20}$/i;
const DIGITS = /^\d{1,10}$/;

/** 주소의 한 마디를 푼다 — 프록시에 따라 퍼센트 인코딩된 채(`%EA%B8%80`)로 올 수도, 풀린 채로 올 수도 있다 */
const decode = (part: string): string => {
  try {
    return decodeURIComponent(part);
  } catch {
    return part;
  }
};

/**
 * 요청 경로와 쿼리로 대응표 키 후보를 만든다 (앞의 것이 먼저). 그누보드 주소 모양이 아니면 빈 배열.
 *
 * - `bbs/board.php?bo_table=free&wr_id=12` → 글, `wr_id` 가 없으면 게시판 (page · sca 같은 인자는 버린다)
 * - `bbs/content.php?co_id=about` → 내용관리 페이지
 * - `shop/item.php?it_id=…` · `shop/list.php?ca_id=…` → 영카트 상품 · 분류
 * - 짧은 주소(그누보드 5.4 의 `cf_bbs_rewrite`): `/free` · `/free/12` · `/free/12/글제목`, 제목 주소 `/free/글-제목`,
 *   `/content/about` 또는 `/content/회사-소개`(내용 id 인지 제목 주소인지 모양으로는 모른다 — 둘 다 본다)
 * - 그 밖의 `.php` 는 고정 화면 키(`path:…`) — 대응표에 있을 때만 이어진다
 */
export function legacyUrlKeys(path: string, query: Record<string, unknown>): string[] {
  const raw = String(path ?? "").replace(/^\/+|\/+$/g, "");
  const p = raw.toLowerCase();
  const q = (name: string): string => {
    const v = query?.[name];
    // 대소문자는 legacyKey 가 맞춘다 — 한 곳에서만 (두 곳에 두면 한쪽이 빠져도 아무 검사도 모른다)
    return String(Array.isArray(v) ? v[0] ?? "" : v ?? "").trim();
  };
  if (!p) return [];

  if (p === "bbs/board.php") {
    const bo = q("bo_table");
    if (!BO_TABLE.test(bo)) return [];
    const wr = q("wr_id");
    return [DIGITS.test(wr) ? legacyKey.post(bo, wr) : legacyKey.board(bo)];
  }
  if (p === "bbs/content.php") return q("co_id") ? [legacyKey.content(q("co_id"))] : [];
  if (p === "shop/item.php") return q("it_id") ? [legacyKey.item(q("it_id"))] : [];
  if (p === "shop/list.php") return q("ca_id") ? [legacyKey.shopCategory(q("ca_id"))] : [];
  // 번호가 없거나 이상하면 고정 화면 키로 — 기획전 목록(`shop/event.php`)으로 이어진다
  if (p === "shop/event.php" && DIGITS.test(q("ev_id"))) return [legacyKey.shopEvent(q("ev_id"))];
  if (p === "shop/listtype.php") return /^[1-5]$/.test(q("type")) ? [legacyKey.shopType(q("type"))] : [];
  if (p.endsWith(".php")) return [legacyKey.path(p)];

  const seg = raw.split("/").map(decode);
  if (seg[0].toLowerCase() === "content" && seg.length === 2 && seg[1]) {
    return [legacyKey.content(seg[1]), legacyKey.contentSeo(seg[1])];
  }
  if (BO_TABLE.test(seg[0])) {
    if (seg.length === 1) return [legacyKey.board(seg[0])];
    if (seg.length <= 3 && DIGITS.test(seg[1])) return [legacyKey.post(seg[0], seg[1])];
    if (seg.length === 2 && seg[1].trim()) return [legacyKey.postSeo(seg[0], seg[1])];
  }
  return [];
}

/**
 * 이 사이트 안의 경로만 보낸다. 대응표는 이전 도구만 채우지만, DB 를 손으로 고친 값이
 * `//evil.example` 이면 그대로 열린 리다이렉트가 된다 — 보내기 직전에 한 번 더 본다.
 */
export function isSafeLegacyTarget(target: string): boolean {
  return /^\/(?![/\\])/.test(target) && !/[\r\n\\]/.test(target);
}
