import type { AdminResource } from "@brick/plugin-sdk";

const ROLE_OPTIONS = [
  { value: "guest", label: "누구나 (비회원 포함)" },
  { value: "member", label: "회원" },
  { value: "manager", label: "운영자" },
  { value: "admin", label: "관리자" },
];

/** 회원 레벨 요구 — 비우면 따지지 않는다. 1 은 뜻이 없다(가입하면 2) */
const LEVEL_OPTIONS = [
  { value: "", label: "모든 회원 (레벨 2 이상)" },
  ...[2, 3, 4, 5, 6, 7, 8, 9, 10].map((n) => ({ value: String(n), label: `레벨 ${n} 이상` })),
];

/**
 * 게시판 그룹 — 게시판을 묶고 그룹 단위로 읽기 권한을 건다.
 * 실제 읽기 권한은 그룹과 게시판 중 더 엄격한 쪽이다.
 */
export const GROUP_RESOURCE: AdminResource = {
  name: "groups",
  section: "board",
  title: "게시판 그룹",
  itemLabel: "그룹",
  basePath: "/admin/groups",
  order: 5,
  description: "게시판을 묶어 목록에 소제목으로 보이게 하고, 그룹 단위로 읽기 권한을 겁니다. 그룹을 지워도 게시판은 남습니다.",
  fields: [
    { name: "title", label: "그룹 이름", type: "text", required: true, inList: true },
    { name: "slug", label: "주소(slug)", type: "text", required: true, inList: true, help: "영문 소문자·숫자·하이픈 2~50자" },
    { name: "description", label: "설명", type: "textarea" },
    { name: "read_role", label: "읽기 권한", type: "select", options: ROLE_OPTIONS, inList: true,
      help: "그룹 안의 게시판은 이 권한과 자기 권한 중 더 엄격한 쪽을 따릅니다." },
    { name: "sort_order", label: "표시 순서", type: "number" },
    { name: "board_count", label: "게시판 수", type: "number", readOnly: true, inList: true },
  ],
};

/**
 * 게시판 설정 화면.
 * 게시판 하나의 권한·분류·기능 토글을 여기서 정한다.
 */
