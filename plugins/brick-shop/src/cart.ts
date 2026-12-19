import { sql } from "drizzle-orm";
import { uuidv7 } from "uuidv7";
import type { Db } from "./types.js";
import { ShopError } from "./types.js";

/** 장바구니 소유자 — 회원이면 userId, 비회원이면 guestToken */
export interface CartOwner {
  userId?: string | null;
  guestToken?: string | null;
}

async function findOrCreateCart(db: Db, owner: CartOwner): Promise<string> {
  if (!owner.userId && !owner.guestToken) throw new ShopError(400, "장바구니를 식별할 수 없습니다.");

  const where = owner.userId
    ? sql`user_id = ${owner.userId}::uuid`
    : sql`guest_token = ${owner.guestToken}`;
  const { rows } = await db.execute(sql`SELECT id FROM shop_carts WHERE ${where} LIMIT 1`);
  if (rows[0]) return String(rows[0].id);

  const id = uuidv7();
  await db.execute(sql`
    INSERT INTO shop_carts (id, user_id, guest_token)
    VALUES (${id}, ${owner.userId ?? null}::uuid, ${owner.userId ? null : owner.guestToken})
    ON CONFLICT DO NOTHING
  `);
  // 경합으로 다른 요청이 먼저 만들었을 수 있다
  const { rows: again } = await db.execute(sql`SELECT id FROM shop_carts WHERE ${where} LIMIT 1`);
  if (!again[0]) throw new ShopError(500, "장바구니를 만들 수 없습니다.");
  return String(again[0].id);
}

export async function addToCart(
  db: Db,
  owner: CartOwner,
  input: { productId: string; optionId?: string | null; quantity?: number },
): Promise<{ cartId: string }> {
  const qty = Math.floor(Number(input.quantity ?? 1));
  if (!Number.isFinite(qty) || qty < 1 || qty > 999) throw new ShopError(400, "수량은 1~999 사이여야 합니다.");

  const { rows } = await db.execute(sql`
    SELECT status FROM shop_products WHERE id = ${input.productId}::uuid LIMIT 1
  `);
  if (!rows[0]) throw new ShopError(404, "상품을 찾을 수 없습니다.");
  if (rows[0].status !== "selling") throw new ShopError(400, "현재 구매할 수 없는 상품입니다.");

  const cartId = await findOrCreateCart(db, owner);
  /*
   * 추가옵션(쇼핑백)은 상품을 담은 뒤에만 — 영카트도 선택옵션 없이 추가옵션만 담지 못한다.
   * 상품 화면은 상품을 먼저 담고 고른 추가옵션을 잇달아 담는다.
   */
  if (input.optionId) {
    const { rows: opt } = await db.execute(sql`
      SELECT kind FROM shop_product_options
      WHERE id = ${input.optionId}::uuid AND product_id = ${input.productId}::uuid LIMIT 1
    `);
    if (opt[0]?.kind === "supply") {
      const { rows: main } = await db.execute(sql`
        SELECT 1 FROM shop_cart_items i
        LEFT JOIN shop_product_options o ON o.id = i.option_id
        WHERE i.cart_id = ${cartId}::uuid AND i.product_id = ${input.productId}::uuid
          AND coalesce(o.kind, 'choice') = 'choice'
        LIMIT 1
      `);
      if (!main[0]) throw new ShopError(400, "추가옵션은 상품을 먼저 담은 뒤 고를 수 있습니다.");
    }
  }
  // 같은 상품+옵션이면 수량을 합친다 (유니크 인덱스 + ON CONFLICT)
  await db.execute(sql`
    INSERT INTO shop_cart_items (id, cart_id, product_id, option_id, quantity)
    VALUES (${uuidv7()}, ${cartId}::uuid, ${input.productId}::uuid, ${input.optionId ?? null}::uuid, ${qty})
    ON CONFLICT (cart_id, product_id, coalesce(option_id, '00000000-0000-0000-0000-000000000000'::uuid))
    DO UPDATE SET quantity = least(999, shop_cart_items.quantity + ${qty})
  `);
  await db.execute(sql`UPDATE shop_carts SET updated_at = now() WHERE id = ${cartId}::uuid`);
  return { cartId };
}

