/**
 * 상품정보 제공고시 — 「전자상거래 등에서의 상품 등의 정보제공에 관한 고시」(공정거래위원회).
 *
 * 통신판매업자는 품목마다 정해진 항목(의류는 제품소재 · 색상 · 치수 · 제조자 · 세탁방법 …)을 상품
 * 화면에 적어야 한다(전자상거래법 제13조 제4항). 영카트는 상품마다 품목을 골라 항목을 채우게 하는데,
 * Brick 의 상품에는 그 칸이 없어서 운영자가 상세 설명 HTML 에 표를 손으로 그려야 했다 — 그리고
 * 그누보드에서 옮긴 상품은 영카트에 적어 둔 고시가 통째로 사라졌다.
 *
 * 품목과 항목의 키는 영카트(`lib/iteminfo.lib.php`)와 같다 — 이전 도구가 영카트의 `it_info_gubun` ·
 * `it_info_value`(키 → 값)를 그대로 옮기고, 이름은 여기서 붙인다. 영카트 표의 오기 하나는 고쳤다:
 * 의료기기의 `appliances_usage` 가 "제품의 사용목적" 으로 두 번 적혀 있다 → "제품의 사용방법".
 *
 * 저장 모양(`shop_products.info_notice`): `{ type, items: [{ key?, label?, value }] }`.
 * 관리 화면에서 적은 항목은 `label` 을, 옮겨 온 항목은 `key` 를 갖는다 — 이름은 보여줄 때 붙인다.
 */
import { ShopError, escapeHtml } from "./types.js";

export interface InfoNoticeType {
  key: string;
  title: string;
  items: Array<[string, string]>;
}