export const BOARD_RESOURCE: AdminResource = {
  name: "boards",
  section: "board",
  title: "게시판",
  itemLabel: "게시판",
  basePath: "/admin/boards",
  order: 10,
  description:
    "게시판을 만들고 권한·분류·기능을 설정합니다. " +
    "페이지 빌더에서 '게시판 목록' 블록을 배치하면 사이트에 노출됩니다.",
  fields: [
    { name: "title", label: "게시판 이름", type: "text", required: true, inList: true },
    { name: "slug", label: "주소(slug)", type: "text", required: true, inList: true,
      help: "영문 소문자/숫자/하이픈. 주소가 됩니다: /board/<slug>" },
    { name: "description", label: "설명", type: "textarea" },
    { name: "group_id", label: "그룹", type: "select", optionsFrom: "/admin/groups/options", inList: false,
      help: "목록에서 소제목으로 묶이고, 그룹의 읽기 권한이 함께 적용됩니다." },
    { name: "post_count", label: "글 수", type: "number", readOnly: true, inList: true },

    { name: "read_role", label: "읽기 권한", type: "select", options: ROLE_OPTIONS, inList: true },
    { name: "read_level", label: "읽기 레벨", type: "select", options: LEVEL_OPTIONS, help: "권한이 '회원' 일 때 이 레벨 이상 회원만(그누보드의 게시판 레벨). 비워 두면 레벨 2 이상 — 가입 레벨을 1 로 둔 사이트에서 아직 승인하지 않은 회원은 열지 못합니다. 회원 레벨은 관리자 → 회원에서, 가입 레벨은 설정 → 회원에서 정합니다. 운영자·이 게시판의 관리자는 레벨과 상관없이 통과합니다." },
    { name: "write_role", label: "쓰기 권한", type: "select", options: ROLE_OPTIONS, inList: true,
      help: "'누구나'로 두면 비회원도 이름·비밀번호로 글을 쓸 수 있습니다." },
    { name: "write_level", label: "쓰기 레벨", type: "select", options: LEVEL_OPTIONS, help: "권한이 '회원' 일 때 이 레벨 이상 회원만(그누보드의 게시판 레벨). 비워 두면 레벨 2 이상 — 가입 레벨을 1 로 둔 사이트에서 아직 승인하지 않은 회원은 열지 못합니다. 회원 레벨은 관리자 → 회원에서, 가입 레벨은 설정 → 회원에서 정합니다. 운영자·이 게시판의 관리자는 레벨과 상관없이 통과합니다." },
    { name: "comment_role", label: "댓글 권한", type: "select", options: ROLE_OPTIONS },
    { name: "comment_level", label: "댓글 레벨", type: "select", options: LEVEL_OPTIONS, help: "권한이 '회원' 일 때 이 레벨 이상 회원만(그누보드의 게시판 레벨). 비워 두면 레벨 2 이상 — 가입 레벨을 1 로 둔 사이트에서 아직 승인하지 않은 회원은 열지 못합니다. 회원 레벨은 관리자 → 회원에서, 가입 레벨은 설정 → 회원에서 정합니다. 운영자·이 게시판의 관리자는 레벨과 상관없이 통과합니다." },
    { name: "download_role", label: "다운로드 권한", type: "select", options: ROLE_OPTIONS },
    { name: "download_level", label: "다운로드 레벨", type: "select", options: LEVEL_OPTIONS, help: "권한이 '회원' 일 때 이 레벨 이상 회원만(그누보드의 게시판 레벨). 비워 두면 레벨 2 이상 — 가입 레벨을 1 로 둔 사이트에서 아직 승인하지 않은 회원은 열지 못합니다. 회원 레벨은 관리자 → 회원에서, 가입 레벨은 설정 → 회원에서 정합니다. 운영자·이 게시판의 관리자는 레벨과 상관없이 통과합니다." },

    { name: "moderators", label: "게시판 관리자", type: "textarea",
      help: "이 게시판만 맡길 회원의 이메일을 한 줄에 하나씩 적으세요(최대 20명). 그 회원은 이 게시판 안에서만 운영진처럼 다른 사람의 글·댓글을 고치고 지우며, 비밀글을 보고 공지를 올립니다. 게시판 설정·다른 게시판·관리 화면에는 닿지 않습니다. 운영진은 적지 않아도 모든 게시판을 관리합니다." },
    { name: "cert_required", label: "본인인증 요구", type: "select",
      options: [
        { value: "", label: "요구하지 않음" },
        { value: "verified", label: "본인인증한 회원만" },
        { value: "adult", label: "성인 인증한 회원만 (19세 이상)" },
      ],
      help: "목록·글·댓글·첨부·글쓰기 모두 확인한 회원만 쓸 수 있고, 통합검색·사이트맵·RSS·최근 글 위젯에서는 빠집니다. 본인인증 수단(예: 포트원)이 켜져 있어야 합니다. 운영진은 통과합니다." },
    { name: "category_required", label: "분류 선택 필수", type: "boolean",
      help: "분류가 있는 게시판에서 분류를 고르지 않으면 글을 올릴 수 없게 합니다." },
    { name: "categories", label: "분류", type: "text",
      help: "쉼표로 구분해 입력하세요. 예: 공지, 질문, 자유 — 비우면 분류를 쓰지 않습니다." },
    { name: "extra_fields", label: "여분 필드", type: "textarea",
      help: "한 줄에 하나씩, 칸 이름을 적으세요 (최대 10개). 예: 연락처 / 지역 / 학번. "
        + "줄 순서가 곧 칸 번호(f1…f10)이므로, 글이 쌓인 뒤에 순서를 바꾸면 값이 어긋납니다. "
        + "그누보드에서 옮겨 왔다면 그쪽 여분 필드가 이 순서 그대로 들어옵니다." },
    { name: "page_size", label: "페이지당 글 수", type: "number", help: "5~100" },
    { name: "list_style", label: "목록 스킨", type: "select", inList: true,
      options: [
        { value: "basic", label: "기본 (표)" },
        { value: "gallery", label: "갤러리 (썸네일 격자)" },
        { value: "webzine", label: "웹진 (카드 목록)" },
      ],
      help: "갤러리·웹진은 첫 이미지 첨부(없으면 본문 첫 이미지)를 썸네일로 씁니다." },
    { name: "notify_email", label: "새 글 알림 메일", type: "text",
      help: "새 글이 등록되면 이 주소로 알립니다. 비우면 보내지 않습니다." },
    { name: "notify_comment", label: "댓글 알림", type: "boolean",
      help: "댓글이 달리면 원글 작성자(회원)에게, 답글이 달리면 그 댓글의 작성자(회원)에게 알립니다 (알림함·메일)." },

    { name: "allow_reply", label: "답변형 허용", type: "boolean",
      help: "글에 답변을 달아 계층으로 표시합니다." },
    { name: "allow_secret", label: "비밀글 허용", type: "boolean" },
    { name: "allow_vote", label: "추천/비추천 허용", type: "boolean" },
    { name: "use_signature", label: "서명 보이기", type: "boolean",
      help: "글 아래에 글쓴이가 마이페이지에 적은 서명을 붙입니다(그누보드의 서명 사용)." },
    { name: "allow_upload", label: "파일 첨부 허용", type: "boolean" },
    { name: "max_files", label: "첨부 개수 제한", type: "number", help: "0~10" },
    { name: "write_interval", label: "도배 방지 (초)", type: "number",
      help: "같은 사용자가 다음 글을 쓸 수 있게 되기까지의 시간. 0이면 제한 없음." },
    { name: "write_point", label: "글쓰기 적립 포인트", type: "number", defaultValue: null, placeholder: "사이트 공통",
      help: "회원이 이 게시판에 글을 쓰면 적립하는 포인트(그누보드의 글쓰기 포인트). 비우면 포인트 설정의 사이트 공통 값을 따르고, 0이면 이 게시판은 적립하지 않습니다. 글을 지우면 거둬들입니다." },
    { name: "comment_point", label: "댓글 적립 포인트", type: "number", defaultValue: null, placeholder: "사이트 공통",
      help: "회원이 이 게시판 글에 댓글을 달면 적립하는 포인트. 비우면 사이트 공통 값, 0이면 적립하지 않습니다. 댓글을 지우면 거둬들입니다." },
    { name: "read_point", label: "글 읽기 포인트", type: "number",
      help: "회원이 이 게시판의 글을 읽을 때 쓰는 포인트(그누보드의 글읽기 포인트). 0이면 무료. 회원은 값과 잔액을 보고 '쓰고 읽기'를 눌러야 쓰며, 한 글은 한 번만 냅니다. 비회원은 로그인해야 읽고, 글쓴이·운영진·게시판 관리자는 내지 않습니다. 목록 요약·검색 요약·RSS·사이트맵에 본문이 나가지 않습니다. 포인트 플러그인이 꺼져 있으면 무료입니다." },
    { name: "download_point", label: "첨부 내려받기 포인트", type: "number",
      help: "회원이 이 게시판 글의 첨부를 받을 때 쓰는 포인트. 0이면 무료. 받기 전에 묻고, 한 글의 첨부 전부에 한 번만 냅니다. 본문 아래 바로 보이는 사진 첨부는 대상이 아닙니다." },
    { name: "write_min", label: "글 최소 글자 수", type: "number",
      help: "본문이 이 글자 수보다 짧으면 등록하지 않습니다(그누보드의 최소 글수 제한). 띄어쓰기·줄바꿈과 태그는 세지 않고, 사진만 있는 글도 글자 수는 0입니다. 0이면 제한 없음. 운영진·게시판 관리자는 묻지 않습니다." },
    { name: "write_max", label: "글 최대 글자 수", type: "number",
      help: "본문이 이 글자 수보다 길면 등록하지 않습니다. 0이면 제한 없음." },
    { name: "comment_min", label: "댓글 최소 글자 수", type: "number",
      help: "\"ㅋㅋ\" 같은 짧은 댓글을 막을 때 씁니다. 0이면 제한 없음." },
    { name: "comment_max", label: "댓글 최대 글자 수", type: "number",
      help: "0이면 제한 없음(댓글은 원래 5000자까지)." },
    { name: "count_delete", label: "댓글 달린 글 삭제 제한", type: "number",
      help: "다른 사람의 댓글이 이 수 이상 달리면 작성자가 글을 지우지 못합니다(운영진·게시판 관리자는 됩니다). 0이면 제한 없음. 답변글이 달린 글은 이 값과 관계없이 작성자가 지우지 못합니다." },
    { name: "count_modify", label: "댓글 달린 글 수정 제한", type: "number",
      help: "다른 사람의 댓글이 이 수 이상 달리면 작성자가 글을 고치지 못합니다. 0이면 제한 없음." },

    { name: "sort_order", label: "표시 순서", type: "number" },
    { name: "is_visible", label: "공개", type: "boolean", inList: true },
  ],
};

