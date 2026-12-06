import { Database } from "bun:sqlite";
import { describe, expect, test } from "bun:test";
import { guideState } from "../src/auth/service";
import { migrations } from "../src/db/migrations";
import { memberClient } from "./helpers";

const me = async (c: Awaited<ReturnType<typeof memberClient>>) => ((await (await c.get("/api/auth/state")).json()) as any).user;

describe("the first-use guide follows the account", () => {
  test("a new account has not begun it; what is saved comes back, whole", async () => {
    const c = await memberClient("guide-person");
    expect((await me(c)).guide).toEqual({ done: false, seen: [] });

    const saved = ((await (await c.patch("/api/me", { guide: { done: false, seen: ["transcript"] } })).json()) as any).user;
    expect(saved.guide).toEqual({ done: false, seen: ["transcript"] });
    // Other settings leave it alone.
    expect(((await (await c.patch("/api/me", { theme: "dark" })).json()) as any).user.guide).toEqual({ done: false, seen: ["transcript"] });

    // Sent whole: steps are kept in the guide's order, once each.
    const more = ((await (await c.patch("/api/me", { guide: { done: true, seen: ["export", "transcript", "export"] } })).json()) as any).user;
    expect(more.guide).toEqual({ done: true, seen: ["transcript", "export"] });
    expect((await me(c)).guide).toEqual({ done: true, seen: ["transcript", "export"] });

    // Begun again from the help page.
    expect(((await (await c.patch("/api/me", { guide: { done: false, seen: [] } })).json()) as any).user.guide).toEqual({ done: false, seen: [] });
  });

  test("only the guide's own steps and a yes or no are taken", async () => {
    const c = await memberClient("guide-strict");
    expect((await c.patch("/api/me", { guide: { done: false, seen: ["elsewhere"] } })).status).toBe(422);
    expect((await c.patch("/api/me", { guide: { done: "yes", seen: [] } })).status).toBe(422);
    expect((await c.patch("/api/me", { guide: { seen: [] } })).status).toBe(422);
    expect((await me(c)).guide).toEqual({ done: false, seen: [] });
  });

  test("what the column holds is read forgivingly", () => {
    expect(guideState(null)).toEqual({ done: false, seen: [] });
    expect(guideState("not json")).toEqual({ done: false, seen: [] });
    expect(guideState('{"done":1,"seen":"all"}')).toEqual({ done: false, seen: [] });
    expect(guideState('{"done":true,"seen":["summary","gone","add"]}')).toEqual({ done: true, seen: ["add", "summary"] });
  });

  test("accounts that already had a recording when the guide arrived do not get it", () => {
    const old = new Database(":memory:", { strict: true });
    const at = migrations.findIndex((sql) => sql.includes("ADD COLUMN guide"));
    for (const sql of migrations.slice(0, at)) old.exec(sql);
    const t = Date.UTC(2026, 11, 1);
    for (const id of ["has-recordings", "never-uploaded"]) {
      old.query("INSERT INTO users (id, username, display_name, password_hash, role, created_at, updated_at) VALUES (?1, ?1, ?1, 'x', 'member', ?2, ?2)").run(id, t);
    }
    old
      .query(
        `INSERT INTO meetings (id, owner_id, title, status, media_name, media_mime, media_size, media_ext, created_at, updated_at)
         VALUES ('m1', 'has-recordings', 'M', 'ready', 'a.wav', 'audio/wav', 1, 'wav', ?1, ?1)`,
      )
      .run(t);
    old.exec(migrations[at]!);
    const rows = old.query<{ id: string; guide: string | null }, []>("SELECT id, guide FROM users ORDER BY id").all();
    expect(rows.map((r) => [r.id, guideState(r.guide)])).toEqual([
      ["has-recordings", { done: true, seen: [] }],
      ["never-uploaded", { done: false, seen: [] }],
    ]);
  });
});
