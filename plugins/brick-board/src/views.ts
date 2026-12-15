import { sql } from "drizzle-orm";
import { captchaFieldHtml, type BlockRenderContext } from "@brick/plugin-sdk";
import {
  actLevel, asListStyle, boardAllows, escapeHtml, extraFieldsOf, EXTRA_VALUE_MAX, fullDate, hasRole, humanSize,
  shortDate, type BoardRow, type Db, type SessionUser,
} from "./types.js";

/** 글의 여분 필드 값 (jsonb 가 무엇이든 안전하게) */
function extraOf(post: Record<string, unknown>): Record<string, unknown> {
  const raw = post.extra;
  return raw && typeof raw === "object" && !Array.isArray(raw) ? (raw as Record<string, unknown>) : {};
}
import { t, localeTag } from "./i18n.js";
import { hasPass, passCost, type PointsPort } from "./point-pass.js";
import {
  authorCanChange, canModifyPost, canReadSecretAsMember, commentAuthorLookup, commentState, secretPostRef,
} from "./access.js";

/**
 * 게시판 화면 렌더 — 목록 / 상세 / 글쓰기.
 *
 * 하나의 페이지(slug "board/free")가 세 화면을 모두 처리한다.
 * 구분은 ctx.pathTail 로 한다:
 *   ""        → 목록
 *   "write"   → 글쓰기
 *   "<uuid>"  → 상세
 *
 * 모든 화면이 서버 렌더다 — 검색엔진이 글을 그대로 읽는다.
 */

const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

/**
 * 비회원용 자동입력 방지 필드 — 공용 위젯(문구만 게시판 것으로).
 * 문의·재입고 알림도 같은 것을 쓴다. 베껴 두면 한 곳만 고쳐진다.
 */
const captchaField = () => captchaFieldHtml({
  label: t("captcha.label"),
  reload: t("captcha.reload"),
  placeholder: t("captcha.placeholder"),
});

/**
 * 작성자 표시 — 아바타 + 이름.
 * 이미지가 없으면 이름 첫 글자로 원을 그린다(색은 이름 해시). 회원이면 이름이
 * 프로필 카드 버튼이 된다(가입일·글·댓글 수). 비회원은 이름만.
 */
export function authorChip(
  name: unknown,
  authorId: unknown,
  avatar: unknown,
  size: "sm" | "md" = "sm",
): string {
  const n = String(name ?? "-");
  const initial = [...n.trim()][0] ?? "?";
  let hash = 0;
  for (const ch of n) hash = (hash * 31 + ch.charCodeAt(0)) >>> 0;
  const hue = hash % 360;
  const pic = avatar
    ? `<img class="brick-avatar brick-avatar-${size}" src="${escapeHtml(String(avatar))}" alt="" loading="lazy" />`
    : `<span class="brick-avatar brick-avatar-${size}" style="--h:${hue}" aria-hidden="true">${escapeHtml(initial)}</span>`;
  const label = authorId
    ? `<button type="button" class="brick-author-name" data-author="${escapeHtml(String(authorId))}" data-author-name="${escapeHtml(n)}">${escapeHtml(n)}</button>`
    : `<span class="brick-author-name">${escapeHtml(n)}</span>`;
  return `<span class="brick-author">${pic}${label}</span>`;
}

/** pathTail로 어떤 화면인지 판별 */
export function resolveView(pathTail: string): { view: "list" | "detail" | "write"; postId?: string } {
  const tail = pathTail.replace(/^\/+|\/+$/g, "");
  if (!tail) return { view: "list" };
  if (tail === "write") return { view: "write" };
  const [first, second] = tail.split("/");
  if (UUID_RE.test(first)) {
    // /board/free/<id>/edit 도 글쓰기 화면(수정 모드)으로 처리한다
    if (second === "edit") return { view: "write", postId: first };
    return { view: "detail", postId: first };
  }
  return { view: "list" };
}

/* ══════════════════════════════════════════════════════
   목록
   ══════════════════════════════════════════════════════ */
