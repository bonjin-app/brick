import { sql } from "drizzle-orm";
import { uuidv7 } from "uuidv7";
import { publicUrl, type StorageProvider } from "@brick/plugin-sdk";
import type { BoardRow, Db, SessionUser } from "./types.js";
import { BoardError, extraFieldsOf, hasRole, pgArray, pickExtraValues } from "./types.js";
import { t } from "./i18n.js";
import { hashGuestPassword } from "./guest.js";
import { attachmentKeysOf, deleteStoredFiles } from "./attachments.js";
import { announceCommentsDeleted, type BoardHooks } from "./comments.js";
import { sanitizeHtml } from "./sanitize.js";
import { assertLength, canReadSecretAsMember, secretPostRef } from "./access.js";

export interface WritePostInput {
  /** 관련 링크 (최대 2개, http/https 만) — 그누보드의 wr_link1/2 */
  links?: unknown;
  /** 여분 필드 값 — 게시판이 정한 칸만 저장된다 (그누보드의 wr_1~wr_10) */
  extra?: unknown;
  title: string;
  content: string;
  category?: string | null;
  isNotice?: boolean;
  isSecret?: boolean;
  /** 답변형: 부모 글 id */
  replyTo?: string | null;
  /** 비회원 글쓰기 */
  guestName?: string;
  guestPassword?: string;
}

/**
 * 글 작성 (원글 또는 답변).
 *
 * 답변형 정렬은 materialized path로 한다:
 *   원글      thread_path = ''
 *   1단 답변  '0001', '0002', ...
 *   2단 답변  '0001.0001'
 * 목록 정렬은 (thread_created_at DESC, thread_path ASC) → 스레드가 통째로 묶인다.
 */
