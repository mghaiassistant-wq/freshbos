// The Disconnect and Remove dialogs (src/client/pages/misc/banking.tsx) say what happens to the bank login.

/**
 * What happens to the bank login: Plaid revokes it only when no other account uses it; otherwise
 * the other accounts on it keep syncing.
 */
export function loginEffect(
  conn: { provider: string },
  otherAccountsOnLogin: number | undefined,
): string {
  if (conn.provider === "simplefin")
    return "Its SimpleFIN access is deleted here; other accounts on the same SimpleFIN connection keep syncing.";
  if (conn.provider !== "plaid") return "";
  if (otherAccountsOnLogin === undefined) return "";
  if (otherAccountsOnLogin > 0)
    return `The bank login stays connected: the other ${otherAccountsOnLogin === 1 ? "account" : `${otherAccountsOnLogin} accounts`} on this login keep syncing.`;
  return "No other account uses this bank login, so it's also revoked at Plaid.";
}
