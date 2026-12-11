import { describe, expect, test } from "bun:test";
import { db } from "../src/db";
import { Client, adminClient, memberClient } from "./helpers";

describe("sessions and CSRF", () => {
  test("rejects state-changing requests without the client header", async () => {
    const admin = await adminClient();
    const res = await admin.req("POST", "/api/admin/invites", { json: {}, csrf: false });
    expect(res.status).toBe(403);
  });

  test("rejects a cross-origin Origin header", async () => {
    const admin = await adminClient();
    const res = await admin.req("POST", "/api/admin/invites", { json: {}, headers: { origin: "https://evil.example" } });
    expect(res.status).toBe(403);
  });

  test("unauthenticated API calls get 401", async () => {
    expect((await new Client().get("/api/meetings")).status).toBe(401);
    expect((await new Client().get("/api/me")).status).toBe(401);
  });

  test("login, logout", async () => {
    await adminClient(); // the account signed in below
    const c = new Client();
    const wrong = await c.post("/api/auth/login", { username: "admin", password: "wrong password!!" });
    expect(wrong.status).toBe(401);
    const ok = await c.post("/api/auth/login", { username: "ADMIN", password: "correct horse battery" });
    expect(ok.status).toBe(200);
    expect(c.cookie).toContain("mm_session=");
    expect((await c.get("/api/me")).status).toBe(200);
    await c.post("/api/auth/logout");
    expect((await c.get("/api/me")).status).toBe(401);
  });

  test("locks out a username after repeated failures", async () => {
    await memberClient("locky");
    const c = new Client();
    let last = 0;
    for (let i = 0; i < 10; i++) {
      last = (await c.post("/api/auth/login", { username: "locky", password: "definitely wrong" })).status;
    }
    expect(last).toBe(429);
    // Even the right password is refused while locked.
    const right = await c.post("/api/auth/login", { username: "locky", password: "member password 123" });
    expect(right.status).toBe(429);
  });

  test("signs in with email address (case-insensitive) and shares brute-force lockout with username", async () => {
    await memberClient("emaillogin");
    db.query("UPDATE users SET email = 'emaillogin@example.com', email_verified_at = 1 WHERE username = 'emaillogin'").run();
    const c = new Client();
    // Sign in by email (mixed case).
    const ok = await c.post("/api/auth/login", { username: "EmailLogin@Example.COM", password: "member password 123" });
    expect(ok.status).toBe(200);
    expect(((await ok.json()) as any).user.username).toBe("emaillogin");

    // Shared lockout: 4 wrong attempts by username + 4 by email lock out BOTH.
    await memberClient("sharedlock");
    db.query("UPDATE users SET email = 'sharedlock@example.com', email_verified_at = 1 WHERE username = 'sharedlock'").run();
    const a = new Client();
    for (let i = 0; i < 4; i++) expect((await a.post("/api/auth/login", { username: "sharedlock", password: "wrong!" })).status).toBe(401);
    for (let i = 0; i < 4; i++) expect((await a.post("/api/auth/login", { username: "sharedlock@example.com", password: "wrong!" })).status).toBe(401);
    expect((await a.post("/api/auth/login", { username: "sharedlock@example.com", password: "member password 123" })).status).toBe(429);
    expect((await a.post("/api/auth/login", { username: "sharedlock", password: "member password 123" })).status).toBe(429);
  });
});

