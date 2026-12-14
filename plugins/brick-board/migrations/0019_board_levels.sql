-- 게시판의 회원 레벨 요구 (그누보드 bo_read_level · bo_write_level · bo_comment_level · bo_download_level).
--
-- 그 행동의 권한이 "회원" 일 때만 뜻이 있다: "회원 중 레벨 N 이상". NULL 이면 레벨을 따지지 않는다(지금까지와 같다).
-- 운영자·관리자·이 게시판의 관리자는 레벨과 상관없이 통과한다. 회원 레벨은 users.level(코어 0024).
ALTER TABLE board_boards
  ADD COLUMN IF NOT EXISTS read_level     smallint CHECK (read_level     IS NULL OR read_level     BETWEEN 2 AND 10),
  ADD COLUMN IF NOT EXISTS write_level    smallint CHECK (write_level    IS NULL OR write_level    BETWEEN 2 AND 10),
  ADD COLUMN IF NOT EXISTS comment_level  smallint CHECK (comment_level  IS NULL OR comment_level  BETWEEN 2 AND 10),
  ADD COLUMN IF NOT EXISTS download_level smallint CHECK (download_level IS NULL OR download_level BETWEEN 2 AND 10);
