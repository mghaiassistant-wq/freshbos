import { createFileRoute } from "@tanstack/react-router";
import { validateNewDocumentSearch } from "../../client/lib/new-document-search";
import { RetainersPage } from "../../client/pages/invoices";

export const Route = createFileRoute("/retainers")({
  staticData: { module: "invoices" },
  // ?new=… opens the add form (the dashboard's Create New… menu).
  validateSearch: validateNewDocumentSearch,
  component: RetainersPage,
});
