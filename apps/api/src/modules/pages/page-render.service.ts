import { Inject, Injectable, Logger } from "@nestjs/common";
import { loadEnv } from "../../config/env.js";
// 이스케이프는 코어의 것을 쓴다 — null 안전하고, 구현이 갈라지면 안 된다
import {
  CORE_CATALOGS, CORE_MESSAGE_KEYS, catalogToTree, escapeHtml, makeTranslator, normalizeLocale,
  publicUrl, toAbsoluteUrl,
  type Locale,
} from "@brick/core";
import { and, eq, inArray, sql } from "drizzle-orm";
import type { BrickDb } from "@brick/database";
import { legacyUrls, menus, pages, siteSettings } from "@brick/database";
import {
  EMPTY_BUSINESS_INFO, toTemplateVars, type BusinessInfo,
} from "../site/business-info.js";
import type { BlockRenderContext, CacheProvider } from "@brick/core";
import { PluginLoaderService } from "../plugins/plugin-loader.service.js";
import { ThemesService } from "../themes/themes.service.js";
import { NotificationsService } from "../notifications/notifications.service.js";
import { bypassesMaintenance } from "../site/maintenance-mode.js";
import { MaintenanceModeService } from "../site/maintenance-mode.service.js";
import { DB, CACHE } from "../../runtime.module.js";
import { dedupeStyles } from "./dedupe-styles.js";
import { isSafeLegacyTarget, legacyUrlKeys } from "../migrate/legacy-urls.js";
import { FRAME_PATH, FRAME_SLOT, splitThemeFrame, type ThemeFrame } from "./theme-frame.js";

/** 여는 태그 뒤에 속성을 넣을 수 없는 요소 — 표시를 달지 않고 상자로 감싼다 */
const NO_MARK_TAGS = new Set([
  "area", "base", "br", "col", "embed", "hr", "img", "input", "link", "meta", "source", "track", "wbr",
  "style", "script", "template", "noscript",
]);

/**
 * 블록 출력이 요소 **하나**(앞뒤 공백만)면 그 여는 태그의 이름 바로 뒤 위치, 아니면 -1.
 *
 * 같은 이름의 태그가 열리고 닫히는 깊이를 세어, 처음으로 0 이 되는 곳이 출력의 끝인지 본다
 * (`<div>…</div><div>…</div>` 는 둘이다). 주석·속성 값 안의 태그 모양까지 가려내지는 않는다 — 틀리면
 * 표시가 한 겹 바깥에 붙거나 상자로 감싸질 뿐, 공개 렌더는 이 함수를 쓰지 않는다.
 */
/**
 * 머리의 알림 링크(`a[href="/notifications"]`)의 개수를 서버가 밀어 주는 값으로 바꾼다.
 *
 * 문구를 여기서 만들지 않는다 — 링크에 이미 그려진 문구("알림 3" · "Alerts 3")에서 끝의 숫자만
 * 바꾸므로 언어·테마 마크업(아이콘·span)이 무엇이든 따라간다. 테마 계약을 늘리지 않는 것이 이 방식의 이유다.
 * 창이 가려지면 연결을 닫고 다시 보이면 붙는다 — 열어 둔 탭마다 서버 연결이 쌓이지 않게.
 * 스크립트가 없거나 실패해도 페이지는 그대로다(점진적 향상). 다른 코드가 듣도록 `brick:notifications` 를 발행한다.
 */
export const LIVE_NOTIFICATIONS_SCRIPT = `<script>
(function(){
  if (!window.EventSource) return;
  var a = document.querySelector('a[href="/notifications"]');
  if (!a) return;
  var node = null, w = document.createTreeWalker(a, NodeFilter.SHOW_TEXT);
  while (w.nextNode()) { if (w.currentNode.nodeValue.trim()) { node = w.currentNode; break; } }
  if (!node) return;
  var raw = node.nodeValue, lead = raw.slice(0, raw.length - raw.trimStart().length), tail = raw.slice(raw.trimEnd().length);
  var base = raw.trim();
  while (base && ' 0123456789'.indexOf(base.charAt(base.length - 1)) >= 0) base = base.slice(0, -1);
  base = base.trim();
  var es = null, hideTimer = null;
  function show(n){
    node.nodeValue = lead + (n > 0 ? base + ' ' + n : base) + tail;
    a.setAttribute('data-unread', String(n));
    try { document.dispatchEvent(new CustomEvent('brick:notifications', { detail: { unread: n } })); } catch (e) {}
  }
  function open(){
    if (es) return;
    es = new EventSource('/api/notifications/stream');
    es.addEventListener('unread', function(ev){
      try { show(Number(JSON.parse(ev.data).unread) || 0); } catch (e) {}
    });
  }
  function close(){ if (es) { es.close(); es = null; } }
  document.addEventListener('visibilitychange', function(){
    if (document.hidden) { hideTimer = setTimeout(close, 30000); }
    else { clearTimeout(hideTimer); open(); }
  });
  window.addEventListener('pagehide', close);
  // 뒤로 가기로 캐시에서 되살아난 페이지는 pagehide 로 닫힌 채다 — 다시 붙는다
  window.addEventListener('pageshow', function(ev){ if (ev.persisted) open(); });
  open();
})();
</script>`;

export function singleRootTagEnd(html: string): number {
  const lead = html.length - html.trimStart().length;
  const body = html.slice(lead);
  const open = /^<([a-zA-Z][a-zA-Z0-9-]*)(?=[\s/>])[^>]*>/.exec(body);
  if (!open) return -1;
  const tag = open[1].toLowerCase();
  if (NO_MARK_TAGS.has(tag) || open[0].endsWith("/>")) return -1;
  const re = new RegExp(`<(/?)${tag}(?=[\\s/>])[^>]*>`, "gi");
  let depth = 0;
  for (let m = re.exec(body); m; m = re.exec(body)) {
    depth += m[1] ? -1 : 1;
    if (depth === 0) return body.slice(m.index + m[0].length).trim() ? -1 : lead + 1 + tag.length;
  }
  return -1;
}

