"use client";

import { useCallback, useEffect, useRef, useState } from "react";
import { useUnsavedGuard } from "@/lib/unsaved-guard";
import { useParams } from "next/navigation";
import { useAdminT } from "../../../../../../lib/i18n-admin";
import { useLocaleTag } from "../../../../../../lib/i18n";
import { useModalFocus } from "../../../../../../lib/use-modal";
import { ReportView } from "../../../_parts/report-view";

/* ── 타입 ──────────────────────────────────────────────
 * 코어의 계약을 **그대로 쓴다**. 예전에는 같은 인터페이스를 여기에 손으로
 * 베껴 두고 "packages/core의 AdminResource와 대응"이라고 적어 두었는데,
 * 대응은 저절로 유지되지 않는다 — 코어에 `secret`(가려지는 자격증명 칸)을
 * 더했을 때 화면 쪽 복사본에는 그 칸이 없어서 타입 오류가 났고, 오류가 나지
 * 않는 추가(선택 필드)였다면 화면은 새 계약을 **조용히 무시**했을 것이다.
 * import type 은 빌드에서 지워지므로 서버 코드가 화면에 딸려오지 않는다.
 */
import type {
  AdminBulkAction,
  AdminField,
  AdminFilter,
  AdminResource as CoreAdminResource,
} from "@brick/core";

/** 목록 화면이 받는 모양 — 코어 선언에 어느 플러그인 것인지가 더해진다 */
type AdminResource = CoreAdminResource & { plugin: string };

type Row = Record<string, unknown>;

/**
 * 범용 플러그인 관리 화면.
 *
 * 플러그인이 registerAdminResource로 선언한 스키마를 읽어
 * 목록·생성·수정·삭제 UI를 런타임에 생성한다.
 * 플러그인은 React 코드를 배포하지 않고도 완전한 관리 화면을 얻는다.
 */