export async function createPost(
  db: Db,
  params: {
    board: BoardRow;
    input: WritePostInput;
    user: SessionUser | null;
    ip: string | null;
  },
): Promise<{ id: string }> {
  const { board, input, user, ip } = params;

  const title = String(input.title ?? "").trim();
  if (!title) throw new BoardError(400, "제목을 입력해주세요.");
  if (title.length > 500) throw new BoardError(400, "제목이 너무 깁니다. (500자 이내)");

  // 본문은 HTML로 렌더되므로 반드시 걸러낸다 (저장형 XSS 방지).
  // 저장 시점에 정제해 두면 렌더할 때마다 비용을 치르지 않는다.
  const raw = String(input.content ?? "").trim();
  if (!raw) throw new BoardError(400, "내용을 입력해주세요.");
  if (raw.length > 200_000) throw new BoardError(400, "내용이 너무 깁니다.");
  const content = sanitizeHtml(raw);
  if (isBlankContent(content)) {
    throw new BoardError(400, "내용을 입력해주세요.");
  }
  // 게시판의 글자 수 한도 — 새니타이즈 뒤에 센다(지워질 태그 속 글자로 채우지 못하게)
  assertLength(board, "write", content, user);

  // 분류가 설정된 게시판이면 목록에 있는 값만 허용한다
  const category = input.category ? String(input.category).trim() : null;
  if (category && board.categories.length && !board.categories.includes(category)) {
    throw new BoardError(400, t("err.badCategory", { category }));
  }
  if (board.category_required && board.categories.length && !category) {
    throw new BoardError(400, "분류를 선택해주세요.");
  }

  // 공지는 관리자만
  const isNotice = Boolean(input.isNotice) && hasRole(user, "manager");
  let isSecret = Boolean(input.isSecret) && board.allow_secret;

  // 비회원 글은 이름과 비밀번호가 필수 (수정·삭제 확인용)
  let guestName: string | null = null;
  let guestPasswordHash: string | null = null;
  if (!user) {
    guestName = String(input.guestName ?? "").trim();
    const pw = String(input.guestPassword ?? "");
    if (guestName.length < 2 || guestName.length > 20) {
      throw new BoardError(400, "이름을 2~20자로 입력해주세요.");
    }
    if (pw.length < 4) throw new BoardError(400, "비밀번호를 4자 이상 입력해주세요.");
    guestPasswordHash = await hashGuestPassword(pw);
  }

  const id = uuidv7();
  const authorName = user ? user.displayName : guestName;
  const links = normalizeLinks(input.links);
  // 게시판이 정의한 칸만 남긴다 — 화면이 무엇을 보내든 정의 밖의 값은 저장하지 않는다
  const extra = pickExtraValues(input.extra, extraFieldsOf(board));

  return db.transaction(async (tx) => {
    let threadId = id;
    let threadCreatedAt: Date | null = null;
    let threadPath = "";
    let depth = 0;

    if (input.replyTo) {
      if (!board.allow_reply) throw new BoardError(400, "이 게시판은 답변을 허용하지 않습니다.");
      const { rows } = await tx.execute(sql`
        SELECT id, thread_id, thread_created_at, thread_path, depth, is_secret, author_id, guest_password
        FROM board_posts WHERE id = ${input.replyTo}::uuid AND board_id = ${board.id}::uuid LIMIT 1
      `);
      const parent = rows[0];
      if (!parent) throw new BoardError(404, "답변할 원글을 찾을 수 없습니다.");
      /*
       * 비밀글에는 그 글을 읽을 수 있는 사람(작성자·운영진·그 게시판 관리자, 답변글이면 원글 작성자)만 답한다 —
       * 그누보드와 같다(비회원 비밀글은 운영진만). 전에는 누구나 답할 수 있었다. 답은 **비밀글로** 남긴다:
       * 공개 답변이 질문을 인용하거나 짐작하게 하면 비밀글로 쓴 뜻이 없어진다(그누보드는 기본으로 체크만 한다).
       */
      if (parent.is_secret) {
        if (!(await canReadSecretAsMember(secretPostRef(parent), user, tx))) {
          throw new BoardError(403, "비밀글에는 작성자와 운영진만 답변할 수 있습니다.");
        }
        isSecret = true;
      }
      if (Number(parent.depth) >= 8) throw new BoardError(400, "더 이상 답변을 달 수 없습니다.");

      threadId = String(parent.thread_id ?? parent.id);
      threadCreatedAt = new Date(String(parent.thread_created_at));
      depth = Number(parent.depth) + 1;

      // 같은 부모 아래 형제 수를 세어 다음 순번을 만든다.
      // 스레드 행을 잠가 동시 답변이 같은 path를 갖지 않게 한다.
      await tx.execute(sql`SELECT id FROM board_posts WHERE id = ${threadId}::uuid FOR UPDATE`);
      const parentPath = String(parent.thread_path ?? "");
      const prefix = parentPath ? `${parentPath}.` : "";
      const { rows: siblings } = await tx.execute(sql`
        SELECT count(*) AS n FROM board_posts
        WHERE thread_id = ${threadId}::uuid AND depth = ${depth}
          AND thread_path LIKE ${`${prefix}%`}
          AND thread_path NOT LIKE ${`${prefix}%.%`}
      `);
      const next = Number(siblings[0]?.n ?? 0) + 1;
      threadPath = `${prefix}${String(next).padStart(4, "0")}`;
    }

    await tx.execute(sql`
      INSERT INTO board_posts (
        id, board_id, author_id, author_name, title, content, category,
        is_notice, is_secret, thread_id, thread_created_at, thread_path, depth,
        guest_name, guest_password, author_ip, thumb_url, links, extra
      ) VALUES (
        ${id}, ${board.id}::uuid, ${user?.id ?? null}::uuid, ${authorName}, ${title}, ${content}, ${category},
        ${isNotice}, ${isSecret}, ${threadId}::uuid,
        ${threadCreatedAt ? threadCreatedAt.toISOString() : null}::timestamptz,
        ${threadPath}, ${depth},
        ${guestName}, ${guestPasswordHash}, ${ip}, ${extractThumb(content)},
        ${JSON.stringify(links)}::jsonb, ${JSON.stringify(extra)}::jsonb
      )
    `);
    // 원글이면 thread_created_at을 자기 created_at으로 채운다
    if (!input.replyTo) {
      await tx.execute(sql`
        UPDATE board_posts SET thread_created_at = created_at WHERE id = ${id}
      `);
    }
    return { id };
  });
}

/**
 * 본문이 비었는가. 글자 없이 사진만 넣은 글은 **비어 있지 않다** — 갤러리 게시판의 기본
 * 사용법이 "사진 한 장 올리기"인데 "내용을 입력해주세요"로 막으면 아무 글도 올릴 수 없다.
 */
export function isBlankContent(html: string): boolean {
  return !/<img\b/i.test(html) && !html.replace(/<[^>]*>/g, "").trim();
}

/**
 * 본문의 첫 이미지 주소 — 갤러리/웹진 스킨의 썸네일 후보.
 * 목록을 그릴 때마다 본문을 파싱하지 않도록 저장 시점에 뽑아 둔다.
 * 새니타이즈를 거친 HTML 만 들어오므로 src 는 http(s)/상대 경로만 남아 있다.
 */
