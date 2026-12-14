import {
  BadRequestException,
  Body,
  Controller,
  Get,
  Inject,
  Param,
  Post,
  Put,
  Query,
  Req,
  UseGuards,
} from "@nestjs/common";
import type { FastifyRequest } from "fastify";
import { and, eq, inArray, sql } from "drizzle-orm";
import { uuidv7 } from "uuidv7";
import type { BrickDb } from "@brick/database";
import { menus, pages, siteSettings } from "@brick/database";
import type { CacheProvider, HookBus } from "@brick/core";
import { AVAILABLE_LOCALES, normalizeLocale, publicUrl } from "@brick/core";
import { AdminGuard } from "../auth/auth.guard.js";
import { ipAllowed, parseAllowlist } from "../auth/ip-allowlist.js";
import { ModerationService } from "../moderation/moderation.service.js";
import { AuditService } from "../audit/audit.service.js";
import { CACHE, DB, HOOKS, STORAGE } from "../../runtime.module.js";
import type { StorageProvider } from "@brick/core";
import { ImageService } from "../images/image.service.js";
import { CspService } from "../security/csp.service.js";
import {
  EMPTY_BUSINESS_INFO, FIELD_LABEL, isCommerceReady, validateBusinessInfo,
  type BusinessInfo,
} from "./business-info.js";
import { msg } from "../../common/localized-error.js";
import { PluginLoaderService } from "../plugins/plugin-loader.service.js";
import { REGISTER_LEVEL_KEY, parseRegisterLevel } from "../users/register-level.js";

interface MenuItem {
  label: string;
  url: string;
  children?: MenuItem[];
}

/** 관리자가 편집할 수 있는 사이트 설정 화이트리스트 */
const EDITABLE_SETTINGS: Record<string, "string" | "boolean"> = {
  "site.name": "string",
  "site.description": "string",
  // 공유 미리보기 이미지(og:image). 절대 URL 또는 /uploads/… 경로. 비우면 메타를 내지 않는다.
  "site.og_image": "string",
  /*
   * 띠배너 — 모든 화면 맨 위에 한 줄. 쇼핑몰의 "무료배송 이벤트"처럼 사이트 전체에 걸리는
   * 공지라 페이지 블록으로는 담을 수 없다(모든 페이지에 넣어야 하고 내릴 때 다시 다 지운다).
   */
  "site.topbar": "string",
  "site.topbar_url": "string",
  "site.registration_open": "boolean",
  // 검색 노출 차단 — robots.txt 가 읽는다 (SeoService)
  "site.seo_noindex": "boolean",
  /*
   * 점검 모드 — 손님에게 503, 운영자는 통과.
   *
   * 복원·대규모 이전·판올림처럼 "지금 들어오면 그 글이 사라지는" 동안 쓴다.
   * 운영 문서가 복원 절차에서 이것을 쓰라고 안내한다(docs/operations.md).
   */
  "site.maintenance": "boolean",
  "site.maintenance_message": "string",
  // 관리자·운영자에게 2단계 인증을 요구한다.
  // 켜면 그 역할은 스스로 해제할 수 없다 — 해제할 수 있으면 강제가 아니다.
  "security.require_2fa_for_staff": "boolean",
  // 플러그인 레지스트리 주소. 비우면 공식 레지스트리.
  // 주소 안전성(https 강제 등)은 읽는 쪽(ExtensionUpdaterService)이 검사한다.
  "extensions.registry_url": "string",
  // 관리자 IP 허용목록 (쉼표/줄바꿈 구분, IPv4/CIDR/IPv6). 비우면 제한 없음.
  // 저장 시 아래 putSettings 가 자기잠금을 막는다.
  "security.admin_ip_allowlist": "string",
  // 사이트 언어 — 공개 화면(테마·404 등)의 문자열이 이것을 따른다. 기본 ko.
  "site.locale": "string",
  // 닉네임(표시 이름) 변경 주기(일). "0" 이면 제한 없음. 그누보드의 닉네임 변경 제한 —
  // 이름을 자주 바꿔 글의 책임을 흐리는 것을 막는다. 숫자 검증은 읽는 쪽(users.controller)이 한다.
  "member.nick_change_days": "string",
  // 가입 레벨(1~9, 기본 2) — 그누보드 cf_register_level. 1 로 받으면 운영자가 2 로 올릴 때까지 회원 게시판을 못 읽는다("가입 승인")
  "member.register_level": "string",
  // 추천인 — 가입 화면에 추천 코드 칸, 마이페이지에 내 추천 링크(그누보드 cf_use_recommend). 적립은 포인트 플러그인 설정
  "member.use_referral": "boolean",
  // 한 사람 한 계정 — 본인인증(CI)이 같은 사람이 두 번째 계정에서 인증하지 못하게 한다.
  // 인증 자체를 강제하지는 않는다(성인 상품·게시판이 필요할 때 요구한다)
  "member.one_person_one_account": "boolean",
  // 회원 본인인증 필수 — 인증하지 않은 회원은 쓰기(글·주문 등)를 못 한다. 인증 수단이 없으면 강제하지 않는다
  "member.identity_required": "boolean",
  // 가입 전 본인인증 — 인증을 마친 브라우저만 가입할 수 있다(만 14세 미만·이미 가입한 사람은 인증 단계에서 거절).
  // 소셜 로그인 가입·설정 전 회원은 위 "필수" 와 같이 인증 전까지 쓰기가 막힌다
  "member.identity_at_signup": "boolean",
  // 모더레이션 (그누보드 기본 설정 동등성) — 줄바꿈/쉼표 구분 목록
  "moderation.banned_words": "string",         // 글·댓글·쪽지·이름에 못 쓰는 단어
  "moderation.denied_names": "string",         // 닉네임 금지 목록 (기본: admin·관리자·운영자 등은 항상)
  "moderation.denied_email_domains": "string", // 가입 금지 이메일 도메인
  // 콘텐츠 보안 정책 — on | report-only | off (CspService)
  "security.csp": "string",
  "security.blocked_ips": "string",            // 접속 차단 IP (IPv4·CIDR·IPv6). 저장 시 자기잠금을 막는다
  // 새 버전 알림 — 관리자가 대시보드를 열 때 GitHub Releases 를 확인한다(6시간 캐시). 폐쇄망은 끈다.
  "system.update_check": "boolean",
};

