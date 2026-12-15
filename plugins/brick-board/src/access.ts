import { sql } from "drizzle-orm";
import type { BoardAct, BoardRow, Db, SessionUser } from "./types.js";
import { BoardError, MEMBER_LEVEL, actLevel, effectiveReadRole, hasLevel, hasRole, rankOf } from "./types.js";
/**
 * 비회원 비밀번호 확인 — 호출하는 쪽이 대입 방어(checkGuestSecret)를 씌워 넘긴다.
 * 이 파일은 요청(IP)을 모르므로 확인 방법을 받아 쓴다.
 */
export type GuestCheck = (password: string, stored: string | null) => Promise<boolean>;
import { t } from "./i18n.js";

/** slug로 게시판을 읽고, 없으면 404 */
/**
 * 게시판 한 줄 — 없으면 null.
 *
 * **loadBoard 와 같은 질의를 두 벌 두지 않는다.** 예전에는 블록 쪽에 복사본이
 * 있었고, 새 칸(여분 필드)을 더했을 때 한쪽만 고쳐져서 저장은 되는데 손님
 * 화면에는 나오지 않았다 — 이 저장소가 몇 번이나 겪은 함정이다.
 */
export async function selectBoard(db: Db, slug: string): Promise<BoardRow | null> {
  if (!slug) return null;
  const { rows } = await db.execute(sql`
    SELECT b.id, b.slug, b.title, b.description, b.read_role, b.write_role, b.comment_role, b.download_role,
           b.categories, b.page_size, b.allow_reply, b.allow_secret, b.allow_vote, b.allow_upload,
           b.max_files, b.write_interval, b.list_style, b.notify_email, b.notify_comment, b.category_required,
           b.extra_fields, b.cert_required, b.count_delete, b.count_modify, b.read_point, b.download_point,
           b.write_point, b.comment_point, b.use_signature, b.write_min, b.write_max, b.comment_min, b.comment_max,
           b.read_level, b.write_level, b.comment_level, b.download_level,
           ARRAY(SELECT m.user_id::text FROM board_moderators m WHERE m.board_id = b.id) AS moderator_ids,
           b.group_id, g.title AS group_title, g.read_role AS group_read_role
    FROM board_boards b LEFT JOIN board_groups g ON g.id = b.group_id
    WHERE b.slug = ${slug} AND b.is_visible = true LIMIT 1
  `);
  const row = rows[0];
  if (!row) return null;
  return {
    ...(row as unknown as BoardRow),
    categories: Array.isArray(row.categories) ? (row.categories as string[]) : [],
    // 그룹 권한과 합친 실효 읽기 권한 — 이후의 모든 검사가 이 값을 쓴다
    read_role: effectiveReadRole(row.read_role, row.group_read_role),
  };
}

/** 게시판 한 줄 — 없으면 404 로 끝낸다 (라우트가 쓴다) */
export async function loadBoard(db: Db, slug: string): Promise<BoardRow> {
  const row = await selectBoard(db, slug);
  if (!row) throw new BoardError(404, "게시판을 찾을 수 없습니다.");
  return row;
}


/**
 * 이 게시판 안의 권한 검사에 쓸 사용자 — **게시판 관리자**(운영자가 이 게시판에 지정한 회원)면 운영진으로 본다.
 *
 * 게시판 안의 검사(다른 사람 글 고치기·지우기, 비밀글, 공지, 도배 제한, 본인인증 요구)는 전부 "운영진인가" 를 묻는다.
 * 검사마다 게시판 관리자 조건을 덧붙이면 새 검사가 생길 때마다 빠뜨린다 — 그래서 게시판을 읽은 자리에서 한 번
 * 바꿔 넘긴다. **게시판 밖(관리 API·다른 게시판)에는 이 값을 넘기지 않는다** — 원래 사용자로 검사한다.
 */
export function boardActor(user: SessionUser | null, board: { moderator_ids?: string[] | null }): SessionUser | null {
  if (!user || hasRole(user, "manager")) return user;
  return (board.moderator_ids ?? []).includes(user.id) ? { ...user, role: "manager" } : user;
}

