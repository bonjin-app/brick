-- 게시판별 글자 수 제한 (그누보드 bo_write_min · bo_write_max · bo_comment_min · bo_comment_max). 0 = 제한 없음
ALTER TABLE board_boards ADD COLUMN IF NOT EXISTS write_min integer NOT NULL DEFAULT 0;
ALTER TABLE board_boards ADD COLUMN IF NOT EXISTS write_max integer NOT NULL DEFAULT 0;
ALTER TABLE board_boards ADD COLUMN IF NOT EXISTS comment_min integer NOT NULL DEFAULT 0;
ALTER TABLE board_boards ADD COLUMN IF NOT EXISTS comment_max integer NOT NULL DEFAULT 0;
