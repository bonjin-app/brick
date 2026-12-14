-- 자기소개와 정보 공개 (그누보드 mb_profile · mb_open)
--
-- 정보 공개를 끄면 다른 회원이 프로필 카드에서 자기소개·가입일·활동 수를 보지 못한다(이름과 이미지만).
-- 기본은 공개 — 지금까지 카드가 가입일과 활동 수를 보여 왔으므로, 켜 둔 채로 두어야 아무것도 바뀌지 않는다.
ALTER TABLE users ADD COLUMN IF NOT EXISTS profile_intro varchar(500);
ALTER TABLE users ADD COLUMN IF NOT EXISTS profile_public boolean NOT NULL DEFAULT true;
