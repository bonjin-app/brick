import { definePlugin, searchExcerpt, isUniqueViolation, rawResponse, SITE_TZ } from "@brick/plugin-sdk";
import { sql } from "drizzle-orm";
import { uuidv7 } from "uuidv7";
import {
  BoardError, asListStyle, effectiveReadRole, escapeHtml, extraFieldsOf, hasRole,
  parseExtraFields, pgArray, pickExtraValues, rankOf, boardAllows, MEMBER_LEVEL, type BoardRow, type Db, type SessionUser,
  PUBLIC_POST_SQL,
} from "./types.js";
import { t } from "./i18n.js";
import { hashGuestPassword, verifyGuestPassword } from "./guest.js";
import { checkGuestSecret } from "@brick/plugin-sdk";
import { announceCommentsDeleted, removeComments } from "./comments.js";
import {
  assertAuthorMayChange, assertCanModify, assertLength, authorCanChange, boardActor, canModifyPost, canReadSecret, checkWriteInterval,
  commentAuthorLookup, commentState, loadBoard, requireBoardAct, requireCert, secretPostRef,
  type GuestCheckFor, type IdentityOf, type SecretPostRef,
} from "./access.js";
import { registerCommentNotifications } from "./notify.js";
import { attachFiles, claimDownload, listAttachments } from "./attachments.js";
import { createPost, deletePosts, isBlankContent, listPosts, normalizeLinks, refreshThumb, type WritePostInput } from "./posts.js";
import { sanitizeHtml, toPlainText } from "./sanitize.js";
import { BOARD_RESOURCE, GROUP_RESOURCE, POST_RESOURCE } from "./admin-resources.js";
import { registerBoardBlocks } from "./blocks.js";
import { buyPass, hasPass, passCost, requirePass, type PassKind, type PointsPort } from "./point-pass.js";

/** 누구에게나 보여도 되는 글 (types.ts 의 PUBLIC_POST_SQL) */
const PUBLIC_POST = sql.raw(PUBLIC_POST_SQL);

const SLUG_RE = /^[a-z0-9][a-z0-9-]{1,50}$/;
/** 같은 사람이 같은 글을 다시 열어도 조회수가 한 번만 오르는 시간 */
const VIEW_WINDOW_MS = 30 * 60_000;

/**
 * brick-board — 게시판.
 *
 * 기존 PHP 게시판에서 옮겨오는 사람이 기대하는 것을 갖춘다:
 *  다중 게시판 · 등급별 권한 · 분류 · 답변형(계층) · 비밀글 · 첨부파일 ·
 *  추천/비추천 · 비회원 글쓰기 · 검색 · 도배 방지 · RSS
 */
