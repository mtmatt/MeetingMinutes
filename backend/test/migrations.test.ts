import { Database } from "bun:sqlite";
import { describe, expect, test } from "bun:test";
import { migrate } from "../src/db";
import { migrations } from "../src/db/migrations";

// Upgrades of an existing database, on a separate in-memory database.
describe("migration of existing invitations", () => {
  test("links used before the upgrade count as used once, by the same person", () => {
    const db = new Database(":memory:", { strict: true });
    db.exec("PRAGMA foreign_keys = ON;");
    // Schema as it was before invitation limits.
    const before = migrations.findIndex((m) => m.includes("CREATE TABLE invite_uses"));
    for (let i = 0; i < before; i++) db.exec(migrations[i]!);
    db.exec(`PRAGMA user_version = ${before}`);
    const t = Date.now();
    db.query("INSERT INTO users (id, username, display_name, password_hash, role, created_at, updated_at) VALUES ('u1', 'old', 'Old', 'x', 'member', $t, $t)").run({ t });
    db.query("INSERT INTO invites (id, token_hash, kind, role, created_at, expires_at, used_at, used_by) VALUES ('used', 'h1', 'invite', 'member', $t, $e, $t, 'u1')").run({ t, e: t + 1000 });
    db.query("INSERT INTO invites (id, token_hash, kind, role, created_at, expires_at) VALUES ('open', 'h2', 'invite', 'member', $t, $e)").run({ t, e: t + 1000 });

    migrate(db);

    const rows = db.query<any, []>("SELECT id, max_uses, use_count, revoked_at FROM invites ORDER BY id").all();
    expect(rows).toEqual([
      { id: "open", max_uses: 1, use_count: 0, revoked_at: null },
      { id: "used", max_uses: 1, use_count: 1, revoked_at: null },
    ]);
    expect(db.query<any, []>("SELECT invite_id, user_id, used_at FROM invite_uses").all()).toEqual([{ invite_id: "used", user_id: "u1", used_at: t }]);
  });
});

describe("migration of existing summaries", () => {
  test("finished summaries are taken to use the meeting's current speaker names", () => {
    const db = new Database(":memory:", { strict: true });
    db.exec("PRAGMA foreign_keys = ON;");
    const before = migrations.findIndex((m) => m.includes("ADD COLUMN speaker_names"));
    for (let i = 0; i < before; i++) db.exec(migrations[i]!);
    db.exec(`PRAGMA user_version = ${before}`);
    const t = Date.now();
    db.query("INSERT INTO users (id, username, display_name, password_hash, role, created_at, updated_at) VALUES ('u1', 'old', 'Old', 'x', 'member', $t, $t)").run({ t });
    for (const id of ["m1", "m2"]) {
      db.query(
        `INSERT INTO meetings (id, owner_id, title, status, media_name, media_mime, media_size, media_ext, created_at, updated_at)
         VALUES ($id, 'u1', 'M', 'ready', 'a.wav', 'audio/wav', 1, 'wav', $t, $t)`,
      ).run({ id, t });
    }
    db.query("INSERT INTO speakers (meeting_id, key, name, color) VALUES ('m1', 'SPEAKER_00', 'Alice', 0), ('m1', 'SPEAKER_01', 'Speaker 1', 1)").run();
    const summary = (id: string, m: string, status: string, content: string | null) =>
      db
        .query("INSERT INTO summaries (id, meeting_id, prompt, output_language, status, content, created_at) VALUES ($id, $m, 'p', 'zh-TW', $s, $c, $t)")
        .run({ id, m, s: status, c: content, t });
    summary("done", "m1", "done", "Alice and Speaker 1");
    summary("queued", "m1", "queued", null);
    summary("nospeakers", "m2", "done", "text");

    migrate(db);

    const names = Object.fromEntries(
      db.query<{ id: string; speaker_names: string | null }, []>("SELECT id, speaker_names FROM summaries").all().map((r) => [r.id, r.speaker_names]),
    );
    expect(JSON.parse(names.done!)).toEqual({ SPEAKER_00: "Alice", SPEAKER_01: "Speaker 1" });
    expect(names.queued).toBeNull();
    expect(JSON.parse(names.nospeakers!)).toEqual({});
  });
});

