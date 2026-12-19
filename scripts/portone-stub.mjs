#!/usr/bin/env node
/**
 * 포트원(PortOne) V2 API 스텁 — 결제 확인·취소·본인인증 조회를 실제 HTTP 로 검증하기 위한 것.
 *
 * 포트원은 결제가 브라우저(결제창)에서 끝나므로, 테스트는 "손님이 결제창에서 결제를 마쳤다" 를
 * 제어 경로로 흉내 낸다(POST /__control/payments). 그 뒤 서버가 GET /payments/{id} 로
 * 조회하는 것은 실제와 같다.
 *
 * 실제와 같게 하는 것:
 *   - 인증 헤더 `Authorization: PortOne <시크릿>` 이 없거나 다르면 401
 *   - 취소에 currentCancellableAmount 가 오면 **실제 잔액과 대조**하고 다르면 409
 *     (포트원이 이중 부분환불을 막는 장치 — 이것을 흉내 내지 않으면 그 보호를 검증할 수 없다)
 *   - 남은 금액보다 큰 취소는 거절
 *   - 빌링키 결제는 **이미 결제된 결제 ID 를 거절**한다(ALREADY_PAID) — 포트원에는 멱등키가 없고
 *     결제 ID 중복 거절이 그 역할을 한다. 실패한 결제 ID 는 다시 시도할 수 있다.
 *
 * 사용법: node scripts/portone-stub.mjs --port 42640 --out log.jsonl --secret <시크릿>
 */
import { createServer } from "node:http";
import { appendFileSync, writeFileSync } from "node:fs";

const arg = (name, def) => {
  const i = process.argv.indexOf(`--${name}`);
  return i > 0 ? process.argv[i + 1] : def;
};
const PORT = Number(arg("port", "42640"));
const OUT = arg("out", "/dev/null");
const SECRET = arg("secret", "");
writeFileSync(OUT, "");

/** paymentId → 결제 */
const payments = new Map();
/** 다음 n 번의 결제 조회를 500 으로 실패시킨다 (`/__control/fail-get`) — PG 가 잠시 닿지 않는 상황 */
let failGets = 0;
/** identityVerificationId → 본인인증 */
const identities = new Map();
let cancelSeq = 0;
/** billingKey → 빌링키 (`/__control/billing-keys` 로 "손님이 창에서 카드를 등록했다" 를 흉내 낸다) */
const billingKeys = new Map();
/** 다음 n 번의 빌링키 청구를 카드사 거절로 (`/__control/fail-charge`) */
let failCharges = 0;
/** 다음 n 번의 빌링키 청구는 **결제는 하고** 응답만 500 으로 잃는다 (`/__control/lose-charge`) */
let loseCharges = 0;
/**
 * 다음 빌링키 청구는 결제한 뒤 **응답하기 전에** 결제 완료 웹훅을 이 주소로 보내고, 그 처리가 끝난 뒤에야
 * 응답한다 (`/__control/webhook-during-charge`). 실제 포트원은 웹훅과 API 응답의 순서를 보장하지 않는다 —
 * 웹훅이 먼저 도착하는 경우를 그대로 만든다.
 */
let webhookDuringCharge = "";
/** 다음 n 번의 빌링키 청구는 **결제 전에** 끊긴다 — 응답도 없고 결제도 없다 (`/__control/drop-charge`) */
let dropCharges = 0;

const record = (entry) => appendFileSync(OUT, `${JSON.stringify(entry)}\n`);
const send = (res, status, body) => {
  const text = JSON.stringify(body);
  res.writeHead(status, { "content-type": "application/json; charset=utf-8", "content-length": Buffer.byteLength(text) });
  res.end(text);
};