/** 페이지 빌더 저장 단위: 블록 트리 노드 */
export interface BlockNode {
  block: string; // 예: "core/heading", "brick-board/latest-posts"
  props?: Record<string, unknown>;
  children?: BlockNode[];
}

/**
 * 배치 편집기 미리보기 표시 — 블록마다 트리 위치(`0.2.1`)를 단 상자로 감싼다.
 *
 * 편집기는 미리보기에서 누른 자리가 **트리의 어느 노드인지** 알아야 선택할 수 있다. HTML 만 보고는
 * 알 수 없으므로(블록 둘이 같은 모양일 수 있다) 서버가 그릴 때 위치를 적는다. 공개 렌더에서는 절대
 * 켜지 않는다 — 켜지는 곳은 초안 미리보기 하나다(렌더 캐시를 거치지 않는다).
 */
export interface EditMarks {
  /** 빈 컨테이너·모르는 블록·실패한 블록을 **눌러서 고를 수 있게** 보이는 자리로 그릴 때의 문장 */
  emptyContainer: string;
  /** 아무것도 그리지 않은 블록(항목이 없는 카드 묶음 등) — 크기가 0 이면 누를 수도, 끌어다 놓을 수도 없다 */
  emptyBlock: (name: string) => string;
  unknownBlock: (name: string) => string;
  blockFailed: (name: string) => string;
}

/** 초안 — 저장하지 않은 편집 내용 그대로 */
export interface PageDraft {
  slug: string;
  title: string;
  blocks: BlockNode[];
  seo: { title?: string; description?: string };
}

export interface RenderedPage {
  html: string;
  status: number;
  /** 실제로 매칭된 페이지 slug (하위 경로 매칭 시 요청 경로와 다르다) */
  slug?: string;
  /** 301 로 보낼 곳 — 그누보드 옛 주소가 대응표에 있을 때만 (`status` 301) */
  location?: string;
  /** 어느 옛 주소 키로 이어졌나 — 찾은 횟수를 센다. 손님에게 내보내지 않는다 */
  legacyKey?: string;
}

/** 렌더를 요청한 사용자 — 블록에 전달된다 */
export interface RequestUser {
  id: string;
  role: string;
  /** 회원 레벨 — 블록이 "레벨 N 이상" 을 가른다(게시판) */
  level?: number;
  displayName: string;
  /** 프로필 이미지 — 테마 헤더가 이름 옆에 그린다 */
  avatarUrl?: string | null;
}

/**
 * 공개 페이지 렌더 파이프라인.
 *
 *   slug → published 페이지 조회 → 블록 트리 서버 렌더 → 테마 템플릿 주입 → 완성 HTML
 *
 * 결과는 태그 캐시에 저장된다:
 *   - "pages" 태그: 어떤 페이지든 변경 시 전체 무효화 (테마 교체, 플러그인 토글 포함)
 *   - "page:<slug>" 태그: 해당 페이지만 무효화
 */
@Injectable()
export class PageRenderService {
  private readonly logger = new Logger("PageRender");

  constructor(
    @Inject(DB) private readonly db: BrickDb,
    @Inject(CACHE) private readonly cache: CacheProvider,
    private readonly loader: PluginLoaderService,
    private readonly themes: ThemesService,
    private readonly notifications: NotificationsService,
    private readonly maintenance: MaintenanceModeService,
  ) {}

  /**
   * 화면을 그린다. 로그인한 회원의 화면에는 알림 개수를 실시간으로 갱신하는 스크립트가 붙는다 —
   * 로그인 렌더는 캐시되지 않으므로(`cacheable` 정책) 손님 캐시에 섞이지 않는다.
   */
  async renderPath(rawPath: string, opts: Parameters<PageRenderService["renderPathInner"]>[1] = {}): Promise<RenderedPage> {
    const page = await this.renderPathInner(rawPath, opts);
    if (opts.user && !opts.previewTheme && !opts.includeUnpublished && page.status === 200
      && page.html.includes('href="/notifications"') && /<\/body>/i.test(page.html)) {
      return { ...page, html: page.html.replace(/<\/body>/i, () => `${LIVE_NOTIFICATIONS_SCRIPT}</body>`) };
    }
    return page;
  }

