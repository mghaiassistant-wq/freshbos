import { createFileRoute } from "@tanstack/react-router";
import { NewAgreementPage } from "../../client/pages/agreements";

export const Route = createFileRoute("/agreements/new")({
  staticData: { module: "estimates" },
  component: NewAgreementPage,
});
