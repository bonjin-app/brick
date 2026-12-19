import { ShopError } from "./types.js";
import { parseImages } from "./options.js";

/**
 * 상품 입력 검증 — 관리 화면의 저장(POST · PUT)과 붙여넣기 등록(import.ts)이 함께 쓴다.
 *
 * 붙여넣기 등록이 따로 검사하던 때에는 두 길이 어긋났다: 주소 규칙이 달랐고(하이픈으로
 * 시작하는 주소가 붙여넣기로만 들어갔다), 상품별 배송비 · 적립 · 구매수량 같은 칸은
 * 붙여넣기로 넣을 길이 없었다. 규칙은 여기 한 곳에만 적는다.
 */
export const SLUG_RE = /^[a-z0-9][a-z0-9-]{0,148}$/;
export const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

export type ProductInput = ReturnType<typeof validateProduct>;

export function validateProduct(b: Record<string, unknown>) {
  const slug = String(b.slug ?? "").trim();
  const name = String(b.name ?? "").trim();
  if (!name) throw new ShopError(400, "상품명을 입력해주세요.");
  if (!SLUG_RE.test(slug)) throw new ShopError(400, "주소(slug)는 영문 소문자/숫자/하이픈만 사용합니다.");

  const price = Math.floor(Number(b.price ?? 0));
  if (!Number.isFinite(price) || price < 0) throw new ShopError(400, "판매가는 0원 이상이어야 합니다.");

  const listPrice = b.list_price === null || b.list_price === undefined || b.list_price === ""
    ? null : Math.floor(Number(b.list_price));
  if (listPrice !== null && (!Number.isFinite(listPrice) || listPrice < 0)) {
    throw new ShopError(400, "정가가 올바르지 않습니다.");
  }

  const stock = b.stock === null || b.stock === undefined || b.stock === ""
    ? null : Math.floor(Number(b.stock));
  if (stock !== null && (!Number.isFinite(stock) || stock < 0)) {
    throw new ShopError(400, "재고는 0 이상이어야 합니다.");
  }

  const status = String(b.status ?? "draft");
  if (!["draft", "selling", "soldout", "hidden"].includes(status)) {
    throw new ShopError(400, "판매 상태가 올바르지 않습니다.");
  }

  // 분류는 없어도 된다 (미분류 상품이 있다). 빈 문자열은 null 로 본다 —
  // 폼에서 "선택 없음"을 고르면 "" 가 온다.
  const rawCategory = b.category_id;
  const categoryId =
    rawCategory === null || rawCategory === undefined || String(rawCategory).trim() === ""
      ? null : String(rawCategory).trim();
  if (categoryId !== null && !UUID_RE.test(categoryId)) {
    throw new ShopError(400, "분류가 올바르지 않습니다.");
  }

  return {
    slug, name, price, listPrice, stock, status, categoryId,
    // 면세 상품 (도서·농수산물 등). 세금 증빙 금액 분해에 쓴다
    taxFree: b.tax_free === true || b.tax_free === "true",
    // 성인 상품 — 본인인증으로 19세 이상임을 확인한 회원만 보고 산다
    adultOnly: b.adult_only === true || b.adult_only === "true",
    noCoupon: b.no_coupon === true || b.no_coupon === "true",
    // 대표 이미지도 추가 이미지와 같은 주소 규칙 — 붙여넣기는 아무 글자나 img src 에 넣었다
    imageUrl: ((): string | null => {
      const v = String(b.image_url ?? "").trim();
      return v ? parseImages(v.replace(/\s+/g, " "))[0] : null;
    })(),
    summary: String(b.summary ?? "").trim() || null,
    description: String(b.description ?? ""),
    freeShipping: b.free_shipping === true,
    // 상품별 배송비 — 비우면 쇼핑몰 기본(null). 계산은 shipping.ts
    ...((): { shippingFee: number | null; shippingFreeOver: number; shippingPerQty: number; shippingCod: boolean; shippingChoice: boolean } => {
      const amount = (v: unknown, empty: number | null) => {
        if (v === null || v === undefined || String(v).trim() === "") return empty;
        const n = Number(v);
        if (!Number.isInteger(n) || n < 0 || n > 10_000_000) throw new ShopError(400, "상품별 배송비가 올바르지 않습니다.");
        return n;
      };
      const yes = (v: unknown) => v === true || v === "true";
      const cod = yes(b.shipping_cod);
      const choice = yes(b.shipping_choice);
      if (cod && choice) throw new ShopError(400, "착불과 손님이 고르는 배송비 결제는 함께 켤 수 없습니다.");
      const own = amount(b.shipping_fee, null) !== null;
      return {
        shippingFee: amount(b.shipping_fee, null),
        shippingFreeOver: amount(b.shipping_free_over, 0) ?? 0,
        shippingPerQty: amount(b.shipping_per_qty, 0) ?? 0,
        // 착불은 상품별 배송비에만 붙는다(영카트도 상품별 배송비일 때만 고른다) — 기본 배송비 상품은 주문에 한 번 받는다
        shippingCod: cod && own,
        // 사용자선택 (영카트 it_sc_method 2) — 손님이 주문서에서 고른다. 늘 착불인 상품과는 함께 켜지 않는다
        shippingChoice: choice && own,
      };
    })(),
    sortOrder: Math.floor(Number(b.sort_order ?? 0)) || 0,
    // 상품별 구매 적립 — 계산은 product-point.ts
    ...((): { pointMode: string; pointValue: number } => {
      const mode = String(b.point_mode ?? "").trim() || "default";
      if (!["default", "fixed", "rate"].includes(mode)) throw new ShopError(400, "구매 적립 방식이 올바르지 않습니다.");
      const raw = b.point_value;
      const value = raw === null || raw === undefined || String(raw).trim() === "" ? 0 : Number(raw);
      if (!Number.isInteger(value) || value < 0 || value > 1_000_000 || (mode === "rate" && value > 100)) {
        throw new ShopError(400, "구매 적립 값이 올바르지 않습니다.");
      }
      return { pointMode: mode, pointValue: value };
    })(),
    // 최소 · 최대 구매수량 (0 이면 제한 없음). 계산은 pricing.ts
    ...((): { buyMinQty: number; buyMaxQty: number } => {
      const q = (v: unknown) => {
        if (v === null || v === undefined || String(v).trim() === "") return 0;
        const n = Number(v);
        if (!Number.isInteger(n) || n < 0 || n > 9999) throw new ShopError(400, "구매수량 제한이 올바르지 않습니다.");
        return n;
      };
      const buyMinQty = q(b.buy_min_qty);
      const buyMaxQty = q(b.buy_max_qty);
      if (buyMaxQty > 0 && buyMinQty > buyMaxQty) throw new ShopError(400, "최소 구매수량이 최대 구매수량보다 큽니다.");
      return { buyMinQty, buyMaxQty };
    })(),
    // 정기배송 주기. 빈 값이면 일반 상품
    subInterval: ((): string | null => {
      const v = String(b.sub_interval ?? "").trim();
      if (!v) return null;
      if (!["week", "month"].includes(v)) throw new ShopError(400, "정기배송 주기가 올바르지 않습니다.");
      return v;
    })(),
  };
}
