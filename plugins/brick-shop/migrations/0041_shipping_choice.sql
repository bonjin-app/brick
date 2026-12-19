-- 배송비 결제를 손님이 고른다 (영카트 it_sc_method 2 "사용자선택")
--
-- shipping_choice: 상품별 배송비를 주문할 때 낼지(선불, 기본) 받을 때 낼지(착불)를 손님이 주문서에서 고른다.
--   shipping_cod(늘 착불)와 함께 켜지 않는다 — 저장할 때 막는다(product-input.ts).
-- shop_order_items.shipping_cod: 그 항목의 배송비를 받을 때 내기로 했는가 — 주문할 때의 스냅샷.
--   같은 주문에 선불 상품과 착불 상품이 섞이면, 어느 상자를 착불로 보내는지 주문에 남아 있어야 한다.
--   기존 주문 항목은 소급하지 않는다(주문의 cod_shipping_fee 는 그대로다).
ALTER TABLE shop_products ADD COLUMN IF NOT EXISTS shipping_choice boolean NOT NULL DEFAULT false;
ALTER TABLE shop_order_items ADD COLUMN IF NOT EXISTS shipping_cod boolean NOT NULL DEFAULT false;
