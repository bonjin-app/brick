/**
 * 상품별 구매 적립 (영카트 it_point_type · it_point) — 상품 화면 · EP · 주문이 같은 계산을 쓴다.
 *
 *   default  포인트 확장의 적립률 (결제 금액 × N%) — 계산은 포인트 쪽이 한다
 *   fixed    1개마다 point_value 점
 *   rate     그 상품을 실제로 낸 금액(할인 · 포인트 사용 몫을 뺀)의 point_value %
 *
 * 상품별 적립은 주문할 때 항목에 적어 두고(shop_order_items.point_earn), 결제완료 알림(`shop.order.paid`)이
 * 그 합을 `customEarn` 으로, 나머지 결제 금액을 `amount` 로 넘긴다 — 같은 돈에 두 번 쌓이지 않는다.
 */
export type PointMode = "default" | "fixed" | "rate";

export function pointMode(v: unknown): PointMode {
  return v === "fixed" || v === "rate" ? v : "default";
}

/** 그 항목의 상품별 적립 — 쇼핑몰 적립률을 따르면 null */
export function lineEarn(mode: PointMode, value: number, quantity: number, paidAmount: number): number | null {
  const v = Math.max(0, Math.floor(Number(value) || 0));
  if (mode === "fixed") return v * Math.max(0, quantity);
  if (mode === "rate") return Math.floor((Math.max(0, paidAmount) * Math.min(100, v)) / 100);
  return null;
}

/** 상품 화면 · EP 의 "구매 시 N점" — 1개, 할인 없이 */
export async function previewProductEarn(
  mode: PointMode,
  value: number,
  price: number,
  previewEarn: ((amount: number) => Promise<number>) | undefined,
): Promise<number> {
  const own = lineEarn(mode, value, 1, price);
  if (own !== null) return own;
  return previewEarn ? Math.max(0, Math.floor(await previewEarn(price).catch(() => 0))) : 0;
}
