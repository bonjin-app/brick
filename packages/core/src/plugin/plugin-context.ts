import type { CacheProvider } from "../providers/cache.js";
import type { QueueProvider } from "../providers/queue.js";
import type { LockProvider } from "../providers/lock.js";
import type { PluginRateLimit } from "../guest-secret.js";
import type { StorageProvider } from "../providers/storage.js";
import type { MailProvider } from "../providers/mail.js";
import type { SmsProvider } from "../providers/sms.js";
import type { CaptchaProvider } from "../providers/captcha.js";
import type { IdentityProvider, IdentityStatus } from "../providers/identity.js";
import type { HookBus } from "../hooks/hook-bus.js";

/**
 * PluginContext — 플러그인 entry(dist/index.js)의 default export가 받는 단일 인자.
 *
 * 플러그인 진입점 계약:
 *   export default function activate(ctx: PluginContext): PluginInstance
 *
 * 플러그인은 이 컨텍스트를 통해서만 Brick과 상호작용한다.
 * (직접 DB 커넥션을 만들거나 포트를 여는 것은 금지)
 */
/** ctx.notify 의 입력 */
export interface NotifyInput {
  /** 받는 회원. 있으면 알림함에 남는다 */
  userId?: string | null;
  /**
   * 받는 주소. 없으면 회원의 가입 주소로 보낸다.
   * 비회원 손님에게는 이것만 있다 — 알림함을 볼 수 없으므로 메일이 유일한 길이다.
   */
  email?: string | null;
  /** 무엇에 대한 알림인가 — `board.comment` 처럼 플러그인 이름 없이 종류만 */
  kind: string;
  /** 사이트 언어로 이미 그린 문구 (ctx.t 를 쓴다) */
  title: string;
  body?: string;
  /** 눌러서 갈 사이트 안 경로. 갈 곳이 없으면 읽은 사람이 할 수 있는 일이 없다 */
  url?: string;
  /** 메일은 보내지 않는다 (사이트 안에서만 뜻이 있는 알림) */
  mail?: false;
  /**
   * 문자 받을 번호. `sms: true` 일 때만 쓰인다.
   *
   * 회원 정보에는 전화번호가 없다 — 주문서처럼 **그 자리에서 받은 번호**를 넘긴다.
   */
  phone?: string | null;
  /**
   * 문자로도 보낸다.
   *
   * 메일과 반대로 **옵트인**이다: 문자는 건당 요금이 나가므로, 주문·발송 안내처럼
   * 손님이 기다리는 것만 켠다. 댓글 알림을 문자로 보내면 요금과 성가심이 함께 는다.
   */
  sms?: true;
  /**
   * 무슨 알림인가 — `registerNotificationEvent` 로 등록한 이름. 알림톡처럼 승인된 템플릿으로만
   * 보낼 수 있는 통로가 이 이름으로 템플릿을 찾는다. 없으면 제목·본문으로 보낸다.
   */
  event?: string;
  /** 템플릿 변수 값 — 이벤트를 등록할 때 선언한 이름 그대로 */
  vars?: Record<string, string>;
}

/**
 * 알림 이벤트 — "무슨 일이 생기면 무엇을 알리는가" 의 목록.
 *
 * 문구를 코드가 아니라 **운영자가 정하는 통로**(알림톡 템플릿, 앞으로는 메일·문자 문구 편집)가
 * 생기면, 운영자는 어떤 알림이 있고 어떤 값을 끼울 수 있는지 알아야 한다. 그 목록을 알림을
 * 보내는 플러그인이 선언한다 — 발송 플러그인(알리고)은 쇼핑몰을 모른다.
 */
export interface NotificationEvent {
  /** 이름 — `shop.order.paid` 처럼. `ctx.notify({ event })` 와 같은 값 */
  event: string;
  /** 관리 화면에 보일 이름 (예: "주문 — 결제 완료"). 원문이 번역 키다 */
  label: string;
  /**
   * 이 알림이 채워 주는 변수. 알림톡 템플릿의 `#{이름}` 과 같은 이름을 쓴다.
   * 템플릿에 여기 없는 변수가 있으면 연결을 거절한다 — 채우지 못한 템플릿은 카카오가 거절한다.
   */
  vars: Array<{ name: string; description: string; sample: string }>;
  /**
   * 기본 문구 — `#{변수}` 형태. 운영자가 알림 문구를 고칠 때 **여기서 시작한다**(빈 칸에서 다시
   * 쓰라고 하면 아무도 고치지 않는다). 함수인 이유: 사이트 언어가 바뀌면 기본 문구도 따라가야 한다.
   *
   * 보내는 쪽이 이 기본 문구를 `fillTemplate` 으로 채워 보내면, 운영자가 불러온 문구와 실제로
   * 나가던 문구가 글자까지 같다.
   */
  defaults?: () => { subject: string; body: string; sms?: string };
}

/**
 * 본인인증을 **어디에 쓰는가** — 플러그인이 선언한다.
 *
 * 본인인증을 요구하는 곳이 흩어져 있었다(성인 상품은 상품 편집, 게시판별 요구는 게시판 설정). 건당 요금이 나가는
 * 기능인데 운영자는 "우리 사이트는 어디서 인증을 받나" 를 한 화면에서 볼 수 없었다. 코어는 쇼핑몰·게시판의 표를
 * 모른다 — 그래서 쓰는 쪽이 목적과 지금의 규모를 말한다.
 */
export interface IdentityPurpose {
  /** 플러그인 안에서 겹치지 않는 이름 (예: "adult-products") */
  key: string;
  /** 관리 화면에 보일 이름. 원문이 번역 키다(locales/en.json) */
  label: string;
  /**
   * 지금 얼마나 쓰이는가 — 관리 화면을 열 때 부른다. `count` 가 0 이면 "쓰지 않음" 으로 보인다.
   * `detail` 은 사이트 언어로 그린 한 줄(ctx.t), `manageUrl` 은 그것을 고치는 관리 화면 주소.
   * 던지면 그 줄만 "확인할 수 없음" 이 된다 — 한 플러그인의 오류가 화면 전체를 죽이지 않는다.
   */
  summary: () => Promise<{ count: number; detail: string; manageUrl?: string }>;
}

export interface PluginContext {
  readonly pluginName: string;
  readonly hooks: HookBus;
  readonly cache: CacheProvider;
  readonly queue: QueueProvider;
  /**
   * 클러스터 전체에서 **한 번에 하나만** 돌아야 하는 일에 쓴다 (정기결제 청구 등).
   * 큐는 "한 워커가 집는다" 까지만 보장한다 — 같은 작업이 두 개 예약돼 있거나,
   * 관리자의 "지금 실행" 버튼이 주기 작업과 겹치면 둘 다 돈다.
   */
  readonly lock: LockProvider;
  /**
   * 요청 제한 — 키는 플러그인 이름으로 자동으로 나뉜다. 비회원 비밀번호처럼 **실패만**
   * 세야 하는 곳은 `checkGuestSecret`(@brick/plugin-sdk)을 쓴다.
   */
  readonly rateLimit: PluginRateLimit;
  readonly storage: StorageProvider;
  /** 메일 발송 (SMTP 미설정 시 콘솔 출력으로 폴백) */
  readonly mail: MailProvider;
  /**
   * 알림 — **메일과 사이트 안 알림함 두 통로로 같은 말을 보낸다.**
   *
   * 회원에게 무언가를 알릴 때는 `mail` 이 아니라 이것을 쓴다. 메일만 보내면
   * SMTP 가 설정되지 않은 사이트에서(그것이 설치 직후의 기본값이다) 알림이
   * 조용히 사라진다 — 손님은 답이 없다고 느끼고 운영자는 보냈다고 믿는다.
   *
   * `mail` 을 직접 쓰는 것이 옳은 경우는 **로그인 전**의 메일뿐이다
   * (비밀번호 재설정·가입 인증 — 받는 사람이 알림함을 열 수 없다).
   *
   * 절대 던지지 않는다. 알림 실패가 댓글 등록이나 주문을 실패시켜서는 안 된다.
   */
  readonly notify: (input: NotifyInput) => Promise<void>;
  /**
   * 캡차. 비회원 글쓰기·댓글 같은 스팸 표적 경로에서 검증한다.
   * `enabled` 가 false면 검사가 비활성이므로 UI도 숨겨야 한다.
   */
  readonly captcha: CaptchaProvider;
  /**
   * 본인인증 결과 — 코어가 한 곳에 둔다.
   *
   * 성인 상품·성인 게시판처럼 **나이를 확인해야 하는 곳**은 여기서 읽는다. 인증 화면은
   * `/identity` 에 있다(`identity.url(next)` 로 돌아올 곳을 붙인 주소를 만든다).
   */
  readonly identity: {
    status(userId: string): Promise<IdentityStatus>;
    /** 인증 화면 주소. next 는 끝나고 돌아올 사이트 안 경로 */
    url(next?: string): string;
  };
  /** 플러그인 전용 네임스페이스가 적용된 설정 저장소 */
  readonly settings: {
    get<T>(key: string): Promise<T | null>;
    set<T>(key: string, value: T): Promise<void>;
  };
  /** DB 핸들 (플러그인 마이그레이션은 로더가 활성화 시점에 실행) */
  readonly db: PluginDb;

