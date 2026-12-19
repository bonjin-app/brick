import { sql } from "drizzle-orm";
import { orderShipping, productShipping } from "./shipping.js";
import { pointMode, type PointMode } from "./product-point.js";
import { couponExcludedSql } from "./coupon-exclusion.js";
import type { Db, ShopSettings } from "./types.js";
import { ShopError } from "./types.js";
import { findZoneFee } from "./wishlist.js";
import { t, money } from "./i18n.js";

export interface PricedLine {
  /** 호출자가 넘긴 참조값 (장바구니 항목 id 등). 관대 모드에서 항목이 건너뛰어져도
   *  인덱스로 짝을 맞추다 어긋나는 것을 막는다 */
  ref?: string;
  productId: string;
  optionId: string | null;
  productName: string;
  optionName: string | null;
  /**
   * 추가옵션 항목 (영카트 io_type 1 — 쇼핑백 · 선물 포장). 단가는 그 옵션의 금액만이고,
   * 같은 상품의 본 항목(추가옵션이 아닌 줄)과 함께일 때만 살 수 있다. 구매수량 제한 · 수량별 배송비 ·
   * 상품별 적립은 본 항목만 센다.
   */
  supply: boolean;
  slug: string;
  imageUrl: string | null;
  unitPrice: number;
  quantity: number;
  lineTotal: number;
  freeShipping: boolean;
  /** 상품별 배송비 (null 이면 쇼핑몰 기본) · 조건부 무료 기준 · 수량별 — shipping.ts */
  shippingFee: number | null;
  shippingFreeOver: number;
  shippingPerQty: number;
  /** 착불 — 상품별 배송비를 받을 때 낸다 (Quote.codShippingFee). 손님이 고르는 상품은 손님이 착불을 골랐을 때 */
  shippingCod: boolean;
  /** 손님이 선불 · 착불을 고르는 상품 — 주문서가 고르는 칸을 그린다 (QuoteOptions.codChoice) */
  shippingChoice: boolean;
  /** 상품별 구매 적립 — product-point.ts (default 면 포인트 확장의 적립률) */
  pointMode: PointMode;
  pointValue: number;
  /** 최소 · 최대 구매수량 — 한 주문에서 이 상품(옵션을 모두 더한 수량). 0 이면 제한 없음 */
  minQty: number;
  maxQty: number;
  /**
   * 면세 상품인가 (도서·농수산물 등).
   *
   * 주문 항목에 **스냅샷으로 남긴다** — 상품 설정이 나중에 바뀌어도
   * 이미 신고한 증빙 금액이 흔들리면 안 된다.
   */
  taxFree: boolean;
  /** 성인 상품 — 본인인증으로 19세 이상임을 확인한 회원만 주문할 수 있다 */
  adultOnly: boolean;
  /** 쿠폰 적용 제외 상품 — 어느 쿠폰도 이 항목을 깎지 않는다 (coupon-exclusion.ts) */
  couponExcluded: boolean;
  /** 현재 남은 재고 (null이면 무한) */
  stock: number | null;
  /**
   * 그 재고가 어디의 것인가 — 주문이 **같은 곳에서** 깎는다(orders.ts). 옵션 재고를 비운 옵션은 상품 재고로 판다.
   * 예전에는 견적이 상품 재고로 보고 주문은 옵션에서 깎으려다 "재고 부족" 으로 그 옵션을 아예 팔지 못했다.
   */
  stockFrom: "option" | "product" | null;
  /** 지금 이 수량으로 주문 가능한가 */
  available: boolean;
  /** 주문할 수 없는 이유 (available=false일 때) */
  issue?: string;
  /**
   * 이 항목이 진 상품 · 분류 쿠폰 할인 — 주문 항목에 적어 부분 반품 · 상품별 매출이 쓴다(refunds.ts).
   * 주문 전체 쿠폰은 여기에 적지 않는다(0) — 쿠폰 적용 제외 상품이 함께 담겨 있을 때만 나머지 항목에 나눠 적는다
   * (제외 상품을 반품하면 그 상품이 지지 않은 할인을 떼지 않게).
   */
  couponDiscount?: number;
}