export default function PluginResourcePage() {
  const t = useAdminT();
  const localeTag = useLocaleTag();
  const params = useParams<{ plugin: string; resource: string }>();
  const [res, setRes] = useState<AdminResource | null>(null);
  const [rows, setRows] = useState<Row[]>([]);
  const [total, setTotal] = useState(0);
  // 탭 필터의 건수 — 목록 응답의 facets (없으면 건수 없이 탭만)
  const [facets, setFacets] = useState<Record<string, Record<string, number>>>({});
  const [page, setPage] = useState(1);
  const [editing, setEditing] = useState<Row | null>(null);
  /*
   * 연 시점의 모습 — 이것과 다르면 저장하지 않은 편집이 있다.
   *
   * 게시판은 손님이 쓰던 글을 초안으로 지켜 주는데, 운영자가 상품 설명을 한참
   * 고치다 실수로 닫으면 그대로 사라졌다. 같은 원칙이 한쪽에만 있었다.
   */
  const [pristine, setPristine] = useState<string>("");
  const openEditing = (row: Row | null) => { setEditing(row); setPristine(JSON.stringify(row)); };
  const dirty = editing !== null && JSON.stringify(editing) !== pristine;
  useUnsavedGuard(dirty);
  function cancelEdit() {
    // "닫기" 는 화면 안에서만 움직이므로 브라우저 경고가 뜨지 않는다 — 여기서 묻는다
    if (dirty && !confirm(t("common.discardChanges"))) return;
    setEditing(null);
  }
  const [message, setMessage] = useState<{ text: string; ok: boolean } | null>(null);
  const [error, setError] = useState("");
  // 일괄 작업 — 선택된 행, 고른 작업, 작업에 딸린 값(예: 이동 대상)
  const [selected, setSelected] = useState<Set<string>>(new Set());
  const [bulkCode, setBulkCode] = useState("");
  const [bulkParam, setBulkParam] = useState("");
  /*
   * 목록 필터. 초기값은 **주소의 쿼리**다 — 대시보드의 "발송 대기 12건" 카드가
   * `?status=paid` 로 곧바로 보낼 수 있어야 그 숫자를 누른 뜻이 산다.
   */
  const [filterValues, setFilterValues] = useState<Record<string, string>>({});
  /*
   * 검색어는 **누른 뒤에** 보낸다(입력할 때마다가 아니라).
   *
   * 한 글자마다 목록을 다시 받으면 오천 건짜리 테이블을 여섯 번 훑는다 —
   * 운영자의 화면은 깜빡이고 DB 는 놀란다. 입력칸(query)과 실제로 보낸
   * 값(search)을 나눠 둔다.
   */
  const [query, setQuery] = useState("");
  const [search, setSearch] = useState("");
  const [filterOptions, setFilterOptions] = useState<Record<string, Array<{ value: string; label: string }>>>({});
  // 붙여넣어 여러 행을 등록·수정하는 모달
  const [importing, setImporting] = useState(false);
  const [bulkOptions, setBulkOptions] = useState<Array<{ value: string; label: string }>>([]);

  const api = res ? `/api/plugins/${res.plugin}${res.basePath}` : null;
  const idField = res?.idField ?? "id";

  // 리소스 스키마 로드
  useEffect(() => {
    setRes(null);
    setError("");
    fetch(`/api/admin/resources/${params.plugin}/${params.resource}`)
      .then((r) => (r.ok ? r.json() : Promise.reject(new Error(t("x.resourceNotFound")))))
      .then(async (loaded: AdminResource) => {
        // optionsFrom 이 있는 필드의 선택지를 라우트에서 채운다.
        // 분류처럼 선택지가 테이블 행인 경우가 있다.
        const dynamic = loaded.fields.filter((f) => f.optionsFrom);
        if (dynamic.length === 0) return loaded;
        const fetched = await Promise.all(
          dynamic.map(async (f) => {
            try {
              const r = await fetch(`/api/plugins/${loaded.plugin}${f.optionsFrom}`);
              if (!r.ok) return { name: f.name, options: [] };
              const d = await r.json();
              return { name: f.name, options: Array.isArray(d) ? d : [] };
            } catch {
              // 선택지를 못 가져와도 폼 전체를 막지 않는다 — 나머지는 편집할 수 있어야 한다
              return { name: f.name, options: [] };
            }
          }),
        );
        const byName = new Map(fetched.map((x) => [x.name, x.options]));
        return {
          ...loaded,
          fields: loaded.fields.map((f) =>
            f.optionsFrom ? { ...f, options: [...(f.options ?? []), ...(byName.get(f.name) ?? [])] } : f,
          ),
        };
      })
      .then((loaded: AdminResource) => {
        setRes(loaded);
        // 주소의 쿼리를 초기값으로 (선언된 필터 이름만 받는다 — 아무 쿼리나 목록 라우트로
        // 흘려보내지 않는다)
        const fromUrl: Record<string, string> = {};
        const search0 = new URLSearchParams(window.location.search);
        for (const f of loaded.filters ?? []) {
          const v = search0.get(f.name);
          if (v) fromUrl[f.name] = v;
        }
        setFilterValues(fromUrl);
        // 검색어도 주소에서 읽는다 — 운영자가 링크를 그대로 보낼 수 있다
        const q = loaded.searchable ? (search0.get("q") ?? "") : "";
        setQuery(q);
        setSearch(q);
        // 라우트에서 받아오는 선택지
        for (const f of loaded.filters ?? []) {
          if (!f.optionsFrom) continue;
          void fetch(`/api/plugins/${loaded.plugin}${f.optionsFrom}`)
            .then((r) => (r.ok ? r.json() : []))
            .then((d) => setFilterOptions((prev) => ({ ...prev, [f.name]: Array.isArray(d) ? d : [] })))
            .catch(() => undefined);
        }
        return loaded;
      })
      .catch((e: Error) => setError(e.message));
  }, [params.plugin, params.resource]);

  const reload = useCallback(async () => {
    if (!api || res?.kind === "settings" || res?.kind === "report") return;
    const qs = new URLSearchParams({ page: String(page) });
    for (const [k, v] of Object.entries(filterValues)) if (v) qs.set(k, v);
    if (search) qs.set("q", search);
    const r = await fetch(`${api}?${qs.toString()}`);
    if (!r.ok) { setError(t("x.listLoadFail")); return; }
    const d = await r.json();
    // 플러그인은 { items, total } 또는 배열을 반환할 수 있다
    setRows(Array.isArray(d) ? d : (d.items ?? []));
    setTotal(Array.isArray(d) ? d.length : (d.total ?? 0));
    setFacets(!Array.isArray(d) && d.facets && typeof d.facets === "object" ? d.facets : {});
  }, [api, page, filterValues, search, res?.kind]);
  useEffect(() => { void reload(); }, [reload]);

  /*
   * 수정 폼은 **단건 라우트**에서 받아 채운다(계약의 `GET <basePath>/:id`).
   *
   * 목록 행을 그대로 쓰면 목록이 폼에 필요한 것까지 전부 실어야 하고, 상품처럼 상세
   * HTML 이 있는 리소스는 한 화면 응답이 수 MB 가 된다. 수정은 한 번에 하나다.
   *
   * 그 라우트를 구현하지 않은 플러그인도 있으므로 실패하면 목록 행으로 되돌아간다 —
   * 없는 기능 때문에 수정 자체가 막히면 안 된다.
   */
  async function openEdit(row: Row) {
    const id = row[idField];
    if (!api || !id) { openEditing({ ...row }); return; }
    try {
      const r = await fetch(`${api}/${encodeURIComponent(String(id))}`);
      if (!r.ok) { openEditing({ ...row }); return; }
      const d = await r.json();
      const full = d && typeof d === "object" && !Array.isArray(d) ? (d.item ?? d) : null;
      openEditing(full && full[idField] ? { ...row, ...full } : { ...row });
    } catch {
      openEditing({ ...row });
    }
  }

  async function save() {
    if (!api || !editing) return;
    const id = editing[idField];
    const isNew = !id;
    const body: Row = {};
    for (const f of res!.fields) {
      if (f.readOnly) continue;
      body[f.name] = editing[f.name];
    }
    const r = await fetch(isNew ? api : `${api}/${id}`, {
      method: isNew ? "POST" : "PUT",
      headers: { "content-type": "application/json" },
      body: JSON.stringify(body),
    });
    if (r.ok) {
      setMessage({ text: t("x.savedItem", { label: res!.itemLabel }), ok: true });
      setEditing(null);
      void reload();
    } else {
      const d = await r.json().catch(() => ({}));
      setMessage({ text: `${t("common.saveFailPrefix")}${d.message ?? r.status}`, ok: false });
    }
  }

  // 작업을 고르면 필요한 선택지(대상 게시판 등)를 그때 받는다
  const bulkAction = res?.bulkActions?.find((a) => a.code === bulkCode);
  useEffect(() => {
    setBulkParam("");
    setBulkOptions([]);
    // 붙여넣는 입력(textarea)에는 받아올 선택지가 없다
    if (!res || !bulkAction?.input?.optionsFrom) return;
    fetch(`/api/plugins/${res.plugin}${bulkAction.input.optionsFrom}`)
      .then((r) => (r.ok ? r.json() : []))
      .then((d) => setBulkOptions(Array.isArray(d) ? d : []))
      .catch(() => setBulkOptions([]));
  }, [res, bulkAction]);

  async function runBulk() {
    if (!api || !bulkAction || selected.size === 0) return;
    if (bulkAction.input && !bulkParam) { setMessage({ text: t("x.bulkNeedParam", { label: bulkAction.input.label }), ok: false }); return; }
    if (bulkAction.confirm && !confirm(bulkAction.confirm)) return;
    const params: Row = {};
    if (bulkAction.input) params[bulkAction.input.name] = bulkParam;
    const r = await fetch(`${api}/bulk`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ action: bulkAction.code, ids: [...selected], params }),
    });
    const d = await r.json().catch(() => ({}));
    if (r.ok) {
      // 건너뛴 것이 있으면 함께 말한다 — "3건 처리"만 보면 나머지 열일곱을 어디서 찾나
      const skipped = Number(d.skipped ?? 0);
      setMessage({
        text: skipped > 0
          ? t("x.bulkDoneSkipped", { n: Number(d.affected ?? selected.size), s: skipped })
          : t("x.bulkDone", { n: Number(d.affected ?? selected.size) }),
        ok: true,
      });
      setSelected(new Set());
      setBulkCode("");
      void reload();
    } else {
      setMessage({ text: `${t("common.saveFailPrefix")}${d.message ?? r.status}`, ok: false });
    }
  }
  const toggleAll = (on: boolean) =>
    setSelected(on ? new Set(rows.map((r) => String(r[idField]))) : new Set());
  const toggleOne = (id: string, on: boolean) =>
    setSelected((prev) => { const next = new Set(prev); on ? next.add(id) : next.delete(id); return next; });

  async function remove(row: Row) {
    if (!api) return;
    if (!confirm(t("x.confirmDelete", { label: res!.itemLabel }))) return;
    const r = await fetch(`${api}/${row[idField]}`, { method: "DELETE" });
    setMessage(r.ok
      ? { text: t("x.deleted"), ok: true }
      : { text: `${t("x.deleteFailPrefix")}${(await r.json().catch(() => ({}))).message ?? r.status}`, ok: false });
    void reload();
  }

  function blank(): Row {
    const row: Row = {};
    for (const f of res!.fields) {
      // 확장이 정한 처음 값 — 숫자 칸의 null 은 "비우면 다른 곳의 값을 따른다" 다(0 으로 시작하면 저장만 해도 "없음" 이 된다)
      if (f.defaultValue !== undefined) row[f.name] = f.defaultValue;
      else if (f.type === "boolean") row[f.name] = false;
      else if (f.type === "number" || f.type === "money") row[f.name] = 0;
      else if (f.type === "select") row[f.name] = f.required ? (f.options?.[0]?.value ?? "") : "";
      else row[f.name] = "";
    }
    return row;
  }

  if (error) return <div><h1>{t("common.error")}</h1><p style={{ color: "var(--color-danger)" }}>{error}</p></div>;
  if (!res) return <p>{t("common.loading")}</p>;

  // 설정 화면은 행이 하나다 — 목록·페이지·선택을 그리지 않는다
  if (res.kind === "settings") return <ResourceSettings resource={res} />;
  if (res.kind === "report") return <ReportView resource={res} />;

  /*
   * 목록 열. 이미지 칸은 맨 앞에 축소판으로 선다 — 상품 목록이 글자뿐이면 운영자는 이름을
   * 읽어야 상품을 알아본다(카페24·스마트스토어 목록은 사진이 첫 열이다). 폼의 칸 순서는 그대로다.
   */
  const listFields = [
    ...res.fields.filter((f) => f.inList && f.type === "image"),
    ...res.fields.filter((f) => f.inList && f.type !== "image"),
  ];
  const can = { create: true, update: true, delete: true, ...res.can };
  const hasBulk = Boolean(res.bulkActions?.length);
  const allChecked = rows.length > 0 && rows.every((r) => selected.has(String(r[idField])));

  return (
    <div>
      <div style={{ display: "flex", alignItems: "center", gap: 12 }}>
        <h1 style={{ margin: 0, flex: 1 }}>
          {res.title} <span style={{ color: "var(--color-muted)", fontSize: 15 }}>{t("x.countN", { n: total })}</span>
        </h1>
        {/*
          * 내려받기는 **지금 좁힌 그대로**다 — "이 분류만 내려받아 가격을 고친다". 첨부 응답이므로
          * 링크로 연다(쿠키가 함께 간다). 경로는 basePath 아래만 받는다.
          */}
        {res.exportTo && api && !editing && res.exportTo.path.startsWith("/") && !res.exportTo.path.startsWith("//") && (
          <a href={`${api}${res.exportTo.path}?${(() => {
            const qs = new URLSearchParams();
            for (const [k, v] of Object.entries(filterValues)) if (v) qs.set(k, v);
            if (search) qs.set("q", search);
            return qs.toString();
          })()}`} download style={{ ...btn, color: "inherit", textDecoration: "none" }}>{res.exportTo.label}</a>
        )}
        {res.importFrom && !editing && (
          <button onClick={() => setImporting(true)} style={btn}>{res.importFrom.label}</button>
        )}
        {can.create && !editing && (
          <button onClick={() => openEditing(blank())} style={btn}>{t("x.addItem", { label: res.itemLabel })}</button>
        )}
      </div>
      {importing && res.importFrom && api && (
        <ImportDialog spec={res.importFrom} api={api} onClose={() => setImporting(false)}
          onDone={() => { setImporting(false); setPage(1); void reload(); }} />
      )}
      {res.description && <p style={{ color: "var(--color-text-soft)", fontSize: 14 }}>{res.description}</p>}
      {/*
        * 성공과 실패를 함께 들고 다닌다. 전에는 색이 하나뿐이라 "저장 실패: …" 가
        * 초록으로 떴고 role 도 없어 스크린리더에는 아무것도 가지 않았다 —
        * 이 화면은 스물네 개 관리 리소스가 모두 쓴다.
        */}
      {message && (
        <p role={message.ok ? "status" : "alert"}
           style={{ color: message.ok ? "var(--color-success)" : "var(--color-danger)" }}>{message.text}</p>
      )}

      {editing ? (
        <ResourceForm
          resource={res}
          value={editing}
          onChange={setEditing}
          onSave={save}
          onCancel={cancelEdit}
        />
      ) : (
        <>
          {res.searchable && (
            <form
              style={{ display: "flex", gap: 6, margin: "0 0 10px" }}
              onSubmit={(e) => {
                e.preventDefault();
                setPage(1); // 3쪽에서 좁히면 빈 화면이 나온다
                setSearch(query.trim());
              }}
            >
              <input
                type="search"
                value={query}
                onChange={(e) => setQuery(e.target.value)}
                placeholder={res.searchable.placeholder ?? t("x.searchPlaceholder")}
                aria-label={t("x.search")}
                style={{ flex: "0 1 320px", padding: "7px 10px", borderRadius: 6, border: "1px solid var(--color-line-strong)" }}
              />
              <button type="submit" style={btnSm}>{t("x.search")}</button>
              {search && (
                <button type="button" style={btnSm}
                  onClick={() => { setPage(1); setQuery(""); setSearch(""); }}>{t("x.searchClear")}</button>
              )}
            </form>
          )}
          {/* 탭으로 그리는 필터 — 주문 상태처럼 매번 고르는 것. 건수는 목록 응답의 facets */}
          {res.filters?.filter((f) => f.display === "tabs").map((f) => {
            const opts = [...(f.options ?? []), ...(filterOptions[f.name] ?? [])];
            const counts = facets[f.name];
            const cur = filterValues[f.name] ?? "";
            const all = counts ? Object.values(counts).reduce((a, b) => a + b, 0) : null;
            const pick = (v: string) => { setPage(1); setFilterValues((prev) => ({ ...prev, [f.name]: v })); };
            return (
              <div key={f.name} className="brick-x-tabs" role="tablist" aria-label={f.label}>
                {[{ value: "", label: t("x.filterAll") }, ...opts].map((o) => {
                  const n = o.value === "" ? all : (counts ? (counts[o.value] ?? 0) : null);
                  return (
                    <button key={o.value} type="button" role="tab" aria-selected={cur === o.value}
                      className={"brick-x-tab" + (cur === o.value ? " is-on" : "")} onClick={() => pick(o.value)}>
                      {o.label}{n !== null ? <span className="brick-x-tab-n">{n.toLocaleString(localeTag)}</span> : null}
                    </button>
                  );
                })}
              </div>
            );
          })}
          {(res.filters?.filter((f) => f.display !== "tabs").length ?? 0) > 0 && (
            <div style={{ display: "flex", alignItems: "center", gap: 8, flexWrap: "wrap", margin: "0 0 10px" }}>
              {res.filters!.filter((f) => f.display !== "tabs").map((f) => {
                const opts = [...(f.options ?? []), ...(filterOptions[f.name] ?? [])];
                return (
                  <label key={f.name} style={{ fontSize: 13.5, display: "inline-flex", alignItems: "center", gap: 6 }}>
                    <span style={{ color: "var(--color-text-soft)" }}>{f.label}</span>
                    <select value={filterValues[f.name] ?? ""}
                      onChange={(e) => {
                        const v = e.target.value;
                        setPage(1); // 3쪽에서 좁히면 빈 화면이 나온다
                        setFilterValues((prev) => ({ ...prev, [f.name]: v }));
                      }}
                      style={{ padding: "6px 10px", borderRadius: 6, border: "1px solid var(--color-line-strong)" }}>
                      <option value="">{t("x.filterAll")}</option>
                      {opts.map((o) => <option key={o.value} value={o.value}>{o.label}</option>)}
                    </select>
                  </label>
                );
              })}
              {res.filters!.some((f) => f.display !== "tabs" && filterValues[f.name]) && (
                <button onClick={() => {
                  setPage(1);
                  // 탭의 선택은 남긴다 — "초기화" 는 드롭다운 필터를 지우는 단추다
                  setFilterValues((prev) => Object.fromEntries(Object.entries(prev).filter(([k]) => res.filters!.some((f) => f.name === k && f.display === "tabs"))));
                }} style={btnSm}>{t("x.filterClear")}</button>
              )}
            </div>
          )}
          {hasBulk && (
            <div style={{
              display: "flex", alignItems: "center", gap: 8, flexWrap: "wrap", margin: "0 0 10px",
              padding: "10px 12px", borderRadius: 8, background: "var(--color-bg)", border: "1px solid var(--color-line)",
            }}>
              <span style={{ fontSize: 13.5, color: "var(--color-text-soft)" }}>
                {t("x.selectedN", { n: selected.size })}
              </span>
              <select aria-label={t("x.bulkPick")} value={bulkCode} onChange={(e) => setBulkCode(e.target.value)}
                style={{ padding: "6px 10px", borderRadius: 6, border: "1px solid var(--color-line-strong)" }}>
                <option value="">{t("x.bulkPick")}</option>
                {res.bulkActions!.map((a) => <option key={a.code} value={a.code}>{a.label}</option>)}
              </select>
              {bulkAction?.input && (bulkAction.input.type === "textarea" ? (
                /* 붙여넣는 입력은 한 줄 칸에 들어가지 않는다 — 막대 아래로 온전히 내린다 */
                <div style={{ flexBasis: "100%", order: 9 }}>
                  <label style={{ display: "block", fontSize: 13, marginBottom: 4 }}>{bulkAction.input.label}</label>
                  <textarea value={bulkParam} onChange={(e) => setBulkParam(e.target.value)}
                    placeholder={bulkAction.input.placeholder}
                    style={{ width: "100%", height: 110, boxSizing: "border-box", padding: 9, borderRadius: 6,
                             border: "1px solid var(--color-line-strong)", fontFamily: "ui-monospace, Menlo, monospace", fontSize: 13 }} />
                  {bulkAction.input.help && (
                    <div style={{ fontSize: 12.5, color: "var(--color-muted)", marginTop: 4 }}>{bulkAction.input.help}</div>
                  )}
                </div>
              ) : (
                <select aria-label={bulkAction.input.label} value={bulkParam} onChange={(e) => setBulkParam(e.target.value)}
                  style={{ padding: "6px 10px", borderRadius: 6, border: "1px solid var(--color-line-strong)" }}>
                  <option value="">{bulkAction.input.label}</option>
                  {bulkOptions.map((o) => <option key={o.value} value={o.value}>{o.label}</option>)}
                </select>
              ))}
              <button onClick={runBulk} disabled={!bulkAction || selected.size === 0}
                style={{ ...btnSm, ...(bulkAction?.destructive ? { color: "var(--color-danger)", borderColor: "var(--color-danger)" } : {}) }}>
                {t("x.bulkRun")}
              </button>
            </div>
          )}
          <div style={{ overflowX: "auto", background: "var(--color-bg)", borderRadius: 8 }}>
            {/* 좁은 화면에서는 이 표가 카드로 접힌다 (관리 셸 CSS: .brick-x-table) */}
            <table className="brick-x-table" style={{ width: "100%", borderCollapse: "collapse", fontSize: 14 }}>
              <thead>
                <tr style={{ textAlign: "left", borderBottom: "1px solid var(--color-line)" }}>
                  {hasBulk && (
                    <th style={{ padding: 12, width: 36 }}>
                      <input type="checkbox" checked={allChecked} onChange={(e) => toggleAll(e.target.checked)}
                        aria-label={t("x.selectAll")} />
                    </th>
                  )}
                  {listFields.map((f) => (
                    <th key={f.name} style={{ padding: 12, ...(f.type === "image" ? { width: 64 } : null) }}>
                      {f.type === "image" ? <span className="sr-only">{f.label}</span> : f.label}
                    </th>
                  ))}
                  <th style={{ padding: 12, width: 130 }}></th>
                </tr>
              </thead>
              <tbody>
                {rows.map((row, i) => (
                  <tr key={String(row[idField] ?? i)} style={{ borderBottom: "1px solid var(--color-line)" }}>
                    {hasBulk && (
                      <td className="brick-x-pick" data-label="" style={{ padding: 12 }}>
                        <input type="checkbox" checked={selected.has(String(row[idField]))}
                          onChange={(e) => toggleOne(String(row[idField]), e.target.checked)} />
                      </td>
                    )}
                    {/* data-label 은 좁은 화면에서 열 제목을 대신한다 — thead 가 접히므로 */}
                    {listFields.map((f) => f.type === "image" ? (
                      <td key={f.name} className="brick-x-thumb" data-label="" style={{ padding: "8px 12px" }}>
                        <Thumb src={row[f.name]} />
                      </td>
                    ) : (
                      <td key={f.name} data-label={f.label} style={{ padding: 12 }}>{formatCell(row[f.name], f, localeTag, t("x.wonSuffix"))}</td>
                    ))}
                    <td className="brick-x-actions" data-label="" style={{ padding: 12, whiteSpace: "nowrap" }}>
                      {can.update && <button onClick={() => void openEdit(row)} style={btnSm}>{t("common.edit")}</button>}
                      {can.delete && <button onClick={() => remove(row)} style={{ ...btnSm, color: "var(--color-danger)", marginLeft: 6 }}>{t("common.delete")}</button>}
                    </td>
                  </tr>
                ))}
                {!rows.length && (
                  <tr className="brick-x-empty"><td data-label="" colSpan={listFields.length + 1 + (hasBulk ? 1 : 0)} style={{ padding: 24, color: "var(--color-muted)" }}>
                    {/*
                       좁혀서 비었으면 **그렇게 말한다.**
                       "아직 등록된 주문이 없습니다" 는 검색이 빗나갔을 때 거짓말이 된다 —
                       운영자는 가게에 주문이 하나도 없다고 읽는다.
                     */}
                    {search || Object.values(filterValues).some(Boolean)
                      ? t("x.emptySearch")
                      : t("x.emptyItems", { label: res.itemLabel })}
                  </td></tr>
                )}
              </tbody>
            </table>
          </div>
          {total > rows.length && (
            <div style={{ marginTop: 12, display: "flex", gap: 8, alignItems: "center" }}>
              <button style={btnSm} disabled={page <= 1} onClick={() => setPage(page - 1)}>{t("common.prev")}</button>
              <span style={{ fontSize: 13, color: "var(--color-text-soft)" }}>{t("common.pageN", { n: page })}</span>
              <button style={btnSm} disabled={rows.length === 0} onClick={() => setPage(page + 1)}>{t("common.next")}</button>
            </div>
          )}
        </>
      )}
    </div>
  );
}

