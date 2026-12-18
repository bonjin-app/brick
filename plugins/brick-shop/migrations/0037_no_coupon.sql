-- 쿠폰 적용 제외 (영카트 it_nocoupon · ca_nocoupon)
--
-- 상품권 · 이미 크게 할인한 상품처럼 쿠폰을 더 얹으면 손해인 상품을 쿠폰에서 뺄 길이 없었다 —
-- 주문 전체 쿠폰이 담긴 상품을 모두 깎았다. 분류에 표시하면 그 분류와 아래 분류의 상품이 빠진다.
-- 판정은 coupon-exclusion.ts 한 곳(couponExcludedSql).
ALTER TABLE shop_products ADD COLUMN IF NOT EXISTS no_coupon boolean NOT NULL DEFAULT false;
ALTER TABLE shop_categories ADD COLUMN IF NOT EXISTS no_coupon boolean NOT NULL DEFAULT false;
