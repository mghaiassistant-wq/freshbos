// The comment thread with the client on an invoice or estimate (FreshBooks: comments on the client
// view). Clients write from the share page or the client portal; the team replies here, and the
// client is emailed. Server side: src/server/ops/document-comments.ts. A project's discussion uses
// the same thread: the invited client posts from their client account.
import { LinkifiedText } from "../../lib/linkify";
import { useRef, useState } from "react";
import { useQuery, useQueryClient } from "@tanstack/react-query";
import { MessageSquare, Paperclip, X } from "lucide-react";
import { useToast } from "../../components/toast";
import { apiGet, apiSend, errorMessage } from "../../lib/api";
import { useCanRequest } from "../../lib/can";
import { formatDateTime, formatFileSize } from "../../lib/format";
import { useEstimateWording } from "../../lib/estimate-wording";
import {
  MAX_POST_FILES,
  MAX_PROJECT_FILE_BYTES,
  PROJECT_FILE_ACCEPT,
} from "../../../shared/project-files";
import { addProjectFile, attachmentsQueryKey, basePath } from "./attachments";
import { threadComments } from "./comment-thread";

type PostFile = {
  fileSourceId: string;
  filename: string;
  mediaType?: string;
  byteLength: number | null;
};

type Comment = {
  id: string;
  fromClient: boolean;
  author: string;
  authorEmail: string | null;
  body: string;
  createdAt: string;
  /** Project discussion: files shared with the post. */
  files?: PostFile[];
  /** Project discussion: the post this reply answers (#608). */
  parentId?: string | null;
};

const MAX_LENGTH = 2000;

/** In the business's date format (#692). */
function when(iso: string): string {
  return formatDateTime(iso);
}