describe("migration to voice profiles", () => {
  test("existing users, speakers and jobs carry on unchanged", () => {
    const db = new Database(":memory:", { strict: true });
    db.exec("PRAGMA foreign_keys = ON;");
    const before = migrations.findIndex((m) => m.includes("CREATE TABLE voice_profiles"));
    for (let i = 0; i < before; i++) db.exec(migrations[i]!);
    db.exec(`PRAGMA user_version = ${before}`);
    const t = Date.now();
    db.query("INSERT INTO users (id, username, display_name, password_hash, role, created_at, updated_at) VALUES ('u1', 'old', 'Old', 'x', 'member', $t, $t)").run({ t });
    db.query(
      `INSERT INTO meetings (id, owner_id, title, status, media_name, media_mime, media_size, media_ext, created_at, updated_at)
       VALUES ('m1', 'u1', 'M', 'ready', 'a.wav', 'audio/wav', 1, 'wav', $t, $t)`,
    ).run({ t });
    db.query("INSERT INTO speakers (meeting_id, key, name, color) VALUES ('m1', 'SPEAKER_00', 'Alice', 0)").run();
    db.query("INSERT INTO jobs (id, meeting_id, status, created_at) VALUES ('j1', 'm1', 'done', $t)").run({ t });

    migrate(db);

    expect(db.query<any, []>("SELECT voice_recognition FROM users").get()).toEqual({ voice_recognition: 1 });
    expect(db.query<any, []>("SELECT name, voice, profile_id, voice_status FROM speakers").get()).toEqual({
      name: "Alice",
      voice: null,
      profile_id: null,
      voice_status: null,
    });
    expect(db.query<any, []>("SELECT kind, learn FROM jobs").get()).toEqual({ kind: "transcribe", learn: 0 });
    // Deleting a meeting keeps the voice samples it gave, no longer tied to it.
    db.query("INSERT INTO voice_profiles (id, owner_id, name, created_at, updated_at) VALUES ('p1', 'u1', 'Alice', $t, $t)").run({ t });
    db.query(
      "INSERT INTO voice_samples (profile_id, meeting_id, speaker_key, model, embedding, speech_sec, created_at) VALUES ('p1', 'm1', 'SPEAKER_00', 'x', x'00', 30, $t)",
    ).run({ t });
    db.query("UPDATE speakers SET profile_id = 'p1', voice_status = 'confirmed'").run();
    db.query("DELETE FROM meetings WHERE id = 'm1'").run();
    expect(db.query<any, []>("SELECT profile_id, meeting_id FROM voice_samples").all()).toEqual([{ profile_id: "p1", meeting_id: null }]);
    // Profile names are unique per person, regardless of case.
    expect(() =>
      db.query("INSERT INTO voice_profiles (id, owner_id, name, created_at, updated_at) VALUES ('p2', 'u1', 'alice', $t, $t)").run({ t }),
    ).toThrow();
  });
});

describe("migration of meeting names, Todoist, and MCP", () => {
  test("existing users upgrade cleanly and cascading deletes + constraints hold", () => {
    const db = new Database(":memory:", { strict: true });
    db.exec("PRAGMA foreign_keys = ON;");
    const before = migrations.findIndex((m) => m.includes("CREATE TABLE todoist_imports"));
    for (let i = 0; i < before; i++) db.exec(migrations[i]!);
    db.exec(`PRAGMA user_version = ${before}`);
    const t = Date.now();
    db.query("INSERT INTO users (id, username, display_name, password_hash, role, created_at, updated_at) VALUES ('u1', 'old', 'Old', 'x', 'member', $t, $t)").run({ t });
    db.query(
      `INSERT INTO meetings (id, owner_id, title, status, media_name, media_mime, media_size, media_ext, created_at, updated_at)
       VALUES ('m1', 'u1', 'M', 'ready', 'a.wav', 'audio/wav', 1, 'wav', $t, $t)`,
    ).run({ t });
    db.query("INSERT INTO summaries (id, meeting_id, prompt, output_language, status, content, created_at) VALUES ('s1', 'm1', 'p', 'zh-TW', 'done', 'ok', $t)").run({ t });

    migrate(db);

    expect(db.query<any, []>("SELECT meeting_name, todoist_token_enc, todoist_project_id FROM users WHERE id = 'u1'").get()).toEqual({
      meeting_name: null,
      todoist_token_enc: null,
      todoist_project_id: null,
    });
    db.query(
      "INSERT INTO todoist_imports (user_id, meeting_id, summary_id, item_hash, todoist_task_id, todoist_url, task_content, imported_at) VALUES ('u1', 'm1', 's1', 'h1', 't1', 'https://todoist.com/t1', 'Do work', $t)",
    ).run({ t });
    expect(() =>
      db
        .query(
          "INSERT INTO todoist_imports (user_id, meeting_id, summary_id, item_hash, todoist_task_id, todoist_url, task_content, imported_at) VALUES ('u1', 'm1', 's1', 'h1', 't2', NULL, 'Dup', $t)",
        )
        .run({ t }),
    ).toThrow();
    db.query("INSERT INTO mcp_tokens (id, user_id, name, token_prefix, token_hash, scope, created_at) VALUES ('tok1', 'u1', 'Agent', 'mmm_1234', 'hash1', 'read', $t)").run({ t });
    db.query("INSERT INTO mcp_usage_daily (user_id, day, requests, cost_units, bytes_out, rate_limited, last_at) VALUES ('u1', '2026-12-12', 3, 6, 1200, 0, $t)").run({ t });

    db.query("DELETE FROM users WHERE id = 'u1'").run();
    expect(db.query<{ n: number }, []>("SELECT COUNT(*) AS n FROM todoist_imports").get()!.n).toBe(0);
    expect(db.query<{ n: number }, []>("SELECT COUNT(*) AS n FROM mcp_tokens").get()!.n).toBe(0);
    expect(db.query<{ n: number }, []>("SELECT COUNT(*) AS n FROM mcp_usage_daily").get()!.n).toBe(0);
  });
});