  /**
   * 사이트 정보 — 메일에 넣을 링크와 이름.
   *
   * 플러그인이 `process.env` 를 직접 읽으면 코어의 검증(형식·후행 슬래시
   * 정리)을 우회하고, 플러그인마다 다르게 처리하게 된다. 메일에 링크를 넣는
   * 플러그인이 여럿이므로 계약으로 준다.
   */
  /**
   * 로그.
   *
   * 플러그인이 로그를 남길 방법이 없었다. 요청 처리 중 오류는 코어가 잡아
   * 응답으로 만들지만, **백그라운드 작업(큐 워커·스윕)의 실패는 아무도 모른다.**
   * 조용히 실패하는 배경 작업은 없는 기능과 같다.
   *
   * 메시지에 플러그인 이름이 자동으로 붙는다 — 어느 플러그인이 낸 로그인지
   * 모르면 여러 플러그인이 도는 사이트에서 추적할 수 없다.
   */
  readonly logger: {
    log(message: string): void;
    warn(message: string): void;
    error(message: string): void;
  };

  /**
   * 모더레이션 — 사이트 설정의 금지 단어 목록으로 본문을 검사한다.
   * 글·댓글·쪽지처럼 손님이 쓰는 문자열은 저장 전에 한 번 통과시킨다. 걸린 단어를
   * 돌려주므로 "사용할 수 없는 단어가 있습니다: ○○"처럼 알려줄 수 있다 — 무엇이
   * 문제인지 모르는 400 은 고칠 수 없는 오류다.
   */
  /**
   * 업로드 이미지 처리 — 원본 축소와 썸네일. 코어가 자기 미디어에 쓰는 것과 같은 구현이다.
   *
   * 손님이 올리는 사진은 4000px·4MB 다. 플러그인이 그것을 그대로 저장하면 목록 한 화면이
   * 수십 MB 가 되고, EXIF 의 촬영 위치까지 공개된다. 이미지를 받는 플러그인은 저장 전에
   * `optimize()` 를 거치고, 목록을 그린다면 `thumbnail()` 도 함께 저장하기를 권한다.
   *
   * 처리 수단(sharp)이 없는 환경에서는 **원본을 그대로 돌려준다** — 업로드가 막히지 않는다.
   * `optimize()` 의 `ext` 가 null 이면 형식이 그대로이므로 원본 확장자를 쓰면 된다.
   */
  readonly images: {
    /** 이 형식을 처리할 수 있는가 (GIF·SVG 는 원본 유지) */
    canProcess(contentType: string): boolean;
    /** 큰 이미지를 줄이고 EXIF 를 지운다. 처리하지 못하면 입력을 그대로 돌려준다 */
    optimize(
      buffer: Buffer,
      contentType: string,
      opts?: { maxWidth?: number; maxHeight?: number; quality?: number },
    ): Promise<{ buffer: Buffer; contentType: string; ext: string | null; width: number | null; height: number | null }>;
    /** 목록용 정사각 WebP 썸네일. 처리하지 못하면 null */
    thumbnail(
      buffer: Buffer,
      contentType: string,
      opts?: { width?: number; height?: number; quality?: number },
    ): Promise<{ buffer: Buffer; contentType: string; ext: string | null; width: number | null; height: number | null } | null>;
    /**
     * 미디어 라이브러리의 사진 주소에 대응하는 **썸네일 주소**를 찾는다. 없으면 null.
     *
     * 목록은 작은 칸에 사진을 그리는데, 운영자가 고른 것은 미디어의 **원본** 주소다.
     * 64~300px 자리에 2400px 사진을 내려보내면 상품 24개가 깔린 첫 화면이 수 MB 가 된다 —
     * 모바일에서 특히 아프다. 그러므로 목록에 쓸 주소는 저장할 때 이 함수로 한 번 바꿔 둔다.
     *
     * 주소가 미디어의 것이 아니거나(운영자가 외부 URL 을 직접 붙였다) 썸네일이 없으면
     * (GIF·SVG, 또는 sharp 가 없는 환경) null 이다 — 그때는 원본을 쓰면 된다.
     * **주소 규칙을 플러그인이 짐작하지 않게** 코어가 소유하는 판단이다: 스토리지가
     * 로컬에서 S3 로 바뀌어도 플러그인은 그대로다.
     */
    thumbUrlFor(url: string): Promise<string | null>;
  };

  readonly moderation: {
    findBannedWord(text: string): Promise<string | null>;
  };
  readonly site: {
    /** 후행 슬래시 없는 사이트 주소 */
    readonly url: string;
    /** 설정된 사이트 이름 (메일 본문·제목에 쓴다) */
    name(): Promise<string>;
  };
  /** REST 라우트 등록: /api/plugins/<pluginName>/ 아래에 마운트된다 */
  /**
   * 사이트 언어 (site.locale). 운영자가 바꾸면 몇 초 안에 따라온다.
   * 손님별 언어가 아니라 **사이트의 언어**다 — 운영자가 정한다.
   */
  readonly locale: string;
  /**
   * 번역 — 플러그인 동봉 카탈로그(locales/<locale>.json)에서 찾는다.
   * 없으면 ko → 키 순서로 폴백하고 로그에 남는다. "{name}" 파라미터 치환.
   * 공개 화면(블록·라우트 응답)의 문자열에 쓴다.
   */
  t(key: string, params?: Record<string, string | number>): string;
  registerRoute(
    method: "GET" | "POST" | "PUT" | "DELETE",
    path: string,
    handler: PluginRouteHandler,
    /**
     * API 문서(/api/openapi.json)에 실을 설명 (선택).
     * 없어도 경로·메서드는 자동으로 실린다 — summary 는 사람을 위한 한 줄이다.
     */
    docs?: PluginRouteDocs,
  ): void;
  /** 페이지 빌더에서 쓸 수 있는 Block 등록 */
  registerBlock(block: BlockDefinition): void;
  /** 관리자 메뉴 항목 등록 (`section` 은 {@link AdminResource.section} 과 같다) */
  registerAdminMenu(item: { label: string; path: string; icon?: string; section?: AdminSection }): void;
  /**
   * 선언적 관리자 리소스 등록.
   *
   * 플러그인이 자기 관리 화면을 가지려면 React 코드를 넣어야 하는데, Next.js는
   * 빌드 타임에 라우트가 결정되므로 ZIP으로 배포되는 플러그인은 그럴 수 없다.
   * 그래서 "무엇을 편집할 수 있는가"만 선언하면 코어 관리자가 목록/폼 화면을
   * 런타임에 생성한다 — 빌드 없이 완전한 CRUD 화면을 얻는다.
   */
  registerAdminResource(resource: AdminResource): void;
  /**
   * 다른 플러그인이 쓸 수 있는 서비스를 공개한다.
   *
   * 훅(action/filter)으로는 표현할 수 없는 협력이 있다:
   *  - 호출자의 **트랜잭션에 참여**해야 하는 경우 (주문과 포인트 차감의 원자성)
   *  - 여러 메서드를 가진 인터페이스를 노출해야 하는 경우
   *
   * 이름은 전역이므로 기능을 나타내는 짧은 이름을 쓴다(예: "points").
   * 플러그인이 비활성화되면 자동으로 등록이 해제된다.
   */
  provideService<T>(name: string, impl: T): void;
  /**
   * 다른 플러그인이 공개한 서비스를 가져온다. 없으면 null.
   *
   * **반드시 null을 처리해야 한다.** 해당 플러그인이 설치·활성화되지 않았을 수 있다.
   * (포인트 플러그인이 없어도 쇼핑몰은 동작해야 한다)
   *
   * 활성화 순서에 의존하지 않으려면 활성화 시점이 아니라 **사용 시점**에 호출한다.
   */
  useService<T>(name: string): T | null;
  /**
   * 이 플러그인이 보관하는 **개인정보를 지우는 방법**을 등록한다.
   *
   * 회원 탈퇴는 코어 기능이지만, 코어는 플러그인의 테이블 이름을 알 수 없다.
   * 알려고 하면 두 가지가 깨진다 — 코어가 플러그인에 의존하게 되고,
   * 플러그인이 스키마를 바꾸면 탈퇴가 조용히 실패한다
   * (실제로 shop_cart_items 에 user_id 가 없어서 탈퇴가 500이 났다).
   *
   * 그래서 각 플러그인이 자기 데이터를 책임진다. 코어는 등록된 eraser 를
   * **탈퇴 트랜잭션 안에서** 순서대로 부르고, 하나라도 실패하면 탈퇴 전체를
   * 되돌린다 — 지우지 못한 것을 지웠다고 말하지 않기 위해서다.
   *
   * `describe` 는 탈퇴 전 안내에 쓴다. 무엇이 사라지는지 알려주지 않으면
   * 나중에 항의가 들어온다(특히 포인트와 주문 내역).
   */
  registerDataEraser(eraser: PersonalDataEraser): void;
  /**
   * 이 플러그인이 만드는 **공개 URL 목록**을 사이트맵에 제공한다.
   *
   * 코어는 페이지만 안다. 게시글·상품 주소는 플러그인이 만들었으므로
   * 플러그인만 알 수 있다 — 등록하지 않으면 검색엔진이 그 주소를 찾지 못한다.
   *
   * 큰 사이트를 전제로 **페이지 단위**로 요구한다. 그누보드 사이트는 게시글이
   * 십만 건인 경우가 흔하고, 한 번에 다 읽으면 메모리가 터진다.
   */
  registerSitemapSource(source: SitemapSource): void;