  private async renderPathInner(
    rawPath: string,
    opts: {
      query?: Record<string, string>;
      user?: RequestUser | null;
      previewTheme?: string | null;
      /**
       * 아직 공개되지 않은 페이지도 그린다 (관리자 미리보기 전용).
       *
       * 예약해 둔 페이지를 열기 전에 확인할 방법이 없었다 — 자정 공개를
       * 예약해 놓고 자정에 처음 본다면, 오타 하나도 손님이 먼저 본다.
       * **이 값을 공개 경로에서 켜면 임시저장이 통째로 새어 나간다.**
       */
      includeUnpublished?: boolean;
      /** 테마 틀 — 본문 자리만 비운 문서를 그린다(renderFrame 만 켠다). 공개 경로로는 열리지 않는다 */
      frame?: boolean;
    } = {},
  ): Promise<RenderedPage> {
    const path = rawPath.replace(/^\/+|\/+$/g, "") || "home";
    const query = opts.query ?? {};
    const user = opts.user ?? null;

    /*
     * 점검 모드 — 손님에게는 여기서 끝난다.
     *
     * 렌더 캐시보다 **앞**이다: 캐시된 정상 페이지가 점검 중에 나가면 막은
     * 의미가 없고, 반대로 점검 화면이 캐시에 들어가 점검이 끝난 뒤에도
     * 남아서도 안 된다(아래에서 캐시하지 않는다).
     */
    if (!bypassesMaintenance(user?.role) && (await this.maintenance.isOn())) {
      return this.renderMaintenance();
    }

    /**
     * 캐시 정책 — 유출을 막는 것이 성능보다 우선이다.
     *
     *  - 로그인 사용자에게는 캐시를 쓰지 않는다. 렌더 결과에 "수정" 버튼이나
     *    비밀글 본문처럼 사용자별 내용이 들어갈 수 있고, 그것이 캐시되면
     *    다른 사용자에게 새어 나간다.
     *  - 쿼리스트링을 키에 포함한다. 검색·페이지네이션 결과가 섞이면 안 된다.
     */
    // 미리보기는 캐시하지 않는다 — 활성 테마의 캐시를 오염시키지 않고, 관리자 1회성 요청이다
    const preview = opts.previewTheme ?? null;
    // 미공개 미리보기는 절대 캐시하지 않는다 — 캐시에 들어가면 손님에게 나간다
    const cacheable = !user && !preview && !opts.includeUnpublished;
    const queryKey = Object.keys(query).length
      ? `?${new URLSearchParams(Object.entries(query).sort()).toString()}`
      : "";
    /**
     * 캐시 키에 **테마 스탬프**를 섞는다. 없으면 테마 파일을 고쳐도 캐시된 옛
     * HTML 이 그대로 나가서, 운영자는 "고쳤는데 안 바뀐다"를 겪는다 (테마 활성화
     * 시에는 무효화되지만, 파일을 직접 손보는 것은 감지할 길이 없었다).
     */
    const themeStamp = await this.themes.activeStamp();
    // 틀은 키를 따로 쓴다 — 같은 키면 공개 요청(/api/render/page?path=__frame__)이 캐시에 든 틀을 그대로 받아 간다
    const cacheKey = `render:page:${themeStamp}:${opts.frame ? "frame:" : ""}${path}${queryKey}`;

    let result = cacheable ? await this.cache.get<RenderedPage>(cacheKey) : null;
    if (!result) {
      result = await this.compute(path, query, user, preview, opts.includeUnpublished === true, null, opts.frame === true);
      // 페이지 slug 기준으로 태그를 달아야 무효화가 정확하다 (하위 경로 포함)
      if (cacheable) {
        await this.cache.setWithTags(cacheKey, result, ["pages", `page:${result.slug ?? path}`], 300);
      }
    }
    if (result.legacyKey) {
      /*
       * 옛 주소로 들어온 횟수 — 운영자가 "아직도 옛 링크로 손님이 오는가" 를 보고 대응표를 언제 놓을지 정한다.
       * 캐시에서 꺼낸 이동도 센다(캐시 키에 들어 있으니 여기서 센다). 응답을 기다리게 하지 않는다.
       */
      const key = result.legacyKey;
      void this.db
        .update(legacyUrls)
        .set({ hits: sql`${legacyUrls.hits} + 1`, lastHitAt: new Date() })
        .where(eq(legacyUrls.source, key))
        .catch((err: unknown) => this.logger.warn(`옛 주소 집계 실패: ${String(err)}`));
      return { html: "", status: result.status, location: result.location };
    }
    return result;
  }

  /**
   * 그누보드 옛 주소 → 새 주소 (페이지를 못 찾았을 때만 부른다 — 운영자가 만든 페이지가 언제나 먼저다).
   * 대응표는 이전 도구가 채운다. 키 규칙은 legacy-urls.ts 한 곳에 있다.
   */
  private async legacyRedirect(path: string, query: Record<string, string>): Promise<RenderedPage | null> {
    const keys = legacyUrlKeys(path, query);
    if (!keys.length) return null;
    const rows = await this.db
      .select({ source: legacyUrls.source, target: legacyUrls.target })
      .from(legacyUrls)
      .where(inArray(legacyUrls.source, keys));
    // 후보 순서대로 — `/content/x` 는 내용 id 가 제목 주소보다 먼저다
    for (const key of keys) {
      const row = rows.find((r) => r.source === key);
      if (row && isSafeLegacyTarget(row.target)) return { html: "", status: 301, location: row.target, legacyKey: key };
    }
    return null;
  }

  /**
   * 점검 화면.
   *
   * 테마로 그린다 — 손님이 보던 사이트의 얼굴 그대로가 낫다. 테마가 깨져
   * 있으면 내장 레이아웃이 받는다(ThemesService 의 폴백).
   * **캐시하지 않는다**: 점검을 끄는 순간 손님이 정상 화면을 봐야 한다.
   */
  private async renderMaintenance(): Promise<RenderedPage> {
    const site = await this.siteInfo();
    const t = makeTranslator({ locale: site.locale, catalogs: CORE_CATALOGS });
    const custom = await this.maintenance.message();
    const title = t("maintenance.title");
    const html = await this.themes.render("page", {
      locale: site.locale,
      t: catalogToTree(t, CORE_MESSAGE_KEYS),
      guest: true,
      user: null,
      headerActions: [],
      site,
      // 점검 중에는 메뉴를 그리지 않는다 — 눌러도 전부 같은 화면이다
      menu: [],
      title,
      pageTitle: `${title} — ${site.name}`,
      blocksHtml: `<p>${escapeHtml(custom || t("maintenance.body"))}</p>`,
      seo: { noindex: true },
    });
    return { html, status: 503 };
  }

  /** 페이지/테마/플러그인 변경 시 호출 — 렌더 캐시 무효화 */
  async invalidate(slug?: string): Promise<void> {
    await this.cache.invalidateTag(slug ? `page:${slug}` : "pages");
  }

