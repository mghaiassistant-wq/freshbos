import { createFileRoute } from "@tanstack/react-router";
import { SignBody } from "../../../../../server/ops/agreements";
import { apiHandlers, callDb, readJson } from "../../../../../server/rpc";

/** POST /api/public/agreements/:token/sign { signature, consent: true, contentHash } */
export const Route = createFileRoute("/api/public/agreements/$token/sign")({
  server: {
    handlers: apiHandlers({
      POST: async ({ request, params }) => {
        const body = await readJson(request, SignBody);
        return callDb(request, "public.agreementSign", { ...body, token: params.token });
      },
    }),
  },
});