  /**
   * 연결할 수 있는 주소를 등록한다.
   *
   * 메뉴·팝업·버튼에 링크를 넣을 때 **주소를 직접 타이핑하지 않게** 하는 것이
   * 목적이다. 지금까지 운영자는 만든 게시판의 slug 를 외워서 `/board/free` 를
   * 손으로 적어야 했고, 오타가 나도 저장은 되고 눌러야 404 를 본다.
   *
   * 등록하지 않으면 그 플러그인의 화면은 **선택 목록에 나오지 않는다** —
   * 운영자는 그 기능으로 가는 링크를 만들 수 없다고 느낀다.
   */
  registerLinkTarget(source: LinkTargetSource): void;

  /**
   * 통합검색 공급자를 등록한다.
   *
   * 없으면 그 플러그인의 내용은 **검색되지 않는다.** 코어는 페이지만 알므로
   * 게시글과 상품은 각 플러그인이 등록해야 찾을 수 있다.
   */
  registerSearchSource(source: SearchSource): void;

  /**
   * 관리자 대시보드 카드를 등록한다.
   *
   * 관리자의 첫 화면은 "오늘의 사이트"를 보여줘야 한다 — 오늘 주문, 오늘
   * 방문자, 답변을 기다리는 문의. 그 숫자들은 전부 플러그인 소유의 테이블에
   * 있으므로 코어는 알 수 없다. 등록하지 않으면 운영자는 그 숫자를 보러
   * 매번 각 화면으로 들어가야 한다.
   *
   * `title` 은 선언 문자열이라 관리 라벨과 같은 gettext 방식이다 — 원문이
   * 번역 키이고 locales/en.json 에 `"오늘 주문": "Orders today"` 를 추가한다.
   * `load` 는 요청 시점에 실행되므로 동적 문구(sub)는 ctx.t 로 만들면 된다.
   */
  registerDashboardCard(card: DashboardCard): void;

  /**
   * 대시보드 판 — 숫자 하나로는 말할 수 없는 것을 그린다 ({@link DashboardPanel}).
   *
   * 카드는 "오늘 주문 3" 처럼 숫자 하나다. 그런데 운영자가 아침에 보는 것은 **흐름**이다 —
   * 입금전 몇, 보낼 것 몇, 배송중 몇, 반품 신청 몇. 카드 여섯 장으로 늘리면 숫자밭이 되고
   * 순서(입금 → 준비 → 배송)가 사라진다. 판은 선언형이라 코어가 그리고(빌드 없이 ZIP 으로
   * 설치되는 플러그인도 쓴다), 모양은 단계(steps)·막대(chart)·목록(list) 셋이다.
   * `title` 은 카드와 같이 원문이 번역 키, load 안의 문구는 ctx.t 로.
   */
  registerDashboardPanel(panel: DashboardPanel): void;

  /**
   * 마이페이지 첫머리의 요약(적립금 · 쿠폰 · 주문 처리 현황)을 등록한다 — `MemberSummary` 참고.
   * 로그인한 회원 본인에게만 불리고, 한 확장이 실패하거나 늦어도 마이페이지는 뜬다(그 칸만 빠진다).
   */
  registerMemberSummary(summary: MemberSummary): void;

  /**
   * 헤더 유틸 영역(로그인·회원가입 옆)에 링크를 놓는다.
   *
   * **쇼핑몰을 켰는데 헤더에 장바구니가 없었다.** 담기는 상품 상세에서
   * 되지만, 담은 다음에 갈 곳이 헤더에 없으면 손님은 주소를 외워야 한다 —
   * 장바구니는 쇼핑몰의 모든 화면에서 한 번에 닿아야 하는 자리다. 쪽지도
   * 같다(안 읽은 쪽지가 있는지 매번 마이페이지로 들어가야 했다).
   *
   * 테마가 쇼핑몰·쪽지를 알 수는 없으므로 플러그인이 등록한다. 테마는
   * `headerActions` 를 반복해서 그린다.
   *
   * `requiresLogin` 이 true 면 비로그인 손님에게는 나오지 않는다 —
   * 장바구니는 비회원도 쓰지만(주문 전에 담는 것이 본질) 쪽지는 회원만이다.
   * 숫자 배지처럼 사용자별 값은 여기 담지 않는다: 비로그인 렌더는 캐시되므로
   * 남의 값이 새어 나간다. 배지는 블록이 클라이언트에서 채운다.
   */
  registerHeaderAction(action: HeaderAction): void;

  /**
   * 문자(SMS) 발송기를 등록한다.
   *
   * 코어는 문자 공급자를 모른다 — 한국에는 알리고·솔라피·NHN·네이버 클라우드가
   * 있고, 어느 쪽을 쓸지는 운영자가 정한다(결제 게이트웨이와 같은 판단이다).
   * 플러그인이 하나 등록하면 `ctx.notify({ phone, sms: true })` 가 그리로 나간다.
   *
   * **하나만 등록된다.** 두 플러그인이 등록하면 나중 것이 이긴다 — 같은 안내가
   * 두 번 나가는 것(요금이 두 배다)보다 한 곳으로 나가는 편이 낫다.
   */
  registerSmsGateway(gateway: SmsProvider): void;

  /**
   * 본인인증 공급자를 등록한다 (포트원·NICE·KCP…).
   *
   * 여럿 등록할 수 있다 — 인증 화면이 준비된 것들을 고르게 한다. 같은 이름을 다시 등록하면
   * 나중 것이 이긴다.
   */
  registerIdentityProvider(provider: IdentityProvider): void;

  /**
   * 이 플러그인이 보내는 알림의 종류를 선언한다 (`NotificationEvent`).
   * 같은 이름을 다시 선언하면 나중 것이 이긴다.
   */
  registerNotificationEvent(event: NotificationEvent): void;

  /** 지금 켜진 플러그인들이 선언한 알림 종류 전부 (알림 통로 플러그인이 관리 화면에 쓴다) */
  notificationEvents(): Array<NotificationEvent & { plugin: string }>;

  /**
   * 본인인증을 쓰는 곳을 선언한다 — 관리자 → 본인인증 화면이 목적별로 모아 보여 준다.
   * 같은 key 를 다시 선언하면 나중 것이 이긴다. 플러그인을 끄면 걷힌다.
   */
  registerIdentityPurpose(purpose: IdentityPurpose): void;

  /**
   * 플러그인이 **자기 화면**을 가진다.
   *
   * 블록만 등록하면 그 기능에 도달할 길이 없다 — 운영자가 페이지를 손으로 만들고
   * 블록을 올려야 비로소 손님이 볼 수 있다. 스타터가 만들어 주는 것만 살아남고
   * 나머지는 조용히 묻힌다. 실제로 쪽지 플러그인은 헤더에 "쪽지함" 링크를
   * 등록해 두었는데 `/memo` 페이지를 만드는 곳이 없어서 **그 링크가 404 였다.**
   * 블록의 설명문은 "페이지 주소를 'memo' 로 만들면 동작합니다"라고 적고 있었다 —
   * 아무도 만들지 않았다.
   *
   * 그래서 경로를 선언하면 코어가 테마 안에 그 블록을 그린다. 코어의
   * `/search` 폴백과 같은 방식이고, 같은 규칙을 따른다: **같은 slug 의 페이지가
   * 있으면 페이지가 이긴다** — 운영자가 그 화면을 자기 것으로 만들 수 있어야 한다.
   *
   * 하위 경로는 `pathTail` 로 블록에 넘어간다(`/memo/sent` → tail `"sent"`),
   * 페이지 매칭과 같다.
   */
  registerScreen(screen: PluginScreen): void;
}

