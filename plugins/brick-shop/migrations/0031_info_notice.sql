-- 상품정보 제공고시 (전자상거래법 제13조 제4항 · 공정거래위원회 고시)
--
-- 품목(type)과 항목 목록. 항목은 관리 화면이 적은 것은 이름(label)을, 영카트에서 옮겨 온 것은
-- 영카트의 키(key)를 갖는다 — 이름은 플러그인의 품목 표(src/info-notice.ts)가 붙인다.
-- 기본값은 빈 고시다. 기존 상품을 소급해 채우지 않는다(무엇을 파는지 운영자만 안다).
ALTER TABLE shop_products
  ADD COLUMN IF NOT EXISTS info_notice jsonb NOT NULL DEFAULT '{"type":null,"items":[]}';