/* ── 폼: 필드 타입별 입력 위젯 ───────────────────────── */
/**
 * 설정 화면 — 행이 하나뿐인 리소스.
 *
 * `GET basePath` 로 현재 값을 받고 `PUT basePath` 로 저장한다. 목록이 없으므로
 * 처음부터 폼이 펼쳐져 있고, 취소 버튼도 없다 — 돌아갈 목록이 없다.
 *
 * 저장 결과를 응답으로 되받아 화면에 다시 채운다. 서버가 값을 다듬는 경우가
 * 있기 때문이다(배송비 음수를 0 으로, 목록 개수를 4~60 으로). 보낸 값을 그대로
 * 두면 화면과 실제 설정이 어긋난 채로 남는다.
 */
function ResourceSettings({ resource }: { resource: AdminResource }) {
  const t = useAdminT();
  const tag = useLocaleTag();
  const api = `/api/plugins/${resource.plugin}${resource.basePath}`;
  const [value, setValue] = useState<Row | null>(null);
  const [message, setMessage] = useState("");
  const [error, setError] = useState("");

  useEffect(() => {
    fetch(api)
      .then((r) => (r.ok ? r.json() : Promise.reject(new Error(t("x.settingsLoadFail")))))
      .then((d: Row) => setValue(d ?? {}))
      .catch((e: Error) => setError(e.message));
  }, [api]);

  async function save() {
    setMessage(""); setError("");
    const r = await fetch(api, {
      method: "PUT",
      headers: { "content-type": "application/json" },
      body: JSON.stringify(value ?? {}),
    });
    if (!r.ok) {
      const d = await r.json().catch(() => ({}));
      setError((d as { message?: string }).message ?? t("x.saveFail"));
      return;
    }
    const saved = await r.json().catch(() => null);
    if (saved && typeof saved === "object") setValue(saved as Row);
    setMessage(t("x.saved"));
  }

  if (error && !value) return <div><h1>{t("common.error")}</h1><p style={{ color: "var(--color-danger)" }}>{error}</p></div>;
  if (!value) return <p>{t("common.loading")}</p>;

  return (
    <div>
      <h1 style={{ margin: 0 }}>{resource.title}</h1>
      {resource.description && <p style={{ color: "var(--color-text-soft)", fontSize: 14 }}>{resource.description}</p>}
      {message && <p role="status" style={{ color: "var(--color-success)" }}>{message}</p>}
      {error && <p role="alert" style={{ color: "var(--color-danger)" }}>{error}</p>}
      <div style={{ background: "var(--color-bg)", borderRadius: 8, padding: 24, maxWidth: 680 }}>
        {/*
          설정 화면에서는 readOnly 를 **숨기지 않고 보여준다**. 목록의 편집 폼에서는
          숨기는 것이 맞다(행마다 붙는 id 같은 계산 열을 폼에 늘어놓을 이유가 없다).
          그런데 설정 화면에는 목록이 없으므로, 숨기면 그 값을 볼 곳이 아예 사라진다.
          토스페이먼츠의 "시크릿 키 설정됨"이 그랬다 — 키는 저장 뒤 다시 표시되지
          않는 것이 옳지만, 그래서 운영자는 **키가 이미 들어 있는지조차** 알 수 없었다.
          결제가 안 될 때 키를 다시 붙여 넣어 볼지 다른 곳을 볼지 판단할 근거가 없다.
        */}
        {resource.fields.map((f) => (
          <div key={f.name} style={{ marginBottom: 16 }}>
            <label htmlFor={`x-set-${f.name}`} style={{ display: "block", fontSize: 14, fontWeight: 600 }}>
              {f.label}{f.required && <span style={{ color: "var(--color-danger)" }}> *</span>}
            </label>
            {f.readOnly ? (
              <div id={`x-set-${f.name}`} style={{ padding: "9px 0", color: "var(--color-text-soft)" }}>
                {formatCell(value[f.name], f, tag, t("x.wonSuffix"))}
              </div>
            ) : (
              <FieldInput
                id={`x-set-${f.name}`}
                field={f}
                value={value[f.name]}
                onChange={(v) => setValue({ ...value, [f.name]: v })}
              />
            )}
            {f.help && <div style={{ fontSize: 12.5, color: "var(--color-muted)", marginTop: 4 }}>{f.help}</div>}
          </div>
        ))}
        <button onClick={save} style={{ ...btn, fontWeight: 700, marginTop: 8 }}>{t("common.save")}</button>
      </div>
    </div>
  );
}

