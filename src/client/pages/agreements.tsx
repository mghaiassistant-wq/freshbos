// Agreements clients e-sign (#361): the list and templates (/agreements), the editor for drafts
// (/agreements/new, /agreements/:id/edit) and an agreement's page (/agreements/:id) with its
// signers, audit trail, countersignature and signed PDF. API: /api/agreements (ops/agreements.ts).
import { useEstimateWording } from "../lib/estimate-wording";
import { UnsavedChangesGuard, useUnsavedChanges } from "../components/unsaved-changes";
import { useState } from "react";
import { Navigate, useNavigate, useParams } from "@tanstack/react-router";
import { useQuery, useQueryClient } from "@tanstack/react-query";
import { ArrowLeft, FileSignature, Plus, Trash2 } from "lucide-react";
import {
  AGREEMENT_MERGE_FIELDS,
  AGREEMENT_STATUS_LABELS,
  unknownMergeFields,
} from "../../shared/agreements";
import type { AgreementStatus } from "../../shared/agreements";
import { DOCUMENT_LANGUAGE_NAMES, DOCUMENT_LANGUAGES } from "../../shared/document-i18n";
import { FolderSubTabs } from "../components/kit";
import { RichTextEditor, RichTextView } from "../components/kit/RichText";
import { DecimalField, Field, Modal, TextField } from "../components/form-bits";
import { DatePicker, MoneyInput, Select, Toggle } from "../components/inputs";
import type { Option } from "../components/inputs";
import { SignaturePad, signatureProblem } from "../components/signature-pad";
import type { SignatureValue } from "../components/signature-pad";
import { useToast } from "../components/toast";
import { DataTable, EmptyState, Loading, PageHeader, StatusBadge } from "../components/ui";
import { apiGet, apiSend, errorMessage, useResource, useResourceList } from "../lib/api";
import { ClientPicker } from "../components/client-picker";
import type { GenericRow } from "../lib/api";
import { useCanRequest } from "../lib/can";
import { formatDate } from "../lib/format";
import { usePageTitle } from "../lib/page-title";
import { frequencyLabel } from "./recurring-schedule";
import { currencyOptions } from "./documents/locale";
import { useSession } from "../lib/session";

type AgreementListRow = {
  sourceId: string;
  agreementNumber: string;
  title: string;
  status: AgreementStatus;
  clientSourceId: string | null;
  clientName: string | null;
  signersTotal: number;
  signersSigned: number;
  sentAt: string | null;
  completedAt: string | null;
  expiresOn: string | null;
  createdAt: string;
};

type Signer = {
  sourceId?: string;
  position?: number;
  name: string;
  email: string;
  clientContactSourceId?: string | null;
  status?: string;
  signedAt?: string | null;
  viewedAt?: string | null;
  sentAt?: string | null;
  remindedAt?: string | null;
  reminderCount?: number;
  declineReason?: string | null;
  signature?: { type: string; text: string; image: string | null } | null;
  ip?: string | null;
  userAgent?: string | null;
};

type AgreementDetail = {
  sourceId: string;
  agreementNumber: string;
  title: string;
  bodyHtml: string;
  contentHtml: string | null;
  contentHash: string | null;
  status: AgreementStatus;
  language: string | null;
  clientSourceId: string | null;
  clientName: string | null;
  projectSourceId: string | null;
  estimateSourceId: string | null;
  recurringProfileSourceId: string | null;
  invoiceSourceId: string | null;
  onSignedSendInvoice: boolean;
  onSignedActivateRecurring: boolean;
  amount: string | null;
  currencyCode: string | null;
  effectiveDate: string | null;
  expiresOn: string | null;
  signingOrder: boolean;
  requiresCountersign: boolean;
  reminderDays: number | null;
  countersignJson: Record<string, unknown> | null;
  sentAt: string | null;
  completedAt: string | null;
  declinedAt: string | null;
  voidedAt: string | null;
  voidReason: string | null;
  signedPdfHash: string | null;
  onSignedResult: Record<string, { ok: boolean; error?: string }> | null;
  signers: Signer[];
  intact: boolean;
  preview: { title: string; html: string; empty: string[]; unknown: string[] } | null;
  trail: Array<{ at: string; text: string; details: string }>;
};

type Template = {
  sourceId: string;
  name: string;
  title: string;
  bodyHtml: string;
  updatedAt: string;
};

const SIGNER_STATUS_LABELS: Record<string, string> = {
  pending: "Not sent",
  waiting: "Not sent",
  sent: "Sent",
  viewed: "Viewed",
  signed: "Signed",
  declined: "Declined",
};
const signerStatusLabel = (s: string | undefined) => (s ? (SIGNER_STATUS_LABELS[s] ?? s) : "");
const statusLabel = (s: string) => AGREEMENT_STATUS_LABELS[s as AgreementStatus] ?? s;
const dateTime = (iso: string | null | undefined) =>
  iso ? new Date(iso).toLocaleString(undefined, { dateStyle: "medium", timeStyle: "short" }) : "";

function useAgreement(sourceId: string | undefined) {
  return useQuery({
    enabled: Boolean(sourceId),
    queryKey: ["agreement", sourceId],
    queryFn: () =>
      apiGet<{ data: AgreementDetail }>(`/api/agreements/${encodeURIComponent(sourceId!)}`).then(
        (r) => r.data,
      ),
  });
}

function useTemplates() {
  return useQuery({
    queryKey: ["agreement-templates"],
    queryFn: () => apiGet<{ data: Template[] }>("/api/agreements/templates").then((r) => r.data),
  });
}

// ============================================================================
// List and templates
// ============================================================================

