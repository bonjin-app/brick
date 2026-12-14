-- 네이버쇼핑 요약 EP 가 "지운 상품" 을 내리라고(class D) 알리기 위한 기록.
--
-- 상품을 지우면 행이 없어져 요약 EP 가 그 상품을 말할 수 없다 — 네이버에는 지운 상품이 남아 손님이 눌렀다가
-- 없는 화면을 본다. 지울 때 id · 이름 · 값 · 주소만 남기고(개인정보는 없다), 30일이 지난 기록은 다음 삭제 때 지운다.
CREATE TABLE IF NOT EXISTS shop_ep_removed (
  product_id uuid PRIMARY KEY,
  slug       varchar(150) NOT NULL,
  name       varchar(300) NOT NULL,
  price      integer NOT NULL,
  removed_at timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX IF NOT EXISTS shop_ep_removed_at_idx ON shop_ep_removed (removed_at);
