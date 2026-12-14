import { sql } from "drizzle-orm";
import type { PluginDb } from "@brick/plugin-sdk";
import { t, localeTag } from "./i18n.js";
import { BoardError, hasRole, type Db, type SessionUser } from "./types.js";

/**
 * 게시판별 글 읽기 · 첨부 내려받기 포인트 (그누보드 bo_read_point · bo_download_point).
 *
 * 누가 내는가 · 얼마인가 · 이미 냈는가 · 내기 — 글 API · 서버 렌더 화면 · 첨부 경로 · 조회수가 모두 여기를 쓴다.
 * 네 곳이 각자 판단하면 하나는 언젠가 공짜 길이 된다.
 *
 * 그누보드와 다른 점:
 *  - **묻고 쓴다.** 그누보드는 글을 여는 순간 말없이 차감한다(링크를 잘못 눌러도 빠진다). 여기서는 화면이 값과 잔액을
 *    보이고 "쓰고 읽기" 를 눌러야 쓴다.
 *  - **비회원은 공짜로 읽지 못한다.** 그누보드는 비회원이면 차감할 계정이 없어 그냥 통과시킨다 — 로그아웃하면 유료 글이
 *    무료가 됐다. 여기서는 로그인을 안내한다.
 *  - 한 글은 한 번만 낸다(같다). 내려받기는 글 하나 단위다 — 그 글의 첨부 전부(같다).
 */

/** 포인트 서비스에서 쓰는 것만 — brick-point 에 컴파일 의존을 만들지 않는다 */
export interface PointsPort {
  balance(userId: string, tx?: PluginDb): Promise<number>;
  spend(
    params: { userId: string; amount: number; reason: string; refType?: string; refId?: string },
    tx?: PluginDb,
  ): Promise<boolean>;
}

export type PassKind = "read" | "download";

export interface PassBoard {
  read_point?: number | null;
  download_point?: number | null;
}

/**
 * 이 사람이 이 글에서 이 행동에 내야 할 포인트 — 0 이면 내지 않는다.
 * 글쓴이 · 운영진 · 그 게시판 관리자(actor 가 이미 manager 로 올라와 있다)는 내지 않는다.
 * 포인트 플러그인이 꺼져 있으면 무료다(그누보드의 "포인트 사용" 을 끈 것과 같다) — 글을 통째로 막지 않는다.
 */
export function passCost(
  board: PassBoard,
  kind: PassKind,
  post: { author_id?: unknown },
  actor: SessionUser | null,
  points: PointsPort | null,
): number {
  const cost = Math.max(0, Math.floor(Number((kind === "read" ? board.read_point : board.download_point) ?? 0)) || 0);
  if (!cost || !points) return 0;
  if (actor && (hasRole(actor, "manager") || (post.author_id && String(post.author_id) === actor.id))) return 0;
  return cost;
}

export async function hasPass(db: Pick<Db, "execute">, userId: string, postId: string, kind: PassKind): Promise<boolean> {
  const { rows } = await db.execute(sql`
    SELECT 1 FROM board_point_passes WHERE user_id = ${userId}::uuid AND post_id = ${postId}::uuid AND kind = ${kind}
  `);
  return rows.length > 0;
}

/**
 * 이 행동을 해도 되는가 — 낼 것이 없거나 이미 냈으면 통과, 아니면 거절한다(비회원은 401, 회원은 402).
 * 쓰는 것은 여기서 하지 않는다 — 쓰기는 사람이 값을 보고 누른 뒤에만(buyPass).
 */
export async function requirePass(
  db: Pick<Db, "execute">,
  cost: number,
  user: SessionUser | null,
  postId: string,
  kind: PassKind,
): Promise<void> {
  if (!cost) return;
  const n = cost.toLocaleString(localeTag());
  if (!user) throw new BoardError(401, kind === "read" ? t("err.readPointsLogin", { n }) : t("err.downloadPointsLogin", { n }), "points");
  if (await hasPass(db, user.id, postId, kind)) return;
  throw new BoardError(402, kind === "read" ? t("err.readPoints", { n }) : t("err.downloadPoints", { n }), "points");
}

/**
 * 포인트를 쓰고 그 글의 이용권을 남긴다 — 한 트랜잭션. 이용권을 먼저 넣어(기본키가 한 번만 받는다) 두 번 누르거나
 * 두 창에서 동시에 눌러도 한 번만 쓴다. 잔액이 모자라면 아무것도 남기지 않고 402.
 * @returns 이번에 실제로 썼는가 (이미 냈으면 false)
 */
export async function buyPass(
  db: Db,
  points: PointsPort,
  p: { userId: string; postId: string; kind: PassKind; cost: number; reason: string },
): Promise<boolean> {
  return db.transaction(async (tx) => {
    const { rows } = await tx.execute(sql`
      INSERT INTO board_point_passes (user_id, post_id, kind, points)
      VALUES (${p.userId}::uuid, ${p.postId}::uuid, ${p.kind}, ${p.cost})
      ON CONFLICT DO NOTHING RETURNING post_id
    `);
    if (!rows.length) return false;
    const ok = await points.spend(
      { userId: p.userId, amount: p.cost, reason: p.reason, refType: `board.${p.kind}`, refId: p.postId },
      tx,
    );
    if (!ok) {
      const have = await points.balance(p.userId, tx);
      throw new BoardError(402, t("err.pointsShort", {
        need: p.cost.toLocaleString(localeTag()),
        have: have.toLocaleString(localeTag()),
      }));
    }
    return true;
  });
}