function ResourceForm(props: {
  resource: AdminResource;
  value: Row;
  onChange: (r: Row) => void;
  onSave: () => void;
  onCancel: () => void;
}) {
  const t = useAdminT();
  const { resource, value, onChange } = props;
  const set = (name: string, v: unknown) => onChange({ ...value, [name]: v });

  return (
    <div style={{ background: "var(--color-bg)", borderRadius: 8, padding: 24, maxWidth: 680 }}>
      <h2 style={{ marginTop: 0 }}>{value[resource.idField ?? "id"] ? t("x.editItem", { label: resource.itemLabel }) : t("x.newItem", { label: resource.itemLabel })}</h2>
      {/*
        라벨은 `htmlFor` 로 입력과 **연결**해야 한다. 눈으로는 위아래로 붙어 있어 보이지만,
        연결이 없으면 스크린리더는 각 칸이 무엇인지 읽지 못하고 "편집 텍스트"라고만 한다
        (관리 폼 열두 칸이 전부 그랬다). 라벨을 눌러 입력으로 초점이 가는 것도 이 연결이다.
      */}
      {resource.fields.filter((f) => !f.readOnly).map((f) => (
        <div key={f.name} style={{ marginBottom: 16 }}>
          <label htmlFor={`x-field-${f.name}`} style={{ display: "block", fontSize: 14, fontWeight: 600 }}>
            {f.label}{f.required && <span style={{ color: "var(--color-danger)" }}> *</span>}
          </label>
          <FieldInput id={`x-field-${f.name}`} field={f} value={value[f.name]} onChange={(v) => set(f.name, v)} />
          {f.help && <div style={{ fontSize: 12.5, color: "var(--color-muted)", marginTop: 4 }}>{f.help}</div>}
        </div>
      ))}
      <div style={{ display: "flex", gap: 8, marginTop: 24 }}>
        <button onClick={props.onSave} style={{ ...btn, fontWeight: 700 }}>{t("common.save")}</button>
        <button onClick={props.onCancel} style={btn}>{t("common.cancel")}</button>
      </div>
    </div>
  );
}