export const INFO_NOTICE_TYPES: InfoNoticeType[] = [
  { key: "wear", title: "의류", items: [
    ["material", "제품소재"],
    ["color", "색상"],
    ["size", "치수"],
    ["maker", "제조자"],
    ["caution", "세탁방법 및 취급시 주의사항"],
    ["manufacturing_ym", "제조연월"],
    ["warranty", "품질보증기준"],
    ["as", "A/S 책임자와 전화번호"],
  ] },
  { key: "shoes", title: "구두/신발", items: [
    ["material", "제품소재"],
    ["color", "색상"],
    ["size", "치수-발길이"],
    ["height", "치수-굽높이"],
    ["maker", "제조자"],
    ["madein", "제조국"],
    ["caution", "취급시 주의사항"],
    ["warranty", "품질보증기준"],
    ["as", "A/S 책임자와 전화번호"],
  ] },
  { key: "bag", title: "가방", items: [
    ["kind", "종류"],
    ["material", "소재"],
    ["color", "색상"],
    ["size", "크기"],
    ["maker", "제조자"],
    ["madein", "제조국"],
    ["caution", "취급시 주의사항"],
    ["warranty", "품질보증기준"],
    ["as", "A/S 책임자와 전화번호"],
  ] },
  { key: "fashion", title: "패션잡화(모자/벨트/액세서리)", items: [
    ["kind", "종류"],
    ["material", "소재"],
    ["size", "치수"],
    ["maker", "제조자"],
    ["madein", "제조국"],
    ["caution", "취급시 주의사항"],
    ["warranty", "품질보증기준"],
    ["as", "A/S 책임자와 전화번호"],
  ] },
  { key: "bedding", title: "침구류/커튼", items: [
    ["material", "제품소재"],
    ["color", "색상"],
    ["size", "치수"],
    ["maker", "제조자"],
    ["madein", "제조국"],
    ["caution", "세탁방법 및 취급시 주의사항"],
    ["warranty", "품질보증기준"],
    ["as", "A/S 책임자와 전화번호"],
  ] },
  { key: "furniture", title: "가구(침대/소파/싱크대/DIY제품)", items: [
    ["product_name", "품명"],
    ["certification", "KC 인증 필 유무"],
    ["color", "색상"],
    ["material", "주요소재"],
    ["maker", "제조자"],
    ["madein", "제조국"],
    ["size", "크기"],
    ["delivery", "배송·설치비용"],
    ["warranty", "품질보증기준"],
    ["as", "A/S 책임자와 전화번호"],
  ] },
  { key: "image_appliances", title: "영상가전 (TV류)", items: [
    ["product_name", "품명"],
    ["model_name", "모델명"],
    ["certification", "전기용품 안전인증 필 유무"],
    ["rated_voltage", "정격전압"],
    ["power_consumption", "소비전력"],
    ["energy_efficiency", "에너지효율등급"],
    ["released_date", "동일모델의 출시년월"],
    ["maker", "제조자"],
    ["madein", "제조국"],
    ["size", "크기"],
    ["display_specification", "화면사양"],
    ["warranty", "품질보증기준"],
    ["as", "A/S 책임자와 전화번호"],
  ] },
  { key: "home_appliances", title: "가정용전기제품(냉장고/세탁기/식기세척기/전자레인지)", items: [
    ["product_name", "품명"],
    ["model_name", "모델명"],
    ["certification", "전기용품 안전인증 필 유무"],
    ["rated_voltage", "정격전압"],
    ["power_consumption", "소비전력"],
    ["energy_efficiency", "에너지효율등급"],
    ["released_date", "동일모델의 출시년월"],
    ["maker", "제조자"],
    ["madein", "제조국"],
    ["size", "크기"],
    ["display_specification", "화면사양"],
    ["warranty", "품질보증기준"],
    ["as", "A/S 책임자와 전화번호"],
  ] },
  { key: "season_appliances", title: "계절가전(에어컨/온풍기)", items: [
    ["product_name", "품명"],
    ["model_name", "모델명"],
    ["certification", "전기용품 안전인증 필 유무"],
    ["rated_voltage", "정격전압"],
    ["power_consumption", "소비전력"],
    ["energy_efficiency", "에너지효율등급"],
    ["released_date", "동일모델의 출시년월"],
    ["maker", "제조자"],
    ["madein", "제조국"],
    ["size", "크기"],
    ["area", "냉난방면적"],
    ["installation_costs", "추가설치비용"],
    ["warranty", "품질보증기준"],
    ["as", "A/S 책임자와 전화번호"],
  ] },
  { key: "office_appliances", title: "사무용기기(컴퓨터/노트북/프린터)", items: [
    ["product_name", "품명"],
    ["model_name", "모델명"],
    ["certification", "KCC 인증 필 유무"],
    ["rated_voltage", "정격전압"],
    ["power_consumption", "소비전력"],
    ["energy_efficiency", "에너지효율등급"],
    ["released_date", "동일모델의 출시년월"],
    ["maker", "제조자"],
    ["madein", "제조국"],
    ["size", "크기"],
    ["weight", "무게"],
    ["specification", "주요사양"],
    ["warranty", "품질보증기준"],
    ["as", "A/S 책임자와 전화번호"],
  ] },
  { key: "optics_appliances", title: "광학기기(디지털카메라/캠코더)", items: [
    ["product_name", "품명"],
    ["model_name", "모델명"],
    ["certification", "KCC 인증 필 유무"],
    ["released_date", "동일모델의 출시년월"],
    ["maker", "제조자"],
    ["madein", "제조국"],
    ["size", "크기"],
    ["weight", "무게"],
    ["specification", "주요사양"],
    ["warranty", "품질보증기준"],
    ["as", "A/S 책임자와 전화번호"],
  ] },
  { key: "microelectronics", title: "소형전자(MP3/전자사전등)", items: [
    ["product_name", "품명"],
    ["model_name", "모델명"],
    ["certification", "KCC 인증 필 유무"],
    ["rated_voltage", "정격전압"],
    ["power_consumption", "소비전력"],
    ["released_date", "동일모델의 출시년월"],
    ["maker", "제조자"],
    ["madein", "제조국"],
    ["size", "크기"],
    ["weight", "무게"],
    ["specification", "주요사양"],
    ["warranty", "품질보증기준"],
    ["as", "A/S 책임자와 전화번호"],
  ] },
  { key: "mobile", title: "휴대폰", items: [
    ["product_name", "품명"],
    ["model_name", "모델명"],
    ["certification", "KCC 인증 필 유무"],
    ["released_date", "동일모델의 출시년월"],
    ["maker", "제조자"],
    ["madein", "제조국"],
    ["size", "크기"],
    ["weight", "무게"],
    ["telecom", "이동통신사"],
    ["join_process", "가입절차"],
    ["extra_burden", "소비자의 추가적인 부담사항"],
    ["specification", "주요사양"],
    ["warranty", "품질보증기준"],
    ["as", "A/S 책임자와 전화번호"],
  ] },
  { key: "navigation", title: "네비게이션", items: [
    ["product_name", "품명"],
    ["model_name", "모델명"],
    ["certification", "KCC 인증 필 유무"],
    ["rated_voltage", "정격전압"],
    ["power_consumption", "소비전력"],
    ["released_date", "동일모델의 출시년월"],
    ["maker", "제조자"],
    ["madein", "제조국"],
    ["size", "크기"],
    ["weight", "무게"],
    ["specification", "주요사양"],
    ["update_cost", "맵 업데이트 비용"],
    ["freecost_period", "무상기간"],
    ["warranty", "품질보증기준"],
    ["as", "A/S 책임자와 전화번호"],
  ] },
  { key: "car", title: "자동차용품(자동차부품/기타자동차용품)", items: [
    ["product_name", "품명"],
    ["model_name", "모델명"],
    ["released_date", "동일모델의 출시년월"],
    ["certification", "자동차부품 자기인증 유무"],
    ["maker", "제조자"],
    ["madein", "제조국"],
    ["size", "크기"],
    ["apply_model", "적용차종"],
    ["warranty", "품질보증기준"],
    ["as", "A/S 책임자와 전화번호"],
  ] },
  { key: "medical", title: "의료기기", items: [
    ["product_name", "품명"],
    ["model_name", "모델명"],
    ["license_number", "의료기기법상 허가·신고 번호"],
    ["advertising", "광고사전심의필 유무"],
    ["certification", "전기용품안전관리법상 KC 인증 필 유무"],
    ["rated_voltage", "정격전압"],
    ["power_consumption", "소비전력"],
    ["released_date", "동일모델의 출시년월"],
    ["maker", "제조자"],
    ["madein", "제조국"],
    ["appliances_purpose", "제품의 사용목적"],
    ["appliances_usage", "제품의 사용방법"],
    ["display_specification", "화면사양"],
    ["warranty", "품질보증기준"],
    ["as", "A/S 책임자와 전화번호"],
  ] },
  { key: "kitchenware", title: "주방용품", items: [
    ["product_name", "품명"],
    ["model_name", "모델명"],
    ["material", "재질"],
    ["component", "구성품"],
    ["size", "크기"],
    ["released_date", "동일모델의 출시년월"],
    ["maker", "제조자"],
    ["madein", "제조국"],
    ["warranty", "품질보증기준"],
    ["as", "A/S 책임자와 전화번호"],
  ] },
  { key: "cosmetics", title: "화장품", items: [
    ["capacity", "용량 또는 중량"],
    ["specification", "제품 주요사양"],
    ["expiration_date", "사용기한 또는 개봉 후 사용기간"],
    ["usage", "사용방법"],
    ["maker", "제조자"],
    ["distributor", "제조판매업자"],
    ["madein", "제조국"],
    ["mainingredient", "주요성분"],
    ["certification", "식품의약품안전청 심사 필 유무"],
    ["caution", "사용할 때 주의사항"],
    ["warranty", "품질보증기준"],
    ["as", "A/S 책임자와 전화번호"],
  ] },
  { key: "jewelry", title: "귀금속/보석/시계류", items: [
    ["material", "소재"],
    ["purity", "순도"],
    ["band", "밴드재질"],
    ["weight", "중량"],
    ["maker", "제조자"],
    ["madein", "제조국"],
    ["size", "치수"],
    ["caution", "착용 시 주의사항"],
    ["specification", "주요사양"],
    ["provide_warranty", "보증서 제공여부"],
    ["warranty", "품질보증기준"],
    ["as", "A/S 책임자와 전화번호"],
  ] },
  { key: "food", title: "식품(농수산물)", items: [
    ["weight", "포장단위별 용량(중량)"],
    ["quantity", "포장단위별 수량"],
    ["size", "포장단위별 크기"],
    ["producer", "생산자"],
    ["origin", "원산지"],
    ["manufacturing_ymd", "제조연월일"],
    ["expiration_date", "유통기한 또는 품질유지기한"],
    ["product_composition", "상품구성"],
    ["keep", "보관방법 또는 취급방법"],
    ["as", "소비자상담 관련 전화번호"],
  ] },
  { key: "general_food", title: "가공식품", items: [
    ["food_type", "식품의 유형"],
    ["producer", "생산자"],
    ["location", "소재지"],
    ["manufacturing_ymd", "제조연월일"],
    ["expiration_date", "유통기한 또는 품질유지기한"],
    ["weight", "포장단위별 용량(중량)"],
    ["quantity", "포장단위별 수량"],
    ["ingredients", "원재료명 및 함량"],
    ["nutrition_component", "영양성분"],
    ["genetically_modified", "유전자재조합식품에 해당하는 경우의 표시"],
    ["baby_food", "영유아식 또는 체중조절식품 등에 해당하는 경우 표시광고 사전심의필"],
    ["imported_food", "수입식품에 해당하는 경우 “식품위생법에 따른 수입신고를 필함”의 문구"],
    ["as", "소비자상담 관련 전화번호"],
  ] },
  { key: "diet_food", title: "건강기능식품", items: [
    ["food_type", "식품의 유형"],
    ["producer", "생산자"],
    ["location", "소재지"],
    ["manufacturing_ymd", "제조연월일"],
    ["expiration_date", "유통기한 또는 품질유지기한"],
    ["waight", "포장단위별 용량(중량)"],
    ["quantity", "포장단위별 수량"],
    ["ingredients", "원재료명 및 함량"],
    ["nutrition", "영양정보"],
    ["specification", "기능정보"],
    ["intake", "섭취량, 섭취방법 및 섭취 시 주의사항"],
    ["disease", "질병의 예방 및 치료를 위한 의약품이 아니라는 내용의 표현"],
    ["genetically_modified", "유전자재조합식품에 해당하는 경우의 표시"],
    ["display_ad", "표시광고 사전심의필"],
    ["as", "소비자상담 관련 전화번호"],
  ] },
  { key: "kids", title: "영유아용품", items: [
    ["product_name", "품명"],
    ["model_name", "모델명"],
    ["certification", "KC 인증 필"],
    ["size", "크기"],
    ["weight", "중량"],
    ["color", "색상"],
    ["material", "재질"],
    ["age", "사용연령"],
    ["released_date", "동일모델의 출시년월"],
    ["maker", "제조자"],
    ["madein", "제조국"],
    ["caution", "취급방법 및 취급시 주의사항, 안전표시 (주의, 경고 등)"],
    ["warranty", "품질보증기준"],
    ["as", "소비자상담 관련 전화번호"],
  ] },
  { key: "instrument", title: "악기", items: [
    ["size", "크기"],
    ["color", "색상"],
    ["material", "재질"],
    ["components", "제품구성"],
    ["released_date", "동일모델의 출시년월"],
    ["maker", "제조자"],
    ["madein", "제조국"],
    ["detailed_specifications", "상품별 세부 사양"],
    ["warranty", "품질보증기준"],
    ["as", "소비자상담 관련 전화번호"],
  ] },
  { key: "sports", title: "스포츠용품", items: [
    ["product_name", "품명"],
    ["model_name", "모델명"],
    ["size", "크기"],
    ["weight", "중량"],
    ["color", "색상"],
    ["material", "재질"],
    ["components", "제품구성"],
    ["released_date", "동일모델의 출시년월"],
    ["maker", "제조자"],
    ["madein", "제조국"],
    ["detailed_specifications", "상품별 세부 사양"],
    ["warranty", "품질보증기준"],
    ["as", "소비자상담 관련 전화번호"],
  ] },
  { key: "books", title: "서적", items: [
    ["product_name", "도서명"],
    ["author", "저자"],
    ["publisher", "출판사"],
    ["size", "크기"],
    ["pages", "쪽수"],
    ["components", "제품구성"],
    ["publish_date", "출간일"],
    ["description", "목차 또는 책소개"],
  ] },
  { key: "reserve", title: "호텔/펜션예약", items: [
    ["location", "국가 또는 지역명"],
    ["lodgment_type", "숙소형태"],
    ["grade", "등급"],
    ["room_type", "객실타입"],
    ["room_capacity", "사용가능인원"],
    ["extra_person_charge", "인원 추가시 비용"],
    ["facilities", "부대시설"],
    ["provided_service", "제공서비스"],
    ["cancellation_policy", "취소규정"],
    ["booking_contacts", "예약담당 연락처"],
  ] },
  { key: "travel", title: "여행패키지", items: [
    ["travel_agency", "여행사"],
    ["flight", "이용항공편"],
    ["travel_period", "여행기간"],
    ["schedule", "일정"],
    ["maximum_people", "총예정인원"],
    ["minimum_people", "출발가능인원"],
    ["accomodation_info", "숙박정보"],
    ["details", "포함내역"],
    ["additional_charge", "추가 경비 항목과 금액"],
    ["cancellation_policy", "취소규정"],
    ["travel_warnings", "해외여행의 경우 외교통상부가 지정하는 여행경보단계"],
    ["booking_contacts", "예약담당 연락처"],
  ] },
  { key: "airline_ticket", title: "항공권", items: [
    ["charge_condition", "요금조건"],
    ["round_trip", "왕복·편도 여부"],
    ["expiration_date", "유효기간"],
    ["restriction", "제한사항"],
    ["ticket_delivery_mean", "티켓수령방법"],
    ["seat_type", "좌석종류"],
    ["additional_charge", "추가 경비 항목과 금액"],
    ["cancellation_policy", "취소 규정"],
    ["booking_contacts", "예약담당 연락처"],
  ] },
  { key: "rent_car", title: "자동차대여서비스(렌터카)", items: [
    ["model", "차종"],
    ["ownership_transfer", "소유권 이전 조건"],
    ["additional_charge", "추가 선택 시 비용"],
    ["fuel_cost", "차량 반환 시 연료대금 정산 방법"],
    ["vehicle_breakdown", "차량의 고장·훼손 시 소비자 책임"],
    ["cancellation_policy", "예약취소 또는 중도 해약 시 환불 기준"],
    ["as", "소비자상담 관련 전화번호"],
  ] },
  { key: "rental_water", title: "물품대여서비스(정수기,비데,공기청정기 등)", items: [
    ["product_name", "품명"],
    ["model_name", "모델명"],
    ["transfer_of_ownership", "소유권 이전 조건"],
    ["maintenance", "유지보수 조건"],
    ["consumer_responsibility", "상품의 고장·분실·훼손 시 소비자 책임"],
    ["refund", "중도 해약 시 환불 기준"],
    ["specification", "제품 사양"],
    ["as", "소비자상담 관련 전화번호"],
  ] },
  { key: "rental_etc", title: "물품대여서비스(서적,유아용품,행사용품 등)", items: [
    ["product_name", "품명"],
    ["model_name", "모델명"],
    ["transfer_of_ownership", "소유권 이전 조건"],
    ["consumer_responsibility", "상품의 고장·분실·훼손 시 소비자 책임"],
    ["refund", "중도 해약 시 환불 기준"],
    ["as", "소비자상담 관련 전화번호"],
  ] },
  { key: "digital_contents", title: "디지털콘텐츠(음원,게임,인터넷강의 등)", items: [
    ["producer", "제작자 또는 공급자"],
    ["terms_of_use", "이용조건"],
    ["use_period", "이용기간"],
    ["product_offers", "상품 제공 방식"],
    ["minimum_system", "최소 시스템 사양, 필수 소프트웨어"],
    ["transfer_of_ownership", "소유권 이전 조건"],
    ["maintenance", "청약철회 또는 계약의 해제·해지에 따른 효과"],
    ["as", "소비자상담 관련 전화번호"],
  ] },
  { key: "gift_card", title: "상품권/쿠폰", items: [
    ["isseur", "발행자"],
    ["expiration_date", "유효기간"],
    ["terms_of_use", "이용조건"],
    ["use_store", "이용 가능 매장"],
    ["refund_policy", "잔액 환급 조건"],
    ["as", "소비자상담 관련 전화번호"],
  ] },
  { key: "etc", title: "기타", items: [
    ["product_name", "품명"],
    ["model_name", "모델명"],
    ["certified_by_law", "법에 의한 인증·허가 등을 받았음을 확인할 수 있는 경우 그에 대한 사항"],
    ["origin", "제조국 또는 원산지"],
    ["maker", "제조자"],
    ["as", "A/S 책임자와 전화번호 또는 소비자상담 관련 전화번호"],
  ] },
];

