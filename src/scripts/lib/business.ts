/**
 * `--business <id>` (or FRESHBOS_BUSINESS) for the command-line tools that call a deployment's
 * admin API: the business to back up, restore, seed or set a password in. Without it, business #1.
 * Sent as the `X-Freshbos-Business` header (src/server/business-routing.ts).
 */
export function businessHeaders(argv: string[] = process.argv): Record<string, string> {
  const i = argv.indexOf("--business");
  const id = (i >= 0 ? argv[i + 1] : undefined) ?? process.env.FRESHBOS_BUSINESS;
  if (!id) return {};
  if (!/^biz_[a-f0-9]{10}$/.test(id))
    throw new Error(`--business must be a business id (biz_ and 10 characters), not "${id}".`);
  return { "X-Freshbos-Business": id };
}
