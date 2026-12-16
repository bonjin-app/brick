-- 상품 · 분류 쿠폰 (영카트 상품쿠폰 · 분류쿠폰)
--
-- 지금 쿠폰은 주문 금액 전체에서만 깎는다. "이 상품 3,000원 할인" · "주방용품 10%" 같은 쿠폰을 만들 수 없었고,
-- 영카트에서 옮긴 상품 · 분류 쿠폰은 버려야 했다.

ALTER TABLE shop_coupons
  /** order(주문 전체) · product(그 상품) · category(그 분류와 아래 분류) */
  ADD COLUMN IF NOT EXISTS target_type varchar(10) NOT NULL DEFAULT 'order'
    CHECK (target_type IN ('order', 'product', 'category')),
  /**
   * 대상 상품 또는 분류. 외래 키를 걸지 않는다 — 대상이 지워질 때 SET NULL 이면 **주문 전체 쿠폰으로 넓어지고**
   * (정하지 않은 상품에 할인이 붙는다) CASCADE 면 회원 쿠폰함의 쿠폰이 말없이 사라진다. 대상이 없으면 쓸 수 없는
   * 쿠폰이 되고, 운영자가 고치거나 지운다.
   */
  ADD COLUMN IF NOT EXISTS target_id uuid;

ALTER TABLE shop_order_items
  /**
   * 이 항목이 진 상품 · 분류 쿠폰 할인 — 주문할 때 대상 항목에만 나눠 적는다.
   * 부분 반품 · 상품별 매출이 할인을 주문 전체에 고르게 나누면, 쿠폰과 상관없는 상품을 반품한 손님이 남의 할인만큼
   * 덜 돌려받는다. 주문 전체 쿠폰 · 등급 할인 · 포인트는 여기에 적지 않는다(지금처럼 상품 금액 비율로 나눈다).
   */
  ADD COLUMN IF NOT EXISTS coupon_discount integer NOT NULL DEFAULT 0 CHECK (coupon_discount >= 0);

ALTER TABLE shop_orders
  /** 항목에 나눠 적은 쿠폰 할인의 합 — 나머지 할인(discount + point_used − 이것)만 비율로 나눈다 */
  ADD COLUMN IF NOT EXISTS item_coupon_discount integer NOT NULL DEFAULT 0 CHECK (item_coupon_discount >= 0);
