import { NextResponse } from "next/server";
import { getDb } from "@/lib/db";
import { getGithubPat, getGithubRepo, setupGithubActions, disableGithubActions } from "@/lib/github";
import { resolveDatabaseUrl } from "@/lib/database-url";

// Reads/writes the app_cache config at request time — never at build.
export const dynamic = "force-dynamic";

/**
 * POST /api/toggle-autosync
 * Body: { enabled?: boolean }
 *
 * Flips (or sets, when `enabled` is given) the scheduled-sync switch, stored as
 * app_cache 'auto_sync'.enabled — the same value the settings form edits. The
 * interval and any other keys are preserved. DB-only; mirrors the Python
 * /api/toggle-autosync.
 */
export async function POST(request: Request) {
  let body: { enabled?: unknown } = {};
  try {
    const text = await request.text();
    if (text) body = JSON.parse(text);
  } catch {
    return NextResponse.json({ ok: false, error: "Invalid JSON body." }, { status: 400 });
  }

  let sql: ReturnType<typeof getDb>;
  try {
    sql = getDb();
  } catch (err) {
    const error = err instanceof Error ? err.message : String(err);
    return NextResponse.json({ ok: false, error: `DB unavailable: ${error}` }, { status: 503 });
  }

  try {
    const rows = (await sql`
      SELECT value FROM app_cache WHERE key = 'auto_sync' LIMIT 1
    `) as Array<{ value: unknown }>;
    const current =
      rows[0]?.value && typeof rows[0].value === "object"
        ? (rows[0].value as Record<string, unknown>)
        : {};
    const enabled =
      typeof body.enabled === "boolean" ? body.enabled : !Boolean(current.enabled);
    const next = { ...current, enabled };
    // On Vercel auto-sync runs through GitHub Actions on the fork (#458, parity with the
    // Python route): enabling needs a token and writes the workflow; disabling deletes it.
    const onVercel = Boolean(process.env.VERCEL);
    let actions: { ok: boolean; message: string } | null = null;
    if (onVercel) {
      const pat = await getGithubPat(sql);
      const repo = getGithubRepo();
      if (enabled) {
        if (!pat) {
          return NextResponse.json(
            { ok: false, error: "Auto-sync needs a GitHub token. Add one in Settings, then turn auto-sync on." },
            { status: 400 },
          );
        }
        if (!repo) {
          return NextResponse.json(
            { ok: false, error: "Auto-sync cannot be configured: GitHub repository is missing. Set GITHUB_REPO to owner/repo." },
            { status: 400 },
          );
        }
        const databaseUrl = resolveDatabaseUrl();
        if (!databaseUrl) {
          return NextResponse.json(
            { ok: false, error: "Auto-sync cannot be configured: no PostgreSQL URL was found (POSTGRES_URL, DATABASE_URL, STORAGE_URL or NEON_DATABASE_URL)." },
            { status: 400 },
          );
        }
        const interval = Number(current.interval_minutes) || 120;
        actions = await setupGithubActions({ pat, repo, databaseUrl, intervalMinutes: interval });
        if (!actions.ok) {
          return NextResponse.json({ ok: false, error: actions.message }, { status: 502 });
        }
      } else if (pat && repo) {
        // Disabling the switch should remove the scheduled workflow when one exists.
        // A missing workflow is harmless (for example, the first time the user turns it off).
        await disableGithubActions({ pat, repo });
      }
    }
    await sql`
      INSERT INTO app_cache (key, value, updated_at)
      VALUES ('auto_sync', ${sql.json(next)}, NOW())
      ON CONFLICT (key) DO UPDATE SET value = EXCLUDED.value, updated_at = NOW()
    `;
    return NextResponse.json({ ok: true, enabled, ...(actions ? { message: actions.message } : {}) });
  } catch (err) {
    const error = err instanceof Error ? err.message : String(err);
    return NextResponse.json({ ok: false, error }, { status: 500 });
  }
}
