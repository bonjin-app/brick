-- 추천인 (그누보드 mb_recommend · cf_use_recommend · cf_recommend_point)
--
-- 그누보드는 추천인의 로그인 아이디(mb_id)를 받는다. Brick 에는 공개된 로그인 아이디가 없고, 이메일을 받으면
-- "이 주소가 가입돼 있나" 를 떠보는 통로가 된다 — 그래서 회원마다 **추천 코드**를 둔다. 코드는 처음 볼 때 만든다
-- (기존 회원의 행을 소급해 채우지 않는다).
ALTER TABLE users ADD COLUMN IF NOT EXISTS referral_code varchar(16);
ALTER TABLE users ADD COLUMN IF NOT EXISTS referred_by uuid REFERENCES users(id) ON DELETE SET NULL;
CREATE UNIQUE INDEX IF NOT EXISTS users_referral_code_idx ON users (referral_code) WHERE referral_code IS NOT NULL;
CREATE INDEX IF NOT EXISTS users_referred_by_idx ON users (referred_by) WHERE referred_by IS NOT NULL;
