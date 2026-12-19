import type { PluginContext } from "@brick/plugin-sdk";
import { escapeHtml } from "@brick/plugin-sdk";
import { moneyFnScript } from "./i18n.js";
import { gatewayScripts } from "./pay-client.js";
import { addressSearchField, addressSearchScript, ADDRESS_SEARCH_CSS } from "./address-search.js";
import type { ShopSettings } from "./types.js";
import { hopeDateWindow } from "./hope-date.js";

/**
 * 주문서(체크아웃) 화면 — <상점 페이지>/checkout 으로 라우팅된다.
 *
 * 장바구니의 "주문하기"가 여기로 오는데 이 화면이 없었다 — **UI 로는
 * 주문을 완료할 수 없는 쇼핑몰**이었다 (주문 API 는 처음부터 있었다).
 *
 * 서버는 골격(폼)만 그린다. 카트 내용·합계는 클라이언트가 guestToken
 * (localStorage)과 함께 불러온다 — 비회원 카트는 서버 렌더가 알 수 없고,
 * 로그인 카트도 사용자별 내용이라 캐시에 실으면 안 된다 (ADR-30 과
 * 같은 패턴: 골격은 렌더, 사적 내용은 인증 API).
 *
 * 결제 수단은 무통장 입금이다 — 설치 직후 PG 계약 없이도 팔 수 있는
 * 기본 경로. 주문이 생기면 응답의 입금 계좌를 완료 화면에 보여준다.
 */