/** 입력칸의 공용 모양 — 사진 필드가 같은 모양을 써야 한다 */
const inputBase = {
  width: "100%", padding: 9, marginTop: 4, boxSizing: "border-box" as const,
  border: "1px solid var(--color-line-strong)", borderRadius: 6,
};

function FieldInput({ id, field, value, onChange }: { id: string; field: AdminField; value: unknown; onChange: (v: unknown) => void }) {
  const t = useAdminT();
  const base = inputBase;

  // 비밀 값은 타입보다 먼저 본다 — 가려야 하는 것은 가린 채로 두고, 빈칸은 "변경 없음"이다
  if (field.secret) {
    return (
      <input id={id} type="password" autoComplete="new-password" style={base}
        value={String(value ?? "")} placeholder={field.placeholder ?? t("x.secretPh")}
        onChange={(e) => onChange(e.target.value)} />
    );
  }

  switch (field.type) {
    case "boolean":
      return <input id={id} type="checkbox" checked={Boolean(value)} onChange={(e) => onChange(e.target.checked)} style={{ marginTop: 6 }} />;
    case "number":
    case "money":
      return (
        <div style={{ display: "flex", alignItems: "center", gap: 6 }}>
          <input id={id} type="number" style={base} value={String(value ?? "")} placeholder={field.placeholder}
            onChange={(e) => onChange(e.target.value === "" ? null : Number(e.target.value))} />
          {/* 통화 표시도 언어를 따라간다 (ko "원", en " KRW") */}
          {field.type === "money" && <span style={{ color: "var(--color-text-soft)", whiteSpace: "nowrap" }}>{t("x.wonSuffix")}</span>}
        </div>
      );
    case "select":
      return (
        <select id={id} style={base} value={String(value ?? "")}
          onChange={(e) => onChange(e.target.value === "" ? null : e.target.value)}>
          {/* 필수가 아니면 비울 수 있어야 한다 — 분류를 지정하지 않은 상품이 있다 */}
          {!field.required && <option value="">{t("x.noneOption")}</option>}
          {field.options?.map((o) => <option key={o.value} value={o.value}>{o.label}</option>)}
        </select>
      );
    case "textarea":
      return <textarea id={id} style={{ ...base, height: 100 }} value={String(value ?? "")} placeholder={field.placeholder}
        onChange={(e) => onChange(e.target.value)} />;
    case "richtext":
      return <textarea id={id} style={{ ...base, height: 220, fontFamily: "ui-monospace, Menlo, monospace", fontSize: 13 }}
        value={String(value ?? "")} placeholder={field.placeholder ?? t("x.richtextPh")}
        onChange={(e) => onChange(e.target.value)} />;
    case "image":
      return <ImageField id={id} value={value} onChange={onChange} />;
    case "images":
      return <ImageListField id={id} value={value} onChange={onChange} max={field.max ?? 20} />;
    case "date":
      return <input id={id} type="date" style={base} value={String(value ?? "").slice(0, 10)} onChange={(e) => onChange(e.target.value)} />;
    default:
      return <input id={id} style={base} value={String(value ?? "")} placeholder={field.placeholder}
        onChange={(e) => onChange(e.target.value)} />;
  }
}

