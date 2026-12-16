-- 최소 · 최대 구매수량 (영카트 it_buy_min_qty · it_buy_max_qty)
--
-- 낱개로는 팔지 않는 상품(2개 묶음부터) · 한 사람이 쓸어 가면 안 되는 한정 상품을 정할 길이 없었다.
-- 한 주문에서 그 상품(옵션을 모두 더한 수량)을 이만큼 사야 / 이만큼까지만 살 수 있다. 0 이면 제한이 없다.
ALTER TABLE shop_products
  ADD COLUMN IF NOT EXISTS buy_min_qty int NOT NULL DEFAULT 0 CHECK (buy_min_qty >= 0),
  ADD COLUMN IF NOT EXISTS buy_max_qty int NOT NULL DEFAULT 0 CHECK (buy_max_qty >= 0);
