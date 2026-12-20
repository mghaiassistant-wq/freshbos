import { createFileRoute } from "@tanstack/react-router";
import { validateNewDocumentSearch } from "../../client/lib/new-document-search";
import { RecurringTemplatesPage } from "../../client/pages/invoices";

export const Route = createFileRoute("/recurring-templates")({
  staticData: { module: "invoices" },
  validateSearch: validateNewDocumentSearch,
  component: RecurringTemplatesPage,
});