const BY_KEY = new Map(INFO_NOTICE_TYPES.map((t) => [t.key, t]));

/** 운영자가 값을 비운 항목에 채우는 말 — 영카트도 "상품페이지 참고" 를 기본으로 넣는다 */
export const SEE_DETAIL = "상품 상세설명 참조";

export interface InfoNoticeItem { key?: string; label?: string; value: string }
export interface InfoNotice { type: string | null; items: InfoNoticeItem[] }

const MAX_ITEMS = 40;
const MAX_LABEL = 100;
const MAX_VALUE = 1000;

export function isInfoNoticeType(v: string): boolean {
  return BY_KEY.has(v);
}

/** 저장된 값(jsonb) → 화면에 보일 [이름, 값] 줄. 이름을 모르는 키는 키 그대로 */
export function infoNoticeRows(raw: unknown): Array<[string, string]> {
  const n = (raw ?? {}) as { type?: unknown; items?: unknown };
  if (!Array.isArray(n.items)) return [];
  const labels = new Map(BY_KEY.get(String(n.type ?? ""))?.items ?? []);
  const out: Array<[string, string]> = [];
  for (const it of n.items as InfoNoticeItem[]) {
    const label = String(it?.label ?? "").trim() || labels.get(String(it?.key ?? "")) || String(it?.key ?? "").trim();
    const value = String(it?.value ?? "").trim();
    if (label) out.push([label, value]);
  }
  return out;
}

