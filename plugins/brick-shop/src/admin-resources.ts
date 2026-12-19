import { INFO_NOTICE_TYPES } from "./info-notice.js";
import type { AdminResource } from "@brick/plugin-sdk";
import { ORDER_STATUS, STATUS_LABEL, PRODUCT_STATUS_LABEL } from "./types.js";
import { KIND_LABEL, REASON_CODES, RETURN_KINDS, RETURN_STATUS, RETURN_STATUS_LABEL } from "./returns.js";
import { BANK_OPTIONS } from "./order-mail.js";

/**
 * 관리자 리소스 선언.
 *
 * 코어 관리자가 이 스키마를 읽어 목록/폼 화면을 런타임에 생성한다.
 * 플러그인은 React 코드를 배포하지 않는다 — 이것이 ZIP 설치로 완전한
 * 관리 화면을 얻는 방법이다.
 */
export const PRODUCT_RESOURCE: AdminResource = {
  name: "products",
  section: "product",
  title: "상품",
  itemLabel: "상품",
  basePath: "/admin/products",
  searchable: { placeholder: "상품명 또는 주소(slug)" },
  order: 10,
  description: "상품을 등록하고 가격·재고·진열 상태를 관리합니다. 금액은 원 단위입니다.",
  // 엑셀에서 복사해 붙여넣으면 그대로 등록된다 — 폼으로 이백 번 입력할 수는 없다
  importFrom: {
    path: "/import",
    label: "붙여넣어 등록",
    help: "엑셀에서 머리글을 포함해 복사한 뒤 붙여넣으세요. 주소(slug)와 상품명은 필수이고, 새 상품에는 판매가도 필요합니다. "
        + "이미 있는 주소는 머리글에 있는 칸만 고칩니다 — 가격만 고치려면 주소 · 상품명 · 판매가만 붙여넣으세요. "
        + "분류는 이름으로(이름이 겹치면 의류 > 상의 처럼), 적립은 500(1개마다) · 5%(낸 금액의) · 기본으로, 예 · 아니오 칸은 1 · 0 으로 적습니다. "
        + "쓸 수 있는 머리글: 주소, 상품명, 판매가, 정가, 재고, 상태, 분류, 요약, 설명, 대표이미지, 추가이미지, 진열순서, "
        + "무료배송, 적립, 최소구매수량, 최대구매수량, 면세, 쿠폰제외, 성인, 상품별배송비, 무료배송기준, 몇개마다배송비, 착불. "
        + "내려받기(CSV)로 받은 파일을 엑셀에서 고쳐 그 범위를 복사해 붙여넣어도 됩니다 — 한 번에 500줄까지.",
    sample: "주소\t상품명\t판매가\t재고\t상태\nmug-white\t머그컵 화이트\t12000\t30\t판매중\nmug-black\t머그컵 블랙\t12000\t0\t품절",
  },
  // 내려받아 엑셀에서 고친 뒤 고친 범위를 다시 붙여넣는다 — 칸과 표기가 붙여넣기와 같다
  exportTo: { path: "/export", label: "내려받기 (CSV)" },
  // 상품이 수백 개면 목록을 넘기며 찾을 수 없다 — 분류는 라우트에서 받는다(테이블 행이므로)
  filters: [
    { name: "status", label: "판매 상태",
      options: Object.entries(PRODUCT_STATUS_LABEL).map(([value, label]) => ({ value, label })) },
    { name: "category", label: "분류", optionsFrom: "/admin/options/categories" },
  ],
  fields: [
    { name: "name", label: "상품명", type: "text", required: true, inList: true },
    { name: "slug", label: "주소(slug)", type: "text", required: true, inList: true,
      help: "영문 소문자/숫자/하이픈. 상품 페이지 주소가 됩니다: /shop/<slug>" },
    // 선택지가 테이블 행이므로 라우트에서 가져온다.
    // 이 필드가 없어서 **분류를 만들어도 상품에 지정할 방법이 없었다** —
    // 이전 도구로 옮긴 상품에는 분류가 있는데 새로 등록한 상품에는 없어서
    // 분류별 리포트가 반쪽이 되었다.
    { name: "category_id", label: "분류", type: "select", inList: true,
      optionsFrom: "/admin/options/categories",
      help: "분류를 먼저 등록해야 선택할 수 있습니다." },
    { name: "price", label: "판매가", type: "money", required: true, inList: true },
    { name: "list_price", label: "정가", type: "money", help: "비워두면 할인 표시를 하지 않습니다." },
    { name: "stock", label: "재고", type: "number", inList: true,
      help: "비워두면 무한 재고로 취급합니다 (디지털 상품 등)." },
    { name: "status", label: "판매 상태", type: "select", inList: true,
      options: Object.entries(PRODUCT_STATUS_LABEL).map(([value, label]) => ({ value, label })) },
    { name: "image_url", label: "대표 이미지", type: "image", inList: true },
    // 값은 여전히 "한 줄에 주소 하나"다 — 서버 파싱(parseImages)은 그대로 쓴다
    { name: "images_text", label: "추가 이미지", type: "images", max: 20,
      help: "상세 화면에서 갤러리로 보여집니다. 대표 이미지를 비우면 첫 장이 대표가 됩니다." },
    { name: "options_text", label: "옵션", type: "textarea",
      help: "한 줄에 하나: 이름|추가금|재고 (예: 색상: 빨강|1000|10). 추가금·재고는 생략 가능하고, 재고를 비우면 무한입니다. 이름을 그대로 두면 장바구니에 담긴 옵션이 유지됩니다." },
    // 영카트 추가옵션(io_type 1) — 상품가에 더하지 않고 그 금액만 받는다
    { name: "supply_options_text", label: "추가옵션", type: "textarea",
      help: "쇼핑백 · 선물 포장처럼 상품과 함께 덧붙여 사는 것. 한 줄에 하나: 이름|가격|재고 (예: 쇼핑백|1000). 가격은 상품가에 더하지 않고 그 금액만 받고, 상품을 함께 살 때만 고를 수 있습니다." },
    // slug 로 지정한다 — uuid 는 운영자가 쓸 수 없고, 상품명은 중복될 수 있다
    { name: "related_text", label: "관련 상품", type: "textarea",
      help: "상품 주소(slug)를 한 줄에 하나씩. 비우면 함께 구매한 상품이 자동으로 표시됩니다." },
    { name: "summary", label: "짧은 설명", type: "textarea", help: "목록과 검색 결과에 노출됩니다." },
    { name: "description", label: "상세 설명", type: "richtext", help: "HTML을 사용할 수 있습니다." },
    // 전자상거래법 제13조 제4항 — 품목마다 정해진 항목을 상품 화면에 적어야 한다
    { name: "info_type", label: "상품정보 제공고시 품목", type: "select",
      options: [{ value: "", label: "고르지 않음" }, ...INFO_NOTICE_TYPES.map((t) => ({ value: t.key, label: t.title }))],
      help: "품목을 고르고 저장하면 그 품목의 법정 항목이 아래 칸에 모두 채워집니다. 적지 않은 항목은 \"상품 상세설명 참조\" 로 들어갑니다." },
    { name: "info_text", label: "상품정보 제공고시", type: "textarea",
      help: "한 줄에 하나: 항목: 내용 (예: 제품소재: 면 100%). 상품 상세 설명 아래에 표로 보여집니다." },
    { name: "free_shipping", label: "무료배송", type: "boolean" },
    // 상품별 배송비 — 계산은 shipping.ts 한 곳 (주문서 · 상품 화면 · EP 가 같은 규칙)
    { name: "shipping_fee", label: "상품별 배송비", type: "money",
      help: "비우면 쇼핑몰 기본 배송비를 씁니다. 적으면 이 상품은 이 배송비를 따로 받고, 쇼핑몰의 무료배송 기준 금액에 넣지 않습니다 (예: 3000). 무료배송을 켜면 받지 않습니다." },
    // 상품별 구매 적립 (영카트 it_point_type · it_point) — 계산은 product-point.ts
    { name: "point_mode", label: "구매 적립", type: "select",
      options: [
        { value: "default", label: "쇼핑몰 적립률" },
        { value: "fixed", label: "1개마다 정한 점수" },
        { value: "rate", label: "이 상품 결제 금액의 %" },
      ],
      help: "포인트 확장이 켜져 있을 때 이 상품을 사면 쌓이는 포인트. 쇼핑몰 적립률이면 포인트 설정의 구매 적립률(결제 금액 × %)을 따릅니다." },
    { name: "point_value", label: "구매 적립 값", type: "number",
      help: "1개마다 정한 점수면 그 점수(1개당), 비율이면 이 상품을 실제로 낸 금액(할인 · 포인트 사용 몫을 뺀)의 %입니다. 비율은 100 을 넘을 수 없습니다." },
    { name: "buy_min_qty", label: "최소 구매수량", type: "number",
      help: "한 주문에서 이 상품을 이만큼 이상 사야 합니다 (옵션을 모두 더한 수량). 0 이면 제한이 없습니다." },
    { name: "buy_max_qty", label: "최대 구매수량", type: "number",
      help: "한 주문에서 이 상품을 이만큼까지만 살 수 있습니다 (옵션을 모두 더한 수량). 한정 상품에 씁니다. 0 이면 제한이 없습니다." },
    { name: "shipping_free_over", label: "이 금액 이상이면 무료", type: "money",
      help: "상품별 배송비를 쓸 때, 이 상품을 이 금액 이상 사면 배송비를 받지 않습니다 (조건부 무료배송). 0 이면 늘 받습니다." },
    { name: "shipping_per_qty", label: "몇 개마다 배송비", type: "number",
      help: "상품별 배송비를 쓸 때, 이 개수마다 배송비를 한 번씩 받습니다 (2 로 적으면 1·2개는 한 번, 3·4개는 두 번). 0 이면 수량과 관계없이 한 번입니다." },
    // 착불 (영카트 it_sc_method 1) — 계산은 shipping.ts
    { name: "shipping_cod", label: "착불", type: "boolean",
      help: "상품별 배송비를 받을 때 냅니다(가구 · 가전처럼 기사에게 내는 배송비). 주문 금액에 넣지 않고 장바구니 · 주문서 · 주문 조회에 \"받을 때 N원\" 으로 알립니다. 상품별 배송비를 적었을 때만 씁니다." },
    // 사용자선택 (영카트 it_sc_method 2) — 손님의 선택은 주문서에서, 계산은 pricing.ts → shipping.ts
    { name: "shipping_choice", label: "배송비 결제를 손님이 선택", type: "boolean",
      help: "주문서에서 손님이 상품별 배송비를 주문할 때 낼지(선불) 받을 때 낼지(착불) 고릅니다. 고르지 않으면 선불입니다. 상품별 배송비를 적었을 때만 쓰고, 착불과 함께 켤 수 없습니다." },
    // 쿠폰 적용 제외 (영카트 it_nocoupon) — 판정은 coupon-exclusion.ts
    { name: "no_coupon", label: "쿠폰 적용 제외", type: "boolean",
      help: "상품권 · 이미 할인한 상품처럼 쿠폰을 쓰면 안 되는 상품. 주문 전체 쿠폰도 이 상품은 깎지 않고, 최소 주문 금액에도 넣지 않습니다." },
    // 도서·농수산물 등. 서점이 부가세를 붙여 증빙을 발급하면 잘못된 증빙이다
    { name: "tax_free", label: "면세 상품", type: "boolean",
      help: "도서·농수산물 등 부가세가 없는 상품. 현금영수증·세금계산서 금액 계산에 반영됩니다." },
    { name: "adult_only", label: "성인 상품 (19세 이상)", type: "boolean",
      help: "주류·성인용품 등 청소년유해매체물. 본인인증으로 19세 이상임을 확인한 회원만 상세를 보고 주문할 수 있습니다. 목록에는 사진 대신 19 표시가 나갑니다." },
    { name: "sub_interval", label: "정기배송", type: "select",
      options: [
        { value: "", label: "안 함 (일반 상품)" },
        { value: "week", label: "매주" },
        { value: "month", label: "매월" },
      ],
      help: "주기를 정하면 회원이 카드를 등록하고 정기배송을 신청할 수 있습니다. 청구액은 가입 시점 금액으로 고정됩니다." },
    { name: "sort_order", label: "진열 순서", type: "number", help: "작을수록 먼저 표시됩니다." },
    { name: "sold_count", label: "판매수량", type: "number", readOnly: true, inList: true },
    { name: "rating_avg", label: "평점", type: "number", readOnly: true, inList: true },
    { name: "review_count", label: "후기", type: "number", readOnly: true, inList: true },
  ],
};

