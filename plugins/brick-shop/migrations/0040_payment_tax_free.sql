-- PG 에 알린 면세 금액 (영카트 od_free_mny · 복합과세 결제)
--
-- 결제창 · 정기결제 청구 · 취소 요청에 면세 금액이 없었다. 복합과세 계약을 한 가게라도 PG 는 카드 매출 전체를
-- 과세로 받았고, 우리가 현금영수증 · 부가세 신고에 적는 면세 금액(orderTaxFreeSql)과 갈라졌다.
--   tax_free_amount    PG 가 승인 때 기록한 면세 금액 — PG 가 알려 준 값이다. 모르면(옛 결제 · 알려 주지 않는 PG) NULL,
--                      그러면 취소에도 면세 몫을 싣지 않는다 (예전과 같다)
--   tax_free_refunded  지금까지 취소 요청에 실은 면세 몫의 합 — PG 의 면세 잔액 = tax_free_amount − tax_free_refunded
-- 기존 결제는 소급하지 않는다(NULL) — PG 가 그때 무엇을 기록했는지 우리는 모른다.
ALTER TABLE shop_payments ADD COLUMN IF NOT EXISTS tax_free_amount int CHECK (tax_free_amount >= 0);
ALTER TABLE shop_payments ADD COLUMN IF NOT EXISTS tax_free_refunded int NOT NULL DEFAULT 0 CHECK (tax_free_refunded >= 0);
