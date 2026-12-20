// The comment thread a client sees on an invoice or estimate: on its share page (by token) and in
// the client portal (signed in), and a project's discussion in the client portal. Comments are plain text: React renders them as text, never HTML.
import { LinkifiedText } from "../../lib/linkify";
import { useEffect, useState } from "react";
import { Paperclip } from "lucide-react";
import type { Translate } from "../../../shared/document-i18n";
import { MAX_POST_FILES, PROJECT_FILE_ACCEPT } from "../../../shared/project-files";
import { publicGet, publicPost } from "./portal-data";
import { threadComments } from "./comment-thread";
import { formatDateTime } from "../../lib/format";

/** A file shared with a project discussion post. */
export type ClientPostFile = { fileSourceId: string; filename: string; byteLength: number | null };

export type ClientComment = {
  id: string;
  fromClient: boolean;
  author: string;
  body: string;
  createdAt: string;
  /** Project discussion: files shared with the post. */
  files?: ClientPostFile[];
  /** Project discussion: the post this reply answers (#608). */
  parentId?: string | null;
};

/** Matches the server (src/server/ops/document-comments.ts). */
export const MAX_COMMENT_LENGTH = 2000;

/** In the business's date format (#692), in the client's language. */
function formatWhen(iso: string, locale?: string): string {
  return formatDateTime(iso, locale);
}

