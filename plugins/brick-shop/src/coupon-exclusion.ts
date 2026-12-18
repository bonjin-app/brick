import { sql } from "drizzle-orm";
import { ShopError, type Db } from "./types.js";

/*
 * 쿠폰 적용 제외 (영카트 it_nocoupon · ca_nocoupon) — 판정은 여기 한 곳.
 *
 * 상품에 표시했거나, 그 상품의 분류나 위 분류 중 하나에 표시했으면 어느 쿠폰도 그 상품을 깎지 않는다.
 * 영카트는 이 표시를 쿠폰을 만들 때만 본다(그 상품 · 분류를 대상으로 고를 수 없다) — 주문 전체 쿠폰은
 * 표시한 상품까지 깎았다. 상품권처럼 쿠폰을 얹으면 손해인 상품을 빼려고 표시하는 것이니 주문에서도 뺀다.
 */

/** 이 상품이 쿠폰 적용 제외인가 — 상품 별칭은 `p`. 분류는 10단까지 올라간다(순환 분류가 있어도 끝난다) */
export const couponExcludedSql = sql`(p.no_coupon OR EXISTS (
  WITH RECURSIVE up AS (
    SELECT id, parent_id, no_coupon, 0 AS depth FROM shop_categories WHERE id = p.category_id
    UNION ALL
    SELECT c.id, c.parent_id, c.no_coupon, up.depth + 1
    FROM shop_categories c JOIN up ON c.id = up.parent_id WHERE up.depth < 10
  )
  SELECT 1 FROM up WHERE up.no_coupon))`;

/**
 * 상품 · 분류 쿠폰의 대상으로 제외된 상품이나 분류를 고르면 막는다 — 만들어 봐야 쓸 수 없는 쿠폰이다
 * (영카트 couponformupdate.php 와 같다). 분류는 그 분류나 위 분류에 표시했으면 아래 상품이 모두 빠지니 막는다.
 */
export async function assertCouponTargetAllowed(
  db: Db,
  c: { targetType: string; targetProductId: string | null; targetCategoryId: string | null },
): Promise<void> {
  if (c.targetType === "product" && c.targetProductId) {
    const { rows } = await db.execute(sql`
      SELECT ${couponExcludedSql} AS x FROM shop_products p WHERE p.id = ${c.targetProductId}::uuid LIMIT 1
    `);
    if (rows[0]?.x === true) throw new ShopError(400, "쿠폰 적용 제외 상품은 할인 대상으로 고를 수 없습니다.");
  }
  if (c.targetType === "category" && c.targetCategoryId) {
    const { rows } = await db.execute(sql`
      WITH RECURSIVE up AS (
        SELECT id, parent_id, no_coupon, 0 AS depth FROM shop_categories WHERE id = ${c.targetCategoryId}::uuid
        UNION ALL
        SELECT c.id, c.parent_id, c.no_coupon, up.depth + 1
        FROM shop_categories c JOIN up ON c.id = up.parent_id WHERE up.depth < 10
      )
      SELECT 1 FROM up WHERE up.no_coupon LIMIT 1
    `);
    if (rows.length) throw new ShopError(400, "쿠폰 적용 제외 분류는 할인 대상으로 고를 수 없습니다.");
  }
}
