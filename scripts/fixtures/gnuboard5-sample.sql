-- 그누보드5 덤프 픽스처 (테스트용).
--
-- phpMyAdmin 내보내기와 같은 형태로 만들었다. 파서가 실제 데이터에서 깨지는
-- 지점을 일부러 넣어두었다:
--   - 게시글 본문에 `),(` 와 `\'` 와 줄바꿈(\n)
--   - 컬럼 목록을 생략한 INSERT (CREATE TABLE 순서를 알아야 한다)
--   - '0000-00-00 00:00:00' (MySQL 의 유효하지 않은 날짜)
--   - 이메일이 없는 회원, 이메일이 겹치는 회원
--   - bcrypt($2y$) · 구형 MD5 · 알 수 없는 형식의 비밀번호
--   - 여러 행을 한 INSERT 에 넣은 것과 한 행씩 넣은 것
--   - 원글이 없는 고아 댓글
--
-- 비밀번호는 모두 'password' 다:
--   bcrypt: $2y$10$... (PHP password_hash() 와 같은 형식)
--   MD5:    5f4dcc3b5aa765d61d8327deb882cf99 = md5('password')
-- 스모크가 이 값으로 "그누보드 비밀번호가 그대로 통한다"를 검증한다.
-- 해시를 바꾸면 scripts/smoke-migrate.sh 의 로그인 검증이 깨진다.

SET SQL_MODE = "NO_AUTO_VALUE_ON_ZERO";
SET time_zone = "+00:00";

-- ─────────────────────────────────────────────────────
CREATE TABLE `g5_member` (
  `mb_no` int(11) NOT NULL AUTO_INCREMENT,
  `mb_id` varchar(20) NOT NULL DEFAULT '',
  `mb_password` varchar(255) NOT NULL DEFAULT '',
  `mb_name` varchar(255) NOT NULL DEFAULT '',
  `mb_nick` varchar(255) NOT NULL DEFAULT '',
  `mb_email` varchar(255) NOT NULL DEFAULT '',
  `mb_level` tinyint(4) NOT NULL DEFAULT '1',
  `mb_point` int(11) NOT NULL DEFAULT '0',
  `mb_datetime` datetime NOT NULL DEFAULT '0000-00-00 00:00:00',
  `mb_leave_date` varchar(8) NOT NULL DEFAULT '',
  `mb_recommend` varchar(20) NOT NULL DEFAULT '',
  `mb_profile` text NOT NULL,
  `mb_open` tinyint(4) NOT NULL DEFAULT '0',
  `mb_signature` text NOT NULL,
  `mb_birth` varchar(255) NOT NULL DEFAULT '',
  `mb_mailling` tinyint(4) NOT NULL DEFAULT '0',
  `mb_memo` text NOT NULL,
  `mb_intercept_date` varchar(8) NOT NULL DEFAULT '',
  PRIMARY KEY (`mb_no`),
  UNIQUE KEY `mb_id` (`mb_id`),
  KEY `mb_email` (`mb_email`)
) ENGINE=MyISAM DEFAULT CHARSET=utf8;

-- 컬럼 목록을 생략한 INSERT (phpMyAdmin 기본 설정 중 하나)
INSERT INTO `g5_member` VALUES
(1,'admin','$2y$10$FyKjLYbhECExcucxc5w07.YoOgJlpiz2.txzyuE/uSyj45TSlffZ.','관리자','최고관리자','admin@old.test',10,5000,'2015-03-01 09:00:00','','','',1,'','',1,'',''),
(2,'staff','$2y$10$FyKjLYbhECExcucxc5w07.YoOgJlpiz2.txzyuE/uSyj45TSlffZ.','운영자','운영','staff@old.test',8,1200,'2016-07-15 14:30:00','','','운영을 맡고 있습니다.',0,'','19850229',0,'',''),
(3,'hong','5f4dcc3b5aa765d61d8327deb882cf99','홍길동','길동','hong@old.test',2,300,'2018-01-20 11:00:00','','staff','안녕하세요\r\n홍길동입니다',1,'<b>길동</b>이 드림<br/>늘 고맙습니다 &amp; 반갑습니다','19900315',1,'환불 문의가 잦음\r\n전화로 응대','00000000'),
(4,'noemail','5f4dcc3b5aa765d61d8327deb882cf99','이메일없음','무명','',2,0,'2019-05-05 08:00:00','','ghost','',1,'','',1,'','20200101');

-- 한 행씩 넣은 INSERT + 컬럼 목록을 명시한 형태
INSERT INTO `g5_member` (`mb_no`,`mb_id`,`mb_password`,`mb_name`,`mb_nick`,`mb_email`,`mb_level`,`mb_point`,`mb_datetime`,`mb_leave_date`) VALUES
(5,'dup','5f4dcc3b5aa765d61d8327deb882cf99','중복','중복회원','hong@old.test',2,0,'2020-02-02 02:02:02','');
INSERT INTO `g5_member` (`mb_no`,`mb_id`,`mb_password`,`mb_name`,`mb_nick`,`mb_email`,`mb_level`,`mb_point`,`mb_datetime`,`mb_leave_date`,`mb_recommend`) VALUES
(6,'weird','plaintext-not-a-hash','이상한','이상','weird@old.test',3,0,'0000-00-00 00:00:00','','hong');
INSERT INTO `g5_member` (`mb_no`,`mb_id`,`mb_password`,`mb_name`,`mb_nick`,`mb_email`,`mb_level`,`mb_point`,`mb_datetime`,`mb_leave_date`) VALUES
(7,'left','5f4dcc3b5aa765d61d8327deb882cf99','탈퇴자','떠남','left@old.test',1,0,'2017-01-01 00:00:00','20210301');

-- ─────────────────────────────────────────────────────
-- ─────────────────────────────────────────────────────
-- 게시판 그룹 · 첨부파일 · 내용관리 · 메뉴
-- (예전에는 이 넷이 이전에서 조용히 사라졌다)
CREATE TABLE `g5_auth` (
  `mb_id` varchar(20) NOT NULL DEFAULT '',
  `au_menu` varchar(20) NOT NULL DEFAULT '',
  `au_auth` set('r','w','d') NOT NULL,
  PRIMARY KEY (`mb_id`,`au_menu`)
) ENGINE=MyISAM DEFAULT CHARSET=utf8;

INSERT INTO `g5_auth` VALUES
('staff','100100','r,w');

