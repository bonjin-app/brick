import { pgTable, uuid, varchar, text, timestamp, boolean, index, smallint, jsonb } from "drizzle-orm/pg-core";

/** 회원. 비밀번호는 argon2id 해시만 저장 */
export const users = pgTable(
  "users",
  {
    id: uuid("id").primaryKey(),
    email: varchar("email", { length: 255 }).notNull().unique(),
    passwordHash: text("password_hash").notNull(),
    displayName: varchar("display_name", { length: 100 }).notNull(),
    role: varchar("role", { length: 20 }).notNull().default("member"), // admin | manager | member
    /** 회원 레벨 1~10 (그누보드 mb_level, 기본 2) — 게시판이 "레벨 N 이상" 으로 읽기·쓰기를 나눈다. 역할과 따로 간다 */
    level: smallint("level").notNull().default(2),
    // 추천 코드(처음 볼 때 만든다)와 가입할 때 적은 추천인 — 그누보드 mb_recommend
    referralCode: varchar("referral_code", { length: 16 }),
    referredBy: uuid("referred_by"),
    // 자기소개(평문, 500자)와 정보 공개 — 끄면 다른 회원의 프로필 카드에 이름·이미지만 (그누보드 mb_profile · mb_open)
    profileIntro: varchar("profile_intro", { length: 500 }),
    profilePublic: boolean("profile_public").notNull().default(true),
    // 서명 — 서명을 켠 게시판의 글 아래에 붙는다(평문 300자, 그누보드 mb_signature)
    signature: varchar("signature", { length: 300 }),
    emailVerifiedAt: timestamp("email_verified_at", { withTimezone: true }),
    /**
     * 비밀번호로 로그인할 수 있는가.
     * 소셜 전용 계정은 false — 비밀번호 로그인과 재설정 메일을 모두 막는다
     * (재설정으로 비밀번호를 만들어 소셜 연결을 우회하는 경로를 닫는다).
     */
    passwordLoginEnabled: boolean("password_login_enabled").notNull().default(true),
    isActive: boolean("is_active").notNull().default(true),
    /** 만 14세 이상 확인 — 미만은 법정대리인 동의 절차가 필요하다 */
    ageConfirmed: boolean("age_confirmed").notNull().default(true),
    /** 광고성 정보 수신 동의 (선택). 단체 메일 발송이 이 값을 존중해야 한다 */
    marketingOptIn: boolean("marketing_opt_in").notNull().default(false),
    /**
     * 생일 (선택 · 월/일만 — 연도는 받지 않는다: 최소수집).
     * 회원이 마이페이지에서 스스로 입력하고 언제든 지운다. 탈퇴 시 파기.
     */
    birthMonth: smallint("birth_month"),
    birthDay: smallint("birth_day"),
    /** 프로필 이미지(스토리지 공개 URL). 없으면 화면이 이니셜 원을 그린다 */
    avatarUrl: text("avatar_url"),
    /** 마지막으로 표시 이름을 바꾼 시각 — 변경 주기(member.nick_change_days) 판정 */
    displayNameChangedAt: timestamp("display_name_changed_at", { withTimezone: true }),
    /** 운영자만 보는 메모(문의 이력·제재 사유). 회원 본인에게는 어떤 응답에도 담지 않는다 */
    adminMemo: text("admin_memo"),
    /**
     * 운영자 권한 범위 — NULL 이면 모든 관리 화면, 배열이면 그 화면만
     * ("brick-shop/orders" 한 화면 · "brick-board" 플러그인 전체).
     */
    adminScopes: jsonb("admin_scopes").$type<string[] | null>(),
    /** 마지막 로그인 — 휴면 판정의 기준 */
    lastLoginAt: timestamp("last_login_at", { withTimezone: true }),
    /** 휴면 전환 시점. NULL 이면 정상 계정 */
    dormantAt: timestamp("dormant_at", { withTimezone: true }),
    /**
     * 탈퇴 시점. NULL 이면 탈퇴하지 않은 계정.
     * 탈퇴는 행 삭제가 아니라 익명화다 — 주문은 법정 보존 대상이므로
     * CASCADE 로 지워지면 안 된다 (WithdrawalService).
     */
    withdrawnAt: timestamp("withdrawn_at", { withTimezone: true }),
    withdrawReason: varchar("withdraw_reason", { length: 300 }),
    createdAt: timestamp("created_at", { withTimezone: true }).notNull().defaultNow(),
    updatedAt: timestamp("updated_at", { withTimezone: true }).notNull().defaultNow(),
  },
  (t) => [index("users_role_idx").on(t.role)],
);

