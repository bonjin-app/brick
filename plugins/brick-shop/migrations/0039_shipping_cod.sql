-- 착불 배송 (영카트 it_sc_method 1)
--
-- 상품별 배송비는 주문할 때 받는 것(선불) 하나뿐이었다. 가구 · 가전처럼 배송비를 받을 때 기사에게 내는 상품을
-- 팔 길이 없었고, 영카트에서 착불로 팔던 상품은 옮긴 날부터 배송비를 결제에 얹어 받았다.
--   shipping_cod      이 상품의 상품별 배송비는 받을 때 낸다 — 주문 금액에 넣지 않는다 (상품별 배송비가 있을 때만 뜻이 있다)
--   cod_shipping_fee  그 주문에서 받을 때 낼 배송비 — 주문 금액(total)과 따로, 주문 조회 · 메일이 알린다
ALTER TABLE shop_products ADD COLUMN IF NOT EXISTS shipping_cod boolean NOT NULL DEFAULT false;
ALTER TABLE shop_orders ADD COLUMN IF NOT EXISTS cod_shipping_fee int NOT NULL DEFAULT 0 CHECK (cod_shipping_fee >= 0);