/**
 * 재입고 대기 수요 — **읽기만 한다.**
 *
 * `docs/restock.md` 는 "관리자 → 쇼핑몰 → (API `GET /admin/restock-demand`)" 라고
 * 적고 있었다. 괄호 안이 그대로 말해 준다 — 화면이 없어서 **API 이름을 문서에
 * 적어 둔 것**이다. 같은 문단은 그것을 "재입고 우선순위를 정하는 근거" 라고
 * 부른다: 50명이 기다리는 상품을 먼저 채우라는 이야기인데, 그 50명을 볼 자리가
 * 없었다.
 *
 * 선언만 하면 코어 관리 화면이 표를 그린다 — 새 React 코드가 필요 없다.
 * 만들거나 고칠 것이 없는 목록이므로 동작은 전부 닫는다.
 */
export const RESTOCK_DEMAND_RESOURCE: AdminResource = {
  name: "restock-demand",
  section: "product",
  title: "재입고 대기",
  itemLabel: "대기",
  basePath: "/admin/restock-demand",
  order: 42,
  idField: "productId",
  can: { create: false, update: false, delete: false },
  description:
    "품절 상품을 기다리는 사람 수입니다. 많이 기다리는 순으로 보여줍니다 — 재입고하면 신청한 사람에게 1회 자동으로 알림이 갑니다.",
  fields: [
    { name: "productName", label: "상품", type: "text", readOnly: true, inList: true },
    { name: "optionName", label: "옵션", type: "text", readOnly: true, inList: true },
    { name: "waiting", label: "대기 인원", type: "number", readOnly: true, inList: true },
    { name: "productStatus", label: "상태", type: "text", readOnly: true, inList: true },
    { name: "firstRequestedAt", label: "첫 신청", type: "date", readOnly: true, inList: true },
  ],
};

