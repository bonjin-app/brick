import { sql } from "drizzle-orm";
import { josa } from "@brick/plugin-sdk";
import { uuidv7 } from "uuidv7";
import type { Db, OrderStatus, ShopSettings } from "./types.js";
import { ShopError, STATUS_LABEL, STATUS_TRANSITIONS, STOCK_RESTORING } from "./types.js";
import { assertCouponMemberUse, quote, type Quote } from "./pricing.js";
import { t, localeTag, label, withJosa } from "./i18n.js";
import { isKnownPaymentMethod } from "./gateway-registry.js";
import { lineEarn } from "./product-point.js";
import { itemDiscountShare } from "./refunds.js";
import { restoreItemStock } from "./stock.js";
import { hasOwnShipping } from "./shipping.js";
import { checkHopeDate } from "./hope-date.js";

/**
 * 포인트 서비스의 최소 계약 — brick-point가 공개하는 것 중 쇼핑몰이 쓰는 부분만.
 * 인터페이스를 여기서 좁게 선언하면 brick-point에 대한 컴파일 의존이 생기지 않는다.
 */
export interface PointsPort {
  balance(userId: string, tx?: Db): Promise<number>;
  spend(
    params: { userId: string; amount: number; reason: string; refType?: string; refId?: string },
    tx?: Db,
  ): Promise<boolean>;
  refund(
    params: { userId: string; refType: string; refId: string; reason: string },
    tx?: Db,
  ): Promise<number>;
  /**
   * 적립 회수 — 주문이 통째로 취소·환불되면 그 주문의 **구매 적립**을 거둔다. 선택이다: 옛 포인트
   * 플러그인에는 없다(없으면 거두지 않는다). 같은 원인은 한 번만 거둔다.
   */
  revoke?(
    params: { userId: string; refType: string; refId: string; reason: string },
    tx?: Db,
  ): Promise<number>;
  /** 구매 시 적립 예정액 — 상품 상세의 "적립" 줄. 선택이다(옛 포인트 플러그인에는 없을 수 있다) */
  previewEarn?(amount: number): Promise<number>;
}

/** 포인트 원장에서 주문을 가리키는 표지 — brick-point 의 구매 적립(`shop.order.paid` 구독)이 같은 값을 쓴다 */
export const ORDER_POINT_REF = "shop.order";

/**
 * 주문이 통째로 돌아갔을 때 포인트를 정리한다 — 쓴 포인트는 돌려주고(refund), 그 주문의 구매 적립은 거둔다(revoke).
 * 주문 상태 전이(취소·환불)와 반품 완료(전량 반환)가 **같은 규칙**을 쓰도록 한 곳에 모았다 — 두 곳에 따로 적혀
 * 있었고 인자·원자성(tx)·조사가 서로 달랐다.
 *
 * 순서가 있다: 돌려준 뒤에 거둔다 — 돌려준 포인트가 잔액에 있어야 거둘 수 있는 몫이 늘어난다. 둘 다 멱등하다.
 * `revoke` 가 없는 포인트 서비스(옛 brick-point)면 적립은 거두지 않는다 — 없다고 취소가 실패하면 안 된다.
 *
 * @param p.cause "취소" · "환불" · "반품" 같은 원인 명사 — 내역에 "주문 취소로 구매 적립 회수" 처럼 남는다
 */
export async function restoreOrderPoints(
  port: PointsPort | null | undefined,
  p: { userId: string | null; orderNo: string; pointUsed: number; cause: string },
  tx?: Db,
): Promise<void> {
  if (!port || !p.userId || !p.orderNo) return;
  const ref = { userId: p.userId, refType: ORDER_POINT_REF, refId: p.orderNo };
  if (p.pointUsed > 0) {
    await port.refund({ ...ref, reason: `주문 ${p.cause} 포인트 반환 (${p.orderNo})` }, tx);
  }
  await port.revoke?.({ ...ref, reason: `${withJosa(`주문 ${p.cause}`, "으로/로")} 구매 적립 회수 (${p.orderNo})` }, tx);
}

