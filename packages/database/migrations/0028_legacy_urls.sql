-- 그누보드에서 옮긴 사이트의 옛 주소 → 새 주소 (이전 도구가 채운다).
-- 검색엔진 · 외부 링크로 들어온 옛 주소(/bbs/board.php?bo_table=free&wr_id=12)를 새 주소로 301 이동시키고,
-- 이전을 다시 실행할 때 이미 옮긴 글을 알아보는 대응표로도 쓴다(target_id = 옮긴 글).
-- 키 규칙은 apps/api/src/modules/migrate/legacy-urls.ts 한 곳에 있다.
CREATE TABLE IF NOT EXISTS legacy_urls (
  source varchar(300) PRIMARY KEY,
  target varchar(500) NOT NULL,
  target_id uuid,
  hits integer NOT NULL DEFAULT 0,
  last_hit_at timestamptz,
  created_at timestamptz NOT NULL DEFAULT now()
);