export const REVIEW_RESOURCE: AdminResource = {
  name: "reviews",
  section: "product",
  title: "상품 후기",
  itemLabel: "후기",
  basePath: "/admin/reviews",
  searchable: { placeholder: "상품명 또는 작성자" },
  order: 40,
  description:
    "구매 확인된 후기에는 '구매확인' 표시가 붙습니다. 부적절한 후기는 삭제 대신 표시를 끄면 되돌릴 수 있습니다.",
  can: { create: false },
  // 후기가 백 개인 가게에서 답변 안 한 둘을 눈으로 찾을 수는 없다
  filters: [
    { name: "reply", label: "답변", options: [
      { value: "waiting", label: "답변 대기" },
      { value: "done", label: "답변 완료" },
    ] },
    { name: "visible", label: "표시", options: [
      { value: "on", label: "표시 중" },
      { value: "off", label: "숨김" },
    ] },
  ],
  fields: [
    { name: "created_at", label: "작성일", type: "date", readOnly: true, inList: true },
    { name: "product_name", label: "상품", type: "text", readOnly: true, inList: true },
    { name: "author_name", label: "작성자", type: "text", readOnly: true, inList: true },
    { name: "rating", label: "별점", type: "number", readOnly: true, inList: true },
    { name: "verified", label: "구매확인", type: "boolean", readOnly: true, inList: true },
    { name: "content", label: "내용", type: "textarea", readOnly: true },
    { name: "admin_reply", label: "판매자 답변", type: "textarea",
      help: "고객에게 후기 아래에 함께 표시됩니다. 비우면 답변을 지웁니다." },
    { name: "is_visible", label: "표시", type: "boolean", inList: true,
      help: "끄면 고객에게 보이지 않고 평점에서도 제외됩니다." },
  ],
};

export const INQUIRY_RESOURCE: AdminResource = {
  name: "inquiries",
  section: "product",
  title: "상품 문의",
  itemLabel: "문의",
  basePath: "/admin/inquiries",
  searchable: { placeholder: "제목 · 작성자 · 상품명" },
  order: 41,
  description: "답변을 저장하면 상태가 '답변완료'로 바뀝니다. 비밀 문의는 작성자와 관리자만 볼 수 있습니다.",
  can: { create: false },
  filters: [
    { name: "reply", label: "답변", options: [
      { value: "waiting", label: "답변 대기" },
      { value: "done", label: "답변 완료" },
    ] },
  ],
  fields: [
    { name: "created_at", label: "문의일", type: "date", readOnly: true, inList: true },
    { name: "product_name", label: "상품", type: "text", readOnly: true, inList: true },
    { name: "author_name", label: "작성자", type: "text", readOnly: true, inList: true },
    { name: "status_label", label: "상태", type: "text", readOnly: true, inList: true },
    { name: "is_secret", label: "비밀", type: "boolean", readOnly: true, inList: true },
    { name: "title", label: "제목", type: "text", readOnly: true, inList: true },
    { name: "content", label: "문의 내용", type: "textarea", readOnly: true },
    { name: "admin_reply", label: "답변", type: "textarea",
      help: "저장하면 상태가 답변완료로 바뀝니다." },
  ],
};

export const CATEGORY_RESOURCE: AdminResource = {
  name: "categories",
  section: "product",
  title: "상품 분류",
  itemLabel: "분류",
  basePath: "/admin/categories",
  order: 20,
  fields: [
    { name: "name", label: "분류명", type: "text", required: true, inList: true },
    { name: "slug", label: "주소(slug)", type: "text", required: true, inList: true },
    // 계층이 스키마에는 있는데 화면에 없어서 **운영자가 2단 분류를 만들 수
    // 없었다.** 이전 도구로 옮긴 사이트에만 계층이 있는 상태였다.
    { name: "parent_id", label: "상위 분류", type: "select", inList: true,
      optionsFrom: "/admin/options/categories",
      help: "비우면 최상위 분류가 됩니다." },
    { name: "sort_order", label: "순서", type: "number", inList: true },
    { name: "is_visible", label: "표시", type: "boolean", inList: true },
    // 쿠폰 적용 제외 (영카트 ca_nocoupon) — 판정은 coupon-exclusion.ts
    { name: "no_coupon", label: "쿠폰 적용 제외", type: "boolean",
      help: "이 분류와 아래 분류의 상품에는 어느 쿠폰도 쓰지 않습니다." },
  ],
};

