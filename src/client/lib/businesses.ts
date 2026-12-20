// The signed-in person's businesses (#290): the business switcher and My Account.
import { useQuery, useQueryClient } from "@tanstack/react-query";
import { apiGet, apiSend } from "./api";
import { switchBusiness } from "./tab-business";

export type MyBusiness = {
  businessId: string;
  name: string;
  primary: boolean;
  status: "active" | "invited";
  roleLabel: string | null;
  current: boolean;
};

export type MyBusinesses = { data: MyBusiness[]; current: string; canCreate: boolean };

export function useMyBusinesses(enabled = true) {
  return useQuery({
    queryKey: ["my-businesses"],
    queryFn: () => apiGet<MyBusinesses>("/api/businesses"),
    enabled,
    staleTime: 60_000,
  });
}

export function useBusinessActions() {
  const qc = useQueryClient();
  const refresh = () => qc.invalidateQueries({ queryKey: ["my-businesses"] });
  return {
    open: (b: Pick<MyBusiness, "businessId">) => switchBusiness(b.businessId),
    accept: async (b: Pick<MyBusiness, "businessId">) => {
      // Joining another business needs a confirmed sign-in email. The server emails the link (or
      // says this install can't send email yet) and its message says what to do next.
      await apiSend(`/api/businesses/${encodeURIComponent(b.businessId)}/accept`, "POST", {});
      switchBusiness(b.businessId);
    },
    decline: async (b: Pick<MyBusiness, "businessId">) => {
      await apiSend(`/api/businesses/${encodeURIComponent(b.businessId)}/decline`, "POST", {});
      await refresh();
    },
    leave: async (b: Pick<MyBusiness, "businessId">) => {
      await apiSend(`/api/businesses/${encodeURIComponent(b.businessId)}/leave`, "POST", {});
      await refresh();
    },
    create: async (input: {
      name: string;
      country: string;
      currency: string;
      timezone: string;
    }) => {
      const created = await apiSend<{ businessId: string }>("/api/businesses", "POST", input);
      switchBusiness(created.businessId);
    },
  };
}
