import { formatInfoNotice, infoNoticeRows, parseInfoNotice } from "./info-notice.js";
import { registerCouponZone } from "./coupon-zone.js";
import { registerReviewBoard } from "./review-board.js";
import { definePlugin, isUniqueViolation, isValidBusinessNo, maskEmail, rawResponse, searchExcerpt, siteToday, isCalendarDate, siteDayStart, siteDayEnd } from "@brick/plugin-sdk";
import { sql } from "drizzle-orm";
import { uuidv7 } from "uuidv7";
import { t } from "./i18n.js";
import { registerShopDashboard, waitingReplies } from "./dashboard.js";
import { buildReport } from "./report-view.js";
import { DEFAULT_SETTINGS, ORDER_STATUS, PRODUCT_STATUS_LABEL, ShopError, STATUS_LABEL, STATUS_TRANSITIONS, escapeHtml, pgArray, won,
         type Db, type OrderStatus, type ShopSettings } from "./types.js";
import { couponTargetNameSql, couponTargetNote, quote } from "./pricing.js";
import { addToCart, clearCart, getCartItems, updateCartItem, type CartOwner } from "./cart.js";
import { changeOrderStatus, createOrder, type PointsPort } from "./orders.js";
import { cancelUnpaidOrders, depositDeadline } from "./unpaid.js";
import { formatDue } from "./order-mail.js";
import { bankTransferGateway, confirmPayment, gateways, refundPayment, registerGateway } from "./payments.js";
import { CASH_RECEIPT_RESOURCE, CATEGORY_RESOURCE, COLLECTION_RESOURCE, GRADE_RESOURCE, COUPON_RESOURCE, INQUIRY_RESOURCE,
         ORDER_RESOURCE, PRODUCT_RESOURCE, RESTOCK_DEMAND_RESOURCE, RETURN_RESOURCE, REVIEW_RESOURCE,
         PAYMENT_REQUEST_RESOURCE, SHIPPING_ZONE_RESOURCE, SHOP_SETTINGS_RESOURCE, SUBSCRIPTION_RESOURCE,
         TAX_INVOICE_RESOURCE, REPORT_RESOURCE } from "./admin-resources.js";
import { registerStorefrontBlocks } from "./blocks.js";
import { importProducts } from "./import.js";
import { ORDER_EVENTS, parseRefundAccount, sendOrderMail, virtualAccountText } from "./order-mail.js";
import {
  createInquiry, createReview, deleteInquiry, deleteReview, findPurchase,
  listInquiries, listReviews, replyToInquiry, replyToReview, REVIEW_SORTS, setReviewVisible, updateReview,
} from "./reviews.js";
import { formatOptions, optionKind, parseImages, parseOptions, syncOptions } from "./options.js";
import {
  KIND_LABEL, REASON_CODES, RETURN_KINDS, RETURN_STATUS, RETURN_STATUS_LABEL,
  cancelRequest, getReturn, getReturnable, listAllReturns, listMyReturns,
  requestReturn, updateReturnStatus,
} from "./returns.js";
import { RELATED_LIMIT, listRelated, syncRelated } from "./related.js";
import {
  cancelPaymentRequest, createPaymentRequest, listPaymentRequests,
  prepareOrderForRequest, viewPaymentRequest,
} from "./direct-payment.js";
import {
  activeCollections, createCollection, deleteCollection, listCollectionsAdmin,
  updateCollection, viewCollection,
} from "./collections.js";
import {
  GRADE_RECOMPUTE_JOB, createGrade, deleteGrade, eraseGrade, gradeOf, listGrades,
  myGrade, recomputeGrades, updateGrade,
} from "./grades.js";
import {
  RESTOCK_QUEUE_JOB, cancelRestockAlert, eraseRestockAlerts, listMyRestockAlerts,
  listRestockDemand, requestRestockAlert, sendRestockNotifications, sweepRestock,
} from "./restock.js";
import {
  RECEIPT_KINDS, RECEIPT_KIND_LABEL, VAT_PERIODS, cancelCashReceipt,
  cashReceiptStatusFor,
  taxInvoiceStatusFor,
  listCashReceiptGateways, listCashReceipts, listTaxInvoices, markCashReceiptIssued,
  requestCashReceipt, requestTaxInvoice, updateTaxInvoice, vatReport,
} from "./tax.js";
import {
  SITE_TZ, parseGroupBy, parsePeriod, salesByCategory, salesByPeriod,
  salesByProduct, salesSummary, toCsv,
} from "./reports.js";
import { assertCouponTargetAllowed } from "./coupon-exclusion.js";
import { orderRefundsJoin } from "./refunds.js";
import { naverFullEp, naverSummaryEp } from "./ep.js";
import { registerOrderLifecycle, sweepUnannouncedPaid, PAID_SWEEP_QUEUE_JOB } from "./order-lifecycle.js";
import {
  addToWishlist, createZone, deleteZone, findZoneFee, isInWishlist, listRecentViews,
  listWishlist, listZones, mergeGuestViews, mergeGuestWishlist, purgeOldViews,
  recordView, removeFromWishlist, updateZone, type Owner as WishOwner,
} from "./wishlist.js";
import {
  SUBSCRIPTION_QUEUE_JOB, cancelSubscription, chargeDueSubscriptions, issueBillingKey,
  billingCustomerKey, listBillingKeys, listBillingProviders, listMySubscriptions, listSubscriptionsAdmin,
  quoteSubscription, resumeSubscription, revokeBillingKey, subscribe, subscriptionEvents,
} from "./subscriptions.js";
import { BIRTHDAY_QUEUE_JOB, issueBirthdayCoupons } from "./birthday.js";
import {
  addAddress, listAddresses, rememberAddress, removeAddress, setDefaultAddress, updateAddress,
  type AddressInput,
} from "./addresses.js";

const SLUG_RE = /^[a-z0-9][a-z0-9-]{0,148}$/;
const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

/** 폼의 "선택 없음"("")과 미지정을 모두 null 로 본다 */
function parseParentId(raw: unknown): string | null {
  if (raw === null || raw === undefined || String(raw).trim() === "") return null;
  const v = String(raw).trim();
  if (!UUID_RE.test(v)) throw new ShopError(400, "상위 분류가 올바르지 않습니다.");
  return v;
}

/** 없는 분류를 부모로 지정하면 FK 위반 500 이 아니라 400 으로 알려준다 */
async function requireCategory(db: Db, id: string): Promise<void> {
  const { rows } = await db.execute(sql`SELECT 1 FROM shop_categories WHERE id = ${id}::uuid LIMIT 1`);
  if (!rows.length) throw new ShopError(400, "상위 분류를 찾을 수 없습니다.");
}

/**
 * brick-shop — 커머스 플러그인 (영카트에 대응).
 *
 * 이 플러그인이 증명하는 것: Brick의 플러그인 아키텍처가 쇼핑몰 규모의
 * 기능을 코어 수정 없이 담을 수 있다.
 *  - 자기 테이블 8개 (migrations/)
 *  - 관리 화면 4개 (registerAdminResource — React 코드 없이 선언만)
 *  - 스토어프론트 블록 (페이지 빌더에서 배치)
 *  - REST API (회원/비회원 장바구니, 주문, 결제)
 */