export const ORDER_RESOURCE: AdminResource = {
  name: "orders",
  section: "order",
  title: "주문",
  itemLabel: "주문",
  basePath: "/admin/orders",
  searchable: { placeholder: "주문번호 · 주문자 · 받는 분 · 연락처" },
  order: 5,
  description:
    "주문 상태를 변경하면 이력이 기록됩니다. 취소·환불로 바꾸면 재고가 자동으로 복원됩니다.",
  can: { create: false, delete: false },
  fields: [
    { name: "order_no", label: "주문번호", type: "text", readOnly: true, inList: true },
    { name: "created_at", label: "주문일시", type: "date", readOnly: true, inList: true },
    { name: "orderer_name", label: "주문자", type: "text", readOnly: true, inList: true },
    { name: "total", label: "결제금액", type: "money", readOnly: true, inList: true },
    // 결제금액에 들지 않는다 — 배송할 때 기사가 받는다
    { name: "cod_shipping_fee", label: "착불 배송비", type: "money", readOnly: true },
    { name: "status", label: "주문 상태", type: "select", inList: true,
      options: ORDER_STATUS.map((s) => ({ value: s, label: STATUS_LABEL[s] })),
      help: "허용된 전이만 가능합니다 (예: 배송중 → 배송완료). 결제된 주문을 취소·환불로 바꾸면 결제를 먼저 환불합니다(환불이 실패하면 상태를 바꾸지 않습니다)." },
    { name: "tracking_no", label: "운송장 번호", type: "text" },
    // 가상계좌로 결제된 주문의 취소·환불에만 쓴다 — 카드는 승인 취소라 계좌가 필요 없다
    { name: "refund_bank", label: "환불 받을 은행", type: "select", options: [{ value: "", label: "—" }, ...BANK_OPTIONS],
      help: "가상계좌로 결제된 주문을 취소·환불할 때만 필요합니다. 손님에게 받은 계좌를 적으세요." },
    { name: "refund_account_no", label: "환불 받을 계좌번호", type: "text" },
    { name: "refund_holder", label: "환불 받을 계좌 예금주", type: "text" },
    { name: "note", label: "변경 메모", type: "text", help: "상태 이력에 함께 기록됩니다." },
    { name: "items_summary", label: "주문 상품", type: "text", readOnly: true, inList: true },
    { name: "receiver_name", label: "받는 사람", type: "text", readOnly: true },
    { name: "receiver_phone", label: "받는 분 연락처", type: "text", readOnly: true },
    { name: "address_full", label: "배송지", type: "text", readOnly: true },
    { name: "delivery_memo", label: "배송 요청사항", type: "text", readOnly: true },
    // 영카트 od_hope_date — 쇼핑몰 설정의 희망배송일을 켠 가게만 채워진다
    { name: "hope_date", label: "희망배송일", type: "text", readOnly: true, inList: true },
    { name: "payment_method", label: "결제수단", type: "text", readOnly: true },
  ],
  /*
   * 일괄 작업 — 매일 아침 되풀이하는 두 가지만 준다.
   *
   * 무통장입금 가게는 입금을 확인하고 결제완료로 바꾸는 일을 하루에 수십 번 한다. 그리고
   * 결제된 주문을 발송으로 넘긴다. 지금은 주문마다 수정 폼을 열어야 했다 — 열두 건이면
   * 열두 번이다.
   *
   * 취소·환불은 **일괄로 주지 않는다.** 재고를 되돌리고 포인트를 환원하며 되돌릴 수 없는
   * 일인데, 목록에서 체크박스를 잘못 눌러 스무 건을 환불하는 사고는 복구할 방법이 없다.
   * 그런 일은 주문 하나를 열어 확인하고 하는 것이 맞다.
   *
   * 상태 전이 규칙(STATUS_TRANSITIONS)은 일괄에서도 그대로다 — 배송완료 주문에 "입금 확인"을
   * 걸어도 그 건은 건너뛰고, 몇 건이 처리되고 몇 건이 건너뛰어졌는지 알려준다.
   */
  /*
   * 목록 좁히기 — 대시보드의 "발송 대기 12건"을 눌러 왔을 때 그 열두 건이 바로 보여야 한다.
   * 필터가 없으면 취소·배송완료까지 섞인 전체가 나오고 운영자는 눈으로 찾는다.
   */
  filters: [
    { name: "status", label: "주문 상태", display: "tabs",
      options: ORDER_STATUS.map((s) => ({ value: s, label: STATUS_LABEL[s] })) },
  ],
  bulkActions: [
    { code: "mark-paid", label: "입금 확인 (결제완료로)" },
    { code: "mark-shipped", label: "발송 처리 (배송중으로)" },
    {
      code: "set-tracking",
      label: "송장번호 입력 + 발송",
      input: {
        name: "tracking",
        label: "주문번호와 송장번호 (한 줄에 하나)",
        type: "textarea",
        placeholder: "20260909-000001, 1234567890\n20260909-000002 9876543210",
        help: "택배사에서 받은 목록을 그대로 붙여넣으세요. 쉼표·탭·공백으로 나눕니다. "
            + "선택한 주문 중 목록에 있는 것만 송장번호를 넣고 배송중으로 넘깁니다.",
      },
    },
  ],
};

export const COUPON_RESOURCE: AdminResource = {
  name: "coupons",
  section: "promotion",
  title: "쿠폰",
  itemLabel: "쿠폰",
  basePath: "/admin/coupons",
  searchable: { placeholder: "쿠폰 코드 또는 이름" },
  order: 30,
  fields: [
    { name: "code", label: "쿠폰 코드", type: "text", required: true, inList: true,
      help: "고객이 입력하는 코드입니다. 대소문자를 구분하지 않습니다." },
    { name: "name", label: "쿠폰 이름", type: "text", required: true, inList: true },
    { name: "discount_type", label: "할인 방식", type: "select", inList: true,
      options: [{ value: "fixed", label: "정액(원)" }, { value: "percent", label: "정률(%)" }] },
    { name: "discount_value", label: "할인 값", type: "number", required: true, inList: true,
      help: "정액이면 원, 정률이면 퍼센트." },
    // 영카트 상품쿠폰 · 분류쿠폰 — 그 상품(분류)의 금액에서만 깎는다
    { name: "target_type", label: "할인 대상", type: "select", inList: true,
      options: [
        { value: "order", label: "주문 전체" },
        { value: "product", label: "특정 상품" },
        { value: "category", label: "특정 분류" },
      ],
      help: "특정 상품 · 분류를 고르면 그 상품(분류는 아래 분류까지)의 금액에서만 깎고, 최소 주문금액도 그 금액으로 봅니다." },
    { name: "target_product_id", label: "대상 상품", type: "select", optionsFrom: "/admin/options/products",
      help: "할인 대상이 '특정 상품' 일 때 고릅니다." },
    { name: "target_category_id", label: "대상 분류", type: "select", optionsFrom: "/admin/options/categories",
      help: "할인 대상이 '특정 분류' 일 때 고릅니다." },
    { name: "min_amount", label: "최소 주문금액", type: "money" },
    { name: "max_discount", label: "최대 할인액", type: "money", help: "정률 할인의 상한. 비우면 무제한." },
    { name: "usage_limit", label: "전체 사용 한도", type: "number", help: "비우면 무제한." },
    // 전체 한도만 있으면 한 사람이 다 쓴다
    { name: "per_user_limit", label: "1인당 한도", type: "number",
      help: "비우면 무제한. 설정하면 로그인한 회원만 쓸 수 있습니다." },
    { name: "first_purchase_only", label: "첫 구매 전용", type: "boolean",
      help: "결제 이력이 없는 회원만. 신규 유치 쿠폰이 기존 회원에게 새는 것을 막습니다." },
    { name: "grade_id", label: "등급 전용", type: "select",
      optionsFrom: "/admin/options/grades",
      help: "비우면 전체. 지정하면 그 등급 회원만 쓸 수 있습니다." },
    { name: "requires_issue", label: "발급형", type: "boolean",
      help: "켜면 쿠폰함에 지급받은 회원만 씁니다 — 코드가 커뮤니티에 퍼져도 대상이 통제됩니다. " +
        "지급은 쿠폰 저장 후 발급 API(/admin/coupons/:id/issue)로 합니다." },
    { name: "birthday_auto", label: "생일 자동 지급", type: "boolean",
      help: "켜면 생일(월·일)을 등록한 회원의 쿠폰함에 생일날 자동 지급됩니다. 발급형이 함께 켜집니다. " +
        "같은 쿠폰은 회원당 한 번 — 매년 주려면 해마다 쿠폰을 새로 만드세요." },
    // 기간 — 날짜만 받는다. 시작일은 그날 0시, 종료일은 그날 끝까지(사이트 시간대)
    { name: "starts_at", label: "사용 시작일", type: "date", help: "비우면 바로 쓸 수 있습니다." },
    { name: "ends_at", label: "사용 종료일", type: "date", inList: true,
      help: "그날 자정 직전까지 쓸 수 있습니다. 비우면 기한이 없습니다. 쿠폰존에서는 이 날까지 받을 수 있습니다." },
    { name: "zone_listed", label: "쿠폰존에 걸기", type: "boolean",
      help: "켜면 회원이 /shop/coupon-zone 에서 스스로 받아 갑니다(영카트 쿠폰존). 발급형이 함께 켜집니다." },
    { name: "zone_point", label: "쿠폰존 교환 포인트", type: "number",
      help: "0 이면 무료로 받습니다. 정하면 그만큼 포인트를 내고 받습니다." },
    { name: "zone_limit", label: "쿠폰존 수량", type: "number",
      help: "이만큼 나가면 더 받을 수 없습니다. 비우면 무제한. 발급 API 로 준 것도 함께 셉니다." },
    { name: "issued_count", label: "지급됨", type: "number", readOnly: true, inList: true },
    { name: "used_count", label: "사용됨", type: "number", readOnly: true, inList: true },
    { name: "is_active", label: "활성", type: "boolean", inList: true },
  ],
};

