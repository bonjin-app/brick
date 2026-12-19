import { infoNoticeHtml } from "./info-notice.js";
import { pointMode, previewProductEarn } from "./product-point.js";
import { couponExcludedSql } from "./coupon-exclusion.js";
import { hasOwnShipping, parseShippingSteps, productShipping, type ProductShipping } from "./shipping.js";
import { sql } from "drizzle-orm";
import { CAPTCHA_WIDGET_CSS, CAPTCHA_WIDGET_JS, STACK_TABLE_CSS, captchaFieldHtml,
         type BlockRenderContext, type PluginContext, publicUrl } from "@brick/plugin-sdk";
import { escapeHtml, won, type Db, type ShopSettings } from "./types.js";
import { bindI18n, t, moneyFnScript, localeTag } from "./i18n.js";
import { reviewSection } from "./reviews-view.js";
import { DETAIL_EXTRAS_CSS, DETAIL_EXTRAS_SCRIPT, breadcrumbHtml, categoryTrail, purchaseGuideHtml, sectionNavHtml } from "./detail-extras.js";
import { RELATED_LIMIT, listRelated, type RelatedProduct } from "./related.js";
import { activeCollections, viewCollection } from "./collections.js";
import { registerCheckoutView } from "./checkout-view.js";
import { registerOrdersView } from "./orders-view.js";
import type { PointsPort } from "./orders.js";
import { registerWishlistView } from "./wishlist-view.js";
import { registerCouponsView } from "./coupons-view.js";
import { registerRestockView } from "./restock-view.js";
import { registerCardsView } from "./cards-view.js";
import { registerSubscriptionsView } from "./subscriptions-view.js";
import { registerSubscribeView, intervalLabel } from "./subscribe-view.js";
import { registerAddressesView } from "./addresses-view.js";
import { registerHomeBlocks } from "./home-blocks.js";

/**
 * 스토어프론트 블록.
 *
 * 모두 서버 렌더(HTML 문자열)이므로 검색엔진이 상품을 그대로 읽는다 —
 * 커머스에서 SEO는 매출과 직결된다.
 * 장바구니 담기 같은 상호작용은 인라인 스크립트로 처리한다
 * (테마가 빌드를 타지 않으므로 프레임워크에 의존하지 않는다).
 */
