/**
 * 네이버쇼핑 상품 정보(EP — Engine Page) — 가격비교에 상품을 올리는 파일.
 *
 * 한국의 작은 쇼핑몰은 손님의 큰 몫이 네이버쇼핑에서 온다. 네이버는 쇼핑몰이 공개한 주소(상품 DB URL)를 주기적으로
 * 읽어 상품을 모으는데, 그 주소가 없으면 쇼핑몰은 네이버쇼핑에 아예 나오지 않는다. 영카트는 `shop/price/naver.php` ·
 * `naver_summary.php` 로 이것을 내 왔고, 우리는 같은 형식(EP 3.0)을 낸다:
 *
 *   - 탭으로 나눈 글(TSV), 첫 줄은 칸 이름. 필수 칸은 id · title · price_pc · link · image_link · category_name1 · shipping
 *   - 전체 EP — 지금 팔 수 있는 상품 전부
 *   - 요약 EP — 최근에 바뀐 것만, `class`(I 새 상품 · U 바뀐 상품 · D 내려야 할 상품)와 `update_time` 을 붙여
 *
 * 영카트와 다르게 하는 것 (거기서 실제로 틀리는 자리):
 *   - **칸 안의 탭·줄바꿈을 지운다.** 상품명에 탭이 하나 들어가면 그 줄의 칸이 모두 밀려 가격이 링크 자리로 간다.
 *   - **품절·숨김·삭제를 요약 EP 의 D 로 알린다.** 영카트의 요약 EP 는 품절 상품을 쿼리에서 먼저 걸러서 D 를 거의 내지
 *     못한다 — 네이버에는 품절 상품이 그대로 남아 손님이 눌렀다가 "품절" 을 본다. 삭제한 상품은 행이 없으므로
 *     지운 기록(shop_ep_removed)을 남겨 둔다.
 *   - **성인 상품은 싣지 않는다.** 사이트에서는 본인인증 전에 사진·이름을 가리는데, EP 는 로그인 없이 읽히는 파일이다.
 *   - **주소는 절대 주소.** 사진이 `/uploads/…` 처럼 사이트 안 경로로 저장돼 있어도 네이버는 그것을 열 수 없다.
 *
 * 제조사(`maker`) · 원산지(`origin`)는 상품정보 제공고시에서 가져온다 — 운영자가 이미 법정 항목으로 적었다
 * (제조자 · 생산자 / 제조국 · 원산지). "상품 상세설명 참조" 같은 자리 표시는 값이 아니므로 비운다.
 *
 * 하지 않는 것: 브랜드(고시에 그 항목이 없다 — 권장 칸이라 비워도 수집된다),
 * 모바일 가격·쿠폰·카드 할인(가격은 상품의 판매가 하나다), 네이버 분류 번호 매칭.
 */
import { productShipping, singleItemShipping, type ProductShipping } from "./shipping.js";
import { pointMode, previewProductEarn, type PointMode } from "./product-point.js";
import { sql } from "drizzle-orm";
import { toAbsoluteUrl } from "@brick/plugin-sdk";
import type { Db, ShopSettings } from "./types.js";
import { infoNoticeValue } from "./info-notice.js";

/** 고시의 어느 항목을 EP 칸으로 — 품목마다 이름이 다르다(공산품은 제조자 · 제조국, 농수산물은 생산자 · 원산지) */
const MAKER_LABELS = ["제조자", "생산자", "제조판매업자", "제작자 또는 공급자"] as const;
const ORIGIN_LABELS = ["제조국", "원산지", "제조국 또는 원산지"] as const;

export const EP_FULL_COLUMNS = [
  "id", "title", "price_pc", "link", "image_link",
  "category_name1", "category_name2", "category_name3", "category_name4",
  "point", "review_count", "shipping", "maker", "origin",
] as const;
export const EP_SUMMARY_COLUMNS = [
  "id", "title", "price_pc", "link", "image_link",
  "category_name1", "category_name2", "category_name3", "category_name4",
  "point", "shipping", "maker", "origin", "class", "update_time",
] as const;

/** 칸 하나 — 탭·줄바꿈은 칸과 줄을 가르는 글자라 공백으로, 앞뒤 공백은 지운다 */
export function epCell(v: unknown): string {
  return String(v ?? "").replace(/[\t\r\n]+/g, " ").replace(/\s{2,}/g, " ").trim();
}


