/**
 * Plaid's sandbox test institutions, for the Connect bank picker in sandbox mode. The ids are
 * Plaid's (https://plaid.com/docs/sandbox/institutions/): a wrong id connects another bank, as
 * "Tattersall" did when it pointed at Tartan Bank's id (QA round 3).
 */
export const PLAID_SANDBOX_BANKS: Array<{ value: string; label: string }> = [
  { value: "ins_109508", label: "First Platypus Bank (US)" },
  { value: "ins_109509", label: "First Gingham Credit Union (US)" },
  { value: "ins_109510", label: "Tattersall Federal Credit Union (US)" },
  { value: "ins_109511", label: "Tartan Bank (US)" },
  { value: "ins_43", label: "Tartan-Dominion Bank of Canada (CA)" },
];
