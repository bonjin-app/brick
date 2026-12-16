/**
 * @brick/plugin-sdk — 플러그인 개발자가 사용하는 공개 표면.
 *
 * 플러그인 구조:
 *   my-plugin/
 *   ├── brick.plugin.json     (PluginManifest)
 *   ├── dist/index.js         (사전 빌드된 진입점 — 서버는 빌드하지 않는다)
 *   └── migrations/*.sql      (플러그인 소유 테이블)
 *
 * 진입점:
 *   import { definePlugin } from "@brick/plugin-sdk";
 *   export default definePlugin((ctx) => {
 *     ctx.registerRoute("GET", "/hello", async () => ({ hello: "brick" }));
 *     return {};
 *   });
 */
export type {
  PluginContext, PluginInstance, BlockDefinition, PluginRouteHandler, PluginRouteDocs,
  AdminResource, AdminField, AdminSection, AdminReport, PluginDb,
  StorageProvider, StoredFile, CacheProvider, QueueProvider, MailProvider, HookBus,
  PluginUploadedFile, PluginRawResponse, BlockRenderContext,
  CaptchaProvider, CaptchaChallenge, SmsProvider, SmsMessage,
  IdentityProvider, IdentityCheck, IdentityStatus, VerifiedPerson, NotificationEvent, NotifyInput, IdentityPurpose,
  PersonalDataEraser, SitemapSource, SitemapUrl, DashboardCard, DashboardPanel, DashboardPanelData, DashboardStep,
} from "@brick/core";
// 값(함수)으로 재수출 — 플러그인이 원본 응답을 만들 때 쓴다
export { rawResponse } from "@brick/core";
// 한국 전용 검증 — 코어와 플러그인이 같은 규칙을 쓴다 (체크섬을 복제하면 갈라진다)
export { isValidBusinessNo, formatBusinessNo } from "@brick/core";
// 전화번호 정리·가리기 — 문자 발송 플러그인이 쓴다. 규칙을 베끼면 한쪽만 고쳐진다
export { normalizePhone, maskPhone } from "@brick/core";
// 청소년보호법의 성인 기준(연 나이) — 코어와 플러그인이 같은 규칙을 쓴다
export { isAdultByBirthYear } from "@brick/core";
// 알림 문구 채우기 — 기본 문구와 운영자가 고친 문구가 같은 규칙으로 채워져야 한다
export { fillTemplate, templateVarNames } from "@brick/core";
// 조사(을/를·이/가) — 이름이 값에서 오므로 화면마다 "을(를)"을 적어 두게 된다
export { josa, hasJongseong } from "@brick/core";
// 권한 등급 — 권한 비교를 베끼면 한쪽만 고쳐지고 그것이 권한 구멍이 된다
export { ROLE_RANK, rankOf, hasRole, hasLevel, type LevelBearer } from "@brick/core";
export type { RoleBearer } from "@brick/core";
// 비회원 비밀번호 방어 — 대입(대상별·IP별)과 잠금. 플러그인마다 베끼면 한 곳만 막힌다
export { checkGuestSecret, GUEST_SECRET_TARGET_LIMIT, GUEST_SECRET_IP_LIMIT } from "@brick/core";
export type { PluginRateLimit } from "@brick/core";
// 비회원 폼용 캡차 위젯 — 플러그인마다 베끼면 한 곳만 고쳐진다
export { captchaFieldHtml, CAPTCHA_WIDGET_JS, CAPTCHA_WIDGET_CSS } from "@brick/core";
export type { CaptchaWidgetLabels } from "@brick/core";
// 공개 주소 검사 — 후기 사진·문의 첨부·글 썸네일·공유 이미지가 같은 규칙을 쓴다(`//남의도메인` 거절)
export { publicUrl, publicUrls, toAbsoluteUrl, MAX_PUBLIC_URL_LENGTH } from "@brick/core";
// 검색 발췌·HTML 제거 — 여러 플러그인이 같은 규칙을 써야 한다
// "오늘"의 정의는 한 곳 — JS 쪽(siteToday)도 SQL 쪽과 같은 시간대를 쓴다
export { stripHtml, searchExcerpt, escapeHtml, maskEmail, SITE_TZ, siteToday, siteDateParts, dateScript, isCalendarDate, siteDayStart, siteDayEnd } from "@brick/core";
/** 손님 화면의 목록 표를 폰에서 카드로 접는 CSS — 표를 그리는 플러그인은 자기 style 에 넣는다 */
export { STACK_TABLE_CSS } from "@brick/core";
// DB 오류 판별 — 중복 등록을 409로 돌려줄 때 쓴다.
// 오류 문자열로 검사하면 드라이버가 메시지 형태를 바꿀 때 조용히 깨진다.
export {
  PG_ERROR, isUniqueViolation, isForeignKeyViolation, isCheckViolation,
  isRetryable, pgErrorCode, violatedConstraint,
} from "@brick/core";
export type { PluginManifest } from "@brick/shared";
import type { PluginContext, PluginInstance } from "@brick/core";

export function definePlugin(
  activate: (ctx: PluginContext) => PluginInstance | Promise<PluginInstance>,
): (ctx: PluginContext) => PluginInstance | Promise<PluginInstance> {
  return activate;
}