  private async compute(
    path: string,
    query: Record<string, string>,
    user: RequestUser | null,
    /** 관리자 미리보기 테마 — 없으면 활성 테마로 그린다 */
    preview: string | null = null,
    /** 아직 공개되지 않은 페이지도 찾는다 (관리자 미리보기) */
    includeUnpublished = false,
    /** 배치 편집기 — 저장하지 않은 초안을 그리고, 블록마다 위치를 표시한다 */
    editing: { draft: PageDraft } | null = null,
    /** 테마 틀 — 페이지를 찾지 않고 본문 자리만 비운 테마 문서를 그린다 */
    frame = false,
  ): Promise<RenderedPage> {
    const [site, rawNav, footerNav] = await Promise.all([this.siteInfo(), this.menu("header"), this.menu("footer")]);
    const nav = markCurrent(rawNav, path);
    // 블록 렌더 중에 플러그인이 ctx.t 를 부른다 — 언어 캐시를 갱신해 둔다
    await this.loader.refreshLocale();

    // 다국어 — locale 은 사이트 설정이고, 테마는 t 로 라벨을 받는다.
    // siteInfo 가 매 렌더마다 설정을 읽으므로 locale 변경은 즉시 반영된다
    // (렌더 캐시는 설정 저장 시 무효화된다).
    const t = makeTranslator({
      locale: site.locale,
      catalogs: CORE_CATALOGS,
      onMissing: (key, locale) => this.logger.warn(`번역 없음: ${key} (${locale})`),
    });
    /*
     * 안 읽은 알림 수. 로그인한 요청에서만 센다 — 비로그인 렌더만 캐시되므로
     * 다른 사람의 개수가 캐시에 섞이지 않는다(부분 인덱스로 세는 질의다).
     */
    const unreadNotifications = user ? await this.notifications.unreadCount(user.id).catch(() => 0) : 0;
    const utilLinks = this.loader.headerActionsFor(Boolean(user), "util");
    const themeCommon = {
      // 미리보기 테마 (없으면 활성 테마) — ThemesService.render 가 읽는다
      ...(preview ? { __theme: preview } : {}),
      locale: site.locale,
      t: catalogToTree(t, CORE_MESSAGE_KEYS),
      /**
       * 헤더 유틸(로그인/로그아웃)용. 로그인 렌더는 캐시되지 않으므로
       * (위 cacheable 정책) 사용자별 내용이 다른 사람에게 새지 않는다.
       * 템플릿 엔진에 else 가 없어 비로그인 분기는 guest 로 준다.
       */
      user: user
        ? { displayName: user.displayName, isAdmin: user.role === "admin", avatarUrl: user.avatarUrl ?? null }
        : null,
      guest: !user,
      /**
       * 플러그인이 등록한 헤더 링크(장바구니·쪽지함). 테마가 쇼핑몰이나
       * 쪽지를 알 수는 없으므로 플러그인이 등록하고 테마가 반복해 그린다.
       * 로그인 전용 항목은 여기서 걸러진다 — 비로그인 렌더만 캐시되므로
       * 회원용 링크가 캐시에 섞이지 않는다.
       */
      /**
       * 플러그인이 등록한 헤더 링크 + **코어의 알림함**.
       *
       * 테마 다섯을 모두 고치는 대신 이미 있는 통로를 쓴다 — 테마는 이 목록을
       * 반복해 그리고 아이콘도 지원한다. 읽지 않은 개수를 라벨에 넣는다:
       * 배지를 따로 두려면 테마 계약을 늘려야 하는데, 알림 하나 때문에 다섯
       * 테마가 같이 바뀌어야 하는 구조가 되면 다음 것은 더 어려워진다.
       */
      /*
       * 맨 위 띠의 글자 링크(주문조회 · 고객센터) — 플러그인이 place: "util" 로 등록한 것.
       * 푸터 메뉴 — 이용약관 · 개인정보 처리방침처럼 머리 메뉴에 올리지 않는 길. 템플릿 엔진의
       * #if 는 빈 배열도 참으로 보므로 있는지를 따로 준다.
       */
      utilLinks,
      /*
       * 쇼핑몰 푸터의 고객센터 칸 — 전화번호가 아직 없는 가게(사업자정보를 채우기 전)에서는 칸이 통째로 비어
       * 푸터가 "가게 이름 · 바로가기" 뿐이었다. 지어낸 번호 대신 확장이 등록한 길(주문조회 · 고객센터)을 둔다.
       */
      hasUtilLinks: utilLinks.length > 0,
      footerCs: utilLinks.length > 0 || Boolean(site.business?.phone),
      footerMenu: footerNav,
      hasFooterMenu: footerNav.length > 0,
      headerActions: [
        ...this.loader.headerActionsFor(Boolean(user)),
        ...(user
          ? [{
              label: unreadNotifications
                ? t("noti.headerN", { n: unreadNotifications })
                : t("noti.header"),
              url: "/notifications",
              icon: "bell",
              // 개수는 라벨에 이미 있다(위 주석) — 배지 키는 비워 둔다(each 가 부모에서 찾지 않게)
              countUrl: "",
              countGuest: "",
            }]
          : []),
      ],
    };

    /**
     * 경로 매칭: 정확히 일치하는 페이지가 없으면 상위 경로를 순서대로 시도한다.
     *
     * 예: 요청 "board/free/01a0..." → "board/free/01a0..." → "board/free" → "board"
     * 매칭된 나머지("01a0...")를 pathTail로 블록에 넘긴다.
     * 게시판 상세처럼 URL에 식별자가 들어가는 화면을 페이지 하나로 처리할 수 있다.
     */
    /*
     * 그누보드 옛 주소(`*.php`)는 Brick 의 어떤 화면과도 겹치지 않는다 — 화면을 찾기 전에 본다.
     * 404 까지 기다리면 `/shop/item.php` 를 쇼핑몰 화면이 상품 주소로 받아 "없는 상품" 을 그려 버린다.
     */
    const legacyPhp = !preview && !frame && !editing && /\.php$/i.test(path);
    if (legacyPhp) {
      const moved = await this.legacyRedirect(path, query);
      if (moved) return moved;
    }

    const segments = path.split("/").filter(Boolean);
    let page: Pick<typeof pages.$inferSelect, "slug" | "title" | "blocks" | "seo"> | undefined;
    let pathTail = "";
    // 초안은 DB 를 보지 않는다 — 저장된 판이 아니라 편집기의 지금 내용을 그린다
    if (editing) page = { ...editing.draft };
    else if (!frame) for (let i = segments.length; i >= 1; i--) {
      const candidate = segments.slice(0, i).join("/");
      const [found] = await this.db
        .select()
        .from(pages)
        .where(
          includeUnpublished
            ? eq(pages.slug, candidate)
            : and(eq(pages.slug, candidate), eq(pages.status, "published")),
        )
        .limit(1);
      if (found) {
        page = found;
        pathTail = segments.slice(i).join("/");
        break;
      }
    }

    const blockCtx = { path, pathTail, query, user };

    // 틀 — 머리 · 푸터만 쓸 문서. 본문은 Next 화면이 채우므로 자리표시만 둔다(noindex: 이 문서 자체는 색인 대상이 아니다)
    if (frame && path === FRAME_PATH) {
      const html = await this.themes.render("page", {
        ...themeCommon, site, menu: nav, title: "", pageTitle: site.name, blocksHtml: `<p>${FRAME_SLOT}</p>`, seo: { noindex: true },
      });
      return { html, status: 200, slug: FRAME_PATH };
    }

    if (!page) {
      // 홈 페이지가 없으면 테마의 home 슬롯으로 폴백 (설치 직후 상태)
      if (path === "home") {
        const html = await this.themes.render("home", { ...themeCommon, site, menu: nav, pageTitle: site.name, seo: {} });
        return { html, status: 200, slug: "home" };
      }
      /*
       * /notifications 는 페이지가 없어도 알림함으로 폴백한다.
       *
       * 머리의 "알림" 링크가 어느 사이트에서든 404 로 떨어지지 않게 — 운영자가
       * 알림함 페이지를 만들 것을 기대할 수는 없다(있는 줄도 모른다).
       * 로그인하지 않았으면 로그인 길을 준다 — 남의 알림함은 없다. 빈 목록을
       * 보여주면 "알림이 없다"는 거짓말이 된다.
       */
      if (path === "notifications") {
        const title = t("noti.title");
        const blocksHtml = user
          ? await this.renderNodes([{ block: "core/notifications", props: {} }], blockCtx)
          : `<p>${escapeHtml(t("noti.loginRequired"))}</p>` +
            `<div class="brick-hero-actions" style="justify-content:flex-start">` +
            `<a class="brick-btn brick-btn-primary" href="/login?next=/notifications">${escapeHtml(t("header.login"))}</a>` +
            `</div>`;
        const html = await this.themes.render("page", {
          ...themeCommon, site, menu: nav,
          title, pageTitle: `${title} — ${site.name}`, blocksHtml, seo: { noindex: true },
        });
        return { html, status: 200, slug: "notifications" };
      }
      /*
       * /identity 는 페이지가 없어도 본인인증 화면으로 폴백한다 — 성인 상품 안내·주문서·회원
       * 정보가 이 주소로 보낸다. 로그인 안내도 블록이 한다(돌아올 곳을 붙여서).
       */
      if (path === "identity") {
        const title = t("identity.title");
        const blocksHtml = await this.renderNodes([{ block: "core/identity", props: {} }], blockCtx);
        const html = await this.themes.render("page", {
          ...themeCommon, site, menu: nav,
          title, pageTitle: `${title} — ${site.name}`, blocksHtml, seo: { noindex: true },
        });
        return { html, status: 200, slug: "identity" };
      }
      // /search 는 페이지가 없어도 통합검색으로 폴백한다 — 테마 헤더의
      // 검색폼이 어느 사이트에서든 404 로 떨어지지 않게. search slug 로
      // 페이지를 만들면 그 페이지가 우선한다 (운영자가 화면을 가질 수 있다).
      if (path === "search") {
        const title = t("search.title");
        const blocksHtml = await this.renderNodes(
          [{ block: "core/search", props: {} }],
          blockCtx,
        );
        const html = await this.themes.render("page", {
          ...themeCommon, site, menu: nav,
          title, pageTitle: `${title} — ${site.name}`, blocksHtml, seo: {},
        });
        return { html, status: 200, slug: "search" };
      }
      /*
       * 플러그인이 선언한 화면.
       *
       * 블록만 등록하면 도달할 길이 없다 — 운영자가 페이지를 만들어 블록을 올려야
       * 비로소 손님이 본다. 쪽지 플러그인은 헤더에 "쪽지함" 링크를 등록해 두고
       * `/memo` 페이지를 만드는 곳이 없어서 그 링크가 404 였다.
       *
       * 페이지를 먼저 찾고(위 루프) 없을 때 여기로 온다 — 같은 slug 의 페이지가
       * 있으면 페이지가 이긴다. `/search` 폴백과 같은 규칙이다.
       */
      const declared = this.loader.matchScreen(path);
      if (declared) {
        const { screen, pathTail: tail } = declared;
        const fromBlock: { title?: string; description?: string; ownHeading?: boolean; image?: string } = {};
        const blocksHtml = await this.renderNodes(
          [{ block: screen.block, props: screen.props ?? {} }],
          {
            ...blockCtx,
            pathTail: tail,
            setSeo: (sx) => {
              if (sx.title?.trim()) fromBlock.title = sx.title.trim();
              if (sx.ownHeading !== undefined) fromBlock.ownHeading = sx.ownHeading;
              const img = shareImage(sx.image);
              if (img) fromBlock.image = img;
            },
          },
        );
        const title = fromBlock.title ?? this.loader.trCatalog(screen.plugin, screen.title);
        const html = await this.themes.render("page", {
          ...themeCommon, site: withShareImage(site, fromBlock.image), menu: nav,
          title: fromBlock.ownHeading ? "" : title,
          pageTitle: `${title} — ${site.name}`,
          blocksHtml,
          seo: {},
        });
        return { html, status: 200, slug: screen.path };
      }

      // 그누보드의 짧은 주소(`/free/12`)면 새 주소로 보낸다 — 운영자의 페이지 · 화면이 먼저라 여기서 본다
      // (`.php` 주소는 위에서 이미 봤다. 미리보기 · 틀 요청에는 해당 없다)
      if (!preview && !frame && !editing && !legacyPhp) {
        const moved = await this.legacyRedirect(path, query);
        if (moved) return moved;
      }

      const html = await this.themes.render("page", {
        ...themeCommon,
        site,
        menu: nav,
        pageTitle: `${t("page.notFoundTitle")} — ${site.name}`,
        title: t("page.notFoundTitle"),
        /**
         * 404 에서 손님을 세워 두지 않는다 — 갈 곳을 준다.
         * "없습니다" 한 줄만 있으면 뒤로가기 말고 할 수 있는 게 없다.
         */
        blocksHtml:
          `<p>${escapeHtml(t("page.notFoundBody", { path }))}</p>` +
          `<div class="brick-hero-actions" style="justify-content:flex-start">` +
          `<a class="brick-btn brick-btn-primary" href="/">${escapeHtml(t("page.notFoundHome"))}</a>` +
          `<a class="brick-btn" href="/search">${escapeHtml(t("page.notFoundSearch"))}</a>` +
          `</div>`,
        seo: {},
      });
      return { html, status: 404 };
    }

    const pageSeo = (page.seo ?? {}) as { title?: string; description?: string };
    const nodes = (page.blocks ?? []) as BlockNode[];
    /**
     * 블록이 정한 화면 제목을 받는다 (ctx.setSeo). 게시판 글 상세처럼 한
     * 페이지가 URL 로 여러 화면을 전환하는 경우, 화면을 아는 쪽은 블록이다.
     */
    const fromBlock: { title?: string; description?: string; ownHeading?: boolean; image?: string } = {};
    const marks: EditMarks | null = editing
      ? {
          emptyContainer: t("editor.emptyContainer"),
          emptyBlock: (name) => t("editor.emptyBlock", { name }),
          unknownBlock: (name) => t("editor.unknownBlock", { name }),
          blockFailed: (name) => t("editor.blockFailed", { name }),
        }
      : null;
    const blocksHtml = await this.renderNodes(nodes, {
      ...blockCtx,
      setSeo: (s) => {
        if (s.title?.trim()) fromBlock.title = s.title.trim();
        if (s.description?.trim()) fromBlock.description = s.description.trim();
        if (s.ownHeading !== undefined) fromBlock.ownHeading = s.ownHeading;
        const img = shareImage(s.image);
        if (img) fromBlock.image = img;
      },
    }, marks);

    // 우선순위: 운영자가 명시한 페이지 SEO > 블록이 정한 화면 제목 > 페이지 제목
    const headingTitle = fromBlock.title ?? page.title;
    const seo = {
      ...pageSeo,
      description: pageSeo.description ?? fromBlock.description,
    };
    const html = await this.themes.render("page", {
      ...themeCommon,
      // 이 화면의 공유 이미지(상품 사진·글의 첫 이미지) — 테마는 site.ogImage 를 그대로 쓴다
      site: withShareImage(site, fromBlock.image),
      menu: nav,
      /**
       * 화면 제목 h1 — 블록이 이미 그렸다고 알렸으면(ownHeading) 비운다.
       * 히어로와 글 상세는 자기 제목을 그리므로 테마까지 그리면 같은 말이
       * 두 번 크게 적힌다. 반대로 장바구니처럼 자기 제목을 그리지 않는
       * 화면은 블록이 준 제목을 테마가 h1 으로 그려 준다 — 그러지 않으면
       * "쇼핑몰"이라는 라우터 페이지 제목이 장바구니 화면의 제목이 된다.
       */
      title: fromBlock.ownHeading ? "" : headingTitle,
      pageTitle: pageSeo.title ?? `${headingTitle} — ${site.name}`,
      blocksHtml,
      seo,
    });
    return { html, status: 200, slug: page.slug };
  }

