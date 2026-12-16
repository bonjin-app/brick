import { sql } from "drizzle-orm";
import { uuidv7 } from "uuidv7";
import type { PluginContext } from "@brick/plugin-sdk";
import { escapeHtml, siteDateParts } from "@brick/plugin-sdk";
import { ShopError, type Db } from "./types.js";
import { money, t } from "./i18n.js";
import type { PointsPort } from "./orders.js";
import { COUPON_CSS } from "./coupons-view.js";
import { couponTargetNameSql, couponTargetNote } from "./pricing.js";

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

/** 포인트 원장에서 쿠폰존 교환을 가리키는 표지 — 회원의 포인트 내역에 "쿠폰 교환" 으로 남는다 */
export const COUPON_ZONE_POINT_REF = "shop.coupon_zone";

/**
 * 쿠폰존 — 영카트의 `shop/couponzone.php`.
 *
 * 발급형 쿠폰은 운영자가 회원을 골라 지급하거나(발급 API) 생일에 자동으로 들어갈 뿐, **회원이 스스로 받을 길이
 * 없었다.** 영카트 운영자는 쿠폰존에 쿠폰을 걸어 두고 "로그인하고 받아 가세요"(무료) 또는 "포인트 500 으로
 * 바꾸세요"(교환) 로 가입 · 재방문을 끈다. 코드형 쿠폰을 공지에 적는 것으로는 대신할 수 없다 — 코드는 커뮤니티로
 * 퍼지고, 누가 받았는지 · 몇 장 나갔는지를 셀 수 없다.
 *
 * 받는 것 = 발급. 쿠폰존에 거는 쿠폰은 발급형이 된다(validateCoupon). 받은 쿠폰은 쿠폰함에 들어가고, 쓸 때의 조건
 * (기간 · 최소 주문금액 · 첫 구매 · 1인 한도)은 주문서가 그대로 본다 — 여기서는 "받을 수 있는가" 만 본다.
 */
