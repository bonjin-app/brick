import { sql } from "drizzle-orm";
import type { PluginContext } from "@brick/plugin-sdk";
import { escapeHtml, siteDateParts } from "@brick/plugin-sdk";
import type { Db } from "./types.js";
import { t } from "./i18n.js";
import { renderPager } from "./blocks.js";

type Block = Parameters<PluginContext["registerBlock"]>[0];

/**
 * 후기 모아보기 · 상품 문의 모아보기 — 영카트의 `shop/itemuselist.php` · `shop/itemqalist.php`.
 *
 * 후기와 문의는 **상품 상세 안에서만** 보였다. 한국 쇼핑몰의 머리 메뉴에는 거의 언제나 "REVIEW" 와 "Q&A" 가 있다 —
 * 처음 온 손님은 상품을 고르기 전에 "여기서 산 사람들이 뭐라고 하나" 를 먼저 보고, 문의 게시판은 "답을 제때 주는
 * 가게인가" 를 보여 준다. 영카트에서 옮겨 온 운영자는 메뉴의 그 자리가 비어 있게 된다.
 *
 * 둘 다 서버가 그린다. 후기는 공개된 것뿐이라 누가 보든 같고(손님 화면 캐시에 올라가도 된다), 문의는 비밀 문의를
 * 작성자에게만 여는데 — 로그인한 사람의 화면은 렌더 캐시에 올리지 않으므로 섞이지 않는다.
 *
 * 무엇을 빼는가 (상품 목록과 같은 기준이어야 한다 — 목록에 없는 상품이 후기로 드러나면 안 된다):
 *   - 판매 중 · 품절이 아닌 상품(숨김 · 판매 중지)의 후기와 문의.
 *   - **성인 상품**. 목록도 사진 대신 19 표시를 내는 상품이다 — 후기 사진과 글이 그 상품을 그대로 보여 준다.
 *     나이를 확인한 회원에게만 여는 것은 하지 않았다: 한 화면에 섞으면 손님 화면 캐시를 나눠야 한다.
 */