export interface Quote {
  lines: PricedLine[];
  subtotal: number;
  /** 총 할인 = couponDiscount + gradeDiscount. 주문의 discount 컬럼에 그대로 간다 */
  discount: number;
  /** 분해 — 내역 화면이 "무엇이 얼마였는지"를 보여줘야 한다 */
  couponDiscount: number;
  /** 발급형 쿠폰이면 주문 생성이 쿠폰함 사용 처리에 쓴다 */
  couponId: string | null;
  /** 항목에 나눠 적은 쿠폰 할인의 합 (주문 전체 쿠폰이면 0 — 쿠폰 적용 제외 상품이 함께 담겼을 때만 할인 전부) */
  itemCouponDiscount: number;
  couponRequiresIssue: boolean;
  gradeDiscount: number;
  gradeName: string | null;
  /** 포인트로 결제한 금액 (brick-point가 설치된 경우) */
  pointUsed: number;
  shippingFee: number;
  /**
   * 착불 배송비 — 착불 상품(shipping_cod)의 상품별 배송비 합. total 에 들지 않는다(받을 때 기사에게 낸다).
   * 장바구니 · 주문서 · 주문 조회 · 메일이 "받을 때 N원" 으로 알린다 — 알리지 않으면 손님은 배송비가 없는 줄 안다.
   */
  codShippingFee: number;
  /** 무료배송까지 남은 금액 (배송비가 없거나 기준이 없으면 0) */
  freeShippingRemaining: number;
  /**
   * 지역별 추가 배송비 (제주·도서산간).
   *
   * shippingFee 와 따로 두는 이유: 주문서에 "배송비 3,000 + 지역 추가 3,000"으로
   * 나눠 보여줘야 고객이 왜 6,000원인지 안다. 합쳐 두면 항의가 들어온다.
   */
  zoneFee: number;
  zoneName: string | null;
  total: number;
  couponCode: string | null;
  /** 쿠폰을 적용하지 못한 이유 (관대 모드에서만 채워진다) */
  couponError?: string;
  /** 주문할 수 없는 항목이 있는가 */
  hasUnavailable: boolean;
}

export interface QuoteOptions {
  /**
   * 배송지 우편번호 — 지역별 추가 배송비를 계산한다.
   *
   * 없으면 추가비 0이다. 주문서에서 주소를 입력하기 전에도 견적을 보여줘야 하므로
   * 필수로 만들지 않는다 — 대신 주소를 넣으면 금액이 갱신된다.
   */
  postcode?: string | null;
  /**
   * 회원 등급 혜택 — 호출자가 grades.gradeOf() 로 읽어 넘긴다.
   *
   * pricing 은 회원 테이블을 모른다(포인트와 같은 관심사 분리). 여기서
   * 조회까지 하면 장바구니 견적마다 회원 조인이 돌고, 비회원 경로가 지저분해진다.
   */
  grade?: { name: string; discountRate: number } | null;
  /**
   * 주문자 회원 id — 쿠폰의 회원 조건(1인 제한·첫 구매·등급·발급형)을
   * 검사하는 데 쓴다. 비회원이면 null 이고, 그 조건이 있는 쿠폰은 거절된다.
   */
  userId?: string | null;
  /**
   * 포인트 사용 요청액. 실제 사용 가능액은 호출자가 포인트 서비스로 검증해 넘긴다.
   * (pricing은 금액 계산만 하고 포인트 잔액을 모른다 — 관심사 분리)
   */
  pointUsed?: number;
  /**
   * true(기본)면 재고 부족·판매중지를 예외로 던진다 — 주문 생성 시.
   * false면 해당 항목을 available=false로 표시하고 합계에서 제외한다 — 장바구니 조회 시.
   *
   * 장바구니 조회가 재고 부족으로 실패하면 사용자가 장바구니를 볼 수도, 수량을
   * 줄일 수도 없게 된다. 다른 사람이 먼저 구매하는 것은 정상 상황이므로
   * 화면이 깨지지 않아야 한다.
   */
  enforceStock?: boolean;
  /**
   * 주문자가 청소년보호법상 성인인가 — 성인 상품이 있을 때만 부른다(본인인증 조회를 아낀다).
   *
   * 없으면 **성인이 아닌 것으로 본다.** 새 호출 경로가 이것을 빠뜨렸을 때 성인 상품이
   * 조용히 팔리는 쪽이 아니라 막히는 쪽으로 틀려야 한다.
   */
  isAdult?: () => Promise<boolean>;
  /**
   * 손님이 배송비를 받을 때 내기로 고른 상품 id (영카트 it_sc_method 2 "사용자선택").
   *
   * 고를 수 있는 상품(shipping_choice)에만 듣는다 — 선불 상품의 id 를 보내도 착불이 되지 않고,
   * 착불 상품은 보내지 않아도 착불이다. 없으면 모두 선불(영카트 상품 화면의 첫 선택과 같다).
   */
  codChoice?: readonly string[] | null;
}