CREATE TABLE `g5_config` (
  `cf_title` varchar(255) NOT NULL DEFAULT '',
  `cf_company_name` varchar(255) NOT NULL DEFAULT '',
  `cf_ceo_name` varchar(255) NOT NULL DEFAULT '',
  `cf_company_saupja_no` varchar(255) NOT NULL DEFAULT '',
  `cf_company_tongsin_no` varchar(255) NOT NULL DEFAULT '',
  `cf_company_addr` varchar(255) NOT NULL DEFAULT '',
  `cf_company_tel` varchar(255) NOT NULL DEFAULT '',
  `cf_admin_email` varchar(255) NOT NULL DEFAULT '',
  `cf_privacy_officer` varchar(255) NOT NULL DEFAULT '',
  `cf_register_level` tinyint(4) NOT NULL DEFAULT '2',
  `cf_use_recommend` tinyint(4) NOT NULL DEFAULT '0',
  `cf_recommend_point` int(11) NOT NULL DEFAULT '0',
  PRIMARY KEY (`cf_title`)
) ENGINE=MyISAM DEFAULT CHARSET=utf8;

INSERT INTO `g5_config` VALUES
('옛 사이트','달빛상회','김대표','123-45-67890','제2020-서울강남-0001호','서울시 강남구 테헤란로 1','02-123-4567','admin@old.test','김보호',3,1,500);

CREATE TABLE `g5_board_good` (
  `bg_id` int(11) NOT NULL AUTO_INCREMENT,
  `bo_table` varchar(20) NOT NULL DEFAULT '',
  `wr_id` int(11) NOT NULL DEFAULT '0',
  `mb_id` varchar(20) NOT NULL DEFAULT '',
  `bg_flag` varchar(255) NOT NULL DEFAULT '',
  `bg_datetime` datetime NOT NULL DEFAULT '0000-00-00 00:00:00',
  PRIMARY KEY (`bg_id`)
) ENGINE=MyISAM DEFAULT CHARSET=utf8;

INSERT INTO `g5_board_good` VALUES
(1,'free',1,'hong','good','2021-06-05 10:00:00'),
(2,'free',2,'staff','nogood','2021-06-06 10:00:00');

-- 스크랩 — 회원이 모아 둔 글. 옮기지 않은 회원(ghost)·없는 글(999)은 건너뛴다
CREATE TABLE `g5_scrap` (
  `ms_id` int(11) NOT NULL AUTO_INCREMENT,
  `mb_id` varchar(20) NOT NULL DEFAULT '',
  `bo_table` varchar(20) NOT NULL DEFAULT '',
  `wr_id` varchar(15) NOT NULL DEFAULT '',
  `ms_datetime` datetime NOT NULL DEFAULT '0000-00-00 00:00:00',
  PRIMARY KEY (`ms_id`)
) ENGINE=MyISAM DEFAULT CHARSET=utf8;

INSERT INTO `g5_scrap` VALUES
(1,'hong','free','1','2021-07-01 10:00:00'),
(2,'hong','free','2','2021-07-02 10:00:00'),
(3,'staff','free','1','2021-07-03 10:00:00'),
(4,'ghost','free','1','2021-07-04 10:00:00'),
(5,'hong','free','999','2021-07-05 10:00:00');

CREATE TABLE `g5_shop_wish` (
  `wi_id` int(11) NOT NULL AUTO_INCREMENT,
  `mb_id` varchar(20) NOT NULL DEFAULT '',
  `it_id` varchar(20) NOT NULL DEFAULT '',
  `wi_time` datetime NOT NULL DEFAULT '0000-00-00 00:00:00',
  PRIMARY KEY (`wi_id`)
) ENGINE=MyISAM DEFAULT CHARSET=utf8;

INSERT INTO `g5_shop_wish` VALUES
(1,'hong','20200101120000','2021-07-01 09:00:00'),
(2,'hong','20200202130000','2021-07-02 09:00:00');

CREATE TABLE `g5_group` (
  `gr_id` varchar(10) NOT NULL DEFAULT '',
  `gr_subject` varchar(255) NOT NULL DEFAULT '',
  `gr_order` int(11) NOT NULL DEFAULT '0',
  `gr_admin` varchar(255) NOT NULL DEFAULT '',
  PRIMARY KEY (`gr_id`)
) ENGINE=MyISAM DEFAULT CHARSET=utf8;

INSERT INTO `g5_group` VALUES
('community','커뮤니티',1,'weird'),
('archive','자료실',2,'');

CREATE TABLE `g5_board_file` (
  `bo_table` varchar(20) NOT NULL DEFAULT '',
  `wr_id` int(11) NOT NULL DEFAULT '0',
  `bf_no` int(11) NOT NULL DEFAULT '0',
  `bf_source` varchar(255) NOT NULL DEFAULT '',
  `bf_file` varchar(255) NOT NULL DEFAULT '',
  `bf_download` int(11) NOT NULL DEFAULT '0',
  `bf_filesize` int(11) NOT NULL DEFAULT '0',
  PRIMARY KEY (`bo_table`,`wr_id`,`bf_no`)
) ENGINE=MyISAM DEFAULT CHARSET=utf8;

INSERT INTO `g5_board_file` VALUES
('free',1,0,'모임 안내문.hwp','1622520000_abc123.hwp',17,204800),
('free',1,1,'사진.jpg','1622520000_def456.jpg',3,51200),
('notice',1,0,'이용약관.pdf','1583049600_xyz789.pdf',402,1048576);

CREATE TABLE `g5_content` (
  `co_id` varchar(20) NOT NULL DEFAULT '',
  `co_html` tinyint(4) NOT NULL DEFAULT '0',
  `co_subject` varchar(255) NOT NULL DEFAULT '',
  `co_content` text NOT NULL,
  `co_hit` int(11) NOT NULL DEFAULT '0',
  `co_seo_title` varchar(255) NOT NULL DEFAULT '',
  PRIMARY KEY (`co_id`)
) ENGINE=MyISAM DEFAULT CHARSET=utf8;

INSERT INTO `g5_content` VALUES
('company',1,'회사소개','<h2>우리 회사</h2><p>2012년에 시작했습니다.</p>',120,'회사-소개'),
('privacy',0,'개인정보처리방침','제1조 (목적)\n이 방침은 …',44,'');

-- FAQ — 분류(faq_master) 아래 질문. 질문도 에디터로 써서 HTML 이 섞인다. 답변이 빈 질문은 건너뛴다
CREATE TABLE `g5_faq_master` (
  `fm_id` int(11) NOT NULL AUTO_INCREMENT,
  `fm_subject` varchar(255) NOT NULL DEFAULT '',
  `fm_head_html` text NOT NULL,
  `fm_tail_html` text NOT NULL,
  `fm_order` int(11) NOT NULL DEFAULT '0',
  PRIMARY KEY (`fm_id`)
) ENGINE=MyISAM DEFAULT CHARSET=utf8;

INSERT INTO `g5_faq_master` VALUES
(1,'주문·배송','','',1),
(2,'회원','','',2);

