/**
 * One MCP connector per business (#652, #290): business #1 at /api/mcp, another business at
 * /api/mcp/<businessId>, each its own OAuth protected resource. A connected app's token works only
 * at the endpoint (business) it was approved for.
 */
import { createHash, randomBytes } from "node:crypto";
import { afterEach, describe, expect, it } from "vite-plus/test";
import { createSecondBusiness, createTestApp, TEST_BUSINESS, TEST_OWNER } from "./test-utils";

const { handleWellKnown } = await import("./auth/forward");

type App = ReturnType<typeof createTestApp>;
const ORIGIN = "https://books.example.com";
const CALLBACK = "https://claude.ai/api/mcp/auth_callback";
const apps: App[] = [];
afterEach(() => {
  while (apps.length) apps.pop()!.close();
});

let ipCounter = 0;
const ip = () => `203.0.113.${(ipCounter++ % 250) + 1}`;

async function raw(app: App, path: string, init: RequestInit = {}) {
  const headers = new Headers(init.headers);
  headers.set("cf-connecting-ip", ip());
  const res = await app.app.request(`${ORIGIN}${path}`, { ...init, headers });
  const text = await res.text();
  let json: any = {};
  try {
    json = JSON.parse(text);
  } catch {
    json = {};
  }
  return { status: res.status, json, headers: res.headers };
}

async function setUp(app: App, email: string, name: string) {
  const res = await app.request(
    "POST",
    "/api/setup",
    { business: { ...TEST_BUSINESS, name }, owner: { ...TEST_OWNER, email } },
    { "cf-connecting-ip": ip() },
  );
  expect(res.status, JSON.stringify(res.json)).toBe(200);
}

async function registerClaude(app: App): Promise<string> {
  const res = await raw(app, "/api/auth/oauth2/register", {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({
      client_name: "Claude",
      redirect_uris: [CALLBACK],
      grant_types: ["authorization_code", "refresh_token"],
      response_types: ["code"],
      token_endpoint_auth_method: "none",
    }),
  });
  expect(res.status, JSON.stringify(res.json)).toBe(201);
  return res.json.client_id as string;
}

/** Authorize + consent (as the app's signed-in member) + code exchange, for `resource`. */
async function connect(app: App, clientId: string, resource: string): Promise<string> {
  const verifier = randomBytes(32).toString("base64url");
  const challenge = createHash("sha256").update(verifier).digest("base64url");
  const query = new URLSearchParams({
    response_type: "code",
    client_id: clientId,
    redirect_uri: CALLBACK,
    code_challenge: challenge,
    code_challenge_method: "S256",
    state: "s",
    scope: "mcp:read mcp:write offline_access",
    resource,
  });
  const az = await app.request("GET", `/api/auth/oauth2/authorize?${query}`);
  expect(az.status, JSON.stringify(az.json)).toBe(302);
  const location = new URL(az.headers.get("location")!, ORIGIN);
  const approved = await app.request("POST", "/api/auth/oauth2/consent", {
    accept: true,
    oauth_query: location.search.slice(1),
  });
  expect(approved.status, JSON.stringify(approved.json)).toBe(200);
  const code = new URL(approved.json.url).searchParams.get("code")!;
  const tokens = await raw(app, "/api/auth/oauth2/token", {
    method: "POST",
    headers: { "Content-Type": "application/x-www-form-urlencoded" },
    body: new URLSearchParams({
      grant_type: "authorization_code",
      code,
      redirect_uri: CALLBACK,
      code_verifier: verifier,
      client_id: clientId,
      resource,
    }).toString(),
  });
  expect(tokens.status, JSON.stringify(tokens.json)).toBe(200);
  return tokens.json.access_token as string;
}

/** Business #1's id (from the directory). */
async function acmeBusinessId(app: App): Promise<string> {
  return (await app.request("GET", "/api/businesses")).json.data.find((b: any) => b.primary)
    .businessId;
}

const toolsList = (app: App, path: string, token: string) =>
  raw(app, path, {
    method: "POST",
    headers: { "Content-Type": "application/json", Authorization: `Bearer ${token}` },
    body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/list" }),
  });