export function AgreementsPage() {
  const navigate = useNavigate();
  const can = useCanRequest();
  const [tab, setTab] = useState<"agreements" | "templates">("agreements");
  const [status, setStatus] = useState("");
  // ?client=<id> (from a client's Agreements tab) opens the list filtered to that client.
  const [client, setClient] = useState(() =>
    typeof window === "undefined"
      ? ""
      : (new URLSearchParams(window.location.search).get("client") ?? ""),
  );
  const list = useQuery({
    queryKey: ["agreements"],
    queryFn: () => apiGet<{ data: AgreementListRow[] }>("/api/agreements").then((r) => r.data),
  });
  const templates = useTemplates();
  const [editing, setEditing] = useState<Template | "new" | null>(null);
  const canCreate = can("POST", "/api/agreements");
  const rows = (list.data ?? []).filter(
    (r) => (!status || r.status === status) && (!client || r.clientSourceId === client),
  );
  const clientOptions = [
    ...new Map(
      (list.data ?? [])
        .filter((r) => r.clientSourceId)
        .map((r) => [r.clientSourceId!, r.clientName ?? r.clientSourceId!]),
    ),
  ].sort((a, b) => a[1].localeCompare(b[1]));

  return (
    <>
      <PageHeader
        title="Agreements"
        description="Contracts and agreements your clients sign online, with a signed PDF and audit trail."
        actions={
          canCreate ? (
            tab === "templates" ? (
              <button type="button" className="btn primary" onClick={() => setEditing("new")}>
                <Plus size={16} /> New template
              </button>
            ) : (
              <button
                type="button"
                className="btn primary"
                onClick={() => void navigate({ to: "/agreements/new" })}
              >
                <Plus size={16} /> New agreement
              </button>
            )
          ) : null
        }
      />
      <FolderSubTabs
        tabs={[
          { value: "agreements", label: "Agreements", count: list.data?.length ?? 0 },
          { value: "templates", label: "Templates", count: templates.data?.length ?? 0 },
        ]}
        value={tab}
        onChange={(v) => setTab(v as "agreements" | "templates")}
      />
      {tab === "agreements" ? (
        <div className="card">
          <div style={{ padding: "12px 16px", display: "flex", gap: 8, alignItems: "center" }}>
            <label htmlFor="agreement-status" className="muted" style={{ fontSize: 13 }}>
              Status
            </label>
            <select
              id="agreement-status"
              className="input"
              style={{ width: 220 }}
              value={status}
              onChange={(e) => setStatus(e.target.value)}
            >
              <option value="">All</option>
              {Object.entries(AGREEMENT_STATUS_LABELS).map(([k, v]) => (
                <option key={k} value={k}>
                  {v}
                </option>
              ))}
            </select>
            <label
              htmlFor="agreement-client"
              className="muted"
              style={{ fontSize: 13, marginLeft: 8 }}
            >
              Client
            </label>
            <select
              id="agreement-client"
              className="input"
              style={{ width: 240 }}
              value={client}
              onChange={(e) => setClient(e.target.value)}
            >
              <option value="">All clients</option>
              {client && !clientOptions.some(([id]) => id === client) ? (
                <option value={client}>This client</option>
              ) : null}
              {clientOptions.map(([id, name]) => (
                <option key={id} value={id}>
                  {name}
                </option>
              ))}
            </select>
          </div>
          {list.isLoading ? (
            <Loading />
          ) : (
            <DataTable<AgreementListRow>
              rows={rows}
              rowKey={(r) => r.sourceId}
              onRowClick={(r) =>
                void navigate({
                  to: "/agreements/$agreementId",
                  params: { agreementId: r.sourceId },
                })
              }
              emptyMessage="No agreements yet. Create one, or start from a template."
              columns={[
                {
                  key: "number",
                  header: "Number",
                  sortable: true,
                  sortValue: (r) => r.agreementNumber,
                  render: (r) => (
                    <a
                      href={`/agreements/${encodeURIComponent(r.sourceId)}`}
                      onClick={(e) => e.preventDefault()}
                    >
                      {r.agreementNumber}
                    </a>
                  ),
                },
                {
                  key: "title",
                  header: "Title",
                  sortable: true,
                  sortValue: (r) => r.title,
                  render: (r) => r.title,
                },
                { key: "client", header: "Client", render: (r) => r.clientName ?? "—" },
                {
                  key: "status",
                  header: "Status",
                  sortable: true,
                  sortValue: (r) => r.status,
                  render: (r) => <StatusBadge status={statusLabel(r.status)} />,
                },
                {
                  key: "signed",
                  header: "Signed",
                  render: (r) => (r.signersTotal ? `${r.signersSigned} of ${r.signersTotal}` : "—"),
                },
                {
                  key: "sent",
                  header: "Sent",
                  sortable: true,
                  sortValue: (r) => r.sentAt ?? "",
                  render: (r) => (r.sentAt ? formatDate(r.sentAt) : "—"),
                },
              ]}
            />
          )}
        </div>
      ) : (
        <div className="card">
          {templates.isLoading ? (
            <Loading />
          ) : (
            <DataTable<Template>
              rows={templates.data ?? []}
              rowKey={(r) => r.sourceId}
              onRowClick={(r) => (canCreate ? setEditing(r) : undefined)}
              emptyMessage="No templates yet. A template is agreement text you reuse, with merge fields such as {{client.name}}."
              columns={[
                { key: "name", header: "Template", render: (r) => r.name },
                { key: "title", header: "Agreement title", render: (r) => r.title },
                { key: "updated", header: "Updated", render: (r) => formatDate(r.updatedAt) },
              ]}
            />
          )}
        </div>
      )}
      {editing ? (
        <TemplateModal
          template={editing === "new" ? null : editing}
          onClose={() => setEditing(null)}
        />
      ) : null}
    </>
  );
}

function MergeFieldHelp({ onInsert }: { onInsert?: (field: string) => void }) {
  const w = useEstimateWording();
  return (
    <details style={{ fontSize: 13 }}>
      <summary style={{ cursor: "pointer" }}>Merge fields</summary>
      <p className="muted" style={{ margin: "6px 0" }}>
        Filled in when the agreement is sent. Click one to add it where the cursor is.
      </p>
      <div style={{ display: "flex", flexWrap: "wrap", gap: 6 }}>
        {AGREEMENT_MERGE_FIELDS.map((f) => (
          <button
            key={f.key}
            type="button"
            className="btn sm"
            title={w(f.label)}
            // Keep the editor's selection, so the field goes in where the cursor is.
            onMouseDown={(e) => e.preventDefault()}
            onClick={() => onInsert?.(`{{${f.key}}}`)}
          >
            <code>{`{{${f.key}}}`}</code>
          </button>
        ))}
      </div>
    </details>
  );
}

/** Inserts text at the cursor of the focused rich-text editor. */
function insertAtCursor(text: string) {
  const active = document.activeElement as HTMLElement | null;
  if (active?.isContentEditable) document.execCommand("insertText", false, text);
}