export function registerStorefrontBlocks(
  ctx: PluginContext,
  db: Db,
  settings: () => Promise<ShopSettings>,
  extra: {
    zoneBlock?: Parameters<PluginContext["registerBlock"]>[0];
    reviewsBlock?: Parameters<PluginContext["registerBlock"]>[0];
    qnaBlock?: Parameters<PluginContext["registerBlock"]>[0];
  } = {},
): void {
  bindI18n(ctx);

  /** 성인 상품 안내 — 비회원은 로그인부터, 회원은 본인인증으로, 인증했는데 미성년이면 그렇다고 */
  const adultGate = (back: string, loggedIn: boolean, verified: boolean): string => {
    const verifyUrl = ctx.identity.url(back);
    const action = !loggedIn
      ? `<a class="brick-primary" href="/login?next=${encodeURIComponent(verifyUrl)}">${escapeHtml(t("adult.gateLogin"))}</a>`
      : verified
        ? `<p class="brick-adult-minor">${escapeHtml(t("adult.gateMinor"))}</p>`
        : `<a class="brick-primary" href="${escapeHtml(verifyUrl)}">${escapeHtml(t("adult.gateVerify"))}</a>`;
    return `<div class="brick-adult-gate">
  ${adultMark()}
  <h1>${escapeHtml(t("adult.gateTitle"))}</h1>
  <p>${escapeHtml(t("adult.gateBody"))}</p>
  ${action}
</div>${SHOP_CARD_CSS}`;
  };

  // ── 상품 목록 ─────────────────────────────────────
  const productListBlock: Parameters<PluginContext["registerBlock"]>[0] = {
    name: "product-list",
    displayName: "상품 목록",
    propsSchema: {
      type: "object",
      properties: {
        category: { type: "string", title: "분류 slug (비우면 전체)" },
        limit: { type: "number", title: "표시 개수", default: 8 },
        columns: { type: "number", title: "열 수", default: 4 },
        sort: { type: "string", title: "정렬 (recent | popular | price_asc | price_desc)", default: "recent" },
        title: { type: "string", title: "제목 (비우면 표시 안 함)" },
        subtitle: { type: "string", title: "제목 아래 한 줄 (선택)" },
        moreUrl: { type: "string", title: "전체보기 링크 (선택, 예: /shop?sort=popular)" },
        sortable: { type: "boolean", title: "손님이 정렬을 바꿀 수 있게 (상품 목록 화면용)", default: false },
        paged: { type: "boolean", title: "페이지 나누기 (상품 목록 화면용)", default: false },
        priceFilter: { type: "boolean", title: "가격대로 좁히기 (상품 목록 화면용)", default: false },
        stockFilter: { type: "boolean", title: "품절 제외 토글 (상품 목록 화면용)", default: false },
      },
    },
    render: async (props, blockCtx) => {
      const limit = Math.min(48, Math.max(1, Number(props.limit ?? 8)));
      const columns = Math.min(6, Math.max(1, Number(props.columns ?? 4)));
      const category = String(props.category ?? "");

      /*
       * 정렬 — 운영자가 블록에 고정하거나(홈의 "인기 상품" 섹션), 손님이 고르게 할 수 있다.
       * `sortable` 이 켜져 있으면 **쿼리스트링이 이긴다**: 홈의 진열 섹션은 운영자가 정한 순서를
       * 지켜야 하고(그 자리에서 정렬을 바꿀 이유가 없다), 상품 목록 화면은 손님이 고르는 것이 맞다.
       */
      const SORTS = ["recent", "popular", "price_asc", "price_desc"] as const;
      const asked = String(blockCtx?.query?.sort ?? "");
      const sortable = props.sortable === true;
      const sort = sortable && (SORTS as readonly string[]).includes(asked) ? asked : String(props.sort ?? "recent");
      const order =
        sort === "popular" ? sql`p.sold_count DESC, p.created_at DESC`
        : sort === "price_asc" ? sql`p.price ASC`
        : sort === "price_desc" ? sql`p.price DESC`
        : sql`p.sort_order, p.created_at DESC`;

      /*
       * 가격대 좁히기 — `?min=&max=` 로 표현한다.
       *
       * 상한은 **미만**(<)이다. 가격대 버튼의 문구("30,000원 미만")와 실제 결과가 어긋나면
       * 개수와 목록이 서로 다른 말을 하게 되므로, 경계 하나를 두 곳에서 같은 뜻으로 쓴다.
       */
      const priceFilter = props.priceFilter === true;
      const askedNum = (v: unknown): number | null => {
        const n = Math.floor(Number(v));
        return Number.isFinite(n) && n >= 0 && String(v ?? "") !== "" ? n : null;
      };
      const qMin = (priceFilter ? askedNum(blockCtx?.query?.min) : null) ?? 0;
      const qMaxRaw = priceFilter ? askedNum(blockCtx?.query?.max) : null;
      // 뒤집힌 범위(min>max)는 결과가 항상 비므로 상한을 버린다 — 주소를 손으로 고친 경우
      const qMax = qMaxRaw !== null && qMaxRaw > qMin ? qMaxRaw : null;
      const priceCond =
        qMax !== null ? sql` AND p.price >= ${qMin} AND p.price < ${qMax}`
        : qMin > 0 ? sql` AND p.price >= ${qMin}`
        : sql.empty();

      /*
       * 품절 제외 — 기본은 **보여 주는** 쪽이다.
       *
       * 품절 상품은 진열대에 남겨두는 것이 한국 쇼핑몰의 관례다: 재입고 알림을 받고,
       * 그 물건이 잘 팔린다는 신호가 되고, 검색에서 들어온 주소가 404 가 되지 않는다.
       * 대신 "지금 살 수 있는 것만" 보려는 손님에게 스위치를 준다.
       */
      const stockFilter = props.stockFilter === true;
      const instock = stockFilter && String(blockCtx?.query?.instock ?? "") === "1";
      // 카드에 품절 표시를 붙이는 판단과 같은 식이어야 한다 — 다르면 목록과 카드가 어긋난다
      const SOLDOUT = sql`(p.status = 'soldout' OR (p.stock IS NOT NULL AND p.stock <= 0))`;
      const stockCond = instock ? sql` AND NOT ${SOLDOUT}` : sql.empty();

      /*
       * 정렬 막대 — 링크로 만든다(select + JS 가 아니라).
       *
       * 링크는 검색엔진이 따라가고, 손님이 새 탭으로 열 수 있고, 뒤로 가기가 자연스럽고,
       * 스크립트 없이 동작한다. 쇼핑몰에서 "낮은 가격순"은 공유되는 주소다.
       * 다른 쿼리(분류·페이지)는 유지해야 하므로 현재 쿼리를 복사해 sort 만 바꾼다.
       */
      /** 현재 쿼리를 유지하며 일부만 바꾼 주소 — 정렬 막대와 페이저가 같은 규칙을 쓴다 */
      const linkWith = (changes: Record<string, string | null>): string => {
        const params = new URLSearchParams(Object.entries(blockCtx?.query ?? {}));
        for (const [k, v] of Object.entries(changes)) {
          if (v === null) params.delete(k);
          else params.set(k, v);
        }
        const qs = params.toString();
        return `${shopBaseOf(blockCtx)}${qs ? `?${qs}` : ""}`;
      };

      const sortBar = sortable
        ? `<div class="brick-sort" role="group" aria-label="${escapeHtml(t("sort.label"))}">${SORTS.map((key) => {
            const on = key === sort;
            // 정렬을 바꾸면 1페이지로 — 3페이지에서 정렬만 바꾸면 손님은 엉뚱한 곳에 있다
            return `<a href="${escapeHtml(linkWith({ sort: key, page: null }))}"${
              on ? ' class="is-on" aria-current="true"' : ""
            }>${escapeHtml(t(`sort.${key}`))}</a>`;
          }).join("")}</div>`
        : "";

      /*
       * 페이지 나누기 — 목록 화면에서만 켠다(홈의 진열 섹션은 limit 만큼 보여주고 끝이다).
       *
       * 이것이 없으면 **상품이 limit 를 넘는 순간 나머지를 볼 방법이 없다.** 기본 24 였으니
       * 25번째 상품부터는 사이트에 있어도 손님이 닿을 수 없었다 — 쇼핑몰에서 치명적이다.
       */
      const paged = props.paged === true;
      const page = paged ? Math.max(1, Math.floor(Number(blockCtx?.query?.page ?? 1)) || 1) : 1;

      /*
       * 집합을 두 단계로 나눈다.
       *
       * scopeBase(분류까지만) — 가격대 **눈금**과 품절 상품 유무를 여기서 본다. 눈금이
       *   품절 제외 여부에 따라 움직이면 스위치를 누를 때마다 구간이 바뀌어 손님이 길을 잃고,
       *   품절 유무를 좁힌 집합에서 보면 품절을 제외한 순간 스위치가 사라져 되돌릴 수 없다.
       * scope(+품절 제외) — 구간별 개수와 총 개수. 다른 축의 필터는 반영해야 맞다.
       *
       * 어느 쪽도 **가격대는 넣지 않는다**: 한 구간을 고른 순간 나머지 구간이 모두 0 이 되면
       * 되돌릴 길이 사라진다.
       */
      const scopeBase = sql`
        FROM shop_products p
        LEFT JOIN shop_categories c ON c.id = p.category_id
        WHERE p.status IN ('selling', 'soldout') AND (${category} = '' OR c.slug = ${category})`;
      const scope = sql`${scopeBase}${stockCond}`;

      let bands: PriceBand[] = [];
      let soldoutN = 0;
      if (priceFilter || stockFilter) {
        const { rows: span } = await db.execute(sql`
          SELECT min(p.price)::int AS lo, max(p.price)::int AS hi,
                 count(*) FILTER (WHERE ${SOLDOUT})::int AS soldout ${scopeBase}`);
        soldoutN = Number(span[0]?.soldout ?? 0);
        if (priceFilter) bands = priceBands(Number(span[0]?.lo ?? 0), Number(span[0]?.hi ?? 0));
      }

      let total = 0;
      const bandCounts: number[] = [];
      if (paged || bands.length) {
        const cols = [sql`count(*) FILTER (WHERE true ${priceCond})::int AS n`];
        bands.forEach((b, i) => {
          const cond = b.max === null ? sql`p.price >= ${b.min}` : sql`p.price >= ${b.min} AND p.price < ${b.max}`;
          cols.push(sql`count(*) FILTER (WHERE ${cond})::int AS ${sql.raw(`b${i}`)}`);
        });
        const { rows: aggRows } = await db.execute(sql`SELECT ${sql.join(cols, sql`, `)} ${scope}`);
        const agg = aggRows[0] ?? {};
        total = Number(agg.n ?? 0);
        bands.forEach((_b, i) => bandCounts.push(Number((agg as Record<string, unknown>)[`b${i}`] ?? 0)));
        // 비어 있는 구간은 지운다 — 눌러도 "상품이 없습니다"만 나오는 버튼은 손님을 속인다.
        // 남는 구간에는 개수를 붙인다: 몇 개가 걸릴지 보이면 헛클릭이 줄고, 어느 가격대에
        // 물건이 몰려 있는지가 그 자체로 정보다.
        bands = bands.map((b, i) => ({ ...b, count: bandCounts[i] })).filter((b) => (b.count ?? 0) > 0);
      }

      /*
       * 구간이 하나뿐이면 가격 눈금을 내지 않는다 — 전부 같은 가격대라면 좁힐 것이 없고,
       * 누를 수 있는 버튼이 하나인 필터는 화면만 차지한다.
       */
      const priceGroup = bands.length >= 2
        ? `<span class="brick-filter-label">${escapeHtml(t("filter.price"))}</span>` +
          // "전체"는 구간이 아니라 구간을 지우는 링크다 — 같은 map 에 섞으면 둘 다 어색해진다
          [{ band: null }, ...bands.map((band) => ({ band }))]
            .map(({ band }) => {
              const on = band === null ? qMin === 0 && qMax === null : band.min === qMin && band.max === qMax;
              const href = linkWith({
                min: band === null || band.min === 0 ? null : String(band.min),
                max: band === null || band.max === null ? null : String(band.max),
                page: null,
              });
              const label =
                band === null ? t("filter.all") : `${bandLabel(band)} (${band.count ?? 0})`;
              return `<a href="${escapeHtml(href)}"${on ? ' class="is-on" aria-current="true"' : ""}>${escapeHtml(label)}</a>`;
            })
            .join("")
        : "";

      // 품절이 하나도 없으면 스위치를 내지 않는다 — 아무것도 바꾸지 못하는 스위치다
      const stockToggle = stockFilter && soldoutN > 0
        ? `<a class="brick-filter-toggle${instock ? " is-on" : ""}" aria-pressed="${instock}" ` +
          `href="${escapeHtml(linkWith({ instock: instock ? null : "1", page: null }))}">${escapeHtml(t("filter.instock"))}</a>`
        : "";

      const priceBar = priceGroup || stockToggle
        ? `<div class="brick-filter" role="group" aria-label="${escapeHtml(t("filter.label"))}">${priceGroup}${stockToggle}</div>`
        : "";
      const totalPages = paged ? Math.max(1, Math.ceil(total / limit)) : 1;
      // 없는 페이지를 요청하면 마지막 페이지를 보여준다 — 빈 화면보다 낫다(주소를 손으로 고친 경우)
      const current = Math.min(page, totalPages);

      const { rows } = await db.execute(sql`
        -- 목록은 **썸네일**을 쓴다. 대표 사진(원본)을 64~300px 칸에 그리면 상품 24개가
        -- 깔린 첫 화면이 수 MB 가 된다. 썸네일이 없으면(외부 URL·GIF·SVG) 원본을 쓴다.
        SELECT p.id, p.slug, p.name, p.price, p.list_price, coalesce(p.thumb_url, p.image_url) AS image_url, p.status, p.stock,
               p.review_count, p.rating_sum, p.created_at, p.sold_count, p.adult_only
        FROM shop_products p
        LEFT JOIN shop_categories c ON c.id = p.category_id
        WHERE p.status IN ('selling', 'soldout') AND (${category} = '' OR c.slug = ${category})${priceCond}${stockCond}
        ORDER BY ${order}
        LIMIT ${limit} OFFSET ${(current - 1) * limit}
      `);

      if (!rows.length) {
        // 정렬을 바꿨다가 빈 결과가 나오면 되돌릴 수단이 화면에 있어야 한다 — 막대를 함께 낸다
        return `${props.title ? `<h2 class="brick-shop-heading">${escapeHtml(props.title)}</h2>` : ""}${priceBar}${sortBar}<div class="brick-shop-empty">${escapeHtml(t("list.empty"))}</div>${SHOP_CARD_CSS}${sortBar || priceBar ? SHOP_LIST_CSS : ""}`;
      }

      /*
       * NEW·BEST 뱃지 — 쇼핑몰 진열대의 관례다.
       *
       * NEW 는 최근 14일에 등록된 상품. BEST 는 이 목록에서 가장 많이 팔린 상품 상위 3개인데,
       * **한 개라도 팔린 것만** 붙인다 — 아무도 안 산 상품에 BEST 가 붙으면 손님이 표시를
       * 믿지 않게 된다(그러면 뱃지가 전부 무의미해진다). 기준을 설정으로 열지 않은 이유는
       * 옵션이 늘면 아무도 안 만지고, 이 값이 한국 쇼핑몰의 통념에 가깝기 때문이다.
       */
      const NEW_DAYS = 14;
      const newerThan = Date.now() - NEW_DAYS * 24 * 60 * 60 * 1000;
      const bestSellers = new Set(
        rows
          .filter((p) => Number(p.sold_count) > 0)
          .sort((a, b) => Number(b.sold_count) - Number(a.sold_count))
          .slice(0, 3)
          .map((p) => String(p.slug)),
      );

      const cards = rows.map((p) => {
        const soldout = p.status === "soldout" || (p.stock !== null && Number(p.stock) <= 0);
        const discount =
          p.list_price && Number(p.list_price) > Number(p.price)
            ? Math.round((1 - Number(p.price) / Number(p.list_price)) * 100)
            : 0;
        const isNew = p.created_at ? new Date(String(p.created_at)).getTime() > newerThan : false;
        const isBest = bestSellers.has(String(p.slug));
        // 품절이면 뱃지를 겹치지 않는다 — 품절이 먼저 읽혀야 한다
        const badges = soldout
          ? ""
          : [
              isBest ? `<span class="brick-tag brick-tag-best">${escapeHtml(t("card.best"))}</span>` : "",
              isNew ? `<span class="brick-tag brick-tag-new">${escapeHtml(t("card.new"))}</span>` : "",
              discount ? `<span class="brick-tag brick-tag-sale">${discount}%</span>` : "",
            ].filter(Boolean).join("");
        const card = `
  <a class="brick-product-card${soldout ? " is-soldout" : ""}" href="/shop/${encodeURIComponent(String(p.slug))}">
    <div class="brick-product-thumb">
      ${p.adult_only ? adultMark() : p.image_url ? `<img src="${escapeHtml(p.image_url)}" alt="${escapeHtml(p.name)}" loading="lazy" />` : `<span class="brick-noimg">${escapeHtml(t("common.noImage"))}</span>`}
      ${soldout ? `<span class="brick-badge-soldout">${escapeHtml(t("common.soldout"))}</span>` : ""}
      ${badges ? `<div class="brick-tags">${badges}</div>` : ""}
    </div>
    <div class="brick-product-name">${escapeHtml(p.name)}</div>
    ${Number(p.review_count) > 0 ? `<div class="brick-card-rating"><span class="brick-stars">${"★".repeat(Math.round(Number(p.rating_sum) / Number(p.review_count)))}</span> <span>(${Number(p.review_count)})</span></div>` : ""}
    <div class="brick-product-price">
      ${discount ? `<span class="brick-discount">${discount}%</span>` : ""}
      <strong>${won(Number(p.price))}</strong>
      ${discount ? `<del>${won(Number(p.list_price))}</del>` : ""}
    </div>
  </a>`;
        return productItem(card, String(p.id), String(p.name), Boolean(p.adult_only));
      }).join("");

      /*
       * 홈 진열 섹션의 머리 — 제목 · 한 줄 설명 · "전체보기". 카페24 계열 쇼핑몰에서 손님이 익힌 모양이다:
       * 여덟 개만 보여 주고 끝나면 "더 있나?" 를 물을 곳이 없다. 링크는 사이트 안 경로만 받는다.
       */
      // 공용 주소 규칙(publicUrl — `//`·역슬래시·공백·다른 스킴 거절)을 지난 것 중 **사이트 안 경로**만
      const safeMore = publicUrl(props.moreUrl);
      const moreUrl = safeMore && safeMore.startsWith("/") ? safeMore : "";
      const subtitle = String(props.subtitle ?? "").trim();
      const heading = props.title
        ? `<div class="brick-shop-head"><div><h2 class="brick-shop-heading">${escapeHtml(props.title)}</h2>${subtitle ? `<p class="brick-shop-sub">${escapeHtml(subtitle)}</p>` : ""}</div>${
            moreUrl ? `<a class="brick-shop-more" href="${escapeHtml(moreUrl)}">${escapeHtml(t("list.more"))}<span aria-hidden="true"> →</span></a>` : ""
          }</div>`
        : "";


      // 페이저는 게시판과 같은 프리미티브(.brick-pager)를 쓴다 — 테마가 이미 모양을 갖고 있다
      const pager = paged && totalPages > 1 ? renderPager(current, totalPages, (n) => linkWith({ page: n === 1 ? null : String(n) })) : "";
      const totalNote = paged && total > 0 ? `<span class="brick-shop-total">${escapeHtml(t("list.total", { n: total }))}</span>` : "";

      return `${heading}${priceBar}${totalNote}${sortBar}<div class="brick-product-grid" style="--brick-cols:${columns}">${cards}\n</div>${pager}${SHOP_CARD_CSS}${sortBar || priceBar ? SHOP_LIST_CSS : ""}${cardWishScript()}`;
    },
  };
  ctx.registerBlock(productListBlock);

  // ── 상품 상세 ─────────────────────────────────────
  const productDetailBlock: Parameters<PluginContext["registerBlock"]>[0] = {
    name: "product-detail",
    displayName: "상품 상세",
    propsSchema: {
      type: "object",
      properties: {
        slug: {
          type: "string",
          title: "상품 slug",
          description: "비우면 주소의 마지막 경로를 상품 slug로 사용합니다 (/shop/<slug>)",
        },
      },
    },
    render: async (props, blockCtx) => {
      const slug = String(props.slug ?? props.__pathTail ?? "");
      if (!slug) return `<div class="brick-shop-empty">${escapeHtml(t("detail.pickProduct"))}</div>`;

      const { rows } = await db.execute(sql`
        SELECT id, slug, name, summary, description, image_url, images, price, list_price,
               stock, status, free_shipping, shipping_fee, shipping_free_over, shipping_per_qty, shipping_cod, shipping_choice, buy_min_qty, buy_max_qty,
               point_mode, point_value,
               sub_interval, review_count, rating_sum, inquiry_count, adult_only, category_id, info_notice,
               ${couponExcludedSql} AS coupon_excluded
        FROM shop_products p WHERE slug = ${slug} AND status IN ('selling', 'soldout') LIMIT 1
      `);
      const p = rows[0];
      if (!p) return `<div class="brick-shop-empty">${escapeHtml(t("detail.notFound"))}</div>`;

      /*
       * 성인 상품 — 나이를 확인하기 전에는 사진·설명을 보여주지 않는다(청소년보호법 제16조).
       * 상품명도 제목(검색 결과·공유 미리보기)에 싣지 않는다 — 그 자체가 유해 표현일 수 있다.
       * 비로그인 화면은 캐시되지만 비회원은 언제나 이 안내를 보므로 섞이지 않는다.
       */
      if (p.adult_only) {
        const viewer = blockCtx.user ? await ctx.identity.status(blockCtx.user.id) : null;
        if (!viewer?.adult) {
          blockCtx.setSeo?.({ title: t("adult.gateTitle"), ownHeading: true });
          return adultGate(`/shop/${encodeURIComponent(slug)}`, Boolean(blockCtx.user), Boolean(viewer?.verified));
        }
      }

      /**
       * 이 화면의 제목·설명은 상품이다 — 상품 링크를 공유하면 상품명이 보여야
       * 하고, 검색엔진에 모든 상품이 "쇼핑몰"이라는 같은 제목으로 보이면 안 된다.
       */
      blockCtx.setSeo?.({
        title: String(p.name ?? ""),
        description: String(p.summary ?? p.description ?? "")
          .replace(/<[^>]*>/g, " ")
          .replace(/\s+/g, " ")
          .trim()
          .slice(0, 155),
        // 상품명을 자기 h1 으로 그린다
        ownHeading: true,
        // 공유하면 상품 사진이 떠야 한다 (성인 상품은 위에서 이미 돌려보냈다)
        image: p.image_url ? String(p.image_url) : undefined,
      });

      // 관련 상품 — 실패해도 상품 상세는 떠야 한다.
      // 추천은 부가 기능이고, 이것 때문에 상품을 못 팔면 안 된다.
      let relatedHtml = "";
      try {
        const related = await listRelated(db, String(p.id), RELATED_LIMIT);
        relatedHtml = relatedSection(related);
      } catch {
        relatedHtml = "";
      }

      const { rows: allOptions } = await db.execute(sql`
        SELECT id, name, extra_price, stock, kind FROM shop_product_options
        WHERE product_id = ${String(p.id)}::uuid AND is_active = true ORDER BY sort_order, name
      `);
      // 선택옵션(색상 · 사이즈)은 고르는 칸, 추가옵션(쇼핑백)은 수량 칸 — 섞으면 쇼핑백이 사이즈처럼 상품을 바꾼다
      const options = allOptions.filter((o) => o.kind !== "supply");
      const supplyOptions = allOptions.filter((o) => o.kind === "supply");
      const s = await settings();
      const soldout = p.status === "soldout" || (p.stock !== null && Number(p.stock) <= 0);
      // 경로는 부가 정보다 — 분류를 못 읽어도 상품은 떠야 한다
      const trail = await categoryTrail(db, p.category_id ? String(p.category_id) : null).catch(() => []);
      const shopBase = shopBaseOf(blockCtx);

      // 대표 이미지 + 추가 이미지 = 갤러리. 대표가 목록에 이미 있으면 중복을 걷어낸다
      const extra = Array.isArray(p.images) ? (p.images as string[]).map(String) : [];
      const gallery = [...new Set([p.image_url, ...extra].filter(Boolean) as string[])];
      const reviewCount = Number(p.review_count ?? 0);
      const ratingAvg = reviewCount > 0 ? Number(p.rating_sum) / reviewCount : 0;

      /**
       * 품절 옵션 — 재입고 알림 대상이다.
       *
       * **옵션 하나만 품절인 경우가 대부분이다**("M 사이즈만 품절"). 그때 상품은
       * 여전히 selling 이라 품절 화면이 뜨지 않으므로, 살 수 있는 상품에도
       * 품절 옵션이 있으면 알림 폼을 보여줘야 한다.
       */
      const soldoutOptions = options.filter((o) => o.stock !== null && Number(o.stock) <= 0);

      const optionSelect = options.length
        ? `<label class="brick-field">${escapeHtml(t("detail.option"))}
    <select id="brick-opt">
      ${options.map((o) => {
        const oSoldout = o.stock !== null && Number(o.stock) <= 0;
        const extra = Number(o.extra_price) > 0 ? ` (+${won(Number(o.extra_price))})` : "";
        return `<option value="${escapeHtml(o.id)}" data-extra="${Number(o.extra_price) || 0}"${oSoldout ? " disabled" : ""}>${escapeHtml(o.name)}${extra}${oSoldout ? escapeHtml(t("detail.optionSoldout")) : ""}</option>`;
      }).join("")}
    </select>
  </label>`
        : "";

      /*
       * 추가옵션 (영카트 io_type 1) — 고르지 않아도 된다(0개). 값은 상품가에 더하지 않고 그 금액만이다.
       * 담기는 상품을 먼저 담고 0 보다 큰 줄을 잇달아 담는다(buyScript) — 서버가 상품 없는 추가옵션을 막는다.
       */
      const supplyFieldset = supplyOptions.length
        ? `<fieldset class="brick-supply">
    <legend>${escapeHtml(t("detail.supply"))}</legend>
    ${supplyOptions.map((o, i) => {
      const oSoldout = o.stock !== null && Number(o.stock) <= 0;
      const max = o.stock === null ? 999 : Math.max(0, Math.min(999, Number(o.stock)));
      return `<div class="brick-supply-row">
      <label for="brick-sup-${i}">${escapeHtml(o.name)} <span class="brick-supply-price">${won(Number(o.extra_price) || 0)}</span>${oSoldout ? escapeHtml(t("detail.optionSoldout")) : ""}</label>
      <input id="brick-sup-${i}" type="number" inputmode="numeric" min="0" max="${max}" value="0" data-supply="${escapeHtml(o.id)}" data-price="${Number(o.extra_price) || 0}"${oSoldout ? " disabled" : ""} />
    </div>`;
    }).join("")}
  </fieldset>`
        : "";

      /*
       * 적립 예정 — 포인트 확장이 켜져 있으면 "구매 시 N점" 을 상세의 정보 줄에 둔다(카페24 상세의 "적립금" 줄).
       * 쌓이는 것은 알려 줘야 쓴다 — 주문서에서야 처음 보이면 고르는 데 쓰이지 않는다. 포인트가 없거나
       * 적립률이 0 이면 줄을 내지 않는다. 계산은 포인트 쪽이 한다(적립률을 두 곳에 적지 않는다).
       */
      const points = ctx.useService<PointsPort>("points");
      // 상품별 적립(product-point.ts)이 있으면 그것을 — 포인트 확장이 없으면 쌓을 곳이 없으니 내지 않는다
      const earn = points?.previewEarn
        ? await previewProductEarn(pointMode(p.point_mode), Number(p.point_value ?? 0), Number(p.price), (a) => points.previewEarn!(a))
        : 0;

      // JSON-LD: 검색엔진에 상품 정보를 구조화해 전달 (커머스 SEO)
      const jsonLd = JSON.stringify({
        "@context": "https://schema.org",
        "@type": "Product",
        name: p.name,
        description: p.summary ?? "",
        image: gallery.length ? gallery : undefined,
        offers: {
          "@type": "Offer",
          price: Number(p.price),
          priceCurrency: "KRW",
          availability: soldout ? "https://schema.org/OutOfStock" : "https://schema.org/InStock",
        },
        // 검색 결과에 별점을 노출시킨다 — 후기가 있을 때만 넣어야 유효한 마크업이 된다
        aggregateRating: reviewCount > 0
          ? { "@type": "AggregateRating", ratingValue: Math.round(ratingAvg * 10) / 10, reviewCount }
          : undefined,
      });

      return `
${breadcrumbHtml(shopBase, trail, String(p.name ?? ""))}
<div class="brick-product-detail">
  <div>
    <div class="brick-detail-media">
      ${gallery.length ? `<img id="brick-main-img" src="${escapeHtml(gallery[0])}" alt="${escapeHtml(p.name)}" />` : `<span class="brick-noimg">${escapeHtml(t("common.noImage"))}</span>`}
    </div>
    ${gallery.length > 1 ? `<div class="brick-gallery">${gallery.map((u, i) =>
      `<button type="button" class="${i === 0 ? "is-on" : ""}" data-src="${escapeHtml(u)}" aria-label="${escapeHtml(t("detail.imageN", { n: i + 1 }))}"><img src="${escapeHtml(u)}" alt="" loading="lazy" /></button>`,
    ).join("")}</div>` : ""}
  </div>
  <div class="brick-detail-info">
    <h1>${escapeHtml(p.name)}</h1>
    ${reviewCount > 0 ? `<p class="brick-detail-rating"><span class="brick-stars">${"★".repeat(Math.round(ratingAvg))}${"☆".repeat(5 - Math.round(ratingAvg))}</span> <strong>${ratingAvg.toFixed(1)}</strong> <a href="#brick-reviews">${escapeHtml(t("detail.reviewsLink", { n: reviewCount }))}</a></p>` : ""}
    ${p.summary ? `<p class="brick-detail-summary">${escapeHtml(p.summary)}</p>` : ""}
    <div class="brick-detail-price">
      ${p.list_price && Number(p.list_price) > Number(p.price) ? `<del>${won(Number(p.list_price))}</del>` : ""}
      <strong>${won(Number(p.price))}</strong>
    </div>
    <dl class="brick-detail-meta">
      <dt>${escapeHtml(t("detail.shipping"))}</dt>
      <dd>${shippingDetailHtml(productShipping(p), s)}</dd>
      ${buyQtyNote(p) ? `<dt>${escapeHtml(t("detail.buyQty"))}</dt>
      <dd>${escapeHtml(buyQtyNote(p))}</dd>` : ""}
      ${p.coupon_excluded === true ? `<dt>${escapeHtml(t("detail.coupon"))}</dt>
      <dd class="brick-detail-nocoupon">${escapeHtml(t("detail.noCoupon"))}</dd>` : ""}
      <dt>${escapeHtml(t("detail.stock"))}</dt>
      <dd>${p.stock === null ? escapeHtml(t("detail.canBuy")) : soldout ? escapeHtml(t("common.soldout")) : escapeHtml(t("detail.stockLeft", { n: Number(p.stock) }))}</dd>
      ${earn > 0 ? `<dt>${escapeHtml(t("detail.earn"))}</dt>
      <dd class="brick-detail-earn">${escapeHtml(t("detail.earnValue", { n: earn.toLocaleString(localeTag()) }))}</dd>` : ""}
      ${/*
         정기배송 주기 — 관리자가 상품에 설정한 값이 **상세에 한 글자도 나오지
         않았다.** 정기배송으로 받을 수 있는 상품인지 손님이 알 길이 없었다.
       */ ""}
      ${p.sub_interval ? `<dt>${escapeHtml(t("detail.subInterval"))}</dt>
      <dd>${escapeHtml(intervalLabel(String(p.sub_interval), t))}</dd>` : ""}
    </dl>
    ${/*
       위시리스트 담기.
       **화면이 없어서 아무도 담을 수 없었다** — 목록·삭제 화면과 회원 메뉴 링크는
       있는데 담는 버튼이 어디에도 없어서, 위시리스트는 영원히 "담아둔 상품이
       없습니다" 였다. 품절 상품에도 둔다 — 지금 못 사는 물건이야말로 담아 둔다.
     */ ""}
    <div class="brick-wish-line">
      <button type="button" class="brick-wish-btn" data-wish="${escapeHtml(p.id)}" aria-pressed="false">
        <span class="brick-wish-icon" aria-hidden="true">♡</span>
        <span class="brick-wish-label">${escapeHtml(t("wish.add"))}</span>
      </button>
      <span class="brick-wish-msg" role="status"></span>
    </div>
    ${soldout ? `<div class="brick-soldout-notice">
      <p>${escapeHtml(t("detail.soldoutNotice"))}</p>
      ${restockForm(String(p.slug), soldoutOptions, !blockCtx.user)}
    </div>` : `
    <form class="brick-buy-form" data-product="${escapeHtml(p.id)}" data-price="${Number(p.price) || 0}">
      ${optionSelect}
      ${supplyFieldset}
      ${/*
         수량 −/+ — 폰에서 숫자 칸 하나로는 키보드를 띄워야 두 개를 산다. 상한은 재고(없으면 999).
         칸은 그대로 둔다(직접 쳐도 된다). 단추가 칸의 값을 바꾸면 구매 스크립트가 그 값을 읽는다.
       */ ""}
      <div class="brick-field">
        <label for="brick-qty">${escapeHtml(t("detail.qty"))}</label>
        <div class="brick-qty">
          <button type="button" data-step="-1" aria-label="${escapeHtml(t("qty.less"))}">−</button>
          <input id="brick-qty" type="number" inputmode="numeric" value="${qtyRange(p).min}" min="${qtyRange(p).min}" max="${qtyRange(p).max}" />
          <button type="button" data-step="1" aria-label="${escapeHtml(t("qty.more"))}">+</button>
        </div>
      </div>
      <p class="brick-buy-total">${escapeHtml(t("buy.total"))}<span><strong data-total>${won(Number(p.price))}</strong><span data-total-qty></span></span></p>
      <div class="brick-buy-actions">
        <button type="button" data-act="cart">${escapeHtml(t("detail.cartBtn"))}</button>
        <button type="button" data-act="buy" class="brick-primary">${escapeHtml(t("detail.buyBtn"))}</button>
      </div>
      <p class="brick-buy-msg" role="status"></p>
      ${/*
         모바일 하단 고정 구매 바.
         폼 **안**에 둔다 — 구매 스크립트가 폼 안의 button[data-act] 를 이미 묶으므로
         옵션·수량·오류 처리가 그대로 재사용된다. 밖에 두면 같은 논리를 두 벌 쓰게 되고,
         두 벌은 반드시 어긋난다.
       */ ""}
      <div class="brick-buybar" aria-hidden="true">
        <div class="brick-buybar-info">
          <strong>${won(Number(p.price))}</strong>
          <span class="brick-buybar-msg" role="status"></span>
        </div>
        <button type="button" data-act="cart">${escapeHtml(t("detail.cartBtn"))}</button>
        <button type="button" data-act="buy" class="brick-primary">${escapeHtml(t("detail.buyBtn"))}</button>
      </div>
    </form>`}
    ${/*
       정기배송으로 받기.
       **가입 화면이 없어서** 서버의 가입 라우트도, 관리자가 설정한 배송 주기도
       손님에게 닿지 않았다. 주문 버튼과 나란히 두지 않고 아래에 따로 둔다 —
       정기적으로 돈이 빠져나가는 계약을 "바로 구매" 옆에서 잘못 누르면 안 된다.
     */ ""}
    ${!soldout && p.sub_interval ? `<a class="brick-sub-cta" href="/shop/subscribe/${encodeURIComponent(String(p.slug))}">
      <strong>${escapeHtml(t("detail.subscribe"))}</strong>
      <span>${escapeHtml(t("detail.subscribeHint", { cycle: intervalLabel(String(p.sub_interval), t) }))}</span>
    </a>` : ""}
  </div>
</div>
${sectionNavHtml(reviewCount, Number(p.inquiry_count ?? 0))}
<div id="brick-pd-desc" class="brick-detail-description">${String(p.description ?? "")}</div>
${infoNoticeHtml(p.info_notice, t("detail.infoNotice"))}
${purchaseGuideHtml(s, productShipping(p))}
${
  // 상품은 팔지만 일부 옵션이 품절인 경우 — 가장 흔한 상황이다
  !soldout && soldoutOptions.length
    ? `<div class="brick-partial-soldout">
        <p>${escapeHtml(t("detail.partialSoldout"))}</p>
        ${restockForm(String(p.slug), soldoutOptions, !blockCtx.user)}
      </div>`
    : ""
}
${relatedHtml}
<a id="brick-reviews"></a>
${reviewSection({ id: String(p.id), reviewCount, ratingAvg, inquiryCount: Number(p.inquiry_count ?? 0) })}
<script type="application/ld+json">${jsonLd}</script>
${buyScript(`${shopBase}/cart`)}${DETAIL_EXTRAS_SCRIPT()}${GALLERY_SCRIPT}${restockScript()}${wishButtonScript()}${SHOP_CARD_CSS}${SHOP_DETAIL_CSS}${SHOP_BUY_CSS}${SHOP_QTY_CSS}${DETAIL_EXTRAS_CSS}`;
    },
  };
  ctx.registerBlock(productDetailBlock);

  // ── 스토어프론트 (URL 라우팅) ──────────────────────
  //
  // 'shop' 페이지 하나로 쇼핑몰 전체가 동작한다:
  //   /shop              → 분류 내비 + 상품 목록 (?category= 필터)
  //   /shop/cart         → 장바구니
  //   /shop/event        → 진행 중 기획전 목록
  //   /shop/event/<slug> → 기획전 상세
  //   /shop/<slug>       → 상품 상세
  //
  // 게시판(board 블록)과 같은 방식이다. 이것이 없으면 운영자가 화면마다
  // 페이지를 만들어야 하고, 스타터·메뉴가 가리키는 주소가 404 가 된다.
  ctx.registerBlock({
    name: "storefront",
    displayName: "쇼핑몰 (목록·상세·장바구니·기획전을 URL로 전환)",
    propsSchema: {
      type: "object",
      properties: {
        limit: { type: "number", title: "목록의 상품 수", default: 24 },
        columns: { type: "number", title: "열 수", default: 4 },
      },
    },
    render: async (props, blockCtx) => {
      const tail = String(blockCtx.pathTail ?? "").replace(/^\/+|\/+$/g, "");
      const seg = tail.split("/").filter(Boolean);

      if (!tail) {
        // 목록 — 분류 내비 + 상품 그리드. ?category= 로 좁힌다.
        const category = String(blockCtx.query?.category ?? "");
        const nav = await categoryListBlock.render({ current: category }, blockCtx);
        // 목록 화면에서는 손님이 정렬을 고를 수 있다(홈의 진열 섹션과 달리)
        const list = await productListBlock.render(
          {
            limit: props.limit ?? 24,
            columns: props.columns ?? 4,
            category,
            sortable: true,
            paged: true,
            priceFilter: true,
            stockFilter: true,
          },
          blockCtx,
        );
        /*
         * 넓은 화면에서는 분류를 **왼쪽 레일**로 세운다 — 한국 쇼핑몰의 관례다.
         * 분류가 많아지면 가로 칩은 두세 줄로 접혀 상품을 아래로 밀어내는데,
         * 세로 레일은 몇 개가 되든 상품 격자의 시작 위치가 그대로다.
         * 좁은 화면에서는 레일을 세울 자리가 없으므로 원래의 가로 칩으로 돌아간다.
         *
         * 테마가 아니라 **상점 블록이** 그린다 — 분류는 쇼핑몰의 데이터이고,
         * 테마는 쇼핑몰을 몰라도 된다는 것이 이 저장소의 계약이다.
         */
        if (!nav) return list;
        return `<div class="brick-shop-layout">
  <aside class="brick-shop-rail">
    <h2 class="brick-rail-title">${escapeHtml(t("list.categoryTitle"))}</h2>
    ${nav}
  </aside>
  <div class="brick-shop-body">${list}</div>
</div>${SHOP_LIST_CSS}`;
      }
      /**
       * 화면마다 제목을 선언한다 — 안 하면 라우터 페이지 제목("쇼핑몰")이
       * 장바구니·주문서·주문내역의 문서 제목이 되고, 테마도 그 제목을 h1 으로
       * 그려서 무슨 화면인지 알 수 없다.
       */
      if (seg[0] === "cart") {
        blockCtx.setSeo?.({ title: t("cart.title") });
        return cartBlock.render({}, blockCtx);
      }
      if (seg[0] === "checkout") {
        blockCtx.setSeo?.({ title: t("checkout.title") });
        return checkoutBlock.render({}, blockCtx);
      }
      if (seg[0] === "orders") {
        blockCtx.setSeo?.({ title: seg[1] ? t("orders.detailTitle") : t("orders.title") });
        return ordersBlock.render({ orderNo: seg[1] ?? "" }, blockCtx);
      }
      /*
       * 결제 카드·내 정기배송.
       *
       * **여기에 분기가 없으면 두 화면은 스타터로 만든 사이트에서 통째로
       * 사라진다.** 회원 메뉴가 /shop/cards 를 가리키는데, 스타터가 만든 shop
       * 페이지가 그 주소를 먼저 집어서 "cards" 를 상품 slug 로 읽고 "상품을 찾을
       * 수 없습니다" 를 그렸다 — registerScreen 선언은 페이지가 없을 때만 쓰인다.
       * 스모크가 잡았다.
       */
      if (seg[0] === "addresses") {
        blockCtx.setSeo?.({ title: t("addrs.title") });
        return addressesBlock.render({}, blockCtx);
      }
      if (seg[0] === "cards") {
        blockCtx.setSeo?.({ title: t("cards.title") });
        return cardsBlock.render({}, blockCtx);
      }
      if (seg[0] === "subscriptions") {
        blockCtx.setSeo?.({ title: t("subs.title") });
        return subsBlock.render({}, blockCtx);
      }
      /*
       * 정기배송 신청 — /shop/subscribe/<상품 slug>.
       * 상품이 정해져야 하는 화면이므로 뒤 조각을 상품 slug 로 읽는다.
       */
      if (seg[0] === "subscribe") {
        blockCtx.setSeo?.({ title: t("subs.signupTitle") });
        return subscribeBlock.render({ slug: seg[1] ?? "" }, blockCtx);
      }
      if (seg[0] === "wishlist") {
        blockCtx.setSeo?.({ title: t("wish.title") });
        return wishlistBlock.render({}, blockCtx);
      }
      // 쿠폰존 — 스타터가 만든 shop 페이지가 이 주소를 먼저 집는다(위 cards 의 사정과 같다)
      if (seg[0] === "coupon-zone" && extra.zoneBlock) {
        return extra.zoneBlock.render({}, blockCtx);
      }
      // 후기 · 문의 모아보기 — 같은 사정(스타터의 shop 페이지가 상품 slug 로 읽는다)
      if (seg[0] === "reviews" && extra.reviewsBlock) return extra.reviewsBlock.render({}, blockCtx);
      if (seg[0] === "qna" && extra.qnaBlock) return extra.qnaBlock.render({}, blockCtx);
      if (seg[0] === "coupons") {
        blockCtx.setSeo?.({ title: t("coupons.title") });
        return couponsBlock.render({}, blockCtx);
      }
      /*
       * 재입고 알림 — 목록과 **해지**.
       *
       * 재입고 메일이 보내는 해지 링크가 `/shop/restock/cancel/<토큰>` 인데 이
       * 분기가 없어서 "상품을 찾을 수 없습니다" 로 떨어졌다. 한 번 신청하면
       * 끊을 수 없는 알림이었다.
       */
      if (seg[0] === "restock") {
        return restockBlock.render(
          seg[1] === "cancel" ? { token: seg[2] ?? "" } : { mode: "list" },
          blockCtx,
        );
      }
      if (seg[0] === "event") {
        if (!seg[1]) blockCtx.setSeo?.({ title: t("collection.index") });
        return seg[1] ? renderCollectionPage(seg[1], blockCtx) : renderCollectionIndex();
      }
      // 그 외는 상품 상세 — 상세 블록이 없는 slug 는 "찾을 수 없습니다"를 그린다
      return productDetailBlock.render({ slug: seg[0] }, blockCtx);
    },
  });

  /** 진행 중 기획전 목록 */
  async function renderCollectionIndex(): Promise<string> {
    const items = await activeCollections(db);
    if (!items.length) {
      return `<div class="brick-shop-empty">${escapeHtml(t("collection.empty"))}</div>${SHOP_CARD_CSS}`;
    }
    const cards = items
      .map((c) => `<a class="brick-collection-card" href="/shop/event/${encodeURIComponent(c.slug)}">
  <strong>${escapeHtml(c.title)}</strong>
  ${c.description ? `<p>${escapeHtml(c.description)}</p>` : ""}
  <span>${escapeHtml(t("collection.products", { n: c.productCount }))}${c.endsAt ? escapeHtml(t("collection.until", { date: shortDateLocalized(c.endsAt) })) : ""}</span>
</a>`)
      .join("");
    return `<div class="brick-collection-list"><h1>${escapeHtml(t("collection.index"))}</h1>${cards}</div>${COLLECTION_CSS}${SHOP_CARD_CSS}`;
  }

  /** 기획전 상세 — 종료돼도 404 대신 안내를 보여준다 (공유된 링크로 온 손님) */
  async function renderCollectionPage(slug: string, blockCtx?: BlockRenderContext): Promise<string> {
    const c = await viewCollection(db, slug);
    if (!c) return `<div class="brick-shop-empty">${escapeHtml(t("collection.notFound"))}</div>${SHOP_CARD_CSS}`;

    const notice =
      c.state === "ended" ? `<p class="brick-collection-notice">${escapeHtml(t("collection.ended"))}</p>`
      : c.state === "upcoming" ? `<p class="brick-collection-notice">${escapeHtml(t("collection.upcoming"))}</p>`
      : "";
    const cards = c.products
      .map((p) => productItem(`<a class="brick-product-card" href="/shop/${encodeURIComponent(p.slug)}">
  <span class="brick-product-thumb">${
    p.adultOnly ? adultMark() : p.imageUrl
      ? `<img src="${escapeHtml(p.imageUrl)}" alt="${escapeHtml(p.name)}" loading="lazy" />`
      : `<span class="brick-noimg">${escapeHtml(t("common.noImage"))}</span>`
  }${p.soldout ? `<span class="brick-badge-soldout">${escapeHtml(t("common.soldout"))}</span>` : ""}</span>
  <span class="brick-product-name">${escapeHtml(p.name)}</span>
  <span class="brick-product-price">${
    p.listPrice && p.listPrice > p.price ? `<del>${won(p.listPrice)}</del> ` : ""
  }<strong>${won(p.price)}</strong></span>
</a>`, p.id, p.name, p.adultOnly))
      .join("");
    blockCtx?.setSeo?.({ title: c.title, description: c.description ?? undefined, ownHeading: true });
    return `<div class="brick-collection">
  <h1>${escapeHtml(c.title)}</h1>
  ${c.description ? `<p class="brick-collection-desc">${escapeHtml(c.description)}</p>` : ""}
  ${notice}
  ${c.products.length
    ? `<div class="brick-product-grid" style="--brick-cols:4">${cards}</div>`
    : `<p class="brick-shop-empty">${escapeHtml(t("collection.noProducts"))}</p>`}
</div>${COLLECTION_CSS}${SHOP_CARD_CSS}${c.products.length ? cardWishScript() : ""}`;
  }

  // ── 관련 상품 (독립 블록) ──────────────────────────
  //
  // 상품 상세에 이미 붙지만, 테마가 위치를 직접 정하고 싶을 수 있다
  // (후기 위/아래, 사이드바 등).
  ctx.registerBlock({
    name: "related-products",
    displayName: "관련 상품",
    propsSchema: {
      type: "object",
      properties: {
        slug: { type: "string", title: "상품 slug", description: "비우면 주소의 마지막 경로를 씁니다." },
        limit: { type: "number", title: "표시 개수", default: RELATED_LIMIT },
        title: { type: "string", title: "제목", default: "관련 상품" },
      },
    },
    render: async (props) => {
      const slug = String(props.slug ?? props.__pathTail ?? "");
      if (!slug) return "";
      const { rows } = await db.execute(sql`
        SELECT id FROM shop_products WHERE slug = ${slug} AND status IN ('selling', 'soldout') LIMIT 1
      `);
      if (!rows[0]) return "";
      const limit = Number(props.limit ?? RELATED_LIMIT);
      const related = await listRelated(db, String(rows[0].id), limit);
      // 상세가 아닌 곳(홈·기획전)에 놓여도 카드가 깨지지 않게 자기 몫의 카드 묶음을 싣는다 — 없으면 아무것도 그리지 않는다
      const html = relatedSection(related, props.title ? String(props.title) : undefined);
      return html ? `${html}${SHOP_CARD_CSS}` : "";
    },
  });

  // ── 분류 목록 ─────────────────────────────────────
  const categoryListBlock: Parameters<PluginContext["registerBlock"]>[0] = {
    name: "category-list",
    displayName: "상품 분류 목록",
    render: async (props) => {
      const { rows } = await db.execute(sql`
        SELECT c.slug, c.name,
               (SELECT count(*) FROM shop_products p WHERE p.category_id = c.id AND p.status = 'selling') AS n
        FROM shop_categories c WHERE c.is_visible = true ORDER BY c.sort_order, c.name
      `);
      if (!rows.length) return "";
      /*
       * 지금 보고 있는 분류를 표시한다 — 목록을 좁혀 놓고 어느 분류인지
       * 알 수 없으면 손님은 "왜 상품이 몇 개뿐이지" 라고 생각한다.
       */
      const current = String(props.current ?? "");
      // 링크마다 클래스를 준다 — 테마가 요소(a)가 아니라 클래스로 겨냥해 다시 그릴 수 있게(check-theme-defaults)
      const all = `<a href="/shop" class="brick-cat${current ? "" : ' is-on" aria-current="page'}">${escapeHtml(t("filter.all"))}</a>`;
      const items = rows
        .map((c) => {
          const on = current && current === String(c.slug);
          return `<a href="/shop?category=${encodeURIComponent(String(c.slug))}" class="brick-cat${on ? ' is-on" aria-current="page' : ""}">${escapeHtml(c.name)} <span>${Number(c.n)}</span></a>`;
        })
        .join("");
      return `<nav class="brick-category-list">${all}${items}</nav>${SHOP_CATS_CSS}`;
    },
  };
  ctx.registerBlock(categoryListBlock);

  // ── 장바구니 ──────────────────────────────────────
  const cartBlock: Parameters<PluginContext["registerBlock"]>[0] = {
    name: "cart",
    displayName: "장바구니",
    render: async (_props, blockCtx) => {
      // 장바구니 보관 기간을 켠 가게는 미리 알린다 — 말없이 빠지면 손님은 담은 상품이 사라졌다고 여긴다
      const keep = Number((await settings()).cartKeepDays ?? 0);
      return `
<div class="brick-cart" id="brick-cart">
  <p class="brick-cart-loading">${escapeHtml(t("cart.loading"))}</p>
</div>
${keep > 0 ? `<p class="brick-cart-keep">${escapeHtml(t("cart.keepDays", { days: keep }))}</p>` : ""}
${cartScript(shopBaseOf(blockCtx))}${SHOP_BUY_CSS}${SHOP_CART_CSS}${SHOP_QTY_CSS}`;
    },
  };
  ctx.registerBlock(cartBlock);

  const checkoutBlock = registerCheckoutView(ctx, t, settings);
  const ordersBlock = registerOrdersView(ctx, t);
  const { wishlistBlock } = registerWishlistView(ctx, t);
  const { couponsBlock } = registerCouponsView(ctx, t);
  const { restockBlock } = registerRestockView(ctx, t);
  // 결제 카드(빌링키)·정기배송 — 화면과 회원 메뉴 등록까지 스스로 한다
  const { cardsBlock } = registerCardsView(ctx, t);
  const { subsBlock } = registerSubscriptionsView(ctx, t);
  const { subscribeBlock } = registerSubscribeView(ctx, db, settings, t);
  const { addressesBlock } = registerAddressesView(ctx, settings, t);
  // 홈의 진짜 후기 모음 · 이용 안내의 구매 안내 (home-blocks.ts)
  registerHomeBlocks(ctx, db, settings);

  /*
   * 화면 선언 — 쇼핑몰과 그 안의 회원 화면들.
   *
   * `shop` 을 선언해 두면 **페이지 없이도 쇼핑몰이 돌아간다** (스타터를 쓰지 않고
   * 플러그인만 켠 사이트에서도 장바구니 헤더 링크가 살아 있다). 스타터가 만든
   * shop 페이지가 있으면 그 페이지가 이기고, 결과는 같다 — 같은 블록을 그린다.
   *
   * 회원 화면 셋은 `/account` 의 "내 활동"에 링크로 나온다. 특히 쿠폰함은
   * 생일 쿠폰이 자동으로 들어오는 곳인데 그것을 볼 화면이 없었다.
   */
  ctx.registerScreen({ path: "shop", title: "쇼핑몰", block: "storefront" });
  ctx.registerScreen({ path: "shop/orders", title: "주문 내역", block: "orders", memberMenu: true, order: 10 });
  ctx.registerScreen({ path: "shop/coupons", title: "쿠폰함", block: "my-coupons", memberMenu: true, order: 15 });
  ctx.registerScreen({ path: "shop/wishlist", title: "위시리스트", block: "wishlist", memberMenu: true, order: 25 });
  ctx.registerScreen({ path: "shop/restock", title: "재입고 알림", block: "restock-alerts", memberMenu: true, order: 30 });
}

