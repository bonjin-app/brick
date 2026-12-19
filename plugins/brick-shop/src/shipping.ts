/**
 * 배송비 — 주문서 · 장바구니 · 상품 화면 · 구매 안내 · 네이버쇼핑 EP 가 모두 여기서 계산한다.
 * 같은 규칙을 화면마다 적으면 "상품 화면은 3,000원, 주문서는 6,000원" 이 된다.
 *
 * 상품은 셋 중 하나다 (영카트 shop.lib.php get_sendcost · get_item_sendcost 와 같은 모양):
 *   - 무료배송 — 받지 않는다
 *   - 상품별 배송비 — 그 상품을 산 금액 · 수량으로 따로 받는다 (옵션이 달라도 한 상품으로 센다)
 *   - 쇼핑몰 기본 — 기본 배송비를 **주문에 한 번** 받고, 할인 뒤 금액이 무료배송 기준 이상이면 받지 않는다
 * 주문의 배송비는 상품별 배송비의 합 + 기본 배송비다. 상품별 배송비를 받는 상품은 따로 받으므로
 * 쇼핑몰 무료배송 기준 금액에 넣지 않는다 (넣으면 비싼 가구 하나로 다른 상품의 배송비까지 사라진다).
 */
import type { ShopSettings } from "./types.js";

export interface ProductShipping {
  freeShipping: boolean;
  /** 상품별 배송비 — null 이면 쇼핑몰 기본 배송비 */
  shippingFee: number | null;
  /** 이 상품을 이 금액 이상 사면 받지 않는다 (0 이면 늘 받는다) */
  shippingFreeOver: number;
  /** 이 개수마다 한 번씩 받는다 (0 이면 수량과 관계없이 한 번) */
  shippingPerQty: number;
  /**
   * 착불 (영카트 it_sc_method 1) — 상품별 배송비를 받을 때 낸다. 주문 금액에 넣지 않고 따로 알린다.
   * 손님이 고르는 상품(shippingChoice)은 견적이 손님의 선택으로 이 값을 채운다(pricing.ts) — 계산은 이것만 본다.
   */
  shippingCod: boolean;
  /** 손님이 선불 · 착불을 고른다 (영카트 it_sc_method 2 "사용자선택") — 고르지 않으면 선불 */
  shippingChoice: boolean;
}

/** 금액별 차등 배송비의 한 구간 — 주문 금액이 over 이상이면 fee */
export interface ShippingStep {
  over: number;
  fee: number;
}

type BaseShippingSettings = Pick<ShopSettings, "shippingFee" | "freeShippingOver" | "shippingSteps">;

/**
 * "금액|배송비" 줄들 → 구간(금액 오름차순). 빈 줄은 건너뛴다.
 * 잘못된 줄이 있으면 그 줄 번호를 준다 — 저장(설정 화면)은 거절하고, 계산은 저장된(이미 검사한) 값만 읽는다.
 */
export function parseShippingSteps(text: string | null | undefined): { steps: ShippingStep[]; badLine: number | null } {
  const steps: ShippingStep[] = [];
  const lines = String(text ?? "").split(/\r?\n/);
  for (let i = 0; i < lines.length; i++) {
    const line = lines[i].trim();
    if (!line) continue;
    const m = /^([\d,]+)\s*(?:원)?\s*[|:]\s*([\d,]+)\s*(?:원)?$/.exec(line);
    const over = m ? Number(m[1].replace(/,/g, "")) : NaN;
    const fee = m ? Number(m[2].replace(/,/g, "")) : NaN;
    if (!Number.isSafeInteger(over) || !Number.isSafeInteger(fee) || over <= 0 || over > 100_000_000 || fee > 10_000_000) {
      return { steps: [], badLine: i + 1 };
    }
    steps.push({ over, fee });
  }
  steps.sort((a, b) => a.over - b.over);
  return { steps, badLine: null };
}

/**
 * 쇼핑몰 기본 배송비 — 무료배송 기준 이상이면 0, 아니면 넘은 구간 중 가장 높은 구간의 배송비, 구간을 하나도
 * 넘지 않았으면 기본 배송비. 영카트의 금액별 차등(get_sendcost)과 같은 모양이다 — 영카트 "20000;30000 / 4000;3000" 은
 * 기본 배송비 4,000 · "20000|3000" · 무료배송 기준 30,000 이다.
 */
export function baseShippingFee(amount: number, s: BaseShippingSettings): number {
  if (s.freeShippingOver > 0 && amount >= s.freeShippingOver) return 0;
  let fee = Math.max(0, Math.floor(s.shippingFee));
  for (const step of parseShippingSteps(s.shippingSteps).steps) {
    if (amount >= step.over) fee = step.fee;
  }
  return fee;
}