export function registerCouponZone(
  ctx: PluginContext, db: Db, pointsPort: () => PointsPort | null,
): { zoneBlock: Parameters<PluginContext["registerBlock"]>[0] } {
  /** 지금 받을 수 있게 걸린 쿠폰 — 목록과 받기가 같은 조건을 쓴다 */
  const OPEN = sql`c.zone_listed = true AND c.is_active = true AND c.requires_issue = true
    AND (c.starts_at IS NULL OR c.starts_at <= now()) AND (c.ends_at IS NULL OR c.ends_at > now())`;

  async function listZone(userId: string | null) {
    const { rows } = await db.execute(sql`
      SELECT c.id, c.name, c.discount_type, c.discount_value, c.min_amount, c.max_discount, c.ends_at,
             c.zone_point, c.zone_limit, c.first_purchase_only, g.name AS grade_name, c.grade_id,
             c.target_type, ${couponTargetNameSql} AS target_name,
             (SELECT count(*) FROM shop_user_coupons uc WHERE uc.coupon_id = c.id) AS issued,
             ${userId ? sql`EXISTS (SELECT 1 FROM shop_user_coupons uc WHERE uc.coupon_id = c.id AND uc.user_id = ${userId}::uuid)` : sql`false`} AS claimed,
             ${userId ? sql`(c.grade_id IS NULL OR EXISTS (SELECT 1 FROM shop_user_grades ug WHERE ug.user_id = ${userId}::uuid AND ug.grade_id = c.grade_id))` : sql`c.grade_id IS NULL`} AS grade_ok
      FROM shop_coupons c LEFT JOIN shop_grades g ON g.id = c.grade_id
      WHERE ${OPEN}
      ORDER BY c.ends_at NULLS LAST, c.created_at DESC
      LIMIT 100
    `);
    return rows.map((r) => {
      const limit = r.zone_limit === null ? null : Number(r.zone_limit);
      return {
        id: String(r.id),
        name: String(r.name),
        discountType: String(r.discount_type),
        discountValue: Number(r.discount_value),
        minAmount: Number(r.min_amount ?? 0),
        maxDiscount: r.max_discount === null ? null : Number(r.max_discount),
        endsAt: r.ends_at as Date | null,
        point: Number(r.zone_point ?? 0),
        // 남은 수 — 한도가 없으면 null. 운영자가 발급 API 로 준 것도 같은 쿠폰이므로 함께 센다
        remaining: limit === null ? null : Math.max(0, limit - Number(r.issued)),
        firstPurchaseOnly: r.first_purchase_only === true,
        gradeName: r.grade_name ? String(r.grade_name) : null,
        target: couponTargetNote(r.target_type, r.target_name),
        claimed: r.claimed === true,
        gradeOk: r.grade_ok === true,
      };
    });
  }

  ctx.registerRoute("GET", "/coupon-zone", async (req) => ({ items: await listZone(req.user?.id ?? null) }));

  /**
   * 받기 — 쿠폰 행을 잠그고 그 안에서 다시 본다.
   *
   * 잠그지 않으면 남은 1장을 둘이 동시에 받는다(둘 다 "남은 수 1" 을 읽고 넣는다). 같은 회원의 두 번 누르기는
   * (coupon_id, user_id) 유일 색인이 막지만, 포인트가 먼저 빠져나간 뒤 넣기가 실패하면 포인트만 잃는다 — 그래서
   * 이미 받았는지를 **포인트를 빼기 전에** 보고, 빼기와 넣기를 한 트랜잭션에 둔다.
   */
  ctx.registerRoute("POST", "/coupon-zone/:id/claim", async (req) => {
    if (!req.user) throw new ShopError(401, "로그인이 필요합니다.");
    if (!UUID.test(req.params.id)) throw new ShopError(404, "받을 수 없는 쿠폰입니다.");
    const userId = req.user.id;
    const points = pointsPort();
    return db.transaction(async (tx) => {
      const { rows } = await tx.execute(sql`
        SELECT c.id, c.name, c.zone_point, c.zone_limit, c.grade_id FROM shop_coupons c
        WHERE c.id = ${req.params.id}::uuid AND ${OPEN}
        FOR UPDATE
      `);
      const c = rows[0];
      if (!c) throw new ShopError(404, "받을 수 없는 쿠폰입니다.");
      if (c.grade_id) {
        const { rows: g } = await tx.execute(sql`
          SELECT 1 FROM shop_user_grades WHERE user_id = ${userId}::uuid AND grade_id = ${String(c.grade_id)}::uuid
        `);
        if (!g.length) throw new ShopError(403, "회원 등급 전용 쿠폰입니다.");
      }
      const { rows: mine } = await tx.execute(sql`
        SELECT 1 FROM shop_user_coupons WHERE coupon_id = ${String(c.id)}::uuid AND user_id = ${userId}::uuid
      `);
      if (mine.length) throw new ShopError(409, "이미 받은 쿠폰입니다.");
      if (c.zone_limit !== null) {
        const { rows: n } = await tx.execute(sql`SELECT count(*) AS n FROM shop_user_coupons WHERE coupon_id = ${String(c.id)}::uuid`);
        if (Number(n[0]?.n ?? 0) >= Number(c.zone_limit)) throw new ShopError(409, "준비한 쿠폰이 모두 나갔습니다.");
      }
      const cost = Number(c.zone_point ?? 0);
      if (cost > 0) {
        if (!points) throw new ShopError(400, "포인트 기능이 활성화되지 않았습니다.");
        const ok = await points.spend(
          { userId, amount: cost, reason: `쿠폰 교환 (${String(c.name)})`, refType: COUPON_ZONE_POINT_REF, refId: String(c.id) },
          tx,
        );
        if (!ok) throw new ShopError(400, "포인트가 부족합니다.");
      }
      await tx.execute(sql`
        INSERT INTO shop_user_coupons (id, coupon_id, user_id) VALUES (${uuidv7()}, ${String(c.id)}::uuid, ${userId}::uuid)
      `);
      return { ok: true, spent: cost };
    });
  });

  const zoneBlock: Parameters<PluginContext["registerBlock"]>[0] = {
    name: "coupon-zone",
    displayName: "쿠폰존",
    render: async (_props, bctx) => {
      bctx.setSeo?.({ title: t("zone.title") });
      const items = await listZone(bctx.user?.id ?? null);
      const loggedIn = Boolean(bctx.user);
      const date = (d: Date) => {
        const p = siteDateParts(new Date(d));
        return `${p.year}.${p.month}.${p.day}`;
      };
      const cards = items.map((c) => {
        const amount = c.discountType === "percent" ? `${c.discountValue}%` : money(c.discountValue);
        const notes: string[] = [];
        if (c.target) notes.push(c.target);
        if (c.minAmount > 0) notes.push(t("coupons.minAmount", { amount: money(c.minAmount) }));
        if (c.maxDiscount) notes.push(t("coupons.maxDiscount", { amount: money(c.maxDiscount) }));
        if (c.endsAt) notes.push(t("coupons.until", { date: date(c.endsAt) }));
        if (c.firstPurchaseOnly) notes.push(t("zone.firstPurchase"));
        if (c.gradeName) notes.push(t("zone.gradeOnly", { grade: c.gradeName }));
        if (c.remaining !== null) notes.push(t("zone.remaining", { n: c.remaining }));
        const price = c.point > 0 ? t("zone.forPoint", { point: c.point.toLocaleString("en-US") }) : t("zone.free");
        // 단추 — 받았으면 쿠폰함으로, 못 받는 이유가 있으면 그 이유를. 누를 수 없는 단추만 두면 손님은 왜인지 모른다
        let action: string;
        if (c.claimed) action = `<a class="brick-zone-btn is-done" href="/shop/coupons">${escapeHtml(t("zone.claimed"))}</a>`;
        else if (!loggedIn) action = `<a class="brick-zone-btn" href="/login?next=${encodeURIComponent("/shop/coupon-zone")}">${escapeHtml(t("zone.login"))}</a>`;
        else if (c.remaining === 0) action = `<span class="brick-zone-btn is-off">${escapeHtml(t("zone.soldOut"))}</span>`;
        else if (!c.gradeOk) action = `<span class="brick-zone-btn is-off">${escapeHtml(t("zone.gradeLocked"))}</span>`;
        else action = `<button type="button" class="brick-zone-btn" data-zone-claim="${escapeHtml(c.id)}" data-point="${c.point}">${escapeHtml(c.point > 0 ? t("zone.exchange") : t("zone.claim"))}</button>`;
        return `  <div class="brick-coupon brick-zone-item">
    <span class="brick-coupon-amount">${escapeHtml(amount)}</span>
    <span class="brick-coupon-body"><strong>${escapeHtml(c.name)}</strong><span>${escapeHtml([price, ...notes].join(" · "))}</span></span>
    ${action}
  </div>`;
      });
      const body = cards.length
        ? `<div class="brick-coupon-list">\n${cards.join("\n")}\n</div>`
        : `<p class="brick-shop-empty">${escapeHtml(t("zone.empty"))}</p>`;
      return `<div class="brick-coupons brick-zone" id="brick-zone">
  <p class="brick-zone-lead">${escapeHtml(t("zone.lead"))}</p>
${body}
</div>${COUPON_CSS}${ZONE_CSS}${zoneScript()}`;
    },
  };
  ctx.registerBlock(zoneBlock);
  // 쿠폰존은 회원 메뉴가 아니라 쇼핑몰 안내 자리다 — 받기 전에는 "내 것" 이 아니다
  ctx.registerScreen({ path: "shop/coupon-zone", title: "쿠폰존", block: "coupon-zone" });
  return { zoneBlock };
}