/**
 * 관련 상품 섹션.
 *
 * 추천이 없으면 **아무것도 내지 않는다.** "관련 상품이 없습니다" 를 띄우면
 * 빈 영역이 상세 페이지를 늘리기만 하고, 새 쇼핑몰에서는 모든 상품에
 * 그것이 붙는다.
 *
 * 함께 구매로 채워진 것에는 표시를 붙이지 않는다 — 손님에게 "이건 자동
 * 추천입니다"는 정보가 아니다. 운영자는 관리 화면에서 구분할 수 있다.
 */
function relatedSection(items: RelatedProduct[], title?: string): string {
  const heading = title ?? t("related.title");
  if (!items.length) return "";
  const cards = items
    .map((r) => {
      const href = `/shop/${encodeURIComponent(r.slug)}`;
      const thumb = r.adultOnly ? adultMark() : r.imageUrl
        ? `<img src="${escapeHtml(r.imageUrl)}" alt="${escapeHtml(r.name)}" loading="lazy" />`
        : `<span class="brick-noimg">${escapeHtml(t("common.noImage"))}</span>`;
      const soldout = r.status === "soldout" ? `<span class="brick-badge-soldout">${escapeHtml(t("common.soldout"))}</span>` : "";
      const list =
        r.listPrice && r.listPrice > r.price
          ? `<del>${won(r.listPrice)}</del> `
          : "";
      return productItem(`<a class="brick-product-card" href="${href}">
  <span class="brick-product-thumb">${thumb}${soldout}</span>
  <span class="brick-product-name">${escapeHtml(r.name)}</span>
  <span class="brick-product-price">${list}<strong>${won(r.price)}</strong></span>
</a>`, r.id, r.name, r.adultOnly);
    })
    .join("");
  return `<section class="brick-related">
  <h2>${escapeHtml(heading)}</h2>
  <div class="brick-product-grid" style="--brick-cols:4">${cards}</div>
</section>${cardWishScript()}`;
}