/** 플러그인이 선언한 화면 — 페이지 없이도 그려진다 */
export interface PluginScreen {
  /** 경로. 앞뒤 슬래시 없이. 예: "memo", "shop" */
  path: string;
  /** 문서 제목 (블록이 setSeo 로 덮을 수 있다) */
  title: string;
  /** 그릴 블록 이름. "<plugin>/<block>" 또는 접두사 없이 */
  block: string;
  /** 블록에 넘길 props */
  props?: Record<string, unknown>;
  /**
   * 회원 메뉴(`/account`)에 링크를 낸다.
   *
   * 헤더는 자리가 좁아 장바구니·쪽지함처럼 늘 쓰는 것만 올라간다. 포인트 내역이나
   * 스크랩은 그보다 덜 쓰지만 **어딘가에서는 닿아야 한다** — 링크가 없으면 주소를
   * 아는 사람만 쓰는 기능이 된다(실제로 그 상태였다).
   */
  memberMenu?: boolean;
  /** 회원 메뉴 정렬 (작을수록 위) */
  order?: number;
}

/** 헤더 유틸 영역의 링크 하나 */
export interface HeaderAction {
  /** 표시 문구 (예: "장바구니"). 원문이 번역 키다 */
  label: string;
  /** 사이트 루트 기준 경로 (예: "/shop/cart") */
  path: string;
  /** 작을수록 왼쪽 (기본 100) */
  order?: number;
  /** 로그인한 손님에게만 보인다 */
  requiresLogin?: boolean;
  /**
   * 아이콘 이름 (선택). 테마가 가진 스프라이트의 심볼 이름이다 — cart, message, user,
   * heart, bell, search, star, truck, shield, chat, clock, pin, mail, phone, image, check, arrow.
   * 테마에 그 심볼이 없으면 아무것도 그리지 않으므로 문구만 남는다 — 깨진 자리가 없다.
   */
  icon?: string;
  /**
   * 어디에 놓을까 — `masthead`(기본: 로고 줄의 아이콘 자리) 또는 `util`(맨 위 가는 띠의 글자 링크).
   *
   * 쇼핑몰 머리의 맨 위 띠는 "로그인 · 회원가입 · 주문조회 · 고객센터" 자리다(카페24·메이크샵에서
   * 손님이 익힌 자리). 주문조회·고객센터 화면은 처음부터 있었는데 그 띠에 놓을 길이 없어서,
   * 비회원은 주문을 찾으려면 주소를 외워야 했다. 띠의 링크는 아이콘 없이 글자로 그린다.
   */
  place?: "masthead" | "util";
  /**
   * 아이콘 위의 개수 배지 (선택) — 장바구니에 담긴 수처럼.
   *
   * `url` 은 `{ count: number }` 를 돌려주는 GET 경로다. 비회원을 브라우저 저장소의 토큰으로 알아보는
   * 확장은 그 키 이름을 `guestKey` 로 준다 — 값이 있으면 `?guest=<토큰>` 을 붙여 부른다. 토큰을 쿠키로
   * 옮기지 않는 이유: 같은 토큰을 비회원 주문 조회에도 쓰므로 모든 요청에 실어 보내지 않는다.
   * 테마는 링크에 `data-brick-count` 를 달고, 개수가 바뀌면 확장이 `brick:count-changed` 이벤트를 보낸다.
   */
  count?: { url: string; guestKey?: string };
}

/**
 * 관리자 대시보드 카드 하나.
 *
 * `load` 실패는 그 카드만 오류로 표시된다 — 플러그인 하나가 죽었다고
 * 대시보드 전체가 비면 운영자는 아무것도 볼 수 없다.
 */
export interface DashboardCard {
  /** 카드 제목 (예: "오늘 주문"). 원문이 번역 키다 */
  title: string;
  /** 표시 순서. 작을수록 먼저 (기본 100) */
  order?: number;
  /** 누르면 이동할 관리자 경로 (예: "/admin/x/brick-shop/orders") */
  link?: string;
  /**
   * 요청 시점에 값을 계산한다. sub 는 값 아래 작은 글씨.
   *
   * `link` 를 돌려주면 선언한 `link` 를 **그때의 상황으로 덮어쓴다**. "처리 대기 5건"을
   * 눌렀을 때 지금 가장 급한 목록으로 보내려면 고정 주소로는 안 된다 — 입금 확인이 0 인데
   * 입금 대기 목록으로 보내면 빈 화면이 나온다.
   */
  load(): Promise<{ value: string | number; sub?: string; link?: string }>;
}

/** 대시보드 판의 한 칸 — 단계(steps) 판에서 쓴다 */
export interface DashboardStep {
  label: string;
  value: number;
  /** 누르면 그 건들만 보이는 목록으로 (빈 목록으로 보내지 않는다) */
  link?: string;
  /** attention — 0 보다 크면 눈에 띄게 (손님이 기다리는 일) */
  tone?: "default" | "attention";
}

/** 대시보드 판에 그릴 것 — 코어 화면이 모양별로 그린다 */
export type DashboardPanelData =
  | {
      kind: "steps";
      /** 묶음마다 한 줄 — 예: 주문 흐름(입금전 → … → 배송완료) · 취소/반품 · 답변 대기 */
      groups: Array<{ label?: string; flow?: boolean; steps: DashboardStep[] }>;
    }
  | {
      kind: "chart";
      /** 값의 단위 — won 이면 화면이 원 단위로 쓴다 */
      unit: "won" | "count";
      /** 막대 하나 = 한 칸 (예: 하루). sub 는 막대 위에 띄울 보조 숫자(주문 3건) */
      points: Array<{ label: string; value: number; sub?: string }>;
      /** 판 위에 크게 쓸 합계 (예: "최근 14일 순매출") */
      summary?: Array<{ label: string; value: string }>;
    }
  | {
      kind: "list";
      rows: Array<{ title: string; meta?: string; value?: string; badge?: string; link?: string }>;
      /** 행이 없을 때의 안내 */
      empty?: string;
    };

export interface DashboardPanel {
  /** 판 제목. 원문이 번역 키다 */
  title: string;
  /** 표시 순서. 작을수록 먼저 (기본 100) */
  order?: number;
  /** 제목 옆 "전체 보기" 링크 */
  link?: string;
  /** full — 한 줄을 다 쓴다(기본). half — 넓은 화면에서 둘이 나란히 */
  size?: "full" | "half";
  load(): Promise<DashboardPanelData>;
}

/**
 * 마이페이지 첫머리의 요약 — 확장이 **그 손님 자신의** 숫자를 낸다.
 *
 * 마이페이지가 설정 화면이었다(약관 · 프로필 · 비밀번호 · 2단계 인증 · 탈퇴가 한 줄로). 카페24·메이크샵의
 * 마이페이지는 첫머리에 적립금 · 쿠폰 · 주문 처리 현황(입금전 → 배송완료)을 둔다 — 손님이 마이페이지에
 * 들어오는 가장 흔한 이유가 "내 주문이 어디쯤인가" 다. 코어는 쇼핑몰을 모르므로 확장이 선언하고 코어가 그린다.
 */
export interface MemberSummaryData {
  /** 숫자 칸 — 값은 화면에 그대로 쓰는 문자열("3,200원", "2장"). 문구는 ctx.t 로 */
  stats?: Array<{ label: string; value: string; link?: string }>;
  /** 흐름 한 줄 — 단계 이름과 건수(입금대기 → … → 배송완료) */
  flow?: { title: string; link?: string; steps: Array<{ label: string; value: number; link?: string }> };
}

export interface MemberSummary {
  /** 표시 순서. 작을수록 먼저 (기본 100) */
  order?: number;
  /** 그 회원의 요약. 낼 것이 없으면 null */
  load(userId: string): Promise<MemberSummaryData | null>;
}

/** 연결할 수 있는 주소 하나 */
export interface LinkTarget {
  /** 사이트 루트 기준 경로 (예: "/board/free") */
  path: string;
  /** 목록에 보여줄 이름 (예: "자유게시판") */
  label: string;
  /** 구분에 도움이 되는 부가 설명 (같은 이름이 여럿일 때) */
  hint?: string | null;
}

/**
 * 연결 대상 공급자.
 *
 * 목록이 길어질 수 있으므로(게시판 50개, 분류 200개) **상한을 두고**
 * 이름으로 좁힐 수 있게 `query` 를 받는다. 전부 내보내면 화면이 멈춘다.
 */
export interface LinkTargetSource {
  /** 선택 목록의 그룹 이름 (예: "게시판") */
  label: string;
  code: string;
  order?: number;
  list(params: { query: string; limit: number }): Promise<LinkTarget[]>;
}

