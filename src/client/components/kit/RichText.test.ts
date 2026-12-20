import { describe, expect, it } from "vite-plus/test";
import { richTextImageProblem } from "./RichText";

describe("rich text images", () => {
  it("inserts only the PNG and JPEG images the PDF can show", () => {
    expect(richTextImageProblem({ type: "image/png", name: "map.png" })).toBeNull();
    expect(richTextImageProblem({ type: "image/jpeg", name: "photo.jpg" })).toBeNull();
    expect(richTextImageProblem({ type: "image/gif", name: "banner.gif" })).toContain(
      '"banner.gif" can\'t be inserted: only PNG and JPEG',
    );
    expect(richTextImageProblem({ type: "image/webp", name: "x.webp" })).not.toBeNull();
  });
});
