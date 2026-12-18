import { sql } from "drizzle-orm";
import { uuidv7 } from "uuidv7";
import { PRODUCT_STATUS_LABEL, ShopError, type Db } from "./types.js";
import { t } from "./i18n.js";
import { parseImages } from "./options.js";
import { validateProduct } from "./product-input.js";

/**
 * 상품 붙여넣기 등록.
 *
 * 폼은 한 번에 하나다. 쇼핑몰을 옮겨 오는 날 상품 이백 개를 이백 번 입력할 수는 없다 —
 * 그래서 기존 가게는 이사를 포기하고, 설치형 CMS 는 "새로 시작하는 사람"만의 것이 된다.
 *
 * 원본은 대개 엑셀이므로 **붙여넣기**를 받는다. 엑셀에서 범위를 복사하면 탭으로 구분된
 * 텍스트가 그대로 오고, 파일로 받을 때 앞에 붙는 세 단계(다른 이름으로 저장 → 형식 고르기
 * → 업로드)가 사라진다.
 *
 * **검사는 관리 화면의 저장과 같다**(`product-input.ts` 의 validateProduct). 여기서는 엑셀의 표기
 * ("12,000원" · "판매중" · 분류 이름 · "5%")를 관리 화면이 보내는 값으로 바꾸기만 한다.
 *
 * **수정은 머리글에 있는 칸만 바꾼다.** 전에는 머리글에 없는 칸을 빈 값으로 덮어써서, 가격만
 * 고치려고 "주소 · 상품명 · 판매가" 를 붙여넣으면 설명 · 이미지 · 분류가 지워지고 재고가 무제한,
 * 숨긴 상품이 판매중이 됐다(재고만 고치면 판매가가 0원이 됐다).
 */

/** 열 이름 → 내부 필드. 한글·영문 둘 다 받는다 (엑셀 원본의 머리글이 무엇일지 모른다). 띄어쓰기는 무시한다 */
const COLUMNS: Record<string, string> = {
  "주소": "slug", "slug": "slug", "코드": "slug", "상품코드": "slug",
  "상품명": "name", "이름": "name", "name": "name",
  "판매가": "price", "가격": "price", "price": "price",
  "정가": "listPrice", "소비자가": "listPrice", "시중가격": "listPrice", "list_price": "listPrice", "listprice": "listPrice",
  "재고": "stock", "재고수량": "stock", "stock": "stock",
  "상태": "status", "판매상태": "status", "status": "status",
  "요약": "summary", "간단설명": "summary", "기본설명": "summary", "summary": "summary",
  "설명": "description", "상세설명": "description", "description": "description",
  "분류": "category", "카테고리": "category", "category": "category",
  "대표이미지": "imageUrl", "이미지": "imageUrl", "image_url": "imageUrl", "image": "imageUrl",
  "추가이미지": "images", "images": "images",
  "진열순서": "sortOrder", "순서": "sortOrder", "출력순서": "sortOrder", "sort_order": "sortOrder",
  "무료배송": "freeShipping", "free_shipping": "freeShipping",
  // 영카트 엑셀 일괄등록의 칸(it_point · it_buy_min_qty · it_buy_max_qty · it_notax)과 Brick 의 상품별 칸
  "적립": "point", "구매적립": "point", "포인트": "point", "point": "point",
  "최소구매수량": "buyMinQty", "buy_min_qty": "buyMinQty",
  "최대구매수량": "buyMaxQty", "buy_max_qty": "buyMaxQty",
  "면세": "taxFree", "과세유형": "taxFree", "tax_free": "taxFree",
  "쿠폰제외": "noCoupon", "쿠폰적용제외": "noCoupon", "no_coupon": "noCoupon",
  "성인": "adultOnly", "성인상품": "adultOnly", "adult_only": "adultOnly",
  "상품별배송비": "shippingFee", "배송비": "shippingFee", "shipping_fee": "shippingFee",
  "무료배송기준": "shippingFreeOver", "배송비무료기준": "shippingFreeOver", "shipping_free_over": "shippingFreeOver",
  "몇개마다배송비": "shippingPerQty", "수량별배송": "shippingPerQty", "shipping_per_qty": "shippingPerQty",
  "착불": "shippingCod", "shipping_cod": "shippingCod",
};