/**
 * 금액 계산 — **항상 서버에서 DB 가격으로 다시 계산한다.**
 * 클라이언트가 보낸 가격을 신뢰하면 가격 조작이 가능하다.
 *
 * 모든 금액은 원 단위 integer. 퍼센트 할인은 Math.floor로 절사한다.
 */
/** uuid 모양 (버전은 가리지 않는다 — 옮겨 온 상품은 v4 다) */
const UUID_SHAPE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

export async function quote(
  db: Db,
  items: Array<{ productId: string; optionId?: string | null; quantity: number; ref?: string }>,
  settings: ShopSettings,
  couponCode?: string | null,
  opts: QuoteOptions = {},
): Promise<Quote> {
  const strict = opts.enforceStock !== false;
  const codChosen = new Set(
    (Array.isArray(opts.codChoice) ? opts.codChoice : []).slice(0, 200).map((v) => String(v).toLowerCase()),
  );
  if (!items.length) {
    if (strict) throw new ShopError(400, "주문할 상품이 없습니다.");
    return {
      lines: [], subtotal: 0, discount: 0, couponDiscount: 0, couponId: null,
      couponRequiresIssue: false, itemCouponDiscount: 0, gradeDiscount: 0,
      gradeName: null, pointUsed: 0, shippingFee: 0, codShippingFee: 0, freeShippingRemaining: 0,
      zoneFee: 0, zoneName: null, total: 0,
      couponCode: null, hasUnavailable: false,
    };
  }

  const lines: PricedLine[] = [];
  /** 성인 여부는 한 번만 묻는다 (성인 상품이 여럿이어도) */
  let adult: boolean | null = null;
  for (const item of items) {
    const qty = Math.floor(Number(item.quantity));
    if (!Number.isFinite(qty) || qty < 1 || qty > 999) {
      throw new ShopError(400, "수량은 1~999 사이여야 합니다.");
    }
    /*
     * 상품·옵션 id 는 uuid 모양이어야 한다. 아니면 **없는 상품**이다 — 그대로 ::uuid 로 캐스팅하면
     * PG 가 "invalid input syntax for type uuid" 를 던져 500 이 났다(빈 productId 하나로 재현된다).
     * 손님이 고칠 수 있는 입력 오류를 서버 고장으로 보고하면 안 된다.
     */
    const productId = String(item.productId ?? "");
    const optionId = item.optionId == null || item.optionId === "" ? null : String(item.optionId);
    if (!UUID_SHAPE.test(productId) || (optionId !== null && !UUID_SHAPE.test(optionId))) {
      if (strict) throw new ShopError(404, "상품을 찾을 수 없습니다.");
      continue;
    }

    const { rows } = await db.execute(sql`
      SELECT p.id, p.slug, p.name, p.price, p.stock, p.status, p.free_shipping, p.tax_free,
             p.shipping_fee, p.shipping_free_over, p.shipping_per_qty, p.shipping_cod, p.shipping_choice, p.buy_min_qty, p.buy_max_qty,
             p.point_mode, p.point_value, p.adult_only, coalesce(p.thumb_url, p.image_url) AS image_url,
             ${couponExcludedSql} AS coupon_excluded,
             o.id AS option_id, o.name AS option_name, o.extra_price, o.stock AS option_stock, o.is_active,
             o.kind AS option_kind
      FROM shop_products p
      LEFT JOIN shop_product_options o
        ON o.id = ${optionId}::uuid AND o.product_id = p.id
      WHERE p.id = ${productId}::uuid
      LIMIT 1
    `);
    const row = rows[0];
    if (!row) {
      if (strict) throw new ShopError(404, "상품을 찾을 수 없습니다.");
      continue; // 삭제된 상품은 장바구니에서 조용히 제외
    }

    const supply = Boolean(row.option_id) && row.option_kind === "supply";
    // 옵션 재고가 지정되어 있으면 그것이, 없으면 상품 재고가 기준이다.
    // 추가옵션은 제 재고만 — 비우면 무한이다(쇼핑백이 상품 재고를 깎으면 안 된다)
    const stock =
      row.option_id && row.option_stock !== null
        ? Number(row.option_stock)
        : supply || row.stock === null
          ? null
          : Number(row.stock);

    const stockFrom: PricedLine["stockFrom"] =
      row.option_id && row.option_stock !== null ? "option" : stock === null ? null : "product";

    // 추가옵션은 그 금액만 — 상품가에 더하면 쇼핑백 하나가 상품 한 개 값이 된다
    const unitPrice = supply ? Number(row.extra_price ?? 0) : Number(row.price) + Number(row.extra_price ?? 0);
    let issue: string | undefined;

    if (row.status !== "selling") issue = "판매중이 아닙니다";
    else if (item.optionId && !row.option_id) issue = "선택한 옵션이 없습니다";
    else if (item.optionId && row.is_active === false) issue = "선택한 옵션을 판매하지 않습니다";
    else if (stock !== null && stock <= 0) issue = "품절되었습니다";
    else if (stock !== null && stock < qty) issue = `재고가 ${stock}개만 남았습니다`;

    const adultOnly = Boolean(row.adult_only);
    if (adultOnly && adult === null) adult = opts.isAdult ? await opts.isAdult().catch(() => false) : false;
    const adultBlocked = adultOnly && !adult;
    if (adultBlocked && strict && !issue) {
      /*
       * 청소년보호법 제16조 — 나이를 확인하기 전에 팔 수 없다. field 로 "identity" 를 주면
       * 주문서가 본인인증 화면으로 가는 길을 함께 보여준다.
       */
      throw new ShopError(403, "성인 인증이 필요한 상품이 있습니다. 본인인증을 마친 뒤 주문해주세요.", "identity");
    }

    if (issue && strict) {
      // 주문 시에는 명확한 에러로 막는다
      const status = issue.includes("재고") || issue.includes("품절") ? 409 : 400;
      throw new ShopError(status, `"${row.name}" ${issue}.`);
    }

    lines.push({
      ...(item.ref ? { ref: item.ref } : {}),
      productId: String(row.id),
      optionId: row.option_id ? String(row.option_id) : null,
      productName: String(row.name),
      optionName: row.option_name ? String(row.option_name) : null,
      supply,
      slug: String(row.slug),
      // 확인되지 않은 손님의 장바구니에는 성인 상품 사진을 싣지 않는다 — 목록과 같은 규칙
      imageUrl: row.image_url && !adultBlocked ? String(row.image_url) : null,
      unitPrice,
      quantity: qty,
      lineTotal: unitPrice * qty,
      ...productShipping(row),
      // 손님이 고르는 상품은 손님이 착불을 골랐을 때만 착불 — 계산(shipping.ts)은 shippingCod 하나만 본다
      shippingCod: row.shipping_cod === true || (row.shipping_choice === true && codChosen.has(String(row.id))),
      // 상품별 적립(1개마다 N점)은 상품에 — 쇼핑백 한 장마다 쌓이지 않게 추가옵션은 쇼핑몰 적립률을 따른다
      pointMode: supply ? "default" : pointMode(row.point_mode),
      pointValue: Math.max(0, Number(row.point_value ?? 0) || 0),
      minQty: Math.max(0, Number(row.buy_min_qty ?? 0) || 0),
      maxQty: Math.max(0, Number(row.buy_max_qty ?? 0) || 0),
      taxFree: Boolean(row.tax_free),
      couponExcluded: row.coupon_excluded === true,
      adultOnly,
      stock,
      stockFrom,
      available: !issue,
      ...(issue ? { issue } : {}),
    });
  }

  /*
   * 최소 · 최대 구매수량 (영카트 it_buy_min_qty · it_buy_max_qty) — 옵션이 달라도 한 상품으로 더한다.
   * 항목마다 보면 500ml 1 + 2L 1 처럼 옵션을 나눠 담아 "2개부터" 를 피하거나 "3개까지" 를 넘긴다.
   * 장바구니에서는 그 상품의 항목을 모두 살 수 없음으로 두고 까닭을 적는다(손님이 수량을 고친다).
   */
  // 추가옵션 수량은 세지 않는다(영카트도 선택옵션만 센다) — "2개부터" 를 쇼핑백 두 장으로 채우면 안 된다
  const qtyByProduct = new Map<string, number>();
  for (const l of lines) if (l.available && !l.supply) qtyByProduct.set(l.productId, (qtyByProduct.get(l.productId) ?? 0) + l.quantity);
  for (const l of lines) {
    if (!l.available || l.supply) continue;
    const sum = qtyByProduct.get(l.productId) ?? 0;
    const qtyIssue = l.minQty > 0 && sum < l.minQty ? t("issue.minQty", { n: l.minQty })
      : l.maxQty > 0 && sum > l.maxQty ? t("issue.maxQty", { n: l.maxQty })
      : null;
    if (!qtyIssue) continue;
    if (strict) throw new ShopError(400, `"${l.productName}" ${qtyIssue}.`);
    l.available = false;
    l.issue = qtyIssue;
  }

  /*
   * 추가옵션만 사는 것은 막는다 — 같은 상품의 본 항목을 살 수 있을 때만(영카트 cartupdate 도 선택옵션 없이는 막는다).
   * 본 항목을 지우거나 그것이 품절이면 쇼핑백만 남는다. 장바구니에서는 까닭을 적고 주문에서는 막는다.
   * 구매수량 판정 **뒤에** 본다 — 수량이 모자라 본 항목을 못 사면 추가옵션도 못 산다.
   */
  const mainProducts = new Set(lines.filter((l) => l.available && !l.supply).map((l) => l.productId));
  for (const l of lines) {
    if (!l.available || !l.supply || mainProducts.has(l.productId)) continue;
    const supplyIssue = t("issue.supplyAlone");
    if (strict) throw new ShopError(400, `"${l.productName} · ${l.optionName}" ${supplyIssue}.`);
    l.available = false;
    l.issue = supplyIssue;
  }

  // 합계는 주문 가능한 항목만 (품절 상품이 금액에 섞이면 안 된다)
  const payable = lines.filter((l) => l.available);
  const subtotal = payable.reduce((sum, l) => sum + l.lineTotal, 0);

  let couponDiscount = 0;
  let appliedCode: string | null = null;
  let couponId: string | null = null;
  let couponRequiresIssue = false;
  let couponError: string | undefined;
  try {
    const applied = await applyCoupon(db, payable, subtotal, couponCode, opts.userId ?? null);
    couponDiscount = applied.discount;
    for (const [line, share] of applied.shares) line.couponDiscount = share;
    appliedCode = applied.code;
    couponId = applied.couponId;
    couponRequiresIssue = applied.requiresIssue;
  } catch (err) {
    if (strict) throw err;
    // 장바구니 조회에서는 쿠폰 문제로 화면이 깨지지 않게 한다
    couponError = err instanceof Error ? err.message : String(err);
  }

  // 등급 할인 — 상품 금액 기준. 쿠폰과 **각각 subtotal 에서** 계산한다.
  // 순차 적용(쿠폰 후 잔액에 등급율)은 적용 순서에 따라 금액이 달라져
  // "왜 이 금액인가"를 설명할 수 없다. 합이 상품 금액을 넘으면 잘라낸다.
  const gradeRate = Math.max(0, Math.min(50, Number(opts.grade?.discountRate ?? 0)));
  const gradeDiscount = Math.min(
    Math.floor((subtotal * gradeRate) / 100),
    Math.max(0, subtotal - couponDiscount),
  );
  const discount = couponDiscount + gradeDiscount;

  const shipping = orderShipping(payable, subtotal, discount, settings);
  const shippingFee = shipping.fee;
  /*
   * 무료배송까지 남은 금액 — 장바구니가 "12,000원 더 담으면 무료배송" 을 말한다.
   * 배송비를 정하는 규칙(할인 뒤 금액 ≥ 기준) 바로 옆에서 센다. 화면이 따로 빼면 쿠폰을 쓴 손님에게
   * "무료배송" 이라 하고 배송비를 받는다.
   */
  const freeShippingRemaining = shipping.baseFee > 0 && settings.freeShippingOver > 0
    ? Math.max(0, settings.freeShippingOver - shipping.baseAmount)
    : 0;

  // 지역별 추가 배송비 (제주·도서산간).
  //
  // 기본 배송비가 0(무료배송)이어도 지역 추가비는 붙는다 — 도서산간 운송료는
  // 실제로 발생하는 비용이고, 무료배송 정책이 그것까지 흡수한다고 볼 수 없다.
  // 살 것이 하나도 없으면(payable 이 빈 경우) 추가비도 0이다.
  let zoneFee = 0;
  let zoneName: string | null = null;
  if (payable.length && opts.postcode) {
    const zone = await findZoneFee(db, opts.postcode);
    if (zone) {
      zoneFee = zone.extraFee;
      zoneName = zone.name;
    }
  }

  // 포인트는 쿠폰 할인 후 상품금액까지만 쓸 수 있다.
  // 배송비까지 포인트로 덮으면 총액이 0이 되어 PG 승인이 불가능해지고,
  // 마이너스 총액도 막아야 한다.
  const payableGoods = Math.max(0, subtotal - discount);
  const pointUsed = Math.max(0, Math.min(Math.floor(opts.pointUsed ?? 0), payableGoods));

  return {
    lines,
    subtotal,
    discount,
    couponDiscount,
    couponId,
    couponRequiresIssue,
    itemCouponDiscount: payable.reduce((sum, l) => sum + (l.couponDiscount ?? 0), 0),
    gradeDiscount,
    gradeName: gradeDiscount > 0 || opts.grade ? (opts.grade?.name ?? null) : null,
    pointUsed,
    shippingFee,
    codShippingFee: shipping.codFee,
    freeShippingRemaining,
    zoneFee,
    zoneName,
    total: subtotal - discount - pointUsed + shippingFee + zoneFee,
    couponCode: appliedCode,
    ...(couponError ? { couponError } : {}),
    hasUnavailable: lines.some((l) => !l.available),
  };
}