export async function getCartItems(
  db: Db,
  owner: CartOwner,
): Promise<Array<{ id: string; productId: string; optionId: string | null; quantity: number }>> {
  const where = owner.userId
    ? sql`c.user_id = ${owner.userId}::uuid`
    : sql`c.guest_token = ${owner.guestToken ?? ""}`;
  const { rows } = await db.execute(sql`
    SELECT i.id, i.product_id, i.option_id, i.quantity
    FROM shop_cart_items i
    JOIN shop_carts c ON c.id = i.cart_id
    WHERE ${where}
    ORDER BY i.created_at
  `);
  return rows.map((r) => ({
    id: String(r.id),
    productId: String(r.product_id),
    optionId: r.option_id ? String(r.option_id) : null,
    quantity: Number(r.quantity),
  }));
}

export async function updateCartItem(
  db: Db,
  owner: CartOwner,
  itemId: string,
  quantity: number,
): Promise<void> {
  const qty = Math.floor(Number(quantity));
  const where = owner.userId
    ? sql`c.user_id = ${owner.userId}::uuid`
    : sql`c.guest_token = ${owner.guestToken ?? ""}`;

  if (qty < 1) {
    const { rows: gone } = await db.execute(sql`
      DELETE FROM shop_cart_items i USING shop_carts c
      WHERE i.cart_id = c.id AND i.id = ${itemId}::uuid AND ${where}
      RETURNING i.cart_id, i.product_id
    `);
    /*
     * 상품의 마지막 본 항목을 지우면 딸린 추가옵션도 지운다 — 남겨 두면 쇼핑백만 장바구니에 남아
     * "상품과 함께 주문할 수 있습니다" 로 막힌다(영카트도 상품 단위로 지운다).
     */
    if (gone[0]) {
      await db.execute(sql`
        DELETE FROM shop_cart_items i
        USING shop_product_options o
        WHERE o.id = i.option_id AND o.kind = 'supply'
          AND i.cart_id = ${String(gone[0].cart_id)}::uuid AND i.product_id = ${String(gone[0].product_id)}::uuid
          AND NOT EXISTS (
            SELECT 1 FROM shop_cart_items m
            LEFT JOIN shop_product_options mo ON mo.id = m.option_id
            WHERE m.cart_id = i.cart_id AND m.product_id = i.product_id AND coalesce(mo.kind, 'choice') = 'choice'
          )
      `);
    }
    return;
  }
  if (qty > 999) throw new ShopError(400, "수량은 999개까지 가능합니다.");
  const { rows } = await db.execute(sql`
    UPDATE shop_cart_items i SET quantity = ${qty}
    FROM shop_carts c
    WHERE i.cart_id = c.id AND i.id = ${itemId}::uuid AND ${where}
    RETURNING i.id
  `);
  if (!rows.length) throw new ShopError(404, "장바구니 항목을 찾을 수 없습니다.");
}

export async function clearCart(db: Db, owner: CartOwner): Promise<void> {
  const where = owner.userId
    ? sql`c.user_id = ${owner.userId}::uuid`
    : sql`c.guest_token = ${owner.guestToken ?? ""}`;
  await db.execute(sql`
    DELETE FROM shop_cart_items i USING shop_carts c WHERE i.cart_id = c.id AND ${where}
  `);
}

/**
 * 장바구니 보관 기간 (영카트 de_cart_keep_term · cart_item_clean) — 담은 지 days 일이 지난 상품을 뺀다.
 *
 * 기준은 영카트처럼 **담은 때**(created_at)다. 같은 상품을 다시 담으면 수량만 늘고 담은 때는 그대로라, 오래 묵은 상품은
 * 손님이 장바구니를 자주 열어도 빠진다 — 그 사이 가격 · 재고가 바뀌었을 상품을 다시 보고 담게 하는 것이 이 설정의 뜻이다.
 * 비어서 days 일 동안 아무도 쓰지 않은 **비회원** 장바구니는 행까지 지운다(토큰만 남은 행이 쌓인다).
 * 회원 장바구니 행은 회원마다 하나라 남긴다. 0 이면 아무것도 하지 않는다.
 */
export async function expireCarts(db: Db, days: number): Promise<{ items: number; carts: number }> {
  const d = Math.floor(Number(days));
  if (!Number.isFinite(d) || d <= 0) return { items: 0, carts: 0 };
  const { rows: items } = await db.execute(sql`
    DELETE FROM shop_cart_items WHERE created_at < now() - make_interval(days => ${d}) RETURNING id
  `);
  const { rows: carts } = await db.execute(sql`
    DELETE FROM shop_carts c
    WHERE c.user_id IS NULL AND c.updated_at < now() - make_interval(days => ${d})
      AND NOT EXISTS (SELECT 1 FROM shop_cart_items i WHERE i.cart_id = c.id)
    RETURNING id
  `);
  return { items: items.length, carts: carts.length };
}
