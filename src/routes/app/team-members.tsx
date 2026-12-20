import { createFileRoute } from "@tanstack/react-router";
import { validateNewDocumentSearch } from "../../client/lib/new-document-search";
import { TeamMembersPage } from "../../client/pages/misc";

export const Route = createFileRoute("/team-members")({
  staticData: { module: "teamMembers" },
  // ?new=… opens the add form (the dashboard's Create New… menu).
  validateSearch: validateNewDocumentSearch,
  component: TeamMembersPage,
});