function TemplateModal({ template, onClose }: { template: Template | null; onClose: () => void }) {
  const qc = useQueryClient();
  const toast = useToast();
  const can = useCanRequest();
  const [name, setName] = useState(template?.name ?? "");
  const [title, setTitle] = useState(template?.title ?? "");
  const [body, setBody] = useState(template?.bodyHtml ?? "");
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");
  const unknown = unknownMergeFields(`${title} ${body}`);

  const save = async () => {
    setBusy(true);
    setError("");
    try {
      const path = template
        ? `/api/agreements/templates/${encodeURIComponent(template.sourceId)}`
        : "/api/agreements/templates";
      await apiSend(path, template ? "PUT" : "POST", { name, title, bodyHtml: body });
      await qc.invalidateQueries({ queryKey: ["agreement-templates"] });
      toast(template ? "Template saved" : "Template created", "success");
      onClose();
    } catch (err) {
      setError(errorMessage(err));
      setBusy(false);
    }
  };
  const remove = async () => {
    if (!template || !window.confirm(`Delete the template "${template.name}"?`)) return;
    try {
      await apiSend(`/api/agreements/templates/${encodeURIComponent(template.sourceId)}`, "DELETE");
      await qc.invalidateQueries({ queryKey: ["agreement-templates"] });
      toast("Template deleted", "success");
      onClose();
    } catch (err) {
      setError(errorMessage(err));
    }
  };

  return (
    <Modal
      title={template ? "Edit template" : "New template"}
      onClose={onClose}
      footer={
        <>
          {template && can("DELETE", `/api/agreements/templates/${template.sourceId}`) ? (
            <button
              type="button"
              className="btn"
              style={{ marginRight: "auto" }}
              onClick={() => void remove()}
            >
              <Trash2 size={14} /> Delete
            </button>
          ) : null}
          <button type="button" className="btn" onClick={onClose}>
            Cancel
          </button>
          <button type="button" className="btn primary" disabled={busy} onClick={() => void save()}>
            {busy ? "Saving…" : "Save template"}
          </button>
        </>
      }
    >
      <div style={{ display: "grid", gap: 12 }}>
        <TextField label="Template name" value={name} onChange={setName} required />
        <TextField
          label="Agreement title"
          value={title}
          onChange={setTitle}
          placeholder="Services agreement with {{client.name}}"
        />
        <Field label="Agreement text" full>
          <RichTextEditor value={body} onChange={setBody} ariaLabel="Agreement text" />
        </Field>
        <MergeFieldHelp onInsert={insertAtCursor} />
        {unknown.length ? (
          <div role="alert" style={{ color: "var(--amber)", fontSize: 13 }}>
            Not a merge field: {unknown.map((k) => `{{${k}}}`).join(", ")}
          </div>
        ) : null}
        {error ? (
          <div role="alert" style={{ color: "var(--danger-text)" }}>
            {error}
          </div>
        ) : null}
      </div>
    </Modal>
  );
}

// ============================================================================
// Editor (drafts)
// ============================================================================

type Draft = {
  title: string;
  bodyHtml: string;
  templateSourceId: string;
  clientSourceId: string;
  projectSourceId: string;
  estimateSourceId: string;
  recurringProfileSourceId: string;
  invoiceSourceId: string;
  onSignedSendInvoice: boolean;
  onSignedActivateRecurring: boolean;
  amount: string;
  currencyCode: string;
  effectiveDate: string;
  expiresOn: string;
  signingOrder: boolean;
  requiresCountersign: boolean;
  reminderDays: string;
  language: string;
  signers: Signer[];
};

const EMPTY_DRAFT: Draft = {
  title: "",
  bodyHtml: "",
  templateSourceId: "",
  clientSourceId: "",
  projectSourceId: "",
  estimateSourceId: "",
  recurringProfileSourceId: "",
  invoiceSourceId: "",
  onSignedSendInvoice: false,
  onSignedActivateRecurring: false,
  amount: "",
  currencyCode: "",
  effectiveDate: "",
  expiresOn: "",
  signingOrder: false,
  requiresCountersign: false,
  reminderDays: "3",
  language: "",
  signers: [],
};

function draftFrom(a: AgreementDetail): Draft {
  return {
    title: a.title,
    bodyHtml: a.bodyHtml,
    templateSourceId: "",
    clientSourceId: a.clientSourceId ?? "",
    projectSourceId: a.projectSourceId ?? "",
    estimateSourceId: a.estimateSourceId ?? "",
    recurringProfileSourceId: a.recurringProfileSourceId ?? "",
    invoiceSourceId: a.invoiceSourceId ?? "",
    onSignedSendInvoice: a.onSignedSendInvoice,
    onSignedActivateRecurring: a.onSignedActivateRecurring,
    amount: a.amount ?? "",
    currencyCode: a.currencyCode ?? "",
    effectiveDate: a.effectiveDate ?? "",
    expiresOn: a.expiresOn ?? "",
    signingOrder: a.signingOrder,
    requiresCountersign: a.requiresCountersign,
    reminderDays: a.reminderDays ? String(a.reminderDays) : "",
    language: a.language ?? "",
    signers: a.signers.map((s) => ({
      name: s.name,
      email: s.email,
      clientContactSourceId: s.clientContactSourceId ?? null,
    })),
  };
}

function payload(d: Draft) {
  return {
    title: d.title,
    bodyHtml: d.bodyHtml,
    clientSourceId: d.clientSourceId || null,
    projectSourceId: d.projectSourceId || null,
    estimateSourceId: d.estimateSourceId || null,
    recurringProfileSourceId: d.recurringProfileSourceId || null,
    invoiceSourceId: d.invoiceSourceId || null,
    onSignedSendInvoice: d.onSignedSendInvoice,
    onSignedActivateRecurring: d.onSignedActivateRecurring,
    amount: d.amount || null,
    currencyCode: d.currencyCode || null,
    effectiveDate: d.effectiveDate || null,
    expiresOn: d.expiresOn || null,
    signingOrder: d.signingOrder,
    requiresCountersign: d.requiresCountersign,
    reminderDays: d.reminderDays || null,
    language: d.language || null,
    signers: d.signers.map((s) => ({
      name: s.name,
      email: s.email,
      clientContactSourceId: s.clientContactSourceId ?? null,
    })),
  };
}

const forClient = (rows: GenericRow[] | undefined, clientId: string) =>
  (rows ?? []).filter((r) => !clientId || !r.clientSourceId || r.clientSourceId === clientId);

export function NewAgreementPage() {
  return <AgreementEditor existing={null} />;
}

