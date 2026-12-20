import { createFileRoute } from "@tanstack/react-router";
import { EditAgreementPage } from "../../client/pages/agreements";

export const Route = createFileRoute("/agreements/$agreementId/edit")({
  staticData: { module: "estimates" },
  component: EditAgreementPage,
});