CREATE TABLE `g5_faq` (
  `fa_id` int(11) NOT NULL AUTO_INCREMENT,
  `fm_id` int(11) NOT NULL DEFAULT '0',
  `fa_subject` text NOT NULL,
  `fa_content` text NOT NULL,
  `fa_order` int(11) NOT NULL DEFAULT '0',
  PRIMARY KEY (`fa_id`)
) ENGINE=MyISAM DEFAULT CHARSET=utf8;

INSERT INTO `g5_faq` VALUES
(1,1,'<p>배송은 <b>며칠</b> 걸리나요?</p>','<p>보통 2~3일 걸립니다.</p><img src="/data/editor/2101/box.png">',2),
(2,1,'교환 &amp; 반품은 어떻게 하나요?','<p>마이페이지에서 신청하세요.</p>',1),
(3,2,'비밀번호를 잊었어요','<p>로그인 화면의 비밀번호 찾기를 누르세요.</p>',1),
(4,2,'답변이 빈 질문','',2);

-- 1:1 문의 — 문의(qa_type 0)와 답변(qa_type 1, qa_parent = 문의 번호)이 한 표에 있다.
-- 탈퇴한 회원(left)·옮기지 않은 회원(ghost)의 문의는 건너뛴다
CREATE TABLE `g5_qa_content` (
  `qa_id` int(11) NOT NULL AUTO_INCREMENT,
  `qa_num` int(11) NOT NULL DEFAULT '0',
  `qa_parent` int(11) NOT NULL DEFAULT '0',
  `qa_related` int(11) NOT NULL DEFAULT '0',
  `mb_id` varchar(20) NOT NULL DEFAULT '',
  `qa_name` varchar(255) NOT NULL DEFAULT '',
  `qa_email` varchar(255) NOT NULL DEFAULT '',
  `qa_hp` varchar(255) NOT NULL DEFAULT '',
  `qa_type` tinyint(4) NOT NULL DEFAULT '0',
  `qa_category` varchar(255) NOT NULL DEFAULT '',
  `qa_html` tinyint(4) NOT NULL DEFAULT '0',
  `qa_subject` varchar(255) NOT NULL DEFAULT '',
  `qa_content` text NOT NULL,
  `qa_status` tinyint(4) NOT NULL DEFAULT '0',
  `qa_file1` varchar(255) NOT NULL DEFAULT '',
  `qa_source1` varchar(255) NOT NULL DEFAULT '',
  `qa_datetime` datetime NOT NULL DEFAULT '0000-00-00 00:00:00',
  PRIMARY KEY (`qa_id`)
) ENGINE=MyISAM DEFAULT CHARSET=utf8;

INSERT INTO `g5_qa_content` VALUES
(1,-1,1,0,'hong','길동','hong@old.test','010-1111-2222',0,'배송',0,'배송이 안 와요','주문한 지 일주일입니다\r\n주문번호 123',1,'','','2021-08-01 09:00:00'),
(2,-1,1,0,'admin','운영팀','','',1,'배송',1,'Re: 배송이 안 와요','<p>확인해 보니</p><p>내일 도착합니다.</p>',1,'','','2021-08-01 15:00:00'),
(3,-2,3,0,'staff','운영','staff@old.test','',0,'',1,'환불 규정','<p>환불 <b>규정</b>이 궁금합니다 &amp; 기간도</p>',0,'abc123.pdf','규정.pdf','2021-08-02 10:00:00'),
(4,-3,4,0,'left','떠남','left@old.test','',0,'',0,'탈퇴한 사람의 문의','지워져야 합니다',0,'','','2021-08-03 10:00:00'),
(5,-4,5,0,'ghost','유령','','',0,'',0,'옮기지 않은 회원의 문의','주인이 없습니다',0,'','','2021-08-04 10:00:00');

CREATE TABLE `g5_menu` (
  `me_id` int(11) NOT NULL AUTO_INCREMENT,
  `me_code` varchar(255) NOT NULL DEFAULT '',
  `me_name` varchar(255) NOT NULL DEFAULT '',
  `me_link` varchar(255) NOT NULL DEFAULT '',
  `me_target` varchar(255) NOT NULL DEFAULT '',
  `me_order` int(11) NOT NULL DEFAULT '0',
  `me_use` tinyint(4) NOT NULL DEFAULT '0',
  PRIMARY KEY (`me_id`)
) ENGINE=MyISAM DEFAULT CHARSET=utf8;

INSERT INTO `g5_menu` VALUES
(1,'10','커뮤니티','','self',1,1),
(2,'1010','자유게시판','https://old.example.com/bbs/board.php?bo_table=free','self',1,1),
(3,'1020','공지사항','/bbs/board.php?bo_table=notice','self',2,1),
(4,'1030','숨긴 하위','/bbs/board.php?bo_table=free','self',3,0),
(5,'20','회사소개','https://www.old.example.com/bbs/content.php?co_id=company','self',9,1),
(6,'30','블로그','https://blog.example.net/','blank',3,1),
(7,'40','옛 이벤트','https://old.example.com/event/old.php','self',4,1),
(8,'50','쇼핑몰','https://old.example.com/shop/','self',5,1),
(9,'60','숨긴 메뉴','/bbs/board.php?bo_table=free','self',6,0),
(10,'70','스크립트','javascript:alert(1)','self',7,1),
(11,'05','처음으로','https://old.example.com/','self',0,1);

CREATE TABLE `g5_board` (
  `bo_table` varchar(20) NOT NULL DEFAULT '',
  `gr_id` varchar(255) NOT NULL DEFAULT '',
  `bo_subject` varchar(255) NOT NULL DEFAULT '',
  `bo_content_head` text NOT NULL,
  `bo_read_level` tinyint(4) NOT NULL DEFAULT '1',
  `bo_write_level` tinyint(4) NOT NULL DEFAULT '1',
  `bo_comment_level` tinyint(4) NOT NULL DEFAULT '1',
  `bo_download_level` tinyint(4) NOT NULL DEFAULT '1',
  `bo_page_rows` int(11) NOT NULL DEFAULT '0',
  `bo_use_reply` tinyint(4) NOT NULL DEFAULT '0',
  `bo_use_secret` tinyint(4) NOT NULL DEFAULT '0',
  `bo_upload_count` tinyint(4) NOT NULL DEFAULT '0',
  `bo_1_subj` varchar(255) NOT NULL DEFAULT '',
  `bo_2_subj` varchar(255) NOT NULL DEFAULT '',
  `bo_admin` varchar(255) NOT NULL DEFAULT '',
  `bo_count_delete` tinyint(4) NOT NULL DEFAULT '1',
  `bo_count_modify` tinyint(4) NOT NULL DEFAULT '1',
  `bo_read_point` int(11) NOT NULL DEFAULT '0',
  `bo_download_point` int(11) NOT NULL DEFAULT '0',
  `bo_write_point` int(11) NOT NULL DEFAULT '0',
  `bo_comment_point` int(11) NOT NULL DEFAULT '0',
  `bo_use_signature` tinyint(4) NOT NULL DEFAULT '0',
  `bo_write_min` int(11) NOT NULL DEFAULT '0',
  `bo_write_max` int(11) NOT NULL DEFAULT '0',
  `bo_comment_min` int(11) NOT NULL DEFAULT '0',
  `bo_comment_max` int(11) NOT NULL DEFAULT '0',
  PRIMARY KEY (`bo_table`)
) ENGINE=MyISAM DEFAULT CHARSET=utf8;

