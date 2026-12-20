// FreshBooks calls Estimates "Quotes" when the account language is English (UK) (#514). The app's
// own text goes through this; documents, emails and the portal use the document translator
// (src/shared/document-i18n.ts: usesQuotes, quoteWording). Routes and API names stay "estimates".
import { useQuery } from "@tanstack/react-query";
import { quoteWording, usesQuotes } from "../../shared/document-i18n";
import { fetchBusinessProfile } from "./business";

const asIs = (text: string) => text;

/**
 * Says Quote(s) for Estimate(s) in the app's text when the account language is English (UK).
 * `enabled: false` (signed-out pages) skips reading the business profile and leaves text as it is.
 */
export function useEstimateWording(enabled = true): (text: string) => string {
  const q = useQuery({
    queryKey: ["business-profile"],
    queryFn: fetchBusinessProfile,
    staleTime: 60_000,
    enabled,
  });
  return enabled && usesQuotes(q.data?.locale) ? quoteWording : asIs;
}
