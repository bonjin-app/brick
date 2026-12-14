/**
 * 권한 등급 — 코어와 플러그인이 같은 표를 쓴다.
 *
 * 그누보드는 1~10 레벨을 쓰지만 Brick 의 역할 모델(admin/manager/member)에 맞춘다.
 * 숫자가 클수록 높은 권한이다.
 *
 * 왜 코어에 있는가: 권한 비교는 보안 원시(primitive)다. 베껴 두면 한쪽만 고쳐지고,
 * 그 어긋남이 곧 권한 구멍이 된다. 게시판이 들고 있던 정의를 여기로 옮겼다.
 */
export const ROLE_RANK: Record<string, number> = {
  guest: 0,
  member: 1,
  manager: 2,
  admin: 3,
};

/** 권한 검사에 필요한 최소 형태 — 라우트와 블록 컨텍스트 양쪽을 받는다 */
export type RoleBearer = { role: string } | null | undefined;

/** 모르는 역할은 guest 로 본다 — 오타가 권한 상승이 되어서는 안 된다 */
export function rankOf(role: string | undefined | null): number {
  return ROLE_RANK[role ?? "guest"] ?? 0;
}

/** 레벨 검사에 필요한 최소 형태 */
export type LevelBearer = { role: string; level?: number } | null | undefined;

/**
 * 회원 레벨이 `min` 이상인가 (그누보드의 "레벨 N 이상").
 *
 * - `min` 이 없으면(null·0·1) 레벨을 따지지 않는다
 * - 비회원은 레벨이 없다 — 통과하지 못한다
 * - 운영자·관리자는 레벨과 상관없이 통과한다. 레벨은 회원 사이의 단계다
 * - 레벨을 모르는 회원(오래된 세션 등)은 가입 기본값 2 로 본다
 */
export function hasLevel(user: LevelBearer, min: number | null | undefined): boolean {
  const need = Number(min ?? 0) || 0;
  if (need <= 1) return true;
  if (!user) return false;
  if (rankOf(user.role) >= ROLE_RANK.manager!) return true;
  return (Number(user.level ?? 2) || 2) >= need;
}

/** user 가 required 등급 이상인가 */
export function hasRole(user: RoleBearer, required: string): boolean {
  return rankOf(user?.role ?? "guest") >= rankOf(required);
}
