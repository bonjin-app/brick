-- 게시판별 서명 보이기 (그누보드 bo_use_signature). 서명 자체는 코어 users.signature 에 둔다(0027_signature)
ALTER TABLE board_boards ADD COLUMN IF NOT EXISTS use_signature boolean NOT NULL DEFAULT false;
