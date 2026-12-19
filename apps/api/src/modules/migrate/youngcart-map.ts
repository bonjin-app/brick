/**
 * 영카트5 → Brick 커머스 매핑.
 *
 * 영카트는 그누보드5 위에 얹힌 쇼핑몰이고 테이블 접두어를 공유한다
 * (`g5_shop_item`, `g5_shop_order`, ...). 그래서 같은 덤프 하나로 회원·게시판과
 * 상품·주문을 함께 옮길 수 있다.
 *
 * 이 파일이 다루는 것은 "어떤 컬럼이 어디로"가 아니라 **구조가 다른 지점**이다.
 */

/** 영카트 상품 상태 → Brick 상태 */
export function itemStatus(row: {
  it_use?: string | null;
  it_soldout?: string | null;
  it_stock_qty?: string | null;
}): "selling" | "soldout" | "hidden" {
  // it_use = 0 이면 판매하지 않는 상품이다. draft 가 아니라 hidden 으로 둔다 —
  // draft 는 "아직 안 만든 것"이고, 이건 "팔다가 내린 것"이다.
  if (String(row.it_use ?? "1") !== "1") return "hidden";
  if (String(row.it_soldout ?? "0") === "1") return "soldout";
  // 재고 0을 품절로 자동 전환하지 않는다 — 영카트에서 재고를 관리하지 않는
  // 상품(it_stock_qty = 0 이지만 계속 파는)이 흔하다. it_soldout 이 판단 기준이다.
  return "selling";
}

/**
 * 영카트 주문 상태 → Brick 상태.
 *
 * 영카트는 한글 문자열을 그대로 저장한다(od_status = '주문', '입금', ...).
 * 알 수 없는 값은 pending 으로 떨어뜨린다 — 임의로 '완료'로 보면 배송하지 않은
 * 주문이 완료 처리되고, 매출 통계가 부풀려진다.
 */
export function orderStatus(raw: string | null | undefined): {
  status: string;
  paymentStatus: string;
} {
  const s = String(raw ?? "").trim();
  switch (s) {
    case "주문":
      return { status: "pending", paymentStatus: "unpaid" };
    case "입금":
      return { status: "paid", paymentStatus: "paid" };
    case "준비":
      return { status: "preparing", paymentStatus: "paid" };
    case "배송":
      return { status: "shipped", paymentStatus: "paid" };
    case "완료":
      return { status: "delivered", paymentStatus: "paid" };
    case "취소":
      return { status: "cancelled", paymentStatus: "unpaid" };
    case "반품":
    case "품절":
      // 품절은 영카트에서 "주문은 받았는데 재고가 없어 취소한" 상태다.
      // 환불이 필요할 수 있으므로 refunded 로 본다.
      return { status: "refunded", paymentStatus: "refunded" };
    default:
      return { status: "pending", paymentStatus: "unpaid" };
  }
}

/**
 * 영카트 결제수단 → Brick.
 *
 * od_settle_case 는 '무통장' · '카드' · '가상계좌' · '계좌이체' · '휴대폰' 등이다.
 * Brick 은 게이트웨이 이름을 쓰므로 정확히 대응하지 않는다 —
 * **과거 주문의 결제수단은 기록일 뿐** 재결제에 쓰이지 않으므로,
 * 원문을 보존하고 알 수 없는 것은 bank_transfer 로 둔다.
 */
export function paymentMethod(raw: string | null | undefined): string {
  const s = String(raw ?? "").trim();
  if (!s) return "bank_transfer";
  // 원문을 30자 이내로 그대로 남긴다. 통계에서 "카드 결제 비중"을 볼 수 있다.
  return s.slice(0, 30);
}

/**
 * 영카트 분류 id → Brick slug.
 *
 * 영카트의 ca_id 는 계층을 문자열 길이로 표현한다:
 *   "10"     → 대분류
 *   "1010"   → 그 아래 중분류
 *   "101010" → 소분류
 *
 * 즉 부모는 **앞자리를 자른 값**이다. 이걸 알아야 계층을 복원할 수 있다.
 */
export function categoryParentId(caId: string): string | null {
  const id = String(caId ?? "").trim();
  // 영카트 기본 설정은 2자리 단위다. 2자리면 최상위.
  if (id.length <= 2) return null;
  return id.slice(0, id.length - 2);
}