export function registerCheckoutView(
  ctx: PluginContext,
  t: (k: string, p?: Record<string, string | number>) => string,
  settings: () => Promise<ShopSettings>,
) {
  const field = (label: string, inner: string) =>
    `<label class="brick-field">${escapeHtml(label)}${inner}</label>`;

  const checkoutBlock: Parameters<PluginContext["registerBlock"]>[0] = {
    name: "checkout",
    displayName: "주문서",
    render: async (_props, blockCtx) => {
      // 주소 검색은 운영자가 끌 수 있다 (제3자 스크립트를 두지 않으려는 가게)
      const shop = await settings();
      const addrSearch = shop.addressSearch !== false;
      // 희망배송일 — 쓰는 가게만. 달력의 범위는 서버가 주문할 때 다시 보는 것과 같은 계산이다(hope-date.ts)
      const hope = shop.hopeDateUse ? hopeDateWindow(shop) : null;
      const path = String(blockCtx?.path ?? "").replace(/^\/+|\/+$/g, "");
      const tail = String(blockCtx?.pathTail ?? "").replace(/^\/+|\/+$/g, "");
      const base = tail && path.endsWith(tail)
        ? `/${path.slice(0, path.length - tail.length).replace(/\/+$/g, "")}`
        : `/${path || "shop"}`;

      return `
<div class="brick-checkout" id="brick-checkout" data-shop-base="${escapeHtml(base)}" data-user="${blockCtx?.user ? "1" : "0"}">
  <section class="brick-co-summary">
    <h2>${escapeHtml(t("checkout.summary"))}</h2>
    <div id="brick-co-items"><p class="brick-shop-empty">${escapeHtml(t("checkout.loading"))}</p></div>
  </section>

  <form class="brick-co-form" id="brick-co-form" hidden>
    <h2>${escapeHtml(t("checkout.orderer"))}</h2>
    ${field(t("checkout.name"), '<input type="text" name="ordererName" autocomplete="name" required maxlength="50" />')}
    ${field(t("checkout.phone"), '<input type="tel" name="ordererPhone" autocomplete="tel" inputmode="tel" required maxlength="20" placeholder="010-0000-0000" />')}
    ${field(t("checkout.email"), '<input name="ordererEmail" type="email" maxlength="255" autocomplete="email" />')}

    <h2>${escapeHtml(t("checkout.shippingTo"))}</h2>
    ${/*
       저장된 배송지 — 회원일 때만, 있을 때만 그린다.
       서버 렌더는 자리만 두고 내용은 인증 API 가 채운다(ADR-30: 사적 내용은 캐시에 실리지 않는다).
     */ ""}
    <div class="brick-co-addrs" id="brick-co-addrs" hidden></div>
    <div class="brick-co-addr">
      ${/*
         우편번호의 이름표는 한 줄 위에 따로 — 칸과 [주소 검색] 단추가 같은 줄에 서야 단추가 칸의 높이를
         그대로 따른다(테마마다 입력칸 높이가 다르다). 이름표 안에 칸을 넣으면 이름표의 바깥 여백까지
         줄 높이에 들어가 단추가 칸보다 18px 아래로 내려앉았다.
       */ ""}
      <label class="brick-co-postcode-label" for="brick-co-postcode">${escapeHtml(t("checkout.postcode"))}</label>
      <input id="brick-co-postcode" class="brick-co-postcode" type="text" name="postcode" autocomplete="postal-code" inputmode="numeric" required maxlength="10" />
      ${addrSearch ? addressSearchField() : ""}
      ${field(t("checkout.address1"), '<input type="text" name="address1" autocomplete="street-address" required maxlength="200" />')}
    </div>
    ${field(t("checkout.address2"), '<input type="text" name="address2" autocomplete="address-line2" maxlength="200" />')}
    ${field(t("checkout.memo"), '<input name="deliveryMemo" maxlength="200" />')}
    ${hope ? field(t("checkout.hopeDate"),
      `<input type="date" name="hopeDate" required min="${hope.min}" max="${hope.max}" aria-describedby="brick-co-hope-help" />` +
      `<small id="brick-co-hope-help" class="brick-co-hope-help">${escapeHtml(t("checkout.hopeDateHelp", { min: hope.min, max: hope.max }))}</small>`) : ""}
    ${/* 다음 주문부터 다시 적지 않게 — 회원일 때만 보인다 */ ""}
    <label class="brick-co-save-addr" id="brick-co-save-addr" hidden>
      <input type="checkbox" name="saveAddress" checked /> ${escapeHtml(t("checkout.saveAddress"))}
    </label>
    ${field(t("checkout.coupon"), '<input type="text" name="couponCode" maxlength="40" autocomplete="off" />')}
    ${/*
       포인트 사용 — 쓸 수 있을 때만 보인다(로그인·플러그인 활성·잔액 > 0).
       서버는 처음부터 받을 수 있었는데 화면이 없어서 회원이 한 점도 못 썼다.
     */ ""}
    <label class="brick-field" id="brick-co-points-row" hidden>${escapeHtml(t("checkout.points"))}
      <span class="brick-co-points">
        <input type="number" name="pointUsed" min="0" step="1" value="0" inputmode="numeric" />
        <button type="button" id="brick-co-points-all">${escapeHtml(t("checkout.pointsUseAll"))}</button>
      </span>
      <small id="brick-co-points-hint"></small>
    </label>

    <h2>${escapeHtml(t("checkout.payment"))}</h2>
    ${/*
       결제수단은 **서버가 등록된 게이트웨이로 정한다.** 예전에는 이 자리에
       "무통장입금" 이 글자로 박혀 있었다 — PG 플러그인을 깔고 키를 넣어도
       손님은 카드를 고를 수 없었고, /payment-methods 는 아무도 부르지 않는
       라우트로 남아 있었다.
     */ ""}
    <fieldset class="brick-co-pay" id="brick-co-methods">
      <legend class="brick-co-pay-legend">${escapeHtml(t("checkout.payment"))}</legend>
      <p class="brick-co-pay-loading">${escapeHtml(t("checkout.loading"))}</p>
    </fieldset>

    ${/*
       결제 전 확인 — 전자상거래법 제8조(전자적 대금지급의 확인 절차)와 개인정보보호법 제15조.
       회원은 가입할 때 개인정보 수집에 동의했지만, **비회원 주문은 여기서 처음 이름·연락처·주소를 받는다** —
       무엇을 왜 언제까지 갖는지 알리고 동의를 받아야 한다(보유 기간은 전자상거래법 제6조의 5년).
       required 라 동의하지 않으면 브라우저가 제출을 막는다.
     */ ""}
    <div class="brick-co-agree">
      ${blockCtx?.user ? "" : `<details class="brick-co-privacy">
        <summary>${escapeHtml(t("checkout.privacyTitle"))}</summary>
        <dl>
          <dt>${escapeHtml(t("checkout.privacyItemsLabel"))}</dt><dd>${escapeHtml(t("checkout.privacyItems"))}</dd>
          <dt>${escapeHtml(t("checkout.privacyPurposeLabel"))}</dt><dd>${escapeHtml(t("checkout.privacyPurpose"))}</dd>
          <dt>${escapeHtml(t("checkout.privacyKeepLabel"))}</dt><dd>${escapeHtml(t("checkout.privacyKeep"))}</dd>
        </dl>
        <p>${escapeHtml(t("checkout.privacyRefuse"))}</p>
      </details>
      <label class="brick-co-check"><input type="checkbox" name="agreePrivacy" required /> ${escapeHtml(t("checkout.agreePrivacy"))}</label>`}
      <label class="brick-co-check"><input type="checkbox" name="agreeOrder" required /> ${escapeHtml(t("checkout.agreeOrder"))}</label>
    </div>
    <button type="submit" class="brick-primary brick-co-submit">${escapeHtml(t("checkout.submit"))}</button>
    ${/*
       진행 안내와 오류가 같은 자리를 쓴다. 오류는 즉시 읽혀야 하므로 alert 다 —
       status(polite)는 스크린리더가 하던 말을 끝낸 뒤에야 읽는다.
     */ ""}
    <p class="brick-buy-msg" role="alert"></p>
  </form>

  <section class="brick-co-done" id="brick-co-done" hidden>
    <h2>${escapeHtml(t("checkout.doneTitle"))}</h2>
    <dl>
      <dt>${escapeHtml(t("checkout.orderNo"))}</dt><dd id="brick-co-no"></dd>
      <dt>${escapeHtml(t("checkout.total"))}</dt><dd id="brick-co-total"></dd>
      <dt id="brick-co-bank-label" hidden>${escapeHtml(t("checkout.bankAccount"))}</dt><dd id="brick-co-bank" hidden></dd>
    </dl>
    <p class="brick-co-guest" id="brick-co-guest" hidden>${escapeHtml(t("checkout.guestHint"))}</p>
    <p>
      <a class="brick-primary brick-co-back" id="brick-co-view" href="${escapeHtml(base)}/orders">${escapeHtml(t("orders.viewOrder"))}</a>
      <a class="brick-co-back" href="${escapeHtml(base)}">${escapeHtml(t("checkout.goShop"))}</a>
    </p>
  </section>
</div>
${await gatewayScripts()}${checkoutScript(t)}${addrSearch ? addressSearchScript() + ADDRESS_SEARCH_CSS : ""}
<style>
${/*
   넓은 화면에서는 두 칸 — 왼쪽은 적는 칸, 오른쪽은 주문 상품과 합계(내리는 동안 붙어 있다).
   한 칸 640px 에 두었더니 화면 오른쪽 절반이 비었고, 주소를 적는 동안 얼마를 내는지 보이지 않았다.
   붙는 자리는 테마가 머리에 붙여 둔 카테고리 띠 아래(--brick-sticky-top) — top:16px 이면 띠 밑에 깔린다.
 */ ""}
.brick-checkout { max-width: 1080px; }
@media (min-width: 960px) {
  .brick-checkout { display: grid; grid-template-columns: minmax(0, 1fr) 380px; gap: 48px; align-items: start; }
  .brick-co-form { grid-column: 1; grid-row: 1; }
  .brick-co-summary { grid-column: 2; grid-row: 1; position: sticky; top: calc(var(--brick-sticky-top, 0px) + 16px); transition: top .2s ease; padding: 22px 22px 18px; border: 1px solid var(--color-line, #e7e7ec); border-radius: var(--radius-lg, 12px); background: var(--color-bg, #fff); }
  .brick-co-summary h2 { margin-top: 0; }
  .brick-co-done { grid-column: 1 / -1; }
}
.brick-co-item { display: flex; align-items: center; gap: 12px; }
.brick-co-item img, .brick-co-noimg { flex: none; width: 52px; height: 52px; border-radius: var(--radius, 8px); object-fit: cover; background: var(--color-bg-soft, #f7f7f9); border: 1px solid var(--color-line, #e7e7ec); }
.brick-co-item small { display: block; color: var(--color-muted, #71717d); font-size: 12.5px; margin-top: 2px; }
.brick-co-shipchoice { display: flex; align-items: center; flex-wrap: wrap; gap: 6px; margin-top: 6px; font-size: 13px; color: var(--color-text-soft, #45454f); }
.brick-co-shipchoice select { min-height: 36px; font-size: 14px; }
.brick-co-hope-help { display: block; margin-top: 4px; font-size: 12.5px; color: var(--color-muted, #71717d); }
.brick-co-agree { margin-top: 22px; padding: 14px 16px; border: 1px solid var(--color-line, #e7e7ec); border-radius: var(--radius-lg, 10px); background: var(--color-bg-soft, #f7f7f9); }
.brick-co-check { display: flex; align-items: flex-start; gap: 9px; min-height: 40px; padding: 6px 0; font-size: 15px; cursor: pointer; }
.brick-co-check input { margin-top: 3px; flex: none; }
.brick-co-privacy { font-size: 13px; color: var(--color-text-soft, #45454f); }
/* 펼침 표시(▸)를 남긴다 — display:flex 로 두면 표시가 사라져 누를 수 있는 줄로 보이지 않았다 */
.brick-co-privacy summary { cursor: pointer; display: list-item; padding: 6px 0; font-weight: 600; }
.brick-co-privacy dl { display: grid; grid-template-columns: 90px 1fr; gap: 4px 10px; margin: 6px 0; }
.brick-co-privacy dd { margin: 0; }
.brick-co-privacy p { margin: 4px 0 8px; }
.brick-checkout h2 { font-size: 19px; margin: 28px 0 10px; }
.brick-co-summary table { width: 100%; border-collapse: collapse; font-size: 15.5px; }
.brick-co-summary td { padding: 8px 4px; border-bottom: 1px solid var(--color-line, #e7e7ec); }
.brick-co-summary td:last-child { text-align: right; white-space: nowrap; }
.brick-co-totals { margin: 10px 0 0; font-size: 15.5px; }
.brick-co-totals div { display: flex; justify-content: space-between; padding: 3px 0; }
.brick-co-totals .brick-grand { font-weight: 700; font-size: 16px; border-top: 1px solid var(--color-line, #e7e7ec); padding-top: 8px; margin-top: 6px; }
.brick-co-form .brick-field { display: block; margin-top: 14px; font-size: 14.5px; color: var(--color-text-soft, #45454f); }
/* 16px — 그보다 작으면 iOS 사파리가 칸을 누를 때 화면을 확대한다 */
.brick-co-form .brick-field input, .brick-co-form .brick-co-postcode { display: block; width: 100%; margin-top: 6px; font-size: 16px; }
/* 문제가 있는 칸은 눈으로도 보여야 한다 — aria-invalid 만으로는 스크린리더에만 전해진다 */
.brick-co-form [aria-invalid="true"] { border-color: var(--color-danger, #c8322f); outline: 2px solid var(--color-danger, #c8322f); outline-offset: 1px; }
.brick-co-form .brick-buy-msg.is-error { color: var(--color-danger, #c8322f); font-weight: 600; }
${/*
   우편번호 이름표 / 칸 | 검색 단추 / 안내 / 주소(한 줄 전체). 검색 단추가 격자 한 칸을 통째로 차지해
   높이 100px·폭 500px 짜리 상자로 부풀었다 — 단추는 칸의 높이를 따른다.
   이 설명은 CSS 주석이 아니라 코드 주석이다: CSS 주석은 손님 화면에 그대로 실려 나가고, 검색을 끈
   가게의 주문서에 "주소 검색" 이라는 글자가 남았다(스모크가 잡았다).
 */ ""}
.brick-co-addr { display: grid; grid-template-columns: 160px auto 1fr; gap: 6px 10px; margin-top: 12px; }
.brick-co-postcode-label { grid-column: 1 / -1; font-size: 14.5px; color: var(--color-text-soft, #45454f); }
.brick-co-form .brick-co-postcode { grid-column: 1; width: 100%; margin: 0; }
.brick-co-addr .brick-addr-btn { grid-column: 2; align-self: stretch; justify-self: start; min-height: 44px; height: auto; margin: 0; padding: 0 18px; white-space: nowrap; }
.brick-co-addr .brick-addr-msg { grid-column: 1 / -1; margin: 0; }
.brick-co-addr .brick-addr-msg:empty { display: none; }
.brick-co-addr > .brick-field { grid-column: 1 / -1; margin-bottom: 0; }
.brick-co-pay { background: var(--color-bg-soft, #f7f7f9); border: 1px solid var(--color-line, #e7e7ec); border-radius:var(--radius-lg, 10px); padding: 12px 14px; margin: 0; }
/* 제목(h2)이 바로 위에 있으므로 legend 는 스크린리더에만 남긴다 */
.brick-co-pay-legend { position: absolute; width: 1px; height: 1px; overflow: hidden; clip-path: inset(50%); white-space: nowrap; }
/* 44px — 폰에서 누르는 자리다 */
.brick-co-pay-opt { display: flex; align-items: center; gap: 9px; min-height: 44px; cursor: pointer; font-size: 14.5px; }
.brick-co-pay-opt + .brick-co-pay-opt { border-top: 1px solid var(--color-line, #e7e7ec); }
.brick-co-pay-one { margin: 0; font-size: 14.5px; }
.brick-co-pay-hint, .brick-co-pay-hints { display: block; margin-top: 4px; color: var(--color-text-soft, #45454f); font-size: 12.5px; }
.brick-co-pay-loading { margin: 0; color: var(--color-muted, #6c6c7a); font-size: 13px; }
.brick-co-return { font-size: 15px; margin: 0 0 10px; }
.brick-co-return.is-error { color: var(--color-danger, #c8322f); font-weight: 600; }
.brick-co-points { display: flex; gap: 8px; align-items: center; }
.brick-co-points input { flex: 1; }
#brick-co-points-hint { display: block; margin-top: 4px; font-size: 12.5px; color: var(--color-muted, #71717d); }
.brick-co-submit { width: 100%; padding: 14px; margin-top: 18px; font-size: 15px; }
.brick-co-addrs { margin: 4px 0 8px; }
.brick-co-addr-opt { display: flex; align-items: flex-start; gap: 9px; min-height: 44px; padding: 8px 0; cursor: pointer; font-size: 14px; }
.brick-co-addr-opt + .brick-co-addr-opt { border-top: 1px solid var(--color-line, #e7e7ec); }
.brick-co-addr-opt input { margin-top: 3px; }
.brick-co-addr-sub { display: block; color: var(--color-text-soft, #45454f); font-size: 13px; }
.brick-co-addr-manage { font-size: 12.5px; margin: 6px 0 0; }
.brick-co-save-addr { display: flex; align-items: center; gap: 8px; margin-top: 12px; font-size: 13.5px; min-height: 40px; }
.brick-co-done dl { display: grid; grid-template-columns: 110px 1fr; gap: 6px 12px; }
.brick-co-done dt { color: var(--color-muted, #71717d); }
.brick-co-done dd { margin: 0; font-weight: 600; }
.brick-co-back { display: inline-block; padding: 10px 18px; border-radius:var(--radius, 8px); text-decoration: none; }
@media (max-width: 560px) {
  .brick-co-addr { grid-template-columns: minmax(0, 1fr) auto; }
  .brick-co-form .brick-co-postcode { grid-column: 1; }
  .brick-co-addr .brick-addr-btn { grid-column: 2; }
}
</style>`;
    },
  };
  ctx.registerBlock(checkoutBlock);
  return checkoutBlock;
}

