import {
  BadRequestException, Body, ConflictException, Controller, Delete, ForbiddenException, Get, HttpException,
  HttpStatus, Inject, Param, Post, Put, Query, Req, Res, UseGuards,
} from "@nestjs/common";
import { and, count, desc, eq, ilike, inArray, ne, or, sql } from "drizzle-orm";
import { uuidv7 } from "uuidv7";
import argon2 from "argon2";
import type { FastifyReply, FastifyRequest } from "fastify";
import { IdentityService, SIGNUP_COOKIE, signupCookie } from "../identity/identity.service.js";
import type { BrickDb } from "@brick/database";
import { siteSettings, users } from "@brick/database";
import { registerLevel } from "./register-level.js";
import { ensureReferralCode, findReferrer, normalizeReferralCode, referralEnabled } from "./referral.js";
import type { HookBus } from "@brick/core";
import { AdminGuard, AuthGuard } from "../auth/auth.guard.js";
import { AuthService } from "../auth/auth.service.js";
import { RateLimitService } from "../auth/rate-limit.service.js";
import { ReauthService } from "../auth/reauth.service.js";
import { PasswordConfirmService } from "../auth/password-confirm.service.js";
import type { CaptchaProvider } from "@brick/core";
import { AuditService } from "../audit/audit.service.js";
import { CAPTCHA, DB, HOOKS, STORAGE } from "../../runtime.module.js";
import type { StorageProvider } from "@brick/core";
import { ModerationService } from "../moderation/moderation.service.js";
import { extname } from "node:path";
import { isUniqueViolation } from "@brick/core";
import { AgreementsService } from "../members/agreements.service.js";
import { EmailVerifyService } from "../members/email-verify.service.js";
import { ImageService } from "../images/image.service.js";
import { msg } from "../../common/localized-error.js";

const EMAIL_RE = /^[^\s@]+@[^\s@]+\.[^\s@]+$/;
const ROLES = ["admin", "manager", "member"] as const;

/** 회원이 쓰는 평문(자기소개·서명) — 줄바꿈은 LF 하나로, 나머지 제어 문자는 뺀다 */
function cleanPlain(v: unknown): string {
  return String(v ?? "").replace(/\r\n?/g, "\n").replace(/[\u0000-\u0009\u000b-\u001f\u007f]/g, "").trim();
}

@Controller("api")
export class UsersController {
  constructor(
    @Inject(DB) private readonly db: BrickDb,
    @Inject(HOOKS) private readonly hooks: HookBus,
    private readonly auth: AuthService,
    private readonly rateLimit: RateLimitService,
    private readonly reauth: ReauthService,
    private readonly audit: AuditService,
    @Inject(CAPTCHA) private readonly captcha: CaptchaProvider,
    private readonly agreements: AgreementsService,
    private readonly emailVerify: EmailVerifyService,
    @Inject(STORAGE) private readonly storage: StorageProvider,
    private readonly moderation: ModerationService,
    private readonly images: ImageService,
    private readonly identity: IdentityService,
    private readonly passwordConfirm: PasswordConfirmService,
  ) {}

  /** 닉네임(표시 이름) 변경 주기(일). 설정이 없거나 이상하면 0 = 제한 없음 */
  private async nickChangeDays(): Promise<number> {
    const [row] = await this.db.select().from(siteSettings).where(eq(siteSettings.key, "member.nick_change_days")).limit(1);
    const n = Math.floor(Number(row?.value ?? 0));
    return Number.isFinite(n) && n > 0 ? Math.min(n, 3650) : 0;
  }

  /** 가입 화면이 그릴 칸 — 공개. 추천인 칸은 운영자가 켰을 때만 */
  @Get("register/options")
  async registerOptions() {
    return { referral: await referralEnabled(this.db) };
  }

  /**
   * 내 추천 코드 — 추천 링크(`/register?ref=코드`)로 나눈다. 처음 열 때 만든다.
   * 추천으로 가입한 수만 준다(누가 가입했는지는 주지 않는다 — 그 회원의 정보다).
   */
  @Get("me/referral")
  @UseGuards(AuthGuard)
  async myReferral(@Req() req: FastifyRequest & { user: { id: string } }) {
    if (!(await referralEnabled(this.db))) return { enabled: false };
    const code = await ensureReferralCode(this.db, req.user.id);
    const { rows } = await this.db.execute(sql`
      SELECT count(*) AS n FROM users WHERE referred_by = ${req.user.id}::uuid AND withdrawn_at IS NULL
    `);
    return { enabled: true, code, count: Number(rows[0]?.n ?? 0) };
  }