export function DocumentComments({
  kind,
  sourceId,
  clientAccess = true,
}: {
  kind: "invoice" | "estimate" | "project";
  sourceId: string;
  /** Projects: whether the client was invited (else they don't see the discussion yet). */
  clientAccess?: boolean;
}) {
  const qc = useQueryClient();
  const toast = useToast();
  const can = useCanRequest();
  // "quote" in English (UK) and other quote locales (#692).
  const w = useEstimateWording(kind === "estimate");
  const path = `/api/${kind}s/${encodeURIComponent(sourceId)}/comments`;
  const key = ["document-comments", kind, sourceId];
  const q = useQuery({
    queryKey: key,
    queryFn: () => apiGet<{ data: Comment[] }>(path).then((r) => r.data ?? []),
    enabled: can("GET", path),
  });
  const [text, setText] = useState("");
  const [sending, setSending] = useState(false);
  const [pending, setPending] = useState<PostFile[]>([]);
  const [uploading, setUploading] = useState(false);
  const fileInput = useRef<HTMLInputElement>(null);
  // Project discussions: the post being replied to, and the reply.
  const [replyTo, setReplyTo] = useState<string | null>(null);
  const [replyText, setReplyText] = useState("");
  if (!can("GET", path)) return null;
  const canPost = can("POST", path);
  const comments = q.data ?? [];
  const isProject = kind === "project";
  const filesPath = basePath("project", sourceId);
  const canAttach = isProject && can("POST", filesPath);

  const attach = async (list: FileList | null) => {
    if (!list?.length) return;
    setUploading(true);
    try {
      for (const file of Array.from(list)) {
        if (pending.length >= MAX_POST_FILES) {
          toast(`A post can share up to ${MAX_POST_FILES} files.`, "error");
          break;
        }
        if (file.size > MAX_PROJECT_FILE_BYTES) {
          toast(`${file.name} is too large (max 50 MB)`, "error");
          continue;
        }
        try {
          const added = await addProjectFile(sourceId, file);
          setPending((p) => [...p, added]);
        } catch (err) {
          toast(`Couldn't attach ${file.name}: ${errorMessage(err)}`, "error");
        }
      }
    } finally {
      setUploading(false);
      if (fileInput.current) fileInput.current.value = "";
      await qc.invalidateQueries({ queryKey: attachmentsQueryKey("project", sourceId) });
    }
  };

  const sendReply = async (parentSourceId: string) => {
    if (!replyText.trim() || replyText.length > MAX_LENGTH) return;
    setSending(true);
    try {
      const res = await apiSend<{ data: Comment[] }>(path, "POST", {
        body: replyText,
        parentSourceId,
      });
      qc.setQueryData(key, res.data);
      setReplyText("");
      setReplyTo(null);
      toast("Reply posted.", "success");
    } catch (err) {
      toast(errorMessage(err, "Couldn't post the reply"), "error");
    } finally {
      setSending(false);
    }
  };

  const renderComment = (c: Comment) => (
    <>
      <div style={{ fontSize: 12.5, marginBottom: 4 }}>
        <strong>{c.author}</strong>
        <span className="muted">
          {c.fromClient ? " (client)" : ""} · {when(c.createdAt)}
        </span>
      </div>
      {c.body ? (
        <div style={{ whiteSpace: "pre-wrap", overflowWrap: "anywhere", fontSize: 14 }}>
          <LinkifiedText text={c.body} />
        </div>
      ) : null}
      {c.files?.length ? (
        <ul className="doc-attachments-list" style={{ marginTop: 6 }}>
          {c.files.map((f) => (
            <li key={f.fileSourceId}>
              <a
                href={`${filesPath}/${encodeURIComponent(f.fileSourceId)}`}
                target="_blank"
                rel="noopener noreferrer"
              >
                <Paperclip size={13} aria-hidden />
                <span className="doc-attachments-name">{f.filename}</span>
                {f.byteLength ? (
                  <span className="doc-attachments-size">{formatFileSize(f.byteLength)}</span>
                ) : null}
              </a>
            </li>
          ))}
        </ul>
      ) : null}
    </>
  );

  const send = async () => {
    if ((!text.trim() && !pending.length) || text.length > MAX_LENGTH) return;
    setSending(true);
    try {
      const res = await apiSend<{ data: Comment[] }>(path, "POST", {
        body: text,
        ...(pending.length ? { fileSourceIds: pending.map((f) => f.fileSourceId) } : {}),
      });
      qc.setQueryData(key, res.data);
      setText("");
      if (pending.length) {
        setPending([]);
        await qc.invalidateQueries({ queryKey: attachmentsQueryKey("project", sourceId) });
      }
      toast(
        kind === "project" && !clientAccess ? "Posted." : "Reply sent. The client gets an email.",
        "success",
      );
    } catch (err) {
      toast(errorMessage(err, "Couldn't post the comment"), "error");
    } finally {
      setSending(false);
    }
  };

  return (
    <div
      className="card pad"
      style={{ marginTop: 16 }}
      aria-label={kind === "project" ? "Discussion" : "Client conversation"}
    >
      <h2 style={{ margin: 0, display: "flex", alignItems: "center", gap: 6, fontSize: "1.17em" }}>
        <MessageSquare size={16} aria-hidden />{" "}
        {kind === "project" ? "Discussion" : "Client conversation"}
        {comments.length ? <span className="muted"> ({comments.length})</span> : null}
      </h2>
      <p className="muted" style={{ margin: "4px 0 12px", fontSize: 13 }}>
        {kind === "project"
          ? clientAccess
            ? "Your team on this project and the client see these. The client reads them in their client account and gets an email for each post."
            : "Your team on this project sees these. Invite the client (Edit Project → Client Access) to share the discussion and files with them."
          : w(
              `The client sees these on the ${kind}'s page and in their client account, and gets an email for each reply. Notes for your team go in History and Comments below.`,
            )}
      </p>
      {comments.length === 0 ? (
        <p className="muted" style={{ fontSize: 13.5 }}>
          No messages yet.
        </p>
      ) : (
        <ol style={{ listStyle: "none", padding: 0, margin: "0 0 12px" }}>
          {(isProject
            ? threadComments(comments)
            : comments.map((c) => ({ post: c, replies: [] as Comment[] }))
          ).map(({ post: c, replies }) => (
            <li
              key={c.id}
              style={{
                padding: "10px 12px",
                borderRadius: 8,
                marginBottom: 8,
                background: c.fromClient ? "var(--surface-muted)" : "var(--info-bg)",
              }}
            >
              {renderComment(c)}
              {replies.length ? (
                <ol
                  aria-label={`Replies to ${c.author}`}
                  style={{
                    listStyle: "none",
                    padding: "0 0 0 12px",
                    margin: "8px 0 0",
                    borderLeft: "2px solid var(--border-strong)",
                  }}
                >
                  {replies.map((r) => (
                    <li key={r.id} style={{ padding: "6px 0" }}>
                      {renderComment(r)}
                    </li>
                  ))}
                </ol>
              ) : null}
              {isProject && canPost ? (
                replyTo === c.id ? (
                  <div style={{ marginTop: 8 }}>
                    <textarea
                      aria-label={`Reply to ${c.author}`}
                      className="input"
                      rows={2}
                      autoFocus
                      placeholder="Write a reply…"
                      value={replyText}
                      onChange={(e) => setReplyText(e.target.value)}
                      style={{ width: "100%", resize: "vertical" }}
                    />
                    {replyText.length > MAX_LENGTH ? (
                      <div role="alert" style={{ color: "var(--red)", fontSize: 13 }}>
                        Comments can be up to {MAX_LENGTH} characters.
                      </div>
                    ) : null}
                    <div style={{ display: "flex", gap: 6, marginTop: 6 }}>
                      <button
                        type="button"
                        className="btn primary sm"
                        disabled={sending || !replyText.trim() || replyText.length > MAX_LENGTH}
                        onClick={() => sendReply(c.id)}
                      >
                        {sending ? "Sending…" : "Post reply"}
                      </button>
                      <button
                        type="button"
                        className="btn sm"
                        onClick={() => {
                          setReplyTo(null);
                          setReplyText("");
                        }}
                      >
                        Cancel
                      </button>
                    </div>
                  </div>
                ) : (
                  <button
                    type="button"
                    className="btn ghost sm"
                    style={{ marginTop: 6 }}
                    onClick={() => {
                      setReplyTo(c.id);
                      setReplyText("");
                    }}
                  >
                    Reply<span className="sr-only"> to {c.author}</span>
                  </button>
                )
              ) : null}
            </li>
          ))}
        </ol>
      )}
      {canPost ? (
        <>
          <textarea
            aria-label={kind === "project" ? "Write a post" : "Reply to the client"}
            className="input"
            rows={3}
            placeholder={kind === "project" ? "Write a post…" : "Reply to the client…"}
            value={text}
            onChange={(e) => setText(e.target.value)}
            style={{ width: "100%", resize: "vertical" }}
          />
          {text.length > MAX_LENGTH ? (
            <div role="alert" style={{ color: "var(--red)", fontSize: 13, marginTop: 6 }}>
              Comments can be up to {MAX_LENGTH} characters.
            </div>
          ) : null}
          {pending.length ? (
            <ul
              className="doc-attachments-list"
              aria-label="Files to share"
              style={{ marginTop: 6 }}
            >
              {pending.map((f) => (
                <li key={f.fileSourceId}>
                  <span>
                    <Paperclip size={13} aria-hidden />{" "}
                    <span className="doc-attachments-name">{f.filename}</span>
                  </span>
                  <button
                    type="button"
                    className="btn ghost sm"
                    aria-label={`Don't share ${f.filename} with this post`}
                    title="Keep it in Files, but not in this post"
                    onClick={() =>
                      setPending((p) => p.filter((x) => x.fileSourceId !== f.fileSourceId))
                    }
                  >
                    <X size={14} />
                  </button>
                </li>
              ))}
            </ul>
          ) : null}
          <div style={{ marginTop: 8, display: "flex", gap: 8, alignItems: "center" }}>
            <button
              type="button"
              className="btn primary sm"
              disabled={
                sending ||
                uploading ||
                (!text.trim() && !pending.length) ||
                text.length > MAX_LENGTH
              }
              onClick={send}
            >
              {sending ? "Sending…" : isProject ? "Post" : "Send reply"}
            </button>
            {canAttach ? (
              <>
                <input
                  ref={fileInput}
                  type="file"
                  multiple
                  hidden
                  accept={PROJECT_FILE_ACCEPT}
                  onChange={(e) => attach(e.target.files)}
                />
                <button
                  type="button"
                  className="btn sm"
                  disabled={uploading || pending.length >= MAX_POST_FILES}
                  onClick={() => fileInput.current?.click()}
                >
                  <Paperclip size={14} /> {uploading ? "Uploading…" : "Attach files"}
                </button>
                <span className="muted" style={{ fontSize: 12.5 }}>
                  Up to 50 MB each. They're added to the project's Files too.
                </span>
              </>
            ) : null}
          </div>
        </>
      ) : null}
    </div>
  );
}
