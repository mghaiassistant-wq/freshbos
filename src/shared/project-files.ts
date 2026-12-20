/**
 * Project file limits, shared by the server (src/server/file-storage.ts) and the pickers in the app
 * and the client portal. FreshBooks takes documents and spreadsheets on a project up to 50 MB.
 */

/** The largest project file (streamed to R2; 10 MB on installs without R2). */
export const MAX_PROJECT_FILE_BYTES = 50 * 1024 * 1024;

/** Most files one project discussion post can carry. */
export const MAX_POST_FILES = 10;

/** The `accept` list for project file pickers. */
export const PROJECT_FILE_ACCEPT =
  "application/pdf,image/png,image/jpeg,image/gif,image/webp,image/heic,.pdf,.png,.jpg,.jpeg,.gif,.webp,.heic,.docx,.xlsx,.pptx,.zip,.csv,.txt";

/**
 * Uploads a project file the way large files must go: the raw file as the body, named in
 * `X-Filename` (src/server/project-file-upload.ts). Resolves with the response.
 */
export function uploadProjectFile(url: string, file: File): Promise<Response> {
  return fetch(url, {
    method: "POST",
    body: file,
    credentials: "same-origin",
    headers: {
      "Content-Type": "application/octet-stream",
      "X-Filename": encodeURIComponent(file.name),
    },
  });
}