export default definePlugin(async (ctx) => {
  const db = ctx.db as Db;

  const settings = async (): Promise<ShopSettings> => ({
    ...DEFAULT_SETTINGS,
    ...((await ctx.settings.get<Partial<ShopSettings>>("settings")) ?? {}),
  });

  // 주문 알림의 종류와 변수 — 알림톡처럼 운영자가 템플릿을 연결하는 통로가 이 목록을 보여 준다
  for (const event of ORDER_EVENTS) ctx.registerNotificationEvent(event);

  // 본인인증을 쓰는 곳 — 관리자 → 본인인증 화면이 목적별로 모은다
  ctx.registerIdentityPurpose({
    key: "adult-products",
    label: "성인 상품 (19세 이상)",
    summary: async () => {
      const { rows } = await db.execute(sql`
        SELECT count(*) FILTER (WHERE status = 'selling')::int AS selling, count(*)::int AS total
        FROM shop_products WHERE adult_only = true
      `);
      const selling = Number(rows[0]?.selling ?? 0);
      const total = Number(rows[0]?.total ?? 0);
      return {
        count: total,
        detail: t("identity.adultPurpose", { selling, total }),
        manageUrl: "/admin/x/brick-shop/products",
      };
    },
  });

  /**
   * 주문 안내 메일.
   *
   * 주문서의 이메일 칸은 "이메일 (선택 — 주문 안내를 받습니다)" 라고 적혀 있는데,
   * 그 주소로 나가는 메일이 하나도 없었다. 접수·입금 확인·발송·취소·환불을 알린다.
   *
   * 설정으로 끌 수 있다(`notifyOrderMail`). 실패는 삼킨다 — 메일이 안 나갔다고
   * 주문이나 상태 변경을 되돌리면 그쪽이 더 큰 사고다.
   */
  const notifyOrder = async (
    orderId: string,
    status: OrderStatus,
    kind?: "trackingAdded" | "virtualAccount",
  ): Promise<void> => {
    try {
      const s = await settings();
      // 문자만 켜 둔 가게도 있다 — 둘 다 꺼져 있을 때만 건너뛴다
      if (!s.notifyOrderMail && !s.notifyOrderSms) return;
      await sendOrderMail(db, {
        // 메일과 사이트 안 알림함 두 곳으로 간다 (SMTP 가 없어도 회원은 본다)
        send: (msg) =>
          ctx.notify({
            userId: msg.userId,
            // 메일을 꺼 둔 가게에서는 주소를 넘기지 않는다 (문자만 나간다)
            email: s.notifyOrderMail ? msg.to : null,
            phone: msg.phone,
            ...(msg.sms ? { sms: true as const } : {}),
            ...(msg.event ? { event: msg.event, vars: msg.vars } : {}),
            kind: "shop.order",
            title: msg.subject,
            body: msg.text,
            url: msg.url,
          }).then(() => true),
        siteUrl: ctx.site.url,
        siteName: await ctx.site.name(),
        bankAccount: s.bankAccount,
        depositDays: s.depositDays,
        sms: s.notifyOrderSms,
        log: (m) => ctx.logger.warn(m),
      }, { orderId, status, kind });
    } catch (err) {
      ctx.logger.warn(`주문 안내 메일 실패 (${orderId}): ${(err as Error).message}`);
    }
  };

  // 상태가 바뀔 때 따라 나가는 일(주문 안내 · 결제 완료 알림 · 현금영수증 취소) — order-lifecycle.ts
  const lifecycleDeps = { db, hooks: ctx.hooks, logger: ctx.logger, notifyOrder };
  registerOrderLifecycle(lifecycleDeps);

  /**
   * 포인트 서비스 — brick-point가 설치·활성화된 경우에만 존재한다.
   *
   * 활성화 시점이 아니라 **사용 시점**에 조회한다. 플러그인 활성화 순서에 의존하면
   * 쇼핑몰이 먼저 켜진 경우 포인트를 못 찾는다.
   */
  const pointsPort = (): PointsPort | null => ctx.useService<PointsPort>("points");

  /** 요청에서 장바구니 소유자 판별 — 회원 우선, 비회원은 토큰 */
  const owner = (req: { user: { id: string } | null; query: Record<string, string> }): CartOwner =>
    req.user ? { userId: req.user.id } : { guestToken: req.query.guest ?? null };

  // ════════════════════════════════════════════════════
  //  스토어프론트 (공개 API)
  // ════════════════════════════════════════════════════

  ctx.registerRoute("GET", "/products", async (req) => {
    const s = await settings();
    const page = Math.max(1, Number(req.query.page ?? 1));
    const size = Math.min(60, Number(req.query.size ?? s.pageSize));
    const category = req.query.category ?? "";
    const q = (req.query.q ?? "").trim();
    const like = `%${q.replace(/[%_\\]/g, (c) => `\\${c}`)}%`;

    const { rows } = await db.execute(sql`
      SELECT p.id, p.slug, p.name, p.summary, coalesce(p.thumb_url, p.image_url) AS image_url, p.price, p.list_price,
             p.stock, p.status, p.sold_count, p.review_count, p.rating_sum,
             c.name AS category_name, c.slug AS category_slug
      FROM shop_products p
      LEFT JOIN shop_categories c ON c.id = p.category_id
      WHERE p.status IN ('selling', 'soldout')
        AND (${category} = '' OR c.slug = ${category})
        AND (${q} = '' OR p.name ILIKE ${like} OR p.summary ILIKE ${like})
      ORDER BY p.sort_order, p.created_at DESC
      LIMIT ${size} OFFSET ${(page - 1) * size}
    `);
    const { rows: cnt } = await db.execute(sql`
      SELECT count(*) AS n FROM shop_products p
      LEFT JOIN shop_categories c ON c.id = p.category_id
      WHERE p.status IN ('selling', 'soldout')
        AND (${category} = '' OR c.slug = ${category})
        AND (${q} = '' OR p.name ILIKE ${like} OR p.summary ILIKE ${like})
    `);
    return { items: rows, total: Number(cnt[0]?.n ?? 0), page, pageSize: size };
  });

  ctx.registerRoute("GET", "/products/:slug", async (req) => {
    const { rows } = await db.execute(sql`
      UPDATE shop_products SET view_count = view_count + 1
      WHERE slug = ${req.params.slug} AND status IN ('selling', 'soldout')
      RETURNING id, slug, name, summary, description, image_url, images, price, list_price,
                stock, status, free_shipping, sold_count, view_count, category_id,
                review_count, rating_sum, inquiry_count, info_notice
    `);
    const product = rows[0];
    if (!product) throw new ShopError(404, "상품을 찾을 수 없습니다.");
    const { rows: allOptions } = await db.execute(sql`
      SELECT id, name, extra_price, stock, kind FROM shop_product_options
      WHERE product_id = ${String(product.id)}::uuid AND is_active = true
      ORDER BY sort_order, name
    `);
    // 추가옵션은 따로 — 섞어 주면 앱이 쇼핑백을 색상처럼 고르게 한다
    const options = allOptions.filter((o) => optionKind(o.kind) === "choice").map(({ kind: _k, ...o }) => o);
    const supplyOptions = allOptions.filter((o) => optionKind(o.kind) === "supply").map(({ kind: _k, ...o }) => o);
    // 관련 상품. 실패해도 상세는 응답해야 한다 (추천은 부가 기능이다)
    const related = await listRelated(db, String(product.id), RELATED_LIMIT).catch(() => []);
    // 최근 본 상품에 기록한다. 실패해도 상세 화면은 떠야 하므로 예외를 삼킨다 —
    // 열람 기록은 부가 기능이고, 이것 때문에 상품을 못 보면 안 된다.
    let viewToken: string | null = null;
    try {
      const owner = wishOwner(req);
      if (owner.userId || owner.guestToken || req.query.track === "1") {
        const rec = await recordView(db, { owner, productId: String(product.id) });
        viewToken = rec.guestToken;
      }
    } catch {
      // 무시
    }

    return {
      guestToken: viewToken,
      product: {
        ...product,
        // 이름을 붙인 줄로 — 옮겨 온 항목은 영카트 키만 갖고 있다
        info_notice: infoNoticeRows(product.info_notice).map(([label, value]) => ({ label, value })),
        rating_avg:
          Number(product.review_count) > 0
            ? Math.round((Number(product.rating_sum) / Number(product.review_count)) * 10) / 10
            : 0,
      },
      options,
      supplyOptions,
      related,
    };
  });

  ctx.registerRoute("GET", "/categories", async () => {
    const { rows } = await db.execute(sql`
      SELECT c.id, c.slug, c.name, c.parent_id,
             (SELECT count(*) FROM shop_products p WHERE p.category_id = c.id AND p.status = 'selling') AS product_count
      FROM shop_categories c WHERE c.is_visible = true ORDER BY c.sort_order, c.name
    `);
    return rows;
  });

  /**
   * 성인 상품 판정 — 코어의 본인인증 결과를 본다. 비회원은 성인으로 확인할 길이 없다
   * (본인인증 결과는 회원에게 묶인다).
   */
  const adultCheck = (userId: string | null) => async () =>
    userId ? (await ctx.identity.status(userId)).adult : false;

  // ── 장바구니 ────────────────────────────────────────
  ctx.registerRoute("GET", "/cart", async (req) => {
    const items = await getCartItems(db, owner(req));
    // 관대 모드: 품절/판매중지 상품이 있어도 장바구니는 보여야 한다.
    // (조회가 실패하면 사용자가 수량을 줄이거나 삭제할 수도 없게 된다)
    const q = await quote(
      db,
      items.map((it) => ({ ...it, ref: it.id })),
      await settings(),
      req.query.coupon,
      { enforceStock: false, isAdult: adultCheck(req.user?.id ?? null) },
    );
    return {
      // ref로 장바구니 항목 id를 되돌려받는다 (인덱스 정렬에 의존하지 않는다)
      items: q.lines.map((line) => ({ ...line, id: line.ref })),
      subtotal: q.subtotal,
      discount: q.discount,
      shippingFee: q.shippingFee,
      codShippingFee: q.codShippingFee,
      freeShippingRemaining: q.freeShippingRemaining,
      total: q.total,
      couponCode: q.couponCode,
      couponError: q.couponError,
      hasUnavailable: q.hasUnavailable,
      /*
       * 포인트를 쓸 수 있는지, 얼마나 있는지 함께 알려준다.
       *
       * 서버는 처음부터 포인트로 결제할 수 있었다(quote·주문 모두 pointUsed 를
       * 받는다). `pointsAvailable` 이라는 필드도 "주문서에 포인트 사용 UI 를
       * 띄운다" 는 주석과 함께 있었다. 그런데 그것을 읽는 화면이 없어서, 회원은
       * 포인트를 쌓기만 하고 쇼핑에는 **한 점도 쓸 수 없었다**.
       */
      pointsAvailable: Boolean(pointsPort() && req.user),
      pointBalance: req.user && pointsPort()
        ? await pointsPort()!.balance(req.user.id).catch(() => 0)
        : 0,
    };
  });

  /*
   * 머리의 장바구니 배지 — 모든 페이지가 부르므로 금액 계산(quote) 없이 줄 수만 센다.
   * 비회원 토큰이 없으면 DB 를 보지 않는다(빈 토큰으로 남의 장바구니를 세지 않는다).
   */
  ctx.registerRoute("GET", "/cart/count", async (req) => {
    const own = owner(req);
    if (!own.userId && !own.guestToken) return { count: 0 };
    const where = own.userId ? sql`c.user_id = ${own.userId}::uuid` : sql`c.guest_token = ${own.guestToken}`;
    const { rows } = await db.execute(sql`
      SELECT count(*)::int AS n FROM shop_cart_items i JOIN shop_carts c ON c.id = i.cart_id WHERE ${where}
    `);
    return { count: Number(rows[0]?.n ?? 0) };
  });

  ctx.registerRoute("POST", "/cart", async (req) => {
    const body = req.body as { productId: string; optionId?: string; quantity?: number; guestToken?: string };
    const own = req.user ? { userId: req.user.id } : { guestToken: body.guestToken || uuidv7().replace(/-/g, "") };
    await addToCart(db, own, body);
    // 비회원은 발급된 토큰을 받아 이후 요청에 사용한다
    return { ok: true, guestToken: req.user ? null : own.guestToken };
  });

  ctx.registerRoute("PUT", "/cart/:itemId", async (req) => {
    const body = req.body as { quantity: number };
    await updateCartItem(db, owner(req), req.params.itemId, body.quantity);
    return { ok: true };
  });

  ctx.registerRoute("DELETE", "/cart/:itemId", async (req) => {
    await updateCartItem(db, owner(req), req.params.itemId, 0);
    return { ok: true };
  });

  // ── 견적 (주문서에서 실시간 금액 확인) ───────────────
  ctx.registerRoute("POST", "/quote", async (req) => {
    const body = req.body as {
      items?: Array<{ productId: string; optionId?: string; quantity: number }>;
      couponCode?: string;
      pointUsed?: number;
      /** 배송지 우편번호 — 지역별 추가 배송비를 계산한다 */
      postcode?: string;
    };
    const items = body.items?.length ? body.items : await getCartItems(db, owner(req));

    // 포인트 사용 요청이 있으면 실제 잔액으로 상한을 잡는다 (클라이언트 값을 신뢰하지 않는다)
    let pointUsed = 0;
    const port = pointsPort();
    if (body.pointUsed && req.user && port) {
      const balance = await port.balance(req.user.id);
      pointUsed = Math.max(0, Math.min(Math.floor(Number(body.pointUsed)), balance));
    }

    const q = await quote(db, items, await settings(), body.couponCode, {
      pointUsed,
      postcode: body.postcode ?? null,
      // 장바구니 견적과 주문 생성이 **같은 등급**을 봐야 금액이 일치한다
      grade: await gradeOf(db, req.user?.id ?? null),
      userId: req.user?.id ?? null,
      isAdult: adultCheck(req.user?.id ?? null),
    });
    return { ...q, pointsAvailable: Boolean(port) };
  });

  // ── 주문 ────────────────────────────────────────────
  ctx.registerRoute("POST", "/orders", async (req) => {
    const body = req.body as {
      items?: Array<{ productId: string; optionId?: string; quantity: number }>;
      couponCode?: string;
      guestToken?: string;
      idempotencyKey?: string;
      pointUsed?: number;
      orderer: Parameters<typeof createOrder>[1]["orderer"];
    };
    const own = req.user ? { userId: req.user.id } : { guestToken: body.guestToken ?? null };
    const items = body.items?.length ? body.items : await getCartItems(db, own);
    if (!items.length) throw new ShopError(400, "장바구니가 비어 있습니다.");

    /*
     * 비회원 주문은 한 IP 가 시간당 20건까지.
     *
     * 주문서는 **아무 이메일이나** 받고, 접수 즉시 그 주소로 안내 메일이 나간다.
     * 즉 확인 절차 없는 발송 수단이다 — 남의 주소를 적어 열 번 주문하면 열 통이
     * 그 사람에게 간다(재현했다: 10/10). 받는 사람에게는 괴롭힘이고, 보내는
     * 도메인에는 평판 손상이다. 게다가 가짜 주문이 운영자의 주문 목록을 덮는다.
     *
     * 재입고 알림이 똑같은 구멍이었고(60번 시도해 60건) 거기서는 캡차 + IP
     * 제한으로 막았다. 여기서는 **캡차를 쓰지 않는다** — 주문서는 손님이 돈을
     * 내려는 자리이고, 그 앞에 퍼즐을 놓으면 진짜 손님을 잃는다. 발사대를
     * 멈추는 데는 IP 제한이면 충분하다.
     *
     * 숫자는 재입고·회원가입과 같게 뒀다. 5회 같은 좁은 값은 사무실·학교처럼
     * NAT 뒤에 여러 사람이 있는 곳에서 정상 손님을 막는다.
     *
     * **성공한 주문만 센다.** 재고가 없거나 금액이 안 맞아 실패한 요청은 메일을
     * 보내지 않으므로 스팸이 아니다. 회원은 세지 않는다 — 로그인한 사람은
     * 이미 식별돼 있고, 그 주소는 자기 것이다.
     */
    const guestKey = req.user ? null : `order-ip:${req.ip}`;
    if (guestKey) {
      const used = (await ctx.cache.get<number>(guestKey)) ?? 0;
      if (used >= 20) {
        throw new ShopError(429, "주문이 너무 많습니다. 잠시 후 다시 시도해주세요.");
      }
    }

    const result = await createOrder(db, {
      items,
      orderer: body.orderer,
      couponCode: body.couponCode,
      userId: req.user?.id ?? null,
      guestToken: body.guestToken ?? null,
      settings: await settings(),
      // 네트워크 재시도로 같은 주문이 두 번 생기는 것을 막는다
      idempotencyKey: body.idempotencyKey ?? null,
      pointUsed: body.pointUsed,
      pointsPort: pointsPort(),
      grade: await gradeOf(db, req.user?.id ?? null),
      isAdult: adultCheck(req.user?.id ?? null),
    });

    // 성공한 주문만 센다 (위의 IP 제한)
    if (guestKey) {
      const used = (await ctx.cache.get<number>(guestKey)) ?? 0;
      await ctx.cache.set(guestKey, used + 1, 60 * 60);
    }

    // 주문한 상품을 장바구니에서 비운다 (직접 구매가 아니라 장바구니 주문일 때만)
    if (!body.items?.length) await clearCart(db, own);
    await ctx.hooks.doAction("shop.order.created", {
      orderId: result.id, orderNo: result.orderNo, total: result.total, userId: req.user?.id ?? null,
    });

    const s = await settings();
    // 접수 안내. 주문서의 이메일 칸은 "주문 안내를 받습니다"라고 적혀 있다 —
    // 그 약속을 지키는 자리다. 실패해도 주문은 이미 만들어졌으므로 막지 않는다.
    void notifyOrder(result.id, "pending");
    /*
     * 입금 계좌는 **무통장입금일 때만** 준다. 카드로 결제한 손님에게 계좌를
     * 보여 주면 한 번 더 보내는 사람이 나온다.
     */
    const method = String(body.orderer?.paymentMethod ?? "bank_transfer");
    return { ...result, bankAccount: method === "bank_transfer" ? s.bankAccount : undefined };
  });

  /** 주문 조회 — 회원은 자기 주문, 비회원은 주문번호+토큰 */
  ctx.registerRoute("GET", "/orders/:orderNo", async (req) => {
    const guard = req.user
      ? sql`(o.user_id = ${req.user.id}::uuid OR ${req.user.role === "admin"})`
      : sql`o.guest_token = ${req.query.token ?? ""}`;
    const { rows } = await db.execute(sql`
      SELECT o.* FROM shop_orders o WHERE o.order_no = ${req.params.orderNo} AND ${guard} LIMIT 1
    `);
    const order = rows[0];
    if (!order) throw new ShopError(404, "주문을 찾을 수 없습니다.");
    const { rows: items } = await db.execute(sql`
      SELECT product_name, option_name, unit_price, quantity, line_total
      FROM shop_order_items WHERE order_id = ${String(order.id)}::uuid
    `);
    const { rows: events } = await db.execute(sql`
      SELECT from_status, to_status, note, created_at FROM shop_order_events
      WHERE order_id = ${String(order.id)}::uuid ORDER BY created_at
    `);
    /*
     * 입금 계좌를 함께 준다 — **입금대기인 무통장 주문일 때만.**
     *
     * 주문 완료 화면은 계좌를 보여 주는데, 그 화면을 닫고 나면 다시 볼 곳이
     * 없었다. 무통장 입금은 보통 나중에 한다 — 은행 앱을 열고, 밤에, 다음 날.
     * 그때 손님이 보는 화면이 여기고, "입금대기" 라고만 적혀 있었다.
     * 메일에는 계좌가 있지만 주문서의 이메일 칸은 **선택**이고, SMTP 가 없으면
     * 그 메일조차 나가지 않는다.
     *
     * 이미 입금된 주문에는 붙이지 않는다 — 다 낸 사람에게 계좌를 다시 보여 주면
     * 한 번 더 내야 하나 싶게 만든다.
     */
    const needsDeposit = order.status === "pending" && order.payment_method === "bank_transfer";
    /*
     * 가상계좌 — 발급된 계좌를 다시 보여 준다(무통장입금과 같은 이유: 입금은 나중에 한다).
     * 결제대기이고 입금을 기다리는 결제가 있을 때만.
     */
    const { rows: vaRows } = order.status === "pending"
      ? await db.execute(sql`
          SELECT va_bank, va_account, va_holder, va_expires_at FROM shop_payments
          WHERE order_id = ${String(order.id)}::uuid AND status = 'waiting'
          ORDER BY created_at DESC LIMIT 1
        `)
      : { rows: [] as Array<Record<string, unknown>> };
    const va = vaRows[0];
    const shopSettings = await settings();
    const bankAccount = needsDeposit ? shopSettings.bankAccount : "";
    // 입금 기한 — 메일과 같은 계산. 지나면 자동 취소되므로 이 화면이 말해야 한다
    const due = needsDeposit ? depositDeadline(order.created_at as Date, shopSettings.depositDays) : null;
    /*
     * 현금영수증 신청 가능 여부.
     *
     * 발급 라우트도 규칙도 관리 화면도 다 있었는데 **손님이 신청할 자리가
     * 없었다.** 부가가치세법 제32조의2 는 최종소비자가 요청하면 발급하라고
     * 정한다 — 요청할 곳이 없으면 그 권리가 없는 것과 같다. 무통장 입금
     * 주문이 정확히 이 경우다.
     */
    const cashReceipt = await cashReceiptStatusFor(db, {
      id: String(order.id), payment_method: order.payment_method, paid_at: order.paid_at,
    });
    // 세금계산서 — 사업자 구매. 무통장 + 비회원 이 가장 흔한 모양이라 조회 토큰으로도 요청한다
    const taxInvoice = await taxInvoiceStatusFor(db, { id: String(order.id), paid_at: order.paid_at });
    /*
     * 지금 결제할 수 있는 주문인가 — **서버가 판단한다.**
     *
     * 카드로 주문했는데 결제창에서 취소하거나 실패하면 주문은 결제대기로
     * 남는다. 그때 다시 결제할 자리가 없어서, 손님이 할 수 있는 일은 다시
     * 주문하는 것뿐이었다(그리고 앞의 주문은 미결제로 남는다).
     *
     * 판단을 화면에 두지 않는 이유는 현금영수증과 같다 — 규칙이 두 곳에 있으면
     * 갈라져서, 못 하는 주문에 버튼을 내밀거나 할 수 있는데 안 내민다.
     * 조건: 아직 결제대기이고, 그 결제수단의 게이트웨이가 지금 준비돼 있으며,
     * 손님을 결제창으로 넘기는 클라이언트 단계를 선언했다.
     */
    const gw = gateways.get(String(order.payment_method ?? ""));
    const gwReady = gw?.checkout ? (gw.isReady ? await gw.isReady().catch(() => false) : true) : false;
    // 가상계좌로 입금을 기다리는 주문에는 "다시 결제" 를 내밀지 않는다 — 누르면 계좌가 하나 더 생긴다
    const payable = order.status === "pending" && order.payment_status !== "paid" && gwReady && !va;
    return {
      order, items, events,
      statusLabel: STATUS_LABEL[order.status as OrderStatus],
      ...(bankAccount ? { bankAccount } : {}),
      ...(due ? { depositDue: formatDue(due) } : {}),
      ...(va ? {
        virtualAccount: {
          text: virtualAccountText(String(va.va_bank ?? ""), String(va.va_account ?? ""), va.va_holder ? String(va.va_holder) : null),
          expiresAt: va.va_expires_at ? formatDue(new Date(String(va.va_expires_at))) : null,
        },
      } : {}),
      cashReceipt,
      taxInvoice,
      payable,
      // 결제창에 뜨는 이름 — 주문번호만 보내면 손님은 무엇을 사는지 알 수 없다
      orderName: items[0]
        ? items.length > 1
          ? `${String(items[0].product_name)} 외 ${items.length - 1}건`
          : String(items[0].product_name)
        : String(order.order_no),
    };
  });

  /**
   * 내 주문 목록 (회원) — `?status=` 로 한 상태만, `?period=3m` 으로 최근 3개월만.
   *
   * 마이페이지 첫머리의 "주문 처리 현황(최근 3개월)" 이 단계마다 숫자를 보여 주는데 누르면 전체 주문으로 갔다 —
   * "배송중 1" 을 눌러 그 하나를 찾으려면 목록을 훑어야 했다. 같은 기간 · 같은 상태로 거르고, 상태별 건수(같은 기간)를
   * 함께 준다 — 목록 화면의 탭 숫자와 마이페이지의 숫자가 같은 규칙에서 나온다. 모르는 상태 값은 거르지 않는다(전체).
   */
  ctx.registerRoute("GET", "/my/orders", async (req) => {
    if (!req.user) throw new ShopError(401, "로그인이 필요합니다.");
    const status = (ORDER_STATUS as readonly string[]).includes(String(req.query.status ?? "")) ? String(req.query.status) : null;
    const recent = req.query.period === "3m";
    const inPeriod = recent ? sql`AND o.created_at >= now() - interval '3 months'` : sql``;
    const { rows } = await db.execute(sql`
      SELECT o.order_no, o.status, o.total, o.created_at,
             (SELECT string_agg(i.product_name, ', ') FROM shop_order_items i WHERE i.order_id = o.id) AS items_summary
      FROM shop_orders o WHERE o.user_id = ${req.user.id}::uuid ${inPeriod}
        ${status ? sql`AND o.status = ${status}` : sql``}
      ORDER BY o.created_at DESC LIMIT 50
    `);
    const { rows: counted } = await db.execute(sql`
      SELECT o.status, count(*)::int AS n FROM shop_orders o
      WHERE o.user_id = ${req.user.id}::uuid ${inPeriod} GROUP BY o.status
    `);
    return {
      items: rows,
      status,
      period: recent ? "3m" : null,
      counts: Object.fromEntries(counted.map((r) => [String(r.status), Number(r.n)])),
    };
  });

  /** 주문 취소 (고객) — 입금대기 상태에서만 */
  ctx.registerRoute("POST", "/orders/:orderNo/cancel", async (req) => {
    const guard = req.user ? sql`user_id = ${req.user.id}::uuid` : sql`guest_token = ${(req.body as { token?: string })?.token ?? ""}`;
    const { rows } = await db.execute(sql`
      SELECT id, status FROM shop_orders WHERE order_no = ${req.params.orderNo} AND ${guard} LIMIT 1
    `);
    if (!rows[0]) throw new ShopError(404, "주문을 찾을 수 없습니다.");
    if (rows[0].status !== "pending") {
      throw new ShopError(400, "결제가 확인된 주문은 직접 취소할 수 없습니다. 판매자에게 문의해주세요.");
    }
    await changeOrderStatus(db, String(rows[0].id), "cancelled", {
      note: "고객 취소",
      actorId: req.user?.id ?? null,
      pointsPort: pointsPort(),
    });
    return { ok: true };
  });

  const requireAdmin = (req: { user: { role: string } | null }) => {
    if (req.user?.role !== "admin" && req.user?.role !== "manager") throw new ShopError(403, "권한이 없습니다.");
  };

  /**
   * 목록에 쓸 사진 주소 — 미디어에 썸네일이 있으면 그것을, 없으면 null.
   *
   * 여기서 한 번 정해 두면 목록·검색·관련 상품이 그 값을 그냥 쓴다. 조회할 때마다
   * 찾으면 화면마다 질의가 붙고, 화면마다 빠뜨릴 수도 있다.
   * 실패해도 상품 저장을 막지 않는다 — 썸네일은 있으면 좋은 것이고, 없으면 원본을 쓴다.
   */
  const thumbFor = async (url: string | null): Promise<string | null> => {
    if (!url) return null;
    try {
      return await ctx.images.thumbUrlFor(url);
    } catch {
      return null;
    }
  };

  // ════════════════════════════════════════════════════
  //  결제
  // ════════════════════════════════════════════════════

  // 무통장입금은 기본 내장. PG는 별도 플러그인이 shop.payment.register 훅으로 등록한다.
  registerGateway(bankTransferGateway);

  /**
   * PG 플러그인이 게이트웨이를 등록하는 통로.
   * 별도 플러그인이 코어나 brick-shop을 수정하지 않고 결제수단을 추가할 수 있다.
   */
  ctx.hooks.onAction("shop.payment.register", "brick-shop", async (payload) => {
    const gateway = (payload as { gateway?: unknown })?.gateway;
    if (gateway && typeof gateway === "object" && "provider" in gateway && "confirm" in gateway) {
      registerGateway(gateway as never);
    }
  });

  /** 사용 가능한 결제수단 (주문서가 조회) */
  ctx.registerRoute("GET", "/payment-methods", async () => {
    const s = await settings();
    return {
      // 준비되지 않은 게이트웨이(키를 넣지 않은 PG)는 노출하지 않는다.
      // 손님이 고르면 실패하고, 사이트가 고장난 것처럼 보인다.
      methods: (
        await Promise.all(
          [...gateways.values()].map(async (g) => {
            const ready = g.isReady ? await g.isReady().catch(() => false) : true;
            // 결제수단 이름은 **손님이 주문서에서 읽는다** — 사이트 언어를 따라야 한다.
            // 선언 문자열의 규약대로 원문이 곧 키다(locales/en.json 의 "무통장입금").
            return ready
              ? {
                  provider: g.provider,
                  displayName: t(g.displayName),
                  /*
                   * 그 자리에서 승인이 나는 수단인가. 주문서는 주문을 만든 뒤
                   * window.brickPay[provider] 로 넘겨야 한다는 것을 이것으로 안다.
                   */
                  online: Boolean(g.checkout),
                }
              : null;
          }),
        )
      ).filter((m): m is { provider: string; displayName: string; online: boolean } => m !== null),
      bankAccount: s.bankAccount,
      // 포인트 플러그인이 활성화되어 있으면 주문서에 포인트 사용 UI를 띄운다
      pointsAvailable: Boolean(pointsPort()),
    };
  });

  /**
   * 결제 승인.
   * 클라이언트(PG 리다이렉트)와 웹훅 모두 이 경로를 쓴다.
   * 금액 검증·중복 방어는 confirmPayment가 담당한다.
   */
  /** 결제 확정 — 손님이 돌아온 경로와 PG 의 통지(웹훅)가 같은 것을 부른다 */
  const runConfirm = (p: { orderNo: string; provider: string; providerTid: string; amount?: number; actorId?: string | null }) =>
    confirmPayment(db, {
      orderNo: p.orderNo,
      provider: p.provider,
      providerTid: p.providerTid,
      claimedAmount: p.amount,
      actorId: p.actorId ?? null,
      pointsPort: pointsPort(),
      // 결제 완료 알림(청구서 표시 · shop.order.paid)은 상태 전이에서 한 번 한다 — announcePaid
      // 가상계좌가 발급됐다 — 계좌와 기한을 알린다(주문 접수 안내에는 계좌가 없었다)
      onAwaitingDeposit: async ({ orderId }) => { void notifyOrder(orderId, "pending", "virtualAccount"); },
    });

  ctx.registerRoute("POST", "/payments/confirm", async (req) => {
    const b = req.body as { orderNo?: string; provider?: string; providerTid?: string; amount?: number };
    if (!b?.orderNo || !b?.provider || !b?.providerTid) {
      throw new ShopError(400, "orderNo, provider, providerTid가 필요합니다.");
    }
    // 무통장입금은 관리자만 승인할 수 있다 (고객이 스스로 입금완료 처리하면 안 된다)
    if (b.provider === "bank_transfer" && req.user?.role !== "admin" && req.user?.role !== "manager") {
      throw new ShopError(403, "무통장입금 확인은 관리자만 할 수 있습니다.");
    }
    const r = await runConfirm({ orderNo: b.orderNo, provider: b.provider, providerTid: b.providerTid, amount: b.amount, actorId: req.user?.id ?? null });
    /*
     * 가상계좌 — 발급된 계좌를 손님이 읽는 모양으로 준다(은행 코드 → 이름, 기한은 사이트 시간대로).
     * 결제창에서 돌아온 화면이 이것을 그대로 보여 준다.
     */
    if (!r.awaitingDeposit) return r;
    const va = r.awaitingDeposit;
    return {
      ...r,
      virtualAccount: {
        text: virtualAccountText(va.bank, va.accountNumber, va.holder),
        expiresAt: va.expiresAt ? formatDue(new Date(va.expiresAt)) : null,
      },
    };
  });

  /*
   * PG 의 통지 — 게이트웨이 플러그인이 웹훅을 받아 이 훅을 부른다.
   *
   * 가상계좌는 입금이 **나중에** 일어나므로 통지 말고는 알 길이 없다. 카드 결제를 마치고 손님이
   * 사이트로 돌아오지 않은(창을 닫은) 경우도 이것으로 확정된다. 통지 내용은 믿지 않는다 —
   * confirm 이 PG 에 다시 물어 입금·결제를 확인할 때만 결제 완료로 만든다. 무통장입금은 받지 않는다.
   */
  ctx.hooks.onAction<{ provider?: string; providerTid?: string; orderNo?: string }>("shop.payment.webhook", "brick-shop", async (p) => {
    const provider = String(p?.provider ?? ""), providerTid = String(p?.providerTid ?? ""), orderNo = String(p?.orderNo ?? "");
    if (!provider || provider === "bank_transfer" || !providerTid || !orderNo) return;
    await runConfirm({ orderNo, provider, providerTid }).catch((err: unknown) => {
      // 이미 결제된 주문·다른 주문의 거래 등 — 통지는 여러 번 오고, 틀린 통지도 온다
      ctx.logger.warn(`결제 통지 처리 (${provider} ${orderNo}): ${err instanceof Error ? err.message : String(err)}`);
    });
  });

  /** 환불 (관리자) — 부분 환불 지원. 가상계좌 결제는 환불 받을 계좌가 필요하다 */
  ctx.registerRoute("POST", "/admin/payments/refund", async (req) => {
    requireAdmin(req);
    const b = req.body as { orderNo?: string; amount?: number; reason?: string;
      refund_bank?: string; refund_account_no?: string; refund_holder?: string };
    if (!b?.orderNo) throw new ShopError(400, "orderNo가 필요합니다.");
    const account = parseRefundAccount(b);
    return refundPayment(db, {
      orderNo: b.orderNo,
      amount: b.amount,
      reason: b.reason || "관리자 환불",
      actorId: req.user?.id ?? null,
      pointsPort: pointsPort(),
      ...(account ? { refundAccount: account } : {}),
    });
  });


  /** 주문의 결제 내역 (관리자) */
  ctx.registerRoute("GET", "/admin/payments/:orderNo", async (req) => {
    requireAdmin(req);
    const { rows } = await db.execute(sql`
      SELECT p.provider, p.provider_tid, p.status, p.amount, p.refunded_amount,
             p.method, p.failure_reason, p.approved_at, p.created_at
      FROM shop_payments p JOIN shop_orders o ON o.id = p.order_id
      WHERE o.order_no = ${req.params.orderNo} ORDER BY p.created_at DESC
    `);
    return { items: rows };
  });

  // ════════════════════════════════════════════════════
  //  관리자 API (선언한 리소스의 백엔드)
  // ════════════════════════════════════════════════════
  // ── 상품 ────────────────────────────────────────────
  ctx.registerRoute("GET", "/admin/products", async (req) => {
    requireAdmin(req);
    const page = Math.max(1, Number(req.query.page ?? 1));
    /*
     * 상태·분류로 좁힌다 — 상품이 수백 개면 목록을 넘기며 찾을 수 없다.
     * 분류는 uuid 이므로 모양을 검사한다(아니면 캐스팅에서 500 이 난다).
     */
    const askedStatus = String(req.query.status ?? "");
    const pStatus = askedStatus in PRODUCT_STATUS_LABEL ? askedStatus : "";
    const askedCat = String(req.query.category ?? "");
    const pCat = /^[0-9a-f-]{36}$/i.test(askedCat) ? askedCat : "";
    /*
     * 검색 — 이름과 주소(slug).
     *
     * 필터만으로는 부족하다. 상품이 수천 개면 "그 머그컵" 을 찾으려고 판매중으로
     * 좁혀도 서른 개씩 넘겨야 한다. 대소문자를 가리지 않고(ILIKE) 일부만 적어도 찾게
     * 한다 — 운영자는 전체 이름을 외우지 않는다. `%` 는 이스케이프한다(안 하면
     * 검색어 하나로 전체가 나온다).
     */
    const q = String(req.query.q ?? "").trim().slice(0, 100);
    const like = `%${q.replace(/[\\%_]/g, (c) => `\\${c}`)}%`;
    const prodWhere = sql`WHERE (${pStatus} = '' OR p.status = ${pStatus})
                            AND (${pCat} = '' OR p.category_id = nullif(${pCat}, '')::uuid)
                            AND (${q} = '' OR p.name ILIKE ${like} OR p.slug ILIKE ${like})`;
    /*
     * 목록은 **목록에 필요한 것만** 준다.
     *
     * 전에는 폼에 필요한 것까지 전부 실었다(상세 HTML·추가 이미지·옵션·관련 상품). 화면이
     * 목록 행을 그대로 수정 폼에 넣었기 때문인데, 그 대가로 응답의 76% 가 상세 HTML 이었다
     * (30건에 45KB, 사진과 표가 들어간 실제 상품이면 한 화면이 수 MB 다). 수정은 한 번에
     * 하나이므로, 그때 단건 라우트에서 받아 오면 된다.
     *
     * 편집 원본을 준다는 원칙은 그대로다 — 여기서 썸네일을 주면 저장할 때 원본 자리에
     * 썸네일이 박힌다(실제로 그랬다).
     */
    const { rows } = await db.execute(sql`
      SELECT p.id, p.slug, p.name, p.price, p.list_price, p.stock, p.status, p.image_url,
             p.summary, p.free_shipping, p.sort_order, p.sold_count,
             p.category_id, p.tax_free, p.adult_only, p.sub_interval, p.review_count, p.rating_sum
      FROM shop_products p ${prodWhere} ORDER BY p.sort_order, p.created_at DESC LIMIT 30 OFFSET ${(page - 1) * 30}
    `);
    const { rows: cnt } = await db.execute(sql`SELECT count(*) AS n FROM shop_products p ${prodWhere}`);
    return {
      items: rows.map((r) => ({
        ...r,
        rating_avg:
          Number(r.review_count) > 0
            ? Math.round((Number(r.rating_sum) / Number(r.review_count)) * 10) / 10
            : 0,
      })),
      total: Number(cnt[0]?.n ?? 0),
      page,
      pageSize: 30,
    };
  });

  /**
   * 상품 한 건 — 수정 폼이 열릴 때 받는다.
   *
   * 폼에 필요한 것을 여기서 조립한다(상세 HTML·추가 이미지·옵션·관련 상품). 목록에 싣지
   * 않는 이유는 위에 적었다. 관련 상품을 되돌려 보내지 않으면 저장할 때 지워진 것으로
   * 오해해서, 상품을 수정할 때마다 관련 상품이 날아간다.
   */
  ctx.registerRoute("GET", "/admin/products/:id", async (req) => {
    requireAdmin(req);
    const { rows } = await db.execute(sql`
      SELECT p.id, p.slug, p.name, p.price, p.list_price, p.stock, p.status, p.image_url,
             p.summary, p.description, p.free_shipping, p.sort_order, p.sold_count,
             p.shipping_fee, p.shipping_free_over, p.shipping_per_qty, p.shipping_cod, p.buy_min_qty, p.buy_max_qty,
             p.point_mode, p.point_value, p.no_coupon,
             p.category_id, p.tax_free, p.adult_only, p.sub_interval, p.images, p.review_count, p.rating_sum,
             p.info_notice,
             coalesce(
               (SELECT json_agg(json_build_object('name', o.name, 'extra_price', o.extra_price, 'stock', o.stock)
                                ORDER BY o.sort_order, o.name)
                FROM shop_product_options o WHERE o.product_id = p.id AND o.kind = 'choice'),
               '[]'
             ) AS options,
             coalesce(
               (SELECT json_agg(json_build_object('name', o.name, 'extra_price', o.extra_price, 'stock', o.stock)
                                ORDER BY o.sort_order, o.name)
                FROM shop_product_options o WHERE o.product_id = p.id AND o.kind = 'supply'),
               '[]'
             ) AS supply_options,
             coalesce(
               (SELECT string_agg(rp.slug, E'\n' ORDER BY r.sort_order, rp.name)
                FROM shop_related_products r
                JOIN shop_products rp ON rp.id = r.related_id
                WHERE r.product_id = p.id),
               ''
             ) AS related_text
      FROM shop_products p WHERE p.id = ${req.params.id}::uuid LIMIT 1
    `);
    const r = rows[0];
    if (!r) throw new ShopError(404, "상품을 찾을 수 없습니다.");
    // 관리 화면은 배열을 편집할 수 없으므로 줄바꿈 텍스트로 바꿔 보낸다
    return {
      ...r,
      images_text: Array.isArray(r.images) ? (r.images as string[]).join("\n") : "",
      options_text: formatOptions(
        (r.options ?? []) as Array<{ name: unknown; extra_price: unknown; stock: unknown }>,
      ),
      supply_options_text: formatOptions(
        (r.supply_options ?? []) as Array<{ name: unknown; extra_price: unknown; stock: unknown }>,
      ),
      rating_avg:
        Number(r.review_count) > 0
          ? Math.round((Number(r.rating_sum) / Number(r.review_count)) * 10) / 10
          : 0,
      // 상품정보 제공고시 — 품목은 고르는 칸, 항목은 "항목: 내용" 줄
      info_type: (r.info_notice as { type?: unknown } | null)?.type ?? "",
      info_text: formatInfoNotice(r.info_notice),
      images: undefined,
      options: undefined,
      supply_options: undefined,
      info_notice: undefined,
    };
  });

  /**
   * 상품 붙여넣기 등록 — 엑셀에서 복사한 표를 그대로 받는다.
   *
   * 캐시를 한 번만 비운다. 이백 줄마다 비우면 그동안 사이트가 캐시 없이 돈다.
   */
  ctx.registerRoute("POST", "/admin/products/import", async (req) => {
    requireAdmin(req);
    const result = await importProducts(db, String((req.body as { text?: unknown })?.text ?? ""));
    if (result.created || result.updated) await ctx.cache.invalidateTag("pages");
    return result;
  });

  ctx.registerRoute("POST", "/admin/products", async (req) => {
    requireAdmin(req);
    const body = req.body as Record<string, unknown>;
    const p = validateProduct(body);
    const images = parseImages(String(body.images_text ?? ""));
    const options = parseOptions(String(body.options_text ?? ""));
    const supplyOptions = parseOptions(String(body.supply_options_text ?? ""), "supply");
    const notice = parseInfoNotice(body.info_type, body.info_text);
    const mainImage = p.imageUrl ?? images[0] ?? null;
    const id = uuidv7();
    try {
      await db.execute(sql`
        INSERT INTO shop_products
          (id, slug, name, price, list_price, stock, status, image_url, thumb_url, summary, description,
           free_shipping, sort_order, images, category_id, tax_free, adult_only, sub_interval, info_notice,
           shipping_fee, shipping_free_over, shipping_per_qty, shipping_cod, buy_min_qty, buy_max_qty, point_mode, point_value, no_coupon)
        VALUES
          (${id}, ${p.slug}, ${p.name}, ${p.price}, ${p.listPrice}, ${p.stock}, ${p.status},
           ${mainImage}, ${await thumbFor(mainImage)}, ${p.summary}, ${p.description},
           ${p.freeShipping}, ${p.sortOrder}, ${JSON.stringify(images)}::jsonb,
           ${p.categoryId}::uuid, ${p.taxFree}, ${p.adultOnly}, ${p.subInterval}, ${JSON.stringify(notice)}::jsonb,
           ${p.shippingFee}, ${p.shippingFreeOver}, ${p.shippingPerQty}, ${p.shippingCod}, ${p.buyMinQty}, ${p.buyMaxQty},
           ${p.pointMode}, ${p.pointValue}, ${p.noCoupon})
      `);
    } catch (err) {
      throw slugConflict(err, "상품");
    }
    if (options.length) await syncOptions(db, id, options);
    if (supplyOptions.length) await syncOptions(db, id, supplyOptions, "supply");
    // 관련 상품은 상품이 만들어진 뒤에 붙인다 (FK 때문에 순서가 중요하다)
    await syncRelated(db, id, String(body.related_text ?? ""));
    await ctx.cache.invalidateTag("pages");
    return { id };
  });

  ctx.registerRoute("PUT", "/admin/products/:id", async (req) => {
    requireAdmin(req);
    const body = req.body as Record<string, unknown>;
    const p = validateProduct(body);
    const images = parseImages(String(body.images_text ?? ""));
    const options = parseOptions(String(body.options_text ?? ""));
    const supplyOptions = parseOptions(String(body.supply_options_text ?? ""), "supply");
    const notice = parseInfoNotice(body.info_type, body.info_text);
    const mainImage = p.imageUrl ?? images[0] ?? null;
    try {
      const { rows } = await db.execute(sql`
        UPDATE shop_products SET
          slug = ${p.slug}, name = ${p.name}, price = ${p.price}, list_price = ${p.listPrice},
          stock = ${p.stock}, status = ${p.status},
          image_url = ${mainImage}, thumb_url = ${await thumbFor(mainImage)}, summary = ${p.summary},
          description = ${p.description}, free_shipping = ${p.freeShipping}, sort_order = ${p.sortOrder},
          images = ${JSON.stringify(images)}::jsonb, category_id = ${p.categoryId}::uuid,
          tax_free = ${p.taxFree}, adult_only = ${p.adultOnly}, sub_interval = ${p.subInterval},
          info_notice = ${JSON.stringify(notice)}::jsonb,
          shipping_fee = ${p.shippingFee}, shipping_free_over = ${p.shippingFreeOver}, shipping_per_qty = ${p.shippingPerQty},
          shipping_cod = ${p.shippingCod},
          buy_min_qty = ${p.buyMinQty}, buy_max_qty = ${p.buyMaxQty},
          point_mode = ${p.pointMode}, point_value = ${p.pointValue}, no_coupon = ${p.noCoupon},
          updated_at = now()
        WHERE id = ${req.params.id}::uuid RETURNING id
      `);
      if (!rows.length) throw new ShopError(404, "상품을 찾을 수 없습니다.");
    } catch (err) {
      throw slugConflict(err, "상품");
    }
    // 옵션은 이름으로 짝지어 갱신한다 — 전부 지우면 장바구니의 옵션이 사라진다
    await syncOptions(db, req.params.id, options);
    await syncOptions(db, req.params.id, supplyOptions, "supply");
    await syncRelated(db, req.params.id, String(body.related_text ?? ""));
    await ctx.cache.invalidateTag("pages");
    return { ok: true };
  });

  ctx.registerRoute("DELETE", "/admin/products/:id", async (req) => {
    requireAdmin(req);
    // 네이버쇼핑 요약 EP 가 "내려라"(D) 를 알릴 수 있게 지운 상품의 이름·값·주소를 남긴다(30일 지난 기록은 여기서 비운다)
    await db.transaction(async (tx) => {
      await tx.execute(sql`DELETE FROM shop_ep_removed WHERE removed_at < now() - interval '30 days'`);
      await tx.execute(sql`
        INSERT INTO shop_ep_removed (product_id, slug, name, price)
        SELECT id, slug, name, price FROM shop_products WHERE id = ${req.params.id}::uuid
        ON CONFLICT (product_id) DO UPDATE SET removed_at = now()
      `);
      await tx.execute(sql`DELETE FROM shop_products WHERE id = ${req.params.id}::uuid`);
    });
    await ctx.cache.invalidateTag("pages");
    return { ok: true };
  });

  // ── 분류 ────────────────────────────────────────────
  ctx.registerRoute("GET", "/admin/categories", async (req) => {
    requireAdmin(req);
    /*
     * parent_id 까지 준다. 목록 열로는 쓰지 않지만(inList 가 아니다) 이 리소스에는
     * GET /:id 가 없어서 **수정 폼이 이 행으로 채워진다.** 빠져 있으면 상위 분류
     * 칸이 빈칸으로 열리고, 이름만 고쳐 저장해도 계층이 끊어진다 — 실제로 끊어졌다.
     */
    const { rows } = await db.execute(sql`
      SELECT id, slug, name, sort_order, is_visible, parent_id, no_coupon
      FROM shop_categories ORDER BY sort_order, name
    `);
    return { items: rows, total: rows.length };
  });

  ctx.registerRoute("POST", "/admin/categories", async (req) => {
    requireAdmin(req);
    const b = req.body as Record<string, unknown>;
    const slug = String(b.slug ?? "").trim();
    if (!SLUG_RE.test(slug)) throw new ShopError(400, "주소(slug)는 영문 소문자/숫자/하이픈만 사용합니다.");
    if (!String(b.name ?? "").trim()) throw new ShopError(400, "분류명을 입력해주세요.");
    const parentId = parseParentId(b.parent_id);
    if (parentId) await requireCategory(db, parentId);
    const id = uuidv7();
    try {
      await db.execute(sql`
        INSERT INTO shop_categories (id, slug, name, sort_order, is_visible, parent_id, no_coupon)
        VALUES (${id}, ${slug}, ${String(b.name).trim()}, ${Number(b.sort_order ?? 0)},
                ${b.is_visible !== false}, ${parentId}::uuid, ${b.no_coupon === true || b.no_coupon === "true"})
      `);
    } catch (err) {
      throw slugConflict(err, "분류");
    }
    return { id };
  });

  ctx.registerRoute("PUT", "/admin/categories/:id", async (req) => {
    requireAdmin(req);
    const b = req.body as Record<string, unknown>;
    const slug = String(b.slug ?? "").trim();
    if (!SLUG_RE.test(slug)) throw new ShopError(400, "주소(slug)는 영문 소문자/숫자/하이픈만 사용합니다.");
    const parentId = parseParentId(b.parent_id);
    // 순환을 막는다. 자기 자신이나 자기 자손을 부모로 지정하면 분류 트리를
    // 훑는 재귀 쿼리가 끝나지 않는다 (선택지 목록·분류별 리포트가 멈춘다).
    if (parentId) {
      if (parentId === req.params.id) throw new ShopError(400, "자기 자신을 상위 분류로 지정할 수 없습니다.");
      await requireCategory(db, parentId);
      const { rows: cyc } = await db.execute(sql`
        WITH RECURSIVE up AS (
          SELECT id, parent_id FROM shop_categories WHERE id = ${parentId}::uuid
          UNION ALL
          SELECT c.id, c.parent_id FROM shop_categories c JOIN up ON up.parent_id = c.id
        )
        SELECT 1 FROM up WHERE id = ${req.params.id}::uuid LIMIT 1
      `);
      if (cyc.length) throw new ShopError(400, "하위 분류를 상위 분류로 지정할 수 없습니다.");
    }
    try {
      await db.execute(sql`
        UPDATE shop_categories SET slug = ${slug}, name = ${String(b.name ?? "").trim()},
          sort_order = ${Number(b.sort_order ?? 0)}, is_visible = ${b.is_visible !== false},
          parent_id = ${parentId}::uuid, no_coupon = ${b.no_coupon === true || b.no_coupon === "true"}
        WHERE id = ${req.params.id}::uuid
      `);
    } catch (err) {
      throw slugConflict(err, "분류");
    }
    return { ok: true };
  });

  ctx.registerRoute("DELETE", "/admin/categories/:id", async (req) => {
    requireAdmin(req);
    await db.execute(sql`DELETE FROM shop_categories WHERE id = ${req.params.id}::uuid`);
    return { ok: true };
  });

  // ── 주문 ────────────────────────────────────────────
  ctx.registerRoute("GET", "/admin/orders", async (req) => {
    requireAdmin(req);
    const page = Math.max(1, Number(req.query.page ?? 1));
    /*
     * 상태로 좁힌다 — 대시보드의 "발송 대기 12건"이 `?status=paid` 로 보낸다.
     * 모르는 값은 무시한다(전체). 쿼리스트링을 그대로 SQL 에 붙이지 않는다.
     */
    const asked = String(req.query.status ?? "");
    const status = (ORDER_STATUS as readonly string[]).includes(asked) ? asked : "";
    /*
     * 검색 — 주문번호·주문자·받는 분·연락처.
     *
     * 손님이 전화로 "제 주문 어디쯤 왔나요" 라고 물을 때 운영자가 하는 일이다.
     * 검색이 없으면 상태로 좁힌 뒤 서른 건씩 넘기며 이름을 눈으로 찾는다 —
     * 그 시간에 손님은 기다린다. 연락처는 하이픈 없이 적는 사람이 많으므로
     * **숫자만 남겨서도** 맞춰 본다("01011112222" 로 찾는 운영자가 있다).
     */
    const q = String(req.query.q ?? "").trim().slice(0, 100);
    const like = `%${q.replace(/[\\%_]/g, (c) => `\\${c}`)}%`;
    const digits = q.replace(/\D/g, "");
    /*
     * 숫자로 적은 검색어는 **모양을 보고** 가른다 — 20만 건에서 재 보고 정했다.
     *
     *  - 주문번호는 앞에서부터 붙여넣는다(YYYYMMDD-NNNNNN). 그럴 때는 **주문번호만**
     *    접두사로 맞춘다 — unique 인덱스를 타서 20만 건에서 278.6ms → 0.2ms 다.
     *    이름·연락처까지 함께 훑으면(부분일치는 인덱스를 못 쓴다) 접두사로 바꿔도
     *    94ms 였다: 아무의 이름에도 "202700012345" 는 들어 있지 않으므로 헛일이다.
     *  - 연락처의 "숫자만" 비교는 행마다 정규식을 돌린다 — 가장 비싼 가지다.
     *    전화번호처럼 생겼을 때(숫자 4~11개)만 켠다. 예전에는 숫자가 하나라도
     *    있으면 켜져서, **주문번호 검색이 278.6ms → 52.8ms** 로 다섯 배 느렸다.
     */
    const looksNumeric = q !== "" && !/[^\d\s\-+()]/.test(q);
    /**
     * 주문번호처럼 생겼다 — 그러면 **주문번호만** 찾는다.
     *
     * 경계는 **열두 자리**다. 주문번호는 `YYYYMMDD-NNNNNN`(숫자 14개)이고 휴대폰은
     * 열한 개, 유선은 아홉~열 개다. 처음에 여덟 자리로 잡았더니 `010-1111-2222`(11)를
     * 주문번호로 보고 연락처 가지를 통째로 건너뛰어 **찾던 주문이 안 나왔다** —
     * 빠른 것보다 맞는 것이 먼저다.
     */
    const byOrderNo = looksNumeric && digits.length >= 12;
    const orderNoPrefix = byOrderNo ? `${q}%` : "";
    /*
     * 연락처를 **숫자만 남겨** 맞추는 가지는 행마다 정규식을 돌린다 — 20만 건에서
     * 맞는 것이 없으면 391.8ms 다. 그래서 **연락처처럼 생긴 것**에만 켠다:
     * 뒷자리 넷(2222) 또는 전체 번호(아홉~열한 자리). 그 사이(다섯~여덟 자리)는
     * 전화번호를 그렇게 적는 사람이 없고, 하이픈을 섞어 적으면(`1111-2222`)
     * 일반 부분일치가 이미 맞춘다.
     */
    const digitLike = looksNumeric && (digits.length === 4 || (digits.length >= 9 && digits.length <= 11))
      ? `%${digits}%`
      : "";
    // count 와 목록이 **같은 조건**을 써야 한다 — 다르면 "37건"이라 표시하고 20건만 보여준다.
    // 검색 조건만 따로 둔다 — 상태 탭의 건수는 "이 검색어로 각 상태에 몇 건" 이어야 한다
    const searchCond = sql`(${q} = ''
                             OR (${byOrderNo} AND o.order_no ILIKE ${orderNoPrefix})
                             OR (NOT ${byOrderNo} AND (
                                  o.order_no ILIKE ${like}
                                  OR o.orderer_name ILIKE ${like}
                                  OR o.receiver_name ILIKE ${like}
                                  OR o.orderer_phone ILIKE ${like}
                                  OR o.receiver_phone ILIKE ${like}
                                  OR (${digitLike} <> '' AND regexp_replace(o.orderer_phone, '\\D', '', 'g') ILIKE ${digitLike})
                                  OR (${digitLike} <> '' AND regexp_replace(o.receiver_phone, '\\D', '', 'g') ILIKE ${digitLike}))))`;
    const where = sql`WHERE (${status} = '' OR o.status = ${status}) AND ${searchCond}`;
    const { rows } = await db.execute(sql`
      SELECT o.id, o.order_no, o.status, o.total, o.cod_shipping_fee, o.created_at, o.orderer_name, o.tracking_no,
             o.receiver_name, o.receiver_phone, o.delivery_memo, o.payment_method,
             o.postcode || ' ' || o.address1 || ' ' || coalesce(o.address2, '') AS address_full,
             (SELECT string_agg(i.product_name || ' x' || i.quantity, ', ')
              FROM shop_order_items i WHERE i.order_id = o.id) AS items_summary
      FROM shop_orders o ${where} ORDER BY o.created_at DESC LIMIT 30 OFFSET ${(page - 1) * 30}
    `);
    const { rows: cnt } = await db.execute(sql`SELECT count(*) AS n FROM shop_orders o ${where}`);
    /*
     * 상태 탭의 건수 — 카페24 주문 목록의 "입금전 3 · 배송준비중 5 · 배송중 2".
     * 탭이 숫자를 말하지 않으면 운영자는 탭을 하나씩 눌러 봐야 일이 어디 있는지 안다.
     */
    const { rows: byStatus } = await db.execute(sql`
      SELECT o.status, count(*) AS n FROM shop_orders o WHERE ${searchCond} GROUP BY o.status
    `);
    const statusCounts = Object.fromEntries(byStatus.map((r) => [String(r.status), Number(r.n)]));
    return { items: rows, total: Number(cnt[0]?.n ?? 0), page, pageSize: 30, facets: { status: statusCounts } };
  });

  /**
   * 주문 일괄 처리 — 매일 아침 되풀이하는 두 가지.
   *
   * 상태 변경은 **한 건씩 changeOrderStatus 로** 돈다. 한 번의 UPDATE 로 묶으면 빠르지만
   * 그 함수가 하는 일(상태 전이 검사·이력 기록·재고 복원·포인트 환원)을 전부 다시 써야 하고,
   * 두 벌이 된 순간 어긋난다. 주문 목록의 한 페이지(수십 건)를 다루는 일이므로 속도보다
   * 한 가지 진실이 중요하다.
   *
   * 전이할 수 없는 주문은 **건너뛴다**. 스무 건을 골랐는데 세 건이 이미 배송완료라고 해서
   * 나머지 열일곱 건을 막으면 운영자는 무엇이 걸렸는지 찾아 지우고 다시 눌러야 한다.
   */
  ctx.registerRoute("POST", "/admin/orders/bulk", async (req) => {
    requireAdmin(req);
    const body = req.body as { action?: string; ids?: string[]; params?: Record<string, unknown> };
    const ids = Array.isArray(body.ids)
      ? body.ids.map(String).filter((x) => /^[0-9a-f-]{36}$/i.test(x)).slice(0, 500)
      : [];
    if (!ids.length) throw new ShopError(400, "선택된 주문이 없습니다.");

    /*
     * 송장번호 일괄 입력 — 택배사에서 받은 "주문번호,송장번호" 목록을 그대로 붙여넣는다.
     *
     * 발송까지 한 작업으로 묶는다: 송장을 받았다는 것은 보냈다는 뜻이고, 두 작업으로 나누면
     * 운영자가 붙여넣고 또 발송을 눌러야 한다. 송장 없이 보내는 가게를 위해 "발송 처리"는
     * 그대로 남겨 둔다.
     *
     * **선택한 주문만** 건드린다. 붙여넣은 목록에 다른 주문번호가 섞여 있어도(택배사 파일을
     * 통째로 붙이면 그렇다) 선택 밖의 주문은 손대지 않는다 — 목록에서 고른 것이 운영자의
     * 의도이고, 파일은 참고 자료다.
     */
    if (String(body.action ?? "") === "set-tracking") {
      const raw = String(body.params?.tracking ?? "");
      // 쉼표·탭·공백 무엇으로 나눠도 받는다 — 택배사마다 파일 모양이 다르다
      const pairs = new Map<string, string>();
      for (const line of raw.split(/\r?\n/)) {
        const parts = line.split(/[,\t]|\s{1,}/).map((x) => x.trim()).filter(Boolean);
        if (parts.length < 2) continue;
        pairs.set(parts[0], parts[1]);
      }
      if (!pairs.size) throw new ShopError(400, "주문번호와 송장번호를 한 줄에 하나씩 넣어주세요.");

      const { rows } = await db.execute(sql`
        SELECT id, order_no, status, tracking_no FROM shop_orders WHERE id = ANY(${pgArray(ids)}::uuid[])
      `);
      let affected = 0;
      let skipped = 0;
      for (const row of rows) {
        const tracking = pairs.get(String(row.order_no));
        if (!tracking) {
          skipped++;
          continue; // 붙여넣은 목록에 없는 주문 — 건드리지 않는다
        }
        const from = String(row.status) as OrderStatus;
        // 송장번호는 상태와 무관하게 남긴다(배송중인 주문의 송장을 고칠 수도 있다)
        const trackingChanged = String(row.tracking_no ?? "") !== String(tracking);
        await db.execute(sql`
          UPDATE shop_orders SET tracking_no = ${tracking}, updated_at = now()
          WHERE id = ${String(row.id)}::uuid
        `);
        // 이미 발송된 주문에 송장이 새로 붙으면 알린다 — 아래 전이가 없는 경로다
        if (from === "shipped" && trackingChanged) {
          void notifyOrder(String(row.id), "shipped", "trackingAdded");
        }
        if (from !== "shipped") {
          const route: OrderStatus[] = from === "paid" ? ["preparing", "shipped"] : ["shipped"];
          let probe: OrderStatus = from;
          let reachable = true;
          for (const step of route) {
            if (probe === step) continue;
            if (!STATUS_TRANSITIONS[probe]?.includes(step)) {
              reachable = false;
              break;
            }
            probe = step;
          }
          if (!reachable) {
            // 송장은 넣었지만 발송으로 넘길 수 없는 주문(취소·환불 등) — 처리로 세지 않는다
            skipped++;
            continue;
          }
          let current: OrderStatus = from;
          for (const step of route) {
            if (current === step) continue;
            await changeOrderStatus(db, String(row.id), step, {
              note: `일괄 ${STATUS_LABEL[step]} (송장 ${tracking})`,
              actorId: req.user?.id ?? null,
              pointsPort: pointsPort(),
            });
            current = step;
          }
        }
        affected++;
      }
      return { ok: true, affected, skipped };
    }

    /*
     * 작업마다 **거쳐야 하는 상태를 못박는다.**
     *
     * 결제완료에서 배송중으로 가는 전이는 없다 — 준비중을 거치도록 되어 있다(상품을 챙기는
     * 단계가 실제로 있으므로 맞는 규칙이다). 그렇다고 운영자에게 "준비중으로" 와 "배송중으로"
     * 를 두 번 누르게 할 이유는 없다: 발송 처리를 눌렀다는 것은 이미 챙겼다는 뜻이므로
     * 우리가 거쳐 간다. 이력에는 사실대로 두 줄이 남는다.
     *
     * 경로를 자동으로 찾지 않는다(BFS 등). 취소·환불도 전이 가능한 상태이므로, 길을
     * 알아서 찾게 하면 어느 날 주문이 취소를 지나가게 된다.
     */
    const ROUTES: Record<string, readonly OrderStatus[]> = {
      "mark-paid": ["paid"],
      "mark-shipped": ["preparing", "shipped"],
    };
    const route = ROUTES[String(body.action ?? "")];
    if (!route) throw new ShopError(400, "알 수 없는 작업입니다.");
    const target = route[route.length - 1];

    const { rows } = await db.execute(sql`
      SELECT id, status FROM shop_orders WHERE id = ANY(${pgArray(ids)}::uuid[])
    `);
    let affected = 0;
    let skipped = 0;
    for (const row of rows) {
      const from = String(row.status) as OrderStatus;
      // 이미 목표 상태면 성공으로 센다 (멱등 — 두 번 눌러도 "0건 처리"라고 하지 않는다)
      if (from === target) {
        affected++;
        continue;
      }
      /*
       * 끝까지 갈 수 있는지 **먼저** 확인한다. 중간에 막히면 그 주문은 준비중에 남고,
       * 운영자는 목록에서 "발송 처리했는데 왜 준비중이지"를 만난다 — 반쯤 처리된 상태가
       * 가장 나쁘다.
       */
      let probe = from;
      let reachable = true;
      for (const step of route) {
        if (probe === step) continue;
        if (!STATUS_TRANSITIONS[probe]?.includes(step)) {
          reachable = false;
          break;
        }
        probe = step;
      }
      if (!reachable) {
        skipped++;
        continue;
      }
      let current = from;
      for (const step of route) {
        if (current === step) continue;
        await changeOrderStatus(db, String(row.id), step, {
          note: `일괄 ${STATUS_LABEL[step]}`,
          actorId: req.user?.id ?? null,
          pointsPort: pointsPort(),
        });
        current = step;
      }
      affected++;
    }
    return { ok: true, affected, skipped };
  });

  ctx.registerRoute("PUT", "/admin/orders/:id", async (req) => {
    requireAdmin(req);
    const b = req.body as {
      status?: string; tracking_no?: string; note?: string;
      refund_bank?: string; refund_account_no?: string; refund_holder?: string;
    };
    /*
     * 결제된 주문을 "취소" 나 "환불" 로 바꾸면 **돈을 먼저 돌려준다.**
     *
     * 전에는 상태만 바꿨다 — 카드로 결제된 주문을 운영자가 취소해도 PG 취소가 한 번도 나가지 않았고
     * (결제 기록은 paid 그대로), "환불" 로 바꾸면 손님에게 "환불이 완료되었습니다" 가 나갔는데 실제
     * 환불액은 0원이었다. 관리 화면의 상태 칸에서 고르는 흔한 동작이다.
     *
     * 전이가 허용되는지 **먼저** 본다 — 환불이 나간 뒤 상태 전이가 거절되면 돈과 기록이 어긋난다.
     * 환불이 실패하면 상태를 바꾸지 않는다. 결제 기록이 없는 결제완료(옮겨 온 주문 등)는 돌려줄
     * 곳이 없으므로 지금처럼 상태만 바꾼다.
     */
    if (b.status === "cancelled" || b.status === "refunded") {
      const { rows: live } = await db.execute(sql`
        SELECT o.order_no, o.status FROM shop_orders o
        WHERE o.id = ${req.params.id}::uuid
          AND EXISTS (SELECT 1 FROM shop_payments p WHERE p.order_id = o.id AND p.status IN ('paid', 'partial_refunded'))
        LIMIT 1
      `);
      if (live[0]) {
        const from = String(live[0].status) as OrderStatus;
        if (!STATUS_TRANSITIONS[from]?.includes(b.status as OrderStatus)) {
          // 허용되지 않은 전이의 안내는 상태 머신이 한다(화면의 말로, 다음 선택지까지)
          await changeOrderStatus(db, req.params.id, b.status as OrderStatus, { actorId: req.user?.id ?? null });
        }
        const account = parseRefundAccount(b);
        const r = await refundPayment(db, {
          orderNo: String(live[0].order_no),
          reason: b.note?.trim() || (b.status === "cancelled" ? "관리자 취소" : "관리자 환불"),
          actorId: req.user?.id ?? null,
          pointsPort: pointsPort(),
          finalStatus: b.status,
          ...(account ? { refundAccount: account } : {}),
        });
        return { ok: true, refunded: r.refundedNow };
      }
    }
    if (b.status) {
      await changeOrderStatus(db, req.params.id, b.status as OrderStatus, {
        note: b.note || undefined,
        actorId: req.user?.id ?? null,
        trackingNo: b.tracking_no || null,
        pointsPort: pointsPort(),
      });
    } else if (b.tracking_no !== undefined) {
      /*
       * 송장이 **나중에** 붙는 흐름을 손님에게 알린다.
       *
       * 한국 쇼핑몰의 실제 운영이 그렇다: 오전에 택배사에 넘기고 발송 처리,
       * 송장은 저녁에 일괄 등록. 그러면 손님이 받은 발송 메일에는 송장이 없고,
       * 나중에 붙인 송장은 아무것도 알리지 않았다 — 손님은 주문 조회를 계속
       * 새로고침하거나 문의한다.
       *
       * 값이 실제로 달라질 때만 보낸다. 같은 값을 다시 저장하는 것(목록을 통째로
       * 다시 붙여넣는 일이 흔하다)은 알림이 아니다.
       */
      const { rows: before } = await db.execute(sql`
        SELECT tracking_no, status FROM shop_orders WHERE id = ${req.params.id}::uuid LIMIT 1
      `);
      const changed = String(before[0]?.tracking_no ?? "") !== String(b.tracking_no ?? "");
      await db.execute(sql`
        UPDATE shop_orders SET tracking_no = ${b.tracking_no}, updated_at = now()
        WHERE id = ${req.params.id}::uuid
      `);
      if (changed && b.tracking_no && before[0]?.status === "shipped") {
        void notifyOrder(req.params.id, "shipped", "trackingAdded");
      }
    }
    return { ok: true };
  });

  // ── 쿠폰 ────────────────────────────────────────────
  ctx.registerRoute("GET", "/admin/coupons", async (req) => {
    requireAdmin(req);
    /*
     * 쪽나눔과 검색.
     *
     * 전에는 `LIMIT 100` 에 `total` 로 그 개수를 돌려줬다 — 쿠폰이 백 개를 넘으면
     * **101번째부터는 화면에서 닿을 수 없고**, 화면은 "100건" 이라고 적어 그 사실조차
     * 숨겼다. 생일 쿠폰이 매일 자동 발급되는 사이트에서는 금방 넘는 숫자다.
     */
    const page = Math.max(1, Number(req.query.page ?? 1));
    const q = String(req.query.q ?? "").trim().slice(0, 100);
    const like = `%${q.replace(/[\\%_]/g, (c) => `\\${c}`)}%`;
    const cWhere = sql`WHERE (${q} = '' OR code ILIKE ${like} OR name ILIKE ${like})`;
    const { rows } = await db.execute(sql`
      SELECT id, code, name, discount_type, discount_value, min_amount, max_discount,
             usage_limit, used_count, is_active,
             per_user_limit, first_purchase_only, grade_id, requires_issue, birthday_auto,
             zone_listed, zone_point, zone_limit, target_type,
             target_product_id, target_category_id,
             (SELECT count(*) FROM shop_user_coupons uc WHERE uc.coupon_id = shop_coupons.id) AS issued_count,
             -- 폼의 날짜 칸은 사이트 시간대의 날짜를 받는다(UTC 로 자르면 한국 시간 오전 9시 전에 하루가 어긋난다)
             to_char(starts_at AT TIME ZONE ${SITE_TZ}, 'YYYY-MM-DD') AS starts_at,
             to_char(ends_at AT TIME ZONE ${SITE_TZ}, 'YYYY-MM-DD') AS ends_at
      FROM shop_coupons ${cWhere} ORDER BY created_at DESC LIMIT 30 OFFSET ${(page - 1) * 30}
    `);
    const { rows: cnt } = await db.execute(sql`SELECT count(*) AS n FROM shop_coupons ${cWhere}`);
    return { items: rows, total: Number(cnt[0]?.n ?? 0), page, pageSize: 30 };
  });

  ctx.registerRoute("POST", "/admin/coupons", async (req) => {
    requireAdmin(req);
    const c = validateCoupon(req.body as Record<string, unknown>);
    await assertCouponTargetAllowed(db, c);
    const id = uuidv7();
    try {
      await db.execute(sql`
        INSERT INTO shop_coupons
          (id, code, name, discount_type, discount_value, min_amount, max_discount, usage_limit,
           is_active, per_user_limit, first_purchase_only, grade_id, requires_issue, birthday_auto,
           starts_at, ends_at, zone_listed, zone_point, zone_limit,
           target_type, target_product_id, target_category_id)
        VALUES (${id}, ${c.code}, ${c.name}, ${c.type}, ${c.value}, ${c.minAmount}, ${c.maxDiscount},
                ${c.usageLimit}, ${c.isActive},
                ${c.perUserLimit}, ${c.firstPurchaseOnly}, ${c.gradeId}::uuid, ${c.requiresIssue},
                ${c.birthdayAuto}, ${dayStart(c.startsOn)}, ${dayEnd(c.endsOn)},
                ${c.zoneListed}, ${c.zonePoint}, ${c.zoneLimit},
                ${c.targetType}, ${c.targetProductId}::uuid, ${c.targetCategoryId}::uuid)
      `);
    } catch (err) {
      if (isUniqueViolation(err, "shop_coupons_code")) {
        throw new ShopError(409, t("err.couponCodeTaken", { code: c.code }));
      }
      throw err;
    }
    return { id };
  });

  ctx.registerRoute("PUT", "/admin/coupons/:id", async (req) => {
    requireAdmin(req);
    const c = validateCoupon(req.body as Record<string, unknown>);
    await assertCouponTargetAllowed(db, c);
    await db.execute(sql`
      UPDATE shop_coupons SET code = ${c.code}, name = ${c.name}, discount_type = ${c.type},
        discount_value = ${c.value}, min_amount = ${c.minAmount}, max_discount = ${c.maxDiscount},
        usage_limit = ${c.usageLimit}, is_active = ${c.isActive},
        per_user_limit = ${c.perUserLimit}, first_purchase_only = ${c.firstPurchaseOnly},
        grade_id = ${c.gradeId}::uuid, requires_issue = ${c.requiresIssue},
        birthday_auto = ${c.birthdayAuto},
        starts_at = ${dayStart(c.startsOn)}, ends_at = ${dayEnd(c.endsOn)},
        zone_listed = ${c.zoneListed}, zone_point = ${c.zonePoint}, zone_limit = ${c.zoneLimit},
        target_type = ${c.targetType},
        target_product_id = ${c.targetProductId}::uuid, target_category_id = ${c.targetCategoryId}::uuid
      WHERE id = ${req.params.id}::uuid
    `);
    return { ok: true };
  });

  ctx.registerRoute("DELETE", "/admin/coupons/:id", async (req) => {
    requireAdmin(req);
    await db.execute(sql`DELETE FROM shop_coupons WHERE id = ${req.params.id}::uuid`);
    return { ok: true };
  });

  // ── 매출 통계 ───────────────────────────────────────
  //
  // 여기에 두 가지 버그가 있었다:
  //   1. sum(total) 이라 **부분 환불을 빼지 않았다.** 주문 상태가 cancelled 로
  //      바뀌는 것은 전체 취소뿐이어서, 두 개 중 하나를 반품한 주문은 전액이
  //      매출로 남았다.
  //   2. created_at 기준이고 서버 시간대라, 한국에서 1일 오전 9시 이전 결제가
  //      전달 매출로 잡혔다.
  // 이제 결제일(paid_at) · 사이트 시간대 · 환불 차감으로 센다 (reports.ts).
  ctx.registerRoute("GET", "/admin/stats", async (req) => {
    requireAdmin(req);
    const { rows } = await db.execute(sql`
      SELECT
        count(*) FILTER (WHERE o.status = 'pending')                     AS pending_orders,
        count(*) FILTER (WHERE o.status NOT IN ('cancelled','refunded')) AS valid_orders,
        coalesce(sum(o.total - coalesce(r.refunded, 0))
                 FILTER (WHERE o.paid_at IS NOT NULL), 0)               AS revenue,
        coalesce(sum(o.total - coalesce(r.refunded, 0))
                 FILTER (WHERE o.paid_at IS NOT NULL
                   AND o.paid_at >= (date_trunc('month', now() AT TIME ZONE ${SITE_TZ})
                                     AT TIME ZONE ${SITE_TZ})), 0)      AS revenue_this_month
      FROM shop_orders o
      ${orderRefundsJoin}
    `);
    const { rows: low } = await db.execute(sql`
      SELECT name, stock FROM shop_products
      WHERE status = 'selling' AND stock IS NOT NULL AND stock <= 5 ORDER BY stock LIMIT 10
    `);
    return { ...rows[0], timezone: SITE_TZ, lowStock: low };
  });

  // ── 판매 리포트 ─────────────────────────────────────
  //
  // 기간·상품·분류. 정의(무엇을 매출로 세는가)와 시간대 처리는 reports.ts
  // 주석에 적어 두었다. CSV 는 운영자가 결국 엑셀에서 보기 때문에 필요하다.

  /** 엑셀에서 열리는 CSV 첨부 응답 */
  const csvReply = (
    name: string,
    headers: string[],
    rows: Array<Array<string | number | null>>,
  ) =>
    rawResponse(toCsv(headers, rows), "text/csv; charset=utf-8", {
      headers: { "content-disposition": `attachment; filename="${name}.csv"` },
    });

  /**
   * 분류 선택지 — 상품 등록 화면의 `category_id` 필드가 읽는다.
   *
   * 계층을 공백으로 들여써서 보여준다. 평면 목록으로 주면 "상의"가
   * 의류 아래인지 잡화 아래인지 알 수 없다.
   */
  ctx.registerRoute("GET", "/admin/options/categories", async (req) => {
    requireAdmin(req);
    const { rows } = await db.execute(sql`
      WITH RECURSIVE tree AS (
        -- path 를 text 로 캐스팅한다. 재귀 CTE 의 컬럼 타입은 **비재귀 항에서
        -- 결정되므로**, name(varchar 200) 으로 두면 재귀 항의 concat 결과(text)와
        -- 타입이 달라 "has type character varying(200) ... but type text overall"
        -- 로 실패한다.
        SELECT id, name, parent_id, 0 AS depth, name::text AS path
        FROM shop_categories WHERE parent_id IS NULL
        UNION ALL
        SELECT c.id, c.name, c.parent_id, t.depth + 1, t.path || ' > ' || c.name
        FROM shop_categories c JOIN tree t ON c.parent_id = t.id
      )
      SELECT id, name, depth FROM tree ORDER BY path
    `);
    return rows.map((r) => ({
      value: String(r.id),
      label: `${"\u00a0\u00a0".repeat(Number(r.depth))}${String(r.name)}`,
    }));
  });

  /** 리포트 종류와 파라미터 안내 — 화면이 폼을 만드는 데 쓴다 */
  ctx.registerRoute("GET", "/admin/reports", async (req) => {
    requireAdmin(req);
    return {
      timezone: SITE_TZ,
      basis: "결제일(paid_at) 기준입니다. 미결제 주문은 매출에 넣지 않습니다.",
      netFormula: "순매출 = 받은 돈 − 완료된 반품의 환불액",
      note: "신청만 하고 아직 입고되지 않은 반품은 차감하지 않습니다 — 실제로 나간 돈이 아닙니다.",
      reports: [
        { code: "sales", label: "기간별", params: ["from", "to", "groupBy(day|week|month)", "format=csv"] },
        { code: "products", label: "상품별", params: ["from", "to", "sort(net|qty|orders)", "limit", "format=csv"] },
        { code: "categories", label: "분류별", params: ["from", "to", "rollup(true=최상위로 합침)", "format=csv"] },
        { code: "summary", label: "요약 (직전 동일 기간 대비)", params: ["from", "to"] },
      ],
    };
  });

  ctx.registerRoute("GET", "/admin/reports/sales", async (req) => {
    requireAdmin(req);
    const period = parsePeriod(req.query);
    const groupBy = parseGroupBy(req.query.groupBy);
    const result = await salesByPeriod(db, { period, groupBy });
    if (String(req.query.format ?? "") === "csv") {
      return csvReply(
        `sales-${period.from}_${period.to}`,
        ["기간", "주문수", "총매출", "할인", "배송비", "환불", "순매출"],
        result.buckets.map((b) => [b.bucket, b.orders, b.gross, b.discount, b.shipping, b.refunded, b.net]),
      );
    }
    return result;
  });

  ctx.registerRoute("GET", "/admin/reports/products", async (req) => {
    requireAdmin(req);
    const period = parsePeriod(req.query);
    const result = await salesByProduct(db, {
      period,
      sort: req.query.sort as string | undefined,
      limit: Number(req.query.limit ?? 50),
    });
    if (String(req.query.format ?? "") === "csv") {
      return csvReply(
        `products-${period.from}_${period.to}`,
        ["상품명", "분류", "판매수량", "취소수량", "주문수", "총매출", "할인", "환불", "순매출"],
        result.products.map((p) => [
          p.productName, p.categoryName, p.qty, p.cancelledQty,
          p.orders, p.gross, p.discount, p.refunded, p.net,
        ]),
      );
    }
    return result;
  });

  ctx.registerRoute("GET", "/admin/reports/categories", async (req) => {
    requireAdmin(req);
    const period = parsePeriod(req.query);
    const result = await salesByCategory(db, {
      period,
      rollup: String(req.query.rollup ?? "") === "true",
    });
    if (String(req.query.format ?? "") === "csv") {
      return csvReply(
        `categories-${period.from}_${period.to}`,
        ["분류", "판매수량", "주문수", "총매출", "환불", "순매출"],
        result.categories.map((c) => [c.categoryName, c.qty, c.orders, c.gross, c.refunded, c.net]),
      );
    }
    return result;
  });

  /*
   * 관리자 → 통계 → 매출 통계 화면 (kind: "report"). 위의 리포트들을 화면 모양으로 옮겨 담는다 —
   * 새로 세지 않는다(report-view.ts).
   */
  ctx.registerRoute("GET", "/admin/reports/view", async (req) => {
    requireAdmin(req);
    return await buildReport(db, req.query, ctx.t);
  });

  ctx.registerRoute("GET", "/admin/reports/summary", async (req) => {
    requireAdmin(req);
    return await salesSummary(db, { period: parsePeriod(req.query) });
  });

  // ════════════════════════════════════════════════════
  //  회원 등급 — 구매 실적에 따른 혜택 (권한이 아니다)
  // ════════════════════════════════════════════════════

  ctx.registerRoute("GET", "/grades", async () => {
    // 공개 — "얼마 사면 어떤 혜택"은 손님에게 보여줘야 의미가 있다
    return { items: await listGrades(db), windowMonths: 3 };
  });

  ctx.registerRoute("GET", "/me/grade", async (req) => {
    if (!req.user) throw new ShopError(401, "로그인이 필요합니다.");
    return await myGrade(db, req.user.id);
  });

  ctx.registerRoute("GET", "/admin/grades", async (req) => {
    requireAdmin(req);
    // 등급별 인원도 보여준다 — 경계를 조정할 때 필요한 정보다
    const grades = await listGrades(db);
    const { rows: counts } = await db.execute(sql`
      SELECT grade_id, count(*) AS n FROM shop_user_grades GROUP BY grade_id
    `);
    const byId = new Map(counts.map((r) => [String(r.grade_id), Number(r.n)]));
    /*
     * **선언한 이름 그대로 내보낸다.** 이 목록은 listGrades() 의 카멜(minAmount·
     * discountRate)을 그대로 흘려보내고 있었는데, 관리 리소스 선언의 칸 이름은
     * min_amount·discount_rate 다. 이 리소스에는 GET /:id 가 없으므로 수정 폼은
     * 목록 행으로 채워지고, 이름이 다르면 그 칸은 **빈칸으로** 열린다. 그 상태로
     * 저장하면 기준 금액과 할인율이 0이 된다 — 이름만 고쳤을 뿐인데 전 회원이
     * 최고 등급 조건(0원)을 충족하게 된다. 실제로 그렇게 지워졌다.
     */
    return {
      items: grades.map((g) => ({
        id: g.id,
        name: g.name,
        min_amount: g.minAmount,
        discount_rate: g.discountRate,
        description: g.description,
        members: byId.get(g.id) ?? 0,
      })),
    };
  });

  ctx.registerRoute("POST", "/admin/grades", async (req) => {
    requireAdmin(req);
    return await createGrade(db, req.body as Record<string, unknown>);
  });

  ctx.registerRoute("PUT", "/admin/grades/:id", async (req) => {
    requireAdmin(req);
    return await updateGrade(db, req.params.id, req.body as Record<string, unknown>);
  });

  ctx.registerRoute("DELETE", "/admin/grades/:id", async (req) => {
    requireAdmin(req);
    return await deleteGrade(db, req.params.id);
  });

  /*
   * 주기 작업은 클러스터에서 **한 번에 하나만** 돈다.
   *
   * 큐는 "한 워커가 집는다" 까지만 보장한다. 같은 작업이 두 개 예약돼 있거나
   * (부팅할 때마다 사슬의 첫 작업을 다시 심는다), 관리자의 "지금 실행" 이 주기
   * 작업과 겹치거나, 서버가 두 대면 둘 다 돈다. 정기결제에서 그 겹침은 **카드는
   * 긁혔는데 주문은 취소되고 환불도 없는** 결과를 냈다 — 늦게 온 쪽이 PG 의
   * "처리 중" 응답을 실패로 읽고 그 회차 주문을 취소했다(subscriptions.ts).
   *
   * 돌려받는 null 은 "다른 곳에서 이미 돌고 있다" 이다. 주기 작업은 조용히
   * 건너뛰고(다음 차례에 돈다), 관리자 버튼은 그렇다고 말한다.
   */
  const exclusive = <T>(job: string, fn: () => Promise<T>) =>
    ctx.lock.withLock(`brick-shop:${job}`, fn);

  /** 지금 재계산 — 등급을 만들거나 경계를 바꾼 직후 확인하는 데 쓴다 */
  ctx.registerRoute("POST", "/admin/grades/recompute", async (req) => {
    requireAdmin(req);
    const result = await exclusive("grades", () => recomputeGrades(db));
    if (!result) throw new ShopError(409, "등급 재계산이 이미 진행 중입니다. 끝난 뒤 다시 시도하세요.");
    return result;
  });

  // 주기 재계산 — 재입고 스윕과 같은 자기 재예약 방식 (ADR-64).
  // 등급은 실시간일 필요가 없다: "이번 기간의 내 등급"으로 안내되는 값이고,
  // 주문 중에 바뀌면 장바구니와 결제 화면의 할인이 달라져 혼란스럽다.
  ctx.queue.process(GRADE_RECOMPUTE_JOB, async () => {
    const result = await exclusive("grades", () => recomputeGrades(db));
    if (result && result.assigned > 0) {
      ctx.logger.log(`회원 등급 재계산: ${result.assigned}명 배정`);
    }
    await ctx.queue.enqueue(GRADE_RECOMPUTE_JOB, {}, { delaySeconds: 21600, maxAttempts: 3, dedupeKey: GRADE_RECOMPUTE_JOB });
  });
  await ctx.queue.enqueue(GRADE_RECOMPUTE_JOB, {}, { delaySeconds: 120, maxAttempts: 3, dedupeKey: GRADE_RECOMPUTE_JOB });

  // ════════════════════════════════════════════════════
  //  기획전 — 상품을 묶어 보여주는 진열
  // ════════════════════════════════════════════════════

  ctx.registerRoute("GET", "/collections", async () => {
    return { items: await activeCollections(db) };
  }, { summary: "진행 중 기획전 목록" });

  ctx.registerRoute("GET", "/collections/:slug", async (req) => {
    const c = await viewCollection(db, req.params.slug);
    if (!c) throw new ShopError(404, "기획전을 찾을 수 없습니다.");
    return c;
  });

  ctx.registerRoute("GET", "/admin/collections", async (req) => {
    requireAdmin(req);
    return await listCollectionsAdmin(db, Number(req.query.page ?? 1));
  });
  ctx.registerRoute("POST", "/admin/collections", async (req) => {
    requireAdmin(req);
    const result = await createCollection(db, req.body as Record<string, unknown>);
    await ctx.cache.invalidateTag("pages");
    return result;
  });
  ctx.registerRoute("PUT", "/admin/collections/:id", async (req) => {
    requireAdmin(req);
    const result = await updateCollection(db, req.params.id, req.body as Record<string, unknown>);
    await ctx.cache.invalidateTag("pages");
    return result;
  });
  ctx.registerRoute("DELETE", "/admin/collections/:id", async (req) => {
    requireAdmin(req);
    const result = await deleteCollection(db, req.params.id);
    await ctx.cache.invalidateTag("pages");
    return result;
  });

  // ════════════════════════════════════════════════════
  //  쿠폰함 — 발급형 쿠폰
  // ════════════════════════════════════════════════════

  /** 내 쿠폰함 — 지급받은 쿠폰과 사용 가능 여부 */
  ctx.registerRoute("GET", "/me/coupons", async (req) => {
    if (!req.user) throw new ShopError(401, "로그인이 필요합니다.");
    const { rows } = await db.execute(sql`
      SELECT uc.id, uc.issued_at, uc.used_at, uc.used_order_no,
             c.code, c.name, c.discount_type, c.discount_value, c.min_amount,
             c.max_discount, c.ends_at, c.is_active, c.target_type, ${couponTargetNameSql} AS target_name
      FROM shop_user_coupons uc
      JOIN shop_coupons c ON c.id = uc.coupon_id
      WHERE uc.user_id = ${req.user.id}::uuid
      ORDER BY (uc.used_at IS NOT NULL), c.ends_at NULLS LAST, uc.issued_at DESC
      LIMIT 100
    `);
    const now = Date.now();
    return {
      items: rows.map((r) => {
        const expired = r.ends_at !== null && new Date(r.ends_at as Date).getTime() < now;
        return {
          id: String(r.id),
          code: String(r.code),
          name: String(r.name),
          discountType: String(r.discount_type),
          discountValue: Number(r.discount_value),
          minAmount: Number(r.min_amount),
          maxDiscount: r.max_discount === null ? null : Number(r.max_discount),
          endsAt: r.ends_at,
          // "○○ 상품에만" — 주문 전체 쿠폰이면 null
          target: couponTargetNote(r.target_type, r.target_name),
          // 상태를 계산해서 준다 — 화면이 "왜 못 쓰는지"를 보여줘야 한다
          status: r.used_at !== null ? "used" : expired ? "expired"
            : r.is_active !== true ? "inactive" : "usable",
          usedAt: r.used_at,
          usedOrderNo: r.used_order_no ? String(r.used_order_no) : null,
        };
      }),
    };
  });

  /**
   * 쿠폰 발급 (관리자) — 특정 회원들 또는 등급 전체에.
   *
   * 이미 지급된 회원은 조용히 건너뛴다(ON CONFLICT DO NOTHING) — "골드 전체에
   * 발급"을 두 번 누르면 두 장씩 가는 것이 아니라 빠진 사람만 채워져야 한다.
   */
  ctx.registerRoute("POST", "/admin/coupons/:id/issue", async (req) => {
    requireAdmin(req);
    const b = (req.body ?? {}) as { emails?: string[]; gradeId?: string; all?: boolean };

    const { rows: coupon } = await db.execute(sql`
      SELECT id, requires_issue FROM shop_coupons WHERE id = ${req.params.id}::uuid LIMIT 1
    `);
    if (!coupon[0]) throw new ShopError(404, "쿠폰을 찾을 수 없습니다.");
    // 코드형 쿠폰의 "발급"은 의미가 없다 — 코드만 알면 누구나 쓰므로,
    // 발급했다고 믿은 통제가 실제로는 없는 것이 된다
    if (coupon[0].requires_issue !== true) {
      throw new ShopError(400, "발급형 쿠폰이 아닙니다. 쿠폰 설정에서 '발급형'을 켜세요.");
    }

    let targets: string;
    if (Array.isArray(b.emails) && b.emails.length) {
      if (b.emails.length > 1000) throw new ShopError(400, "한 번에 1,000명까지 지급할 수 있습니다.");
      const list = sql.join(b.emails.map((e) => sql`${String(e).toLowerCase()}`), sql`, `);
      targets = "emails";
      const { rows } = await db.execute(sql`
        INSERT INTO shop_user_coupons (id, coupon_id, user_id)
        SELECT gen_random_uuid(), ${req.params.id}::uuid, u.id
        FROM users u
        WHERE lower(u.email) IN (${list})
          AND u.is_active = true AND u.withdrawn_at IS NULL
        ON CONFLICT (coupon_id, user_id) DO NOTHING
        RETURNING id
      `);
      return { issued: rows.length, targets };
    }
    if (b.gradeId) {
      const { rows } = await db.execute(sql`
        INSERT INTO shop_user_coupons (id, coupon_id, user_id)
        SELECT gen_random_uuid(), ${req.params.id}::uuid, ug.user_id
        FROM shop_user_grades ug
        WHERE ug.grade_id = ${String(b.gradeId)}::uuid
        ON CONFLICT (coupon_id, user_id) DO NOTHING
        RETURNING id
      `);
      return { issued: rows.length, targets: "grade" };
    }
    if (b.all === true) {
      const { rows } = await db.execute(sql`
        INSERT INTO shop_user_coupons (id, coupon_id, user_id)
        SELECT gen_random_uuid(), ${req.params.id}::uuid, u.id
        FROM users u
        WHERE u.is_active = true AND u.withdrawn_at IS NULL
        ON CONFLICT (coupon_id, user_id) DO NOTHING
        RETURNING id
      `);
      return { issued: rows.length, targets: "all" };
    }
    throw new ShopError(400, "emails, gradeId, all 중 하나를 지정해주세요.");
  });

  /**
   * 상품 선택지 — 쿠폰 폼의 "대상 상품" 이 읽는다. 이름이 같은 상품이 있을 수 있어 주소(slug)를 함께 보인다.
   * 지운 상품 · 임시저장은 빼지 않는다 — 쿠폰을 미리 만들어 두는 일이 있다.
   */
  ctx.registerRoute("GET", "/admin/options/products", async (req) => {
    requireAdmin(req);
    const { rows } = await db.execute(sql`SELECT id, name, slug FROM shop_products ORDER BY name, slug LIMIT 5000`);
    return rows.map((r) => ({ value: String(r.id), label: `${String(r.name)} (${String(r.slug)})` }));
  });

  /** 등급 선택지 — 쿠폰 폼의 grade_id 필드가 읽는다 */
  ctx.registerRoute("GET", "/admin/options/grades", async (req) => {
    requireAdmin(req);
    const grades = await listGrades(db);
    return grades.map((g) => ({
      value: g.id,
      label: `${g.name} (${won(g.minAmount)}~)`,
    }));
  });

  // ════════════════════════════════════════════════════
  //  재입고 알림
  // ════════════════════════════════════════════════════
  //
  // 품절 상품을 찾아온 손님에게 지금은 할 수 있는 것이 없다 — 그 손님은
  // 다시 오지 않고, 팔 수 있었던 것을 못 판다.

  ctx.registerRoute("POST", "/products/:slug/restock-alert", async (req) => {
    const b = (req.body ?? {}) as Record<string, unknown>;

    /*
     * 비회원에게는 캡차를 요구한다.
     *
     * 이 폼은 **아무 주소나** 받는다 — 확인 절차가 없으므로 남의 주소도 넣을 수 있고,
     * 재입고되는 순간 사이트가 그 주소들로 메일을 보낸다. 즉 스팸 발사대가 된다.
     * 중복 방지 인덱스(상품+이메일)는 같은 주소를 두 번 막을 뿐, 주소를 바꾸면
     * 얼마든지 늘어난다 — 실제로 60번 시도해 60건이 등록됐다.
     * 게시판이 이미 같은 판단을 하고 있다: 비회원은 추적 수단이 IP뿐이다.
     */
    if (!req.user && ctx.captcha.enabled) {
      const passed = await ctx.captcha.verify(
        String(b.captchaToken ?? ""), String(b.captchaAnswer ?? ""),
      );
      if (!passed) {
        throw new ShopError(400, "자동입력 방지 문자가 올바르지 않습니다. 다시 시도해주세요.", "captchaAnswer");
      }
    }

    /*
     * 캡차를 푼 뒤에도 한 IP 가 무한히 등록하지는 못하게 한다 (시간당 20건).
     *
     * 숫자는 회원가입과 같게 뒀다. 5회 같은 좁은 값은 사무실·학교·카페처럼 NAT
     * 뒤에 여러 사람이 있는 곳에서 정상 사용자를 막는다 — 로그인에서 이미 같은
     * 문제를 겪고 고쳤다.
     *
     * **성공한 등록만 센다.** 품절이 아니거나 옵션을 안 고른 요청은 아무것도
     * 남기지 않으므로 스팸이 아니다. 그것까지 세면 손님이 몇 번 잘못 눌렀다고
     * 정작 신청을 못 하게 된다.
     */
    const rlKey = `restock-ip:${req.ip}`;
    const used = (await ctx.cache.get<number>(rlKey)) ?? 0;
    if (used >= 20) {
      throw new ShopError(429, "재입고 알림 신청이 너무 많습니다. 잠시 후 다시 시도해주세요.");
    }

    const result = await requestRestockAlert(db, {
      productSlug: req.params.slug,
      optionId: b.optionId ? String(b.optionId) : null,
      email: b.email ? String(b.email) : undefined,
      user: req.user ? { id: req.user.id, email: req.user.email } : null,
      ip: req.ip,
    });
    await ctx.cache.set(rlKey, used + 1, 60 * 60);

    return {
      ...result,
      // 주소를 그대로 되돌려주지 않는다 — 남의 주소로 신청했는지 확인하는
      // 수단이 되면 안 된다
      email: maskEmail(result.email),
      notice: "재입고되면 1회 알려드립니다. 광고 메일이 아닙니다.",
    };
  });

  /** 내 신청 목록 */
  ctx.registerRoute("GET", "/me/restock-alerts", async (req) => {
    if (!req.user) throw new ShopError(401, "로그인이 필요합니다.");
    return await listMyRestockAlerts(db, req.user.id);
  });

  /** 해지 — 로그인 없이 토큰으로 (비회원도 신청할 수 있다) */
  ctx.registerRoute("POST", "/restock-alerts/cancel/:token", async (req) => {
    await cancelRestockAlert(db, req.params.token);
    return { ok: true, message: "재입고 알림이 해지되었습니다." };
  });

  /** 어떤 상품을 기다리는 사람이 많은지 — 재입고 우선순위의 근거 */
  ctx.registerRoute("GET", "/admin/restock-demand", async (req) => {
    requireAdmin(req);
    return await listRestockDemand(db, { page: Number(req.query.page ?? 1) });
  });

  /**
   * 재입고 스윕을 지금 돌린다 (관리자).
   *
   * 정기 스윕을 기다리지 않고 확인하고 싶을 때 쓴다. 재입고 직후 운영자가
   * "알림이 갔나"를 확인할 방법이 없으면 불안해서 수동으로 메일을 보낸다.
   */
  ctx.registerRoute("POST", "/admin/restock-sweep", async (req) => {
    requireAdmin(req);
    const result = await runRestockSweep();
    if (!result) throw new ShopError(409, "재입고 알림 발송이 이미 진행 중입니다. 끝난 뒤 다시 시도하세요.");
    return result;
  });

  /**
   * 재입고 스윕.
   *
   * 재고가 오르는 지점이 여러 곳(반품·취소·관리자 수정·이전 도구)이라
   * 각각에 알림을 붙이면 반드시 하나를 빠뜨린다. 주기적으로 "대기자가 있는데
   * 재고가 있는 조합"을 찾으면 경로와 무관하게 잡힌다 (restock.ts).
   */
  const runRestockSweep = () => exclusive("restock", restockSweepOnce);
  // 겹쳐 돌면 같은 대기자에게 알림 메일이 두 번 간다 — 위의 exclusive 로만 부른다
  async function restockSweepOnce(): Promise<{ groups: number; sent: number; failed: number }> {
    const targets = await sweepRestock(db);
    if (!targets.length) return { groups: 0, sent: 0, failed: 0 };

    const siteName = await ctx.site.name();
    let sent = 0;
    let failed = 0;
    for (const t of targets) {
      const result = await sendRestockNotifications(db, {
        productId: t.productId,
        optionId: t.optionId,
        siteUrl: ctx.site.url,
        siteName,
        // 메일과 알림함 두 곳으로 (기다리던 사람에게 가장 중요한 알림이다)
        send: (msg) =>
          ctx.notify({
            userId: msg.userId,
            email: msg.to,
            kind: "shop.restock",
            title: msg.subject,
            body: msg.text,
            url: msg.url,
          }).then(() => true),
        log: (m) => ctx.logger.warn(m),
      });
      sent += result.sent;
      failed += result.failed;
    }
    return { groups: targets.length, sent, failed };
  }

  // 큐 워커가 스윕을 돌리고 **스스로 다시 예약한다.**
  //
  // 큐에는 반복 실행 기능이 없다. setInterval 을 쓰면 플러그인을 비활성화해도
  // 계속 돌고, 서버가 여러 대면 모두가 돌아서 같은 일을 중복한다.
  // 큐를 쓰면 잡이 한 워커에서만 실행된다.
  ctx.queue.process(RESTOCK_QUEUE_JOB, async () => {
    const result = await runRestockSweep();
    if (result && (result.sent > 0 || result.failed > 0)) {
      ctx.logger.log(`재입고 알림: ${result.sent}건 발송, ${result.failed}건 실패`);
    }
    // 다음 스윕을 예약한다. 실패하면 큐가 재시도하고(3회), 워커가 중단되면
    // 임대가 끊긴 뒤 다른 워커가 되찾는다. 그래도 사슬이 끊기면 다음 부팅이
    // 아래에서 다시 씨를 뿌린다 — 정기 작업은 멈춘 것이 보이지 않기 때문이다.
    await ctx.queue.enqueue(RESTOCK_QUEUE_JOB, {}, { delaySeconds: 300, maxAttempts: 3, dedupeKey: RESTOCK_QUEUE_JOB });
  });
  // 활성화 직후 한 번 예약한다. 이미 대기 중인 것이 있으면 dedupeKey 가 새로 넣지
  // 않는다 — 전에는 부팅할 때마다 사슬이 하나씩 늘어 같은 일을 되풀이했다.
  await ctx.queue.enqueue(RESTOCK_QUEUE_JOB, {}, { delaySeconds: 60, maxAttempts: 3, dedupeKey: RESTOCK_QUEUE_JOB });

  // ── 미결제 주문 정리 (unpaid.ts) ────────────────────
  // 결제창을 닫은 주문과 입금하지 않은 무통장 주문이 재고를 영원히 붙잡지 않게 한다.
  // 주기 작업의 규칙은 docs/plugin-development.md "주기 작업" 그대로다.
  const UNPAID_JOB = "shop.orders.unpaid";
  const runUnpaidSweep = () =>
    exclusive("unpaid", async () => cancelUnpaidOrders(db, await settings(), pointsPort()));
  ctx.registerRoute("POST", "/admin/orders/unpaid-sweep", async (req) => {
    requireAdmin(req);
    const result = await runUnpaidSweep();
    if (!result) throw new ShopError(409, "미결제 주문 정리가 이미 진행 중입니다. 끝난 뒤 다시 시도하세요.");
    return result;
  });
  ctx.queue.process(UNPAID_JOB, async () => {
    const result = await runUnpaidSweep();
    if (result && result.cancelled > 0) {
      ctx.logger.log(`미결제 주문 자동 취소: ${result.cancelled}건 (${result.orderNos.join(", ")})`);
    }
    await ctx.queue.enqueue(UNPAID_JOB, {}, { delaySeconds: 300, maxAttempts: 3, dedupeKey: UNPAID_JOB });
  });
  await ctx.queue.enqueue(UNPAID_JOB, {}, { delaySeconds: 120, maxAttempts: 3, dedupeKey: UNPAID_JOB });

  // ════════════════════════════════════════════════════
  //  정기결제 — 카드는 PG 에, 해지는 한 클릭에 (subscriptions.ts)
  // ════════════════════════════════════════════════════

  const requireMember = (req: { user?: { id: string } | null }): string => {
    if (!req.user) throw new ShopError(401, "로그인이 필요합니다.");
    return req.user.id;
  };

  // ── 배송지 ──────────────────────────────────────────
  //
  // 주문할 때마다 주소를 다시 적지 않게 한다. 주문에는 주소를 **복사해** 두므로
  // (shop_orders), 배송지를 고치거나 지워도 지난 주문의 배송지는 그대로다.
  ctx.registerRoute("GET", "/me/addresses", async (req) => {
    const userId = requireMember(req);
    return { items: await listAddresses(db, userId) };
  });

  ctx.registerRoute("POST", "/me/addresses", async (req) => {
    const userId = requireMember(req);
    return await addAddress(db, userId, req.body as AddressInput);
  });

  ctx.registerRoute("PUT", "/me/addresses/:id", async (req) => {
    const userId = requireMember(req);
    return await updateAddress(db, userId, req.params.id, req.body as AddressInput);
  });

  ctx.registerRoute("DELETE", "/me/addresses/:id", async (req) => {
    const userId = requireMember(req);
    return await removeAddress(db, userId, req.params.id);
  });

  /**
   * 주문한 주소를 배송지로 남긴다 — 주문서의 "이 주소 저장" 이 부른다.
   *
   * 주문 생성과 **분리한다.** 주소 저장이 실패한다고 주문이 실패하면 안 되고,
   * 반대로 주문 경로에 끼워 넣으면 그 트랜잭션이 하는 일이 하나 더 늘어난다.
   */
  ctx.registerRoute("POST", "/me/addresses/remember", async (req) => {
    const userId = requireMember(req);
    return await rememberAddress(db, userId, req.body as AddressInput);
  });

  ctx.registerRoute("POST", "/me/addresses/:id/default", async (req) => {
    const userId = requireMember(req);
    return await setDefaultAddress(db, userId, req.params.id);
  });

  /** 정기결제를 지원하는 결제수단 (카드 등록 화면이 조회) */
  ctx.registerRoute("GET", "/billing/providers", async () => {
    return { providers: await listBillingProviders() };
  });

  /**
   * 카드 등록 준비 — PG 위젯에 넘길 고객 식별자를 준다. 회원마다 하나를 만들어 기억하고, 등록할 때
   * 그 값인지 대조한다(subscriptions.ts 의 issueBillingKey).
   * 회원 id 를 그대로 쓰지 않는다: PG 에 넘어가는 값에 내부 식별자를 싣지 않는다.
   */
  ctx.registerRoute("POST", "/me/billing-keys/prepare", async (req) => {
    const userId = requireMember(req);
    return { customerKey: await billingCustomerKey(db, userId) };
  });

  ctx.registerRoute("POST", "/me/billing-keys", async (req) => {
    const userId = requireMember(req);
    const b = req.body as Record<string, unknown>;
    return await issueBillingKey(db, {
      userId,
      provider: String(b.provider ?? ""),
      authKey: String(b.authKey ?? ""),
      customerKey: String(b.customerKey ?? ""),
    });
  });

  ctx.registerRoute("GET", "/me/billing-keys", async (req) => {
    const userId = requireMember(req);
    return { items: await listBillingKeys(db, userId) };
  });

  ctx.registerRoute("DELETE", "/me/billing-keys/:id", async (req) => {
    const userId = requireMember(req);
    return await revokeBillingKey(db, { userId, keyId: req.params.id });
  });

  /**
   * 가입 전 청구 금액 — 신청 화면이 "얼마가 빠져나가는지" 를 먼저 보여준다.
   *
   * 로그인을 요구하지 않는다: 금액은 회원마다 다르지 않기 때문이다(가입은
   * 등급 할인도 쿠폰도 얹지 않는다). 상품 상세에서 바로 금액을 보여 줄 수 있다.
   */
  ctx.registerRoute("POST", "/subscriptions/quote", async (req) => {
    const b = req.body as Record<string, unknown>;
    return await quoteSubscription(db, {
      productSlug: String(b.productSlug ?? b.product_slug ?? ""),
      quantity: b.quantity === undefined ? 1 : Number(b.quantity),
      postcode: b.postcode ? String(b.postcode) : null,
      settings: await settings(),
      isAdult: adultCheck(req.user?.id ?? null),
    });
  });

  /** 가입 — 첫 회차를 즉시 결제한다. 실패하면 가입도 없다 */
  ctx.registerRoute("POST", "/subscriptions", async (req) => {
    const userId = requireMember(req);
    const b = req.body as Record<string, unknown>;
    return await subscribe(db, {
      userId,
      productSlug: String(b.productSlug ?? b.product_slug ?? ""),
      quantity: b.quantity === undefined ? 1 : Number(b.quantity),
      billingKeyId: String(b.billingKeyId ?? b.billing_key_id ?? ""),
      orderer: (b.orderer ?? {}) as Parameters<typeof subscribe>[1]["orderer"],
      settings: await settings(),
      pointsPort: pointsPort(),
      isAdult: adultCheck(userId),
    });
  });

  ctx.registerRoute("GET", "/me/subscriptions", async (req) => {
    const userId = requireMember(req);
    return { items: await listMySubscriptions(db, userId) };
  });

  ctx.registerRoute("GET", "/me/subscriptions/:id/events", async (req) => {
    const userId = requireMember(req);
    return { items: await subscriptionEvents(db, req.params.id, userId) };
  });

  /** 해지 — 항상, 즉시, 조건 없이. 확인 절차를 여기에 쌓지 않는다 */
  ctx.registerRoute("POST", "/me/subscriptions/:id/cancel", async (req) => {
    const userId = requireMember(req);
    return await cancelSubscription(db, { id: req.params.id, userId, actor: "member" });
  });

  ctx.registerRoute("POST", "/me/subscriptions/:id/resume", async (req) => {
    const userId = requireMember(req);
    const b = req.body as Record<string, unknown>;
    return await resumeSubscription(db, {
      id: req.params.id,
      userId,
      billingKeyId: b.billingKeyId ? String(b.billingKeyId) : null,
    });
  });

  ctx.registerRoute("GET", "/admin/subscriptions", async (req) => {
    requireAdmin(req);
    return await listSubscriptionsAdmin(db, Number(req.query.page ?? 1));
  });

  /** 관리자 해지 (CS 전화 요청 등) — 삭제가 아니라 청구 중단이고, 이력은 남는다 */
  ctx.registerRoute("DELETE", "/admin/subscriptions/:id", async (req) => {
    requireAdmin(req);
    return await cancelSubscription(db, { id: req.params.id, actor: "admin" });
  });

  const runSubscriptionSweep = () => exclusive("subscription", async () => chargeDueSubscriptions(db, {
      settings: await settings(),
      pointsPort: pointsPort(),
      // 메일과 알림함 두 곳으로 — 정기배송은 회원만 하므로 알림함이 항상 닿는다
      notify: (msg) =>
        ctx.notify({
          userId: msg.userId,
          email: msg.email,
          kind: "shop.subscription",
          title: msg.subject,
          body: msg.text,
          url: "/shop/subscriptions",
        }).then(() => true),
      log: (m) => ctx.logger.warn(m),
      isAdult: async (userId) => (await ctx.identity.status(userId)).adult,
    }));

  /** 수동 스윕 (운영·테스트용) — 주기 스윕과 같은 코드를 돈다 */
  ctx.registerRoute("POST", "/admin/subscriptions/sweep", async (req) => {
    requireAdmin(req);
    const result = await runSubscriptionSweep();
    if (!result) throw new ShopError(409, "정기결제 청구가 이미 진행 중입니다. 끝난 뒤 다시 시도하세요.");
    return result;
  });

  // 회차 청구도 재입고와 같은 자기 재예약 큐 잡이다 — 플러그인을 비활성화하면
  // 함께 멈춘다(setInterval 은 못 한다). "한 번에 하나" 는 큐가 아니라 exclusive 가 지킨다.
  ctx.queue.process(SUBSCRIPTION_QUEUE_JOB, async () => {
    const result = await runSubscriptionSweep();
    if (result && result.due > 0) {
      ctx.logger.log(
        `정기결제: 대상 ${result.due} · 성공 ${result.charged} · 실패 ${result.failed} · 중지 ${result.paused}`,
      );
    }
    await ctx.queue.enqueue(SUBSCRIPTION_QUEUE_JOB, {}, { delaySeconds: 600, maxAttempts: 3, dedupeKey: SUBSCRIPTION_QUEUE_JOB });
  });
  await ctx.queue.enqueue(SUBSCRIPTION_QUEUE_JOB, {}, { delaySeconds: 90, maxAttempts: 3, dedupeKey: SUBSCRIPTION_QUEUE_JOB });

  // ── 결제완료 알림 재처리 (order-lifecycle.ts) ────────
  // 결제완료 전이 뒤 알림(구매 적립 등)은 따로 돌아서 서버가 멈추거나 구독자가 실패하면 빠진다.
  // 끝나지 않은 주문을 10분마다 다시 알린다 — 구독자는 주문번호로 멱등이라 겹쳐도 한 번만 쌓인다.
  ctx.registerRoute("POST", "/admin/orders/paid-sweep", async (req) => {
    requireAdmin(req);
    const result = await exclusive("paid-sweep", () => sweepUnannouncedPaid(lifecycleDeps));
    if (!result) throw new ShopError(409, "결제 완료 알림 재처리가 이미 진행 중입니다. 끝난 뒤 다시 시도하세요.");
    return result;
  });
  ctx.queue.process(PAID_SWEEP_QUEUE_JOB, async () => {
    const result = await exclusive("paid-sweep", () => sweepUnannouncedPaid(lifecycleDeps));
    if (result && result.found > 0) ctx.logger.log(`결제 완료 알림 재처리: 대상 ${result.found} · 성공 ${result.done} · 실패 ${result.failed}`);
    await ctx.queue.enqueue(PAID_SWEEP_QUEUE_JOB, {}, { delaySeconds: 600, maxAttempts: 3, dedupeKey: PAID_SWEEP_QUEUE_JOB });
  });
  await ctx.queue.enqueue(PAID_SWEEP_QUEUE_JOB, {}, { delaySeconds: 150, maxAttempts: 3, dedupeKey: PAID_SWEEP_QUEUE_JOB });

  // ── 생일 쿠폰 자동 지급 (birthday.ts) ────────────────
  // 지급이 멱등하므로(쿠폰당 회원당 1회) 넉넉히 자주 돌아도 안전하다 —
  // 자정 근처 한 번만 돌리려는 정밀함은 서버가 그 시각에 꺼져 있으면
  // 그날 생일자를 통째로 놓친다.
  ctx.registerRoute("POST", "/admin/coupons/birthday-sweep", async (req) => {
    requireAdmin(req);
    const result = await exclusive("birthday", () => issueBirthdayCoupons(db));
    if (!result) throw new ShopError(409, "생일 쿠폰 지급이 이미 진행 중입니다. 끝난 뒤 다시 시도하세요.");
    return result;
  });
  ctx.queue.process(BIRTHDAY_QUEUE_JOB, async () => {
    const result = await exclusive("birthday", () => issueBirthdayCoupons(db));
    if (result && result.issued > 0) ctx.logger.log(`생일 쿠폰: ${result.issued}장 지급`);
    await ctx.queue.enqueue(BIRTHDAY_QUEUE_JOB, {}, { delaySeconds: 6 * 3600, maxAttempts: 3, dedupeKey: BIRTHDAY_QUEUE_JOB });
  });
  await ctx.queue.enqueue(BIRTHDAY_QUEUE_JOB, {}, { delaySeconds: 120, maxAttempts: 3, dedupeKey: BIRTHDAY_QUEUE_JOB });

  // ════════════════════════════════════════════════════
  //  개인결제 (주문서 없는 청구)
  // ════════════════════════════════════════════════════
  //
  // 전화·상담으로 주문받고 금액만 청구한다. 결제하면 **주문을 만든다** —
  // 주문 없는 결제는 매출 집계와 세금 신고에서 빠진다 (direct-payment.ts).

  ctx.registerRoute("POST", "/admin/payment-requests", async (req) => {
    requireAdmin(req);
    const b = req.body as Record<string, unknown>;
    const result = await createPaymentRequest(db, {
      title: String(b.title ?? ""),
      description: b.description ? String(b.description) : undefined,
      amount: Number(b.amount ?? 0),
      expireDays: b.expireDays === undefined ? undefined : Number(b.expireDays),
      /*
       * **선언한 이름(customer_name…)을 먼저 읽는다.** 여기는 카멜만 읽고 있었는데
       * 관리 화면은 선언한 이름으로 보낸다 — 전화 주문을 받아 적은 "받는 분·연락처·
       * 이메일"이 저장되지 않고 사라졌다. 받는 분은 목록 열이기도 해서, 관리자는
       * 방금 적은 이름이 빈칸으로 뜨는 것을 바로 본다. 카멜도 계속 받는다(API 로
       * 직접 만들던 쪽을 깨지 않는다).
       */
      customerName: pick(b.customer_name, b.customerName),
      customerPhone: pick(b.customer_phone, b.customerPhone),
      customerEmail: pick(b.customer_email, b.customerEmail),
      memo: b.memo ? String(b.memo) : undefined,
      createdBy: req.user!.id,
    });
    return {
      ...result,
      // 손님에게 보낼 링크. 토큰이 그대로 들어가므로 관리자에게만 보인다.
      payPath: `/shop/pay/${result.token}`,
    };
  });

  ctx.registerRoute("GET", "/admin/payment-requests", async (req) => {
    requireAdmin(req);
    return await listPaymentRequests(db, {
      status: req.query.status ? String(req.query.status) : undefined,
      page: Number(req.query.page ?? 1),
    });
  });

  ctx.registerRoute("PUT", "/admin/payment-requests/:id", async (req) => {
    requireAdmin(req);
    const b = req.body as Record<string, unknown>;
    if (String(b.status ?? "") !== "cancelled") {
      throw new ShopError(400, "청구서는 취소만 할 수 있습니다. 금액을 바꾸려면 새로 청구하세요.");
    }
    return await cancelPaymentRequest(db, {
      id: req.params.id,
      reason: b.reason ? String(b.reason) : undefined,
    });
  });

  /** 손님이 보는 청구서 — 로그인 불필요 (전화 주문 손님이 회원일 이유가 없다) */
  ctx.registerRoute("GET", "/pay/:token", async (req) => {
    return await viewPaymentRequest(db, req.params.token);
  });

  /**
   * 결제 준비 — 청구서로 주문을 만든다.
   *
   * 이후 결제는 **일반 주문과 같은 경로**(`/payments/confirm`)를 쓴다.
   * 별도 경로를 만들면 금액 위조 방어를 두 번 구현해야 한다.
   */
  ctx.registerRoute("POST", "/pay/:token/prepare", async (req) => {
    const b = (req.body ?? {}) as Record<string, unknown>;
    return await prepareOrderForRequest(db, {
      token: req.params.token,
      userId: req.user?.id ?? null,
      ordererName: b.ordererName ? String(b.ordererName) : undefined,
      ordererPhone: b.ordererPhone ? String(b.ordererPhone) : undefined,
      ordererEmail: b.ordererEmail ? String(b.ordererEmail) : undefined,
    });
  });

  // ════════════════════════════════════════════════════
  //  세금 증빙 — 현금영수증 · 세금계산서 · 부가세 신고
  // ════════════════════════════════════════════════════

  /** 발급 안내 — 화면이 폼을 만들고 손님에게 설명하는 데 쓴다 */
  ctx.registerRoute("GET", "/tax/info", async () => ({
    receiptKinds: RECEIPT_KINDS.map((code) => ({ code, label: RECEIPT_KIND_LABEL[code] })),
    gateways: listCashReceiptGateways().map((g) => ({ code: g.provider, label: g.displayName })),
    notice:
      "카드 결제는 카드사가 국세청에 자동 통보하므로 현금영수증을 발급하지 않습니다. " +
      "무통장 입금 주문에 발급할 수 있습니다.",
    legalBasis: "부가가치세법 제32조의2 · 제46조",
  }));

  /** 손님이 자기 주문에 현금영수증을 신청한다 */
  ctx.registerRoute("POST", "/orders/:orderNo/cash-receipt", async (req) => {
    const b = req.body as Record<string, unknown>;
    return await requestCashReceipt(db, {
      orderNo: req.params.orderNo,
      kind: String(b.kind ?? ""),
      identifier: String(b.identifier ?? ""),
      userId: req.user?.id ?? null,
      isManager: isManager(req),
      guestToken: req.query.token ?? null,
      gateway: b.gateway ? String(b.gateway) : undefined,
      isValidBusinessNo,
    });
  });

  /** 내 주문의 발급 내역 */
  ctx.registerRoute("GET", "/orders/:orderNo/cash-receipt", async (req) => {
    const { rows } = await db.execute(sql`
      SELECT id, user_id FROM shop_orders WHERE order_no = ${req.params.orderNo} LIMIT 1
    `);
    const order = rows[0];
    // 남의 주문이 존재하는지 알려주지 않는다
    if (!order) throw new ShopError(404, "주문을 찾을 수 없습니다.");
    if (!isManager(req)) {
      if (!req.user || String(order.user_id ?? "") !== req.user.id) {
        throw new ShopError(404, "주문을 찾을 수 없습니다.");
      }
    }
    return await listCashReceipts(db, { orderId: String(order.id) });
  });

  /** 손님이 세금계산서를 요청한다 */
  ctx.registerRoute("POST", "/orders/:orderNo/tax-invoice", async (req) => {
    return await requestTaxInvoice(db, {
      orderNo: req.params.orderNo,
      userId: req.user?.id ?? null,
      isManager: isManager(req),
      guestToken: req.query.token ?? null,
      body: (req.body ?? {}) as Record<string, unknown>,
      isValidBusinessNo,
    });
  });

  ctx.registerRoute("GET", "/admin/cash-receipts", async (req) => {
    requireAdmin(req);
    return await listCashReceipts(db, {
      status: req.query.status ? String(req.query.status) : undefined,
      page: Number(req.query.page ?? 1),
    });
  });

  /** 수동 발급 완료 처리 — 운영자가 홈택스에서 발급하고 승인번호를 적는다 */
  ctx.registerRoute("PUT", "/admin/cash-receipts/:id", async (req) => {
    requireAdmin(req);
    const b = req.body as Record<string, unknown>;
    const status = String(b.status ?? "");
    if (status === "issued") {
      /*
       * **선언한 이름(approval_no·receipt_url)을 먼저 읽는다.**
       * 카멜만 읽고 있었는데 관리 화면은 선언한 이름으로 보낸다. 그래서 운영자가
       * "국세청 승인번호" 칸에 번호를 적고 저장하면 **"국세청 승인번호를
       * 입력해주세요"** 가 떴다 — 방금 적은 그 칸을 두고. 화면으로는 수동 발급을
       * 끝낼 방법이 없었고, 그 화면의 도움말은 정확히 그렇게 하라고 안내한다.
       */
      return await markCashReceiptIssued(db, {
        id: req.params.id,
        approvalNo: pick(b.approval_no, b.approvalNo) ?? "",
        receiptUrl: pick(b.receipt_url, b.receiptUrl),
      });
    }
    if (status === "cancelled") {
      return await cancelCashReceipt(db, {
        id: req.params.id,
        reason: String(b.reason ?? "운영자 취소"),
      });
    }
    throw new ShopError(400, "상태는 issued 또는 cancelled 여야 합니다.");
  });

  ctx.registerRoute("GET", "/admin/tax-invoices", async (req) => {
    requireAdmin(req);
    return await listTaxInvoices(db, {
      status: req.query.status ? String(req.query.status) : undefined,
      page: Number(req.query.page ?? 1),
    });
  });

  ctx.registerRoute("PUT", "/admin/tax-invoices/:id", async (req) => {
    requireAdmin(req);
    const b = req.body as Record<string, unknown>;
    return await updateTaxInvoice(db, {
      id: req.params.id,
      status: String(b.status ?? ""),
      // 현금영수증과 같은 이유 — 선언은 invoice_no·invoice_url 이다
      invoiceNo: pick(b.invoice_no, b.invoiceNo),
      invoiceUrl: pick(b.invoice_url, b.invoiceUrl),
      reason: b.reason ? String(b.reason) : undefined,
    });
  });

  /** 부가세 신고용 과세기간 목록 — 운영자가 날짜를 계산하지 않게 한다 */
  ctx.registerRoute("GET", "/admin/reports/vat/periods", async (req) => {
    requireAdmin(req);
    // 연도도 사이트 시간대 기준 — 새해 첫 아홉 시간 동안 작년이 기본이 되면 안 된다
    const thisYear = Number(siteToday().slice(0, 4));
    return {
      years: [thisYear, thisYear - 1, thisYear - 2],
      periods: VAT_PERIODS.map((p) => ({ code: p.code, label: p.label })),
    };
  });

  ctx.registerRoute("GET", "/admin/reports/vat", async (req) => {
    requireAdmin(req);
    const year = Math.floor(Number(req.query.year ?? siteToday().slice(0, 4)));
    const period = String(req.query.period ?? "1-full");
    const result = await vatReport(db, { year, period, timezone: SITE_TZ });
    if (String(req.query.format ?? "") === "csv") {
      return csvReply(
        `vat-${result.year}-${result.period}`,
        ["증빙 구분", "주문수", "합계", "과세분", "공급가액", "부가세", "면세금액"],
        result.groups.map((g) => [
          g.label, g.orders, g.total, g.taxable, g.supplyAmount, g.vatAmount, g.taxFreeAmount,
        ]),
      );
    }
    return result;
  });


  // ════════════════════════════════════════════════════
  //  상품 후기 · 문의 (공개)
  // ════════════════════════════════════════════════════

  /** 로그인 필수 — 후기·문의는 익명 허용하지 않는다 (구매 검증과 책임 추적) */
  const requireLogin = (req: { user: { id: string; displayName?: string } | null }) => {
    if (!req.user) throw new ShopError(401, "로그인이 필요합니다.");
    return req.user;
  };
  const isManager = (req: { user: { role: string } | null }) =>
    req.user?.role === "admin" || req.user?.role === "manager";

  ctx.registerRoute("GET", "/products/:id/reviews", async (req) => {
    const asked = String(req.query.sort ?? "");
    return await listReviews(db, {
      productId: req.params.id,
      page: Number(req.query.page ?? 1),
      viewerId: req.user?.id ?? null,
      isManager: isManager(req),
      // 모르는 값은 기본(최신순)으로 — 쿼리스트링을 그대로 믿지 않는다
      sort: (REVIEW_SORTS as readonly string[]).includes(asked) ? asked : "recent",
      photoOnly: String(req.query.photo ?? "") === "1",
    });
  });

  /** 후기 작성 가능 여부 — 화면이 폼을 보여줄지 결정하는 데 쓴다 */
  ctx.registerRoute("GET", "/products/:id/reviews/eligibility", async (req) => {
    if (!req.user) return { canWrite: false, reason: "login" };
    const orderNo = await findPurchase(db, { productId: req.params.id, userId: req.user.id });
    if (!orderNo) return { canWrite: false, reason: "not_purchased" };
    const { rows } = await db.execute(sql`
      SELECT id FROM shop_reviews
      WHERE product_id = ${req.params.id}::uuid AND user_id = ${req.user.id}::uuid LIMIT 1
    `);
    if (rows.length) return { canWrite: false, reason: "already_written", reviewId: rows[0].id };
    return { canWrite: true, reason: null };
  });

  /**
   * 후기 사진 업로드 — 후기를 쓸 자격이 있는 사람만(구매자, 아직 안 쓴 사람).
   *
   * 후기의 사진은 다른 손님이 살지 말지를 정하는 정보다 — 카페24에서 "사진 후기"가 따로 분류되는
   * 이유다. API 는 처음부터 images 배열을 받았지만 **올릴 화면이 없었다.**
   *
   * 코어의 이미지 처리를 거친다(1600px·EXIF 제거·썸네일): 손님이 휴대폰으로 찍어 올리므로
   * 원본은 4MB 이고 촬영 위치가 들어 있다. 자격 검사를 업로드 시점에 하는 이유는, 그러지 않으면
   * 아무 회원이나 스토리지에 파일을 쌓을 수 있기 때문이다.
   */
  ctx.registerRoute("POST", "/products/:id/reviews/images", async (req) => {
    const user = requireLogin(req);
    const orderNo = await findPurchase(db, { productId: req.params.id, userId: user.id });
    if (!orderNo) throw new ShopError(403, t("reviews.noteBuyers"));

    const files = await req.files();
    if (!files.length) throw new ShopError(400, t("reviews.noImage"));
    if (files.length > 3) throw new ShopError(400, t("reviews.tooManyImages"));

    const urls: string[] = [];
    for (const file of files) {
      const ext = (file.fileName.match(/\.[a-z0-9]+$/i)?.[0] ?? "").toLowerCase();
      if (![".png", ".jpg", ".jpeg", ".gif", ".webp"].includes(ext) || !/^image\//.test(file.contentType)) {
        throw new ShopError(400, t("reviews.imageOnly"));
      }
      if (file.buffer.length > 8 * 1024 * 1024) throw new ShopError(400, t("reviews.imageTooBig"));
      const now = new Date();
      const id = uuidv7();
      const dir = `shop/reviews/${now.getFullYear()}/${String(now.getMonth() + 1).padStart(2, "0")}`;
      const optimized = await ctx.images.optimize(file.buffer, file.contentType, { maxWidth: 1600, maxHeight: 1600 });
      const key = `${dir}/${id}${optimized.ext ?? ext}`;
      await ctx.storage.put(key, optimized.buffer, optimized.contentType);
      // 목록에서 여러 장이 나란히 보이므로 썸네일도 만든다
      const thumb = await ctx.images.thumbnail(file.buffer, file.contentType, { width: 320 });
      if (thumb) await ctx.storage.put(`${dir}/${id}-thumb${thumb.ext ?? ".webp"}`, thumb.buffer, thumb.contentType);
      urls.push(ctx.storage.publicUrl(key));
    }
    return { urls };
  });

  ctx.registerRoute("POST", "/products/:id/reviews", async (req) => {
    const user = requireLogin(req);
    const result = await createReview(db, {
      productId: req.params.id,
      userId: user.id,
      authorName: String(user.displayName ?? "회원").slice(0, 100),
      input: req.body as never,
    });
    await ctx.cache.invalidateTag("pages");
    // 후기 작성 포인트 — brick-point가 설치되어 있으면 적립된다
    await ctx.hooks.doAction("shop.review.created", {
      reviewId: result.id, productId: req.params.id, authorId: user.id,
    });
    return { id: result.id };
  });

  ctx.registerRoute("PUT", "/reviews/:id", async (req) => {
    const user = requireLogin(req);
    await updateReview(db, {
      reviewId: req.params.id, userId: user.id, isManager: isManager(req),
      input: req.body as never,
    });
    await ctx.cache.invalidateTag("pages");
    return { ok: true };
  });

  ctx.registerRoute("DELETE", "/reviews/:id", async (req) => {
    const user = requireLogin(req);
    await deleteReview(db, { reviewId: req.params.id, userId: user.id, isManager: isManager(req) });
    await ctx.cache.invalidateTag("pages");
    return { ok: true };
  });

  ctx.registerRoute("GET", "/products/:id/inquiries", async (req) => {
    return await listInquiries(db, {
      productId: req.params.id,
      page: Number(req.query.page ?? 1),
      viewerId: req.user?.id ?? null,
      isManager: isManager(req),
    });
  });

  ctx.registerRoute("POST", "/products/:id/inquiries", async (req) => {
    const user = requireLogin(req);
    const result = await createInquiry(db, {
      productId: req.params.id,
      userId: user.id,
      authorName: String(user.displayName ?? "회원").slice(0, 100),
      input: req.body as never,
    });
    await ctx.cache.invalidateTag("pages");
    await ctx.hooks.doAction("shop.inquiry.created", {
      inquiryId: result.id, productId: req.params.id, authorId: user.id,
    });
    return { id: result.id };
  });

  ctx.registerRoute("DELETE", "/inquiries/:id", async (req) => {
    const user = requireLogin(req);
    await deleteInquiry(db, { inquiryId: req.params.id, userId: user.id, isManager: isManager(req) });
    await ctx.cache.invalidateTag("pages");
    return { ok: true };
  });

  // ── 관리자: 후기 ────────────────────────────────────
  ctx.registerRoute("GET", "/admin/reviews", async (req) => {
    requireAdmin(req);
    const page = Math.max(1, Number(req.query.page ?? 1));
    /*
     * 답변 여부로 좁힌다 — 대시보드의 "답변 2"가 여기로 보낸다. 후기가 백 개인 가게에서
     * 답변 안 한 둘을 눈으로 찾을 수는 없다.
     */
    const reply = String(req.query.reply ?? "");
    const visible = String(req.query.visible ?? "");
    const q = String(req.query.q ?? "").trim().slice(0, 100);
    const like = `%${q.replace(/[\\%_]/g, (c) => `\\${c}`)}%`;
    const rWhere = sql`
      WHERE (${reply} = '' OR (${reply} = 'waiting') = (r.admin_reply IS NULL))
        AND (${visible} = '' OR (${visible} = 'on') = r.is_visible)
        AND (${q} = '' OR p.name ILIKE ${like} OR r.author_name ILIKE ${like})`;
    const { rows } = await db.execute(sql`
      SELECT r.id, r.rating, r.content, r.admin_reply, r.is_visible, r.created_at,
             r.author_name, (r.order_no IS NOT NULL) AS verified, p.name AS product_name
      FROM shop_reviews r JOIN shop_products p ON p.id = r.product_id
      ${rWhere}
      -- 답변을 기다리는 것이 먼저다 (좁히지 않았을 때도 할 일이 위로 온다)
      ORDER BY (r.admin_reply IS NULL) DESC, r.created_at DESC LIMIT 30 OFFSET ${(page - 1) * 30}
    `);
    const { rows: cnt } = await db.execute(sql`
      SELECT count(*) AS n FROM shop_reviews r JOIN shop_products p ON p.id = r.product_id ${rWhere}
    `);
    return { items: rows, total: Number(cnt[0]?.n ?? 0), page, pageSize: 30 };
  });

  ctx.registerRoute("PUT", "/admin/reviews/:id", async (req) => {
    requireAdmin(req);
    const b = req.body as Record<string, unknown>;
    await replyToReview(db, req.params.id, String(b.admin_reply ?? ""));
    await setReviewVisible(db, req.params.id, b.is_visible !== false);
    await ctx.cache.invalidateTag("pages");
    return { ok: true };
  });

  ctx.registerRoute("DELETE", "/admin/reviews/:id", async (req) => {
    requireAdmin(req);
    await deleteReview(db, { reviewId: req.params.id, userId: req.user!.id, isManager: true });
    await ctx.cache.invalidateTag("pages");
    return { ok: true };
  });

  // ── 관리자: 문의 ────────────────────────────────────
  ctx.registerRoute("GET", "/admin/inquiries", async (req) => {
    requireAdmin(req);
    const page = Math.max(1, Number(req.query.page ?? 1));
    const qReply = String(req.query.reply ?? "");
    const term = String(req.query.q ?? "").trim().slice(0, 100);
    const termLike = `%${term.replace(/[\\%_]/g, (c) => `\\${c}`)}%`;
    const qWhere = sql`WHERE (${qReply} = '' OR (${qReply} = 'waiting') = (q.admin_reply IS NULL))
                         AND (${term} = '' OR q.title ILIKE ${termLike} OR q.author_name ILIKE ${termLike}
                              OR p.name ILIKE ${termLike})`;
    const { rows } = await db.execute(sql`
      SELECT q.id, q.title, q.content, q.is_secret, q.status, q.admin_reply, q.created_at,
             q.author_name, p.name AS product_name
      FROM shop_inquiries q JOIN shop_products p ON p.id = q.product_id
      ${qWhere}
      ORDER BY (q.status = 'open') DESC, q.created_at DESC LIMIT 30 OFFSET ${(page - 1) * 30}
    `);
    const { rows: cnt } = await db.execute(sql`
      SELECT count(*) AS n FROM shop_inquiries q JOIN shop_products p ON p.id = q.product_id ${qWhere}
    `);
    return {
      items: rows.map((q) => ({
        ...q,
        status_label: q.status === "answered" ? "답변완료" : "미답변",
      })),
      total: Number(cnt[0]?.n ?? 0),
      page,
      pageSize: 30,
    };
  });

  ctx.registerRoute("PUT", "/admin/inquiries/:id", async (req) => {
    requireAdmin(req);
    const b = req.body as Record<string, unknown>;
    await replyToInquiry(db, req.params.id, String(b.admin_reply ?? ""));
    await ctx.cache.invalidateTag("pages");
    return { ok: true };
  });

  ctx.registerRoute("DELETE", "/admin/inquiries/:id", async (req) => {
    requireAdmin(req);
    await deleteInquiry(db, { inquiryId: req.params.id, userId: req.user!.id, isManager: true });
    await ctx.cache.invalidateTag("pages");
    return { ok: true };
  });


  // ════════════════════════════════════════════════════
  //  취소 · 반품 · 교환
  //
  //  전자상거래법 제17조: 소비자는 상품을 받은 날부터 7일 안에 청약철회를 할 수
  //  있고, 사업자는 이를 거부할 수 없다. 편의 기능이 아니라 법적 요건이다.
  // ════════════════════════════════════════════════════

  /** 반품·교환 사유 목록 — 화면이 선택지를 만들 때 쓴다 */
  ctx.registerRoute("GET", "/returns/reasons", async () => ({
    items: Object.entries(REASON_CODES).map(([code, v]) => ({
      code,
      label: v.label,
      // 누가 반송비를 내는지 **미리** 알려준다. 나중에 환불액이 깎여 있으면 분쟁이 된다
      shippingPayer: v.payer,
    })),
    kinds: RETURN_KINDS.map((k) => ({ code: k, label: KIND_LABEL[k] })),
  }));

  /** 이 주문에서 무엇을 얼마나 신청할 수 있는가 */
  ctx.registerRoute("GET", "/orders/:orderNo/returnable", async (req) => {
    const view = await getReturnable(db, {
      orderNo: req.params.orderNo,
      viewer: req.user,
      guestToken: req.query.token ?? null,
    });
    const s = await settings();
    return {
      items: view.items,
      allowedKinds: view.allowedKinds.map((k) => ({ code: k, label: KIND_LABEL[k] })),
      withdrawalDeadline: view.withdrawalDeadline,
      withdrawalExpired: view.withdrawalExpired,
      returnShippingFee: s.returnShippingFee,
      orderStatus: view.order.status,
      // 이미 낸 요청 — 신청하고 나면 손님이 볼 수 있는 것이 없었다
      requests: view.requests,
      // 가상계좌로 결제한 주문 — 신청서가 환불 받을 계좌 칸을 연다
      needsRefundAccount: view.needsRefundAccount,
    };
  });

  ctx.registerRoute("POST", "/orders/:orderNo/returns", async (req) => {
    const s = await settings();
    const result = await requestReturn(db, {
      orderNo: req.params.orderNo,
      input: req.body as never,
      viewer: req.user,
      guestToken: req.query.token ?? null,
      settings: { returnShippingFee: s.returnShippingFee },
    });
    await ctx.hooks.doAction("shop.return.requested", {
      returnId: result.id, returnNo: result.returnNo, orderNo: req.params.orderNo,
      userId: req.user?.id ?? null,
    });
    return result;
  });

  ctx.registerRoute("GET", "/my/returns", async (req) => {
    if (!req.user) throw new ShopError(401, "로그인이 필요합니다.");
    return await listMyReturns(db, req.user.id, Number(req.query.page ?? 1));
  });

  ctx.registerRoute("GET", "/returns/:id", async (req) => {
    return await getReturn(db, { returnId: req.params.id, viewer: req.user });
  });

  /** 고객이 요청을 철회 (처리 시작 전에만) */
  ctx.registerRoute("POST", "/returns/:id/cancel", async (req) => {
    await cancelRequest(db, {
      returnId: req.params.id, viewer: req.user, guestToken: req.query.token ?? null,
    });
    return { ok: true };
  });

  // ── 관리자 ──────────────────────────────────────────
  ctx.registerRoute("GET", "/admin/returns", async (req) => {
    requireAdmin(req);
    return await listAllReturns(db, {
      page: Number(req.query.page ?? 1),
      status: req.query.status,
      kind: req.query.kind,
    });
  });

  ctx.registerRoute("PUT", "/admin/returns/:id", async (req) => {
    requireAdmin(req);
    const b = req.body as Record<string, unknown>;
    const result = await updateReturnStatus(db, {
      returnId: req.params.id,
      status: String(b.status ?? ""),
      actorId: req.user!.id,
      note: b.admin_note === undefined ? undefined : String(b.admin_note),
      rejectReason: b.reject_reason === undefined ? undefined : String(b.reject_reason),
      pickupTrackingNo: b.pickup_tracking_no === undefined ? undefined : String(b.pickup_tracking_no),
      exchangeTrackingNo: b.exchange_tracking_no === undefined ? undefined : String(b.exchange_tracking_no),
      // 실제 환불은 결제 모듈이 한다 — 금액 검증과 PG 호출이 거기 있다
      refund: async (orderNo, amount, reason, refundAccount) => {
        await refundPayment(db, {
          orderNo, amount, reason, actorId: req.user!.id, pointsPort: pointsPort(),
          ...(refundAccount ? { refundAccount } : {}),
        });
      },
      pointsPort: pointsPort(),
    });

    if (result.status === "completed" || result.status === "rejected") {
      await ctx.hooks.doAction("shop.return.resolved", {
        returnId: req.params.id, status: result.status, refunded: result.refunded,
      });
    }
    await ctx.cache.invalidateTag("pages");
    return result;
  });


  // ════════════════════════════════════════════════════
  //  위시리스트 · 최근 본 상품
  //
  //  비회원도 쓸 수 있다. "담아두다가 나중에 가입"이 실제 흐름이고,
  //  로그인을 요구하면 아무도 쓰지 않는다 (장바구니와 같은 판단).
  // ════════════════════════════════════════════════════

  /** 위시리스트 소유자 — 회원 우선, 비회원은 장바구니와 같은 토큰을 쓴다 */
  const wishOwner = (req: {
    user: { id: string } | null;
    query: Record<string, string>;
    body?: unknown;
  }): WishOwner =>
    req.user
      ? { userId: req.user.id }
      : {
          guestToken:
            (req.body as { guestToken?: string } | undefined)?.guestToken ??
            req.query.guest ??
            null,
        };

  ctx.registerRoute("GET", "/wishlist", async (req) => {
    const owner = wishOwner(req);
    if (!owner.userId && !owner.guestToken) return { items: [], total: 0 };
    return await listWishlist(db, owner);
  });

  ctx.registerRoute("POST", "/wishlist", async (req) => {
    const body = req.body as { productId?: string };
    if (!body?.productId) throw new ShopError(400, "상품을 지정해주세요.");
    const result = await addToWishlist(db, {
      owner: wishOwner(req),
      productId: String(body.productId),
    });
    return { ok: true, added: result.added, guestToken: result.guestToken };
  });

  ctx.registerRoute("DELETE", "/wishlist/:productId", async (req) => {
    await removeFromWishlist(db, {
      owner: wishOwner(req),
      productId: req.params.productId,
    });
    return { ok: true };
  });

  /** 하트 상태 — 목록 화면이 여러 상품을 한 번에 물어본다 */
  ctx.registerRoute("GET", "/wishlist/check", async (req) => {
    const ids = String(req.query.ids ?? "")
      .split(",")
      .map((x) => x.trim())
      .filter((x) => /^[0-9a-f-]{36}$/i.test(x))
      .slice(0, 100);
    return { ids: await isInWishlist(db, { owner: wishOwner(req), productIds: ids }) };
  });

  ctx.registerRoute("GET", "/recent-views", async (req) => {
    const owner = wishOwner(req);
    if (!owner.userId && !owner.guestToken) return { items: [] };
    return await listRecentViews(db, owner, Number(req.query.limit ?? 10));
  });

  /**
   * 로그인 후 비회원 데이터 이어받기.
   *
   * 클라이언트가 로그인 직후 호출한다. 이게 없으면 "담아두고 가입했더니
   * 사라졌다"가 되어 비회원 허용의 의미가 없어진다.
   */
  ctx.registerRoute("POST", "/wishlist/merge", async (req) => {
    if (!req.user) throw new ShopError(401, "로그인이 필요합니다.");
    const token = String((req.body as { guestToken?: string })?.guestToken ?? "");
    if (!token) return { merged: 0 };
    const merged = await mergeGuestWishlist(db, { userId: req.user.id, guestToken: token });
    await mergeGuestViews(db, { userId: req.user.id, guestToken: token });
    return { merged };
  });

  // ── 지역별 배송비 ───────────────────────────────────

  /** 우편번호로 추가 배송비 조회 — 주문서가 금액을 미리 보여주는 데 쓴다 */
  ctx.registerRoute("GET", "/shipping-zone", async (req) => {
    const zone = await findZoneFee(db, String(req.query.postcode ?? ""));
    return zone ?? { name: null, extraFee: 0 };
  });

  ctx.registerRoute("GET", "/admin/shipping-zones", async (req) => {
    requireAdmin(req);
    return await listZones(db);
  });

  ctx.registerRoute("POST", "/admin/shipping-zones", async (req) => {
    requireAdmin(req);
    const result = await createZone(db, req.body as Record<string, unknown>);
    await ctx.cache.invalidateTag("pages");
    return result;
  });

  ctx.registerRoute("PUT", "/admin/shipping-zones/:id", async (req) => {
    requireAdmin(req);
    await updateZone(db, req.params.id, req.body as Record<string, unknown>);
    await ctx.cache.invalidateTag("pages");
    return { ok: true };
  });

  ctx.registerRoute("DELETE", "/admin/shipping-zones/:id", async (req) => {
    requireAdmin(req);
    await deleteZone(db, req.params.id);
    await ctx.cache.invalidateTag("pages");
    return { ok: true };
  });

  // ── 네이버쇼핑 상품 정보(EP) ───────────────────────────
  // 네이버 상품 수집기가 로그인 없이 읽는다. 켜지 않았으면 없는 주소다(상품 목록 파일을 공연히 내놓지 않는다)
  const epContext = async () => {
    const s = await settings();
    if (!s.naverEp) throw new ShopError(404, "네이버쇼핑 상품 정보를 공개하지 않았습니다.");
    const points = pointsPort();
    return {
      db, siteUrl: ctx.site.url, settings: s,
      previewEarn: points?.previewEarn ? (amount: number) => points.previewEarn!(amount) : undefined,
    };
  };
  ctx.registerRoute("GET", "/ep/naver", async () => {
    return rawResponse(await naverFullEp(await epContext()), "text/plain; charset=utf-8");
  });
  // 요약 EP — 기본은 최근 24시간, ?hours= 로 1~168 시간. 네이버는 요약 EP 를 전체보다 자주 읽는다
  ctx.registerRoute("GET", "/ep/naver/summary", async (req) => {
    const hours = Math.min(168, Math.max(1, Math.floor(Number((req.query as Record<string, unknown>)?.hours ?? 24)) || 24));
    return rawResponse(
      await naverSummaryEp(await epContext(), new Date(Date.now() - hours * 3600_000)),
      "text/plain; charset=utf-8",
    );
  });

  // ── 쇼핑몰 설정 ─────────────────────────────────────
  ctx.registerRoute("GET", "/admin/settings", async (req) => {
    requireAdmin(req);
    return await settings();
  });

  ctx.registerRoute("PUT", "/admin/settings", async (req) => {
    requireAdmin(req);
    const b = req.body as Partial<ShopSettings>;
    const next: ShopSettings = {
      shippingFee: Math.max(0, Math.floor(Number(b.shippingFee ?? DEFAULT_SETTINGS.shippingFee))),
      freeShippingOver: Math.max(0, Math.floor(Number(b.freeShippingOver ?? DEFAULT_SETTINGS.freeShippingOver))),
      bankAccount: String(b.bankAccount ?? "").slice(0, 200),
      notifyOrderMail: b.notifyOrderMail !== false,
      // 문자는 요금이 나간다 — 명시적으로 켠 경우에만 참이다(기본 꺼짐)
      notifyOrderSms: b.notifyOrderSms === true,
      pageSize: Math.min(60, Math.max(4, Math.floor(Number(b.pageSize ?? DEFAULT_SETTINGS.pageSize)))),
      returnShippingFee: Math.max(0, Math.floor(Number(b.returnShippingFee ?? DEFAULT_SETTINGS.returnShippingFee))),
      addressSearch: b.addressSearch !== false,
      // 0 = 자동 취소하지 않는다. 상한은 실수로 붙잡힌 재고가 수년 묶이지 않게 한다
      unpaidCancelMinutes: Math.min(10080, Math.max(0, Math.floor(Number(b.unpaidCancelMinutes ?? DEFAULT_SETTINGS.unpaidCancelMinutes)) || 0)),
      depositDays: Math.min(30, Math.max(0, Math.floor(Number(b.depositDays ?? DEFAULT_SETTINGS.depositDays)) || 0)),
      deliveryGuide: String(b.deliveryGuide ?? "").slice(0, 2000),
      returnGuide: String(b.returnGuide ?? "").slice(0, 2000),
      naverEp: b.naverEp === true,
    };
    await ctx.settings.set("settings", next);
    await ctx.cache.invalidateTag("pages");
    return next;
  });

  // ════════════════════════════════════════════════════
  //  관리자 화면 선언 + 스토어프론트 블록
  // ════════════════════════════════════════════════════
  /**
   * 회원 탈퇴 시 커머스 데이터 처리.
   *
   * 여기가 파기 의무와 보존 의무가 충돌하는 지점이다:
   *   개인정보보호법 제21조 — 목적 달성 후 지체 없이 파기
   *   전자상거래법 제6조   — 계약·결제·배송 기록은 5년 보존
   *
   * 둘 다 지키는 방법은 하나뿐이다. **개인을 지우고 거래를 남긴다.**
   * 주문 행은 남기되 회원 연결을 끊는다. 주문 안의 수령인 정보는 보존 의무의
   * 대상이므로 지우지 않는다 — 반품·분쟁·세무 조사에 필요하고, 지우면
   * 사업자가 법을 위반한다.
   */
  ctx.registerDataEraser({
    label: "쇼핑몰",
    order: 30,
    async erase({ tx, userId }) {
      const done: string[] = [];

      // 재입고 알림 신청 — 보존 의무가 없다
      done.push(...(await eraseRestockAlerts(tx, userId)));
      // 등급 배정 — 실적 원본(주문)이 남으므로 배정만 지우면 된다
      done.push(...(await eraseGrade(tx, userId)));
      // 쿠폰함 — 보존 의무가 없다
      const { rows: wallet } = await tx.execute(sql`
        DELETE FROM shop_user_coupons WHERE user_id = ${userId}::uuid RETURNING id
      `);
      if (wallet.length) done.push(`쿠폰함 ${wallet.length}장 삭제`);

      // 장바구니는 구매 전 데이터 — 보존 의무가 없다.
      // 소유자는 shop_carts 에 있다 (shop_cart_items 에는 user_id 가 없다).
      const { rows: carts } = await tx.execute(sql`
        DELETE FROM shop_carts WHERE user_id = ${userId}::uuid RETURNING id
      `);
      if (carts.length) done.push("장바구니 삭제");

      /*
       * 정기배송·결제 카드 — **탈퇴한 사람의 카드로 청구가 계속되고 있었다.** 계정은 익명화되어 남으므로
       * (행이 지워지지 않아 CASCADE 도 없다) 스윕이 다음 결제일마다 그 빌링키로 청구했다. 손님은 로그인할
       * 수 없어 스스로 해지할 길도 없다. 구독은 해지하고, 빌링키(청구에 쓰는 값)는 지운다 — 행은
       * 과거 청구가 어느 카드로 됐는지의 근거라 남긴다(카드 표시만).
       */
      const { rows: subs } = await tx.execute(sql`
        UPDATE shop_subscriptions SET status = 'cancelled', cancelled_at = now(), next_charge_at = NULL,
          pause_reason = NULL
        WHERE user_id = ${userId}::uuid AND status <> 'cancelled' RETURNING id
      `);
      for (const s of subs) {
        await tx.execute(sql`
          INSERT INTO shop_subscription_events (id, subscription_id, cycle_no, kind, detail)
          SELECT ${uuidv7()}, id, cycle_no, 'cancelled', '회원 탈퇴로 해지' FROM shop_subscriptions WHERE id = ${String(s.id)}::uuid
        `);
      }
      if (subs.length) done.push(`정기배송 ${subs.length}건 해지`);
      const { rows: keys } = await tx.execute(sql`
        UPDATE shop_billing_keys SET billing_key = '', revoked_at = coalesce(revoked_at, now())
        WHERE user_id = ${userId}::uuid AND billing_key <> '' RETURNING id
      `);
      if (keys.length) done.push(`결제 카드 ${keys.length}개 삭제`);
      await tx.execute(sql`DELETE FROM shop_billing_customers WHERE user_id = ${userId}::uuid`);

      // 반품 신청서에 남은 환불 계좌 — 환불 전에 떠났어도 금융 정보는 남기지 않는다
      const { rows: accounts } = await tx.execute(sql`
        UPDATE shop_returns SET refund_bank = NULL, refund_account = NULL, refund_holder = NULL
        WHERE user_id = ${userId}::uuid AND refund_account IS NOT NULL RETURNING id
      `);
      if (accounts.length) done.push(`반품 신청의 환불 계좌 ${accounts.length}건 삭제`);

      // 주문: 행은 남기고 회원 연결만 해제
      const { rows: orders } = await tx.execute(sql`
        UPDATE shop_orders SET user_id = NULL WHERE user_id = ${userId}::uuid RETURNING id
      `);
      if (orders.length) {
        done.push(`주문 ${orders.length}건은 법정 보존 기간(5년) 동안 유지 — 회원 연결만 해제`);
      }

      // 후기는 남긴다. 다른 구매자에게 유용한 정보이고 개인정보가 아니다.
      // 다만 작성자는 익명화한다.
      const { rows: reviews } = await tx.execute(sql`
        UPDATE shop_reviews SET user_id = NULL, author_name = '탈퇴한 회원'
        WHERE user_id = ${userId}::uuid RETURNING id
      `);
      if (reviews.length) done.push(`상품 후기 ${reviews.length}건 작성자 익명화`);

      // 비밀 문의는 지운다 — 배송지·연락처를 적는 경우가 많다
      const { rows: secret } = await tx.execute(sql`
        DELETE FROM shop_inquiries
        WHERE user_id = ${userId}::uuid AND is_secret = true RETURNING id
      `);
      await tx.execute(sql`
        UPDATE shop_inquiries SET user_id = NULL, author_name = '탈퇴한 회원'
        WHERE user_id = ${userId}::uuid
      `);
      if (secret.length) done.push(`비밀 문의 ${secret.length}건 삭제 (개인정보 포함)`);

      return done;
    },
    async describe({ userId }) {
      const { rows } = await db.execute(sql`
        SELECT count(*) AS total,
               count(*) FILTER (WHERE status IN ('pending','paid','preparing','shipped')) AS ongoing
        FROM shop_orders WHERE user_id = ${userId}::uuid
      `);
      const total = Number(rows[0]?.total ?? 0);
      const ongoing = Number(rows[0]?.ongoing ?? 0);
      const items: Array<{ label: string; detail: string }> = [];
      if (ongoing > 0) {
        items.push({
          label: "진행 중인 주문",
          detail: `${ongoing}건이 있습니다. 배송이 끝나기 전에 탈퇴하면 주문 조회가 어려워집니다.`,
        });
      }
      if (total > 0) {
        items.push({
          label: "주문 내역",
          detail: `${total}건은 전자상거래법에 따라 5년간 보존되지만, 회원 연결이 끊겨 조회할 수 없게 됩니다.`,
        });
      }
      return items;
    },
  });

  ctx.registerAdminResource(ORDER_RESOURCE);
  ctx.registerAdminResource(PRODUCT_RESOURCE);
  ctx.registerAdminResource(CATEGORY_RESOURCE);
  ctx.registerAdminResource(COUPON_RESOURCE);
  ctx.registerAdminResource(REVIEW_RESOURCE);
  ctx.registerAdminResource(RESTOCK_DEMAND_RESOURCE);
  ctx.registerAdminResource(INQUIRY_RESOURCE);
  ctx.registerAdminResource(RETURN_RESOURCE);
  ctx.registerAdminResource(SHIPPING_ZONE_RESOURCE);
  ctx.registerAdminResource(CASH_RECEIPT_RESOURCE);
  ctx.registerAdminResource(TAX_INVOICE_RESOURCE);
  ctx.registerAdminResource(PAYMENT_REQUEST_RESOURCE);
  ctx.registerAdminResource(GRADE_RESOURCE);
  ctx.registerAdminResource(COLLECTION_RESOURCE);
  ctx.registerAdminResource(SUBSCRIPTION_RESOURCE);
  ctx.registerAdminResource(SHOP_SETTINGS_RESOURCE);
  ctx.registerAdminResource(REPORT_RESOURCE);

  /**
   * 사이트맵: 판매 중인 상품 주소.
   *
   * draft·hidden 은 제외한다. soldout 은 포함한다 — 품절이어도 상품 페이지는
   * 유효한 콘텐츠이고, 재입고되면 색인이 이미 되어 있는 것이 유리하다.
   */
  /**
   * 통합검색 — 상품.
   *
   * `draft`(작성 중)와 `hidden`(내린 상품)은 제외한다. draft 노출은 정보
   * 유출이고(가격을 정하기 전의 상품, 미공개 신상품), hidden 은 눌러도
   * 404 가 난다.
   *
   * `count` 와 `search` 가 같은 조건을 쓰도록 한 곳에 둔다.
   */
  const productSearchWhere = (query: string) => {
    const like = `%${query.replace(/[%_\\]/g, (c) => `\\${c}`)}%`;
    return sql`
      p.status IN ('selling', 'soldout')
      AND (p.name ILIKE ${like} OR p.summary ILIKE ${like} OR p.description ILIKE ${like})
    `;
  };

  /**
   * 연결 대상 — 쇼핑몰 화면과 상품 분류.
   *
   * 분류가 200개인 사이트가 있으므로 상한과 검색을 지킨다. 전부 내보내면
   * 선택 목록이 멈춘다.
   */
  ctx.registerLinkTarget({
    label: "쇼핑몰",
    code: "shop",
    order: 20,
    async list({ query, limit }) {
      const like = `%${query.replace(/[%_\\]/g, (c) => `\\${c}`)}%`;
      // 고정 화면 — 분류보다 먼저 보여준다. 메뉴에 가장 많이 넣는 것이다.
      // /shop/orders 를 넣었다가 뺐다 — 그 주소를 그리는 화면이 없어서
      // 메뉴에 넣으면 404 였다. **링크 목록은 실제로 렌더되는 주소만** 담는다.
      const fixed = [
        { path: "/shop", label: "상품 목록 (전체)", hint: null },
        { path: "/shop/cart", label: "장바구니", hint: null },
        { path: "/shop/event", label: "기획전 목록", hint: null },
      ].filter((f) => !query || f.label.includes(query) || f.path.includes(query));

      // 진행 중 기획전 — 메뉴에 가장 많이 붙는 것이다
      const cols = await activeCollections(db);
      const collectionTargets = cols
        .filter((c) => !query || c.title.includes(query) || c.slug.includes(query))
        .slice(0, 10)
        .map((c) => ({
          path: `/shop/event/${encodeURIComponent(c.slug)}`,
          label: c.title,
          hint: "기획전",
        }));

      const { rows } = await db.execute(sql`
        SELECT slug, name FROM shop_categories
        WHERE is_visible = true
          ${query ? sql`AND (name ILIKE ${like} OR slug ILIKE ${like})` : sql``}
        ORDER BY sort_order, name
        LIMIT ${Math.max(1, limit - fixed.length)}
      `);
      return [
        ...fixed,
        ...collectionTargets,
        ...rows.map((r) => ({
          path: `/shop?category=${encodeURIComponent(String(r.slug))}`,
          label: String(r.name),
          hint: "상품 분류",
        })),
      ];
    },
  });

  ctx.registerSearchSource({
    label: "상품",
    code: "products",
    order: 5,
    async count({ query }) {
      const { rows } = await db.execute(sql`
        SELECT count(*) AS n FROM shop_products p WHERE ${productSearchWhere(query)}
      `);
      return Number(rows[0]?.n ?? 0);
    },
    async search({ query, offset, limit }) {
      const { rows } = await db.execute(sql`
        SELECT p.slug, p.name, p.summary, p.description, p.price, p.status, p.created_at,
               coalesce(p.thumb_url, p.image_url) AS image_url, c.name AS category_name, p.adult_only
        FROM shop_products p
        LEFT JOIN shop_categories c ON c.id = p.category_id
        WHERE ${productSearchWhere(query)}
        -- 판매중을 품절보다 먼저. 눌러도 못 사는 것이 위에 오면 안 된다.
        ORDER BY (p.status = 'selling') DESC, p.sold_count DESC, p.id DESC
        LIMIT ${limit} OFFSET ${offset}
      `);
      return rows.map((r) => ({
        path: `/shop/${String(r.slug)}`,
        title: String(r.name),
        // 짧은 설명이 있으면 그것을, 없으면 상세에서 발췌한다
        // 성인 상품은 설명도 사진도 내지 않는다 — 목록의 19 표시와 같은 규칙(확인은 상세에서)
        excerpt: r.adult_only ? t("adult.mark") : searchExcerpt(String(r.summary || r.description || ""), query),
        date: r.created_at as Date,
        // 글자만으로는 머그컵을 고를 수 없다 — 검색 결과에도 사진을 준다
        thumbnail: r.image_url && !r.adult_only ? String(r.image_url) : null,
        meta: [
          String(r.category_name ?? "") || null,
          won(Number(r.price)),
          String(r.status) === "soldout" ? "품절" : null,
        ].filter(Boolean).join(" · "),
      }));
    },
  });

  ctx.registerSitemapSource({
    label: "상품",
    async count() {
      const { rows } = await db.execute(sql`
        SELECT count(*) AS n FROM shop_products WHERE status IN ('selling', 'soldout')
      `);
      return Number(rows[0]?.n ?? 0);
    },
    async page({ offset, limit }) {
      const { rows } = await db.execute(sql`
        SELECT slug, updated_at, image_url, images, adult_only FROM shop_products
        WHERE status IN ('selling', 'soldout')
        ORDER BY created_at, id
        LIMIT ${limit} OFFSET ${offset}
      `);
      return rows.map((r) => ({
        path: `/shop/${String(r.slug)}`,
        lastmod: r.updated_at as Date,
        changefreq: "daily" as const,
        priority: 0.8,
        // 상품 사진 — 구글 이미지 검색에 오른다. 성인 상품의 사진은 싣지 않는다(상세도 확인 전에는 가린다)
        images: r.adult_only
          ? []
          : [r.image_url, ...(Array.isArray(r.images) ? (r.images as unknown[]) : [])].filter(Boolean).map(String),
      }));
    },
  });

  const { zoneBlock } = registerCouponZone(ctx, db, pointsPort);
  const { reviewsBlock, qnaBlock } = registerReviewBoard(ctx, db);
  registerStorefrontBlocks(ctx, db, settings, { zoneBlock, reviewsBlock, qnaBlock });

  /**
   * 헤더에 장바구니. 담기는 상품 상세에서 되지만 **담은 다음에 갈 곳이
   * 헤더에 없으면** 손님은 주소를 외워야 했다 — 장바구니는 쇼핑몰의 모든
   * 화면에서 한 번에 닿아야 하는 자리다. 비회원도 담으므로 로그인을
   * 요구하지 않는다. 담긴 개수는 여기 담지 않는다(비로그인 렌더가 캐시되므로
   * 남의 값이 새어 나간다).
   */
  ctx.registerHeaderAction({
    label: "장바구니", path: "/shop/cart", order: 10, icon: "cart",
    // 담긴 줄 수 배지 — 비회원은 브라우저에 둔 토큰(brick_shop_guest)으로 센다
    count: { url: "/api/plugins/brick-shop/cart/count", guestKey: "brick_shop_guest" },
  });
  // 맨 위 띠의 "주문조회" — 비회원은 주문번호로 찾는다(주문 화면이 비회원에게는 조회 칸을 준다)
  ctx.registerHeaderAction({ label: "주문조회", path: "/shop/orders", order: 20, place: "util" });

  // 대시보드 판 — 주문 흐름 · 매출 추이 · 최근 주문 (dashboard.ts)
  registerShopDashboard(ctx, db);

  /*
   * 마이페이지 첫머리 — 그 회원의 쿠폰 · 등급 · 최근 3개월 주문 처리 현황(카페24 마이페이지의 첫 줄).
   * 손님이 마이페이지에 들어오는 가장 흔한 이유가 "내 주문이 어디쯤인가" 다. 배송완료는 끝난 상태라
   * 누적이 끝없이 커지므로 기간(3개월) 안의 것만 센다 — 목록 전체는 주문 내역에서 본다.
   */
  ctx.registerMemberSummary({
    order: 20,
    load: async (userId) => {
      const { rows } = await db.execute(sql`
        SELECT
          count(*) FILTER (WHERE status = 'pending')   AS pending,
          count(*) FILTER (WHERE status = 'paid')      AS paid,
          count(*) FILTER (WHERE status = 'preparing') AS preparing,
          count(*) FILTER (WHERE status = 'shipped')   AS shipped,
          count(*) FILTER (WHERE status = 'delivered') AS delivered,
          (SELECT count(*) FROM shop_user_coupons uc JOIN shop_coupons c ON c.id = uc.coupon_id
            WHERE uc.user_id = ${userId}::uuid AND uc.used_at IS NULL AND c.is_active = true
              AND (c.ends_at IS NULL OR c.ends_at >= now())) AS coupons
        FROM shop_orders
        WHERE user_id = ${userId}::uuid AND created_at >= now() - interval '3 months'
      `);
      const r = rows[0] ?? {};
      const n = (k: string) => Number(r[k] ?? 0);
      const grade = await myGrade(db, userId).catch(() => null);
      const flowSteps: OrderStatus[] = ["pending", "paid", "preparing", "shipped", "delivered"];
      return {
        stats: [
          { label: t("member.coupons"), value: t("member.couponsN", { n: n("coupons") }), link: "/shop/coupons" },
          // 등급을 쓰지 않는 가게(등급이 하나도 없다)에는 칸을 내지 않는다
          ...(grade?.grade ? [{ label: t("member.grade"), value: grade.grade.name }] : []),
        ],
        // 단계를 누르면 같은 기간(최근 3개월) · 그 상태의 주문만 — 숫자와 목록이 같은 규칙에서 나온다
        flow: {
          title: t("member.flow"),
          link: "/shop/orders?period=3m",
          steps: flowSteps.map((s) => ({ label: t(STATUS_LABEL[s]), value: n(s), link: `/shop/orders?status=${s}&period=3m` })),
        },
      };
    },
  });

  // 대시보드 — 운영자가 매일 아침 보는 숫자. "오늘"은 리포트와 같은 사이트 시간대다
  ctx.registerDashboardCard({
    title: "오늘 주문",
    order: 20,
    link: "/admin/x/brick-shop/orders",
    load: async () => {
      // 유효 주문의 정의는 /admin/stats 와 같다 (cancelled·refunded 제외) —
      // 두 화면의 숫자가 다르면 운영자는 어느 쪽도 믿지 않는다.
      // "오늘"은 상수 쪽을 변환하는 반개구간 — 컬럼을 캐스팅하면 인덱스를 못 탄다.
      const { rows } = await db.execute(sql`
        SELECT
          count(*) FILTER (
            WHERE created_at >= (date_trunc('day', now() AT TIME ZONE ${SITE_TZ}) AT TIME ZONE ${SITE_TZ})
              AND status NOT IN ('cancelled', 'refunded')
          ) AS today,
          -- 어제는 반개구간이다 [어제 0시, 오늘 0시) — 겹치면 같은 주문이 두 번 센다
          count(*) FILTER (
            WHERE created_at >= ((date_trunc('day', now() AT TIME ZONE ${SITE_TZ}) - interval '1 day') AT TIME ZONE ${SITE_TZ})
              AND created_at < (date_trunc('day', now() AT TIME ZONE ${SITE_TZ}) AT TIME ZONE ${SITE_TZ})
              AND status NOT IN ('cancelled', 'refunded')
          ) AS yesterday
        FROM shop_orders
      `);
      /*
       * 부가문구는 **어제**다. 전에는 입금대기 건수였는데, 그것은 이제 "처리 대기" 카드가
       * 말한다 — 두 카드가 같은 숫자를 말하면 하나는 자리만 차지한다. 오늘 숫자는 어제와
       * 나란히 놓을 때만 뜻이 생긴다(방문자 카드가 이미 그 관례를 쓴다).
       */
      return {
        value: Number(rows[0]?.today ?? 0),
        sub: ctx.t("dash.yesterdayOrders", { n: Number(rows[0]?.yesterday ?? 0) }),
      };
    },
  });

  /*
   * 처리 대기 — **할 일** 카드.
   *
   * 대시보드에 있던 것은 정보였다("오늘 주문 3건"). 운영자가 아침에 관리자를 여는 이유는
   * 정보를 보려는 것이 아니라 **밀린 일을 처리하려는 것**이다: 입금을 확인하고, 결제된
   * 주문을 보내고, 후기와 문의에 답한다. 그 숫자들이 각각 다른 화면에 흩어져 있어서
   * 운영자는 매일 네 곳을 돌아야 했다.
   *
   * 한 카드에 묶는다. 카드를 넷으로 늘리면 대시보드가 숫자밭이 되고, 정작 "지금 할 일이
   * 있나?"라는 질문에 한눈에 답하지 못한다.
   */
  ctx.registerDashboardCard({
    title: "처리 대기",
    order: 21,
    /*
     * 가장 급한 것으로 보낸다. 입금 확인은 손님이 돈을 넣고 기다리는 일이므로 발송보다
     * 먼저다 — 그것이 0이 되면 발송 대기로 보낸다. 목록이 필터를 지원하므로 눌렀을 때
     * 그 건들만 보인다(전에는 취소·배송완료까지 섞인 전체가 나왔다).
     */
    link: "/admin/x/brick-shop/orders?status=pending",
    load: async () => {
      const { rows } = await db.execute(sql`
        SELECT
          (SELECT count(*) FROM shop_orders WHERE status = 'pending') AS awaiting_payment,
          -- 보내야 하는 것: 결제되었거나 준비중인데 아직 배송으로 넘기지 않은 주문.
          -- 송장이 없는 것만 세지 않는다 — 송장 없이 발송하는 가게도 있다(직접 배달·방문 수령).
          (SELECT count(*) FROM shop_orders WHERE status IN ('paid', 'preparing')) AS to_ship
      `);
      const r = rows[0] ?? {};
      const pay = Number(r.awaiting_payment ?? 0);
      const ship = Number(r.to_ship ?? 0);
      // 답변 대기는 "주문 현황" 판과 같은 함수로 센다 — 두 곳의 숫자가 갈라지지 않게
      const { reviews: rev, inquiries: inq } = await waitingReplies(db);
      const total = pay + ship + rev + inq;
      // 0 이면 "무엇이 0인지"를 늘어놓지 않는다 — 밀린 일이 없다는 사실이 답이다
      if (total === 0) return { value: 0, sub: ctx.t("dash.queueClear"), link: "/admin/x/brick-shop/orders" };
      /*
       * 지금 가장 급한 목록으로 보낸다. 입금 확인은 손님이 돈을 넣고 기다리는 일이므로
       * 발송보다 먼저다. 둘 다 0 이고 답변만 남았으면 후기 관리로 보낸다 — 눌렀을 때
       * 빈 목록이 나오는 것이 가장 나쁘다.
       */
      const link =
        pay > 0 ? "/admin/x/brick-shop/orders?status=pending"
        : ship > 0 ? "/admin/x/brick-shop/orders?status=paid"
        : rev > 0 ? "/admin/x/brick-shop/reviews?reply=waiting"
        : inq > 0 ? "/admin/x/brick-shop/inquiries?reply=waiting"
        : "/admin/x/brick-shop/orders";
      /*
       * 후기와 문의는 "답변"으로 합친다. 넷을 늘어놓으면 190px 카드에서 세 줄로 접혀
       * 격자가 들쭉날쭉해지고, 무엇보다 운영자에게는 둘 다 **답을 쓰는 같은 일**이다.
       * 어느 쪽 답변인지는 눌러 들어가면 보인다.
       */
      const parts = [
        pay ? ctx.t("dash.queuePay", { n: pay }) : "",
        ship ? ctx.t("dash.queueShip", { n: ship }) : "",
        rev + inq ? ctx.t("dash.queueReply", { n: rev + inq }) : "",
      ].filter(Boolean);
      return { value: total, sub: parts.join(" · "), link };
    },
  });

  return {};
});