/**
 * 쿠폰의 회원별 조건 — 1인당 한도 · 첫 구매 전용. 견적에서 한 번, **주문 트랜잭션 안에서 회원별 잠금을
 * 건 뒤** 한 번 더 부른다(orders.ts). 견적에서만 보면 같은 회원이 두 주문을 동시에 넣을 때 둘 다 아직
 * 이력이 없어 통과한다.
 *
 * 첫 구매는 결제된 주문이 없는 것 — 그리고 **첫 구매 쿠폰을 이미 쓴, 취소되지 않은 주문**도 없는 것이다.
 * 결제된 주문만 셌더니, 입금 대기 주문에 첫 구매 쿠폰을 쓰고 곧바로 다음 주문에도 쓸 수 있었다(동시일 필요도
 * 없다 — 둘 다 입금하면 둘 다 할인). 쿠폰 없이 넣어 둔 입금 대기 주문은 막지 않는다(그 손님은 아직 첫 구매다).
 * 앞의 주문이 취소되면 다시 쓸 수 있다.
 */
export async function assertCouponMemberUse(
  db: Pick<Db, "execute">,
  c: Record<string, unknown>, // code · per_user_limit · first_purchase_only
  userId: string,
): Promise<void> {
  if (c.per_user_limit !== null && c.per_user_limit !== undefined) {
    // 별도 카운터가 아니라 주문 이력으로 센다 — 카운터는 취소 때 되돌리는 것을
    // 잊는 순간부터 어긋난다. 취소된 주문은 사용으로 치지 않는다.
    const { rows: used } = await db.execute(sql`
      SELECT count(*) AS n FROM shop_orders
      WHERE user_id = ${userId}::uuid AND upper(coupon_code) = ${String(c.code).toUpperCase()}
        AND status <> 'cancelled'
    `);
    if (Number(used[0]?.n ?? 0) >= Number(c.per_user_limit)) {
      throw new ShopError(400, "이 쿠폰의 1인당 사용 한도를 모두 사용하셨습니다.");
    }
  }
  if (c.first_purchase_only === true) {
    const { rows: bought } = await db.execute(sql`
      SELECT 1 FROM shop_orders o
      WHERE o.user_id = ${userId}::uuid AND (o.paid_at IS NOT NULL OR (o.status <> 'cancelled' AND EXISTS (
        SELECT 1 FROM shop_coupons k WHERE upper(k.code) = upper(o.coupon_code) AND k.first_purchase_only = true
      )))
      LIMIT 1
    `);
    if (bought.length) throw new ShopError(400, "첫 구매 고객만 사용할 수 있는 쿠폰입니다.");
  }
}