/** 내부 필드 → 관리 화면이 보내는 이름 (validateProduct 가 읽는 이름) */
const BODY_KEY: Record<string, string> = {
  slug: "slug", name: "name", price: "price", listPrice: "list_price", stock: "stock", status: "status",
  summary: "summary", description: "description", imageUrl: "image_url", sortOrder: "sort_order",
  freeShipping: "free_shipping", buyMinQty: "buy_min_qty", buyMaxQty: "buy_max_qty", taxFree: "tax_free",
  noCoupon: "no_coupon", adultOnly: "adult_only", shippingFee: "shipping_fee",
  shippingFreeOver: "shipping_free_over", shippingPerQty: "shipping_per_qty", shippingCod: "shipping_cod",
};

/** 머리글 이름을 내부 필드로 — "최소 구매수량" 처럼 띄어 써도 된다 */
function columnOf(h: string): string {
  const k = h.trim().replace(/\s+/g, "");
  return COLUMNS[k.toLowerCase()] ?? COLUMNS[k] ?? "";
}

/** 상태 한글 표기도 받는다 — 엑셀에는 "판매중"이라고 적혀 있다 */
const STATUS_BY_LABEL: Record<string, string> = Object.fromEntries(
  Object.entries(PRODUCT_STATUS_LABEL).map(([value, label]) => [label, value]),
);

export interface ImportResult {
  created: number;
  updated: number;
  failed: Array<{ line: number; message: string }>;
}

/**
 * 한 줄을 칸으로 나눈다.
 *
 * 탭이 있으면 탭이 구분자다(엑셀 복사가 그렇다). 없으면 쉼표이고, 그때는 따옴표 안의
 * 쉼표를 지켜야 한다 — 상품명에 쉼표가 들어간다("머그컵, 화이트").
 */
function splitLine(line: string, sep: string): string[] {
  if (sep === "\t") return line.split("\t").map((c) => c.trim());
  const cells: string[] = [];
  let cur = "";
  let quoted = false;
  for (let i = 0; i < line.length; i++) {
    const ch = line[i];
    if (quoted) {
      if (ch === '"') {
        if (line[i + 1] === '"') { cur += '"'; i++; } // "" 는 따옴표 하나
        else quoted = false;
      } else cur += ch;
    } else if (ch === '"') quoted = true;
    else if (ch === ",") { cells.push(cur.trim()); cur = ""; }
    else cur += ch;
  }
  cells.push(cur.trim());
  return cells;
}

const YES = ["1", "y", "yes", "true", "o", "예", "네", "사용", "면세", "착불"];
const NO = ["", "0", "n", "no", "false", "x", "아니오", "아니요", "미사용", "과세", "선불"];

/** 예 · 아니오 칸 — 모르는 값을 "아니오" 로 삼키지 않는다 (오타가 조용히 과세 · 선불이 된다) */
function yesNo(v: string, label: string): boolean {
  const s = v.trim().toLowerCase();
  if (YES.includes(s)) return true;
  if (NO.includes(s)) return false;
  throw new ShopError(400, t("err.importYesNo", { column: label, value: v.slice(0, 20) }));
}

/** "12,000원" · "30개" → 숫자 문자열. 비면 "" (관리 화면의 빈 칸과 같다) */
function amountText(v: string, label: string): string {
  const s = v.replace(/[,\s원개]/g, "");
  if (!s) return "";
  if (!/^-?\d+(\.\d+)?$/.test(s)) throw new ShopError(400, t("err.importNotNumber", { column: label }));
  return s;
}

/**
 * 구매 적립 칸 — 영카트처럼 한 칸으로 적는다.
 * "500" 은 1개마다 500점, "5%" 는 낸 금액의 5%, 비우거나 "기본" 은 쇼핑몰 적립률.
 */
function pointCell(v: string): { point_mode: string; point_value: string } {
  const s = v.trim();
  if (!s || s === "기본" || s.toLowerCase() === "default") return { point_mode: "default", point_value: "" };
  const rate = s.endsWith("%");
  return { point_mode: rate ? "rate" : "fixed", point_value: amountText(rate ? s.slice(0, -1) : s, "적립") };
}

