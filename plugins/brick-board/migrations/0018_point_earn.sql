-- 게시판별 글쓰기 · 댓글 적립 (그누보드 bo_write_point · bo_comment_point)
--
-- 지금까지 적립은 사이트 하나의 값(포인트 설정의 글 10 · 댓글 5)이라, 질문·정보 게시판은 후하게 주고 잡담·가입인사는
-- 주지 않는 운영을 할 수 없었다. NULL 이면 사이트 공통 설정을 따르고(지금까지와 같다), 0 이면 이 게시판은 적립하지 않는다.
-- 게시판은 작성 훅(board.post.created · board.comment.created)에 이 값을 실어 보내고, 포인트 플러그인이 그것으로 적립한다 —
-- 두 플러그인은 서로의 표를 읽지 않는다. 음수(그누보드의 "글쓰기에 포인트 차감")는 두지 않는다.
ALTER TABLE board_boards
  ADD COLUMN IF NOT EXISTS write_point integer CHECK (write_point IS NULL OR write_point >= 0),
  ADD COLUMN IF NOT EXISTS comment_point integer CHECK (comment_point IS NULL OR comment_point >= 0);
