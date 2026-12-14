import { eq } from "drizzle-orm";
import { siteSettings, type BrickDb } from "@brick/database";

/** 가입 레벨 설정 키 — 관리자 → 설정 → 회원 (그누보드 cf_register_level) */
export const REGISTER_LEVEL_KEY = "member.register_level";

/** 가입 레벨로 고를 수 있는 값 — 10 은 그누보드에서 최고관리자 자리라 가입으로 주지 않는다 */
export function parseRegisterLevel(v: unknown): number | null {
  const n = Number(v);
  return Number.isInteger(n) && n >= 1 && n <= 9 ? n : null;
}

/**
 * 새 회원의 레벨. 이메일 가입과 소셜 가입이 **같이** 쓴다 — 한쪽만 읽으면 "승인 뒤 올린다(가입 레벨 1)" 운영에서
 * 소셜로 가입한 사람만 승인 없이 회원 게시판을 읽게 된다.
 */
export async function registerLevel(db: BrickDb): Promise<number> {
  const [row] = await db
    .select({ value: siteSettings.value })
    .from(siteSettings)
    .where(eq(siteSettings.key, REGISTER_LEVEL_KEY))
    .limit(1);
  return parseRegisterLevel(row?.value) ?? 2;
}
