-- 상품 · 분류 쿠폰의 대상을 칸 두 개로 (0032 의 target_id 하나를 나눈다)
--
-- 0032 는 대상을 target_id 한 칸에 두고, 관리 화면의 "대상 상품" · "대상 분류" 중 할인 대상과 맞지 않는 칸의 값을
-- 버렸다. 그러면 운영자가 고른 값이 저장되지 않고 사라진다(관리 리소스 왕복 검사가 잡았다) — 할인 대상을 잠깐
-- 바꿨다 되돌리면 고른 상품이 없어져 있다. 고른 값은 그대로 두고, 어느 칸을 쓰는지는 target_type 이 정한다.

ALTER TABLE shop_coupons
  ADD COLUMN IF NOT EXISTS target_product_id uuid,
  ADD COLUMN IF NOT EXISTS target_category_id uuid;

-- 0032 로 이미 만든 쿠폰의 대상을 옮긴다 (그 칸에 있던 값 그대로)
UPDATE shop_coupons SET target_product_id = target_id WHERE target_type = 'product' AND target_product_id IS NULL;
UPDATE shop_coupons SET target_category_id = target_id WHERE target_type = 'category' AND target_category_id IS NULL;

ALTER TABLE shop_coupons DROP COLUMN IF EXISTS target_id;