describe("an MCP connector per business", { timeout: 30_000 }, () => {
  it("binds each connected app's token to the business it was approved for", async () => {
    const acme = createTestApp();
    apps.push(acme);
    await setUp(acme, TEST_OWNER.email, "Acme Inc.");
    // Claude registered before the second business existed.
    const clientId = await registerClaude(acme);
    const globex = createSecondBusiness(acme);
    apps.push(globex);
    await setUp(globex, "owner@globex.example.com", "Globex Ltd.");
    const globexPath = `/api/mcp/${globex.businessId}`;

    const acmeToken = await connect(acme, clientId, `${ORIGIN}/api/mcp`);
    const globexToken = await connect(globex, clientId, `${ORIGIN}${globexPath}`);

    expect((await toolsList(acme, "/api/mcp", acmeToken)).status).toBe(200);
    expect((await toolsList(acme, globexPath, globexToken)).status).toBe(200);
    // Each token is for its own endpoint only.
    const crossed = await toolsList(acme, globexPath, acmeToken);
    expect(crossed.status).toBe(401);
    expect(crossed.headers.get("www-authenticate")).toContain(
      `resource_metadata="${ORIGIN}/.well-known/oauth-protected-resource${globexPath}"`,
    );
    expect((await toolsList(acme, "/api/mcp", globexToken)).status).toBe(401);

    // Each endpoint describes itself.
    const metadata = async (path: string) => {
      await acme.request("GET", "/api/auth/session");
      const res = await handleWellKnown(new Request(`${ORIGIN}${path}`))!;
      expect(res.status).toBe(200);
      return (await res.json()) as { resource: string };
    };
    expect((await metadata(`/.well-known/oauth-protected-resource${globexPath}`)).resource).toBe(
      `${ORIGIN}${globexPath}`,
    );
    expect((await metadata("/.well-known/oauth-protected-resource/api/mcp")).resource).toBe(
      `${ORIGIN}/api/mcp`,
    );
    // No endpoint (#755): an unknown business, and business #1's own id (its endpoint is /api/mcp).
    for (const id of ["biz_0000000000", acme.businessId ?? (await acmeBusinessId(acme))]) {
      const none = await handleWellKnown(
        new Request(`${ORIGIN}/.well-known/oauth-protected-resource/api/mcp/${id}`),
      )!;
      expect(none.status).toBe(404);
    }
    // A connected app shows when it was last used (#755).
    const used = (await acme.request("GET", "/api/auth/connected-apps")).json.data[0];
    expect(used.lastUsedAt).toBeTruthy();
    // AI Assistants shows each business its own address.
    expect((await globex.request("GET", "/api/auth/tokens")).json.mcpPath).toBe(globexPath);

    // Disconnecting the app in Acme leaves Globex's connection alone.
    const acmeApp = (await acme.request("GET", "/api/auth/connected-apps")).json.data[0];
    expect((await acme.request("DELETE", `/api/auth/connected-apps/${acmeApp.id}`)).status).toBe(
      200,
    );
    expect((await toolsList(acme, "/api/mcp", acmeToken)).status).toBe(401);
    expect((await toolsList(acme, globexPath, globexToken)).status).toBe(200);
  });

  it("keeps a connector on its own business, whatever the request names", async () => {
    const acme = createTestApp();
    apps.push(acme);
    await setUp(acme, TEST_OWNER.email, "Acme Inc.");
    const globex = createSecondBusiness(acme);
    apps.push(globex);
    await setUp(globex, "owner@globex.example.com", "Globex Ltd.");
    const globexId = globex.businessId!;
    // Jane (Acme's owner) is also a member of Globex.
    await globex.request("POST", "/api/team-members", {
      firstName: "Jane",
      email: TEST_OWNER.email,
      role: "admin",
    });
    acme.verifySignInEmail(TEST_OWNER.email);
    expect((await acme.request("POST", `/api/businesses/${globexId}/accept`, {})).status).toBe(200);
    const clientId = await registerClaude(acme);
    const token = await connect(acme, clientId, `${ORIGIN}/api/mcp`);

    const profile = (path: string, headers: Record<string, string> = {}) =>
      raw(acme, path, {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          Authorization: `Bearer ${token}`,
          ...headers,
        },
        body: JSON.stringify({
          jsonrpc: "2.0",
          id: 1,
          method: "tools/call",
          params: { name: "get_business_profile", arguments: {} },
        }),
      });
    const acmeOnly = (res: { status: number; json: any }) => {
      expect(res.status).toBe(200);
      const text = JSON.stringify(res.json);
      expect(text).toContain("Acme Inc.");
      expect(text).not.toContain("Globex");
    };
    acmeOnly(await profile("/api/mcp"));
    acmeOnly(await profile("/api/mcp", { "X-Freshbos-Business": globexId }));
    acmeOnly(await profile(`/api/mcp?business=${globexId}`));
    acmeOnly(await profile("/api/mcp", { Cookie: `freshbos_business=${globexId}` }));
    expect((await profile(`/api/mcp/${globexId}`)).status).toBe(401);
    // Globex's Connected apps don't list Acme's connector, and can't disconnect it.
    const globexApps = await acme.request("GET", "/api/auth/connected-apps", undefined, {
      "x-freshbos-business": globexId,
    });
    expect(globexApps.json.data).toEqual([]);
    const acmeApps = (await acme.request("GET", "/api/auth/connected-apps")).json.data;
    expect(acmeApps).toHaveLength(1);
    expect(
      (
        await acme.request("DELETE", `/api/auth/connected-apps/${acmeApps[0].id}`, undefined, {
          "x-freshbos-business": globexId,
        })
      ).status,
    ).toBe(404);
    acmeOnly(await profile("/api/mcp"));
  });

  it("disconnects an app from one business only", async () => {
    const acme = createTestApp();
    apps.push(acme);
    await setUp(acme, TEST_OWNER.email, "Acme Inc.");
    const globex = createSecondBusiness(acme);
    apps.push(globex);
    await setUp(globex, "owner@globex.example.com", "Globex Ltd.");
    const globexId = globex.businessId!;
    await globex.request("POST", "/api/team-members", {
      firstName: "Jane",
      email: TEST_OWNER.email,
      role: "admin",
    });
    acme.verifySignInEmail(TEST_OWNER.email);
    expect((await acme.request("POST", `/api/businesses/${globexId}/accept`, {})).status).toBe(200);
    // Jane connects the same app to both businesses.
    const clientId = await registerClaude(acme);
    const acmeToken = await connect(acme, clientId, `${ORIGIN}/api/mcp`);
    const globexPath = `/api/mcp/${globexId}`;
    const globexToken = await connect(acme, clientId, `${ORIGIN}${globexPath}`);
    expect((await toolsList(acme, "/api/mcp", acmeToken)).status).toBe(200);
    expect((await toolsList(acme, globexPath, globexToken)).status).toBe(200);
    const inGlobex = { "x-freshbos-business": globexId };
    const appsIn = async (headers: Record<string, string> = {}) =>
      (await acme.request("GET", "/api/auth/connected-apps", undefined, headers)).json
        .data as Array<{
        id: string;
      }>;
    expect(await appsIn()).toHaveLength(1);
    expect(await appsIn(inGlobex)).toHaveLength(1);

    // Disconnected in Acme: Acme's token stops, Globex's keeps working.
    const [app] = await appsIn();
    expect((await acme.request("DELETE", `/api/auth/connected-apps/${app!.id}`)).status).toBe(200);
    expect((await toolsList(acme, "/api/mcp", acmeToken)).status).toBe(401);
    expect((await toolsList(acme, globexPath, globexToken)).status).toBe(200);
    expect(await appsIn()).toHaveLength(0);
    expect(await appsIn(inGlobex)).toHaveLength(1);

    // Then in Globex too.
    const [there] = await appsIn(inGlobex);
    expect(
      (await acme.request("DELETE", `/api/auth/connected-apps/${there!.id}`, undefined, inGlobex))
        .status,
    ).toBe(200);
    expect((await toolsList(acme, globexPath, globexToken)).status).toBe(401);
  });
});