/** 주문서 클라이언트 — 카트 로드·합계·주문 제출·완료 표시 */
const checkoutScript = (t: (k: string) => string) => `
<script>
(function(){
  var root = document.getElementById('brick-checkout');
  if (!root) return;
  var guest = localStorage.getItem('brick_shop_guest');
  var qs = guest ? ('?guest=' + encodeURIComponent(guest)) : '';
  var itemsBox = document.getElementById('brick-co-items');
  var form = document.getElementById('brick-co-form');
  var msg = form.querySelector('.brick-buy-msg');
  ${moneyFnScript("fmt")}
  function esc(s){ return String(s == null ? '' : s).replace(/[&<>"']/g, function(c){
    return {'&':'&amp;','<':'&lt;','>':'&gt;','"':'&quot;',"'":'&#39;'}[c]; }); }

  /**
   * 합계 — 장바구니 응답과 견적 응답이 같은 모양이라 한 함수가 둘 다 그린다.
   *
   * 지역 추가 배송비는 **우편번호를 받은 뒤에만** 알 수 있으므로 처음에는 없고,
   * 주소를 입력하면 나타난다. 줄로 보여줘야 한다 — 총액만 조용히 늘면 손님은
   * 무엇이 붙었는지 모른 채 주문하거나 그 자리에서 이탈한다.
   */
  function totalsHtml(d){
    return '<div class="brick-co-totals">' +
      '<div><span>' + ${JSON.stringify(t("checkout.subtotal"))} + '</span><span>' + fmt(d.subtotal) + '</span></div>' +
      (d.discount ? '<div><span>' + ${JSON.stringify(t("checkout.discount"))} + '</span><span>-' + fmt(d.discount) + '</span></div>' : '') +
      '<div><span>' + ${JSON.stringify(t("checkout.shippingFee"))} + '</span><span>' +
        (d.shippingFee ? fmt(d.shippingFee) : ${JSON.stringify(t("checkout.free"))}) + '</span></div>' +
      // 착불 — 합계에 들지 않는다. 주문하기 전에 "받을 때 낸다" 를 보여야 한다(전자상거래법: 배송비를 알리고 판다)
      (Number(d.codShippingFee) > 0 ? '<div class="brick-co-cod"><span>' + ${JSON.stringify(t("cart.codShipping"))} + '</span><span>' +
        ${JSON.stringify(t("cart.codOnDelivery"))}.replace('{amount}', fmt(d.codShippingFee)) + '</span></div>' : '') +
      (d.zoneFee ? '<div><span>' + ${JSON.stringify(t("checkout.zoneFee"))} +
        (d.zoneName ? ' (' + esc(d.zoneName) + ')' : '') + '</span><span>' + fmt(d.zoneFee) + '</span></div>' : '') +
      '<div class="brick-grand"><span>' + ${JSON.stringify(t("checkout.total"))} + '</span><span>' + fmt(d.total) + '</span></div>' +
      '</div>';
  }

  /* PG 에서 돌아온 길이면 장바구니를 다시 그리지 않는다 — 함수 선언은 호이스팅된다 */
  var returning = finishReturn();

  if (!returning) fetch('/api/plugins/brick-shop/cart' + qs)
    .then(function(r){ return r.json(); })
    .then(function(d){
      if (!d.items || !d.items.length) {
        itemsBox.innerHTML = '<p class="brick-shop-empty">' + ${JSON.stringify(t("checkout.emptyCart"))} +
          ' <a href="' + root.dataset.shopBase + '">' + ${JSON.stringify(t("checkout.goShop"))} + '</a></p>';
        return;
      }
      // 사진 — 무엇을 사는지 이름을 읽지 않고도 보이게 (사이트 안 경로나 http(s) 만)
      function thumb(u){
        u = String(u || '');
        // 브라우저의 해석으로 판단한다 — 문자열 규칙은 "/\\evil" 같은 주소를 잘못 읽는다. http(s) 만 그린다
        var ok = false; try { ok = /^https?:$/.test(new URL(u, location.href).protocol); } catch (e) { ok = false; }
        return ok ? '<img src="' + esc(u) + '" alt="" width="52" height="52" loading="lazy" />' : '<span class="brick-co-noimg" aria-hidden="true"></span>';
      }
      /*
       * 배송비 결제를 손님이 고르는 상품 (영카트 it_sc_method 2 "사용자선택") — 상품마다 한 번, 금액을 보며 고른다.
       * 영카트는 상품 화면에 고르는 칸을 두지만 장바구니에 담을 때 그 값을 읽지 않아 늘 선불이었다.
       * 고르면 견적을 다시 받아 결제 금액과 "받을 때 N원" 이 함께 바뀐다 — 주문할 때도 같은 값을 보낸다.
       */
      var choiceSeen = {};
      function shipChoice(it){
        if (!it.shippingChoice || it.supply || choiceSeen[it.productId]) return '';
        choiceSeen[it.productId] = 1;
        return '<label class="brick-co-shipchoice">' + ${JSON.stringify(t("checkout.shippingPay"))} +
          ' <select data-cod-pid="' + esc(it.productId) + '">' +
          '<option value="">' + ${JSON.stringify(t("checkout.payNow"))} + '</option>' +
          '<option value="cod">' + ${JSON.stringify(t("checkout.payOnDelivery"))} + '</option></select></label>';
      }
      var rows = d.items.map(function(it){
        return '<tr><td><span class="brick-co-item">' + thumb(it.imageUrl) + '<span>' + esc(it.productName) +
               '<small>' + (it.supply ? ${JSON.stringify(t("cart.supply"))} + ' · ' : '') + (it.optionName ? esc(it.optionName) + ' · ' : '') + ${JSON.stringify(t("checkout.qtyN"))}.replace('{n}', it.quantity) + '</small>' +
               shipChoice(it) + '</span></span></td>' +
               '<td>' + fmt(it.lineTotal) + '</td></tr>';
      }).join('');
      itemsBox.innerHTML = '<table><tbody>' + rows + '</tbody></table>' + totalsHtml(d);
      form.hidden = false;
      setupPoints(d);
      setupAddresses();
    })
    .catch(function(){ itemsBox.innerHTML = '<p class="brick-shop-empty">' + ${JSON.stringify(t("checkout.fail"))} + '</p>'; });

  /*
   * 결제수단 — 서버가 "지금 쓸 수 있는" 것만 준다(키를 넣지 않은 PG 는 빠진다).
   * 하나뿐이면 고르게 하지 않고 그것만 알려 준다 — 선택지가 하나인 라디오는
   * 누를 것이 없는데 자리만 차지한다.
   */
  var methodsBox = document.getElementById('brick-co-methods');
  var methods = [];
  var chosen = 'bank_transfer';

  /*
   * PG 에서 돌아왔다 — 승인을 마친다.
   *
   * 주소의 brickPay 가 어느 수단이었는지 알려 준다. PG 마다 돌려주는 칸 이름이
   * 다르므로(토스는 paymentKey), 번역은 그 플러그인의 readReturn 이 한다.
   * 우리는 주문번호와 거래 키만 들고 /payments/confirm 으로 간다 — 금액 검증은
   * 서버가 PG 에 직접 물어서 한다(화면이 보낸 금액은 신뢰하지 않는다).
   */
  function finishReturn(){
    var q = new URLSearchParams(location.search);
    var provider = q.get('brickPay');
    var orderNo = q.get('orderNo');
    if (!provider || !orderNo) return false;
    var pay = (window.brickPay || {})[provider];
    var got = pay && typeof pay.readReturn === 'function' ? pay.readReturn(q) : null;
    form.hidden = true;
    var summary = document.querySelector('.brick-co-summary');
    if (summary) summary.hidden = false;
    /*
     * 안내는 **주문 요약 자리**에 쓴다. 폼 안의 msg 를 쓰면 안 된다 —
     * 돌아온 길에서는 장바구니를 다시 그리지 않으므로 폼이 비어 있고,
     * 거기에 글자만 띄우면 손님은 빈 주문서를 마주한다.
     * 주문은 이미 만들어져 있으므로 그 주문으로 가는 길을 함께 준다.
     */
    function notice(text, isError){
      itemsBox.innerHTML = '<p class="brick-co-return' + (isError ? ' is-error' : '') + '">' + esc(text) + '</p>' +
        '<p><a class="brick-co-back" href="' + root.dataset.shopBase + '/orders/' + encodeURIComponent(orderNo) + '">' +
        ${JSON.stringify(t("orders.viewOrder"))} + '</a></p>';
    }
    if (!got) {
      // 손님이 PG 화면에서 취소했거나 실패했다 — 주문은 결제대기로 남는다
      notice(${JSON.stringify(t("checkout.payCancelled"))}, true);
      return true;
    }
    notice(${JSON.stringify(t("checkout.payConfirming"))}, false);
    fetch('/api/plugins/brick-shop/payments/confirm', {
      method: 'POST', headers: {'content-type':'application/json'},
      body: JSON.stringify({ orderNo: orderNo, provider: provider, providerTid: got.providerTid, amount: got.amount })
    }).then(function(r){ return r.json().then(function(d){ return {ok:r.ok, d:d}; }); })
      .then(function(res){
        if (!res.ok) {
          notice(res.d.message || ${JSON.stringify(t("checkout.payFail"))}, true);
          return;
        }
        if (summary) summary.hidden = true;   // 완료 화면이 떴으면 진행 안내는 치운다
        document.getElementById('brick-co-no').textContent = orderNo;
        if (res.d.amount != null) document.getElementById('brick-co-total').textContent = fmt(res.d.amount);
        if (res.d.virtualAccount) {
          document.getElementById('brick-co-bank-label').hidden = false;
          var vaBox = document.getElementById('brick-co-bank');
          vaBox.hidden = false;
          vaBox.textContent = res.d.virtualAccount.text + (res.d.virtualAccount.expiresAt
            ? ' — ' + ${JSON.stringify(t("checkout.vaDue"))}.replace('{date}', res.d.virtualAccount.expiresAt) : '');
        }
        var view = document.getElementById('brick-co-view');
        if (view) view.href = root.dataset.shopBase + '/orders/' + encodeURIComponent(orderNo);
        document.getElementById('brick-co-done').hidden = false;
        window.scrollTo(0, 0);
      })
      .catch(function(){ notice(${JSON.stringify(t("checkout.payFail"))}, true); });
    return true;
  }

  function drawMethods(list, bankAccount){
    methods = list;
    if (!list.length) { methodsBox.hidden = true; return; }
    chosen = list[0].provider;
    var hint = function(p){
      return p === 'bank_transfer'
        ? '<small class="brick-co-pay-hint">' + ${JSON.stringify(t("checkout.bankHint"))} + '</small>'
        : '';
    };
    if (list.length === 1) {
      methodsBox.innerHTML = '<p class="brick-co-pay-one"><strong>' + esc(list[0].displayName) + '</strong></p>' + hint(list[0].provider);
      return;
    }
    methodsBox.innerHTML = list.map(function(m, i){
      return '<label class="brick-co-pay-opt">' +
        '<input type="radio" name="paymentMethod" value="' + esc(m.provider) + '"' + (i === 0 ? ' checked' : '') + ' /> ' +
        '<span>' + esc(m.displayName) + '</span></label>';
    }).join('') + '<div class="brick-co-pay-hints"></div>';
    var hints = methodsBox.querySelector('.brick-co-pay-hints');
    var sync = function(){
      var el = methodsBox.querySelector('input[name=paymentMethod]:checked');
      chosen = el ? el.value : list[0].provider;
      hints.innerHTML = hint(chosen);
    };
    methodsBox.addEventListener('change', sync);
    sync();
  }

  fetch('/api/plugins/brick-shop/payment-methods')
    .then(function(r){ return r.json(); })
    .then(function(d){ drawMethods(d.methods || [], d.bankAccount); })
    .catch(function(){
      // 목록을 못 받으면 기본 경로(무통장입금)로 둔다 — 주문 자체는 막지 않는다
      methodsBox.innerHTML = '<p class="brick-co-pay-one"><strong>' + ${JSON.stringify(t("checkout.bank"))} + '</strong></p>' +
        '<small class="brick-co-pay-hint">' + ${JSON.stringify(t("checkout.bankHint"))} + '</small>';
    });

  /*
   * 포인트 칸을 켜고, 값이 바뀌면 합계를 다시 받는다.
   *
   * 합계를 화면에서 빼서 계산하지 않는다 — 상한(배송비는 포인트로 못 낸다),
   * 등급 할인, 쿠폰이 서로 얽혀 있어서 같은 규칙을 두 곳에 두면 갈라진다.
   * 서버의 견적을 그대로 쓴다.
   */
  /*
   * 합계를 다시 받는 일은 **포인트와 무관하게** 필요하다.
   *
   * 예전에는 requote 가 포인트 설정 안에 있어서, 포인트 플러그인이 꺼진 사이트에서는
   * 아예 다시 계산하지 않았다 — 우편번호를 넣어도 지역 추가 배송비가 화면에
   * 나타나지 않는다.
   */
  var cartData = null;
  var maxUsable = 0;
  var requoteTimer = null;

  /** 배송비를 받을 때 내기로 고른 상품 — 견적과 주문이 같은 값을 보낸다 */
  function codChoice(){
    return Array.prototype.filter.call(itemsBox.querySelectorAll('select[data-cod-pid]'), function(el){ return el.value === 'cod'; })
      .map(function(el){ return el.getAttribute('data-cod-pid'); });
  }
  itemsBox.addEventListener('change', function(e){
    if (e.target && e.target.matches && e.target.matches('select[data-cod-pid]')) requote();
  });

  function requote(){
    if (!cartData) return;
    var pointInput = form.querySelector('input[name=pointUsed]');
    var want = 0;
    if (pointInput) {
      want = Math.max(0, Math.min(maxUsable, Math.floor(Number(pointInput.value) || 0)));
      pointInput.value = String(want);
    }
    var f = new FormData(form);
    var coupon = String(f.get('couponCode') || '').trim();
    fetch('/api/plugins/brick-shop/quote', {
      method: 'POST', headers: {'content-type':'application/json'},
      body: JSON.stringify({
        items: cartData.items.map(function(it){ return { productId: it.productId, optionId: it.optionId || null, quantity: it.quantity }; }),
        couponCode: coupon || null,
        pointUsed: want,
        codChoice: codChoice(),
        /*
         * 우편번호를 보낸다.
         *
         * 안 보내면 견적에 **지역 추가 배송비가 빠진다.** 서버는 주문할 때 우편번호로
         * 그 돈을 붙이므로, 제주·도서산간 손님은 화면에서 본 금액과 다른 금액으로
         * 주문된다 — 화면 25,000원, 실제 28,000원.
         */
        postcode: String(f.get('postcode') || '').trim() || null,
      }),
    }).then(function(r){ return r.ok ? r.json() : null; }).then(function(q){
      if (!q) return;
      /*
       * 합계 전체를 다시 그린다.
       *
       * 예전에는 총액 숫자 하나만 바꿔치웠는데, 그러면 **왜 늘었는지가 안 보인다.**
       */
      var box = document.querySelector('.brick-co-totals');
      if (box) box.outerHTML = totalsHtml(q);
    }).catch(function(){ /* 합계는 서버가 주문 시 다시 계산한다 */ });
  }
  function requoteSoon(){ clearTimeout(requoteTimer); requoteTimer = setTimeout(requote, 300); }

  /** 금액이 달라지는 입력들 — 전부 합계를 다시 받는다 */
  function bindRequote(){
    ['postcode', 'couponCode'].forEach(function(name){
      var el = form.querySelector('[name=' + name + ']');
      if (el) el.addEventListener('input', requoteSoon);
    });
  }

  /*
   * 저장된 배송지.
   *
   * 회원은 주문할 때마다 이름·연락처·주소를 **처음부터** 적고 있었다. 열 번을
   * 사도 열 번을 적는다 — 장바구니 다음으로 이탈이 잦은 자리다. 저장된 것이
   * 있으면 고르게 하고, 없으면 지금처럼 적되 다음부터는 안 적게 한다.
   */
  function fillFrom(a){
    var set = function(name, value){
      var el = form.querySelector('[name=' + name + ']');
      if (!el) return;
      el.value = value || '';
      // 우편번호가 바뀌면 지역 추가 배송비가 달라진다 — 합계를 다시 받게 깨운다
      el.dispatchEvent(new Event('input', { bubbles: true }));
    };
    set('ordererName', a.receiverName);
    set('ordererPhone', a.receiverPhone);
    set('postcode', a.postcode);
    set('address1', a.address1);
    set('address2', a.address2);
  }

  function setupAddresses(){
    var box = document.getElementById('brick-co-addrs');
    var saveRow = document.getElementById('brick-co-save-addr');
    if (root.dataset.user !== '1') return;      // 비회원은 저장할 곳이 없다
    if (saveRow) saveRow.hidden = false;
    fetch('/api/plugins/brick-shop/me/addresses')
      .then(function(r){ return r.ok ? r.json() : { items: [] }; })
      .then(function(d){
        var items = d.items || [];
        if (!items.length || !box) return;
        var opts = items.map(function(a, i){
          return '<label class="brick-co-addr-opt"><input type="radio" name="savedAddress" value="' + i + '"' +
            (a.isDefault ? ' checked' : '') + ' />' +
            '<span><strong>' + esc(a.receiverName) + '</strong>' + (a.label ? ' (' + esc(a.label) + ')' : '') +
            '<span class="brick-co-addr-sub">[' + esc(a.postcode) + '] ' + esc(a.address1) + ' ' + esc(a.address2) + '</span>' +
            '</span></label>';
        }).join('');
        box.innerHTML = opts +
          '<label class="brick-co-addr-opt"><input type="radio" name="savedAddress" value="new" />' +
          '<span>' + ${JSON.stringify(t("checkout.newAddress"))} + '</span></label>' +
          '<p class="brick-co-addr-manage"><a href="/shop/addresses">' + ${JSON.stringify(t("checkout.manageAddresses"))} + '</a></p>';
        box.hidden = false;
        box.addEventListener('change', function(e){
          if (e.target.name !== 'savedAddress') return;
          if (e.target.value === 'new') {
            fillFrom({ receiverName: '', receiverPhone: '', postcode: '', address1: '', address2: '' });
            if (saveRow) { saveRow.hidden = false; form.saveAddress.checked = true; }
            form.querySelector('[name=ordererName]').focus();
            return;
          }
          fillFrom(items[Number(e.target.value)] || {});
          // 이미 저장된 주소다 — 다시 저장할 이유가 없다
          if (saveRow) { form.saveAddress.checked = false; saveRow.hidden = true; }
        });
        var chosen = items.filter(function(a){ return a.isDefault; })[0] || items[0];
        if (chosen) {
          fillFrom(chosen);
          if (saveRow) { form.saveAddress.checked = false; saveRow.hidden = true; }
        }
      })
      .catch(function(){ /* 배송지는 편의 기능이다 — 실패해도 주문서는 그대로 쓴다 */ });
  }

  function setupPoints(cart){
    cartData = cart;
    bindRequote();
    var row = document.getElementById('brick-co-points-row');
    if (!row || !cart.pointsAvailable || !(cart.pointBalance > 0)) return;
    var input = row.querySelector('input[name=pointUsed]');
    var hint = document.getElementById('brick-co-points-hint');
    maxUsable = Math.min(cart.pointBalance, Math.max(0, cart.total - (cart.shippingFee || 0)));
    input.max = String(maxUsable);
    // 포인트는 돈이 아니다 — 금액 포맷(fmt)을 쓰면 "3,000원점" 이 된다
    var num = function(n){ return String(Math.floor(Number(n) || 0)).replace(/\\B(?=(\\d{3})+(?!\\d))/g, ','); };
    hint.textContent = ${JSON.stringify(t("checkout.pointsHint"))}
      .replace('{balance}', num(cart.pointBalance)).replace('{max}', num(maxUsable));
    row.hidden = false;

    input.addEventListener('input', requoteSoon);
    document.getElementById('brick-co-points-all').addEventListener('click', function(){
      input.value = String(maxUsable);
      requote();
    });
  }

  // 재시도(더블클릭·네트워크 재전송)로 같은 주문이 두 번 생기지 않게 키를 고정한다
  var idem = (crypto.randomUUID ? crypto.randomUUID() : String(Date.now()) + Math.random());

  form.addEventListener('submit', function(e){
    e.preventDefault();
    var btn = form.querySelector('.brick-co-submit');
    btn.disabled = true;
    msg.classList.remove('is-error');
    msg.textContent = ${JSON.stringify(t("checkout.submitting"))};
    var f = new FormData(form);
    var orderer = {};
    ['ordererName','ordererPhone','ordererEmail','postcode','address1','address2','deliveryMemo','hopeDate'].forEach(function(k){
      var v = String(f.get(k) || '').trim();
      if (v) orderer[k] = v;
    });
    orderer.paymentMethod = chosen;
    var body = { orderer: orderer, idempotencyKey: idem };
    var coupon = String(f.get('couponCode') || '').trim();
    if (coupon) body.couponCode = coupon;
    var usedPoint = Math.max(0, Math.floor(Number(f.get('pointUsed') || 0)));
    if (usedPoint > 0) body.pointUsed = usedPoint;
    var cod = codChoice();
    if (cod.length) body.codChoice = cod;
    if (guest) body.guestToken = guest;

    fetch('/api/plugins/brick-shop/orders', {
      method: 'POST', headers: {'content-type':'application/json'}, body: JSON.stringify(body)
    }).then(function(r){ return r.json().then(function(d){ return {ok: r.ok, d: d}; }); })
      .then(function(res){
        if (!res.ok) {
          /*
           * 어느 칸이 문제인지 데려간다.
           *
           * 메시지만 띄우면 손님은 여덟 칸 중 어디를 고쳐야 하는지 위로 올라가 찾아야 하고,
           * 그 지점이 결제 직전이다 — 여기서 그만두면 판매가 끝난다. 서버가 field 를 주면
           * 그 칸에 표시를 걸고 포커스를 옮긴다(스크린리더도 그 칸의 라벨을 읽는다).
           */
          form.querySelectorAll('[aria-invalid="true"]').forEach(function(el){ el.removeAttribute('aria-invalid'); });
          msg.classList.add('is-error');
          msg.textContent = res.d.message || ${JSON.stringify(t("checkout.fail"))};
          /*
           * 성인 상품 — 고칠 칸이 없다. 본인인증 화면으로 가는 길을 메시지 옆에 준다
           * (인증을 마치면 이 주문서로 돌아온다).
           */
          if (res.d.field === 'identity') {
            var go = document.createElement('a');
            go.href = ${JSON.stringify("/identity")} + '?next=' + encodeURIComponent(location.pathname + location.search);
            go.className = 'brick-co-verify';
            go.textContent = ${JSON.stringify(t("checkout.verifyIdentity"))};
            msg.appendChild(document.createTextNode(' '));
            msg.appendChild(go);
          }
          var bad = res.d.field ? form.querySelector('[name="' + String(res.d.field).replace(/[^A-Za-z0-9_]/g, '') + '"]') : null;
          if (bad) {
            bad.setAttribute('aria-invalid', 'true');
            bad.focus();
            bad.scrollIntoView({ block: 'center' });
          } else {
            // 어느 칸인지 모르면 적어도 메시지는 보이게 한다
            msg.scrollIntoView({ block: 'center' });
          }
          btn.disabled = false;
          return;
        }
        var d = res.d;
        /*
         * 주문한 주소를 배송지로 남긴다 — **주문과 분리해서** 부른다.
         * 저장이 실패한다고 끝난 주문이 실패로 보이면 안 된다(응답을 기다리지 않는다).
         */
        if (root.dataset.user === '1' && form.saveAddress && form.saveAddress.checked) {
          fetch('/api/plugins/brick-shop/me/addresses/remember', {
            method: 'POST', headers: {'content-type':'application/json'},
            body: JSON.stringify({
              receiverName: orderer.ordererName, receiverPhone: orderer.ordererPhone,
              postcode: orderer.postcode, address1: orderer.address1, address2: orderer.address2 || '',
            }),
          }).catch(function(){ /* 편의 기능이다 */ });
        }
        /*
         * 그 자리에서 승인이 나야 하는 수단이면 PG 로 넘긴다.
         *
         * 주문은 이미 만들어졌다(결제대기). 승인은 PG 화면에서 끝나고,
         * 돌아오면 이 화면이 조회 문자열을 보고 /payments/confirm 으로 마친다.
         * 넘기는 함수가 없으면 **주문서가 그 수단을 내놓지 않았어야 한다** —
         * 여기까지 왔다면 설치가 어긋난 것이므로 조용히 완료 화면을 띄우지
         * 않고 그대로 말한다(손님이 결제했다고 믿는 것이 가장 나쁘다).
         */
        var picked = methods.filter(function(m){ return m.provider === chosen; })[0];
        if (picked && picked.online) {
          var pay = (window.brickPay || {})[chosen];
          if (typeof pay !== 'function') {
            msg.classList.add('is-error');
            msg.textContent = ${JSON.stringify(t("checkout.payUnavailable"))};
            msg.scrollIntoView({ block: 'center' });
            btn.disabled = false;
            return;
          }
          msg.textContent = ${JSON.stringify(t("checkout.payRedirect"))};
          var back = location.origin + location.pathname + '?brickPay=' + encodeURIComponent(chosen) + '&orderNo=' + encodeURIComponent(d.orderNo);
          Promise.resolve(pay({ orderNo: d.orderNo, amount: d.total, taxFreeAmount: Number(d.taxFreeAmount || 0), orderName: d.orderName || d.orderNo, returnUrl: back }))
            .catch(function(){
              msg.classList.add('is-error');
              msg.textContent = ${JSON.stringify(t("checkout.payFail"))};
              btn.disabled = false;
            });
          return;
        }
        form.hidden = true;
        document.querySelector('.brick-co-summary').hidden = true;
        document.getElementById('brick-co-no').textContent = d.orderNo;
        document.getElementById('brick-co-total').textContent = fmt(d.total);
        if (d.bankAccount) {
          document.getElementById('brick-co-bank-label').hidden = false;
          var bank = document.getElementById('brick-co-bank');
          bank.hidden = false;
          bank.textContent = d.bankAccount;
        }
        if (guest) document.getElementById('brick-co-guest').hidden = false;
        var view = document.getElementById('brick-co-view');
        if (view) view.href = root.dataset.shopBase + '/orders/' + encodeURIComponent(d.orderNo);
        document.getElementById('brick-co-done').hidden = false;
        window.scrollTo(0, 0);
      })
      .catch(function(){
        msg.classList.add('is-error');
        msg.textContent = ${JSON.stringify(t("checkout.fail"))};
        msg.scrollIntoView({ block: 'center' });
        btn.disabled = false;
      });
  });
})();
</script>`;