export function ClientComments({
  t,
  locale,
  business,
  listUrl,
  postUrl,
  extraBody,
  title,
  intro,
  attach,
}: {
  t: Translate;
  locale?: string;
  business: string;
  /** GET: { data: ClientComment[] } */
  listUrl: string;
  /** POST { body, ...extraBody }: { data: ClientComment[] } */
  postUrl: string;
  extraBody?: Record<string, unknown>;
  /** Heading and intro line; default: the document's comments. */
  title?: string;
  intro?: string;
  /** Project discussions: files can be shared with a post (uploaded to the project first). */
  attach?: {
    upload: (file: File) => Promise<{ file?: ClientPostFile; error?: string }>;
    fileUrl: (fileSourceId: string) => string;
  };
}) {
  const [comments, setComments] = useState<ClientComment[] | null>(null);
  const [text, setText] = useState("");
  const [sending, setSending] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [pending, setPending] = useState<ClientPostFile[]>([]);
  const [uploading, setUploading] = useState(false);
  // Project discussions (`attach` set): the post being replied to, and the reply.
  const [replyTo, setReplyTo] = useState<string | null>(null);
  const [replyText, setReplyText] = useState("");
  const threaded = Boolean(attach);

  const sendReply = async (parentSourceId: string) => {
    if (!replyText.trim() || replyText.length > MAX_COMMENT_LENGTH) return;
    setSending(true);
    setError(null);
    try {
      const res = await publicPost<{ data?: ClientComment[]; code?: string }>(postUrl, {
        ...extraBody,
        body: replyText,
        parentSourceId,
      });
      if (res.ok && res.data.data) {
        setComments(res.data.data);
        setReplyText("");
        setReplyTo(null);
      } else if (res.status === 429) setError(t("tooManyAttempts"));
      else setError(t("commentError"));
    } catch {
      setError(t("commentError"));
    }
    setSending(false);
  };

  const renderComment = (c: ClientComment) => (
    <>
      <div style={{ fontSize: 12.5, marginBottom: 4 }}>
        <strong>{c.fromClient ? t("commentYou") : c.author}</strong>
        <span className="muted"> · {formatWhen(c.createdAt, locale)}</span>
      </div>
      {c.body ? (
        <div style={{ whiteSpace: "pre-wrap", overflowWrap: "anywhere", fontSize: 14 }}>
          <LinkifiedText text={c.body} />
        </div>
      ) : null}
      {attach && c.files?.length ? (
        <ul style={{ listStyle: "none", padding: 0, margin: "6px 0 0", fontSize: 13.5 }}>
          {c.files.map((f) => (
            <li key={f.fileSourceId}>
              <Paperclip size={13} aria-hidden />{" "}
              <a href={attach.fileUrl(f.fileSourceId)} target="_blank" rel="noopener noreferrer">
                {f.filename}
              </a>
            </li>
          ))}
        </ul>
      ) : null}
    </>
  );

  const addFiles = async (list: FileList | null) => {
    if (!attach || !list?.length) return;
    setUploading(true);
    setError(null);
    let count = pending.length;
    for (const file of Array.from(list)) {
      if (count >= MAX_POST_FILES) break;
      const res = await attach.upload(file);
      if (res.file) {
        const added = res.file;
        count++;
        setPending((p) => [...p, added]);
      } else if (res.error) setError(res.error);
    }
    setUploading(false);
  };

  useEffect(() => {
    publicGet<{ data: ClientComment[] }>(listUrl)
      .then((res) => setComments(res.data))
      .catch(() => setComments([]));
  }, [listUrl]);

  const tooLong = text.length > MAX_COMMENT_LENGTH;
  const send = async () => {
    if ((!text.trim() && !pending.length) || tooLong) return;
    setSending(true);
    setError(null);
    try {
      const res = await publicPost<{ data?: ClientComment[]; code?: string }>(postUrl, {
        ...extraBody,
        body: text,
        ...(pending.length ? { fileSourceIds: pending.map((f) => f.fileSourceId) } : {}),
      });
      if (res.ok && res.data.data) {
        setComments(res.data.data);
        setText("");
        setPending([]);
      } else if (res.status === 429) setError(t("tooManyAttempts"));
      else if (res.data.code === "comment_too_long")
        setError(t("commentTooLong", { max: MAX_COMMENT_LENGTH }));
      else setError(t("commentError"));
    } catch {
      setError(t("commentError"));
    }
    setSending(false);
  };

  return (
    <section
      className="card pad no-print"
      aria-label={title ?? t("comments")}
      style={{ maxWidth: 860, margin: "20px 0 0", padding: 20 }}
    >
      <h2 style={{ marginTop: 0, fontSize: "1.17em" }}>{title ?? t("comments")}</h2>
      <p className="muted" style={{ marginTop: 0, fontSize: 13.5 }}>
        {intro ?? t("commentsIntro", { business })}
      </p>
      {comments === null ? null : comments.length === 0 ? (
        <p className="muted" style={{ fontSize: 13.5 }}>
          {t("noComments")}
        </p>
      ) : (
        <ol style={{ listStyle: "none", padding: 0, margin: "0 0 12px" }}>
          {(threaded
            ? threadComments(comments)
            : comments.map((c) => ({ post: c, replies: [] as ClientComment[] }))
          ).map(({ post: c, replies }) => {
            const who = c.fromClient ? t("commentYou") : c.author;
            return (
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
                {threaded ? (
                  replyTo === c.id ? (
                    <div style={{ marginTop: 8 }}>
                      <textarea
                        aria-label={`${t("commentReply")}: ${who}`}
                        className="input"
                        rows={2}
                        autoFocus
                        placeholder={t("commentReplyPlaceholder")}
                        value={replyText}
                        maxLength={MAX_COMMENT_LENGTH + 100}
                        onChange={(e) => setReplyText(e.target.value)}
                        style={{ width: "100%", resize: "vertical" }}
                      />
                      <div style={{ display: "flex", gap: 6, marginTop: 6 }}>
                        <button
                          type="button"
                          className="btn primary"
                          disabled={
                            sending || !replyText.trim() || replyText.length > MAX_COMMENT_LENGTH
                          }
                          onClick={() => sendReply(c.id)}
                        >
                          {sending ? t("postingComment") : t("commentReply")}
                        </button>
                        <button
                          type="button"
                          className="btn"
                          onClick={() => {
                            setReplyTo(null);
                            setReplyText("");
                          }}
                        >
                          {t("commentReplyCancel")}
                        </button>
                      </div>
                    </div>
                  ) : (
                    <button
                      type="button"
                      className="btn"
                      style={{ marginTop: 6, padding: "2px 10px", fontSize: 12.5 }}
                      aria-label={`${t("commentReply")}: ${who}`}
                      onClick={() => {
                        setReplyTo(c.id);
                        setReplyText("");
                      }}
                    >
                      {t("commentReply")}
                    </button>
                  )
                ) : null}
              </li>
            );
          })}
        </ol>
      )}
      <textarea
        aria-label={t("commentPlaceholder")}
        className="input"
        rows={3}
        placeholder={t("commentPlaceholder")}
        value={text}
        maxLength={MAX_COMMENT_LENGTH + 100}
        onChange={(e) => setText(e.target.value)}
        style={{ width: "100%", resize: "vertical" }}
      />
      {tooLong ? (
        <div role="alert" style={{ color: "var(--danger-text)", fontSize: 13, marginTop: 6 }}>
          {t("commentTooLong", { max: MAX_COMMENT_LENGTH })}
        </div>
      ) : null}
      {error ? (
        <div role="alert" style={{ color: "var(--danger-text)", fontSize: 13, marginTop: 6 }}>
          {error}
        </div>
      ) : null}
      {pending.length ? (
        <ul style={{ listStyle: "none", padding: 0, margin: "6px 0 0", fontSize: 13.5 }}>
          {pending.map((f) => (
            <li key={f.fileSourceId}>
              <Paperclip size={13} aria-hidden /> {f.filename}{" "}
              <button
                type="button"
                className="btn"
                style={{ padding: "0 6px", fontSize: 12.5 }}
                aria-label={`${t("projectRemoveFile")} ${f.filename}`}
                onClick={() =>
                  setPending((p) => p.filter((x) => x.fileSourceId !== f.fileSourceId))
                }
              >
                ×
              </button>
            </li>
          ))}
        </ul>
      ) : null}
      <div
        style={{ marginTop: 8, display: "flex", gap: 8, alignItems: "center", flexWrap: "wrap" }}
      >
        <button
          type="button"
          className="btn primary"
          disabled={sending || uploading || (!text.trim() && !pending.length) || tooLong}
          onClick={send}
        >
          {sending ? t("postingComment") : t("postComment")}
        </button>
        {attach ? (
          <>
            <label
              className="btn"
              style={{ cursor: uploading ? "default" : "pointer" }}
              aria-disabled={uploading || pending.length >= MAX_POST_FILES}
            >
              {uploading ? t("projectUploading") : t("projectAttachFiles")}
              <input
                type="file"
                multiple
                hidden
                disabled={uploading || pending.length >= MAX_POST_FILES}
                accept={PROJECT_FILE_ACCEPT}
                onChange={(e) => {
                  void addFiles(e.target.files);
                  e.target.value = "";
                }}
              />
            </label>
            <span className="muted" style={{ fontSize: 12.5 }}>
              {t("projectFileHint")}
            </span>
          </>
        ) : null}
      </div>
    </section>
  );
}
