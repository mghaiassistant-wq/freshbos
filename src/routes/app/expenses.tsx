import { createFileRoute } from "@tanstack/react-router";
import { validateExpenseListSearch } from "../../client/lib/expense-search";
import { ExpensesPage } from "../../client/pages/expenses";

export const Route = createFileRoute("/expenses")({
  staticData: { module: "expenses" },
  validateSearch: validateExpenseListSearch,
  component: ExpensesPage,
});
