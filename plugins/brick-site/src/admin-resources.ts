import type { AdminResource } from "@brick/plugin-sdk";

/**
 * 팝업 관리 화면 선언.
 *
 * 방문자 집계에는 관리 리소스를 두지 않는다 — 편집할 것이 없고,
 * 통계는 대시보드 블록과 `/admin/visits` 로 본다.
 */
export const POPUP_RESOURCE: AdminResource = {
  name: "popups",
  section: "promotion",
  title: "팝업 · 배너",
  itemLabel: "팝업",
  basePath: "/admin/popups",
  order: 50,
  description:
    "노출 경로가 '*' 이면 모든 페이지에 뜹니다. '/shop' 처럼 적으면 그 아래 경로에도 함께 뜹니다. " +
    "기간을 비우면 즉시·무기한 노출입니다.",
  fields: [
    { name: "title", label: "제목", type: "text", required: true, inList: true,
      help: "레이어 팝업의 제목 줄에 표시되고, 닫기 버튼의 라벨에도 쓰입니다." },
    { name: "kind", label: "종류", type: "select", inList: true,
      options: [
        { value: "popup", label: "레이어 팝업" },
        { value: "banner", label: "배너" },
      ],
      help: "배너는 페이지 빌더의 '배너' 블록을 놓은 자리에 표시됩니다." },
    { name: "is_active", label: "사용", type: "boolean", inList: true },
    { name: "path_prefix", label: "노출 경로", type: "text", inList: true,
      placeholder: "*", help: "* = 전체. /shop = 쇼핑몰 전체. /notice = 공지 페이지." },
    { name: "content", label: "내용", type: "richtext",
      help: "HTML을 쓸 수 있습니다. 스크립트와 iframe은 저장할 때 제거됩니다." },
    { name: "image_url", label: "이미지", type: "image",
      help: "배너는 보통 이미지 하나로 씁니다. 내용과 함께 쓰면 이미지가 위에 옵니다." },
    { name: "link_url", label: "클릭 시 이동", type: "text",
      help: "/ 또는 http(s):// 로 시작해야 합니다. 비우면 링크가 없습니다." },
    { name: "link_target", label: "링크 열기", type: "select",
      options: [
        { value: "_self", label: "현재 창" },
        { value: "_blank", label: "새 창" },
      ] },
    { name: "starts_at", label: "노출 시작", type: "date", help: "비우면 즉시 노출." },
    { name: "ends_at", label: "노출 종료", type: "date", help: "비우면 무기한." },
    { name: "pos_top", label: "위치 top(px)", type: "number", help: "레이어 팝업에만 적용." },
    { name: "pos_left", label: "위치 left(px)", type: "number" },
    { name: "width", label: "너비(px)", type: "number" },
    { name: "hide_days", label: "다시 보지 않기(일)", type: "number",
      help: "0이면 '다시 보지 않기'를 제공하지 않습니다. 기본 1일." },
    { name: "sort_order", label: "순서", type: "number", help: "작을수록 먼저." },
    { name: "view_count", label: "노출", type: "number", readOnly: true, inList: true },
    { name: "click_count", label: "클릭", type: "number", readOnly: true, inList: true },
  ],
};

/**
 * 사이트 설정 — 방문자 집계.
 *
 * 이 화면이 없던 동안 집계를 끄거나 보관 기간을 정할 방법이 화면에 없었다.
 * 방문 기록은 개인정보에 가까우므로(IP 해시) 보관 기간은 운영자가 정해야 한다.
 */
export const SITE_SETTINGS_RESOURCE: AdminResource = {
  name: "settings",
  section: "settings",
  kind: "settings",
  title: "방문자 집계 설정",
  itemLabel: "설정",
  order: 90,
  basePath: "/admin/settings",
  fields: [
    { name: "countVisits", label: "방문자를 집계한다", type: "boolean" },
    { name: "countAdmins", label: "운영자 방문도 센다", type: "boolean",
      help: "기본은 세지 않습니다 — 자기 사이트를 자기가 새로고침하는 것까지 통계에 들어갑니다." },
    { name: "keepDailyDays", label: "일별 합계 보관 기간(일)", type: "number",
      help: "0 이면 무기한 보관합니다." },
    { name: "onlineMinutes", label: "현재 접속자로 보는 시간(분)", type: "number",
      help: "이 시간 안에 페이지를 본 사람을 '접속 중' 으로 셉니다(1~60, 기본 10 — 그누보드와 같습니다). 방문자 집계를 끄면 현재 접속자도 기록하지 않습니다." },
    { name: "onlineShowNames", label: "현재 접속자 블록에 회원 이름을 보여 준다", type: "boolean",
      help: "끄면 숫자만 보입니다. 누가 지금 들어와 있는지는 그 회원의 정보라 기본은 꺼져 있습니다. 어느 페이지를 보고 있는지는 켜도 공개하지 않습니다(운영자 화면에만)." },
  ],
};

/**
 * 현재 접속자 — 운영자 화면. 읽기만 한다(고칠 것이 없다).
 *
 * IP 를 보여 주지 않는다 — 그누보드는 접속자 IP 를 관리자에게 보여 주지만 Brick 은 애초에 남기지 않는다(방문 집계와 같은 소금 해시).
 * 이메일도 싣지 않는다 — 회원 목록은 비밀번호를 다시 확인해야 이메일을 보여 주는데, 이 목록이 그 문을 돌아가면 안 된다.
 */
export const ONLINE_RESOURCE: AdminResource = {
  name: "online",
  section: "settings",
  title: "현재 접속자",
  itemLabel: "접속자",
  basePath: "/admin/online",
  order: 91,
  description: "최근 몇 분 안에 페이지를 본 사람입니다(시간은 '방문자 집계 설정' 에서). 손님은 이름 없이, 기기마다 한 줄입니다.",
  can: { create: false, update: false, delete: false },
  fields: [
    { name: "who", label: "누구", type: "text", inList: true },
    { name: "path", label: "보는 곳", type: "text", inList: true },
    { name: "device", label: "기기", type: "text", inList: true },
    { name: "seen_at", label: "마지막으로 본 때", type: "date", inList: true },
  ],
};
