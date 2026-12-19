import { sql } from "drizzle-orm";
import { STOCK_RESTORING } from "./types.js";
import type { Db } from "./types.js";

/**
 * "이 주문에서 돌려준 돈" — 매출 리포트 · 대시보드 · 부가세 신고 · 회원 등급 실적이 **이 정의 하나**를 쓴다.
 *
 * 따로 적었더니 넷이 같은 구멍을 가졌다: 각자 "결제 총액 − 반품 환불액" 이라 적어서, 운영자가 주문을 "환불"·"취소"
 * 로 바꾸거나 결제 화면에서 부분 환불한 돈(반품 기록이 없다)이 매출로 남았다. 100만 원을 돌려줘도 매출은 100만 원이었고
 * 부가세 자료에도 남아 세금을 더 냈다. 정의는 주문마다:
 *
 *   - 반품 환불액과 결제 기록의 환불 누적액 중 **큰 쪽** — 카드 반품은 두 곳에 같은 돈이 적혀 더하면 두 번 빠지고,
 *     무통장 반품은 결제 기록이 없어 반품 쪽에만 있다.
 *   - 통째로 취소·환불된 상태인데 어느 기록에도 환불이 없으면(상태만 바꾼 주문 — 옮겨 온 주문 등) **전액**을 돌려준 것으로 본다.
 *   - 주문 총액을 넘지 않는다.
 *   - 신청만 한 반품은 세지 않는다 — 물건을 받기 전에는 환불되지 않는다. `completed` 만.
 *
 * 붙이는 방식: `LEFT JOIN LATERAL` 이라 **바깥 쿼리가 고른 주문에 대해서만** 계산한다(반품·결제 기록은 주문 인덱스로
 * 찾는다). 전에는 전체 주문·전체 결제를 훑고 집계한 뒤 붙여서 비용이 기간이 아니라 전체 이력에 비례했다 —
 * 등급 재계산(전 회원)과 대시보드(기간 없음)가 특히 그랬다.
 *
 * 쓰는 법: 바깥 쿼리의 주문 별칭이 `o` 여야 하고, 붙은 뒤 `r.refunded` · `r.return_shipping` 을 읽는다.
 */

/** 주문이 통째로 돌아간 상태 — 재고 복원과 같은 목록이다 (types.ts STOCK_RESTORING). 주문 별칭은 `o` */
export const fullyReversedSql = sql`o.status IN (${sql.join(STOCK_RESTORING.map((s) => sql`${s}`), sql`, `)})`;

export const orderRefundsJoin = sql`
  LEFT JOIN LATERAL (
    SELECT least(o.total, CASE
             WHEN ${fullyReversedSql} AND x.by_return = 0 AND x.by_payment = 0 THEN o.total
             ELSE greatest(x.by_return, x.by_payment)
           END) AS refunded,
           x.return_shipping AS return_shipping
    FROM (SELECT
      coalesce((SELECT sum(refund_amount) FROM shop_returns
                WHERE order_id = o.id AND status = 'completed'), 0) AS by_return,
      coalesce((SELECT sum(return_shipping_fee) FROM shop_returns
                WHERE order_id = o.id AND status = 'completed'), 0) AS return_shipping,
      coalesce((SELECT sum(refunded_amount) FROM shop_payments
                WHERE order_id = o.id), 0) AS by_payment
    ) x
  ) r ON true
`;

/**
 * 주문 항목 하나가 진 할인 — 부분 반품의 환불액과 상품 · 분류별 매출이 **이 정의 하나**를 쓴다.
 *
 *   항목에 적힌 상품 · 분류 쿠폰 할인(coupon_discount)
 *   + 나머지 할인(주문 쿠폰 · 등급 할인 · 포인트 = discount + point_used − item_coupon_discount) × 항목 금액 ÷ 상품 합계
 *
 * 예전에는 모든 할인을 상품 금액 비율로 나눴다. 상품 쿠폰이 생기면 그것이 틀린다 — 쿠폰 대상이 아닌 상품을 반품한
 * 손님이 남의 할인만큼 덜 돌려받는다. 상품 · 분류 쿠폰이 없는 주문(항목 몫이 0)은 예전과 같은 값이다.
 * 바깥 쿼리의 주문 별칭은 `o`, 항목 별칭은 `oi`.
 */
export const itemDiscountShareSql = sql`(oi.coupon_discount + CASE WHEN o.subtotal > 0
  THEN floor(((o.discount + coalesce(o.point_used, 0) - o.item_coupon_discount)::numeric * oi.line_total) / o.subtotal)
  ELSE 0 END)`;

