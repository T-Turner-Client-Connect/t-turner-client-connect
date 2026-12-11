"use client";

import { useState } from "react";

/**
 * "Select all" for a long list whose action takes at most `limit` at a time: ticks the first
 * `limit` boxes (in list order) that are not ticked yet and not marked to skip, so pressing it
 * again after posting picks the next batch. Boxes marked data-skip-select (a possible duplicate)
 * are left for a person to decide. "Clear" unticks everything.
 */
export function SelectUpTo({ name, limit, total }: { name: string; limit: number; total: number }) {
  const [msg, setMsg] = useState("");
  const boxes = (el: HTMLElement) => {
    const form = el.closest("form");
    return form ? Array.from(form.querySelectorAll<HTMLInputElement>(`input[type="checkbox"][name="${name}"]`)).filter((b) => !b.disabled) : [];
  };
  return (
    <div className="flex flex-wrap items-center gap-2 text-sm" data-testid="select-up-to">
      <button
        type="button"
        className="rounded-lg border border-navy-900 px-3 py-1 font-semibold text-navy-900 hover:bg-navy-50"
        onClick={(e) => {
          const all = boxes(e.currentTarget);
          for (const b of all) b.checked = false;
          const pick = all.filter((b) => !b.dataset.skipSelect).slice(0, limit);
          for (const b of pick) b.checked = true;
          const skipped = all.filter((b) => b.dataset.skipSelect).length;
          setMsg(`${pick.length} selected${all.length - skipped > limit ? ` (the first ${limit}; post them, then select again for the next ${limit})` : ""}${skipped ? ` · ${skipped} possible duplicate${skipped === 1 ? "" : "s"} left for you to decide` : ""}.`);
        }}
      >
        Select all{total > limit ? ` (up to ${limit})` : ""}
      </button>
      <button
        type="button"
        className="rounded-lg px-3 py-1 font-semibold text-navy-900 underline"
        onClick={(e) => {
          for (const b of boxes(e.currentTarget)) b.checked = false;
          setMsg("");
        }}
      >
        Clear
      </button>
      {msg && <span className="text-xs text-slate-700" role="status">{msg}</span>}
    </div>
  );
}
