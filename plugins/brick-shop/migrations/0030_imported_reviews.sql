-- 영카트에서 옮겨 온 상품 후기 · 상품 문의의 원래 번호 (영카트 g5_shop_item_use.is_id · g5_shop_item_qa.iq_id)
--
-- 이전은 다시 실행할 수 있어야 한다(중간에 실패하면 다시 돌린다). 회원 후기는 "상품당 1인 1회"
-- 유일 인덱스가 겹침을 막지만, 비회원 후기와 문의에는 겹침을 알아볼 값이 없다 — 다시 돌리면
-- 같은 글이 두 번 들어간다. 원래 번호를 남겨 두고 그것으로 막는다.
-- 직접 쓴 후기 · 문의는 NULL 이다.

ALTER TABLE shop_reviews ADD COLUMN IF NOT EXISTS imported_key varchar(40);
ALTER TABLE shop_inquiries ADD COLUMN IF NOT EXISTS imported_key varchar(40);

CREATE UNIQUE INDEX IF NOT EXISTS shop_reviews_imported_idx
  ON shop_reviews (imported_key) WHERE imported_key IS NOT NULL;
CREATE UNIQUE INDEX IF NOT EXISTS shop_inquiries_imported_idx
  ON shop_inquiries (imported_key) WHERE imported_key IS NOT NULL;