export interface OrdererInput {
  ordererName: string;
  ordererPhone: string;
  ordererEmail?: string;
  receiverName?: string;
  receiverPhone?: string;
  postcode: string;
  address1: string;
  address2?: string;
  deliveryMemo?: string;
  /** 희망배송일 YYYY-MM-DD — 쇼핑몰이 희망배송일을 쓸 때만 받는다 (hope-date.ts) */
  hopeDate?: string;
  paymentMethod?: string;
}



/**
 * 주문 생성.
 *
 * 재고 동시성이 이 함수의 핵심이다.
 * 조회 후 차감(check-then-act)은 동시 주문에서 초과판매를 일으킨다.
 * 그래서 **조건부 원자적 UPDATE**로 차감하고, 영향받은 행이 0이면 실패시킨다:
 *
 *   UPDATE ... SET stock = stock - qty WHERE id = ? AND stock >= qty
 *
 * 전체를 하나의 트랜잭션으로 감싸 실패 시 부분 차감이 남지 않게 한다.
 */
export async function createOrder(
  db: Db,
  params: {
    items: Array<{ productId: string; optionId?: string | null; quantity: number }>;
    orderer: OrdererInput;
    couponCode?: string | null;
    userId?: string | null;
    guestToken?: string | null;
    settings: ShopSettings;
    /**
     * 정기결제 주문 — 희망배송일을 받지 않는다. 회차마다 손님이 고를 수 없으니, 켜 두면 갱신이 모두 "희망배송일을 골라 주세요" 로 멈춘다.
     */
    recurring?: boolean;
    /** 클라이언트 재시도로 중복 주문이 생기는 것을 막는 키 (선택) */
    idempotencyKey?: string | null;
    /** 사용 요청 포인트. 회원만 가능 */
    pointUsed?: number;
    /** 포인트 서비스 (brick-point 미설치 시 null) */
    pointsPort?: PointsPort | null;
    /** 회원 등급 혜택 (grades.gradeOf 결과). 라우트가 읽어서 넘긴다 */
    grade?: { name: string; discountRate: number } | null;
    /** 주문자가 성인인가 (본인인증) — 성인 상품이 있을 때만 불린다. 없으면 성인이 아닌 것으로 본다 */
    isAdult?: () => Promise<boolean>;
    /** 손님이 배송비를 받을 때 내기로 고른 상품 id — 고를 수 있는 상품에만 듣는다 (pricing.ts QuoteOptions.codChoice) */
    codChoice?: readonly string[] | null;
  },
): Promise<{ id: string; orderNo: string; total: number; guestToken: string | null; orderName: string }> {
  const { orderer } = params;
  validateOrderer(orderer);
  // 희망배송일 — 주문서의 달력과 같은 범위를 서버가 다시 본다 (영카트는 보낸 글자를 그대로 저장했다)
  const hopeDate = params.recurring ? null : checkHopeDate(orderer.hopeDate, params.settings);

  // 멱등성: 같은 키로 이미 주문이 만들어졌다면 새로 만들지 않고 기존 주문을 돌려준다.
  // (결제 직전 네트워크 재시도로 주문이 두 번 생기면 재고가 이중 차감된다)
  const idemKey = params.idempotencyKey?.trim() || null;
  if (idemKey) {
    if (idemKey.length > 100) throw new ShopError(400, "idempotencyKey가 너무 깁니다.");
    const { rows } = await db.execute(sql`
      SELECT o.id, o.order_no, o.total, o.guest_token,
             (SELECT i.product_name FROM shop_order_items i WHERE i.order_id = o.id ORDER BY i.id LIMIT 1) AS order_name
        FROM shop_orders o WHERE o.idempotency_key = ${idemKey} LIMIT 1
    `);
    if (rows[0]) {
      return {
        id: String(rows[0].id),
        orderNo: String(rows[0].order_no),
        total: Number(rows[0].total),
        guestToken: rows[0].guest_token ? String(rows[0].guest_token) : null,
        // 같은 키로 다시 온 주문 — 결제창 이름도 그대로 돌려준다
        orderName: String(rows[0].order_name ?? rows[0].order_no),
      };
    }
  }

  const method = orderer.paymentMethod ?? "bank_transfer";
  // 등록된 게이트웨이만 받는다 (무통장입금도 게이트웨이로 등록돼 있다)
  if (!isKnownPaymentMethod(method)) {
    throw new ShopError(400, t("err.unsupportedMethod", { method }));
  }

  // 포인트는 회원만 쓸 수 있고, 실제 잔액을 넘을 수 없다.
  // 잔액 검증은 여기서 한 번, 차감 시점(트랜잭션 안)에서 다시 한다 —
  // 그 사이에 잔액이 줄었을 수 있으므로 최종 판정은 차감이 한다.
  let requestedPoint = Math.max(0, Math.floor(Number(params.pointUsed ?? 0)));
  if (requestedPoint > 0) {
    if (!params.userId) throw new ShopError(400, "포인트는 로그인 후 사용할 수 있습니다.");
    if (!params.pointsPort) throw new ShopError(400, "포인트 기능이 활성화되지 않았습니다.");
    const balance = await params.pointsPort.balance(params.userId);
    if (balance < requestedPoint) {
      throw new ShopError(400, t("order.notEnoughPoints", { balance: balance.toLocaleString(localeTag()) }));
    }
  }

  // 서버 가격으로 재계산 (클라이언트 금액을 신뢰하지 않는다)
  const q: Quote = await quote(db, params.items, params.settings, params.couponCode, {
    // 배송지 우편번호를 넘겨야 지역 추가비가 계산된다.
    // 빠뜨리면 주문서에는 6,000원으로 보이고 실제로는 3,000원만 받는다.
    postcode: params.orderer.postcode,
    pointUsed: requestedPoint,
    // 등급 할인 — 장바구니 견적과 주문이 같은 등급을 봐야 금액이 일치한다
    grade: params.grade ?? null,
    // 쿠폰의 회원 조건(1인 제한·첫 구매·등급·발급형)을 검사한다
    userId: params.userId ?? null,
    isAdult: params.isAdult,
    codChoice: params.codChoice ?? null,
  });
  // pricing이 상한을 적용했을 수 있다 (상품금액 초과분은 쓰지 않는다)
  requestedPoint = q.pointUsed;

  const orderId = uuidv7();
  const guestToken = params.userId ? null : (params.guestToken ?? uuidv7().replace(/-/g, ""));

  // 트랜잭션: 재고 차감 → 쿠폰 사용 → 주문 생성이 전부 성공하거나 전부 취소된다.
  // (execute("BEGIN")은 풀에서 커넥션이 바뀔 수 있어 트랜잭션이 성립하지 않는다)
  const orderNo = await db.transaction(async (tx) => {
    const orderNo = await nextOrderNo(tx);

    // ── 1. 재고 차감 (원자적) ──────────────────────────
    for (const line of q.lines) {
      if (line.stock === null || line.stockFrom === null) continue; // 무한 재고

      // 견적이 본 재고에서 깎는다 — 옵션 재고를 비운 옵션은 상품 재고다(pricing.ts stockFrom)
      const target = line.stockFrom === "option"
        ? sql`UPDATE shop_product_options SET stock = stock - ${line.quantity}
              WHERE id = ${line.optionId}::uuid AND stock IS NOT NULL AND stock >= ${line.quantity}
              RETURNING id`
        : sql`UPDATE shop_products SET stock = stock - ${line.quantity}
              WHERE id = ${line.productId}::uuid AND stock IS NOT NULL AND stock >= ${line.quantity}
              RETURNING id`;

      const { rows } = await tx.execute(target);
      if (!rows.length) {
        // 다른 주문이 먼저 재고를 가져갔다
        throw new ShopError(409, t("err.outOfStockLine", { name: line.productName }));
      }
    }

    // ── 2. 쿠폰 사용 횟수 (한도가 있으면 원자적으로) ──
    if (q.couponCode) {
      const { rows } = await tx.execute(sql`
        UPDATE shop_coupons SET used_count = used_count + 1
        WHERE upper(code) = ${q.couponCode.toUpperCase()}
          AND is_active = true
          AND (usage_limit IS NULL OR used_count < usage_limit)
        RETURNING id
      `);
      if (!rows.length) throw new ShopError(400, "쿠폰을 사용할 수 없습니다. 한도가 소진되었을 수 있습니다.");

      /*
       * 회원별 조건(1인당 한도·첫 구매)을 **회원별 잠금 뒤에** 다시 본다. 견적은 트랜잭션 밖이라, 같은 회원의
       * 동시 주문 둘이 모두 "아직 쓴 적 없음" 을 보고 통과했다. 잠금은 트랜잭션이 끝날 때 풀리고, 기다린 쪽의
       * 다음 문장은 새 스냅샷에서 먼저 간 주문을 본다. 첫 구매는 쿠폰이 달라도 걸리므로 쿠폰 행이 아니라 회원을 잠근다.
       */
      if (params.userId) {
        const { rows: rule } = await tx.execute(sql`
          SELECT code, per_user_limit, first_purchase_only FROM shop_coupons WHERE id = ${String(rows[0].id)}::uuid
        `);
        if (rule[0] && (rule[0].per_user_limit !== null || rule[0].first_purchase_only === true)) {
          await tx.execute(sql`SELECT pg_advisory_xact_lock(hashtext(${`shop-coupon-member:${params.userId}`}))`);
          await assertCouponMemberUse(tx, rule[0], params.userId);
        }
      }

      /*
       * 발급형 쿠폰은 쿠폰함의 한 장을 소비한다 — 동시 주문에서도 **한 번만**.
       *
       * 전에는 `used_at IS NULL` 이 하위 쿼리 안에만 있었다(주석은 복구 코드 소비와
       * 같은 방식이라고 했지만, 복구 코드는 그 조건을 대상 행에 직접 건다). PostgreSQL 은
       * 잠금을 기다렸다가 다시 검사할 때 **바깥 조건만** 다시 본다. 바깥 조건이
       * `id = (이미 고른 값)` 뿐이면, 먼저 간 주문이 그 장을 쓴 뒤에도 뒤의 주문이 통과한다.
       *
       * 실제로 두 번 쓰이지는 않았다 — **바로 위의 사용 수 올리기가 쿠폰 행을 잠가** 같은
       * 쿠폰을 쓰는 주문을 한 줄로 세우고, 뒤의 주문은 새 스냅샷에서 이미 쓰인 장을 본다.
       * 그 잠금을 빼고 서로 다른 상품 여섯 건을 동시에 주문하면 옛 SQL 은 한 장으로 두 건을
       * 할인했다. 이 단계의 안전이 앞 단계의 순서에 우연히 기대고 있었던 것이다.
       *
       * 그래서 조건을 대상 행에도 건다(다시 검사할 때 이미 쓰인 장이면 걸러진다). 하위
       * 쿼리의 SKIP LOCKED 는 여러 장을 가진 회원의 동시 주문이 서로 다른 장을 집게 한다.
       */
      if (q.couponRequiresIssue && q.couponId && params.userId) {
        const { rows: spent } = await tx.execute(sql`
          UPDATE shop_user_coupons SET used_at = now(), used_order_no = ${orderNo}
          WHERE id = (
            SELECT id FROM shop_user_coupons
            WHERE coupon_id = ${q.couponId}::uuid AND user_id = ${params.userId}::uuid
              AND used_at IS NULL
            LIMIT 1
            FOR UPDATE SKIP LOCKED
          )
            AND used_at IS NULL
          RETURNING id
        `);
        if (!spent.length) {
          throw new ShopError(400, "지급받은 쿠폰이 없거나 이미 사용되었습니다.");
        }
      }
    }

    // ── 3. 포인트 차감 ─────────────────────────────────
    // 주문 생성과 같은 트랜잭션이어야 한다. 하나만 성공하면 잔액이 어긋난다.
    if (requestedPoint > 0 && params.pointsPort && params.userId) {
      const ok = await params.pointsPort.spend(
        {
          userId: params.userId,
          amount: requestedPoint,
          reason: `주문 결제 (${orderNo})`,
          refType: ORDER_POINT_REF,
          refId: orderNo,
        },
        tx,
      );
      if (!ok) {
        // 검증 후 차감 사이에 잔액이 줄었다 — 주문 전체를 되돌린다
        throw new ShopError(409, "포인트 잔액이 부족합니다. 다시 시도해주세요.");
      }
    }

    // ── 4. 주문 ────────────────────────────────────────
    await tx.execute(sql`
      INSERT INTO shop_orders (
        id, order_no, user_id, status,
        subtotal, discount, shipping_fee, zone_fee, zone_name, total, coupon_code, point_used,
        payment_method, payment_status,
        orderer_name, orderer_phone, orderer_email,
        receiver_name, receiver_phone, postcode, address1, address2, delivery_memo,
        guest_token, idempotency_key,
        grade_discount, grade_name, item_coupon_discount, cod_shipping_fee, hope_date
      ) VALUES (
        ${orderId}, ${orderNo}, ${params.userId ?? null}::uuid, 'pending',
        ${q.subtotal}, ${q.discount}, ${q.shippingFee}, ${q.zoneFee}, ${q.zoneName},
        ${q.total}, ${q.couponCode}, ${requestedPoint},
        ${method}, 'unpaid',
        ${orderer.ordererName}, ${orderer.ordererPhone}, ${orderer.ordererEmail ?? null},
        ${orderer.receiverName || orderer.ordererName}, ${orderer.receiverPhone || orderer.ordererPhone},
        ${orderer.postcode}, ${orderer.address1}, ${orderer.address2 ?? null}, ${orderer.deliveryMemo ?? null},
        ${guestToken}, ${idemKey},
        ${q.gradeDiscount}, ${q.gradeDiscount > 0 ? q.gradeName : null}, ${q.itemCouponDiscount},
        ${q.codShippingFee}, ${hopeDate}
      )
    `);

    // ── 5. 주문 항목 (가격 스냅샷) ─────────────────────
    for (const line of q.lines) {
      await tx.execute(sql`
        INSERT INTO shop_order_items
          (id, order_id, product_id, option_id, product_name, option_name, unit_price,
           quantity, line_total, tax_free, coupon_discount, is_supply, shipping_cod, point_earn)
        VALUES
          (${uuidv7()}, ${orderId}, ${line.productId}::uuid, ${line.optionId}::uuid,
           ${line.productName}, ${line.optionName}, ${line.unitPrice}, ${line.quantity},
           ${line.lineTotal}, ${line.taxFree}, ${line.couponDiscount ?? 0}, ${line.supply},
           ${/* 이 항목의 배송비를 받을 때 내는가 — 선불 · 착불이 섞인 주문에서 어느 상자를 착불로 보낼지 */
             line.shippingCod && hasOwnShipping(line)},
           ${
             /*
              * 상품별 구매 적립을 주문할 때 정해 둔다 — 비율이면 그 항목을 실제로 낸 금액(할인 · 포인트 사용 몫을 뺀,
              * 부분 반품과 같은 나눔 refunds.ts)에. 입금을 기다리는 동안 상품 설정이 바뀌어도 본 그대로 쌓인다.
              */
             lineEarn(line.pointMode, line.pointValue, line.quantity,
               line.lineTotal - itemDiscountShare(
                 { subtotal: q.subtotal, discount: q.discount, pointUsed: q.pointUsed, itemCouponDiscount: q.itemCouponDiscount },
                 { unitPrice: line.unitPrice, quantity: line.quantity, couponDiscount: line.couponDiscount ?? 0 },
                 line.quantity,
               ))
           })
      `);
      // 판매수량은 상품을 센다 — 쇼핑백 두 장이 "2개 팔림" 으로 인기순을 올리면 안 된다
      if (!line.supply) {
        await tx.execute(sql`
          UPDATE shop_products SET sold_count = sold_count + ${line.quantity} WHERE id = ${line.productId}::uuid
        `);
      }
    }

    await tx.execute(sql`
      INSERT INTO shop_order_events (id, order_id, from_status, to_status, note)
      VALUES (${uuidv7()}, ${orderId}, NULL, 'pending', '주문 접수')
    `);

    return orderNo;
  });

  /*
   * orderName 은 **PG 결제창에 뜨는 이름**이다. 주문번호만 보내면 손님은
   * 카드 승인 화면에서 "20260917-000001" 을 보고 무엇을 사는지 알 수 없다.
   * 주문 시점의 상품명을 쓴다(상품이 나중에 지워져도 남는 스냅샷과 같은 값).
   */
  const first = q.lines[0];
  const orderName = first
    ? q.lines.length > 1
      ? `${first.productName} 외 ${q.lines.length - 1}건`
      : String(first.productName)
    : orderNo;

  return { id: orderId, orderNo, total: q.total, guestToken, orderName };
}