export const RETURN_RESOURCE: AdminResource = {
  name: "returns",
  section: "order",
  title: "취소·반품·교환",
  itemLabel: "요청",
  basePath: "/admin/returns",
  order: 6,
  description:
    "상태를 '처리완료'로 바꾸는 순간 재고가 복원되고 환불이 실행됩니다. " +
    "반품·교환은 물건을 받은 뒤(입고완료) 완료로 바꾸세요 — 그 전에 완료하면 돈만 나갑니다. " +
    "거부할 때는 사유를 반드시 입력해야 합니다.",
  can: { create: false, delete: false },
  /*
   * 대시보드의 "반품 신청 2건" 을 눌러 왔을 때 그 두 건만 보여야 한다. 목록 라우트는 처음부터
   * status·kind 를 받았는데 화면이 그것을 선언하지 않아, 누르면 처리완료까지 섞인 전체가 나왔다.
   */
  filters: [
    { name: "status", label: "상태", options: RETURN_STATUS.map((s) => ({ value: s, label: RETURN_STATUS_LABEL[s] })) },
    { name: "kind", label: "종류", options: RETURN_KINDS.map((k) => ({ value: k, label: KIND_LABEL[k] })) },
  ],
  fields: [
    { name: "return_no", label: "요청번호", type: "text", readOnly: true, inList: true },
    { name: "created_at", label: "신청일", type: "date", readOnly: true, inList: true },
    { name: "order_no", label: "주문번호", type: "text", readOnly: true, inList: true },
    { name: "orderer_name", label: "주문자", type: "text", readOnly: true, inList: true },
    { name: "kind_label", label: "종류", type: "text", readOnly: true, inList: true },
    { name: "status_label", label: "상태", type: "text", readOnly: true, inList: true },
    { name: "reason_label", label: "사유", type: "text", readOnly: true, inList: true },
    { name: "reason", label: "상세 사유", type: "textarea", readOnly: true },
    { name: "refund_amount", label: "환불 예정액", type: "money", readOnly: true, inList: true },
    { name: "return_shipping_fee", label: "반품 배송비", type: "money", readOnly: true },
    { name: "shipping_payer", label: "배송비 부담", type: "text", readOnly: true,
      help: "단순 변심은 고객(customer), 불량·오배송은 사업자(seller) 부담입니다." },
    { name: "status", label: "상태 변경", type: "select",
      options: RETURN_STATUS.map((s) => ({ value: s, label: RETURN_STATUS_LABEL[s] })),
      help: "허용된 전이만 가능합니다. '처리완료'에서 재고 복원과 환불이 실행됩니다." },
    { name: "reject_reason", label: "거부 사유", type: "textarea",
      help: "거부하려면 반드시 입력해야 합니다. 고객에게 그대로 전달됩니다." },
    { name: "pickup_tracking_no", label: "수거 운송장", type: "text" },
    { name: "exchange_tracking_no", label: "교환품 운송장", type: "text" },
    { name: "admin_note", label: "내부 메모", type: "textarea" },
  ],
};

export const SHIPPING_ZONE_RESOURCE: AdminResource = {
  name: "shipping-zones",
  section: "settings",
  title: "지역별 배송비",
  itemLabel: "지역",
  basePath: "/admin/shipping-zones",
  order: 35,
  description:
    "제주·도서산간 추가 배송비를 우편번호 구간으로 정합니다. " +
    "주소 문자열이 아니라 우편번호로 판단합니다 — 서울에도 '제주도로'가 있습니다. " +
    "구간이 겹치면 가장 비싼 값이 적용됩니다.",
  fields: [
    { name: "name", label: "지역명", type: "text", required: true, inList: true },
    { name: "postcode_from", label: "우편번호 시작", type: "text", required: true, inList: true,
      help: "5자리 숫자. 예: 63000" },
    { name: "postcode_to", label: "우편번호 끝", type: "text", required: true, inList: true,
      help: "5자리 숫자. 예: 63644" },
    { name: "extra_fee", label: "추가 배송비", type: "money", required: true, inList: true },
    { name: "is_active", label: "적용", type: "boolean", inList: true },
    { name: "sort_order", label: "순서", type: "number", inList: true },
  ],
};

/**
 * 현금영수증.
 *
 * 기본은 수동 발급이다 — 운영자가 홈택스에서 발급하고 승인번호를 적는다.
 * 승인번호 없이 "발급됨"으로 바꿀 수 없게 막았다(tax.ts): 없으면 나중에
 * 국세청 자료와 대조할 수 없다.
 */