/** DB 행(shop_products 의 free_shipping · shipping_*)에서 */
export function productShipping(row: Record<string, unknown>): ProductShipping {
  const n = (v: unknown) => Math.max(0, Math.floor(Number(v ?? 0)) || 0);
  return {
    freeShipping: Boolean(row.free_shipping),
    shippingFee: row.shipping_fee === null || row.shipping_fee === undefined ? null : n(row.shipping_fee),
    shippingFreeOver: n(row.shipping_free_over),
    shippingPerQty: n(row.shipping_per_qty),
    shippingCod: row.shipping_cod === true,
    shippingChoice: row.shipping_choice === true,
  };
}

/** 자기 배송비를 따로 받는 상품인가 (무료배송이 우선한다) */
export function hasOwnShipping(p: ProductShipping): boolean {
  return !p.freeShipping && p.shippingFee !== null;
}

/** 상품별 배송비 — 그 상품을 산 금액(할인 전) · 수량으로 */
export function ownShippingFee(p: ProductShipping, amount: number, qty: number): number {
  if (!hasOwnShipping(p)) return 0;
  if (p.shippingFreeOver > 0 && amount >= p.shippingFreeOver) return 0;
  const times = p.shippingPerQty > 0 ? Math.ceil(Math.max(1, qty) / p.shippingPerQty) : 1;
  return (p.shippingFee ?? 0) * times;
}

export interface ShippingLine extends ProductShipping {
  productId: string;
  lineTotal: number;
  quantity: number;
  /** 추가옵션 항목 — 금액(조건부 무료 기준)에는 넣고 수량별 배송비의 수량에는 넣지 않는다(쇼핑백은 상자를 늘리지 않는다) */
  supply?: boolean;
}

export interface ShippingResult {
  /** 주문의 배송비 = 상품별 배송비의 합 + 기본 배송비 */
  fee: number;
  /** 쇼핑몰 기본 배송비로 받은 몫 */
  baseFee: number;
  /** 무료배송 기준과 견주는 금액 — 상품별 배송비 상품을 뺀, 할인 뒤 금액 */
  baseAmount: number;
  /** 착불 상품의 배송비 합 — fee 에 들지 않는다(결제하지 않고 받을 때 낸다) */
  codFee: number;
}

/**
 * 주문의 배송비.
 * @param subtotal 주문 가능한 항목의 합 (할인 전)
 * @param discount 상품 금액에서 깎은 돈 (쿠폰 + 등급) — 기본 배송비 상품 몫만큼 무료배송 기준 금액에서 뺀다
 */
export function orderShipping(
  lines: ShippingLine[],
  subtotal: number,
  discount: number,
  settings: BaseShippingSettings,
): ShippingResult {
  const own = new Map<string, { p: ProductShipping; amount: number; qty: number }>();
  let ownSubtotal = 0;
  let needsBase = false;
  for (const l of lines) {
    if (hasOwnShipping(l)) {
      const g = own.get(l.productId) ?? { p: l, amount: 0, qty: 0 };
      g.amount += l.lineTotal;
      if (!l.supply) g.qty += l.quantity;
      own.set(l.productId, g);
      ownSubtotal += l.lineTotal;
    } else if (!l.freeShipping) {
      needsBase = true;
    }
  }
  let ownFee = 0;
  let codFee = 0;
  // 착불 상품도 같은 규칙으로 센다(조건부 무료면 0) — 결제에 얹지 않고 "받을 때 N원" 으로 알린다
  for (const g of own.values()) {
    const f = ownShippingFee(g.p, g.amount, g.qty);
    if (g.p.shippingCod) codFee += f;
    else ownFee += f;
  }

  // 할인은 상품 금액에 비례해 나눈다 — 상품별 배송비 상품이 없으면 subtotal - discount 그대로다
  const rest = subtotal - ownSubtotal;
  const baseAmount = subtotal > 0 ? rest - Math.floor((discount * rest) / subtotal) : 0;
  // 기본 배송비 — 금액별 차등 구간까지 (baseShippingFee)
  const baseFee = needsBase ? baseShippingFee(baseAmount, settings) : 0;
  return { fee: ownFee + baseFee, baseFee, baseAmount, codFee };
}

/**
 * 상품 하나를 하나 살 때의 배송비 — 네이버쇼핑 EP (주문서의 계산과 같은 규칙, 수량 1개).
 * 착불이고 받을 배송비가 있으면 -1 (네이버 EP 의 착불 표기 — 영카트 get_item_sendcost2 도 -1 을 준다).
 */
export function singleItemShipping(
  p: ProductShipping,
  price: number,
  settings: BaseShippingSettings,
): number {
  const r = orderShipping([{ ...p, productId: "-", lineTotal: price, quantity: 1 }], price, 0, settings);
  return r.codFee > 0 ? -1 : r.fee;
}