/** 수정할 때 바탕이 되는 지금 값 — 관리 화면이 GET 으로 받는 이름 그대로 */
async function currentBody(db: Db, slug: string): Promise<Record<string, unknown> | null> {
  const { rows } = await db.execute(sql`
    SELECT id, slug, name, price, list_price, stock, status, image_url, thumb_url, summary, description,
           free_shipping, sort_order, category_id, tax_free, adult_only, no_coupon, sub_interval,
           shipping_fee, shipping_free_over, shipping_per_qty, shipping_cod,
           buy_min_qty, buy_max_qty, point_mode, point_value, images
    FROM shop_products WHERE slug = ${slug} LIMIT 1
  `);
  return rows[0] ?? null;
}

/**
 * 붙여넣은 표를 상품으로 넣는다. **주소(slug)가 있으면 수정, 없으면 등록**이다 —
 * 같은 파일을 두 번 붙여넣어도 상품이 두 벌 생기지 않는다.
 *
 * 실패한 줄은 건너뛰고 나머지를 넣는다. 오타 하나로 이백 줄을 막으면 운영자는 어느 줄이
 * 문제인지 찾다가 그만둔다 — 대신 몇 번째 줄이 왜 실패했는지 정확히 돌려준다.
 *
 * 빈 칸은 관리 화면에서 칸을 비운 것과 같다(재고를 비우면 무제한, 상품별 배송비를 비우면 쇼핑몰 기본).
 * 상태만 예외다 — 새 상품은 판매중, 있는 상품은 그대로.
 */