  /** 블록 트리 렌더. 한 블록의 실패가 페이지 전체를 죽이지 않는다 */
  async renderNodes(
    nodes: BlockNode[],
    ctx: Omit<BlockRenderContext, "children"> = { path: "", pathTail: "", query: {}, user: null },
    /** 배치 편집기 미리보기에서만 — 블록마다 트리 위치를 단다 */
    marks: EditMarks | null = null,
  ): Promise<string> {
    const parts: string[] = [];
    for (const [i, node] of (nodes ?? []).entries()) parts.push(await this.renderOne(node, ctx, marks, [i]));
    // 같은 블록을 여러 번 놓으면 같은 CSS 가 여러 번 나온다 — 트리 전체를 다 그린 뒤 한 번만 거른다
    return dedupeStyles(parts.join("\n"));
  }

  private async renderOne(
    node: BlockNode,
    ctx: Omit<BlockRenderContext, "children">,
    marks: EditMarks | null,
    at: number[],
  ): Promise<string> {
    /*
     * 공개 렌더에서는 모르는 블록·실패한 블록을 **주석으로** 숨긴다(손님에게 고장을 보이지 않는다).
     * 편집기에서는 반대다 — 보이지 않으면 누를 수 없고, 누를 수 없으면 지울 수도 없다.
     */
    /*
     * 블록의 출력이 **요소 하나**면 표시를 그 요소에 직접 단다. 상자로 감싸면 테마의 `.brick-main > .brick-hero:first-child`
     * 같은 직계 자식 규칙이 어긋나 미리보기의 여백이 공개 화면과 달라진다(미리보기가 거짓말을 한다). 요소 하나가
     * 아니면(스타일·스크립트를 함께 내는 확장 블록, 빈 요소) 지금처럼 상자로 감싼다.
     */
    const box = (inner: string) => {
      if (!marks) return inner;
      const mark = ` data-brick-node="${at.join(".")}"`;
      const cut = singleRootTagEnd(inner);
      return cut >= 0 ? inner.slice(0, cut) + mark + inner.slice(cut) : `<div class="brick-edit-node"${mark}>${inner}</div>`;
    };
    const notice = (text: string) => `<div class="brick-edit-missing">${escapeHtml(text)}</div>`;
    const def = this.loader.blocks.get(node.block);
    if (!def) {
      return marks ? box(notice(marks.unknownBlock(node.block))) : `<!-- unknown block: ${escapeHtml(node.block)} -->`;
    }
    try {
      const kids = node.children ?? [];
      const children = kids.length
        ? await Promise.all(kids.map((c, j) => this.renderOne(c, ctx, marks, [...at, j])))
        : [];
      // 빈 컨테이너는 높이가 0 이라 미리보기에서 누를 곳이 없다 — 편집기에서만 자리를 채운다
      // brick-edit-empty — 미리보기에서 끌어다 놓을 때 "이 컨테이너 안으로" 의 자리가 된다(모르는 블록 안내와 구별한다)
      if (marks && def.acceptsChildren && !kids.length) {
        children.push(`<div class="brick-edit-missing brick-edit-empty">${escapeHtml(marks.emptyContainer)}</div>`);
      }
      // 그 자리에서 고칠 수 있는 속성 — 편집기가 받는 것은 스키마에 있는 글자 속성뿐이다(이름만 적어 둔다)
      const editable = marks
        ? (prop: string, opts?: { multiline?: boolean; row?: number; col?: number }) => {
            if (!/^[A-Za-z][A-Za-z0-9_]{0,40}$/.test(prop)) return "";
            const cell = (n: unknown) => Number.isInteger(n) && (n as number) >= 0 && (n as number) < 10000;
            const at = cell(opts?.row) && cell(opts?.col) ? ` data-brick-row="${opts!.row}" data-brick-col="${opts!.col}"` : "";
            return ` data-brick-prop="${prop}"${!at && opts?.multiline ? ' data-brick-multiline="1"' : ""}${at}`;
          }
        : undefined;
      const html = await def.render(node.props ?? {}, { ...ctx, children, ...(editable ? { editable } : {}) });
      // 아무것도 그리지 않은 블록 — 편집기에서는 누르고 끌어다 놓을 자리를 준다(공개 화면에는 그대로 없다)
      if (marks && !html.trim()) return box(notice(marks.emptyBlock(node.block)));
      return box(html);
    } catch (err) {
      this.logger.warn(`block "${node.block}" render failed: ${String(err)}`);
      return marks ? box(notice(marks.blockFailed(node.block))) : `<!-- block "${escapeHtml(node.block)}" failed -->`;
    }
  }