  /** 회원가입 — site.registration_open 설정으로 열고 닫을 수 있다 */
  @Post("register")
  async register(
    @Body() body: {
      email: string; password: string; displayName: string;
      captchaToken?: string; captchaAnswer?: string;
      /** 약관 동의 (kind → 동의 여부). 필수 항목을 빠뜨리면 가입이 거부된다 */
      agreements?: Record<string, boolean>;
      /** 만 14세 이상 확인 */
      ageConfirmed?: boolean;
      /** 추천 코드 (선택) — 추천인 사용을 켠 사이트만 본다 */
      referralCode?: string;
    },
    @Req() req: FastifyRequest,
    @Res({ passthrough: true }) reply: FastifyReply,
  ) {
    const open = await this.setting<boolean>("site.registration_open");
    if (open === false) throw new ForbiddenException("회원가입이 닫혀 있습니다.");

    // 캡차를 먼저 검사한다 — 비밀번호 해싱(argon2)은 비싸므로,
    // 봇이 그 비용을 유발하기 전에 걸러내야 한다.
    if (this.captcha.enabled) {
      const passed = await this.captcha.verify(body?.captchaToken ?? "", body?.captchaAnswer ?? "");
      if (!passed) {
        throw new BadRequestException({
          message: "자동입력 방지 문자가 올바르지 않습니다. 다시 시도해주세요.",
          field: "captchaAnswer",
        });
      }
    }

    const email = (body?.email ?? "").toLowerCase().trim();

    // 가입 스팸 방어 — 두 축으로 나눈다.
    //
    // IP 하나에 5회/시간은 너무 좁다. 사무실·학교·카페처럼 NAT 뒤에서
    // 여러 사람이 가입하면 여섯 번째 사람이 막힌다 — 로그인에서 이미 같은
    // 문제를 겪고 고친 적이 있다(이메일별·IP별로 분리).
    //
    // 그래서: 같은 이메일 3회/시간(재시도 루프 차단),
    //         같은 IP 20회/시간(대량 생성 차단).
    // 봇 차단의 본체는 캡차이고, 레이트리밋은 그 보조다.
    for (const [key, limit, label] of [
      [`register-email:${email}`, 3, "이 이메일로"],
      [`register-ip:${req.ip}`, 20, "이 네트워크에서"],
    ] as const) {
      const { allowed, retryAfterSeconds } = await this.rateLimit.consume(key, limit, 60 * 60_000);
      if (!allowed) {
        throw new HttpException(
          msg("err.tooManySignups", { label, minutes: Math.ceil(retryAfterSeconds / 60) }),
          HttpStatus.TOO_MANY_REQUESTS,
        );
      }
    }

    const displayName = (body?.displayName ?? "").trim();
    /*
     * 어느 칸이 문제인지 함께 알려준다.
     *
     * 메시지만 주면 손님은 세 칸을 되짚어야 하고, 그 지점이 가입 직전이다. 화면은 field 로
     * 그 칸에 표시를 걸고 포커스를 옮긴다 — 주문서에서 같은 것을 하고 있다.
     */
    const invalid = (message: string, field: string) => new BadRequestException({ message, field });
    if (!EMAIL_RE.test(email)) throw invalid("올바른 이메일을 입력하세요.", "email");
    if ((body?.password ?? "").length < 8) throw invalid("비밀번호는 8자 이상이어야 합니다.", "password");
    if (displayName.length < 2 || displayName.length > 30) {
      throw invalid("이름은 2~30자로 입력하세요.", "displayName");
    }
    // 운영진 사칭 이름·금지 단어·가입 금지 도메인 (사이트 설정)
    const nameProblem = await this.moderation.nameProblem(displayName);
    if (nameProblem) throw invalid(nameProblem, "displayName");
    const emailProblem = await this.moderation.emailProblem(email);
    if (emailProblem) throw invalid(emailProblem, "email");

    // 만 14세 미만은 법정대리인 동의 절차 없이 가입시킬 수 없다.
    // 생년월일 전체를 받지 않는다 — 확인에 필요한 최소는 "14세 이상인가" 뿐이다.
    if (body?.ageConfirmed === false) {
      throw new BadRequestException(
        "만 14세 미만은 법정대리인 동의가 필요합니다. 사이트 운영자에게 문의해주세요.",
      );
    }

    /*
     * 가입 전 본인인증 — 켜져 있으면 이 브라우저가 인증을 마쳤어야 한다. 비밀번호 해싱 전에 먼저 본다(비싸다).
     * 결과를 **가져가는 것**은 아래 트랜잭션 안이다 — 계정만 만들어지고 인증이 붙지 않는 일이 없게.
     */
    const identityToken = signupCookie(req);
    const identityRequired = await this.identity.signupRequired();
    if (identityRequired && !(await this.identity.signupStatus(identityToken)).verified) {
      throw new ForbiddenException({
        message: "가입하기 전에 본인인증을 해주세요. 인증한 지 30분이 지났다면 다시 인증해야 합니다.",
        field: "identity",
      });
    }

    /*
     * 추천인 — 잘못 적은 코드는 조용히 버리지 않고 그 칸을 가리켜 거절한다. 버리면 추천한 사람은 포인트를 못 받고
     * 아무도 그 이유를 모른다. 추천인 사용을 끈 사이트에서는 코드를 보지 않는다(옛 추천 링크로 와도 가입은 된다).
     */
    let referrerId: string | null = null;
    const referralCode = normalizeReferralCode(body?.referralCode);
    if (referralCode && (await referralEnabled(this.db))) {
      referrerId = await findReferrer(this.db, referralCode);
      if (!referrerId) throw invalid("추천인 코드를 찾을 수 없습니다.", "referralCode");
    }

    const id = uuidv7();
    const passwordHash = await argon2.hash(body.password);
    const level = await registerLevel(this.db);

    // 계정 생성과 동의 기록은 한 트랜잭션이다.
    // 나뉘면 "동의 없이 만들어진 계정"이 남을 수 있고, 그건 위법 상태다.
    let marketingOptIn = false;
    try {
      await this.db.transaction(async (tx) => {
        await tx.insert(users).values({
          id,
          email,
          passwordHash,
          displayName,
          role: "member",
          level,
          referredBy: referrerId,
        });
        const consent = await this.agreements.recordForUser(tx as unknown as BrickDb, {
          userId: id,
          accepted: body?.agreements ?? {},
          ip: req.ip,
        });
        marketingOptIn = consent.marketingOptIn;
        if (marketingOptIn) {
          await tx.execute(sql`
            UPDATE users SET marketing_opt_in = true WHERE id = ${id}::uuid
          `);
        }
        if (identityRequired) {
          const taken = await this.identity.consumeSignup(tx as unknown as BrickDb, identityToken, id);
          if (!taken.ok) throw new HttpException({ message: taken.message, field: "identity" }, taken.status);
        }
      });
    } catch (err) {
      if (isUniqueViolation(err, "users_email")) {
        throw new ConflictException({ message: "이미 등록된 이메일입니다.", field: "email" });
      }
      throw err;
    }

    // 가입이 가져간 인증은 다시 쓸 수 없다 — 쿠키도 치운다
    if (identityRequired) reply.clearCookie(SIGNUP_COOKIE, { path: "/api" });

    // 인증 메일은 가입을 막지 않는다 — SMTP 가 없는 사이트에서 가입이 실패하면
    // 설치 직후 아무도 들어올 수 없다. 실패해도 계정은 남고, 나중에 재발송한다.
    try {
      await this.emailVerify.send({ userId: id });
    } catch {
      // 메일 실패는 조용히 넘긴다 (재발송 경로가 있다)
    }

    // referrerId — 추천인 적립(brick-point)이 듣는다. 구독자는 가입한 회원 id 로 한 번만 적립한다(멱등)
    await this.hooks.doAction("user.registered", { userId: id, email, referrerId });
    await this.audit.record({ action: "user.register", targetType: "user", targetId: id, summary: email, ip: req.ip });
    return { id };
  }