export const CASH_RECEIPT_RESOURCE: AdminResource = {
  name: "cash-receipts",
  section: "order",
  title: "현금영수증",
  itemLabel: "발급",
  basePath: "/admin/cash-receipts",
  order: 7,
  description:
    "부가가치세법 제32조의2 — 손님이 요청하면 발급해야 하고, 미발급은 미발급액의 20% 가산세입니다. " +
    "카드 결제는 카드사가 국세청에 자동 통보하므로 발급 대상이 아닙니다(이중 신고가 됩니다). " +
    "'발급대기'는 아직 국세청에 신고되지 않았다는 뜻입니다 — 홈택스에서 발급한 뒤 승인번호를 입력하세요.",
  can: { create: false, delete: false },
  fields: [
    { name: "requested_at", label: "신청일", type: "date", readOnly: true, inList: true },
    { name: "order_no", label: "주문번호", type: "text", readOnly: true, inList: true },
    { name: "orderer_name", label: "주문자", type: "text", readOnly: true, inList: true },
    { name: "kind_label", label: "용도", type: "text", readOnly: true, inList: true },
    // 개인정보라 서버가 가려서 보낸다 (tax.ts maskIdentifier)
    { name: "identifier", label: "식별번호", type: "text", readOnly: true, inList: true,
      help: "개인정보이므로 뒤 4자리만 표시됩니다." },
    { name: "status", label: "상태", type: "text", readOnly: true, inList: true },
    { name: "total_amount", label: "총액", type: "money", readOnly: true, inList: true },
    { name: "supply_amount", label: "공급가액", type: "money", readOnly: true },
    { name: "vat_amount", label: "부가세", type: "money", readOnly: true },
    { name: "tax_free_amount", label: "면세금액", type: "money", readOnly: true },
    { name: "gateway", label: "발급 수단", type: "text", readOnly: true },
    { name: "approval_no", label: "국세청 승인번호", type: "text",
      help: "홈택스에서 발급한 뒤 승인번호를 입력하고 상태를 '발급완료'로 바꾸세요." },
    { name: "receipt_url", label: "영수증 링크", type: "text" },
    { name: "error", label: "오류", type: "textarea", readOnly: true },
    { name: "cancel_reason", label: "취소 사유", type: "textarea", readOnly: true },
    { name: "status", label: "상태 변경", type: "select",
      options: [
        { value: "issued", label: "발급완료 (승인번호 필수)" },
        { value: "cancelled", label: "취소" },
      ] },
    { name: "reason", label: "취소 사유 입력", type: "textarea",
      help: "취소할 때 사유를 남기세요." },
  ],
};

/**
 * 세금계산서 요청.
 *
 * 국세청 전자세금계산서 연동은 사업자 인증서가 필요해서 아직 하지 않는다.
 * 이 화면의 목적은 **요청을 잃어버리지 않는 것**이다 — 지금까지는 요청이
 * 1:1 문의로 들어와 묻히고, 사업자 손님은 매입세액을 공제받지 못했다.
 */
export const TAX_INVOICE_RESOURCE: AdminResource = {
  name: "tax-invoices",
  section: "order",
  title: "세금계산서 요청",
  itemLabel: "요청",
  basePath: "/admin/tax-invoices",
  order: 8,
  description:
    "사업자 손님의 세금계산서 요청입니다. 홈택스에서 발급한 뒤 승인번호를 입력하세요. " +
    "발급하지 않으면 손님이 매입세액을 공제받지 못합니다. 거부할 때는 사유가 필수입니다.",
  can: { create: false, delete: false },
  fields: [
    { name: "requested_at", label: "요청일", type: "date", readOnly: true, inList: true },
    { name: "order_no", label: "주문번호", type: "text", readOnly: true, inList: true },
    { name: "company_name", label: "상호", type: "text", readOnly: true, inList: true },
    { name: "business_no", label: "사업자등록번호", type: "text", readOnly: true, inList: true },
    { name: "ceo_name", label: "대표자", type: "text", readOnly: true },
    { name: "address", label: "사업장 주소", type: "textarea", readOnly: true },
    { name: "business_type", label: "업태", type: "text", readOnly: true },
    { name: "business_item", label: "종목", type: "text", readOnly: true },
    { name: "contact_name", label: "담당자", type: "text", readOnly: true },
    { name: "contact_email", label: "계산서 받을 이메일", type: "text", readOnly: true, inList: true },
    { name: "contact_phone", label: "연락처", type: "text", readOnly: true },
    { name: "status", label: "상태", type: "text", readOnly: true, inList: true },
    { name: "total_amount", label: "총액", type: "money", readOnly: true, inList: true },
    { name: "supply_amount", label: "공급가액", type: "money", readOnly: true },
    { name: "vat_amount", label: "부가세", type: "money", readOnly: true },
    { name: "tax_free_amount", label: "면세금액", type: "money", readOnly: true },
    { name: "invoice_no", label: "국세청 승인번호", type: "text",
      help: "발급 처리할 때 반드시 입력하세요 — 없으면 국세청 자료와 대조할 수 없습니다." },
    { name: "invoice_url", label: "계산서 링크", type: "text" },
    { name: "reject_reason", label: "거부 사유", type: "textarea", readOnly: true },
    { name: "status", label: "상태 변경", type: "select",
      options: [
        { value: "issued", label: "발급완료 (승인번호 필수)" },
        { value: "rejected", label: "거부 (사유 필수)" },
      ] },
    { name: "reason", label: "거부 사유 입력", type: "textarea" },
  ],
};

/**
 * 개인결제 청구.
 *
 * 금액을 고치는 수정은 두지 않았다 — 링크를 이미 보낸 뒤 금액이 바뀌면
 * 손님이 어느 금액을 본 것인지 알 수 없다. 취소하고 새로 청구해야 한다.
 */
export const PAYMENT_REQUEST_RESOURCE: AdminResource = {
  name: "payment-requests",
  section: "order",
  title: "개인결제 청구",
  itemLabel: "청구",
  basePath: "/admin/payment-requests",
  order: 9,
  description:
    "전화·상담으로 받은 주문의 금액만 청구합니다. 만들면 결제 링크가 나오니 손님에게 보내세요. " +
    "결제되면 주문이 자동으로 만들어져 매출과 세금 자료에 포함됩니다. " +
    "금액을 바꾸려면 취소하고 새로 청구하세요 — 손님이 이미 본 금액이 달라지면 분쟁이 됩니다.",
  can: { update: false, delete: false },
  fields: [
    { name: "request_no", label: "청구번호", type: "text", readOnly: true, inList: true },
    { name: "created_at", label: "생성일", type: "date", readOnly: true, inList: true },
    { name: "title", label: "청구 제목", type: "text", required: true, inList: true,
      help: "손님에게 보이고, 매출 리포트의 상품명이 됩니다." },
    { name: "amount", label: "청구 금액", type: "money", required: true, inList: true },
    { name: "description", label: "설명", type: "textarea",
      help: "손님이 청구서에서 봅니다. 무엇에 대한 청구인지 적으세요." },
    { name: "expireDays", label: "유효 기간(일)", type: "number",
      help: "비우면 7일. 기한이 지난 링크로는 결제할 수 없습니다." },
    { name: "customer_name", label: "받는 분", type: "text", inList: true },
    { name: "customer_phone", label: "연락처", type: "text" },
    { name: "customer_email", label: "이메일", type: "text" },
    { name: "status_label", label: "상태", type: "text", readOnly: true, inList: true },
    { name: "pay_path", label: "결제 링크", type: "text", readOnly: true,
      help: "이 주소를 손님에게 보내세요. 로그인 없이 결제할 수 있습니다." },
    { name: "order_no", label: "생성된 주문", type: "text", readOnly: true, inList: true },
    { name: "paid_at", label: "결제일", type: "date", readOnly: true },
    { name: "memo", label: "메모", type: "textarea" },
  ],
};