export async function renderList(
  db: Db,
  board: BoardRow,
  ctx: BlockRenderContext,
  opts: { listStyle?: string; embedded?: boolean; points?: PointsPort | null } = {},
): Promise<string> {
  const base = `/board/${encodeURIComponent(board.slug)}`;
  // 읽기 포인트를 받는 게시판 — 목록 요약(웹진)에 본문을 내지 않고, 머리에 값을 알린다(들어가 보고서야 알지 않게)
  const readCost = opts.points ? Math.max(0, Number(board.read_point ?? 0)) : 0;
  // 위젯으로 끼운 목록: 제목은 h2(페이지에 이미 h1 이 있다), 검색폼은 뺀다(위젯이 아니라 화면의 일이다)
  const H = opts.embedded ? "h2" : "h1";
  // 스킨: 블록 속성이 게시판 설정보다 세다 (같은 게시판을 홈에서는 갤러리로, 목록에서는 표로)
  const style = asListStyle(opts.listStyle || board.list_style);
  const page = Math.max(1, Number(ctx.query.page ?? 1));
  const category = (ctx.query.category ?? "").trim();
  const q = (ctx.query.q ?? "").trim();
  const searchIn = ctx.query.in ?? "all";
  const size = board.page_size;
  const like = `%${q.replace(/[%_\\]/g, (c) => `\\${c}`)}%`;

  const search = !q
    ? sql`TRUE`
    : searchIn === "title"
      ? sql`p.title ILIKE ${like}`
  /*
   * ILIKE 조건을 `coalesce(col, '')` 로 감싸지 않는다.
   *
   * NULL 을 ILIKE 로 비교하면 NULL 이고 WHERE 의 OR 안에서 NULL 은 참이 아니므로
   * **결과가 같다.** 그런데 감싸는 순간 그 조각은 컬럼이 아니라 **식**이 되어
   * 인덱스를 못 쓰고, OR 로 묶인 나머지 조각까지 함께 순차 스캔으로 떨어진다.
   * 상품 12만 건에서 재어 보니 24.5ms → 0.14ms 였다 (같은 결과, 같은 인덱스).
   */
      : searchIn === "content"
        ? sql`p.content ILIKE ${like}`
        : searchIn === "author"
          ? sql`p.author_name ILIKE ${like}`
          : sql`(p.title ILIKE ${like} OR p.content ILIKE ${like} OR p.author_name ILIKE ${like})`;

  const filter = sql`
    p.board_id = ${board.id}::uuid
    AND (${category} = '' OR p.category = ${category})
    AND ${search}
  `;

  // 검색 중에는 공지를 섞지 않는다 (그누보드와 같은 동작)
  const { rows: notices } = q
    ? { rows: [] as Record<string, unknown>[] }
    : await db.execute(sql`
        SELECT p.id, p.title, p.category, p.author_name, p.created_at, p.view_count,
               p.comment_count, p.file_count, p.is_secret, p.depth, p.thumb_url,
               left(regexp_replace(p.content, '<[^>]*>', ' ', 'g'), 240) AS excerpt
        FROM board_posts p
        WHERE p.board_id = ${board.id}::uuid AND p.is_notice = true
        ORDER BY p.created_at DESC LIMIT 5
      `);

  const { rows: items } = await db.execute(sql`
    SELECT p.id, p.title, p.category, p.author_name, p.created_at, p.view_count,
           p.comment_count, p.file_count, p.is_secret, p.depth, p.thumb_url,
           left(regexp_replace(p.content, '<[^>]*>', ' ', 'g'), 240) AS excerpt
    FROM board_posts p
    WHERE ${filter} AND p.is_notice = false
    ORDER BY p.thread_created_at DESC, p.thread_path ASC
    LIMIT ${size} OFFSET ${(page - 1) * size}
  `);
  /*
   * total 은 쪽나눔용(공지를 뺀 글)이다. 화면의 "N개의 글" 에는 공지를 더한다 — 공지만 있는 게시판이
   * "0개의 글" 이라고 말하면서 글 둘을 보여 주고 있었다. 공지 목록은 위 다섯 개까지만 가져오므로 그 길이가
   * 아니라 같은 질의에서 센다(검색 중에는 공지를 섞지 않으므로 더하지 않는다).
   */
  const { rows: counted } = await db.execute(sql`
    SELECT count(*) FILTER (WHERE ${filter} AND p.is_notice = false) AS n,
           count(*) FILTER (WHERE p.is_notice = true) AS notices
    FROM board_posts p WHERE p.board_id = ${board.id}::uuid
  `);
  const total = Number(counted[0]?.n ?? 0);
  const shownTotal = total + (q ? 0 : Number(counted[0]?.notices ?? 0));
  const totalPages = Math.max(1, Math.ceil(total / size));

  /**
   * 첫 열은 "공지" 표시 전용이다. 공지가 없는 게시판에서는 늘 비어 있으므로
   * 그 열을 아예 그리지 않는다 — 언제나 빈 열은 표를 넓히기만 한다.
   */
  const showNoticeCol = notices.length > 0;

  const row = (p: Record<string, unknown>, notice: boolean) => {
    const depth = Number(p.depth ?? 0);
    const indent = depth > 0 ? `<span class="brick-reply-mark" style="--d:${depth}">&#8627;</span>` : "";
    return `      <tr${notice ? ' class="brick-notice"' : ""}>
        ${showNoticeCol ? `<td class="brick-c-num">${notice ? escapeHtml(t("list.notice")) : ""}</td>` : ""}
        <td class="brick-c-title">
          ${p.category ? `<span class="brick-cat">${escapeHtml(p.category)}</span>` : ""}${indent}
          <a href="${base}/${escapeHtml(p.id)}">${escapeHtml(p.title)}</a>
          ${p.is_secret ? `<span class="brick-lock" title="${escapeHtml(t("list.secretTitle"))}" aria-label="${escapeHtml(t("list.secretTitle"))}"><svg class="brick-ico" aria-hidden="true"><use href="#i-lock"></use></svg></span>` : ""}
          ${Number(p.comment_count) > 0 ? `<span class="brick-cmt">[${Number(p.comment_count)}]</span>` : ""}
          ${Number(p.file_count) > 0 ? `<span class="brick-clip" title="${escapeHtml(t("list.attachment"))}" aria-label="${escapeHtml(t("list.attachment"))}"><svg class="brick-ico" aria-hidden="true"><use href="#i-clip"></use></svg></span>` : ""}
        </td>
        <td class="brick-c-author">${escapeHtml(p.author_name ?? "-")}</td>
        <td class="brick-c-date">${shortDate(p.created_at)}</td>
        <td class="brick-c-view" data-label="${escapeHtml(t("list.colView"))}">${Number(p.view_count)}</td>
      </tr>`;
  };

  const cats = board.categories;
  const catNav = cats.length
    ? `  <nav class="brick-cat-nav">
    <a href="${base}"${!category ? ' class="is-active"' : ""}>${escapeHtml(t("list.all"))}</a>
    ${cats
      .map(
        (c) =>
          `<a href="${base}?category=${encodeURIComponent(c)}"${category === c ? ' class="is-active"' : ""}>${escapeHtml(c)}</a>`,
      )
      .join("\n    ")}
  </nav>`
    : "";

  // 페이지네이션 — 현재 필터를 유지한다
  const pageLink = (n: number) => {
    const p = new URLSearchParams();
    if (category) p.set("category", category);
    if (q) { p.set("q", q); p.set("in", searchIn); }
    if (n > 1) p.set("page", String(n));
    const qs = p.toString();
    return `${base}${qs ? `?${qs}` : ""}`;
  };
  const pager = totalPages > 1 ? renderPager(page, totalPages, pageLink) : "";

  const canWrite = boardAllows(ctx.user, board, "write");

  /**
   * 스킨 — 같은 데이터를 세 가지 모양으로. 그누보드의 게시판 스킨(basic/gallery/webzine)에
   * 해당한다. 갤러리는 사진, 웹진은 글 소개가 주인공이므로 썸네일·발췌를 함께 그린다.
   */
  // 서버가 만든 썸네일은 항상 400×400 — 치수를 적어 두면 목록이 그려질 때 칸이 밀리지 않는다(CLS).
  // 옛 글의 원본 URL 이나 외부 이미지는 크기를 모르므로 적지 않는다.
  const thumb = (p: Record<string, unknown>) =>
    p.thumb_url
      ? `<img src="${escapeHtml(String(p.thumb_url))}" alt="" loading="lazy" decoding="async"${/-thumb\.webp$/.test(String(p.thumb_url)) ? ' width="400" height="400"' : ""} />`
      : `<span class="brick-thumb-empty">${escapeHtml(t("list.noThumb"))}</span>`;
  const flags = (p: Record<string, unknown>) =>
    `${p.is_secret ? `<span class="brick-lock" title="${escapeHtml(t("list.secretTitle"))}">&#128274;</span>` : ""}` +
    `${Number(p.comment_count) > 0 ? `<span class="brick-cmt">[${Number(p.comment_count)}]</span>` : ""}`;
  const meta = (p: Record<string, unknown>) =>
    `<span class="brick-list-meta"><span>${escapeHtml(p.author_name ?? "-")}</span><span>${shortDate(p.created_at)}</span><span>${escapeHtml(t("detail.views", { n: Number(p.view_count) }))}</span></span>`;
  type Listed = Record<string, unknown> & { _notice: boolean };
  const all: Listed[] = [
    ...notices.map((p): Listed => ({ ...p, _notice: true })),
    ...items.map((p): Listed => ({ ...p, _notice: false })),
  ];
  const emptyMsg = `<p class="brick-board-empty">${escapeHtml(q ? t("list.emptySearch") : t("list.emptyFirst"))}</p>`;

  const gallery = () =>
    all.length
      ? `  <div class="brick-gallery-grid">
${all.map((p) => `    <a class="brick-gallery-item${p._notice ? " is-notice" : ""}" href="${base}/${escapeHtml(p.id)}">
      <span class="brick-gallery-thumb">${thumb(p)}${p._notice ? `<span class="brick-list-badge">${escapeHtml(t("list.notice"))}</span>` : ""}</span>
      <span class="brick-gallery-title">${p.category ? `<span class="brick-cat">${escapeHtml(p.category)}</span>` : ""}${escapeHtml(p.title)} ${flags(p)}</span>
      ${meta(p)}
    </a>`).join("\n")}
  </div>`
      : emptyMsg;

  const webzine = () =>
    all.length
      ? `  <ul class="brick-webzine">
${all.map((p) => `    <li class="brick-webzine-item${p._notice ? " is-notice" : ""}">
      <a href="${base}/${escapeHtml(p.id)}">
        <span class="brick-webzine-thumb">${thumb(p)}</span>
        <span class="brick-webzine-body">
          <span class="brick-webzine-title">${p._notice ? `<span class="brick-list-badge">${escapeHtml(t("list.notice"))}</span>` : ""}${p.category ? `<span class="brick-cat">${escapeHtml(p.category)}</span>` : ""}${escapeHtml(p.title)} ${flags(p)}</span>
          ${readCost ? "" : `<span class="brick-webzine-excerpt">${escapeHtml(String(p.excerpt ?? "").replace(/\s+/g, " ").trim())}</span>`}
          ${meta(p)}
        </span>
      </a>
    </li>`).join("\n")}
  </ul>`
      : emptyMsg;

  const table = () => `  <table class="brick-board-table">
    <thead>
      <tr>${showNoticeCol ? '<th class="brick-c-num"></th>' : ""}<th>${escapeHtml(t("list.colTitle"))}</th><th class="brick-c-author">${escapeHtml(t("list.colAuthor"))}</th>
          <th class="brick-c-date">${escapeHtml(t("list.colDate"))}</th><th class="brick-c-view">${escapeHtml(t("list.colView"))}</th></tr>
    </thead>
    <tbody>
${notices.map((p) => row(p, true)).join("\n")}
${items.map((p) => row(p, false)).join("\n")}
${!notices.length && !items.length ? `      <tr><td colspan="${showNoticeCol ? 5 : 4}" class="brick-board-empty">${escapeHtml(q ? t("list.emptySearch") : t("list.emptyFirst"))}</td></tr>` : ""}
    </tbody>
  </table>`;

  const body = style === "gallery" ? gallery() : style === "webzine" ? webzine() : table();

  const searchForm = opts.embedded ? "" : `  <form class="brick-board-search" method="get" action="${base}">
    <select name="in" aria-label="${escapeHtml(t("list.searchScope"))}">
      <option value="all"${searchIn === "all" ? " selected" : ""}>${escapeHtml(t("list.all"))}</option>
      <option value="title"${searchIn === "title" ? " selected" : ""}>${escapeHtml(t("list.colTitle"))}</option>
      <option value="content"${searchIn === "content" ? " selected" : ""}>${escapeHtml(t("write.content"))}</option>
      <option value="author"${searchIn === "author" ? " selected" : ""}>${escapeHtml(t("list.colAuthor"))}</option>
    </select>
    <input type="search" name="q" value="${escapeHtml(q)}" placeholder="${escapeHtml(t("list.searchPlaceholder"))}" />
    <button type="submit">${escapeHtml(t("list.searchBtn"))}</button>
    ${canWrite ? `<a class="brick-write-btn" href="${base}/write">${escapeHtml(t("list.writeBtn"))}</a>` : ""}
  </form>`;

  return `<div class="brick-board brick-list-${style}${opts.embedded ? " is-embedded" : ""}">
  <div class="brick-board-head">
    <${H}>${opts.embedded ? `<a href="${base}">${escapeHtml(board.title)}</a>` : escapeHtml(board.title)}</${H}>
    <span class="brick-board-total">${t("list.total", { n: shownTotal })}${q ? escapeHtml(t("list.searchLabel", { q })) : ""}</span>
  </div>
  ${board.description && !q && !opts.embedded ? `<p class="brick-board-desc">${escapeHtml(board.description)}</p>` : ""}
  ${readCost && !opts.embedded ? `<p class="brick-board-desc brick-point-note">${escapeHtml(t("pass.boardNote", { n: readCost.toLocaleString(localeTag()) }))}</p>` : ""}
${catNav}
${body}
${pager}
${searchForm}
</div>`;
}