  /** 사이트 언어로 된 코어 문장 하나 (미리보기 창 안내처럼 테마 밖에서 쓰는 것) */
  async editorText(key: string): Promise<string> {
    const site = await this.siteInfo();
    return escapeHtml(makeTranslator({ locale: site.locale, catalogs: CORE_CATALOGS })(key));
  }

  /**
   * 테마 틀(머리 · 푸터) — 로그인한 사용자라면 그 사용자의 머리(마이페이지 · 알림 · 로그아웃)로.
   * 못 자르면 null 이다 — 호출한 쪽(Next 화면)은 틀 없이 단독으로 뜬다.
   */
  async renderFrame(user: RequestUser | null): Promise<ThemeFrame | null> {
    const page = await this.renderPath(FRAME_PATH, { user, frame: true });
    return page.status === 200 ? splitThemeFrame(page.html) : null;
  }

  /**
   * 배치 편집기 미리보기 — 저장하지 않은 초안을 **실제 테마로** 그린다.
   *
   * 손님이 보는 모습(비로그인)으로 그리고, 렌더 캐시·점검 모드를 거치지 않는다. 캐시에 들어가면
   * 공개되지 않은 편집 내용이 손님에게 나간다.
   */
  async renderDraft(draft: PageDraft): Promise<string> {
    const path = draft.slug.replace(/^\/+|\/+$/g, "") || "home";
    const result = await this.compute(path, {}, null, null, true, { draft });
    return result.html;
  }

