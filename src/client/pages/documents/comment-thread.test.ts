import { describe, expect, it } from "vite-plus/test";
import { threadComments } from "./comment-thread";

describe("threadComments", () => {
  it("puts replies under their post, in order", () => {
    const thread = threadComments([
      { id: "a" },
      { id: "b" },
      { id: "r1", parentId: "a" },
      { id: "r2", parentId: "b" },
      { id: "r3", parentId: "a" },
    ]);
    expect(thread.map((t) => [t.post.id, t.replies.map((r) => r.id)])).toEqual([
      ["a", ["r1", "r3"]],
      ["b", ["r2"]],
    ]);
  });

  it("shows a reply whose post is gone as a post", () => {
    expect(threadComments([{ id: "r", parentId: "gone" }]).map((t) => t.post.id)).toEqual(["r"]);
  });
});