/**
 * 사진 필드 — 주소를 직접 넣을 수도, 미디어에서 고를 수도 있다.
 *
 * 고르는 길이 없을 때 운영자는 새 탭으로 미디어를 열고 업로드한 뒤 주소를 복사해 돌아와
 * 붙여야 했다. 상품 하나에 사진 한 장이면 그 왕복이 한 번이지만, 스무 개를 등록하는 날에는
 * 스무 번이다. 주소 입력을 없애지는 않는다 — 외부 사진을 쓰는 운영자가 있다.
 */
function ImageField({ id, value, onChange }: { id: string; value: unknown; onChange: (v: unknown) => void }) {
  const t = useAdminT();
  const [picking, setPicking] = useState(false);
  const url = typeof value === "string" ? value : "";
  return (
    <div>
      <div style={{ display: "flex", gap: 8, alignItems: "stretch" }}>
        <input id={id} style={{ ...inputBase, flex: 1 }} value={url} placeholder="/uploads/... 또는 https://..."
          onChange={(e) => onChange(e.target.value)} />
        <button type="button" onClick={() => setPicking(true)}
          style={{ padding: "0 12px", border: "1px solid var(--color-line)", borderRadius: 6,
                   background: "var(--color-bg)", cursor: "pointer", whiteSpace: "nowrap" }}>
          {t("x.pickFromMedia")}
        </button>
      </div>
      {url && <img src={url} alt="" style={{ maxHeight: 90, marginTop: 8, borderRadius: 6 }} />}
      <div style={{ fontSize: 12.5, color: "var(--color-muted)", marginTop: 4 }}>
        {/* 링크는 손가락으로 누를 수 있어야 한다 — 32×15 였다 */}
        <a href="/admin/media" target="_blank"
          style={{ display: "inline-block", padding: "6px 0", minHeight: 28 }}>{t("x.mediaLink")}</a> — {t("x.imageHint")}
      </div>
      {picking && <MediaPicker onClose={() => setPicking(false)} onPick={(picked) => { onChange(picked); setPicking(false); }} />}
    </div>
  );
}

/**
 * 사진 여러 장 — 값은 "한 줄에 주소 하나"인 문자열이다.
 *
 * 모양을 바꾸지 않는 이유: 서버는 이미 그 문자열을 파싱하고 있고(상품의 추가 이미지 20장),
 * 배열로 바꾸면 API·마이그레이션·기존 데이터가 전부 딸려 온다. 바뀐 것은 **편집하는 방법**
 * 뿐이다 — 주소를 스무 번 복사해 붙이던 것을 한 번에 고르고 순서로 정렬한다.
 */
function ImageListField({ id, value, onChange, max }: { id: string; value: unknown; onChange: (v: unknown) => void; max: number }) {
  const t = useAdminT();
  const [picking, setPicking] = useState(false);
  const [manual, setManual] = useState("");
  const list = String(value ?? "").split("\n").map((v) => v.trim()).filter(Boolean);
  const write = (next: string[]) => onChange(next.slice(0, max).join("\n"));
  const move = (i: number, by: number) => {
    const next = [...list];
    const j = i + by;
    if (j < 0 || j >= next.length) return;
    [next[i], next[j]] = [next[j], next[i]];
    write(next);
  };
  return (
    <div>
      <div style={{ display: "flex", gap: 8, alignItems: "center", marginTop: 4, flexWrap: "wrap" }}>
        <button id={id} type="button" onClick={() => setPicking(true)}
          style={{ padding: "7px 12px", border: "1px solid var(--color-line)", borderRadius: 6,
                   background: "var(--color-bg)", cursor: "pointer" }}>
          {t("x.pickFromMedia")}
        </button>
        <span style={{ fontSize: 12.5, color: "var(--color-muted)" }}>{t("x.imagesCount", { n: list.length, max })}</span>
      </div>
      {list.length > 0 && (
        <div style={{ display: "grid", gridTemplateColumns: "repeat(auto-fill,minmax(96px,1fr))", gap: 10, marginTop: 10 }}>
          {list.map((url, i) => (
            <div key={`${url}-${i}`} style={{ border: "1px solid var(--color-line)", borderRadius: 8, overflow: "hidden",
                                              background: "var(--color-bg)", position: "relative" }}>
              <img src={url} alt="" loading="lazy" decoding="async"
                style={{ width: "100%", aspectRatio: "1", objectFit: "cover", display: "block" }} />
              {/* 첫 장이 대표가 된다 — 순서가 뜻을 가지므로 옮길 수단을 함께 둔다 */}
              <div style={{ display: "flex", gap: 2, padding: 3, justifyContent: "center" }}>
                <button type="button" onClick={() => move(i, -1)} disabled={i === 0} aria-label={t("x.moveLeft")}
                  style={{ cursor: i > 0 ? "pointer" : "default", padding: "1px 6px" }}>←</button>
                <button type="button" onClick={() => move(i, 1)} disabled={i === list.length - 1} aria-label={t("x.moveRight")}
                  style={{ cursor: i < list.length - 1 ? "pointer" : "default", padding: "1px 6px" }}>→</button>
                <button type="button" onClick={() => write(list.filter((_, j) => j !== i))} aria-label={t("common.delete")}
                  style={{ cursor: "pointer", padding: "1px 6px" }}>✕</button>
              </div>
              {i === 0 && (
                <span style={{ position: "absolute", top: 4, left: 4, fontSize: 10.5, fontWeight: 700, padding: "2px 5px",
                               borderRadius: 4, background: "rgba(20,20,28,.78)", color: "#fff" }}>{t("x.mainImage")}</span>
              )}
            </div>
          ))}
        </div>
      )}
      {/* 외부 사진을 쓰는 운영자를 막지 않는다 */}
      <div style={{ display: "flex", gap: 6, marginTop: 10 }}>
        <input style={{ ...inputBase, marginTop: 0, flex: 1 }} value={manual} placeholder="https://... 또는 /uploads/..."
          onChange={(e) => setManual(e.target.value)}
          onKeyDown={(e) => {
            if (e.key !== "Enter") return;
            e.preventDefault();
            if (manual.trim()) { write([...list, manual.trim()]); setManual(""); }
          }} />
        <button type="button" disabled={!manual.trim()}
          onClick={() => { write([...list, manual.trim()]); setManual(""); }}
          style={{ padding: "0 12px", border: "1px solid var(--color-line)", borderRadius: 6,
                   background: "var(--color-bg)", cursor: manual.trim() ? "pointer" : "default" }}>
          {t("x.addUrl")}
        </button>
      </div>
      {picking && (
        <MediaPicker multiple onClose={() => setPicking(false)}
          onPickMany={(urls) => { write([...list, ...urls]); setPicking(false); }} />
      )}
    </div>
  );
}

/**
 * 붙여넣어 여러 행을 등록·수정한다.
 *
 * 파일 업로드가 아니라 붙여넣기인 이유: 실무의 원본은 엑셀이고, 거기서 범위를 복사하면
 * 탭으로 구분된 텍스트가 그대로 온다. 파일로 받으면 "다른 이름으로 저장 → 형식 고르기 →
 * 업로드"가 앞에 붙는데, 그 세 단계에서 사람이 가장 많이 미끄러진다.
 */
