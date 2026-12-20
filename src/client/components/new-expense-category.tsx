// "+ New category" next to an expense form's Category field (FreshBooks lets you create a category
// or a subcategory while entering an expense, #315).
import { useState } from "react";
import { Plus } from "lucide-react";
import type { GenericRow } from "../lib/api";
import { useCreateResource } from "../lib/api";
import { canonicalUncategorized, isUncategorizedName } from "../../shared/uncategorized";
import { useToast } from "./toast";

type CategoryRow = GenericRow & { parentSourceId?: string | null; visibilityState?: number | null };

function categoryName(c: CategoryRow): string {
  const raw = (c.rawJson ?? {}) as Record<string, unknown>;
  return String(c.title ?? raw.category ?? raw.name ?? "").trim();
}

function parentOf(c: CategoryRow): string {
  const raw = (c.rawJson ?? {}) as Record<string, unknown>;
  const v = c.parentSourceId ?? raw.parentid ?? "";
  return v ? String(v) : "";
}

/** A link that opens a small inline "name + parent" row and creates the category. */
export function NewExpenseCategory({
  categories,
  onCreated,
}: {
  categories: CategoryRow[];
  onCreated: (sourceId: string, name: string) => void;
}) {
  const toast = useToast();
  const create = useCreateResource<{ sourceId?: string }>("expenseCategories");
  const [open, setOpen] = useState(false);
  const [name, setName] = useState("");
  const [parent, setParent] = useState("");
  // Subcategories go one level deep: only top-level categories can be a parent.
  const parents = categories
    .filter((c) => !parentOf(c) && c.visibilityState !== 1 && categoryName(c))
    .map((c) => ({ id: String(c.sourceId), name: categoryName(c) }))
    .sort((a, b) => a.name.localeCompare(b.name));

  if (!open)
    return (
      <button
        type="button"
        className="btn ghost sm"
        style={{ padding: "2px 4px", fontSize: 12.5, justifySelf: "start" }}
        onClick={() => setOpen(true)}
      >
        <Plus size={12} /> New category
      </button>
    );

  const save = async () => {
    const trimmed = name.trim();
    if (!trimmed) return;
    // "Uncategorised", "uncategorized"…: pick the one Uncategorized Expenses category (#687).
    if (isUncategorizedName(trimmed)) {
      const canonical = canonicalUncategorized(
        categories.map((c) => ({ ...c, category: categoryName(c) })),
      );
      if (canonical) {
        onCreated(String(canonical.sourceId), canonical.category);
        toast(`Selected the existing "${canonical.category}" category`, "success");
        setName("");
        setParent("");
        setOpen(false);
        return;
      }
    }
    if (
      categories.some(
        (c) => categoryName(c).toLowerCase() === trimmed.toLowerCase() && parentOf(c) === parent,
      )
    ) {
      toast(`"${trimmed}" already exists`, "error");
      return;
    }
    try {
      const res = await create.mutateAsync({
        title: trimmed,
        category: trimmed,
        status: "active",
        ...(parent ? { parentSourceId: parent } : {}),
      });
      const id = String(res?.data?.sourceId ?? "");
      if (id) onCreated(id, trimmed);
      toast(`Category "${trimmed}" created`, "success");
      setName("");
      setParent("");
      setOpen(false);
    } catch (err) {
      toast(`Couldn't create the category: ${(err as Error).message}`, "error");
    }
  };

  return (
    <div style={{ display: "grid", gap: 6, marginTop: 4 }}>
      <input
        className="input"
        aria-label="New category name"
        placeholder="Category name"
        value={name}
        autoFocus
        onChange={(e) => setName(e.target.value)}
        onKeyDown={(e) => {
          if (e.key === "Enter") {
            e.preventDefault();
            void save();
          }
          if (e.key === "Escape") setOpen(false);
        }}
      />
      <select
        className="select"
        aria-label="Parent category"
        value={parent}
        onChange={(e) => setParent(e.target.value)}
      >
        <option value="">No parent (top-level category)</option>
        {parents.map((p) => (
          <option key={p.id} value={p.id}>
            Subcategory of {p.name}
          </option>
        ))}
      </select>
      <div style={{ display: "flex", gap: 6 }}>
        <button
          type="button"
          className="btn sm primary"
          disabled={!name.trim() || create.isPending}
          onClick={() => void save()}
        >
          {create.isPending ? "Adding…" : "Add category"}
        </button>
        <button type="button" className="btn sm ghost" onClick={() => setOpen(false)}>
          Cancel
        </button>
      </div>
    </div>
  );
}
