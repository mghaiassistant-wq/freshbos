/**
 * Rich text for proposal sections: a viewer and a small editor (FreshBooks: proposals have
 * formatted sections with images). Everything shown or saved goes through the shared allowlist
 * sanitiser (src/shared/rich-text.ts); the server sanitises again before storing.
 */
import { useEffect, useRef, useState } from "react";
import { tabUrl } from "../../lib/tab-business";
import type { CSSProperties } from "react";
import { plainTextToHtml, sanitizeRichText } from "../../../shared/rich-text";

/** URL of a stored image for signed-in team members (the files API). */
export const teamImageSrc = (fileId: string) =>
  tabUrl(`/api/files/${encodeURIComponent(fileId)}/content`);

const RICH_TEXT_CSS = `
.ui-rich-text { line-height: 1.65; overflow-wrap: anywhere; }
.ui-rich-text > :first-child { margin-top: 0; }
.ui-rich-text p, .ui-rich-text ul, .ui-rich-text ol, .ui-rich-text blockquote { margin: 0 0 8px; }
.ui-rich-text ul, .ui-rich-text ol { padding-left: 22px; }
.ui-rich-text h2 { font-size: 1.2em; margin: 14px 0 6px; }
.ui-rich-text h3 { font-size: 1.08em; margin: 12px 0 6px; }
.ui-rich-text blockquote { border-left: 3px solid var(--border-strong); padding-left: 10px; color: var(--text-muted); }
.ui-rich-text img { display: block; max-width: 100%; height: auto; margin: 8px 0; border-radius: 4px; }
.ui-rich-text a { color: inherit; text-decoration: underline; }
.ui-rich-editor { min-height: 90px; padding: 8px 10px; outline: none; }
.ui-rich-editor:empty::before { content: attr(data-placeholder); color: var(--text-faint); }
.ui-rich-toolbar { display: flex; flex-wrap: wrap; gap: 2px; padding: 4px; border-bottom: 1px solid var(--border); }
.ui-rich-toolbar button { min-width: 28px; }
`;

function RichTextStyles() {
  return <style>{RICH_TEXT_CSS}</style>;
}

export function RichTextView({
  html,
  imageSrc = teamImageSrc,
  style,
}: {
  html: string;
  /** Where images are read from (team files API, or a share page's token route). */
  imageSrc?: (fileId: string) => string | null;
  style?: CSSProperties;
}) {
  // Sanitised on the server too; this is defence in depth (and turns legacy plain text into paragraphs).
  const clean = sanitizeRichText(html, { imageSrc });
  return (
    <>
      <RichTextStyles />
      <div className="ui-rich-text" style={style} dangerouslySetInnerHTML={{ __html: clean }} />
    </>
  );
}

/**
 * The image types the editor inserts: the ones the PDF can draw (src/server/services/pdf-image.ts),
 * so the PDF a client signs or reads shows every image they saw on the page.
 */
export const RICH_TEXT_IMAGE_TYPES = ["image/png", "image/jpeg"];

/** Why an image can't be inserted, or null when it can. */
export function richTextImageProblem(file: Pick<File, "type" | "name">): string | null {
  const type = file.type === "image/jpg" ? "image/jpeg" : file.type;
  if (RICH_TEXT_IMAGE_TYPES.includes(type)) return null;
  return `"${file.name}" can't be inserted: only PNG and JPEG images can be shown in the PDF. Save it as a PNG or JPEG first.`;
}

const escapeAttr = (v: string) =>
  v.replaceAll("&", "&amp;").replaceAll('"', "&quot;").replaceAll("<", "&lt;");

async function uploadImage(file: File): Promise<string> {
  const form = new FormData();
  form.append("file", file);
  // Not a receipt: an image for this record's text. The server links it to the record on save.
  form.append("entityType", "estimate");
  form.append("relation", "inline-image");
  const res = await fetch("/api/files/upload", {
    method: "POST",
    body: form,
    credentials: "same-origin",
  });
  const body = (await res.json().catch(() => ({}))) as Record<string, unknown>;
  if (!res.ok) throw new Error(String(body.error ?? `Upload failed (${res.status})`));
  const data = (body.data ?? {}) as Record<string, unknown>;
  const id = String(data.sourceId ?? data.source_id ?? "");
  if (!id) throw new Error("Upload failed");
  return id;
}

type CommandId =
  | "bold"
  | "italic"
  | "underline"
  | "heading"
  | "paragraph"
  | "bullets"
  | "numbers"
  | "link"
  | "image";

const COMMANDS: Array<{ id: CommandId; label: string; title: string; style?: CSSProperties }> = [
  { id: "bold", label: "B", title: "Bold", style: { fontWeight: 700 } },
  { id: "italic", label: "I", title: "Italic", style: { fontStyle: "italic" } },
  { id: "underline", label: "U", title: "Underline", style: { textDecoration: "underline" } },
  { id: "heading", label: "H", title: "Heading" },
  { id: "paragraph", label: "¶", title: "Paragraph" },
  { id: "bullets", label: "•", title: "Bulleted list" },
  { id: "numbers", label: "1.", title: "Numbered list" },
  { id: "link", label: "Link", title: "Link" },
  { id: "image", label: "Image", title: "Insert image" },
];