/**
 * 재입고 알림 신청 폼.
 *
 * 품절 옵션이 여럿이면 고르게 한다. 하나면 숨겨진 값으로 넣는다 — 선택지가
 * 하나뿐인 드롭다운은 누르게 만들 이유가 없다.
 */
function restockForm(
  slug: string,
  soldoutOptions: Array<Record<string, unknown>>,
  isGuest: boolean,
): string {
  const picker =
    soldoutOptions.length > 1
      ? `<label class="brick-field">${escapeHtml(t("restock.soldoutOption"))}
      <select name="optionId">
        ${soldoutOptions
          .map((o) => `<option value="${escapeHtml(o.id)}">${escapeHtml(o.name)}</option>`)
          .join("")}
      </select>
    </label>`
      : soldoutOptions.length === 1
        ? `<input type="hidden" name="optionId" value="${escapeHtml(soldoutOptions[0].id)}" />`
        : "";

  return `<form class="brick-restock-form" data-slug="${escapeHtml(slug)}">
    ${picker}
    <label class="brick-field">${escapeHtml(t("restock.email"))}
      <input type="email" name="email" placeholder="name@example.com" required />
    </label>
    ${isGuest ? captchaFieldHtml({
      label: t("captcha.label"), reload: t("captcha.reload"), placeholder: t("captcha.placeholder"),
    }) : ""}
    <button type="button" data-act="restock">${escapeHtml(t("restock.submit"))}</button>
    <p class="brick-restock-msg" role="status"></p>
    <p class="brick-restock-note">${escapeHtml(t("restock.note"))}</p>
  </form>`;
}

/**
 * 재입고 알림 신청 스크립트.
 *
 * 품절 화면에서만 렌더되므로 항상 붙여도 부담이 없다.
 * 옵션이 있는 상품은 선택된 옵션을 함께 보낸다 — "M 사이즈만 품절"이 대부분이다.
 */
const restockScript = () => `
<script>
${CAPTCHA_WIDGET_JS}
(function () {
  // 폼이 둘일 수 있다 (품절 상품 + 품절 옵션). 각각 붙인다.
  Array.prototype.forEach.call(document.querySelectorAll(".brick-restock-form"), attach);

  function attach(form) {
  var btn = form.querySelector('[data-act="restock"]');
  var msg = form.querySelector(".brick-restock-msg");
  // 이 칸은 성공도 실패도 함께 쓴다 — "이미 신청하셨습니다"가 성공 초록으로 나오고 있었다
  function say(text, bad) { msg.textContent = text; msg.className = bad ? "brick-restock-msg is-error" : "brick-restock-msg"; }
  btn.addEventListener("click", function () {
    var email = form.querySelector('input[name="email"]').value.trim();
    if (!email) { say(${JSON.stringify(t("restock.emailRequired"))}, true); return; }
    // 옵션은 이 폼 안에서 읽는다 — 구매용 드롭다운을 읽으면 다른 옵션이 섞인다
    var opt = form.querySelector('[name="optionId"]');
    var body = { email: email };
    if (opt && opt.value) body.optionId = opt.value;
    // 비회원은 캡차를 함께 보낸다 (칸이 없거나 캡차가 꺼져 있으면 빈 값)
    var cap = window.brickCaptcha.of(form);
    Object.keys(cap.fields).forEach(function (k) { body[k] = cap.fields[k]; });
    btn.disabled = true;
    say(${JSON.stringify(t("restock.submitting"))}, false);
    fetch("/api/plugins/brick-shop/products/" + encodeURIComponent(form.dataset.slug) + "/restock-alert", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify(body),
    })
      .then(function (r) { return r.json().then(function (d) { return { ok: r.ok, d: d }; }); })
      .then(function (res) {
        // 실패 이유를 그대로 보여준다 — "이미 신청했습니다"를 감추면 손님이 계속 누른다
        // 토큰은 1회용이므로 실패하면 새 문제를 받아야 한다
        if (!res.ok) cap.reload();
        say(res.ok
          ? ${JSON.stringify(t("restock.done"))}.split("{email}").join(res.d.email)
          : (res.d.message || ${JSON.stringify(t("restock.fail"))}), !res.ok);
        if (res.ok) form.querySelector('input[name="email"]').value = "";
      })
      .catch(function () { say(${JSON.stringify(t("restock.fail"))}, true); })
      .finally(function () { btn.disabled = false; });
  });
  }
})();
</script>`;

/** 기획전 카드용 짧은 날짜 — 형식도 언어를 따라간다 */
function shortDateLocalized(d: Date | string): string {
  const at = new Date(d);
  return t("date.short", { m: at.getMonth() + 1, d: at.getDate() });
}

const COLLECTION_CSS = `
<style>
.brick-collection-list h1,.brick-collection h1{font-size:24px;letter-spacing:-.5px}
.brick-collection-card{display:block;padding:20px;margin-bottom:12px;border:1px solid var(--color-line,#e4e4ea);border-radius:var(--radius-lg, 12px);text-decoration:none;color:inherit}
.brick-collection-card strong{font-size:17px}
.brick-collection-card p{margin:6px 0 0;color:var(--color-muted, #6c6c7a);font-size:14px}
.brick-collection-card span{display:block;margin-top:8px;color:var(--color-muted, #6c6c7a);font-size:12.5px}
.brick-collection-desc{color:var(--color-text-soft, #45454f)}
.brick-collection-notice{padding:10px 14px;background:var(--color-bg-soft,#f6f6f9);border-radius:var(--radius, 8px);color:var(--color-danger, #c9342f);font-weight:600}
</style>`;

/**
 * 상품 카드의 찜(♡) 단추.
 *
 * 카드(<a>)와 **형제**로 둔다 — <a> 안에 <button> 을 넣으면 잘못된 HTML 이고(눌러도 링크가 따라가고, 키보드 · 스크린리더가 둘을
 * 구별하지 못한다), 그래서 카드를 div.brick-product-item 으로 감싼다. 상태(담겼는지)는 서버 렌더에 넣지 않는다 — 손님용 목록은
 * 캐시되고, 담은 것은 손님마다 다르다. 항상 "담기" 로 그려 두고 스크립트가 한 번에 물어 채운다(SHOP_CARD_SCRIPT).
 */
function wishHeart(name: string): string {
  return `<button type="button" class="brick-heart" aria-pressed="false" data-name="${escapeHtml(name)}" aria-label="${escapeHtml(t("wish.cardAdd", { name }))}"><svg viewBox="0 0 24 24" aria-hidden="true" focusable="false"><path d="M12 20s-7-4.6-7-10a4 4 0 0 1 7-2.6A4 4 0 0 1 19 10c0 5.4-7 10-7 10z"/></svg></button>`;
}

