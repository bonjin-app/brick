import { definePlugin, siteToday, dateScript, STACK_TABLE_CSS } from "@brick/plugin-sdk";
import { bindI18n, t, localeTag } from "./i18n.js";
import type { PluginDb } from "@brick/plugin-sdk";
import { sql } from "drizzle-orm";
import {
  createPointsService,
  expirePoints,
  DEFAULT_SETTINGS,
  type PointSettings,
  type PointsService,
} from "./service.js";

class PointError extends Error {
  constructor(
    public status: number,
    message: string,
  ) {
    super(message);
  }
}

const KIND_LABEL: Record<string, string> = {
  earn: "적립",
  spend: "사용",
  expire: "만료",
  adjust: "관리자 조정",
  refund: "사용 취소",
  revoke: "적립 회수",
};

/**
 * brick-point — 활동·구매 적립 포인트.
 *
 * 이 플러그인이 보여주는 것: **플러그인 간 협력**.
 *  - `provideService("points")` 로 서비스를 공개한다 → 쇼핑몰이 주문 트랜잭션 안에서 차감한다
 *  - 게시판·회원 훅을 구독한다 → 글쓰기·댓글·가입 적립
 *
 * 게시판이나 쇼핑몰이 이 플러그인을 알지 못해도 각자 동작한다.
 * 반대로 이 플러그인은 게시판이 없어도 동작한다.
 */
/** 게시판이 실어 보낸 적립(0 이상의 정수)이 있으면 그것, 아니면 사이트 공통 값 — 이상한 값은 공통 값으로 */
function earnOf(boardPoint: unknown, siteDefault: number): number {
  const n = typeof boardPoint === "number" ? Math.floor(boardPoint) : NaN;
  return Number.isFinite(n) && n >= 0 ? n : siteDefault;
}