INSERT INTO `g5_board` VALUES
('notice','community','공지사항','공지 안내입니다',1,10,2,2,15,0,0,2,'','','',1,1,0,0,0,0,0,0,0,0,0),
('free','community','자유게시판','',1,2,2,2,20,1,1,2,'연락처','지역','hong',3,5,-10,-20,20,3,1,10,2000,5,300),
('secret_room','community','비밀게시판','',8,8,8,8,20,0,1,0,'','','ghost_mod',0,0,0,0,-50,0,0,0,0,0,0),
('empty','community','글없는게시판','',1,3,2,4,20,0,0,0,'','','',1,1,5,0,5,1,0,50,20,0,0);

-- ─────────────────────────────────────────────────────
CREATE TABLE `g5_write_notice` (
  `wr_id` int(11) NOT NULL AUTO_INCREMENT,
  `wr_num` int(11) NOT NULL DEFAULT '0',
  `wr_reply` varchar(10) NOT NULL DEFAULT '',
  `wr_parent` int(11) NOT NULL DEFAULT '0',
  `wr_is_comment` tinyint(4) NOT NULL DEFAULT '0',
  `wr_comment` int(11) NOT NULL DEFAULT '0',
  `ca_name` varchar(255) NOT NULL DEFAULT '',
  `wr_option` set('html1','html2','secret','mail') NOT NULL,
  `wr_subject` varchar(255) NOT NULL DEFAULT '',
  `wr_content` text NOT NULL,
  `wr_datetime` datetime NOT NULL DEFAULT '0000-00-00 00:00:00',
  `wr_hit` int(11) NOT NULL DEFAULT '0',
  `wr_good` int(11) NOT NULL DEFAULT '0',
  `mb_id` varchar(20) NOT NULL DEFAULT '',
  `wr_name` varchar(255) NOT NULL DEFAULT '',
  PRIMARY KEY (`wr_id`)
) ENGINE=MyISAM DEFAULT CHARSET=utf8;

INSERT INTO `g5_write_notice` VALUES
(1,1,'',1,0,1,'안내','html1','사이트 이용 안내','<p>안녕하세요.</p><p>이용 규칙을 안내합니다.</p>','2020-03-01 10:00:00',1523,12,'admin','최고관리자'),
(2,2,'',2,0,0,'','','줄바꿈이 있는 평문 공지','첫째 줄입니다.\n둘째 줄입니다.\n\n빈 줄 뒤 넷째 줄.','2020-04-01 11:00:00',88,0,'admin','최고관리자'),
(3,1,'A',1,1,0,'','','','댓글입니다. 괄호와 쉼표가 들어 있습니다 — 예: (1,2),(3,4)','2020-03-02 09:00:00',0,0,'hong','길동'),
(4,1,'B',1,1,0,'','','','따옴표 테스트: It\'s a test, isn\'t it? 그리고 \"큰따옴표\"도.','2020-03-03 09:00:00',0,0,'hong','길동'),
(5,3,'',999,1,0,'','','','원글이 없는 고아 댓글 — 버려져야 한다','2020-03-04 09:00:00',0,0,'hong','길동');

-- ─────────────────────────────────────────────────────
CREATE TABLE `g5_write_free` (
  `wr_id` int(11) NOT NULL AUTO_INCREMENT,
  `wr_num` int(11) NOT NULL DEFAULT '0',
  `wr_reply` varchar(10) NOT NULL DEFAULT '',
  `wr_parent` int(11) NOT NULL DEFAULT '0',
  `wr_is_comment` tinyint(4) NOT NULL DEFAULT '0',
  `wr_comment` int(11) NOT NULL DEFAULT '0',
  `ca_name` varchar(255) NOT NULL DEFAULT '',
  `wr_option` set('html1','html2','secret','mail') NOT NULL,
  `wr_subject` varchar(255) NOT NULL DEFAULT '',
  `wr_content` text NOT NULL,
  `wr_datetime` datetime NOT NULL DEFAULT '0000-00-00 00:00:00',
  `wr_hit` int(11) NOT NULL DEFAULT '0',
  `wr_good` int(11) NOT NULL DEFAULT '0',
  `mb_id` varchar(20) NOT NULL DEFAULT '',
  `wr_name` varchar(255) NOT NULL DEFAULT '',
  `wr_link1` varchar(1000) NOT NULL DEFAULT '',
  `wr_link2` varchar(1000) NOT NULL DEFAULT '',
  `wr_1` varchar(255) NOT NULL DEFAULT '',
  `wr_2` varchar(255) NOT NULL DEFAULT '',
  `wr_seo_title` varchar(255) NOT NULL DEFAULT '',
  PRIMARY KEY (`wr_id`)
) ENGINE=MyISAM DEFAULT CHARSET=utf8;

INSERT INTO `g5_write_free` VALUES
(1,1,'',1,0,0,'잡담','','비회원이 쓴 글','비회원 글입니다.','2021-06-01 12:00:00',5,0,'','손님','https://example.com/guide','','010-1234-5678','서울','비회원이-쓴-글'),
(2,2,'',2,0,0,'','secret','비밀글입니다','비밀 내용','2021-06-02 12:00:00',3,0,'hong','길동','','','','','비밀글입니다'),
(3,3,'',3,0,0,'','','날짜가 이상한 글','0000-00-00 날짜를 가진 글','0000-00-00 00:00:00',0,0,'hong','길동','','','','',''),
(4,4,'',4,0,0,'','html1','이미지가 있는 글','<p>첨부: <img src="/data/file/free/photo.jpg"> 에디터: <img src="https://old.example.com/data/editor/pic.png"> 외부: <img src="https://cdn.example.net/keep.png"></p>','2021-06-03 12:00:00',1,0,'hong','길동','','','','','Image-Post');

-- 글 테이블이 없는 게시판(empty)은 게시판만 만들어져야 한다