/**
 * 카드 하나 = 링크(<a>) + 찜 단추. **성인 상품에는 단추를 내지 않는다** — 목록이 사진을 19 표시로 가렸는데 찜 목록은 사진을
 * 그대로 그린다(상세는 본인인증 뒤에만 열리므로 거기서만 담을 수 있다).
 */
function productItem(card: string, id: string, name: string, adultOnly: boolean): string {
  return `<div class="brick-product-item" data-product="${escapeHtml(id)}">${card}${adultOnly ? "" : wishHeart(name)}</div>`;
}

/**
 * 성인 상품의 목록 사진 자리 — **누가 보든** 사진 대신 19 표시다.
 *
 * 목록은 비로그인 화면이 캐시되고 여러 블록(목록·관련 상품·기획전)이 같은 카드를 그린다.
 * 보는 사람마다 가르면 캐시가 섞이고 한 곳을 빠뜨리기 쉽다. 사진은 확인을 거친 상세에서 본다.
 */
function adultMark(): string {
  return `<span class="brick-adult-mark" role="img" aria-label="${escapeHtml(t("adult.mark"))}">19</span>`;
}

/* ── 스토어프론트 CSS ────────────────────────────────
   테마가 빌드를 타지 않으므로 블록이 자기 스타일을 함께 낸다.
   CSS 변수는 테마 토큰을 우선 사용해 테마 디자인과 어울리게 한다.

   **쓰는 화면의 묶음만 싣는다.** 한 덩어리(약 22KB)였을 때는 홈의 상품 진열 블록 하나가 상세·장바구니·
   분류 레일·재입고·하단 구매 바 규칙까지 실었다 — 홈 CSS 의 78%. 묶음은 일곱이고 블록이 필요한 것만 낸다:
     CARD   상품 카드·격자·뱃지·가격 · 섹션 머리 · 기획전/관련 상품이 같이 쓴다 (진열·목록·기획전·관련 상품)
     CATS   분류 칩 (분류 목록 블록 — 홈 상단과 목록 화면)
     LIST   목록 화면의 정렬·가격대·품절 필터 · 분류 왼쪽 레일 (목록 화면만)
     DETAIL 상세의 사진·정보·구매 버튼·하단 바 · 위시 · 재입고 · 성인 안내 (상세만)
     BUY    구매 버튼 줄 — 상세와 장바구니(쇼핑 계속하기·주문하기)가 같이 쓴다
     QTY    수량 −/+ — 상세와 장바구니가 같이 쓴다
     CART   장바구니 표·합계·무료배송 (장바구니만)
   같은 페이지에 같은 묶음이 두 번 실려도 페이지를 조립할 때 하나로 합친다(dedupeStyles). 규칙의 순서는 묶음 안에서
   원래 순서를 지킨다 — 묶음 사이에는 같은 요소를 겨냥한 규칙이 없다(화면 8곳 × 3 너비의 계산된 스타일을 나누기 전후로
   비교해 확인했다). 새 규칙은 **그 화면에서만 쓰는 묶음**에 넣는다. */
const SHOP_CARD_CSS = `
<style>
.brick-adult-mark{display:inline-flex;align-items:center;justify-content:center;width:64px;height:64px;border-radius:50%;
  border:4px solid var(--color-danger, #c8322f);color:var(--color-danger, #c8322f);font-weight:800;font-size:26px;
  background:var(--color-bg, #fff);letter-spacing:-.5px}
.brick-adult-gate{max-width:520px;margin:24px auto;text-align:center}
.brick-adult-gate h1{font-size:22px;margin:16px 0 8px}
.brick-adult-gate p{color:var(--color-text-soft, #45454f);line-height:1.6}
.brick-adult-gate .brick-primary{display:inline-flex;align-items:center;min-height:44px;padding:0 22px;margin-top:10px;text-decoration:none}
.brick-adult-minor{font-weight:600;color:var(--color-danger, #c8322f)}

/*
 * 운영자가 적은 글자는 **어디서든 줄바꿈될 수 있어야 한다.**
 *
 * 한국어는 띄어쓰기 없이 길게 이어 쓰는 이름이 흔하다("무료배송빠른발송
 * 국내산프리미엄원두1kg"). 브라우저는 그것을 한 낱말로 보고 자르지 않으므로
 * 폰에서 상품 하나가 격자를 통째로 밀어낸다 — 375px 화면의 문서가 953px
 * (목록)·1349px(상세)로 벌어지는 것을 실측했다. 가로 스크롤이 생기면 그
 * 화면의 다른 것도 전부 어긋난다.
 *
 * keep-all 은 한국어 조판의 기본이고(낱말 중간에서 자르지 않는다), 한 낱말이
 * 줄보다 길 때만 anywhere 가 강제로 끊는다. 게시판은 이미 같은 처리를 하고
 * 있었고 쇼핑몰만 없었다.
 */
.brick-product-name,
.brick-collection h1,
.brick-collection-desc,
.brick-shop-heading { word-break: keep-all; overflow-wrap: anywhere; }

.brick-related{margin:48px 0 0}
.brick-related h2{font-size:19px;margin:0 0 4px;padding-top:24px;border-top:1px solid var(--color-line,#e4e4ea)}
/*
 * 칸은 minmax(0,1fr) — 그냥 1fr 은 "내용의 최소 폭" 아래로 줄지 않는다. 할인율·판매가·정가가 붙은 가격 줄(약 173px)이
 * 폰의 두 칸(각 165px 남짓)을 밀어내 문서가 옆으로 넘쳤다(테마가 칸 간격을 넓히면 바로 드러났다).
 */
.brick-product-grid{display:grid;grid-template-columns:repeat(var(--brick-cols,4),minmax(0,1fr));gap:16px 14px;margin:20px 0}
@media(max-width:1024px){.brick-product-grid{grid-template-columns:repeat(auto-fill,minmax(min(200px,100%),1fr))}}
@media(max-width:640px){.brick-product-grid{grid-template-columns:repeat(2,minmax(0,1fr));gap:14px 10px}}
.brick-product-card{display:block;text-decoration:none;color:inherit}
.brick-product-card:hover .brick-product-name{color:var(--color-primary-text, #b63a2e)}
.brick-product-thumb{position:relative;aspect-ratio:1;background:var(--color-bg-soft, #f6f6f9);border:1px solid var(--color-line, #e4e4ea);border-radius:var(--radius-lg, 14px);overflow:hidden;display:flex;align-items:center;justify-content:center;transition:border-color .16s ease}
.brick-product-card:hover .brick-product-thumb{border-color:var(--color-line-strong, #d0d0d9)}
.brick-product-thumb img{width:100%;height:100%;object-fit:cover;transition:transform .5s cubic-bezier(.2,.7,.2,1)}
.brick-product-card:hover .brick-product-thumb img{transform:scale(1.045)}
@media (prefers-reduced-motion: reduce){.brick-product-thumb img{transition:none}.brick-product-card:hover .brick-product-thumb img{transform:none}}
.brick-shop-head{display:flex;align-items:flex-end;justify-content:space-between;gap:16px;margin:8px 0 0}
.brick-shop-head .brick-shop-heading{margin:0}
.brick-shop-sub{margin:4px 0 0;font-size:15px;color:var(--color-muted, #6c6c7a)}
a.brick-shop-more{flex:none;display:inline-flex;align-items:center;min-height:44px;font-size:13.5px;font-weight:600;color:var(--color-text-soft, #45454f);text-decoration:none;white-space:nowrap}
a.brick-shop-more:hover{color:var(--color-primary-text, #b63a2e)}
.brick-noimg{display:flex;flex-direction:column;align-items:center;gap:8px;color:var(--color-muted, #6c6c7a);font-size:12.5px}
.brick-noimg::before{
  content:"";opacity:.55;width:34px;height:28px;border:2px solid currentColor;border-radius:var(--radius, 4px);
  background:
    radial-gradient(circle at 9px 9px, currentColor 2.5px, transparent 3px),
    linear-gradient(135deg, transparent 55%, currentColor 55%, currentColor 72%, transparent 72%);
}
.brick-shop-total{display:block;margin:12px 0 -4px;font-size:13.5px;color:var(--color-muted, #6c6c7a)}
.brick-tags{position:absolute;top:8px;left:8px;display:flex;flex-wrap:wrap;gap:4px;z-index:1}
.brick-tag{display:inline-flex;align-items:center;height:22px;padding:0 8px;font-size:12px;font-weight:700;letter-spacing:.02em;border-radius:var(--radius, 3px);color:#fff;background:#111318}
.brick-tag-new{background:#1f7a4d}
.brick-tag-best{background:#8a3ab0}
.brick-tag-sale{background:#c8322f}
.brick-badge-soldout{position:absolute;top:8px;left:8px;padding:4px 10px;border-radius:999px;background:rgba(20,20,28,.82);color:#fff;font-size:12px;font-weight:700;line-height:1.4}
.brick-product-card.is-soldout .brick-product-thumb img{opacity:.55}
.brick-product-card.is-soldout .brick-product-name{color:var(--color-muted, #6c6c7a)}
.brick-product-name{margin-top:10px;font-size:15.5px;line-height:1.45}
.brick-product-price{margin-top:5px;display:flex;flex-wrap:wrap;align-items:baseline;gap:2px 6px;font-size:17px;font-weight:700}
.brick-product-price del{color:var(--color-muted, #6c6c7a);font-size:13px;font-weight:400}
.brick-discount{color:var(--color-primary,#d0402c);font-weight:700}
.brick-shop-heading{margin:8px 0 0;font-size:26px}
.brick-shop-empty{padding:40px;text-align:center;color:var(--color-muted, #6c6c7a)}
.brick-card-rating{margin-top:3px;font-size:13px;color:var(--color-muted, #6c6c7a);display:flex;gap:4px;align-items:center}
.brick-stars{color:var(--color-warning, #96610a);letter-spacing:1px}
/* 찜(♡) 단추 — 카드(<a>)와 형제다. 보이는 원은 34px, ::after 가 누를 자리를 44px 로 넓힌다. 담기면 위험색 채움 */
.brick-product-item{position:relative;min-width:0}
.brick-heart{position:absolute;top:9px;right:9px;z-index:2;width:34px;height:34px;margin:0;padding:0;display:grid;place-items:center;border:0;border-radius:50%;background:rgba(255,255,255,.94);color:#45454f;box-shadow:0 1px 6px rgba(0,0,0,.16);cursor:pointer;transition:transform .2s cubic-bezier(.22,.61,.36,1)}
.brick-heart::after{content:"";position:absolute;inset:-5px}
.brick-heart svg{width:19px;height:19px;fill:none;stroke:currentColor;stroke-width:2;stroke-linecap:round;stroke-linejoin:round}
.brick-heart:hover,.brick-heart:focus-visible{background:#fff;color:#17171c;transform:scale(1.08)}
.brick-heart:focus-visible{outline:2px solid var(--color-primary, #2563eb);outline-offset:2px}
.brick-heart[aria-pressed="true"],.brick-heart[aria-pressed="true"]:hover{background:#fff;color:#c9342f}
.brick-heart[aria-pressed="true"] svg{fill:currentColor}
.brick-heart:disabled{cursor:progress}
.brick-heart.is-pop svg{animation:brick-heart-pop .38s cubic-bezier(.22,.61,.36,1)}
@keyframes brick-heart-pop{0%{transform:scale(.7)}55%{transform:scale(1.28)}100%{transform:scale(1)}}
@media (prefers-reduced-motion: reduce){.brick-heart{transition:none}.brick-heart:hover,.brick-heart:focus-visible{transform:none}.brick-heart.is-pop svg{animation:none}}
.brick-heart-live{position:absolute;width:1px;height:1px;margin:-1px;overflow:hidden;clip:rect(0 0 0 0);white-space:nowrap}
</style>`;

const SHOP_CATS_CSS = `
<style>
.brick-category-list{display:flex;gap:10px;flex-wrap:wrap;margin:16px 0}
.brick-category-list a{padding:7px 14px;border:1px solid var(--color-line, #e4e4ea);border-radius:var(--radius-lg, 20px);text-decoration:none;color:inherit;font-size:14px}
.brick-category-list a span{color:var(--color-muted, #6c6c7a);font-size:12px}
.brick-category-list a.is-on{border-color:var(--color-text, #17171c);background:var(--color-text, #17171c);color:var(--color-bg, #ffffff);font-weight:600}
.brick-category-list a.is-on span{color:inherit;opacity:.7}
</style>`;

const SHOP_LIST_CSS = `
<style>
.brick-sort{display:flex;flex-wrap:wrap;gap:2px;margin:14px 0 4px;align-items:center}
.brick-sort a{display:inline-flex;align-items:center;min-height:36px;padding:0 12px;font-size:13.5px;color:var(--color-muted, #6c6c7a);text-decoration:none;border-radius:var(--radius, 3px);transition:color .16s ease,background .16s ease}
.brick-sort a:hover{color:var(--color-text, #17171c);background:var(--color-bg-soft, #f6f6f9)}
.brick-sort a.is-on{color:var(--color-text, #17171c);font-weight:700;background:var(--color-bg-soft, #f6f6f9)}
.brick-filter{display:flex;flex-wrap:wrap;gap:6px;align-items:center;margin:16px 0 2px;padding-bottom:14px;border-bottom:1px solid var(--color-line, #e4e4ea)}
.brick-filter-label{font-size:13px;font-weight:700;color:var(--color-muted, #6c6c7a);margin-right:4px}
.brick-filter a{display:inline-flex;align-items:center;min-height:34px;padding:0 13px;font-size:13.5px;color:var(--color-text-soft, #45454f);text-decoration:none;border:1px solid var(--color-line, #e4e4ea);border-radius:999px;transition:border-color .16s ease,color .16s ease,background .16s ease}
.brick-filter a:hover{border-color:var(--color-text-soft, #45454f);color:var(--color-text, #17171c)}
.brick-filter a.is-on{border-color:var(--color-text, #17171c);background:var(--color-text, #17171c);color:var(--color-bg, #ffffff);font-weight:600}
.brick-filter-toggle{margin-left:10px}
/* 체크는 항상 자리를 차지한다 (색만 감춘다) — 켜고 끌 때 글자가 밀리지 않게 */
.brick-filter-toggle::before{content:"✓";display:inline-grid;place-items:center;width:14px;height:14px;margin-right:7px;border:1px solid var(--color-line, #e4e4ea);border-radius:var(--radius, 3px);font-size:10px;line-height:1;color:transparent}
.brick-filter-toggle.is-on::before{border-color:currentColor;color:currentColor}
/* ── 목록 화면의 2단: 왼쪽 분류 레일 + 상품 ───────── */
.brick-shop-layout{display:grid;grid-template-columns:168px minmax(0,1fr);gap:0 34px;align-items:start}
.brick-shop-body{min-width:0}
.brick-rail-title{margin:18px 0 10px;font-size:12px;font-weight:700;letter-spacing:.09em;color:var(--color-muted, #6c6c7a)}
/* 레일 안에서는 칩이 아니라 줄 목록이다 — 분류가 몇 개든 격자 시작 위치가 그대로다 */
.brick-shop-rail .brick-category-list{display:block;margin:0;border-top:1px solid var(--color-line, #e4e4ea)}
.brick-shop-rail .brick-category-list a{display:flex;justify-content:space-between;gap:8px;padding:10px 2px;border:0;border-bottom:1px solid var(--color-line, #e4e4ea);border-radius:0;font-size:13.5px;color:var(--color-text-soft, #45454f)}
.brick-shop-rail .brick-category-list a:hover{color:var(--color-text, #17171c)}
.brick-shop-rail .brick-category-list a.is-on{background:none;color:var(--color-text, #17171c);font-weight:700}
.brick-shop-rail .brick-category-list a.is-on span{color:var(--color-muted, #6c6c7a);opacity:1}
/* 레일을 세울 자리가 없으면 원래의 가로 칩으로 돌아간다 */
@media(max-width:900px){
  .brick-shop-layout{grid-template-columns:1fr;gap:0}
  .brick-rail-title{display:none}
  .brick-shop-rail .brick-category-list{display:flex;border-top:0;margin:16px 0}
  .brick-shop-rail .brick-category-list a{display:inline-flex;justify-content:flex-start;padding:7px 14px;border:1px solid var(--color-line, #e4e4ea);border-radius:var(--radius-lg, 20px);font-size:14px}
  .brick-shop-rail .brick-category-list a.is-on{border-color:var(--color-text, #17171c);background:var(--color-text, #17171c);color:var(--color-bg, #ffffff)}
  .brick-shop-rail .brick-category-list a.is-on span{color:inherit;opacity:.7}
}</style>`;

