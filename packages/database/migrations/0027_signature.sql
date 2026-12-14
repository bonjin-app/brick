-- 회원 서명 (그누보드 mb_signature) — 서명을 켠 게시판에서 그 회원의 글 아래에 붙는다. 평문 300자
ALTER TABLE users ADD COLUMN IF NOT EXISTS signature varchar(300);