/** "상세 설명을 보라" 는 자리 표시 — 값이 아니므로 다른 곳(네이버쇼핑 EP)에 옮겨 적지 않는다 */
const PLACEHOLDER = /^(상품\s*)?(상세\s*(설명|페이지)?|상품\s*페이지)\s*(참조|참고)$/;

/**
 * 고시에서 한 항목의 값 — 이름 후보를 앞에서부터 찾는다. 자리 표시("상품 상세설명 참조")와 빈 값은 없는 것으로.
 * 네이버쇼핑 EP 의 제조사 · 원산지가 이것을 쓴다 — 운영자가 같은 것을 두 번 적지 않게.
 */
export function infoNoticeValue(raw: unknown, labels: readonly string[]): string {
  const rows = infoNoticeRows(raw);
  for (const want of labels) {
    const hit = rows.find(([l]) => l === want);
    const v = hit?.[1].trim() ?? "";
    if (v && !PLACEHOLDER.test(v)) return v;
  }
  return "";
}

/** 관리 화면의 글 칸 — 한 줄에 "항목: 내용" */
export function formatInfoNotice(raw: unknown): string {
  return infoNoticeRows(raw).map(([l, v]) => `${l}: ${v}`).join("\n");
}

/**
 * 관리 화면에서 받은 품목 · 글 칸 → 저장할 값.
 *
 * 품목을 고르면 그 품목의 **법정 항목이 빠짐없이** 들어가게 한다 — 운영자가 적지 않은 항목은
 * "상품 상세설명 참조" 로 채운다(고시는 상세 화면 어딘가에 그 내용이 있으면 참조 표기를 허용한다).
 * 빠진 항목이 있는 고시는 고시를 안 한 것과 같다. 품목 없이 적은 줄은 그대로 둔다(직접 쓰는 항목).
 */