-- ─────────────────────────────────────────────────────
CREATE TABLE `g5_point` (
  `po_id` int(11) NOT NULL AUTO_INCREMENT,
  `mb_id` varchar(20) NOT NULL DEFAULT '',
  `po_datetime` datetime NOT NULL DEFAULT '0000-00-00 00:00:00',
  `po_content` varchar(255) NOT NULL DEFAULT '',
  `po_point` int(11) NOT NULL DEFAULT '0',
  `po_use_point` int(11) NOT NULL DEFAULT '0',
  `po_expired` tinyint(4) NOT NULL DEFAULT '0',
  `po_rel_table` varchar(20) NOT NULL DEFAULT '',
  `po_rel_id` varchar(20) NOT NULL DEFAULT '',
  `po_rel_action` varchar(100) NOT NULL DEFAULT '',
  PRIMARY KEY (`po_id`)
) ENGINE=MyISAM DEFAULT CHARSET=utf8;

-- po_id 7~9: 이미 포인트를 내고 읽은 글·받은 첨부 — 옮긴 뒤 다시 내지 않아야 한다. 적립(+)은 이용권이 아니다
INSERT INTO `g5_point` VALUES
(1,'admin','2020-01-01 00:00:00','회원가입 축하',1000,0,0,'','',''),
(2,'admin','2020-02-01 00:00:00','글쓰기',100,0,0,'','',''),
(3,'admin','2020-03-01 00:00:00','상품 구매 사용',-300,300,0,'','',''),
(4,'hong','2020-01-01 00:00:00','회원가입 축하',1000,0,0,'','',''),
(5,'hong','2020-05-01 00:00:00','전액 사용',-1000,1000,0,'','',''),
(6,'staff','2020-01-01 00:00:00','회원가입 축하',500,0,0,'','',''),
(7,'hong','2021-07-01 00:00:00','자유게시판 1 글읽기',-10,0,0,'free','1','읽기'),
(8,'hong','2021-07-02 00:00:00','자유게시판 4 파일 다운로드',-20,0,0,'free','4','다운로드'),
(9,'hong','2021-07-03 00:00:00','자유게시판 2 글읽기',5,0,0,'free','2','읽기');

-- ─────────────────────────────────────────────────────
-- 옮기지 않는 테이블들 — analyze 가 "안 옮긴다"고 알려야 한다
CREATE TABLE `g5_memo` (
  `me_id` int(11) NOT NULL AUTO_INCREMENT,
  `me_recv_mb_id` varchar(20) NOT NULL DEFAULT '',
  `me_memo` text NOT NULL,
  PRIMARY KEY (`me_id`)
) ENGINE=MyISAM DEFAULT CHARSET=utf8;

CREATE TABLE `g5_poll` (
  `po_id` int(11) NOT NULL AUTO_INCREMENT,
  `po_subject` varchar(255) NOT NULL DEFAULT '',
  PRIMARY KEY (`po_id`)
) ENGINE=MyISAM DEFAULT CHARSET=utf8;

CREATE TABLE `g5_visit` (
  `vi_id` int(11) NOT NULL AUTO_INCREMENT,
  `vi_ip` varchar(255) NOT NULL DEFAULT '',
  PRIMARY KEY (`vi_id`)
) ENGINE=MyISAM DEFAULT CHARSET=utf8;

INSERT INTO `g5_visit` VALUES (1,'203.0.113.45');

-- ═════════════════════════════════════════════════════
-- 영카트5 (쇼핑몰) — 같은 접두어를 쓴다
--
-- 파서와 매핑이 실제 데이터에서 깨지는 지점을 넣어두었다:
--   - 계층 분류 (ca_id 앞자리가 부모)
--   - 한글만으로 된 상품명 (slug 를 만들 수 없다)
--   - it_use=0 (판매 중지) · it_soldout=1 (품절)
--   - 구버전 우편번호 (od_zip1 + od_zip2)
--   - 알 수 없는 주문 상태
--   - 주문되지 않은 장바구니 행 (od_id 가 빈 값)
--   - 금액이 맞지 않는 주문 (할인으로 흡수해야 한다)
-- ═════════════════════════════════════════════════════

-- 쇼핑몰 설정 — 배송비 금액별 차등. 상한가의 순서가 뒤섞이고 "20,000원" 처럼 적혀도 영카트는 숫자만 읽는다
CREATE TABLE `g5_shop_default` (
  `de_admin_company_name` varchar(255) NOT NULL DEFAULT '',
  `de_send_cost_case` varchar(255) NOT NULL DEFAULT '',
  `de_send_cost_limit` varchar(255) NOT NULL DEFAULT '',
  `de_send_cost_list` varchar(255) NOT NULL DEFAULT '',
  `de_hope_date_use` int(11) NOT NULL DEFAULT '0',
  `de_hope_date_after` int(11) NOT NULL DEFAULT '0',
  `de_cart_keep_term` int(11) NOT NULL DEFAULT '0'
) ENGINE=MyISAM DEFAULT CHARSET=utf8;

INSERT INTO `g5_shop_default` VALUES
('샘플상점','차등','30000;20,000원;50000','3000;4000;2000',1,3,10);

CREATE TABLE `g5_shop_category` (
  `ca_id` varchar(10) NOT NULL DEFAULT '',
  `ca_name` varchar(255) NOT NULL DEFAULT '',
  `ca_order` int(11) NOT NULL DEFAULT '0',
  `ca_use` tinyint(4) NOT NULL DEFAULT '0',
  `ca_nocoupon` tinyint(4) NOT NULL DEFAULT '0',
  PRIMARY KEY (`ca_id`)
) ENGINE=MyISAM DEFAULT CHARSET=utf8;

INSERT INTO `g5_shop_category` VALUES
('10','의류',1,1,0),
('1010','상의',1,1,0),
('1020','하의',2,1,0),
('20','신발',2,1,1),
('30','숨긴분류',3,0,0);