/** 통합검색 결과 한 건 */
export interface SearchHit {
  /** 사이트 루트 기준 경로 */
  path: string;
  title: string;
  /** 검색어 주변 발췌. 없으면 화면이 제목만 보여준다 */
  excerpt?: string | null;
  /** 작성·등록 시각 — 최신순 정렬과 화면 표시에 쓴다 */
  date?: Date | string | null;
  /** 목록에 함께 보여줄 부가 정보 (게시판 이름, 가격 등) */
  meta?: string | null;
  /**
   * 목록에 함께 보여줄 사진 (사이트 루트 기준 경로나 절대 URL).
   *
   * **글자만으로는 고를 수 없는 결과가 있다.** "머그"로 검색한 손님은 제목 열 줄이 아니라
   * 사진을 보고 고르고, 사진 게시판의 글도 제목만 있으면 무엇인지 알 수 없다. 사진이 판단의
   * 근거인 대상(상품·갤러리 글)은 이 값을 주고, 그렇지 않은 대상(공지·문의)은 비워 둔다 —
   * 화면은 **그룹에 사진이 하나라도 있을 때만** 사진 목록으로 바꾸므로, 섞여도 들쭉날쭉해지지
   * 않는다. 원본이 아니라 **썸네일**을 주는 것이 좋다(목록에서 원본을 내려보내면 느리다).
   */
  thumbnail?: string | null;
}

/**
 * 통합검색 공급자.
 *
 * ── 반드시 지켜야 하는 것 ────────────────────────────
 *
 * **볼 수 없는 것을 내보내지 않는다.** 비밀글, 비공개 게시판, 임시 상품,
 * 남의 문의는 제외해야 한다. 검색은 권한 검사를 우회하는 가장 흔한 경로다 —
 * 목록에 제목만 나와도 내용이 새어 나가는 경우가 있다.
 *
 * `count` 와 `search` 는 **같은 조건**을 써야 한다. 다르면 "37건" 이라고
 * 표시하고 20건만 보여주거나, 마지막 페이지가 비어 나온다.
 */
export interface SearchSource {
  /** 화면의 분류 탭에 쓰는 이름 (예: "게시글") */
  label: string;
  /** 분류 코드 — 특정 분류만 검색할 때 쓴다 (예: "posts") */
  code: string;
  /** 목록에서의 순서. 작을수록 먼저 */
  order?: number;
  /** 조건에 맞는 전체 개수. `search` 와 같은 조건이어야 한다 */
  count(params: SearchParams): Promise<number>;
  search(params: SearchParams & { offset: number; limit: number }): Promise<SearchHit[]>;
}

export interface SearchParams {
  /** 다듬어진 검색어 */
  query: string;
  /**
   * 검색하는 사람.
   *
   * 권한에 따라 결과가 달라져야 한다 — 로그인한 회원만 읽는 게시판, 자기
   * 문의 등. null 이면 비회원이다.
   */
  /** 검색하는 사람 — level 은 회원 레벨(1~10, 그누보드 mb_level) */
  viewer: { id: string; role: string; level?: number } | null;
}

/** 사이트맵 항목 */
export interface SitemapUrl {
  /** 사이트 루트 기준 경로 (예: "/board/free/123"). 절대 URL도 허용 */
  path: string;
  /** 마지막 수정 시각 */
  lastmod?: Date | string | null;
  /** 변경 빈도 힌트 */
  changefreq?: "always" | "hourly" | "daily" | "weekly" | "monthly" | "yearly" | "never";
  /** 0.0~1.0 */
  priority?: number;
  /**
   * 이 주소의 대표 이미지(상품 사진·글의 첫 이미지) — 구글 이미지 검색이 사이트맵의 `<image:image>` 로 찾는다.
   * http(s) 나 `/` 로 시작하는 것만 싣고(나머지는 버린다) 주소마다 10장까지. **보는 사람을 모르는** 통로이므로
   * 누구나 볼 수 있는 이미지만 넘긴다(성인 상품의 사진은 넘기지 않는다).
   */
  images?: string[];
}

/**
 * 사이트맵 URL 공급자.
 *
 * 정렬은 **안정적이어야 한다.** 페이지를 나눠 읽는 동안 순서가 바뀌면
 * 어떤 URL은 두 번 나오고 어떤 URL은 빠진다. created_at 처럼 변하지 않는
 * 컬럼으로 정렬하고, 동률은 id 로 깬다.
 */
export interface SitemapSource {
  /** 로그와 진단에 쓰는 이름 (예: "게시글") */
  label: string;
  /** 전체 개수 — 사이트맵 인덱스를 몇 조각으로 나눌지 계산한다 */
  count(): Promise<number>;
  /** offset 부터 limit 개 */
  page(params: { offset: number; limit: number }): Promise<SitemapUrl[]>;
}

/**
 * 플러그인이 보관한 개인정보의 처리 방법.
 *
 * 지우기만 하는 것이 아니다. 전자상거래법은 거래 기록을 5년간 보존하라고 하고
 * 개인정보보호법은 지체 없이 파기하라고 한다 — 둘 다 지키려면
 * **개인을 지우고 거래를 남긴다**(익명화). 그 판단은 도메인을 아는 플러그인이 한다.
 */
export interface PersonalDataEraser {
  /** 로그와 응답에 쓰는 이름 (예: "게시판") */
  label: string;
  /**
   * 실행 순서. 작을수록 먼저.
   * 참조 관계가 있으면 조정한다 (기본 100).
   */
  order?: number;
  /**
   * 지운다/익명화한다. **탈퇴 트랜잭션 안에서** 호출되므로
   * 넘어온 `tx` 를 써야 한다 — ctx.db 를 쓰면 트랜잭션 밖으로 나간다.
   *
   * @returns 사용자에게 보여줄 처리 내역 (예: ["쪽지 12건 삭제"])
   */
  erase(params: {
    tx: PluginDb;
    userId: string;
    /** 작성한 글까지 지울지 — 회원이 선택한다 */
    deletePosts: boolean;
    /**
     * 탈퇴 트랜잭션이 **커밋된 뒤에** 실행할 일을 맡긴다 — 저장소의 파일 지우기, 다른 플러그인에 알리기처럼
     * 되돌릴 수 없거나 트랜잭션 밖에서 일어나는 일. 트랜잭션 안에서 하면 탈퇴가 되돌아갔을 때 파일은 이미
     * 사라져 있다. 여기서 던진 예외는 기록만 하고 탈퇴를 되돌리지 않는다(이미 커밋됐다).
     */
    afterCommit(fn: () => Promise<void>): void;
  }): Promise<string[]>;
  /**
   * 탈퇴 전 안내. 없으면 안내를 만들지 않는다.
   * 되돌릴 수 없는 손실(포인트 소멸 등)은 반드시 여기서 알려야 한다.
   */
  describe?(params: { userId: string }): Promise<Array<{ label: string; detail: string }>>;
}

/** 관리자 화면에서 편집 가능한 필드 */
export interface AdminField {
  name: string;
  label: string;
  /**
   * `image` 는 사진 한 장, `images` 는 여러 장(줄바꿈으로 구분된 주소 목록)이다.
   *
   * `images` 를 쓰면 화면이 미디어에서 **여러 장을 한 번에** 고르게 하고 순서를 바꾸게
   * 한다. 값의 모양은 여전히 "한 줄에 주소 하나"이므로 서버는 지금 쓰던 파싱을 그대로
   * 쓰면 된다 — 갤러리에 스무 장을 넣으려고 주소를 스무 번 복사해 붙이던 것이 문제였다.
   */
  type: "text" | "textarea" | "number" | "money" | "boolean" | "select" | "date" | "image" | "images" | "richtext";
  /** select 타입의 선택지 */
  options?: Array<{ value: string; label: string }>;
  /**
   * 선택지를 **라우트에서 가져온다** (select 타입).
   *
   * 플러그인 기준 경로(예: `/admin/options/categories`)이고, 응답은
   * `[{ value, label }]` 이어야 한다. `options` 와 함께 주면 라우트 결과가
   * 뒤에 붙는다.
   *
   * 필요한 이유: 분류처럼 **선택지가 테이블 행인 경우** 정적 목록으로는
   * 표현할 수 없다. 상품에 분류를 지정하는 화면이 없어서 분류를 만들어도
   * 쓸 수 없던 것이 실제 문제였다.
   *
   * 값이 비어 있을 수 있는 필드(required 아님)에는 화면이 "선택 없음"을
   * 맨 앞에 넣는다.
   */
  optionsFrom?: string;
  /** `images` 타입에서 고를 수 있는 장 수 (기본 20) */
  max?: number;
  required?: boolean;
  help?: string;
  /** 목록 화면에 표시할지 (미지정 시 표시하지 않음) */
  inList?: boolean;
  /** 폼에서 숨김 (읽기 전용 계산 필드 등) */
  readOnly?: boolean;
  placeholder?: string;
  /**
   * 새 행을 만들 때 칸에 미리 넣는 값. 없으면 숫자는 0, 글자는 빈칸, 체크는 꺼짐이다.
   * 숫자 칸에서 "비우면 다른 곳의 값을 따른다" 를 뜻하려면 `null` 을 준다 — 0 으로 시작하면 저장만 해도 "없음" 이 된다.
   */
  defaultValue?: string | number | boolean | null;
  /**
   * **쓰기 전용 비밀 값** — PG 시크릿 키, API 토큰 같은 것.
   *
   * 이 표시가 하는 일:
   *  - 화면은 입력칸을 가린다(`type="password"`). 시크릿 키는 지금까지 평범한
   *    텍스트 칸이었다 — 관리자가 키를 붙여 넣는 동안 화면에 그대로 떠 있었고,
   *    옆에 사람이 있으면 그걸로 끝이다.
   *  - **비우고 저장하면 기존 값이 유지된다.** 서버가 GET 에서 값을 돌려주지
   *    않으므로(돌려주면 그것이 유출 경로다) 폼은 늘 빈칸으로 시작한다. 빈칸을
   *    "지우기"로 해석하면 다른 칸 하나 고칠 때마다 키가 날아간다.
   *
   * 왜 계약에 넣는가: pay-toss 가 이미 이 동작을 하고 있었는데, 표시할 방법이
   * 없어서 **설명문과 짝 boolean(`secretKeyConfigured`)** 으로 흉내 내고 있었다.
   * 화면은 그 뜻을 읽을 수 없으니 가리지도 못했다. 우회로가 생겼다는 것은
   * 계약이 빠졌다는 뜻이다.
   *
   * 서버 쪽 약속: GET 응답에 **값을 넣지 않는다**(빈 문자열). 설정됐는지 여부는
   * 별도의 readOnly boolean 으로 알린다.
   */
  secret?: boolean;
}