/**
 * 회원 등급.
 *
 * 역할(권한)과 별개다 — 등급은 할인 같은 혜택만 준다 (ADR-25).
 */
export const GRADE_RESOURCE: AdminResource = {
  name: "grades",
  section: "customer",
  title: "회원 등급",
  itemLabel: "등급",
  basePath: "/admin/grades",
  order: 10,
  description:
    "최근 3개월 구매 실적(반품 제외)으로 등급이 자동 배정됩니다. 6시간마다 재계산되고, " +
    "만들거나 바꾼 직후에는 '지금 재계산'을 부르세요. 기준 금액 0원인 등급이 기본 등급입니다.",
  can: { delete: true },
  fields: [
    { name: "name", label: "등급 이름", type: "text", required: true, inList: true },
    { name: "min_amount", label: "기준 금액 (최근 3개월 순구매액)", type: "money", required: true, inList: true,
      help: "이 금액 이상 구매한 회원이 이 등급이 됩니다. 0원이 기본 등급입니다." },
    { name: "discount_rate", label: "상품 할인율 (%)", type: "number", inList: true,
      help: "0~50%. 쿠폰과 함께 쓸 수 있고, 합쳐서 상품 금액을 넘지 않습니다." },
    { name: "description", label: "안내 문구", type: "textarea",
      help: "마이페이지의 등급 안내에 보입니다." },
    { name: "members", label: "인원", type: "number", readOnly: true, inList: true },
  ],
};

/**
 * 기획전.
 *
 * 상품 지정은 관련 상품과 같은 줄바꿈 slug 방식이다 — 없는 slug 는 저장할 때
 * 오류로 알려준다.
 */
export const COLLECTION_RESOURCE: AdminResource = {
  name: "collections",
  section: "product",
  title: "기획전",
  itemLabel: "기획전",
  basePath: "/admin/collections",
  order: 11,
  description:
    "상품을 묶어 보여주는 진열입니다. 주소는 /shop/event/<slug> 이고, 메뉴의 '연결 대상 선택'에도 나옵니다. " +
    "기간을 지정하면 끝난 뒤 목록에서 빠지고, 직접 열면 '종료' 안내가 보입니다.",
  fields: [
    { name: "title", label: "제목", type: "text", required: true, inList: true },
    { name: "slug", label: "주소(slug)", type: "text", required: true, inList: true },
    { name: "state_label", label: "상태", type: "text", readOnly: true, inList: true },
    { name: "description", label: "소개 문구", type: "textarea",
      help: "기획전 상단에 보입니다." },
    { name: "products_text", label: "상품", type: "textarea", required: true,
      help: "상품 주소(slug)를 한 줄에 하나씩, 진열 순서대로. 최대 200개." },
    { name: "product_count", label: "상품 수", type: "number", readOnly: true, inList: true },
    { name: "starts_at", label: "시작", type: "date", help: "비우면 즉시" },
    { name: "ends_at", label: "종료", type: "date", help: "비우면 상시" },
    { name: "is_visible", label: "노출", type: "boolean", inList: true },
    { name: "sort_order", label: "순서", type: "number" },
  ],
};

export const SUBSCRIPTION_RESOURCE: AdminResource = {
  name: "subscriptions",
  section: "order",
  title: "정기배송",
  itemLabel: "구독",
  basePath: "/admin/subscriptions",
  order: 12,
  // 구독은 회원의 계약이다 — 관리자가 금액·주기를 고치는 순간 합의가 깨진다.
  // 그래서 수정 불가, 삭제 버튼만 남긴다 (삭제 = 해지: 청구가 멈추고 이력은 남는다).
  can: { create: false, update: false, delete: true },
  description:
    "회원의 정기배송 구독입니다. 금액·주기는 가입 시점에 고정되어 수정할 수 없습니다. " +
    "삭제는 해지입니다 — 다음 청구가 없어질 뿐, 결제 이력과 주문은 남습니다.",
  fields: [
    { name: "user_email", label: "회원", type: "text", readOnly: true, inList: true },
    { name: "product_name", label: "상품", type: "text", readOnly: true, inList: true },
    { name: "quantity", label: "수량", type: "number", readOnly: true },
    { name: "interval_label", label: "주기", type: "text", readOnly: true, inList: true },
    { name: "amount", label: "회당 금액", type: "money", readOnly: true, inList: true },
    { name: "status_label", label: "상태", type: "text", readOnly: true, inList: true },
    { name: "cycle_no", label: "결제 회차", type: "number", readOnly: true, inList: true },
    { name: "next_charge_at", label: "다음 결제", type: "date", readOnly: true, inList: true },
    { name: "created_at", label: "가입일", type: "date", readOnly: true },
  ],
};

/**
 * 쇼핑몰 설정.
 *
 * 이 화면이 없던 동안 배송비·무료배송 기준·**무통장 입금 계좌**를 화면에서 바꿀 수
 * 없었다. API(`PUT /admin/settings`)는 처음부터 있었지만 그것을 부르는 화면이 없어서,
 * 계좌를 채우려면 curl 을 써야 했다 — 계좌가 비면 손님은 어디로 입금할지 모른다.
 */
