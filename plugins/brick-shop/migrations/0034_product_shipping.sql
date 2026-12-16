-- 상품별 배송비 (영카트 it_sc_type 2 조건부 무료 · 3 유료 · 4 수량별)
--
-- 지금까지 배송비는 쇼핑몰 하나(기본 배송비 + 무료배송 기준 금액)와 상품의 "무료배송" 뿐이었다. 가구 · 생수처럼
-- 상품마다 배송비가 다르거나, 몇 개마다 상자가 하나 더 드는 상품은 받을 길이 없었다.
--
--   shipping_fee        NULL 이면 쇼핑몰 기본 배송비를 쓴다. 적으면 이 상품은 이 금액을 따로 받는다
--   shipping_free_over  이 상품을 이 금액 이상 사면 받지 않는다 (0 이면 늘 받는다)
--   shipping_per_qty    이 개수마다 한 번씩 받는다 (0 이면 수량과 관계없이 한 번)
--
-- 기존 상품은 모두 NULL — 지금과 같다.
ALTER TABLE shop_products
  ADD COLUMN IF NOT EXISTS shipping_fee int CHECK (shipping_fee >= 0),
  ADD COLUMN IF NOT EXISTS shipping_free_over int NOT NULL DEFAULT 0 CHECK (shipping_free_over >= 0),
  ADD COLUMN IF NOT EXISTS shipping_per_qty int NOT NULL DEFAULT 0 CHECK (shipping_per_qty >= 0);