/**
 * 관리자 리소스 — 플러그인이 관리 화면을 선언하는 단위.
 *
 * 코어 관리자는 다음 규약으로 이 리소스의 REST 엔드포인트를 호출한다
 * (모두 /api/plugins/<plugin>/ 아래, registerRoute로 등록해야 한다):
 *   GET    <basePath>            → { items, total, page, pageSize }
 *   GET    <basePath>/:id        → 단일 레코드 (선택)
 *   POST   <basePath>            → 생성
 *   PUT    <basePath>/:id        → 수정
 *   DELETE <basePath>/:id        → 삭제
 *   POST   <basePath>/bulk       → { action, ids, params } (bulkActions 를 선언한 경우)
 *
 * **수정 폼은 `GET <basePath>/:id` 를 먼저 부르고, 없으면 목록 행으로 채운다.**
 * 그러므로 선언한 편집 칸(readOnly 가 아닌 것)은 **둘 중 한 곳에 선언한 이름 그대로**
 * 있어야 한다. 없으면 그 칸은 빈칸으로 열리고, 그 상태로 저장하면 PUT 이 그것을
 * "비우라"로 읽어 값이 사라진다. 회원 등급이 minAmount(카멜)로 나가는 바람에
 * 등급 이름만 고쳐도 기준 금액과 할인율이 0이 됐고 — 기준 0원은 전 회원이 최고
 * 등급이라는 뜻이다 — 상품 분류는 parent_id 가 목록에 없어 계층이 끊어졌다.
 * 핸들러가 읽는 이름도 같아야 한다(개인결제 청구가 customerName 만 읽어서 받는 분·
 * 연락처가 저장되지 않았다). smoke-admin-resources.sh 가 이것을 전수로 본다.
 */
/**
 * 관리자 사이드바의 묶음 — 운영자가 하는 일로 나눈다(플러그인으로 나누지 않는다).
 *
 *  - `order` 주문 — 주문·취소/반품·영수증·개인결제·정기배송
 *  - `product` 상품 — 상품·분류·기획전·후기·상품 문의·재입고
 *  - `customer` 고객 — 회원·등급·포인트·1:1 문의·쪽지
 *  - `board` 게시판 — 게시판·게시글·FAQ·설문
 *  - `promotion` 프로모션 — 쿠폰·팝업·단체메일
 *  - `stats` 통계 — 매출 통계·방문자
 *  - `design` 디자인 — 테마·페이지·메뉴·미디어
 *  - `settings` 설정 — 쇼핑몰·결제·배송·각 기능의 설정 화면
 *
 * 화면이 이 순서로 그린다. 알 수 없는 값은 "플러그인" 묶음으로 간다(오타가 새 묶음을 만들지 않게).
 */
export type AdminSection = "order" | "product" | "customer" | "board" | "promotion" | "stats" | "design" | "settings";