  /** 내 프로필 수정 (이름/비밀번호/생일) */
  @Put("me")
  @UseGuards(AuthGuard)
  async updateMe(
    @Req() req: FastifyRequest & { user: { id: string } },
    @Body() body: {
      displayName?: string; currentPassword?: string; newPassword?: string;
      /** 생일 (선택 · 월/일만). 둘 다 null 이면 삭제 — 언제든 지울 수 있어야 한다 */
      birthMonth?: number | null; birthDay?: number | null;
      /** 자기소개 (평문, 500자). 빈 문자열이면 지운다 */
      profileIntro?: string | null;
      /** 정보 공개 — 끄면 다른 회원의 카드에 자기소개·가입일·활동 수가 나오지 않는다 */
      profilePublic?: boolean;
      /** 서명 (평문, 300자) — 서명을 켠 게시판의 글 아래에 붙는다. 빈 문자열이면 지운다 */
      signature?: string | null;
    },
  ) {
    const patch: Record<string, unknown> = { updatedAt: new Date() };

    if (body.profileIntro !== undefined) {
      /*
       * 자기소개 — 평문만. 화면은 글자로 그리지만(태그가 되지 않는다) 저장할 때도 제어 문자를 빼고 줄바꿈만 남긴다.
       * 금지 단어는 이름과 같은 목록으로 막는다 — 카드는 모든 글쓴이 이름 옆에 뜨므로 광고를 걸기 좋은 자리다.
       */
      const intro = cleanPlain(body.profileIntro);
      if (intro.length > 500) throw new BadRequestException("자기소개는 500자까지 쓸 수 있습니다.");
      const hit = intro ? await this.moderation.findBannedWord(intro) : null;
      if (hit) throw new BadRequestException(msg("err.introBannedWord", { word: hit }));
      patch.profileIntro = intro || null;
    }
    if (body.profilePublic !== undefined) patch.profilePublic = body.profilePublic === true;
    if (body.signature !== undefined) {
      // 서명 — 자기소개와 같은 규칙(평문, 제어 문자 제거, 금지 단어). 글마다 붙으므로 더 짧게(300자)
      const signature = cleanPlain(body.signature);
      if (signature.length > 300) throw new BadRequestException("서명은 300자까지 쓸 수 있습니다.");
      const hit = signature ? await this.moderation.findBannedWord(signature) : null;
      if (hit) throw new BadRequestException(msg("err.signatureBannedWord", { word: hit }));
      patch.signature = signature || null;
    }

    // 생일 — 월·일이 함께 오거나 함께 null 이어야 한다 (반쪽 생일은 의미가 없다)
    if (body.birthMonth !== undefined || body.birthDay !== undefined) {
      const m = body.birthMonth ?? null;
      const d = body.birthDay ?? null;
      if (m === null && d === null) {
        patch.birthMonth = null;
        patch.birthDay = null;
      } else {
        const month = Math.floor(Number(m));
        const day = Math.floor(Number(d));
        const daysIn = [31, 29, 31, 30, 31, 30, 31, 31, 30, 31, 30, 31];
        if (!Number.isFinite(month) || month < 1 || month > 12
          || !Number.isFinite(day) || day < 1 || day > daysIn[month - 1]) {
          throw new BadRequestException("생일 날짜가 올바르지 않습니다.");
        }
        patch.birthMonth = month;
        patch.birthDay = day;
      }
    }

    if (body.displayName !== undefined) {
      const name = body.displayName.trim();
      if (name.length < 2 || name.length > 30) throw new BadRequestException("이름은 2~30자로 입력하세요.");
      const problem = await this.moderation.nameProblem(name);
      if (problem) throw new BadRequestException(problem);
      const [cur] = await this.db
        .select({ displayName: users.displayName, changedAt: users.displayNameChangedAt })
        .from(users).where(eq(users.id, req.user.id)).limit(1);
      if (cur && cur.displayName !== name) {
        /**
         * 변경 주기 — 이름을 자주 바꿔 글의 책임을 흐리는 것을 막는다(그누보드의 닉네임
         * 변경 제한). 첫 변경(changedAt 없음)은 언제나 허용한다.
         */
        const days = await this.nickChangeDays();
        if (days > 0 && cur.changedAt) {
          const until = new Date(cur.changedAt.getTime() + days * 86_400_000);
          if (until.getTime() > Date.now()) {
            const left = Math.ceil((until.getTime() - Date.now()) / 86_400_000);
            throw new BadRequestException(msg("err.nameChangeCooldown", { days, left }));
          }
        }
        patch.displayName = name;
        patch.displayNameChangedAt = new Date();
      }
    }

    if (body.newPassword) {
      // 비밀번호 변경에는 현재 비밀번호를 반드시 확인한다 (세션 탈취 시 계정 탈취로 번지지 않도록).
      // 횟수를 센다 — 세지 않으면 훔친 세션으로 현재 비밀번호를 대입해 맞히는 순간 계정을 가져간다.
      // 새 비밀번호의 형식을 먼저 본다: 형식 실수로 시도 몫을 쓰게 하지 않는다
      if (body.newPassword.length < 8) throw new BadRequestException("새 비밀번호는 8자 이상이어야 합니다.");
      await this.passwordConfirm.assertConfirmed(req.user.id, body.currentPassword ?? "", () => new BadRequestException("현재 비밀번호가 올바르지 않습니다."));
      patch.passwordHash = await argon2.hash(body.newPassword);
    }

    await this.db.update(users).set(patch).where(eq(users.id, req.user.id));
    // 비밀번호를 바꾸면 다른 모든 세션을 무효화한다
    if (patch.passwordHash) await this.auth.revokeAllSessions(req.user.id);
    return { ok: true };
  }