export function EditAgreementPage() {
  const { agreementId } = useParams({ strict: false }) as { agreementId?: string };
  const q = useAgreement(agreementId);
  if (q.isLoading) return <Loading />;
  if (!q.data) return <EmptyState message="Agreement not found." />;
  // Only a draft can change: a sent agreement opens on its own page instead.
  if (q.data.status !== "draft")
    return (
      <Navigate to="/agreements/$agreementId" params={{ agreementId: q.data.sourceId }} replace />
    );
  return <AgreementEditor existing={q.data} />;
}

function AgreementEditor({ existing }: { existing: AgreementDetail | null }) {
  const w = useEstimateWording();
  const navigate = useNavigate();
  const qc = useQueryClient();
  const toast = useToast();
  usePageTitle(existing ? `Edit ${existing.agreementNumber}` : "New Agreement");
  const [d, setD] = useState<Draft>(() => (existing ? draftFrom(existing) : EMPTY_DRAFT));
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");
  const set = <K extends keyof Draft>(key: K, value: Draft[K]) =>
    setD((p) => ({ ...p, [key]: value }));

  const templates = useTemplates();
  const projects = useResourceList<GenericRow>("projects");
  // The chosen client's estimates and invoices only (#492), and the ones already linked.
  const hasClient = Boolean(d.clientSourceId);
  const estimates = useResourceList<GenericRow>("estimates", undefined, {
    list: { clientSourceId: d.clientSourceId },
    enabled: hasClient,
  });
  const invoices = useResourceList<GenericRow>("invoices", undefined, {
    list: { clientSourceId: d.clientSourceId },
    enabled: hasClient,
  });
  const linkedEstimate = useResource<GenericRow>("estimates", d.estimateSourceId || undefined);
  const linkedInvoice = useResource<GenericRow>("invoices", d.invoiceSourceId || undefined);
  const recurring = useResourceList<GenericRow>("recurringProfiles");

  const option = (
    rows: GenericRow[] | undefined,
    label: (r: GenericRow) => string,
    linked?: GenericRow,
  ): Option[] => {
    const list = forClient(hasClient || !rows ? rows : [], d.clientSourceId);
    if (linked && !list.some((r) => r.sourceId === linked.sourceId)) list.unshift(linked);
    return [
      { value: "", label: hasClient || linked ? "None" : "None (choose a client first)" },
      ...list.map((r) => ({ value: String(r.sourceId), label: label(r) })),
    ];
  };

  const applyTemplate = (id: string) => {
    const tpl = templates.data?.find((t) => t.sourceId === id);
    set("templateSourceId", id);
    if (tpl)
      setD((p) => ({ ...p, templateSourceId: id, title: tpl.title, bodyHtml: tpl.bodyHtml }));
  };

  const addClientSigners = async () => {
    if (!d.clientSourceId) return;
    try {
      const res = await apiGet<{ data: Signer[] }>(
        `/api/agreements/signers?clientSourceId=${encodeURIComponent(d.clientSourceId)}`,
      );
      const have = new Set(d.signers.map((s) => s.email.toLowerCase()));
      const add = res.data.filter((s) => !have.has(s.email.toLowerCase()));
      if (!add.length)
        toast("The client's contacts are already signers, or have no email.", "default");
      setD((p) => ({ ...p, signers: [...p.signers, ...add] }));
    } catch (err) {
      toast(errorMessage(err), "error");
    }
  };

  // Leaving with changes that aren't saved asks first (#539).
  const unsaved = useUnsavedChanges(d);
  const save = (andSend: boolean) => unsaved.whileSaving(() => saveNow(andSend));
  const saveNow = async (andSend: boolean): Promise<boolean> => {
    setBusy(true);
    setError("");
    try {
      const body = payload(d);
      const saved = existing
        ? await apiSend<{ data: AgreementDetail }>(
            `/api/agreements/${encodeURIComponent(existing.sourceId)}`,
            "PUT",
            body,
          )
        : await apiSend<{ data: AgreementDetail }>("/api/agreements", "POST", {
            ...body,
            templateSourceId: d.templateSourceId || null,
          });
      const id = saved.data.sourceId;
      if (andSend) {
        try {
          await apiSend(`/api/agreements/${encodeURIComponent(id)}/send`, "POST", {});
          toast("Agreement sent for signature", "success");
        } catch (err) {
          toast(`Saved, but not sent: ${errorMessage(err)}`, "error");
        }
      } else toast("Draft saved", "success");
      await qc.invalidateQueries({ queryKey: ["agreements"] });
      await qc.invalidateQueries({ queryKey: ["agreement", id] });
      await navigate({ to: "/agreements/$agreementId", params: { agreementId: id } });
      // Saved: the unsaved-changes guard stops asking (#645).
      return true;
    } catch (err) {
      setError(errorMessage(err));
      return false;
    } finally {
      setBusy(false);
    }
  };

  const unknown = unknownMergeFields(`${d.title} ${d.bodyHtml}`);
  const signerRow = (s: Signer, i: number) => (
    <div
      key={i}
      style={{ display: "grid", gridTemplateColumns: "1fr 1fr auto", gap: 8, alignItems: "end" }}
    >
      <Field label={`Signer ${i + 1} name`}>
        <input
          className="input"
          value={s.name}
          onChange={(e) =>
            setD((p) => ({
              ...p,
              signers: p.signers.map((x, j) => (j === i ? { ...x, name: e.target.value } : x)),
            }))
          }
        />
      </Field>
      <Field label={`Signer ${i + 1} email`}>
        <input
          className="input"
          type="email"
          value={s.email}
          onChange={(e) =>
            setD((p) => ({
              ...p,
              signers: p.signers.map((x, j) =>
                j === i ? { ...x, email: e.target.value, clientContactSourceId: null } : x,
              ),
            }))
          }
        />
      </Field>
      <button
        type="button"
        className="btn"
        aria-label={`Remove signer ${i + 1}`}
        onClick={() => setD((p) => ({ ...p, signers: p.signers.filter((_, j) => j !== i) }))}
      >
        <Trash2 size={14} />
      </button>
    </div>
  );

  return (
    <div style={{ display: "contents" }} {...unsaved.captureProps}>
      <UnsavedChangesGuard
        isDirty={unsaved.isDirty}
        message="Leave this page? Your changes to this agreement haven't been saved."
      />
      <PageHeader
        title={existing ? `Edit ${existing.agreementNumber}` : "New agreement"}
        back={
          <a
            href="/agreements"
            className="muted"
            style={{ display: "inline-flex", gap: 4, alignItems: "center", fontSize: 13 }}
          >
            <ArrowLeft size={14} /> Agreements
          </a>
        }
        actions={
          <>
            <button type="button" className="btn" disabled={busy} onClick={() => void save(false)}>
              Save draft
            </button>
            <button
              type="button"
              className="btn primary"
              disabled={busy}
              onClick={() => void save(true)}
            >
              {busy ? "Saving…" : "Save and send"}
            </button>
          </>
        }
      />
      {error ? (
        <div
          role="alert"
          className="card pad"
          style={{ color: "var(--danger-text)", marginBottom: 12 }}
        >
          {error}
        </div>
      ) : null}
      <div
        className="form-two-col"
        style={{
          gap: 16,
        }}
      >
        <div style={{ display: "grid", gap: 16, alignContent: "start" }}>
          <section className="card pad" style={{ display: "grid", gap: 12 }}>
            {!existing && (templates.data?.length ?? 0) > 0 ? (
              <Field label="Start from a template">
                <Select
                  value={d.templateSourceId}
                  onChange={applyTemplate}
                  options={[
                    { value: "", label: "Blank agreement" },
                    ...(templates.data ?? []).map((t) => ({ value: t.sourceId, label: t.name })),
                  ]}
                />
              </Field>
            ) : null}
            <TextField label="Title" value={d.title} onChange={(v) => set("title", v)} required />
            <Field label="Agreement text" full>
              <RichTextEditor
                value={d.bodyHtml}
                onChange={(v) => set("bodyHtml", v)}
                ariaLabel="Agreement text"
                placeholder="The terms your client signs. Use merge fields such as {{client.name}}."
              />
            </Field>
            <MergeFieldHelp onInsert={insertAtCursor} />
            {unknown.length ? (
              <div role="alert" style={{ color: "var(--amber)", fontSize: 13 }}>
                Not a merge field: {unknown.map((k) => `{{${k}}}`).join(", ")}. It can't be sent
                until it's fixed.
              </div>
            ) : null}
          </section>

          <section
            className="card pad"
            style={{ display: "grid", gap: 12 }}
            aria-labelledby="signers-h"
          >
            <h2 id="signers-h" style={{ margin: 0, fontSize: 16 }}>
              Signers
            </h2>
            {d.signers.length === 0 ? (
              <p className="muted" style={{ margin: 0 }}>
                Add the people who sign: the client's contacts, or anyone by email.
              </p>
            ) : null}
            {d.signers.map(signerRow)}
            <div style={{ display: "flex", gap: 8, flexWrap: "wrap" }}>
              <button
                type="button"
                className="btn sm"
                onClick={() =>
                  setD((p) => ({ ...p, signers: [...p.signers, { name: "", email: "" }] }))
                }
              >
                <Plus size={14} /> Add signer
              </button>
              {d.clientSourceId ? (
                <button type="button" className="btn sm" onClick={() => void addClientSigners()}>
                  Add the client's contacts
                </button>
              ) : null}
            </div>
            <Toggle
              checked={d.signingOrder}
              onChange={(v) => set("signingOrder", v)}
              label="Signers sign in order (each is emailed after the one before signs)"
            />
            <Toggle
              checked={d.requiresCountersign}
              onChange={(v) => set("requiresCountersign", v)}
              label="I countersign after the signers"
            />
          </section>
        </div>

        <div style={{ display: "grid", gap: 16, alignContent: "start" }}>
          <section className="card pad" style={{ display: "grid", gap: 12 }}>
            <Field label="Client">
              <ClientPicker
                value={d.clientSourceId}
                options={[{ value: "", label: "No client" }]}
                onChange={(v, c) => {
                  // The client's currency, unless one was already chosen.
                  const currency = c?.currencyCode;
                  setD((p) => ({
                    ...p,
                    clientSourceId: v,
                    currencyCode: p.currencyCode || (currency ? String(currency) : ""),
                  }));
                }}
              />
            </Field>
            <Field label="Effective date">
              <DatePicker value={d.effectiveDate} onChange={(v) => set("effectiveDate", v)} />
            </Field>
            <Field label="Sign by" hint="After this date it expires and can't be signed.">
              <DatePicker value={d.expiresOn} onChange={(v) => set("expiresOn", v)} />
            </Field>
            <DecimalField
              label="Remind signers every (days)"
              value={d.reminderDays}
              onChange={(v) => set("reminderDays", v)}
              placeholder="No reminders"
              maxDecimals={0}
            />
            <Field label="Amount">
              <MoneyInput
                value={d.amount}
                onChange={(v) => set("amount", v)}
                currency={d.currencyCode || undefined}
                ariaLabel="Amount"
              />
            </Field>
            <Field label="Currency">
              <Select
                value={d.currencyCode}
                onChange={(v) => set("currencyCode", v)}
                options={[
                  { value: "", label: "The client's currency" },
                  ...currencyOptions(d.currencyCode ? [d.currencyCode] : []),
                ]}
                searchable
              />
            </Field>
            <Field label="Language" hint="What signers read: the signing page, emails and PDF.">
              <Select
                value={d.language}
                onChange={(v) => set("language", v)}
                options={[
                  { value: "", label: "The client's language" },
                  ...DOCUMENT_LANGUAGES.map((l) => ({
                    value: l,
                    label: DOCUMENT_LANGUAGE_NAMES[l],
                  })),
                ]}
              />
            </Field>
          </section>

          <section
            className="card pad"
            style={{ display: "grid", gap: 12 }}
            aria-labelledby="links-h"
          >
            <h2 id="links-h" style={{ margin: 0, fontSize: 16 }}>
              Linked to
            </h2>
            <Field label="Project">
              <Select
                value={d.projectSourceId}
                onChange={(v) => set("projectSourceId", v)}
                options={option(projects.data, (r) => String(r.title ?? r.sourceId))}
                searchable
              />
            </Field>
            <Field label={w("Estimate")}>
              <Select
                value={d.estimateSourceId}
                onChange={(v) => set("estimateSourceId", v)}
                options={option(
                  estimates.data,
                  (r) =>
                    `${w("Estimate")} ${String((r as Record<string, unknown>).estimateNumber ?? r.sourceId)}`,
                  linkedEstimate.data?.data,
                )}
                searchable
              />
            </Field>
            <Field label="Recurring template">
              <Select
                value={d.recurringProfileSourceId}
                onChange={(v) => set("recurringProfileSourceId", v)}
                options={option(recurring.data, (r) =>
                  [
                    String((r as Record<string, unknown>).profileNumber ?? r.sourceId),
                    (r as Record<string, unknown>).frequency
                      ? frequencyLabel(String((r as Record<string, unknown>).frequency))
                      : "",
                    String(r.status ?? ""),
                  ]
                    .filter(Boolean)
                    .join(" · "),
                )}
                searchable
              />
            </Field>
            <Field label="Invoice">
              <Select
                value={d.invoiceSourceId}
                onChange={(v) => set("invoiceSourceId", v)}
                options={option(
                  invoices.data,
                  (r) =>
                    [
                      `Invoice ${String((r as Record<string, unknown>).invoiceNumber ?? r.sourceId)}`,
                      r.status,
                    ]
                      .filter(Boolean)
                      .join(" · "),
                  linkedInvoice.data?.data,
                )}
                searchable
              />
            </Field>
            <h3 style={{ margin: "4px 0 0", fontSize: 14 }}>When everyone has signed</h3>
            <Toggle
              checked={d.onSignedSendInvoice}
              onChange={(v) => set("onSignedSendInvoice", v)}
              label="Send the linked invoice (a draft) to the client"
            />
            <Toggle
              checked={d.onSignedActivateRecurring}
              onChange={(v) => set("onSignedActivateRecurring", v)}
              label="Activate the linked recurring template"
            />
          </section>
        </div>
      </div>
    </div>
  );
}