/** 사업자정보를 담는 설정 키 (단일 JSON) */
const BUSINESS_KEY = "site.business_info";

@Controller("api")
export class SiteController {
  constructor(
    @Inject(DB) private readonly db: BrickDb,
    @Inject(CACHE) private readonly cache: CacheProvider,
    @Inject(HOOKS) private readonly hooks: HookBus,
    private readonly audit: AuditService,
    private readonly moderation: ModerationService,
    @Inject(STORAGE) private readonly storage: StorageProvider,
    private readonly images: ImageService,
    private readonly csp: CspService,
    private readonly loader: PluginLoaderService,
  ) {}

  /** 사이트 언어 — **공개**. 로그인·가입 화면이 첫 페인트에 쓴다 */
  @Get("i18n")
  async i18n() {
    // 사이트명도 함께 준다 — 로그인·가입 화면이 사이트 이름을 보여주는 데
    // 쓴다 (요청 하나로: 언어와 이름은 같은 화면이 같은 시점에 필요로 한다)
    const rows = await this.db
      .select().from(siteSettings)
      .where(inArray(siteSettings.key, ["site.locale", "site.name"]));
    const get = (k: string) => rows.find((r) => r.key === k)?.value;
    return {
      locale: normalizeLocale(get("site.locale")),
      siteName: String(get("site.name") ?? "Brick"),
      /*
       * 비회원이 쓰는 맨 위 띠 링크(쇼핑몰의 주문조회 · 고객센터). 로그인 화면은 테마 밖(Next)이라 띠가 없는데,
       * 카페24 로그인 화면의 "비회원 주문조회" 처럼 주문만 찾으러 온 손님이 가장 먼저 찾는 길이다.
       * 확장이 등록한 것을 그대로 준다 — 코어 화면이 쇼핑몰의 경로를 알 필요가 없다.
       */
      guestLinks: this.loader.headerActionsFor(false, "util").map((l) => ({ label: l.label, url: l.url })),
    };
  }

  // ── 사이트 설정 ────────────────────────────────────
  @Get("settings")
  @UseGuards(AdminGuard)
  async getSettings() {
    const rows = await this.db.select().from(siteSettings);
    const out: Record<string, unknown> = {};
    for (const row of rows) {
      // 플러그인 전용 설정은 관리자 일반 화면에 노출하지 않는다
      if (!row.key.startsWith("plugin:")) out[row.key] = row.value;
    }
    return out;
  }

