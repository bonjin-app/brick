-- 쿠폰존 — 회원이 스스로 받는(또는 포인트로 바꾸는) 쿠폰. 영카트의 shop/couponzone.php
--
-- 발급형 쿠폰은 운영자가 지급하거나 생일에 자동으로 들어갈 뿐, 회원이 받아 갈 길이 없었다.
-- 받는 것 = 발급이므로 새 표를 두지 않는다 — 받은 쿠폰은 쿠폰함(shop_user_coupons)에 그대로 들어간다.

ALTER TABLE shop_coupons
  /** 쿠폰존에 건다 — 켜면 발급형이 함께 켜진다(코드형을 "받는" 것은 뜻이 없다) */
  ADD COLUMN IF NOT EXISTS zone_listed boolean NOT NULL DEFAULT false,
  /** 받을 때 낼 포인트. 0 이면 무료로 받는다 */
  ADD COLUMN IF NOT EXISTS zone_point integer NOT NULL DEFAULT 0 CHECK (zone_point >= 0),
  /**
   * 준비한 수량 — 이만큼 나가면 더 받을 수 없다. NULL 이면 무제한.
   * 운영자가 발급 API 로 준 것도 같은 쿠폰이므로 함께 센다(쿠폰함의 행 수).
   */
  ADD COLUMN IF NOT EXISTS zone_limit integer CHECK (zone_limit IS NULL OR zone_limit > 0);