/**
 * 주문의 면세 금액 — 현금영수증 · 세금계산서 · 부가세 신고가 **이 정의 하나**를 쓴다.
 *
 * 면세 항목의 상품별 매출(reports.ts 의 상품별 net)과 같은 계산이다: 항목 금액 − 돌려준 금액 − 그 항목이 진 할인
 * (`itemDiscountShareSql`). 쓰는 쪽이 받은 돈(총액 − 돌려준 돈)으로 자른다 — 통째로 돌아간 주문은 그 돈이 0 이라
 * 현금영수증은 거절되고 부가세 신고에서는 빠진다.
 *
 * 전에는 면세 항목의 **정가 × 남은 수량**이었다. 면세 상품(도서)에 상품 쿠폰 5,000원을 쓰면 실제로 받은 면세 금액은
 * 5,000원인데 10,000원을 면세로 적어서, 과세분이 그만큼 줄어 부가세를 덜 신고했다. 영카트도 면세 금액에서 상품 쿠폰을
 * 뺀다(`get_order_info` 의 `free_mny`). 주문 쿠폰 · 등급 할인 · 포인트는 영카트가 과세분에서 먼저 빼는 것과 달리 Brick 의
 * 할인 안분 규칙(상품 금액 비율)을 따른다 — 반품 환불액 · 상품별 매출과 같은 돈을 같은 몫으로 나눈다.
 * 배송비는 과세분이다. 바깥 쿼리의 주문 별칭은 `o`.
 */
export const orderTaxFreeSql = sql`coalesce((
  SELECT sum(greatest(0, oi.line_total - oi.refunded_amount - ${itemDiscountShareSql}))
  FROM shop_order_items oi
  WHERE oi.order_id = o.id AND oi.tax_free = true
), 0)`;

/** 주문 하나의 면세 금액 — orderTaxFreeSql 을 그대로 읽는다 (현금영수증 · 세금계산서 · PG 결제가 같이 쓴다) */
export async function orderTaxFreeAmount(db: Db, orderId: string): Promise<number> {
  const { rows } = await db.execute(sql`
    SELECT ${orderTaxFreeSql} AS amount FROM shop_orders o WHERE o.id = ${orderId}::uuid
  `);
  return Number(rows[0]?.amount ?? 0);
}

/**
 * PG 취소 한 번에 담을 **면세 몫**.
 *
 * PG 는 결제마다 면세 잔액을 따로 들고 있다(토스 taxFreeAmount, 포트원 amount.taxFree). 부분 취소에
 * 면세 몫을 적지 않으면 PG 는 전부 과세 취소로 친다 — 면세 상품을 반품해도 PG 의 카드 매출은
 * "과세가 줄고 면세는 그대로" 가 되어 우리가 신고하는 금액(orderTaxFreeSql)과 갈라진다.
 *
 * 몫은 새로 계산하지 않는다. **orderTaxFreeSql 이 얼마나 줄었는가** 다:
 * PG 가 아는 면세 잔액(승인 때 면세 − 지금까지 취소한 면세) 에서 지금 주문의 면세 금액을 뺀 것.
 * 반품은 상품의 환불액을 먼저 기록하고(트랜잭션) PG 를 나중에 부르므로, 이 시점의 orderTaxFreeSql 은
 * 이미 반품을 반영한다. 상품과 묶이지 않은 환불(운영자가 금액만 넣는 부분 환불)은 orderTaxFreeSql 을
 * 바꾸지 않으므로 과세 몫이 된다 — 부가세 신고도 같게 센다.
 *
 * 경계: 몫은 이번 취소 금액을 넘지 못하고, 과세 잔액이 모자라면 그만큼은 면세에서 나와야 한다
 * (PG 는 과세·면세 잔액을 넘는 취소를 거절한다). 남은 돈을 전부 돌려주면 면세 잔액도 전부다 — 따로 가르지
 * 않아도 이 하한이 그렇게 만든다(금액 − 과세 잔액 = 면세 잔액).
 */
export function pgTaxFreeCancel(p: {
  /** 이번 취소 금액 */
  amount: number;
  /** 취소 전 PG 잔액 (결제액 − 누적 환불액) */
  remaining: number;
  /** 취소 전 PG 면세 잔액 (승인 때 면세 − 누적 면세 취소) */
  taxFreeBalance: number;
  /** 지금 주문의 면세 금액 (orderTaxFreeSql) */
  orderTaxFreeNow: number;
}): number {
  const balance = Math.max(0, Math.min(p.taxFreeBalance, p.remaining));
  const taxableBalance = p.remaining - balance;
  const lo = Math.max(0, p.amount - taxableBalance);
  const hi = Math.min(p.amount, balance);
  const dropped = balance - Math.max(0, p.orderTaxFreeNow);
  return Math.min(hi, Math.max(lo, dropped));
}

/**
 * 같은 정의를 반품 계산에서 — 항목의 일부 수량만 돌려줄 때는 그 수량만큼. 두 몫을 각각 내림한다
 * (부분 반품은 여러 번 나뉘므로 매번 내림해 사업자가 손해 보지 않게 한다 — 오차는 몫마다 최대 1원).
 */
export function itemDiscountShare(
  order: { subtotal: number; discount: number; pointUsed: number; itemCouponDiscount: number },
  item: { unitPrice: number; quantity: number; couponDiscount: number },
  qty: number,
): number {
  const gross = item.unitPrice * qty;
  const own = item.quantity > 0 ? Math.floor((item.couponDiscount * qty) / item.quantity) : 0;
  const rest = Math.max(0, order.discount + order.pointUsed - order.itemCouponDiscount);
  const spread = order.subtotal > 0 ? Math.floor((rest * gross) / order.subtotal) : 0;
  return own + spread;
}
