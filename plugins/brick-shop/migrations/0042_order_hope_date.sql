-- 희망배송일 (영카트 od_hope_date)
--
-- 손님이 주문서에서 고른 "받고 싶은 날". 쇼핑몰 설정의 희망배송일을 켠 가게만 받는다(hope-date.ts).
-- date 가 아니라 YYYY-MM-DD 글자로 둔다 — 드라이버가 date 를 서버 시간대의 자정(Date)으로 읽어 JSON 으로
-- 내보내면 하루가 밀린다. 형식은 CHECK 로 지킨다. 기존 주문은 비워 둔다.
ALTER TABLE shop_orders ADD COLUMN IF NOT EXISTS hope_date text CHECK (hope_date ~ '^\d{4}-\d{2}-\d{2}$');