export default definePlugin(async (ctx) => {
  /*
   * 비회원 비밀번호 확인 — 대입 방어를 씌운다(대상별 다섯 번·IP별 스무 번, 15분).
   * 비회원 글·댓글·비밀글은 비밀번호 하나로 열리고 흔히 숫자 네 자리라, 시도 횟수 제한이
   * 없으면 대입으로 열린다. 잠긴 동안은 맞는 비밀번호도 시험하지 않는다.
   */
  const guestCheck = (req: { ip: string }, target: string) => (password: string, stored: string | null) =>
    checkGuestSecret(ctx.rateLimit, { target, ip: req.ip }, () => verifyGuestPassword(password, stored),
      () => new BoardError(429, "비밀번호를 여러 번 틀렸습니다. 잠시 뒤 다시 시도해주세요."));

  const db = ctx.db as Db;
  /** 포인트 서비스 — 사용 시점에 조회한다(활성화 순서에 의존하지 않는다). 없으면 읽기·내려받기 포인트는 무료다 */
  const pointsPort = (): PointsPort | null => ctx.useService<PointsPort>("points");

  // 댓글·답글 알림 등록 + 발송기 (notify.ts)
  const notifyComment = registerCommentNotifications(ctx, db);
  // 글 지우기의 딸린 일(파일·포인트 회수 알림)이 쓰는 것 (posts.ts deletePosts)
  const postDeps = { storage: ctx.storage, hooks: ctx.hooks };

  /**
   * 글 하나에 닿는 행동(읽기 · 첨부 · 댓글 · 추천 · 스크랩)의 공통 관문 — **글 읽기와 같은 규칙**이다.
   * 게시판 읽기 권한과 비밀글(작성자·운영진·그 게시판 관리자·답변글이면 원글 작성자, 비회원 글은 `?pw`)을 본다.
   * 다섯 곳이 각자 조립하던 것을 모았다 — 전에는 댓글·스크랩이 게시판 읽기만 보고 추천은 그것마저 보지 않아, 읽지
   * 못하는 글에 댓글을 달고 추천 수를 바꾸고 스크랩 목록에 제목을 담을 수 있었다.
   *
   * 거절 문장은 부르는 쪽이 던진다 — 던지는 자리의 리터럴이어야 번역 검사(check-error-i18n)가 본다.
   */
  const readPostAs = async (
    req: { ip: string; query: Record<string, string | undefined> },
    boardSlug: string,
    post: SecretPostRef,
    user: SessionUser | null,
  ): Promise<{ actor: SessionUser | null; readable: boolean; board: BoardRow }> => {
    const board = await requireBoardRead(boardSlug, user);
    const actor = boardActor(user, board);
    const checkFor: GuestCheckFor = (postId) => guestCheck(req, `post:${postId}`);
    return { actor, board, readable: await canReadSecret(post, actor, req.query.pw, checkFor, db) };
  };

  /**
   * 조회수 — 같은 사람이 같은 글을 30분 안에 다시 열어도 한 번만 센다(그누보드는 세션당 한 번). 글쓴이 본인은 세지 않는다.
   * 새로고침으로 올리는 숫자는 인기글을 가리지 못한다. 회원은 계정으로, 비회원은 IP 로 한 사람을 가른다.
   * @returns 이번에 실제로 올렸는가, 그리고 지금의 조회수(화면이 방금 연 글에 "조회 0" 을 남겨 두지 않게)
   */
  const countView = async (
    post: Record<string, unknown>,
    user: SessionUser | null,
    ip: string | null,
  ): Promise<{ counted: boolean; viewCount: number }> => {
    const id = String(post.id);
    const mine = Boolean(user && post.author_id && String(post.author_id) === user.id);
    const who = user ? `u:${user.id}` : `ip:${ip ?? "?"}`;
    const allowed = mine ? false : (await ctx.rateLimit.consume(`view:${id}:${who}`, 1, VIEW_WINDOW_MS)).allowed;
    const { rows } = allowed
      ? await db.execute(sql`UPDATE board_posts SET view_count = view_count + 1 WHERE id = ${id}::uuid RETURNING view_count`)
      : await db.execute(sql`SELECT view_count FROM board_posts WHERE id = ${id}::uuid`);
    return { counted: allowed, viewCount: Number(rows[0]?.view_count ?? 0) };
  };

  // 본인인증을 쓰는 곳 — 관리자 → 본인인증 화면이 목적별로 모은다
  ctx.registerIdentityPurpose({
    key: "board-cert",
    label: "게시판별 본인인증",
    summary: async () => {
      const { rows } = await db.execute(sql`
        SELECT count(*) FILTER (WHERE cert_required = 'verified')::int AS verified,
               count(*) FILTER (WHERE cert_required = 'adult')::int AS adult
        FROM board_boards
      `);
      const verified = Number(rows[0]?.verified ?? 0);
      const adult = Number(rows[0]?.adult ?? 0);
      return {
        count: verified + adult,
        detail: t("identity.boardPurpose", { verified, adult }),
        manageUrl: "/admin/x/brick-board/boards",
      };
    },
  });

  /** 라우트 요청에서 세션 사용자 추출 */
  const userOf = (req: { user: unknown }): SessionUser | null => (req.user as SessionUser | null) ?? null;
  /** 요청 IP — 코어가 프록시 헤더를 해석해 넣어준다 (도배 방지에 쓴다) */
  const ipOf = (req: { ip: string }): string | null => req.ip ?? null;

  /** 금지 단어(사이트 설정) — 걸린 단어를 알려준다. 무엇이 문제인지 모르는 400 은 고칠 수 없다 */
  const assertClean = async (text: string) => {
    const hit = await ctx.moderation.findBannedWord(text);
    if (hit) throw new BoardError(400, t("err.bannedWord", { word: hit }));
  };

  const requireManager = (req: { user: unknown }) => {
    if (!hasRole(userOf(req), "manager")) throw new BoardError(403, "관리자 권한이 필요합니다.");
  };

  /**
   * 비회원 작성에 캡차를 요구한다.
   *
   * 회원은 요구하지 않는다 — 계정이 있으면 도배 방지와 계정 정지로 대응할 수 있고,
   * 매 글마다 캡차를 풀게 하면 정상 사용자가 떠난다.
   * 비회원은 추적 수단이 IP뿐이므로 캡차가 실질적인 유일한 방어다.
   */
  const requireCaptchaForGuest = async (
    user: SessionUser | null,
    body: { captchaToken?: string; captchaAnswer?: string } | undefined,
  ) => {
    if (user) return;
    if (!ctx.captcha.enabled) return;
    const passed = await ctx.captcha.verify(body?.captchaToken ?? "", body?.captchaAnswer ?? "");
    if (!passed) {
      throw new BoardError(400, "자동입력 방지 문자가 올바르지 않습니다. 다시 시도해주세요.");
    }
  };

  // ════════════════════════════════════════════════════
  //  공개 API
  // ════════════════════════════════════════════════════

  /** 본인인증 상태 — 코어가 가진다(쇼핑몰의 성인 상품과 같은 확인) */
  const identityOf: IdentityOf = (userId) => ctx.identity.status(userId);

  /**
   * 글 하나에 닿는 경로(읽기·첨부·댓글·스크랩)의 읽기 검사 — **게시판 목록과 같은 규칙**으로.
   *
   * 전에는 이 경로들이 글과 게시판을 직접 조인해 `b.read_role` 만 봤다. 그래서 목록은 그룹
   * 권한(회원 전용 그룹)과 비공개 게시판을 가렸지만, 글 ID 를 아는 비회원은 그 글과 첨부를 그대로
   * 읽었다. 게시판을 한 곳(loadBoard — 공개 여부 · 그룹 권한 합산)에서 읽고 같은 검사를 한다.
   */
  const requireBoardRead = async (slug: string, user: ReturnType<typeof userOf>) => {
    const board = await loadBoard(db, slug);
    const actor = boardActor(user, board);
    requireBoardAct(actor, board, "read", "act.readBoard");
    await requireCert(board, actor, identityOf);
    return board;
  };

  /**
   * 글·댓글만 알고 게시판은 모르는 자리(수정·삭제·첨부)의 사용자 — 그 게시판의 관리자면 운영진으로 본다.
   * 그 게시판에 지정됐는지만 한 번 묻는다(다른 게시판의 관리자라도 여기서는 아니다).
   */
  const actorOnBoard = async (user: ReturnType<typeof userOf>, boardId: unknown) => {
    if (!user || hasRole(user, "manager") || !boardId) return user;
    const { rows } = await db.execute(sql`
      SELECT 1 FROM board_moderators WHERE board_id = ${String(boardId)}::uuid AND user_id = ${user.id}::uuid
    `);
    return rows.length ? { ...user, role: "manager" } : user;
  };

  /** 게시판 목록 */
  ctx.registerRoute("GET", "/boards", async (req) => {
    const user = userOf(req);
    const { rows } = await db.execute(sql`
      SELECT b.slug, b.title, b.description, b.read_role, b.write_role, b.categories, b.read_level,
             g.slug AS group_slug, g.title AS group_title, g.read_role AS group_read_role,
             (SELECT count(*) FROM board_posts p WHERE p.board_id = b.id) AS post_count
      FROM board_boards b LEFT JOIN board_groups g ON g.id = b.group_id
      WHERE b.is_visible = true ORDER BY g.sort_order NULLS LAST, b.sort_order, b.title
    `);
    // 읽을 수 없는 게시판(그룹 권한 · 회원 레벨 포함)은 목록에서 감춘다
    return rows
      .filter((b) => boardAllows(user, { read_role: effectiveReadRole(b.read_role, b.group_read_role), read_level: b.read_level }, "read"))
      .map(({ group_read_role, read_level: _level, ...b }) => ({ ...b, read_role: effectiveReadRole(b.read_role, group_read_role) }));
  });

  /** 글 목록 */
  ctx.registerRoute("GET", "/boards/:slug/posts", async (req) => {
    const board = await loadBoard(db, req.params.slug);
    const actor = boardActor(userOf(req), board);
    requireBoardAct(actor, board, "read", "act.readBoard");
    await requireCert(board, actor, identityOf);
    return listPosts(db, {
      board,
      page: Number(req.query.page ?? 1),
      category: req.query.category,
      q: req.query.q,
      searchIn: req.query.in,
    });
  });

  /** 글 작성 */
  ctx.registerRoute("POST", "/boards/:slug/posts", async (req) => {
    const board = await loadBoard(db, req.params.slug);
    const user = userOf(req);
    // 이 게시판의 관리자는 여기서 운영진처럼(공지·도배 제한·본인인증 요구). 작성자는 여전히 그 회원이다
    const actor = boardActor(user, board);
    requireBoardAct(actor, board, "write", "act.write");
    await requireCert(board, actor, identityOf);
    await requireCaptchaForGuest(user, req.body as never);
    await checkWriteInterval(db, board, actor, ipOf(req));
    await assertClean(`${String((req.body as WritePostInput).title ?? "")} ${String((req.body as WritePostInput).content ?? "")}`);

    const result = await createPost(db, {
      board,
      input: req.body as WritePostInput,
      user: actor,
      ip: ipOf(req),
    });
    // points: 이 게시판이 정한 적립(null 이면 사이트 공통) — 포인트 플러그인이 게시판 표를 읽지 않아도 되게 싣는다
    await ctx.hooks.doAction("board.post.created", {
      postId: result.id, board: board.slug, authorId: user?.id ?? null, points: board.write_point ?? null,
    });
    await ctx.cache.invalidateTag("pages"); // 목록 블록이 실린 페이지를 갱신
    // 새 글 알림 — 게시판에 주소가 설정된 경우만. 실패해도 글쓰기는 성공이다
    if (board.notify_email) {
      const title = String((req.body as WritePostInput).title ?? "").trim().slice(0, 200);
      void ctx.mail.send({
        to: board.notify_email,
        subject: ctx.t("mail.newPostSubject", { board: board.title, title }),
        text: ctx.t("mail.newPostBody", {
          board: board.title, title, author: user?.displayName ?? String((req.body as WritePostInput).guestName ?? ""),
          url: `${ctx.site.url}/board/${encodeURIComponent(board.slug)}/${result.id}`,
        }),
      }).catch(() => undefined);
    }
    return result;
  });

  /**
   * 작성자 활동 수 — 프로필 카드(글쓴이 이름을 누르면 뜨는 작은 카드)가 부른다.
   * 코어는 게시판 테이블을 모르므로 글·댓글 수는 여기서 준다. 비밀글·비공개 게시판의
   * 글도 "수"에는 들어간다 — 내용이 아니라 활동량이고, 그누보드도 그렇게 센다.
   *
   * 정보 공개를 끈 회원(코어 users.profile_public — 그누보드 mb_open)은 수를 주지 않는다. 카드만 감추고 이 주소가
   * 수를 내주면, 감춘 것을 주소 하나로 되찾는다.
   */
  ctx.registerRoute("GET", "/authors/:id/stats", async (req) => {
    if (!/^[0-9a-f-]{36}$/i.test(req.params.id)) throw new BoardError(400, "잘못된 요청입니다.");
    const { rows } = await db.execute(sql`
      SELECT coalesce((SELECT profile_public FROM users WHERE id = ${req.params.id}::uuid), true) AS open,
             (SELECT count(*) FROM board_posts WHERE author_id = ${req.params.id}::uuid) AS posts,
             (SELECT count(*) FROM board_comments WHERE author_id = ${req.params.id}::uuid) AS comments
    `);
    if (rows[0]?.open === false) return { hidden: true };
    return { posts: Number(rows[0]?.posts ?? 0), comments: Number(rows[0]?.comments ?? 0) };
  });

  /** 글 읽기 */
  ctx.registerRoute("GET", "/posts/:id", async (req) => {
    const { rows } = await db.execute(sql`
      SELECT p.*, b.slug AS board_slug, b.title AS board_title, b.read_role, b.download_role,
             b.allow_vote, b.allow_reply, b.count_delete, b.count_modify, b.read_point, b.download_point,
             -- 서명 — 켠 게시판에서만, 떠난(탈퇴·정지) 회원의 것은 싣지 않는다
             CASE WHEN b.use_signature THEN (SELECT u.signature FROM users u
               WHERE u.id = p.author_id AND u.withdrawn_at IS NULL AND u.is_active) END AS author_signature
      FROM board_posts p JOIN board_boards b ON b.id = p.board_id
      WHERE p.id = ${req.params.id}::uuid LIMIT 1
    `);
    const post = rows[0];
    if (!post) throw new BoardError(404, "글을 찾을 수 없습니다.");

    const { actor: user, readable } = await readPostAs(req, String(post.board_slug), secretPostRef(post), userOf(req));
    if (!readable) throw new BoardError(403, "비밀글입니다. 작성자만 열람할 수 있습니다.");
    // 읽기 포인트를 받는 게시판 — 낸 회원만 (글쓴이·운영진은 내지 않는다)
    const points = pointsPort();
    await requirePass(db, passCost(post, "read", post, user, points), user, String(post.id), "read");
    // 첨부를 받을 때 낼 포인트 — 이미 냈으면 0. 화면이 누르기 전에 값을 묻는다
    const downloadCost = passCost(post, "download", post, user, points);
    const downloadDue = downloadCost && !(user && (await hasPass(db, user.id, String(post.id), "download"))) ? downloadCost : 0;

    // 조회수는 읽기 권한을 통과한 뒤에만 올린다
    const { viewCount } = await countView(post, user, ipOf(req));

    const [attachments, comments] = await Promise.all([
      listAttachments(db, String(post.id)),
      db.execute(sql`
        SELECT id, parent_id, author_id, author_name, content, is_secret, depth, created_at, deleted_at IS NOT NULL AS deleted
        FROM board_comments WHERE post_id = ${String(post.id)}::uuid ORDER BY created_at
      `).then((r) => r.rows),
    ]);

    // 내 투표·스크랩 상태 (있으면 UI가 표시)
    let myVote = 0;
    let scrapped = false;
    if (user) {
      const [{ rows: v }, { rows: sc }] = await Promise.all([
        db.execute(sql`
          SELECT value FROM board_votes WHERE post_id = ${String(post.id)}::uuid AND user_id = ${user.id}::uuid
        `),
        db.execute(sql`
          SELECT 1 FROM board_scraps WHERE post_id = ${String(post.id)}::uuid AND user_id = ${user.id}::uuid
        `),
      ]);
      myVote = Number(v[0]?.value ?? 0);
      scrapped = sc.length > 0;
    }

    // 비밀번호 해시는 절대 응답에 넣지 않는다
    const { guest_password: _pw, ...safe } = post as Record<string, unknown>;
    // 지운 자리·가린 비밀댓글의 상태는 화면과 같은 함수가 정하고, 문구는 사이트 언어로 붙인다
    const authorOf = commentAuthorLookup(comments);
    const canModify = canModifyPost(post as never, user);
    const can = canModify ? await authorCanChange(db, post, user) : { edit: false, delete: false };
    return {
      post: { ...safe, view_count: viewCount },
      attachments,
      comments: comments.map((c) => {
        const state = commentState(c, post, user, authorOf);
        return state === "deleted" ? { ...c, content: ctx.t("comment.deleted") }
          : state === "hidden" ? { ...c, content: ctx.t("comment.secret") }
          : c;
      }),
      myVote,
      scrapped,
      // 권한이 있어도 답변글·댓글 한도에 걸리면 누르기 전에 알린다 (누르면 409)
      canModify,
      canEdit: canModify && can.edit,
      canDelete: canModify && can.delete,
      downloadPoint: downloadDue,
    };
  });

  /**
   * 조회수 올리기 — 글 화면이 열린 뒤 브라우저가 한 번 부른다.
   *
   * 서버 렌더 화면은 글을 API 로 읽지 않고, 비회원 화면은 5분 캐시되므로 렌더 안에서는 셀 수 없다
   * (전에는 화면으로 아무리 읽어도 조회수가 0 이었다). 스크립트를 돌리지 않는 크롤러가 세지 않는 것은 덤이다.
   * 글을 읽을 수 있는 사람만 센다 — 글 화면과 같은 관문.
   */
  ctx.registerRoute("POST", "/posts/:id/view", async (req) => {
    const { rows } = await db.execute(sql`
      SELECT p.id, p.author_id, p.is_secret, p.guest_password, p.thread_id, b.slug AS board_slug, b.read_point
      FROM board_posts p JOIN board_boards b ON b.id = p.board_id
      WHERE p.id = ${req.params.id}::uuid LIMIT 1
    `);
    if (!rows[0]) throw new BoardError(404, "글을 찾을 수 없습니다.");
    const { actor, readable } = await readPostAs(req, String(rows[0].board_slug), secretPostRef(rows[0]), userOf(req));
    if (!readable) throw new BoardError(403, "비밀글입니다. 작성자만 열람할 수 있습니다.");
    // 읽기 포인트를 내지 않은 사람은 글을 읽지 않았다 — 세지 않는다
    await requirePass(db, passCost(rows[0], "read", rows[0], actor, pointsPort()), actor, String(rows[0].id), "read");
    return await countView(rows[0], actor, ipOf(req));
  });

  /**
   * 글 읽기 · 첨부 내려받기 포인트를 내기 — 화면이 값과 잔액을 보인 뒤 회원이 눌렀을 때만 부른다(그누보드는 여는
   * 순간 말없이 뺀다). 한 글은 한 번만 낸다: 이미 냈으면 쓰지 않고 통과한다. 글을 읽을 수 있는 사람만(같은 관문).
   */
  ctx.registerRoute("POST", "/posts/:id/pass", async (req) => {
    const kind = String((req.body as { kind?: unknown } | null)?.kind ?? "read") as PassKind;
    if (kind !== "read" && kind !== "download") throw new BoardError(400, "알 수 없는 이용권입니다.");
    const user = userOf(req);
    if (!user) throw new BoardError(401, "로그인이 필요합니다.");
    const { rows } = await db.execute(sql`
      SELECT p.id, p.title, p.author_id, p.is_secret, p.guest_password, p.thread_id, p.file_count,
             b.slug AS board_slug, b.title AS board_title, b.download_role, b.read_point, b.download_point
      FROM board_posts p JOIN board_boards b ON b.id = p.board_id
      WHERE p.id = ${req.params.id}::uuid LIMIT 1
    `);
    const post = rows[0];
    if (!post) throw new BoardError(404, "글을 찾을 수 없습니다.");
    const { actor, readable, board: passBoard } = await readPostAs(req, String(post.board_slug), secretPostRef(post), user);
    if (!readable) throw new BoardError(403, "비밀글입니다. 작성자만 열람할 수 있습니다.");
    const points = pointsPort();
    if (kind === "download") {
      requireBoardAct(actor, passBoard, "download", "act.download");
      // 받을 것이 없는 글에 포인트를 쓰게 하지 않는다
      if (!Number(post.file_count)) throw new BoardError(400, "첨부파일이 없는 글입니다.");
      // 내려받기 전에 읽기부터 — 읽지 못한 글의 첨부를 따로 사게 두지 않는다
      await requirePass(db, passCost(post, "read", post, actor, points), actor, String(post.id), "read");
    }
    const cost = passCost(post, kind, post, actor, points);
    if (!cost || !points) return { ok: true, charged: false, cost: 0 };
    const charged = await buyPass(db, points, {
      userId: user.id,
      postId: String(post.id),
      kind,
      cost,
      reason: t(kind === "read" ? "pass.readReason" : "pass.downloadReason", {
        board: String(post.board_title), title: String(post.title).slice(0, 60),
      }),
    });
    return { ok: true, charged, cost: charged ? cost : 0, balance: await points.balance(user.id) };
  });

  /** 글 수정 */
  ctx.registerRoute("PUT", "/posts/:id", async (req) => {
    const body = req.body as WritePostInput & { guestPassword?: string };
    const { rows } = await db.execute(sql`
      SELECT p.id, p.author_id, p.guest_password, p.board_id, b.categories, b.allow_secret, b.category_required,
             b.extra_fields, b.count_modify, b.write_min, b.write_max
      FROM board_posts p JOIN board_boards b ON b.id = p.board_id
      WHERE p.id = ${req.params.id}::uuid LIMIT 1
    `);
    const post = rows[0];
    if (!post) throw new BoardError(404, "글을 찾을 수 없습니다.");
    const editor = await actorOnBoard(userOf(req), post.board_id);
    await assertCanModify(post as never, editor, body.guestPassword, guestCheck(req, `post:${req.params.id}`));
    await assertAuthorMayChange(db, post, editor, "modify");

    const title = String(body.title ?? "").trim();
    // 수정 경로에서도 새니타이즈를 빼먹으면 우회 통로가 된다 — 금지 단어도 같다
    const content = sanitizeHtml(String(body.content ?? "").trim());
    await assertClean(`${title} ${content}`);
    if (!title || isBlankContent(content)) {
      throw new BoardError(400, "제목과 내용을 입력해주세요.");
    }
    // 고칠 때도 같은 한도 — 쓸 때만 보면 짧게 고쳐 우회한다
    assertLength(post, "write", content, editor);

    const cats = Array.isArray(post.categories) ? (post.categories as string[]) : [];
    const category = body.category ? String(body.category).trim() : null;
    if (category && cats.length && !cats.includes(category)) {
      throw new BoardError(400, t("err.badCategory", { category }));
    }
    if (post.category_required === true && cats.length && !category) throw new BoardError(400, "분류를 선택해주세요.");

    const links = body.links === undefined ? null : normalizeLinks(body.links);
    // 여분 필드를 아예 보내지 않은 화면(옛 스킨·API 호출)이 있던 값을 지우지 않게 한다
    const extra = body.extra === undefined ? null : pickExtraValues(body.extra, extraFieldsOf(post));
    await db.execute(sql`
      UPDATE board_posts SET title = ${title}, content = ${content}, category = ${category},
        is_secret = ${Boolean(body.isSecret) && Boolean(post.allow_secret)}, updated_at = now(),
        links = COALESCE(${links === null ? null : JSON.stringify(links)}::jsonb, links),
        extra = COALESCE(${extra === null ? null : JSON.stringify(extra)}::jsonb, extra)
      WHERE id = ${req.params.id}::uuid
    `);
    await refreshThumb(db, ctx.storage, req.params.id, content);
    await ctx.cache.invalidateTag("pages");
    return { ok: true };
  });

  /** 글 삭제 — 첨부파일까지 정리한다 */
  ctx.registerRoute("DELETE", "/posts/:id", async (req) => {
    const body = (req.body ?? {}) as { guestPassword?: string };
    const { rows } = await db.execute(sql`
      SELECT p.id, p.author_id, p.guest_password, p.board_id, p.thread_id, p.thread_path, b.count_delete
      FROM board_posts p JOIN board_boards b ON b.id = p.board_id WHERE p.id = ${req.params.id}::uuid LIMIT 1
    `);
    const post = rows[0];
    if (!post) throw new BoardError(404, "글을 찾을 수 없습니다.");
    const remover = await actorOnBoard(userOf(req), post.board_id);
    await assertCanModify(post as never, remover, body.guestPassword ?? req.query.pw, guestCheck(req, `post:${req.params.id}`));
    await assertAuthorMayChange(db, post, remover, "delete");

    // 스토리지 파일은 CASCADE로 지워지지 않으므로 먼저 정리한다 (deletePosts 가 한다)
    await deletePosts(db, postDeps, [String(post.id)]);
    await ctx.cache.invalidateTag("pages");
    return { ok: true };
  });

  // ── 첨부파일 ────────────────────────────────────────
  /** 업로드 (글 작성 후 별도 호출 — multipart) */
  ctx.registerRoute("POST", "/posts/:id/files", async (req) => {
    const { rows } = await db.execute(sql`
      SELECT p.id, p.author_id, p.guest_password, p.file_count, p.board_id, b.slug
      FROM board_posts p JOIN board_boards b ON b.id = p.board_id
      WHERE p.id = ${req.params.id}::uuid LIMIT 1
    `);
    const post = rows[0];
    if (!post) throw new BoardError(404, "글을 찾을 수 없습니다.");
    await assertCanModify(post as never, await actorOnBoard(userOf(req), post.board_id), req.query.pw, guestCheck(req, `post:${req.params.id}`));

    const board = await loadBoard(db, String(post.slug));
    const files = await req.files();
    if (!files.length) throw new BoardError(400, "첨부할 파일이 없습니다.");

    const saved = await attachFiles(db, ctx.storage, {
      images: ctx.images,
      postId: String(post.id),
      board,
      files,
      existingCount: Number(post.file_count),
    });
    // 이미지 첨부는 갤러리·웹진 목록의 썸네일이 된다 — 목록 캐시도 갈아야 한다
    await refreshThumb(db, ctx.storage, String(post.id));
    await ctx.cache.invalidateTag("pages");
    return { ok: true, saved };
  });

  /**
   * 본문 이미지 삽입용 업로드 (회원 전용).
   *
   * 첨부(/posts/:id/files)는 글이 저장된 뒤에만 가능하다 — 글 id 가 필요하다.
   * 에디터에서 쓰는 도중 이미지를 넣으려면 글보다 먼저 올릴 수 있어야 하므로
   * 별도 통로를 둔다. **회원만** 쓸 수 있다: 비회원에게 열면 익명 이미지 호스팅이
   * 된다(스팸·불법 이미지의 저장소). 비회원은 첨부를 쓰면 된다.
   * 확장자·MIME 은 첨부와 같은 화이트리스트 중 이미지만 허용한다.
   */
  ctx.registerRoute("POST", "/boards/:slug/images", async (req) => {
    const user = userOf(req);
    if (!user) throw new BoardError(401, "이미지 삽입은 회원만 할 수 있습니다.");
    const board = await loadBoard(db, req.params.slug);
    requireBoardAct(boardActor(user, board), board, "write", "act.write");
    await requireCert(board, user, identityOf);
    if (!board.allow_upload) throw new BoardError(400, "이 게시판은 이미지 업로드를 허용하지 않습니다.");
    const files = await req.files();
    const file = files[0];
    if (!file) throw new BoardError(400, "이미지 파일이 없습니다.");
    const ext = (file.fileName.match(/\.[a-z0-9]+$/i)?.[0] ?? "").toLowerCase();
    const okExt = [".png", ".jpg", ".jpeg", ".gif", ".webp"];
    if (!okExt.includes(ext) || !/^image\//.test(file.contentType)) {
      throw new BoardError(400, t("err.imageOnly", { allowed: okExt.join(", ") }));
    }
    if (file.buffer.length > 8 * 1024 * 1024) throw new BoardError(400, "이미지는 8MB 이하만 넣을 수 있습니다.");
    const now = new Date();
    const id = uuidv7();
    const dir = `board/inline/${now.getFullYear()}/${String(now.getMonth() + 1).padStart(2, "0")}`;
    /*
     * 본문에 끼우는 이미지는 화면 폭(최대 1080px)보다 클 필요가 없다. 휴대폰 사진을 그대로
     * 저장하면 글 하나가 수 MB 가 되고 EXIF 의 촬영 위치까지 남는다 — 코어의 이미지 처리를 거친다.
     * 썸네일은 목록(갤러리·웹진 스킨)이 쓴다.
     */
    const optimized = await ctx.images.optimize(file.buffer, file.contentType, { maxWidth: 1600, maxHeight: 1600 });
    const key = `${dir}/${id}${optimized.ext ?? ext}`;
    await ctx.storage.put(key, optimized.buffer, optimized.contentType);
    const thumb = await ctx.images.thumbnail(file.buffer, file.contentType);
    let thumbUrl: string | null = null;
    if (thumb) {
      const tk = `${dir}/${id}-thumb${thumb.ext ?? ".webp"}`;
      await ctx.storage.put(tk, thumb.buffer, thumb.contentType);
      thumbUrl = ctx.storage.publicUrl(tk);
    }
    return { url: ctx.storage.publicUrl(key), thumbUrl, width: optimized.width, height: optimized.height };
  });

  /** 다운로드 — 권한 검사 후 스토리지 URL로 안내 */
  ctx.registerRoute("GET", "/files/:id", async (req) => {
    const { rows } = await db.execute(sql`
      SELECT a.id, a.post_id, b.download_role, b.slug, b.read_point, b.download_point,
             p.is_secret, p.author_id, p.guest_password, p.thread_id
      FROM board_attachments a
      JOIN board_posts p ON p.id = a.post_id
      JOIN board_boards b ON b.id = p.board_id
      WHERE a.id = ${req.params.id}::uuid LIMIT 1
    `);
    if (!rows[0]) throw new BoardError(404, "파일을 찾을 수 없습니다.");
    // 내려받기 권한만 보면 읽을 수 없는 게시판(그룹 권한·비공개·본인인증)의 첨부가 열린다
    // (첨부 행의 `id` 는 첨부의 id 다 — 글 id 는 post_id 열이다)
    const { actor: user, readable, board: fileBoard } = await readPostAs(req, String(rows[0].slug), secretPostRef(rows[0], "post_id"), userOf(req));
    requireBoardAct(user, fileBoard, "download", "act.download");
    /*
     * 비밀글의 첨부 — 글을 읽을 수 없는 사람은 첨부도 받지 못한다(작성자·게시판 관리자·운영진, 비회원 글은 비밀번호).
     * 전에는 이 검사가 없어 첨부 주소를 아는 회원이면 남의 비밀글 첨부를 받을 수 있었다. 글 읽기와 같은 관문을 쓴다.
     */
    if (!readable) throw new BoardError(403, "비밀글의 첨부파일입니다. 작성자만 받을 수 있습니다.");
    // 읽기 · 내려받기 포인트 — 둘 다 낸 회원만(글쓴이·운영진은 내지 않는다). 첨부 주소만 알아서 건너뛰지 못하게
    const points = pointsPort();
    const postId = String(rows[0].post_id);
    await requirePass(db, passCost(rows[0], "read", rows[0], user, points), user, postId, "read");
    await requirePass(db, passCost(rows[0], "download", rows[0], user, points), user, postId, "download");

    const file = await claimDownload(db, req.params.id);
    if (!file) throw new BoardError(404, "파일을 찾을 수 없습니다.");
    return {
      url: ctx.storage.publicUrl(file.storageKey),
      fileName: file.fileName,
      contentType: file.contentType,
    };
  });

  // ── 댓글 ────────────────────────────────────────────
  ctx.registerRoute("POST", "/posts/:id/comments", async (req) => {
    const body = req.body as {
      content: string; parentId?: string; isSecret?: boolean;
      guestName?: string; guestPassword?: string;
      captchaToken?: string; captchaAnswer?: string;
    };
    const { rows } = await db.execute(sql`
      SELECT p.id, p.title, p.author_id, p.is_secret, p.guest_password, p.thread_id,
             b.slug, b.title AS board_title, b.comment_role, b.notify_comment, b.comment_point,
             b.comment_min, b.comment_max
      FROM board_posts p JOIN board_boards b ON b.id = p.board_id
      WHERE p.id = ${req.params.id}::uuid LIMIT 1
    `);
    const post = rows[0];
    if (!post) throw new BoardError(404, "글을 찾을 수 없습니다.");

    const user = userOf(req);
    const { actor, readable, board: commentBoard } = await readPostAs(req, String(post.slug), secretPostRef(post), user);
    if (!readable) throw new BoardError(403, "비밀글입니다. 작성자만 댓글을 달 수 있습니다.");
    requireBoardAct(actor, commentBoard, "comment", "act.comment");
    await requireCaptchaForGuest(user, body);

    // 댓글은 서식을 허용하지 않는다 — 평문으로 저장하고 렌더 시 이스케이프한다.
    // (댓글에까지 HTML을 허용할 이유가 없고, 표면을 줄이는 것이 안전하다)
    const content = String(body.content ?? "").replace(/<[^>]*>/g, "").trim();
    if (!content) throw new BoardError(400, "댓글 내용을 입력해주세요.");
    if (content.length > 5000) throw new BoardError(400, "댓글이 너무 깁니다.");
    assertLength(post, "comment", content, actor);
    await assertClean(content);

    let guestName: string | null = null;
    let guestHash: string | null = null;
    if (!user) {
      guestName = String(body.guestName ?? "").trim();
      const pw = String(body.guestPassword ?? "");
      if (guestName.length < 2) throw new BoardError(400, "이름을 입력해주세요.");
      if (pw.length < 4) throw new BoardError(400, "비밀번호를 4자 이상 입력해주세요.");
      guestHash = await hashGuestPassword(pw);
    }

    let depth = 0;
    let parentAuthor: string | null = null;
    if (body.parentId) {
      const { rows: parent } = await db.execute(sql`
        SELECT depth, author_id FROM board_comments
        WHERE id = ${body.parentId}::uuid AND post_id = ${String(post.id)}::uuid AND deleted_at IS NULL
      `);
      if (!parent[0]) throw new BoardError(404, "부모 댓글을 찾을 수 없습니다.");
      depth = Math.min(3, Number(parent[0].depth) + 1);
      parentAuthor = parent[0].author_id ? String(parent[0].author_id) : null;
    }

    const id = uuidv7();
    // 댓글 수 집계를 함께 갱신한다 (목록에서 매번 count하지 않기 위해)
    await db.transaction(async (tx) => {
      await tx.execute(sql`
        INSERT INTO board_comments
          (id, post_id, parent_id, author_id, author_name, content, is_secret, depth, guest_name, guest_password)
        VALUES
          (${id}, ${String(post.id)}::uuid, ${body.parentId ?? null}::uuid, ${user?.id ?? null}::uuid,
           ${user ? user.displayName : guestName}, ${content}, ${Boolean(body.isSecret)}, ${depth},
           ${guestName}, ${guestHash})
      `);
      await tx.execute(sql`
        UPDATE board_posts SET comment_count = comment_count + 1 WHERE id = ${String(post.id)}::uuid
      `);
    });
    // 구독자가 누가 썼는지 알아야 한다 (포인트 적립 등). 비회원이면 null.
    await ctx.hooks.doAction("board.comment.created", {
      commentId: id,
      postId: String(post.id),
      board: String(post.slug),
      authorId: user?.id ?? null,
      // 이 게시판이 정한 댓글 적립 (null 이면 사이트 공통)
      points: post.comment_point === null || post.comment_point === undefined ? null : Number(post.comment_point),
    });
    /**
     * 댓글 알림 — 원글 작성자(회원)에게, 답글이면 그 댓글의 작성자(회원)에게도. 자기가 단 댓글은
     * 자기에게 알리지 않고, 원글 작성자의 댓글에 단 답글은 "내 글에 댓글" 하나로 알린다(두 번 가지 않게).
     * 비밀댓글은 받는 사람이 사이트에서 읽을 수 있지만(canSeeSecretComment), 메일은 사이트 밖으로
     * 나가므로 내용을 빼고 "댓글이 달렸다" 는 사실만 알린다. 비밀글의 답글도 같다 — 글이 나중에
     * 비밀글이 되었다면 부모 댓글 작성자는 그 글을 못 읽을 수 있다.
     * 발송은 notify.ts 가 한다 — 기다리지 않고, 실패는 기록한다. 댓글 등록은 알림 때문에 실패하지 않는다.
     */
    const me = user?.id ?? null;
    const postAuthor = post.author_id ? String(post.author_id) : null;
    const notice = {
      post: { id: String(post.id), slug: String(post.slug), title: String(post.title ?? ""), boardTitle: String(post.board_title) },
      authorName: user ? user.displayName : (guestName ?? ""),
      content,
    };
    if (post.notify_comment && postAuthor && postAuthor !== me) {
      notifyComment({ ...notice, to: postAuthor, event: "board.comment", hideContent: Boolean(body.isSecret) });
    }
    if (post.notify_comment && parentAuthor && parentAuthor !== me && parentAuthor !== postAuthor) {
      notifyComment({ ...notice, to: parentAuthor, event: "board.reply", hideContent: Boolean(body.isSecret) || Boolean(post.is_secret) });
    }
    return { id };
  });

  ctx.registerRoute("DELETE", "/comments/:id", async (req) => {
    const body = (req.body ?? {}) as { guestPassword?: string };
    const { rows } = await db.execute(sql`
      SELECT c.id, c.post_id, c.author_id, c.guest_password, p.board_id FROM board_comments c
      JOIN board_posts p ON p.id = c.post_id
      WHERE c.id = ${req.params.id}::uuid AND c.deleted_at IS NULL LIMIT 1
    `);
    const comment = rows[0];
    if (!comment) throw new BoardError(404, "댓글을 찾을 수 없습니다.");
    await assertCanModify(comment as never, await actorOnBoard(userOf(req), comment.board_id), body.guestPassword ?? req.query.pw, guestCheck(req, `comment:${req.params.id}`));

    const removed = await db.transaction((tx) => removeComments(tx, [req.params.id]));
    await announceCommentsDeleted(ctx.hooks, removed);
    return { ok: true };
  });

  // ── 추천 / 비추천 ───────────────────────────────────
  ctx.registerRoute("POST", "/posts/:id/vote", async (req) => {
    const user = userOf(req);
    if (!user) throw new BoardError(401, "추천에는 로그인이 필요합니다.");
    const value = Number((req.body as { value?: number })?.value);
    if (value !== 1 && value !== -1) throw new BoardError(400, "value는 1 또는 -1이어야 합니다.");

    const { rows } = await db.execute(sql`
      SELECT p.id, p.author_id, p.is_secret, p.guest_password, p.thread_id, b.slug, b.allow_vote
      FROM board_posts p JOIN board_boards b ON b.id = p.board_id
      WHERE p.id = ${req.params.id}::uuid LIMIT 1
    `);
    if (!rows[0]) throw new BoardError(404, "글을 찾을 수 없습니다.");
    if (!(await readPostAs(req, String(rows[0].slug), secretPostRef(rows[0]), user)).readable) throw new BoardError(403, "비밀글입니다. 작성자만 추천할 수 있습니다.");
    if (!rows[0].allow_vote) throw new BoardError(400, "이 게시판은 추천을 허용하지 않습니다.");

    // 1인 1표: 같은 값을 다시 누르면 취소, 다른 값이면 변경.
    // 집계 컬럼과 투표 테이블을 한 트랜잭션에서 맞춘다.
    return db.transaction(async (tx) => {
      const { rows: existing } = await tx.execute(sql`
        SELECT value FROM board_votes
        WHERE post_id = ${req.params.id}::uuid AND user_id = ${user.id}::uuid FOR UPDATE
      `);
      const prev = existing[0] ? Number(existing[0].value) : 0;

      if (prev === value) {
        await tx.execute(sql`
          DELETE FROM board_votes WHERE post_id = ${req.params.id}::uuid AND user_id = ${user.id}::uuid
        `);
      } else if (prev === 0) {
        await tx.execute(sql`
          INSERT INTO board_votes (post_id, user_id, value)
          VALUES (${req.params.id}::uuid, ${user.id}::uuid, ${value})
        `);
      } else {
        await tx.execute(sql`
          UPDATE board_votes SET value = ${value}
          WHERE post_id = ${req.params.id}::uuid AND user_id = ${user.id}::uuid
        `);
      }

      // 집계를 다시 계산한다 (증감 누적보다 정확하다)
      const { rows: agg } = await tx.execute(sql`
        UPDATE board_posts SET
          up_count   = (SELECT count(*) FROM board_votes v WHERE v.post_id = board_posts.id AND v.value = 1),
          down_count = (SELECT count(*) FROM board_votes v WHERE v.post_id = board_posts.id AND v.value = -1)
        WHERE id = ${req.params.id}::uuid
        RETURNING up_count, down_count
      `);
      return {
        up: Number(agg[0]?.up_count ?? 0),
        down: Number(agg[0]?.down_count ?? 0),
        myVote: prev === value ? 0 : value,
      };
    });
  });

  // ── 스크랩 ──────────────────────────────────────────
  /**
   * 스크랩 토글.
   * 이미 스크랩했으면 해제한다 — 별도 API를 두지 않아 UI가 단순해진다.
   */
  ctx.registerRoute("POST", "/posts/:id/scrap", async (req) => {
    const user = userOf(req);
    if (!user) throw new BoardError(401, "스크랩에는 로그인이 필요합니다.");

    // 읽을 수 있는 글만 스크랩할 수 있다
    const { rows } = await db.execute(sql`
      SELECT p.id, p.author_id, p.is_secret, p.guest_password, p.thread_id, b.slug
      FROM board_posts p JOIN board_boards b ON b.id = p.board_id
      WHERE p.id = ${req.params.id}::uuid LIMIT 1
    `);
    if (!rows[0]) throw new BoardError(404, "글을 찾을 수 없습니다.");
    if (!(await readPostAs(req, String(rows[0].slug), secretPostRef(rows[0]), user)).readable) throw new BoardError(403, "비밀글입니다. 작성자만 스크랩할 수 있습니다.");

    return db.transaction(async (tx) => {
      const { rows: existing } = await tx.execute(sql`
        DELETE FROM board_scraps
        WHERE user_id = ${user.id}::uuid AND post_id = ${req.params.id}::uuid
        RETURNING post_id
      `);
      const scrapped = existing.length === 0;
      if (scrapped) {
        await tx.execute(sql`
          INSERT INTO board_scraps (user_id, post_id) VALUES (${user.id}::uuid, ${req.params.id}::uuid)
          ON CONFLICT DO NOTHING
        `);
      }
      // 집계는 다시 센다 (증감 누적보다 정확하다)
      const { rows: agg } = await tx.execute(sql`
        UPDATE board_posts SET scrap_count =
          (SELECT count(*) FROM board_scraps s WHERE s.post_id = board_posts.id)
        WHERE id = ${req.params.id}::uuid RETURNING scrap_count
      `);
      return { scrapped, count: Number(agg[0]?.scrap_count ?? 0) };
    });
  });

  /** 내 스크랩 목록 */
  ctx.registerRoute("GET", "/my/scraps", async (req) => {
    const user = userOf(req);
    if (!user) throw new BoardError(401, "로그인이 필요합니다.");
    const page = Math.max(1, Number(req.query.page ?? 1));
    const size = 20;
    const { rows } = await db.execute(sql`
      SELECT p.id, p.title, p.author_name, p.created_at, p.comment_count,
             b.slug AS board_slug, b.title AS board_title, s.created_at AS scrapped_at
      FROM board_scraps s
      JOIN board_posts p ON p.id = s.post_id
      JOIN board_boards b ON b.id = p.board_id
      WHERE s.user_id = ${user.id}::uuid
      ORDER BY s.created_at DESC LIMIT ${size} OFFSET ${(page - 1) * size}
    `);
    const { rows: cnt } = await db.execute(sql`
      SELECT count(*) AS n FROM board_scraps WHERE user_id = ${user.id}::uuid
    `);
    return { items: rows, total: Number(cnt[0]?.n ?? 0), page, pageSize: size };
  });

  // ── RSS ─────────────────────────────────────────────
  ctx.registerRoute("GET", "/boards/:slug/rss", async (req) => {
    const board = await loadBoard(db, req.params.slug);
    // 비공개 게시판은 RSS를 제공하지 않는다 (로그인 없이 접근되는 경로다)
    // 읽기 포인트를 받는 게시판도 — RSS 는 로그인 없이 본문을 내보낸다
    if (board.read_role !== "guest" || board.cert_required || Number(board.read_point ?? 0) > 0) {
      throw new BoardError(403, "이 게시판은 RSS를 제공하지 않습니다.");
    }
    const { rows } = await db.execute(sql`
      SELECT id, title, author_name, created_at, content
      FROM board_posts WHERE board_id = ${board.id}::uuid AND is_secret = false
      ORDER BY created_at DESC LIMIT 30
    `);
    const items = rows
      .map(
        (r) => `    <item>
      <title>${escapeHtml(r.title)}</title>
      <link>/board/${escapeHtml(board.slug)}/${escapeHtml(r.id)}</link>
      <guid isPermaLink="false">${escapeHtml(r.id)}</guid>
      <author>${escapeHtml(r.author_name ?? "")}</author>
      <pubDate>${new Date(String(r.created_at)).toUTCString()}</pubDate>
      <description>${escapeHtml(toPlainText(String(r.content ?? ""), 300))}</description>
    </item>`,
      )
      .join("\n");
    return rawResponse(
      `<?xml version="1.0" encoding="UTF-8"?>
<rss version="2.0">
  <channel>
    <title>${escapeHtml(board.title)}</title>
    <description>${escapeHtml(board.description ?? "")}</description>
    <link>/board/${escapeHtml(board.slug)}</link>
${items}
  </channel>
</rss>`,
      "application/rss+xml; charset=utf-8",
    );
  });

  // ════════════════════════════════════════════════════
  //  관리자 API
  // ════════════════════════════════════════════════════
  ctx.registerRoute("GET", "/admin/boards", async (req) => {
    requireManager(req);
    const { rows } = await db.execute(sql`
      SELECT id, slug, title, description, read_role, write_role, comment_role, download_role,
             categories, page_size, allow_reply, allow_secret, allow_vote, allow_upload,
             max_files, write_interval, sort_order, is_visible,
             list_style, notify_email, notify_comment, group_id, category_required, extra_fields, cert_required,
             count_delete, count_modify, read_point, download_point, write_point, comment_point,
             read_level, write_level, comment_level, download_level, use_signature,
             write_min, write_max, comment_min, comment_max,
             (SELECT count(*) FROM board_posts p WHERE p.board_id = b.id) AS post_count,
             (SELECT string_agg(u.email, E'\n' ORDER BY u.email) FROM board_moderators m JOIN users u ON u.id = m.user_id
               WHERE m.board_id = b.id) AS moderators
      FROM board_boards b ORDER BY sort_order, title
    `);
    // 관리 화면의 배열 필드는 편집 편의를 위해 쉼표 문자열로 바꿔 보낸다
    return {
      items: rows.map((r) => ({
        ...r,
        categories: Array.isArray(r.categories) ? (r.categories as string[]).join(", ") : "",
        // 여분 필드는 한 줄에 하나 — 이름에 쉼표가 들어가는 일이 흔하다
        extra_fields: extraFieldsOf(r).map((f) => f.label).join("\n"),
        // 레벨 칸은 선택지(문자열 "3")와 맞춘다 — 숫자 3 으로 보내면 화면이 "모든 회원" 으로 보이고, 그대로 저장하면 지워진다
        ...Object.fromEntries(["read_level", "write_level", "comment_level", "download_level"]
          .map((k) => [k, r[k] === null || r[k] === undefined ? "" : String(r[k])])),
      })),
      total: rows.length,
    };
  });

  const parseBoard = (b: Record<string, unknown>) => {
    const slug = String(b.slug ?? "").trim();
    if (!SLUG_RE.test(slug)) {
      throw new BoardError(400, "주소(slug)는 영문 소문자/숫자/하이픈 2~50자로 입력해주세요.");
    }
    if (!String(b.title ?? "").trim()) throw new BoardError(400, "게시판 이름을 입력해주세요.");

    const roles = ["guest", "member", "manager", "admin"];
    const role = (v: unknown, fallback: string) => {
      const s = String(v ?? fallback);
      if (!roles.includes(s)) throw new BoardError(400, t("err.unknownRole", { role: s }));
      return s;
    };
    const num = (v: unknown, fallback: number, min: number, max: number) => {
      const n = Math.floor(Number(v ?? fallback));
      if (!Number.isFinite(n) || n < min || n > max) {
        throw new BoardError(400, t("err.outOfRange", { min, max }));
      }
      return n;
    };
    // 쉼표 문자열 → 배열
    const categories = String(b.categories ?? "")
      .split(",")
      .map((s) => s.trim())
      .filter(Boolean)
      .slice(0, 30);

    /*
     * 회원 레벨 요구 (그누보드 bo_*_level) — 비우면 따지지 않는다. 권한이 "회원" 일 때만 뜻이 있어서, 다른 권한이면
     * 저장하지 않는다(비회원 허용에 레벨을 걸면 비회원은 통과하고 레벨 낮은 회원만 막히는 모순이 된다).
     */
    const level = (v: unknown, forRole: string): number | null => {
      if (forRole !== "member" || v === null || v === undefined || v === "") return null;
      const n = Math.floor(Number(v));
      if (!Number.isFinite(n) || n < 2 || n > 10) throw new BoardError(400, "회원 레벨은 2부터 10까지입니다.", "read_level");
      return n;
    };
    const readRole = role(b.read_role, "guest"), writeRole = role(b.write_role, "member");
    const commentRole = role(b.comment_role, "member"), downloadRole = role(b.download_role, "member");

    return {
      slug,
      readLevel: level(b.read_level, readRole),
      writeLevel: level(b.write_level, writeRole),
      commentLevel: level(b.comment_level, commentRole),
      downloadLevel: level(b.download_level, downloadRole),
      extraFields: parseExtraFields(b.extra_fields),
      title: String(b.title).trim().slice(0, 200),
      description: String(b.description ?? "").trim() || null,
      readRole, writeRole, commentRole, downloadRole,
      categories,
      pageSize: num(b.page_size, 20, 5, 100),
      allowReply: b.allow_reply !== false,
      allowSecret: b.allow_secret !== false,
      allowVote: b.allow_vote !== false,
      // 서명 — 기본 끔(그누보드와 같다). 켜야만 붙는다
      useSignature: b.use_signature === true,
      allowUpload: b.allow_upload !== false,
      maxFiles: num(b.max_files, 3, 0, 10),
      writeInterval: num(b.write_interval, 5, 0, 3600),
      countDelete: num(b.count_delete, 0, 0, 1000),
      countModify: num(b.count_modify, 0, 0, 1000),
      // 글자 수 한도 (0 = 없음). 최소가 최대보다 크면 아무도 못 쓰는 게시판이 되므로 거절한다
      ...((): { writeMin: number; writeMax: number; commentMin: number; commentMax: number } => {
        const writeMin = num(b.write_min, 0, 0, 100_000);
        const writeMax = num(b.write_max, 0, 0, 100_000);
        const commentMin = num(b.comment_min, 0, 0, 5000);
        const commentMax = num(b.comment_max, 0, 0, 5000);
        if ((writeMax > 0 && writeMin > writeMax) || (commentMax > 0 && commentMin > commentMax)) {
          throw new BoardError(400, "최소 글자 수가 최대 글자 수보다 큽니다.");
        }
        return { writeMin, writeMax, commentMin, commentMax };
      })(),
      // 비우면 사이트 공통 적립을 따른다(null) — 0 은 "이 게시판은 적립하지 않는다" 로 다르다
      writePoint: b.write_point === null || b.write_point === undefined || b.write_point === "" ? null : num(b.write_point, 0, 0, 1_000_000),
      commentPoint: b.comment_point === null || b.comment_point === undefined || b.comment_point === "" ? null : num(b.comment_point, 0, 0, 1_000_000),
      readPoint: num(b.read_point, 0, 0, 1_000_000),
      downloadPoint: num(b.download_point, 0, 0, 1_000_000),
      sortOrder: num(b.sort_order, 0, -9999, 9999),
      isVisible: b.is_visible !== false,
      // 목록 스킨 — 모르는 값은 기본으로 (관리 화면 select 밖에서 들어와도 안전하게)
      listStyle: asListStyle(b.list_style),
      // 새 글 알림 주소 — 형식만 가볍게 본다. 잘못 적으면 메일이 안 갈 뿐이다
      notifyEmail: (() => {
        const e = String(b.notify_email ?? "").trim();
        if (!e) return null;
        if (!/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(e)) throw new BoardError(400, "알림 메일 주소 형식이 올바르지 않습니다.");
        return e.slice(0, 255);
      })(),
      notifyComment: b.notify_comment !== false,
      groupId: /^[0-9a-f-]{36}$/i.test(String(b.group_id ?? "")) ? String(b.group_id) : null,
      categoryRequired: b.category_required === true,
      // 본인인증 요구 — 모르는 값은 "없음" 이 아니라 거절한다(오타로 성인 게시판이 열리면 안 된다)
      certRequired: ((): "" | "verified" | "adult" => {
        const c = String(b.cert_required ?? "");
        if (c === "" || c === "verified" || c === "adult") return c;
        throw new BoardError(400, "본인인증 요구 값이 올바르지 않습니다.");
      })(),
    };
  };

  /**
   * 게시판 관리자 — 관리 화면은 이메일로 받는다(한 줄에 하나 또는 쉼표). 없는 주소·탈퇴·정지한 계정은 무엇이
   * 틀렸는지 말하고 거절한다(조용히 빼면 운영자는 지정한 줄 안다). 운영진은 이미 모든 게시판을 관리하므로 적지
   * 않아도 되고, 적으면 그대로 둔다. `moderators` 가 오지 않으면(이 칸을 모르는 요청) 지금 값을 건드리지 않는다.
   */
  const resolveModerators = async (raw: unknown): Promise<string[] | null> => {
    if (raw === undefined) return null;
    const emails = [...new Set(String(raw ?? "").split(/[\s,]+/).map((e) => e.trim().toLowerCase()).filter(Boolean))];
    if (emails.length > 20) throw new BoardError(400, t("err.tooManyModerators", { max: 20 }));
    if (!emails.length) return [];
    const { rows } = await db.execute(sql`
      SELECT id, lower(email) AS email FROM users
      WHERE lower(email) IN (${sql.join(emails.map((e) => sql`${e}`), sql`, `)}) AND is_active = true AND withdrawn_at IS NULL
    `);
    const found = new Map(rows.map((r) => [String(r.email), String(r.id)]));
    const missing = emails.filter((e) => !found.has(e));
    if (missing.length) throw new BoardError(400, t("err.unknownModerators", { emails: missing.join(", ") }));
    return emails.map((e) => found.get(e)!);
  };
  const saveModerators = async (boardId: string, ids: string[] | null) => {
    if (ids === null) return;
    await db.transaction(async (tx) => {
      await tx.execute(sql`DELETE FROM board_moderators WHERE board_id = ${boardId}::uuid`);
      for (const id of ids) {
        await tx.execute(sql`INSERT INTO board_moderators (board_id, user_id) VALUES (${boardId}::uuid, ${id}::uuid)`);
      }
    });
  };

  ctx.registerRoute("POST", "/admin/boards", async (req) => {
    requireManager(req);
    const v = parseBoard(req.body as Record<string, unknown>);
    const moderators = await resolveModerators((req.body as Record<string, unknown>)?.moderators);
    const id = uuidv7();
    try {
      await db.execute(sql`
        INSERT INTO board_boards (
          id, slug, title, description, read_role, write_role, comment_role, download_role,
          categories, page_size, allow_reply, allow_secret, allow_vote, allow_upload,
          max_files, write_interval, sort_order, is_visible,
          list_style, notify_email, notify_comment, group_id, category_required, extra_fields, cert_required,
          count_delete, count_modify, read_point, download_point, write_point, comment_point,
          read_level, write_level, comment_level, download_level, use_signature,
          write_min, write_max, comment_min, comment_max
        ) VALUES (
          ${id}, ${v.slug}, ${v.title}, ${v.description}, ${v.readRole}, ${v.writeRole},
          ${v.commentRole}, ${v.downloadRole}, ${JSON.stringify(v.categories)}::jsonb, ${v.pageSize},
          ${v.allowReply}, ${v.allowSecret}, ${v.allowVote}, ${v.allowUpload},
          ${v.maxFiles}, ${v.writeInterval}, ${v.sortOrder}, ${v.isVisible},
          ${v.listStyle}, ${v.notifyEmail}, ${v.notifyComment}, ${v.groupId}::uuid, ${v.categoryRequired},
          ${JSON.stringify(v.extraFields)}::jsonb, ${v.certRequired},
          ${v.countDelete}, ${v.countModify}, ${v.readPoint}, ${v.downloadPoint}, ${v.writePoint}, ${v.commentPoint},
          ${v.readLevel}, ${v.writeLevel}, ${v.commentLevel}, ${v.downloadLevel}, ${v.useSignature},
          ${v.writeMin}, ${v.writeMax}, ${v.commentMin}, ${v.commentMax}
        )
      `);
    } catch (err) {
      if (isUniqueViolation(err, "board_boards_slug")) {
        throw new BoardError(409, t("err.slugTaken", { slug: v.slug }));
      }
      throw err;
    }
    await saveModerators(id, moderators);
    await ctx.cache.invalidateTag("pages");
    return { id };
  });

  ctx.registerRoute("PUT", "/admin/boards/:id", async (req) => {
    requireManager(req);
    const v = parseBoard(req.body as Record<string, unknown>);
    const moderators = await resolveModerators((req.body as Record<string, unknown>)?.moderators);
    try {
      const { rows } = await db.execute(sql`
        UPDATE board_boards SET
          slug = ${v.slug}, title = ${v.title}, description = ${v.description},
          read_role = ${v.readRole}, write_role = ${v.writeRole},
          comment_role = ${v.commentRole}, download_role = ${v.downloadRole},
          categories = ${JSON.stringify(v.categories)}::jsonb, page_size = ${v.pageSize},
          allow_reply = ${v.allowReply}, allow_secret = ${v.allowSecret},
          allow_vote = ${v.allowVote}, allow_upload = ${v.allowUpload},
          max_files = ${v.maxFiles}, write_interval = ${v.writeInterval},
          sort_order = ${v.sortOrder}, is_visible = ${v.isVisible},
          list_style = ${v.listStyle}, notify_email = ${v.notifyEmail}, notify_comment = ${v.notifyComment},
          group_id = ${v.groupId}::uuid, category_required = ${v.categoryRequired},
          extra_fields = ${JSON.stringify(v.extraFields)}::jsonb, cert_required = ${v.certRequired},
          count_delete = ${v.countDelete}, count_modify = ${v.countModify},
          read_point = ${v.readPoint}, download_point = ${v.downloadPoint},
          write_point = ${v.writePoint}, comment_point = ${v.commentPoint},
          read_level = ${v.readLevel}, write_level = ${v.writeLevel},
          comment_level = ${v.commentLevel}, download_level = ${v.downloadLevel},
          use_signature = ${v.useSignature},
          write_min = ${v.writeMin}, write_max = ${v.writeMax},
          comment_min = ${v.commentMin}, comment_max = ${v.commentMax}
        WHERE id = ${req.params.id}::uuid RETURNING id
      `);
      if (!rows.length) throw new BoardError(404, "게시판을 찾을 수 없습니다.");
    } catch (err) {
      if (isUniqueViolation(err, "board_boards_slug")) {
        throw new BoardError(409, t("err.slugTaken", { slug: v.slug }));
      }
      throw err;
    }
    await saveModerators(req.params.id, moderators);
    await ctx.cache.invalidateTag("pages");
    return { ok: true };
  });

  ctx.registerRoute("DELETE", "/admin/boards/:id", async (req) => {
    requireManager(req);
    // 게시판을 지우면 글·댓글은 CASCADE로 사라지지만 스토리지 파일은 남는다
    const { rows } = await db.execute(sql`
      SELECT a.storage_key FROM board_attachments a
      JOIN board_posts p ON p.id = a.post_id
      WHERE p.board_id = ${req.params.id}::uuid
    `);
    for (const row of rows) await ctx.storage.delete(String(row.storage_key)).catch(() => undefined);
    await db.execute(sql`DELETE FROM board_boards WHERE id = ${req.params.id}::uuid`);
    await ctx.cache.invalidateTag("pages");
    return { ok: true, deletedFiles: rows.length };
  });

  /** 관리자 글 목록 (전 게시판 통합 — 스팸 정리용) */
  ctx.registerRoute("GET", "/admin/posts", async (req) => {
    requireManager(req);
    const page = Math.max(1, Number(req.query.page ?? 1));
    /*
     * 게시판·종류로 좁힌다. 이 목록은 사이트에서 가장 길어서, 좁히지 못하면 스팸 하나를
     * 찾으려고 수십 쪽을 넘겨야 한다. count 와 목록이 같은 조건을 쓴다.
     */
    const board = String(req.query.board ?? "");
    const boardId = /^[0-9a-f-]{36}$/i.test(board) ? board : "";
    const kind = ["notice", "secret", "normal"].includes(String(req.query.kind ?? ""))
      ? String(req.query.kind)
      : "";
    /*
     * 검색 — 제목과 글쓴이.
     *
     * 이 목록은 사이트에서 가장 길다. 스팸 한 건이나 신고받은 글 하나를 찾으려고
     * 수십 쪽을 넘기는 대신 적어 찾게 한다. 본문은 찾지 않는다 — 긴 글 수만 건을
     * 훑는 일이라 인덱스가 없으면 목록 화면이 느려지고, 운영자가 찾는 것은 대개
     * 제목이나 글쓴이다.
     */
    const q = String(req.query.q ?? "").trim().slice(0, 100);
    const like = `%${q.replace(/[\\%_]/g, (c) => `\\${c}`)}%`;
    const where = sql`
      WHERE (${boardId} = '' OR p.board_id = nullif(${boardId}, '')::uuid)
        AND (${kind} = ''
             OR (${kind} = 'notice' AND p.is_notice)
             OR (${kind} = 'secret' AND p.is_secret)
             OR (${kind} = 'normal' AND NOT p.is_notice AND NOT p.is_secret))
        AND (${q} = '' OR p.title ILIKE ${like} OR p.author_name ILIKE ${like})`;
    const { rows } = await db.execute(sql`
      SELECT p.id, b.title AS board, p.title, p.author_name, p.created_at,
             p.view_count, p.comment_count, p.is_notice, p.is_secret
      FROM board_posts p JOIN board_boards b ON b.id = p.board_id
      ${where}
      ORDER BY p.created_at DESC LIMIT 30 OFFSET ${(page - 1) * 30}
    `);
    const { rows: cnt } = await db.execute(sql`
      SELECT count(*) AS n FROM board_posts p JOIN board_boards b ON b.id = p.board_id ${where}
    `);
    return { items: rows, total: Number(cnt[0]?.n ?? 0), page, pageSize: 30 };
  });

  // ── 게시판 그룹 (관리) ──────────────────────────────
  ctx.registerRoute("GET", "/admin/groups/options", async (req) => {
    requireManager(req);
    const { rows } = await db.execute(sql`SELECT id, title FROM board_groups ORDER BY sort_order, title`);
    return rows.map((r) => ({ value: String(r.id), label: String(r.title) }));
  });
  ctx.registerRoute("GET", "/admin/groups", async (req) => {
    requireManager(req);
    const { rows } = await db.execute(sql`
      SELECT g.id, g.slug, g.title, g.description, g.read_role, g.sort_order,
             (SELECT count(*) FROM board_boards b WHERE b.group_id = g.id) AS board_count
      FROM board_groups g ORDER BY g.sort_order, g.title
    `);
    return { items: rows, total: rows.length };
  });
  const parseGroup = (g: Record<string, unknown>) => {
    const slug = String(g.slug ?? "").trim();
    if (!SLUG_RE.test(slug)) throw new BoardError(400, "주소(slug)는 영문 소문자/숫자/하이픈 2~50자로 입력해주세요.");
    const title = String(g.title ?? "").trim().slice(0, 200);
    if (!title) throw new BoardError(400, "그룹 이름을 입력해주세요.");
    const role = String(g.read_role ?? "guest");
    if (!["guest", "member", "manager", "admin"].includes(role)) throw new BoardError(400, t("err.unknownRole", { role }));
    const order = Math.floor(Number(g.sort_order ?? 0));
    return { slug, title, description: String(g.description ?? "").trim() || null, readRole: role,
             sortOrder: Number.isFinite(order) ? order : 0 };
  };
  ctx.registerRoute("POST", "/admin/groups", async (req) => {
    requireManager(req);
    const v = parseGroup(req.body as Record<string, unknown>);
    const id = uuidv7();
    try {
      await db.execute(sql`
        INSERT INTO board_groups (id, slug, title, description, read_role, sort_order)
        VALUES (${id}, ${v.slug}, ${v.title}, ${v.description}, ${v.readRole}, ${v.sortOrder})
      `);
    } catch (err) {
      if (isUniqueViolation(err, "board_groups_slug")) throw new BoardError(409, t("err.slugTaken", { slug: v.slug }));
      throw err;
    }
    await ctx.cache.invalidateTag("pages");
    return { id };
  });
  ctx.registerRoute("PUT", "/admin/groups/:id", async (req) => {
    requireManager(req);
    const v = parseGroup(req.body as Record<string, unknown>);
    const { rows } = await db.execute(sql`
      UPDATE board_groups SET slug = ${v.slug}, title = ${v.title}, description = ${v.description},
        read_role = ${v.readRole}, sort_order = ${v.sortOrder}
      WHERE id = ${req.params.id}::uuid RETURNING id
    `);
    if (!rows.length) throw new BoardError(404, "그룹을 찾을 수 없습니다.");
    await ctx.cache.invalidateTag("pages");
    return { ok: true };
  });
  /** 그룹 삭제 — 게시판은 남는다(group_id 가 NULL 로). 그룹을 지웠다고 글이 사라지면 안 된다 */
  ctx.registerRoute("DELETE", "/admin/groups/:id", async (req) => {
    requireManager(req);
    await db.execute(sql`DELETE FROM board_groups WHERE id = ${req.params.id}::uuid`);
    await ctx.cache.invalidateTag("pages");
    return { ok: true };
  });

  /** 관리 화면의 이동/복사 대상 선택지 */
  ctx.registerRoute("GET", "/admin/boards/options", async (req) => {
    requireManager(req);
    const { rows } = await db.execute(sql`SELECT id, title FROM board_boards ORDER BY sort_order, title`);
    return rows.map((r) => ({ value: String(r.id), label: String(r.title) }));
  });

  /**
   * 관리 일괄 작업 — 선택 삭제 · 이동 · 복사 · 공지 지정/해제.
   *
   * 그누보드 관리자의 기본기다. 스팸이 수십 건 올라오면 하나씩 지우는 관리자는
   * 없다. 이동·복사는 게시판을 재편할 때(분류 → 별도 게시판) 쓴다.
   * 한 트랜잭션에서 처리한다 — 절반만 이동된 상태가 남으면 안 된다.
   */
  ctx.registerRoute("POST", "/admin/posts/bulk", async (req) => {
    requireManager(req);
    const body = req.body as { action?: string; ids?: string[]; params?: Record<string, unknown> };
    const ids = Array.isArray(body.ids) ? body.ids.map(String).filter((x) => /^[0-9a-f-]{36}$/i.test(x)).slice(0, 500) : [];
    if (!ids.length) throw new BoardError(400, "선택된 글이 없습니다.");
    const action = String(body.action ?? "");
    let affected = 0;

    if (action === "delete") {
      affected = await deletePosts(db, postDeps, ids);
    } else if (action === "move" || action === "copy") {
      const target = String(body.params?.board ?? "");
      if (!/^[0-9a-f-]{36}$/i.test(target)) throw new BoardError(400, "대상 게시판을 선택해주세요.");
      const { rows: t } = await db.execute(sql`SELECT id, categories FROM board_boards WHERE id = ${target}::uuid`);
      if (!t[0]) throw new BoardError(404, "대상 게시판을 찾을 수 없습니다.");
      const targetCats = Array.isArray(t[0].categories) ? (t[0].categories as string[]) : [];
      await db.transaction(async (tx) => {
        if (action === "move") {
          // 답변 스레드는 통째로 옮긴다 — 원글만 옮기면 답변이 고아가 된다.
          // 대상 게시판에 없는 분류는 비운다.
          const { rows } = await tx.execute(sql`
            UPDATE board_posts SET board_id = ${target}::uuid,
              category = CASE WHEN category = ANY(${pgArray(targetCats)}::text[]) THEN category ELSE NULL END
            WHERE thread_id IN (SELECT thread_id FROM board_posts WHERE id = ANY(${pgArray(ids)}::uuid[]))
            RETURNING id
          `);
          affected = rows.length;
        } else {
          // 복사는 원글만, 새 id·새 스레드로. 첨부는 복사하지 않는다(스토리지 중복) — 본문 이미지는 URL 이라 그대로 보인다.
          for (const id of ids) {
            const newId = uuidv7();
            const { rows } = await tx.execute(sql`
              INSERT INTO board_posts (id, board_id, author_id, author_name, title, content, category,
                is_notice, is_secret, thread_id, thread_created_at, thread_path, depth, author_ip, thumb_url, links, created_at)
              SELECT ${newId}, ${target}::uuid, author_id, author_name, title, content,
                CASE WHEN category = ANY(${pgArray(targetCats)}::text[]) THEN category ELSE NULL END,
                false, is_secret, ${newId}::uuid, now(), '', 0, author_ip, thumb_url, links, now()
              FROM board_posts WHERE id = ${id}::uuid RETURNING id
            `);
            affected += rows.length;
          }
        }
      });
    } else if (action === "notice-on" || action === "notice-off") {
      const { rows } = await db.execute(sql`
        UPDATE board_posts SET is_notice = ${action === "notice-on"} WHERE id = ANY(${pgArray(ids)}::uuid[]) RETURNING id
      `);
      affected = rows.length;
    } else {
      throw new BoardError(400, t("err.unknownAction", { action }));
    }
    await ctx.cache.invalidateTag("pages");
    return { ok: true, affected };
  });

  ctx.registerRoute("DELETE", "/admin/posts/:id", async (req) => {
    requireManager(req);
    await deletePosts(db, postDeps, [req.params.id]);
    await ctx.cache.invalidateTag("pages");
    return { ok: true };
  });

  // ════════════════════════════════════════════════════
  /*
   * 화면 선언 — 스크랩해 둔 글을 다시 볼 곳.
   * 담아두는 기능만 있고 볼 화면이 없으면 스크랩 버튼은 아무 일도 하지 않는 것과 같다.
   */
  ctx.registerScreen({ path: "scraps", title: "내 스크랩", block: "my-scraps", memberMenu: true, order: 40 });

  ctx.registerAdminResource(GROUP_RESOURCE);
  ctx.registerAdminResource(BOARD_RESOURCE);
  ctx.registerAdminResource(POST_RESOURCE);
  /**
   * 회원 탈퇴 시 게시판 데이터 처리.
   *
   * 기본은 **남긴다.** 토론이 통째로 사라지면 남은 사람들의 글이 읽을 수 없게 된다.
   * 남길 때도 작성자는 익명화한다 — author_id 만 끊으면 목록에 실명이 계속 보이므로
   * 스냅샷으로 저장된 author_name 도 함께 바꿔야 한다.
   */
  ctx.registerDataEraser({
    label: "게시판",
    order: 20,
    async erase({ tx, userId, deletePosts: removePosts, afterCommit }) {
      const done: string[] = [];

      // 게시판 관리자 지정 — 계정이 익명화되어 남으므로 CASCADE 가 없다. 떠난 사람이 게시판을 관리하는 권한은 없다
      const { rows: mods } = await tx.execute(sql`
        DELETE FROM board_moderators WHERE user_id = ${userId}::uuid RETURNING board_id
      `);
      if (mods.length) done.push(`게시판 관리자 지정 ${mods.length}건 해제`);

      if (removePosts) {
        const { rows: mineP } = await tx.execute(sql`SELECT id FROM board_posts WHERE author_id = ${userId}::uuid`);
        // 첨부 파일 정리와 "지워졌다" 알림(그 글에 다른 회원이 단 댓글의 포인트 회수)은 커밋 이후에 한다
        const deleted = await deletePosts(tx, postDeps, mineP.map((r) => String(r.id)), { afterCommit });
        if (deleted) done.push(`게시글 ${deleted}건 삭제`);
        // 남의 글에 단 댓글 — 그 아래 남이 단 답글은 남긴다(자리만 남는다)
        const { rows: mine } = await tx.execute(sql`
          SELECT id FROM board_comments WHERE author_id = ${userId}::uuid AND deleted_at IS NULL
        `);
        // 탈퇴는 포인트도 함께 지우므로(포인트의 eraser) 회수 훅을 내지 않는다
        const removed = (await removeComments(tx, mine.map((r) => String(r.id)))).length;
        if (removed) done.push(`댓글 ${removed}건 삭제`);
      } else {
        const { rows: posts } = await tx.execute(sql`
          UPDATE board_posts SET author_id = NULL, author_name = '탈퇴한 회원'
          WHERE author_id = ${userId}::uuid RETURNING id
        `);
        if (posts.length) done.push(`게시글 ${posts.length}건 작성자 익명화 (내용 유지)`);
        const { rows: cmts } = await tx.execute(sql`
          UPDATE board_comments SET author_id = NULL, author_name = '탈퇴한 회원'
          WHERE author_id = ${userId}::uuid RETURNING id
        `);
        if (cmts.length) done.push(`댓글 ${cmts.length}건 작성자 익명화`);
      }

      // 스크랩·추천은 개인의 행동 기록이다. 보존 의무가 없고 남길 이유도 없다.
      await tx.execute(sql`DELETE FROM board_scraps WHERE user_id = ${userId}::uuid`);
      await tx.execute(sql`DELETE FROM board_votes WHERE user_id = ${userId}::uuid`);
      // 어느 글을 포인트를 내고 읽었는가 — 열람 기록이다
      await tx.execute(sql`DELETE FROM board_point_passes WHERE user_id = ${userId}::uuid`);
      done.push("스크랩·추천·열람 기록 삭제");
      return done;
    },
    async describe({ userId }) {
      const { rows } = await db.execute(sql`
        SELECT (SELECT count(*) FROM board_posts WHERE author_id = ${userId}::uuid) AS posts,
               (SELECT count(*) FROM board_comments WHERE author_id = ${userId}::uuid) AS comments
      `);
      const posts = Number(rows[0]?.posts ?? 0);
      const comments = Number(rows[0]?.comments ?? 0);
      if (!posts && !comments) return [];
      return [{
        label: "작성한 글",
        detail: `게시글 ${posts}건, 댓글 ${comments}건. 남기면 작성자가 "탈퇴한 회원"으로 ` +
                `바뀌고, 지우면 복구할 수 없습니다.`,
      }];
    },
  });

  /**
   * 사이트맵: 공개 게시판의 글 주소.
   *
   * 비밀글과 비공개 게시판은 제외한다 — 검색엔진에 노출되면 안 되는 것이
   * 사이트맵에 들어가면 그 자체가 유출이다.
   *
   * 주소는 `/board/<slug>` 관례를 쓴다. views.ts 의 링크 생성과 같은 규칙이므로
   * 어긋나면 목록 링크도 같이 깨진다(둘 중 하나만 틀릴 수는 없다).
   * 정렬은 created_at + id 로 고정한다. 페이지를 나눠 읽는 동안 순서가 바뀌면
   * 어떤 글은 두 번 나오고 어떤 글은 빠진다.
   */
  /**
   * 통합검색 — 게시글.
   *
   * **권한이 가장 중요하다.** 검색은 권한 검사를 우회하는 가장 흔한 경로다.
   * 제목만 목록에 나와도 내용이 새어 나가는 경우가 있다(비밀글 제목,
   * 비공개 게시판의 존재).
   *
   * 거르는 것:
   *   - 비밀글 — 작성자와 관리자만 본다. 검색 결과에서는 **전부 제외**한다.
   *     작성자에게만 보여주는 것도 가능하지만, 검색 결과에 자기 비밀글이
   *     섞이면 그것을 남에게 보여주며 화면을 공유할 때 새어 나간다.
   *   - 읽기 권한이 부족한 게시판 — 등급으로 판단한다.
   *
   * `count` 와 `search` 가 **같은 조건**을 쓰도록 조건을 한 곳에 둔다 —
   * 다르면 "37건" 이라 표시하고 20건만 보여주게 된다.
   */
  const postSearchWhere = (query: string, viewer: { role: string; level?: number } | null) => {
    const like = `%${query.replace(/[%_\\]/g, (c) => `\\${c}`)}%`;
    const rank = rankOf(viewer?.role ?? "guest");
    // 회원 레벨 — 비회원은 0, 레벨을 모르는 회원은 가입 기본값 2 (hasLevel 과 같은 규칙)
    const level = viewer ? Number(viewer.level ?? 2) || 2 : 0;
    return sql`
      p.is_secret = false
      -- 읽기 권한을 등급으로 비교한다. 문자열 비교로는 순서를 알 수 없다.
      -- 모르는 값은 3(admin)으로 봐서 **막는 쪽으로** 실패한다 — 오타 하나로
      -- 비공개 게시판이 열리면 안 된다.
      AND CASE b.read_role
            WHEN 'guest' THEN 0 WHEN 'member' THEN 1
            WHEN 'manager' THEN 2 WHEN 'admin' THEN 3 ELSE 3
          END <= ${rank}
      -- 그룹 권한도 — 목록이 쓰는 실효 권한(게시판과 그룹 중 엄격한 쪽)과 같아야 한다.
      -- 전에는 게시판 권한만 봐서 회원 전용 그룹 안의 글이 비회원 검색 결과에 나왔다
      AND CASE coalesce(g.read_role, 'guest')
            WHEN 'guest' THEN 0 WHEN 'member' THEN 1
            WHEN 'manager' THEN 2 WHEN 'admin' THEN 3 ELSE 3
          END <= ${rank}
      AND b.is_visible = true
      -- 회원 레벨(그누보드 bo_read_level) — 실효 읽기 권한이 "회원" 일 때만 뜻이 있다(actLevel 과 같은 규칙: 비운 칸은 레벨 2,
      -- 가입 레벨 1 회원은 회원 게시판을 못 읽는다). 운영진은 통과
      AND (${rank} >= 2 OR ${level} >= coalesce(b.read_level, ${MEMBER_LEVEL})
           OR (b.read_role = 'guest' AND coalesce(g.read_role, 'guest') = 'guest'))
      -- 본인인증을 요구하는 게시판은 검색 결과에 내지 않는다(확인은 게시판에 들어가서) — 운영진은 본다
      AND (b.cert_required = '' OR ${rank} >= 2)
      AND (p.title ILIKE ${like} OR p.content ILIKE ${like})
    `;
  };

  /**
   * 연결 대상 — 게시판 목록.
   *
   * 이것이 없으면 운영자는 메뉴에 `/board/free` 를 손으로 적어야 한다.
   * slug 를 외워야 하고, 오타가 나도 저장은 되고 눌러야 404 를 본다.
   */
  ctx.registerLinkTarget({
    label: "게시판",
    code: "boards",
    order: 10,
    async list({ query, limit }) {
      const like = `%${query.replace(/[%_\\]/g, (c) => `\\${c}`)}%`;
      const { rows } = await db.execute(sql`
        SELECT b.slug, b.title, b.read_role, g.read_role AS group_read_role FROM board_boards b
        LEFT JOIN board_groups g ON g.id = b.group_id
        ${query ? sql`WHERE b.title ILIKE ${like} OR b.slug ILIKE ${like}` : sql``}
        ORDER BY b.title
        LIMIT ${limit}
      `);
      return rows.map((r) => {
        const role = effectiveReadRole(r.read_role, r.group_read_role);
        return {
          path: `/board/${String(r.slug)}`,
          label: String(r.title),
          // 비공개 게시판을 메뉴에 넣으면 손님이 눌러서 권한 오류를 본다.
          // 막지는 않는다(운영진 메뉴를 따로 두는 경우가 있다) — 알려준다.
          hint: role === "guest" ? null : `${role} 이상만 읽을 수 있음`,
        };
      });
    },
  });

  ctx.registerSearchSource({
    label: "게시글",
    code: "posts",
    order: 10,
    async count({ query, viewer }) {
      const { rows } = await db.execute(sql`
        SELECT count(*) AS n FROM board_posts p
        JOIN board_boards b ON b.id = p.board_id
        LEFT JOIN board_groups g ON g.id = b.group_id
        WHERE ${postSearchWhere(query, viewer)}
      `);
      return Number(rows[0]?.n ?? 0);
    },
    async search({ query, viewer, offset, limit }) {
      const { rows } = await db.execute(sql`
        SELECT p.id, p.title, p.created_at, p.thumb_url, b.slug AS board_slug, b.title AS board_title,
               -- 읽기 포인트를 받는 글의 본문은 검색 결과의 요약으로도 내지 않는다(제목은 낸다 — 목록과 같다)
               CASE WHEN b.read_point > 0 THEN '' ELSE p.content END AS content
        FROM board_posts p
        JOIN board_boards b ON b.id = p.board_id
        LEFT JOIN board_groups g ON g.id = b.group_id
        WHERE ${postSearchWhere(query, viewer)}
        -- 정렬을 고정한다 — 안 하면 페이지를 넘길 때 같은 글이 두 번 나온다
        ORDER BY p.created_at DESC, p.id DESC
        LIMIT ${limit} OFFSET ${offset}
      `);
      return rows.map((r) => ({
        path: `/board/${String(r.board_slug)}/${String(r.id)}`,
        title: String(r.title),
        excerpt: searchExcerpt(String(r.content ?? ""), query),
        date: r.created_at as Date,
        // 사진 게시판의 글은 제목만으로 무엇인지 알 수 없다 (목록과 같은 썸네일을 쓴다)
        thumbnail: r.thumb_url ? String(r.thumb_url) : null,
        meta: String(r.board_title),
      }));
    },
  });

  ctx.registerSitemapSource({
    label: "게시글",
    async count() {
      const { rows } = await db.execute(sql`
        SELECT count(*) AS n FROM board_posts p
        JOIN board_boards b ON b.id = p.board_id
        LEFT JOIN board_groups g ON g.id = b.group_id
        WHERE ${PUBLIC_POST} AND b.read_point = 0
      `);
      return Number(rows[0]?.n ?? 0);
    },
    async page({ offset, limit }) {
      const { rows } = await db.execute(sql`
        SELECT b.slug AS board, p.id, p.updated_at, p.thumb_url
        FROM board_posts p
        JOIN board_boards b ON b.id = p.board_id
        LEFT JOIN board_groups g ON g.id = b.group_id
        -- count 와 같은 조건 — 전에는 여기만 그룹 권한을 빠뜨려 회원 전용 그룹의 글 주소가 사이트맵에 실렸다
        -- 읽기 포인트를 받는 글은 싣지 않는다 — 검색엔진이 따라와도 로그인 안내만 본다
        WHERE ${PUBLIC_POST} AND b.read_point = 0
        ORDER BY p.created_at, p.id
        LIMIT ${limit} OFFSET ${offset}
      `);
      return rows.map((r) => ({
        path: `/board/${String(r.board)}/${String(r.id)}`,
        lastmod: r.updated_at as Date,
        changefreq: "weekly" as const,
        priority: 0.6,
        // 글의 첫 이미지 — 공개 글만 여기 오므로(PUBLIC_POST) 누구나 볼 수 있는 사진이다
        images: r.thumb_url ? [String(r.thumb_url)] : [],
      }));
    },
  });

  registerBoardBlocks(ctx, db);

  // 대시보드 — "오늘"의 경계는 쇼핑몰 리포트와 같은 사이트 시간대(SITE_TZ).
  // 상수 쪽을 변환하는 반개구간 — 컬럼을 캐스팅하면 인덱스를 못 탄다.
  ctx.registerDashboardCard({
    title: "오늘 글",
    order: 30,
    link: "/admin/x/brick-board/posts",
    load: async () => {
      const { rows } = await db.execute(sql`
        SELECT
          (SELECT count(*) FROM board_posts
            WHERE created_at >= (date_trunc('day', now() AT TIME ZONE ${SITE_TZ}) AT TIME ZONE ${SITE_TZ})) AS posts,
          (SELECT count(*) FROM board_comments
            WHERE deleted_at IS NULL
              AND created_at >= (date_trunc('day', now() AT TIME ZONE ${SITE_TZ}) AT TIME ZONE ${SITE_TZ})) AS comments
      `);
      return {
        value: Number(rows[0]?.posts ?? 0),
        sub: ctx.t("dash.comments", { n: Number(rows[0]?.comments ?? 0) }),
      };
    },
  });

  return {};
});