  private async siteInfo(): Promise<{
    name: string;
    description: string;
    /**
     * 사업자정보 — 값이 하나도 없으면 null.
     *
     * 테마 푸터가 `{{#if site.business}}` 로 감싸 렌더한다. 법적 표시 의무이므로
     * 테마가 아니라 사이트가 값을 갖는다 — 테마를 바꿀 때마다 다시 입력하게
     * 만들면 빠뜨린다 (docs/business-info.md).
     */
    business: Record<string, string> | null;
    /** 사이트 언어 (site.locale) — 테마 lang 속성과 t 가 이것을 따른다 */
    locale: Locale;
    /** 공유 미리보기 이미지 — 상대 경로면 사이트 주소를 붙여 절대 URL 로 (og:image 는 절대 URL 이어야 한다) */
    ogImage: string;
    /** 띠배너 — 모든 화면 맨 위 한 줄. 비어 있으면 테마가 그리지 않는다 */
    topbar: string;
    topbarUrl: string;
    /** 링크가 없을 때 true — 템플릿 엔진에 else 가 없어 두 분기를 각자 플래그로 받는다 */
    topbarPlain: boolean;
    /** 내용이 바뀌면 다시 보이게 하는 표식 (손님이 닫아 둔 것을 기억하되, 새 공지는 보여야 한다) */
    topbarKey: string;
  }> {
    const rows = await this.db.select().from(siteSettings);
    const map = new Map(rows.map((r) => [r.key, r.value]));
    const stored = (map.get("site.business_info") as Partial<BusinessInfo>) ?? {};
    return {
      name: (map.get("site.name") as string) ?? "Brick",
      description: (map.get("site.description") as string) ?? "",
      business: toTemplateVars({ ...EMPTY_BUSINESS_INFO, ...stored }),
      locale: normalizeLocale(map.get("site.locale")),
      ogImage: absoluteUrl(String(map.get("site.og_image") ?? "").trim()),
      ...topbarOf(String(map.get("site.topbar") ?? "").trim(), String(map.get("site.topbar_url") ?? "").trim()),
    };
  }