const zoneScript = () => `<script>
(function () {
  var root = document.getElementById('brick-zone');
  if (!root) return;
  var MSG = ${JSON.stringify({ confirm: t("zone.confirmPoint", { point: "__P__" }), done: t("zone.claimed"), fail: t("zone.fail") })};
  root.addEventListener('click', function (e) {
    var btn = e.target.closest('[data-zone-claim]');
    if (!btn || btn.disabled) return;
    var point = Number(btn.dataset.point || 0);
    // 포인트가 나가는 교환은 한 번 묻는다 — 되돌릴 수 없다
    if (point > 0 && !window.confirm(MSG.confirm.replace('__P__', point.toLocaleString('en-US')))) return;
    btn.disabled = true;
    fetch('/api/plugins/brick-shop/coupon-zone/' + encodeURIComponent(btn.dataset.zoneClaim) + '/claim', {
      method: 'POST', headers: { 'content-type': 'application/json' }, body: '{}',
    }).then(function (r) {
      return r.json().catch(function () { return {}; }).then(function (d) { return { ok: r.ok, d: d }; });
    }).then(function (res) {
      if (!res.ok) { btn.disabled = false; window.alert((res.d && res.d.message) || MSG.fail); return; }
      var a = document.createElement('a');
      a.className = 'brick-zone-btn is-done'; a.href = '/shop/coupons'; a.textContent = MSG.done;
      btn.replaceWith(a);
    }).catch(function () { btn.disabled = false; window.alert(MSG.fail); });
  });
})();
</script>`;

const ZONE_CSS = `<style>
.brick-zone-lead{margin:0 0 14px;color:var(--color-muted, #6c6c7a);font-size:14px}
.brick-zone-btn{flex:none;padding:8px 14px;border-radius:var(--radius, 8px);font-size:13.5px;font-weight:700;white-space:nowrap;
  border:1px solid var(--color-primary, #d0402c);background:var(--color-primary, #d0402c);color:var(--color-on-primary, #ffffff);cursor:pointer;text-decoration:none}
.brick-zone-btn:hover{filter:brightness(1.05);color:var(--color-on-primary, #ffffff)}
.brick-zone-btn.is-done{background:transparent;color:var(--color-primary, #d0402c)}
.brick-zone-btn.is-done:hover{color:var(--color-primary, #d0402c)}
.brick-zone-btn.is-off{background:transparent;border-color:var(--color-line, #e4e4ea);color:var(--color-muted, #6c6c7a);cursor:default}
@media (max-width:560px){.brick-zone-item{flex-wrap:wrap}.brick-zone-item .brick-zone-btn{width:100%;text-align:center}}
</style>`;