export function categorySlug(caId: string): string {
  const id = String(caId ?? "").replace(/[^a-zA-Z0-9]/g, "");
  return `cat-${id || "0"}`.slice(0, 100);
}

/**
 * 영카트 상품 id → Brick slug.
 *
 * it_id 는 `20240115123456` 같은 타임스탬프 문자열이다. 주소에 그대로 쓰면
 * 읽을 수 없으므로 상품명에서 slug 를 만들되, 한글은 남길 수 없으니
 * **id 를 접미사로 붙여 유일성을 보장**한다.
 *
 * 왜 상품명만으로 안 되는가: 한글 상품명은 slug 규칙(영문 소문자·숫자·하이픈)에
 * 맞는 문자가 하나도 없는 경우가 많다. 그러면 전부 같은 slug 가 되어 충돌한다.
 */
export function itemSlug(itId: string, name: string): string {
  const base = String(name ?? "")
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, "-")
    .replace(/^-|-$/g, "")
    .slice(0, 100);
  const id = String(itId ?? "").replace(/[^a-zA-Z0-9]/g, "").slice(-14);
  return base ? `${base}-${id}`.slice(0, 150) : `item-${id}`;
}

/**
 * 영카트 옵션 문자열 파싱.
 *
 * 상품에는 `it_option_subject` (옵션 제목, `\n` 구분)와 `it_option_1..` 에
 * 선택지가 들어 있다. 그리고 실제 옵션 조합은 `g5_shop_item_option` 에 있다.
 *
 * 조합형 옵션(색상+사이즈)은 Brick 의 단층 옵션 모델로 표현할 수 없다.
 * 그래서 **조합을 하나의 옵션 이름으로 펼친다** — "빨강,L" → "빨강,L".
 * 영카트도 화면에서는 조합을 한 줄로 보여주므로 사용자가 보는 것은 같다.
 */
export interface YcOption {
  name: string;
  extraPrice: number;
  stock: number | null;
  /** io_type 1 = 추가옵션(쇼핑백 · 선물 포장) — 상품가에 더하지 않는다. 0 = 선택옵션 */
  kind: "choice" | "supply";
}

export function parseItemOption(row: {
  io_id?: string | null;
  io_price?: string | null;
  io_stock_qty?: string | null;
  io_use?: string | null;
  io_type?: string | null;
}): YcOption | null {
  const name = String(row.io_id ?? "").trim();
  if (!name) return null;
  if (String(row.io_use ?? "1") !== "1") return null;
  const extraPrice = Math.floor(Number(row.io_price ?? 0)) || 0;
  const stockRaw = row.io_stock_qty;
  const stock =
    stockRaw === null || stockRaw === undefined || String(stockRaw).trim() === ""
      ? null
      : Math.max(0, Math.floor(Number(stockRaw)) || 0);
  const kind = String(row.io_type ?? "0").trim() === "1" ? "supply" : "choice";
  // 추가옵션의 값은 그 자체가 가격이다 — 음수는 0 으로(Brick 은 음수 추가옵션을 받지 않는다)
  return { name: name.slice(0, 200), extraPrice: kind === "supply" ? Math.max(0, extraPrice) : extraPrice, stock, kind };
}

/**
 * 영카트 우편번호 → Brick.
 *
 * 구버전은 od_zip1(3자리) + od_zip2(3자리)로 나뉘어 있고, 신버전은 od_zip(5자리)다.
 * 둘 다 받아야 한다 — 오래된 사이트가 옮겨오는 것이 이 도구의 목적이다.
 */
export function postcode(row: {
  od_zip?: string | null;
  od_zip1?: string | null;
  od_zip2?: string | null;
}): string {
  const single = String(row.od_zip ?? "").replace(/\D/g, "");
  if (single.length === 5) return single;
  const a = String(row.od_zip1 ?? "").replace(/\D/g, "");
  const b = String(row.od_zip2 ?? "").replace(/\D/g, "");
  if (a && b) return `${a}-${b}`;
  return single || a || "00000";
}