CREATE TABLE `g5_shop_item` (
  `it_id` varchar(20) NOT NULL DEFAULT '',
  `ca_id` varchar(10) NOT NULL DEFAULT '',
  `it_name` varchar(255) NOT NULL DEFAULT '',
  `it_basic` varchar(255) NOT NULL DEFAULT '',
  `it_explan` text NOT NULL,
  `it_price` int(11) NOT NULL DEFAULT '0',
  `it_cust_price` int(11) NOT NULL DEFAULT '0',
  `it_stock_qty` int(11) NOT NULL DEFAULT '0',
  `it_use` tinyint(4) NOT NULL DEFAULT '0',
  `it_soldout` tinyint(4) NOT NULL DEFAULT '0',
  `it_sc_type` tinyint(4) NOT NULL DEFAULT '0',
  `it_order` int(11) NOT NULL DEFAULT '0',
  `it_hit` int(11) NOT NULL DEFAULT '0',
  `it_img1` varchar(255) NOT NULL DEFAULT '',
  `it_img2` varchar(255) NOT NULL DEFAULT '',
  `it_time` datetime NOT NULL DEFAULT '0000-00-00 00:00:00',
  `it_info_gubun` varchar(50) NOT NULL DEFAULT '',
  `it_info_value` text NOT NULL,
  `it_type1` tinyint(4) NOT NULL DEFAULT '0',
  `it_type2` tinyint(4) NOT NULL DEFAULT '0',
  `it_type3` tinyint(4) NOT NULL DEFAULT '0',
  `it_type4` tinyint(4) NOT NULL DEFAULT '0',
  `it_type5` tinyint(4) NOT NULL DEFAULT '0',
  `it_sc_method` tinyint(4) NOT NULL DEFAULT '0',
  `it_sc_price` int(11) NOT NULL DEFAULT '0',
  `it_sc_minimum` int(11) NOT NULL DEFAULT '0',
  `it_sc_qty` int(11) NOT NULL DEFAULT '0',
  `it_buy_min_qty` int(11) NOT NULL DEFAULT '0',
  `it_buy_max_qty` int(11) NOT NULL DEFAULT '0',
  `it_point_type` tinyint(4) NOT NULL DEFAULT '0',
  `it_point` int(11) NOT NULL DEFAULT '0',
  `it_nocoupon` tinyint(4) NOT NULL DEFAULT '0',
  PRIMARY KEY (`it_id`)
) ENGINE=MyISAM DEFAULT CHARSET=utf8;

INSERT INTO `g5_shop_item` VALUES
('20200101120000','1010','기본 티셔츠','편안한 면 티셔츠','<p>100% 면입니다.</p>',19000,25000,50,1,0,0,1,342,'tshirt1.jpg','tshirt2.jpg','2020-01-01 12:00:00','wear','a:4:{s:8:\"material\";s:8:\"면 100%\";s:5:\"color\";s:14:\"흰색, 검정\";s:7:\"caution\";s:25:\"찬물 손세탁 <주의>\";s:2:\"as\";s:25:\"달빛상회 02-1234-5678\";}',1,0,0,0,1,0,0,0,0,1,0,0,500,0),
('20200202130000','1020','청바지','',  '',39000,0,0,1,1,1,9,120,'jeans.jpg','','2020-02-02 13:00:00','','',1,0,0,0,0,0,0,0,0,2,5,0,0,1),
('20200303140000','20','운동화','가벼운 러닝화','설명',89000,99000,10,1,0,2,3,88,'','','2020-03-03 14:00:00','shoes','a:2:{s:8:\"material\";broken',0,1,0,0,0,2,3000,100000,0,0,0,2,5,0),
('20200404150000','10','단종된 상품','','',10000,0,0,0,0,4,4,5,'','','2020-04-04 15:00:00','','',1,0,0,0,0,1,2500,0,3,0,0,0,0,0);

CREATE TABLE `g5_shop_item_option` (
  `io_no` int(11) NOT NULL AUTO_INCREMENT,
  `it_id` varchar(20) NOT NULL DEFAULT '',
  `io_id` varchar(255) NOT NULL DEFAULT '',
  `io_price` int(11) NOT NULL DEFAULT '0',
  `io_stock_qty` int(11) NOT NULL DEFAULT '0',
  `io_use` tinyint(4) NOT NULL DEFAULT '0',
  `io_type` tinyint(4) NOT NULL DEFAULT '0',
  PRIMARY KEY (`io_no`)
) ENGINE=MyISAM DEFAULT CHARSET=utf8;

INSERT INTO `g5_shop_item_option` VALUES
(1,'20200101120000','흰색,S',0,20,1,0),
(2,'20200101120000','흰색,M',0,15,1,0),
(3,'20200101120000','검정,L',1000,5,1,0),
(4,'20200101120000','사용안함',0,0,0,0),
(5,'20200101120000','쇼핑백',1000,100,1,1);

CREATE TABLE `g5_shop_order` (
  `od_id` varchar(20) NOT NULL DEFAULT '',
  `mb_id` varchar(20) NOT NULL DEFAULT '',
  `od_name` varchar(255) NOT NULL DEFAULT '',
  `od_email` varchar(255) NOT NULL DEFAULT '',
  `od_tel` varchar(255) NOT NULL DEFAULT '',
  `od_hp` varchar(255) NOT NULL DEFAULT '',
  `od_zip1` varchar(3) NOT NULL DEFAULT '',
  `od_zip2` varchar(3) NOT NULL DEFAULT '',
  `od_addr1` varchar(255) NOT NULL DEFAULT '',
  `od_addr2` varchar(255) NOT NULL DEFAULT '',
  `od_addr3` varchar(255) NOT NULL DEFAULT '',
  `od_b_name` varchar(255) NOT NULL DEFAULT '',
  `od_b_tel` varchar(255) NOT NULL DEFAULT '',
  `od_memo` text NOT NULL,
  `od_cart_price` int(11) NOT NULL DEFAULT '0',
  `od_send_cost` int(11) NOT NULL DEFAULT '0',
  `od_receipt_price` int(11) NOT NULL DEFAULT '0',
  `od_settle_case` varchar(255) NOT NULL DEFAULT '',
  `od_status` varchar(255) NOT NULL DEFAULT '',
  `od_time` datetime NOT NULL DEFAULT '0000-00-00 00:00:00',
  `od_hope_date` date NOT NULL DEFAULT '0000-00-00',
  PRIMARY KEY (`od_id`)
) ENGINE=MyISAM DEFAULT CHARSET=utf8;

INSERT INTO `g5_shop_order` VALUES
('20210601-0000001','hong','홍길동','hong@old.test','02-111-2222','010-1111-2222','063','000','서울시 강남구','101동 202호','문앞','홍길동','010-1111-2222','부재시 경비실',19000,3000,22000,'카드','완료','2021-06-01 10:00:00','2021-06-04'),
('20210602-0000002','admin','관리자','admin@old.test','','010-9999-8888','','','제주시 어딘가','','','받는사람','010-7777-6666','',39000,5000,44000,'무통장','입금','2021-06-02 11:00:00','0000-00-00'),
('20210603-0000003','','비회원손님','guest@x.test','','010-3333-4444','12345','','부산시','','','비회원손님','010-3333-4444','',89000,0,85000,'가상계좌','배송','2021-06-03 12:00:00','2021-02-30'),
('20210604-0000004','hong','홍길동','hong@old.test','','010-1111-2222','','','서울시','','','홍길동','010-1111-2222','',19000,3000,22000,'카드','취소','2021-06-04 13:00:00','0000-00-00'),
('20210605-0000005','hong','홍길동','hong@old.test','','010-1111-2222','','','서울시','','','홍길동','010-1111-2222','',20000,3000,23000,'카드','이상한상태','2021-06-05 14:00:00','0000-00-00');