export function renderPager(current: number, totalPages: number, link: (n: number) => string): string {
  const window = 5;
  const start = Math.max(1, current - Math.floor(window / 2));
  const end = Math.min(totalPages, start + window - 1);
  const parts: string[] = [];
  if (current > 1) parts.push(`<a href="${link(current - 1)}">&#8249; ${escapeHtml(t("pager.prev"))}</a>`);
  if (start > 1) parts.push(`<a href="${link(1)}">1</a>${start > 2 ? "<span>&hellip;</span>" : ""}`);
  for (let n = start; n <= end; n++) {
    parts.push(n === current ? `<strong>${n}</strong>` : `<a href="${link(n)}">${n}</a>`);
  }
  if (end < totalPages) {
    parts.push(`${end < totalPages - 1 ? "<span>&hellip;</span>" : ""}<a href="${link(totalPages)}">${totalPages}</a>`);
  }
  if (current < totalPages) parts.push(`<a href="${link(current + 1)}">${escapeHtml(t("pager.next"))} &#8250;</a>`);
  return `  <nav class="brick-pager">${parts.join("")}</nav>`;
}

/* ══════════════════════════════════════════════════════
   상세
   ══════════════════════════════════════════════════════ */
/** 게시판의 글자 수 한도 안내 — 한도가 없으면 아무것도 그리지 않는다. 서버가 같은 규칙으로 막는다(access.ts assertLength) */
function lengthHint(minRaw: unknown, maxRaw: unknown): string {
  const min = Number(minRaw) || 0;
  const max = Number(maxRaw) || 0;
  if (min <= 0 && max <= 0) return "";
  const text = min > 0 && max > 0 ? t("length.range", { min, max }) : min > 0 ? t("length.min", { min }) : t("length.max", { max });
  return `<small class="brick-length-hint">${escapeHtml(text)}</small>`;
}

