// A project discussion as posts with their replies under them (#608, FreshBooks: comments under each
// post). A reply whose post is gone shows as a post of its own.

export type Threaded<T> = { post: T; replies: T[] };

export function threadComments<T extends { id: string; parentId?: string | null }>(
  comments: T[],
): Array<Threaded<T>> {
  const ids = new Set(comments.map((c) => c.id));
  const out: Array<Threaded<T>> = [];
  const byId = new Map<string, Threaded<T>>();
  for (const c of comments) {
    if (c.parentId && ids.has(c.parentId)) continue;
    const t = { post: c, replies: [] as T[] };
    out.push(t);
    byId.set(c.id, t);
  }
  for (const c of comments) {
    if (!c.parentId || !ids.has(c.parentId)) continue;
    const parent = byId.get(c.parentId);
    if (parent) parent.replies.push(c);
    else out.push({ post: c, replies: [] });
  }
  return out;
}
