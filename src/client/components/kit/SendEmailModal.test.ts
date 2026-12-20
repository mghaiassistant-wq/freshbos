import { describe, expect, it } from "vite-plus/test";
import {
  clientEmailContacts,
  hasAddress,
  recentContactRecipients,
  toggleAddress,
} from "./SendEmailModal";

describe("choosing the client's contacts for To and Cc", () => {
  it("lists the primary contact first, then the others, once each", () => {
    expect(
      clientEmailContacts({
        firstName: "Jane",
        lastName: "Doe",
        email: "jane@example.com",
        contacts: [
          { firstName: "Sam", email: "sam@example.com", isPrimary: false },
          { firstName: "Jane", lastName: "Doe", email: "JANE@example.com", isPrimary: true },
          { firstName: "No", email: "" },
        ],
      }),
    ).toEqual([
      { name: "Jane Doe", email: "jane@example.com" },
      { name: "Sam", email: "sam@example.com" },
    ]);
    expect(clientEmailContacts(null)).toEqual([]);
  });

  it("adds and removes an address in a comma-separated list", () => {
    expect(toggleAddress("jane@example.com", "sam@example.com", true)).toBe(
      "jane@example.com, sam@example.com",
    );
    expect(toggleAddress("jane@example.com, SAM@example.com", "sam@example.com", false)).toBe(
      "jane@example.com",
    );
    expect(hasAddress("a@example.com; b@example.com", "B@example.com")).toBe(true);
  });
});

// #520: FreshBooks pre-checks the secondary contacts sent to on a recent invoice, estimate or proposal.
describe("pre-checking contacts sent to recently", () => {
  const contacts = [
    { email: "jane@example.com" },
    { email: "sam@example.com" },
    { email: "alex@example.com" },
    { email: "kim@example.com" },
  ];
  it("ticks the secondary contacts the last document went to, as To or Cc", () => {
    expect(
      recentContactRecipients(contacts, [
        { entityType: "notification", toEmail: "kim@example.com" },
        {
          entityType: "estimate",
          toEmail: "jane@example.com, SAM@example.com",
          ccEmail: "alex@example.com, owner@example.com",
        },
        { entityType: "invoice", toEmail: "kim@example.com" },
      ]),
    ).toEqual({ to: ["sam@example.com"], cc: ["alex@example.com"] });
  });
  it("ticks nobody extra without a document email", () => {
    expect(recentContactRecipients(contacts, [])).toEqual({ to: [], cc: [] });
    expect(
      recentContactRecipients(contacts, [{ entityType: "client", toEmail: "sam@example.com" }]),
    ).toEqual({ to: [], cc: [] });
  });
});