/** 주소 세 칸을 합친다 (영카트는 기본주소·상세주소·참고항목으로 나뉜다) */
export function address(row: {
  od_addr1?: string | null;
  od_addr2?: string | null;
  od_addr3?: string | null;
}): { address1: string; address2: string | null } {
  const a1 = String(row.od_addr1 ?? "").trim();
  const rest = [row.od_addr2, row.od_addr3]
    .map((x) => String(x ?? "").trim())
    .filter(Boolean)
    .join(" ");
  return {
    address1: (a1 || "(주소 없음)").slice(0, 300),
    address2: rest ? rest.slice(0, 300) : null,
  };
}

/**
 * 상품 이미지 목록.
 *
 * 영카트는 it_img1 ~ it_img10 에 **파일명만** 저장하고 실제 파일은
 * `data/item/<파일명>` 에 있다. 파일을 옮기는 것은 사용자 몫이므로
 * 경로만 만들어 둔다 — 리버스 프록시로 /data/item/ 을 넘기거나
 * uploads/ 로 복사하면 뜬다(문서에 적었다).
 */
export function itemImages(row: Record<string, string | null>): string[] {
  const out: string[] = [];
  for (let i = 1; i <= 10; i += 1) {
    const name = String(row[`it_img${i}`] ?? "").trim();
    if (!name) continue;
    out.push(`/data/item/${name}`);
  }
  return out;
}

export const YC_TABLES = {
  category: "shop_category",
  item: "shop_item",
  itemOption: "shop_item_option",
  order: "shop_order",
  /** 주문 항목 — 영카트는 장바구니 테이블이 주문 항목을 겸한다 */
  cart: "shop_cart",
  itemUse: "shop_item_use",
  itemQa: "shop_item_qa",
  /** 쇼핑몰 설정 한 행 — 배송비 유형(de_send_cost_case) · 상한가(de_send_cost_limit) · 배송비(de_send_cost_list) */
  default: "shop_default",
} as const;

/**
 * 영카트 쇼핑몰 배송비 → Brick 쇼핑몰 설정 (기본 배송비 · 금액별 차등 구간 · 무료배송 기준).
 *
 * 영카트 "금액별차등" 은 상한가 L1;L2;…;Ln 과 배송비 F1;F2;…;Fn 이다 — 주문 금액이 Lk 미만인 첫 구간의 Fk,
 * 모든 상한가 이상이면 무료(shop.lib.php get_sendcost). Brick 은 기본 배송비 F1, 구간 "Lk 이상이면 Fk+1",
 * 무료배송 기준 Ln 이다 — 같은 금액에 같은 배송비가 나온다. "무료배송" 은 기본 배송비 0.
 * 상한가는 영카트처럼 숫자만 읽고(쉼표 · "원" 을 버린다) 금액 순으로 놓는다 — 영카트는 적힌 순서대로 첫 구간을
 * 고르므로 순서가 뒤섞인 설정은 영카트에서도 뜻대로 돌지 않았다. 읽을 구간이 없으면 null(옮기지 않는다).
 */
export function youngcartShipping(row: Record<string, unknown> | undefined): {
  shippingFee: number;
  freeShippingOver: number;
  shippingSteps: string;
} | null {
  if (!row) return null;
  const kind = String(row.de_send_cost_case ?? "").trim();
  if (kind === "무료") return { shippingFee: 0, freeShippingOver: 0, shippingSteps: "" };
  if (kind !== "차등") return null;
  const nums = (v: unknown) => String(v ?? "").split(";").map((x) => Number(x.replace(/[^0-9]/g, "") || "NaN"));
  const limits = nums(row.de_send_cost_limit);
  const fees = nums(row.de_send_cost_list);
  const seen = new Set<number>();
  const pairs: Array<{ limit: number; fee: number }> = [];
  for (let i = 0; i < Math.min(limits.length, fees.length); i++) {
    const limit = limits[i];
    const fee = fees[i];
    if (!Number.isSafeInteger(limit) || !Number.isSafeInteger(fee) || limit <= 0 || seen.has(limit)) continue;
    seen.add(limit);
    pairs.push({ limit, fee: Math.min(fee, 10_000_000) });
  }
  if (!pairs.length) return null;
  pairs.sort((a, b) => a.limit - b.limit);
  return {
    shippingFee: pairs[0].fee,
    freeShippingOver: pairs[pairs.length - 1].limit,
    // 구간 금액은 쇼핑몰 설정이 받는 범위(1억 원)까지 — 그 위는 무료배송 기준이 마지막 상한가로 대신한다
    shippingSteps: pairs.slice(1).map((p, i) => ({ over: pairs[i].limit, fee: p.fee }))
      .filter((x) => x.over <= 100_000_000).map((x) => `${x.over}|${x.fee}`).join("\n"),
  };
}