const server = createServer((req, res) => {
  let raw = "";
  req.on("data", (c) => { raw += c; });
  req.on("end", () => {
    let body = {};
    try { body = raw ? JSON.parse(raw) : {}; } catch { /* 본문 없음 */ }
    const url = new URL(req.url, `http://127.0.0.1:${PORT}`);
    const path = url.pathname;
    const auth = String(req.headers.authorization ?? "");
    // 시크릿 값 자체는 기록하지 않는다 — 맞았는지만
    const authOk = SECRET ? auth === `PortOne ${SECRET}` : auth.startsWith("PortOne ");

    // ── 테스트 제어: 손님이 결제창에서 결제를 마쳤다 ──
    if (req.method === "POST" && path === "/__control/payments") {
      const p = {
        id: String(body.paymentId),
        transactionId: `tx-${payments.size + 1}`,
        storeId: String(body.storeId ?? "store-test"),
        status: String(body.status ?? "PAID"),
        orderName: String(body.orderName ?? "시험 주문"),
        currency: "KRW",
        // 가상계좌면 발급된 계좌가 method 에 담긴다 (포트원 V2 PaymentMethodVirtualAccount 모양)
        method: body.virtualAccount
          ? { type: "PaymentMethodVirtualAccount", bank: "SHINHAN", accountNumber: String(body.virtualAccount.accountNumber ?? "56211234567890"),
              remitteeName: "브릭상점", expiredAt: String(body.virtualAccount.expiredAt ?? "2026-09-27T05:00:00Z") }
          : { type: "PaymentMethodCard" },
        // taxFree — 결제창(requestPayment)이 실어 보낸 면세 금액. 포트원이 결제마다 기록한다
        amount: { total: Number(body.total), taxFree: Number(body.taxFree ?? 0), paid: Number(body.total), cancelled: 0, cancelledTaxFree: 0 },
        paidAt: "2026-09-24T00:00:00Z",
      };
      payments.set(p.id, p);
      return send(res, 200, { ok: true });
    }
    if (req.method === "POST" && path === "/__control/fail-get") {
      failGets = Number(body.n ?? 0) || 0;
      return send(res, 200, { ok: true, failGets });
    }
    // ── 테스트 제어: 손님이 포트원 창에서 카드를 등록했다(빌링키 발급) ──
    if (req.method === "POST" && path === "/__control/billing-keys") {
      billingKeys.set(String(body.billingKey), {
        billingKey: String(body.billingKey),
        storeId: String(body.storeId ?? "store-test"),
        status: String(body.status ?? "ISSUED"),
        customer: { id: String(body.customerId ?? "") },
        methods: [{ type: "BillingKeyPaymentMethodCard", card: { name: "신한카드", number: "53278800****1234" } }],
        issuedAt: "2026-09-24T00:00:00Z",
      });
      return send(res, 200, { ok: true });
    }
    if (req.method === "POST" && path === "/__control/fail-charge") {
      failCharges = Number(body.n ?? 0) || 0;
      return send(res, 200, { ok: true, failCharges });
    }
    if (req.method === "POST" && path === "/__control/drop-charge") {
      dropCharges = Number(body.n ?? 0) || 0;
      return send(res, 200, { ok: true, dropCharges });
    }
    if (req.method === "POST" && path === "/__control/webhook-during-charge") {
      webhookDuringCharge = String(body.url ?? "");
      return send(res, 200, { ok: true });
    }
    if (req.method === "POST" && path === "/__control/lose-charge") {
      loseCharges = Number(body.n ?? 0) || 0;
      return send(res, 200, { ok: true, loseCharges });
    }
    // ── 테스트 제어: 손님이 가상계좌에 입금했다 ──
    if (req.method === "POST" && path === "/__control/deposit") {
      const p = payments.get(String(body.paymentId));
      if (!p) return send(res, 404, {});
      p.status = "PAID";
      p.amount.paid = p.amount.total;
      return send(res, 200, { ok: true });
    }
    // ── 테스트 제어: PG 쪽에서만 일어난 취소(우리가 모르는 잔액 변화) ──
    if (req.method === "POST" && path === "/__control/phantom-cancel") {
      const p = payments.get(String(body.paymentId));
      if (!p) return send(res, 404, {});
      p.amount.cancelled += Number(body.amount);
      return send(res, 200, { ok: true });
    }

    // ── 테스트 제어: 손님이 인증창에서 본인인증을 마쳤다(또는 실패했다) ──
    if (req.method === "POST" && path === "/__control/identity") {
      identities.set(String(body.id), {
        id: String(body.id),
        storeId: String(body.storeId ?? "store-test"),
        status: String(body.status ?? "VERIFIED"),
        verifiedCustomer: body.customer ?? undefined,
        requestedAt: "2026-09-24T00:00:00Z",
      });
      return send(res, 200, { ok: true });
    }
    const idMatch = /^\/identity-verifications\/([^/]+)$/.exec(path);
    if (req.method === "GET" && idMatch) {
      const id = decodeURIComponent(idMatch[1]);
      record({ kind: "identity-get", id, authOk });
      if (!authOk) return send(res, 401, { type: "UNAUTHORIZED", message: "인증 정보가 올바르지 않습니다." });
      const v = identities.get(id);
      if (!v) return send(res, 404, { type: "IDENTITY_VERIFICATION_NOT_FOUND", message: "요청한 본인인증 정보를 찾을 수 없습니다." });
      return send(res, 200, v);
    }

    const bkMatch = /^\/billing-keys\/([^/]+)$/.exec(path);
    if (req.method === "GET" && bkMatch) {
      const key = decodeURIComponent(bkMatch[1]);
      record({ kind: "billing-key-get", billingKey: key, authOk });
      if (!authOk) return send(res, 401, { type: "UNAUTHORIZED", message: "인증 정보가 올바르지 않습니다." });
      const k = billingKeys.get(key);
      if (!k) return send(res, 404, { type: "BILLING_KEY_NOT_FOUND", message: "빌링키 정보를 찾을 수 없습니다." });
      return send(res, 200, k);
    }
    const chargeMatch = /^\/payments\/([^/]+)\/billing-key$/.exec(path);
    if (req.method === "POST" && chargeMatch) {
      const id = decodeURIComponent(chargeMatch[1]);
      const total = Number(body.amount?.total);
      const taxFree = body.amount?.taxFree === undefined ? null : Number(body.amount.taxFree);
      record({ kind: "billing-charge", paymentId: id, authOk, billingKey: body.billingKey ?? null,
               customerId: body.customer?.id ?? null, total, taxFree, currency: body.currency ?? null });
      if (!authOk) return send(res, 401, { type: "UNAUTHORIZED", message: "인증 정보가 올바르지 않습니다." });
      const k = billingKeys.get(String(body.billingKey ?? ""));
      if (!k || k.status !== "ISSUED") return send(res, 404, { type: "BILLING_KEY_NOT_FOUND", message: "빌링키 정보를 찾을 수 없습니다." });
      const prev = payments.get(id);
      if (prev && prev.status === "PAID") return send(res, 409, { type: "ALREADY_PAID", message: "이미 결제가 완료된 결제 건입니다." });
      if (dropCharges > 0) {
        dropCharges -= 1;
        return send(res, 504, { type: "INTERNAL", message: "게이트웨이 시간 초과" });
      }
      if (failCharges > 0) {
        failCharges -= 1;
        payments.set(id, { id, storeId: k.storeId, status: "FAILED", currency: "KRW", method: { type: "PaymentMethodCard" },
                           amount: { total, paid: 0, cancelled: 0 } });
        return send(res, 400, { type: "PG_PROVIDER", message: "카드 한도가 초과되었습니다.", pgCode: "LIMIT", pgMessage: "한도 초과" });
      }
      const p = {
        id, transactionId: `tx-${payments.size + 1}`, storeId: k.storeId, status: "PAID",
        orderName: String(body.orderName ?? ""), currency: "KRW", billingKey: k.billingKey,
        method: { type: "PaymentMethodCard" },
        amount: { total, taxFree: taxFree ?? 0, paid: total, cancelled: 0, cancelledTaxFree: 0 }, paidAt: "2026-09-24T00:00:00Z",
      };
      payments.set(id, p);
      if (loseCharges > 0) {
        loseCharges -= 1;
        return send(res, 502, { type: "INTERNAL", message: "게이트웨이 응답을 받지 못했습니다." });
      }
      const reply = () => send(res, 200, { payment: { pgTxId: p.transactionId, paidAt: p.paidAt } });
      if (webhookDuringCharge) {
        const url = webhookDuringCharge;
        webhookDuringCharge = "";
        record({ kind: "webhook-sent", paymentId: id });
        fetch(url, {
          method: "POST", headers: { "content-type": "application/json" },
          body: JSON.stringify({ type: "Transaction.Paid", timestamp: "2026-09-24T00:00:00Z", data: { paymentId: id, storeId: k.storeId } }),
        }).then((r) => r.text()).catch(() => undefined).finally(reply);
        return;
      }
      return reply();
    }

    const getMatch = /^\/payments\/([^/]+)$/.exec(path);
    if (req.method === "GET" && getMatch) {
      const id = decodeURIComponent(getMatch[1]);
      record({ kind: "get", paymentId: id, authOk });
      if (failGets > 0) {
        failGets -= 1;
        return send(res, 500, { type: "INTERNAL", message: "일시적인 오류입니다." });
      }
      if (!authOk) return send(res, 401, { type: "UNAUTHORIZED", message: "인증 정보가 올바르지 않습니다." });
      const p = payments.get(id);
      if (!p) return send(res, 404, { type: "PAYMENT_NOT_FOUND", message: "결제 건이 존재하지 않습니다." });
      return send(res, 200, p);
    }

    const cancelMatch = /^\/payments\/([^/]+)\/cancel$/.exec(path);
    if (req.method === "POST" && cancelMatch) {
      const id = decodeURIComponent(cancelMatch[1]);
      record({ kind: "cancel", paymentId: id, authOk, amount: body.amount ?? null, taxFreeAmount: body.taxFreeAmount ?? null,
               currentCancellableAmount: body.currentCancellableAmount ?? null, reason: body.reason ?? "",
               refundAccount: body.refundAccount ?? null });
      if (!authOk) return send(res, 401, { type: "UNAUTHORIZED", message: "인증 정보가 올바르지 않습니다." });
      const p = payments.get(id);
      if (!p) return send(res, 404, { type: "PAYMENT_NOT_FOUND", message: "결제 건이 존재하지 않습니다." });
      const remaining = p.amount.total - p.amount.cancelled;
      // 실제처럼: 입금된 가상계좌는 환불 계좌가 있어야 취소된다
      if (p.method?.type === "PaymentMethodVirtualAccount" && p.status === "PAID" && !body.refundAccount) {
        return send(res, 400, { type: "INVALID_REQUEST", message: "가상계좌 환불에는 환불 계좌 정보가 필요합니다." });
      }
      if (body.currentCancellableAmount !== undefined && Number(body.currentCancellableAmount) !== remaining) {
        return send(res, 409, { type: "CANCELLABLE_AMOUNT_CONSISTENCY_BROKEN",
          message: `취소 가능 잔액 검증에 실패했습니다. (요청 ${body.currentCancellableAmount} / 실제 ${remaining})` });
      }
      const amount = body.amount === undefined ? remaining : Number(body.amount);
      if (amount <= 0 || amount > remaining) {
        return send(res, 400, { type: "CANCEL_AMOUNT_EXCEEDS_CANCELLABLE_AMOUNT", message: "취소 금액이 취소 가능 금액을 초과합니다." });
      }
      // 실제처럼: 면세 몫이 면세 잔액을, 과세 몫이 과세 잔액을 넘으면 거절한다
      const taxFreeCancel = Number(body.taxFreeAmount ?? 0);
      const taxFreeLeft = (p.amount.taxFree ?? 0) - (p.amount.cancelledTaxFree ?? 0);
      if (taxFreeCancel > amount) {
        return send(res, 400, { type: "SUM_OF_PARTS_EXCEEDS_CANCEL_AMOUNT", message: "면세 금액 등 하위 항목들의 합이 전체 취소 금액을 초과합니다." });
      }
      if (taxFreeCancel > taxFreeLeft) {
        return send(res, 400, { type: "CANCEL_TAX_FREE_AMOUNT_EXCEEDS_CANCELLABLE_TAX_FREE_AMOUNT", message: "취소 면세 금액이 취소 가능한 면세 금액을 초과합니다." });
      }
      if (amount - taxFreeCancel > remaining - taxFreeLeft) {
        return send(res, 400, { type: "CANCEL_TAX_AMOUNT_EXCEEDS_CANCELLABLE_TAX_AMOUNT", message: "취소 과세 금액이 취소 가능한 과세 금액을 초과합니다." });
      }
      p.amount.cancelled += amount;
      p.amount.cancelledTaxFree = (p.amount.cancelledTaxFree ?? 0) + taxFreeCancel;
      p.status = p.amount.cancelled >= p.amount.total ? "CANCELLED" : "PARTIAL_CANCELLED";
      cancelSeq += 1;
      return send(res, 200, { cancellation: { id: `cancel-${cancelSeq}`, status: "SUCCEEDED", totalAmount: amount, cancelledAt: "2026-09-24T00:00:00Z" } });
    }

    record({ kind: "unknown", method: req.method, path });
    send(res, 404, { type: "NOT_FOUND", message: `모르는 경로: ${path}` });
  });
});

server.listen(PORT, "127.0.0.1", () => {
  console.log(`[portone-stub] listening on 127.0.0.1:${PORT} → ${OUT}`);
});