  /**
   * 프로필 이미지 업로드 (multipart, 한 장).
   * 이미지 형식만, 4MB 이하. 저장 키는 서버가 만든다(원본 파일명은 경로에 쓰지 않는다).
   * 이전 이미지는 지운다 — 바꿀 때마다 스토리지에 쌓이면 안 된다.
   */
  @Post("me/avatar")
  @UseGuards(AuthGuard)
  async uploadAvatar(@Req() req: FastifyRequest & { user: { id: string } }) {
    const file = await req.file();
    if (!file) throw new BadRequestException("이미지 파일이 없습니다.");
    const ext = extname(file.filename ?? "").toLowerCase();
    const okExt: Record<string, string[]> = {
      ".png": ["image/png"], ".jpg": ["image/jpeg"], ".jpeg": ["image/jpeg"],
      ".gif": ["image/gif"], ".webp": ["image/webp"],
    };
    if (!okExt[ext] || !okExt[ext].includes(file.mimetype)) {
      throw new BadRequestException("프로필 이미지는 png·jpg·gif·webp 만 올릴 수 있습니다.");
    }
    const buffer = await file.toBuffer();
    if (!buffer.length) throw new BadRequestException("빈 파일입니다.");
    if (buffer.length > 4 * 1024 * 1024) throw new BadRequestException("프로필 이미지는 4MB 이하만 올릴 수 있습니다.");

    const [cur] = await this.db.select({ avatarUrl: users.avatarUrl }).from(users).where(eq(users.id, req.user.id)).limit(1);
    /*
     * 프로필 이미지는 화면에서 26~56px 로 보인다 — 4MB 원본을 그대로 두면 헤더가 매 요청마다
     * 그것을 내려받는다. 256px 정사각 WebP 로 줄이고 EXIF(촬영 위치)를 지운다.
     * sharp 가 없는 환경에서는 원본이 저장된다(기능만 빠지고 업로드는 된다).
     */
    const square = await this.images.thumbnail(buffer, file.mimetype, { width: 256, quality: 82 });
    const body = square?.buffer ?? buffer;
    const bodyType = square?.contentType ?? file.mimetype;
    const key = `avatars/${req.user.id}/${uuidv7()}${square?.ext ?? ext}`;
    await this.storage.put(key, body, bodyType);
    const url = this.storage.publicUrl(key);
    await this.db.update(users).set({ avatarUrl: url, updatedAt: new Date() }).where(eq(users.id, req.user.id));
    await this.deleteAvatarObject(cur?.avatarUrl ?? null);
    return { ok: true, avatarUrl: url };
  }