export const sessions = pgTable(
  "sessions",
  {
    id: uuid("id").primaryKey(),
    userId: uuid("user_id").notNull().references(() => users.id, { onDelete: "cascade" }),
    tokenHash: text("token_hash").notNull().unique(),
    expiresAt: timestamp("expires_at", { withTimezone: true }).notNull(),
    createdAt: timestamp("created_at", { withTimezone: true }).notNull().defaultNow(),
  },
  (t) => [index("sessions_user_idx").on(t.userId)],
);

/**
 * 읽기 전용 API 토큰 (도구용). 원문은 만들 때 한 번만 보이고 DB 에는 해시만 둔다.
 * 읽기(GET)만, 진단용으로 허용한 경로만 열린다 — 인증 서비스가 강제한다 (api-tokens.service.ts).
 */
export const apiTokens = pgTable("api_tokens", {
  id: uuid("id").primaryKey(),
  name: varchar("name", { length: 100 }).notNull(),
  tokenHash: text("token_hash").notNull().unique(),
  hint: varchar("hint", { length: 8 }).notNull(),
  createdBy: uuid("created_by").notNull().references(() => users.id, { onDelete: "cascade" }),
  expiresAt: timestamp("expires_at", { withTimezone: true }).notNull(),
  lastUsedAt: timestamp("last_used_at", { withTimezone: true }),
  revokedAt: timestamp("revoked_at", { withTimezone: true }),
  createdAt: timestamp("created_at", { withTimezone: true }).notNull().defaultNow(),
});

/**
 * 비밀번호 재설정 토큰.
 * 세션과 같은 원칙: 토큰 원문은 메일 링크에만 있고 DB에는 sha256 해시만 둔다.
 * usedAt으로 단회성을 보장한다 (재사용 공격 차단).
 */
export const passwordResets = pgTable(
  "password_resets",
  {
    id: uuid("id").primaryKey(),
    userId: uuid("user_id").notNull().references(() => users.id, { onDelete: "cascade" }),
    tokenHash: text("token_hash").notNull().unique(),
    expiresAt: timestamp("expires_at", { withTimezone: true }).notNull(),
    usedAt: timestamp("used_at", { withTimezone: true }),
    requestedIp: varchar("requested_ip", { length: 64 }),
    createdAt: timestamp("created_at", { withTimezone: true }).notNull().defaultNow(),
  },
  (t) => [index("password_resets_user_idx").on(t.userId)],
);

/**
 * 사이트 안 알림함.
 *
 * 알림이 메일 한 통로뿐이었고, SMTP 미설정이 기본값이라 기본 설치에서는 모든
 * 알림이 조용히 사라졌다. 알림함은 메일과 **함께** 간다 — 대체가 아니다.
 * (packages/database/migrations/0012_notifications.sql 에 이유를 적어 두었다)
 */
export const notifications = pgTable(
  "notifications",
  {
    id: uuid("id").primaryKey(),
    userId: uuid("user_id")
      .notNull()
      .references(() => users.id, { onDelete: "cascade" }),
    /** board.comment · helpdesk.answered · shop.order … 문구가 아니라 종류로 나눈다 */
    kind: varchar("kind", { length: 50 }).notNull(),
    /** 사이트 언어로 이미 그려진 문구 — 메일과 같은 시점에 같은 말을 만든다 */
    title: varchar("title", { length: 300 }).notNull(),
    body: text("body").notNull().default(""),
    /** 눌러서 가는 곳. 갈 곳이 없으면 읽은 사람이 할 수 있는 일이 없다 */
    url: varchar("url", { length: 1000 }).notNull().default(""),
    readAt: timestamp("read_at", { withTimezone: true }),
    createdAt: timestamp("created_at", { withTimezone: true }).notNull().defaultNow(),
  },
  (t) => [index("notifications_user_idx").on(t.userId, t.createdAt)],
);