export function extractThumb(html: string): string | null {
  const tag = /<img\b[^>]*>/i.exec(String(html ?? ""))?.[0];
  if (!tag) return null;
  // 에디터가 넣은 목록용 썸네일(data-thumb)이 있으면 그것을, 없으면 원본 src 를 쓴다
  const m = /\bdata-thumb=["']([^"']+)["']/i.exec(tag) ?? /\bsrc=["']([^"']+)["']/i.exec(tag);
  if (!m) return null;
  // 실어도 되는 주소만 — `//남의주소`·`javascript:`·제어문자(사이트맵 XML 을 깨뜨린다)는 버린다
  return publicUrl(m[1]);
}

/**
 * 글의 썸네일을 다시 정한다 — **첫 이미지 첨부가 우선**, 없으면 본문 첫 이미지.
 * 첨부가 우선인 이유: 그누보드 갤러리 게시판의 관례가 "이미지를 첨부하면 목록에
 * 뜬다"이고, 본문 이미지는 외부 링크(깨질 수 있음)인 경우가 많다.
 * 글 저장·수정·첨부 뒤에 부른다. 첨부 삭제 뒤에도 불러야 죽은 URL 이 남지 않는다.
 */
export async function refreshThumb(
  db: Db,
  storage: { publicUrl(key: string): string },
  postId: string,
  content?: string,
): Promise<void> {
  const { rows } = await db.execute(sql`
    SELECT a.storage_key, a.thumb_key FROM board_attachments a
    WHERE a.post_id = ${postId}::uuid AND a.content_type LIKE 'image/%'
    ORDER BY a.sort_order, a.created_at LIMIT 1
  `);
  // 썸네일이 있으면 그것을(400px WebP), 없으면(옛 파일·sharp 없음) 원본을 쓴다
  let thumb: string | null = rows[0] ? storage.publicUrl(String(rows[0].thumb_key ?? rows[0].storage_key)) : null;
  if (!thumb) {
    const html = content ?? String(
      (await db.execute(sql`SELECT content FROM board_posts WHERE id = ${postId}::uuid`)).rows[0]?.content ?? "",
    );
    thumb = extractThumb(html);
  }
  await db.execute(sql`UPDATE board_posts SET thumb_url = ${thumb} WHERE id = ${postId}::uuid`);
}

/**
 * 링크 필드 정리 — 최대 2개, http(s) 만. 빈 값은 버리고, 다른 스킴(javascript: 등)은
 * 조용히 버리지 않고 **거부**한다: 저장해 놓고 안 보이면 왜 사라졌는지 알 수 없다.
 */