/** 권한 검사 — 부족하면 401(비로그인) 또는 403(권한 부족)으로 구분해 던진다 */
export function requireRole(
  user: SessionUser | null,
  required: string,
  what: string,
): void {
  if (hasRole(user, required)) return;
  // 로그인만 하면 되는 경우와 등급이 부족한 경우를 구분해야 사용자가 조치할 수 있다
  /*
   * `what` 은 **카탈로그 키**다("act.write"). 예전에는 한국어 문구를 그대로
   * 받아 문장에 끼웠는데, 그러면 영어 사이트에서 "Signing in is required for
   * 글쓰기" 처럼 반쪽이 된다 — 문장과 그 안의 낱말이 같은 카탈로그를 타야 한다.
   */
  const act = t(what);
  if (!user) throw new BoardError(401, t("err.loginFor", { act }));
  throw new BoardError(403, t("err.noPermFor", { act }));
}

/**
 * 게시판 행동의 권한 검사 — 역할을 본 다음 **회원 레벨**(그누보드 bo_*_level)을 본다.
 * 레벨이 모자라면 403 에 필요한 레벨을 적는다(회원은 무엇을 해야 하는지 — 등업 — 알아야 한다).
 */
export function requireBoardAct(user: SessionUser | null, board: Parameters<typeof actLevel>[0], act: BoardAct, what: string): void {
  requireRole(user, String(board[`${act}_role`] ?? "admin"), what);
  const level = actLevel(board, act);
  if (!hasLevel(user, level)) throw new BoardError(403, t("err.levelFor", { act: t(what), level: String(level) }));
}

/** 본인인증 상태를 묻는 방법 — 라우트·블록이 `ctx.identity.status` 를 넘긴다 */
export type IdentityOf = (userId: string) => Promise<{ verified: boolean; adult: boolean }>;

/**
 * 게시판의 본인인증 요구(그누보드 bo_use_cert) — 목록·글·댓글·첨부·쓰기 모두 이것을 먼저 통과한다.
 *
 * 운영진(manager 이상)은 통과한다 — 게시판을 관리할 사람이 자기 인증 때문에 신고 글을 못 보면 안 된다.
 * 거절은 `field: "identity"` 를 실어 화면이 본인인증으로 가는 길을 붙이게 한다.
 */
export async function requireCert(
  board: { cert_required?: string | null },
  user: SessionUser | null,
  identityOf: IdentityOf,
): Promise<void> {
  const need = String(board.cert_required ?? "");
  if (!need || hasRole(user, "manager")) return;
  if (!user) throw new BoardError(401, t("err.certLogin"));
  const s = await identityOf(user.id);
  if (need === "adult" && !s.adult) {
    throw new BoardError(403, s.verified ? t("err.certMinor") : t("err.certAdult"), "identity");
  }
  if (!s.verified) throw new BoardError(403, t("err.certVerified"), "identity");
}

/** 서버 렌더용 — 막혔으면 안내할 말(카탈로그 키), 통과면 null */
export async function certBlock(
  board: { cert_required?: string | null },
  user: SessionUser | null,
  identityOf: IdentityOf,
): Promise<{ key: string; login: boolean; verify: boolean } | null> {
  try {
    await requireCert(board, user, identityOf);
    return null;
  } catch (err) {
    const status = (err as { status?: number }).status;
    const need = String(board.cert_required ?? "");
    if (status === 401) return { key: "err.certLogin", login: true, verify: false };
    const msg = (err as Error).message;
    if (msg === t("err.certMinor")) return { key: "err.certMinor", login: false, verify: false };
    return { key: need === "adult" ? "err.certAdult" : "err.certVerified", login: false, verify: true };
  }
}

/**
 * 글자 수 — 사람이 읽는 글자만 센다.
 *
 * 태그를 벗기고, `&amp;` 같은 문자 참조는 한 글자로, 띄어쓰기·줄바꿈은 세지 않는다.
 * 공백이나 빈 줄로 최소 글자를 채우는 일을 막으려는 것이 이 설정의 쓰임이기 때문이다.
 * 이모지는 코드 포인트 하나를 한 글자로 센다.
 */