export interface AdminResource {
  /** URL 슬러그. 관리자에서 /admin/x/<plugin>/<name> 으로 접근 */
  name: string;
  /**
   * 화면의 종류.
   *
   *  - `"list"`(기본) — 행이 여럿인 표. 생성·수정·삭제·일괄 작업.
   *  - `"settings"` — **행이 하나뿐인** 설정 화면. `basePath` 하나로 GET(현재 값)·
   *    PUT(저장)만 한다. 목록·페이지·선택 열이 없다.
   *
   * 설정 화면의 규칙: **GET 과 PUT 의 응답 모양이 같아야 한다.** 화면은 저장 결과를
   * 그대로 폼에 다시 채운다 — 서버가 값을 다듬는 경우가 있으므로(음수 배송비를 0 으로,
   * 목록 개수를 4~60 으로) 보낸 값을 그대로 두면 화면과 실제 설정이 어긋난다. 그래서
   * PUT 이 GET 에 없던 필드를 빼먹으면 그 칸이 저장 직후 빈칸이 된다(문의 분류가 그랬다).
   *
   * 왜 종류를 나누는가: 설정 API 는 있는데 그것을 부르는 화면이 없는 플러그인이
   * 셋이었다(쇼핑몰·1:1 문의·사이트). 운영자는 배송비와 **무통장 입금 계좌**를
   * 화면에서 바꿀 수 없었고 — 계좌가 비면 손님은 어디로 입금할지 모른다 — 고치려면
   * curl 을 써야 했다. 그 사이 pay-toss·포인트·쪽지는 "한 행짜리 목록"이라는
   * 우회로(`/admin/config-list`)로 화면을 얻고 있었다. 우회로가 셋이면 그것은
   * 계약이 빠진 것이다.
   */
  kind?: "list" | "settings" | "report";
  /**
   * `report` 화면의 보기(탭) — 예: 기간별 · 상품별 · 분류별.
   *
   * 화면이 기간(from·to, 사이트 날짜 YYYY-MM-DD)을 고르는 칸과 이 탭을 그리고,
   * `basePath?view=<code>&from=…&to=…[&groupBy=day|week|month]` 를 불러 {@link AdminReport}
   * 를 받는다. `groupBy: true` 인 보기에만 일·주·월 단추가 나온다.
   *
   * 왜 화면 종류인가: 쇼핑몰에는 판매 리포트 API(기간·상품·분류, CSV)가 처음부터 있었는데
   * **그것을 부르는 화면이 없었다.** 운영자는 "이번 달 얼마 팔았나" 를 curl 없이는 볼 수 없었다
   * (카페24 관리자의 "통계" 메뉴 자리). 설정 화면이 없던 때와 같은 빠진 계약이다.
   */
  reportViews?: Array<{ code: string; label: string; groupBy?: boolean }>;
  /** 목록 화면 제목 */
  title: string;
  /** 단일 항목을 부르는 이름. 예: "상품" */
  itemLabel: string;
  /** REST 경로. registerRoute로 등록한 경로와 일치해야 한다. 예: "/products" */
  basePath: string;
  fields: AdminField[];
  /** 목록에서 각 행을 식별하는 필드 (기본 "id") */
  idField?: string;
  /** 허용 동작 (기본: 전부 허용) */
  can?: { create?: boolean; update?: boolean; delete?: boolean };
  /**
   * **관리자만** 볼 수 있는 화면인가 (기본 false — 운영자도 본다).
   *
   * 플러그인 관리 라우트는 디스패처가 운영자(manager)까지 통과시키고, 더 좁혀야
   * 하는 라우트는 자기 줄에서 다시 막는다. 그런데 **목록은 그 사정을 모른다** —
   * 결제 시크릿 키처럼 관리자만 쓸 수 있는 화면이 운영자 사이드바에 뜨고,
   * 누르면 403 이 나왔다. 여기서 선언하면 목록과 선언 조회가 함께 가린다.
   *
   * 라우트의 자기 검사를 대신하지 않는다 — 이것은 **보여줄지**를 정할 뿐이다.
   */
  adminOnly?: boolean;
  /** 목록 상단에 표시할 설명 */
  description?: string;
  /** 관리자 메뉴에 표시할 순서 (작을수록 위 — 같은 묶음 안에서) */
  order?: number;
  /**
   * 사이드바의 어느 묶음에 넣을까 ({@link AdminSection}).
   *
   * 없으면 "플러그인" 묶음에 들어간다. 묶음이 없던 때는 플러그인 열 개의 화면 서른 개가
   * order 순으로 한 줄에 섰다 — 게시판 그룹 · 주문 · 1:1 문의 · 취소·반품 · … · 게시판 · 상품.
   * 운영자는 "주문 일" 을 하러 와서 게시판 사이를 뒤졌다. 카페24 관리자가 주문·상품·고객·
   * 게시판으로 나누는 것은 운영자가 하는 **일**로 나눈 것이고, 플러그인 경계는 운영자가 모른다.
   */
  section?: AdminSection;
  /**
   * 목록에서 여러 행을 골라 한 번에 하는 작업 (선택 삭제 · 이동 · 상태 변경).
   *
   * 스팸이 수십 건 올라오면 하나씩 지우는 관리자는 없다 — 그누보드 관리자의
   * 기본기다. 선언하면 코어 관리 화면이 체크박스 열과 작업 막대를 그리고
   * `POST <basePath>/bulk` 로 `{ action, ids, params }` 를 보낸다. 실행 규칙(권한·
   * 트랜잭션)은 플러그인의 라우트가 책임진다.
   */
  bulkActions?: AdminBulkAction[];
  /**
   * 목록을 좁히는 드롭다운. 고른 값은 목록 라우트에 `?<name>=<value>` 로 전달된다.
   *
   * **목록이 길어지면 필터 없이는 쓸 수 없다.** 대시보드가 "발송 대기 12건"이라고 알려도
   * 목록에 가면 취소·배송완료까지 섞인 전체가 나오고, 운영자는 그 열두 건을 눈으로 찾는다.
   * 화면은 주소의 쿼리를 초기값으로 읽으므로, 카드나 안내 링크가
   * `/admin/x/my-plugin/orders?status=paid` 로 곧바로 보낼 수 있다.
   *
   * 거르는 일은 **플러그인이** 한다 — 코어는 그 테이블의 뜻을 모른다.
   */
  filters?: AdminFilter[];
  /**
   * 목록 **검색**. 선언하면 코어 관리 화면이 검색칸을 그리고 `?q=<입력>` 으로 넘긴다.
   *
   * 필터만으로는 부족하다. 주문이 오천 건인 가게에서 손님이 전화로 "제 주문 어디쯤
   * 왔나요" 라고 물으면, 운영자는 상태 드롭다운을 고른 뒤 서른 건씩 넘기며 이름을
   * 눈으로 찾는다 — 그 시간에 손님은 기다린다. 목록이 길어지는 리소스(주문·상품·글)는
   * 검색이 없으면 실무에서 쓸 수 없다.
   *
   * **무엇을 검색할지는 플러그인이 정한다** — 코어는 그 테이블의 뜻을 모른다
   * (주문은 주문번호·주문자·받는 분·연락처, 상품은 이름·주소).
   */
  searchable?: {
    /** 검색칸에 보여줄 안내. 원문이 번역 키다 — 무엇으로 찾을 수 있는지 적는다 */
    placeholder?: string;
  };
  /**
   * 여러 행을 **붙여넣어** 등록·수정한다.
   *
   * 폼은 한 번에 하나다. 상품 이백 개를 옮겨 오는 날 그것은 이백 번이고, 그래서 기존
   * 쇼핑몰은 이사를 포기한다. 실무의 원본은 대개 엑셀이므로 **붙여넣기**를 받는다 —
   * 파일 업로드보다 한 단계 짧고(저장→고르기가 없다), 엑셀에서 범위를 복사하면 탭으로
   * 구분된 텍스트가 그대로 온다.
   *
   * 라우트는 `{ text }` 를 받아 `{ created, updated, failed: [{ line, message }] }` 를
   * 돌려준다. **실패한 줄만 건너뛰고 나머지는 넣는다** — 오타 하나로 이백 줄을 막으면
   * 운영자는 어느 줄이 문제인지 찾다가 그만둔다.
   */
  importFrom?: {
    /** basePath 기준 경로 (예: "/import") */
    path: string;
    /** 버튼·모달 제목. 원문이 번역 키다 */
    label: string;
    /** 형식 안내 */
    help?: string;
    /** 붙여넣기 칸에 보여줄 예시 (헤더 + 한두 줄) */
    sample?: string;
  };
  /**
   * 목록을 파일로 **내려받는다** — 관리 화면이 지금 고른 필터·검색어를 쿼리로 붙여 `basePath + path` 로 연다.
   *
   * `importFrom` 과 짝을 이루게 만든다: 내려받은 파일을 엑셀에서 고쳐 범위를 복사해 붙여넣으면 돌아가야
   * 한다(같은 머리글, 같은 표기). 올리기만 있으면 운영자는 가격 하나를 고치려고 양식을 처음부터 채운다.
   */
  exportTo?: {
    /** basePath 기준 경로 (예: "/export"). 첨부 응답(CSV 등)을 돌려준다 */
    path: string;
    /** 링크 이름. 원문이 번역 키다 */
    label: string;
  };
}

/** 목록을 좁히는 드롭다운 하나 */
export interface AdminFilter {
  /** 목록 라우트에 넘길 쿼리 이름 (예: "status") */
  name: string;
  /** 드롭다운 라벨. 원문이 번역 키다 */
  label: string;
  /** 정적 선택지 */
  options?: Array<{ value: string; label: string }>;
  /** 선택지를 플러그인 라우트에서 받는다 (`[{ value, label }]`) */
  optionsFrom?: string;
  /**
   * 어떻게 그릴까 — `select`(기본, 드롭다운) 또는 `tabs`(목록 위의 탭 줄, "전체" 가 맨 앞).
   *
   * 주문 상태처럼 운영자가 **매번** 고르는 필터는 드롭다운이면 두 번 눌러야 하고, 지금 어떤
   * 상태에 일이 있는지 보이지 않는다. 탭은 목록 응답이 `facets: { <name>: { <value>: 건수 } }`
   * 를 주면 건수를 함께 쓴다(카페24 주문 목록의 "입금전 3 · 배송준비중 5"). 건수는 그 필터를
   * 뺀 나머지 조건(검색어)으로 센 값이어야 한다 — 탭을 눌러 갈 때 그 숫자만큼 나와야 하므로.
   */
  display?: "select" | "tabs";
}

/** `report` 화면의 응답 — 요약 숫자 · 막대 · 표 */
export interface AdminReport {
  /**
   * 위에 크게 쓸 숫자들. delta 는 직전 같은 기간 대비 증감률(%).
   * null 은 "직전 기간이 0 이라 비율이 없다", 빼면 "견주지 않는 숫자" (화면이 증감 줄을 그리지 않는다).
   */
  summary?: Array<{ label: string; value: string; delta?: number | null }>;
  /** 막대 (DashboardPanelData 의 chart 와 같은 모양) */
  chart?: { unit: "won" | "count"; points: Array<{ label: string; value: number; sub?: string }> };
  columns: Array<{ name: string; label: string; type?: "text" | "money" | "number" }>;
  rows: Array<Record<string, string | number | null>>;
  /** 같은 표를 CSV 로 받는 플러그인 경로 (예: "/admin/reports/sales?from=…&format=csv") — 엑셀로 가져간다 */
  csv?: string;
  /** 표 아래 작은 글씨 — 무엇을 매출로 세는가 */
  note?: string;
}

/** 일괄 작업 하나 */
export interface AdminBulkAction {
  /** 라우트가 받는 식별자. 예: "delete", "move" */
  code: string;
  /** 버튼 문구. 원문이 번역 키다 */
  label: string;
  /** 실행 전 확인 문구. 되돌릴 수 없는 작업이면 반드시 준다 */
  confirm?: string;
  /** 파괴적 작업 — 화면이 붉게 표시한다 */
  destructive?: boolean;
  /**
   * 작업에 필요한 값 하나. `params[name]` 으로 전달된다.
   *
   * `optionsFrom` 을 주면 **고르는** 값이다 — 플러그인 라우트가 `[{ value, label }]` 을
   * 돌려준다(예: 이동 대상 게시판).
   *
   * `type: "textarea"` 를 주면 **붙여넣는** 값이다. 선택지로 표현할 수 없는 입력이 있다:
   * 택배사에서 받은 "주문번호,송장번호" 목록처럼 값이 주문마다 다르고 밖에서 온다.
   * 그것을 선택지로 만들려면 주문마다 칸을 그려야 하고, 그러면 스무 건에 스무 번 타이핑이다.
   */
  input?: {
    name: string;
    label: string;
    optionsFrom?: string;
    type?: "select" | "textarea";
    placeholder?: string;
    help?: string;
  };
}