CREATE TABLE `g5_shop_cart` (
  `ct_id` int(11) NOT NULL AUTO_INCREMENT,
  `od_id` varchar(20) NOT NULL DEFAULT '',
  `mb_id` varchar(20) NOT NULL DEFAULT '',
  `it_id` varchar(20) NOT NULL DEFAULT '',
  `it_name` varchar(255) NOT NULL DEFAULT '',
  `ct_price` int(11) NOT NULL DEFAULT '0',
  `ct_qty` int(11) NOT NULL DEFAULT '0',
  `ct_option` varchar(255) NOT NULL DEFAULT '',
  `io_price` int(11) NOT NULL DEFAULT '0',
  `ct_status` varchar(255) NOT NULL DEFAULT '',
  `io_type` tinyint(4) NOT NULL DEFAULT '0',
  PRIMARY KEY (`ct_id`)
) ENGINE=MyISAM DEFAULT CHARSET=utf8;

INSERT INTO `g5_shop_cart` VALUES
(1,'20210601-0000001','hong','20200101120000','기본 티셔츠',19000,1,'흰색,M',0,'완료',0),
(2,'20210602-0000002','admin','20200202130000','청바지',39000,1,'',0,'입금',0),
(3,'20210603-0000003','','20200303140000','운동화',89000,1,'',0,'배송',0),
(4,'20210604-0000004','hong','20200101120000','기본 티셔츠',19000,1,'검정,L',1000,'취소',0),
(5,'20210605-0000005','hong','20200101120000','기본 티셔츠',19000,1,'',0,'이상한상태',0),
(6,'','hong','20200101120000','기본 티셔츠',19000,2,'',0,'쇼핑',0),
(7,'20210605-0000005','hong','20200101120000','기본 티셔츠',19000,1,'쇼핑백',1000,'이상한상태',1);

-- 쿠폰 (예전에는 "구조가 달라 수동 이전을 권한다" 며 버려 회원이 받아 둔 쿠폰이 사라졌다)
CREATE TABLE `g5_shop_coupon` (
  `cp_no` INT(11) NOT NULL AUTO_INCREMENT,
  `cp_id` VARCHAR(100) NOT NULL DEFAULT '',
  `cp_subject` VARCHAR(255) NOT NULL DEFAULT '',
  `cp_method` TINYINT(4) NOT NULL DEFAULT '0',
  `cp_target` VARCHAR(255) NOT NULL DEFAULT '',
  `mb_id` VARCHAR(255) NOT NULL DEFAULT '',
  `cz_id` int(11) NOT NULL DEFAULT '0',
  `cp_start` DATE NOT NULL DEFAULT '0000-00-00',
  `cp_end` DATE NOT NULL DEFAULT '0000-00-00',
  `cp_price` INT(11) NOT NULL DEFAULT '0',
  `cp_type` TINYINT(4) NOT NULL DEFAULT '0',
  `cp_trunc` INT(11) NOT NULL DEFAULT '0',
  `cp_minimum` INT(11) NOT NULL DEFAULT '0',
  `cp_maximum` INT(11) NOT NULL DEFAULT '0',
  `od_id` bigint(20) unsigned NOT NULL,
  `cp_datetime` DATETIME NOT NULL DEFAULT '0000-00-00 00:00:00',
  PRIMARY KEY (`cp_no`),
  UNIQUE KEY `cp_id` (`cp_id`)
) ENGINE=MyISAM DEFAULT CHARSET=utf8;

INSERT INTO `g5_shop_coupon` VALUES
(1,'HONG3000OFF','홍길동님 감사 쿠폰',2,'','hong',0,'2020-01-01','2099-12-31',3000,0,1,20000,0,0,'2021-05-05 10:00:00'),
(2,'ALLMEMBER10','전 회원 10% 할인',2,'','전체회원',0,'2020-01-01','2099-12-31',10,1,100,30000,5000,0,'2021-06-06 10:00:00'),
(3,'USEDCOUPON','이미 쓴 쿠폰',2,'','hong',0,'2020-01-01','2099-12-31',1000,0,1,0,0,0,'2021-07-07 10:00:00'),
(4,'OLDCOUPON','지난 쿠폰',2,'','hong',0,'2020-01-01','2020-06-30',1000,0,1,0,0,0,'2020-01-01 10:00:00'),
(5,'ITEMCOUPON','티셔츠 쿠폰',0,'20200101120000','hong',0,'2020-01-01','2099-12-31',1000,0,1,0,0,0,'2021-08-08 10:00:00'),
(6,'SHIPCOUPON','배송비 쿠폰',3,'','hong',0,'2020-01-01','2099-12-31',3000,0,1,0,0,0,'2021-08-08 10:00:00'),
(7,'LEFTCOUPON','탈퇴자 쿠폰',2,'','left',0,'2020-01-01','2099-12-31',1000,0,1,0,0,0,'2021-08-08 10:00:00'),
(8,'BROKEN150','150% 쿠폰',2,'','weird',0,'2020-01-01','2099-12-31',150,1,1,0,0,0,'2021-08-08 10:00:00'),
(9,'SHOESCAT','신발 분류 쿠폰',1,'20','hong',0,'2020-01-01','2099-12-31',10,1,10,0,2000,0,'2021-09-09 10:00:00'),
(10,'CLOTHESCAT','의류 분류 쿠폰',1,'10','hong',0,'2020-01-01','2099-12-31',1000,0,1,0,0,0,'2021-09-09 10:00:00'),
(11,'NOITEM','없는 상품 쿠폰',0,'19990101000000','hong',0,'2020-01-01','2099-12-31',1000,0,1,0,0,0,'2021-09-09 10:00:00');

CREATE TABLE `g5_shop_coupon_log` (
  `cl_id` int(11) NOT NULL AUTO_INCREMENT,
  `cp_id` varchar(100) NOT NULL DEFAULT '',
  `mb_id` varchar(100) NOT NULL DEFAULT '',
  `od_id` bigint(20) NOT NULL,
  `cp_price` int(11) NOT NULL DEFAULT '0',
  `cl_datetime` datetime NOT NULL DEFAULT '0000-00-00 00:00:00',
  PRIMARY KEY (`cl_id`),
  UNIQUE KEY `idx_coupon_use` (`cp_id`, `mb_id`)
) ENGINE=MyISAM DEFAULT CHARSET=utf8;

