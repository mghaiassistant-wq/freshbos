import { createFileRoute } from "@tanstack/react-router";
import { AgreementSignPage } from "../../client/pages/agreement-sign";

export const Route = createFileRoute("/sign/$token")({
  component: AgreementSignPage,
});