/* ── 검증 헬퍼 ──────────────────────────────────────── */

/** 선언한 이름을 먼저, 없으면 예전 카멜 이름을 — 둘 다 비면 undefined */
function pick(...vals: unknown[]): string | undefined {
  for (const v of vals) {
    const s = v === undefined || v === null ? "" : String(v).trim();
    if (s) return s;
  }
  return undefined;
}


function validateProduct(b: Record<string, unknown>) {
  const slug = String(b.slug ?? "").trim();
  const name = String(b.name ?? "").trim();
  if (!name) throw new ShopError(400, "상품명을 입력해주세요.");
  if (!SLUG_RE.test(slug)) throw new ShopError(400, "주소(slug)는 영문 소문자/숫자/하이픈만 사용합니다.");

  const price = Math.floor(Number(b.price ?? 0));
  if (!Number.isFinite(price) || price < 0) throw new ShopError(400, "판매가는 0원 이상이어야 합니다.");

  const listPrice = b.list_price === null || b.list_price === undefined || b.list_price === ""
    ? null : Math.floor(Number(b.list_price));
  if (listPrice !== null && (!Number.isFinite(listPrice) || listPrice < 0)) {
    throw new ShopError(400, "정가가 올바르지 않습니다.");
  }

  const stock = b.stock === null || b.stock === undefined || b.stock === ""
    ? null : Math.floor(Number(b.stock));
  if (stock !== null && (!Number.isFinite(stock) || stock < 0)) {
    throw new ShopError(400, "재고는 0 이상이어야 합니다.");
  }

  const status = String(b.status ?? "draft");
  if (!["draft", "selling", "soldout", "hidden"].includes(status)) {
    throw new ShopError(400, "판매 상태가 올바르지 않습니다.");
  }

  // 분류는 없어도 된다 (미분류 상품이 있다). 빈 문자열은 null 로 본다 —
  // 폼에서 "선택 없음"을 고르면 "" 가 온다.
  const rawCategory = b.category_id;
  const categoryId =
    rawCategory === null || rawCategory === undefined || String(rawCategory).trim() === ""
      ? null : String(rawCategory).trim();
  if (categoryId !== null && !UUID_RE.test(categoryId)) {
    throw new ShopError(400, "분류가 올바르지 않습니다.");
  }

  return {
    slug, name, price, listPrice, stock, status, categoryId,
    // 면세 상품 (도서·농수산물 등). 세금 증빙 금액 분해에 쓴다
    taxFree: b.tax_free === true || b.tax_free === "true",
    // 성인 상품 — 본인인증으로 19세 이상임을 확인한 회원만 보고 산다
    adultOnly: b.adult_only === true || b.adult_only === "true",
    noCoupon: b.no_coupon === true || b.no_coupon === "true",
    imageUrl: String(b.image_url ?? "").trim() || null,
    summary: String(b.summary ?? "").trim() || null,
    description: String(b.description ?? ""),
    freeShipping: b.free_shipping === true,
    // 상품별 배송비 — 비우면 쇼핑몰 기본(null). 계산은 shipping.ts
    ...((): { shippingFee: number | null; shippingFreeOver: number; shippingPerQty: number; shippingCod: boolean } => {
      const amount = (v: unknown, empty: number | null) => {
        if (v === null || v === undefined || String(v).trim() === "") return empty;
        const n = Number(v);
        if (!Number.isInteger(n) || n < 0 || n > 10_000_000) throw new ShopError(400, "상품별 배송비가 올바르지 않습니다.");
        return n;
      };
      return {
        shippingFee: amount(b.shipping_fee, null),
        shippingFreeOver: amount(b.shipping_free_over, 0) ?? 0,
        shippingPerQty: amount(b.shipping_per_qty, 0) ?? 0,
        // 착불은 상품별 배송비에만 붙는다(영카트도 상품별 배송비일 때만 고른다) — 기본 배송비 상품은 주문에 한 번 받는다
        shippingCod: (b.shipping_cod === true || b.shipping_cod === "true") && amount(b.shipping_fee, null) !== null,
      };
    })(),
    sortOrder: Math.floor(Number(b.sort_order ?? 0)) || 0,
    // 상품별 구매 적립 — 계산은 product-point.ts
    ...((): { pointMode: string; pointValue: number } => {
      const mode = String(b.point_mode ?? "").trim() || "default";
      if (!["default", "fixed", "rate"].includes(mode)) throw new ShopError(400, "구매 적립 방식이 올바르지 않습니다.");
      const raw = b.point_value;
      const value = raw === null || raw === undefined || String(raw).trim() === "" ? 0 : Number(raw);
      if (!Number.isInteger(value) || value < 0 || value > 1_000_000 || (mode === "rate" && value > 100)) {
        throw new ShopError(400, "구매 적립 값이 올바르지 않습니다.");
      }
      return { pointMode: mode, pointValue: value };
    })(),
    // 최소 · 최대 구매수량 (0 이면 제한 없음). 계산은 pricing.ts
    ...((): { buyMinQty: number; buyMaxQty: number } => {
      const q = (v: unknown) => {
        if (v === null || v === undefined || String(v).trim() === "") return 0;
        const n = Number(v);
        if (!Number.isInteger(n) || n < 0 || n > 9999) throw new ShopError(400, "구매수량 제한이 올바르지 않습니다.");
        return n;
      };
      const buyMinQty = q(b.buy_min_qty);
      const buyMaxQty = q(b.buy_max_qty);
      if (buyMaxQty > 0 && buyMinQty > buyMaxQty) throw new ShopError(400, "최소 구매수량이 최대 구매수량보다 큽니다.");
      return { buyMinQty, buyMaxQty };
    })(),
    // 정기배송 주기. 빈 값이면 일반 상품
    subInterval: ((): string | null => {
      const v = String(b.sub_interval ?? "").trim();
      if (!v) return null;
      if (!["week", "month"].includes(v)) throw new ShopError(400, "정기배송 주기가 올바르지 않습니다.");
      return v;
    })(),
  };
}

