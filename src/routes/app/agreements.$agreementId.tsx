import { createFileRoute } from "@tanstack/react-router";
import { AgreementDetailPage } from "../../client/pages/agreements";

export const Route = createFileRoute("/agreements/$agreementId")({
  staticData: { module: "estimates" },
  component: AgreementDetailPage,
});
