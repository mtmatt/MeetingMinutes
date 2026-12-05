import { Database } from "bun:sqlite";
import { describe, expect, test } from "bun:test";
import { migrations } from "../src/db/migrations";
import { Client, memberClient } from "./helpers";

describe("the colour theme follows the account", () => {
  test("saved with the account, returned with the user, and checked", async () => {
    const c = await memberClient("theme-person");
    const before = ((await (await c.get("/api/auth/state")).json()) as any).user;
    expect(before.theme).toBeNull();
    const saved = ((await (await c.patch("/api/me", { theme: "dark" })).json()) as any).user;
    expect(saved.theme).toBe("dark");
    // Other fields are left alone, and the next visit (any browser, any address) gets it back.
    expect(saved.displayName).toBe(before.displayName);
    expect(((await (await c.get("/api/auth/state")).json()) as any).user.theme).toBe("dark");
    expect(((await (await c.patch("/api/me", { locale: "en" })).json()) as any).user.theme).toBe("dark");
    expect((await c.patch("/api/me", { theme: "purple" })).status).toBe(422);
    expect(((await (await c.patch("/api/me", { theme: null })).json()) as any).user.theme).toBeNull();
  });

  test("the new interface is on until the person turns it off, and stays with the account", async () => {
    const c = await memberClient("new-ui-person");
    expect(((await (await c.get("/api/auth/state")).json()) as any).user.newUi).toBe(true);
    expect(((await (await c.patch("/api/me", { newUi: false })).json()) as any).user.newUi).toBe(false);
    // Changing something else leaves it off; only a boolean is taken.
    expect(((await (await c.patch("/api/me", { theme: "light" })).json()) as any).user.newUi).toBe(false);
    expect((await c.patch("/api/me", { newUi: "yes" })).status).toBe(422);
    expect(((await (await c.get("/api/auth/state")).json()) as any).user.newUi).toBe(false);
    expect(((await (await c.patch("/api/me", { newUi: true })).json()) as any).user.newUi).toBe(true);
  });

  test("accounts from before the new interface was the default move to it", () => {
    const old = new Database(":memory:", { strict: true });
    const at = migrations.findIndex((sql) => sql.includes("SET new_ui = 1"));
    for (const sql of migrations.slice(0, at)) old.exec(sql);
    const t = Date.UTC(2026, 11, 1);
    for (const [id, newUi] of [["never-chose", 0], ["tried-it", 1]] as const) {
      old.query("INSERT INTO users (id, username, display_name, password_hash, role, new_ui, created_at, updated_at) VALUES (?1, ?1, ?1, 'x', 'member', ?2, ?3, ?3)").run(id, newUi, t);
    }
    old.exec(migrations[at]!);
    expect(old.query("SELECT id, new_ui FROM users ORDER BY id").all()).toEqual([
      { id: "never-chose", new_ui: 1 },
      { id: "tried-it", new_ui: 1 },
    ]);
  });

  test("the site's address is public (pages at an earlier address move there before anyone signs in)", async () => {
    const state = (await (await new Client().get("/api/auth/state")).json()) as any;
    // Tests run without PUBLIC_URL.
    expect(state).toHaveProperty("siteOrigin", null);
  });
});
