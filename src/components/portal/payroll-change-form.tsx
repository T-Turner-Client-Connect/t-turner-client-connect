"use client";

import { ActionForm } from "@/components/action-form";
import { Button } from "@/components/ui";
import { PAYROLL_CHANGE_KINDS } from "@/lib/payroll-ytd";

type State = { error?: string; ok?: string; at?: number } | null;
const field = "w-full rounded-lg border border-ivory-200 px-3 py-2 text-sm focus:border-navy-700 focus:outline-none";

/** The client's payroll change request: what, who, when and the details. The server re-validates. */
export function PayrollChangeForm({ action }: { action: (prev: State, fd: FormData) => Promise<State> }) {
  return (
    <ActionForm action={action} className="space-y-3" resetOnSuccess idempotent>
      <div className="grid gap-3 sm:grid-cols-3">
        <label className="text-sm font-semibold text-navy-900 sm:col-span-1">What&apos;s changing
          <select name="kind" required defaultValue="" className={`${field} mt-1`}>
            <option value="" disabled>Choose…</option>
            {Object.entries(PAYROLL_CHANGE_KINDS).map(([k, label]) => <option key={k} value={k}>{label}</option>)}
          </select>
        </label>
        <label className="text-sm font-semibold text-navy-900">Employee (if any)
          <input name="employeeName" maxLength={120} className={`${field} mt-1`} placeholder="Name" />
        </label>
        <label className="text-sm font-semibold text-navy-900">Effective date
          <input name="effectiveDate" type="date" className={`${field} mt-1`} />
        </label>
      </div>
      <label className="block text-sm font-semibold text-navy-900">Details
        <textarea name="details" required minLength={5} maxLength={2000} rows={3} className={`${field} mt-1`} placeholder="For example: raise Jennifer's pay to $24/hour starting the next pay date." />
      </label>
      <p className="text-xs text-slate-600">Please don&apos;t type Social Security or bank account numbers here. If we need them, we&apos;ll ask you to upload them securely to your Document Vault.</p>
      <Button type="submit">Send to our payroll team</Button>
    </ActionForm>
  );
}
