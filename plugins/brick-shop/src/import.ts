import { sql } from "drizzle-orm";
import { uuidv7 } from "uuidv7";
import { PRODUCT_STATUS_LABEL, ShopError, type Db } from "./types.js";
import { localeTag, t } from "./i18n.js";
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
  // 영카트 it_sc_method 2 "사용자선택" — 손님이 주문서에서 선불 · 착불을 고른다
  "배송비선택": "shippingChoice", "사용자선택": "shippingChoice", "shipping_choice": "shippingChoice",
};

/** 내부 필드 → 관리 화면이 보내는 이름 (validateProduct 가 읽는 이름) */
const BODY_KEY: Record<string, string> = {
  slug: "slug", name: "name", price: "price", listPrice: "list_price", stock: "stock", status: "status",
  summary: "summary", description: "description", imageUrl: "image_url", sortOrder: "sort_order",
  freeShipping: "free_shipping", buyMinQty: "buy_min_qty", buyMaxQty: "buy_max_qty", taxFree: "tax_free",
  noCoupon: "no_coupon", adultOnly: "adult_only", shippingFee: "shipping_fee",
  shippingFreeOver: "shipping_free_over", shippingPerQty: "shipping_per_qty", shippingCod: "shipping_cod",
  shippingChoice: "shipping_choice",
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
 * 붙여넣은 표를 칸으로 나눈다.
 *
 * 탭이 있으면 탭이 구분자다(엑셀 복사가 그렇다). 없으면 쉼표다(CSV 파일을 열어 복사한 경우).
 *
 * **따옴표로 감싼 칸은 줄바꿈 · 구분자 · 따옴표("")를 품는다.** 엑셀은 줄을 바꿔 적은 칸(상세 설명)을
 * 복사하면 따옴표로 감싸 보낸다 — 전에는 줄부터 나눠서 설명 한 칸이 여러 줄로 부서졌고, 둘째 줄부터는
 * "주소가 비었다" 로 실패했다. 내려받은 목록을 고쳐 다시 붙여넣으려면 이것부터 맞아야 한다.
 *
 * 따옴표로 **시작하기만** 한 칸(`"특가" 머그컵`)은 글자 그대로다 — 닫는 따옴표 뒤에 구분자나 줄 끝이
 * 올 때만 감싼 칸으로 읽는다.
 */
export function parseTable(text: string): string[][] {
  const src = String(text ?? "").replace(/^\uFEFF/, "");
  const firstLine = src.slice(0, src.search(/\r?\n|$/));
  const sep = firstLine.includes("\t") ? "\t" : ",";
  const rows: string[][] = [];
  let row: string[] = [];
  let i = 0;
  const n = src.length;
  const endOfRow = (k: number) => k >= n || src[k] === "\n" || src[k] === "\r";
  while (i <= n) {
    let cell: string | null = null;
    if (src[i] === '"') {
      // 감싼 칸인지 끝까지 읽어 본다 — 아니면 글자 그대로 다시 읽는다
      let j = i + 1;
      let val = "";
      while (j < n) {
        if (src[j] === '"') {
          if (src[j + 1] === '"') { val += '"'; j += 2; continue; }
          let k = j + 1;
          while (k < n && (src[k] === " " || (src[k] === "\t" && sep !== "\t"))) k++;
          if (endOfRow(k) || src[k] === sep) { cell = val; i = k; }
          break;
        }
        val += src[j++];
      }
    }
    if (cell === null) {
      let j = i;
      while (j < n && src[j] !== sep && src[j] !== "\n" && src[j] !== "\r") j++;
      cell = src.slice(i, j);
      i = j;
    }
    row.push(cell);
    if (i < n && src[i] === sep) { i++; continue; }
    // 줄 끝 — 빈 줄은 버린다
    if (row.some((c) => c.trim())) rows.push(row);
    row = [];
    if (src[i] === "\r" && src[i + 1] === "\n") i += 2;
    else i++;
  }
  return rows;
}

/**
 * 수식으로 읽힐 칸 — 내려받을 때 앞에 ' 를 붙이고, 붙여넣을 때 뗀다.
 *
 * `=` · `+` · `-` · `@` 로 시작하는 칸을 엑셀은 수식으로 읽는다. "- 면 100%" 로 시작하는 설명은 #NAME? 이
 * 되어 다시 붙여넣으면 설명이 사라지고, 상품명에 `=HYPERLINK(…)` 를 넣어 둔 사람이 있으면 내려받은
 * 운영자의 엑셀이 그것을 실행한다(CSV 수식 주입).
 */
const FORMULA_START = /^[=+\-@\t\r]/;
export function guardFormula(v: string): string {
  return FORMULA_START.test(v) ? `'${v}` : v;
}
function unguardFormula(v: string): string {
  return v.startsWith("'") && FORMULA_START.test(v.slice(1)) ? v.slice(1) : v;
}

/**
 * 분류 — 이름으로 적고, **이름이 겹치면 "의류 > 상의" 처럼 경로로** 적는다.
 *
 * 전에는 이름 하나로 찾아서, "의류 > 상의" 와 "잡화 > 상의" 가 있으면 둘 중 나중에 읽힌 쪽으로
 * 조용히 들어갔다. 내려받기는 겹치는 이름만 경로로 쓴다.
 */
interface CategoryIndex {
  resolve(v: string): string | null;
  label(id: string | null): string;
}
async function categoryIndex(db: Db): Promise<CategoryIndex> {
  const { rows } = await db.execute(sql`SELECT id, name, parent_id FROM shop_categories`);
  const byId = new Map(rows.map((c) => [String(c.id), { name: String(c.name).trim(), parent: c.parent_id ? String(c.parent_id) : null }]));
  const pathOf = (id: string) => {
    const names: string[] = [];
    let cur: string | null = id;
    // 부모를 따라 올라간다 — 고리가 있어도 열 단계에서 멈춘다
    for (let d = 0; cur && d < 10; d++) {
      const c = byId.get(cur);
      if (!c) break;
      names.unshift(c.name);
      cur = c.parent;
    }
    return names.join(" > ");
  };
  const byName = new Map<string, string[]>();
  const byPath = new Map<string, string>();
  for (const [id, c] of byId) {
    byName.set(c.name, [...(byName.get(c.name) ?? []), id]);
    byPath.set(pathOf(id), id);
  }
  return {
    resolve(v) {
      if (!v) return null;
      if (v.includes(">")) {
        const id = byPath.get(v.split(">").map((x) => x.trim()).join(" > "));
        if (id) return id;
      }
      const ids = byName.get(v) ?? [];
      if (ids.length > 1) throw new ShopError(400, t("err.ambiguousCategory", { name: v, example: pathOf(ids[0]) }));
      if (!ids.length) throw new ShopError(400, t("err.noSuchCategory", { name: v }));
      return ids[0];
    },
    label(id) {
      const c = id ? byId.get(id) : undefined;
      if (!c || !id) return "";
      return (byName.get(c.name)?.length ?? 0) > 1 ? pathOf(id) : c.name;
    },
  };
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
           shipping_fee, shipping_free_over, shipping_per_qty, shipping_cod, shipping_choice,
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
  const table = parseTable(text);
  if (table.length < 2) throw new ShopError(400, "머리글 한 줄과 상품 한 줄 이상이 필요합니다.");
  if (table.length - 1 > maxRows) throw new ShopError(400, t("err.tooManyRows", { n: maxRows }));

  const rawHeader = table[0].map((c) => c.trim());
  const header = rawHeader.map(columnOf);
  if (!header.includes("slug") || !header.includes("name")) {
    throw new ShopError(400, "머리글에 주소(slug)와 상품명이 있어야 합니다.");
  }
  /** 오류에 적을 칸 이름 — 운영자가 붙여넣은 머리글 그대로 */
  const labelOf = (field: string) => rawHeader[header.indexOf(field)] ?? field;

  // 분류는 이름으로 적는다(운영자가 uuid 를 알 리 없다) — 미리 읽어 맞춘다
  const cats = await categoryIndex(db);

  const result: ImportResult = { created: 0, updated: 0, failed: [] };
  for (let i = 1; i < table.length; i++) {
    const cells = table[i];
    const row = new Map<string, string>();
    header.forEach((field, n) => { if (field) row.set(field, unguardFormula(cells[n] ?? "")); });
    // 줄 번호는 **엑셀의 행 번호**다 (머리글이 1번) — 운영자가 엑셀에서 찾아야 한다. 칸 안의 줄바꿈은 세지 않는다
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
        // 상세 설명은 앞뒤 줄바꿈까지 그대로 둔다 — 내려받아 그대로 붙여넣으면 바뀐 것이 없어야 한다
        const v = field === "description" ? raw : raw.trim();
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
          case "category":
            body.category_id = cats.resolve(v);
            break;
          case "freeShipping":
          case "taxFree":
          case "noCoupon":
          case "adultOnly":
          case "shippingCod":
          case "shippingChoice":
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
            shipping_choice = ${p.shippingChoice},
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
             shipping_fee, shipping_free_over, shipping_per_qty, shipping_cod, shipping_choice,
             buy_min_qty, buy_max_qty, point_mode, point_value)
          VALUES
            (${uuidv7()}, ${p.slug}, ${p.name}, ${p.price}, ${p.listPrice},
             ${p.stock}, ${p.status}, ${p.summary}, ${p.description},
             ${mainImage}, ${thumb}, ${JSON.stringify(images)}::jsonb, ${p.categoryId}::uuid, ${p.freeShipping},
             ${p.sortOrder}, ${p.taxFree}, ${p.adultOnly}, ${p.noCoupon},
             ${p.shippingFee}, ${p.shippingFreeOver}, ${p.shippingPerQty}, ${p.shippingCod}, ${p.shippingChoice},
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

/**
 * 내려받기의 칸 — **붙여넣기가 받는 머리글 그대로**다.
 *
 * 내려받은 파일을 엑셀에서 고쳐 범위를 복사해 붙여넣으면 그대로 돌아가야 한다(왕복). 그래서 칸 이름도,
 * 값의 표기(상태 "판매중" · 적립 "5%" · 예 · 아니오 1 · 0 · 분류 이름)도 붙여넣기가 읽는 모양으로 쓴다.
 * 영어 사이트는 영어 머리글(붙여넣기의 영문 별칭)과 상태 코드로 쓴다.
 */
const EXPORT_COLUMNS: Array<[field: string, ko: string, en: string]> = [
  ["slug", "주소", "slug"], ["name", "상품명", "name"], ["price", "판매가", "price"],
  ["listPrice", "정가", "list_price"], ["stock", "재고", "stock"], ["status", "상태", "status"],
  ["category", "분류", "category"], ["summary", "요약", "summary"], ["description", "설명", "description"],
  ["imageUrl", "대표이미지", "image_url"], ["images", "추가이미지", "images"], ["sortOrder", "진열순서", "sort_order"],
  ["freeShipping", "무료배송", "free_shipping"], ["point", "적립", "point"],
  ["buyMinQty", "최소구매수량", "buy_min_qty"], ["buyMaxQty", "최대구매수량", "buy_max_qty"],
  ["taxFree", "면세", "tax_free"], ["noCoupon", "쿠폰제외", "no_coupon"], ["adultOnly", "성인", "adult_only"],
  ["shippingFee", "상품별배송비", "shipping_fee"], ["shippingFreeOver", "무료배송기준", "shipping_free_over"],
  ["shippingPerQty", "몇개마다배송비", "shipping_per_qty"], ["shippingCod", "착불", "shipping_cod"],
  ["shippingChoice", "배송비선택", "shipping_choice"],
];

/**
 * 상품 목록 내려받기 — 관리 목록과 같은 조건(상태 · 분류 · 검색어)으로 좁힌 상품을 붙여넣기의 칸으로.
 *
 * 영카트는 엑셀로 올리기만 하고 내려받지 못한다. 그래서 가격을 한꺼번에 고치려면 상품마다 수정 화면을
 * 열거나, 올리기 양식을 처음부터 다시 채워야 한다. 여기서는 내려받아 → 엑셀에서 고치고 → 고친 범위를
 * 복사해 붙여넣는다. 붙여넣기는 머리글에 있는 칸만 고치므로, 판매가 열만 남기고 지워도 된다.
 *
 * 옵션 · 상품정보 제공고시 · 관련 상품은 싣지 않는다 — 붙여넣기가 받지 않는 칸을 내려 주면 고쳐 올려도
 * 반영되지 않아 운영자를 속인다.
 */
export async function exportProducts(
  db: Db,
  where: ReturnType<typeof sql>,
): Promise<{ headers: string[]; rows: string[][] }> {
  const en = localeTag() === "en-US";
  const cats = await categoryIndex(db);
  const { rows } = await db.execute(sql`
    SELECT p.slug, p.name, p.price, p.list_price, p.stock, p.status, p.category_id, p.summary, p.description,
           p.image_url, p.images, p.sort_order, p.free_shipping, p.point_mode, p.point_value,
           p.buy_min_qty, p.buy_max_qty, p.tax_free, p.no_coupon, p.adult_only,
           p.shipping_fee, p.shipping_free_over, p.shipping_per_qty, p.shipping_cod, p.shipping_choice
    FROM shop_products p ${where}
    ORDER BY p.sort_order, p.created_at DESC
  `);
  const num = (v: unknown) => (v === null || v === undefined ? "" : String(v));
  const yn = (v: unknown) => (v === true ? "1" : "0");
  const cell = (r: Record<string, unknown>, field: string): string => {
    switch (field) {
      case "listPrice": return num(r.list_price);
      case "status": {
        const code = String(r.status);
        return en ? code : PRODUCT_STATUS_LABEL[code] ?? code;
      }
      case "category": return cats.label(r.category_id ? String(r.category_id) : null);
      case "summary": return String(r.summary ?? "");
      case "description": return String(r.description ?? "");
      case "imageUrl": return String(r.image_url ?? "");
      case "images": return (Array.isArray(r.images) ? (r.images as unknown[]) : []).map(String).join(" | ");
      case "point":
        if (r.point_mode === "fixed") return String(r.point_value);
        if (r.point_mode === "rate") return `${r.point_value}%`;
        return en ? "default" : "기본";
      case "freeShipping": return yn(r.free_shipping);
      case "taxFree": return yn(r.tax_free);
      case "noCoupon": return yn(r.no_coupon);
      case "adultOnly": return yn(r.adult_only);
      case "shippingCod": return yn(r.shipping_cod);
      case "shippingChoice": return yn(r.shipping_choice);
      default: {
        const key = BODY_KEY[field] ?? field;
        return typeof r[key] === "string" ? (r[key] as string) : num(r[key]);
      }
    }
  };
  return {
    headers: EXPORT_COLUMNS.map(([, ko, enName]) => (en ? enName : ko)),
    rows: rows.map((r) => EXPORT_COLUMNS.map(([field]) => guardFormula(cell(r, field)))),
  };
}