describe("invites and accounts", () => {
  test("members cannot reach admin endpoints", async () => {
    const m = await memberClient("bob");
    expect((await m.get("/api/admin/users")).status).toBe(403);
  });

  test("an invite link works only once", async () => {
    const admin = await adminClient();
    const { url } = (await (await admin.post("/api/admin/invites", { role: "member" })).json()) as any;
    const token = url.split("/invite/")[1];
    const info = (await (await new Client().get(`/api/auth/invites/${token}`)).json()) as any;
    expect(info.kind).toBe("invite");
    const first = await new Client().post(`/api/auth/invites/${token}/accept`, {
      username: "carol",
      displayName: "Carol",
      password: "carol password 1",
    });
    expect(first.status).toBe(200);
    const second = await new Client().post(`/api/auth/invites/${token}/accept`, {
      username: "carol2",
      displayName: "Carol",
      password: "carol password 1",
    });
    expect(second.status).toBe(404);
  });

  test("weak passwords and bad usernames are rejected", async () => {
    const admin = await adminClient();
    const { url } = (await (await admin.post("/api/admin/invites", {})).json()) as any;
    const token = url.split("/invite/")[1];
    expect((await new Client().post(`/api/auth/invites/${token}/accept`, { username: "dave", displayName: "D", password: "short" })).status).toBe(422);
    expect((await new Client().post(`/api/auth/invites/${token}/accept`, { username: "no spaces", displayName: "D", password: "long enough pass" })).status).toBe(422);
  });

  test("password reset link sets a new password and revokes sessions", async () => {
    const admin = await adminClient();
    const erin = await memberClient("erin");
    const users = (await (await admin.get("/api/admin/users")).json()) as any;
    const erinId = users.users.find((u: any) => u.username === "erin").id;
    const { url } = (await (await admin.post(`/api/admin/users/${erinId}/reset-link`)).json()) as any;
    const token = url.split("/invite/")[1];
    const res = await new Client().post(`/api/auth/invites/${token}/accept`, { password: "brand new password" });
    expect(res.status).toBe(200);
    expect((await erin.get("/api/me")).status).toBe(401);
    expect((await new Client().post("/api/auth/login", { username: "erin", password: "brand new password" })).status).toBe(200);
  });

  test("a reset link stops working once the password is changed another way", async () => {
    const admin = await adminClient();
    const gwen = await memberClient("gwen-r");
    const users = (await (await admin.get("/api/admin/users")).json()) as any;
    const gwenId = users.users.find((u: any) => u.username === "gwen-r").id;
    const { url } = (await (await admin.post(`/api/admin/users/${gwenId}/reset-link`)).json()) as any;
    const token = url.split("/invite/")[1];
    expect((await new Client().get(`/api/auth/invites/${token}`)).status).toBe(200);
    // Gwen changes her password herself (say, after hearing her mailbox was read).
    expect((await gwen.post("/api/me/password", { current: "member password 123", next: "her own new password" })).status).toBe(200);
    expect((await new Client().get(`/api/auth/invites/${token}`)).status).toBe(404);
    expect((await new Client().post(`/api/auth/invites/${token}/accept`, { password: "attacker password 1" })).status).toBe(404);
    expect((await new Client().post("/api/auth/login", { username: "gwen-r", password: "her own new password" })).status).toBe(200);
  });

  test("disabling an account stops its reset links, and a disabled account cannot be reset by link", async () => {
    const admin = await adminClient();
    await memberClient("ivan-r");
    const users = (await (await admin.get("/api/admin/users")).json()) as any;
    const ivanId = users.users.find((u: any) => u.username === "ivan-r").id;
    const before = (await (await admin.post(`/api/admin/users/${ivanId}/reset-link`)).json()) as any;
    expect((await admin.patch(`/api/admin/users/${ivanId}`, { disabled: true })).status).toBe(200);
    const oldToken = before.url.split("/invite/")[1];
    expect((await new Client().post(`/api/auth/invites/${oldToken}/accept`, { password: "some new password" })).status).toBe(404);
    // A link made while it is disabled waits until the account is turned back on.
    const during = (await (await admin.post(`/api/admin/users/${ivanId}/reset-link`)).json()) as any;
    const token = during.url.split("/invite/")[1];
    expect((await new Client().post(`/api/auth/invites/${token}/accept`, { password: "some new password" })).status).toBe(404);
    expect((await admin.patch(`/api/admin/users/${ivanId}`, { disabled: false })).status).toBe(200);
    expect((await new Client().post(`/api/auth/invites/${token}/accept`, { password: "some new password" })).status).toBe(200);
  });

  test("change password keeps the current session and ends others", async () => {
    const a = await memberClient("frank");
    const b = new Client();
    await b.post("/api/auth/login", { username: "frank", password: "member password 123" });
    const res = await a.post("/api/me/password", { current: "member password 123", next: "another password 456" });
    expect(res.status).toBe(200);
    expect((await a.get("/api/me")).status).toBe(200);
    expect((await b.get("/api/me")).status).toBe(401);
  });

  test("the last administrator cannot be demoted or deleted", async () => {
    const admin = await adminClient();
    const me = (await (await admin.get("/api/me")).json()) as any;
    expect((await admin.patch(`/api/admin/users/${me.user.id}`, { role: "member" })).status).toBe(409);
    expect((await admin.del(`/api/admin/users/${me.user.id}`)).status).toBe(409);
  });

  test("disabling a user signs them out", async () => {
    const admin = await adminClient();
    const g = await memberClient("gina");
    const users = (await (await admin.get("/api/admin/users")).json()) as any;
    const id = users.users.find((u: any) => u.username === "gina").id;
    expect((await admin.patch(`/api/admin/users/${id}`, { disabled: true })).status).toBe(200);
    expect((await g.get("/api/me")).status).toBe(401);
    expect((await new Client().post("/api/auth/login", { username: "gina", password: "member password 123" })).status).toBe(401);
  });
});

describe("worker auth", () => {
  test("internal API requires the worker token", async () => {
    const { worker } = await import("./helpers");
    expect((await worker.call("/jobs/claim", { workerId: "w" }, "bad")).status).toBe(401);
    expect([200, 204]).toContain((await worker.call("/jobs/claim", { workerId: "w" })).status);
  });
});

const password = "invited password 1";

async function newInvite(admin: Client, body: Record<string, unknown>) {
  const res = await admin.post("/api/admin/invites", body);
  const json = (await res.json()) as any;
  return { status: res.status, json, token: json.url?.split("/invite/")[1] as string };
}

function joinWith(token: string, username: string) {
  return new Client().post(`/api/auth/invites/${token}/accept`, { username, displayName: username, password });
}