export default definePlugin(async (ctx) => {
  bindI18n(ctx);
  const db = ctx.db as PluginDb;

  const settings = async (): Promise<PointSettings> => ({
    ...DEFAULT_SETTINGS,
    ...((await ctx.settings.get<Partial<PointSettings>>("settings")) ?? {}),
  });

  const points = createPointsService(db, settings);

  // ── 다른 플러그인에 공개 ────────────────────────────
  ctx.provideService<PointsService>("points", points);

  // ════════════════════════════════════════════════════
  //  훅 구독 — 게시판·회원 활동 적립
  // ════════════════════════════════════════════════════

  ctx.hooks.onAction("user.registered", "brick-point", async (payload) => {
    const { userId, referrerId } = (payload ?? {}) as { userId?: string; referrerId?: string | null };
    if (!userId) return;
    const s = await settings();
    /*
     * 추천인 적립 — 추천한 사람에게. 가입한 회원 id 를 참조로 남겨 같은 가입으로 두 번 주지 않는다
     * (훅이 다시 불려도 원장의 고유 색인이 막는다). 가입한 사람에게는 가입 적립만 간다(그누보드와 같다).
     */
    if (referrerId && referrerId !== userId && s.referralPoint > 0) {
      await points.grant({
        userId: referrerId,
        amount: s.referralPoint,
        reason: "회원 추천",
        refType: "user.referral",
        refId: userId,
      });
    }
    if (s.signupPoint > 0) {
      await points.grant({
        userId,
        amount: s.signupPoint,
        reason: "회원가입 축하 포인트",
        refType: "user.signup",
        refId: userId,
      });
    }
  });

  ctx.hooks.onAction("board.post.created", "brick-point", async (payload) => {
    const { postId, authorId, points: boardPoint } = (payload ?? {}) as { postId?: string; authorId?: string | null; points?: number | null };
    // 비회원 글은 적립 대상이 아니다
    if (!postId || !authorId) return;
    // 게시판이 정한 적립이 있으면 그것(0 이면 적립 없음), 없으면 사이트 공통 — 그누보드의 게시판별 글쓰기 포인트
    const amount = earnOf(boardPoint, (await settings()).postPoint);
    if (amount > 0) {
      await points.grant({
        userId: authorId,
        amount,
        reason: "게시글 작성",
        refType: "board.post",
        refId: postId,
      });
    }
  });

  ctx.hooks.onAction("board.comment.created", "brick-point", async (payload) => {
    const { commentId, authorId, points: boardPoint } = (payload ?? {}) as { commentId?: string; authorId?: string | null; points?: number | null };
    if (!commentId || !authorId) return;
    const amount = earnOf(boardPoint, (await settings()).commentPoint);
    if (amount > 0) {
      await points.grant({
        userId: authorId,
        amount,
        reason: "댓글 작성",
        refType: "board.comment",
        refId: commentId,
      });
    }
  });

  /*
   * 글·댓글이 지워지면 그 적립을 거둬들인다 — 쓰고 지우기를 되풀이해 쌓는 길을 닫는다. 이벤트 이름 · 적립 표지(refType) ·
   * 페이로드의 id 열 · 내역에 남는 사유가 한 표에 있다: 적립 훅(위)과 표지가 어긋나면 회수가 아무것도 못 거둔다.
   */
  const REVOKE_ON_DELETE = [
    { event: "board.post.deleted", refType: "board.post", idKey: "postId", reason: "게시글 삭제" },
    { event: "board.comment.deleted", refType: "board.comment", idKey: "commentId", reason: "댓글 삭제" },
  ] as const;
  for (const r of REVOKE_ON_DELETE) {
    ctx.hooks.onAction(r.event, "brick-point", async (payload) => {
      const p = (payload ?? {}) as Record<string, string | null | undefined>;
      const refId = p[r.idKey];
      const authorId = p.authorId;
      if (!refId || !authorId) return;
      await points.revoke({ userId: authorId, refType: r.refType, refId, reason: r.reason });
    });
  }

  /**
   * 상품 후기 적립.
   * 후기는 구매한 사람만 쓸 수 있으므로(brick-shop이 검증) 어뷰징 여지가 작다.
   * 게시글보다 후하게 주는 것이 쇼핑몰의 관례다.
   */
  ctx.hooks.onAction("shop.review.created", "brick-point", async (payload) => {
    const { reviewId, productId, authorId } = (payload ?? {}) as { reviewId?: string; productId?: string; authorId?: string | null };
    if (!reviewId || !authorId) return;
    const s = await settings();
    if (s.reviewPoint > 0) {
      /*
       * 적립의 기준은 **회원 × 상품**이다 — 한 상품의 후기 적립은 한 번뿐. 후기 id 로 두었더니 후기를 쓰고
       * 지우고 다시 쓰기를 되풀이하면 매번 새 id 로 적립돼 끝없이 쌓였다(포인트는 주문에서 돈처럼 쓰인다).
       * 후기를 지워도 적립은 거두지 않는다 — 구매 확인을 거친 후기를 한 번 쓴 대가다.
       */
      await points.grant({
        userId: authorId,
        amount: s.reviewPoint,
        reason: "상품 후기 작성",
        refType: "shop.review.product",
        refId: productId ?? reviewId,
      });
    }
  });

  /**
   * 쇼핑몰 결제 완료 적립.
   * refId를 주문번호로 두면 같은 주문에 두 번 적립되지 않는다(멱등 인덱스).
   */
  ctx.hooks.onAction("shop.order.paid", "brick-point", async (payload) => {
    const { userId, orderNo, amount, customEarn } = (payload ?? {}) as {
      userId?: string | null;
      orderNo?: string;
      amount?: number;
      /** 상품별 구매 적립의 합 — 쇼핑몰이 상품마다 정한 적립(그 상품들을 낸 금액은 amount 에서 빠져 있다) */
      customEarn?: number;
    };
    if (!userId || !orderNo || (!amount && !customEarn)) return;
    const s = await settings();
    const earn = Math.floor((Math.max(0, Number(amount ?? 0)) * s.purchaseRate) / 100)
      + Math.max(0, Math.floor(Number(customEarn ?? 0)));
    if (earn > 0) {
      await points.grant({
        userId,
        amount: earn,
        reason: `구매 적립 (주문 ${orderNo})`,
        refType: "shop.order",
        refId: orderNo,
      });
    }
  });

  /** 로그인 적립 — 1일 1회 (refId에 날짜를 넣어 멱등 인덱스가 막아준다) */
  ctx.hooks.onAction("auth.login", "brick-point", async (payload) => {
    const { userId } = (payload ?? {}) as { userId?: string };
    if (!userId) return;
    const s = await settings();
    if (s.loginPoint <= 0) return;
    /*
     * 날짜는 **사이트 시간대**로 만든다. UTC 날짜를 쓰고 있었는데, 한국 시간
     * 08:00 과 10:00 은 같은 날이지만 UTC 로는 하루 차이다 — 아침 9시 전후로
     * 한 번씩 로그인하면 멱등 키가 갈라져 출석 포인트를 **하루에 두 번** 받았다.
     */
    const today = siteToday();
    await points.grant({
      userId,
      amount: s.loginPoint,
      reason: "출석 포인트",
      refType: "auth.login",
      refId: `${userId}:${today}`,
    });
  });

  // ════════════════════════════════════════════════════
  //  공개 API
  // ════════════════════════════════════════════════════

  /** 내 포인트 잔액과 내역 */
  ctx.registerRoute("GET", "/my", async (req) => {
    if (!req.user) throw new PointError(401, "로그인이 필요합니다.");
    const page = Math.max(1, Number(req.query.page ?? 1));
    const size = 30;

    const [balance, history, counted, expiring] = await Promise.all([
      points.balance(req.user.id),
      db.execute(sql`
        SELECT amount, kind, reason, created_at, expires_at
        FROM point_ledger WHERE user_id = ${req.user.id}::uuid AND NOT (kind = 'revoke' AND amount = 0)
        ORDER BY created_at DESC LIMIT ${size} OFFSET ${(page - 1) * size}
      `).then((r) => r.rows),
      db.execute(sql`
        SELECT count(*) AS n FROM point_ledger WHERE user_id = ${req.user.id}::uuid AND NOT (kind = 'revoke' AND amount = 0)
      `).then((r) => Number(r.rows[0]?.n ?? 0)),
      // 30일 안에 만료될 포인트 — 사용자에게 알려줘야 한다
      db.execute(sql`
        SELECT coalesce(sum(remaining), 0) AS n FROM point_ledger
        WHERE user_id = ${req.user.id}::uuid AND amount > 0 AND remaining > 0
          AND expires_at IS NOT NULL AND expires_at BETWEEN now() AND now() + interval '30 days'
      `).then((r) => Number(r.rows[0]?.n ?? 0)),
    ]);

    return {
      balance,
      expiringSoon: expiring,
      items: history.map((r) => ({
        ...r,
        kindLabel: KIND_LABEL[String(r.kind)] ?? String(r.kind),
      })),
      total: counted,
      page,
      pageSize: size,
    };
  });

  /** 주문서가 "사용 가능한 최대 포인트"를 계산할 때 쓴다 */
  ctx.registerRoute("GET", "/usable", async (req) => {
    if (!req.user) return { balance: 0, usable: 0 };
    const s = await settings();
    const orderAmount = Math.max(0, Math.floor(Number(req.query.amount ?? 0)));
    const balance = await points.balance(req.user.id);
    // 주문금액의 일정 비율까지만 사용 가능 — 적립금으로 전액 결제되면
    // 실매출이 0이 되는 주문이 생겨 정산이 어려워진다
    const cap = orderAmount > 0 ? Math.floor((orderAmount * s.maxUseRate) / 100) : balance;
    const usable = Math.min(balance, cap);
    return {
      balance,
      usable: usable >= s.minUse ? usable : 0,
      minUse: s.minUse,
      maxUseRate: s.maxUseRate,
      earnRate: s.purchaseRate,
    };
  });

  // ════════════════════════════════════════════════════
  //  관리자
  // ════════════════════════════════════════════════════
  const requireAdmin = (req: { user: { role: string } | null }) => {
    if (req.user?.role !== "admin" && req.user?.role !== "manager") {
      throw new PointError(403, "관리자 권한이 필요합니다.");
    }
  };

  /** 회원별 잔액 목록 */
  ctx.registerRoute("GET", "/admin/balances", async (req) => {
    requireAdmin(req);
    const page = Math.max(1, Number(req.query.page ?? 1));
    const { rows } = await db.execute(sql`
      SELECT u.id, u.email, u.display_name,
             coalesce(sum(l.remaining) FILTER (
               WHERE l.amount > 0 AND l.remaining > 0
                 AND (l.expires_at IS NULL OR l.expires_at > now())
             ), 0) AS balance,
             coalesce(sum(l.amount) FILTER (WHERE l.amount > 0), 0) AS total_earned,
             coalesce(-sum(l.amount) FILTER (WHERE l.kind = 'spend'), 0) AS total_used
      FROM users u LEFT JOIN point_ledger l ON l.user_id = u.id
      GROUP BY u.id, u.email, u.display_name
      ORDER BY balance DESC, u.created_at DESC
      LIMIT 30 OFFSET ${(page - 1) * 30}
    `);
    const { rows: cnt } = await db.execute(sql`SELECT count(*) AS n FROM users`);
    return {
      items: rows.map((r) => ({
        id: String(r.id),
        email: String(r.email),
        display_name: String(r.display_name),
        balance: Number(r.balance),
        total_earned: Number(r.total_earned),
        total_used: Number(r.total_used),
        adjust: 0,
        reason: "",
      })),
      total: Number(cnt[0]?.n ?? 0),
      page,
      pageSize: 30,
    };
  });

  /** 관리자 수동 조정 (지급/차감) */
  ctx.registerRoute("PUT", "/admin/balances/:id", async (req) => {
    requireAdmin(req);
    const body = req.body as { adjust?: number; reason?: string };
    const delta = Math.floor(Number(body?.adjust ?? 0));
    if (!Number.isFinite(delta) || delta === 0) {
      throw new PointError(400, "조정할 포인트를 입력해주세요. (지급은 양수, 차감은 음수)");
    }
    const reason = (body?.reason ?? "").trim() || "관리자 조정";

    if (delta > 0) {
      await points.grant({
        userId: req.params.id,
        amount: delta,
        reason,
        // 수동 조정은 여러 번 가능해야 하므로 ref를 두지 않는다(멱등 인덱스 회피)
        actorId: req.user?.id ?? null,
      });
    } else {
      const ok = await points.spend({
        userId: req.params.id,
        amount: -delta,
        reason,
        actorId: req.user?.id ?? null,
      });
      if (!ok) throw new PointError(400, "차감할 포인트가 부족합니다.");
    }
    const balance = await points.balance(req.params.id);
    return { ok: true, balance };
  });

  /** 특정 회원의 내역 (관리자) */
  ctx.registerRoute("GET", "/admin/ledger/:userId", async (req) => {
    requireAdmin(req);
    const { rows } = await db.execute(sql`
      SELECT amount, remaining, kind, reason, ref_type, ref_id, expires_at, created_at
      FROM point_ledger WHERE user_id = ${req.params.userId}::uuid
      ORDER BY created_at DESC LIMIT 100
    `);
    return { items: rows };
  });

  /** 설정 */
  ctx.registerRoute("GET", "/admin/settings", async (req) => {
    requireAdmin(req);
    return settings();
  });

  ctx.registerRoute("PUT", "/admin/settings", async (req) => {
    requireAdmin(req);
    const b = req.body as Partial<PointSettings>;
    const num = (v: unknown, fallback: number, min: number, max: number) => {
      const n = Math.floor(Number(v ?? fallback));
      if (!Number.isFinite(n) || n < min || n > max) {
        throw new PointError(400, t("err.outOfRange", { min, max }));
      }
      return n;
    };
    /*
     * 빠진 값은 **현재 설정**을 유지한다.
     *
     * 예전에는 여기서 기본값으로 되돌렸다 — 필드 하나만 보내면 나머지 여덜 개가
     * 조용히 초기화됐다. (같은 로직이 "/admin/settings-list" 에 한 벌 더 있었고
     * 그쪽은 현재 값을 유지했다. 복사본이 갈라지면 이렇게 된다.)
     */
    const current = await settings();
    const next: PointSettings = {
      expireDays: num(b.expireDays, current.expireDays, 0, 3650),
      signupPoint: num(b.signupPoint, current.signupPoint, 0, 1_000_000),
      referralPoint: num(b.referralPoint, current.referralPoint, 0, 1_000_000),
      postPoint: num(b.postPoint, current.postPoint, 0, 100_000),
      commentPoint: num(b.commentPoint, current.commentPoint, 0, 100_000),
      reviewPoint: num(b.reviewPoint, current.reviewPoint, 0, 100_000),
      loginPoint: num(b.loginPoint, current.loginPoint, 0, 100_000),
      purchaseRate: num(b.purchaseRate, current.purchaseRate, 0, 100),
      maxUseRate: num(b.maxUseRate, current.maxUseRate, 0, 100),
      minUse: num(b.minUse, current.minUse, 0, 1_000_000),
    };
    await ctx.settings.set("settings", next);
    return next;
  });

  // ── 관리 화면 (선언만으로 생성) ─────────────────────
  /**
   * 회원 탈퇴 시 포인트 처리.
   *
   * 잔액은 소멸시키고 원장 행은 남긴다. 원장을 지우면 과거 정산이 맞지 않는다 —
   * "지난달 적립 총액"이 탈퇴 때문에 바뀌면 회계가 성립하지 않는다.
   * 승계 제도가 없으므로 잔액은 돌려주지 않는다. 그래서 미리 알려야 한다.
   */
  ctx.registerDataEraser({
    label: "포인트",
    order: 40,
    async erase({ tx, userId }) {
      const { rows } = await tx.execute(sql`
        UPDATE point_ledger SET remaining = 0
        WHERE user_id = ${userId}::uuid AND remaining > 0
        RETURNING remaining
      `);
      return rows.length ? ["잔여 포인트 소멸 (원장 기록은 정산을 위해 유지)"] : [];
    },
    async describe({ userId }) {
      const { rows } = await db.execute(sql`
        SELECT coalesce(sum(remaining), 0) AS balance FROM point_ledger
        WHERE user_id = ${userId}::uuid AND remaining > 0
      `);
      const balance = Number(rows[0]?.balance ?? 0);
      /*
       * 탈퇴 화면에 "무엇을 잃는가"로 뜬다 — 손님이 결정을 되돌릴 수 없는 자리다.
       * 문구가 번역되지 않아 영어 사이트에서도 한국어로 나왔다.
       */
      return [{
        label: t("point.withdrawLabel"),
        detail: balance > 0
          ? t("point.withdrawLoss", { balance: balance.toLocaleString(localeTag()) })
          : t("point.withdrawNone"),
      }];
    },
  });

  ctx.registerAdminResource({
    name: "balances",
    section: "customer",
    title: "포인트",
    itemLabel: "회원 포인트",
    basePath: "/admin/balances",
    order: 25,
    description:
      "회원별 포인트 잔액입니다. 수정에서 '조정' 값을 입력하면 지급(양수)·차감(음수)됩니다. " +
      "모든 변동은 원장에 기록되어 되돌릴 수 없습니다.",
    can: { create: false, delete: false },
    fields: [
      { name: "display_name", label: "이름", type: "text", readOnly: true, inList: true },
      { name: "email", label: "이메일", type: "text", readOnly: true, inList: true },
      { name: "balance", label: "잔액", type: "number", readOnly: true, inList: true },
      { name: "total_earned", label: "누적 적립", type: "number", readOnly: true, inList: true },
      { name: "total_used", label: "누적 사용", type: "number", readOnly: true, inList: true },
      { name: "adjust", label: "조정", type: "number",
        help: "지급은 양수, 차감은 음수를 입력하세요. 예: 500 또는 -200" },
      { name: "reason", label: "사유", type: "text", help: "회원의 포인트 내역에 표시됩니다." },
    ],
  });

  /*
   * 화면 선언 — 회원이 자기 포인트 내역을 볼 곳.
   *
   * 블록만 있으면 운영자가 페이지를 만들어 올려야 도달할 수 있고, 어떤 스타터도
   * 만들지 않으므로 사실상 묻힌다. 적립은 되는데 내역을 볼 수 없으면 회원은
   * 포인트를 신뢰하지 않는다.
   */
  ctx.registerScreen({ path: "points", title: "내 포인트", block: "my-point-history", memberMenu: true, order: 30 });
  // 마이페이지 첫머리 — 지금 쓸 수 있는 포인트(누르면 적립·사용 내역)
  ctx.registerMemberSummary({
    order: 10,
    load: async (userId) => ({
      stats: [{
        label: t("point.balance"),
        value: `${(await points.balance(userId)).toLocaleString(localeTag())}${t("point.unit")}`,
        link: "/points",
      }],
    }),
  });

  ctx.registerAdminResource({
    name: "settings",
    section: "settings",
    kind: "settings",
    title: "포인트 설정",
    itemLabel: "설정",
    basePath: "/admin/settings",
    order: 26,
    description: "적립 정책과 사용 제한을 정합니다. 0으로 두면 해당 적립을 하지 않습니다.",
    fields: [
      { name: "signupPoint", label: "회원가입 적립", type: "number" },
      { name: "referralPoint", label: "추천인 적립", type: "number",
        help: "내 추천 코드로 누가 가입하면 추천한 회원에게 줍니다(그누보드의 추천인 포인트). 관리자 → 설정 → 회원에서 추천인을 켜야 가입 화면에 칸이 생깁니다. 0 이면 주지 않습니다." },
      { name: "postPoint", label: "게시글 작성 적립", type: "number" },
      { name: "commentPoint", label: "댓글 작성 적립", type: "number" },
      { name: "reviewPoint", label: "상품 후기 적립", type: "number",
        help: "구매 확인된 후기에만 지급됩니다." },
      { name: "loginPoint", label: "출석(로그인) 적립", type: "number", help: "1일 1회" },
      { name: "purchaseRate", label: "구매 적립률 (%)", type: "number",
        help: "결제 완료 시 결제금액의 이 비율만큼 적립합니다." },
      { name: "maxUseRate", label: "주문당 사용 한도 (%)", type: "number",
        help: "주문금액의 이 비율까지만 포인트로 결제할 수 있습니다. 100이면 전액." },
      { name: "minUse", label: "최소 사용 포인트", type: "number" },
      { name: "expireDays", label: "유효기간 (일)", type: "number",
        help: "0이면 무기한. 오래된 포인트부터 자동으로 사용됩니다." },
    ],
  });


  // ── 만료 처리 (하루 1회) ────────────────────────────
  // 잔액 계산은 expires_at을 보므로 이 작업 없이도 잔액은 정확하다.
  // 사용자에게 "만료" 내역을 보여주기 위한 정리 작업이다.
  const timer = setInterval(
    () => {
      void expirePoints(db).catch(() => undefined);
    },
    24 * 60 * 60 * 1000,
  );
  timer.unref();
  void expirePoints(db).catch(() => undefined);

  // ── 블록: 내 포인트 위젯 ────────────────────────────
  ctx.registerBlock({
    name: "my-points",
    displayName: "내 포인트",
    render: async (_props, blockCtx) => {
      if (!blockCtx.user) {
        return `<div class="brick-point-widget"><a href="/login">${t("point.login")}</a> ${t("point.loginRequired")}</div>${WIDGET_CSS}`;
      }
      const balance = await points.balance(blockCtx.user.id);
      return `<div class="brick-point-widget">
  <span class="brick-point-label">${t("point.title")}</span>
  <strong class="brick-point-value">${balance.toLocaleString(localeTag())}</strong>
</div>${WIDGET_CSS}`;
    },
  });

  /**
   * 블록: 내 포인트 내역.
   *
   * 잔액 위젯만 있고 **내역 화면이 없었다** — 어떻게 쌓이고 어디에 썼는지
   * 볼 수 없으면 포인트를 신뢰할 수 없다(그누보드의 포인트 내역과 같은
   * 자리다). 원장은 사용자별 내용이라 골격만 서버 렌더하고 목록은
   * 클라이언트가 인증 API 로 가져온다.
   */
  ctx.registerBlock({
    name: "my-point-history",
    displayName: "내 포인트 내역",
    render: async (_props, blockCtx) => {
      if (!blockCtx.user) {
        return `<div class="brick-point-history"><p class="brick-ph-empty">${t("point.loginRequired")} <a href="/login">${t("point.login")}</a></p></div>${HISTORY_CSS}`;
      }
      return `
<div class="brick-point-history" id="brick-ph">
  <div id="brick-ph-body"><p class="brick-ph-empty">${t("point.loading")}</p></div>
</div>
${historyScript()}${HISTORY_CSS}`;
    },
  });

  return {
    deactivate: async () => {
      clearInterval(timer);
    },
  };
});