export function visibleLength(text: string): number {
  const plain = String(text ?? "")
    .replace(/<[^>]*>/g, "")
    .replace(/&nbsp;|&#160;|&#xa0;/gi, " ") // 에디터가 넣는 띄어쓰기
    .replace(/&(#\d+|#x[0-9a-f]+|[a-z]+);/gi, "x")
    .replace(/\s+/g, "");
  return Array.from(plain).length;
}

/**
 * 게시판의 글자 수 한도 (그누보드 bo_write_min·max · bo_comment_min·max).
 * 운영진과 이 게시판의 관리자는 묻지 않는다 — 그누보드도 관리자는 건너뛴다(짧은 공지·안내 댓글).
 * user 는 boardActor 를 거친 값이어야 게시판 관리자가 운영진으로 보인다.
 */
export function assertLength(
  board: { write_min?: unknown; write_max?: unknown; comment_min?: unknown; comment_max?: unknown },
  kind: "write" | "comment",
  text: string,
  user: SessionUser | null,
): void {
  if (hasRole(user, "manager")) return;
  const min = Number(kind === "write" ? board.write_min : board.comment_min) || 0;
  const max = Number(kind === "write" ? board.write_max : board.comment_max) || 0;
  if (min <= 0 && max <= 0) return;
  const n = visibleLength(text);
  if (min > 0 && n < min) {
    throw new BoardError(400, t(kind === "write" ? "err.writeMin" : "err.commentMin", { min, n }));
  }
  if (max > 0 && n > max) {
    throw new BoardError(400, t(kind === "write" ? "err.writeMax" : "err.commentMax", { max, n }));
  }
}

/**
 * 도배 방지.
 * 게시판별 write_interval 초 안에 다시 쓰지 못하게 한다.
 * 비회원은 IP로, 회원은 계정으로 판단한다.
 */
export async function checkWriteInterval(
  db: Db,
  board: BoardRow,
  user: SessionUser | null,
  ip: string | null,
): Promise<void> {
  if (board.write_interval <= 0) return;
  // 관리자는 제한하지 않는다 (공지 연속 등록 등)
  if (hasRole(user, "manager")) return;

  const who = user
    ? sql`author_id = ${user.id}::uuid`
    : sql`author_id IS NULL AND author_ip = ${ip ?? ""}`;
  // 게시판별로 검사한다. board_id를 빼면 다른 게시판에 쓴 것 때문에 막혀
  // "왜 못 쓰는지 알 수 없는" 상태가 된다 (그누보드도 게시판별 설정이다).
  const { rows } = await db.execute(sql`
    SELECT created_at FROM board_posts
    WHERE board_id = ${board.id}::uuid
      AND ${who}
      AND created_at > now() - (${board.write_interval} || ' seconds')::interval
    ORDER BY created_at DESC LIMIT 1
  `);
  if (rows.length) {
    throw new BoardError(429, t("err.tooFast", { seconds: board.write_interval }));
  }
}

/**
 * 글 수정/삭제 권한.
 *
 * 회원 글  → 작성자 본인 또는 manager 이상
 * 비회원 글 → 비밀번호 일치 또는 manager 이상
 */
/**
 * 수정·삭제 버튼을 보여줄 것인가.
 *
 * **집행(assertCanModify)과 같은 규칙을 한 곳에 둔다.** 전에는 세 곳에 따로
 * 적혀 있었고 그중 하나가 달랐다 — API 응답의 `canModify` 는 비회원 글에
 * false 라고 말했는데(집행은 비밀번호로 허용한다), 그 필드를 읽는 화면이
 * 없어서 아무도 몰랐다. 누가 그것을 믿고 화면을 만들면 비회원이 자기 글을
 * 고칠 버튼을 잃는다.
 *
 * 비회원 글은 버튼을 보여주고 **누른 뒤 비밀번호를 묻는다** — 그것이 집행의
 * 모양이고, 화면도 그래야 한다.
 */
export function canModifyPost(
  post: { author_id: string | null },
  user: SessionUser | null,
): boolean {
  if (hasRole(user, "manager")) return true;
  if (!post.author_id) return true; // 비회원 글 — 비밀번호로 확인한다
  return Boolean(user && user.id === post.author_id);
}

export async function assertCanModify(
  post: { author_id: string | null; guest_password: string | null },
  user: SessionUser | null,
  guestPassword: string | undefined,
  check: GuestCheck,
): Promise<void> {
  if (hasRole(user, "manager")) return;

  if (post.author_id) {
    if (user && user.id === post.author_id) return;
    throw new BoardError(403, "본인이 작성한 글만 수정·삭제할 수 있습니다.");
  }
  // 비회원 글
  if (!guestPassword) throw new BoardError(401, "비밀번호를 입력해주세요.");
  if (!(await check(guestPassword, post.guest_password))) {
    throw new BoardError(403, "비밀번호가 일치하지 않습니다.");
  }
}

// ════════════════════════════════════════════════════
//  작성자의 삭제·수정 제한
// ════════════════════════════════════════════════════

export type AuthorChangeAction = "delete" | "modify";

/**
 * 작성자가 지금 이 글을 지우거나 고칠 수 없는 이유 — 막히지 않으면 null. 권한(assertCanModify)을 통과한 **뒤에** 본다.
 * 운영진(그 게시판 관리자 포함)은 해당하지 않는다. 그누보드 bbs/delete.php 와 같은 두 가지:
 *
 *  - 답변글이 달린 글은 지우지 못한다 — 답변글이 원글 없이 남는다("답변글부터 지워 주세요").
 *  - 다른 사람의 댓글이 게시판의 한도(count_delete · count_modify) 이상 달린 글은 지우지·고치지 못한다 —
 *    토론이 달린 글을 작성자가 통째로 없애거나 바꾸면 남은 댓글이 무엇에 대한 것인지 사라진다. 0 은 제한 없음.
 *
 * API 의 거절(assertAuthorMayChange)과 화면의 수정·삭제 단추(authorCanChange)가 **이 함수 하나**를 쓴다 —
 * 따로 적었더니 단추는 보이는데 누르면 409 였다.
 */
export async function authorChangeBlock(
  db: Pick<Db, "execute">,
  post: Record<string, unknown>, // id · thread_id · thread_path · author_id · count_delete · count_modify
  user: SessionUser | null,
  action: AuthorChangeAction,
): Promise<string | null> {
  if (hasRole(user, "manager")) return null;
  if (action === "delete") {
    const path = String(post.thread_path ?? "");
    const { rows } = await db.execute(sql`
      SELECT 1 FROM board_posts
      WHERE thread_id = ${String(post.thread_id ?? post.id)}::uuid AND id <> ${String(post.id)}::uuid
        AND (${path} = '' OR thread_path LIKE ${`${path}.%`})
      LIMIT 1
    `);
    if (rows.length) return t("err.hasReplies");
  }
  const limit = Number(action === "delete" ? post.count_delete : post.count_modify) || 0;
  if (limit <= 0) return null;
  const author = post.author_id ? String(post.author_id) : null;
  const { rows } = await db.execute(sql`
    SELECT count(*)::int AS n FROM board_comments
    WHERE post_id = ${String(post.id)}::uuid AND deleted_at IS NULL
      AND (${author}::uuid IS NULL OR author_id IS DISTINCT FROM ${author}::uuid)
  `);
  if (Number(rows[0]?.n ?? 0) >= limit) {
    return t(action === "delete" ? "err.countDelete" : "err.countModify", { n: limit });
  }
  return null;
}

export async function assertAuthorMayChange(
  db: Pick<Db, "execute">,
  post: Record<string, unknown>,
  user: SessionUser | null,
  action: AuthorChangeAction,
): Promise<void> {
  const block = await authorChangeBlock(db, post, user, action);
  if (block) throw new BoardError(409, block);
}

/** 화면이 수정·삭제 단추를 그릴지 — 누르면 거절될 단추는 그리지 않는다 */
export async function authorCanChange(
  db: Pick<Db, "execute">,
  post: Record<string, unknown>,
  user: SessionUser | null,
): Promise<{ edit: boolean; delete: boolean }> {
  const [edit, del] = await Promise.all([
    authorChangeBlock(db, post, user, "modify"),
    authorChangeBlock(db, post, user, "delete"),
  ]);
  return { edit: edit === null, delete: del === null };
}

// ════════════════════════════════════════════════════
//  비밀댓글 · 지운 댓글의 자리
// ════════════════════════════════════════════════════

/**
 * 비밀댓글을 읽을 수 있는 사람 — 댓글 작성자, **원글 작성자**(비밀댓글은 대개 글쓴이에게 하는 말이다:
 * 연락처·주문 문의), 답글이면 **부모 댓글 작성자**(비밀 답글을 받는 사람), 운영진(그 게시판 관리자 포함 —
 * 호출하는 쪽이 게시판이 보는 사용자를 넘긴다). 전에는 댓글 작성자와 운영진만 읽어, 글쓴이가 자기 글에
 * 달린 비밀댓글을 읽지 못하고 질문자도 비밀 답글을 읽지 못했다. API 와 화면이 이 함수 하나를 쓴다.
 */
export function canSeeSecretComment(
  comment: Record<string, unknown>, // is_secret · author_id · parent_id
  post: Record<string, unknown>, // author_id
  user: SessionUser | null,
  authorOf: (commentId: string) => unknown,
): boolean {
  if (!comment.is_secret) return true;
  if (hasRole(user, "manager")) return true;
  if (!user) return false;
  if (user.id === comment.author_id || user.id === post.author_id) return true;
  return Boolean(comment.parent_id) && user.id === authorOf(String(comment.parent_id));
}

/** 댓글 목록에서 id → 작성자 (부모 댓글 작성자를 찾을 때) */
export function commentAuthorLookup(comments: ReadonlyArray<Record<string, unknown>>): (commentId: string) => unknown {
  const byId = new Map(comments.map((c) => [String(c.id), c.author_id]));
  return (id) => byId.get(id);
}

/**
 * 댓글을 어떻게 보일지 — 지운 자리("deleted") · 가림("hidden") · 그대로("visible").
 * 상태만 정한다: 문구는 부르는 쪽이 사이트 언어로 붙인다(API 는 ctx.t, 화면은 t) — 한쪽이 한국어를 박아 두어
 * 영어 사이트의 API 소비자가 한국어를 받았다.
 */
export type CommentState = "deleted" | "hidden" | "visible";
export function commentState(
  comment: Record<string, unknown>, // deleted · is_secret · author_id · parent_id
  post: Record<string, unknown>,
  user: SessionUser | null,
  authorOf: (commentId: string) => unknown,
): CommentState {
  if (comment.deleted) return "deleted";
  return canSeeSecretComment(comment, post, user, authorOf) ? "visible" : "hidden";
}

// ════════════════════════════════════════════════════
//  비밀글 열람
// ════════════════════════════════════════════════════

/** 비밀글 판정에 필요한 것만 — DB 행(스네이크)을 `as never` 로 밀어 넣던 자리를 타입으로 막는다 */
export interface SecretPostRef {
  id: string;
  /** 답변글이면 스레드 원글의 id (원글이면 자기 id 또는 null) */
  threadId: string | null;
  authorId: string | null;
  guestPasswordHash: string | null;
  isSecret: boolean;
}

/** board_posts 행 → SecretPostRef. 첨부 행처럼 `id` 가 다른 것이면 `idKey` 로 글 id 열을 고른다 */
export function secretPostRef(row: Record<string, unknown>, idKey = "id"): SecretPostRef {
  return {
    id: String(row[idKey]),
    threadId: row.thread_id ? String(row.thread_id) : null,
    authorId: row.author_id ? String(row.author_id) : null,
    guestPasswordHash: row.guest_password ? String(row.guest_password) : null,
    isSecret: Boolean(row.is_secret),
  };
}

/** 글 id → 그 글의 비회원 비밀번호 확인기. 확인 횟수 제한의 대상(키)이 글마다 달라야 한다 */
export type GuestCheckFor = (postId: string) => GuestCheck;

/**
 * 비밀글 열람 권한.
 * 작성자·manager 이상만 볼 수 있다. 비회원 비밀글은 비밀번호로 확인한다.
 *
 * **답변글이면 그 스레드의 원글 작성자도** 읽는다(비회원 원글이면 원글의 비밀번호로). 비밀글로 문의하고
 * 운영자가 비밀 답변글을 달면, 전에는 질문한 사람이 그 답을 읽지 못했다 — 그누보드가 같은 이유로 고친
 * 자리다(bbs/board.php "회원이 비밀글을 올리고 관리자가 답변글을 올렸을 경우"). 원글은 `db` 를 넘길 때만 찾는다.
 *
 * `checkFor` 가 글마다 확인기를 준다 — 원글의 비밀번호는 **원글의 횟수 제한**으로 확인해야 한다. 답변글의 것으로
 * 확인하면 답변마다 새 시도 횟수가 생겨, 스레드에 답변이 많을수록 원글 비밀번호를 더 많이 대입할 수 있다.
 */
export async function canReadSecret(
  post: SecretPostRef,
  user: SessionUser | null,
  guestPassword: string | undefined,
  checkFor: GuestCheckFor,
  db?: Pick<Db, "execute">,
): Promise<boolean> {
  if (!post.isSecret) return true;
  if (hasRole(user, "manager")) return true;
  if (post.authorId && user && user.id === post.authorId) return true;
  if (!post.authorId && guestPassword && (await checkFor(post.id)(guestPassword, post.guestPasswordHash))) return true;
  if (!db || !post.threadId || post.threadId === post.id) return false;
  const { rows } = await db.execute(sql`
    SELECT author_id, guest_password FROM board_posts WHERE id = ${post.threadId}::uuid LIMIT 1
  `);
  const root = rows[0];
  if (!root) return false;
  if (root.author_id) return Boolean(user && user.id === String(root.author_id));
  return Boolean(guestPassword) && (await checkFor(post.threadId)(guestPassword!, (root.guest_password as string | null) ?? null));
}

/** 비회원 비밀번호를 받지 않는 자리(화면 렌더 · 답변 작성)의 열람 판정 — 회원·운영진·원글 작성자만 통과한다 */
export function canReadSecretAsMember(post: SecretPostRef, user: SessionUser | null, db: Pick<Db, "execute">): Promise<boolean> {
  return canReadSecret(post, user, undefined, () => async () => false, db);
}

/**
 * 이 사람이 볼 수 있는 글 — 검색 · 새글 모아보기처럼 **여러 게시판을 한꺼번에** 훑는 통로의 조건.
 * (`b` = board_boards, `g` = board_groups LEFT JOIN, `p` = board_posts)
 *
 *   - 비밀글은 **전부 뺀다**. 작성자에게만 보여 주는 것도 가능하지만, 모아 보는 화면에 자기 비밀글이
 *     섞이면 그 화면을 남에게 보여 주며 새어 나간다.
 *   - 읽기 권한 · 그룹 권한 · 회원 레벨 · 본인인증 게시판 · 숨긴 게시판.
 *
 * 검색과 새글이 따로 적으면 언젠가 한쪽에만 새 권한이 빠진다(그룹 권한이 실제로 그랬다) — 한 곳에 둔다.
 */
export function viewerPostsSql(viewer: { role: string; level?: number } | null) {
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
    -- 본인인증을 요구하는 게시판은 모아 보는 화면에 내지 않는다(확인은 게시판에 들어가서) — 운영진은 본다
    AND (b.cert_required = '' OR ${rank} >= 2)
  `;
}