async function listed(admin: Client, id: string) {
  const { invites } = (await (await admin.get("/api/admin/invites")).json()) as any;
  return invites.find((i: any) => i.id === id);
}

describe("invitation links with a number of uses", () => {
  test("a link for three people admits exactly three, and records who joined", async () => {
    const admin = await adminClient();
    const inv = await newInvite(admin, { role: "member", maxUses: 3, note: "team" });
    expect(inv.status).toBe(201);
    expect(inv.json.invite).toMatchObject({ maxUses: 3, useCount: 0, status: "active" });

    for (const name of ["multi-a", "multi-b"]) expect((await joinWith(inv.token, name)).status).toBe(200);
    expect(await listed(admin, inv.json.invite.id)).toMatchObject({ useCount: 2, status: "active", usedBy: ["multi-a", "multi-b"], usedAt: null });

    expect((await joinWith(inv.token, "multi-c")).status).toBe(200);
    expect((await joinWith(inv.token, "multi-d")).status).toBe(404);
    expect((await new Client().get(`/api/auth/invites/${inv.token}`)).status).toBe(404);
    const done = await listed(admin, inv.json.invite.id);
    expect(done).toMatchObject({ useCount: 3, status: "used_up", usedBy: ["multi-a", "multi-b", "multi-c"] });
    expect(done.usedAt).toBeNumber();
  });

  test("simultaneous sign-ups never exceed the limit", async () => {
    const admin = await adminClient();
    const inv = await newInvite(admin, { maxUses: 2 });
    const results = await Promise.all(["race-1", "race-2", "race-3", "race-4", "race-5"].map((n) => joinWith(inv.token, n)));
    const ok = results.filter((r) => r.status === 200).length;
    expect(ok).toBe(2);
    expect(results.every((r) => r.status === 200 || r.status === 404 || r.status === 410)).toBe(true);
    expect(await listed(admin, inv.json.invite.id)).toMatchObject({ useCount: 2, status: "used_up" });
  });

  test("a failed sign-up does not use up a place", async () => {
    const admin = await adminClient();
    const inv = await newInvite(admin, { maxUses: 1 });
    expect((await joinWith(inv.token, "not valid!")).status).toBe(422);
    expect((await new Client().post(`/api/auth/invites/${inv.token}/accept`, { username: "weakpw", displayName: "W", password: "short" })).status).toBe(422);
    expect((await joinWith(inv.token, "valid-after-fail")).status).toBe(200);
  });

  test("the default is one use, and the number of uses is bounded", async () => {
    const admin = await adminClient();
    expect((await newInvite(admin, {})).json.invite).toMatchObject({ maxUses: 1 });
    expect((await newInvite(admin, { maxUses: 0 })).status).toBe(422);
    expect((await newInvite(admin, { maxUses: 101 })).status).toBe(422);
    expect((await newInvite(admin, { maxUses: 2.5 })).status).toBe(422);
    expect((await newInvite(admin, { maxUses: 100 })).status).toBe(201);
  });

  test("an invitation for an administrator is always single-use", async () => {
    const admin = await adminClient();
    const many = await newInvite(admin, { role: "admin", maxUses: 3 });
    expect(many.status).toBe(422);
    const one = await newInvite(admin, { role: "admin" });
    expect(one.json.invite).toMatchObject({ role: "admin", maxUses: 1 });
  });

  test("revoking: an unused link disappears; a partly used one stops but keeps its record", async () => {
    const admin = await adminClient();
    const unused = await newInvite(admin, { maxUses: 5 });
    expect((await admin.del(`/api/admin/invites/${unused.json.invite.id}`)).status).toBe(200);
    expect(await listed(admin, unused.json.invite.id)).toBeUndefined();
    expect((await joinWith(unused.token, "after-delete")).status).toBe(404);

    const partly = await newInvite(admin, { maxUses: 5 });
    expect((await joinWith(partly.token, "before-revoke")).status).toBe(200);
    expect((await admin.del(`/api/admin/invites/${partly.json.invite.id}`)).status).toBe(200);
    expect((await joinWith(partly.token, "after-revoke")).status).toBe(404);
    const record = await listed(admin, partly.json.invite.id);
    expect(record).toMatchObject({ status: "revoked", useCount: 1, maxUses: 5, usedBy: ["before-revoke"] });
    expect(record.revokedAt).toBeNumber();
  });

  test("members cannot create or revoke invitations", async () => {
    const admin = await adminClient();
    const inv = await newInvite(admin, { maxUses: 2 });
    const member = new Client();
    await member.post(`/api/auth/invites/${inv.token}/accept`, { username: "plain-member", displayName: "P", password });
    expect((await member.post("/api/admin/invites", { maxUses: 50 })).status).toBe(403);
    expect((await member.del(`/api/admin/invites/${inv.json.invite.id}`)).status).toBe(403);
    expect((await joinWith(inv.token, "still-works")).status).toBe(200);
  });
});
