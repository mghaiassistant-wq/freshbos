import { expect, it } from "vite-plus/test";
import { documentRef, inboxItems } from "./document-inbox";
import type { ExpenseDraft, FileRow } from "./expenses";

const upload: FileRow = {
  source_id: "a",
  original_filename: "receipt.png",
  inbox_origin: "upload",
  downloaded_at: "2026-06-01",
};

it("pairs an email with its own scan once, newest first, even when two filenames match", () => {
  const email: FileRow = {
    ...upload,
    source_id: "b",
    inbox_origin: "email",
    downloaded_at: "2026-06-02",
  };
  const draft: ExpenseDraft = {
    sourceId: "d",
    fileSourceId: "b",
    originalFilename: "receipt.png",
    mediaType: "image/png",
    fields: { vendor: "Paper Co" },
    staffName: null,
    createdAt: "2026-06-02",
  };
  const items = inboxItems([upload, email], [draft]);
  expect(items.map(documentRef)).toEqual([
    { fileSourceId: "b", draftSourceId: "d" },
    { fileSourceId: "a" },
  ]);
});

it("leaves attachments and non-inbox files in All files", () => {
  expect(
    inboxItems([{ ...upload, entity_source_id: "bill" }, { source_id: "archive" }], []),
  ).toEqual([]);
});
