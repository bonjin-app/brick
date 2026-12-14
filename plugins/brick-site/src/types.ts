export interface Db {
  execute(query: unknown): Promise<{ rows: Array<Record<string, unknown>> }>;
  transaction<T>(fn: (tx: Db) => Promise<T>): Promise<T>;
}

export class SiteError extends Error {
  constructor(
    readonly status: number,
    message: string,
  ) {
    super(message);
  }
}

export interface SiteSettings {
  /** 방문자 집계 사용 */
  countVisits: boolean;
  /** 일별 합계를 보관하는 기간(일). 0이면 무기한 */
  keepDailyDays: number;
  /** 관리자 방문도 집계할지 — 기본은 세지 않는다(자기 사이트를 자기가 새로고침한다) */
  countAdmins: boolean;
  /** 현재 접속자로 보는 시간(분) — 그누보드 cf_login_minutes. 1~60 */
  onlineMinutes: number;
  /** 현재 접속자 블록에 회원 이름을 보여 줄지 — 기본은 숫자만(누가 지금 들어와 있는지는 그 사람의 정보다) */
  onlineShowNames: boolean;
}

export const DEFAULT_SETTINGS: SiteSettings = {
  countVisits: true,
  keepDailyDays: 0,
  countAdmins: false,
  onlineMinutes: 10,
  onlineShowNames: false,
};

/** 저장된 값이 범위를 벗어나도 읽는 쪽이 같은 범위로 다룬다 */
export function clampOnlineMinutes(v: unknown): number {
  return Math.min(60, Math.max(1, Math.floor(Number(v)) || 10));
}

export const POPUP_KIND_LABEL: Record<string, string> = {
  popup: "레이어 팝업",
  banner: "배너",
};

export function escapeHtml(value: unknown): string {
  return String(value ?? "").replace(/[&<>"']/g, (c) =>
    ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" })[c] as string,
  );
}