const HISTORY_CSS = `
<style>
.brick-point-history { max-width: 680px; }
.brick-ph-summary { display: flex; gap: 22px; align-items: baseline; padding: 16px 18px; background: var(--color-bg-soft, #f8f8fb); border-radius:var(--radius-lg, 10px); margin-bottom: 18px; flex-wrap: wrap; }
.brick-ph-summary strong { font-size: 24px; color: var(--color-primary, #d0402c); }
.brick-ph-summary span { color: var(--color-muted, #888); font-size: 13.5px; }
.brick-point-history table { width: 100%; border-collapse: collapse; font-size: 14.5px; }
.brick-point-history th, .brick-point-history td { padding: 10px 8px; border-bottom: 1px solid var(--color-line, #e7e7ec); text-align: left; }
.brick-point-history th { font-size: 13px; color: var(--color-muted, #71717d); }
.brick-point-history .brick-ph-amt { text-align: right; white-space: nowrap; font-weight: 600; }
.brick-point-history .brick-ph-plus { color: var(--color-success, #11795a); }
.brick-point-history .brick-ph-minus { color: var(--color-danger, #c9342f); }
.brick-point-history .brick-ph-date, .brick-point-history .brick-ph-exp { width: 110px; color: var(--color-muted, #71717d); font-size: 13px; }
.brick-ph-empty { padding: 36px; text-align: center; color: var(--color-muted, #999); }
.brick-ph-more { display: block; margin: 16px auto 0; padding: 9px 20px; border: 1px solid var(--color-line, #e7e7ec); border-radius:var(--radius, 8px); background: var(--color-bg, #ffffff); color: var(--color-text, #17171c); cursor: pointer; font: inherit; }
.brick-ph-more:hover{background:var(--color-bg-soft, #f6f6f9);color:var(--color-text, #17171c)}
/* 목록 표는 폰에서 카드로 접는다 — 맨 뒤에 와야 위의 너비 규칙을 덮는다 */
${STACK_TABLE_CSS}
</style>`;