const SHOP_DETAIL_CSS = `
<style>
.brick-wish-line{display:flex;align-items:center;gap:10px;flex-wrap:wrap;margin:14px 0}
/* 44px — 폰에서 누르는 자리다 */
.brick-wish-btn{display:inline-flex;align-items:center;gap:7px;min-height:44px;padding:0 16px;cursor:pointer;
  font:inherit;font-size:14px;border:1px solid var(--color-line-strong, #d5d5dd);border-radius:999px;
  background:var(--color-bg, #fff);color:var(--color-text, #17171c)}
.brick-wish-btn[aria-pressed="true"]{border-color:var(--color-danger, #c9342f);color:var(--color-danger, #c9342f)}
.brick-wish-icon{font-size:16px;line-height:1}
.brick-wish-msg{font-size:13px;color:var(--color-muted, #71717d)}
/* 운영자가 적은 글자도 어디서든 줄바꿈된다 — 이유는 카드 묶음(SHOP_CARD_CSS)의 같은 규칙에 적었다 */
.brick-detail-info h1,
.brick-detail-summary,
.brick-buybar-info { word-break: keep-all; overflow-wrap: anywhere; }

.brick-partial-soldout{margin-top:28px;padding:16px;background:var(--color-bg-soft,#f6f6f9);border-radius:var(--radius-lg, 10px)}
.brick-partial-soldout>p{margin:0 0 4px;font-weight:600}
.brick-restock-form{margin-top:12px;display:flex;flex-direction:column;gap:8px;max-width:360px}
.brick-restock-form button{padding:11px 16px;cursor:pointer;border-radius:var(--radius, 10px);border:1px solid var(--color-primary, #cf4437);background:var(--color-primary, #cf4437);color:var(--color-on-primary, #fff);font-weight:600}
.brick-restock-form button:hover{background:var(--color-primary-hover, #b63a2e);border-color:var(--color-primary-hover, #b63a2e)}
/*
 * 성공 색은 테마의 --color-success (--brick-accent 는 어느 테마도 정의하지 않는다).
 * 선택자에 p 를 붙인 이유: 테마가 .brick-main p 에 color 를 주고 있어 본문 글자색을
 * 주고 있어 클래스만으로는 **특이도에서 진다** — 브라우저로 재 보니 "신청되었습니다"
 * 가 초록이 아니라 본문색으로 나오고 있었다.
 */
p.brick-restock-msg{margin:0;font-size:13px;color:var(--color-success,#11795a)}
p.brick-restock-msg.is-error{color:var(--color-danger,#c9342f)}
.brick-restock-note{margin:0;font-size:12px;color:var(--color-muted, #6c6c7a)}
.brick-product-detail{display:grid;grid-template-columns:1fr 1fr;gap:36px;margin:20px 0}
@media(max-width:640px){.brick-product-detail{grid-template-columns:1fr;gap:20px}}
.brick-detail-media{aspect-ratio:1;background:var(--color-bg-soft, #f6f6f9);border:1px solid var(--color-line, #e4e4ea);border-radius:var(--radius-lg, 14px);overflow:hidden;display:flex;align-items:center;justify-content:center}
.brick-detail-media img{width:100%;height:100%;object-fit:cover}
.brick-detail-info h1{margin:0 0 10px;font-size:30px;line-height:1.3}
.brick-detail-summary{color:var(--color-text-soft, #45454f);margin:0 0 16px;font-size:16.5px}
.brick-detail-price{display:flex;align-items:baseline;gap:8px;font-size:30px;margin-bottom:20px}
.brick-detail-price del{color:var(--color-muted, #6c6c7a);font-size:17px}
/*
 * 상품 정보는 **줄이 있는 표**로 읽는다 — 한국 쇼핑몰의 관례다(카페24·메이크샵
 * 계열이 모두 이 모양이다). 라벨 칸을 고정 폭으로 두어 값이 세로로 정렬되고,
 * 줄마다 가는 선을 넣어 배송비와 재고가 서로 다른 항목임이 한눈에 보인다.
 * 예전에는 라벨 폭이 내용에 따라 움직이는 격자여서 값이 들쭉날쭉했다.
 */
.brick-detail-meta{display:grid;grid-template-columns:96px 1fr;font-size:15px;margin:0 0 20px;border-top:1px solid var(--color-line, #e4e4ea)}
.brick-detail-meta dt{color:var(--color-muted, #6c6c7a);padding:9px 0;border-bottom:1px solid var(--color-line, #e4e4ea)}
.brick-detail-meta dd{margin:0;padding:9px 0;border-bottom:1px solid var(--color-line, #e4e4ea)}
@media(max-width:480px){.brick-detail-meta{grid-template-columns:84px 1fr;font-size:14.5px}}
.brick-field{display:block;margin-bottom:12px;font-size:14px}
/* 추가옵션 — 이름 · 값 줄마다 수량 칸 (고르지 않아도 된다) */
.brick-supply{border:1px solid var(--color-line, #e4e4ea);border-radius:var(--radius, 10px);padding:10px 14px;margin:0 0 12px;font-size:14px}
.brick-supply legend{padding:0 4px;font-weight:600}
.brick-supply-row{display:flex;align-items:center;justify-content:space-between;gap:12px;min-height:44px}
.brick-supply-row + .brick-supply-row{border-top:1px solid var(--color-line, #e4e4ea)}
.brick-supply-price{color:var(--color-muted, #6c6c7a);margin-left:4px}
.brick-supply-row input{width:72px;min-height:36px;text-align:right}
.brick-field select,.brick-field input{display:block;width:100%;max-width:280px;padding:9px;margin-top:4px;border:1px solid var(--color-line, #e4e4ea);border-radius:var(--radius, 6px);box-sizing:border-box}
/* 정기배송 — 한 번의 구매와 섞이지 않게 선 아래에 따로 선다 */
.brick-sub-cta{display:flex;flex-direction:column;gap:2px;margin-top:12px;padding:13px 16px;border:1px solid var(--color-line, #e4e4ea);border-radius:var(--radius, 8px);text-decoration:none;text-align:center}
.brick-sub-cta strong{font-size:14.5px}
.brick-sub-cta span{font-size:12.5px;color:var(--color-muted, #6c6c7a)}
.brick-buy-msg{min-height:20px;font-size:14px;margin:10px 0 0}
/* 하단 고정 구매 바 — 좁은 화면에서만. 넓은 화면은 원래 버튼이 늘 보인다 */
.brick-buybar{display:none}
@media(max-width:640px){
  .brick-buybar.is-on{display:flex;position:fixed;left:0;right:0;bottom:0;z-index:60;gap:8px;align-items:center;
    padding:10px 12px;padding-bottom:max(10px, env(safe-area-inset-bottom));
    background:var(--color-bg, #ffffff);border-top:1px solid var(--color-line, #e4e4ea);box-shadow:0 -2px 12px rgba(0,0,0,.08)}
  .brick-buybar-info{flex:1;min-width:0;display:grid}
  .brick-buybar-info strong{font-size:16px;line-height:1.2}
  .brick-buybar-msg{font-size:11.5px;color:var(--color-muted, #6c6c7a);overflow:hidden;text-overflow:ellipsis;white-space:nowrap}
  .brick-buybar button{flex:0 0 auto;min-height:44px;padding:0 14px;border:1px solid var(--color-line, #e4e4ea);border-radius:var(--radius, 8px);
    background:var(--color-bg, #ffffff);color:var(--color-text, #17171c);font-size:14px;cursor:pointer}
  .brick-buybar button:hover{background:var(--color-bg-soft, #f6f6f9);color:var(--color-text, #17171c)}
  .brick-buybar button.brick-primary{background:var(--color-primary,#d0402c);color:var(--color-on-primary, #ffffff);border-color:transparent;font-weight:700}
  /* 바가 가리는 만큼 아래를 비운다. 테마의 고정 버튼도 위로 올린다 —
     .brick-quick 이 없는 테마에는 아무 일도 일어나지 않는다 */
  .brick-buybar-on body{padding-bottom:76px}
  .brick-buybar-on .brick-quick{bottom:84px}
}
.brick-soldout-notice{padding:16px;background:var(--color-line, #e4e4ea);border-radius:var(--radius, 8px);text-align:center;color:var(--color-muted, #6c6c7a)}
.brick-detail-description{margin:40px 0;line-height:1.8}
.brick-info-notice{margin:0 0 40px}
.brick-info-notice h3{font-size:1rem;margin:0 0 10px}
.brick-info-notice table{width:100%;border-collapse:collapse;font-size:.9rem;table-layout:fixed}
.brick-info-notice th,.brick-info-notice td{border:1px solid var(--color-line,#e5e5e5);padding:8px 12px;text-align:left;vertical-align:top;white-space:normal;overflow-wrap:anywhere}
.brick-info-notice th{width:34%;background:var(--color-bg-soft,#f7f7f7);font-weight:600}
@media (max-width:640px){.brick-info-notice th{width:40%}}
.brick-detail-rating{display:flex;align-items:center;gap:7px;margin:0 0 10px;font-size:15px}
.brick-detail-rating a{color:var(--color-muted, #6c6c7a);font-size:13px}
.brick-stars{color:var(--color-warning, #96610a);letter-spacing:1px}
/* 캡차 위젯 — .brick-restock-form button 뒤에 와야 새로고침 버튼이 작게 남는다 */
${CAPTCHA_WIDGET_CSS}</style>`;

const SHOP_BUY_CSS = `
<style>
/* 상세의 구매 버튼 줄 — 장바구니의 "쇼핑 계속하기 · 주문하기" 줄도 같은 클래스를 같이 쓴다(brick-buy-actions brick-cart-actions) */
.brick-buy-actions{display:flex;gap:10px;margin-top:18px}
.brick-buy-actions button{flex:1;padding:14px;border:1px solid var(--color-line, #e4e4ea);border-radius:var(--radius, 8px);background:var(--color-bg, #ffffff);color:var(--color-text, #17171c);font-size:15px;cursor:pointer}
.brick-buy-actions .brick-primary{background:var(--color-primary,#d0402c);color:var(--color-on-primary, #ffffff);border-color:transparent;font-weight:700}
/*
 * 손으로 올렸을 때(hover)도 이 버튼의 색을 정한다. 테마의 기본 버튼 hover 는 배경을 글자색으로,
 * 글자를 배경색으로 뒤집는데, 위에서 배경만 흰색으로 고정해 두어서 **흰 바탕에 흰 글자** —
 * 데스크톱에서 장바구니 버튼에 마우스를 올린 모든 손님에게 빈 버튼이 보였다.
 */
.brick-buy-actions button:hover{background:var(--color-bg-soft, #f6f6f9);color:var(--color-text, #17171c);border-color:var(--color-line-strong, #c9c9d3)}
.brick-buy-actions .brick-primary:hover{background:var(--color-primary-hover, var(--color-primary,#d0402c));color:var(--color-on-primary, #ffffff);border-color:transparent}
</style>`;

const SHOP_QTY_CSS = `
<style>
/* 수량 −/+ — 상품 상세와 장바구니가 같이 쓴다 */
.brick-qty{display:inline-flex;align-items:stretch;border:1px solid var(--color-line-strong, #c9c9d3);border-radius:var(--radius, 8px);overflow:hidden;margin-top:6px}
.brick-main .brick-qty button{width:44px;min-height:44px;border:0;border-radius:0;background:var(--color-bg, #ffffff);color:var(--color-text, #17171c);font-size:18px;line-height:1;cursor:pointer;padding:0}
.brick-main .brick-qty button:hover{background:var(--color-bg-soft, #f6f6f9);color:var(--color-text, #17171c)}
.brick-main .brick-qty button:disabled{color:var(--color-muted, #6c6c7a);cursor:not-allowed;background:var(--color-bg, #ffffff)}
.brick-main .brick-qty input{width:64px;border:0;border-left:1px solid var(--color-line, #e4e4ea);border-right:1px solid var(--color-line, #e4e4ea);border-radius:0;text-align:center;font-size:15px;padding:0;-moz-appearance:textfield;appearance:textfield}
.brick-cart-issue{margin:4px 0 0;font-size:13px;color:var(--color-danger, #b42318)}
.brick-cart-nocoupon{margin:4px 0 0;font-size:12px;color:var(--color-muted, #555)}
.brick-qty input::-webkit-outer-spin-button,.brick-qty input::-webkit-inner-spin-button{-webkit-appearance:none;margin:0}</style>`;

const SHOP_CART_CSS = `
<style>.brick-cart-keep { margin: 8px 0 0; font-size: 13px; color: var(--color-muted, #71717d); }</style>
<style>
/* 운영자가 적은 글자도 어디서든 줄바꿈된다 — 이유는 카드 묶음(SHOP_CARD_CSS)의 같은 규칙에 적었다 */
.brick-cart-name { word-break: keep-all; overflow-wrap: anywhere; }

.brick-cart table{width:100%;border-collapse:collapse;font-size:14px}
.brick-cart th,.brick-cart td{padding:12px 8px;border-bottom:1px solid var(--color-line, #e4e4ea);text-align:left}
.brick-cart-total{margin-top:20px;padding:20px;background:var(--color-bg-soft, #f6f6f9);border-radius:var(--radius-lg, 10px)}
.brick-cart-total dl{display:grid;grid-template-columns:1fr auto;gap:8px 0;margin:0}
.brick-cart-total dt{color:var(--color-text-soft, #45454f)}
.brick-cart-total dd{margin:0;padding-left:16px;text-align:right}
.brick-cart-total .brick-grand{font-size:20px;font-weight:700;padding-top:10px;border-top:1px solid var(--color-line, #e4e4ea)}
/* 합계 줄의 괘선이 이름과 금액 사이에서 끊겼다(가로 간격) — 간격은 금액 칸의 안쪽 여백으로. 합계의 이름은 본문 색으로 */
.brick-cart-total dt.brick-grand{color:var(--color-text, #17171c)}
/* 장바구니 — 사진 · 무료배송까지 · 쇼핑 계속하기 */
.brick-cart-prod{display:flex;align-items:center;gap:14px;color:inherit;text-decoration:none;min-width:0}
.brick-cart-prod img,.brick-cart-noimg{flex:none;width:64px;height:64px;border-radius:var(--radius, 8px);object-fit:cover;background:var(--color-bg-soft, #f6f6f9);border:1px solid var(--color-line, #e4e4ea)}
.brick-cart-prod span{min-width:0;font-weight:600;line-height:1.4;font-size:15.5px}
.brick-cart-prod small{display:block;font-weight:400;color:var(--color-muted, #6c6c7a);margin-top:2px}
.brick-cart-prod:hover span{text-decoration:underline}
.brick-main .brick-cart-del{min-height:36px;padding:0 12px;border:1px solid var(--color-line, #e4e4ea);border-radius:var(--radius, 8px);background:var(--color-bg, #ffffff);color:var(--color-text-soft, #45454f);font-size:13px;cursor:pointer}
.brick-main .brick-cart-del:hover{background:var(--color-bg-soft, #f6f6f9);color:var(--color-text, #17171c)}
.brick-free-ship{margin:0 0 16px;padding:14px 16px;border:1px solid var(--color-line, #e4e4ea);border-radius:var(--radius-lg, 10px);background:var(--color-bg, #ffffff)}
.brick-free-ship p{margin:0;font-size:15px;color:var(--color-text-soft, #45454f)}
.brick-free-ship strong{color:var(--color-primary-text, #b63a2e)}
.brick-free-ship.is-done p{color:var(--color-success, #1f7a4d);font-weight:600}
.brick-free-bar{display:block;height:6px;margin-top:10px;border-radius:999px;background:var(--color-bg-soft, #f6f6f9);overflow:hidden}
.brick-free-bar i{display:block;height:100%;background:var(--color-primary, #d0402c)}
.brick-cart-actions a{flex:1;display:flex;align-items:center;justify-content:center;min-height:52px;padding:0 14px;border-radius:var(--radius, 8px);text-decoration:none;font-weight:700}
.brick-cart-actions .brick-cart-continue{border:1px solid var(--color-line-strong, #c9c9d3);color:var(--color-text, #17171c);background:var(--color-bg, #ffffff);font-weight:600}
.brick-cart-actions .brick-cart-continue:hover{background:var(--color-bg-soft, #f6f6f9)}
.brick-cart-total .brick-cart-orders-link{margin:12px 0 0;text-align:center;font-size:13px}
/* 폰의 접힌 카드 — 상품 칸은 이름표("상품") 없이 한 줄 전체를 왼쪽부터. 사진과 이름이 카드의 제목이다 */
@media(max-width:640px){
  .brick-cart-table td.brick-cart-cell-prod::before{content:none}
  .brick-cart-table td.brick-cart-cell-prod{justify-content:flex-start;text-align:left;padding-top:12px !important;border-bottom:1px solid var(--color-line, #e4e4ea)}
}
.brick-cart-total .brick-cart-orders-link a{color:var(--color-muted, #6c6c7a);display:inline-flex;align-items:center;min-height:32px}
.brick-cart-qty{width:64px;padding:6px;border:1px solid var(--color-line, #e4e4ea);border-radius:var(--radius, 5px)}
/* 목록 표는 폰에서 카드로 접는다 — 맨 뒤에 와야 위의 표 규칙을 덮는다 */
${STACK_TABLE_CSS}</style>`;