export async function importProducts(
  db: Db,
  text: string,
  opts: { maxRows?: number; thumbFor?: (url: string | null) => Promise<string | null> } = {},
): Promise<ImportResult> {
  const maxRows = opts.maxRows ?? 500;
  const lines = String(text ?? "").split(/\r?\n/).filter((l) => l.trim());
  if (lines.length < 2) throw new ShopError(400, "머리글 한 줄과 상품 한 줄 이상이 필요합니다.");
  if (lines.length - 1 > maxRows) throw new ShopError(400, t("err.tooManyRows", { n: maxRows }));

  const sep = lines[0].includes("\t") ? "\t" : ",";
  const rawHeader = splitLine(lines[0], sep);
  const header = rawHeader.map(columnOf);
  if (!header.includes("slug") || !header.includes("name")) {
    throw new ShopError(400, "머리글에 주소(slug)와 상품명이 있어야 합니다.");
  }
  /** 오류에 적을 칸 이름 — 운영자가 붙여넣은 머리글 그대로 */
  const labelOf = (field: string) => rawHeader[header.indexOf(field)] ?? field;

  // 분류는 이름으로 적는다(운영자가 uuid 를 알 리 없다) — 미리 읽어 맞춘다
  const { rows: cats } = await db.execute(sql`SELECT id, name FROM shop_categories`);
  const catByName = new Map(cats.map((c) => [String(c.name).trim(), String(c.id)]));

  const result: ImportResult = { created: 0, updated: 0, failed: [] };
  for (let i = 1; i < lines.length; i++) {
    const cells = splitLine(lines[i], sep);
    const row = new Map<string, string>();
    header.forEach((field, n) => { if (field) row.set(field, cells[n] ?? ""); });
    // 줄 번호는 **붙여넣은 그대로**다 (머리글이 1번 줄) — 운영자가 엑셀에서 찾아야 한다
    const line = i + 1;
    try {
      const slug = row.get("slug")?.trim() ?? "";
      const name = row.get("name")?.trim() ?? "";
      if (!slug || !name) throw new ShopError(400, "주소(slug)와 상품명은 비울 수 없습니다.");

      const existing = await currentBody(db, slug);
      // 새 상품은 판매가가 있어야 한다 — 전에는 머리글에 판매가가 없으면 0원짜리 판매중 상품이 생겼다
      if (!existing && !row.has("price")) throw new ShopError(400, "새 상품에는 판매가가 필요합니다.");
      // 수정이면 지금 값 위에 붙여넣은 칸만 얹는다. 등록이면 빈 상품 위에
      const body: Record<string, unknown> = existing ? { ...existing } : { status: "selling" };

      for (const [field, raw] of row) {
        const v = raw.trim();
        const label = labelOf(field);
        switch (field) {
          case "price":
          case "listPrice":
          case "stock":
          case "sortOrder":
          case "buyMinQty":
          case "buyMaxQty":
          case "shippingFee":
          case "shippingFreeOver":
          case "shippingPerQty": {
            const n = amountText(v, label);
            // 판매가는 비울 수 없다 — 전에는 빈 칸이 0원으로 들어갔다
            if (field === "price" && !n) throw new ShopError(400, "판매가가 숫자가 아닙니다.");
            body[BODY_KEY[field]] = n;
            break;
          }
          case "status": {
            if (!v) break; // 새 상품은 판매중, 있는 상품은 그대로
            const status = v in PRODUCT_STATUS_LABEL ? v : STATUS_BY_LABEL[v];
            if (!status) throw new ShopError(400, t("err.unknownStatus", { status: v }));
            body.status = status;
            break;
          }
          case "category": {
            const categoryId = v ? catByName.get(v) : null;
            if (v && !categoryId) throw new ShopError(400, t("err.noSuchCategory", { name: v }));
            body.category_id = categoryId ?? null;
            break;
          }
          case "freeShipping":
          case "taxFree":
          case "noCoupon":
          case "adultOnly":
          case "shippingCod":
            body[BODY_KEY[field]] = yesNo(v, label);
            break;
          case "point":
            Object.assign(body, pointCell(v));
            break;
          case "images":
            // 한 칸에 여러 장 — 띄어 쓰거나 | 로 나눈다 (엑셀 칸에는 줄을 바꿔 넣기 어렵다)
            body.images = parseImages(v.split(/[\s|]+/).filter(Boolean).join("\n"));
            break;
          default:
            body[BODY_KEY[field]] = v;
        }
      }

      const p = validateProduct(body);
      const images = Array.isArray(body.images) ? (body.images as string[]) : [];
      // 대표 이미지가 비면 추가 이미지의 첫 장 — 관리 화면의 저장과 같다
      const mainImage = p.imageUrl ?? images[0] ?? null;
      const thumb = existing && mainImage === (existing.image_url ?? null)
        ? (existing.thumb_url as string | null) ?? null
        : (await opts.thumbFor?.(mainImage)) ?? null;

      if (existing) {
        await db.execute(sql`
          UPDATE shop_products SET
            name = ${p.name}, price = ${p.price}, list_price = ${p.listPrice},
            stock = ${p.stock}, status = ${p.status}, summary = ${p.summary},
            description = ${p.description}, image_url = ${mainImage}, thumb_url = ${thumb},
            images = ${JSON.stringify(images)}::jsonb,
            category_id = ${p.categoryId}::uuid, free_shipping = ${p.freeShipping}, sort_order = ${p.sortOrder},
            tax_free = ${p.taxFree}, adult_only = ${p.adultOnly}, no_coupon = ${p.noCoupon},
            shipping_fee = ${p.shippingFee}, shipping_free_over = ${p.shippingFreeOver},
            shipping_per_qty = ${p.shippingPerQty}, shipping_cod = ${p.shippingCod},
            buy_min_qty = ${p.buyMinQty}, buy_max_qty = ${p.buyMaxQty},
            point_mode = ${p.pointMode}, point_value = ${p.pointValue},
            updated_at = now()
          WHERE id = ${String(existing.id)}::uuid
        `);
        result.updated++;
      } else {
        await db.execute(sql`
          INSERT INTO shop_products
            (id, slug, name, price, list_price, stock, status, summary, description,
             image_url, thumb_url, images, category_id, free_shipping, sort_order, tax_free, adult_only, no_coupon,
             shipping_fee, shipping_free_over, shipping_per_qty, shipping_cod,
             buy_min_qty, buy_max_qty, point_mode, point_value)
          VALUES
            (${uuidv7()}, ${p.slug}, ${p.name}, ${p.price}, ${p.listPrice},
             ${p.stock}, ${p.status}, ${p.summary}, ${p.description},
             ${mainImage}, ${thumb}, ${JSON.stringify(images)}::jsonb, ${p.categoryId}::uuid, ${p.freeShipping},
             ${p.sortOrder}, ${p.taxFree}, ${p.adultOnly}, ${p.noCoupon},
             ${p.shippingFee}, ${p.shippingFreeOver}, ${p.shippingPerQty}, ${p.shippingCod},
             ${p.buyMinQty}, ${p.buyMaxQty}, ${p.pointMode}, ${p.pointValue})
        `);
        result.created++;
      }
    } catch (err) {
      // 오류 문장은 번역 키다 — 영어 사이트에는 영어로 돌려준다
      result.failed.push({ line, message: t(err instanceof Error ? err.message : String(err)) });
    }
  }
  return result;
}
