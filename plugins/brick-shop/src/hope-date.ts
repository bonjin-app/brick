/**
 * 희망배송일 (영카트 de_hope_date_use · de_hope_date_after · od_hope_date).
 *
 * 꽃 · 케이크 · 선물처럼 받는 날이 중요한 가게를 위해 손님이 주문서에서 받고 싶은 날을 고른다.
 * 고를 수 있는 날은 "오늘(쇼핑몰 시간대) + N일" 부터 며칠 동안이다 — 영카트는 일주일로 고정이다.
 *
 * 영카트는 이 범위를 **달력(datepicker)에서만** 막고 서버는 보낸 글자를 그대로 저장한다
 * (orderformupdate.php — 지난 날짜도, 날짜가 아닌 글자도 들어간다). 여기서는 주문을 만들 때 서버가
 * 같은 범위를 다시 본다 — 주문서의 달력과 서버가 이 한 곳의 계산을 쓴다.
 */
import { SITE_TZ } from "@brick/plugin-sdk";
import type { ShopSettings } from "./types.js";
import { ShopError } from "./types.js";
import { t, localeTag } from "./i18n.js";

type HopeSettings = Pick<ShopSettings, "hopeDateUse" | "hopeDateAfter" | "hopeDateDays">;

/** 쇼핑몰 시간대의 오늘 + days 일 → YYYY-MM-DD */
function siteDay(now: Date, days: number): string {
  // 쇼핑몰 시간대의 날짜를 먼저 읽고 그 날짜에서 날을 더한다 — UTC 로 더하면 오전 9시 전 주문이 하루 밀린다
  const parts = new Intl.DateTimeFormat("en-CA", { timeZone: SITE_TZ, year: "numeric", month: "2-digit", day: "2-digit" })
    .format(now);
  const [y, m, d] = parts.split("-").map(Number);
  return new Date(Date.UTC(y, m - 1, d + days)).toISOString().slice(0, 10);
}

/** 고를 수 있는 첫날 · 마지막 날 (둘 다 포함) */
export function hopeDateWindow(s: HopeSettings, now: Date = new Date()): { min: string; max: string } {
  const after = Math.max(0, Math.floor(Number(s.hopeDateAfter ?? 0)) || 0);
  const days = Math.max(1, Math.floor(Number(s.hopeDateDays ?? 7)) || 7);
  return { min: siteDay(now, after), max: siteDay(now, after + days - 1) };
}

/**
 * 주문의 희망배송일 — 쓰지 않는 가게면 보낸 값을 버린다(null). 쓰는 가게면 꼭 받고, 달력의 범위를 서버가 다시 본다.
 * 오류는 field "hopeDate" 로 — 주문서가 그 칸으로 데려간다.
 */
export function checkHopeDate(value: unknown, s: HopeSettings, now: Date = new Date()): string | null {
  if (!s.hopeDateUse) return null;
  const v = String(value ?? "").trim();
  if (!v) throw new ShopError(400, t("order.hopeDateRequired"), "hopeDate");
  const m = /^(\d{4})-(\d{2})-(\d{2})$/.exec(v);
  const real = m && new Date(Date.UTC(+m[1], +m[2] - 1, +m[3])).toISOString().slice(0, 10) === v;
  const { min, max } = hopeDateWindow(s, now);
  if (!real || v < min || v > max) {
    throw new ShopError(400, t("order.hopeDateRange", { min, max }), "hopeDate");
  }
  return v;
}

/** "2026-12-24 (목)" — 날짜만 있는 값이라 시간대를 옮기지 않고(UTC 자정) 요일을 읽는다 */
export function hopeDateLabel(d: string): string {
  const day = new Date(`${d}T00:00:00Z`);
  if (Number.isNaN(day.getTime())) return d;
  return `${d} (${day.toLocaleDateString(localeTag(), { weekday: "short", timeZone: "UTC" })})`;
}