/**
 * A small rich-text editor (contentEditable with a toolbar). Emits sanitised HTML in which images
 * are references to stored files (`<img data-file-id>`), never a URL.
 */
export function RichTextEditor({
  value,
  onChange,
  placeholder,
  ariaLabel,
  images = true,
}: {
  value: string;
  onChange: (html: string) => void;
  placeholder?: string;
  ariaLabel?: string;
  /** Offer Insert image. */
  images?: boolean;
}) {
  const ref = useRef<HTMLDivElement>(null);
  const fileRef = useRef<HTMLInputElement>(null);
  const lastEmitted = useRef<string | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [uploading, setUploading] = useState(false);

  // Load the value into the editor when it changes from outside (not on every keystroke, which
  // would move the caret).
  useEffect(() => {
    const el = ref.current;
    if (!el || value === lastEmitted.current) return;
    el.innerHTML = sanitizeRichText(value, { imageSrc: teamImageSrc });
    lastEmitted.current = value;
  }, [value]);

  const emit = () => {
    const el = ref.current;
    if (!el) return;
    const html = sanitizeRichText(el.innerHTML);
    lastEmitted.current = html;
    onChange(html);
  };

  const exec = (command: string, arg?: string) => {
    ref.current?.focus();
    document.execCommand(command, false, arg);
    emit();
  };

  const addLink = () => {
    const url = window.prompt("Link URL (https://…)");
    if (!url) return;
    const href = /^(https?:\/\/|mailto:)/i.test(url.trim()) ? url.trim() : `https://${url.trim()}`;
    exec("createLink", href);
  };

  const onPickImage = async (file: File | undefined) => {
    if (!file) return;
    setError(null);
    const problem = richTextImageProblem(file);
    if (problem) {
      setError(problem);
      if (fileRef.current) fileRef.current.value = "";
      return;
    }
    setUploading(true);
    try {
      const id = await uploadImage(file);
      // Alt text, so screen readers (and the PDF's tags) say what the image shows.
      const alt =
        window.prompt(
          "Describe the image for people who can't see it (leave empty if it's decoration)",
        ) ?? "";
      const safe = sanitizeRichText(`<img data-file-id="${id}" alt="${escapeAttr(alt.trim())}">`, {
        imageSrc: teamImageSrc,
      });
      exec("insertHTML", safe);
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err));
    } finally {
      setUploading(false);
      if (fileRef.current) fileRef.current.value = "";
    }
  };

  const runCommand = (id: CommandId) => {
    switch (id) {
      case "bold":
      case "italic":
      case "underline":
        exec(id);
        break;
      case "heading":
        exec("formatBlock", "<h3>");
        break;
      case "paragraph":
        exec("formatBlock", "<p>");
        break;
      case "bullets":
        exec("insertUnorderedList");
        break;
      case "numbers":
        exec("insertOrderedList");
        break;
      case "link":
        addLink();
        break;
      case "image":
        fileRef.current?.click();
        break;
    }
  };

  return (
    <div className="input" style={{ padding: 0, height: "auto", display: "block" }}>
      <RichTextStyles />
      <div className="ui-rich-toolbar" role="toolbar" aria-label="Formatting">
        {COMMANDS.filter((c) => images || c.id !== "image").map((c) => (
          <button
            key={c.title}
            type="button"
            className="btn btn-ghost btn-sm"
            title={c.title}
            aria-label={c.title}
            style={c.style}
            disabled={uploading && c.id === "image"}
            // Keep the editor's selection when clicking the toolbar.
            onMouseDown={(e) => e.preventDefault()}
            onClick={() => runCommand(c.id)}
          >
            {c.label}
          </button>
        ))}
        <input
          ref={fileRef}
          type="file"
          accept={RICH_TEXT_IMAGE_TYPES.join(",")}
          style={{ display: "none" }}
          onChange={(e) => void onPickImage(e.target.files?.[0])}
        />
      </div>
      <div
        ref={ref}
        className="ui-rich-text ui-rich-editor"
        contentEditable
        suppressContentEditableWarning
        role="textbox"
        aria-multiline="true"
        aria-label={ariaLabel}
        data-placeholder={placeholder ?? ""}
        onInput={emit}
        onBlur={emit}
        onPaste={(e) => {
          // Pasted HTML goes through the same allowlist; images from elsewhere are dropped.
          e.preventDefault();
          const html = e.clipboardData.getData("text/html");
          const text = e.clipboardData.getData("text/plain");
          exec(
            "insertHTML",
            html ? sanitizeRichText(html, { imageSrc: teamImageSrc }) : plainTextToHtml(text),
          );
        }}
      />
      {uploading ? (
        <div className="muted" style={{ padding: "4px 10px" }}>
          Uploading image…
        </div>
      ) : null}
      {error ? (
        <div role="alert" style={{ padding: "4px 10px", color: "var(--danger)" }}>
          {error}
        </div>
      ) : null}
    </div>
  );
}