/**
 * 주문 상태 변경.
 * 전이 규칙을 강제하고, 취소/환불이면 재고를 되돌린다.
 */
/**
 * 상태가 바뀐 뒤 알릴 곳.
 *
 * 왜 모듈 하나에 담아 두는가: `changeOrderStatus` 는 여덜 곳에서 불린다(주문 취소,
 * 관리자 단건·일괄, 결제 승인, 환불, 정기결제 두 곳). 호출부마다 "메일도 보내라"를
 * 손으로 붙이면 언젠가 한 곳이 빠지고, 그 경로만 조용해진다 — 손님은 발송 안내를
 * 받다가 어느 날부터 못 받는다. 전이가 일어나는 지점은 하나뿐이므로 여기서 알린다.
 * (결제 게이트웨이를 `registerGateway` 로 꽂는 것과 같은 방식이다.)
 *
 * **커밋 뒤에** 부른다. 트랜잭션 안에서 보내면 되돌려진 전이에도 메일이 나간다.
 */
export type OrderTransitionListener = (info: {
  orderId: string;
  from: OrderStatus;
  to: OrderStatus;
}) => void;

let transitionListener: OrderTransitionListener | null = null;

/** 플러그인 초기화에서 한 번 등록한다 */
export function onOrderTransition(listener: OrderTransitionListener | null): void {
  transitionListener = listener;
}

