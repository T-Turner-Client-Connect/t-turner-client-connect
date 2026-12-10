import { getPortalUser } from "@/lib/portal/session";

/**
 * A client downloads their SmartDrive mileage report for a month (period=YYYY-MM) or a year
 * (period=YYYY), as a PDF (format=pdf) or a spreadsheet (format=csv). Portal users only, for an
 * account they can open with the tracker turned on. Nothing here reads or changes the books.
 */
export async function GET(req: Request) {
  const params = new URL(req.url).searchParams;
  const portal = await getPortalUser();
  if (!portal) return Response.json({ error: "Sign in required" }, { status: 401 });
  const clientId = params.get("account") ?? "";
  const period = params.get("period") ?? "";
  const format = params.get("format") === "csv" ? "csv" : "pdf";
  const { portalReportData } = await import("@/lib/services/mileage");
  let r;
  try {
    r = await portalReportData(portal.id, clientId, period);
  } catch (err) {
    const status = err instanceof Error && err.name === "ForbiddenError" ? 403 : 400;
    return Response.json({ error: err instanceof Error ? err.message : "Not available" }, { status });
  }
  const headers = { "Cache-Control": "private, no-store", "Referrer-Policy": "no-referrer", "X-Robots-Tag": "noindex, nofollow", "X-Content-Type-Options": "nosniff" };
  if (format === "csv") {
    const { mileageCsv } = await import("@/lib/mileage");
    const name = `Mileage ${r.period} - ${r.client}`.replace(/[^A-Za-z0-9 ._-]/g, "").slice(0, 90);
    return new Response(mileageCsv(r.rows), { headers: { ...headers, "Content-Type": "text/csv; charset=utf-8", "Content-Disposition": `attachment; filename="${name}.csv"` } });
  }
  const { mileageReportPdf } = await import("@/lib/services/mileage-report");
  const { pdf, filename } = await mileageReportPdf(r);
  return new Response(pdf as unknown as BodyInit, { headers: { ...headers, "Content-Type": "application/pdf", "Content-Length": String(pdf.byteLength), "Content-Disposition": `${params.get("download") === "1" ? "attachment" : "inline"}; filename="${filename}"` } });
}
