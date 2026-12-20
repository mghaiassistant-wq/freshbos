/**
 * Settings → AI Assistants & MCP (`/settings/mcp`).
 *
 * Shows how to connect common AI assistants (Claude, Claude Code, ChatGPT, Codex, Cursor, VS Code)
 * to this install's MCP endpoint, example prompts to try, apps connected with OAuth sign-in, and
 * Personal Access Tokens (`fbos_...`) for clients without sign-in.
 * Every member may use it (the API lets every role manage their own tokens), so the sidebar links
 * to it for everyone.
 */
import { formatDate as formatBusinessDay } from "../lib/format";
import { useState } from "react";
import type { FormEvent } from "react";
import { Link } from "@tanstack/react-router";
import { useQuery, useQueryClient } from "@tanstack/react-query";
import {
  ArrowLeft,
  Check,
  Copy,
  KeyRound,
  Link2,
  MessageSquareText,
  Plus,
  Trash2,
} from "lucide-react";
import { APP_NAME } from "../../shared/app-info";
import { MCP_EXAMPLE_PROMPTS, TOKEN_PLACEHOLDER, mcpClientGuides } from "../../shared/mcp-connect";
import type { McpClientGuide } from "../../shared/mcp-connect";
import { apiGet, apiSend, errorMessage } from "../lib/api";
import { Loading, onTabListKeyDown } from "../components/ui";
import { useToast } from "../components/toast";
import { useSession } from "../lib/session";
import { DecimalInput } from "../components/decimal-input";

type ApiTokenRecord = {
  id: string;
  userSourceId: string;
  name: string;
  tokenPrefix: string;
  readOnly: boolean;
  createdAt: string;
  lastUsedAt: string | null;
  expiresAt: string | null;
};

type ConnectedApp = {
  id: string;
  clientId: string;
  clientName: string;
  redirectHost: string;
  readOnly: boolean;
  createdAt: string;
  lastUsedAt: string | null;
  expiresAt: string | null;
};

const TOKENS_KEY = ["auth-tokens"] as const;
const APPS_KEY = ["connected-apps"] as const;

function CopyBox({ value, multiline = false }: { value: string; multiline?: boolean }) {
  const [copied, setCopied] = useState(false);
  const copy = async () => {
    try {
      await navigator.clipboard.writeText(value);
      setCopied(true);
      window.setTimeout(() => setCopied(false), 1800);
    } catch {
      // Clipboard API unavailable
    }
  };

  if (multiline) {
    return (
      <div style={{ position: "relative", minWidth: 0, maxWidth: "100%" }}>
        <pre
          style={{
            margin: 0,
            maxWidth: "100%",
            padding: "12px 14px",
            background: "var(--surface-subtle)",
            border: "1px solid var(--border)",
            borderRadius: 8,
            fontSize: 12.5,
            overflowX: "auto",
            lineHeight: 1.5,
          }}
        >
          <code>{value}</code>
        </pre>
        <button
          type="button"
          className="btn btn-secondary"
          onClick={copy}
          style={{ position: "absolute", top: 8, right: 8, padding: "4px 10px", fontSize: 12 }}
        >
          {copied ? <Check size={13} /> : <Copy size={13} />} {copied ? "Copied" : "Copy"}
        </button>
      </div>
    );
  }

  return (
    <div style={{ display: "flex", gap: 8, alignItems: "center", minWidth: 0 }}>
      <code
        style={{
          flex: 1,
          minWidth: 0,
          padding: "8px 10px",
          background: "var(--surface-subtle)",
          border: "1px solid var(--border)",
          borderRadius: 6,
          fontSize: 13,
          wordBreak: "break-all",
        }}
      >
        {value}
      </code>
      <button type="button" className="btn btn-secondary" onClick={copy}>
        {copied ? <Check size={14} /> : <Copy size={14} />} {copied ? "Copied" : "Copy"}
      </button>
    </div>
  );
}

function formatDate(iso: string | null): string {
  return iso ? formatBusinessDay(iso) : "Never";
}

