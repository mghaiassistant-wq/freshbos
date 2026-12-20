import { createFileRoute } from "@tanstack/react-router";
import { validateNewDocumentSearch } from "../../client/lib/new-document-search";
import { TimeTrackingPage } from "../../client/pages/time-tracking";

export const Route = createFileRoute("/time-tracking")({
  staticData: { module: "timeTracking" },
  validateSearch: validateNewDocumentSearch,
  component: TimeTrackingPage,
});
