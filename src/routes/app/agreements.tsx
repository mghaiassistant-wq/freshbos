import { createFileRoute } from "@tanstack/react-router";
import { AgreementsPage } from "../../client/pages/agreements";

export const Route = createFileRoute("/agreements")({
  staticData: { module: "estimates" },
  component: AgreementsPage,
});