interface EpRow {
  id: string;
  slug: string;
  name: string;
  price: number;
  image_url: string | null;
  shipping: ProductShipping;
  point_mode: PointMode;
  point_value: number;
  review_count: number;
  cat1: string | null;
  cat2: string | null;
  cat3: string | null;
  cat4: string | null;
  sellable: boolean;
  is_new: boolean;
  updated: string;
  maker: string;
  origin: string;
}

/**
 * 지금 팔 수 있는가 — 판매 중이고, 재고가 남았고(옵션이 있으면 살 수 있는 옵션이 하나라도), 값이 있고, 사진이 있고,
 * 성인 상품이 아니다. 네이버가 필수로 요구하는 칸(사진·가격)이 빈 상품은 올려 봐야 거절된다.
 */
const SELLABLE = sql`(
  p.status = 'selling' AND p.price > 0 AND p.adult_only = false
  AND coalesce(nullif(p.image_url, ''), nullif(p.thumb_url, '')) IS NOT NULL
  AND (p.stock IS NULL OR p.stock > 0)
  AND (
    -- 선택옵션만 본다 — 쇼핑백(추가옵션)이 남았다고 사이즈가 모두 품절인 상품을 올리지 않는다
    NOT EXISTS (SELECT 1 FROM shop_product_options o WHERE o.product_id = p.id AND o.is_active AND o.kind = 'choice')
    OR EXISTS (SELECT 1 FROM shop_product_options o WHERE o.product_id = p.id AND o.is_active AND o.kind = 'choice' AND (o.stock IS NULL OR o.stock > 0))
  )
)`;

/** 분류의 뿌리부터 이 분류까지 이름 — 네 단계까지 (category_name1 이 가장 큰 분류) */
const CATEGORY_PATH = sql`
  WITH RECURSIVE up AS (
    SELECT c.id, c.parent_id, c.name, 0 AS depth FROM shop_categories c WHERE c.id = p.category_id
    UNION ALL
    SELECT c.id, c.parent_id, c.name, up.depth + 1 FROM shop_categories c JOIN up ON c.id = up.parent_id WHERE up.depth < 10
  )
  SELECT array_agg(name ORDER BY depth DESC) FROM up
`;

async function loadRows(db: Db, where: ReturnType<typeof sql>, since: Date | null): Promise<EpRow[]> {
  const { rows } = await db.execute(sql`
    SELECT p.id::text AS id, p.slug, p.name, p.price, coalesce(nullif(p.image_url, ''), p.thumb_url) AS image_url,
           p.free_shipping, p.shipping_fee, p.shipping_free_over, p.shipping_per_qty, p.shipping_cod, p.review_count, p.info_notice,
           p.point_mode, p.point_value,
           (${CATEGORY_PATH}) AS cats,
           ${SELLABLE} AS sellable,
           ${since ? sql`p.created_at >= ${since}` : sql`false`} AS is_new,
           to_char(p.updated_at AT TIME ZONE 'Asia/Seoul', 'YYYY-MM-DD HH24:MI:SS') AS updated
    FROM shop_products p
    WHERE ${where}
    ORDER BY p.created_at, p.id
  `);
  return rows.map((r) => {
    const cats = Array.isArray(r.cats) ? (r.cats as unknown[]).map(String) : [];
    return {
      id: String(r.id), slug: String(r.slug), name: String(r.name), price: Number(r.price),
      image_url: r.image_url ? String(r.image_url) : null,
      shipping: productShipping(r), point_mode: pointMode(r.point_mode), point_value: Number(r.point_value ?? 0), review_count: Number(r.review_count ?? 0),
      cat1: cats[0] ?? null, cat2: cats[1] ?? null, cat3: cats[2] ?? null, cat4: cats[3] ?? null,
      sellable: Boolean(r.sellable), is_new: Boolean(r.is_new), updated: String(r.updated),
      maker: infoNoticeValue(r.info_notice, MAKER_LABELS),
      origin: infoNoticeValue(r.info_notice, ORIGIN_LABELS),
    };
  });
}

