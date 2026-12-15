import { sql } from "drizzle-orm";
import type { PluginContext } from "@brick/plugin-sdk";
import { escapeHtml, rankOf, shortDate, type Db } from "./types.js";
import { BOARD_CSS } from "./client-script.js";
import { t } from "./i18n.js";
import { viewerPostsSql } from "./access.js";
import { renderPager } from "./views.js";

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

/**
 * 새글 모아보기 — 그누보드의 `bbs/new.php`.
 *
 * 모든 게시판의 새 글과 댓글을 한 줄로 쪽을 넘겨 본다. 커뮤니티 운영자 · 단골 회원이 하루에 몇 번씩 여는 화면이고,
 * 그누보드는 이름을 누르면 뜨는 회원 메뉴의 "전체게시물" 이 여기로 온다(그 회원이 쓴 글 · 댓글 모두).
 * 최근 글 위젯(최대 30개 · 글만 · 쪽 없음)으로는 대신할 수 없었다.
 *
 * 거르기: 종류(글 · 댓글) · 게시판 그룹 · 회원. 볼 수 있는 글의 조건은 검색과 같은 `viewerPostsSql` 이다 —
 * 비밀글 · 권한 밖 게시판 · 본인인증 게시판은 나오지 않는다. 댓글은 비밀 댓글 · 지운 댓글을 빼고, 읽기 포인트를 받는
 * 게시판의 댓글은 내용을 싣지 않는다(검색 결과 요약과 같은 규칙 — 값을 치르기 전에 읽히면 안 된다).
 *
 * 회원으로 거를 때 그 회원이 정보 공개를 껐으면 본인 말고는 보여 주지 않는다 — 프로필 카드가 활동 수를 감추는 것과
 * 같다(여기서 보여 주면 카드에서 감춘 것이 그대로 새어 나간다).
 */