function validateCoupon(b: Record<string, unknown>) {
  const code = String(b.code ?? "").trim().toUpperCase();
  if (!/^[A-Z0-9_-]{3,50}$/.test(code)) {
    throw new ShopError(400, "쿠폰 코드는 영문/숫자/하이픈 3~50자로 입력해주세요.");
  }
  const type = String(b.discount_type ?? "fixed");
  if (!["fixed", "percent"].includes(type)) throw new ShopError(400, "할인 방식이 올바르지 않습니다.");
  const value = Math.floor(Number(b.discount_value ?? 0));
  if (!Number.isFinite(value) || value <= 0) throw new ShopError(400, "할인 값은 0보다 커야 합니다.");
  if (type === "percent" && value > 100) throw new ShopError(400, "정률 할인은 100%를 넘을 수 없습니다.");

  const num = (v: unknown) => (v === null || v === undefined || v === "" ? null : Math.floor(Number(v)));
  const perUserLimit = num(b.per_user_limit);
  if (perUserLimit !== null && perUserLimit < 1) {
    throw new ShopError(400, "1인당 한도는 1 이상이어야 합니다.");
  }
  const gradeId = String(b.grade_id ?? "").trim() || null;
  if (gradeId && !UUID_RE.test(gradeId)) throw new ShopError(400, "등급이 올바르지 않습니다.");
  const day = (v: unknown) => {
    const s = String(v ?? "").trim().slice(0, 10);
    if (!s) return null;
    if (!isCalendarDate(s)) throw new ShopError(400, "날짜 형식이 올바르지 않습니다.");
    return s;
  };
  const startsOn = day(b.starts_at);
  const endsOn = day(b.ends_at);
  if (startsOn && endsOn && startsOn > endsOn) throw new ShopError(400, "종료일이 시작일보다 앞섭니다.");
  const zoneListed = b.zone_listed === true || b.zone_listed === "true";
  const zonePoint = num(b.zone_point) ?? 0;
  if (!Number.isFinite(zonePoint) || zonePoint < 0) throw new ShopError(400, "쿠폰존 교환 포인트는 0 이상이어야 합니다.");
  const zoneLimit = num(b.zone_limit);
  if (zoneLimit !== null && !(zoneLimit >= 1)) throw new ShopError(400, "쿠폰존 수량은 1 이상이어야 합니다.");
  // 할인 대상 — 고른 상품 · 분류는 그대로 저장하고(할인 대상을 잠깐 바꿨다 되돌려도 남는다),
  // 어느 칸을 쓰는지는 할인 대상이 정한다(pricing.ts couponTargetLines)
  const targetType = String(b.target_type ?? "").trim() || "order";
  if (!["order", "product", "category"].includes(targetType)) throw new ShopError(400, "할인 대상이 올바르지 않습니다.");
  const uuidOrNull = (v: unknown) => {
    const s = String(v ?? "").trim();
    if (!s) return null;
    if (!UUID_RE.test(s)) throw new ShopError(400, "할인 대상이 올바르지 않습니다.");
    return s;
  };
  const targetProductId = uuidOrNull(b.target_product_id);
  const targetCategoryId = uuidOrNull(b.target_category_id);
  if (targetType === "product" && !targetProductId) throw new ShopError(400, "할인 대상 상품을 골라주세요.");
  if (targetType === "category" && !targetCategoryId) throw new ShopError(400, "할인 대상 분류를 골라주세요.");
  return {
    code,
    name: String(b.name ?? "").trim() || code,
    type,
    value,
    minAmount: num(b.min_amount) ?? 0,
    maxDiscount: num(b.max_discount),
    usageLimit: num(b.usage_limit),
    isActive: b.is_active !== false,
    perUserLimit,
    firstPurchaseOnly: b.first_purchase_only === true || b.first_purchase_only === "true",
    gradeId,
    // 생일 쿠폰은 발급형이어야 한다 — 코드형이면 "자동 지급"이 의미가 없다
    // (코드를 아는 누구나 쓸 수 있으니). 켜면 발급형을 함께 켠다.
    // 쿠폰존도 마찬가지 — 받는 것이 곧 발급이다
    requiresIssue:
      b.requires_issue === true || b.requires_issue === "true" ||
      b.birthday_auto === true || b.birthday_auto === "true" || zoneListed,
    startsOn, endsOn, zoneListed, zonePoint, zoneLimit, targetType, targetProductId, targetCategoryId,
    birthdayAuto: b.birthday_auto === true || b.birthday_auto === "true",
  };
}

/** 날짜만 받은 시작일 — 사이트 시간대의 그날 0시 */
function dayStart(d: string | null) {
  return d ? siteDayStart(d) : null;
}
/** 날짜만 받은 종료일 — 그날 끝까지 (정의는 코어 `siteDayEnd` 한 곳) */
function dayEnd(d: string | null) {
  return d ? siteDayEnd(d) : null;
}

function slugConflict(err: unknown, label: string): unknown {
  const s = String(err);
  if (isUniqueViolation(err, "_slug")) {
    return new ShopError(409, `이미 사용 중인 ${label} 주소(slug)입니다.`);
  }
  return err;
}

export { escapeHtml, won };