export function McpSettingsPage() {
  const qc = useQueryClient();
  const toast = useToast();
  const [name, setName] = useState("");
  const [readOnly, setReadOnly] = useState(false);
  const [expiresInDays, setExpiresInDays] = useState<string>("");
  const [creating, setCreating] = useState(false);
  const [revokingId, setRevokingId] = useState<string | null>(null);
  const [newToken, setNewToken] = useState<{
    token: string;
    name: string;
    readOnly: boolean;
  } | null>(null);
  const [error, setError] = useState<string | null>(null);
  const { state: session } = useSession();
  const canOpenSettings = session?.permissions.modules.settings === true;

  const tokensQuery = useQuery({
    queryKey: TOKENS_KEY,
    queryFn: () =>
      apiGet<{ data: ApiTokenRecord[]; mcpUrl?: string | null; mcpPath?: string }>(
        "/api/auth/tokens",
      ),
  });

  const appsQuery = useQuery({
    queryKey: APPS_KEY,
    queryFn: () => apiGet<{ data: ConnectedApp[] }>("/api/auth/connected-apps"),
  });

  const handleDisconnect = async (app: ConnectedApp) => {
    if (!window.confirm(`Disconnect "${app.clientName}"? It loses access right away.`)) return;
    setRevokingId(app.id);
    setError(null);
    try {
      await apiSend(`/api/auth/connected-apps/${encodeURIComponent(app.id)}`, "DELETE");
      await qc.invalidateQueries({ queryKey: APPS_KEY });
      toast(`Disconnected "${app.clientName}"`, "success");
    } catch (err) {
      setError(errorMessage(err));
    } finally {
      setRevokingId(null);
    }
  };

  // APP_URL when the server has one, else the address this page was opened at.
  const mcpUrl =
    tokensQuery.data?.mcpUrl ||
    `${window.location.origin}${tokensQuery.data?.mcpPath ?? "/api/mcp"}`;
  const guides = mcpClientGuides(mcpUrl, newToken?.token ?? TOKEN_PLACEHOLDER);

  const handleCreate = async (e: FormEvent) => {
    e.preventDefault();
    const trimmed = name.trim();
    if (!trimmed) {
      setError("Enter a name for this token (for example: Claude Desktop)");
      return;
    }
    setError(null);
    setCreating(true);
    try {
      const days = expiresInDays.trim() ? Number(expiresInDays.trim()) : null;
      const res = await apiSend<{ ok: true; token: string; data: ApiTokenRecord }>(
        "/api/auth/tokens",
        "POST",
        {
          name: trimmed,
          readOnly,
          ...(days && Number.isFinite(days) && days > 0 ? { expiresInDays: Math.floor(days) } : {}),
        },
      );
      setNewToken({ token: res.token, name: res.data.name, readOnly: res.data.readOnly });
      setName("");
      setExpiresInDays("");
      setReadOnly(false);
      await qc.invalidateQueries({ queryKey: TOKENS_KEY });
      toast("Token created — copy it now, it won't be shown again.", "success");
    } catch (err) {
      setError(errorMessage(err));
    } finally {
      setCreating(false);
    }
  };

  const handleRevoke = async (token: ApiTokenRecord) => {
    if (
      !window.confirm(`Revoke "${token.name}"? Anything using this token stops working right away.`)
    )
      return;
    setRevokingId(token.id);
    setError(null);
    try {
      await apiSend(`/api/auth/tokens/${encodeURIComponent(token.id)}`, "DELETE");
      await qc.invalidateQueries({ queryKey: TOKENS_KEY });
      toast(`Revoked "${token.name}"`, "success");
    } catch (err) {
      setError(errorMessage(err));
    } finally {
      setRevokingId(null);
    }
  };

  if (tokensQuery.isLoading) return <Loading />;

  const tokens = tokensQuery.data?.data ?? [];
  const apps = appsQuery.data?.data ?? [];

  return (
    <div
      style={{
        maxWidth: 820,
        minWidth: 0,
        display: "grid",
        gridTemplateColumns: "minmax(0, 1fr)",
        gap: 20,
      }}
    >
      <div style={{ display: "flex", alignItems: "center", gap: 12, flexWrap: "wrap" }}>
        {canOpenSettings ? (
          <Link
            to="/settings"
            className="btn btn-secondary"
            style={{ display: "inline-flex", alignItems: "center", gap: 6 }}
          >
            <ArrowLeft size={14} /> Settings
          </Link>
        ) : null}
        <div style={{ minWidth: 0 }}>
          <h1 style={{ margin: 0, fontSize: 22 }}>AI Assistants &amp; MCP</h1>
          <p className="muted" style={{ margin: "2px 0 0", fontSize: 13.5 }}>
            Connect an AI assistant to your {APP_NAME} books to ask questions, run reports and draft
            invoices.
          </p>
        </div>
      </div>

      {error ? (
        <div className="notice warn" role="alert">
          {error}
        </div>
      ) : null}

      <section
        className="card"
        style={{ padding: 20, display: "grid", gridTemplateColumns: "minmax(0, 1fr)", gap: 12 }}
      >
        <h2 style={{ margin: 0, fontSize: 16 }}>Connect your AI assistant</h2>
        <p className="muted" style={{ margin: 0, fontSize: 13.5 }}>
          Your MCP server URL. The assistant acts as you, with your role's permissions, and you can
          make a connection read-only.
        </p>
        <CopyBox value={mcpUrl} />
        <ConnectGuides guides={guides} />
      </section>

      <ExamplePrompts />

      <section
        className="card"
        style={{ padding: 20, display: "grid", gridTemplateColumns: "minmax(0, 1fr)", gap: 12 }}
      >
        <h2 style={{ margin: 0, fontSize: 16 }}>Connected apps</h2>
        <p className="muted" style={{ margin: 0, fontSize: 13.5 }}>
          Assistants that sign in to {APP_NAME} (Claude, ChatGPT, Codex, Cursor and others) are
          listed here. Disconnect one to stop its access right away.
        </p>
        {apps.length === 0 ? (
          <p className="muted" style={{ margin: 0, fontSize: 13.5 }}>
            No connected apps.
          </p>
        ) : (
          <div style={{ display: "grid", gap: 8 }}>
            {apps.map((app) => (
              <div
                key={app.id}
                style={{
                  display: "flex",
                  flexWrap: "wrap",
                  alignItems: "center",
                  justifyContent: "space-between",
                  gap: 12,
                  padding: "10px 12px",
                  border: "1px solid var(--border)",
                  borderRadius: 8,
                }}
              >
                <div style={{ display: "grid", gap: 2, minWidth: 0 }}>
                  <div style={{ display: "flex", alignItems: "center", gap: 8, flexWrap: "wrap" }}>
                    <Link2 size={14} />
                    <strong>{app.clientName}</strong>
                    <span className="muted" style={{ fontSize: 12 }}>
                      {app.redirectHost}
                    </span>
                    <span className="badge">{app.readOnly ? "Read-only" : "Read & write"}</span>
                  </div>
                  <div className="muted" style={{ fontSize: 12 }}>
                    Connected {formatDate(app.createdAt)} · Last used {formatDate(app.lastUsedAt)}
                    {app.expiresAt ? ` · Expires ${formatDate(app.expiresAt)} unless used` : ""}
                  </div>
                </div>
                <button
                  type="button"
                  className="btn btn-secondary"
                  onClick={() => handleDisconnect(app)}
                  disabled={revokingId === app.id}
                  style={{ display: "inline-flex", alignItems: "center", gap: 6 }}
                >
                  <Trash2 size={13} /> {revokingId === app.id ? "Disconnecting..." : "Disconnect"}
                </button>
              </div>
            ))}
          </div>
        )}
      </section>

      <section
        className="card"
        style={{ padding: 20, display: "grid", gridTemplateColumns: "minmax(0, 1fr)", gap: 14 }}
      >
        <h2 style={{ margin: 0, fontSize: 16 }}>Personal Access Tokens</h2>

        {newToken ? (
          <div className="notice" style={{ display: "grid", gap: 8 }}>
            <div>
              <strong>Copy your new token for "{newToken.name}"</strong>
              {newToken.readOnly ? " (read-only)" : " (read & write)"}. For your security, it will
              not be shown again.
            </div>
            <CopyBox value={newToken.token} />
          </div>
        ) : null}

        <form onSubmit={handleCreate} style={{ display: "grid", gap: 12 }}>
          <div
            style={{
              display: "grid",
              gridTemplateColumns: "repeat(auto-fit, minmax(160px, 1fr))",
              gap: 10,
            }}
          >
            <label style={{ display: "grid", gap: 4, fontSize: 13 }}>
              <span>Token name</span>
              <input
                type="text"
                className="input"
                placeholder="e.g. Claude Desktop"
                value={name}
                onChange={(e) => setName(e.target.value)}
                maxLength={100}
                required
              />
            </label>
            <label style={{ display: "grid", gap: 4, fontSize: 13 }}>
              <span>Expires in (days)</span>
              <DecimalInput
                className="input"
                placeholder="Never"
                maxDecimals={0}
                maxIntegerDigits={4}
                value={expiresInDays}
                onValueChange={(_, text) => setExpiresInDays(text)}
              />
            </label>
          </div>
          <label
            style={{
              display: "inline-flex",
              alignItems: "center",
              gap: 8,
              fontSize: 13.5,
              cursor: "pointer",
            }}
          >
            <input
              type="checkbox"
              checked={readOnly}
              onChange={(e) => setReadOnly(e.target.checked)}
            />
            <span>
              <strong>Read-only</strong> — allow querying clients, invoices, expenses, and reports,
              but block creating or editing records
            </span>
          </label>
          <div>
            <button
              type="submit"
              className="btn btn-primary"
              disabled={creating}
              style={{ display: "inline-flex", alignItems: "center", gap: 6 }}
            >
              <Plus size={14} /> {creating ? "Creating..." : "Create token"}
            </button>
          </div>
        </form>

        {tokens.length === 0 ? (
          <p className="muted" style={{ margin: "4px 0 0", fontSize: 13.5 }}>
            No active tokens yet. Create one for clients that can't sign in, then send it as an{" "}
            <code>Authorization: Bearer</code> header.
          </p>
        ) : (
          <div style={{ display: "grid", gap: 8, marginTop: 4 }}>
            {tokens.map((t) => (
              <div
                key={t.id}
                style={{
                  display: "flex",
                  flexWrap: "wrap",
                  alignItems: "center",
                  justifyContent: "space-between",
                  gap: 12,
                  padding: "10px 12px",
                  border: "1px solid var(--border)",
                  borderRadius: 8,
                }}
              >
                <div style={{ display: "grid", gap: 2, minWidth: 0 }}>
                  <div style={{ display: "flex", alignItems: "center", gap: 8, flexWrap: "wrap" }}>
                    <KeyRound size={14} />
                    <strong>{t.name}</strong>
                    <code style={{ fontSize: 12 }}>{t.tokenPrefix}…</code>
                    <span className="badge">{t.readOnly ? "Read-only" : "Read & write"}</span>
                  </div>
                  <div className="muted" style={{ fontSize: 12 }}>
                    Created {formatDate(t.createdAt)} · Last used {formatDate(t.lastUsedAt)}
                    {t.expiresAt ? ` · Expires ${formatDate(t.expiresAt)}` : ""}
                  </div>
                </div>
                <button
                  type="button"
                  className="btn btn-secondary"
                  onClick={() => handleRevoke(t)}
                  disabled={revokingId === t.id}
                  aria-label={`Revoke ${t.name}`}
                  style={{ display: "inline-flex", alignItems: "center", gap: 6 }}
                >
                  <Trash2 size={13} /> {revokingId === t.id ? "Revoking..." : "Revoke"}
                </button>
              </div>
            ))}
          </div>
        )}
      </section>
    </div>
  );
}

