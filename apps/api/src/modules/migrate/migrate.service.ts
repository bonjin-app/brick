import { BadRequestException, Inject, Injectable, Logger, Optional } from "@nestjs/common";
import { publicUrls, type CacheProvider } from "@brick/core";
import { sql } from "drizzle-orm";
import { REGISTER_LEVEL_KEY } from "../users/register-level.js";
import { USE_REFERRAL_KEY } from "../users/referral.js";
import { uuidv7 } from "uuidv7";
import type { BrickDb } from "@brick/database";
import { CACHE, DB } from "../../runtime.module.js";
import { legacyKey, legacyUrlKeys } from "./legacy-urls.js";
import { ROUTER_PAGES } from "../install/starters.js";
import { PluginLoaderService } from "../plugins/plugin-loader.service.js";
import { detectPrefix, parseTables, readRows, type DumpRow, type DumpTable } from "./dump-parser.js";
import {
  DEFAULT_LEVEL_MAPPING, boardLevelToRole, convertContent, gnuAttachmentKey, gnuExtraFields,
  gnuExtraValues, gnuLinks, guessContentType, htmlToPlain, imgSources, levelToRole, looksLikeHtml, normalizeEmail,
  normalizeSlug, parseGnuDate, rewriteLegacyMediaUrls, wrapLegacyHash,
  type LevelMapping, type MigratePlan,
} from "./gnuboard-map.js";
import {
  YC_TABLES, address, categoryParentId, categorySlug, hasYoungcart, itemImages,
  itemSlug, itemStatus, orderStatus, parseItemOption, parsePhpStringMap, paymentMethod, postcode, shippingType, itemShipping, itemPoint, YC_LIST_TYPES, youngcartShipping, youngcartHopeDate, youngcartOrderHopeDate, youngcartCartKeep,
} from "./youngcart-map.js";

/**
 * 그누보드5 → Brick 데이터 이전.
 *
 * 설계에서 가장 중요한 것: **리허설이 먼저다.**
 * 이전은 되돌리기 어렵다. 회원 이메일이 겹치거나 레벨 매핑이 어긋나면
 * "관리자였던 사람이 일반 회원이 되는" 결과가 조용히 만들어진다.
 * 그래서 analyze() 가 무엇이 몇 건 옮겨지고 무엇이 안 옮겨지는지 먼저 보고한다.
 *
 * 두 번째로 중요한 것: **비밀번호를 보존한다.**
 * 이전 후 전원이 비밀번호를 다시 만들어야 하면 상당수가 돌아오지 않는다.
 * 원본 해시를 그대로 저장하고, 첫 로그인에 성공하면 argon2 로 승급한다
 * (apps/api/src/modules/auth/legacy-hash.ts).
 */

export interface AnalyzeResult {
  /** 감지한 테이블 접두어 (g5_ 등) */
  prefix: string;
  /** 덤프에서 찾은 테이블 수 */
  tableCount: number;
  members: { total: number; withEmail: number; withoutEmail: number; conflicts: string[] };
  /** 레벨 분포 → 어떤 역할로 접히는지 */
  levels: Array<{ level: number; count: number; role: string }>;
  boards: Array<{
    table: string;
    slug: string;
    title: string;
    posts: number;
    comments: number;
    readRole: string;
    writeRole: string;
    /** 게시글 테이블이 덤프에 있는가 */
    hasData: boolean;
  }>;
  points: { members: number; total: number };
  /**
   * 영카트(쇼핑몰) — 덤프에 있으면 채워진다.
   * 없으면 null 이고, 화면은 쇼핑몰 절을 감춘다.
   */
  shop: {
    categories: number;
    products: number;
    /** 판매중 · 품절 · 숨김 분포 */
    productStatus: Record<string, number>;
    options: number;
    orders: number;
    orderItems: number;
    /** 상품 후기 · 상품 문의 (영카트 g5_shop_item_use · g5_shop_item_qa) */
    reviews: number;
    inquiries: number;
    /** 기획전 (영카트 g5_shop_event) */
    events: number;
    /** 쿠폰 (영카트 g5_shop_coupon — 발급 한 건이 한 줄) */
    coupons: number;
    /** 주문 상태 분포 → Brick 상태로 어떻게 접히는지 */
    orderStatus: Array<{ from: string; to: string; count: number }>;
    revenue: number;
  } | null;
  /** 옮겨지지 않는 것 — 미리 알려야 한다 */
  skipped: string[];
  warnings: string[];
}

/** 메뉴 둘이 같은가 — 항목의 이름 · 링크 · 하위만 본다(jsonb 가 돌려주는 키 순서와 상관없이) */
function sameMenu(a: unknown[], b: unknown[]): boolean {
  const canon = (xs: unknown[]): unknown[] =>
    xs.map((x) => {
      const i = (x ?? {}) as { label?: unknown; url?: unknown; children?: unknown };
      return [String(i.label ?? ""), String(i.url ?? ""), canon(Array.isArray(i.children) ? i.children : [])];
    });
  return JSON.stringify(canon(a)) === JSON.stringify(canon(b));
}

/** 머리 메뉴 항목 — 관리자 메뉴 화면이 저장하는 모양 그대로 (site.controller 의 MenuItem) */
interface MenuItemOut {
  label: string;
  url: string;
  children?: MenuItemOut[];
}

export interface RunResult {
  members: { created: number; skipped: number };
  boards: { created: number; skipped: number };
  /** skipped — 이전을 다시 실행했을 때 이미 옮겨 둔 글 */
  posts: { created: number; skipped: number };
  comments: { created: number };
  /** 옛 주소 → 새 주소 대응표에 새로 적은 수 (손님 화면이 301 로 잇는다) */
  legacyUrls: number;
  /** 머리 메뉴로 옮긴 항목 수 (하위 포함) — 머리 메뉴가 비어 있을 때만 옮긴다 */
  menu: { created: number };
  /** 첨부파일 · 게시판 그룹 · 내용관리(페이지) */
  attachments: { created: number };
  groups: { created: number };
  contents: { created: number };
  /** 추천 기록 · 위시리스트 */
  votes: { created: number };
  /** 스크랩 (회원이 모아 둔 글) */
  scraps: { created: number };
  /** FAQ 분류 · 질문 (헬프데스크 플러그인) */
  faqs: { categories: number; created: number };
  /** 1:1 문의 · 답변 (헬프데스크 플러그인) */
  tickets: { created: number; replies: number };
  /** 포인트를 내고 읽은·받은 기록 (그누보드 포인트 내역의 '읽기'·'다운로드') — 다시 내지 않게 */
  passes: { created: number };
  wishlist: { created: number };
  /** 영카트 상품 후기 · 상품 문의 — verified 는 옮긴 주문으로 구매가 확인된 후기 */
  itemReviews: { created: number; verified: number };
  itemInquiries: { created: number };
  /** 영카트 기획전 · 유형별 진열(히트 · 추천 …) → Brick 기획전 */
  collections: { created: number; items: number };
  /** 영카트 쿠폰 — 아직 쓰지 않았고 기간이 남은 주문 금액 쿠폰만, 회원 쿠폰함으로 */
  coupons: { created: number; issued: number };
  points: { granted: number; total: number };
  shop: {
    categories: number;
    products: number;
    options: number;
    orders: number;
    orderItems: number;
    skipped: number;
  };
  warnings: string[];
  durationMs: number;
}

/** 한 번에 INSERT 하는 행 수 — 너무 크면 파라미터 한도에 걸린다 */
const BATCH = 200;
/** 게시판의 '댓글 달린 글 삭제·수정 제한' 상한 — 게시판 플러그인의 관리 화면 검증(0~1000)과 같다 */
const MAX_CHANGE_LIMIT = 1000;

