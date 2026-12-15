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

export const legacyKey = {
  board: (boTable: string) => `board:${boTable.trim().toLowerCase()}`,
  post: (boTable: string, wrId: string | number) => `board:${boTable.trim().toLowerCase()}:${String(wrId).trim()}`,
  content: (coId: string) => `content:${coId.trim().toLowerCase()}`,
  item: (itId: string) => `item:${itId.trim().toLowerCase()}`,
  shopCategory: (caId: string) => `shopcat:${caId.trim().toLowerCase()}`,
  /** 고정 화면 — `index.php` · `bbs/login.php` 처럼 인자가 없는 주소 */
  path: (path: string) => `path:${path.replace(/^\/+|\/+$/g, "").toLowerCase()}`,
};

/** 게시판 이름(bo_table) 모양 — 짧은 주소(`/free/12`)를 알아볼 때만 쓴다 */
const BO_TABLE = /^[a-z0-9_]{1,20}$/i;
const DIGITS = /^\d{1,10}$/;

/**
 * 요청 경로와 쿼리로 대응표 키를 만든다. 그누보드 주소 모양이 아니면 null.
 *
 * - `bbs/board.php?bo_table=free&wr_id=12` → 글, `wr_id` 가 없으면 게시판 (page · sca 같은 인자는 버린다)
 * - `bbs/content.php?co_id=about` → 내용관리 페이지
 * - `shop/item.php?it_id=…` · `shop/list.php?ca_id=…` → 영카트 상품 · 분류
 * - 짧은 주소(그누보드 5.4 의 `cf_bbs_rewrite`): `/free` · `/free/12` · `/free/12/글제목` · `/content/about`
 * - 그 밖의 `.php` 는 고정 화면 키(`path:…`) — 대응표에 있을 때만 이어진다
 */
export function legacyUrlKey(path: string, query: Record<string, unknown>): string | null {
  const p = String(path ?? "").replace(/^\/+|\/+$/g, "").toLowerCase();
  const q = (name: string): string => {
    const v = query?.[name];
    // 대소문자는 legacyKey 가 맞춘다 — 한 곳에서만 (두 곳에 두면 한쪽이 빠져도 아무 검사도 모른다)
    return String(Array.isArray(v) ? v[0] ?? "" : v ?? "").trim();
  };
  if (!p) return null;

  if (p === "bbs/board.php") {
    const bo = q("bo_table");
    if (!BO_TABLE.test(bo)) return null;
    const wr = q("wr_id");
    return DIGITS.test(wr) ? legacyKey.post(bo, wr) : legacyKey.board(bo);
  }
  if (p === "bbs/content.php") return q("co_id") ? legacyKey.content(q("co_id")) : null;
  if (p === "shop/item.php") return q("it_id") ? legacyKey.item(q("it_id")) : null;
  if (p === "shop/list.php") return q("ca_id") ? legacyKey.shopCategory(q("ca_id")) : null;
  if (p.endsWith(".php")) return legacyKey.path(p);

  const seg = p.split("/");
  if (seg[0] === "content" && seg.length === 2 && seg[1]) return legacyKey.content(seg[1]);
  if (BO_TABLE.test(seg[0])) {
    if (seg.length === 1) return legacyKey.board(seg[0]);
    if (seg.length <= 3 && DIGITS.test(seg[1])) return legacyKey.post(seg[0], seg[1]);
  }
  return null;
}

/**
 * 이 사이트 안의 경로만 보낸다. 대응표는 이전 도구만 채우지만, DB 를 손으로 고친 값이
 * `//evil.example` 이면 그대로 열린 리다이렉트가 된다 — 보내기 직전에 한 번 더 본다.
 */
export function isSafeLegacyTarget(target: string): boolean {
  return /^\/(?![/\\])/.test(target) && !/[\r\n\\]/.test(target);
}