  @Delete("me/avatar")
  @UseGuards(AuthGuard)
  async removeAvatar(@Req() req: FastifyRequest & { user: { id: string } }) {
    const [cur] = await this.db.select({ avatarUrl: users.avatarUrl }).from(users).where(eq(users.id, req.user.id)).limit(1);
    await this.db.update(users).set({ avatarUrl: null, updatedAt: new Date() }).where(eq(users.id, req.user.id));
    await this.deleteAvatarObject(cur?.avatarUrl ?? null);
    return { ok: true };
  }

  /** 공개 URL 에서 스토리지 키를 되짚어 지운다. 우리 스토리지의 avatars/ 아래가 아니면 건드리지 않는다 */
  private async deleteAvatarObject(url: string | null): Promise<void> {
    if (!url) return;
    const i = url.indexOf("avatars/");
    if (i < 0) return;
    await this.storage.delete(url.slice(i)).catch(() => undefined);
  }

  /**
   * 공개 프로필 카드 — 글쓴이 이름을 눌렀을 때 뜨는 작은 카드가 부른다.
   * 이메일·생일 같은 개인정보는 절대 내보내지 않는다. 이름·이미지·가입월·역할 라벨·자기소개만.
   * 탈퇴·비활성 회원은 404 — "없는 사람"으로 보이는 것이 맞다.
   *
   * 정보 공개를 끈 회원(그누보드 mb_open)은 이름·이미지·역할 라벨만 — 가입일·자기소개는 싣지 않고 `public: false` 로
   * 알린다(게시판의 활동 수도 같은 칸을 보고 감춘다). 운영자 라벨은 끄지 않는다: 운영진인지 아는 것은 손님을 지키는 정보다.
   */
  @Get("members/:id/card")
  async publicCard(@Param("id") id: string) {
    if (!/^[0-9a-f-]{36}$/i.test(id)) throw new BadRequestException("잘못된 요청입니다.");
    const [row] = await this.db
      .select({ displayName: users.displayName, avatarUrl: users.avatarUrl, role: users.role, createdAt: users.createdAt,
                isActive: users.isActive, withdrawnAt: users.withdrawnAt,
                profileIntro: users.profileIntro, profilePublic: users.profilePublic })
      .from(users).where(eq(users.id, id)).limit(1);
    if (!row || !row.isActive || row.withdrawnAt) throw new HttpException("회원을 찾을 수 없습니다.", HttpStatus.NOT_FOUND);
    const open = row.profilePublic !== false;
    return {
      displayName: row.displayName,
      avatarUrl: row.avatarUrl ?? null,
      joinedAt: open ? row.createdAt : null,
      intro: open ? (row.profileIntro ?? null) : null,
      public: open,
      roleLabel: row.role === "admin" || row.role === "manager" ? "운영자" : null,
    };
  }