// ============================================================================
// An agreement
// ============================================================================

export function AgreementDetailPage() {
  const w = useEstimateWording();
  const { agreementId } = useParams({ strict: false }) as { agreementId?: string };
  const navigate = useNavigate();
  const qc = useQueryClient();
  const toast = useToast();
  const can = useCanRequest();
  const { state } = useSession();
  const q = useAgreement(agreementId);
  const [busy, setBusy] = useState(false);
  const [countersigning, setCountersigning] = useState(false);
  const [voiding, setVoiding] = useState(false);
  usePageTitle(q.data ? `${q.data.agreementNumber} · ${q.data.title}` : "Agreement");

  if (q.isLoading) return <Loading />;
  const a = q.data;
  if (!a) return <EmptyState message="Agreement not found." />;
  const base = `/api/agreements/${encodeURIComponent(a.sourceId)}`;
  const canWrite = can("POST", `${base}/send`);
  const canCountersign =
    (state?.permissions.level ?? 0) >= 80 && can("POST", `${base}/countersign`);
  const refresh = async () => {
    await qc.invalidateQueries({ queryKey: ["agreement", a.sourceId] });
    await qc.invalidateQueries({ queryKey: ["agreements"] });
  };
  const act = async (label: string, fn: () => Promise<unknown>, done: string) => {
    setBusy(true);
    try {
      await fn();
      toast(done, "success");
      await refresh();
    } catch (err) {
      toast(`${label}: ${errorMessage(err)}`, "error");
    } finally {
      setBusy(false);
    }
  };

  const content = a.status === "draft" ? (a.preview?.html ?? "") : (a.contentHtml ?? "");
  const title = a.status === "draft" ? (a.preview?.title ?? a.title) : a.title;
  const cs = a.countersignJson;

  return (
    <>
      <PageHeader
        title={`${a.agreementNumber} · ${title}`}
        back={
          <a
            href="/agreements"
            className="muted"
            style={{ display: "inline-flex", gap: 4, alignItems: "center", fontSize: 13 }}
          >
            <ArrowLeft size={14} /> Agreements
          </a>
        }
        actions={
          <>
            <StatusBadge status={statusLabel(a.status)} />
            <a className="btn" href={`${base}/pdf`}>
              {a.status === "completed" ? "Download signed PDF" : "Download PDF"}
            </a>
            {canWrite && a.status === "draft" ? (
              <>
                <button
                  type="button"
                  className="btn"
                  onClick={() =>
                    void navigate({
                      to: "/agreements/$agreementId/edit",
                      params: { agreementId: a.sourceId },
                    })
                  }
                >
                  Edit
                </button>
                <button
                  type="button"
                  className="btn primary"
                  disabled={busy}
                  onClick={() =>
                    void act(
                      "Not sent",
                      () => apiSend(`${base}/send`, "POST", {}),
                      "Agreement sent for signature",
                    )
                  }
                >
                  <FileSignature size={16} /> Send for signature
                </button>
              </>
            ) : null}
            {canWrite && a.status === "sent" ? (
              <button
                type="button"
                className="btn"
                disabled={busy}
                onClick={() =>
                  void act(
                    "No reminder sent",
                    () => apiSend(`${base}/remind`, "POST", {}),
                    "Reminder sent",
                  )
                }
              >
                Send reminder
              </button>
            ) : null}
            {canCountersign && a.status === "awaiting_countersign" ? (
              <button type="button" className="btn primary" onClick={() => setCountersigning(true)}>
                <FileSignature size={16} /> Countersign
              </button>
            ) : null}
            {canWrite && (a.status === "sent" || a.status === "awaiting_countersign") ? (
              <button type="button" className="btn" onClick={() => setVoiding(true)}>
                Void
              </button>
            ) : null}
            {canWrite && a.status !== "draft" ? (
              <button
                type="button"
                className="btn"
                disabled={busy}
                onClick={async () => {
                  try {
                    const res = await apiSend<{ data: { sourceId: string } }>(
                      `${base}/duplicate`,
                      "POST",
                      {},
                    );
                    await qc.invalidateQueries({ queryKey: ["agreements"] });
                    await navigate({
                      to: "/agreements/$agreementId/edit",
                      params: { agreementId: res.data.sourceId },
                    });
                  } catch (err) {
                    toast(errorMessage(err), "error");
                  }
                }}
              >
                Duplicate
              </button>
            ) : null}
            {can("DELETE", base) &&
            ["draft", "voided", "declined", "expired"].includes(a.status) ? (
              <button
                type="button"
                className="btn"
                aria-label="Delete agreement"
                onClick={async () => {
                  if (!window.confirm(`Delete ${a.agreementNumber}?`)) return;
                  try {
                    await apiSend(base, "DELETE");
                    await qc.invalidateQueries({ queryKey: ["agreements"] });
                    await navigate({ to: "/agreements" });
                  } catch (err) {
                    toast(errorMessage(err), "error");
                  }
                }}
              >
                <Trash2 size={14} />
              </button>
            ) : null}
          </>
        }
      />

      <div
        className="form-two-col"
        style={{
          gap: 16,
        }}
      >
        <div style={{ display: "grid", gap: 16, alignContent: "start" }}>
          {a.status !== "draft" ? (
            <div
              role="status"
              className="card pad"
              style={{
                borderLeft: `4px solid ${a.intact ? "var(--success)" : "var(--danger)"}`,
                fontSize: 13,
              }}
            >
              {a.intact ? (
                <>
                  <strong>Text intact.</strong> Signed text fingerprint (SHA-256):{" "}
                  <code style={{ wordBreak: "break-all" }}>{a.contentHash}</code>
                </>
              ) : (
                <>
                  <strong>The stored text no longer matches its fingerprint.</strong> It changed
                  after it was sent, so it can't be signed. Void it and send a new one.
                </>
              )}
              {a.signedPdfHash ? (
                <div style={{ marginTop: 6 }}>
                  Signed PDF (SHA-256):{" "}
                  <code style={{ wordBreak: "break-all" }}>{a.signedPdfHash}</code>
                </div>
              ) : null}
            </div>
          ) : null}
          {a.status === "draft" &&
          a.preview &&
          (a.preview.empty.length || a.preview.unknown.length) ? (
            <div role="alert" className="card pad" style={{ color: "var(--amber)", fontSize: 13 }}>
              {a.preview.unknown.length
                ? `Not a merge field: ${a.preview.unknown.map((k) => `{{${k}}}`).join(", ")}. `
                : ""}
              {a.preview.empty.length
                ? `No value yet for ${a.preview.empty.map((k) => `{{${k}}}`).join(", ")}: it will be left blank.`
                : ""}
            </div>
          ) : null}
          {a.status === "voided" && a.voidReason ? (
            <div className="card pad" style={{ fontSize: 13 }}>
              <strong>Void reason:</strong> {a.voidReason}
            </div>
          ) : null}
          <article className="card pad" style={{ padding: "28px 32px" }}>
            {a.status === "draft" ? (
              <div className="muted" style={{ fontSize: 12.5, marginBottom: 8 }}>
                Preview with the merge fields filled in. They're fixed when it's sent.
              </div>
            ) : null}
            <h2 style={{ marginTop: 0 }}>{title}</h2>
            {content ? <RichTextView html={content} /> : <p className="muted">No text yet.</p>}
          </article>
        </div>

        <div style={{ display: "grid", gap: 16, alignContent: "start" }}>
          <section className="card pad" aria-labelledby="signers-d">
            <h2 id="signers-d" style={{ marginTop: 0, fontSize: 16 }}>
              Signers{a.signingOrder ? " (in order)" : ""}
            </h2>
            {a.signers.length === 0 ? <p className="muted">No signers yet.</p> : null}
            <ol style={{ paddingLeft: 18, margin: 0, display: "grid", gap: 12 }}>
              {a.signers.map((s) => (
                <li key={s.sourceId}>
                  <div>
                    <strong>{s.name}</strong> <span className="muted">{s.email}</span>
                  </div>
                  <div style={{ fontSize: 13 }}>
                    <StatusBadge status={signerStatusLabel(s.status)} />
                    {s.signedAt ? ` ${dateTime(s.signedAt)}` : ""}
                    {s.viewedAt && s.status !== "signed" ? ` · opened ${dateTime(s.viewedAt)}` : ""}
                  </div>
                  {s.signature ? (
                    <div style={{ marginTop: 6 }}>
                      {s.signature.type === "drawn" && s.signature.image ? (
                        <img
                          src={s.signature.image}
                          alt={`Drawn signature of ${s.signature.text}`}
                          style={{
                            maxWidth: 220,
                            maxHeight: 60,
                            background: "var(--surface)",
                            border: "1px solid var(--border)",
                          }}
                        />
                      ) : (
                        <span style={{ fontFamily: '"Brush Script MT", cursive', fontSize: 22 }}>
                          {s.signature.text}
                        </span>
                      )}
                      <div className="muted" style={{ fontSize: 12 }}>
                        {[s.ip ? `IP ${s.ip}` : "", s.userAgent ?? ""].filter(Boolean).join(" · ")}
                      </div>
                    </div>
                  ) : null}
                  {s.declineReason ? (
                    <div style={{ fontSize: 13 }}>Reason: {s.declineReason}</div>
                  ) : null}
                </li>
              ))}
            </ol>
            {a.requiresCountersign ? (
              <div style={{ marginTop: 12, fontSize: 13 }}>
                <strong>Countersignature:</strong>{" "}
                {cs
                  ? `${String(cs.name ?? "")} · ${dateTime(String(cs.signedAt ?? ""))}`
                  : "Not yet"}
              </div>
            ) : null}
          </section>

          <section className="card pad" style={{ fontSize: 13.5 }} aria-labelledby="details-d">
            <h2 id="details-d" style={{ marginTop: 0, fontSize: 16 }}>
              Details
            </h2>
            <dl
              style={{
                display: "grid",
                gridTemplateColumns: "auto 1fr",
                gap: "4px 12px",
                margin: 0,
              }}
            >
              <dt className="muted">Client</dt>
              <dd style={{ margin: 0 }}>
                {a.clientSourceId ? (
                  <a href={`/clients/${encodeURIComponent(a.clientSourceId)}`}>
                    {a.clientName ?? a.clientSourceId}
                  </a>
                ) : (
                  "—"
                )}
              </dd>
              {a.projectSourceId ? (
                <>
                  <dt className="muted">Project</dt>
                  <dd style={{ margin: 0 }}>
                    <a href={`/projects/${encodeURIComponent(a.projectSourceId)}`}>View project</a>
                  </dd>
                </>
              ) : null}
              {a.estimateSourceId ? (
                <>
                  <dt className="muted">{w("Estimate")}</dt>
                  <dd style={{ margin: 0 }}>
                    <a href={`/estimates/${encodeURIComponent(a.estimateSourceId)}`}>
                      {w("View estimate")}
                    </a>
                  </dd>
                </>
              ) : null}
              {a.invoiceSourceId ? (
                <>
                  <dt className="muted">Invoice</dt>
                  <dd style={{ margin: 0 }}>
                    <a href={`/invoices/${encodeURIComponent(a.invoiceSourceId)}`}>View invoice</a>
                    {a.onSignedSendInvoice ? " (sent when signed)" : ""}
                  </dd>
                </>
              ) : null}
              {a.recurringProfileSourceId ? (
                <>
                  <dt className="muted">Recurring</dt>
                  <dd style={{ margin: 0 }}>
                    <a
                      href={`/recurring-templates/${encodeURIComponent(a.recurringProfileSourceId)}/edit`}
                    >
                      View recurring template
                    </a>
                    {a.onSignedActivateRecurring ? " (activated when signed)" : ""}
                  </dd>
                </>
              ) : null}
              <dt className="muted">Sign by</dt>
              <dd style={{ margin: 0 }}>{a.expiresOn ? formatDate(a.expiresOn) : "No date"}</dd>
              <dt className="muted">Reminders</dt>
              <dd style={{ margin: 0 }}>
                {a.reminderDays ? `Every ${a.reminderDays} days` : "Off"}
              </dd>
            </dl>
            {a.onSignedResult
              ? Object.entries(a.onSignedResult).map(([k, r]) => (
                  <div
                    key={k}
                    style={{ marginTop: 8, color: r.ok ? "var(--success)" : "var(--danger)" }}
                  >
                    {k === "invoice" ? "Invoice" : "Recurring template"}:{" "}
                    {r.ok ? (k === "invoice" ? "sent" : "activated") : r.error}
                  </div>
                ))
              : null}
          </section>

          <section className="card pad" aria-labelledby="trail-d">
            <h2 id="trail-d" style={{ marginTop: 0, fontSize: 16 }}>
              Audit trail
            </h2>
            <ol
              style={{
                listStyle: "none",
                padding: 0,
                margin: 0,
                display: "grid",
                gap: 8,
                fontSize: 13,
              }}
            >
              {a.trail.map((ev, i) => (
                <li key={i}>
                  <div>{ev.text}</div>
                  <div className="muted" style={{ fontSize: 12 }}>
                    {dateTime(ev.at)}
                    {ev.details ? ` · ${ev.details}` : ""}
                  </div>
                </li>
              ))}
            </ol>
          </section>
        </div>
      </div>

      {countersigning ? (
        <CountersignModal agreement={a} onClose={() => setCountersigning(false)} onDone={refresh} />
      ) : null}
      {voiding ? (
        <VoidModal
          onClose={() => setVoiding(false)}
          onVoid={(reason) =>
            act(
              "Not voided",
              () => apiSend(`${base}/void`, "POST", { reason }),
              "Agreement voided",
            ).then(() => setVoiding(false))
          }
        />
      ) : null}
    </>
  );
}