  /**
   * 사업자정보 조회 — **공개**다.
   *
   * 전자상거래법 제13조는 소비자가 쉽게 알 수 있도록 표시하라고 정한다.
   * 관리자만 볼 수 있으면 표시 의무를 지키는 것이 아니다.
   * 테마가 푸터에 렌더하지만, 별도 화면(사업자정보 페이지)을 만들 수도 있으므로
   * API 로도 낸다.
   */
  @Get("business-info")
  async getBusinessInfo() {
    const info = await this.readBusinessInfo();
    const status = isCommerceReady(info);
    return {
      info,
      labels: FIELD_LABEL,
      // 관리 화면이 "쇼핑몰을 열 수 있는 상태인가"를 알려주는 데 쓴다
      commerceReady: status.ready,
      missing: status.missing,
    };
  }

  @Put("business-info")
  @UseGuards(AdminGuard)
  async putBusinessInfo(
    @Body() body: Record<string, unknown>,
    @Req() req: FastifyRequest,
  ) {
    const { info, errors, warnings } = validateBusinessInfo(body ?? {});
    if (errors.length) throw new BadRequestException(errors.join(" "));

    await this.db
      .insert(siteSettings)
      .values({ key: BUSINESS_KEY, value: info as never })
      .onConflictDoUpdate({
        target: siteSettings.key,
        set: { value: info as never, updatedAt: new Date() },
      });

    // 푸터에 렌더되므로 모든 페이지 캐시를 비운다
    await this.cache.invalidateTag("pages");
    await this.audit.fromRequest(req as never, {
      action: "settings.business_info", targetType: "settings",
      summary: info.companyName || "(상호 없음)",
    });

    const status = isCommerceReady(info);
    return { ok: true, warnings, commerceReady: status.ready, missing: status.missing };
  }

  private async readBusinessInfo(): Promise<BusinessInfo> {
    const [row] = await this.db
      .select()
      .from(siteSettings)
      .where(eq(siteSettings.key, BUSINESS_KEY))
      .limit(1);
    return { ...EMPTY_BUSINESS_INFO, ...((row?.value as Partial<BusinessInfo>) ?? {}) };
  }