/**
 * 플러그인에게 노출되는 DB 표면.
 *
 * `transaction()` 없이 `execute("BEGIN")` 을 호출하면 안 된다 — 커넥션 풀에서
 * 매 호출이 다른 커넥션을 받을 수 있어 트랜잭션이 성립하지 않는다.
 * 재고 차감·결제처럼 원자성이 필요한 로직은 반드시 transaction()을 써야 한다.
 */
export interface PluginDb {
  execute(query: unknown): Promise<{ rows: Array<Record<string, unknown>> }>;
  /** 콜백 전체가 하나의 커넥션·하나의 트랜잭션에서 실행된다. 예외를 던지면 롤백된다. */
  transaction<T>(fn: (tx: PluginDb) => Promise<T>): Promise<T>;
}

/** 플러그인 라우트가 받는 업로드 파일 */
export interface PluginUploadedFile {
  fileName: string;
  contentType: string;
  buffer: Buffer;
}

/** 플러그인 라우트의 API 문서 메타 (전부 선택) */
export interface PluginRouteDocs {
  /** 사람이 읽는 한 줄 요약. 예: "상품 목록" */
  summary?: string;
}

export type PluginRouteHandler = (req: {
  params: Record<string, string>;
  query: Record<string, string>;
  body: unknown;
  /** level 은 회원 레벨(1~10, 그누보드 mb_level) — `hasLevel` 로 검사한다 */
  user: { id: string; role: string; level?: number; displayName?: string; email?: string } | null;
  /**
   * 클라이언트 IP. 요청 제한·도배 방지에 쓴다.
   * 프록시 뒤에서는 코어가 X-Forwarded-For를 해석한 값을 넣는다
   * (BRICK_TRUST_PROXY 설정에 따름).
   */
  ip: string;
  /**
   * multipart 업로드 파일을 읽는다. 파일이 없으면 빈 배열.
   * 호출하지 않으면 본문을 읽지 않으므로, 업로드를 받지 않는 라우트는 부담이 없다.
   */
  files: () => Promise<PluginUploadedFile[]>;
}) => Promise<unknown>;

/**
 * JSON이 아닌 응답(RSS, XML, 사이트맵 등)을 돌려줄 때 쓴다.
 *
 * instanceof 대신 구조적 표시를 쓴다 — 모듈 사본이 다를 수 있는 환경에서
 * instanceof는 신뢰할 수 없다.
 */
export interface PluginRawResponse {
  readonly __brickRaw: true;
  body: string | Buffer;
  contentType: string;
  status?: number;
  headers?: Record<string, string>;
}

/** 원본 응답 생성 헬퍼 */
export function rawResponse(
  body: string | Buffer,
  contentType: string,
  init: { status?: number; headers?: Record<string, string> } = {},
): PluginRawResponse {
  return { __brickRaw: true, body, contentType, ...init };
}

export function isRawResponse(value: unknown): value is PluginRawResponse {
  return (
    typeof value === "object" &&
    value !== null &&
    (value as { __brickRaw?: unknown }).__brickRaw === true
  );
}

/**
 * 블록 렌더 컨텍스트.
 *
 * 왜 필요한가: 게시판 상세(/board/free/<글id>)나 페이지네이션처럼 URL에 따라
 * 내용이 달라지는 블록은 요청 정보를 알아야 한다. props만으로는 불가능하다.
 */
export interface BlockRenderContext {
  /** 컨테이너 블록의 자식 렌더 결과 */
  children: string[];
  /** 전체 요청 경로 (앞뒤 슬래시 없음). 예: "board/free/01a0..." */
  path: string;
  /**
   * 페이지 slug 이후의 나머지 경로.
   * 페이지 slug가 "board/free"이고 요청이 "/board/free/01a0..." 이면 "01a0...".
   * 게시판 블록은 이 값으로 목록/상세/글쓰기를 구분한다.
   */
  pathTail: string;
  /** 쿼리스트링 */
  query: Record<string, string>;
  /** 요청한 사용자 (비로그인이면 null). 수정 버튼 표시 등에 쓴다 */
  user: { id: string; role: string; level?: number; displayName: string } | null;
  /**
   * 이 화면의 제목·설명을 블록이 정한다.
   *
   * 한 페이지가 URL 로 여러 화면을 전환하면(게시판 목록/글 상세, 상품
   * 목록/상세) 페이지 제목 하나로는 맞을 수가 없다 — 글 상세의 문서 제목이
   * "게시판"이면 **브라우저 탭·공유 링크·검색 결과에 글 제목이 안 나온다.**
   * 실제로 그랬고, 검색엔진에는 같은 제목의 페이지가 수천 개로 보인다.
   *
   * 화면을 아는 블록이 제목을 말한다. 페이지의 SEO 설정이 있으면 그것이
   * 우선한다(운영자가 명시한 값이 자동 추론보다 세다). 여러 블록이 부르면
   * 마지막 호출이 이긴다 — 상세 화면을 그리는 블록이 보통 나중이다.
   *
   * `ownHeading` 은 **누가 화면 제목을 그리는가**를 정한다 — 문서 제목과는
   * 별개 문제다.
   *   - 생략(기본): 테마가 이 제목을 h1 으로 그린다. 장바구니·주문서처럼
   *     자기 제목을 그리지 않는 화면이 여기 해당한다.
   *   - `true`: 블록이 이미 h1 을 그렸다(글 상세, 상품 상세, 히어로).
   *     테마는 제목을 그리지 않는다 — 그러면 같은 말이 두 번 크게 적힌다.
   * 잘못 주면 제목이 두 번 나오거나(false 인데 그림) h1 이 없는 문서가
   * 된다(true 인데 안 그림) — 둘 다 화면을 보면 바로 드러난다.
   *
   * `image` 는 **이 화면을 공유할 때의 미리보기 이미지**(og:image)다 — 상품 사진, 글의 첫 이미지.
   * 주지 않으면 사이트 공통 이미지가 나간다. 상품 링크를 카카오톡에 붙였는데 로고가 뜨면 공유가
   * 헛돈다. `/uploads/…` 같은 상대 경로는 렌더러가 절대 주소로 바꾼다(og:image 는 절대 주소여야 한다).
   * http(s) 나 `/` 로 시작하지 않는 값은 버린다. 테마는 고칠 필요가 없다 — 이 화면에 한해
   * `site.ogImage` 를 이 값으로 바꿔 넘긴다.
   */
  setSeo?: (seo: { title?: string; description?: string; ownHeading?: boolean; image?: string }) => void;
  /**
   * 배치 편집기 미리보기에서 **이 속성을 그 자리에서 고칠 수 있게** 요소에 붙일 속성 문자열.
   *
   * 공개 렌더에서는 없거나 빈 문자열이다 — 그대로 이어 붙이면 된다:
   *   `<h2${ctx.editable?.("title") ?? ""}>${esc(title)}</h2>`
   * 속성 값이 **그대로 글자로** 들어가는 요소에만 붙인다(HTML 로 가공한 값이나 여러 속성을 합친 요소에는
   * 붙이지 않는다 — 고친 글자가 속성으로 돌아갈 때 모양이 바뀐다). 여러 줄 값은 `multiline` 을 준다.
   *
   * 목록형 속성(한 줄에 하나, `|` 로 칸을 나눈 글자)은 **한 칸**을 가리킬 수 있다: `row` 는 빈 줄을 뺀 몇 번째
   * 줄인가(블록이 뒤에서 걸러 낸 줄도 센다 — 화면의 순서가 아니라 원문의 순서다), `col` 은 그 줄의 몇 번째 칸인가.
   */
  editable?: (prop: string, opts?: { multiline?: boolean; row?: number; col?: number }) => string;
}

/**
 * Block — 페이지 빌더의 최소 단위.
 * render는 서버에서 HTML 문자열을 만들거나(SSR/SEO),
 * clientComponent로 사전 빌드된 React 컴포넌트 이름을 지정한다.
 */
export interface BlockDefinition {
  name: string; // 예: "board/latest-posts"
  displayName: string;
  /** 속성 편집 UI 생성용 JSON Schema */
  propsSchema?: Record<string, unknown>;
  /** 컨테이너 블록 여부 (자식 블록을 가질 수 있는가) — 빌더 UI 힌트 */
  acceptsChildren?: boolean;
  /**
   * 서버 렌더 함수 — SEO를 위해 항상 HTML을 반환할 수 있어야 한다.
   *
   * ctx로 요청 정보를 받는다. 게시판 상세처럼 URL에 따라 내용이 달라지는 블록은
   * ctx.pathTail / ctx.query 를 읽고, 컨테이너 블록은 ctx.children 을 쓴다.
   */
  render: (props: Record<string, unknown>, ctx: BlockRenderContext) => Promise<string>;
}

export interface PluginInstance {
  /** 비활성화 시 호출. 타이머/구독 정리 */
  deactivate?: () => Promise<void>;
}
