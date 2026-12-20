import { createFileRoute } from "@tanstack/react-router";
import { AccountPage } from "../../client/pages/account";

// No permission module: everyone manages their own account (#290).
export const Route = createFileRoute("/account")({ component: AccountPage });
