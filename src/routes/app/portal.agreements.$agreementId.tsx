import { createFileRoute } from "@tanstack/react-router";
import { PortalAgreementPage } from "../../client/pages/agreement-sign";

export const Route = createFileRoute("/portal/agreements/$agreementId")({
  component: PortalAgreementPage,
});
