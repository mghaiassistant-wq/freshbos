import { createFileRoute } from "@tanstack/react-router";
import { validateNewDocumentSearch } from "../../client/lib/new-document-search";
import { InvoiceFormPage } from "../../client/pages/forms";

export const Route = createFileRoute("/invoices/new")({
  staticData: { module: "invoices" },
  validateSearch: validateNewDocumentSearch,
  component: InvoiceFormPage,
});
