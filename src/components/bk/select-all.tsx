"use client";

/** Ticks or clears every checkbox of one group (data-group) on the page. */
export function SelectAll({ group, label = "Select all" }: { group: string; label?: string }) {
  return (
    <label className="flex items-center gap-2 text-xs font-semibold text-navy-900">
      <input
        type="checkbox"
        className="size-4 accent-navy-900"
        data-testid={`select-all-${group}`}
        onChange={(e) => document.querySelectorAll<HTMLInputElement>(`input[type=checkbox][data-group="${group}"]`).forEach((c) => { c.checked = e.currentTarget.checked; })}
      />
      {label}
    </label>
  );
}
