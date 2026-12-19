/** brick-shop 공통 타입 */

import type { PluginDb } from "@brick/plugin-sdk";
import { money } from "./i18n.js";

/**
 * 재고·금액을 다루므로 반드시 트랜잭션을 지원하는 핸들을 쓴다.
 * (커넥션 풀에서 execute("BEGIN")은 트랜잭션을 보장하지 못한다)
 */
export type Db = PluginDb;

/** 플러그인 라우트에서 HTTP 상태코드를 지정해 던지는 에러 */
export class ShopError extends Error {
  constructor(
    public status: number,
    message: string,
    /**
     * 어느 입력이 문제인가 (폼 필드 이름).
     *
     * "연락처 형식이 올바르지 않습니다"만 받으면 손님은 여덟 칸 중 어디를 고쳐야 하는지
     * 위로 올라가 찾아야 한다. 이름을 함께 주면 화면이 그 칸으로 데려간다.
     */
    public field?: string,
  ) {
    super(message);
  }
}

export const ORDER_STATUS = [
  "pending",    // 입금/결제 대기
  "paid",       // 결제 완료
  "preparing",  // 상품 준비중
  "shipped",    // 배송중
  "delivered",  // 배송 완료
  "cancelled",  // 취소
  "refunded",   // 환불
] as const;
export type OrderStatus = (typeof ORDER_STATUS)[number];

/**
 * 주문 상태 전이 규칙.
 * 임의 전이를 허용하면 "배송완료 → 입금대기" 같은 데이터 오염이 생긴다.
 */
export const STATUS_TRANSITIONS: Record<OrderStatus, OrderStatus[]> = {
  pending: ["paid", "cancelled"],
  paid: ["preparing", "cancelled", "refunded"],
  preparing: ["shipped", "cancelled", "refunded"],
  shipped: ["delivered", "refunded"],
  delivered: ["refunded"],
  cancelled: [],
  refunded: [],
};

/** 재고를 되돌려야 하는 상태 (취소/환불) */
export const STOCK_RESTORING: OrderStatus[] = ["cancelled", "refunded"];

export const STATUS_LABEL: Record<OrderStatus, string> = {
  pending: "입금대기",
  paid: "결제완료",
  preparing: "상품준비중",
  shipped: "배송중",
  delivered: "배송완료",
  cancelled: "취소",
  refunded: "환불",
};

export const PRODUCT_STATUS_LABEL: Record<string, string> = {
  draft: "작성중",
  selling: "판매중",
  soldout: "품절",
  hidden: "숨김",
};