/** 덤프에 영카트가 있는가 */
export function hasYoungcart(tables: Map<string, unknown>, prefix: string): boolean {
  return tables.has(`${prefix}${YC_TABLES.item}`) && tables.has(`${prefix}${YC_TABLES.order}`);
}

/**
 * 영카트 상품정보 제공고시 값(`it_info_value`) — PHP `serialize()` 한 "키 → 값" 배열.
 *
 * `a:2:{s:8:"material";s:9:"면 100%";…}`. 문자열 길이는 **바이트** 수라 한글이 섞이면 글자 수로
 * 자르면 어긋난다. 영카트는 읽을 때 `stripslashes` 를 한 번 더 하므로(저장할 때 따옴표에 역슬래시가
 * 붙은 사이트가 있다) 그대로 읽히지 않으면 역슬래시를 걷어 내고 다시 읽는다.
 * 읽지 못하면 null — 이전 도구가 그 상품의 고시를 비워 두고 알린다(값을 지어내지 않는다).
 */
export function parsePhpStringMap(raw: string | null | undefined): Array<[string, string]> | null {
  const text = String(raw ?? "").trim();
  if (!text) return [];
  return readPhpMap(text) ?? readPhpMap(text.replace(/\\(.)/g, "$1"));
}

function readPhpMap(text: string): Array<[string, string]> | null {
  const buf = Buffer.from(text, "utf8");
  let pos = 0;
  const expect = (s: string): boolean => {
    if (buf.toString("utf8", pos, pos + s.length) !== s) return false;
    pos += s.length;
    return true;
  };
  const readUntil = (ch: string): string | null => {
    const end = buf.indexOf(ch, pos);
    if (end < 0) return null;
    const out = buf.toString("utf8", pos, end);
    pos = end + 1;
    return out;
  };
  /** 스칼라 하나 — 문자열 · 정수 · 실수 · 참거짓 · null. 배열(중첩)은 고시에 없으므로 읽지 않는다 */
  const scalar = (): string | null => {
    const tag = buf.toString("utf8", pos, pos + 2);
    pos += 2;
    if (tag === "s:") {
      const len = Number(readUntil(":"));
      if (!Number.isInteger(len) || len < 0 || !expect('"')) return null;
      const out = buf.toString("utf8", pos, pos + len);
      pos += len;
      return expect('";') ? out : null;
    }
    if (tag === "i:" || tag === "d:" || tag === "b:") return readUntil(";");
    if (tag === "N;") return "";
    return null;
  };
  if (!expect("a:")) return null;
  const count = Number(readUntil(":"));
  if (!Number.isInteger(count) || count < 0 || count > 200 || !expect("{")) return null;
  const out: Array<[string, string]> = [];
  for (let i = 0; i < count; i++) {
    const k = scalar();
    if (k === null) return null;
    const v = scalar();
    if (v === null) return null;
    out.push([k, v]);
  }
  return expect("}") ? out : null;
}

/**
 * 영카트의 유형별 진열(`it_type1~5`) → Brick 기획전 주소 · 이름.
 * 영카트 기본 설정의 이름 그대로 (`shop/listtype.php?type=1` 이 "히트상품").
 */
export const YC_LIST_TYPES: ReadonlyArray<readonly [number, string, string]> = [
  [1, "hit", "히트상품"],
  [2, "recommend", "추천상품"],
  [3, "new", "최신상품"],
  [4, "popular", "인기상품"],
  [5, "sale", "할인상품"],
];

/**
 * 영카트 상품의 배송비 유형(`it_sc_type`, shop.lib.php `get_item_sendcost`).
 *   0 쇼핑몰 기본 설정 · 1 무료배송 · 2 조건부 무료(상품 금액이 it_sc_minimum 미만이면 it_sc_price) ·
 *   3 유료(it_sc_price) · 4 수량별 부과(it_sc_qty 개마다 it_sc_price)
 */
export function shippingType(v: unknown): "default" | "free" | "per-item" {
  const n = Math.floor(Number(v ?? 0)) || 0;
  if (n === 1) return "free";
  if (n >= 2 && n <= 4) return "per-item";
  return "default";
}

