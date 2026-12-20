import { createFileRoute } from "@tanstack/react-router";
import { validateNewDocumentSearch } from "../../client/lib/new-document-search";
import { ProjectFormPage } from "../../client/pages/forms";

export const Route = createFileRoute("/projects/new")({
  staticData: { module: "projects" },
  validateSearch: validateNewDocumentSearch,
  component: ProjectFormPage,
});