function ImportDialog({ spec, api, onClose, onDone }: {
  spec: { path: string; label: string; help?: string; sample?: string };
  api: string;
  onClose: () => void;
  onDone: () => void;
}) {
  const t = useAdminT();
  const [text, setText] = useState("");
  const [busy, setBusy] = useState(false);
  const [result, setResult] = useState<{ created: number; updated: number; failed: Array<{ line: number; message: string }> } | null>(null);
  const [error, setError] = useState("");

  /*
   * 닫을 때 **결과가 있었으면 목록을 새로 읽는다.** 실패가 섞여 있어도 성공한 줄은 이미
   * 들어갔으므로, 그냥 닫으면 운영자는 옛 목록을 보며 "안 들어갔나?" 하게 된다.
   */
  const finish = result ? onDone : onClose;
  const dialogRef = useModalFocus<HTMLDivElement>(finish);

  async function run() {
    setBusy(true);
    setError("");
    const r = await fetch(`${api}${spec.path}`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ text }),
    });
    const d = await r.json().catch(() => ({}));
    setBusy(false);
    if (!r.ok) { setError(String(d.message ?? r.status)); return; }
    setResult({ created: Number(d.created ?? 0), updated: Number(d.updated ?? 0), failed: Array.isArray(d.failed) ? d.failed : [] });
  }

  return (
    <div ref={dialogRef} role="dialog" aria-modal="true" aria-label={spec.label}
      onClick={(e) => { if (e.target === e.currentTarget) finish(); }}
      style={{ position: "fixed", inset: 0, zIndex: 70, background: "rgba(10,10,14,.55)",
               display: "flex", alignItems: "center", justifyContent: "center", padding: "min(4vh, 32px) min(4vw, 32px)" }}>
      <div style={{ background: "var(--color-bg-sunken, #fff)", borderRadius: 10, padding: 18,
                    width: "min(760px, 100%)", maxHeight: "100%", overflow: "auto" }}>
        <div style={{ display: "flex", alignItems: "center", gap: 10, marginBottom: 12 }}>
          <strong style={{ fontSize: 15 }}>{spec.label}</strong>
          <button type="button" onClick={finish} style={{ marginLeft: "auto", padding: "6px 12px",
            border: "1px solid var(--color-line)", borderRadius: 6, background: "var(--color-bg)", cursor: "pointer" }}>
            {t("common.close")}
          </button>
        </div>
        {spec.help && <p style={{ fontSize: 13, color: "var(--color-text-soft)", margin: "0 0 10px", whiteSpace: "pre-wrap" }}>{spec.help}</p>}
        <textarea value={text} onChange={(e) => setText(e.target.value)} placeholder={spec.sample}
          style={{ width: "100%", height: 220, boxSizing: "border-box", padding: 10, borderRadius: 6,
                   border: "1px solid var(--color-line-strong)", fontFamily: "ui-monospace, Menlo, monospace", fontSize: 12.5 }} />
        <div style={{ display: "flex", gap: 8, alignItems: "center", marginTop: 10 }}>
          <button type="button" onClick={run} disabled={busy || !text.trim()}
            style={{ padding: "8px 14px", borderRadius: 6, border: 0, fontWeight: 700,
                     background: text.trim() ? "var(--color-primary, #d0402c)" : "var(--color-line)",
                     color: text.trim() ? "#fff" : "var(--color-muted)", cursor: text.trim() ? "pointer" : "default" }}>
            {busy ? t("x.importRunning") : t("x.importRun")}
          </button>
          {result && (
            <span role="status" style={{ fontSize: 13.5 }}>
              {t("x.importResult", { c: result.created, u: result.updated, f: result.failed.length })}
            </span>
          )}
          {error && <span role="alert" style={{ fontSize: 13.5, color: "var(--color-danger)" }}>{error}</span>}
        </div>
        {/*
          * 실패한 줄은 번호와 이유를 함께 — 그것 없이는 이백 줄에서 무엇을 고칠지 모른다.
          * 읽어주지 않음: 위의 결과 요약(role="status")이 "몇 건 실패"까지 말한다.
          * 여기까지 라이브 영역으로 두면 스무 줄을 통째로 읽어 버린다.
          */}
        {result && result.failed.length > 0 && (
          <ul style={{ margin: "10px 0 0", padding: "0 0 0 18px", fontSize: 13, color: "var(--color-danger)" }}>
            {result.failed.slice(0, 20).map((f, i) => <li key={i}>{t("x.importLine", { n: f.line })}: {f.message}</li>)}
            {result.failed.length > 20 && <li>{t("x.importMoreFailed", { n: result.failed.length - 20 })}</li>}
          </ul>
        )}
        {result && (
          <div style={{ marginTop: 12 }}>
            <button type="button" onClick={onDone} style={{ padding: "8px 14px", borderRadius: 6,
              border: "1px solid var(--color-line)", background: "var(--color-bg)", cursor: "pointer" }}>
              {t("x.importDoneClose")}
            </button>
          </div>
        )}
      </div>
    </div>
  );
}

interface PickerRow { id: string; url: string; thumbUrl?: string; fileName: string; contentType: string }

/**
 * 미디어에서 사진 고르기 — 격자는 썸네일로 그리고, 고른 값은 원본 주소다.
 * (저장할 때 서버가 대응하는 썸네일을 찾아 적으므로 목록은 알아서 작은 사진을 쓴다.)
 *
 * `multiple` 이면 여러 장을 담아 한 번에 돌려준다. 한 장씩 닫고 다시 여는 것은
 * 스무 장을 고르는 날에 스무 번의 왕복이다.
 */