/** Renders `**bold**` and `` `code` `` in guide steps. */
function StepText({ text }: { text: string }) {
  const parts = text.split(/(\*\*[^*]+\*\*|`[^`]+`)/g).filter(Boolean);
  return (
    <>
      {parts.map((part, i) =>
        part.startsWith("**") ? (
          <strong key={i}>{part.slice(2, -2)}</strong>
        ) : part.startsWith("`") ? (
          <code key={i}>{part.slice(1, -1)}</code>
        ) : (
          part
        ),
      )}
    </>
  );
}

function ConnectGuides({ guides }: { guides: McpClientGuide[] }) {
  const [activeId, setActiveId] = useState(guides[0]?.id ?? "");
  const active = guides.find((g) => g.id === activeId) ?? guides[0];
  if (!active) return null;
  return (
    <div style={{ display: "grid", gridTemplateColumns: "minmax(0, 1fr)", gap: 12, minWidth: 0 }}>
      <div
        className="tabs"
        role="tablist"
        aria-label="AI assistant"
        onKeyDown={onTabListKeyDown}
        style={{ flexWrap: "wrap", marginBottom: 0 }}
      >
        {guides.map((g) => (
          <button
            key={g.id}
            type="button"
            role="tab"
            id={`mcp-tab-${g.id}`}
            aria-selected={g.id === active.id}
            tabIndex={g.id === active.id ? 0 : -1}
            aria-controls="mcp-tab-panel"
            className={`tab ${g.id === active.id ? "active" : ""}`}
            style={{ padding: "8px 12px" }}
            onClick={() => setActiveId(g.id)}
          >
            {g.label}
          </button>
        ))}
      </div>
      <div
        role="tabpanel"
        id="mcp-tab-panel"
        aria-labelledby={`mcp-tab-${active.id}`}
        style={{ display: "grid", gridTemplateColumns: "minmax(0, 1fr)", gap: 10, minWidth: 0 }}
      >
        <ol
          style={{
            margin: 0,
            paddingLeft: 20,
            display: "grid",
            gap: 6,
            fontSize: 13.5,
            minWidth: 0,
            overflowWrap: "anywhere",
          }}
        >
          {active.steps.map((step) => (
            <li key={step}>
              <StepText text={step} />
            </li>
          ))}
        </ol>
        {active.snippet ? <CopyBox value={active.snippet.value} multiline /> : null}
        {active.oauth ? (
          <p className="muted" style={{ margin: 0, fontSize: 12.5 }}>
            Sign-in uses OAuth, so there's no token to copy. Your {APP_NAME} must be reachable over
            HTTPS.
          </p>
        ) : null}
      </div>
    </div>
  );
}