/* ── 이미지 갤러리 (썸네일 클릭으로 대표 이미지 교체) ── */
const GALLERY_SCRIPT = `
<script>
(function(){
  var wrap = document.currentScript.parentNode.querySelector('.brick-gallery');
  var main = document.getElementById('brick-main-img');
  if (!wrap || !main) return;
  wrap.querySelectorAll('button').forEach(function(btn){
    btn.addEventListener('click', function(){
      main.src = btn.dataset.src;
      wrap.querySelectorAll('button').forEach(function(b){ b.classList.toggle('is-on', b === btn); });
    });
  });
})();
</script>`;

/* ── 장바구니 담기 / 바로 구매 스크립트 ──────────────
   비회원 장바구니 토큰은 localStorage에 보관한다. */
/**
 * 이 블록이 놓인 페이지의 기준 경로. "바로 구매"가 이동할 장바구니 주소를
 * 만들 때 쓴다 — '/cart' 로 하드코딩하면 상점 페이지 slug 가 'shop' 일 때
 * 존재하지 않는 경로로 떨어진다 (장바구니는 <상점 페이지>/cart 로 라우팅된다).
 */
interface PriceBand {
  /** 하한 (포함) */
  min: number;
  /** 상한 (미만). null 이면 "이상" — 열린 구간 */
  max: number | null;
  /** 이 구간에 걸리는 상품 수 (개수 질의 뒤에 채워진다) */
  count?: number;
}

/**
 * 가격대 눈금을 상품 값에서 만든다.
 *
 * 고정 구간("1만원 미만 / 1만~3만 / …")은 5,000원짜리 소품만 파는 가게와 500만원짜리
 * 가구를 파는 가게에서 동시에 쓸모없다 — 전자는 모든 상품이 첫 칸에, 후자는 마지막 칸에
 * 몰린다. 그래서 실제 최저·최고가에서 구간을 뽑고, 경계는 1·2·5×10ⁿ 격자에 맞춘다:
 * "47,325원 미만" 같은 눈금은 계산해서 나온 값이어도 손님에게는 고장으로 보인다.
 */
function priceBands(lo: number, hi: number): PriceBand[] {
  if (!Number.isFinite(lo) || !Number.isFinite(hi) || hi <= lo) return [];
  const step = niceStep((hi - lo) / 4);
  const bounds: number[] = [];
  for (let b = Math.floor(lo / step) * step + step; b < hi && bounds.length < 4; b += step) bounds.push(b);
  if (!bounds.length) return [];
  const bands: PriceBand[] = [{ min: 0, max: bounds[0] }];
  for (let i = 1; i < bounds.length; i++) bands.push({ min: bounds[i - 1], max: bounds[i] });
  bands.push({ min: bounds[bounds.length - 1], max: null });
  return bands;
}

/** 1·2·5×10ⁿ 중 x 이상인 가장 작은 값 — 사람이 읽는 눈금 */
function niceStep(x: number): number {
  const target = Math.max(1, x);
  const mag = Math.pow(10, Math.floor(Math.log10(target)));
  for (const m of [1, 2, 5]) if (target <= mag * m) return mag * m;
  return mag * 10;
}

function bandLabel(b: PriceBand): string {
  if (b.max === null) return t("filter.over", { price: won(b.min) });
  if (b.min === 0) return t("filter.under", { price: won(b.max) });
  return t("filter.range", { from: won(b.min), to: won(b.max) });
}

/**
 * 페이지 번호 막대 — 게시판의 것과 같은 구조·클래스(.brick-pager)다.
 * 코드를 공유하지 않는 이유: 플러그인끼리 의존하면 하나를 끄면 다른 하나가 깨진다.
 * 클래스 계약만 공유하고(테마가 모양을 갖는다) 구현은 각자 둔다.
 */
export function renderPager(current: number, totalPages: number, link: (n: number) => string): string {
  const window = 5;
  const start = Math.max(1, current - Math.floor(window / 2));
  const end = Math.min(totalPages, start + window - 1);
  const parts: string[] = [];
  if (current > 1) parts.push(`<a href="${escapeHtml(link(current - 1))}">&#8249; ${escapeHtml(t("pager.prev"))}</a>`);
  if (start > 1) parts.push(`<a href="${escapeHtml(link(1))}">1</a>${start > 2 ? "<span>&hellip;</span>" : ""}`);
  for (let n = start; n <= end; n++) {
    parts.push(n === current ? `<strong>${n}</strong>` : `<a href="${escapeHtml(link(n))}">${n}</a>`);
  }
  if (end < totalPages) {
    parts.push(`${end < totalPages - 1 ? "<span>&hellip;</span>" : ""}<a href="${escapeHtml(link(totalPages))}">${totalPages}</a>`);
  }
  if (current < totalPages) parts.push(`<a href="${escapeHtml(link(current + 1))}">${escapeHtml(t("pager.next"))} &#8250;</a>`);
  return `<nav class="brick-pager" aria-label="${escapeHtml(t("pager.label"))}">${parts.join("")}</nav>`;
}

function shopBaseOf(blockCtx?: { path?: string; pathTail?: string }): string {
  const path = String(blockCtx?.path ?? "").replace(/^\/+|\/+$/g, "");
  const tail = String(blockCtx?.pathTail ?? "").replace(/^\/+|\/+$/g, "");
  const base = tail && path.endsWith(tail)
    ? path.slice(0, path.length - tail.length).replace(/\/+$/g, "")
    : path;
  return `/${base || "shop"}`;
}

/**
 * 위시리스트 담기 버튼.
 *
 * `POST /wishlist` 도 `GET /wishlist/check` 도 처음부터 있었다 — check 의 주석은
 * "목록 화면이 여러 상품을 한 번에 물어본다" 고까지 적고 있다. 그런데 **담는 버튼이
 * 어느 화면에도 없었다.** 위시리스트 화면과 회원 메뉴 링크는 있었으므로, 손님은
 * 들어가서 "담아둔 상품이 없습니다" 만 보게 된다.
 *
 * 비회원도 담을 수 있다(서버가 게스트 토큰을 발급한다) — 로그인부터 요구하면
 * 대부분 거기서 끝난다. 서버가 새 토큰을 주면 보관해서 다음에도 같은 목록을 본다.
 */
/**
 * 상품 카드의 찜(♡) 단추 — 담긴 상태를 한 번에 묻고, 누르면 담고 뺀다.
 *
 * 서버는 처음부터 목록 화면용 일괄 조회(GET /wishlist/check?ids= — 100개까지)를 갖추고 있었는데 그것을 부르는 화면이 없었다.
 * 상세의 찜 단추(wishButtonScript)와 같은 API · 같은 비회원 토큰(brick_shop_guest)을 쓴다.
 *
 * 홈에는 진열 블록이 여럿이니 블록마다 이 스크립트를 낸다. 페이지를 조립하는 곳이 data-brick-once 가 같은 것을 한 번만 남기고
 * (dedupeStyles), 그래도 겹쳐 실리는 경우(블록 하나만 따로 그릴 때)를 위해 window.__brickHeart 로 한 번만 붙는다.
 * 스크립트가 문서 중간에서 돌면 뒤쪽 카드는 아직 없으니 하트 조회는 문서가 다 읽힌 뒤에 한다. 클릭은 문서에 위임한다.
 */
const cardWishScript = () => `
<script data-brick-once="shop-card-heart">
(function(){
  function later(f){ if (document.readyState === 'loading') document.addEventListener('DOMContentLoaded', f); else f(); }
  if (window.__brickHeart) { later(window.__brickHeart); return; }
  var API = '/api/plugins/brick-shop/wishlist';
  var ADD = ${JSON.stringify(t("wish.cardAdd", { name: "{name}" }))};
  var REMOVE = ${JSON.stringify(t("wish.cardRemove", { name: "{name}" }))};
  var ADDED = ${JSON.stringify(t("wish.added"))}, REMOVED = ${JSON.stringify(t("wish.removed"))}, FAIL = ${JSON.stringify(t("wish.addFail"))};
  function token(){ try { return localStorage.getItem('brick_shop_guest'); } catch (e) { return null; } }
  function guestQs(){ var g = token(); return g ? 'guest=' + encodeURIComponent(g) : ''; }
  var live = null;
  // 눌렀을 때 스크린리더에도 결과를 알린다 — 하트 색이 바뀌는 것은 눈으로만 보인다
  function say(text){
    if (!live) { live = document.createElement('p'); live.setAttribute('role', 'status'); live.className = 'brick-heart-live'; document.body.appendChild(live); }
    live.textContent = '';
    setTimeout(function(){ live.textContent = text; }, 30);
  }
  function paint(btn, on){
    btn.setAttribute('aria-pressed', on ? 'true' : 'false');
    btn.setAttribute('aria-label', (on ? REMOVE : ADD).replace('{name}', btn.getAttribute('data-name') || ''));
  }
  function sync(){
    var todo = [].slice.call(document.querySelectorAll('.brick-heart:not([data-sync])'));
    if (!todo.length || !window.fetch) return;
    todo.forEach(function(b){ b.setAttribute('data-sync', '1'); });
    var ids = todo.map(function(b){ return b.parentNode.getAttribute('data-product'); });
    for (var i = 0; i < ids.length; i += 100) (function(chunk){
      var q = guestQs();
      fetch(API + '/check?' + (q ? q + '&' : '') + 'ids=' + encodeURIComponent(chunk.join(',')))
        .then(function(r){ return r.ok ? r.json() : null; })
        .then(function(d){
          if (!d || !d.ids) return;
          todo.forEach(function(b){
            var id = b.parentNode.getAttribute('data-product');
            if (chunk.indexOf(id) >= 0) paint(b, d.ids.indexOf(id) >= 0);
          });
        })
        .catch(function(){ /* 모르면 담기로 둔다 */ });
    })(ids.slice(i, i + 100));
  }
  function toggle(btn){
    if (btn.disabled) return;
    var id = btn.parentNode.getAttribute('data-product');
    var on = btn.getAttribute('aria-pressed') === 'true';
    btn.disabled = true;
    var q = guestQs();
    var req = on
      ? fetch(API + '/' + encodeURIComponent(id) + (q ? '?' + q : ''), { method: 'DELETE' })
      : fetch(API, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ productId: id, guestToken: token() }) });
    req.then(function(r){ return r.ok ? r.json().catch(function(){ return {}; }) : null; })
      .then(function(d){
        btn.disabled = false;
        if (!d) { say(FAIL); return; }
        // 서버가 비회원에게 새 토큰을 주면 보관한다 — 안 하면 다음 화면에서 남의 목록처럼 빈다
        if (d.guestToken) { try { localStorage.setItem('brick_shop_guest', d.guestToken); } catch (e) {} }
        paint(btn, !on);
        if (!on) { btn.classList.add('is-pop'); setTimeout(function(){ btn.classList.remove('is-pop'); }, 400); }
        say(on ? REMOVED : ADDED);
        document.dispatchEvent(new CustomEvent('brick:wish-changed', { detail: { productId: id, on: !on } }));
      })
      .catch(function(){ btn.disabled = false; say(FAIL); });
  }
  document.addEventListener('click', function(e){
    var b = e.target && e.target.closest && e.target.closest('.brick-heart');
    if (!b) return;
    e.preventDefault();
    toggle(b);
  });
  window.__brickHeart = sync;
  later(sync);
})();
</script>`;

const wishButtonScript = () => `
<script>
(function(){
  var btn = document.currentScript.parentNode.querySelector('.brick-wish-btn');
  if (!btn) return;
  var msg = btn.parentNode.querySelector('.brick-wish-msg');
  var icon = btn.querySelector('.brick-wish-icon');
  var label = btn.querySelector('.brick-wish-label');
  var id = btn.dataset.wish;
  var API = '/api/plugins/brick-shop/wishlist';
  function guestQs(){
    var g = null;
    try { g = localStorage.getItem('brick_shop_guest'); } catch (e) { /* 사생활 보호 모드 */ }
    return g ? ('?guest=' + encodeURIComponent(g)) : '';
  }
  function paint(on){
    btn.setAttribute('aria-pressed', on ? 'true' : 'false');
    icon.textContent = on ? '\u2665' : '\u2661';
    label.textContent = on ? ${JSON.stringify(t("wish.inList"))} : ${JSON.stringify(t("wish.add"))};
  }

  // 지금 담겨 있는지 먼저 본다 — 담아 둔 것을 또 담으라고 하면 목록이 어디 있는지 모른다
  fetch(API + '/check' + (guestQs() ? guestQs() + '&' : '?') + 'ids=' + encodeURIComponent(id))
    .then(function(r){ return r.ok ? r.json() : null; })
    .then(function(d){ if (d && d.ids) paint(d.ids.indexOf(id) >= 0); })
    .catch(function(){ /* 모르면 담기로 둔다 */ });

  btn.addEventListener('click', function(){
    var on = btn.getAttribute('aria-pressed') === 'true';
    btn.disabled = true;
    var req = on
      ? fetch(API + '/' + encodeURIComponent(id) + guestQs(), { method: 'DELETE' })
      : fetch(API, {
          method: 'POST', headers: {'content-type':'application/json'},
          body: JSON.stringify({ productId: id, guestToken: (function(){
            try { return localStorage.getItem('brick_shop_guest'); } catch (e) { return null; }
          })() }),
        });
    req.then(function(r){ return r.ok ? r.json().catch(function(){ return {}; }) : null; })
      .then(function(d){
        btn.disabled = false;
        if (!d) { msg.textContent = ${JSON.stringify(t("wish.addFail"))}; return; }
        // 서버가 비회원에게 새 토큰을 주면 보관한다 — 안 하면 다음 화면에서 남의 목록처럼 빈다
        if (d.guestToken) { try { localStorage.setItem('brick_shop_guest', d.guestToken); } catch (e) {} }
        paint(!on);
        msg.textContent = on ? ${JSON.stringify(t("wish.removed"))} : ${JSON.stringify(t("wish.added"))};
      })
      .catch(function(){ btn.disabled = false; msg.textContent = ${JSON.stringify(t("wish.addFail"))}; });
  });
})();
</script>`;