export async function renderDetail(
  db: Db,
  board: BoardRow,
  postId: string,
  ctx: BlockRenderContext,
  storage?: { publicUrl(key: string): string },
  points?: PointsPort | null,
): Promise<string> {
  const base = `/board/${encodeURIComponent(board.slug)}`;
  const { rows } = await db.execute(sql`
    SELECT p.id, p.title, p.content, p.category, p.author_id, p.author_name, p.created_at, p.updated_at,
           p.view_count, p.up_count, p.down_count, p.comment_count, p.file_count, p.scrap_count,
           p.is_secret, p.is_notice, p.depth, p.thread_id, p.thread_created_at, p.thread_path, p.links, p.extra, p.thumb_url,
           u.avatar_url AS author_avatar,
           CASE WHEN u.withdrawn_at IS NULL AND u.is_active THEN u.signature END AS author_signature
    FROM board_posts p LEFT JOIN users u ON u.id = p.author_id
    WHERE p.id = ${postId}::uuid AND p.board_id = ${board.id}::uuid LIMIT 1
  `);
  const post = rows[0];
  if (!post) {
    return `<div class="brick-board"><p class="brick-board-empty">${escapeHtml(t("detail.notFound"))}
      <a href="${base}">${escapeHtml(t("common.toList"))}</a></p></div>`;
  }

  const isManager = hasRole(ctx.user, "manager");
  const viewer = (ctx.user ?? null) as SessionUser | null;
  // 비밀글을 읽을 수 있는가 — API 와 같은 함수(작성자 · 운영진 · 답변글이면 원글 작성자; 비밀번호는 화면에서 받지 않는다)
  const mayRead = !post.is_secret || (await canReadSecretAsMember(secretPostRef(post), viewer, db));

  // 비밀글은 서버 렌더에 본문을 담지 않는다 — 캐시에 남으면 유출된다.
  // (비로그인 요청만 캐시되므로 로그인 사용자는 안전하지만, 방어를 이중으로 둔다)
  if (!mayRead) {
    return `<div class="brick-board">
  <div class="brick-post-head"><h1>${escapeHtml(post.title)}</h1></div>
  <div class="brick-secret-notice">
    <p>&#128274; ${escapeHtml(t("detail.secretNotice"))}</p>
    ${!ctx.user ? `<p>${escapeHtml(t("detail.loginRetry", { link: "\u0000" })).replace("\u0000", `<a href="/login">${escapeHtml(t("common.login"))}</a>`)}</p>` : ""}
    <p><a href="${base}">${escapeHtml(t("common.toList"))}</a></p>
  </div>
</div>`;
  }

  /*
   * 읽기 포인트를 받는 게시판 — 내지 않은 사람에게는 본문·첨부·댓글을 그리지 않고 값과 잔액을 보인다.
   * 쓰는 것은 회원이 단추를 눌렀을 때만(POST /posts/:id/pass) — 그누보드처럼 여는 순간 말없이 빼지 않는다.
   * 비회원 화면은 캐시되지만 비회원은 언제나 이 안내를 보므로 섞이지 않는다(회원 화면은 캐시하지 않는다).
   * 뿌리에 .brick-post 를 달지 않는다 — 조회수를 세는 스크립트가 붙지 않게(읽지 않았다).
   */
  const readCost = passCost(board, "read", post, viewer, points ?? null);
  if (readCost && !(viewer && (await hasPass(db, viewer.id, postId, "read")))) {
    ctx.setSeo?.({ title: String(post.title ?? ""), ownHeading: true });
    const n = readCost.toLocaleString(localeTag());
    const here = `${base}/${encodeURIComponent(postId)}`;
    let action: string;
    if (!viewer) {
      action = `<p>${escapeHtml(t("detail.loginRetry", { link: "\u0000" })).replace("\u0000", `<a href="/login?next=${encodeURIComponent(here)}">${escapeHtml(t("common.login"))}</a>`)}</p>`;
    } else {
      const balance = await points!.balance(viewer.id);
      action = `<p class="brick-pass-balance">${escapeHtml(t("pass.balance", { n: balance.toLocaleString(localeTag()) }))}</p>
    ${balance >= readCost
      ? `<p><button type="button" class="brick-primary" data-buy-pass="read">${escapeHtml(t("pass.readButton", { n }))}</button></p>`
      : `<p class="brick-pass-short">${escapeHtml(t("pass.short"))}</p>`}`;
    }
    return `<div class="brick-board brick-paywall" data-board="${escapeHtml(board.slug)}" data-post="${escapeHtml(post.id)}">
  <div class="brick-post-head">
    ${post.category ? `<span class="brick-cat">${escapeHtml(post.category)}</span>` : ""}
    <h1>${escapeHtml(post.title)}</h1>
    <div class="brick-post-meta">
      ${authorChip(post.author_name, post.author_id, post.author_avatar, "md")}
      <time>${fullDate(post.created_at)}</time>
    </div>
  </div>
  <div class="brick-secret-notice">
    <p>${escapeHtml(t("pass.readNotice", { n }))}</p>
    ${action}
    <p><a href="${base}">${escapeHtml(t("common.toList"))}</a></p>
  </div>
</div>`;
  }

  /**
   * 이 화면의 제목·설명은 글이다 — 브라우저 탭·공유 링크·검색 결과가 여기서
   * 나온다. 비밀글은 위에서 이미 돌려보냈으므로 여기서 본문을 요약해도 안전하다.
   */
  ctx.setSeo?.({
    title: String(post.title ?? ""),
    description: String(post.content ?? "")
      .replace(/<[^>]*>/g, " ")
      .replace(/\s+/g, " ")
      .trim()
      .slice(0, 155),
    // 상세 화면은 글 제목을 자기 h1 으로 그린다
    ownHeading: true,
    // 공유 미리보기 — 본문의 첫 이미지 (비밀글은 위에서 이미 돌려보냈다)
    image: post.thumb_url ? String(post.thumb_url) : undefined,
  });

  // 스크랩 여부 — 로그인 사용자에게만 의미가 있다
  let scrapped = false;
  if (ctx.user) {
    const { rows: sc } = await db.execute(sql`
      SELECT 1 FROM board_scraps WHERE post_id = ${postId}::uuid AND user_id = ${ctx.user.id}::uuid
    `);
    scrapped = sc.length > 0;
  }

  const { rows: files } = await db.execute(sql`
    SELECT id, file_name, content_type, size, download_count, storage_key
    FROM board_attachments WHERE post_id = ${postId}::uuid ORDER BY sort_order, created_at
  `);

  /**
   * 이전글·다음글 — 목록 순서(thread_created_at DESC, thread_path ASC)를 그대로 따른다.
   * "다음글"은 목록에서 위(더 새로운 글), "이전글"은 아래(더 오래된 글) — 그누보드의 관례.
   * 비밀글은 제목이 새므로 관리자가 아니면 건너뛴다.
   */
  const secretFilter = isManager ? sql`TRUE` : sql`p.is_secret = false`;
  const tca = post.thread_created_at as unknown;
  const tpath = String(post.thread_path ?? "");
  const [{ rows: prevRows }, { rows: nextRows }] = await Promise.all([
    db.execute(sql`
      SELECT p.id, p.title FROM board_posts p
      WHERE p.board_id = ${board.id}::uuid AND p.is_notice = false AND ${secretFilter}
        AND (p.thread_created_at < ${tca}::timestamptz
             OR (p.thread_created_at = ${tca}::timestamptz AND p.thread_path > ${tpath}))
      ORDER BY p.thread_created_at DESC, p.thread_path ASC LIMIT 1
    `),
    db.execute(sql`
      SELECT p.id, p.title FROM board_posts p
      WHERE p.board_id = ${board.id}::uuid AND p.is_notice = false AND ${secretFilter}
        AND (p.thread_created_at > ${tca}::timestamptz
             OR (p.thread_created_at = ${tca}::timestamptz AND p.thread_path < ${tpath}))
      ORDER BY p.thread_created_at ASC, p.thread_path DESC LIMIT 1
    `),
  ]);
  const navItem = (label: string, row: Record<string, unknown> | undefined, emptyLabel: string, cls: string) =>
    row
      ? `<a class="brick-post-nav-item ${cls}" href="${base}/${escapeHtml(row.id)}"><small>${escapeHtml(label)}</small><span>${escapeHtml(row.title)}</span></a>`
      : `<span class="brick-post-nav-item ${cls} is-empty"><small>${escapeHtml(label)}</small><span>${escapeHtml(emptyLabel)}</span></span>`;
  const postNav = `  <nav class="brick-post-nav" aria-label="${escapeHtml(t("detail.prev"))} / ${escapeHtml(t("detail.next"))}">
    ${navItem(t("detail.next"), nextRows[0], t("detail.noNext"), "is-next")}
    ${navItem(t("detail.prev"), prevRows[0], t("detail.noPrev"), "is-prev")}
  </nav>`;

  /**
   * 이미지 첨부는 본문 아래에 바로 보여준다 — 그누보드 갤러리의 관례이고, 사진을 올린
   * 사람은 그것이 화면에 보이길 기대한다("다운로드" 링크만 있으면 사진 게시판이 아니다).
   * 본문 안에 이미 같은 이미지가 삽입되어 있으면 두 번 그리지 않는다.
   */
  const contentHtml = String(post.content ?? "");
  const imageFiles: Array<{ url: string; file_name: string }> = storage
    ? files
        .filter((f) => /^image\//.test(String(f.content_type)))
        .map((f) => ({ url: storage.publicUrl(String(f.storage_key)), file_name: String(f.file_name ?? "") }))
        .filter((f) => !contentHtml.includes(f.url))
    : [];
  const imagesHtml = imageFiles.length
    ? `  <div class="brick-post-images">
${imageFiles.map((f) => `    <figure><img src="${escapeHtml(f.url)}" alt="${escapeHtml(f.file_name)}" loading="lazy" /></figure>`).join("\n")}
  </div>`
    : "";

  const shareBar = `  <div class="brick-share" data-share-bar>
    <span class="brick-share-label">${escapeHtml(t("detail.share"))}</span>
    <button type="button" data-share="native" hidden>${escapeHtml(t("detail.share"))}</button>
    <button type="button" data-share="copy">${escapeHtml(t("detail.copyLink"))}</button>
    <a data-share="x" href="#" rel="noopener">${escapeHtml(t("detail.shareX"))}</a>
    <a data-share="facebook" href="#" rel="noopener">${escapeHtml(t("detail.shareFacebook"))}</a>
    <button type="button" data-print>${escapeHtml(t("detail.print"))}</button>
  </div>`;
  const { rows: comments } = await db.execute(sql`
    SELECT c.id, c.parent_id, c.author_id, c.author_name, c.content, c.is_secret, c.depth, c.created_at,
           c.deleted_at IS NOT NULL AS deleted, u.avatar_url AS author_avatar
    FROM board_comments c LEFT JOIN users u ON u.id = c.author_id
    WHERE c.post_id = ${postId}::uuid ORDER BY c.created_at
  `);

  /*
   * 내려받기 포인트 — 아직 내지 않았으면 목록 상자에 값을 달아 두고, 누르면 화면이 먼저 묻는다(그 뒤 POST /pass).
   * 비회원은 낼 계정이 없으므로 받지 못한다 — 로그인을 안내한다. 서버도 같은 판단으로 막는다(/files/:id).
   */
  const downloadCost = passCost(board, "download", post, viewer, points ?? null);
  const downloadDue = downloadCost && !(viewer && (await hasPass(db, viewer.id, postId, "download"))) ? downloadCost : 0;
  const canDownload = boardAllows(ctx.user, board, "download") && !(downloadDue && !viewer);
  // 이미지 첨부는 아래(imagesHtml)에서 본문에 바로 그리므로 목록에는 나머지 파일만 싣는다
  const inlineKeys = new Set(
    storage
      ? files.filter((f) => /^image\//.test(String(f.content_type))).map((f) => String(f.storage_key))
      : [],
  );
  const listedFiles = files.filter((f) => !inlineKeys.has(String(f.storage_key)));
  const filesHtml = listedFiles.length
    ? `  <div class="brick-files"${downloadDue && viewer ? ` data-download-cost="${downloadDue}"` : ""}>
    <strong>${escapeHtml(t("files.heading", { n: listedFiles.length }))}</strong>
    ${downloadDue ? `<p class="brick-file-cost">${escapeHtml(t(viewer ? "pass.downloadNotice" : "pass.downloadLogin", { n: downloadDue.toLocaleString(localeTag()) }))}</p>` : ""}
    <ul>
${listedFiles
  .map(
    (f) => `      <li>
        ${
          canDownload
            ? `<a href="#" data-file="${escapeHtml(f.id)}">${escapeHtml(f.file_name)}</a>`
            : `<span class="brick-file-locked">${escapeHtml(f.file_name)} ${escapeHtml(t("files.noPermission"))}</span>`
        }
        <span class="brick-file-meta">${humanSize(Number(f.size))} &middot; ${escapeHtml(t("files.downloads", { n: Number(f.download_count) }))}</span>
      </li>`,
  )
  .join("\n")}
    </ul>
  </div>`
    : "";

  const canComment = boardAllows(ctx.user, board, "comment");
  const authorOf = commentAuthorLookup(comments);
  const commentsHtml = comments
    .map((c) => {
      // 지운 자리 · 가림 · 그대로 — API 와 같은 함수가 정한다
      const state = commentState(c, post, viewer, authorOf);
      const hidden = state === "hidden";
      const own = Boolean(ctx.user && ctx.user.id === c.author_id) || isManager || !c.author_id;
      // 지운 댓글의 자리 — 아래 달린 답글이 무엇에 대한 것인지 흐름만 남긴다(작성자·단추 없음)
      if (state === "deleted") {
        return `    <li class="brick-comment brick-comment-deleted" id="comment-${escapeHtml(c.id)}" style="--d:${Math.min(3, Number(c.depth ?? 0))}" data-id="${escapeHtml(c.id)}">
      <div class="brick-comment-body"><em class="brick-hidden">${escapeHtml(t("comment.deleted"))}</em></div>
    </li>`;
      }
      return `    <li class="brick-comment" id="comment-${escapeHtml(c.id)}" style="--d:${Math.min(3, Number(c.depth ?? 0))}" data-id="${escapeHtml(c.id)}">
      <div class="brick-comment-head">
        ${authorChip(c.author_name, c.author_id, c.author_avatar)}
        <time>${shortDate(c.created_at)}</time>
        ${c.is_secret ? `<span class="brick-lock" title="${escapeHtml(t("comment.secretTitle"))}">&#128274;</span>` : ""}
      </div>
      <div class="brick-comment-body">${
        hidden ? `<em class="brick-hidden">${escapeHtml(t("comment.secret"))}</em>` : escapeHtml(c.content).replace(/\n/g, "<br />")
      }</div>
      <div class="brick-comment-actions">
        <button type="button" data-reply="${escapeHtml(c.id)}">${escapeHtml(t("comment.reply"))}</button>
        ${own ? `<button type="button" data-del-comment="${escapeHtml(c.id)}">${escapeHtml(t("common.delete"))}</button>` : ""}
      </div>
    </li>`;
    })
    .join("\n");

  // 집행과 같은 규칙을 쓴다 — 세 곳에 따로 적으면 그중 하나가 달라진다.
  // 권한이 있어도 답변글·댓글 한도에 걸려 누르면 거절될 단추는 그리지 않는다 (authorChangeBlock)
  const canModify = canModifyPost(post as never, ctx.user ?? null);
  const can = canModify
    ? await authorCanChange(db, { ...post, count_delete: board.count_delete, count_modify: board.count_modify }, viewer)
    : { edit: false, delete: false };

  return `<div class="brick-board brick-post" data-board="${escapeHtml(board.slug)}" data-post="${escapeHtml(post.id)}">
  <div class="brick-post-head">
    ${post.category ? `<span class="brick-cat">${escapeHtml(post.category)}</span>` : ""}
    <h1>${escapeHtml(post.title)}</h1>
    <div class="brick-post-meta">
      ${authorChip(post.author_name, post.author_id, post.author_avatar, "md")}
      <time>${fullDate(post.created_at)}</time>
      <span data-views>${escapeHtml(t("detail.views", { n: Number(post.view_count) }))}</span>
      ${String(post.updated_at) !== String(post.created_at) ? `<span class="brick-edited">${escapeHtml(t("detail.edited"))}</span>` : ""}
    </div>
  </div>

${filesHtml}

  <article class="brick-post-content">${contentHtml}</article>
${
    // 서명 — 켠 게시판에서만. 평문이라 글자로만 그린다(태그·링크가 되지 않는다)
    board.use_signature && post.author_signature
      ? `  <div class="brick-signature">${escapeHtml(String(post.author_signature)).replace(/\n/g, "<br />")}</div>\n`
      : ""
  }${imagesHtml}
${(() => {
    /*
     * 여분 필드 — 값이 있는 칸만 그린다. 비어 있는 항목까지 줄줄이 그리면
     * 글마다 빈 표가 붙는다(그누보드 스킨들이 흔히 그렇게 되어 있다).
     */
    const fields = extraFieldsOf(board).filter((f) => String(extraOf(post)[f.key] ?? "").trim());
    if (!fields.length) return "";
    const values = extraOf(post);
    return `  <dl class="brick-post-extra">
${fields
  .map(
    (f) => `    <dt>${escapeHtml(f.label)}</dt><dd>${escapeHtml(String(values[f.key]))}</dd>`,
  )
  .join("\n")}
  </dl>`;
  })()}
${(() => {
    const links = Array.isArray(post.links) ? (post.links as unknown[]).map(String).filter(Boolean) : [];
    if (!links.length) return "";
    // 외부 링크: 새 창 + nofollow(스팸 링크에 검색 가치를 주지 않는다) + noopener
    return `  <ul class="brick-post-links">
${links.map((u) => `    <li><a href="${escapeHtml(u)}" target="_blank" rel="nofollow noopener">${escapeHtml(u.replace(/^https?:\/\//i, ""))}</a></li>`).join("\n")}
  </ul>`;
  })()}
${shareBar}

  <div class="brick-post-foot">
    ${
      board.allow_vote
        ? `<div class="brick-vote">
      <button type="button" data-vote="1"><svg class="brick-ico" aria-hidden="true"><use href="#i-thumb-up"></use></svg> ${escapeHtml(t("vote.up"))} <span data-up>${Number(post.up_count)}</span></button>
      <button type="button" data-vote="-1" aria-label="${escapeHtml(t("vote.down"))}"><svg class="brick-ico" aria-hidden="true"><use href="#i-thumb-down"></use></svg> <span data-down>${Number(post.down_count)}</span></button>
    </div>`
        : ""
    }
    ${
      ctx.user
        ? `<button type="button" class="brick-scrap${scrapped ? " is-on" : ""}" data-scrap
        aria-pressed="${scrapped ? "true" : "false"}">
      <span data-scrap-icon>${scrapped ? "&#9733;" : "&#9734;"}</span>
      ${escapeHtml(t("scrap.label"))} <span data-scrap-count>${Number(post.scrap_count ?? 0)}</span>
    </button>`
        : ""
    }
    <div class="brick-post-actions">
      <a href="${base}">${escapeHtml(t("common.list"))}</a>
      ${board.allow_reply && boardAllows(ctx.user, board, "write") ? `<a href="${base}/write?replyTo=${escapeHtml(post.id)}">${escapeHtml(t("detail.replyBtn"))}</a>` : ""}
      ${can.edit ? `<a href="${base}/${escapeHtml(post.id)}/edit">${escapeHtml(t("common.edit"))}</a>` : ""}
      ${can.delete ? `<button type="button" data-delete-post>${escapeHtml(t("common.delete"))}</button>` : ""}
    </div>
  </div>

${postNav}

  <section class="brick-comments" id="comments">
    <h3>${escapeHtml(t("comments.heading"))} <span data-comment-count>${Number(post.comment_count)}</span></h3>
    <ul class="brick-comment-list">
${commentsHtml || (canComment ? `      <li class="brick-board-empty">${escapeHtml(t("comment.first"))}</li>` : "")}
    </ul>
    ${
      canComment
        ? `<form class="brick-comment-form">
      <input type="hidden" name="parentId" value="" />
      ${
        ctx.user
          ? ""
          : `<div class="brick-guest-fields">
        <input name="guestName" placeholder="${escapeHtml(t("guest.name"))}" maxlength="20" required />
        <input name="guestPassword" type="password" placeholder="${escapeHtml(t("guest.password"))}" minlength="4" required />
      </div>
      ${captchaField()}`
      }
      <textarea name="content" rows="3" placeholder="${escapeHtml(t("comment.placeholder"))}" required></textarea>
      ${lengthHint(board.comment_min, board.comment_max)}
      <div class="brick-comment-submit">
        ${ctx.user ? `<label><input type="checkbox" name="isSecret" /> ${escapeHtml(t("comment.secretOpt"))}</label>` : ""}
        <span class="brick-reply-to" hidden>${escapeHtml(t("comment.replying"))} <button type="button" data-cancel-reply>${escapeHtml(t("common.cancel"))}</button></span>
        <button type="submit">${escapeHtml(t("common.submit"))}</button>
      </div>
    </form>`
        : `<p class="brick-board-empty">${escapeHtml(t("comment.noPermission"))}
      ${!ctx.user ? `<a href="/login">${escapeHtml(t("common.login"))}</a>` : ""}</p>`
    }
  </section>
</div>`;
}

/* ══════════════════════════════════════════════════════
   글쓰기 / 수정
   ══════════════════════════════════════════════════════ */
export async function renderWrite(
  db: Db,
  board: BoardRow,
  ctx: BlockRenderContext,
  editPostId?: string,
): Promise<string> {
  const base = `/board/${encodeURIComponent(board.slug)}`;

  if (!boardAllows(ctx.user, board, "write")) {
    // 회원인데 레벨이 모자라면 필요한 레벨을 적는다
    const needLevel = ctx.user && hasRole(ctx.user, board.write_role) ? actLevel(board, "write") : null;
    return `<div class="brick-board">
  <div class="brick-board-head"><h1>${escapeHtml(board.title)}</h1></div>
  <p class="brick-board-empty">${escapeHtml(needLevel ? t("write.noLevel", { level: String(needLevel) }) : t("write.noPermission"))}
    ${!ctx.user ? `<a href="/login">${escapeHtml(t("common.login"))}</a>` : ""} <a href="${base}">${escapeHtml(t("common.toList"))}</a></p>
</div>`;
  }

  // 수정 모드: 기존 값을 채운다
  let editing: Record<string, unknown> | null = null;
  if (editPostId) {
    const { rows } = await db.execute(sql`
      SELECT id, title, content, category, is_secret, author_id, links, extra
      FROM board_posts WHERE id = ${editPostId}::uuid AND board_id = ${board.id}::uuid LIMIT 1
    `);
    editing = rows[0] ?? null;
    if (!editing) {
      return `<div class="brick-board"><p class="brick-board-empty">${escapeHtml(t("write.editNotFound"))}
        <a href="${base}">${escapeHtml(t("common.toList"))}</a></p></div>`;
    }
    const isOwner = Boolean(ctx.user && ctx.user.id === editing.author_id);
    // 비회원 글은 비밀번호로 확인하므로 폼은 보여주고 저장 시점에 검증한다
    if (editing.author_id && !isOwner && !hasRole(ctx.user, "manager")) {
      return `<div class="brick-board"><p class="brick-board-empty">${escapeHtml(t("write.ownOnly"))}
        <a href="${base}">${escapeHtml(t("common.toList"))}</a></p></div>`;
    }
  }

  const replyTo = (ctx.query.replyTo ?? "").trim();
  let replyTitle = "";
  if (replyTo && UUID_RE.test(replyTo)) {
    const { rows } = await db.execute(sql`SELECT title FROM board_posts WHERE id = ${replyTo}::uuid AND board_id = ${board.id}::uuid LIMIT 1`);
    replyTitle = String(rows[0]?.title ?? "");
  }

  const cats = board.categories;
  const currentCat = String(editing?.category ?? "");

  // 임시저장 키 — 게시판·(수정이면) 글 단위로 따로 둔다. 다른 글의 초안이 섞이면 안 된다
  const draftKey = `brick-draft:${board.slug}:${editing ? String(editing.id) : replyTo ? `re-${replyTo}` : "new"}`;
  const canInlineImage = Boolean(ctx.user) && board.allow_upload;

  return `<div class="brick-board brick-write"
     data-board="${escapeHtml(board.slug)}"
     data-draft-key="${escapeHtml(draftKey)}"
     ${editing ? `data-edit="${escapeHtml(editing.id)}"` : ""}
     ${replyTo && replyTitle ? `data-reply-to="${escapeHtml(replyTo)}"` : ""}>
  <div class="brick-board-head">
    <h1>${escapeHtml(editing ? t("write.editTitle") : replyTitle ? t("write.replyTitle") : t("write.title"))}</h1>
  </div>
  ${replyTitle ? `<p class="brick-board-desc">${escapeHtml(t("write.original", { title: replyTitle }))}</p>` : ""}

  <form class="brick-write-form">
    ${
      cats.length
        ? `<label class="brick-field">${escapeHtml(t("write.category"))}${board.category_required ? ' <small>*</small>' : ""}
      <select name="category"${board.category_required ? " required" : ""}>
        <option value="">${escapeHtml(t("write.noCategory"))}</option>
        ${cats.map((c) => `<option value="${escapeHtml(c)}"${currentCat === c ? " selected" : ""}>${escapeHtml(c)}</option>`).join("\n        ")}
      </select>
    </label>`
        : ""
    }

    ${
      ctx.user
        ? ""
        : `<div class="brick-guest-fields">
      <label class="brick-field">${escapeHtml(t("guest.name"))}
        <input name="guestName" maxlength="20" minlength="2" required />
      </label>
      <label class="brick-field">${escapeHtml(t("guest.password"))} <small>${escapeHtml(t("write.guestPasswordHint"))}</small>
        <input name="guestPassword" type="password" minlength="4" required />
      </label>
    </div>`
    }

    <label class="brick-field">${escapeHtml(t("write.subject"))}
      <input name="title" maxlength="500" required value="${escapeHtml(editing?.title ?? "")}" />
    </label>

    <div class="brick-field">
      <span class="brick-label">${escapeHtml(t("write.content"))}</span>
      <div class="brick-editor">
        <div class="brick-toolbar" role="toolbar" aria-label="${escapeHtml(t("editor.toolbar"))}">
          <button type="button" data-cmd="bold" title="${escapeHtml(t("editor.bold"))}"><b>B</b></button>
          <button type="button" data-cmd="italic" title="${escapeHtml(t("editor.italic"))}"><i>I</i></button>
          <button type="button" data-cmd="underline" title="${escapeHtml(t("editor.underline"))}"><u>U</u></button>
          <button type="button" data-cmd="strikeThrough" title="${escapeHtml(t("editor.strike"))}"><s>S</s></button>
          <span class="brick-sep"></span>
          <button type="button" data-block="h3" title="${escapeHtml(t("editor.heading"))}">H</button>
          <button type="button" data-cmd="insertUnorderedList" title="${escapeHtml(t("editor.ul"))}">&bull;</button>
          <button type="button" data-cmd="insertOrderedList" title="${escapeHtml(t("editor.ol"))}">1.</button>
          <button type="button" data-block="blockquote" title="${escapeHtml(t("editor.quote"))}">&ldquo;</button>
          <span class="brick-sep"></span>
          <button type="button" data-link title="${escapeHtml(t("editor.link"))}" aria-label="${escapeHtml(t("editor.link"))}"><svg class="brick-ico" aria-hidden="true"><use href="#i-link"></use></svg></button>
          ${canInlineImage
            ? `<button type="button" data-image title="${escapeHtml(t("editor.image"))}" aria-label="${escapeHtml(t("editor.image"))}"><svg class="brick-ico" aria-hidden="true"><use href="#i-image"></use></svg></button>
          <input type="file" accept="image/png,image/jpeg,image/gif,image/webp" data-image-input hidden />`
            : ""}
          <button type="button" data-cmd="removeFormat" title="${escapeHtml(t("editor.clear"))}" aria-label="${escapeHtml(t("editor.clear"))}"><svg class="brick-ico" aria-hidden="true"><use href="#i-close"></use></svg></button>
        </div>
        <div class="brick-editor-body" contenteditable="true" role="textbox" aria-multiline="true"
             data-placeholder="${escapeHtml(t("write.contentPlaceholder"))}">${String(editing?.content ?? "")}</div>
      </div>
      <textarea name="content" hidden></textarea>
      ${lengthHint(board.write_min, board.write_max)}
    </div>

    ${(() => {
      // 링크 필드 — 최대 2개. 수정이면 기존 값을 채운다
      const links = Array.isArray(editing?.links) ? (editing!.links as unknown[]).map(String) : [];
      return `<div class="brick-field brick-links-field">
      <span class="brick-label">${escapeHtml(t("write.links"))} <small>${escapeHtml(t("write.linksHint"))}</small></span>
      <input type="url" name="link1" placeholder="https://" value="${escapeHtml(links[0] ?? "")}" />
      <input type="url" name="link2" placeholder="https://" value="${escapeHtml(links[1] ?? "")}" />
    </div>`;
    })()}

    ${(() => {
      /*
       * 여분 필드 — 게시판이 정한 추가 입력칸(그누보드의 wr_1~wr_10).
       * 정의가 없으면 아무것도 그리지 않는다: 대부분의 게시판은 쓰지 않는다.
       */
      const fields = extraFieldsOf(board);
      if (!fields.length) return "";
      const values = (editing?.extra ?? {}) as Record<string, unknown>;
      return fields
        .map(
          (f) => `<label class="brick-field">${escapeHtml(f.label)}
      <input type="text" name="extra.${escapeHtml(f.key)}" maxlength="${EXTRA_VALUE_MAX}"
             value="${escapeHtml(String(values[f.key] ?? ""))}" />
    </label>`,
        )
        .join("\n    ");
    })()}

    ${
      board.allow_upload && board.max_files > 0
        ? `<label class="brick-field">${escapeHtml(t("write.files"))} <small>${escapeHtml(t("write.filesMax", { n: board.max_files }))}</small>
      <input type="file" name="files" multiple />
    </label>`
        : ""
    }

    ${ctx.user ? "" : captchaField()}

    <div class="brick-write-options">
      ${board.allow_secret ? `<label><input type="checkbox" name="isSecret"${editing?.is_secret ? " checked" : ""} /> ${escapeHtml(t("write.secret"))}</label>` : ""}
      ${hasRole(ctx.user, "manager") ? `<label><input type="checkbox" name="isNotice" /> ${escapeHtml(t("write.notice"))}</label>` : ""}
    </div>

    <p class="brick-write-msg" role="status"></p>
    <p class="brick-draft-note" data-draft-note hidden>${escapeHtml(t("write.draftRestored"))} <button type="button" data-draft-discard>${escapeHtml(t("write.draftDiscard"))}</button></p>
    <div class="brick-write-actions">
      <button type="submit" class="brick-primary">${escapeHtml(editing ? t("write.submitEdit") : t("common.submit"))}</button>
      <a href="${base}">${escapeHtml(t("common.cancel"))}</a>
    </div>
  </form>
</div>`;
}