  @Put("settings")
  @UseGuards(AdminGuard)
  async putSettings(@Body() body: Record<string, unknown>, @Req() req: FastifyRequest) {
    for (const [key, value] of Object.entries(body ?? {})) {
      const type = EDITABLE_SETTINGS[key];
      if (!type) throw new BadRequestException(msg("err.settingNotEditable", { key }));
      if (type === "string" && typeof value !== "string") throw new BadRequestException(msg("err.settingMustBeString", { key }));
      if (type === "boolean" && typeof value !== "boolean") throw new BadRequestException(msg("err.settingMustBeBool", { key }));

      // 언어는 지원 목록만 받는다 — 없는 언어를 저장하면 "설정했는데 그대로
      // 한국어"인 반쪽 상태가 된다. 거절하고 목록을 알려주는 것이 맞다.
      if (key === "site.locale" && !(AVAILABLE_LOCALES as readonly string[]).includes(String(value))) {
        throw new BadRequestException(msg("err.unsupportedLocale", {
          value: String(value),
          available: AVAILABLE_LOCALES.join(", "),
        }));
      }

      // CSP 는 세 가지 값만 받는다 — 오타로 정책이 조용히 꺼지는 일이 없게
      if (key === "security.csp" && !["on", "report-only", "off"].includes(String(value))) {
        throw new BadRequestException("콘텐츠 보안 정책은 on · report-only · off 중 하나여야 합니다.");
      }

      if (key === REGISTER_LEVEL_KEY && parseRegisterLevel(value) === null) {
        throw new BadRequestException("가입 레벨은 1부터 9까지입니다.");
      }

      // 띠배너 링크도 같은 규칙 — javascript: 로 사이트 전체에 스크립트를 심을 수 있으면 안 된다
      if (key === "site.topbar_url" && String(value).trim() !== "" && publicUrl(value) === null) {
        throw new BadRequestException("띠배너 링크는 https:// 로 시작하는 주소 또는 / 로 시작하는 경로여야 합니다.");
      }

      if (key === "site.og_image" && String(value).trim() !== "" && publicUrl(value) === null) {
        throw new BadRequestException("공유 이미지는 https:// 로 시작하는 주소 또는 /uploads/… 경로여야 합니다.");
      }

      // 관리자 IP 제한 — 형식 오류와 **자기잠금**을 저장 시점에 막는다.
      // 지금 접속한 IP 가 목록에 없으면 저장하는 순간 자신이 잠긴다.
      if (key === "security.admin_ip_allowlist" && String(value).trim() !== "") {
        const parsed = parseAllowlist(String(value));
        if (parsed.invalid.length) {
          throw new BadRequestException(msg("err.badIpListHint", { list: parsed.invalid.join(", ") }));
        }
        if (!ipAllowed(req.ip, String(value))) {
          throw new BadRequestException(msg("err.wouldLockSelfIp", { ip: req.ip }));
        }
      }
      /*
       * 2단계 인증 강제 — IP 제한과 **똑같은 자기잠금**이다.
       *
       * 켜는 순간 AdminGuard 가 2FA 없는 관리자의 관리 작업을 전부 막는다.
       * 그 "관리 작업"에는 이 설정을 되돌리는 것도 들어가므로, 본인이 등록하지
       * 않은 채 켜면 DB 를 직접 만지지 않는 한 빠져나올 수 없다.
       */
      if (key === "security.require_2fa_for_staff" && value === true) {
        const userId = (req as unknown as { user?: { id?: string } }).user?.id;
        const { rows } = await this.db.execute(sql`
          SELECT 1 FROM user_totp
          WHERE user_id = ${userId}::uuid AND is_enabled = true LIMIT 1
        `);
        if (rows.length === 0) {
          throw new BadRequestException(
            "지금 로그인한 관리자 계정에 2단계 인증이 없습니다 — 저장하면 스스로 잠깁니다. " +
              "내 정보 화면의 2단계 인증에서 먼저 등록한 뒤 켜주세요.",
          );
        }
      }

      // 접속 차단 IP — 형식과 **자기잠금**을 저장 시점에 막는다. 지금 접속한 IP 를 차단하면
      // 저장하는 순간 관리자 자신이 403 을 본다.
      if (key === "security.blocked_ips" && String(value).trim() !== "") {
        const parsed = parseAllowlist(String(value));
        if (parsed.invalid.length) {
          throw new BadRequestException(msg("err.badIpList", { list: parsed.invalid.join(", ") }));
        }
        if (ipAllowed(req.ip, String(value))) {
          throw new BadRequestException(msg("err.wouldBlockSelfIp", { ip: req.ip }));
        }
      }
      await this.db
        .insert(siteSettings)
        .values({ key, value: value as never })
        .onConflictDoUpdate({ target: siteSettings.key, set: { value: value as never, updatedAt: new Date() } });
    }
    this.moderation.invalidate(); // 금지 단어·차단 IP 는 다음 요청부터 바로
    this.csp.invalidate(); // 정책을 켜고 끈 것이 다음 응답부터 보이게
    await this.cache.invalidateTag("pages"); // 사이트명 등이 모든 페이지에 렌더된다
    // 언어 등 설정 캐시를 가진 쪽(플러그인 로더)이 즉시 새로 읽게 알린다
    await this.hooks.doAction("site.settings_changed", { keys: Object.keys(body ?? {}) });
    await this.audit.fromRequest(req as never, {
      action: "settings.update", targetType: "settings",
      summary: Object.keys(body ?? {}).join(", "),
    });
    return { ok: true };
  }