export function registerReviewBoard(ctx: PluginContext, db: Db): { reviewsBlock: Block; qnaBlock: Block } {
  const LISTED = sql`p.status IN ('selling', 'soldout') AND p.adult_only = false`;
  const SIZE = 20;

  const like = (q: string) => `%${q.replace(/[%_\\]/g, (c) => `\\${c}`)}%`;
  const day = (v: unknown) => {
    const p = siteDateParts(new Date(String(v)));
    return `${p.year}.${p.month}.${p.day}`;
  };
  const stars = (n: number) => "★★★★★".slice(0, n) + "☆☆☆☆☆".slice(0, 5 - n);
  const pageOf = (v: unknown) => Math.min(1000, Math.max(1, Math.floor(Number(v)) || 1));
  /** 현재 조건을 지키며 한 값만 바꾼 주소 — 빈 값은 빼서 주소를 짧게 둔다 */
  const linkTo = (path: string, base: Record<string, string>, change: Record<string, string | null>) => {
    const qs = new URLSearchParams();
    for (const [k, v] of Object.entries({ ...base, ...change })) if (v) qs.set(k, v);
    const s = qs.toString();
    return s ? `${path}?${s}` : path;
  };
  const productCell = (r: Record<string, unknown>) => {
    const href = `/shop/${encodeURIComponent(String(r.slug))}`;
    const img = r.image_url
      ? `<img src="${escapeHtml(String(r.image_url))}" alt="" loading="lazy" decoding="async" />`
      : `<span class="brick-noimg">${escapeHtml(t("common.noImage"))}</span>`;
    return `<a class="brick-rb-product" href="${escapeHtml(href)}"><span class="brick-rb-thumb">${img}</span><span class="brick-rb-pname">${escapeHtml(String(r.name))}</span></a>`;
  };

  // ── 후기 모아보기 ─────────────────────────────────
  const reviewsBlock: Block = {
    name: "review-board",
    displayName: "후기 모아보기",
    render: async (_props, blockCtx) => {
      blockCtx.setSeo?.({ title: t("rb.reviewsTitle") });
      const query = blockCtx.query ?? {};
      const photo = query.photo === "1";
      const sort = query.sort === "high" || query.sort === "low" ? query.sort : "";
      const q = String(query.q ?? "").trim().slice(0, 50);
      const page = pageOf(query.page);
      const state = { photo: photo ? "1" : "", sort, q };
      const link = (change: Record<string, string | null>) => linkTo("/shop/reviews", state, { page: null, ...change });

      const photoCond = photo ? sql` AND jsonb_array_length(r.images) > 0` : sql.empty();
      const qCond = q ? sql` AND (p.name ILIKE ${like(q)} OR r.content ILIKE ${like(q)})` : sql.empty();
      // 같은 별점 안에서 순서가 정해지지 않으면 쪽을 넘길 때 같은 후기가 두 번 보인다 — 최신순을 뒤에 붙인다
      const order =
        sort === "high" ? sql`r.rating DESC, r.created_at DESC, r.id DESC`
        : sort === "low" ? sql`r.rating ASC, r.created_at DESC, r.id DESC`
        : sql`r.created_at DESC, r.id DESC`;
      const where = sql`r.is_visible = true AND ${LISTED}`;

      const [items, total, summary] = await Promise.all([
        db.execute(sql`
          SELECT r.id, r.author_name, r.rating, r.content, r.images, r.admin_reply, r.created_at,
                 (r.order_no IS NOT NULL) AS verified,
                 p.slug, p.name, coalesce(p.thumb_url, p.image_url) AS image_url
          FROM shop_reviews r JOIN shop_products p ON p.id = r.product_id
          WHERE ${where}${photoCond}${qCond}
          ORDER BY ${order} LIMIT ${SIZE} OFFSET ${(page - 1) * SIZE}
        `).then((r) => r.rows),
        db.execute(sql`
          SELECT count(*) AS n FROM shop_reviews r JOIN shop_products p ON p.id = r.product_id
          WHERE ${where}${photoCond}${qCond}
        `).then((r) => Number(r.rows[0]?.n ?? 0)),
        // 머리의 숫자는 거르기와 상관없이 전체 — 사진 후기 수도 함께 센다(스위치를 켜도 사라지지 않게)
        db.execute(sql`
          SELECT count(*) AS n, coalesce(avg(r.rating), 0) AS avg,
                 count(*) FILTER (WHERE jsonb_array_length(r.images) > 0) AS photos
          FROM shop_reviews r JOIN shop_products p ON p.id = r.product_id
          WHERE ${where}
        `).then((r) => r.rows[0] ?? {}),
      ]);

      const all = Number(summary.n ?? 0);
      const avg = Math.round(Number(summary.avg ?? 0) * 10) / 10;
      const photos = Number(summary.photos ?? 0);
      const head = all > 0
        ? `<div class="brick-rb-summary"><strong>${avg.toFixed(1)}</strong><span class="brick-stars" aria-label="${escapeHtml(t("reviews.avgAria", { n: avg }))}">${stars(Math.round(avg))}</span><small>${escapeHtml(t("reviews.count", { n: all }))}</small></div>`
        : "";
      const tab = (label: string, on: boolean, href: string) =>
        `<a href="${escapeHtml(href)}"${on ? ' class="is-on" aria-current="true"' : ""}>${escapeHtml(label)}</a>`;
      const tools = all > 0
        ? `<div class="brick-rb-tools">
  <nav class="brick-rb-tabs">${tab(t("rb.all"), !photo, link({ photo: null }))}${photos > 0 || photo ? tab(t("rb.photoOnly", { n: photos }), photo, link({ photo: "1" })) : ""}</nav>
  <nav class="brick-rb-tabs">${tab(t("reviews.sortRecent"), !sort, link({ sort: null }))}${tab(t("reviews.sortHigh"), sort === "high", link({ sort: "high" }))}${tab(t("reviews.sortLow"), sort === "low", link({ sort: "low" }))}</nav>
  <form class="brick-rb-search" action="/shop/reviews" method="get" role="search">
    ${photo ? '<input type="hidden" name="photo" value="1" />' : ""}${sort ? `<input type="hidden" name="sort" value="${escapeHtml(sort)}" />` : ""}
    <input type="search" name="q" value="${escapeHtml(q)}" placeholder="${escapeHtml(t("rb.searchReviews"))}" aria-label="${escapeHtml(t("rb.searchReviews"))}" maxlength="50" />
    <button type="submit">${escapeHtml(t("rb.search"))}</button>
  </form>
</div>`
        : "";

      const list = items.length
        ? `<ul class="brick-rb-list">
${items.map((r) => {
  const imgs = (Array.isArray(r.images) ? r.images : []).slice(0, 4)
    .map((u) => `<img src="${escapeHtml(String(u))}" alt="" loading="lazy" decoding="async" />`).join("");
  const text = String(r.content ?? "");
  const cut = text.length > 220 ? `${text.slice(0, 220)}…` : text;
  return `  <li class="brick-rb-item">
    ${productCell(r)}
    <div class="brick-rb-body">
      <div class="brick-rb-meta"><span class="brick-stars" aria-label="${escapeHtml(t("rb.ratingAria", { n: Number(r.rating) }))}">${stars(Number(r.rating))}</span>${r.verified ? `<span class="brick-verified">${escapeHtml(t("reviews.verified"))}</span>` : ""}<span>${escapeHtml(String(r.author_name))}</span><span>${day(r.created_at)}</span></div>
      <p class="brick-rb-text">${escapeHtml(cut)}</p>
      ${imgs ? `<div class="brick-rb-photos">${imgs}</div>` : ""}
      ${r.admin_reply ? `<div class="brick-rb-reply"><b>${escapeHtml(t("rb.sellerReply"))}</b> ${escapeHtml(String(r.admin_reply).slice(0, 200))}</div>` : ""}
    </div>
  </li>`;
}).join("\n")}
</ul>`
        : `<p class="brick-shop-empty">${escapeHtml(q || photo ? t("rb.emptyFiltered") : t("rb.emptyReviews"))}</p>`;
      const pages = Math.max(1, Math.ceil(total / SIZE));
      const pager = pages > 1 ? renderPager(Math.min(page, pages), pages, (n) => link({ page: n === 1 ? null : String(n) })) : "";
      return `<div class="brick-rb" id="brick-review-board">${head}${tools}${list}${pager}</div>${RB_CSS}`;
    },
  };
  ctx.registerBlock(reviewsBlock);
  ctx.registerScreen({ path: "shop/reviews", title: "상품 후기", block: "review-board" });

  // ── 상품 문의 모아보기 ─────────────────────────────
  const qnaBlock: Block = {
    name: "qna-board",
    displayName: "상품 문의 모아보기",
    render: async (_props, blockCtx) => {
      blockCtx.setSeo?.({ title: t("rb.qnaTitle") });
      const query = blockCtx.query ?? {};
      const viewer = blockCtx.user;
      const manager = viewer?.role === "admin" || viewer?.role === "manager";
      const status = query.status === "answered" || query.status === "open" ? query.status : "";
      const mine = Boolean(viewer) && query.mine === "1";
      const q = String(query.q ?? "").trim().slice(0, 50);
      const page = pageOf(query.page);
      const state = { status, mine: mine ? "1" : "", q };
      const link = (change: Record<string, string | null>) => linkTo("/shop/qna", state, { page: null, ...change });

      /** 이 사람이 내용을 볼 수 있는 문의 — 상품 상세의 문의 목록과 같은 규칙 */
      const readable = manager
        ? sql`TRUE`
        : viewer ? sql`(q.is_secret = false OR q.user_id = ${viewer.id}::uuid)` : sql`q.is_secret = false`;
      const statusCond = status ? sql` AND q.status = ${status}` : sql.empty();
      const mineCond = mine && viewer ? sql` AND q.user_id = ${viewer.id}::uuid` : sql.empty();
      /*
       * 검색은 **읽을 수 있는 문의 안에서만** 한다. 비밀 문의의 제목은 가려도, 그 낱말로 찾았을 때 줄이 하나 나오면
       * "누군가 그 말을 썼다" 가 새어 나간다(주소 · 전화번호의 일부를 넣어 보는 식으로).
       */
      const qCond = q
        ? sql` AND ${readable} AND (p.name ILIKE ${like(q)} OR q.title ILIKE ${like(q)} OR q.content ILIKE ${like(q)})`
        : sql.empty();
      const where = sql`${LISTED}${statusCond}${mineCond}${qCond}`;

      const [items, total] = await Promise.all([
        db.execute(sql`
          SELECT q.id, q.author_name, q.title, q.content, q.status, q.admin_reply, q.admin_replied_at, q.created_at,
                 q.is_secret, (${readable}) AS readable,
                 p.slug, p.name, coalesce(p.thumb_url, p.image_url) AS image_url
          FROM shop_inquiries q JOIN shop_products p ON p.id = q.product_id
          WHERE ${where}
          ORDER BY q.created_at DESC, q.id DESC LIMIT ${SIZE} OFFSET ${(page - 1) * SIZE}
        `).then((r) => r.rows),
        db.execute(sql`
          SELECT count(*) AS n FROM shop_inquiries q JOIN shop_products p ON p.id = q.product_id WHERE ${where}
        `).then((r) => Number(r.rows[0]?.n ?? 0)),
      ]);

      const tab = (label: string, on: boolean, href: string) =>
        `<a href="${escapeHtml(href)}"${on ? ' class="is-on" aria-current="true"' : ""}>${escapeHtml(label)}</a>`;
      const tools = `<div class="brick-rb-tools">
  <nav class="brick-rb-tabs">${tab(t("rb.all"), !status, link({ status: null }))}${tab(t("rb.answered"), status === "answered", link({ status: "answered" }))}${tab(t("rb.waiting"), status === "open", link({ status: "open" }))}${viewer ? tab(t("rb.mine"), mine, link({ mine: mine ? null : "1" })) : ""}</nav>
  <form class="brick-rb-search" action="/shop/qna" method="get" role="search">
    ${status ? `<input type="hidden" name="status" value="${escapeHtml(status)}" />` : ""}${mine ? '<input type="hidden" name="mine" value="1" />' : ""}
    <input type="search" name="q" value="${escapeHtml(q)}" placeholder="${escapeHtml(t("rb.searchQna"))}" aria-label="${escapeHtml(t("rb.searchQna"))}" maxlength="50" />
    <button type="submit">${escapeHtml(t("rb.search"))}</button>
  </form>
</div>`;

      const badge = (s: unknown) =>
        s === "answered"
          ? `<span class="brick-rb-status is-done">${escapeHtml(t("rb.answered"))}</span>`
          : `<span class="brick-rb-status">${escapeHtml(t("rb.waiting"))}</span>`;
      const list = items.length
        ? `<ul class="brick-rb-list brick-qna-list">
${items.map((r) => {
  const lock = r.is_secret ? `<span class="brick-lock" title="${escapeHtml(t("inquiries.secret"))}">&#128274;</span> ` : "";
  const meta = `<div class="brick-rb-meta">${badge(r.status)}<span>${escapeHtml(String(r.author_name))}</span><span>${day(r.created_at)}</span></div>`;
  // 비밀 문의 — 제목 · 내용 · 답변을 서버가 아예 싣지 않는다(화면에서 가리는 것이 아니다)
  if (r.readable !== true) {
    return `  <li class="brick-rb-item">${productCell(r)}<div class="brick-rb-body"><p class="brick-qna-title is-secret">${lock}${escapeHtml(t("rb.secret"))}</p>${meta}</div></li>`;
  }
  return `  <li class="brick-rb-item">${productCell(r)}<div class="brick-rb-body">
    <details class="brick-qna-item"><summary class="brick-qna-title">${lock}${escapeHtml(String(r.title))}</summary>
      <p class="brick-rb-text">${escapeHtml(String(r.content ?? ""))}</p>
      ${r.admin_reply ? `<div class="brick-rb-reply"><b>${escapeHtml(t("rb.sellerReply"))}</b> ${escapeHtml(String(r.admin_reply))}</div>` : ""}
    </details>
    ${meta}
  </div></li>`;
}).join("\n")}
</ul>`
        : `<p class="brick-shop-empty">${escapeHtml(q || status || mine ? t("rb.emptyFiltered") : t("rb.emptyQna"))}</p>`;
      const pages = Math.max(1, Math.ceil(total / SIZE));
      const pager = pages > 1 ? renderPager(Math.min(page, pages), pages, (n) => link({ page: n === 1 ? null : String(n) })) : "";
      return `<div class="brick-rb" id="brick-qna-board"><p class="brick-rb-lead">${escapeHtml(t("rb.qnaLead"))}</p>${tools}${list}${pager}</div>${RB_CSS}`;
    },
  };
  ctx.registerBlock(qnaBlock);
  ctx.registerScreen({ path: "shop/qna", title: "상품 문의", block: "qna-board" });

  return { reviewsBlock, qnaBlock };
}

const RB_CSS = `<style>
.brick-rb-summary{display:flex;align-items:center;gap:10px;margin:0 0 16px}
.brick-rb-summary strong{font-size:28px;line-height:1}
.brick-rb-summary small{color:var(--color-muted, #6c6c7a)}
.brick-rb .brick-stars{color:var(--color-warning, #96610a);letter-spacing:1px}
.brick-rb-lead{margin:0 0 14px;color:var(--color-muted, #6c6c7a);font-size:14px}
.brick-rb-tools{display:flex;flex-wrap:wrap;gap:10px 16px;align-items:center;margin:0 0 12px}
.brick-rb-tabs{display:flex;gap:4px;flex-wrap:wrap}
.brick-rb-tabs a{padding:6px 12px;border:1px solid var(--color-line, #e4e4ea);border-radius:999px;font-size:13.5px;text-decoration:none;color:var(--color-text-soft, #45454f)}
.brick-rb-tabs a.is-on{border-color:var(--color-primary, #d0402c);color:var(--color-primary, #d0402c);font-weight:700}
.brick-rb-search{display:flex;gap:6px;margin-left:auto}
.brick-rb-search input{min-width:0;width:200px;padding:7px 10px;border:1px solid var(--color-line, #e4e4ea);border-radius:var(--radius, 8px);font:inherit}
.brick-rb-search button{padding:7px 14px;border:1px solid var(--color-line, #e4e4ea);border-radius:var(--radius, 8px);background:none;font:inherit;cursor:pointer}
.brick-rb-list{list-style:none;margin:0;padding:0;border-top:1px solid var(--color-line, #e4e4ea)}
.brick-rb-item{display:grid;grid-template-columns:180px 1fr;gap:18px;padding:18px 0;border-bottom:1px solid var(--color-line, #e4e4ea)}
.brick-rb-product{display:flex;gap:10px;align-items:flex-start;text-decoration:none;color:inherit;font-size:13.5px}
.brick-rb-thumb{flex:none;width:64px;height:64px;border-radius:var(--radius, 8px);overflow:hidden;background:var(--color-bg-soft, #f6f6f9);display:flex;align-items:center;justify-content:center;font-size:11px;color:var(--color-muted, #6c6c7a)}
.brick-rb-thumb img{width:100%;height:100%;object-fit:cover}
.brick-rb-pname{overflow:hidden;display:-webkit-box;-webkit-line-clamp:3;-webkit-box-orient:vertical}
.brick-rb-meta{display:flex;flex-wrap:wrap;gap:4px 10px;align-items:center;font-size:13px;color:var(--color-muted, #6c6c7a)}
.brick-rb-text{margin:8px 0 0;white-space:pre-line;line-height:1.6;word-break:break-word}
.brick-rb-photos{display:flex;gap:6px;margin-top:10px;flex-wrap:wrap}
.brick-rb-photos img{width:84px;height:84px;object-fit:cover;border-radius:var(--radius, 8px)}
.brick-rb-reply{margin-top:10px;padding:10px 12px;background:var(--color-bg-soft, #f6f6f9);border-radius:var(--radius, 8px);font-size:14px;white-space:pre-line}
.brick-qna-title{margin:0 0 6px;font-weight:600;cursor:pointer}
.brick-qna-title.is-secret{color:var(--color-muted, #6c6c7a);font-weight:400;cursor:default}
.brick-qna-item[open] .brick-qna-title{margin-bottom:0}
.brick-qna-item + .brick-rb-meta{margin-top:6px}
.brick-rb .brick-verified{font-size:11px;padding:2px 7px;border-radius:var(--radius-lg, 10px);background:color-mix(in srgb, var(--color-success, #11795a) 14%, transparent);color:var(--color-success, #11795a);font-weight:700}
.brick-rb-status{padding:1px 8px;border-radius:999px;font-size:12px;border:1px solid var(--color-line, #e4e4ea)}
.brick-rb-status.is-done{border-color:var(--color-success, #11795a);color:var(--color-success, #11795a)}
@media (max-width:640px){.brick-rb-item{grid-template-columns:1fr;gap:10px}.brick-rb-search{margin-left:0;width:100%}.brick-rb-search input{flex:1;width:auto}}
</style>`;