  /** 테마 템플릿이 {{#each menu}}로 순회할 내비게이션 */
  private async menu(location: string): Promise<MenuNode[]> {
    const [row] = await this.db.select().from(menus).where(eq(menus.location, location)).limit(1);
    return (row?.items ?? []) as MenuNode[];
  }
}

/**
 * 메뉴 항목에 `current` 플래그를 붙인다 — 테마가 현재 위치를 강조할 수 있게.
 * 손님이 사이트 어디에 있는지 내비게이션이 말해 주지 않으면 길을 잃는다.
 *
 * 하위 경로도 그 메뉴에 속한다("board/free/01a0…" 은 "/board/free" 항목).
 * 그래서 **가장 길게 맞는 항목 하나만** 표시한다 — "/board" 와 "/board/free"
 * 가 함께 켜지면 강조가 두 곳이 되어 아무 의미가 없다.
 */
export interface MenuNode {
  label: string;
  url: string;
  children?: MenuNode[];
}

export function markCurrent<T extends { url: string; children?: T[] }>(
  items: T[],
  path: string,
): Array<T & { current?: true; hasChildren?: true; children?: Array<T & { current: boolean }> }> {
  const here = `/${String(path ?? "").replace(/^\/+|\/+$/g, "")}`;
  const norm = (u: string) => `/${String(u ?? "").replace(/^\/+|\/+$/g, "")}`;
  const hits = (u: string) => {
    const url = norm(u);
    // 홈("/")은 하위 경로를 삼키면 안 된다 — 모든 경로가 "/" 로 시작한다
    return url === "/" ? here === "/home" || here === "/" : here === url || here.startsWith(`${url}/`);
  };

  /*
   * 상위 항목과 그 아래 항목이 함께 켜지면 강조가 두 곳이 되어 아무 의미가 없다.
   * 그래서 **가장 길게 맞는 것 하나만** 켠다 — 하위 항목까지 통틀어서 고른다
   * (드롭다운의 "상의 > 티셔츠"에서 켜져야 하는 것은 티셔츠다).
   */
  let bestPath: number[] = [];
  let bestLen = -1;
  items.forEach((item, i) => {
    if (hits(item.url) && norm(item.url).length > bestLen) {
      bestLen = norm(item.url).length;
      bestPath = [i];
    }
    (item.children ?? []).forEach((child, j) => {
      if (hits(child.url) && norm(child.url).length > bestLen) {
        bestLen = norm(child.url).length;
        bestPath = [i, j];
      }
    });
  });

  return items.map((item, i) => {
    /*
     * 자식에는 current 를 **항상** 넣는다(true 또는 false).
     *
     * 템플릿 엔진의 each 는 항목 스코프를 `{...부모scope, ...item}` 으로 만든다 — 자식에 current
     * 키가 없으면 `{{#if current}}` 가 **부모의 current 를 본다.** 상위 메뉴가 켜져 있으면
     * 드롭다운의 모든 항목에 "현재 위치"가 붙었다(실제로 그랬다). 없는 키는 상속된다.
     */
    const children = item.children?.length
      ? item.children.map((child, j) => ({
          ...child,
          current: bestPath.length === 2 && bestPath[0] === i && bestPath[1] === j,
        }))
      : undefined;
    return {
      ...item,
      // 상위가 직접 켜진 경우만 current — 하위가 켜졌으면 그 하위에만 붙는다
      ...(bestPath.length === 1 && bestPath[0] === i ? { current: true as const } : {}),
      // 템플릿 엔진에 "배열이 비었나"를 물을 수 없어 플래그로 준다
      ...(children ? { hasChildren: true as const, children } : {}),
    };
  });
}

/**
 * 띠배너 스코프.
 *
 * topbarKey 는 문구에서 만든 짧은 지문이다 — 손님이 닫으면 브라우저가 그 키를 기억하고, 운영자가
 * 문구를 바꾸면 키도 바뀌어 다시 보인다. 닫힘을 서버에 저장하지 않는 이유: 비회원도 보고,
 * 그 정보로 할 수 있는 일이 없다.
 */
function topbarOf(
  text: string,
  url: string,
): { topbar: string; topbarUrl: string; topbarPlain: boolean; topbarKey: string } {
  if (!text) return { topbar: "", topbarUrl: "", topbarPlain: false, topbarKey: "" };
  let hash = 0;
  for (let i = 0; i < text.length; i++) hash = (hash * 31 + text.charCodeAt(i)) | 0;
  // 잘못된 스킴은 설정 저장에서 막지만, 옛 데이터가 있을 수 있어 여기서도 링크를 버린다
  const safeUrl = publicUrl(url) ?? "";
  return {
    topbar: text,
    topbarUrl: safeUrl,
    topbarPlain: !safeUrl,
    topbarKey: Math.abs(hash).toString(36),
  };
}

/**
 * 블록이 준 공유 이미지 — http(s) 절대 주소나 `/` 로 시작하는 경로만 받는다(`//` 로 시작하는 남의 주소,
 * `javascript:` 같은 것은 버린다). 절대 주소로 바꿔 돌려준다.
 */
function shareImage(value: unknown): string {
  const u = publicUrl(value);
  return u ? toAbsoluteUrl(u, loadEnv().siteUrl) : "";
}

/** 이 화면에 한해 site.ogImage 를 바꾼다 — 테마(외부 테마 포함)를 고치지 않아도 된다 */
function withShareImage<T extends { ogImage: string }>(site: T, image: string | undefined): T {
  return image ? { ...site, ogImage: image } : site;
}

/** og:image 는 절대 URL 이어야 한다 — /uploads/… 는 BRICK_SITE_URL 을 앞에 붙인다 (설정에 저장된 값도 같은 규칙) */
function absoluteUrl(value: string): string {
  const u = publicUrl(value);
  return u ? toAbsoluteUrl(u, loadEnv().siteUrl) : "";
}