export interface EpContext {
  db: Db;
  siteUrl: string;
  settings: ShopSettings;
  /** 구매 적립 예정액 — 포인트 플러그인이 없으면 point 칸을 비운다 */
  previewEarn?: (amount: number) => Promise<number>;
}

async function cells(row: EpRow, c: EpContext): Promise<Record<string, string | number>> {
  // 분류가 없는 상품도 category_name1 은 필수다 — 비우면 네이버가 거절하므로 "기타" 로
  return {
    id: row.id,
    title: row.name,
    price_pc: row.price,
    link: toAbsoluteUrl(`/shop/${encodeURIComponent(row.slug)}`, c.siteUrl),
    image_link: toAbsoluteUrl(row.image_url ?? "", c.siteUrl),
    category_name1: row.cat1 ?? "기타",
    category_name2: row.cat2 ?? "",
    category_name3: row.cat3 ?? "",
    category_name4: row.cat4 ?? "",
    // 상품별 적립이 있으면 그것을(product-point.ts) — 주문할 때 쌓이는 것과 같은 계산
    point: c.previewEarn ? await previewProductEarn(row.point_mode, row.point_value, row.price, c.previewEarn) : "",
    review_count: row.review_count,
    // 상품 하나를 하나 살 때 — 주문서와 같은 계산(shipping.ts)
    shipping: singleItemShipping(row.shipping, row.price, c.settings),
    maker: row.maker,
    origin: row.origin,
  };
}

function tsv(columns: readonly string[], lines: Array<Record<string, string | number>>): string {
  return [columns.join("\t"), ...lines.map((l) => columns.map((k) => epCell(l[k])).join("\t"))].join("\n") + "\n";
}

/** 전체 EP — 지금 팔 수 있는 상품 전부 */
export async function naverFullEp(c: EpContext): Promise<string> {
  const rows = await loadRows(c.db, SELLABLE, null);
  const lines = [];
  for (const r of rows) lines.push(await cells(r, c));
  return tsv(EP_FULL_COLUMNS, lines);
}

/**
 * 요약 EP — `since` 뒤로 바뀐 상품.
 *
 *   I  그 사이에 새로 만들어졌고 팔 수 있다
 *   U  그 전부터 있었고 팔 수 있다(값·이름·사진이 바뀌었을 수 있다)
 *   D  내려야 한다 — 품절·숨김·임시저장으로 바뀌었거나 성인 상품이 됐거나 지워졌다
 *
 * 판매 중인데 재고가 0 이 된 상품은 수정 시각이 바뀌지 않는다(주문이 재고를 줄인다) — 그래서 그런 상품은 시각과
 * 상관없이 늘 D 로 싣는다. 이미 내려간 상품에 D 를 다시 보내는 것은 해가 없다.
 */
export async function naverSummaryEp(c: EpContext, since: Date): Promise<string> {
  const rows = await loadRows(
    c.db,
    sql`(p.updated_at >= ${since} OR (p.status = 'selling' AND NOT ${SELLABLE}))`,
    since,
  );
  const lines = [];
  for (const r of rows) {
    const base = await cells(r, c);
    lines.push({ ...base, class: r.sellable ? (r.is_new ? "I" : "U") : "D", update_time: r.updated });
  }
  // 지운 상품 — 행이 없으니 남겨 둔 기록으로 D 를 낸다(필수 칸은 비울 수 없어 지울 때의 값을 쓴다)
  const { rows: removed } = await c.db.execute(sql`
    SELECT product_id::text AS id, name, price, slug,
           to_char(removed_at AT TIME ZONE 'Asia/Seoul', 'YYYY-MM-DD HH24:MI:SS') AS updated
    FROM shop_ep_removed WHERE removed_at >= ${since} ORDER BY removed_at
  `);
  for (const r of removed) {
    lines.push({
      id: String(r.id), title: String(r.name), price_pc: Number(r.price),
      link: toAbsoluteUrl(`/shop/${encodeURIComponent(String(r.slug))}`, c.siteUrl),
      image_link: "", category_name1: "", category_name2: "", category_name3: "", category_name4: "",
      point: "", shipping: "", maker: "", origin: "", class: "D", update_time: String(r.updated),
    });
  }
  return tsv(EP_SUMMARY_COLUMNS, lines);
}
