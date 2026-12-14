-- 게시판별 글 읽기 · 첨부 내려받기 포인트 (그누보드 bo_read_point · bo_download_point)
--
-- 자료실·유료 정보 게시판은 글을 읽거나 첨부를 받을 때 포인트를 쓰게 한다 — 글쓰기·댓글로 모은 포인트가 쓰일 곳이다.
-- 값은 **쓰는 양**(0 이상)이다. 그누보드는 음수로 차감·양수로 적립을 함께 두지만, 읽기를 적립하면 새로고침만으로
-- 포인트가 쌓이므로 차감만 둔다. 0 이면 무료(지금까지와 같다). 포인트 플러그인이 꺼져 있으면 무료다.
ALTER TABLE board_boards
  ADD COLUMN IF NOT EXISTS read_point integer NOT NULL DEFAULT 0 CHECK (read_point >= 0),
  ADD COLUMN IF NOT EXISTS download_point integer NOT NULL DEFAULT 0 CHECK (download_point >= 0);

-- 누가 어느 글을 이미 냈는가 — 한 글은 한 번만 낸다(그누보드도 같은 글의 같은 행동은 한 번 차감한다).
-- 내려받기는 첨부 하나가 아니라 글 하나 단위다 — 그 글의 첨부 전부. points 는 낸 값(게시판 설정이 나중에 바뀌어도 남는다).
-- 개인의 열람 기록이므로 탈퇴 시 지운다(게시판의 데이터 파기). 글이 지워지면 함께 지운다.
CREATE TABLE IF NOT EXISTS board_point_passes (
  user_id    uuid NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  post_id    uuid NOT NULL REFERENCES board_posts(id) ON DELETE CASCADE,
  kind       varchar(10) NOT NULL CHECK (kind IN ('read', 'download')),
  points     integer NOT NULL DEFAULT 0,
  created_at timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (user_id, post_id, kind)
);
CREATE INDEX IF NOT EXISTS board_point_passes_post_idx ON board_point_passes (post_id);