export function parseInfoNotice(typeRaw: unknown, textRaw: unknown): InfoNotice {
  const type = String(typeRaw ?? "").trim();
  if (type && !BY_KEY.has(type)) throw new ShopError(400, "알 수 없는 상품정보 제공고시 품목입니다.");
  const items: InfoNoticeItem[] = [];
  const seen = new Set<string>();
  for (const line of String(textRaw ?? "").replace(/\r\n?/g, "\n").split("\n")) {
    if (!line.trim()) continue;
    const at = line.search(/[:：]/);
    if (at <= 0) throw new ShopError(400, '상품정보 제공고시는 한 줄에 "항목: 내용" 으로 적어주세요.');
    const label = line.slice(0, at).trim();
    const value = line.slice(at + 1).trim();
    if (!label) throw new ShopError(400, '상품정보 제공고시는 한 줄에 "항목: 내용" 으로 적어주세요.');
    if (label.length > MAX_LABEL || value.length > MAX_VALUE) {
      throw new ShopError(400, "상품정보 제공고시의 항목이 너무 깁니다.");
    }
    // 같은 항목을 두 번 적으면 나중 것이 이긴다 — 표에 같은 이름이 두 줄이면 어느 것이 맞는지 모른다
    if (seen.has(label)) {
      items.splice(items.findIndex((i) => i.label === label), 1);
    }
    seen.add(label);
    items.push({ label, value: value || SEE_DETAIL });
  }
  const t = type ? BY_KEY.get(type)! : null;
  if (t) {
    // 법정 항목을 고시의 순서대로 앞에, 운영자가 더 적은 항목은 뒤에
    const extra = items.filter((i) => !t.items.some(([, l]) => l === i.label));
    const ordered: InfoNoticeItem[] = t.items.map(([, l]) => items.find((i) => i.label === l) ?? { label: l, value: SEE_DETAIL });
    items.splice(0, items.length, ...ordered, ...extra);
  }
  if (items.length > MAX_ITEMS) throw new ShopError(400, "상품정보 제공고시의 항목이 너무 많습니다.");
  return { type: t ? type : null, items };
}

/** 상품 상세의 표 — 운영자 · 이전 도구가 적은 글이므로 전부 이스케이프한다 */
export function infoNoticeHtml(raw: unknown, title: string): string {
  const rows = infoNoticeRows(raw);
  if (!rows.length) return "";
  return `<section class="brick-info-notice" aria-labelledby="brick-info-notice-h">
  <h3 id="brick-info-notice-h">${escapeHtml(title)}</h3>
  <table><tbody>${rows.map(([l, v]) => `<tr><th scope="row">${escapeHtml(l)}</th><td>${escapeHtml(v)}</td></tr>`).join("")}</tbody></table>
</section>`;
}