INSERT INTO `g5_shop_coupon_log` VALUES
(1,'ALLMEMBER10','hong',2021010112000001,3000,'2021-01-01 12:00:00'),
(2,'USEDCOUPON','hong',2021010112000001,1000,'2021-01-01 12:00:00');

-- 기획전 (예전에는 "관리자에서 새로 만드는 편이 빠르다" 며 버렸다)
CREATE TABLE `g5_shop_event` (
  `ev_id` int(11) NOT NULL AUTO_INCREMENT,
  `ev_skin` varchar(255) NOT NULL DEFAULT '',
  `ev_subject` varchar(255) NOT NULL DEFAULT '',
  `ev_subject_strong` tinyint(4) NOT NULL DEFAULT '0',
  `ev_head_html` text NOT NULL,
  `ev_tail_html` text NOT NULL,
  `ev_use` tinyint(4) NOT NULL DEFAULT '0',
  PRIMARY KEY (`ev_id`)
) ENGINE=MyISAM DEFAULT CHARSET=utf8;

INSERT INTO `g5_shop_event` VALUES
(1,'','여름 세일',1,'<p>여름 한정 <b>할인</b> &amp; 무료배송</p><p><img src=\"/data/event/1_h\"></p>','<p>기간 한정</p>',1),
(2,'','숨긴 기획전',0,'','',0);

CREATE TABLE `g5_shop_event_item` (
  `ev_id` int(11) NOT NULL DEFAULT '0',
  `it_id` varchar(20) NOT NULL DEFAULT '',
  PRIMARY KEY (`ev_id`,`it_id`)
) ENGINE=MyISAM DEFAULT CHARSET=utf8;

INSERT INTO `g5_shop_event_item` VALUES
(1,'20200303140000'),(1,'20200101120000'),(1,'19990101000000'),(2,'20200202130000');

-- 상품 후기 · 상품 문의 (예전에는 옮기지 않아 이전한 날 후기가 0건이 됐다)
CREATE TABLE `g5_shop_item_use` (
  `is_id` int(11) NOT NULL AUTO_INCREMENT,
  `it_id` varchar(20) NOT NULL DEFAULT '',
  `mb_id` varchar(20) NOT NULL DEFAULT '',
  `is_name` varchar(255) NOT NULL DEFAULT '',
  `is_password` varchar(255) NOT NULL DEFAULT '',
  `is_score` tinyint(4) NOT NULL DEFAULT '0',
  `is_subject` varchar(255) NOT NULL DEFAULT '',
  `is_content` text NOT NULL,
  `is_time` datetime NOT NULL DEFAULT '0000-00-00 00:00:00',
  `is_ip` varchar(25) NOT NULL DEFAULT '',
  `is_confirm` tinyint(4) NOT NULL DEFAULT '0',
  `is_reply_subject` varchar(255) NOT NULL DEFAULT '',
  `is_reply_content` text NOT NULL,
  `is_reply_name` varchar(25) NOT NULL DEFAULT '',
  PRIMARY KEY (`is_id`)
) ENGINE=MyISAM DEFAULT CHARSET=utf8;

INSERT INTO `g5_shop_item_use` VALUES
(1,'20200101120000','hong','홍길동','','5','정말 편해요','<p>세탁해도 <b>늘어나지</b> 않아요</p><p><img src=\"/data/editor/2106/shirt.jpg\" alt=\"\"></p>','2021-06-10 10:00:00','127.0.0.1',1,'','<p>감사합니다 &amp; 또 오세요</p>','관리자'),
(2,'20200303140000','','비회원손님','*pw*','4','','허리 30<32 사이면 M, 32> 이면 L 이에요','2021-06-11 11:00:00','127.0.0.1',1,'','',''),
(3,'20200202130000','hong','홍길동','','3','승인 전 후기','<p>색이 사진과 달라요</p>','2021-06-12 12:00:00','127.0.0.1',0,'','',''),
(4,'20200101120000','left','떠남','','2','그냥 그래요','<p>보통입니다</p>','2021-06-13 13:00:00','127.0.0.1',1,'','',''),
(5,'20200101120000','hong','홍길동','','1','두 번째 후기','<p>또 씁니다</p>','2021-06-14 14:00:00','127.0.0.1',1,'','',''),
(6,'20200101120000','staff','운영','','0','별점 없음','<p>별점이 비었다</p>','2021-06-15 15:00:00','127.0.0.1',1,'','',''),
(7,'19990101000000','hong','홍길동','','5','없는 상품','<p>상품이 사라졌다</p>','2021-06-16 16:00:00','127.0.0.1',1,'','','');

CREATE TABLE `g5_shop_item_qa` (
  `iq_id` int(11) NOT NULL AUTO_INCREMENT,
  `it_id` varchar(20) NOT NULL DEFAULT '',
  `mb_id` varchar(20) NOT NULL DEFAULT '',
  `iq_secret` tinyint(4) NOT NULL DEFAULT '0',
  `iq_name` varchar(255) NOT NULL DEFAULT '',
  `iq_email` varchar(255) NOT NULL DEFAULT '',
  `iq_hp` varchar(255) NOT NULL DEFAULT '',
  `iq_password` varchar(255) NOT NULL DEFAULT '',
  `iq_subject` varchar(255) NOT NULL DEFAULT '',
  `iq_question` text NOT NULL,
  `iq_answer` text NOT NULL,
  `iq_time` datetime NOT NULL DEFAULT '0000-00-00 00:00:00',
  `iq_ip` varchar(25) NOT NULL DEFAULT '',
  PRIMARY KEY (`iq_id`)
) ENGINE=MyISAM DEFAULT CHARSET=utf8;

INSERT INTO `g5_shop_item_qa` VALUES
(1,'20200101120000','hong',1,'홍길동','hong@old.test','010-5555-6666','','배송 언제 되나요','<p>주소는 서울시 강남구 101동입니다</p>','<p>내일 출발합니다</p>','2021-06-20 10:00:00','127.0.0.1'),
(2,'20200202130000','',0,'손님A','a@guest.test','010-7777-0000','*pw*','','세탁 방법이 궁금해요','','2021-06-21 11:00:00','127.0.0.1'),
(3,'20200101120000','left',1,'떠남','left@old.test','010-1212-3434','','탈퇴자의 비밀 문의','<p>집 주소 적음</p>','<p>답변</p>','2021-06-22 12:00:00','127.0.0.1'),
(4,'20200202130000','left',0,'떠남','','','','탈퇴자의 공개 문의','<p>기장이 몇인가요</p>','<p>100cm 입니다</p>','2021-06-23 13:00:00','127.0.0.1'),
(5,'20200303140000','',1,'비밀손님','','010-9090-8080','*pw*','비회원 비밀 문의','연락처 010-9090-8080 로 주세요','','2021-06-24 14:00:00','127.0.0.1');