  // ── 관리자: 회원 관리 ──────────────────────────────
  @Get("users")
  @UseGuards(AdminGuard)
  async list(
    @Req() req: FastifyRequest,
    @Query("page") pageParam?: string,
    @Query("q") qParam?: string,
    @Query("level") levelParam?: string,
  ) {
    // 회원 개인정보(이메일) 열람 — 훔친 세션만으로는 못 본다.
    // 최근 10분 내 비밀번호 재확인(POST /api/me/security/reauth)이 필요하다.
    this.reauth.assertRequest(req as never);
    const page = Math.max(1, Number(pageParam ?? 1));
    const size = 30;
    /*
     * 검색 — 이메일과 이름.
     *
     * 회원이 만 명인 사이트에서 "김철수" 를 찾으려면 서른 명씩 삼백 쪽을 넘겨야 했다.
     * 운영자가 회원 목록을 여는 이유는 대개 **한 사람을 찾기 위해서**다(문의가 왔다,
     * 결제가 막혔다) — 그 일을 못 하는 목록이었다.
     *
     * `%`·`_` 는 이스케이프한다. 안 하면 `%` 한 글자로 전체가 나와서, 좁히려던
     * 검색어가 아무것도 좁히지 않는다.
     */
    const q = String(qParam ?? "").trim().slice(0, 100);
    const like = `%${q.replace(/[\\%_]/g, (c) => `\\${c}`)}%`;
    /*
     * 레벨로 거르기 — "가입 승인" 운영(가입 레벨 1)에서 운영자가 여는 목록은 "아직 레벨 1 인 사람" 이다.
     * 이것이 없으면 승인할 사람을 찾으려고 전체 회원을 넘겨야 한다. 범위 밖 값은 거르지 않은 것으로 본다.
     */
    const lv = Number(levelParam);
    const byLevel = Number.isInteger(lv) && lv >= 1 && lv <= 10 ? eq(users.level, lv) : undefined;
    const where = and(q ? or(ilike(users.email, like), ilike(users.displayName, like)) : undefined, byLevel);
    const [items, [total]] = await Promise.all([
      this.db
        .select({
          id: users.id, email: users.email, displayName: users.displayName,
          role: users.role, level: users.level, isActive: users.isActive, createdAt: users.createdAt,
          adminMemo: users.adminMemo, adminScopes: users.adminScopes,
        })
        .from(users)
        .where(where)
        .orderBy(desc(users.createdAt))
        .limit(size)
        .offset((page - 1) * size),
      // count 와 목록이 **같은 조건**을 써야 한다 — 다르면 "37명" 이라 적고 서른 명만 보여준다
      this.db.select({ value: count() }).from(users).where(where),
    ]);
    return { items, total: Number(total?.value ?? 0), page, pageSize: size };
  }