function VoidModal({
  onClose,
  onVoid,
}: {
  onClose: () => void;
  onVoid: (reason: string) => Promise<void>;
}) {
  const [reason, setReason] = useState("");
  return (
    <Modal
      title="Void agreement"
      onClose={onClose}
      footer={
        <>
          <button type="button" className="btn" onClick={onClose}>
            Cancel
          </button>
          <button type="button" className="btn primary" onClick={() => void onVoid(reason)}>
            Void agreement
          </button>
        </>
      }
    >
      <p style={{ marginTop: 0 }}>
        Signers can no longer sign it, and those who were sent it are told it was cancelled.
      </p>
      <Field label="Reason (shown in the audit trail)">
        <textarea
          className="input"
          rows={3}
          maxLength={500}
          value={reason}
          onChange={(e) => setReason(e.target.value)}
        />
      </Field>
    </Modal>
  );
}

function CountersignModal({
  agreement,
  onClose,
  onDone,
}: {
  agreement: AgreementDetail;
  onClose: () => void;
  onDone: () => Promise<void>;
}) {
  const toast = useToast();
  const { state } = useSession();
  const [sig, setSig] = useState<SignatureValue>({
    type: "typed",
    text: state?.user?.name ?? "",
    image: null,
  });
  const [consent, setConsent] = useState(false);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");
  const submit = async () => {
    const problem = signatureProblem(sig);
    if (problem)
      return setError(problem === "name" ? "Type your full name." : "Draw your signature first.");
    if (!consent) return setError("Tick the box to agree first.");
    setBusy(true);
    setError("");
    try {
      await apiSend(
        `/api/agreements/${encodeURIComponent(agreement.sourceId)}/countersign`,
        "POST",
        {
          signature: {
            type: sig.type,
            text: sig.text,
            ...(sig.type === "drawn" ? { image: sig.image } : {}),
          },
          consent: true,
          contentHash: agreement.contentHash,
        },
      );
      toast("Countersigned. The signed PDF was emailed to every signer.", "success");
      await onDone();
      onClose();
    } catch (err) {
      setError(errorMessage(err));
      setBusy(false);
    }
  };
  return (
    <Modal
      title="Countersign agreement"
      onClose={onClose}
      footer={
        <>
          <button type="button" className="btn" onClick={onClose}>
            Cancel
          </button>
          <button
            type="button"
            className="btn primary"
            disabled={busy}
            onClick={() => void submit()}
          >
            {busy ? "Signing…" : "Countersign"}
          </button>
        </>
      }
    >
      <div style={{ display: "grid", gap: 12 }}>
        <p style={{ margin: 0 }}>
          Every signer has signed. Your signature completes the agreement.
        </p>
        <SignaturePad
          value={sig}
          onChange={setSig}
          labels={{
            typeTab: "Type",
            drawTab: "Draw",
            typeLabel: "Your full name",
            drawLabel: "Draw your signature",
            drawHint:
              "Draw with your mouse, finger or stylus. You can also type your name instead.",
            clear: "Clear",
          }}
        />
        <label style={{ display: "flex", gap: 8, alignItems: "flex-start", fontSize: 13.5 }}>
          <input
            type="checkbox"
            checked={consent}
            onChange={(e) => setConsent(e.target.checked)}
            style={{ marginTop: 3 }}
          />
          <span>
            I agree that my typed or drawn signature is the legal equivalent of my handwritten
            signature, and I sign for the business.
          </span>
        </label>
        {error ? (
          <div role="alert" style={{ color: "var(--danger-text)" }}>
            {error}
          </div>
        ) : null}
      </div>
    </Modal>
  );
}