/**
 * 영카트 상품별 배송비 → Brick (shop_products.shipping_fee · shipping_free_over · shipping_per_qty).
 * 쇼핑몰 기본(0) · 무료배송(1)이면 null.
 *   2 조건부 무료: it_sc_price, 상품 금액이 it_sc_minimum 이상이면 무료 — 기준이 0 이면 영카트는 늘 무료다
 *   3 유료: it_sc_price
 *   4 수량별: it_sc_qty 개마다 it_sc_price (영카트는 0 을 1 로 본다)
 */
export function itemShipping(row: Record<string, unknown>): { fee: number; freeOver: number; perQty: number } | null {
  if (shippingType(row.it_sc_type) !== "per-item") return null;
  const n = (v: unknown) => Math.max(0, Math.floor(Number(v ?? 0)) || 0);
  const type = n(row.it_sc_type);
  const fee = n(row.it_sc_price);
  if (type === 2) {
    const freeOver = n(row.it_sc_minimum);
    return freeOver > 0 ? { fee, freeOver, perQty: 0 } : { fee: 0, freeOver: 0, perQty: 0 };
  }
  if (type === 4) return { fee, freeOver: 0, perQty: Math.max(1, n(row.it_sc_qty)) };
  return { fee, freeOver: 0, perQty: 0 };
}

/**
 * 영카트 상품 적립(`it_point_type` · `it_point`, shop.lib.php get_item_point) → Brick 상품별 구매 적립.
 *   0 정한 점수(1개마다 it_point 점) · 1 판매가의 it_point % · 2 구매가(옵션 포함)의 it_point %.
 * 정한 점수 0 은 null — 쇼핑몰 적립률을 따른다.
 */
export function itemPoint(row: Record<string, unknown>): { mode: "fixed" | "rate"; value: number } | null {
  const type = Math.floor(Number(row.it_point_type ?? 0)) || 0;
  const value = Math.max(0, Math.floor(Number(row.it_point ?? 0)) || 0);
  if (type === 1 || type === 2) return value > 0 ? { mode: "rate", value: Math.min(100, value) } : null;
  return value > 0 ? { mode: "fixed", value } : null;
}

/**
 * 희망배송일 설정 (g5_shop_default 의 de_hope_date_use · de_hope_date_after) — 켠 가게만 옮긴다.
 * 영카트는 고를 수 있는 날이 일주일로 고정이다(datepicker maxDate = after + 6).
 */
export function youngcartHopeDate(
  row: Record<string, unknown> | undefined,
): { hopeDateUse: true; hopeDateAfter: number; hopeDateDays: number } | null {
  if (!row || !Number(row.de_hope_date_use)) return null;
  const after = Math.min(60, Math.max(0, Math.floor(Number(row.de_hope_date_after)) || 0));
  return { hopeDateUse: true, hopeDateAfter: after, hopeDateDays: 7 };
}

/**
 * 주문의 희망배송일 (od_hope_date, MySQL date) — 고르지 않은 주문은 "0000-00-00" 이다. 없는 날도 버린다
 * ("0000-00-00" 은 0월이라 아래의 없는 날 검사에서 걸러진다).
 */
export function youngcartOrderHopeDate(v: unknown): string | null {
  const m = /^(\d{4})-(\d{2})-(\d{2})/.exec(String(v ?? "").trim());
  if (!m) return null;
  const d = `${m[1]}-${m[2]}-${m[3]}`;
  const real = new Date(Date.UTC(+m[1], +m[2] - 1, +m[3]));
  return !Number.isNaN(real.getTime()) && real.toISOString().slice(0, 10) === d ? d : null;
}

/**
 * 장바구니 보관 기간 (g5_shop_default 의 de_cart_keep_term) — 영카트는 비우거나 0 이면 15일로 본다(cart_item_clean).
 * 그 칸이 없는 덤프(아주 옛 영카트)는 옮기지 않는다.
 */
export function youngcartCartKeep(row: Record<string, unknown> | undefined): { cartKeepDays: number } | null {
  if (!row || !("de_cart_keep_term" in row)) return null;
  const n = Math.floor(Number(row.de_cart_keep_term)) || 0;
  return { cartKeepDays: Math.min(365, n > 0 ? n : 15) };
}
