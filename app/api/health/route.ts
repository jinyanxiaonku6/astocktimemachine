// Render health check. Does not touch the database, so it costs no Turso reads.
export const dynamic = "force-dynamic";

export function GET() {
  return Response.json({ ok: true });
}