  /**
   * 여러 회원의 레벨을 한꺼번에 — 그누보드 회원 목록의 "선택수정". 가입 승인(레벨 1 → 2)은 대개 여러 명을 한 번에 한다.
   *
   * 감사 기록은 **회원마다** 남긴다(바꾸기 전 레벨과 함께) — 한 줄로 묶으면 "이 회원은 언제 누가 올렸나" 를 찾을 수 없다.
   * 이미 그 레벨인 회원은 건드리지 않고 기록도 남기지 않는다.
   */
  @Post("users/bulk-level")
  @UseGuards(AdminGuard)
  async bulkLevel(
    @Body() body: { ids?: unknown; level?: unknown },
    @Req() req: FastifyRequest & { user: { id: string } },
  ) {
    const level = Number(body?.level);
    if (!Number.isInteger(level) || level < 1 || level > 10) throw new BadRequestException("회원 레벨은 1부터 10까지입니다.");
    const ids = Array.isArray(body?.ids) ? [...new Set(body.ids.map(String))] : [];
    const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
    if (!ids.length || ids.length > 200 || !ids.every((id) => UUID.test(id))) {
      throw new BadRequestException("레벨을 바꿀 회원을 1명부터 200명까지 고르세요.");
    }
    const changed = await this.db.transaction(async (tx) => {
      // 잠그고 다시 읽는다 — 같은 회원을 두 운영자가 동시에 바꿀 때 감사 기록의 "바꾸기 전" 이 틀리지 않게
      const before = await tx
        .select({ id: users.id, email: users.email, level: users.level })
        .from(users)
        .where(and(inArray(users.id, ids), ne(users.level, level)))
        .for("update");
      if (before.length) {
        await tx.update(users).set({ level, updatedAt: new Date() })
          .where(inArray(users.id, before.map((b) => b.id)));
      }
      return before;
    });
    for (const b of changed) {
      await this.audit.fromRequest(req as never, {
        action: "user.level_change",
        targetType: "user",
        targetId: b.id,
        summary: `${b.email}: 레벨 ${b.level} → ${level} (여러 명 한꺼번에)`,
      });
    }
    return { ok: true, changed: changed.length };
  }