/** 쿠폰의 할인 대상 이름 — 쿠폰함 · 쿠폰존이 "○○ 상품에만" 을 보인다. 쿠폰 별칭은 `c` */
export const couponTargetNameSql = sql`CASE c.target_type
  WHEN 'product' THEN (SELECT name FROM shop_products WHERE id = c.target_product_id)
  WHEN 'category' THEN (SELECT name FROM shop_categories WHERE id = c.target_category_id) END`;

/** 쿠폰함 · 쿠폰존의 "○○ 상품에만" 한 줄 — 주문 전체 쿠폰이면 null */
export function couponTargetNote(type: unknown, name: unknown): string | null {
  if (type !== "product" && type !== "category") return null;
  return t(type === "product" ? "coupons.forProduct" : "coupons.forCategory", { name: String(name ?? "") });
}

/**
 * 상품 · 분류 쿠폰이 깎을 수 있는 항목 — 그 상품, 또는 그 분류와 아래 분류의 상품.
 * 대상이 지워졌으면 null(쓸 수 없는 쿠폰) — 주문 전체로 넓히지 않는다.
 */
async function couponTargetLines(
  db: Db,
  lines: PricedLine[],
  c: Record<string, unknown>,
): Promise<{ lines: PricedLine[]; name: string } | null> {
  // 어느 칸을 쓰는지는 할인 대상이 정한다 — 다른 칸에 남은 값은 보지 않는다
  const targetId = String((c.target_type === "product" ? c.target_product_id : c.target_category_id) ?? "");
  if (!targetId) return null;
  if (c.target_type === "product") {
    const { rows } = await db.execute(sql`SELECT name FROM shop_products WHERE id = ${targetId}::uuid LIMIT 1`);
    if (!rows[0]) return null;
    return { lines: lines.filter((l) => l.productId === targetId), name: String(rows[0].name) };
  }
  const { rows: cat } = await db.execute(sql`SELECT name FROM shop_categories WHERE id = ${targetId}::uuid LIMIT 1`);
  if (!cat[0]) return null;
  const ids = [...new Set(lines.map((l) => l.productId))];
  if (!ids.length) return { lines: [], name: String(cat[0].name) };
  const { rows } = await db.execute(sql`
    WITH RECURSIVE sub AS (
      SELECT id, 0 AS depth FROM shop_categories WHERE id = ${targetId}::uuid
      UNION ALL
      SELECT c.id, sub.depth + 1 FROM shop_categories c JOIN sub ON c.parent_id = sub.id WHERE sub.depth < 10
    )
    SELECT p.id::text AS id FROM shop_products p
    WHERE p.category_id IN (SELECT id FROM sub)
      AND p.id IN (${sql.join(ids.map((id) => sql`${id}::uuid`), sql`, `)})
  `);
  const inCat = new Set(rows.map((r) => String(r.id)));
  return { lines: lines.filter((l) => inCat.has(l.productId)), name: String(cat[0].name) };
}

