import { createFileRoute } from "@tanstack/react-router";
import { validateNewDocumentSearch } from "../../client/lib/new-document-search";
import { PaymentsPage } from "../../client/pages/payments";

export const Route = createFileRoute("/payments")({
  staticData: { module: "payments" },
  // ?new=… opens the add form (the dashboard's Create New… menu).
  validateSearch: validateNewDocumentSearch,
  component: PaymentsPage,
});
