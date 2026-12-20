import { createFileRoute } from "@tanstack/react-router";
import { validateNewDocumentSearch } from "../../client/lib/new-document-search";
import { RecurringTemplateFormPage } from "../../client/pages/forms";

export const Route = createFileRoute("/recurring-templates/new")({
  staticData: { module: "invoices" },
  validateSearch: validateNewDocumentSearch,
  component: RecurringTemplateFormPage,
});