  @Put("users/:id")
  @UseGuards(AdminGuard)
  async updateUser(
    @Param("id") id: string,
    @Body() body: { role?: string; level?: unknown; isActive?: boolean; adminMemo?: string | null; adminScopes?: unknown },
    @Req() req: FastifyRequest & { user: { id: string } },
  ) {
    // 자기 자신의 권한을 내리거나 계정을 잠그는 것을 막는다 (관리자 전멸 방지)
    if (id === req.user.id && (body.role !== undefined || body.isActive === false)) {
      throw new BadRequestException("자신의 권한이나 활성 상태는 변경할 수 없습니다.");
    }
    const patch: Record<string, unknown> = { updatedAt: new Date() };
    if (body.role !== undefined) {
      if (!ROLES.includes(body.role as (typeof ROLES)[number])) throw new BadRequestException("알 수 없는 권한입니다.");
      patch.role = body.role;
    }
    // 회원 레벨 1~10 (그누보드 mb_level) — 게시판의 "레벨 N 이상" 이 이것을 본다. 자기 레벨은 바꿔도 된다(관리자는 레벨과 상관없이 통과한다)
    if (body.level !== undefined) {
      const level = Number(body.level);
      if (!Number.isInteger(level) || level < 1 || level > 10) throw new BadRequestException("회원 레벨은 1부터 10까지입니다.");
      patch.level = level;
    }
    if (body.isActive !== undefined) patch.isActive = body.isActive;
    // 관리자 메모 — 회원에게 보이지 않는 운영 기록. 빈 문자열은 지운 것으로 본다.
    if (body.adminMemo !== undefined) {
      const memo = body.adminMemo === null ? "" : String(body.adminMemo).trim();
      if (memo.length > 2000) throw new BadRequestException("관리자 메모는 2,000자까지입니다.");
      patch.adminMemo = memo || null;
    }

    /*
     * 운영자 권한 범위 — null 이면 모든 관리 화면, 배열이면 그 화면만.
     * 이름 모양만 본다(꺼 둔 플러그인의 화면도 다시 켜면 그대로 쓰인다). 빈 배열은 "아무 화면도
     * 없음" 이다 — 운영자 역할은 두되 관리 화면은 닫아 두는 것도 운영의 한 방법이다.
     */
    if (body.adminScopes !== undefined) {
      if (body.adminScopes === null) {
        patch.adminScopes = null;
      } else if (
        Array.isArray(body.adminScopes) && body.adminScopes.length <= 200 &&
        body.adminScopes.every((x) => typeof x === "string" && /^[a-z0-9-]{1,64}(\/[a-z0-9-]{1,64})?$/.test(x))
      ) {
        patch.adminScopes = [...new Set(body.adminScopes as string[])];
      } else {
        throw new BadRequestException("관리 화면 권한의 형식이 올바르지 않습니다.");
      }
    }

    const [before] = await this.db
      .select({ email: users.email, role: users.role, level: users.level, isActive: users.isActive, adminScopes: users.adminScopes })
      .from(users).where(eq(users.id, id)).limit(1);

    await this.db.update(users).set(patch).where(eq(users.id, id));
    // 비활성화하면 즉시 로그아웃시킨다
    if (body.isActive === false) await this.auth.revokeAllSessions(id);

    // 권한 변경과 계정 정지는 추적이 반드시 필요한 동작이다
    const changes: string[] = [];
    if (body.role !== undefined && before) changes.push(`권한 ${before.role} → ${body.role}`);
    if (patch.level !== undefined && before) changes.push(`레벨 ${before.level} → ${String(patch.level)}`);
    if (body.isActive !== undefined && before) changes.push(body.isActive ? "계정 활성화" : "계정 정지");
    // 메모 본문은 감사 로그에 남기지 않는다 — 로그 열람 권한과 메모 열람 권한이 다를 수 있다
    if (body.adminMemo !== undefined) changes.push("관리자 메모 수정");
    if (body.adminScopes !== undefined) {
      const fmt = (v: unknown) => (Array.isArray(v) ? (v.length ? v.join(", ") : "없음") : "전체");
      changes.push(`관리 화면 ${fmt(before?.adminScopes)} → ${fmt(patch.adminScopes)}`);
    }
    await this.audit.fromRequest(req as never, {
      action: body.role !== undefined ? "user.role_change"
        : body.level !== undefined ? "user.level_change"
        : body.adminScopes !== undefined ? "user.scope_change"
        : body.isActive !== undefined ? "user.status_change"
        : "user.memo_change",
      targetType: "user",
      targetId: id,
      summary: `${before?.email ?? id}: ${changes.join(", ")}`,
    });
    return { ok: true };
  }

  private async setting<T>(key: string): Promise<T | null> {
    const [row] = await this.db.select().from(siteSettings).where(eq(siteSettings.key, key)).limit(1);
    return (row?.value as T) ?? null;
  }
}
