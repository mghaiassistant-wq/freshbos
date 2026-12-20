import { createFileRoute } from "@tanstack/react-router";
import { RecurringTemplateEditPage } from "../../client/pages/forms";

export const Route = createFileRoute("/recurring-templates/$templateId/edit")({
  staticData: { module: "invoices" },
  component: RecurringTemplateEditPage,
});
