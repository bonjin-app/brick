-- 현재 접속자 (그누보드 g5_login · bbs/current_connect.php)
--
-- 기기 하나에 한 행 — 방문 집계와 같은 소금 해시(visitor_key)로 묶는다. IP 는 남기지 않는다
-- (그누보드는 접속자 IP 를 g5_login 에 그대로 두고 관리자에게 보여 준다). 최근 N분(기본 10)에
-- 다녀간 행만 "접속 중" 이고, 하루가 지난 행은 방문 원본과 함께 정리한다.
CREATE TABLE IF NOT EXISTS site_online (
  visitor_key varchar(64) PRIMARY KEY,
  -- 로그인한 기기면 회원. 같은 기기가 로그아웃하면 다음 요청에서 NULL 로 돌아간다
  user_id     uuid REFERENCES users(id) ON DELETE CASCADE,
  path        varchar(300) NOT NULL DEFAULT '',
  is_mobile   boolean NOT NULL DEFAULT false,
  seen_at     timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX IF NOT EXISTS site_online_seen_idx ON site_online (seen_at DESC);