export async function changeOrderStatus(
  db: Db,
  orderId: string,
  to: OrderStatus,
  opts: {
    note?: string;
    actorId?: string | null;
    trackingNo?: string | null;
    /** 취소·환불 시 사용 포인트를 되돌리기 위해 필요 */
    pointsPort?: PointsPort | null;
    /**
     * 잠근 뒤 본 현재 상태가 이 중 하나일 때만 바꾼다. 아니면 **아무것도 하지 않고**
     * false 를 돌려준다(오류가 아니다).
     *
     * 자동 처리가 쓴다: 미결제 자동 취소는 "아직 결제대기인 주문" 을 골라 두었다가
     * 취소하는데, 그 사이 결제가 끝났을 수 있다. 결제완료→취소 는 허용된 전이라
     * 조건 없이 부르면 **결제된 주문을 환불 없이 취소한다.**
     */
    onlyFrom?: OrderStatus[];
  } = {},
): Promise<boolean> {
  /** 실제로 바뀌었는가 — 멱등 반환과 구분해야 알림이 두 번 가지 않는다 */
  let changed: OrderStatus | null = null;

  await db.transaction(async (tx) => {
    // 동시 상태 변경 방지 — 주문 행을 잠근다 (FOR UPDATE는 트랜잭션 안에서만 유효)
    const { rows } = await tx.execute(sql`
      SELECT status FROM shop_orders WHERE id = ${orderId}::uuid FOR UPDATE
    `);
    const current = rows[0]?.status as OrderStatus | undefined;
    if (!current) throw new ShopError(404, "주문을 찾을 수 없습니다.");

    if (current === to) return; // 멱등
    if (opts.onlyFrom && !opts.onlyFrom.includes(current)) return;
    if (!STATUS_TRANSITIONS[current].includes(to)) {
      /*
       * 화면이 쓰는 말로 말한다.
       *
       * 전에는 `"paid" 상태에서 "shipped" 로 변경할 수 없습니다` 였다. 운영자는
       * 화면에서 "결제완료"·"배송중" 을 골랐는데 오류만 내부 코드로 말한다 —
       * 자기가 무엇을 눌렀는지조차 헷갈린다. 게다가 **다음에 무엇을 해야 하는지**
       * 말하지 않았다(결제완료에서 배송중으로 가려면 상품준비중을 거쳐야 한다).
       */
      const next = STATUS_TRANSITIONS[current].map((s) => label(STATUS_LABEL[s])).join(" · ");
      throw new ShopError(
        400,
        t("err.badTransition", { from: label(STATUS_LABEL[current]), to: withJosa(label(STATUS_LABEL[to]), "으로/로") }) +
          " " + (next ? t("err.nextStates", { states: next }) : t("err.noNextState")),
      );
    }

    // 취소/환불이면 포인트와 쿠폰을 정리한다 — 재고 복원과 같은 트랜잭션에서 해야 부분 실패가 남지 않는다.
    // 주문 행은 한 번만 읽는다.
    if (STOCK_RESTORING.includes(to)) {
      const { rows: order } = await tx.execute(sql`
        SELECT user_id, order_no, point_used, coupon_code FROM shop_orders WHERE id = ${orderId}::uuid
      `);
      const o = order[0];

      // 부분 반품에서 이미 정리되었을 수 있다 — refund·revoke 는 (refType, refId) 기준으로 멱등하다
      await restoreOrderPoints(opts.pointsPort, {
        userId: o?.user_id ? String(o.user_id) : null,
        orderNo: String(o?.order_no ?? ""),
        pointUsed: Number(o?.point_used ?? 0),
        // 원장에 남는 사유 — 저장되는 데이터라 번역하지 않는다 (화면 문구가 아니다)
        cause: to === "cancelled" ? "취소" : "환불",
      }, tx);

      // 취소면 발급형 쿠폰을 쿠폰함에 되돌린다.
      //
      // 결제 실패로 주문이 취소되는 것은 흔한 일이고, 그때 지급받은 쿠폰이
      // 사라지면 "쿠폰을 먹었다"는 문의가 된다. **환불(refunded)에는 되돌리지
      // 않는다** — 물건을 받아보고 반품하며 쿠폰까지 돌려받으면, 쿠폰으로 산
      // 것을 무한히 반복할 수 있다.
      //
      // 쿠폰의 **전체 사용 수**도 되돌린다(취소는 끝 상태라 한 번만 온다). 전에는 쿠폰함만 되돌려, 선착순
      // 한도(usage_limit)가 있는 쿠폰을 결제 실패·입금 기한 초과로 취소된 주문이 영구히 먹었다 — 100장 쿠폰이
      // 실제로는 몇 장 쓰이지 않고 "소진" 됐다. 1인당 한도는 이미 취소된 주문을 세지 않는다(같은 기준).
      if (to === "cancelled" && o?.order_no) {
        await tx.execute(sql`
          UPDATE shop_user_coupons SET used_at = NULL, used_order_no = NULL
          WHERE used_order_no = ${String(o.order_no)}
        `);
        if (o.coupon_code) {
          await tx.execute(sql`
            UPDATE shop_coupons SET used_count = greatest(0, used_count - 1)
            WHERE upper(code) = upper(${String(o.coupon_code)})
          `);
        }
      }
    }

    // 취소/환불이면 재고 복원.
    //
    // **아직 살아 있는 수량만** 되돌린다. 부분 반품으로 이미 복원된 수량을
    // 또 되돌리면 판 것보다 많은 재고가 생긴다 — 세 개 중 하나를 반품한 뒤
    // 주문 전체를 취소하면 네 개가 복원된다.
    if (STOCK_RESTORING.includes(to)) {
      const { rows: items } = await tx.execute(sql`
        SELECT id, product_id, option_id, is_supply, quantity - cancelled_qty AS live
        FROM shop_order_items WHERE order_id = ${orderId}::uuid
      `);
      for (const it of items) {
        const live = Number(it.live);
        if (live <= 0) continue;
        await restoreItemStock(tx, it, live);
        // 취소 수량을 채워 "이 항목은 더 이상 살아 있지 않다"를 기록한다.
        // 이후의 반품 신청이 이 수량을 다시 요청하지 못하게 막는다.
        await tx.execute(sql`
          UPDATE shop_order_items SET cancelled_qty = quantity WHERE id = ${String(it.id)}::uuid
        `);
      }
    }

    const paidAt = to === "paid" ? sql`now()` : sql`paid_at`;
    // 배송 완료 시각은 **청약철회 기간(7일)의 기산점**이다.
    // 기록하지 않으면 "언제까지 반품할 수 있는가"를 계산할 수 없다.
    const deliveredAt = to === "delivered" ? sql`now()` : sql`delivered_at`;
    const paymentStatus = to === "paid" ? "paid" : to === "refunded" ? "refunded" : null;

    await tx.execute(sql`
      UPDATE shop_orders SET
        status = ${to},
        paid_at = ${paidAt},
        -- 결제 전이마다 "알림이 끝났나" 를 다시 비운다. 결제 → 취소 → 다시 결제에서 두 번째 알림이 실패해도
        -- 첫 번째의 완료 표시가 남아 재처리(sweep)가 건너뛰지 않게 (order-lifecycle.ts)
        paid_announced_at = ${to === "paid" ? sql`NULL` : sql`paid_announced_at`},
        delivered_at = ${deliveredAt},
        payment_status = coalesce(${paymentStatus}, payment_status),
        tracking_no = coalesce(${opts.trackingNo ?? null}, tracking_no),
        cancelled_reason = coalesce(${to === "cancelled" ? (opts.note ?? null) : null}, cancelled_reason),
        updated_at = now()
      WHERE id = ${orderId}::uuid
    `);

    await tx.execute(sql`
      INSERT INTO shop_order_events (id, order_id, from_status, to_status, note, actor_id)
      VALUES (${uuidv7()}, ${orderId}, ${current}, ${to}, ${opts.note ?? null}, ${opts.actorId ?? null}::uuid)
    `);
    changed = current;
  });

  // 커밋된 뒤에만 알린다 — 되돌려진 전이에 메일이 나가서는 안 된다.
  // 멱등 반환(current === to)이면 changed 가 비어 있어 알리지 않는다.
  if (changed) transitionListener?.({ orderId, from: changed, to });
  return changed !== null;
}