/** 쇼핑몰 설정 (관리자 → 설정에서 변경, ctx.settings에 저장) */
export interface ShopSettings {
  /**
   * 상품 상세 "구매 안내" 에 덧붙일 운영자 문구 — 배송(출고 시각·택배사·도서산간)과 교환·반품(접수처·주소).
   * 비어도 안내는 나간다: 배송비·무료배송 기준·청약철회 7일·반품 배송비·반품이 안 되는 경우는
   * 설정값과 법에서 만든다. 운영자는 자기 가게만의 사정만 적으면 된다.
   */
  deliveryGuide?: string;
  returnGuide?: string;
  /** 기본 배송비 (원) */
  shippingFee: number;
  /** 이 금액 이상이면 무료배송. 0이면 무료배송 없음 */
  freeShippingOver: number;
  /**
   * 금액별 차등 배송비 (영카트 de_send_cost_case "차등") — 기본 배송비와 무료배송 기준 사이의 구간.
   * 한 줄에 "금액|배송비": 주문 금액이 그 금액 이상이면 그 배송비. 저장할 때 금액 순으로 고쳐 둔다.
   * 비면 기본 배송비 하나다. 계산은 shipping.ts 의 baseShippingFee.
   */
  shippingSteps?: string;
  /**
   * 희망배송일 (영카트 de_hope_date_use · de_hope_date_after) — 켜면 주문서에서 받고 싶은 날을 꼭 고른다.
   * 고를 수 있는 날은 오늘 + hopeDateAfter 일부터 hopeDateDays 일 동안(hope-date.ts).
   */
  hopeDateUse?: boolean;
  hopeDateAfter?: number;
  hopeDateDays?: number;
  /**
   * 장바구니 보관 기간 (영카트 de_cart_keep_term) — 담은 지 이 날 수가 지난 상품은 장바구니에서 뺀다(cart.ts expireCarts).
   * 0 이면 끔(지금처럼 계속 보관). 기본이 끔인 것은 이미 돌고 있는 가게의 장바구니를 소급해 비우지 않기 위해서다.
   */
  cartKeepDays?: number;
  /** 무통장입금 안내 계좌 */
  bankAccount: string;
  /** 상품 목록 페이지당 개수 */
  pageSize: number;
  /**
   * 주문 안내 메일을 보낼까.
   *
   * 주문서는 이메일을 "주문 안내를 받습니다"라며 받는다. 기본은 켜짐이다 —
   * 받아 둔 주소로 아무것도 보내지 않는 것이 기본값이어서는 안 된다.
   */
  notifyOrderMail: boolean;
  /**
   * 반품 배송비 (원).
   *
   * 단순 변심 반품에서 고객이 부담하는 반송비다 (전자상거래법 제18조 제9항).
   * 불량·오배송은 사업자 부담이므로 이 값이 쓰이지 않는다 —
   * 그 판단은 사유 구분(returns.ts REASON_CODES)이 한다.
   */
  returnShippingFee: number;
  /**
   * 네이버쇼핑 상품 정보(EP)를 공개할까 — 켜면 `/api/plugins/brick-shop/ep/naver` (전체) · `…/ep/naver/summary` (요약) 가
   * 열린다. 기본은 꺼짐: 네이버쇼핑에 입점하지 않은 가게가 상품 목록 파일을 내놓을 까닭이 없다.
   */
  naverEp?: boolean;
  /**
   * 주문 안내를 **문자로도** 보낼까.
   *
   * 기본은 꺼짐이다 — 메일과 반대다. 문자는 건당 요금이 나가므로, 켜는 것은
   * 운영자가 값을 알고 내리는 결정이어야 한다. (문자 발송 플러그인을 설치하고
   * 설정해야 실제로 나간다)
   */
  notifyOrderSms: boolean;
  /**
   * 주문서에서 **우편번호·주소를 검색**할 수 있게 한다.
   *
   * 기본은 켜짐이다 — 한국에서 자기 우편번호를 외우는 사람은 거의 없고, 이
   * 사이트는 우편번호로 제주·도서산간 추가 배송비를 계산한다. 다만 제3자
   * 스크립트(다음 우편번호)를 일절 두지 않으려는 가게를 위해 끌 수 있다.
   * 켜져 있어도 스크립트는 **손님이 버튼을 누른 뒤에야** 내려온다.
   */
  addressSearch: boolean;
  /**
   * 온라인 결제를 시작하고 끝내지 않은 주문을 몇 분 뒤 취소할까. 0 이면 취소하지 않는다.
   *
   * 주문은 만들 때 재고를 잡는다. 결제창을 그냥 닫은 손님의 주문은 결제대기로 남아
   * **그 재고를 영원히 붙잡는다** — 한정 수량 상품이면 사지 않은 한 사람 때문에
   * 다른 손님에게 품절로 보인다. 결제창에서 "취소" 를 눌러 돌아와도 마찬가지였다.
   */
  unpaidCancelMinutes: number;
  /**
   * 무통장입금 입금 기한(일). 지나면 주문을 취소하고 재고를 되돌린다. 0 이면 취소하지
   * 않는다. 기한은 주문 접수 메일과 주문 조회에 함께 적힌다 — 알리지 않은 기한으로
   * 취소하면 안 된다.
   */
  depositDays: number;
}

export const DEFAULT_SETTINGS: ShopSettings = {
  shippingFee: 3000,
  freeShippingOver: 50000,
  shippingSteps: "",
  hopeDateUse: false,
  hopeDateAfter: 2,
  hopeDateDays: 7,
  cartKeepDays: 0,
  bankAccount: "",
  pageSize: 20,
  notifyOrderMail: true,
  notifyOrderSms: false,
  returnShippingFee: 3000,
  addressSearch: true,
  unpaidCancelMinutes: 60,
  depositDays: 3,
  deliveryGuide: "",
  returnGuide: "",
  naverEp: false,
};

export function escapeHtml(s: unknown): string {
  return String(s ?? "").replace(
    /[&<>"']/g,
    (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" })[c]!,
  );
}

/**
 * 금액 표기.
 *
 * 규칙은 i18n 이 들고 있다(숫자 묶음·통화 표시가 모두 언어를 따라간다).
 * 이름은 그대로 둔다 — 스물한 곳이 이 이름으로 부르고 있고, 바꿔야 할 것은
 * 이름이 아니라 규칙이었다.
 */
export function won(amount: number): string {
  return money(amount);
}

/**
 * PostgreSQL 배열 리터럴 — `$1::uuid[]` 에 넣을 문자열.
 *
 * drizzle 의 sql 템플릿은 JS 배열을 **파라미터 나열**로 푼다: `ANY(${ids})` 는
 * `ANY(($1, $2))` 가 되어 구문 오류가 나고, 원소가 하나면 스칼라로 넘어가
 * "malformed array literal" 이 난다(일괄 처리에서 실제로 500 이 났다). 배열 하나를
 * 문자열 리터럴로 만들어 넘기면 파라미터 하나로 안전하게 캐스팅된다.
 */
export function pgArray(values: readonly string[]): string {
  return `{${values.map((v) => `"${String(v).replace(/\\/g, "\\\\").replace(/"/g, '\\"')}"`).join(",")}}`;
}
