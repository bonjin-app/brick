-- 추가옵션 (영카트 io_type = 1 — "쇼핑백 +1,000원", "선물 포장 +2,000원")
--
-- 옵션은 고르는 것(색상 · 사이즈) 한 가지뿐이었다 — 상품가에 추가금을 더한 "변형" 이다.
-- 쇼핑백처럼 상품과 함께 덧붙여 사는 것은 그 값만 받아야 하는데, 옵션으로 두면 상품가 + 1,000원이 되고
-- 쇼핑백만 고르면 상품 없이 쇼핑백만 팔렸다. 영카트에서 옮긴 추가옵션도 그렇게 바뀌었다.
--   choice  선택옵션 — 단가 = 상품가 + 추가금 (지금까지의 옵션)
--   supply  추가옵션 — 단가 = 그 금액만, 같은 상품의 본 항목과 함께일 때만 살 수 있다
ALTER TABLE shop_product_options ADD COLUMN IF NOT EXISTS kind varchar(10) NOT NULL DEFAULT 'choice'
  CHECK (kind IN ('choice', 'supply'));

-- 주문 항목의 스냅샷 — 옵션이 지워져도 "이 줄은 추가옵션" 을 안다.
-- 취소 · 반품의 재고 복원과 판매수량이 상품 수량에 쇼핑백을 더하지 않게 한다.
ALTER TABLE shop_order_items ADD COLUMN IF NOT EXISTS is_supply boolean NOT NULL DEFAULT false;
