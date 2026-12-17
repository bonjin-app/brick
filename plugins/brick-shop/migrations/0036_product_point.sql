-- 상품별 구매 적립 (영카트 it_point_type · it_point)
--
-- 구매 적립은 포인트 확장의 적립률(결제 금액 × N%) 하나뿐이었다. 영카트는 상품마다 적립을 정한다 —
-- "이 상품은 500점", "이 상품은 5%". 옮겨 오면 그 설정이 사라지고 모든 상품이 같은 비율로 쌓였다.
--
--   point_mode   default 쇼핑몰(포인트 확장) 적립률 · fixed 1개마다 point_value 점 · rate 그 상품 결제 금액의 point_value %
--   shop_order_items.point_earn  주문할 때 정한 그 항목의 적립 (NULL 이면 적립률을 따른다) — 입금을 기다리는 동안
--                                운영자가 상품 설정을 바꿔도 주문할 때 본 적립이 그대로 쌓인다
ALTER TABLE shop_products
  ADD COLUMN IF NOT EXISTS point_mode varchar(10) NOT NULL DEFAULT 'default'
    CHECK (point_mode IN ('default', 'fixed', 'rate')),
  ADD COLUMN IF NOT EXISTS point_value int NOT NULL DEFAULT 0 CHECK (point_value >= 0);

ALTER TABLE shop_order_items ADD COLUMN IF NOT EXISTS point_earn int CHECK (point_earn >= 0);
