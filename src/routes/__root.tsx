import { QueryClientProvider } from "@tanstack/react-query";
import { HeadContent, Scripts, createRootRoute } from "@tanstack/react-router";
import { StrictMode } from "react";
import type { ReactNode } from "react";
import { queryClient } from "../client/app/query-client";
import { NotFoundScreen, RouteErrorScreen } from "../client/components/route-status";
import { AppShell } from "../client/components/shell";
import { ToastProvider } from "../client/components/toast";
import { startErrorTracking } from "../client/lib/error-tracking";
import { registerServiceWorker } from "../client/lib/pwa";
import { clearLegacyAuthStorage } from "../client/lib/session";
import { installTabBusiness } from "../client/lib/tab-business";
import {
  DARK_THEME_COLOR,
  LIGHT_THEME_COLOR,
  THEME_INIT_SCRIPT,
  applyThemePreference,
  getThemePreference,
  metaContentForPreference,
} from "../client/lib/theme";
import appCss from "../client/styles.css?url";
import { APP_NAME } from "../shared/app-info";

// Auth is cookie-only (HttpOnly session cookie); drop any token/auth state older builds kept in localStorage.
if (typeof window !== "undefined") clearLegacyAuthStorage();
// Several businesses (#290): each tab keeps the business it shows and names it in API requests.
if (typeof window !== "undefined") installTabBusiness();
if (typeof window !== "undefined") applyThemePreference(getThemePreference());
// Installable app and push notifications: the service worker caches the app shell only.
if (typeof window !== "undefined") registerServiceWorker();
// Optional Sentry error tracking: loads only when the operator set SENTRY_DSN (docs/configuration.md).
if (typeof window !== "undefined") void startErrorTracking();

/**
 * Root of the app. Pages render in the browser only (`ssr: false`): many components read `window`
 * and `localStorage` while rendering. The server renders just this HTML shell, then the client
 * takes over. AppShell enforces sign-in and each route's permission module (staticData.module).
 */
export const Route = createRootRoute({
  ssr: false,
  head: () => ({
    meta: [
      { charSet: "utf-8" },
      { name: "viewport", content: "width=device-width, initial-scale=1.0" },
      { name: "theme-color", content: LIGHT_THEME_COLOR, media: "(prefers-color-scheme: light)" },
      { name: "theme-color", content: DARK_THEME_COLOR, media: "(prefers-color-scheme: dark)" },
      // Installed app (PWA): public/manifest.webmanifest, public/sw.js.
      { name: "mobile-web-app-capable", content: "yes" },
      { name: "apple-mobile-web-app-capable", content: "yes" },
      { name: "apple-mobile-web-app-title", content: APP_NAME },
      { name: "apple-mobile-web-app-status-bar-style", content: "default" },
      { title: APP_NAME },
    ],
    links: [
      { rel: "icon", type: "image/svg+xml", href: "/favicon.svg" },
      { rel: "manifest", href: "/manifest.webmanifest" },
      { rel: "apple-touch-icon", href: "/icons/apple-touch-icon.png" },
      { rel: "stylesheet", href: appCss },
    ],
    scripts: [{ children: THEME_INIT_SCRIPT }],
  }),
  shellComponent: RootDocument,
  component: RootComponent,
  errorComponent: RouteErrorScreen,
  notFoundComponent: NotFoundScreen,
});

function RootDocument({ children }: { children: ReactNode }) {
  return (
    <html lang="en">
      <head>
        <meta name="color-scheme" content={metaContentForPreference(getThemePreference())} />
        <HeadContent />
      </head>
      <body>
        {children}
        <Scripts />
      </body>
    </html>
  );
}

function RootComponent() {
  return (
    <StrictMode>
      <QueryClientProvider client={queryClient}>
        <ToastProvider>
          <AppShell />
        </ToastProvider>
      </QueryClientProvider>
    </StrictMode>
  );
}
