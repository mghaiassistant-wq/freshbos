import { createRouter } from "@tanstack/react-router";
import { getGlobalStartContext } from "@tanstack/react-start";
import { NotFoundScreen, RouteErrorScreen } from "./client/components/route-status";
import { routeTree } from "./routeTree.gen";

/** Router factory used by TanStack Start on the server and in the browser. */
export function getRouter() {
  return createRouter({
    routeTree,
    defaultErrorComponent: RouteErrorScreen,
    defaultNotFoundComponent: NotFoundScreen,
    scrollRestoration: true,
    ssr: { nonce: cspNonce() },
  });
}

/**
 * The page's CSP script nonce. On the server it is the one src/server.ts made for this request
 * (TanStack Start then puts it on every script it renders); in the browser it is read back from
 * the `csp-nonce` meta tag Start renders, so scripts the router adds later carry it too.
 */
function cspNonce(): string | undefined {
  if (typeof document !== "undefined")
    return (
      document.querySelector<HTMLMetaElement>('meta[property="csp-nonce"]')?.content || undefined
    );
  try {
    return (getGlobalStartContext() as { nonce?: string } | undefined)?.nonce;
  } catch {
    return undefined;
  }
}

declare module "@tanstack/react-router" {
  interface Register {
    router: ReturnType<typeof getRouter>;
  }
  interface StaticDataRouteOption {
    /** Permission module (session.permissions.modules key) required to open the route. */
    module?: string;
  }
}