/** 그누보드 자기소개(평문 textarea) → Brick 자기소개: 줄바꿈만 남기고 제어 문자를 빼고 500자. 비면 null */
/** 그누보드 서명(HTML 허용) → Brick 서명(평문 300자): <br> 은 줄로, 태그는 벗기고, 흔한 엔티티는 글자로 */
function cleanSignature(v: unknown): string | null {
  const text = String(v ?? "")
    .replace(/<br\s*\/?>/gi, "\n")
    .replace(/<[^>]*>/g, "")
    .replace(/&nbsp;/g, " ").replace(/&lt;/g, "<").replace(/&gt;/g, ">").replace(/&quot;/g, '"').replace(/&#0?39;/g, "'")
    .replace(/&amp;/g, "&");
  return cleanIntro(text)?.slice(0, 300) || null;
}

function cleanIntro(v: unknown): string | null {
  const s = String(v ?? "").replace(/\r\n?/g, "\n").replace(/[\u0000-\u0009\u000b-\u001f\u007f]/g, "").trim().slice(0, 500);
  return s || null;
}

/** 관리자 메모(mb_memo) — 회원에게 보이지 않는 운영 기록. 관리 화면과 같은 2,000자 */
function cleanMemo(v: unknown): string | null {
  const s = String(v ?? "").replace(/\r\n?/g, "\n").replace(/[\u0000-\u0009\u000b-\u001f\u007f]/g, "").trim().slice(0, 2000);
  return s || null;
}

/** 생일(mb_birth — 'YYYYMMDD' 또는 'YYYY-MM-DD'). Brick 은 월·일만 둔다. 없는 날짜(평년의 2월 29일 등)는 버린다 */
function parseBirth(v: unknown): { month: number; day: number } | null {
  const m = /^(\d{4})-?(\d{2})-?(\d{2})$/.exec(String(v ?? "").trim());
  if (!m) return null;
  const [y, mo, d] = [Number(m[1]), Number(m[2]), Number(m[3])];
  const date = new Date(Date.UTC(y, mo - 1, d));
  if (y < 1900 || date.getUTCMonth() !== mo - 1 || date.getUTCDate() !== d) return null;
  return { month: mo, day: d };
}

/**
 * 접근 차단(mb_intercept_date — 'YYYYMMDD'). 그누보드는 관리자가 "접근차단" 을 고른 날짜를 적고 그날부터 로그인을 막는다.
 * 날짜가 아직 오지 않은 행도 차단으로 본다 — Brick 에는 예약 정지가 없고, 막아야 할 사람을 열어 두는 쪽이 더 나쁘다.
 */
function isIntercepted(v: unknown): boolean {
  const s = String(v ?? "").trim();
  return /^\d{8}$/.test(s) && s !== "00000000";
}

@Injectable()
export class MigrateService {
  private readonly log = new Logger("Migrate");

  constructor(
    @Inject(DB) private readonly db: BrickDb,
    private readonly plugins: PluginLoaderService,
    /** 손님 화면 캐시 — 옮긴 메뉴 · 페이지가 5분 늦게 보이지 않게 비운다 (CLI 에는 없다) */
    @Optional() @Inject(CACHE) private readonly cache?: CacheProvider,
  ) {}

  /**
   * 리허설 — 아무것도 쓰지 않고 무엇이 옮겨질지 보고한다.
   *
   * 사용자가 조정해야 하는 것을 드러내는 것이 목적이다:
   *  - 레벨 매핑이 맞는가 (관리자가 몇 명이 되는가)
   *  - 이메일이 겹치는 회원이 있는가
   *  - 게시판 권한이 어떻게 접히는가
   */
  async analyze(dump: string, mapping: LevelMapping = DEFAULT_LEVEL_MAPPING): Promise<AnalyzeResult> {
    // 설치 전에는 users 테이블이 없다. 이전 도구를 먼저 실행하는 사람이 있으므로
    // SQL 오류를 그대로 던지지 않고 무엇을 해야 하는지 알려준다.
    if (!(await this.tableExists("users"))) {
      throw new BadRequestException(
        "사이트를 먼저 설치해주세요. 이전은 설치가 끝난 Brick 에 데이터를 넣는 작업입니다.",
      );
    }

    const tables = parseTables(dump);
    if (!tables.size) {
      throw new BadRequestException(
        "덤프에서 CREATE TABLE 을 찾지 못했습니다. mysqldump 로 만든 SQL 파일인지 확인해주세요.",
      );
    }
    const prefix = detectPrefix(tables);
    if (!tables.has(`${prefix}member`)) {
      throw new BadRequestException(
        "그누보드 회원 테이블(member)을 찾지 못했습니다. 그누보드5 덤프가 맞는지 확인해주세요.",
      );
    }

    const skipped: string[] = [];
    const warnings: string[] = [];

    // ── 회원 ──
    const levelCounts = new Map<number, number>();
    let total = 0;
    let withEmail = 0;
    const emails = new Map<string, number>();
    for (const row of readRows(dump, `${prefix}member`, tables)) {
      total += 1;
      const level = Number(row.mb_level ?? 1) || 1;
      levelCounts.set(level, (levelCounts.get(level) ?? 0) + 1);
      const raw = String(row.mb_email ?? "").trim().toLowerCase();
      if (raw && /^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(raw)) {
        withEmail += 1;
        emails.set(raw, (emails.get(raw) ?? 0) + 1);
      }
      if (!wrapLegacyHash(String(row.mb_password ?? ""))) {
        // 개수만 세고 목록은 만들지 않는다 — 회원 아이디 목록이 화면에 뜰 이유가 없다
      }
    }

    // 덤프 안에서 겹치는 이메일 + 이미 Brick 에 있는 이메일
    const dupInDump = [...emails.entries()].filter(([, n]) => n > 1).map(([e]) => e);
    const existing = await this.findExistingEmails([...emails.keys()]);
    const conflicts = [...new Set([...dupInDump, ...existing])].slice(0, 50);

    const unknownHash = [...readRows(dump, `${prefix}member`, tables)].filter(
      (r) => !wrapLegacyHash(String(r.mb_password ?? "")),
    ).length;
    if (unknownHash > 0) {
      warnings.push(
        `회원 ${unknownHash}명은 비밀번호 형식을 알 수 없어 비밀번호 로그인이 막힙니다. ` +
          `비밀번호 재설정 메일로 안내해야 합니다.`,
      );
    }
    if (existing.length) {
      warnings.push(
        `이미 Brick 에 있는 이메일 ${existing.length}건은 건너뜁니다. ` +
          `같은 사람이면 이전 후 수동으로 연결해야 합니다.`,
      );
    }
    if (dupInDump.length) {
      warnings.push(
        `덤프 안에서 이메일이 겹치는 회원이 ${dupInDump.length}건 있습니다 ` +
          `(그누보드는 이메일 중복을 허용합니다). 첫 번째만 이전됩니다.`,
      );
    }

    // ── 게시판 ──
    const boards: AnalyzeResult["boards"] = [];
    if (tables.has(`${prefix}board`)) {
      for (const row of readRows(dump, `${prefix}board`, tables)) {
        const table = String(row.bo_table ?? "");
        if (!table) continue;
        const writeTable = `${prefix}write_${table}`;
        const hasData = tables.has(writeTable);
        let posts = 0;
        let comments = 0;
        if (hasData) {
          for (const w of readRows(dump, writeTable, tables)) {
            if (Number(w.wr_is_comment ?? 0) === 1) comments += 1;
            else posts += 1;
          }
        }
        boards.push({
          table,
          slug: normalizeSlug(table),
          title: String(row.bo_subject ?? table),
          posts,
          comments,
          readRole: boardLevelToRole(Number(row.bo_read_level ?? 1) || 1, mapping),
          writeRole: boardLevelToRole(Number(row.bo_write_level ?? 2) || 2, mapping),
          hasData,
        });
      }
      const missing = boards.filter((b) => !b.hasData);
      if (missing.length) {
        warnings.push(
          `게시판 ${missing.length}개는 글 테이블이 덤프에 없습니다 ` +
            `(${missing.slice(0, 3).map((b) => b.table).join(", ")}). 게시판만 만들어집니다.`,
        );
      }
    } else {
      warnings.push("게시판 테이블(board)이 없어 게시판을 옮기지 않습니다.");
    }

    // ── 포인트 ──
    let pointMembers = 0;
    let pointTotal = 0;
    if (tables.has(`${prefix}point`)) {
      const perMember = new Map<string, number>();
      for (const row of readRows(dump, `${prefix}point`, tables)) {
        const id = String(row.mb_id ?? "");
        const amount = Number(row.po_point ?? 0) || 0;
        perMember.set(id, (perMember.get(id) ?? 0) + amount);
      }
      for (const [, v] of perMember) {
        if (v > 0) {
          pointMembers += 1;
          pointTotal += v;
        }
      }
      if (!this.plugins.dataErasers.some((e) => e.plugin === "brick-point")) {
        warnings.push(
          "포인트 플러그인이 활성화되지 않아 포인트를 옮길 수 없습니다. " +
            "관리자 → 플러그인에서 brick-point 를 켜고 다시 시도해주세요.",
        );
      }
    }

    // ── 영카트 (쇼핑몰) ──
    let shop: AnalyzeResult["shop"] = null;
    if (hasYoungcart(tables, prefix)) {
      const productStatus: Record<string, number> = { selling: 0, soldout: 0, hidden: 0 };
      let products = 0;
      for (const row of readRows(dump, `${prefix}${YC_TABLES.item}`, tables)) {
        products += 1;
        const st = itemStatus(row as never);
        productStatus[st] = (productStatus[st] ?? 0) + 1;
      }

      let categories = 0;
      if (tables.has(`${prefix}${YC_TABLES.category}`)) {
        for (const _ of readRows(dump, `${prefix}${YC_TABLES.category}`, tables)) categories += 1;
      }

      let options = 0;
      if (tables.has(`${prefix}${YC_TABLES.itemOption}`)) {
        for (const row of readRows(dump, `${prefix}${YC_TABLES.itemOption}`, tables)) {
          if (parseItemOption(row as never)) options += 1;
        }
      }

      const statusCounts = new Map<string, { to: string; count: number }>();
      let orders = 0;
      let revenue = 0;
      for (const row of readRows(dump, `${prefix}${YC_TABLES.order}`, tables)) {
        orders += 1;
        const raw = String(row.od_status ?? "").trim() || "(없음)";
        const mapped = orderStatus(row.od_status);
        const entry = statusCounts.get(raw) ?? { to: mapped.status, count: 0 };
        entry.count += 1;
        statusCounts.set(raw, entry);
        // 취소·반품은 매출에서 뺀다 — 부풀린 숫자를 보여주면 리허설의 의미가 없다
        if (mapped.status !== "cancelled" && mapped.status !== "refunded") {
          revenue += Math.max(0, Math.floor(Number(row.od_receipt_price ?? 0)) || 0);
        }
      }

      let orderItems = 0;
      // 옮기지 않는 영카트 표(쿠폰 · 장바구니)는 아래 "옮기지 않는 것" 한 곳에서 알린다 — 예전에는 여기서도 알려 두 번 나왔다
      if (tables.has(`${prefix}${YC_TABLES.cart}`)) {
        for (const row of readRows(dump, `${prefix}${YC_TABLES.cart}`, tables)) {
          // 영카트는 장바구니와 주문 항목을 같은 테이블에 둔다.
          // od_id 가 있으면 주문된 것이고, 없으면 아직 장바구니다(옮기지 않는다).
          if (String(row.od_id ?? "").trim()) orderItems += 1;
        }
      }

      const countRows = (name: string): number => {
        if (!tables.has(`${prefix}${name}`)) return 0;
        let n = 0;
        for (const _ of readRows(dump, `${prefix}${name}`, tables)) n += 1;
        return n;
      };
      shop = {
        categories,
        products,
        productStatus,
        options,
        orders,
        orderItems,
        reviews: countRows(YC_TABLES.itemUse),
        inquiries: countRows(YC_TABLES.itemQa),
        events: countRows("shop_event"),
        coupons: countRows("shop_coupon"),
        orderStatus: [...statusCounts.entries()]
          .map(([from, v]) => ({ from, to: v.to, count: v.count }))
          .sort((a, b) => b.count - a.count),
        revenue,
      };

      if (!(await this.tableExists("shop_products"))) {
        warnings.push(
          "쇼핑몰 플러그인이 활성화되지 않아 상품·주문을 옮길 수 없습니다. " +
            "관리자 → 플러그인에서 brick-shop 을 켜고 다시 시도해주세요.",
        );
      }
      const unknown = shop.orderStatus.filter((s) => s.to === "pending" && s.from !== "주문");
      if (unknown.length) {
        warnings.push(
          `알 수 없는 주문 상태 ${unknown.map((u) => `${u.from}(${u.count}건)`).join(", ")}는 ` +
            `'입금대기'로 옮겨집니다. 임의로 '완료'로 보면 배송하지 않은 주문이 완료되고 ` +
            `매출 통계가 부풀려집니다.`,
        );
      }
      warnings.push(
        "상품 이미지 파일은 DB에 없습니다. 옛 서버의 data/item/ 을 uploads/item/ 으로 " +
          "복사해야 이미지가 보입니다 — 주소는 자동으로 바꿔 두었습니다 (docs/migrate-gnuboard.md).",
      );
    }

    /*
     * 첨부파일은 기록만 옮길 수 있다 — 파일 내용은 DB 에 없다.
     * 이 말을 안 하면 운영자는 목록에 보이는 파일이 왜 안 열리는지 알 수 없다.
     */
    if (tables.has(`${prefix}board_file`)) {
      warnings.push(
        "게시글 첨부파일은 DB에 기록만 있습니다. 옛 서버의 data/file/ 을 uploads/ 로 " +
          "복사해야 실제로 내려받을 수 있습니다 (docs/migrate-gnuboard.md).",
      );
    }

    // ── 옮기지 않는 것 ──
    // 있는데 안 옮기는 것을 명시한다. 없다고 착각하고 나중에 발견하는 것이 최악이다.
    const skipCandidates: Array<[string, string]> = [
      ["memo", "쪽지 — 사적 대화이고 이전 후 맥락이 없다"],
      // Brick 에도 설문조사가 있지만 옮기지 않는다 — 지난 설문의 표는 그 시점의
      // 여론 기록이고, 새 사이트에서 이어서 투표받을 대상이 아니다.
      // 진행 중인 설문이 있으면 관리자에서 새로 만드는 것이 맞다.
      ["poll", "설문조사 — 지난 표는 그 시점의 기록이라 이어받을 대상이 아닙니다"],
      ["popular", "인기검색어"],
      ["group_member", "그룹 접근 회원 — 그누보드는 회원을 하나씩 지정하지만 Brick 의 그룹 권한은 등급으로 정합니다"],
      ["auth", "관리 권한 — 그누보드는 메뉴마다 권한을 주지만 Brick 은 역할(관리자·운영자)로 정합니다"],
      ["config", "기본 설정 — 값의 뜻이 서로 달라 옮기면 틀린 설정이 됩니다 (사업자정보·가입 레벨·추천인 사용만 가져옵니다)"],
      ["mail", "회원 메일 발송 이력 — 지난 발송 기록이고 이어받을 대상이 아닙니다"],
      ["visit", "방문 기록 — IP 원문이 들어 있어 옮기지 않는다"],
      ["login", "접속 기록"],
      ["autosave", "자동저장"],
    ];
    for (const [name, why] of skipCandidates) {
      if (tables.has(`${prefix}${name}`)) skipped.push(`${prefix}${name} — ${why}`);
    }
    // 영카트가 있어도 옮기지 않는 것들
    if (shop) {
      // 상품 후기 · 상품 문의는 옮긴다 (importItemReviews) — 예전에는 여기서 "옮기지 않는다" 고 알렸다
      // 주문 금액 · 상품 · 분류 쿠폰은 옮긴다 (importCoupons) — 배송비 쿠폰만 Brick 에 같은 것이 없다
      if (tables.has(`${prefix}shop_coupon`)) {
        let ship = 0;
        for (const row of readRows(dump, `${prefix}shop_coupon`, tables)) if (Number(row.cp_method) === 3) ship += 1;
        if (ship) {
          skipped.push(
            `${prefix}shop_coupon 중 배송비 쿠폰 ${ship}개 — Brick 쿠폰은 상품 금액에서 깎습니다(주문 금액 · 상품 · 분류 쿠폰은 옮깁니다)`,
          );
        }
      }
      // 기획전(shop_event)과 유형별 진열(it_type1~5)은 Brick 기획전으로 옮긴다 (importShopEvents)
      if (tables.has(`${prefix}${YC_TABLES.cart}`)) {
        skipped.push(`${prefix}${YC_TABLES.cart} 중 주문되지 않은 장바구니 — 옮길 의미가 없습니다`);
      }
    }

    return {
      prefix,
      tableCount: tables.size,
      members: { total, withEmail, withoutEmail: total - withEmail, conflicts },
      levels: [...levelCounts.entries()]
        .sort((a, b) => b[0] - a[0])
        .map(([level, count]) => ({ level, count, role: levelToRole(level, mapping) })),
      boards,
      points: { members: pointMembers, total: pointTotal },
      shop,
      skipped,
      warnings,
    };
  }

  /**
   * 실제 이전.
   *
   * 트랜잭션 하나로 감싸지 않는다. 십만 건을 한 트랜잭션에 넣으면 WAL 이 부풀고
   * 실패 시 롤백에 그만큼 시간이 걸린다. 대신 **단계별로 멱등**하게 만든다 —
   * 이미 있는 회원·게시판은 건너뛰므로 다시 실행해도 중복이 생기지 않는다.
   */
  async run(dump: string, plan: MigratePlan): Promise<RunResult> {
    if (!(await this.tableExists("users"))) {
      throw new BadRequestException(
        "사이트를 먼저 설치해주세요. 이전은 설치가 끝난 Brick 에 데이터를 넣는 작업입니다.",
      );
    }
    const started = Date.now();
    const tables = parseTables(dump);
    const prefix = plan.prefix || detectPrefix(tables);
    if (!tables.has(`${prefix}member`)) {
      throw new BadRequestException("회원 테이블을 찾지 못했습니다.");
    }

    const warnings: string[] = [];
    const result: RunResult = {
      members: { created: 0, skipped: 0 },
      boards: { created: 0, skipped: 0 },
      posts: { created: 0, skipped: 0 },
      comments: { created: 0 },
      legacyUrls: 0,
      menu: { created: 0 },
      attachments: { created: 0 },
      groups: { created: 0 },
      contents: { created: 0 },
      votes: { created: 0 },
      scraps: { created: 0 },
      faqs: { categories: 0, created: 0 },
      tickets: { created: 0, replies: 0 },
      passes: { created: 0 },
      wishlist: { created: 0 },
      itemReviews: { created: 0, verified: 0 },
      itemInquiries: { created: 0 },
      collections: { created: 0, items: 0 },
      coupons: { created: 0, issued: 0 },
      points: { granted: 0, total: 0 },
      shop: { categories: 0, products: 0, options: 0, orders: 0, orderItems: 0, skipped: 0 },
      warnings,
      durationMs: 0,
    };

    /** 그누보드 회원 아이디 → Brick uuid. 게시글 작성자를 연결하는 데 쓴다 */
    const memberMap = new Map<string, string>();

    if (plan.members) {
      await this.importMembers(dump, tables, prefix, plan, memberMap, result, warnings);
    }

    /*
     * 게시판 그룹을 먼저 만든다 — 게시판이 `gr_id` 로 여기를 가리킨다.
     * 그룹이 없으면 옮긴 사이트의 게시판이 전부 한 덩어리로 평평해진다.
     */
    const groupMap = new Map<string, string>();
    if (tables.has(`${prefix}group`)) {
      await this.importGroups(dump, tables, prefix, groupMap, result, warnings);
    }

    if (tables.has(`${prefix}board`)) {
      await this.importBoards(dump, tables, prefix, plan, memberMap, result, warnings, groupMap);
      if (result.boards.created + result.boards.skipped > 0) await this.ensureRouterPage("board", warnings);
    }

    /*
     * 내용관리 — 그누보드의 `g5_content` 는 회사소개·이용안내 같은 **정적 페이지**다.
     * 우리 페이지와 같은 것인데 옮기지 않아서, 이전한 사이트는 회사소개가
     * 통째로 사라진 채 시작했다(그리고 사라졌다는 말도 없었다).
     */
    if (tables.has(`${prefix}content`)) {
      await this.importContents(dump, tables, prefix, result, warnings);
    }

    // FAQ — 예전에는 "분류 구조가 달라 수동 이전을 권한다" 며 버렸다. 구조는 같다(분류 하나 → 질문 여럿)
    if (tables.has(`${prefix}faq`)) {
      await this.importFaqs(dump, tables, prefix, result, warnings);
    }

    // 1:1 문의 — 옮기지 않으면 아직 답하지 않은 문의가 이전한 날 사라진다(손님은 답을 기다리고 있다)
    if (tables.has(`${prefix}qa_content`)) {
      await this.importTickets(dump, tables, prefix, memberMap, result, warnings);
    }

    /*
     * 기본설정(`g5_config`)에서 **사업자정보만** 가져온다.
     *
     * 나머지 설정(회원가입 정책·스킨·메일 서버)은 뜻이 서로 달라 옮기면 오히려
     * 틀린 값이 들어간다. 그런데 사업자정보는 다르다 — 전자상거래법 제13조가
     * 초기 화면에 표시하라고 정한 항목이고, 우리에게 **같은 자리**가 있으며,
     * 비어 있으면 대시보드가 경고하는 값이다. 옛 사이트에 이미 적혀 있는 것을
     * 두고 운영자에게 다시 치라고 할 이유가 없다.
     */
    if (tables.has(`${prefix}config`)) {
      await this.importBusinessInfo(dump, tables, prefix, warnings);
      await this.importRegisterLevel(dump, tables, prefix, warnings);
      await this.importReferralConfig(dump, tables, prefix, warnings);
    }

    if (plan.points && tables.has(`${prefix}point`)) {
      await this.importPoints(dump, tables, prefix, memberMap, result, warnings);
    }

    if (plan.shop !== false && hasYoungcart(tables, prefix)) {
      await this.importShop(dump, tables, prefix, memberMap, result, warnings, plan);
    }

    /*
     * 옛 사이트의 대표 주소 — 즐겨찾기 · 외부 링크가 가장 많이 가리키는 곳이다. 무엇이든 옮긴 사이트에만 둔다
     * (대응표에 있을 때만 이어지므로, 그누보드에서 오지 않은 사이트에는 아무 영향이 없다).
     */
    await this.saveLegacyUrls(
      [
        [legacyKey.path("index.php"), "/", null],
        [legacyKey.path("bbs/login.php"), "/login", null],
        [legacyKey.path("bbs/register.php"), "/register", null],
        [legacyKey.path("bbs/search.php"), "/search", null],
      ],
      result,
    );
    // 메뉴 — 옛 주소를 가리키므로 대응표를 다 채운 뒤에 옮긴다
    if (tables.has(`${prefix}menu`)) {
      await this.importMenu(dump, tables, prefix, plan, result, warnings);
    }
    // 손님 화면 캐시를 비운다 — 옮긴 메뉴 · 라우팅 페이지 · 옛 주소 이동이 바로 보이게
    await this.cache?.invalidateTag("pages").catch(() => undefined);

    if (result.legacyUrls) {
      warnings.push(
        `옛 주소 ${result.legacyUrls}개를 새 주소로 이었습니다 — 검색엔진 · 외부 링크로 옛 주소(/bbs/board.php?bo_table=…)에 ` +
          "들어온 손님은 새 주소로 옮겨 갑니다(301). 옛 도메인을 이 사이트로 연결해야 동작합니다.",
      );
    }

    result.durationMs = Date.now() - started;
    this.log.log(
      `이전 완료: 회원 ${result.members.created} · 게시판 ${result.boards.created} · ` +
        `글 ${result.posts.created} · 댓글 ${result.comments.created} · ` +
        `상품 ${result.shop.products} · 주문 ${result.shop.orders} (${result.durationMs}ms)`,
    );
    return result;
  }

  /* ── 회원 ────────────────────────────────────────── */

  private async importMembers(
    dump: string,
    tables: Map<string, DumpTable>,
    prefix: string,
    plan: MigratePlan,
    memberMap: Map<string, string>,
    result: RunResult,
    warnings: string[],
  ): Promise<void> {
    const seenEmails = new Set<string>();
    let batch: Array<Record<string, unknown>> = [];
    let noHash = 0;
    let blocked = 0;
    let optedIn = 0;

    const flush = async () => {
      if (!batch.length) return;
      // 이메일 충돌은 개별 행에서만 실패해야 한다. 배치 하나가 통째로 실패하면
      // 멀쩡한 999건이 함께 버려진다 — ON CONFLICT 로 건너뛴다.
      for (const m of batch) {
        try {
          await this.db.execute(sql`
            INSERT INTO users
              (id, email, password_hash, display_name, role, level, is_active,
               age_confirmed, marketing_opt_in, profile_intro, profile_public, signature,
               admin_memo, birth_month, birth_day, created_at, updated_at)
            VALUES
              (${m.id}, ${m.email}, ${m.passwordHash}, ${m.displayName}, ${m.role}, ${m.level},
               ${m.isActive}, true, ${m.marketingOptIn}, ${m.profileIntro}, ${m.profilePublic}, ${m.signature},
               ${m.adminMemo}, ${m.birthMonth}, ${m.birthDay}, ${m.createdAt}, now())
            ON CONFLICT (email) DO NOTHING
          `);
          const { rows } = await this.db.execute(sql`
            SELECT id FROM users WHERE email = ${m.email} LIMIT 1
          `);
          const id = rows[0] ? String(rows[0].id) : null;
          if (id === String(m.id)) result.members.created += 1;
          else result.members.skipped += 1;
          if (id) memberMap.set(String(m.gnuId), id);
        } catch (err) {
          result.members.skipped += 1;
          this.log.warn(`회원 이전 실패 (${String(m.gnuId)}): ${String(err)}`);
        }
      }
      batch = [];
    };

    /** 추천인(mb_recommend — 추천한 사람의 mb_id). 회원을 다 넣은 뒤에 잇는다(추천인이 뒤에 나올 수 있다) */
    const referrals: Array<[string, string]> = [];

    for (const row of readRows(dump, `${prefix}member`, tables)) {
      const gnuId = String(row.mb_id ?? "").trim();
      if (!gnuId) continue;

      const email = normalizeEmail(row.mb_email, gnuId);
      // 덤프 안에서 겹치면 첫 번째만 — 그누보드는 이메일 중복을 허용한다
      if (seenEmails.has(email)) {
        result.members.skipped += 1;
        continue;
      }
      seenEmails.add(email);

      const legacy = wrapLegacyHash(String(row.mb_password ?? ""));
      if (!legacy) noHash += 1;
      const left = Boolean(String(row.mb_leave_date ?? "").trim());
      const intercepted = isIntercepted(row.mb_intercept_date);
      if (intercepted && !left) blocked += 1;
      // 메일 수신 동의(mb_mailling) — 회원이 같은 사이트에서 고른 것이다. 옮기지 않으면 소식지를 받던 사람이 모두 거부로 바뀐다
      const marketingOptIn = !left && Number(row.mb_mailling ?? 0) === 1;
      if (marketingOptIn) optedIn += 1;
      const birth = parseBirth(row.mb_birth);

      batch.push({
        id: uuidv7(),
        gnuId,
        email,
        // 형식을 모르는 해시는 쓸 수 없는 값으로 둔다 — 임의로 추측해 검증하면
        // 잘못된 비밀번호를 통과시킬 수 있다. 재설정 메일로 안내해야 한다.
        passwordHash: legacy ?? `unusable:${uuidv7()}`,
        displayName: String(row.mb_nick ?? row.mb_name ?? gnuId).slice(0, 100),
        role: levelToRole(Number(row.mb_level ?? 1) || 1, plan.levelMapping),
        // 회원 레벨도 그대로 — 역할로만 옮기면 레벨 2 와 7 이 같은 "회원" 이 되어 레벨로 닫은 게시판이 열린다
        level: Math.min(10, Math.max(1, Math.floor(Number(row.mb_level ?? 2)) || 2)),
        // 그누보드의 mb_leave_date 가 있으면 탈퇴한 회원이고, mb_intercept_date 가 있으면 운영자가 접근을 막은 회원이다.
        // 차단을 옮기지 않으면 막아 둔 사람이 이전한 날부터 다시 로그인한다
        isActive: !left && !intercepted,
        marketingOptIn,
        adminMemo: cleanMemo(row.mb_memo),
        birthMonth: birth?.month ?? null,
        birthDay: birth?.day ?? null,
        /*
         * 자기소개(mb_profile)와 정보 공개(mb_open). 정보를 닫아 둔 회원을 이전하며 열면 그 사람이 감춘 것이 드러난다 —
         * mb_open 이 0 이면 닫힌 채로 옮긴다. 칸이 없는 덤프(오래된 그누보드)는 공개(Brick 기본)로 둔다.
         */
        profileIntro: cleanIntro(row.mb_profile),
        profilePublic: row.mb_open === undefined || row.mb_open === null ? true : Number(row.mb_open) !== 0,
        // 서명(mb_signature) — 그누보드는 서명에 HTML 을 허용한다. Brick 서명은 평문이라 줄바꿈 태그는 줄로, 나머지 태그는 벗긴다
        signature: cleanSignature(row.mb_signature),
        createdAt: parseGnuDate(row.mb_datetime) ?? new Date(),
      });

      const recommender = String(row.mb_recommend ?? "").trim();
      if (recommender && recommender !== gnuId) referrals.push([gnuId, recommender]);

      if (batch.length >= BATCH) await flush();
    }
    await flush();

    /*
     * 추천인 잇기 — 옮기지 않으면 "누가 누구를 데려왔나" 가 이전한 날 사라진다(추천 수로 이벤트를 하는 사이트가 있다).
     * 이미 추천인이 적힌 회원은 덮지 않는다. 추천인이 옮겨지지 않았으면(탈퇴·빠짐) 잇지 못한 수를 알린다.
     */
    if (referrals.length && (await this.columnsExist("users", ["referred_by"]))) {
      let linked = 0;
      let missing = 0;
      for (const [gnuId, recommender] of referrals) {
        const userId = memberMap.get(gnuId);
        const referrerId = memberMap.get(recommender);
        if (!userId) continue;
        if (!referrerId || referrerId === userId) { missing += 1; continue; }
        const { rows } = await this.db.execute(sql`
          UPDATE users SET referred_by = ${referrerId}::uuid
          WHERE id = ${userId}::uuid AND referred_by IS NULL
          RETURNING id
        `);
        linked += rows.length;
      }
      if (linked) warnings.push(`추천인을 ${linked}명 이었습니다(그누보드 mb_recommend).`);
      if (missing) warnings.push(`추천인 ${missing}명은 옮겨지지 않은 회원(탈퇴·빠짐)이라 잇지 못했습니다.`);
    }

    if (blocked) {
      warnings.push(`그누보드에서 접근 차단돼 있던 회원 ${blocked}명은 정지 상태로 옮겼습니다(mb_intercept_date) — 관리자 → 회원에서 풀 수 있습니다.`);
    }
    if (optedIn) {
      warnings.push(`메일 수신에 동의했던 회원 ${optedIn}명은 광고 수신 동의를 그대로 옮겼습니다(mb_mailling). 그누보드에는 동의한 날짜가 없어 Brick 에도 남지 않습니다.`);
    }
    if (noHash > 0) {
      warnings.push(
        `회원 ${noHash}명은 비밀번호 형식을 알 수 없어 비밀번호 로그인이 막혔습니다. ` +
          `비밀번호 재설정을 안내해주세요.`,
      );
    }
  }

  /* ── 게시판 · 게시글 ─────────────────────────────── */

  private async importBoards(
    dump: string,
    tables: Map<string, DumpTable>,
    prefix: string,
    plan: MigratePlan,
    memberMap: Map<string, string>,
    result: RunResult,
    warnings: string[],
    groupMap: Map<string, string>,
  ): Promise<void> {
    // 게시판 플러그인이 없으면 게시판을 만들 수 없다
    const hasBoard = await this.tableExists("board_boards");
    if (!hasBoard) {
      warnings.push(
        "게시판 플러그인이 활성화되지 않아 게시판을 옮기지 않았습니다. " +
          "관리자 → 플러그인에서 brick-board 를 켜고 다시 실행해주세요.",
      );
      return;
    }

    /*
     * 게시판 관리자 — 그누보드는 게시판마다 bo_admin(회원 아이디 하나), 그룹마다 gr_admin 을 둔다. 옮기지 않으면
     * 그 사람들은 이전한 날부터 자기 게시판을 관리하지 못한다(운영자 레벨이 아니면 일반 회원이 되므로).
     * 그룹 관리자는 그 그룹의 모든 게시판의 관리자가 된다. 옮기지 않은 회원(탈퇴·빠짐)은 알려 준다.
     */
    const canModerate = await this.tableExists("board_moderators");
    const canLimitChanges = await this.columnsExist("board_boards", ["count_delete", "count_modify"]);
    let limitsDropped = false;
    // 글자 수 한도(bo_write_min·max · bo_comment_min·max) — "가입인사는 20자 이상" 같은 운영이 이전 뒤에도 남게
    const canLimitLength = await this.columnsExist("board_boards", ["write_min", "write_max", "comment_min", "comment_max"]);
    let lengthsDropped = false;
    /*
     * 글 읽기 · 첨부 내려받기 포인트(bo_read_point · bo_download_point) — 그누보드는 음수가 차감, 양수가 적립이다.
     * Brick 은 차감만 둔다(읽기를 적립하면 새로고침으로 쌓인다): 음수는 그 크기로 옮기고 양수는 옮기지 않고 알린다.
     */
    const canCharge = await this.columnsExist("board_boards", ["read_point", "download_point"]);
    /*
     * 글쓰기 · 댓글 적립(bo_write_point · bo_comment_point) — 그누보드는 게시판마다 값을 갖는다. 옮기지 않으면 모든 게시판이
     * 사이트 공통 값으로 적립해, 적립하지 않던 잡담 게시판이 적립을 시작한다. 음수(글쓰기에 포인트를 쓰게 하던 게시판)는
     * 적립으로 뒤집히지 않게 0(적립 없음)으로 옮기고 알린다 — Brick 은 글쓰기 차감을 두지 않는다.
     */
    const canEarn = await this.columnsExist("board_boards", ["write_point", "comment_point"]);
    const canSign = await this.columnsExist("board_boards", ["use_signature"]);
    /*
     * 게시판 레벨(bo_read_level 등) — 역할로 바꾸면 3~(운영자 레벨-1) 이 모두 "회원" 이 된다. "레벨 3 이상만 자료실" 이
     * 이전 뒤 모든 회원에게 열리지 않게, 회원 권한이 된 행동에 그 레벨을 함께 남긴다(2 는 가입한 회원 모두라 남기지 않는다).
     */
    const canLevel = await this.columnsExist("board_boards", ["read_level", "write_level", "comment_level", "download_level"]);
    const levelsDropped: string[] = [];
    const writeChargeBoards: string[] = [];
    let chargesDropped = false;
    const rewardsDropped: string[] = [];
    const cost = (v: unknown) => Math.min(1_000_000, Math.max(0, -Math.floor(Number(v ?? 0) || 0)));
    const groupAdmins = new Map<string, string>();
    for (const g of readRows(dump, `${prefix}group`, tables)) {
      const admin = String(g.gr_admin ?? "").trim();
      if (admin) groupAdmins.set(String(g.gr_id ?? "").trim(), admin);
    }
    let moderatorsSet = 0;
    const moderatorsMissing = new Set<string>();

    for (const row of readRows(dump, `${prefix}board`, tables)) {
      const table = String(row.bo_table ?? "");
      if (!table) continue;
      if (plan.boards.length && !plan.boards.includes(table)) continue;

      const slug = normalizeSlug(table);
      const { rows: existing } = await this.db.execute(sql`
        SELECT id FROM board_boards WHERE slug = ${slug} LIMIT 1
      `);
      let boardId: string;
      const boardExisted = Boolean(existing[0]);
      if (existing[0]) {
        // 멱등: 이미 있으면 그 게시판에 글만 채운다
        boardId = String(existing[0].id);
        result.boards.skipped += 1;
      } else {
        boardId = uuidv7();
        /*
         * 여분 필드 — 그누보드는 칸 이름을 bo_1_subj ~ bo_10_subj 에, 값을 글의
         * wr_1 ~ wr_10 에 둔다. 연락처·지역·학번처럼 **실제 내용**이 거기 들어
         * 있는 사이트가 많은데, 예전에는 이 이전에서 통째로 버려졌다 — 글은
         * 옮겨지고 그 옆의 값만 소리 없이 사라졌다.
         *
         * (설명을 sql 템플릿 **밖에** 둔다: 리터럴 안의 백틱 하나가 리터럴을 닫는다)
         */
        await this.db.execute(sql`
          INSERT INTO board_boards
            (id, slug, title, description, read_role, write_role, comment_role, download_role,
             page_size, allow_reply, allow_secret, allow_upload, extra_fields, group_id,
             is_visible, created_at)
          VALUES
            (${boardId}, ${slug}, ${String(row.bo_subject ?? table).slice(0, 200)},
             ${String(row.bo_content_head ?? "").slice(0, 1000) || null},
             ${boardLevelToRole(Number(row.bo_read_level ?? 1) || 1, plan.levelMapping)},
             ${boardLevelToRole(Number(row.bo_write_level ?? 2) || 2, plan.levelMapping)},
             ${boardLevelToRole(Number(row.bo_comment_level ?? 2) || 2, plan.levelMapping)},
             ${boardLevelToRole(Number(row.bo_download_level ?? 2) || 2, plan.levelMapping)},
             ${Math.min(100, Math.max(5, Number(row.bo_page_rows ?? 20) || 20))},
             ${Number(row.bo_use_reply ?? 1) !== 0},
             ${Number(row.bo_use_secret ?? 0) !== 0},
             ${Number(row.bo_upload_count ?? 0) > 0},
             ${JSON.stringify(gnuExtraFields(row))}::jsonb,
             ${groupMap.get(String(row.gr_id ?? "")) ?? null}::uuid,
             true, now())
        `);
        // 댓글 달린 글의 삭제·수정 한도(bo_count_delete · bo_count_modify) — 게시판 플러그인이 그 칸을 가졌을 때만
        if (!canLimitChanges && (Number(row.bo_count_delete ?? 0) > 0 || Number(row.bo_count_modify ?? 0) > 0)) limitsDropped = true;
        if (canLimitChanges) {
          const lim = (v: unknown) => Math.min(MAX_CHANGE_LIMIT, Math.max(0, Math.floor(Number(v ?? 0)) || 0));
          await this.db.execute(sql`
            UPDATE board_boards SET count_delete = ${lim(row.bo_count_delete)}, count_modify = ${lim(row.bo_count_modify)}
            WHERE id = ${boardId}::uuid
          `);
        }
        {
          const len = (v: unknown, max: number) => Math.min(max, Math.max(0, Math.floor(Number(v ?? 0)) || 0));
          const lengths = {
            writeMin: len(row.bo_write_min, 100_000), writeMax: len(row.bo_write_max, 100_000),
            commentMin: len(row.bo_comment_min, 5000), commentMax: len(row.bo_comment_max, 5000),
          };
          // 최소가 최대보다 큰 설정(그누보드는 받아 준다)은 아무도 못 쓰는 게시판이 되므로 최대를 버린다
          if (lengths.writeMax > 0 && lengths.writeMin > lengths.writeMax) lengths.writeMax = 0;
          if (lengths.commentMax > 0 && lengths.commentMin > lengths.commentMax) lengths.commentMax = 0;
          if (canLimitLength) {
            await this.db.execute(sql`
              UPDATE board_boards SET write_min = ${lengths.writeMin}, write_max = ${lengths.writeMax},
                comment_min = ${lengths.commentMin}, comment_max = ${lengths.commentMax}
              WHERE id = ${boardId}::uuid
            `);
          } else if (Object.values(lengths).some((x) => x > 0)) {
            lengthsDropped = true;
          }
        }
        {
          const lv = (v: unknown, fallback: number) => Math.min(10, Math.max(1, Math.floor(Number(v ?? fallback)) || fallback));
          const memberLevel = (v: unknown, fallback: number): number | null => {
            const n = lv(v, fallback);
            return boardLevelToRole(n, plan.levelMapping) === "member" && n > 2 ? n : null;
          };
          const levels = {
            read: memberLevel(row.bo_read_level, 1), write: memberLevel(row.bo_write_level, 2),
            comment: memberLevel(row.bo_comment_level, 2), download: memberLevel(row.bo_download_level, 2),
          };
          if (canLevel) {
            await this.db.execute(sql`
              UPDATE board_boards SET read_level = ${levels.read}, write_level = ${levels.write},
                comment_level = ${levels.comment}, download_level = ${levels.download}
              WHERE id = ${boardId}::uuid
            `);
          } else if (Object.values(levels).some((x) => x !== null)) {
            levelsDropped.push(table);
          }
        }
        // 서명 보이기(bo_use_signature) — 켜 둔 게시판은 이전 뒤에도 글 아래에 서명이 붙는다
        if (canSign && Number(row.bo_use_signature ?? 0) === 1) {
          await this.db.execute(sql`UPDATE board_boards SET use_signature = true WHERE id = ${boardId}::uuid`);
        }
        if (canEarn) {
          const earn = (v: unknown) => Math.min(1_000_000, Math.max(0, Math.floor(Number(v ?? 0) || 0)));
          if (Number(row.bo_write_point ?? 0) < 0 || Number(row.bo_comment_point ?? 0) < 0) writeChargeBoards.push(table);
          await this.db.execute(sql`
            UPDATE board_boards SET write_point = ${earn(row.bo_write_point)}, comment_point = ${earn(row.bo_comment_point)}
            WHERE id = ${boardId}::uuid
          `);
        }
        const readCost = cost(row.bo_read_point);
        const downloadCost = cost(row.bo_download_point);
        if (Number(row.bo_read_point ?? 0) > 0 || Number(row.bo_download_point ?? 0) > 0) rewardsDropped.push(table);
        if (canCharge && (readCost || downloadCost)) {
          await this.db.execute(sql`
            UPDATE board_boards SET read_point = ${readCost}, download_point = ${downloadCost} WHERE id = ${boardId}::uuid
          `);
        } else if (readCost || downloadCost) chargesDropped = true;
        result.boards.created += 1;
      }

      if (canModerate) {
        const admins = [String(row.bo_admin ?? "").trim(), groupAdmins.get(String(row.gr_id ?? "").trim()) ?? ""].filter(Boolean);
        for (const gnuId of new Set(admins)) {
          const userId = memberMap.get(gnuId);
          if (!userId) { moderatorsMissing.add(gnuId); continue; }
          const { rows: added } = await this.db.execute(sql`
            INSERT INTO board_moderators (board_id, user_id) VALUES (${boardId}::uuid, ${userId}::uuid)
            ON CONFLICT DO NOTHING RETURNING user_id
          `);
          moderatorsSet += added.length;
        }
      }

      const writeTable = `${prefix}write_${table}`;
      if (tables.has(writeTable)) {
        // 게시판이 정의한 여분 필드만 글에서 가져온다 — 이름 없는 칸의 값은 보여줄 자리가 없다
        await this.importPosts(dump, tables, writeTable, boardId, memberMap, result, plan,
          gnuExtraFields(row).map((f) => f.key), table, prefix, slug, boardExisted);
      }
      // 옛 게시판 주소(`/bbs/board.php?bo_table=free` · 짧은 주소 `/free`) → 새 게시판
      await this.saveLegacyUrls([[legacyKey.board(table), `/board/${encodeURIComponent(slug)}`, null]], result);
    }
    if (chargesDropped) {
      warnings.push("게시판의 글 읽기·내려받기 포인트(bo_read_point·bo_download_point)가 있었지만 게시판 플러그인이 낡아 옮기지 못했습니다 — 플러그인을 업데이트한 뒤 게시판 설정에서 직접 지정하세요.");
    }
    if (levelsDropped.length) {
      warnings.push(
        `게시판 ${levelsDropped.join(", ")} 은 레벨로 권한을 나눴지만 게시판 확장이 오래돼 레벨 요구를 옮기지 못했습니다 — 그 행동은 모든 회원에게 열립니다. 게시판 확장을 올린 뒤 다시 옮기세요.`,
      );
    }
    if (writeChargeBoards.length) {
      warnings.push(
        `게시판 ${writeChargeBoards.join(", ")} 은 글쓰기·댓글에 포인트를 쓰게(차감) 되어 있었습니다 — Brick 은 글쓰기 차감을 두지 않아 그 게시판은 적립 없음(0)으로 옮겼습니다.`,
      );
    }
    if (rewardsDropped.length) {
      warnings.push(
        `게시판 ${rewardsDropped.join(", ")} 은 글 읽기·내려받기에 포인트를 적립하도록 되어 있었습니다 — Brick 은 읽기 적립을 두지 않아(새로고침으로 쌓인다) 옮기지 않았습니다.`,
      );
    }
    if (lengthsDropped) {
      warnings.push("게시판의 글자 수 제한(bo_write_min·max · bo_comment_min·max)이 있었지만 게시판 플러그인이 낡아 옮기지 못했습니다 — 플러그인을 업데이트한 뒤 게시판 설정에서 다시 정하세요.");
    }
    if (limitsDropped) {
      warnings.push("게시판의 '댓글 달린 글 삭제·수정 제한'(bo_count_delete·bo_count_modify)이 있었지만 게시판 플러그인이 낡아 옮기지 못했습니다 — 플러그인을 업데이트한 뒤 게시판 설정에서 직접 지정하세요.");
    }
    if (moderatorsSet) warnings.push(`게시판 관리자 ${moderatorsSet}건을 지정했습니다 (그누보드의 게시판·그룹 관리자).`);
    if (moderatorsMissing.size) {
      warnings.push(
        `게시판 관리자로 지정돼 있었지만 옮긴 회원 중에 없는 아이디가 있어 지정하지 못했습니다: ${[...moderatorsMissing].join(", ")} ` +
          "— 관리자 → 게시판에서 직접 지정하세요.",
      );
    }
  }

  /**
   * 게시글과 댓글.
   *
   * 그누보드는 글과 댓글을 같은 테이블에 둔다(wr_is_comment 로 구분).
   * 댓글은 wr_parent 로 원글을 가리키므로, 원글을 먼저 넣고 id 지도를 만든 뒤
   * 댓글을 넣는다.
   */
  private async importPosts(
    dump: string,
    tables: Map<string, DumpTable>,
    writeTable: string,
    boardId: string,
    memberMap: Map<string, string>,
    result: RunResult,
    plan: MigratePlan,
    /** 이 게시판이 쓰는 여분 필드 키 (f1…) — 없으면 글의 wr_N 도 가져오지 않는다 */
    extraKeys: string[] = [],
    /** 그누보드 쪽 게시판 이름 (첨부파일이 `g5_board_file` 에서 이 이름으로 묶여 있다) */
    boTable = "",
    prefix = "",
    /** 새 게시판 주소 — 옛 글 주소를 이을 곳 */
    boardSlug = "",
    /** 게시판이 이미 있었다 (다시 실행) — 이미 옮긴 글을 다시 넣지 않는다 */
    boardExisted = false,
  ): Promise<void> {
    // 본문의 /data/ 이미지 주소를 /uploads/ 로 — 안 바꾸면 옮긴 사이트의
    // 이미지가 전부 깨진다. 리버스 프록시를 쓰는 운영자만 끈다.
    const fixMedia = (html: string): string =>
      plan.imageRewrite === false ? html : rewriteLegacyMediaUrls(html, plan.oldBaseUrl);
    /** 그누보드 wr_id → Brick uuid (이미 옮겨 둔 글 포함) */
    const postMap = new Map<string, string>();
    /**
     * 이번 실행에서 **새로 넣은** 글. 댓글 · 첨부는 이 글에만 붙인다 — 이미 옮긴 글에는 지난 실행이 붙여 두었다.
     *
     * 예전에는 게시판이 이미 있으면 "그 게시판에 글만 채운다" 며 글을 전부 다시 넣었다. 이전 도구의 경고 여럿이
     * "플러그인을 올린 뒤 다시 옮기세요" 라고 권하는데, 그대로 따르면 모든 글 · 댓글 · 첨부가 두 벌이 됐다.
     */
    const fresh = new Map<string, string>();
    const known = await this.knownPosts(boTable, boardId, boardExisted);
    const urls: Array<[string, string, string | null]> = [];
    const postUrl = (id: string) => `/board/${encodeURIComponent(boardSlug)}/${id}`;

    // 1단계: 원글
    for (const row of readRows(dump, writeTable, tables)) {
      if (Number(row.wr_is_comment ?? 0) === 1) continue;
      const wrId = String(row.wr_id ?? "");
      if (!wrId) continue;

      const parsed = parseGnuDate(row.wr_datetime);
      const title = String(row.wr_subject ?? "(제목 없음)").slice(0, 300);
      const authorName = String(row.wr_name ?? "이름없음").slice(0, 100);
      const mappedId = known.byWrId.get(wrId);
      const already = mappedId ?? (parsed ? known.take(title, parsed, authorName) : undefined);
      // 그누보드 5.4 의 글 제목 주소(`/free/글-제목`) — 글 번호가 없는 주소라 따로 잇는다
      const seoTitle = String(row.wr_seo_title ?? "").trim();
      if (already) {
        postMap.set(wrId, already);
        result.posts.skipped += 1;
        // 대응표가 생기기 전에 옮긴 글 — 이제라도 옛 주소를 잇는다
        if (!mappedId && boTable) urls.push([legacyKey.post(boTable, wrId), postUrl(already), already]);
        if (seoTitle && boTable) urls.push([legacyKey.postSeo(boTable, seoTitle), postUrl(already), already]);
        continue;
      }

      const id = uuidv7();
      const authorId = memberMap.get(String(row.mb_id ?? "")) ?? null;
      const created = parsed ?? new Date();

      await this.db.execute(sql`
        INSERT INTO board_posts
          (id, board_id, author_id, author_name, title, content, category,
           is_notice, is_secret, thread_id, thread_created_at, thread_path, depth,
           view_count, up_count, comment_count, links, extra, created_at, updated_at)
        VALUES
          (${id}, ${boardId}::uuid,
           ${authorId ? sql`${authorId}::uuid` : sql`NULL`},
           ${authorName},
           ${title},
           ${fixMedia(convertContent(row.wr_content, row.wr_option))},
           ${String(row.ca_name ?? "").slice(0, 50) || null},
           ${String(row.wr_option ?? "").includes("notice")},
           ${String(row.wr_option ?? "").includes("secret")},
           ${id}::uuid, ${created}, ${id}, 0,
           ${Math.max(0, Number(row.wr_hit ?? 0) || 0)},
           ${Math.max(0, Number(row.wr_good ?? 0) || 0)},
           0,
           ${JSON.stringify(gnuLinks(row))}::jsonb,
           ${JSON.stringify(gnuExtraValues(row, extraKeys))}::jsonb,
           ${created}, ${created})
      `);
      postMap.set(wrId, id);
      fresh.set(wrId, id);
      if (boTable) urls.push([legacyKey.post(boTable, wrId), postUrl(id), id]);
      if (seoTitle && boTable) urls.push([legacyKey.postSeo(boTable, seoTitle), postUrl(id), id]);
      result.posts.created += 1;
    }
    // 옛 글 주소(`/bbs/board.php?bo_table=free&wr_id=12` · `/free/12`) → 새 글
    await this.saveLegacyUrls(urls, result);

    // 2단계: 댓글
    for (const row of readRows(dump, writeTable, tables)) {
      if (Number(row.wr_is_comment ?? 0) !== 1) continue;
      // 이번에 넣은 글에만 붙인다 — 이미 옮긴 글의 댓글은 지난 실행이 옮겼다
      const parent = fresh.get(String(row.wr_parent ?? ""));
      // 원글이 없는 댓글은 버린다 — 어디에 붙일지 알 수 없다
      if (!parent) continue;

      const authorId = memberMap.get(String(row.mb_id ?? "")) ?? null;
      const created = parseGnuDate(row.wr_datetime) ?? new Date();
      await this.db.execute(sql`
        INSERT INTO board_comments
          (id, post_id, author_id, author_name, content, is_secret, created_at)
        VALUES
          (${uuidv7()}, ${parent}::uuid,
           ${authorId ? sql`${authorId}::uuid` : sql`NULL`},
           ${String(row.wr_name ?? "이름없음").slice(0, 100)},
           ${String(row.wr_content ?? "")},
           ${String(row.wr_option ?? "").includes("secret")},
           ${created})
      `);
      result.comments.created += 1;
    }

    // 댓글 수를 다시 센다 — 하나씩 증가시키면 중간에 실패했을 때 어긋난다
    if (postMap.size) {
      // 지운 자리(deleted_at)는 세지 않는다 — 게시판 플러그인이 낡아 그 열이 없으면 전부 센다
      const live = (await this.columnsExist("board_comments", ["deleted_at"])) ? sql`AND c.deleted_at IS NULL` : sql``;
      await this.db.execute(sql`
        UPDATE board_posts p SET comment_count = (
          SELECT count(*) FROM board_comments c WHERE c.post_id = p.id ${live}
        ) WHERE p.board_id = ${boardId}::uuid
      `);
    }

    // 첨부도 새로 넣은 글에만 — 추천 · 스크랩 · 이용권은 겹치면 건너뛰므로 전체 지도를 준다
    await this.importAttachments(dump, tables, prefix, boTable, boardId, fresh, result);
    await this.importVotes(dump, tables, prefix, boTable, memberMap, postMap, result);
    await this.importScraps(dump, tables, prefix, boTable, boardId, memberMap, postMap, result);
    await this.importPointPasses(dump, tables, prefix, boTable, memberMap, postMap, result);
  }

  /**
   * 이미 옮겨 둔 글 — 이전을 다시 실행할 때 같은 글을 두 번 넣지 않는다.
   *
   * 대응표(`legacy_urls`)의 글 키가 먼저다. 대응표가 생기기 전에 옮긴 게시판은 제목 · 작성 시각 · 글쓴이 이름이
   * 모두 같은 글을 같은 글로 본다(작성 시각이 깨져 있던 글은 알아볼 수 없어 다시 들어간다).
   */
  private async knownPosts(
    boTable: string,
    boardId: string,
    boardExisted: boolean,
  ): Promise<{ byWrId: Map<string, string>; take: (title: string, created: Date, author: string) => string | undefined }> {
    const byWrId = new Map<string, string>();
    const loose = new Map<string, string[]>();
    const looseKey = (title: string, created: Date, author: string) => `${title}\u0000${created.toISOString()}\u0000${author}`;
    const take = (title: string, created: Date, author: string) => loose.get(looseKey(title, created, author))?.shift();
    if (!boardExisted || !boTable) return { byWrId, take };

    const head = `${legacyKey.board(boTable)}:`;
    const { rows } = await this.db.execute(sql`
      SELECT l.source, l.target_id FROM legacy_urls l
      JOIN board_posts p ON p.id = l.target_id
      WHERE left(l.source, ${head.length}) = ${head} AND p.board_id = ${boardId}::uuid
    `);
    for (const r of rows) byWrId.set(String(r.source).slice(head.length), String(r.target_id));

    const claimed = new Set(byWrId.values());
    const { rows: posts } = await this.db.execute(sql`
      SELECT id, title, created_at, author_name FROM board_posts WHERE board_id = ${boardId}::uuid
    `);
    for (const p of posts) {
      if (claimed.has(String(p.id))) continue;
      const key = looseKey(String(p.title), new Date(String(p.created_at)), String(p.author_name ?? ""));
      const list = loose.get(key) ?? [];
      list.push(String(p.id));
      loose.set(key, list);
    }
    return { byWrId, take };
  }

  /**
   * 메뉴(`g5_menu`) → 머리 메뉴.
   *
   * 예전에는 "옛 주소를 가리켜 그대로 옮기면 끊긴 링크가 된다" 며 버렸다. 이제 옛 주소 대응표가 있으니 링크를 새 주소로
   * 바꿔 옮길 수 있다 — 게시판이 수십 개인 사이트의 메뉴를 손으로 다시 짜지 않아도 된다.
   *
   * - 그누보드 메뉴는 `me_code` 두 자리가 1단, 네 자리가 그 아래 2단이다. `me_order` 순서, 쓰지 않는 메뉴(`me_use` 0)는 뺀다
   * - 링크는 대응표로 바꾼다. 다른 사이트 링크는 그대로, 새 주소를 찾지 못한 옛 사이트 링크는 빼고 알린다(끊긴 링크는
   *   없는 것보다 나쁘다 — 손님이 먼저 누른다). 하위 메뉴가 있는 항목은 링크 없이(`#`) 남긴다
   * - **머리 메뉴가 비어 있을 때만** 옮긴다. 운영자 · 스타터가 만든 메뉴를 덮지 않는다
   */
  private async importMenu(
    dump: string,
    tables: Map<string, DumpTable>,
    prefix: string,
    plan: MigratePlan,
    result: RunResult,
    warnings: string[],
  ): Promise<void> {
    const rows = [...readRows(dump, `${prefix}menu`, tables)]
      .filter((r) => /^(\d{2}|\d{4})$/.test(String(r.me_code ?? "").trim()) && String(r.me_name ?? "").trim())
      .sort((a, b) => (Number(a.me_order ?? 0) || 0) - (Number(b.me_order ?? 0) || 0)
        || String(a.me_code).localeCompare(String(b.me_code)));
    const used = (r: DumpRow) => String(r.me_use ?? "1").trim() !== "0";

    const dropped: string[] = [];
    const item = async (r: DumpRow, children: MenuItemOut[]): Promise<MenuItemOut | null> => {
      const label = String(r.me_name).trim().slice(0, 100);
      const url = await this.resolveLegacyLink(String(r.me_link ?? ""), plan.oldBaseUrl);
      if (url) return { label, url, ...(children.length ? { children } : {}) };
      if (children.length) return { label, url: "#", children };
      dropped.push(label);
      return null;
    };

    const items: MenuItemOut[] = [];
    for (const top of rows.filter((r) => String(r.me_code).trim().length === 2 && used(r))) {
      const code = String(top.me_code).trim();
      const children: MenuItemOut[] = [];
      for (const sub of rows.filter((r) => String(r.me_code).trim().length === 4 && String(r.me_code).startsWith(code) && used(r))) {
        const child = await item(sub, []);
        if (child && children.length < 50) children.push(child);
      }
      const made = await item(top, children);
      if (made && items.length < 50) items.push(made);
    }
    if (!items.length) return;

    const { rows: current } = await this.db.execute(sql`SELECT id, items FROM menus WHERE location = 'header' LIMIT 1`);
    const existing = current[0];
    const existingItems = Array.isArray(existing?.items) ? (existing.items as unknown[]) : [];
    // 다시 실행 — 지난번에 옮긴 메뉴 그대로면 아무것도 하지 않는다 (jsonb 는 키 순서를 바꿔 돌려주므로 순서를 맞춰 비교한다)
    if (existingItems.length && sameMenu(existingItems, items)) return;
    if (existingItems.length) {
      warnings.push(
        `머리 메뉴가 이미 있어 그누보드 메뉴(${items.length}개 항목)를 옮기지 않았습니다 — 운영자가 만든 메뉴를 덮지 않습니다. ` +
          "그누보드 메뉴로 바꾸려면 관리자 → 메뉴에서 머리 메뉴를 비워 저장한 뒤 다시 실행하세요.",
      );
      return;
    }
    if (existing) {
      await this.db.execute(sql`UPDATE menus SET items = ${JSON.stringify(items)}::jsonb, updated_at = now() WHERE id = ${String(existing.id)}::uuid`);
    } else {
      await this.db.execute(sql`INSERT INTO menus (id, location, items) VALUES (${uuidv7()}, 'header', ${JSON.stringify(items)}::jsonb)`);
    }
    result.menu.created = items.reduce((n, i) => n + 1 + (i.children?.length ?? 0), 0);
    if (dropped.length) {
      warnings.push(
        `메뉴 ${dropped.join(", ")} 은 새 주소를 찾지 못해 옮기지 않았습니다(옮기지 않은 게시판 · 옛 사이트에만 있던 화면) — ` +
          "관리자 → 메뉴에서 직접 넣으세요.",
      );
    }
  }

  /**
   * 옛 사이트 링크 → 새 주소. 대응표에 없으면 null.
   *
   * 그누보드 메뉴 링크는 보통 절대주소(`https://old.example.com/bbs/board.php?bo_table=free`)다. 옛 사이트 주소를 모르면
   * 도메인으로는 가를 수 없으므로 먼저 대응표에서 찾고, 못 찾았을 때 옛 사이트 도메인이 아니면 다른 사이트 링크로 그대로 둔다.
   * 디렉터리 링크(`/shop/`)는 그 안의 `index.php` 로도 찾는다.
   */
  private async resolveLegacyLink(link: string, oldBaseUrl?: string): Promise<string | null> {
    const raw = link.trim();
    if (!raw || raw === "#") return null;
    // 내보내는 것은 대응표의 새 주소이거나 http(s) 절대주소뿐이다 — `javascript:` · `mailto:` 는 어느 쪽도 되지 못해 빠진다
    const absolute = /^https?:\/\//i.test(raw);
    let url: URL;
    try {
      url = new URL(raw, "http://legacy.invalid/");
    } catch {
      return null;
    }
    let oldHost = "";
    let oldPath = "";
    try {
      if (oldBaseUrl) {
        const base = new URL(oldBaseUrl);
        oldHost = base.host.replace(/^www\./i, "").toLowerCase();
        oldPath = base.pathname.replace(/\/+$/, "");
      }
    } catch { /* 옛 주소가 이상하면 도메인으로 가르지 않는다 */ }
    const host = url.host.replace(/^www\./i, "").toLowerCase();
    /*
     * 다른 사이트 링크를 옛 사이트로 착각하면 안 된다 — `https://blog.example.net/` 의 뿌리를 옛 첫 화면(`/`)으로 바꾸면
     * 메뉴의 블로그 링크가 우리 첫 화면이 된다. 옛 사이트 주소를 알면 도메인으로 가르고, 모르면 그누보드에만 있는
     * `.php` 주소만 대응표에서 찾는다(짧은 주소 · 디렉터리는 어느 사이트에나 있는 모양이다).
     */
    if (absolute && oldHost && host !== oldHost) return raw.slice(0, 500);
    const ours = !absolute || Boolean(oldHost);
    let path = url.pathname;
    if (oldPath && path.toLowerCase().startsWith(`${oldPath.toLowerCase()}/`)) path = path.slice(oldPath.length);
    const query = Object.fromEntries(url.searchParams);
    const trimmed = path.replace(/^\/+|\/+$/g, "");
    const php = /\.php$/i.test(trimmed);
    const keys = [
      ...(ours || php ? legacyUrlKeys(trimmed, query) : []),
      ...(ours && !php ? [legacyKey.path(trimmed ? `${trimmed}/index.php` : "index.php")] : []),
    ];
    for (const key of keys) {
      const { rows } = await this.db.execute(sql`SELECT target FROM legacy_urls WHERE source = ${key} LIMIT 1`);
      if (rows[0]) return String(rows[0].target);
    }
    // 옛 사이트 도메인인데 새 주소가 없으면 끊긴 링크다. 옛 사이트 주소를 모르면 다른 사이트 링크로 그대로 둔다
    if (absolute && !oldHost) return raw.slice(0, 500);
    return null;
  }

  /**
   * 게시판 · 쇼핑몰 라우팅 페이지. `/board/free` 는 slug "board" 페이지의 게시판 블록이, `/shop/…` 은 "shop" 페이지의
   * 상점 블록이 그린다. 스타터는 이 페이지를 만들지만 빈 사이트(스타터 "blank")에는 없다 — 거기에 옮기면 옮긴
   * 게시판 · 상품이 전부 404 였고, 옛 주소를 이어도 404 로 이어졌다. 그 주소에 페이지가 없을 때만 만든다.
   */
  private async ensureRouterPage(kind: keyof typeof ROUTER_PAGES, warnings: string[]): Promise<void> {
    const page = ROUTER_PAGES[kind];
    const { rows } = await this.db.execute(sql`
      INSERT INTO pages (id, slug, title, blocks, plain_text, status, seo, published_at)
      VALUES (${uuidv7()}, ${page.slug}, ${page.title}, ${JSON.stringify(page.blocks)}::jsonb,
              ${page.plainText}, 'published', '{}'::jsonb, now())
      ON CONFLICT (slug) DO NOTHING
      RETURNING id
    `);
    if (rows.length) {
      warnings.push(
        `옮긴 ${kind === "board" ? "게시판" : "상품"}을 보여 줄 /${page.slug} 페이지가 없어 만들었습니다 — 관리자 → 페이지에서 고칠 수 있습니다.`,
      );
    }
  }

  /**
   * 옛 주소 → 새 주소를 대응표에 적는다. 같은 옛 주소는 새 값으로 덮는다(게시판 주소를 바꾸고 다시 옮긴 경우).
   * 새로 적은 수만 센다 — 다시 실행해도 "몇 개를 이었다" 가 부풀지 않게.
   */
  private async saveLegacyUrls(rows: Array<[string, string, string | null]>, result: RunResult): Promise<void> {
    for (let i = 0; i < rows.length; i += 500) {
      const chunk = rows.slice(i, i + 500);
      const { rows: saved } = await this.db.execute(sql`
        INSERT INTO legacy_urls (source, target, target_id)
        VALUES ${sql.join(
          chunk.map(([source, target, id]) => sql`(${source.slice(0, 300)}, ${target.slice(0, 500)}, ${id ? sql`${id}::uuid` : sql`NULL`})`),
          sql`, `,
        )}
        ON CONFLICT (source) DO UPDATE SET target = excluded.target, target_id = excluded.target_id
        RETURNING (xmax = 0) AS inserted
      `);
      result.legacyUrls += saved.filter((r) => r.inserted === true || r.inserted === "t").length;
    }
  }

  /**
   * 이미 포인트를 내고 읽은·받은 글(`g5_point` 의 po_rel_table · po_rel_id · po_rel_action '읽기' / '다운로드').
   *
   * 포인트 **잔액**은 이월하지만 무엇에 썼는지를 옮기지 않으면, 그누보드에서 값을 치르고 읽은 글을 옮긴 날부터 다시
   * 내야 한다 — 회원 입장에서는 같은 글을 두 번 산다. 낸 기록만 이용권으로 옮긴다(포인트는 이미 잔액에 반영돼 있다).
   * 그누보드 5.x 초기 덤프처럼 그 칸이 없으면 아무것도 하지 않는다.
   */
  private async importPointPasses(
    dump: string,
    tables: Map<string, DumpTable>,
    prefix: string,
    boTable: string,
    memberMap: Map<string, string>,
    postMap: Map<string, string>,
    result: RunResult,
  ): Promise<void> {
    const table = `${prefix}point`;
    if (!boTable || !postMap.size || !tables.has(table)) return;
    if (!(await this.tableExists("board_point_passes"))) return;
    const KIND: Record<string, "read" | "download"> = { 읽기: "read", 다운로드: "download" };
    let created = 0;
    for (const row of readRows(dump, table, tables)) {
      if (String(row.po_rel_table ?? "") !== boTable) continue;
      const kind = KIND[String(row.po_rel_action ?? "").trim()];
      const postId = postMap.get(String(row.po_rel_id ?? ""));
      const userId = memberMap.get(String(row.mb_id ?? "").trim());
      // 적립(양수)은 이용권이 아니다 — 쓴 기록만
      if (!kind || !postId || !userId || Number(row.po_point ?? 0) >= 0) continue;
      const { rows } = await this.db.execute(sql`
        INSERT INTO board_point_passes (user_id, post_id, kind, points, created_at)
        VALUES (${userId}::uuid, ${postId}::uuid, ${kind}, ${-Math.floor(Number(row.po_point))},
                ${parseGnuDate(row.po_datetime) ?? new Date()})
        ON CONFLICT DO NOTHING
        RETURNING post_id
      `);
      created += rows.length;
    }
    if (created) result.passes.created += created;
  }

  /**
   * 추천·비추천 기록(`g5_board_good`).
   *
   * 글의 추천 **수**는 이미 옮긴다(`wr_good`). 하지만 누가 눌렀는지를 옮기지
   * 않으면 "추천 12" 인 글에 같은 회원이 또 추천할 수 있고, 화면은 "추천함"
   * 표시를 못 한다 — 숫자는 이월됐는데 내 기록만 사라진 상태다.
   */
  private async importVotes(
    dump: string,
    tables: Map<string, DumpTable>,
    prefix: string,
    boTable: string,
    memberMap: Map<string, string>,
    postMap: Map<string, string>,
    result: RunResult,
  ): Promise<void> {
    const table = `${prefix}board_good`;
    if (!boTable || !postMap.size || !tables.has(table)) return;
    if (!(await this.tableExists("board_votes"))) return;
    let created = 0;
    for (const row of readRows(dump, table, tables)) {
      if (String(row.bo_table ?? "") !== boTable) continue;
      const postId = postMap.get(String(row.wr_id ?? ""));
      const userId = memberMap.get(String(row.mb_id ?? "").trim());
      if (!postId || !userId) continue;
      // 그누보드는 good / nogood 두 값을 문자열로 둔다
      const value = String(row.bg_flag ?? "good").trim() === "nogood" ? -1 : 1;
      const { rows } = await this.db.execute(sql`
        INSERT INTO board_votes (post_id, user_id, value, created_at)
        VALUES (${postId}::uuid, ${userId}::uuid, ${value}, ${parseGnuDate(row.bg_datetime) ?? new Date()})
        ON CONFLICT (post_id, user_id) DO NOTHING
        RETURNING post_id
      `);
      if (rows.length) created += 1;
    }
    if (created) result.votes.created += created;
  }

  /**
   * 스크랩(`g5_scrap`) — 회원이 "나중에 다시 볼 글" 로 모아 둔 목록.
   *
   * 예전에는 "게시글 id 가 달라져 연결할 수 없다" 며 버렸다. 하지만 글은 이 게시판을 옮기며 만든 postMap 으로
   * 이어진다(추천 기록이 이미 그렇게 옮겨진다). 버리면 회원이 몇 년 모은 목록이 이전한 날 빈다.
   * 글의 스크랩 수(scrap_count)는 옮긴 기록으로 다시 센다 — 그누보드 글에는 그 수가 없다.
   */
  private async importScraps(
    dump: string,
    tables: Map<string, DumpTable>,
    prefix: string,
    boTable: string,
    boardId: string,
    memberMap: Map<string, string>,
    postMap: Map<string, string>,
    result: RunResult,
  ): Promise<void> {
    const table = `${prefix}scrap`;
    if (!boTable || !postMap.size || !tables.has(table)) return;
    if (!(await this.tableExists("board_scraps"))) return;
    let created = 0;
    for (const row of readRows(dump, table, tables)) {
      if (String(row.bo_table ?? "") !== boTable) continue;
      const postId = postMap.get(String(row.wr_id ?? ""));
      const userId = memberMap.get(String(row.mb_id ?? "").trim());
      if (!postId || !userId) continue;
      const { rows } = await this.db.execute(sql`
        INSERT INTO board_scraps (user_id, post_id, created_at)
        VALUES (${userId}::uuid, ${postId}::uuid, ${parseGnuDate(row.ms_datetime) ?? new Date()})
        ON CONFLICT (user_id, post_id) DO NOTHING
        RETURNING post_id
      `);
      created += rows.length;
    }
    if (!created) return;
    result.scraps.created += created;
    await this.db.execute(sql`
      UPDATE board_posts p SET scrap_count = (SELECT count(*) FROM board_scraps s WHERE s.post_id = p.id)
      WHERE p.board_id = ${boardId}::uuid
    `);
  }

  /* ── 첨부파일 ────────────────────────────────────── */

  /**
   * 게시글 첨부파일(`g5_board_file`).
   *
   * **옮기지 않으면 자료실 게시판이 빈 껍데기가 된다.** 글은 그대로 있는데
   * 내려받을 것이 하나도 없고, 없어졌다는 말조차 없었다.
   *
   * 파일 **내용**은 DB 에 없다 — 옛 서버의 `data/file/` 을 `uploads/` 로 복사해야
   * 한다(본문 이미지 주소를 이미 그 규칙으로 바꾸고 있고, 안내에도 적혀 있다).
   * 여기서는 그 파일을 가리키는 기록만 만든다. 복사를 안 하면 목록에는 보이고
   * 누르면 없다 — 그래도 "있었다는 사실" 이 남는 편이 통째로 사라지는 것보다 낫다.
   */
  private async importAttachments(
    dump: string,
    tables: Map<string, DumpTable>,
    prefix: string,
    boTable: string,
    boardId: string,
    postMap: Map<string, string>,
    result: RunResult,
  ): Promise<void> {
    const fileTable = `${prefix}board_file`;
    if (!boTable || !postMap.size || !tables.has(fileTable)) return;
    if (!(await this.tableExists("board_attachments"))) return;

    let created = 0;
    for (const row of readRows(dump, fileTable, tables)) {
      if (String(row.bo_table ?? "") !== boTable) continue;
      const postId = postMap.get(String(row.wr_id ?? ""));
      if (!postId) continue;
      const stored = String(row.bf_file ?? "").trim();
      if (!stored) continue;
      const source = String(row.bf_source ?? stored).slice(0, 500);
      await this.db.execute(sql`
        INSERT INTO board_attachments
          (id, post_id, storage_key, file_name, content_type, size, download_count, sort_order)
        VALUES (${uuidv7()}, ${postId}::uuid, ${gnuAttachmentKey(boTable, stored)},
                ${source}, ${guessContentType(source)},
                ${Math.max(0, Math.floor(Number(row.bf_filesize ?? 0)) || 0)},
                ${Math.max(0, Math.floor(Number(row.bf_download ?? 0)) || 0)},
                ${Math.floor(Number(row.bf_no ?? 0)) || 0})
      `);
      created += 1;
    }
    if (!created) return;
    result.attachments.created += created;
    /*
     * 옮긴 뒤에도 한 번 더 말한다.
     *
     * 분석 단계의 안내는 실행 전에 읽고 잊는다. 정작 "목록에는 보이는데 눌러도
     * 안 열린다" 를 만나는 것은 옮긴 **뒤**이고, 그때 눈앞에 있는 것은 이 결과다.
     */
    if (!result.warnings.some((w) => w.includes("data/file/"))) {
      result.warnings.push(
        `첨부 기록 ${created}건을 옮겼습니다. 파일 내용은 DB 에 없으므로 옛 서버의 ` +
          "data/file/ 을 uploads/ 로 복사해야 실제로 내려받을 수 있습니다.",
      );
    }
    // 첨부 수는 다시 센다 — 글 목록의 클립 표시가 이 값을 본다
    await this.db.execute(sql`
      UPDATE board_posts p SET file_count = (
        SELECT count(*) FROM board_attachments a WHERE a.post_id = p.id
      ) WHERE p.board_id = ${boardId}::uuid
    `);
  }

  /* ── 포인트 ──────────────────────────────────────── */

  /**
   * 포인트 잔액을 옮긴다.
   *
   * 원장을 그대로 옮기지 않는다. 그누보드의 포인트 이력에는 이미 소멸된 것과
   * 유효한 것이 섞여 있고, Brick 의 FIFO 소비 모델과 구조가 다르다.
   * **현재 잔액 하나를 이월 적립으로 넣는다** — 금액이 맞는 것이 이력이
   * 맞는 것보다 중요하다. 이력은 그누보드 쪽에 남아 있다.
   */
  /* ── 사업자정보 ──────────────────────────────────── */

  /**
   * `g5_config` 의 사업자정보 → `site.business_info`.
   *
   * 이미 채워져 있으면 덮지 않는다 — 설치하면서 적었을 수 있고, 그쪽이 더 최신이다.
   */
  private async importBusinessInfo(
    dump: string,
    tables: Map<string, DumpTable>,
    prefix: string,
    warnings: string[],
  ): Promise<void> {
    const [row] = readRows(dump, `${prefix}config`, tables);
    if (!row) return;
    const pick = (key: string) => String(row[key] ?? "").trim();
    const next = {
      companyName: pick("cf_company_name"),
      representative: pick("cf_ceo_name"),
      businessNo: pick("cf_company_saupja_no"),
      mailOrderNo: pick("cf_company_tongsin_no"),
      address: pick("cf_company_addr"),
      phone: pick("cf_company_tel"),
      email: pick("cf_admin_email"),
      privacyOfficer: pick("cf_privacy_officer"),
    };
    if (!Object.values(next).some(Boolean)) return;

    const { rows: cur } = await this.db.execute(sql`
      SELECT value FROM site_settings WHERE key = 'site.business_info' LIMIT 1
    `);
    const existing = (cur[0]?.value ?? {}) as Record<string, unknown>;
    if (Object.values(existing).some((v) => String(v ?? "").trim())) return;

    // 비어 있는 항목은 넣지 않는다 — 빈 문자열로 덮으면 "적었는데 안 보인다" 가 된다
    const value = Object.fromEntries(Object.entries(next).filter(([, v]) => v));
    await this.db.execute(sql`
      INSERT INTO site_settings (key, value, updated_at)
      VALUES ('site.business_info', ${JSON.stringify(value)}::jsonb, now())
      ON CONFLICT (key) DO UPDATE SET value = excluded.value, updated_at = now()
    `);
    warnings.push(
      `사업자정보를 옛 설정에서 가져왔습니다(${Object.keys(value).length}개 항목). ` +
        "관리자 → 설정에서 확인하세요 — 법이 정한 표시 항목입니다.",
    );
  }

  /**
   * 가입 레벨(`cf_register_level`) → `member.register_level`.
   *
   * 회원 레벨을 옮기면서 이것을 빠뜨리면, "가입 레벨 1 로 받고 운영자가 승인하며 2 로 올리는" 사이트가 이전 뒤
   * 새로 가입한 사람을 바로 2 로 받는다 — 승인 없이 회원 게시판이 열린다. 이미 정해 두었으면 덮지 않는다.
   */
  private async importRegisterLevel(
    dump: string,
    tables: Map<string, DumpTable>,
    prefix: string,
    warnings: string[],
  ): Promise<void> {
    const [row] = readRows(dump, `${prefix}config`, tables);
    if (!row || row.cf_register_level === undefined) return;
    const raw = Math.floor(Number(row.cf_register_level));
    if (!Number.isFinite(raw)) return;
    const level = Math.min(9, Math.max(1, raw));
    const { rows: cur } = await this.db.execute(sql`
      SELECT 1 AS x FROM site_settings WHERE key = ${REGISTER_LEVEL_KEY} LIMIT 1
    `);
    if (cur.length) return;
    await this.db.execute(sql`
      INSERT INTO site_settings (key, value, updated_at)
      VALUES (${REGISTER_LEVEL_KEY}, ${JSON.stringify(String(level))}::jsonb, now())
      ON CONFLICT (key) DO NOTHING
    `);
    if (level !== 2) {
      warnings.push(`가입 레벨을 옛 설정에서 가져왔습니다 — 새로 가입하는 회원은 레벨 ${level} 입니다(관리자 → 설정 → 회원).`);
    }
  }

  /**
   * 추천인 사용(`cf_use_recommend`)과 추천인 포인트(`cf_recommend_point`).
   *
   * 추천인을 쓰던 사이트가 이전 뒤 가입 화면에서 추천인 칸을 잃으면, 추천 링크를 돌리던 회원은 아무 말 없이 적립을 못 받는다.
   * 포인트는 포인트 플러그인의 설정에 넣는다(이미 정해 두었으면 덮지 않는다).
   */
  private async importReferralConfig(
    dump: string,
    tables: Map<string, DumpTable>,
    prefix: string,
    warnings: string[],
  ): Promise<void> {
    const [row] = readRows(dump, `${prefix}config`, tables);
    if (!row || Number(row.cf_use_recommend ?? 0) === 0) return;
    await this.db.execute(sql`
      INSERT INTO site_settings (key, value, updated_at)
      VALUES (${USE_REFERRAL_KEY}, 'true'::jsonb, now())
      ON CONFLICT (key) DO NOTHING
    `);
    const pointAmount = Math.min(1_000_000, Math.max(0, Math.floor(Number(row.cf_recommend_point ?? 0)) || 0));
    if (pointAmount > 0) {
      // 포인트 설정은 한 행(JSON)이다 — 추천인 적립만 더하고, 이미 있으면 그대로 둔다
      await this.db.execute(sql`
        INSERT INTO site_settings (key, value, updated_at)
        VALUES ('plugin:brick-point:settings', ${JSON.stringify({ referralPoint: pointAmount })}::jsonb, now())
        ON CONFLICT (key) DO UPDATE
          SET value = jsonb_build_object('referralPoint', ${pointAmount}::int) || site_settings.value, updated_at = now()
          WHERE NOT (site_settings.value ? 'referralPoint')
      `);
    }
    warnings.push(
      `추천인 사용을 옛 설정에서 가져왔습니다${pointAmount ? ` — 추천한 회원에게 ${pointAmount}점` : ""}. ` +
        "가입 화면에 추천 코드 칸이 생깁니다(그누보드의 추천인 아이디 대신 회원마다 추천 코드).",
    );
  }

  /* ── 게시판 그룹 ─────────────────────────────────── */

  /**
   * 그누보드의 게시판 그룹(`g5_group`).
   *
   * 옮기지 않으면 게시판 스무 개가 한 덩어리로 늘어선다 — 원래 사이트의
   * 구조가 사라지고, 운영자가 화면에서 하나씩 다시 묶어야 한다.
   */
  private async importGroups(
    dump: string,
    tables: Map<string, DumpTable>,
    prefix: string,
    groupMap: Map<string, string>,
    result: RunResult,
    warnings: string[],
  ): Promise<void> {
    if (!(await this.tableExists("board_groups"))) return;
    for (const row of readRows(dump, `${prefix}group`, tables)) {
      const grId = String(row.gr_id ?? "").trim();
      if (!grId) continue;
      const slug = normalizeSlug(grId);
      const id = uuidv7();
      const { rows } = await this.db.execute(sql`
        INSERT INTO board_groups (id, slug, title, sort_order)
        VALUES (${id}, ${slug}, ${String(row.gr_subject ?? grId).slice(0, 200)},
                ${Math.floor(Number(row.gr_order ?? 0)) || 0})
        ON CONFLICT (slug) DO UPDATE SET slug = board_groups.slug
        RETURNING id
      `);
      // 이미 있는 슬러그면 그 그룹에 붙인다 — 두 번 돌려도 그룹이 늘어나지 않는다
      const groupId = String(rows[0]?.id ?? id);
      groupMap.set(grId, groupId);
      if (groupId === id) result.groups.created += 1;
    }
    if (result.groups.created) warnings.push(`게시판 그룹 ${result.groups.created}개를 만들었습니다.`);
  }

  /* ── 내용관리(정적 페이지) ───────────────────────── */

  /**
   * 그누보드의 내용관리(`g5_content`) → Brick 페이지.
   *
   * 회사소개·이용안내·오시는길처럼 **글이 아닌 페이지**가 여기 있다. 우리에게
   * 같은 것(pages)이 있는데도 옮기지 않아서, 이전한 사이트는 그 페이지들이
   * 통째로 사라진 채 시작했다.
   *
   * 본문은 `core/rich-text` 블록 하나로 넣는다 — 원문이 HTML 이고, 그것을
   * 블록으로 쪼개는 일은 사람이 보면서 할 일이다. 평문이면 줄바꿈을 살린다.
   */
  private async importContents(
    dump: string,
    tables: Map<string, DumpTable>,
    prefix: string,
    result: RunResult,
    warnings: string[],
  ): Promise<void> {
    for (const row of readRows(dump, `${prefix}content`, tables)) {
      const coId = String(row.co_id ?? "").trim();
      if (!coId) continue;
      const slug = normalizeSlug(coId);
      const title = String(row.co_subject ?? coId).slice(0, 500);
      const html = convertContent(row.co_content, String(row.co_html ?? "") === "0" ? "" : "html1");
      const blocks = [{ block: "core/rich-text", props: { html: rewriteLegacyMediaUrls(html) } }];
      const plain = html.replace(/<[^>]+>/g, " ").replace(/\s+/g, " ").trim().slice(0, 10000);
      const { rows } = await this.db.execute(sql`
        INSERT INTO pages (id, slug, title, blocks, plain_text, status, seo, published_at)
        VALUES (${uuidv7()}, ${slug}, ${title}, ${JSON.stringify(blocks)}::jsonb,
                ${plain}, 'published', '{}'::jsonb, now())
        ON CONFLICT (slug) DO NOTHING
        RETURNING id
      `);
      // 이미 그 주소에 페이지가 있으면 덮지 않는다 — 운영자가 만든 것이 우선이다
      if (rows.length) {
        result.contents.created += 1;
        // 옛 주소(`/bbs/content.php?co_id=company` · `/content/company`) → 새 페이지 (운영자의 페이지로는 잇지 않는다)
        const pageUrl = `/${encodeURIComponent(slug)}`;
        const coSeo = String(row.co_seo_title ?? "").trim();
        await this.saveLegacyUrls([
          [legacyKey.content(coId), pageUrl, String(rows[0].id)],
          ...(coSeo ? [[legacyKey.contentSeo(coSeo), pageUrl, String(rows[0].id)] as [string, string, string]] : []),
        ], result);
      }
    }
    if (result.contents.created) {
      warnings.push(
        `내용관리 ${result.contents.created}개를 페이지로 옮겼습니다. 원문 HTML 을 그대로 넣었으니 ` +
          "관리자 → 페이지에서 확인하세요.",
      );
    }
  }

  /**
   * FAQ(`g5_faq_master` 분류 · `g5_faq` 질문) → 헬프데스크 FAQ.
   *
   * 그누보드의 FAQ 는 분류(fm_subject) 아래 질문(fa_subject)·답변(fa_content)이 순서(fa_order)대로 있고, 헬프데스크도
   * 분류 → 질문 구조다. "수동 이전을 권한다" 는 질문 수십 개를 손으로 옮기라는 말이었다.
   *
   * - 질문은 그누보드 에디터로 쓰여 HTML 이 섞인다. Brick 의 질문은 평문(제목 자리)이라 태그를 벗긴다
   * - 답변은 페이지 이전과 같이 운영자가 쓴 HTML 을 그대로 두고, 옛 /data/ 주소만 바꾼다
   * - 분류 주소는 `faq-<fm_id>`. 다시 실행하면 이미 옮긴 분류는 건너뛴다(질문이 두 번 들어가지 않게)
   */
  private async importFaqs(
    dump: string,
    tables: Map<string, DumpTable>,
    prefix: string,
    result: RunResult,
    warnings: string[],
  ): Promise<void> {
    if (!(await this.tableExists("help_faqs"))) {
      warnings.push("헬프데스크 플러그인이 켜져 있지 않아 FAQ 를 옮기지 않았습니다. brick-helpdesk 를 켜고 다시 실행해주세요.");
      return;
    }
    const plainQuestion = (v: unknown) =>
      String(v ?? "")
        .replace(/<br\s*\/?>/gi, " ")
        .replace(/<[^>]*>/g, "")
        .replace(/&nbsp;/gi, " ")
        .replace(/&lt;/g, "<").replace(/&gt;/g, ">").replace(/&quot;/g, '"').replace(/&#0?39;/g, "'").replace(/&amp;/g, "&")
        .replace(/\s+/g, " ")
        .trim()
        .slice(0, 500);

    // 분류 — 그누보드 분류 번호 → Brick 분류 id. 질문만 있고 분류 표가 없는 덤프는 분류 없이 넣는다
    const categoryMap = new Map<string, string | null>();
    for (const row of readRows(dump, `${prefix}faq_master`, tables)) {
      const fmId = String(row.fm_id ?? "").trim();
      if (!fmId) continue;
      const { rows } = await this.db.execute(sql`
        INSERT INTO help_faq_categories (id, name, slug, sort_order)
        VALUES (${uuidv7()}, ${String(row.fm_subject ?? "").trim().slice(0, 100) || `FAQ ${fmId}`},
                ${`faq-${normalizeSlug(fmId)}`}, ${Math.floor(Number(row.fm_order ?? 0)) || 0})
        ON CONFLICT (slug) DO NOTHING
        RETURNING id
      `);
      // 이미 있는 분류(다시 실행) — 그 분류의 질문은 이미 옮겼으므로 건너뛴다
      categoryMap.set(fmId, rows[0] ? String(rows[0].id) : null);
      if (rows[0]) result.faqs.categories += 1;
    }

    for (const row of readRows(dump, `${prefix}faq`, tables)) {
      const fmId = String(row.fm_id ?? "").trim();
      if (categoryMap.has(fmId) && categoryMap.get(fmId) === null) continue;
      const question = plainQuestion(row.fa_subject);
      const answer = rewriteLegacyMediaUrls(String(row.fa_content ?? "").trim());
      if (!question || !answer) continue;
      await this.db.execute(sql`
        INSERT INTO help_faqs (id, category_id, question, answer, sort_order)
        VALUES (${uuidv7()}, ${categoryMap.get(fmId) ?? null}::uuid, ${question}, ${answer},
                ${Math.floor(Number(row.fa_order ?? 0)) || 0})
      `);
      result.faqs.created += 1;
    }
    if (result.faqs.created) {
      warnings.push(
        `FAQ ${result.faqs.created}개(분류 ${result.faqs.categories}개)를 헬프데스크로 옮겼습니다. 답변은 원문 HTML 그대로이니 ` +
          "관리자 → 헬프데스크 → FAQ 에서 확인하세요.",
      );
    }
  }

  /**
   * 1:1 문의(`g5_qa_content`) → 헬프데스크 문의 · 답변.
   *
   * 그누보드는 문의와 답변을 한 표에 둔다: `qa_type` 0 이 문의, 1 이 답변이고 답변의 `qa_parent` 가 문의 번호다.
   * 추가 질문(`qa_related`)은 그누보드에서도 따로 된 문의라 따로 옮긴다.
   *
   * - 그누보드 1:1 문의는 회원만 쓴다. 옮기지 않은 회원(빠짐)의 문의는 주인이 없어 건너뛴다
   * - 탈퇴한 회원(mb_leave_date)의 문의도 건너뛴다 — Brick 은 탈퇴하면 문의를 지운다(개인정보). 이전으로 되살리지 않는다
   * - 헬프데스크 본문은 평문으로 그린다. HTML 로 쓴 문의(qa_html)는 줄바꿈을 살려 글자만 남긴다
   * - 상태는 그누보드의 답변 여부(qa_status)를 따른다. 문의 번호는 `G` + 그누보드 번호 — 새 문의(Q…)와 겹치지 않고,
   *   다시 실행하면 이미 옮긴 문의(와 그 답변)는 건너뛴다
   * - 휴대폰(qa_hp)은 옮기지 않는다 — 헬프데스크에 그 칸이 없다. 첨부(/data/qa/)는 옮기지 않고 수를 알린다
   */
  private async importTickets(
    dump: string,
    tables: Map<string, DumpTable>,
    prefix: string,
    memberMap: Map<string, string>,
    result: RunResult,
    warnings: string[],
  ): Promise<void> {
    if (!(await this.tableExists("help_tickets"))) {
      warnings.push("헬프데스크 플러그인이 켜져 있지 않아 1:1 문의를 옮기지 않았습니다. brick-helpdesk 를 켜고 다시 실행해주세요.");
      return;
    }
    const left = new Set<string>();
    for (const row of readRows(dump, `${prefix}member`, tables)) {
      if (String(row.mb_leave_date ?? "").trim()) left.add(String(row.mb_id ?? "").trim());
    }
    const rows = [...readRows(dump, `${prefix}qa_content`, tables)];
    const answersOf = new Map<string, Array<Record<string, unknown>>>();
    for (const row of rows) {
      if (Number(row.qa_type ?? 0) !== 1) continue;
      const parent = String(row.qa_parent ?? "");
      answersOf.set(parent, [...(answersOf.get(parent) ?? []), row]);
    }
    let orphan = 0;
    let files = 0;
    for (const row of rows) {
      if (Number(row.qa_type ?? 0) !== 0) continue;
      const qaId = String(row.qa_id ?? "").trim();
      const gnuMember = String(row.mb_id ?? "").trim();
      const userId = memberMap.get(gnuMember);
      if (!qaId) continue;
      if (!userId || left.has(gnuMember)) { orphan += 1; continue; }
      const html = Number(row.qa_html ?? 0) > 0;
      const title = htmlToPlain(row.qa_subject, true).replace(/\s+/g, " ").slice(0, 300);
      const content = htmlToPlain(row.qa_content, html);
      if (!title || !content) continue;
      const answers = (answersOf.get(qaId) ?? [])
        .map((a) => ({ row: a, at: parseGnuDate(String(a.qa_datetime ?? "")) ?? new Date() }))
        .sort((a, b) => a.at.getTime() - b.at.getTime());
      const answered = Number(row.qa_status ?? 0) === 1 || answers.length > 0;
      const createdAt = parseGnuDate(String(row.qa_datetime ?? "")) ?? new Date();
      const ticketId = uuidv7();
      const { rows: made } = await this.db.execute(sql`
        INSERT INTO help_tickets
          (id, ticket_no, user_id, author_name, author_email, category, title, content, status, created_at, updated_at, answered_at)
        VALUES
          (${ticketId}, ${`G${qaId.padStart(6, "0")}`.slice(0, 20)}, ${userId}::uuid,
           ${String(row.qa_name ?? "").trim().slice(0, 100) || gnuMember},
           ${String(row.qa_email ?? "").trim().slice(0, 255) || null},
           ${String(row.qa_category ?? "").trim().slice(0, 50) || "일반"},
           ${title}, ${content}, ${answered ? "answered" : "open"},
           ${createdAt}, ${answers.at(-1)?.at ?? createdAt}, ${answers[0]?.at ?? null})
        ON CONFLICT (ticket_no) DO NOTHING
        RETURNING id
      `);
      if (!made.length) continue;
      result.tickets.created += 1;
      for (const f of [row.qa_file1, row.qa_file2]) if (String(f ?? "").trim()) files += 1;
      for (const a of answers) {
        const body = htmlToPlain(a.row.qa_content, Number(a.row.qa_html ?? 0) > 0);
        if (!body) continue;
        const answerer = String(a.row.mb_id ?? "").trim();
        await this.db.execute(sql`
          INSERT INTO help_replies (id, ticket_id, author_id, author_name, is_staff, content, created_at)
          VALUES (${uuidv7()}, ${ticketId}::uuid, ${memberMap.get(answerer) ?? null}::uuid,
                  ${String(a.row.qa_name ?? "").trim().slice(0, 100) || "운영자"}, true, ${body}, ${a.at})
        `);
        result.tickets.replies += 1;
      }
    }
    if (result.tickets.created) {
      warnings.push(`1:1 문의 ${result.tickets.created}건(답변 ${result.tickets.replies}건)을 헬프데스크로 옮겼습니다.`);
    }
    if (orphan) {
      warnings.push(`1:1 문의 ${orphan}건은 탈퇴했거나 옮기지 않은 회원의 것이라 옮기지 않았습니다.`);
    }
    if (files) {
      warnings.push(`1:1 문의의 첨부 ${files}개는 옮기지 않았습니다(옛 data/qa/ 폴더). 필요하면 문의를 열어 손님에게 다시 받으세요.`);
    }
  }

  private async importPoints(
    dump: string,
    tables: Map<string, DumpTable>,
    prefix: string,
    memberMap: Map<string, string>,
    result: RunResult,
    warnings: string[],
  ): Promise<void> {
    if (!(await this.tableExists("point_ledger"))) {
      warnings.push(
        "포인트 플러그인이 활성화되지 않아 포인트를 옮기지 않았습니다. " +
          "brick-point 를 켜고 다시 실행해주세요.",
      );
      return;
    }

    const balances = new Map<string, number>();
    for (const row of readRows(dump, `${prefix}point`, tables)) {
      const gnuId = String(row.mb_id ?? "");
      if (!gnuId) continue;
      balances.set(gnuId, (balances.get(gnuId) ?? 0) + (Number(row.po_point ?? 0) || 0));
    }

    for (const [gnuId, amount] of balances) {
      if (amount <= 0) continue;
      const userId = memberMap.get(gnuId);
      if (!userId) continue;

      // 멱등: 같은 회원의 이월 적립은 한 번만.
      // point_ledger_once_idx 가 (user_id, kind, ref_type, ref_id) 를 유니크로
      // 잡으므로 ref 를 이전 출처로 채우면 다시 실행해도 중복이 생기지 않는다.
      // 만료를 두지 않는다 — 그누보드에서 언제 적립된 것인지 알 수 없으므로
      // 임의의 만료일을 붙이면 남의 포인트를 마음대로 소멸시키는 것이 된다.
      try {
        const { rows } = await this.db.execute(sql`
          INSERT INTO point_ledger
            (id, user_id, amount, remaining, kind, reason, ref_type, ref_id, created_at)
          VALUES
            (${uuidv7()}, ${userId}::uuid, ${amount}, ${amount}, 'earn',
             '그누보드 이월', 'gnuboard.carryover', ${gnuId}, now())
          ON CONFLICT DO NOTHING
          RETURNING id
        `);
        if (rows.length) {
          result.points.granted += 1;
          result.points.total += amount;
        }
      } catch (err) {
        this.log.warn(`포인트 이전 실패 (${gnuId}): ${String(err)}`);
      }
    }
  }

  /* ── 영카트: 분류 · 상품 · 주문 ────────────────── */

  /**
   * 영카트 커머스 이전.
   *
   * 순서가 중요하다 — 분류 → 상품 → 옵션 → 주문 → 주문항목.
   * 주문 항목이 상품을 가리키므로 상품이 먼저 있어야 하고,
   * 상품이 분류를 가리키므로 분류가 먼저 있어야 한다.
   *
   * **주문은 재고를 건드리지 않는다.** 과거 주문을 옮기면서 재고를 차감하면
   * 지금 재고가 음수가 된다 — 이미 팔린 것은 영카트 쪽 재고에 반영되어 있고,
   * 우리는 그 최종 재고 값을 그대로 가져온다.
   */
  private async importShop(
    dump: string,
    tables: Map<string, DumpTable>,
    prefix: string,
    memberMap: Map<string, string>,
    result: RunResult,
    warnings: string[],
    plan: MigratePlan,
  ): Promise<void> {
    const fixMedia = (html: string): string =>
      plan.imageRewrite === false ? html : rewriteLegacyMediaUrls(html, plan.oldBaseUrl);
    if (!(await this.tableExists("shop_products"))) {
      warnings.push(
        "쇼핑몰 플러그인이 활성화되지 않아 상품·주문을 옮기지 않았습니다. " +
          "brick-shop 을 켜고 다시 실행해주세요.",
      );
      return;
    }

    await this.importShopShipping(dump, tables, prefix, warnings);

    /** 영카트 ca_id → Brick 분류 uuid */
    const catMap = new Map<string, string>();
    /** 옛 상품 · 분류 주소 → 새 주소 */
    const shopUrls: Array<[string, string, string | null]> = [];
    /** 영카트 it_id → Brick 상품 uuid */
    const itemMap = new Map<string, string>();
    /** 쿠폰 적용 제외 (ca_nocoupon · it_nocoupon) — 낡은 쇼핑몰 플러그인에는 칸이 없다 */
    const hasNoCoupon =
      (await this.columnsExist("shop_products", ["no_coupon"])) && (await this.columnsExist("shop_categories", ["no_coupon"]));
    let noCoupon = 0;

    // ── 1. 분류 ──
    //
    // 계층을 두 번에 걸쳐 만든다. 영카트의 ca_id 는 앞자리가 부모이므로
    // 짧은 것부터 처리하면 부모가 항상 먼저 만들어진다.
    if (tables.has(`${prefix}${YC_TABLES.category}`)) {
      const cats = [...readRows(dump, `${prefix}${YC_TABLES.category}`, tables)]
        .filter((r) => String(r.ca_id ?? "").trim())
        .sort((a, b) => String(a.ca_id).length - String(b.ca_id).length);

      for (const row of cats) {
        const caId = String(row.ca_id).trim();
        const slug = categorySlug(caId);
        const { rows: existing } = await this.db.execute(sql`
          SELECT id FROM shop_categories WHERE slug = ${slug} LIMIT 1
        `);
        if (existing[0]) {
          catMap.set(caId, String(existing[0].id));
          shopUrls.push([legacyKey.shopCategory(caId), `/shop?category=${encodeURIComponent(slug)}`, null]);
          continue;
        }

        const parentCaId = categoryParentId(caId);
        const parentId = parentCaId ? catMap.get(parentCaId) : null;
        const id = uuidv7();
        await this.db.execute(sql`
          INSERT INTO shop_categories (id, slug, name, parent_id, sort_order, is_visible)
          VALUES (${id}, ${slug}, ${String(row.ca_name ?? caId).slice(0, 200)},
                  ${parentId ? sql`${parentId}::uuid` : sql`NULL`},
                  ${Math.floor(Number(row.ca_order ?? 0)) || 0},
                  ${String(row.ca_use ?? "1") === "1"})
        `);
        catMap.set(caId, id);
        // 쿠폰 적용 제외 분류 (ca_nocoupon) — 옮기지 않으면 상품권 분류에 쿠폰이 쓰인다
        if (String(row.ca_nocoupon ?? "0") === "1" && hasNoCoupon) {
          await this.db.execute(sql`UPDATE shop_categories SET no_coupon = true WHERE id = ${id}::uuid`);
          noCoupon += 1;
        }
        shopUrls.push([legacyKey.shopCategory(caId), `/shop?category=${encodeURIComponent(slug)}`, null]);
        result.shop.categories += 1;
      }
    }

    // ── 2. 상품 ──
    // 상품정보 제공고시(it_info_gubun · it_info_value) — 낡은 쇼핑몰 플러그인에는 칸이 없다
    const hasInfoNotice = await this.columnsExist("shop_products", ["info_notice"]);
    const hasItemShipping = await this.columnsExist("shop_products", ["shipping_fee", "shipping_free_over", "shipping_per_qty"]);
    const hasCod = await this.columnsExist("shop_products", ["shipping_cod"]);
    const hasChoice = await this.columnsExist("shop_products", ["shipping_choice"]);
    const hasBuyQty = await this.columnsExist("shop_products", ["buy_min_qty", "buy_max_qty"]);
    const hasItemPoint = await this.columnsExist("shop_products", ["point_mode", "point_value"]);
    /** 상품별 구매 적립을 둔 상품 */
    let itemPoints = 0;
    /** 최소 · 최대 구매수량을 둔 상품 */
    let buyQtyLimited = 0;
    let infoNotices = 0;
    let infoUnreadable = 0;
    /** 상품별 배송비(조건부 무료 · 유료 · 수량별)를 쓰던 상품 · 그중 착불이던 상품 */
    let perItemShipping = 0;
    let codShipping = 0;
    /** 사용자선택(it_sc_method 2) — 손님이 주문서에서 선불 · 착불을 고른다 (shipping_choice) */
    let choiceShipping = 0;
    for (const row of readRows(dump, `${prefix}${YC_TABLES.item}`, tables)) {
      const itId = String(row.it_id ?? "").trim();
      if (!itId) continue;

      const name = String(row.it_name ?? "(이름 없음)").slice(0, 300);
      const slug = itemSlug(itId, name);

      const { rows: existing } = await this.db.execute(sql`
        SELECT id FROM shop_products WHERE slug = ${slug} LIMIT 1
      `);
      if (existing[0]) {
        // 멱등: 이미 옮긴 상품은 건너뛰고 지도만 채운다 (주문 항목이 참조한다)
        itemMap.set(itId, String(existing[0].id));
        shopUrls.push([legacyKey.item(itId), `/shop/${encodeURIComponent(slug)}`, String(existing[0].id)]);
        result.shop.skipped += 1;
        continue;
      }

      const price = Math.max(0, Math.floor(Number(row.it_price ?? 0)) || 0);
      // it_cust_price 는 "시중가"(정가)다. 판매가보다 낮으면 할인 표시가
      // 거꾸로 되므로 그때는 버린다.
      const custPrice = Math.floor(Number(row.it_cust_price ?? 0)) || 0;
      const listPrice = custPrice > price ? custPrice : null;

      // 상품 이미지(/data/item/*)와 상세 설명 속 이미지도 함께 바꾼다
      const images = itemImages(row as Record<string, string | null>).map(fixMedia);
      const id = uuidv7();

      await this.db.execute(sql`
        INSERT INTO shop_products
          (id, slug, name, category_id, summary, description, image_url, images,
           price, list_price, stock, status, free_shipping, sort_order, sold_count,
           view_count, created_at, tax_free)
        VALUES
          (${id}, ${slug}, ${name},
           ${catMap.get(String(row.ca_id ?? "")) ? sql`${catMap.get(String(row.ca_id))}::uuid` : sql`NULL`},
           ${String(row.it_basic ?? "").slice(0, 500) || null},
           ${fixMedia(String(row.it_explan ?? ""))},
           ${images[0] ?? null},
           ${JSON.stringify(images)}::jsonb,
           ${price}, ${listPrice},
           ${Math.max(0, Math.floor(Number(row.it_stock_qty ?? 0)) || 0)},
           ${itemStatus(row as never)},
           -- 영카트 배송비 유형(it_sc_type): 0 쇼핑몰 기본 · 1 무료배송 · 2 조건부 무료 · 3 유료 · 4 수량별.
           -- 예전에는 2 를 무료배송으로 옮겼다 — 조건부 무료(기준 금액 미만이면 받는다) 상품이 늘 무료가 되고
           -- 정작 무료배송(1) 상품은 배송비를 받았다 (shop.lib.php get_item_sendcost)
           ${shippingType(row.it_sc_type) === "free"},
           ${Math.floor(Number(row.it_order ?? 0)) || 0},
           0,
           ${Math.max(0, Math.floor(Number(row.it_hit ?? 0)) || 0)},
           ${parseGnuDate(row.it_time) ?? new Date()},
           -- 영카트의 면세 설정을 그대로 옮긴다. 안 옮기면 도서 쇼핑몰이
           -- 이전 후 부가세를 붙여 증빙을 발급한다 — 잘못된 증빙이다.
           ${String(row.it_notax ?? "0") === "1"})
      `);
      itemMap.set(itId, id);
      /*
       * 상품별 배송비 — 조건부 무료(2) · 유료(3) · 수량별(4). 옮기지 않으면 가구 · 생수처럼 배송비가 큰 상품이
       * 이전한 날부터 쇼핑몰 기본 배송비(또는 무료)로 팔린다. 착불(it_sc_method 1)은 착불로 — 옮기지 않으면
       * 받을 때 내던 배송비를 결제에 얹어 받는다. 사용자선택(2)은 사용자선택으로 — 손님이 주문서에서 고르고,
       * 고르지 않으면 선불이다(영카트 상품 화면의 첫 선택과 같다).
       */
      /*
       * 최소 · 최대 구매수량 (it_buy_min_qty · it_buy_max_qty) — 옮기지 않으면 묶음으로만 팔던 상품을 낱개로,
       * 한정 상품을 몇 개든 팔게 된다. 영카트의 1 은 제한이 없는 것과 같다.
       */
      const buyMin = Math.max(0, Math.floor(Number(row.it_buy_min_qty ?? 0)) || 0);
      const buyMax = Math.max(0, Math.floor(Number(row.it_buy_max_qty ?? 0)) || 0);
      if ((buyMin > 1 || buyMax > 0) && hasBuyQty) {
        // 최소가 최대보다 크면 영카트에서도 살 수 없던 상품이다 — 최대를 최소로 맞춰 살 수 있게 둔다
        await this.db.execute(sql`
          UPDATE shop_products SET buy_min_qty = ${buyMin > 1 ? buyMin : 0},
                 buy_max_qty = ${buyMax > 0 ? Math.max(buyMax, buyMin) : 0}
          WHERE id = ${id}::uuid
        `);
        buyQtyLimited += 1;
      }
      /*
       * 상품별 구매 적립 (it_point_type · it_point) — 영카트는 상품마다 적립을 정한다. 0 은 정한 점수(it_point 점),
       * 1 · 2 는 판매가의 it_point %. 정한 점수가 0 이면 쇼핑몰 적립률을 따르게 둔다(영카트는 쇼핑몰 적립률이 없다).
       */
      // 쿠폰 적용 제외 상품 (it_nocoupon) — 판정은 쇼핑몰의 coupon-exclusion.ts
      if (String(row.it_nocoupon ?? "0") === "1" && hasNoCoupon) {
        await this.db.execute(sql`UPDATE shop_products SET no_coupon = true WHERE id = ${id}::uuid`);
        noCoupon += 1;
      }
      const point = itemPoint(row as Record<string, unknown>);
      if (point && hasItemPoint) {
        await this.db.execute(sql`
          UPDATE shop_products SET point_mode = ${point.mode}, point_value = ${point.value} WHERE id = ${id}::uuid
        `);
        itemPoints += 1;
      }
      const own = itemShipping(row as Record<string, unknown>);
      if (own) {
        perItemShipping += 1;
        const method = String(row.it_sc_method ?? "0").trim();
        if (method === "1") codShipping += 1;
        if (method === "2") choiceShipping += 1;
        if (hasItemShipping) {
          await this.db.execute(sql`
            UPDATE shop_products SET shipping_fee = ${own.fee}, shipping_free_over = ${own.freeOver},
                   shipping_per_qty = ${own.perQty}
            WHERE id = ${id}::uuid
          `);
        }
        if (method === "1" && hasCod) {
          await this.db.execute(sql`UPDATE shop_products SET shipping_cod = true WHERE id = ${id}::uuid`);
        }
        if (method === "2" && hasChoice) {
          await this.db.execute(sql`UPDATE shop_products SET shipping_choice = true WHERE id = ${id}::uuid`);
        }
      }
      shopUrls.push([legacyKey.item(itId), `/shop/${encodeURIComponent(slug)}`, id]);
      result.shop.products += 1;

      /*
       * 상품정보 제공고시 — 영카트는 품목 키와 "항목 키 → 값" 을 PHP serialize 로 둔다.
       * 키를 그대로 옮기고 이름은 쇼핑몰 플러그인의 품목 표가 붙인다(영카트와 같은 키).
       * 옮기지 않으면 법이 요구하는 표가 이전한 날 모든 상품에서 사라진다.
       */
      const infoPairs = parsePhpStringMap(row.it_info_value as string | null);
      if (infoPairs === null) infoUnreadable += 1;
      else if (hasInfoNotice && infoPairs.length) {
        const type = String(row.it_info_gubun ?? "").trim() || null;
        const items = infoPairs
          .map(([key, value]) => ({ key: key.slice(0, 100), value: htmlToPlain(value, looksLikeHtml(value)).slice(0, 1000) }))
          .slice(0, 40);
        await this.db.execute(sql`
          UPDATE shop_products SET info_notice = ${JSON.stringify({ type, items })}::jsonb WHERE id = ${id}::uuid
        `);
        infoNotices += 1;
      }
    }

    if (infoNotices) warnings.push(`상품 ${infoNotices}개의 상품정보 제공고시를 옮겼습니다.`);
    if (perItemShipping) {
      warnings.push(
        hasItemShipping
          ? `상품 ${perItemShipping}개의 상품별 배송비(조건부 무료 · 유료 · 수량별)를 옮겼습니다.`
          : `상품별 배송비를 쓰던 상품 ${perItemShipping}개는 쇼핑몰 기본 배송비로 옮겼습니다 — 쇼핑몰 플러그인을 업데이트한 뒤 다시 옮기면 상품별 배송비도 옮겨집니다.`,
      );
    }
    if (noCoupon) warnings.push(`쿠폰 적용 제외로 정한 분류 · 상품 ${noCoupon}개를 옮겼습니다 — 주문 전체 쿠폰도 그 상품은 깎지 않습니다.`);
    if (itemPoints) warnings.push(`상품 ${itemPoints}개의 상품별 구매 적립을 옮겼습니다 — 포인트 확장이 켜져 있어야 쌓입니다.`);
    if (buyQtyLimited) warnings.push(`상품 ${buyQtyLimited}개의 최소 · 최대 구매수량을 옮겼습니다.`);
    if (codShipping && hasItemShipping && hasCod) {
      warnings.push(`착불로 받던 상품 ${codShipping}개를 착불로 옮겼습니다 — 배송비를 결제에 넣지 않고 받을 때 낸다고 알립니다.`);
    }
    if (choiceShipping && hasItemShipping && hasChoice) {
      warnings.push(
        `배송비 결제를 손님이 고르게 한 상품(사용자선택) ${choiceShipping}개를 옮겼습니다 — 손님이 주문서에서 선불 · 착불을 고르고, 고르지 않으면 선불입니다.`,
      );
    } else if (choiceShipping && hasItemShipping) {
      warnings.push(
        `배송비 결제를 손님이 고르게 한 상품(사용자선택) ${choiceShipping}개는 선불로 옮겼습니다 — 쇼핑몰 플러그인을 업데이트하면 손님이 고를 수 있습니다.`,
      );
    }
    if (infoUnreadable) {
      warnings.push(
        `상품 ${infoUnreadable}개의 상품정보 제공고시(it_info_value)를 읽지 못해 비워 두었습니다 — 관리자 → 상품에서 다시 적어주세요.`,
      );
    }
    if (itemMap.size) await this.ensureRouterPage("shop", warnings);
    // 옛 상품 · 분류 주소(`/shop/item.php?it_id=…` · `/shop/list.php?ca_id=…`) → 새 주소
    await this.saveLegacyUrls(shopUrls, result);
    // 쇼핑몰 첫 화면과 쿠폰존(영카트 메뉴에 흔히 걸린다) — 쿠폰 자체는 옮기지 않지만 주소는 새 쿠폰존으로 잇는다
    if (itemMap.size) {
      await this.saveLegacyUrls([
        [legacyKey.path("shop/index.php"), "/shop", null],
        [legacyKey.path("shop/couponzone.php"), "/shop/coupon-zone", null],
        // 영카트 머리 메뉴의 "사용후기" · "상품문의" 모아보기
        [legacyKey.path("shop/itemuselist.php"), "/shop/reviews", null],
        [legacyKey.path("shop/itemqalist.php"), "/shop/qna", null],
      ], result);
    }

    // ── 3. 옵션 ──
    //
    // 조합형 옵션(색상+사이즈)은 Brick 의 단층 모델로 표현할 수 없으므로
    // 조합을 하나의 이름으로 펼친다. 영카트도 화면에서 한 줄로 보여주므로
    // 사용자가 보는 것은 같다.
    //
    // 추가옵션(io_type 1 — 쇼핑백 · 선물 포장)은 추가옵션으로 — 예전에는 선택옵션으로 옮겨
    // 쇼핑백이 "상품가 + 1,000원" 짜리 상품 변형이 되었고, 쇼핑백을 고르면 상품 없이 쇼핑백 값에 상품을 팔았다.
    let supplyOptions = 0;
    if (tables.has(`${prefix}${YC_TABLES.itemOption}`)) {
      const perItem = new Map<string, number>();
      for (const row of readRows(dump, `${prefix}${YC_TABLES.itemOption}`, tables)) {
        const productId = itemMap.get(String(row.it_id ?? "").trim());
        if (!productId) continue;
        const opt = parseItemOption(row as never);
        if (!opt) continue;

        const order = perItem.get(productId) ?? 0;
        perItem.set(productId, order + 1);
        try {
          await this.db.execute(sql`
            INSERT INTO shop_product_options
              (id, product_id, name, extra_price, stock, sort_order, is_active, kind)
            VALUES (${uuidv7()}, ${productId}::uuid, ${opt.name}, ${opt.extraPrice},
                    ${opt.stock}, ${order}, true, ${opt.kind})
          `);
          result.shop.options += 1;
          if (opt.kind === "supply") supplyOptions += 1;
        } catch (err) {
          // 같은 이름의 옵션이 두 번 있으면 건너뛴다 (영카트에서 가능하다)
          this.log.warn(`옵션 이전 실패 (${opt.name}): ${String(err)}`);
        }
      }
    }

    if (supplyOptions) {
      warnings.push(`추가옵션 ${supplyOptions}개를 옮겼습니다 — 상품가에 더하지 않고 그 금액만 받고, 상품과 함께일 때만 고를 수 있습니다.`);
    }

    // ── 4. 주문 ──
    /** 영카트 od_id → Brick 주문 uuid */
    const orderMap = new Map<string, string>();

    for (const row of readRows(dump, `${prefix}${YC_TABLES.order}`, tables)) {
      const odId = String(row.od_id ?? "").trim();
      if (!odId) continue;

      // 주문번호는 영카트의 od_id 를 그대로 쓴다 — 고객이 알고 있는 번호이고,
      // 문의가 오면 그 번호로 찾아야 한다.
      const orderNo = odId.slice(0, 30);
      const { rows: existing } = await this.db.execute(sql`
        SELECT id FROM shop_orders WHERE order_no = ${orderNo} LIMIT 1
      `);
      if (existing[0]) {
        orderMap.set(odId, String(existing[0].id));
        result.shop.skipped += 1;
        continue;
      }

      const { status, paymentStatus } = orderStatus(row.od_status);
      const addr = address(row as never);
      const cartPrice = Math.max(0, Math.floor(Number(row.od_cart_price ?? 0)) || 0);
      const sendCost = Math.max(0, Math.floor(Number(row.od_send_cost ?? 0)) || 0);
      const total = Math.max(0, Math.floor(Number(row.od_receipt_price ?? 0)) || 0);
      // 금액이 맞지 않으면 총액을 신뢰한다 — 실제로 받은 돈이 그것이다.
      // discount 로 차액을 흡수해 subtotal - discount + shipping = total 을 지킨다.
      const discount = Math.max(0, cartPrice + sendCost - total);
      const createdAt = parseGnuDate(row.od_time) ?? new Date();
      const id = uuidv7();

      await this.db.execute(sql`
        INSERT INTO shop_orders
          (id, order_no, user_id, status, subtotal, discount, shipping_fee, total,
           payment_method, payment_status, paid_at,
           orderer_name, orderer_phone, orderer_email,
           receiver_name, receiver_phone, postcode, address1, address2, delivery_memo, hope_date,
           created_at, updated_at, imported_from)
        VALUES
          (${id}, ${orderNo},
           ${memberMap.get(String(row.mb_id ?? "")) ? sql`${memberMap.get(String(row.mb_id))}::uuid` : sql`NULL`},
           ${status}, ${cartPrice}, ${discount}, ${sendCost}, ${total},
           ${paymentMethod(row.od_settle_case)}, ${paymentStatus},
           ${paymentStatus === "paid" ? createdAt : null},
           ${String(row.od_name ?? "(이름 없음)").slice(0, 100)},
           ${String(row.od_tel ?? row.od_hp ?? "").slice(0, 30) || "-"},
           ${String(row.od_email ?? "").slice(0, 255) || null},
           ${String(row.od_b_name ?? row.od_name ?? "(이름 없음)").slice(0, 100)},
           ${String(row.od_b_tel ?? row.od_b_hp ?? row.od_tel ?? "").slice(0, 30) || "-"},
           ${postcode(row as never)}, ${addr.address1}, ${addr.address2},
           ${String(row.od_memo ?? "").slice(0, 500) || null},
           -- 희망배송일 — 영카트는 고르지 않은 주문에 "0000-00-00" 을 둔다
           ${youngcartOrderHopeDate(row.od_hope_date)},
           ${createdAt}, ${createdAt},
           -- 옮겨 온 주문 표시 — 미결제 자동 취소가 몇 년 전 미입금 주문을 한꺼번에 취소해
           -- 차감한 적 없는 재고를 되돌리고 옛 손님에게 메일을 보내지 않게 한다
           'youngcart')
      `);
      orderMap.set(odId, id);
      result.shop.orders += 1;
    }

    // ── 5. 주문 항목 ──
    //
    // 영카트는 장바구니 테이블이 주문 항목을 겸한다. od_id 가 있으면 주문된 것이고,
    // 없으면 아직 장바구니다(옮기지 않는다 — 옮길 의미가 없다).
    if (tables.has(`${prefix}${YC_TABLES.cart}`)) {
      // 멱등: 이미 항목이 들어 있는 주문은 건너뛴다.
      //
      // 주문 자체를 건너뛰는 것만으로는 부족하다 — 항목 루프는 장바구니 테이블을
      // 훑으므로 다시 실행하면 같은 항목이 또 들어간다(실제로 재실행에서 10개가 됐다).
      // "새로 만든 주문만" 으로 판단하지 않는 이유: 이전이 중간에 실패해
      // 주문은 있고 항목은 없는 상태가 남을 수 있고, 그때 다시 채워야 한다.
      const filled = new Set<string>();
      const { rows: existingItems } = await this.db.execute(sql`
        SELECT DISTINCT order_id FROM shop_order_items
      `);
      for (const r of existingItems) filled.add(String(r.order_id));

      for (const row of readRows(dump, `${prefix}${YC_TABLES.cart}`, tables)) {
        const odId = String(row.od_id ?? "").trim();
        if (!odId) continue;
        const orderId = orderMap.get(odId);
        if (!orderId) continue;
        if (filled.has(orderId)) continue;

        const qty = Math.max(1, Math.floor(Number(row.ct_qty ?? 1)) || 1);
        // 추가옵션 줄(io_type 1)은 io_price 만이 단가다 — 영카트도 SUM(IF(io_type = 1, io_price * ct_qty, …)) 로 센다.
        // ct_price(상품가)를 더하면 쇼핑백 한 장이 상품 한 개 값으로 매출 · 환불에 잡힌다.
        const isSupply = String(row.io_type ?? "0").trim() === "1";
        const unitPrice = isSupply ? 0 : Math.max(0, Math.floor(Number(row.ct_price ?? 0)) || 0);
        // 옵션 추가금은 별도 컬럼(io_price)에 있다. 단가에 더해 두면
        // 나중에 "이 항목이 얼마였는가"가 맞는다.
        const optPrice = isSupply
          ? Math.max(0, Math.floor(Number(row.io_price ?? 0)) || 0)
          : Math.floor(Number(row.io_price ?? 0)) || 0;

        await this.db.execute(sql`
          INSERT INTO shop_order_items
            (id, order_id, product_id, option_id, product_name, option_name,
             unit_price, quantity, line_total, tax_free, is_supply)
          VALUES
            (${uuidv7()}, ${orderId}::uuid,
             ${itemMap.get(String(row.it_id ?? "")) ? sql`${itemMap.get(String(row.it_id))}::uuid` : sql`NULL`},
             NULL,
             ${String(row.it_name ?? "(상품 없음)").slice(0, 300)},
             ${String(row.ct_option ?? "").slice(0, 200) || null},
             ${unitPrice + optPrice}, ${qty}, ${(unitPrice + optPrice) * qty},
             -- 과거 주문의 면세 여부도 스냅샷으로 남긴다. 부가세 신고 자료가
             -- 이전한 주문까지 포함하므로, 없으면 과세로 잡혀 세금이 늘어난다.
             ${String(row.io_notax ?? row.it_notax ?? "0") === "1"}, ${isSupply})
        `);
        result.shop.orderItems += 1;
      }
    }

    // 판매수량을 주문 항목에서 다시 센다.
    // 주문을 넣을 때 하나씩 올리면 중간에 실패했을 때 어긋난다.
    await this.db.execute(sql`
      UPDATE shop_products p SET sold_count = coalesce(agg.n, 0)
      FROM (
        SELECT oi.product_id, sum(oi.quantity) AS n
        FROM shop_order_items oi
        JOIN shop_orders o ON o.id = oi.order_id
        -- 추가옵션(쇼핑백)은 상품 판매수량이 아니다 — 주문할 때와 같은 규칙(orders.ts)
        WHERE o.status NOT IN ('cancelled', 'refunded') AND oi.product_id IS NOT NULL AND NOT oi.is_supply
        GROUP BY oi.product_id
      ) AS agg
      WHERE p.id = agg.product_id
    `);

    await this.importWishlist(dump, tables, prefix, memberMap, itemMap, result, warnings);
    await this.importItemReviews(dump, tables, prefix, memberMap, itemMap, fixMedia, result, warnings);
    await this.importShopEvents(dump, tables, prefix, itemMap, result, warnings);
    await this.importCoupons(dump, tables, prefix, memberMap, itemMap, catMap, result, warnings);
  }

  /**
   * 위시리스트(`g5_shop_wish`).
   *
   * 옮기지 않으면 회원이 몇 년 담아 둔 목록이 로그인하는 순간 비어 있다 —
   * 사이트를 옮겼다는 사실을 손님이 가장 먼저 알아채는 자리다.
   * 비회원이 담은 것은 옮기지 않는다(그누보드도 회원만 담는다).
   */
  private async importWishlist(
    dump: string,
    tables: Map<string, DumpTable>,
    prefix: string,
    memberMap: Map<string, string>,
    itemMap: Map<string, string>,
    result: RunResult,
    warnings: string[],
  ): Promise<void> {
    const table = `${prefix}shop_wish`;
    if (!tables.has(table) || !(await this.tableExists("shop_wishlist"))) return;
    let created = 0;
    for (const row of readRows(dump, table, tables)) {
      const userId = memberMap.get(String(row.mb_id ?? "").trim());
      const productId = itemMap.get(String(row.it_id ?? "").trim());
      if (!userId || !productId) continue;
      const { rows } = await this.db.execute(sql`
        INSERT INTO shop_wishlist (id, user_id, product_id, created_at)
        VALUES (${uuidv7()}, ${userId}::uuid, ${productId}::uuid,
                ${parseGnuDate(row.wi_time) ?? new Date()})
        ON CONFLICT DO NOTHING
        RETURNING id
      `);
      if (rows.length) created += 1;
    }
    if (created) {
      result.wishlist.created += created;
      warnings.push(`위시리스트 ${created}건을 옮겼습니다.`);
    }
  }

  /**
   * 상품 후기(`g5_shop_item_use`) · 상품 문의(`g5_shop_item_qa`).
   *
   * 예전에는 "구매 검증을 다시 할 수 없다" · "개인정보가 있다" 며 옮기지 않았다. 그러면 몇 년 쌓인
   * 후기가 이전한 날 0건이 되고, 후기 · 문의 모아보기(`/shop/reviews` · `/shop/qna`)가 비어서 열린다.
   * 둘 다 풀 수 있는 이유였다:
   *
   * - **구매 인증** — 주문을 함께 옮기므로 다시 확인할 수 있다. 쓴 회원의 옮긴 주문에 그 상품이
   *   결제된 채로 들어 있으면 그 주문번호를 근거로 남긴다(Brick 이 후기를 쓸 때 보는 조건과 같다 —
   *   `brick-shop` 의 `findPurchase`). 근거가 없으면 인증 표시 없이 옮긴다. 영카트의 `is_confirm` 은
   *   구매 확인이 아니라 운영자 승인이다 — 승인 전 후기는 숨긴 채로 옮긴다(영카트에서도 안 보였다).
   * - **개인정보** — 문의자의 이메일 · 휴대폰(`iq_email` · `iq_hp`)과 비밀번호는 옮기지 않는다.
   *   비밀 문의는 비밀인 채로 옮긴다(쓴 회원과 운영자만 본다 — 비회원의 비밀 문의는 운영자만).
   * - **탈퇴한 회원** — Brick 이 탈퇴할 때 하는 일을 그대로 한다(데이터 파기): 후기는 "탈퇴한 회원" 으로
   *   남기고, 비밀 문의는 옮기지 않고, 공개 문의는 "탈퇴한 회원" 으로 남긴다.
   *
   * 다시 실행해도 같은 글이 두 번 들어가지 않는다 — 원래 번호를 `imported_key` 에 남긴다.
   */
  private async importItemReviews(
    dump: string,
    tables: Map<string, DumpTable>,
    prefix: string,
    memberMap: Map<string, string>,
    itemMap: Map<string, string>,
    fixMedia: (html: string) => string,
    result: RunResult,
    warnings: string[],
  ): Promise<void> {
    const useTable = `${prefix}${YC_TABLES.itemUse}`;
    const qaTable = `${prefix}${YC_TABLES.itemQa}`;
    if (!tables.has(useTable) && !tables.has(qaTable)) return;
    if (
      !(await this.columnsExist("shop_reviews", ["imported_key"])) ||
      !(await this.columnsExist("shop_inquiries", ["imported_key"]))
    ) {
      warnings.push("쇼핑몰 플러그인이 낡아 상품 후기 · 문의를 옮기지 않았습니다. brick-shop 을 업데이트하고 다시 실행해주세요.");
      return;
    }
    const left = new Set<string>();
    for (const row of readRows(dump, `${prefix}member`, tables)) {
      if (String(row.mb_leave_date ?? "").trim()) left.add(String(row.mb_id ?? "").trim());
    }
    /** 영카트 본문 → 평문. 에디터를 쓰면 HTML, 아니면 평문이다 — 표시가 없어 태그로 가린다 */
    const text = (v: unknown) => htmlToPlain(v, looksLikeHtml(v));
    /** 쓴 사람 — 탈퇴했으면 Brick 의 탈퇴 처리와 같게 익명으로 */
    const writer = (mbId: unknown, name: unknown) => {
      const gnu = String(mbId ?? "").trim();
      if (gnu && left.has(gnu)) return { userId: null, name: "탈퇴한 회원", left: true };
      const userId = gnu ? memberMap.get(gnu) ?? null : null;
      return { userId, name: String(name ?? "").trim().slice(0, 100) || gnu || "손님", left: false };
    };
    const touched = new Set<string>();
    let noProduct = 0;
    let badScore = 0;

    // ── 후기 ──
    for (const row of tables.has(useTable) ? readRows(dump, useTable, tables) : []) {
      const isId = String(row.is_id ?? "").trim();
      const productId = itemMap.get(String(row.it_id ?? "").trim());
      if (!isId) continue;
      if (!productId) { noProduct += 1; continue; }
      const rating = Math.floor(Number(row.is_score));
      // 별점을 지어내지 않는다 — 1~5 가 아니면 옮기지 않고 알린다
      if (!(rating >= 1 && rating <= 5)) { badScore += 1; continue; }
      const html = fixMedia(String(row.is_content ?? ""));
      const subject = text(row.is_subject).replace(/\s+/g, " ");
      const body = text(html);
      // 영카트 후기에는 제목이 있고 Brick 후기에는 없다 — 본문이 제목으로 시작하지 않으면 첫 줄에 둔다
      const content = subject && !body.startsWith(subject) ? (body ? `${subject}\n\n${body}` : subject) : body;
      if (!content) continue;
      const w = writer(row.mb_id, row.is_name);
      let orderNo: string | null = null;
      if (w.userId) {
        const { rows: bought } = await this.db.execute(sql`
          SELECT o.order_no FROM shop_order_items i JOIN shop_orders o ON o.id = i.order_id
          WHERE i.product_id = ${productId}::uuid AND o.user_id = ${w.userId}::uuid
            AND o.status IN ('paid', 'preparing', 'shipped', 'delivered')
          ORDER BY o.created_at DESC LIMIT 1
        `);
        orderNo = bought[0] ? String(bought[0].order_no) : null;
      }
      const reply = text(row.is_reply_content) || text(row.is_reply_subject);
      const createdAt = parseGnuDate(row.is_time) ?? new Date();
      const { rows: made } = await this.db.execute(sql`
        INSERT INTO shop_reviews
          (id, product_id, user_id, author_name, order_no, rating, content, images,
           admin_reply, is_visible, created_at, updated_at, imported_key)
        VALUES
          (${uuidv7()}, ${productId}::uuid, ${w.userId ? sql`${w.userId}::uuid` : sql`NULL`}, ${w.name},
           ${orderNo}, ${rating}, ${content},
           ${JSON.stringify(publicUrls(imgSources(html), { max: 5 }))}::jsonb,
           -- 영카트는 답한 때를 남기지 않는다 — 답한 때(admin_replied_at)는 비워 둔다
           ${reply || null},
           ${row.is_confirm === undefined || row.is_confirm === null ? true : Number(row.is_confirm) === 1},
           ${createdAt}, ${createdAt}, ${`yc:use:${isId}`.slice(0, 40)})
        -- 원래 번호(다시 실행) 또는 상품당 1인 1회(영카트에서 한 회원이 두 번 쓴 경우)
        ON CONFLICT DO NOTHING
        RETURNING id
      `);
      if (!made.length) continue;
      touched.add(productId);
      result.itemReviews.created += 1;
      if (orderNo) result.itemReviews.verified += 1;
    }

    // ── 문의 ──
    let secretLeft = 0;
    for (const row of tables.has(qaTable) ? readRows(dump, qaTable, tables) : []) {
      const iqId = String(row.iq_id ?? "").trim();
      const productId = itemMap.get(String(row.it_id ?? "").trim());
      if (!iqId) continue;
      if (!productId) { noProduct += 1; continue; }
      const secret = Number(row.iq_secret ?? 0) === 1;
      const w = writer(row.mb_id, row.iq_name);
      // 탈퇴하면 비밀 문의를 지운다(배송지 · 연락처를 적는다) — 이전으로 되살리지 않는다
      if (w.left && secret) { secretLeft += 1; continue; }
      const question = text(fixMedia(String(row.iq_question ?? "")));
      const title = (text(row.iq_subject).replace(/\s+/g, " ") || question.replace(/\s+/g, " ")).slice(0, 300);
      if (!title || !question) continue;
      const answer = text(fixMedia(String(row.iq_answer ?? "")));
      const createdAt = parseGnuDate(row.iq_time) ?? new Date();
      const { rows: made } = await this.db.execute(sql`
        INSERT INTO shop_inquiries
          (id, product_id, user_id, author_name, title, content, is_secret, status,
           admin_reply, created_at, imported_key)
        VALUES
          (${uuidv7()}, ${productId}::uuid, ${w.userId ? sql`${w.userId}::uuid` : sql`NULL`}, ${w.name},
           ${title}, ${question}, ${secret}, ${answer ? "answered" : "open"},
           ${answer || null}, ${createdAt}, ${`yc:qa:${iqId}`.slice(0, 40)})
        ON CONFLICT DO NOTHING
        RETURNING id
      `);
      if (!made.length) continue;
      touched.add(productId);
      result.itemInquiries.created += 1;
    }

    // 상품의 후기 수 · 별점 합 · 문의 수를 다시 센다 (상품 목록 · 별점 정렬이 이 칸을 본다)
    if (touched.size) {
      const ids = sql.join([...touched].map((id) => sql`${id}::uuid`), sql`, `);
      await this.db.execute(sql`
        UPDATE shop_products p SET
          review_count = (SELECT count(*) FROM shop_reviews r WHERE r.product_id = p.id AND r.is_visible = true),
          rating_sum = (SELECT coalesce(sum(r.rating), 0) FROM shop_reviews r WHERE r.product_id = p.id AND r.is_visible = true),
          inquiry_count = (SELECT count(*) FROM shop_inquiries q WHERE q.product_id = p.id)
        WHERE p.id IN (${ids})
      `);
    }

    const { created, verified } = result.itemReviews;
    if (created || result.itemInquiries.created) {
      warnings.push(
        `상품 후기 ${created}건(옮긴 주문으로 구매가 확인된 ${verified}건은 구매 인증 표시)과 상품 문의 ${result.itemInquiries.created}건을 옮겼습니다.`,
      );
    }
    if (noProduct) warnings.push(`상품 후기 · 문의 ${noProduct}건은 상품이 없어(옮기지 않은 상품) 옮기지 않았습니다.`);
    if (badScore) warnings.push(`상품 후기 ${badScore}건은 별점이 1~5 가 아니라 옮기지 않았습니다 — 별점을 지어내지 않습니다.`);
    if (secretLeft) warnings.push(`탈퇴한 회원의 비밀 상품 문의 ${secretLeft}건은 옮기지 않았습니다(Brick 은 탈퇴하면 비밀 문의를 지웁니다).`);
  }

  /**
   * 기획전(`g5_shop_event` · `g5_shop_event_item`)과 유형별 진열(`g5_shop_item.it_type1~5`).
   *
   * 예전에는 "진열 구성이 달라 관리자에서 새로 만드는 편이 빠르다" 며 버렸다. 그런데 Brick 에도 기획전
   * (이름 · 소개 · 상품 순서 · 숨김)이 있고 영카트 기획전과 모양이 같다 — 상품이 수십 개인 기획전을
   * 손으로 다시 고르는 것은 빠르지 않다. 영카트 첫 화면의 "히트 · 추천 · 최신 · 인기 · 할인" 진열도
   * 상품마다 켠 표시(it_type1~5)라 옮기지 않으면 첫 화면 구성이 통째로 사라진다 — 유형마다 기획전 하나로 옮긴다.
   *
   * - 주소: 기획전은 `/shop/event/event-<ev_id>`, 유형은 `/shop/event/hit` 처럼. 옛 `shop/event.php?ev_id=` ·
   *   `shop/listtype.php?type=` 은 그리로 잇는다.
   * - 소개는 평문이다(`ev_head_html` 의 글자만) — Brick 기획전 소개는 HTML 을 받지 않는다. 꾸밈 · 사진 · 아래 HTML
   *   (`ev_tail_html`)은 옮기지 않고 몇 개인지 알린다.
   * - 같은 주소의 기획전이 이미 있으면 건드리지 않는다 — 운영자가 만든 것이거나 지난번에 옮긴 것이다(다시 실행).
   */
  /**
   * 쇼핑몰 설정 (g5_shop_default) — 배송비(de_send_cost_*) · 희망배송일(de_hope_date_*) · 장바구니 보관 기간(de_cart_keep_term).
   * 배송비를 옮기지 않으면 이전한 날부터 Brick 의 기본값(3,000원 · 50,000원 이상 무료)으로 받는다.
   *
   * 항목마다 같은 규칙이다: 설정에 그 항목이 아직 없으면 옮기고 알린다. 이미 있으면(운영자가 저장했거나 지난번에 옮겼다)
   * 덮지 않는다 — 같은 값이면 조용히, 다르면 영카트의 값을 알린다. 다시 실행해도 운영자가 고친 값을 되돌리지 않는다.
   */
  private async importShopShipping(
    dump: string,
    tables: Map<string, DumpTable>,
    prefix: string,
    warnings: string[],
  ): Promise<void> {
    const [raw] = readRows(dump, `${prefix}${YC_TABLES.default}`, tables);
    const row = raw as Record<string, unknown> | undefined;
    const won = (n: number) => `${n.toLocaleString("ko-KR")}원`;
    type Item = {
      patch: Record<string, unknown>; present: string; moved: string; kept: string;
      /** 이미 있을 때 "같다" 로 볼 조건 — 기본은 옮길 값이 모두 같을 때 */
      same?: (cur: Record<string, unknown>) => boolean;
    };
    const items: Item[] = [];

    const shipping = youngcartShipping(row);
    if (shipping) {
      const steps = shipping.shippingSteps
        ? shipping.shippingSteps.split("\n").map((l) => { const [o, f] = l.split("|").map(Number); return `${won(o)} 이상 ${won(f)}`; })
        : [];
      const said = shipping.shippingFee === 0 && shipping.freeShippingOver === 0
        ? "무료배송"
        : [`기본 ${won(shipping.shippingFee)}`, ...steps, `${won(shipping.freeShippingOver)} 이상 무료`].join(" · ");
      items.push({
        patch: shipping, present: "shippingFee",
        moved: `영카트의 배송비를 옮겼습니다 — ${said}.`,
        kept: `쇼핑몰 설정이 이미 저장되어 있어 배송비를 덮지 않았습니다. 영카트의 배송비는 ${said} 였습니다 — 관리자 → 쇼핑몰 설정에서 맞춰 주세요.`,
      });
    }
    const hope = youngcartHopeDate(row);
    if (hope) {
      const said = `희망배송일(${hope.hopeDateAfter}일 뒤부터 ${hope.hopeDateDays}일)`;
      items.push({
        patch: hope, present: "hopeDateUse",
        // 켜져 있으면 됐다 — 운영자가 며칠 뒤 · 날 수를 바꿨어도 그 가게의 선택이다
        same: (cur) => cur.hopeDateUse === true,
        moved: `영카트의 ${said}을 옮겼습니다.`,
        kept: `쇼핑몰 설정이 이미 저장되어 있어 ${said}을 켜지 않았습니다 — 관리자 → 쇼핑몰 설정에서 켜 주세요.`,
      });
    }
    const keep = youngcartCartKeep(row);
    if (keep) {
      const said = `장바구니 보관 기간(${keep.cartKeepDays}일)`;
      items.push({
        patch: keep, present: "cartKeepDays",
        moved: `영카트의 ${said}을 옮겼습니다 — 담은 지 ${keep.cartKeepDays}일이 지난 상품은 장바구니에서 빠집니다.`,
        kept: `쇼핑몰 설정이 이미 저장되어 있어 ${said}을 맞추지 않았습니다 — 관리자 → 쇼핑몰 설정에서 맞춰 주세요.`,
      });
    }
    if (!items.length) return;

    const { rows: had } = await this.db.execute(sql`
      SELECT value FROM site_settings WHERE key = 'plugin:brick-shop:settings' LIMIT 1
    `);
    const current = (had[0]?.value ?? {}) as Record<string, unknown>;
    const patch: Record<string, unknown> = {};
    for (const it of items) {
      if (it.present in current) {
        // 이미 있다 — 같은 값이면 조용히(다시 실행), 다르면 덮지 않고 알린다
        const same = it.same
          ? it.same(current)
          : Object.entries(it.patch).every(([k, v]) => String(current[k] ?? "") === String(v));
        if (!same) warnings.push(it.kept);
        continue;
      }
      Object.assign(patch, it.patch);
      warnings.push(it.moved);
    }
    if (Object.keys(patch).length) await this.upsertShopSettings(patch);
  }

  /** 쇼핑몰 설정에 값을 더한다 (저장된 다른 값은 그대로) */
  private async upsertShopSettings(patch: Record<string, unknown>): Promise<void> {
    await this.db.execute(sql`
      INSERT INTO site_settings (key, value, updated_at)
      VALUES ('plugin:brick-shop:settings', ${JSON.stringify(patch)}::jsonb, now())
      ON CONFLICT (key) DO UPDATE SET value = site_settings.value || ${JSON.stringify(patch)}::jsonb, updated_at = now()
    `);
  }

  private async importShopEvents(
    dump: string,
    tables: Map<string, DumpTable>,
    prefix: string,
    itemMap: Map<string, string>,
    result: RunResult,
    warnings: string[],
  ): Promise<void> {
    if (!(await this.tableExists("shop_collections")) || !itemMap.size) return;
    const urls: Array<[string, string, string | null]> = [];
    let existed = 0;
    let decorated = 0;
    /** 기획전 하나를 만든다 — 같은 주소가 있으면 null (건드리지 않는다) */
    const create = async (
      slug: string, title: string, description: string | null, visible: boolean, order: number, productIds: string[],
    ): Promise<string | null> => {
      const id = uuidv7();
      const { rows } = await this.db.execute(sql`
        INSERT INTO shop_collections (id, slug, title, description, is_visible, sort_order)
        VALUES (${id}, ${slug}, ${title.slice(0, 200)}, ${description}, ${visible}, ${order})
        ON CONFLICT (slug) DO NOTHING
        RETURNING id
      `);
      if (!rows.length) { existed += 1; return null; }
      const ids = [...new Set(productIds)];
      for (let i = 0; i < ids.length; i += 500) {
        const chunk = ids.slice(i, i + 500);
        await this.db.execute(sql`
          INSERT INTO shop_collection_items (collection_id, product_id, sort_order)
          VALUES ${sql.join(chunk.map((pid, j) => sql`(${id}::uuid, ${pid}::uuid, ${i + j})`), sql`, `)}
          ON CONFLICT DO NOTHING
        `);
      }
      result.collections.created += 1;
      result.collections.items += ids.length;
      return id;
    };

    // ── 기획전 ──
    const evTable = `${prefix}shop_event`;
    if (tables.has(evTable)) {
      const itemsOf = new Map<string, string[]>();
      for (const row of tables.has(`${prefix}shop_event_item`) ? readRows(dump, `${prefix}shop_event_item`, tables) : []) {
        const productId = itemMap.get(String(row.it_id ?? "").trim());
        const evId = String(row.ev_id ?? "").trim();
        if (productId && evId) itemsOf.set(evId, [...(itemsOf.get(evId) ?? []), productId]);
      }
      for (const row of readRows(dump, evTable, tables)) {
        const evId = String(row.ev_id ?? "").trim();
        if (!/^\d{1,10}$/.test(evId)) continue;
        const head = String(row.ev_head_html ?? "");
        const tail = String(row.ev_tail_html ?? "");
        if (/<img\b/i.test(head) || tail.trim()) decorated += 1;
        const title = htmlToPlain(row.ev_subject, true).replace(/\s+/g, " ") || `기획전 ${evId}`;
        const description = htmlToPlain(head, looksLikeHtml(head)).slice(0, 2000) || null;
        const slug = `event-${evId}`;
        await create(slug, title, description, Number(row.ev_use ?? 0) === 1, Number(evId), itemsOf.get(evId) ?? []);
        urls.push([legacyKey.shopEvent(evId), `/shop/event/${slug}`, null]);
      }
    }

    // ── 유형별 진열 (히트 · 추천 · 최신 · 인기 · 할인) ──
    const itemRows = [...readRows(dump, `${prefix}${YC_TABLES.item}`, tables)]
      .sort((a, b) => (Number(a.it_order ?? 0) || 0) - (Number(b.it_order ?? 0) || 0));
    for (const [n, slug, title] of YC_LIST_TYPES) {
      const ids = itemRows
        .filter((r) => Number(r[`it_type${n}`] ?? 0) === 1)
        .map((r) => itemMap.get(String(r.it_id ?? "").trim()))
        .filter((v): v is string => Boolean(v));
      if (!ids.length) continue;
      await create(slug, title, null, true, 1000 + n, ids);
      urls.push([legacyKey.shopType(n), `/shop/event/${slug}`, null]);
    }

    if (urls.length) {
      await this.saveLegacyUrls([...urls, [legacyKey.path("shop/event.php"), "/shop/event", null]], result);
    }
    if (result.collections.created) {
      warnings.push(`기획전 ${result.collections.created}개(상품 ${result.collections.items}개)를 옮겼습니다 — 영카트의 히트 · 추천 · 최신 · 인기 · 할인 진열도 기획전으로.`);
    }
    if (existed) warnings.push(`기획전 ${existed}개는 같은 주소의 기획전이 이미 있어 건드리지 않았습니다(다시 실행했다면 지난번에 옮긴 것입니다).`);
    if (decorated) {
      warnings.push(`기획전 ${decorated}개의 꾸밈(소개의 사진 · 아래 HTML)은 옮기지 않았습니다 — 소개는 글자만 옮깁니다. 관리자 → 기획전에서 다듬어 주세요.`);
    }
  }

  /**
   * 영카트 쿠폰(`g5_shop_coupon` · 쓴 기록 `g5_shop_coupon_log`) → 회원 쿠폰함.
   *
   * 예전에는 "구조가 달라 수동 이전을 권한다" 며 버렸다. 그러면 회원이 받아 둔 쿠폰이 옮긴 날 사라진다 —
   * 운영자는 누가 무엇을 받았는지 다시 찾아 손으로 줄 수 없다. 영카트 쿠폰 한 줄은 "한 회원에게 준 쿠폰
   * 하나"(`mb_id`, 또는 모든 회원이 한 번씩 쓰는 `'전체회원'`)이고, Brick 의 발급형 쿠폰(쿠폰함)과 뜻이 같다.
   *
   * 옮기는 것은 **지금 쓸 수 있는 것**만이다 — 영카트가 주문서에서 고르게 해 주는 조건 그대로:
   *   주문 금액 · 상품 · 분류 쿠폰(`cp_method` 2 · 0 · 1) · 기간이 남았다(`cp_end` ≥ 오늘) · 그 회원이 아직 쓰지
   *   않았다(쓴 기록이 없다). 상품 · 분류 쿠폰은 대상(`cp_target`)을 옮긴 상품 · 분류로 잇는다.
   * 배송비 쿠폰은 Brick 에 같은 것이 없어 옮기지 않고 몇 개인지 알린다 — 상품 금액에서 깎는 쿠폰으로 바꾸면
   * 운영자가 정하지 않은 할인이 된다.
   *
   * 분류 쿠폰은 **아래 분류가 없는 분류**의 것만 옮긴다 — 영카트는 상품의 분류가 대상과 같을 때만 깎고(`ca_id` ·
   * `ca_id2` · `ca_id3`) 아래 분류의 상품은 깎지 않는데, Brick 분류 쿠폰은 아래 분류까지 깎는다. 아래 분류가 있는
   * 분류의 쿠폰을 그대로 옮기면 영카트에서 깎이지 않던 상품까지 깎인다.
   *
   * 쿠폰 번호(`cp_id`)를 그대로 코드로 쓰고 발급형 · 1인 1회로 만든다 — 번호가 새어 나가도 쿠폰함에 받은
   * 회원만 쓴다. 같은 코드의 쿠폰이 이미 있으면 건드리지 않는다(다시 실행했거나 운영자가 만든 것).
   */
  private async importCoupons(
    dump: string,
    tables: Map<string, DumpTable>,
    prefix: string,
    memberMap: Map<string, string>,
    itemMap: Map<string, string>,
    catMap: Map<string, string>,
    result: RunResult,
    warnings: string[],
  ): Promise<void> {
    const cpTable = `${prefix}shop_coupon`;
    if (!tables.has(cpTable) || !(await this.tableExists("shop_user_coupons"))) return;
    // 쇼핑몰 플러그인이 낡아 대상 칸이 없으면 주문 금액 쿠폰만 옮긴다
    const canTarget = await this.columnsExist("shop_coupons", ["target_type", "target_product_id", "target_category_id"]);
    /** 아래 분류가 있는 영카트 분류 — 영카트 분류 번호는 부모 번호로 시작한다(10 → 1010) */
    const caIds = [...catMap.keys()];
    const hasChild = (caId: string) => caIds.some((c) => c.length > caId.length && c.startsWith(caId));
    const left = new Set<string>();
    for (const row of readRows(dump, `${prefix}member`, tables)) {
      if (String(row.mb_leave_date ?? "").trim()) left.add(String(row.mb_id ?? "").trim());
    }
    /** 쓴 기록 — 쿠폰 번호마다 쓴 회원 */
    const usedBy = new Map<string, Set<string>>();
    for (const row of tables.has(`${prefix}shop_coupon_log`) ? readRows(dump, `${prefix}shop_coupon_log`, tables) : []) {
      const cpId = String(row.cp_id ?? "").trim();
      const set = usedBy.get(cpId) ?? new Set<string>();
      set.add(String(row.mb_id ?? "").trim());
      usedBy.set(cpId, set);
    }
    // 영카트는 날짜를 한국 시각의 날로 비교한다 (G5_TIME_YMD)
    const today = new Date(Date.now() + 9 * 3600_000).toISOString().slice(0, 10);
    const day = (v: unknown) => {
      const d = String(v ?? "").trim();
      return /^\d{4}-\d\d-\d\d$/.test(d) && !d.startsWith("0000") ? d : null;
    };
    let expired = 0;
    let used = 0;
    let bad = 0;
    let existed = 0;
    let noTarget = 0;
    let parentCat = 0;
    for (const row of readRows(dump, cpTable, tables)) {
      const method = Number(row.cp_method);
      if (method === 3) continue; // 배송비 쿠폰 — 알림은 분석 단계의 "옮기지 않는 것" 에
      if (method !== 2 && method !== 0 && method !== 1) continue;
      const code = String(row.cp_id ?? "").trim();
      const end = day(row.cp_end);
      if (!code) continue;
      if (!end || end < today) { expired += 1; continue; }
      const percent = Number(row.cp_type) === 1;
      const value = Math.floor(Number(row.cp_price) || 0);
      // 0원 · 100% 넘는 쿠폰은 지어내지 않는다
      if (value <= 0 || (percent && value > 100) || code.length > 50) { bad += 1; continue; }
      // 대상 — 상품 · 분류 쿠폰은 옮긴 상품 · 분류로 잇는다. 대상을 못 찾으면 넓혀 옮기지 않는다
      let targetType = "order";
      let targetId: string | null = null;
      if (method === 0 || method === 1) {
        const target = String(row.cp_target ?? "").trim();
        if (method === 1 && catMap.has(target) && hasChild(target)) { parentCat += 1; continue; }
        targetId = (method === 0 ? itemMap.get(target) : catMap.get(target)) ?? null;
        if (!targetId || !canTarget) { noTarget += 1; continue; }
        targetType = method === 0 ? "product" : "category";
      }
      const owner = String(row.mb_id ?? "").trim();
      const usedSet = usedBy.get(code) ?? new Set<string>();
      const holders = owner === "전체회원"
        ? [...memberMap.entries()].filter(([gnu]) => !left.has(gnu) && !usedSet.has(gnu)).map(([, id]) => id)
        : !left.has(owner) && !usedSet.has(owner) && memberMap.has(owner) ? [memberMap.get(owner)!] : [];
      if (!holders.length) {
        if (usedSet.size) used += 1;
        continue;
      }
      const id = uuidv7();
      const start = day(row.cp_start);
      const max = Math.floor(Number(row.cp_maximum) || 0);
      const { rows: made } = await this.db.execute(sql`
        INSERT INTO shop_coupons
          (id, code, name, discount_type, discount_value, min_amount, max_discount,
           starts_at, ends_at, is_active, per_user_limit, requires_issue
           ${canTarget ? sql`, target_type, target_product_id, target_category_id` : sql``})
        VALUES
          (${id}, ${code}, ${(htmlToPlain(row.cp_subject, true).replace(/\s+/g, " ") || code).slice(0, 200)},
           ${percent ? "percent" : "fixed"}, ${value}, ${Math.max(0, Math.floor(Number(row.cp_minimum) || 0))},
           ${max > 0 ? max : null},
           ${start ? sql`${`${start}T00:00:00+09:00`}::timestamptz` : sql`NULL`},
           ${`${end}T23:59:59.999+09:00`}::timestamptz, true, 1, true
           ${canTarget ? sql`, ${targetType}, ${targetType === "product" ? targetId : null}::uuid, ${targetType === "category" ? targetId : null}::uuid` : sql``})
        ON CONFLICT (code) DO NOTHING
        RETURNING id
      `);
      if (!made.length) { existed += 1; continue; }
      for (let i = 0; i < holders.length; i += 500) {
        const chunk = holders.slice(i, i + 500);
        const { rows: given } = await this.db.execute(sql`
          INSERT INTO shop_user_coupons (id, coupon_id, user_id, issued_at)
          VALUES ${sql.join(chunk.map((uid) => sql`(${uuidv7()}, ${id}::uuid, ${uid}::uuid, ${parseGnuDate(String(row.cp_datetime ?? "")) ?? new Date()})`), sql`, `)}
          ON CONFLICT DO NOTHING
          RETURNING id
        `);
        result.coupons.issued += given.length;
      }
      result.coupons.created += 1;
    }
    if (result.coupons.created) {
      warnings.push(`아직 쓰지 않은 쿠폰 ${result.coupons.created}개를 회원 쿠폰함으로 ${result.coupons.issued}장 옮겼습니다(기간 · 할인 대상 그대로 · 1인 1회).`);
    }
    if (expired || used) warnings.push(`기간이 지난 쿠폰 ${expired}개 · 이미 쓴 쿠폰 ${used}개는 옮기지 않았습니다.`);
    if (bad) warnings.push(`할인액이 0원이거나 100%를 넘는 쿠폰 ${bad}개는 옮기지 않았습니다.`);
    if (noTarget) warnings.push(`할인 대상 상품 · 분류를 옮기지 못한 쿠폰 ${noTarget}개는 옮기지 않았습니다 — 주문 전체 쿠폰으로 넓히지 않습니다.`);
    if (parentCat) {
      warnings.push(`아래 분류가 있는 분류의 쿠폰 ${parentCat}개는 옮기지 않았습니다 — 영카트는 그 분류의 상품만 깎지만 Brick 분류 쿠폰은 아래 분류까지 깎습니다. 관리자 → 쿠폰에서 대상을 골라 다시 만들어 주세요.`);
    }
    if (existed) warnings.push(`쿠폰 ${existed}개는 같은 번호의 쿠폰이 이미 있어 건드리지 않았습니다(다시 실행했다면 지난번에 옮긴 것입니다).`);
  }

  /** 열이 모두 있는가 — 플러그인이 낡아 새 열이 없을 수 있다 (현재 스키마만 본다) */
  private async columnsExist(table: string, columns: string[]): Promise<boolean> {
    const { rows } = await this.db.execute(sql`
      SELECT count(*)::int AS n FROM information_schema.columns
      WHERE table_schema = current_schema() AND table_name = ${table}
        AND column_name IN (${sql.join(columns.map((c) => sql`${c}`), sql`, `)})
    `);
    return Number(rows[0]?.n ?? 0) === columns.length;
  }

  private async tableExists(table: string): Promise<boolean> {
    const { rows } = await this.db.execute(sql`SELECT to_regclass(${table}) IS NOT NULL AS ok`);
    return rows[0]?.ok === true;
  }

  private async findExistingEmails(emails: string[]): Promise<string[]> {
    if (!emails.length) return [];
    const found: string[] = [];
    // 한 번에 다 보내면 파라미터 한도에 걸린다
    for (let i = 0; i < emails.length; i += 500) {
      const chunk = emails.slice(i, i + 500);
      const list = sql.join(chunk.map((e) => sql`${e}`), sql`, `);
      const { rows } = await this.db.execute(sql`
        SELECT email FROM users WHERE email IN (${list})
      `);
      found.push(...rows.map((r) => String(r.email)));
    }
    return found;
  }
}