/**
 * 쿠폰 검증 및 할인액 계산.
 *
 * 주문 전체 쿠폰은 상품 합계에서, 상품 · 분류 쿠폰은 **대상 항목의 합계에서** 깎는다 — 최소 주문 금액도 그 합계로
 * 본다(영카트 상품쿠폰과 같다: "이 상품을 2만 원 이상 살 때"). 상품 · 분류 쿠폰의 할인은 대상 항목에 금액 비율로
 * 나눠 `shares` 로 돌려준다(마지막 항목이 나머지를 받아 합이 할인액과 같다).
 * 쿠폰 적용 제외 상품(coupon-exclusion.ts)은 어느 쿠폰에서나 대상에서 빠진다 — 주문 전체 쿠폰도 그때는 남은 항목의
 * 합계에서 깎고 그 항목에 나눠 적는다.
 */
async function applyCoupon(
  db: Db,
  lines: PricedLine[],
  subtotal: number,
  code?: string | null,
  userId?: string | null,
): Promise<{
  discount: number; code: string | null; couponId: string | null; requiresIssue: boolean;
  shares: Array<[PricedLine, number]>;
}> {
  const trimmed = (code ?? "").trim().toUpperCase();
  if (!trimmed) return { discount: 0, code: null, couponId: null, requiresIssue: false, shares: [] };

  const { rows } = await db.execute(sql`
    SELECT id, code, discount_type, discount_value, min_amount, max_discount, usage_limit, used_count,
           starts_at, ends_at, is_active,
           per_user_limit, first_purchase_only, grade_id, requires_issue,
           target_type, target_product_id, target_category_id
    FROM shop_coupons WHERE upper(code) = ${trimmed} LIMIT 1
  `);
  const c = rows[0];
  if (!c) throw new ShopError(400, "존재하지 않는 쿠폰입니다.");
  if (!c.is_active) throw new ShopError(400, "사용할 수 없는 쿠폰입니다.");

  // ── 회원 조건 ──
  // 비회원은 신원을 셀 수 없다. 1인 제한·첫 구매·등급·발급형은 전부
  // "누구인가"를 전제하므로 로그인 없이는 판정 자체가 불가능하다.
  const memberOnly =
    c.per_user_limit !== null || c.first_purchase_only === true ||
    c.grade_id !== null || c.requires_issue === true;
  if (memberOnly && !userId) {
    throw new ShopError(401, "로그인 후 사용할 수 있는 쿠폰입니다.");
  }

  if (userId) await assertCouponMemberUse(db, c, userId);

  if (userId && c.grade_id !== null) {
    const { rows: g } = await db.execute(sql`
      SELECT 1 FROM shop_user_grades
      WHERE user_id = ${userId}::uuid AND grade_id = ${String(c.grade_id)}::uuid LIMIT 1
    `);
    if (!g.length) {
      const { rows: gname } = await db.execute(sql`
        SELECT name FROM shop_grades WHERE id = ${String(c.grade_id)}::uuid LIMIT 1
      `);
      throw new ShopError(400, t("err.gradeOnlyCoupon", { grade: String(gname[0]?.name ?? t("err.someGrade")) }));
    }
  }

  if (userId && c.requires_issue === true) {
    const { rows: wallet } = await db.execute(sql`
      SELECT 1 FROM shop_user_coupons
      WHERE coupon_id = ${String(c.id)}::uuid AND user_id = ${userId}::uuid
        AND used_at IS NULL
      LIMIT 1
    `);
    if (!wallet.length) {
      throw new ShopError(400, "지급받은 회원만 사용할 수 있는 쿠폰입니다.");
    }
  }

  const now = Date.now();
  if (c.starts_at && new Date(String(c.starts_at)).getTime() > now) {
    throw new ShopError(400, "아직 사용할 수 없는 쿠폰입니다.");
  }
  if (c.ends_at && new Date(String(c.ends_at)).getTime() < now) {
    throw new ShopError(400, "사용 기간이 지난 쿠폰입니다.");
  }
  if (c.usage_limit !== null && Number(c.used_count) >= Number(c.usage_limit)) {
    throw new ShopError(400, "쿠폰 사용 한도가 모두 소진되었습니다.");
  }
  // ── 대상 ── 주문 전체 · 그 상품 · 그 분류
  let base = subtotal;
  let targetLines: PricedLine[] | null = null;
  if (c.target_type === "product" || c.target_type === "category") {
    const target = await couponTargetLines(db, lines, c);
    if (!target) throw new ShopError(400, "할인 대상 상품이나 분류가 없어져 사용할 수 없는 쿠폰입니다.");
    if (!target.lines.length) {
      throw new ShopError(400, t(c.target_type === "product" ? "err.couponProductOnly" : "err.couponCategoryOnly", { name: target.name }));
    }
    targetLines = target.lines;
  } else if (lines.some((l) => l.couponExcluded)) {
    // 주문 전체 쿠폰도 제외 상품은 깎지 않는다 — 나머지 항목이 대상이 되고 할인도 그 항목에 적는다
    targetLines = lines;
  }
  /*
   * 쿠폰 적용 제외 상품은 어느 쿠폰의 대상도 아니다 — 할인도 최소 주문 금액도 남은 항목의 금액으로 본다.
   * 빼지 않으면 상품권 5만 원을 담아 "5만 원 이상 10%" 쿠폰으로 같이 산 상품을 깎는다.
   */
  if (targetLines) {
    targetLines = targetLines.filter((l) => !l.couponExcluded);
    if (!targetLines.length) throw new ShopError(400, "쿠폰 적용 제외 상품에는 쓸 수 없는 쿠폰입니다.");
    base = targetLines.reduce((sum, l) => sum + l.lineTotal, 0);
  }
  if (base < Number(c.min_amount)) {
    throw new ShopError(400, t("coupon.minAmountError", { amount: money(Number(c.min_amount)) }));
  }

  let discount =
    c.discount_type === "percent"
      ? Math.floor((base * Number(c.discount_value)) / 100)
      : Number(c.discount_value);
  if (c.max_discount !== null) discount = Math.min(discount, Number(c.max_discount));
  // 할인이 (대상) 상품 금액을 넘어 총액이 음수가 되지 않게 한다
  discount = Math.min(discount, base);

  // 대상 항목에 나눠 적는다 — 마지막 항목이 내림 나머지를 받는다
  const shares: Array<[PricedLine, number]> = [];
  if (targetLines) {
    let left = discount;
    targetLines.forEach((l, i) => {
      const share = i === targetLines!.length - 1 ? left : Math.floor((discount * l.lineTotal) / Math.max(1, base));
      left -= share;
      shares.push([l, share]);
    });
  }

  return {
    discount,
    code: String(c.code),
    couponId: String(c.id),
    requiresIssue: c.requires_issue === true,
    shares,
  };
}
