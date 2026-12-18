import { sql } from "drizzle-orm";

/** execute 만 있으면 된다 — 트랜잭션(tx)과 Db 둘 다 */
interface Exec {
  execute: (q: ReturnType<typeof sql>) => Promise<{ rows: Array<Record<string, unknown>> }>;
}

/**
 * 취소 · 반품된 주문 항목의 재고를 **깎은 곳으로** 되돌린다 — 주문 취소(orders.ts)와 반품 완료(returns.ts)가 같이 쓴다.
 *
 * 주문은 견적이 본 재고에서 깎는다(pricing.ts `stockFrom`): 옵션에 재고가 있으면 옵션, 비웠으면 상품.
 * 예전에는 옵션과 상품 **둘 다** 되돌려, 옵션 재고로 판 셔츠를 취소하면 깎은 적 없는 상품 재고가 늘었다.
 * 추가옵션(쇼핑백)은 제 재고만 쓴다 — 상품 재고 · 판매수량을 건드리지 않는다.
 */
export async function restoreItemStock(
  tx: Exec,
  item: Record<string, unknown>,
  qty: number,
): Promise<void> {
  if (qty <= 0) return;
  let toOption = false;
  if (item.option_id) {
    const { rows } = await tx.execute(sql`
      UPDATE shop_product_options SET stock = stock + ${qty}
      WHERE id = ${String(item.option_id)}::uuid AND stock IS NOT NULL
      RETURNING id
    `);
    toOption = rows.length > 0;
  }
  if (item.product_id && item.is_supply !== true) {
    await tx.execute(sql`
      UPDATE shop_products SET
        stock = CASE WHEN stock IS NULL OR ${toOption} THEN stock ELSE stock + ${qty} END,
        sold_count = greatest(0, sold_count - ${qty})
      WHERE id = ${String(item.product_id)}::uuid
    `);
  }
}