const buyScript = (cartPath: string) => `
<script>
(function(){
  var form = document.currentScript.parentNode.querySelector('.brick-buy-form');
  if (!form) return;
  var msg = form.querySelector('.brick-buy-msg');
  var barMsg = form.querySelector('.brick-buybar-msg');
  // 하단 바에서 누르면 폼의 안내문은 화면 밖이다 — 두 곳에 같은 말을 쓴다
  function say(text){ msg.textContent = text; if (barMsg) barMsg.textContent = text; }
  function payload(){
    var opt = form.querySelector('#brick-opt');
    return {
      productId: form.dataset.product,
      optionId: opt ? opt.value : null,
      quantity: Number(form.querySelector('#brick-qty').value || 1),
      guestToken: localStorage.getItem('brick_shop_guest')
    };
  }
  /*
   * 추가옵션 — 상품을 담은 **뒤에** 0 보다 큰 줄을 하나씩 담는다(서버가 상품 없는 추가옵션을 막는다).
   * 담은 뒤 칸을 0 으로 되돌린다 — 한 번 더 누르면 쇼핑백이 두 번 담긴다.
   */
  function addSupplies(i){
    var rows = Array.prototype.filter.call(form.querySelectorAll('[data-supply]'), function(el){ return !el.disabled && Number(el.value) > 0; });
    if (i >= rows.length) return Promise.resolve({ ok: true, d: {} });
    var el = rows[i];
    return fetch('/api/plugins/brick-shop/cart', {
      method: 'POST', headers: {'content-type':'application/json'},
      body: JSON.stringify({ productId: form.dataset.product, optionId: el.dataset.supply,
        quantity: Math.min(999, Math.floor(Number(el.value))), guestToken: localStorage.getItem('brick_shop_guest') })
    }).then(function(r){ return r.json().then(function(d){ return {ok:r.ok, d:d}; }); })
      .then(function(res){
        if (!res.ok) return res;
        el.value = 0;
        el.dispatchEvent(new Event('input'));
        return addSupplies(i);
      });
  }
  form.querySelectorAll('button[data-act]').forEach(function(btn){
    btn.addEventListener('click', function(){
      say(${JSON.stringify(t("buy.processing"))});
      fetch('/api/plugins/brick-shop/cart', {
        method: 'POST', headers: {'content-type':'application/json'}, body: JSON.stringify(payload())
      }).then(function(r){ return r.json().then(function(d){ return {ok:r.ok, d:d}; }); })
        .then(function(res){
          if (!res.ok) return res;
          if (res.d.guestToken) localStorage.setItem('brick_shop_guest', res.d.guestToken);
          return addSupplies(0);
        })
        .then(function(res){
          if (!res.ok) { say(res.d.message || ${JSON.stringify(t("buy.addFail"))}); return; }
          if (btn.dataset.act === 'buy') { location.href = ${JSON.stringify(cartPath)}; return; }
          say(${JSON.stringify(t("buy.added"))});
          // 머리의 개수 배지를 다시 세게 한다(테마가 듣는다)
          document.dispatchEvent(new CustomEvent('brick:count-changed'));
          /*
           * 머리의 장바구니 아이콘이 한 번 톡 튄다 — "어디에 담겼는지" 를 눈이 따라간다.
           * 테마마다 아이콘 모양이 달라 CSS 대신 Web Animations 로 부른다(테마가 몰라도 된다). 동작 줄이기면 건너뛴다.
           */
          var cartIco = document.querySelector('.brick-header a[href$="/cart"] .brick-ico');
          if (cartIco && cartIco.animate && !(window.matchMedia && matchMedia('(prefers-reduced-motion: reduce)').matches)) {
            cartIco.animate([{ transform: 'scale(1)' }, { transform: 'scale(1.32) rotate(-8deg)' }, { transform: 'scale(1)' }],
              { duration: 460, easing: 'cubic-bezier(.22,.61,.36,1)' });
          }
          // 담은 다음 갈 곳 — 안내 한 줄만 있으면 손님은 헤더의 장바구니를 찾아야 한다
          [msg, barMsg].forEach(function(el){
            if (!el) return;
            var a = document.createElement('a');
            a.href = ${JSON.stringify(cartPath)};
            a.textContent = ${JSON.stringify(t("buy.viewCart"))};
            el.appendChild(document.createTextNode(' '));
            el.appendChild(a);
          });
        })
        .catch(function(){ say(${JSON.stringify(t("buy.error"))}); });
    });
  });

  /*
   * 하단 바는 **원래 버튼이 화면에서 사라졌을 때만** 나온다.
   * 늘 띄워두면 좁은 화면의 세로를 상시로 먹고, 버튼이 바로 위에 보이는데 아래에도
   * 있으면 어느 것을 눌러야 하는지 헷갈린다. IntersectionObserver 가 없는 브라우저에서는
   * 바를 내지 않는다 — 없어도 원래 버튼으로 살 수 있다.
   */
  var bar = form.querySelector('.brick-buybar');
  var anchor = form.querySelector('.brick-buy-actions');
  if (bar && anchor && 'IntersectionObserver' in window) {
    new IntersectionObserver(function(entries){
      var gone = !entries[0].isIntersecting;
      bar.classList.toggle('is-on', gone);
      // 화면 낭독기에 같은 버튼이 두 벌 읽히지 않게
      if (gone) bar.removeAttribute('aria-hidden'); else bar.setAttribute('aria-hidden', 'true');
      // 테마가 고정 요소(맨 위로 버튼 등)를 비켜 놓을 수 있게 훅을 남긴다
      document.documentElement.classList.toggle('brick-buybar-on', gone);
    }, { rootMargin: '0px' }).observe(anchor);
  }
})();
</script>`;

/* ── 장바구니 화면 스크립트 ─────────────────────────── */
const cartScript = (shopBase: string) => `
<script>
(function(){
  var root = document.getElementById('brick-cart');
  if (!root) return;
  var guest = localStorage.getItem('brick_shop_guest');
  var qs = guest ? '?guest=' + encodeURIComponent(guest) : '';

  ${moneyFnScript("fmt")}
  function esc(s){ return String(s == null ? '' : s).replace(/[&<>"']/g, function(c){
    return {'&':'&amp;','<':'&lt;','>':'&gt;','"':'&quot;',"'":'&#39;'}[c]; }); }

  /* 칸 이름은 머리글과 접힌 카드의 제목(data-label)에 같이 쓴다 */
  var COL_PRODUCT = ${JSON.stringify(t("cart.colProduct"))};
  var COL_UNIT = ${JSON.stringify(t("cart.colUnit"))};
  var COL_QTY = ${JSON.stringify(t("cart.colQty"))};
  var COL_SUM = ${JSON.stringify(t("cart.colSum"))};

  function render(d){
    if (!d.items || !d.items.length) {
      // 빈 장바구니가 막다른 골목이 되지 않게 — 상점으로 가는 길을 함께 준다
      root.innerHTML = '<p class="brick-shop-empty">' + ${JSON.stringify(t("cart.empty"))} +
        ' <a href="' + ${JSON.stringify(shopBase)} + '">' + ${JSON.stringify(t("cart.goShop"))} + '</a></p>';
      return;
    }
    /*
     * 상품 칸 — 사진과 이름, 누르면 상품으로. 글자만 있으면 손님은 무엇을 담았는지 이름을 읽어야 안다.
     * 사진 주소는 사이트 안 경로나 http(s) 만 싣는다.
     */
    function thumb(u){
      u = String(u || '');
      // 브라우저의 해석으로 판단한다 — 문자열 규칙은 "/\\evil" 같은 주소를 잘못 읽는다. http(s) 만 그린다
      var ok = false; try { ok = /^https?:$/.test(new URL(u, location.href).protocol); } catch (e) { ok = false; }
      return ok ? '<img src="' + esc(u) + '" alt="" loading="lazy" width="64" height="64" />' : '<span class="brick-cart-noimg" aria-hidden="true"></span>';
    }
    var rows = d.items.map(function(it){
      var max = it.stock == null ? 999 : Math.max(1, Math.min(999, Number(it.stock)));
      // 구매수량 제한은 상품(본 항목)에 — 추가옵션 줄은 제 재고만 본다
      if (!it.supply && Number(it.maxQty) > 0) max = Math.min(max, Number(it.maxQty));
      var q = Number(it.quantity);
      return '<tr data-item="' + esc(it.id) + '">' +
        '<td class="brick-cart-cell-prod" data-label="' + COL_PRODUCT + '"><a class="brick-cart-prod" href="' + ${JSON.stringify(shopBase)} + '/' + encodeURIComponent(it.slug || '') + '">' + thumb(it.imageUrl) +
          '<span>' + esc(it.productName) + (it.optionName ? ' <small>' + (it.supply ? ${JSON.stringify(t("cart.supply"))} + ' · ' : '') + esc(it.optionName) + '</small>' : '') + '</span></a>' +
          (it.issue ? '<p class="brick-cart-issue" role="alert">' + esc(it.issue) + '</p>' : '') +
          (it.couponExcluded ? '<p class="brick-cart-nocoupon">' + ${JSON.stringify(t("cart.noCoupon"))} + '</p>' : '') + '</td>' +
        '<td data-label="' + COL_UNIT + '">' + fmt(it.unitPrice) + '</td>' +
        '<td data-label="' + COL_QTY + '"><div class="brick-qty">' +
          '<button type="button" data-step="-1" aria-label="' + ${JSON.stringify(t("qty.less"))} + '"' + (q <= 1 ? ' disabled' : '') + '>−</button>' +
          '<input class="brick-cart-qty" type="number" inputmode="numeric" min="1" max="' + max + '" aria-label="' + COL_QTY + '" value="' + q + '" />' +
          '<button type="button" data-step="1" aria-label="' + ${JSON.stringify(t("qty.more"))} + '"' + (q >= max ? ' disabled' : '') + '>+</button>' +
        '</div></td>' +
        '<td data-label="' + COL_SUM + '"><strong>' + fmt(it.lineTotal) + '</strong></td>' +
        '<td data-label=""><button type="button" class="brick-cart-del" data-remove>' + ${JSON.stringify(t("common.delete"))} + '</button></td></tr>';
    }).join('');

    /*
     * 무료배송까지 남은 금액 — 서버가 배송비 규칙 바로 옆에서 센 값이다(쿠폰을 쓴 뒤 금액 기준).
     * 막대는 이미 담은 만큼의 비율이다. 배송비가 0 이면 "무료배송입니다".
     */
    var after = Number(d.subtotal || 0) - Number(d.discount || 0);
    var remain = Number(d.freeShippingRemaining || 0);
    var shipNote = remain > 0
      ? '<div class="brick-free-ship"><p>' + ${JSON.stringify(t("cart.freeRemain"))}.replace('{amount}', '<strong>' + fmt(remain) + '</strong>') + '</p>' +
        '<span class="brick-free-bar" aria-hidden="true"><i style="width:' + Math.min(100, Math.round(after / (after + remain) * 100)) + '%"></i></span></div>'
      // 착불 배송비가 있으면 "무료배송" 이 아니다 — 받을 때 낸다
      : (Number(d.shippingFee) === 0 && !Number(d.codShippingFee) ? '<div class="brick-free-ship is-done"><p>' + ${JSON.stringify(t("cart.freeDone"))} + '</p></div>' : '');

    root.innerHTML = shipNote +
      '<table class="brick-stack-table brick-cart-table"><thead><tr><th>' + COL_PRODUCT + '</th><th>' + COL_UNIT + '</th><th>' + COL_QTY + '</th><th>' + COL_SUM + '</th><th></th></tr></thead>' +
      '<tbody>' + rows + '</tbody></table>' +
      '<div class="brick-cart-total"><dl>' +
      '<dt>' + ${JSON.stringify(t("cart.subtotal"))} + '</dt><dd>' + fmt(d.subtotal) + '</dd>' +
      (d.discount ? '<dt>' + ${JSON.stringify(t("cart.discount"))} + '</dt><dd>-' + fmt(d.discount) + '</dd>' : '') +
      '<dt>' + ${JSON.stringify(t("cart.shipping"))} + '</dt><dd>' + (d.shippingFee ? fmt(d.shippingFee) : ${JSON.stringify(t("cart.free"))}) + '</dd>' +
      (Number(d.codShippingFee) > 0 ? '<dt>' + ${JSON.stringify(t("cart.codShipping"))} + '</dt><dd class="brick-cod-fee">' + ${JSON.stringify(t("cart.codOnDelivery"))}.replace('{amount}', fmt(d.codShippingFee)) + '</dd>' : '') +
      '<dt class="brick-grand">' + ${JSON.stringify(t("cart.grand"))} + '</dt><dd class="brick-grand">' + fmt(d.total) + '</dd>' +
      '</dl><div class="brick-buy-actions brick-cart-actions">' +
      '<a class="brick-cart-continue" href="' + ${JSON.stringify(shopBase)} + '">' + ${JSON.stringify(t("cart.continue"))} + '</a>' +
      '<a class="brick-primary" href="' + ${JSON.stringify(shopBase)} + '/checkout">' + ${JSON.stringify(t("cart.order"))} + '</a></div>' +
      '<p class="brick-cart-orders-link"><a href="' + ${JSON.stringify(shopBase)} + '/orders">' + ${JSON.stringify(t("orders.linkFromCart"))} + ' →</a></p></div>';

    root.querySelectorAll('tr[data-item]').forEach(function(tr){
      var id = tr.dataset.item;
      var input = tr.querySelector('.brick-cart-qty');
      input.addEventListener('change', function(e){
        send('PUT', id, { quantity: Math.min(Number(input.max) || 999, Math.max(1, Math.floor(Number(e.target.value) || 1))) });
      });
      tr.querySelectorAll('[data-step]').forEach(function(b){
        b.addEventListener('click', function(){
          var next = Math.min(Number(input.max) || 999, Math.max(1, Number(input.value) + Number(b.dataset.step)));
          if (next === Number(input.value)) return;
          input.value = next;
          tr.querySelectorAll('[data-step]').forEach(function(x){ x.disabled = true; }); // 응답 전 두 번 누름 방지
          send('PUT', id, { quantity: next });
        });
      });
      tr.querySelector('[data-remove]').addEventListener('click', function(){ send('DELETE', id); });
    });
  }

  function send(method, id, body){
    fetch('/api/plugins/brick-shop/cart/' + id + qs, {
      method: method, headers: {'content-type':'application/json'},
      body: body ? JSON.stringify(body) : undefined
    }).then(function(){
      // 지우면 머리의 배지도 줄어야 한다
      document.dispatchEvent(new CustomEvent('brick:count-changed'));
      load();
    });
  }

  function load(){
    fetch('/api/plugins/brick-shop/cart' + qs)
      .then(function(r){ return r.json(); })
      .then(render)
      .catch(function(){ root.innerHTML = '<p class="brick-shop-empty">' + ${JSON.stringify(t("cart.loadFail"))} + '</p>'; });
  }
  load();
})();
</script>`;

/**
 * 상품 화면의 배송비 한 줄 — 무료배송 · 상품별 배송비(수량별 · 조건부 무료) · 쇼핑몰 기본.
 * 주문서와 같은 규칙(shipping.ts)을 글로 옮긴다.
 */
function shippingDetailHtml(p: ProductShipping, s: ShopSettings): string {
  if (p.freeShipping) return escapeHtml(t("detail.freeShipping"));
  if (hasOwnShipping(p)) {
    return `${won(p.shippingFee ?? 0)}${p.shippingPerQty > 0 ? escapeHtml(t("detail.perQty", { n: p.shippingPerQty })) : ""}${
      p.shippingFreeOver > 0 ? escapeHtml(t("detail.freeOver", { amount: won(p.shippingFreeOver) })) : ""}${
      p.shippingCod ? ` <span class="brick-cod">${escapeHtml(t("detail.cod"))}</span>` : ""}${
      p.shippingChoice ? ` <span class="brick-cod">${escapeHtml(t("detail.codChoice"))}</span>` : ""}`;
  }
  // 금액별 차등 구간을 적는다 — "3,000원 · 30,000원 이상 2,000원 (50,000원 이상 무료)"
  const steps = parseShippingSteps(s.shippingSteps).steps
    .map((x) => escapeHtml(t("detail.stepFee", { over: won(x.over), fee: won(x.fee) }))).join("");
  return `${won(s.shippingFee)}${steps}${s.freeShippingOver > 0 ? escapeHtml(t("detail.freeOver", { amount: won(s.freeShippingOver) })) : ""}`;
}

/** 상품 화면 수량 칸의 범위 — 최소 구매수량부터, 재고 · 최대 구매수량까지 */
function qtyRange(p: Record<string, unknown>): { min: number; max: number } {
  const min = Math.max(1, Number(p.buy_min_qty ?? 0) || 0);
  let max = p.stock === null ? 999 : Math.max(1, Math.min(999, Number(p.stock)));
  if (Number(p.buy_max_qty ?? 0) > 0) max = Math.min(max, Number(p.buy_max_qty));
  return { min, max: Math.max(min, max) };
}

/** "최소 2개 · 최대 5개" — 제한이 없으면 빈 글 */
function buyQtyNote(p: Record<string, unknown>): string {
  const min = Number(p.buy_min_qty ?? 0) || 0;
  const max = Number(p.buy_max_qty ?? 0) || 0;
  return [min > 1 ? t("detail.minQty", { n: min }) : "", max > 0 ? t("detail.maxQty", { n: max }) : ""].filter(Boolean).join(" · ");
}