export function normalizeLinks(raw: unknown): string[] {
  const arr = Array.isArray(raw) ? raw : typeof raw === "string" ? [raw] : [];
  const out: string[] = [];
  for (const v of arr) {
    const u = String(v ?? "").trim();
    if (!u) continue;
    if (!/^https?:\/\/[^\s<>"']+$/i.test(u)) throw new BoardError(400, t("err.badLink", { url: u.slice(0, 60) }));
    if (u.length > 2000) throw new BoardError(400, "링크가 너무 깁니다.");
    out.push(u);
    if (out.length >= 2) break;
  }
  return out;
}

/** 글 목록 (스레드 정렬 + 공지 상단 고정) */
export async function listPosts(
  db: Db,
  params: { board: BoardRow; page: number; category?: string; q?: string; searchIn?: string },
) {
  const { board } = params;
  const size = board.page_size;
  const page = Math.max(1, params.page);
  const category = params.category?.trim() || "";
  const q = (params.q ?? "").trim();
  const like = `%${q.replace(/[%_\\]/g, (c) => `\\${c}`)}%`;
  // 검색 대상: title | content | author | all
  const searchIn = params.searchIn ?? "all";

  const search = !q
    ? sql`TRUE`
    : searchIn === "title"
      ? sql`p.title ILIKE ${like}`
  /*
   * ILIKE 조건을 `coalesce(col, '')` 로 감싸지 않는다.
   *
   * NULL 을 ILIKE 로 비교하면 NULL 이고 WHERE 의 OR 안에서 NULL 은 참이 아니므로
   * **결과가 같다.** 그런데 감싸는 순간 그 조각은 컬럼이 아니라 **식**이 되어
   * 인덱스를 못 쓰고, OR 로 묶인 나머지 조각까지 함께 순차 스캔으로 떨어진다.
   * 상품 12만 건에서 재어 보니 24.5ms → 0.14ms 였다 (같은 결과, 같은 인덱스).
   */
      : searchIn === "content"
        ? sql`p.content ILIKE ${like}`
        : searchIn === "author"
          ? sql`p.author_name ILIKE ${like}`
          : sql`(p.title ILIKE ${like} OR p.content ILIKE ${like} OR p.author_name ILIKE ${like})`;

  const filter = sql`
    p.board_id = ${board.id}::uuid
    AND (${category} = '' OR p.category = ${category})
    AND ${search}
  `;

  // 공지는 항상 위. 검색 중에는 공지를 섞지 않는다(그누보드와 같은 동작)
  const { rows: notices } = q
    ? { rows: [] }
    : await db.execute(sql`
        SELECT p.id, p.title, p.category, p.author_name, p.created_at, p.view_count,
               p.comment_count, p.file_count, p.up_count, p.is_secret, p.depth, 0 AS is_reply
        FROM board_posts p
        WHERE p.board_id = ${board.id}::uuid AND p.is_notice = true
        ORDER BY p.created_at DESC LIMIT 5
      `);

  const { rows: items } = await db.execute(sql`
    SELECT p.id, p.title, p.category, p.author_name, p.created_at, p.view_count,
           p.comment_count, p.file_count, p.up_count, p.is_secret, p.depth,
           CASE WHEN p.depth > 0 THEN 1 ELSE 0 END AS is_reply
    FROM board_posts p
    WHERE ${filter} AND p.is_notice = false
    ORDER BY p.thread_created_at DESC, p.thread_path ASC
    LIMIT ${size} OFFSET ${(page - 1) * size}
  `);

  const { rows: counted } = await db.execute(sql`
    SELECT count(*) AS n FROM board_posts p WHERE ${filter} AND p.is_notice = false
  `);
  const total = Number(counted[0]?.n ?? 0);

  return {
    notices,
    items,
    total,
    page,
    pageSize: size,
    totalPages: Math.max(1, Math.ceil(total / size)),
    categories: board.categories,
    query: q,
    searchIn,
    category,
  };
}

// ════════════════════════════════════════════════════
//  글 지우기
// ════════════════════════════════════════════════════

export interface PostDeleteDeps {
  storage: StorageProvider;
  hooks: BoardHooks;
}

/**
 * 글 지우기 — 작성자 삭제 · 관리자 삭제 · 일괄 삭제 · 회원 탈퇴가 **이것 하나**를 쓴다.
 *
 * 글을 지우면 딸린 것이 함께 정리된다: 첨부 파일(저장소), 그리고 "글과 그 댓글이 지워졌다" 는 알림
 * (`board.post.deleted` · `board.comment.deleted` — 포인트가 그 적립을 거둔다). 탈퇴 경로는 전에 글 행만 지워
 * 파일이 고아로 남고, **다른 회원이 그 글에 단 댓글**의 적립도 거두지 못했다(글이 지워지며 댓글이 같이 사라진다).
 *
 * 순서: 딸린 것을 **읽고**(지우면 CASCADE 로 사라진다) → 글을 지우고 → 파일·알림. 파일과 알림은 DB 가 확정된 뒤에
 * 한다 — DB 가 실패하면 파일은 그대로다. 트랜잭션 안에서 부를 때(`db` 가 tx)는 `afterCommit` 으로 커밋 이후로 미룬다.
 */
export async function deletePosts(
  db: Db,
  deps: PostDeleteDeps,
  ids: readonly string[],
  opts: { afterCommit?: (fn: () => Promise<void>) => void } = {},
): Promise<number> {
  if (!ids.length) return 0;
  const arr = pgArray(ids);
  const { rows: comments } = await db.execute(sql`
    SELECT id, author_id FROM board_comments
    WHERE post_id = ANY(${arr}::uuid[]) AND deleted_at IS NULL AND author_id IS NOT NULL
  `);
  const keys = await attachmentKeysOf(db, ids);
  const { rows } = await db.execute(sql`DELETE FROM board_posts WHERE id = ANY(${arr}::uuid[]) RETURNING id, author_id`);

  const settle = async (): Promise<void> => {
    await deleteStoredFiles(deps.storage, keys);
    for (const p of rows) {
      if (p.author_id) await deps.hooks.doAction("board.post.deleted", { postId: String(p.id), authorId: String(p.author_id) });
    }
    // 작성자 없는 댓글(비회원)은 SQL 이 이미 거르지만, `String(null)` 이 "null" 이라는 참인 문자열이 되는 함정을 코드에서도 막는다
    await announceCommentsDeleted(deps.hooks, comments.map((c) => ({ id: String(c.id), authorId: c.author_id ? String(c.author_id) : null })));
  };
  if (opts.afterCommit) opts.afterCommit(settle);
  else await settle();
  return rows.length;
}