/**
 * 전 게시판 글 목록 — 스팸·부적절 글을 한곳에서 정리하기 위한 화면.
 * 글 내용 수정은 사이트에서 하고, 여기서는 삭제만 한다.
 */
export const POST_RESOURCE: AdminResource = {
  name: "posts",
  section: "board",
  title: "게시글 관리",
  itemLabel: "게시글",
  basePath: "/admin/posts",
  searchable: { placeholder: "제목 또는 글쓴이" },
  order: 20,
  description: "모든 게시판의 글을 최신순으로 봅니다. 스팸 정리에 사용하세요.",
  can: { create: false, update: false },
  /*
   * 이 목록은 사이트에서 가장 길다 — 글 수천 개를 30개씩 넘기며 스팸을 찾을 수는 없다.
   * 게시판은 테이블 행이므로 라우트에서 받는다.
   */
  filters: [
    { name: "board", label: "게시판", optionsFrom: "/admin/boards/options" },
    { name: "kind", label: "종류", options: [
      { value: "notice", label: "공지" },
      { value: "secret", label: "비밀글" },
      { value: "normal", label: "일반" },
    ] },
  ],
  fields: [
    { name: "created_at", label: "작성일시", type: "date", readOnly: true, inList: true },
    { name: "board", label: "게시판", type: "text", readOnly: true, inList: true },
    { name: "title", label: "제목", type: "text", readOnly: true, inList: true },
    { name: "author_name", label: "작성자", type: "text", readOnly: true, inList: true },
    { name: "is_notice", label: "공지", type: "boolean", readOnly: true, inList: true },
    { name: "view_count", label: "조회", type: "number", readOnly: true, inList: true },
    { name: "comment_count", label: "댓글", type: "number", readOnly: true, inList: true },
  ],
  /**
   * 일괄 작업 — 그누보드 관리자의 기본기. 이동은 답변 스레드를 통째로 옮기고,
   * 복사는 원글만 새 스레드로 만든다(첨부는 복사하지 않는다 — 본문 이미지는 URL 이라 보인다).
   */
  bulkActions: [
    { code: "delete", label: "선택 삭제", destructive: true, confirm: "선택한 글을 삭제할까요? 첨부파일도 함께 지워지며 되돌릴 수 없습니다." },
    { code: "move", label: "게시판 이동", input: { name: "board", label: "대상 게시판", optionsFrom: "/admin/boards/options" } },
    { code: "copy", label: "게시판 복사", input: { name: "board", label: "대상 게시판", optionsFrom: "/admin/boards/options" } },
    { code: "notice-on", label: "공지로 지정" },
    { code: "notice-off", label: "공지 해제" },
  ],
};
