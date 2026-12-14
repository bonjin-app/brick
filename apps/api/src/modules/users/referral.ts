import { randomInt } from "node:crypto";
import { sql } from "drizzle-orm";
import type { BrickDb } from "@brick/database";
import { isUniqueViolation } from "@brick/core";

/** 추천인 사용 설정 키 — 관리자 → 설정 → 회원 (그누보드 cf_use_recommend) */
export const USE_REFERRAL_KEY = "member.use_referral";

/** 헷갈리는 글자(0·O·1·I·L)를 뺀 대문자·숫자 — 말로 불러 주거나 손으로 옮겨 적는 코드다 */
const ALPHABET = "ABCDEFGHJKMNPQRSTUVWXYZ23456789";
const CODE_LEN = 8;

export function normalizeReferralCode(v: unknown): string {
  return String(v ?? "").trim().toUpperCase().replace(/[^A-Z0-9]/g, "").slice(0, 16);
}

function newCode(): string {
  let s = "";
  for (let i = 0; i < CODE_LEN; i += 1) s += ALPHABET[randomInt(ALPHABET.length)];
  return s;
}

export async function referralEnabled(db: BrickDb): Promise<boolean> {
  const { rows } = await db.execute(sql`SELECT value FROM site_settings WHERE key = ${USE_REFERRAL_KEY} LIMIT 1`);
  return rows[0]?.value === true;
}

/**
 * 코드로 추천인을 찾는다 — 쓸 수 있는 계정만(정지·탈퇴한 회원의 코드는 남아 있어도 받지 않는다).
 */
export async function findReferrer(db: BrickDb, code: string): Promise<string | null> {
  const c = normalizeReferralCode(code);
  if (!c) return null;
  const { rows } = await db.execute(sql`
    SELECT id FROM users WHERE referral_code = ${c} AND is_active = true AND withdrawn_at IS NULL LIMIT 1
  `);
  return rows[0] ? String(rows[0].id) : null;
}

/**
 * 내 추천 코드 — 없으면 만든다. 두 요청이 동시에 만들어도 하나만 남는다(`referral_code IS NULL` 일 때만 쓴다).
 * 코드가 겹치면(31^8 이라 드물다) 다른 코드로 다시 한다.
 */
export async function ensureReferralCode(db: BrickDb, userId: string): Promise<string> {
  for (let attempt = 0; attempt < 5; attempt += 1) {
    const { rows } = await db.execute(sql`SELECT referral_code FROM users WHERE id = ${userId}::uuid LIMIT 1`);
    const existing = rows[0]?.referral_code;
    if (existing) return String(existing);
    try {
      await db.execute(sql`
        UPDATE users SET referral_code = ${newCode()} WHERE id = ${userId}::uuid AND referral_code IS NULL
      `);
    } catch (err) {
      if (!isUniqueViolation(err, "users_referral_code")) throw err;
    }
  }
  throw new Error("추천 코드를 만들지 못했습니다.");
}