/**
 * 주문번호: YYYYMMDD-NNNNNN
 *
 * 순번은 시퀀스에서 받는다. count(*)+1 로 만들면 동시 주문이 같은 번호를 만들어
 * unique 제약에 걸린다(실제로 발생했던 버그). 시퀀스는 트랜잭션 롤백과 무관하게
 * 원자적으로 증가하므로 경합이 없다 — 번호가 건너뛸 수 있지만 중복은 없다.
 */
/**
 * 주문번호.
 *
 * export 하는 이유: 개인결제도 같은 형식·같은 시퀀스를 써야 한다.
 * 따로 만들면 번호가 겹치거나 형식이 달라지고, 매출 집계가 주문을 두 종류로
 * 보게 된다.
 */
export async function nextOrderNo(db: Db): Promise<string> {
  const { rows } = await db.execute(sql`
    SELECT to_char(now(), 'YYYYMMDD') AS day, nextval('shop_order_no_seq') AS seq
  `);
  const day = String(rows[0]?.day ?? "00000000");
  const seq = String(rows[0]?.seq ?? 1).padStart(6, "0");
  return `${day}-${seq}`;
}

function validateOrderer(o: OrdererInput): void {
  const required: Array<keyof OrdererInput> = ["ordererName", "ordererPhone", "postcode", "address1"];
  /*
   * 어느 칸인지 함께 알려준다 — 화면이 그 칸으로 데려간다(주문서에는 칸이 여덟 개다).
   *
   * 칸 이름이 문장 안에 들어가므로 **원문=키** 규칙(오류 문장의 gettext 치환)이
   * 통하지 않는다 — 완성된 문장이 카탈로그에 없기 때문이다. 이런 문장은 조각을
   * 카탈로그에서 꺼내 맞춰야 한다. 조사는 한국어에서만 붙인다: "주문자 이름을"
   * 은 맞지만 영어 라벨에 을/를 을 붙이면 안 된다.
   */
  for (const key of required) {
    if (String(o?.[key] ?? "").trim()) continue;
    const label = t(`order.field.${key}`);
    throw new ShopError(
      400,
      t("order.required", { label: localeTag() === "ko-KR" ? josa(label, "을/를") : label }),
      String(key),
    );
  }
  if (!/^[0-9\-+() ]{7,30}$/.test(o.ordererPhone.trim())) {
    throw new ShopError(400, "연락처 형식이 올바르지 않습니다.", "ordererPhone");
  }
  if (o.ordererEmail && !/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(o.ordererEmail)) {
    throw new ShopError(400, "이메일 형식이 올바르지 않습니다.", "ordererEmail");
  }
}
