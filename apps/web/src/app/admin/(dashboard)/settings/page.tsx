"use client";

import { useCallback, useEffect, useState } from "react";
import { SocialLoginSettings } from "./SocialLoginSettings";
import { BusinessInfoSettings } from "./BusinessInfoSettings";
import { useAdminT } from "../../../../lib/i18n-admin";

type Settings = Record<string, unknown>;

/**
 * 사이트 설정 — 서버의 EDITABLE_SETTINGS 를 주제별 카드로 나눈다.
 * 카드마다 저장 버튼이 따로 있다: 보안 카드는 저장 시 자기잠금 검사(400)가 있어
 * 실패 메시지가 그 카드 옆에 붙어야 하고, 한 카드의 실패가 다른 카드의 저장을 막지 않아야 한다.
 */
export default function AdminSettingsPage() {
  const t = useAdminT();
  const [settings, setSettings] = useState<Settings>({});
  const [messages, setMessages] = useState<Record<string, { ok: boolean; text: string }>>({});

  const reload = useCallback(() => {
    fetch("/api/settings").then((r) => r.json()).then(setSettings);
  }, []);
  useEffect(reload, [reload]);

  const str = (k: string, fallback = "") => String(settings[k] ?? fallback);
  const bool = (k: string, fallback: boolean) => (settings[k] === undefined ? fallback : settings[k] === true);
  const set = (k: string, v: unknown) => setSettings((s) => ({ ...s, [k]: v }));

  const [ogMsg, setOgMsg] = useState<{ ok: boolean; text: string } | null>(null);
  /** 아무 사진을 올리면 서버가 1200×630 으로 잘라 저장하고 주소를 채운다 (저장 버튼 없이 즉시 반영) */
  async function uploadOgImage(e: React.ChangeEvent<HTMLInputElement>) {
    const file = e.target.files?.[0];
    if (!file) return;
    const fd = new FormData();
    fd.append("file", file);
    setOgMsg(null);
    const res = await fetch("/api/settings/og-image", { method: "POST", body: fd });
    const body = await res.json().catch(() => ({}));
    e.target.value = "";
    if (!res.ok) { setOgMsg({ ok: false, text: `${t("common.failPrefix")}${body.message ?? res.status}` }); return; }
    set("site.og_image", body.url);
    setOgMsg({ ok: true, text: t("settings.ogImageDone", { w: body.width, h: body.height }) });
  }

  async function save(card: string, keys: string[]) {
    const body: Settings = {};
    for (const k of keys) body[k] = settings[k] ?? (BOOLEAN_KEYS.has(k) ? false : "");
    const res = await fetch("/api/settings", {
      method: "PUT",
      headers: { "content-type": "application/json" },
      body: JSON.stringify(body),
    });
    const text = res.ok ? t("common.saved") : `${t("common.failPrefix")}${(await res.json().catch(() => ({}))).message ?? res.status}`;
    setMessages((m) => ({ ...m, [card]: { ok: res.ok, text } }));
  }

  const input: React.CSSProperties = { width: "100%", marginTop: 6, boxSizing: "border-box" };
  const list: React.CSSProperties = { ...input, minHeight: 84, fontFamily: "ui-monospace, SFMono-Regular, Menlo, monospace", fontSize: 13 };

  function Card(props: { id: string; title: string; desc?: string; keys: string[]; children: React.ReactNode }) {
    const msg = messages[props.id];
    return (
      <section className="brick-card" aria-labelledby={`settings-${props.id}`}>
        <h2 id={`settings-${props.id}`} className="brick-card-title">{props.title}</h2>
        {props.desc ? <p className="brick-card-desc">{props.desc}</p> : null}
        {props.children}
        <div style={{ display: "flex", alignItems: "center", gap: 12, marginTop: 20 }}>
          <button className="btn-primary" onClick={() => save(props.id, props.keys)}>{t("common.save")}</button>
          {msg ? (
            <span role={msg.ok ? "status" : "alert"}
                  style={{ fontSize: 13.5, color: msg.ok ? "var(--color-success)" : "var(--color-danger)" }}>{msg.text}</span>
          ) : null}
        </div>
      </section>
    );
  }

  const Field = (props: { label: string; hint?: string; children: React.ReactNode }) => (
    <label className="brick-field">
      <span className="brick-field-label">{props.label}</span>
      {props.children}
      {props.hint ? <small className="brick-field-hint">{props.hint}</small> : null}
    </label>
  );
  const Check = (props: { k: string; label: string; hint?: string; fallback?: boolean }) => (
    <label className="brick-check">
      <input type="checkbox" checked={bool(props.k, props.fallback ?? false)} onChange={(e) => set(props.k, e.target.checked)} />
      <span>
        {props.label}
        {props.hint ? <small className="brick-field-hint">{props.hint}</small> : null}
      </span>
    </label>
  );

  return (
    <div style={{ maxWidth: 760 }}>
      <h1>{t("settings.title")}</h1>

      <Card id="general" title={t("settings.general")} keys={["site.topbar", "site.topbar_url", "site.name", "site.description", "site.og_image", "site.locale", "site.seo_noindex", "site.maintenance", "site.maintenance_message"]}>
        <Field label={t("settings.siteName")}>
          <input style={input} value={str("site.name")} onChange={(e) => set("site.name", e.target.value)} />
        </Field>
        <Field label={t("settings.siteDesc")}>
          <textarea style={{ ...input, minHeight: 70 }} value={str("site.description")} onChange={(e) => set("site.description", e.target.value)} />
        </Field>
        <Field label={t("settings.topbar")} hint={t("settings.topbarHint")}>
          <input style={input} placeholder={t("settings.topbarPh")} value={str("site.topbar")} onChange={(e) => set("site.topbar", e.target.value)} />
          <input style={{ ...input, marginTop: 6 }} placeholder="/shop 또는 https://…" value={str("site.topbar_url")} onChange={(e) => set("site.topbar_url", e.target.value)} />
        </Field>
        <Field label={t("settings.ogImage")} hint={t("settings.ogImageHint")}>
          <input style={input} placeholder="https://… 또는 /uploads/…" value={str("site.og_image")} onChange={(e) => set("site.og_image", e.target.value)} />
          <span style={{ display: "flex", alignItems: "center", gap: 10, marginTop: 8, flexWrap: "wrap" }}>
            <input type="file" accept="image/png,image/jpeg,image/webp,image/gif" onChange={uploadOgImage} aria-label={t("settings.ogImageUpload")} />
            <span style={{ fontSize: 12.5, color: "var(--color-muted)" }}>{t("settings.ogImageUploadHint")}</span>
            {ogMsg ? (
            <span role={ogMsg.ok ? "status" : "alert"}
                  style={{ fontSize: 12.5, color: ogMsg.ok ? "var(--color-success)" : "var(--color-danger)" }}>{ogMsg.text}</span>
          ) : null}
          </span>
          {str("site.og_image") ? (
            <img src={str("site.og_image")} alt="" width={240} height={126}
                 style={{ display: "block", marginTop: 8, width: 240, height: 126, objectFit: "cover", borderRadius: 6, border: "1px solid var(--color-line)" }} />
          ) : null}
        </Field>
        <Field label={t("settings.locale")} hint={t("settings.localeHint")}>
          <select style={{ display: "block", marginTop: 6 }} value={str("site.locale", "ko")} onChange={(e) => set("site.locale", e.target.value)}>
            <option value="ko">한국어</option>
            <option value="en">English</option>
          </select>
        </Field>
        <Check k="site.seo_noindex" label={t("settings.noindex")} hint={t("settings.noindexHint")} />
        <Check k="site.maintenance" label={t("settings.maintenance")} hint={t("settings.maintenanceHint")} />
        <Field label={t("settings.maintenanceMessage")} hint={t("settings.maintenanceMessageHint")}>
          <input style={input} value={str("site.maintenance_message")}
            onChange={(e) => set("site.maintenance_message", e.target.value)} />
        </Field>
      </Card>

      <Card id="members" title={t("settings.members")} desc={t("settings.membersDesc")}
        keys={["site.registration_open", "member.register_level", "member.use_referral", "member.nick_change_days", "member.one_person_one_account", "member.identity_required", "member.identity_at_signup", "moderation.denied_names", "moderation.denied_email_domains"]}>
        <Check k="site.registration_open" label={t("settings.regOpen")} fallback />
        <Check k="member.use_referral" label={t("settings.useReferral")} hint={t("settings.useReferralHint")} />
        <Check k="member.one_person_one_account" label={t("settings.onePerson")} hint={t("settings.onePersonHint")} />
        <Check k="member.identity_required" label={t("settings.identityRequired")} hint={t("settings.identityRequiredHint")} />
        <Check k="member.identity_at_signup" label={t("settings.identitySignup")} hint={t("settings.identitySignupHint")} />
        <Field label={t("settings.registerLevel")} hint={t("settings.registerLevelHint")}>
          <select style={{ display: "block", marginTop: 6 }} value={str("member.register_level", "2")}
            onChange={(e) => set("member.register_level", e.target.value)}>
            {["1", "2", "3", "4", "5", "6", "7", "8", "9"].map((n) => (
              <option key={n} value={n}>{t("users.levelN", { n })}</option>
            ))}
          </select>
        </Field>
        <Field label={t("settings.nickDays")} hint={t("settings.nickDaysHint")}>
          <input style={{ ...input, width: 120 }} inputMode="numeric" value={str("member.nick_change_days", "0")}
            onChange={(e) => set("member.nick_change_days", e.target.value.replace(/[^0-9]/g, ""))} />
        </Field>
        <Field label={t("settings.deniedNames")} hint={t("settings.deniedNamesHint")}>
          <textarea style={list} value={str("moderation.denied_names")} onChange={(e) => set("moderation.denied_names", e.target.value)} />
        </Field>
        <Field label={t("settings.deniedDomains")} hint={t("settings.deniedDomainsHint")}>
          <textarea style={list} value={str("moderation.denied_email_domains")} onChange={(e) => set("moderation.denied_email_domains", e.target.value)} />
        </Field>
      </Card>

      <Card id="moderation" title={t("settings.moderation")} desc={t("settings.moderationDesc")} keys={["moderation.banned_words"]}>
        <Field label={t("settings.bannedWords")} hint={t("settings.bannedWordsHint")}>
          <textarea style={{ ...list, minHeight: 120 }} value={str("moderation.banned_words")} onChange={(e) => set("moderation.banned_words", e.target.value)} />
        </Field>
      </Card>

      <Card id="security" title={t("settings.security")} desc={t("settings.securityDesc")}
        keys={["security.csp", "security.require_2fa_for_staff", "security.admin_ip_allowlist", "security.blocked_ips"]}>
        <Field label={t("settings.csp")} hint={t("settings.cspHint")}>
          <select style={input} value={str("security.csp", "on")} onChange={(e) => set("security.csp", e.target.value)}>
            <option value="on">{t("settings.cspOn")}</option>
            <option value="report-only">{t("settings.cspReport")}</option>
            <option value="off">{t("settings.cspOff")}</option>
          </select>
        </Field>
        <Check k="security.require_2fa_for_staff" label={t("settings.require2fa")} hint={t("settings.require2faHint")} />
        <Field label={t("settings.adminIps")} hint={t("settings.adminIpsHint")}>
          <textarea style={list} value={str("security.admin_ip_allowlist")} onChange={(e) => set("security.admin_ip_allowlist", e.target.value)} />
        </Field>
        <Field label={t("settings.blockedIps")} hint={t("settings.blockedIpsHint")}>
          <textarea style={list} value={str("security.blocked_ips")} onChange={(e) => set("security.blocked_ips", e.target.value)} />
        </Field>
      </Card>

      <Card id="extensions" title={t("settings.extensions")} keys={["extensions.registry_url", "system.update_check"]}>
        <Field label={t("settings.registryUrl")} hint={t("settings.registryUrlHint")}>
          <input style={input} placeholder="https://" value={str("extensions.registry_url")} onChange={(e) => set("extensions.registry_url", e.target.value)} />
        </Field>
        <Check k="system.update_check" label={t("settings.updateCheck")} hint={t("settings.updateCheckHint")} fallback />
      </Card>

      <BusinessInfoSettings />

      <SocialLoginSettings />
    </div>
  );
}

/** 서버가 boolean 으로 검증하는 키 — 미설정이면 false 로 보낸다 ("" 를 보내면 400) */
const BOOLEAN_KEYS = new Set(["site.registration_open", "member.use_referral", "member.one_person_one_account", "member.identity_required", "member.identity_at_signup", "site.seo_noindex", "site.maintenance", "security.require_2fa_for_staff", "system.update_check"]);
