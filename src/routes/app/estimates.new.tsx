import { createFileRoute } from "@tanstack/react-router";
import { validateNewDocumentSearch } from "../../client/lib/new-document-search";
import { EstimateFormPage } from "../../client/pages/forms";

export const Route = createFileRoute("/estimates/new")({
  staticData: { module: "estimates" },
  validateSearch: validateNewDocumentSearch,
  component: EstimateFormPage,
});
