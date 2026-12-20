import { describe, expect, it } from "vite-plus/test";
import { MCP_TOOL_NAMES } from "../server/mcp/server";
import { MCP_EXAMPLE_PROMPTS, TOKEN_PLACEHOLDER, mcpClientGuides } from "./mcp-connect";

const URL = "https://books.example.com/api/mcp";

describe("mcpClientGuides", () => {
  it("fills this install's MCP URL into every snippet", () => {
    for (const guide of mcpClientGuides(URL)) {
      if (guide.snippet) expect(guide.snippet.value, guide.id).toContain(URL);
    }
  });

  it("covers the common clients", () => {
    expect(mcpClientGuides(URL).map((g) => g.id)).toEqual([
      "claude",
      "claude-code",
      "chatgpt",
      "codex",
      "cursor",
      "vscode",
      "other",
    ]);
  });

  it("builds valid JSON configs", () => {
    const guides = mcpClientGuides(URL);
    const cursor = JSON.parse(guides.find((g) => g.id === "cursor")!.snippet!.value);
    expect(cursor).toEqual({ mcpServers: { freshbos: { url: URL } } });
    const vscode = JSON.parse(guides.find((g) => g.id === "vscode")!.snippet!.value);
    expect(vscode).toEqual({ servers: { freshbos: { type: "http", url: URL } } });
  });

  it("puts a placeholder or the new token in the generic header config", () => {
    const placeholder = mcpClientGuides(URL).find((g) => g.id === "other")!;
    expect(placeholder.snippet!.value).toContain(`Bearer ${TOKEN_PLACEHOLDER}`);
    const withToken = mcpClientGuides(URL, "fbos_abc123").find((g) => g.id === "other")!;
    expect(withToken.snippet!.value).toContain("Bearer fbos_abc123");
  });

  it("gives the Claude Code command", () => {
    const guide = mcpClientGuides(URL).find((g) => g.id === "claude-code")!;
    expect(guide.snippet!.value).toBe(`claude mcp add --transport http freshbos ${URL}`);
  });
});

describe("MCP_EXAMPLE_PROMPTS", () => {
  it("only relies on tools the MCP server has", () => {
    for (const example of MCP_EXAMPLE_PROMPTS) {
      expect(example.tools.length, example.prompt).toBeGreaterThan(0);
      for (const tool of example.tools) expect(MCP_TOOL_NAMES, example.prompt).toContain(tool);
    }
  });

  it("marks prompts that need write tools", () => {
    const writeTools = /^(create|update|delete|invoice_action)/;
    for (const example of MCP_EXAMPLE_PROMPTS) {
      expect(Boolean(example.writes), example.prompt).toBe(
        example.tools.some((t) => writeTools.test(t)),
      );
    }
  });
});