export const SHOP_SETTINGS_RESOURCE: AdminResource = {
  name: "settings",
  section: "settings",
  kind: "settings",
  title: "쇼핑몰 설정",
  itemLabel: "설정",
  basePath: "/admin/settings",
  order: 90,
  description: "배송비와 입금 계좌를 정합니다. 무통장입금을 쓰면 계좌를 반드시 채워주세요 — 비어 있으면 주문 완료 화면에 입금할 곳이 나오지 않습니다.",
  fields: [
    { name: "bankAccount", label: "무통장 입금 계좌", type: "text",
      placeholder: "○○은행 123-456-789012 (예금주: 브릭상점)",
      help: "주문 완료 화면과 주문 조회에 그대로 표시됩니다." },
    { name: "notifyOrderMail", label: "주문 안내 메일을 보낸다", type: "boolean",
      help: "접수·입금 확인·발송·취소·환불을 주문서에 적힌 주소로 알립니다. 비회원에게는 주문 조회 링크가 함께 갑니다." },
    { name: "notifyOrderSms", label: "주문 안내를 문자·알림톡으로도 보낸다", type: "boolean",
      help: "건당 요금이 나갑니다. 문자 발송 확장(예: 알리고)을 설치하고 설정해야 실제로 나갑니다. 알림톡 템플릿을 연결한 안내는 알림톡으로, 나머지는 문자로 나갑니다." },
    { name: "shippingFee", label: "기본 배송비", type: "money", required: true },
    { name: "freeShippingOver", label: "무료배송 기준 금액", type: "money",
      help: "이 금액 이상이면 배송비를 받지 않습니다. 0 이면 무료배송이 없습니다." },
    // 장바구니 보관 기간 (영카트 de_cart_keep_term) — 정리는 cart.ts expireCarts
    { name: "cartKeepDays", label: "장바구니 보관 기간 (일)", type: "number", help: "담은 지 이 날 수가 지난 상품은 장바구니에서 뺍니다(영카트 기본 15일). 장바구니 화면에 미리 알립니다. 0 이면 계속 보관합니다. 오래 묵은 상품을 지금 가격 · 재고로 다시 보고 담게 할 때 씁니다." },
    // 희망배송일 (영카트 de_hope_date_use · de_hope_date_after) — 범위 계산은 hope-date.ts
    { name: "hopeDateUse", label: "희망배송일을 받는다", type: "boolean", help: "켜면 주문서에서 손님이 받고 싶은 날을 꼭 고릅니다(꽃 · 케이크 · 선물). 주문 조회 · 관리자 주문 · 주문 안내 메일에 함께 적힙니다." },
    { name: "hopeDateAfter", label: "희망배송일 — 며칠 뒤부터", type: "number", help: "오늘을 0 으로 세어 이 날 수 뒤부터 고를 수 있습니다. 2 면 모레부터입니다. 날짜는 쇼핑몰 시간대로 셉니다." },
    { name: "hopeDateDays", label: "희망배송일 — 고를 수 있는 날 수", type: "number", help: "첫날부터 며칠 동안 고를 수 있는지(1~60). 영카트는 7일입니다." },
    // 금액별 차등 (영카트 de_send_cost_case "차등") — 계산은 shipping.ts 의 baseShippingFee
    { name: "shippingSteps", label: "금액별 차등 배송비", type: "textarea", placeholder: "20000|2500\n30000|2000",
      help: "주문 금액이 이 금액 이상이면 기본 배송비 대신 이 배송비를 받습니다(영카트의 금액별 차등). 한 줄에 금액|배송비 — 예: 20000|2500 과 30000|2000 을 적으면 2만 원 미만은 기본 배송비, 2만 원부터 2,500원, 3만 원부터 2,000원, 무료배송 기준 금액부터 무료입니다. 무료배송 기준보다 작은 금액만 적고, 비우면 기본 배송비 하나입니다." },
    { name: "returnShippingFee", label: "반품 배송비", type: "money",
      help: "단순 변심 반품에서 고객이 부담하는 반송비입니다. 불량·오배송은 이 값을 쓰지 않습니다." },
    { name: "pageSize", label: "상품 목록 개수", type: "number", required: true,
      help: "한 페이지에 보일 상품 수 (4~60)." },
    { name: "depositDays", label: "무통장입금 입금 기한(일)", type: "number",
      help: "기한이 지나도록 입금하지 않은 주문은 취소하고 재고를 되돌립니다. 기한은 주문 접수 메일과 주문 조회에 함께 적힙니다. 0 이면 취소하지 않습니다." },
    { name: "unpaidCancelMinutes", label: "온라인 결제 미완료 주문 정리(분)", type: "number",
      help: "카드 등으로 결제를 시작하고 끝내지 않은 주문을 이 시간이 지나면 취소해 재고를 되돌립니다. 결제창을 그냥 닫은 주문이 재고를 붙잡아 다른 손님에게 품절로 보이는 것을 막습니다. 0 이면 취소하지 않습니다." },
    { name: "deliveryGuide", label: "배송 안내 (상품 상세)", type: "textarea",
      placeholder: "예: 평일 오후 2시 이전 주문은 당일 출고합니다. CJ대한통운으로 보내며 보통 1~2일 걸립니다.",
      help: "상품 상세의 \"구매 안내\" 에 덧붙습니다. 배송비와 무료배송 기준은 위의 값으로 자동으로 적힙니다." },
    { name: "returnGuide", label: "교환·반품 안내 (상품 상세)", type: "textarea",
      placeholder: "예: 반품 주소 — 서울시 ○○구 ○○로 1, 브릭상점 (02-000-0000)",
      help: "상품 상세의 \"구매 안내\" 에 덧붙습니다. 청약철회 7일·반품 배송비·교환·반품이 안 되는 경우(전자상거래법 제17조 제2항)는 자동으로 적힙니다." },
    { name: "naverEp", label: "네이버쇼핑에 상품 정보(EP)를 공개한다", type: "boolean",
      help: "네이버 쇼핑파트너센터의 상품 DB URL 에 \"사이트 주소/api/plugins/brick-shop/ep/naver\" (전체)와 \"…/ep/naver/summary\" (요약)를 등록하세요. 판매 중이고 재고·사진·가격이 있는 상품만 싣고, 성인 상품은 싣지 않습니다. 품절·숨김·삭제한 상품은 요약 EP 가 내리라고 알립니다." },
    { name: "addressSearch", label: "주문서에서 주소를 검색할 수 있게 한다", type: "boolean",
      help: "다음(카카오) 우편번호 창을 씁니다. 스크립트는 손님이 \"주소 검색\"을 누른 뒤에야 내려오고, 열리지 않아도 우편번호를 직접 입력해 주문할 수 있습니다." },
  ],
};

/**
 * 매출 통계 — 판매 리포트(기간별·상품별·분류별)를 그리는 화면. 카페24 관리자의 "통계" 자리.
 * API 는 처음부터 있었는데 화면이 없어서 운영자는 이번 달 매출을 볼 수 없었다.
 */
export const REPORT_RESOURCE: AdminResource = {
  name: "reports",
  section: "stats",
  kind: "report",
  title: "매출 통계",
  itemLabel: "통계",
  basePath: "/admin/reports/view",
  order: 10,
  description: "결제일 기준으로 셉니다. 완료된 반품의 환불액을 뺀 것이 순매출입니다.",
  reportViews: [
    { code: "sales", label: "기간별", groupBy: true },
    { code: "products", label: "상품별" },
    { code: "categories", label: "분류별" },
  ],
  fields: [],
};