  /**
   * 공유 미리보기 이미지 업로드 — 아무 사진을 올리면 **정확히 1200×630** 으로 잘라 저장하고
   * site.og_image 에 그 주소를 넣는다.
   *
   * 왜 미디어에 올려 주소를 붙이게 하지 않는가: og:image 는 1.91:1 이 아니면 카카오톡·페이스북이
   * 제멋대로 자른다(얼굴이 잘리고 글자가 밀린다). 운영자가 비율을 맞춰 편집해 오길 기대하는 대신
   * 서버가 맞춘다. WebP 를 못 읽는 크롤러가 있으니 JPEG 로, 투명 배경은 흰색으로.
   */
  @Post("settings/og-image")
  @UseGuards(AdminGuard)
  async uploadOgImage(@Req() req: FastifyRequest) {
    const file = await req.file();
    if (!file) throw new BadRequestException("이미지 파일이 없습니다.");
    if (!/^image\/(png|jpeg|webp|gif)$/.test(file.mimetype)) {
      throw new BadRequestException("공유 이미지는 png·jpg·webp·gif 만 올릴 수 있습니다.");
    }
    const raw = await file.toBuffer();
    if (!raw.length) throw new BadRequestException("빈 파일입니다.");
    if (raw.length > 10 * 1024 * 1024) throw new BadRequestException("공유 이미지는 10MB 이하만 올릴 수 있습니다.");
    if (!(await this.images.isAvailable())) {
      throw new BadRequestException("이 서버에서는 이미지 변환을 쓸 수 없습니다 — 1200×630 으로 만든 이미지를 미디어에 올리고 주소를 붙여 넣으세요.");
    }
    const cover = await this.images.thumbnail(raw, file.mimetype === "image/gif" ? "image/png" : file.mimetype, {
      width: 1200, height: 630, format: "jpeg", quality: 85,
    });
    if (!cover) throw new BadRequestException("이미지를 읽을 수 없습니다.");

    const key = `site/og-${uuidv7()}.jpg`;
    const stored = await this.storage.put(key, cover.buffer, "image/jpeg");

    // 이전에 이 통로로 만든 파일은 지운다 — 바꿀 때마다 쌓이면 안 된다. 직접 붙여 넣은 주소는 건드리지 않는다
    const [prev] = await this.db.select().from(siteSettings).where(eq(siteSettings.key, "site.og_image")).limit(1);
    const prevUrl = String(prev?.value ?? "");
    const prevKey = prevUrl.startsWith(this.storage.publicUrl("site/og-")) ? prevUrl.slice(this.storage.publicUrl("").length) : null;

    await this.db
      .insert(siteSettings)
      .values({ key: "site.og_image", value: stored.url as never })
      .onConflictDoUpdate({ target: siteSettings.key, set: { value: stored.url as never, updatedAt: new Date() } });
    if (prevKey && prevKey !== key) await this.storage.delete(prevKey).catch(() => undefined);
    await this.cache.invalidateTag("pages");
    await this.audit.fromRequest(req as never, { action: "settings.update", targetType: "settings", summary: "site.og_image (upload)" });
    return { ok: true, url: stored.url, width: cover.width, height: cover.height, size: stored.size };
  }

  // ── 메뉴 ──────────────────────────────────────────
  @Get("menus/:location")
  async getMenu(@Param("location") location: string) {
    const [row] = await this.db.select().from(menus).where(eq(menus.location, location)).limit(1);
    return { location, items: (row?.items ?? []) as MenuItem[] };
  }

  @Put("menus/:location")
  @UseGuards(AdminGuard)
  async putMenu(
    @Param("location") location: string,
    @Body() body: { items: MenuItem[] },
    @Req() req: FastifyRequest,
  ) {
    /*
     * 그리는 자리는 머리와 푸터 둘뿐이다. 아무 이름이나 받으면 오타("foter")로 저장해도 "저장했습니다" 가 나오고
     * 화면에는 아무것도 바뀌지 않는다 — 운영자는 무엇이 틀렸는지 알 길이 없다.
     */
    if (location !== "header" && location !== "footer") {
      throw new BadRequestException(msg("err.menuLocation"));
    }
    const items = this.validateItems(body?.items ?? [], 0);
    const [existing] = await this.db.select().from(menus).where(eq(menus.location, location)).limit(1);
    if (existing) {
      await this.db.update(menus).set({ items: items as never, updatedAt: new Date() }).where(eq(menus.id, existing.id));
    } else {
      await this.db.insert(menus).values({ id: uuidv7(), location, items: items as never });
    }
    await this.cache.invalidateTag("pages");
    await this.audit.fromRequest(req as never, {
      action: "menu.update", targetType: "menu", targetId: location,
      summary: `${items.length}개 항목`,
    });
    return { ok: true };
  }

  private validateItems(items: MenuItem[], depth: number): MenuItem[] {
    if (depth > 2) throw new BadRequestException("메뉴는 3단계까지만 지원합니다.");
    if (items.length > 50) throw new BadRequestException("메뉴 항목이 너무 많습니다.");
    return items.map((item) => {
      const label = String(item?.label ?? "").trim();
      const url = String(item?.url ?? "").trim();
      if (!label) throw new BadRequestException("메뉴 이름은 필수입니다.");
      // javascript: 등 위험한 스킴 차단
      if (!/^(\/|https?:\/\/|#)/.test(url)) throw new BadRequestException(msg("err.urlNotAllowed", { url }));
      return {
        label: label.slice(0, 100),
        url: url.slice(0, 500),
        ...(item.children?.length ? { children: this.validateItems(item.children, depth + 1) } : {}),
      };
    });
  }

}