function MediaPicker({ onPick, onPickMany, onClose, multiple }: {
  onPick?: (url: string) => void;
  onPickMany?: (urls: string[]) => void;
  onClose: () => void;
  multiple?: boolean;
}) {
  const t = useAdminT();
  const [chosen, setChosen] = useState<string[]>([]);
  const [data, setData] = useState<{ items: PickerRow[]; total: number; pageSize: number }>({ items: [], total: 0, pageSize: 40 });
  const [page, setPage] = useState(1);
  const [busy, setBusy] = useState("");
  const [failed, setFailed] = useState(false);
  const fileRef = useRef<HTMLInputElement>(null);

  const load = useCallback((p: number) => {
    fetch(`/api/media?page=${p}`).then((r) => r.json()).then(setData).catch(() => undefined);
  }, []);
  useEffect(() => load(page), [load, page]);
  const dialogRef = useModalFocus<HTMLDivElement>(onClose);

  async function upload() {
    const file = fileRef.current?.files?.[0];
    if (!file) return;
    setFailed(false);
    setBusy(t("x.uploading"));
    const fd = new FormData();
    fd.append("file", file);
    const res = await fetch("/api/media/upload", { method: "POST", body: fd });
    const body = await res.json().catch(() => ({}));
    setBusy("");
    if (fileRef.current) fileRef.current.value = "";
    // 실패는 "올리는 중" 과 같은 회색 안내로 묻히면 안 된다
    if (!res.ok || !body.url) { setFailed(true); setBusy(`${t("common.failPrefix")}${body.message ?? res.status}`); return; }
    // 올리자마자 쓰려고 올린 것이다 — 고르는 손을 한 번 더 요구하지 않는다
    if (multiple) { setChosen((c) => [...c, String(body.url)]); load(page); }
    else onPick?.(String(body.url));
  }

  const images = data.items.filter((f) => f.contentType?.startsWith("image/"));
  const lastPage = Math.max(1, Math.ceil(data.total / (data.pageSize || 40)));
  return (
    <div ref={dialogRef} role="dialog" aria-modal="true" aria-label={t("x.pickFromMedia")}
      onClick={(e) => { if (e.target === e.currentTarget) onClose(); }}
      style={{ position: "fixed", inset: 0, zIndex: 70, background: "rgba(10,10,14,.55)",
               display: "flex", alignItems: "center", justifyContent: "center", padding: "min(4vh, 32px) min(4vw, 32px)" }}>
      <div style={{ background: "var(--color-bg-sunken, #fff)", borderRadius: 10, padding: 18,
                    width: "min(880px, 100%)", maxHeight: "100%", overflow: "auto" }}>
        <div style={{ display: "flex", alignItems: "center", gap: 10, flexWrap: "wrap", marginBottom: 14 }}>
          <strong style={{ fontSize: 15 }}>{t("x.pickFromMedia")}</strong>
          <span style={{ marginLeft: "auto", display: "flex", gap: 8, alignItems: "center" }}>
            <input ref={fileRef} type="file" accept="image/*" onChange={upload} style={{ fontSize: 13 }} />
            <button type="button" onClick={onClose}
              style={{ padding: "6px 12px", border: "1px solid var(--color-line)", borderRadius: 6,
                       background: "var(--color-bg)", cursor: "pointer" }}>{t("common.close")}</button>
          </span>
        </div>
        {busy && (
          <p role={failed ? "alert" : undefined}
             style={{ fontSize: 13, color: failed ? "var(--color-danger)" : "var(--color-muted)" }}>{busy}</p>
        )}
        {images.length === 0
          ? <p style={{ color: "var(--color-muted)", fontSize: 13, padding: "24px 0" }}>{t("x.noImages")}</p>
          : (
            <div style={{ display: "grid", gridTemplateColumns: "repeat(auto-fill,minmax(120px,1fr))", gap: 12 }}>
              {images.map((f) => {
                const on = chosen.includes(f.url);
                return (
                <button key={f.id} type="button" title={f.fileName}
                  onClick={() => multiple
                    ? setChosen((c) => on ? c.filter((u) => u !== f.url) : [...c, f.url])
                    : onPick?.(f.url)}
                  style={{ padding: 0, borderRadius: 8, overflow: "hidden", position: "relative",
                           border: on ? "2px solid var(--color-primary, #d0402c)" : "1px solid var(--color-line)",
                           background: "var(--color-bg)", cursor: "pointer", display: "block" }}>
                  <img src={f.thumbUrl ?? f.url} alt={f.fileName} loading="lazy" decoding="async"
                    style={{ width: "100%", aspectRatio: "1", objectFit: "cover", display: "block" }} />
                  <span style={{ display: "block", fontSize: 11.5, padding: "5px 6px", overflow: "hidden",
                                 textOverflow: "ellipsis", whiteSpace: "nowrap", color: "var(--color-muted)" }}>{f.fileName}</span>
                  {on && (
                    <span style={{ position: "absolute", top: 4, right: 4, width: 20, height: 20, borderRadius: 10,
                                   display: "grid", placeItems: "center", fontSize: 12, fontWeight: 700,
                                   background: "var(--color-primary, #d0402c)", color: "#fff" }}>
                      {chosen.indexOf(f.url) + 1}
                    </span>
                  )}
                </button>
                );
              })}
            </div>
          )}
        {multiple && (
          <div style={{ display: "flex", gap: 8, marginTop: 14, alignItems: "center" }}>
            <button type="button" disabled={chosen.length === 0} onClick={() => onPickMany?.(chosen)}
              style={{ padding: "8px 14px", borderRadius: 6, border: 0, fontWeight: 700,
                       background: chosen.length ? "var(--color-primary, #d0402c)" : "var(--color-line)",
                       color: chosen.length ? "#fff" : "var(--color-muted)",
                       cursor: chosen.length ? "pointer" : "default" }}>
              {t("x.addChosen", { n: chosen.length })}
            </button>
            {chosen.length > 0 && (
              <button type="button" onClick={() => setChosen([])} style={{ padding: "8px 12px", cursor: "pointer" }}>
                {t("x.clearChosen")}
              </button>
            )}
            <span style={{ fontSize: 12.5, color: "var(--color-muted)" }}>{t("x.pickOrderHint")}</span>
          </div>
        )}
        {lastPage > 1 && (
          <div style={{ display: "flex", gap: 8, marginTop: 14, alignItems: "center" }}>
            <button type="button" disabled={page <= 1} onClick={() => setPage(page - 1)}
              style={{ padding: "6px 10px", cursor: page > 1 ? "pointer" : "default" }}>{t("common.prev")}</button>
            <span style={{ fontSize: 13, color: "var(--color-muted)" }}>{page} / {lastPage}</span>
            <button type="button" disabled={page >= lastPage} onClick={() => setPage(page + 1)}
              style={{ padding: "6px 10px", cursor: page < lastPage ? "pointer" : "default" }}>{t("common.next")}</button>
          </div>
        )}
      </div>
    </div>
  );
}

/**
 * 목록 셀 표기.
 *
 * 숫자·날짜·금액은 **사이트 언어**를 따른다. ko-KR 로 못박혀 있어서 영어로 쓰는
 * 운영자도 "12,000원" 과 한국식 날짜를 봤다 (손님 화면은 이미 고쳤다 — 관리
 * 화면만 남아 있었다).
 */
/**
 * 목록의 축소판 — http(s) 로 풀리는 주소만 그린다(브라우저의 해석으로 — 문자열 규칙은 "/\\evil" 를 잘못 읽는다).
 * 없으면 빈 자리(열 폭이 흔들리지 않게).
 */
function Thumb({ src }: { src: unknown }) {
  const url = typeof src === "string" ? src.trim() : "";
  let ok = false;
  try { ok = url !== "" && /^https?:$/.test(new URL(url, window.location.href).protocol); } catch { ok = false; }
  return ok
    ? <img src={url} alt="" loading="lazy" width={44} height={44} className="brick-x-thumb-img" />
    : <span className="brick-x-thumb-img is-empty" aria-hidden="true" />;
}

function formatCell(v: unknown, f: AdminField, tag: string, won: string): string {
  if (v === null || v === undefined || v === "") return "-";
  if (f.type === "money") return `${Number(v).toLocaleString(tag)}${won}`;
  if (f.type === "boolean") return v ? "✓" : "—";
  if (f.type === "number") return Number(v).toLocaleString(tag);
  if (f.type === "select") {
    if (v === null || v === undefined || v === "") return "";
    // 들여쓰기용 공백은 목록에서 떼고 보여준다
    return (f.options?.find((o) => o.value === String(v))?.label ?? String(v)).replace(/^\u00a0+/, "");
  }
  if (f.type === "date") return new Date(String(v)).toLocaleString(tag);
  const s = String(v);
  return s.length > 60 ? `${s.slice(0, 60)}…` : s;
}

const btn = { cursor: "pointer", padding: "9px 18px", border: "1px solid var(--color-line-strong)", borderRadius: 6, background: "var(--color-bg)" };
const btnSm = { cursor: "pointer", padding: "5px 10px", border: "1px solid var(--color-line-strong)", borderRadius: 5, background: "var(--color-bg)", fontSize: 13 };