function CopyPromptButton({ prompt }: { prompt: string }) {
  const [copied, setCopied] = useState(false);
  const copy = async () => {
    try {
      await navigator.clipboard.writeText(prompt);
      setCopied(true);
      window.setTimeout(() => setCopied(false), 1800);
    } catch {
      // Clipboard API unavailable
    }
  };
  return (
    <button
      type="button"
      className="btn btn-secondary"
      onClick={copy}
      aria-label={`Copy prompt: ${prompt}`}
      style={{ padding: "4px 10px", fontSize: 12, flexShrink: 0 }}
    >
      {copied ? <Check size={13} /> : <Copy size={13} />} {copied ? "Copied" : "Copy"}
    </button>
  );
}

function ExamplePrompts() {
  return (
    <section
      className="card"
      style={{ padding: 20, display: "grid", gridTemplateColumns: "minmax(0, 1fr)", gap: 12 }}
    >
      <h2 style={{ margin: 0, fontSize: 16 }}>Things to try</h2>
      <p className="muted" style={{ margin: 0, fontSize: 13.5 }}>
        Once connected, ask your assistant in plain language. Prompts marked "Write" need a
        connection with write access.
      </p>
      <div
        style={{
          display: "grid",
          gridTemplateColumns: "repeat(auto-fill, minmax(min(100%, 300px), 1fr))",
          gap: 8,
        }}
      >
        {MCP_EXAMPLE_PROMPTS.map((example) => (
          <div
            key={example.prompt}
            style={{
              display: "flex",
              alignItems: "center",
              gap: 10,
              padding: "10px 12px",
              border: "1px solid var(--border)",
              borderRadius: 8,
              minWidth: 0,
            }}
          >
            <MessageSquareText size={15} style={{ flexShrink: 0, opacity: 0.7 }} />
            <span style={{ flex: 1, minWidth: 0, fontSize: 13.5 }}>
              {example.prompt}
              {example.writes ? (
                <span className="badge" style={{ marginLeft: 6 }}>
                  Write
                </span>
              ) : null}
            </span>
            <CopyPromptButton prompt={example.prompt} />
          </div>
        ))}
      </div>
    </section>
  );
}
