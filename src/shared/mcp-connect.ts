/**
 * "Connect your AI assistant" content for Settings → AI Assistants & MCP (`/settings/mcp`): setup steps for
 * common MCP clients, filled in with this install's endpoint, and example prompts.
 *
 * Steps were checked against each client's docs (December 2026):
 * - Claude: https://support.claude.com/en/articles/11175166 (custom connectors)
 * - Claude Code: https://code.claude.com/docs/en/mcp
 * - ChatGPT: https://help.openai.com/en/articles/12584461 (custom MCP server plugins)
 * - Codex: https://developers.openai.com/codex/mcp
 * - Cursor: https://cursor.com/docs/mcp
 * - VS Code: https://code.visualstudio.com/docs/agents/reference/mcp-configuration
 */

export type McpClientGuide = {
  id: string;
  label: string;
  /** Short steps; `**bold**` marks menu names. */
  steps: string[];
  /** A command or config file to copy. */
  snippet?: { label: string; value: string };
  /** True when the client signs in with OAuth, so no token is needed. */
  oauth: boolean;
};

export const TOKEN_PLACEHOLDER = "fbos_YOUR_TOKEN_HERE";

export function mcpClientGuides(
  mcpUrl: string,
  token: string = TOKEN_PLACEHOLDER,
): McpClientGuide[] {
  return [
    {
      id: "claude",
      label: "Claude",
      oauth: true,
      steps: [
        "On claude.ai, open **Customize → Connectors**, then choose **Add → Add custom connector**. (Team and Enterprise owners add it under **Organization settings → Connectors**.)",
        "Name it Freshbos and paste the MCP URL. Click **Add**, then **Connect**.",
        "Sign in here and click **Allow**. Tick **Read-only** if Claude should only look things up.",
        "The connector then works in Claude Desktop and the mobile apps too.",
      ],
    },
    {
      id: "claude-code",
      label: "Claude Code",
      oauth: true,
      steps: [
        "Run this in your terminal.",
        "Start Claude Code, run **/mcp**, pick freshbos and choose **Authenticate** to sign in.",
      ],
      snippet: {
        label: "Terminal",
        value: `claude mcp add --transport http freshbos ${mcpUrl}`,
      },
    },
    {
      id: "chatgpt",
      label: "ChatGPT",
      oauth: true,
      steps: [
        "On chatgpt.com, open **Plugins**, select **+**, then **Add custom MCP server**. On Business and Enterprise plans an admin may need to allow this first.",
        "Name it Freshbos, paste the MCP URL under **Connection** and choose **OAuth** for authentication.",
        "Accept the warning, select **Create as a plugin**, then install it and sign in here.",
      ],
    },
    {
      id: "codex",
      label: "Codex",
      oauth: true,
      steps: [
        "Add the server, then sign in with OAuth.",
        'Prefer a token? Add `bearer_token_env_var = "FRESHBOS_TOKEN"` under `[mcp_servers.freshbos]` in `~/.codex/config.toml` and export your token as FRESHBOS_TOKEN.',
      ],
      snippet: {
        label: "Terminal",
        value: `codex mcp add freshbos --url ${mcpUrl}\ncodex mcp login freshbos`,
      },
    },
    {
      id: "cursor",
      label: "Cursor",
      oauth: true,
      steps: [
        "Add this to `~/.cursor/mcp.json` (or `.cursor/mcp.json` in a project).",
        "Cursor asks you to sign in the first time it connects.",
      ],
      snippet: {
        label: "mcp.json",
        value: JSON.stringify({ mcpServers: { freshbos: { url: mcpUrl } } }, null, 2),
      },
    },
    {
      id: "vscode",
      label: "VS Code",
      oauth: true,
      steps: [
        "Run **MCP: Add Server** from the Command Palette and choose **HTTP**, or add this to `.vscode/mcp.json`.",
        "VS Code asks you to sign in when GitHub Copilot first uses the server.",
      ],
      snippet: {
        label: ".vscode/mcp.json",
        value: JSON.stringify({ servers: { freshbos: { type: "http", url: mcpUrl } } }, null, 2),
      },
    },
    {
      id: "other",
      label: "Other clients",
      oauth: false,
      steps: [
        "Any MCP client that speaks Streamable HTTP works. Clients that support MCP sign-in (OAuth) only need the URL.",
        "Otherwise create a personal access token below and send it as an `Authorization: Bearer` header.",
      ],
      snippet: {
        label: "mcp.json",
        value: JSON.stringify(
          {
            mcpServers: {
              freshbos: { url: mcpUrl, headers: { Authorization: `Bearer ${token}` } },
            },
          },
          null,
          2,
        ),
      },
    },
  ];
}

export type McpExamplePrompt = {
  prompt: string;
  /** MCP tools the assistant uses for it (a test checks they exist). */
  tools: string[];
  /** Needs write access (not available to read-only connections). */
  writes?: boolean;
};

export const MCP_EXAMPLE_PROMPTS: McpExamplePrompt[] = [
  { prompt: "Which invoices are overdue, and by how much?", tools: ["list_invoices"] },
  { prompt: "Summarize this month's profit and loss.", tools: ["run_report"] },
  {
    prompt: "What did I spend on software this year?",
    tools: ["list_resources", "list_expenses", "run_report"],
  },
  {
    prompt: "Draft an invoice for Acme Inc. for 10 hours of design at my usual rate.",
    tools: ["list_clients", "list_resources", "create_invoice"],
    writes: true,
  },
  {
    prompt: "Categorize last month's uncategorized expenses.",
    tools: ["list_expenses", "list_resources", "update_expense"],
    writes: true,
  },
  {
    prompt: "Log 2 hours on the Website Redesign project for today.",
    tools: ["list_projects", "create_time_entry"],
    writes: true,
  },
  { prompt: "Do I have any duplicate expenses?", tools: ["find_duplicate_expenses"] },
  { prompt: "Which clients brought in the most revenue this year?", tools: ["run_report"] },
];