/** 내 포인트 내역 클라이언트 — 페이지 누적 로드 */
const historyScript = () => `
<script>
${dateScript()}
(function(){
  var root = document.getElementById('brick-ph');
  if (!root) return;
  var body = document.getElementById('brick-ph-body');
  var page = 1;
  var rows = [];
  function esc(s){ return String(s == null ? '' : s).replace(/[&<>"']/g, function(c){
    return {'&':'&amp;','<':'&lt;','>':'&gt;','"':'&quot;',"'":'&#39;'}[c]; }); }
  function num(n){ return Number(n).toLocaleString(${JSON.stringify(localeTag())}); }
  // 날짜는 사이트 시간대로 — 서버가 그리는 화면과 같은 날짜를 보여야 한다
  var d2 = window.brickDate.day;

  function paint(d){
    var head =
      '<div class="brick-ph-summary">' +
      '<span>' + ${JSON.stringify(t("point.balance"))} + '</span><strong>' + num(d.balance) + '</strong>' +
      (d.expiringSoon > 0
        ? '<span>' + ${JSON.stringify(t("point.expiring"))} + ' ' + num(d.expiringSoon) + ${JSON.stringify(t("point.unit"))} + '</span>'
        : '') +
      '</div>';
    if (!rows.length) {
      body.innerHTML = head + '<p class="brick-ph-empty">' + ${JSON.stringify(t("point.empty"))} + '</p>';
      return;
    }
    /* 칸 이름은 머리글과 접힌 카드의 제목(data-label)에 같이 쓴다 */
    var C_DATE = ${JSON.stringify(t("point.colDate"))};
    var C_REASON = ${JSON.stringify(t("point.colReason"))};
    var C_AMOUNT = ${JSON.stringify(t("point.colAmount"))};
    var C_EXPIRES = ${JSON.stringify(t("point.colExpires"))};
    var trs = rows.map(function(r){
      var plus = Number(r.amount) > 0;
      return '<tr><td class="brick-ph-date" data-label="' + C_DATE + '">' + d2(r.created_at) + '</td>' +
        '<td data-label="' + C_REASON + '">' + esc(r.reason || r.kindLabel || '') + '</td>' +
        '<td class="brick-ph-amt ' + (plus ? 'brick-ph-plus' : 'brick-ph-minus') + '" data-label="' + C_AMOUNT + '">' +
        (plus ? '+' : '') + num(r.amount) + '</td>' +
        '<td class="brick-ph-exp" data-label="' + C_EXPIRES + '">' + (r.expires_at ? d2(r.expires_at) : ${JSON.stringify(t("point.noExpiry"))}) + '</td></tr>';
    }).join('');
    body.innerHTML = head +
      '<table class="brick-stack-table"><thead><tr>' +
      '<th class="brick-ph-date">' + C_DATE + '</th>' +
      '<th>' + C_REASON + '</th>' +
      '<th class="brick-ph-amt">' + C_AMOUNT + '</th>' +
      '<th class="brick-ph-exp">' + C_EXPIRES + '</th>' +
      '</tr></thead><tbody>' + trs + '</tbody></table>' +
      (rows.length < d.total
        ? '<button type="button" class="brick-ph-more">' + ${JSON.stringify(t("point.more"))} + '</button>'
        : '');
    var more = body.querySelector('.brick-ph-more');
    if (more) more.addEventListener('click', function(){ page += 1; load(); });
  }

  function load(){
    fetch('/api/plugins/brick-point/my?page=' + page)
      .then(function(r){ return r.ok ? r.json() : null; })
      .then(function(d){
        if (!d) { body.innerHTML = '<p class="brick-ph-empty">' + ${JSON.stringify(t("point.loadFail"))} + '</p>'; return; }
        rows = rows.concat(d.items || []);
        paint(d);
      })
      .catch(function(){ body.innerHTML = '<p class="brick-ph-empty">' + ${JSON.stringify(t("point.loadFail"))} + '</p>'; });
  }
  load();
})();
</script>`;

const WIDGET_CSS = `
<style>
.brick-point-widget{display:flex;align-items:baseline;gap:8px;padding:14px 18px;background:var(--color-bg-soft, #f6f6f9);border-radius:var(--radius-lg, 10px);font-size:14px}
.brick-point-label{color:var(--color-muted, #6c6c7a)}
.brick-point-value{font-size:20px;color:var(--color-primary,#d0402c)}
</style>`;