export function registerNewPosts(ctx: PluginContext, db: Db): void {
  ctx.registerBlock({
    name: "new-posts",
    displayName: "새글 모아보기 (글 · 댓글)",
    propsSchema: {
      type: "object",
      properties: {
        pageSize: { type: "number", title: "한 쪽에 보일 수", default: 20 },
      },
    },
    render: async (props, rctx) => {
      const viewer = rctx.user;
      const q = rctx.query ?? {};
      const size = Math.min(50, Math.max(10, Number(props.pageSize ?? 20) || 20));
      const page = Math.min(500, Math.max(1, Math.floor(Number(q.page ?? 1)) || 1));
      const type = q.type === "post" || q.type === "comment" ? q.type : "";
      const group = String(q.group ?? "").trim().slice(0, 100);
      const member = UUID.test(String(q.member ?? "")) ? String(q.member) : "";
      const base = `/${rctx.path.replace(/^\/+|\/+$/g, "") || "new"}`;
      const wrap = (inner: string) => `<div class="brick-board brick-new-posts">\n${inner}\n</div>${BOARD_CSS}${NEW_CSS}`;

      let heading = t("new.title");
      if (member) {
        const { rows } = await db.execute(sql`
          SELECT display_name, profile_public, withdrawn_at IS NOT NULL AS gone FROM users WHERE id = ${member}::uuid
        `);
        const who = rows[0];
        if (!who || who.gone === true) return wrap(`<p class="brick-board-empty">${escapeHtml(t("new.memberGone"))}</p>`);
        if (who.profile_public === false && viewer?.id !== member) {
          return wrap(`<p class="brick-board-empty">${escapeHtml(t("profile.private"))}</p>`);
        }
        heading = t("new.memberTitle", { name: String(who.display_name ?? "") });
      }
      rctx.setSeo?.({ title: heading });

      const groupFilter = group ? sql`AND g.slug = ${group}` : sql``;
      const posts = sql`
        SELECT 'post' AS kind, p.id AS post_id, NULL::uuid AS comment_id, p.title, '' AS body, p.author_name,
               p.created_at, b.slug AS board_slug, b.title AS board_title, p.comment_count
        FROM board_posts p JOIN board_boards b ON b.id = p.board_id LEFT JOIN board_groups g ON g.id = b.group_id
        WHERE ${viewerPostsSql(viewer)} ${groupFilter} ${member ? sql`AND p.author_id = ${member}::uuid` : sql``}
      `;
      const comments = sql`
        SELECT 'comment' AS kind, p.id AS post_id, c.id AS comment_id, p.title,
               CASE WHEN b.read_point > 0 THEN '' ELSE left(c.content, 400) END AS body, c.author_name,
               c.created_at, b.slug AS board_slug, b.title AS board_title, 0 AS comment_count
        FROM board_comments c JOIN board_posts p ON p.id = c.post_id
        JOIN board_boards b ON b.id = p.board_id LEFT JOIN board_groups g ON g.id = b.group_id
        WHERE ${viewerPostsSql(viewer)} AND c.is_secret = false AND c.deleted_at IS NULL ${groupFilter}
          ${member ? sql`AND c.author_id = ${member}::uuid` : sql``}
      `;
      const union = type === "post" ? posts : type === "comment" ? comments : sql`${posts} UNION ALL ${comments}`;

      const [{ rows: counted }, { rows }, { rows: groups }] = await Promise.all([
        db.execute(sql`SELECT count(*) AS n FROM (${union}) x`),
        db.execute(sql`
          SELECT * FROM (${union}) x
          -- 같은 시각의 글 · 댓글이 쪽을 넘길 때 두 번 나오지 않게 정렬을 고정한다
          ORDER BY created_at DESC, kind, coalesce(comment_id, post_id) DESC
          LIMIT ${size} OFFSET ${(page - 1) * size}
        `),
        // 그룹 고르기 — 이 사람이 볼 수 있는 그룹만
        db.execute(sql`
          SELECT g.slug, g.title FROM board_groups g
          WHERE CASE coalesce(g.read_role, 'guest') WHEN 'guest' THEN 0 WHEN 'member' THEN 1
                  WHEN 'manager' THEN 2 WHEN 'admin' THEN 3 ELSE 3 END <= ${rankOf(viewer?.role ?? "guest")}
          ORDER BY g.sort_order, g.title
        `),
      ]);
      const total = Number(counted[0]?.n ?? 0);
      const totalPages = Math.max(1, Math.ceil(total / size));

      const link = (over: { type?: string; page?: number }) => {
        const p = new URLSearchParams();
        const ty = over.type ?? type;
        if (ty) p.set("type", ty);
        if (group) p.set("group", group);
        if (member) p.set("member", member);
        if ((over.page ?? 1) > 1) p.set("page", String(over.page));
        const qs = p.toString();
        return `${base}${qs ? `?${qs}` : ""}`;
      };
      const tab = (ty: string, label: string) =>
        `<a href="${escapeHtml(link({ type: ty }))}"${type === ty ? ' class="is-active" aria-current="page"' : ""}>${escapeHtml(label)}</a>`;
      const groupForm = groups.length
        ? `<form class="brick-new-filter" method="get" action="${escapeHtml(base)}">
    ${type ? `<input type="hidden" name="type" value="${escapeHtml(type)}">` : ""}
    ${member ? `<input type="hidden" name="member" value="${escapeHtml(member)}">` : ""}
    <select name="group" aria-label="${escapeHtml(t("new.group"))}"><option value="">${escapeHtml(t("new.allGroups"))}</option>${groups
      .map((g) => `<option value="${escapeHtml(g.slug)}"${String(g.slug) === group ? " selected" : ""}>${escapeHtml(g.title)}</option>`)
      .join("")}</select>
    <button type="submit" class="brick-btn">${escapeHtml(t("new.apply"))}</button>
  </form>`
        : "";

      const items = rows
        .map((r) => {
          const postUrl = `/board/${encodeURIComponent(String(r.board_slug))}/${escapeHtml(r.post_id)}`;
          const isComment = r.kind === "comment";
          const href = isComment ? `${postUrl}#comment-${escapeHtml(r.comment_id)}` : postUrl;
          const excerpt = isComment
            ? String(r.body ?? "").replace(/<[^>]*>/g, " ").replace(/&nbsp;/g, " ").replace(/\s+/g, " ").trim().slice(0, 80)
            : "";
          return `      <tr${isComment ? ' class="brick-new-comment"' : ""}>
        <td class="brick-c-board"><a href="/board/${encodeURIComponent(String(r.board_slug))}">${escapeHtml(r.board_title)}</a></td>
        <td class="brick-c-title">
          ${isComment ? `<span class="brick-cat">${escapeHtml(t("new.comment"))}</span>` : ""}
          <a href="${href}">${escapeHtml(isComment && excerpt ? excerpt : r.title)}</a>
          ${isComment ? `<small class="brick-new-on">${escapeHtml(t("new.on", { title: String(r.title) }))}</small>` : ""}
          ${!isComment && Number(r.comment_count) > 0 ? `<span class="brick-cmt">[${Number(r.comment_count)}]</span>` : ""}
        </td>
        <td class="brick-c-author">${escapeHtml(r.author_name ?? "-")}</td>
        <td class="brick-c-date">${shortDate(r.created_at)}</td>
      </tr>`;
        })
        .join("\n");

      const list = rows.length
        ? `  <table class="brick-board-table">
    <thead><tr><th class="brick-c-board">${escapeHtml(t("new.colBoard"))}</th><th>${escapeHtml(t("list.colTitle"))}</th>
      <th class="brick-c-author">${escapeHtml(t("list.colAuthor"))}</th><th class="brick-c-date">${escapeHtml(t("list.colDate"))}</th></tr></thead>
    <tbody>
${items}
    </tbody>
  </table>`
        : `  <p class="brick-board-empty">${escapeHtml(t("new.empty"))}</p>`;

      // 제목은 테마의 h1 이 그린다(setSeo) — 블록이 또 그리면 같은 제목이 두 번 나온다
      return wrap(`  <div class="brick-new-bar">
  <nav class="brick-cat-nav" aria-label="${escapeHtml(t("new.kind"))}">${tab("", t("new.all"))}${tab("post", t("new.posts"))}${tab("comment", t("new.comments"))}</nav>
  ${groupForm}
  </div>
${list}
${totalPages > 1 ? renderPager(page, totalPages, (n) => escapeHtml(link({ page: n }))) : ""}`);
    },
  });

  // 그누보드의 "새글" 자리 — 누구나 연다(무엇이 보일지는 위의 조건이 사람마다 정한다)
  ctx.registerScreen({ path: "new", title: "새글", block: "new-posts" });
}

const NEW_CSS = `<style>
.brick-new-bar{display:flex;flex-wrap:wrap;gap:8px 16px;align-items:center;justify-content:space-between;margin:0 0 12px}
.brick-new-bar .brick-cat-nav{margin:0}
.brick-new-filter{display:flex;gap:6px;align-items:center}
.brick-new-on{display:block;color:var(--color-text-soft, #5b5b66);font-size:12.5px;margin-top:2px}
.brick-c-board{white-space:nowrap;font-size:13px}
.brick-c-board a{color:var(--color-text-soft, #5b5b66);text-decoration:none}
/* 목록 표의 모바일 규칙은 날짜 뒤에 조회수가 온다고 보고 " · " 를 붙인다 — 이 표에는 조회수 칸이 없다 */
.brick-new-posts .brick-board-table .brick-c-date::after{content:none}
</style>`;
