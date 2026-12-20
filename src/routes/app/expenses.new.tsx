import { createFileRoute } from "@tanstack/react-router";
import { validateNewExpenseSearch } from "../../client/lib/expense-form";
import type { NewExpenseSearch } from "../../client/lib/expense-form";
import { validateNewDocumentSearch } from "../../client/lib/new-document-search";
import type { NewDocumentSearch } from "../../client/lib/new-document-search";
import { ExpenseFormPage } from "../../client/pages/forms";

export const Route = createFileRoute("/expenses/new")({
  staticData: { module: "expenses" },
  // ?recurring=true opens a recurring expense; ?clientId= (from a client's page) preselects the client.
  validateSearch: (search: Record<string, unknown>): NewExpenseSearch & NewDocumentSearch => {
    const { clientId } = validateNewDocumentSearch(search);
    return { ...validateNewExpenseSearch(search), ...(clientId ? { clientId } : {}) };
  },
  component: ExpenseFormPage,
});
