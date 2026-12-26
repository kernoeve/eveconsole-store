import { afterEach, describe, expect, it, vi } from "vitest";
import { createExecutionContext, env, waitOnExecutionContext } from "cloudflare:test";
import app from "../src/index";
import { base64Decode, sha256Hex, signSync, verifySync } from "../src/crypto";
import { renderBlurb } from "../src/markup";
import { BANNER_PATH, PROTOCOL, SIGNATURE_HEADER, TIMESTAMP_HEADER, type SyncRequest, type SyncResponse } from "../src/protocol";
import { ensureSchema } from "../src/db";
import { placeOrder, cancelOrder } from "../src/orders";
import { isAllowed } from "../src/policy";
import type { Session } from "../src/env";
import { periodStart } from "../src/limits";


const SECRET = "test-secret-do-not-use";
const enc = new TextEncoder();

async function sync(body: SyncRequest, secret = SECRET, ts = Math.floor(Date.now() / 1000)): Promise<Response> {
  const bytes = enc.encode(JSON.stringify(body));
  const sig = await signSync(secret, String(ts), bytes);
  return app.request("/api/sync", {
    method: "POST",
    headers: { "Content-Type": "application/json", [TIMESTAMP_HEADER]: String(ts), [SIGNATURE_HEADER]: sig },
    body: bytes,
  }, env);
}

/** Any other signed call the app makes, with a JSON body. */
async function signed(path: string, method: string, body: unknown): Promise<Response> {
  const bytes = enc.encode(JSON.stringify(body));
  const ts = String(Math.floor(Date.now() / 1000));
  const sig = await signSync(SECRET, ts, bytes);
  return app.request(path, {
    method, headers: { "Content-Type": "application/json", [TIMESTAMP_HEADER]: ts, [SIGNATURE_HEADER]: sig }, body: bytes,
  }, env);
}

/** Sixty-odd bytes that pass for a picture; the site keeps bytes, it does not look at them. */
const PNG_DOT = "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNkYPhfDwAChwGA60e6kgAAAABJRU5ErkJggg==";

const catalogue = {
  hash: "abc", asOf: "2026-09-19T20:00:00Z",
  showInStock: true, showInBuild: true, showReserved: true, showCompletionDate: false,
  colourByState: false,
  sections: [{ name: "Hulls", items: [
    { typeId: 2001, name: "Widget", typeName: "Widget", groupName: "Titan", unitPrice: 1_100_000, inStock: 3, inBuild: 0, reserved: 1 },
    { typeId: 2002, name: "Gadget", typeName: "Gadget", unitPrice: null, inStock: 0, inBuild: 0, reserved: 0 },
  ] }],
};

/** The one listing an older app's push amounts to. */
const sellListing = { id: 0, title: "", side: "sell", catalogue };

function push(over: Partial<SyncRequest> = {}): SyncRequest {
  return {
    protocol: PROTOCOL, appVersion: "test", cursor: 0, generation: "",
    store: { name: "Test Shop", senderPolicy: "list", allowed: [{ id: 2118000001, kind: "character", name: "Some Buyer" }],
             theme: { key: "dark", buyerMaySwitch: true, default: "dark", variants: { dark: { "surface-base": "#14141c" }, light: { "surface-base": "#e2e0e8" } } } },
    catalogue, orders: [], removed: [], webOrders: [],
    ...over,
  };
}

const buyer: Session = { id: "s1", characterId: 2118000001, name: "Some Buyer", corporationId: 98000001, allianceId: null, csrf: "x" };
const stranger: Session = { id: "s2", characterId: 2118000002, name: "A Stranger", corporationId: 98000002, allianceId: null, csrf: "y" };

describe("the limit's period", () => {
  it("steps the calendar for months and years, and has no start for all time", () => {
    const now = new Date("2026-03-31T12:00:00Z");
    expect(periodStart({ units: 1, scope: "type", period: "days", count: 30 }, now)?.toISOString()).toBe("2026-03-01T12:00:00.000Z");
    expect(periodStart({ units: 1, scope: "type", period: "months", count: 1 }, now)?.toISOString()).toBe("2026-03-03T12:00:00.000Z");
    expect(periodStart({ units: 1, scope: "type", period: "years", count: 2 }, now)?.toISOString()).toBe("2024-03-31T12:00:00.000Z");
    expect(periodStart({ units: 1, scope: "type", period: "all", count: 1 }, now)).toBeNull();
  });
});

describe("the blurb's markup", () => {
  it("keeps plain text as it was, with & and < made safe", () => {
    expect(renderBlurb("R&D <3 you &amp; me &#8212; done")).toEqual({ html: "R&amp;D &lt;3 you &amp; me &#8212; done", blocks: false });
  });

  it("keeps the tags it knows, closes what was left open, and drops the rest with their content kept", () => {
    expect(renderBlurb("<b>Bold <i>both</b> tail").html).toBe("<b>Bold <i>both</i></b> tail");
    expect(renderBlurb("<u>never closed").html).toBe("<u>never closed</u>");
    expect(renderBlurb("a</div>b <center><marquee>hi</marquee></center>").html).toBe("ab hi");
    expect(renderBlurb('<img src="https://x.example/y.png" alt="a" onerror="x()"><img src="data:1">').html)
      .toBe('<img src="https://x.example/y.png" alt="a">');
    expect(renderBlurb("<!-- not shown -->x").html).toBe("x");
  });

  it("lets nothing run", () => {
    expect(renderBlurb("x<script>alert(1)</script>y<style>p{}</style>z<iframe src=x>").html).toBe("xyz");
    expect(renderBlurb('<a href="javascript:alert(1)" onclick="x()">x</a>').html).toBe("<a>x</a>");
    expect(renderBlurb('<a href="java&#115;cript:1">x</a>').html).toBe("<a>x</a>");
    expect(renderBlurb('<a href="https://e.example/?a=1&b=2" target="_blank">y</a>').html)
      .toBe('<a href="https://e.example/?a=1&amp;b=2" target="_blank" rel="noopener noreferrer">y</a>');
    expect(renderBlurb('<span style="color:red;background:url(x)">a</span><span style="color:red">b</span>').html)
      .toBe('<span>a</span><span style="color:red">b</span>');
  });

  it("turns EVE mail's font into a span, and tells block layout from text", () => {
    expect(renderBlurb('<font size="12" color="#ffc8a84b">gold</font>').html).toBe('<span style="color:#c8a84b;font-size:12px">gold</span>');
    expect(renderBlurb("one<br>two").blocks).toBe(false);
    expect(renderBlurb("<p>one</p>\n<ul><li>x</ul>")).toEqual({ html: "<p>one</p>\n<ul><li>x</li></ul>", blocks: true });
  });
});

describe("signing", () => {

  it("matches the vector EVE Console's signer produces (openssl)", async () => {
    expect(await signSync(SECRET, "1700000000", enc.encode('{"a":1}')))
      .toBe("v1=5f8bf2fc50ad4097f6e84a0c2765157b0606bcea123e2aa72071f4986db11641");
  });

  it("verifies its own signature and refuses a stale timestamp or a wrong secret", async () => {
    const body = enc.encode("{}");
    const sig = await signSync(SECRET, "1700000000", body);
    expect(await verifySync(SECRET, "1700000000", sig, body, 1700000010)).toBe(true);
    expect(await verifySync(SECRET, "1700000000", sig, body, 1700000000 + 600)).toBe(false);
    expect(await verifySync("other", "1700000000", sig, body, 1700000010)).toBe(false);
  });
});

describe("the sync call", () => {
  it("refuses a bad signature with 401 and the wrong protocol with 409", async () => {
    expect((await sync(push(), "wrong")).status).toBe(401);
    const r = await sync(push({ protocol: 99 }));
    expect(r.status).toBe(409);
    expect((await r.json<{ protocol: number }>()).protocol).toBe(PROTOCOL);
  });

  it("stores the push, mints a generation, and reports it", async () => {
    const r = await sync(push({ orders: [{ id: 41, ref: "K7P2QX", buyerId: 2118000001, buyerType: "character", typeId: 2001, units: 1, totalPrice: 1_100_000, status: "pending", createdAt: "2026-09-19T00:00:00Z" }] }));
    expect(r.status).toBe(200);
    const body = await r.json<SyncResponse>();
    expect(body.protocol).toBe(PROTOCOL);
    expect(body.generation.length).toBeGreaterThan(0);
    expect(body.ordersApplied).toEqual([41]);
    expect(body.catalogueHash).toBe("abc");
    expect(body.needsFullOrders).toBe(false);

    const page = await app.request("/api/version", {}, env);
    expect((await page.json<{ generation: string }>()).generation).toBe(body.generation);
  });

  it("applies the sender policy to a signed-in character", async () => {
    await sync(push());
    await ensureSchema(env.DB);
    const store = { name: "Test Shop", senderPolicy: "list" as const, allowed: [], theme: push().store.theme };
    expect(await isAllowed(env.DB, store, buyer)).toBe(true);
    expect(await isAllowed(env.DB, store, stranger)).toBe(false);
    expect(await isAllowed(env.DB, { ...store, senderPolicy: "anyone" }, stranger)).toBe(true);
  });

  it("hands a placed order back as an event, prices it from the catalogue, and marks it booked when the app's row arrives", async () => {
    const first = await (await sync(push())).json<SyncResponse>();
    const placed = await placeOrder(env.DB, buyer, sellListing, 2001, 2, "no rush", true);
    expect(placed.ok).toBe(true);
    const id = placed.ok ? placed.id! : "";

    const r = await (await sync(push({ generation: first.generation }))).json<SyncResponse>();
    const ev = r.events.find((e) => e.webOrderId === id);
    expect(ev).toBeDefined();
    expect(ev!.kind).toBe("order");
    expect(ev!.lines).toEqual([{ typeId: 2001, units: 2, unitPrice: 1_100_000 }]);
    expect(ev!.buyer.id).toBe(2118000001);
    expect(ev!.catalogueHash).toBe("abc");

    // Acknowledged by the cursor: it is not sent again, and it is pruned.
    const again = await (await sync(push({ generation: first.generation, cursor: ev!.seq }))).json<SyncResponse>();
    expect(again.events.find((e) => e.seq === ev!.seq)).toBeUndefined();

    // The app booked it: its row names the web order and the web order reads as booked.
    await sync(push({ generation: first.generation, cursor: ev!.seq, orders: [
      { id: 42, ref: "AB12CD", webOrderId: id, buyerId: 2118000001, buyerType: "character", typeId: 2001, units: 2, totalPrice: 2_200_000, status: "pending", fulfilment: "stock", createdAt: "2026-09-19T00:00:00Z" },
    ] }));
    const row = await env.DB.prepare(`SELECT state, app_ref FROM web_orders WHERE id = ?1`).bind(id).first<{ state: string; app_ref: string }>();
    expect(row).toEqual({ state: "booked", app_ref: "AB12CD" });
  });

  it("refuses to order what is not priced, more than the bound, or by the wrong person", async () => {
    await sync(push());
    expect((await placeOrder(env.DB, buyer, sellListing, 2002, 1, "", true)).ok).toBe(false);
    expect((await placeOrder(env.DB, buyer, sellListing, 9999, 1, "", true)).ok).toBe(false);
    expect((await placeOrder(env.DB, buyer, sellListing, 2001, 2_147_483_648, "", true)).ok).toBe(false);   // over a full stack
    expect((await placeOrder(env.DB, buyer, sellListing, 2001, 0, "", true)).ok).toBe(false);

    await sync(push({ orders: [{ id: 43, ref: "ZZ", buyerId: 2118000001, buyerType: "character", typeId: 2001, units: 1, totalPrice: 1, status: "pending", createdAt: "2026-09-19T00:00:00Z" }] }));
    expect((await cancelOrder(env.DB, stranger, 43)).ok).toBe(false);
    expect((await cancelOrder(env.DB, buyer, 43)).ok).toBe(true);
  });

  it("marks a web order held or declined from the app's word, and clears it when the app removes the row", async () => {
    const first = await (await sync(push())).json<SyncResponse>();
    const placed = await placeOrder(env.DB, buyer, sellListing, 2001, 1, "", true);
    const id = placed.ok ? placed.id! : "";
    await sync(push({ generation: first.generation, webOrders: [{ webOrderId: id, state: "rejected", reason: "Type not on the list." }] }));
    const row = await env.DB.prepare(`SELECT state, reason FROM web_orders WHERE id = ?1`).bind(id).first<{ state: string; reason: string }>();
    expect(row).toEqual({ state: "rejected", reason: "Type not on the list." });
  });
});

describe("pages", () => {
  it("shows the not-open page before any push, and a sign-in prompt for a private shop after", async () => {
    // A fresh isolate may or may not have seen a push from another test; both answers are pages.
    const home = await app.request("/", {}, env);
    expect(home.status).toBe(200);
    const text = await home.text();
    expect(text).toMatch(/Not open yet|Sign in with EVE|private shop/);
    expect(text).toContain("--surface-base");
  });

  it("says so, rather than sending anyone to EVE, while the site has no application keys", async () => {
    const r = await app.request("/auth/login", {}, { ...env, EVE_CLIENT_ID: "" });
    expect(r.status).toBe(503);
    expect(await r.text()).toContain("Sign-in is not set up yet");
    const v = await (await app.request("/api/version", {}, env)).json<{ ssoConfigured: boolean; ssoClientId: string; ssoKeyFingerprint: string }>();
    expect(v.ssoConfigured).toBe(true);
    expect(v.ssoClientId).toBe("test-client");
    expect(v.ssoKeyFingerprint).toBe((await sha256Hex("test-secret")).slice(0, 12));

    const w = await (await app.request("/api/version", {}, { ...env, EVE_CLIENT_SECRET: "" })).json<{ ssoConfigured: boolean }>();
    expect(w.ssoConfigured).toBe(false);
  });

  it("refuses a form without the session's token", async () => {

    const r = await app.request("/orders", { method: "POST", body: new URLSearchParams({ typeId: "2001", units: "1" }) }, env);
    expect([302, 403]).toContain(r.status);
  });
});

describe("the buyer's pages", () => {
  /** A session row of the buyer's, the way sign-in leaves one, and the cookie that names it. */
  async function signedIn(): Promise<{ cookie: string; csrf: string }> {
    await ensureSchema(env.DB);
    const ts = new Date().toISOString();
    const id = "test-session-" + Math.random().toString(36).slice(2);
    await env.DB.prepare(
      `INSERT INTO sessions (id, character_id, name, corp_id, alliance_id, csrf, created_at, expires_at, last_seen_at)
       VALUES (?1, ?2, ?3, ?4, NULL, 'tok', ?5, ?6, ?5)`,
    ).bind(id, buyer.characterId, buyer.name, buyer.corporationId, ts, new Date(Date.now() + 3_600_000).toISOString()).run();
    return { cookie: `sid=${id}`, csrf: "tok" };
  }

  it("refuses a character who is not on a list store's list, and ends their session", async () => {
    await sync(push());   // the list names only the buyer
    await ensureSchema(env.DB);
    const id = "test-stranger-" + Math.random().toString(36).slice(2);
    const ts = new Date().toISOString();
    await env.DB.prepare(
      `INSERT INTO sessions (id, character_id, name, corp_id, alliance_id, csrf, created_at, expires_at, last_seen_at)
       VALUES (?1, ?2, ?3, ?4, NULL, 'tok', ?5, ?6, ?5)`,
    ).bind(id, stranger.characterId, stranger.name, stranger.corporationId, ts, new Date(Date.now() + 3_600_000).toISOString()).run();

    const r = await app.request("/", { headers: { Cookie: `sid=${id}` } }, env);
    expect(r.status).toBe(403);
    const html = await r.text();
    expect(html).toContain("A restricted store");
    expect(html).toContain("A Stranger is not on it");
    expect(html).not.toContain("Sign out");                                          // no session left in the header
    expect(r.headers.get("Set-Cookie") ?? "").toMatch(/sid=;|Max-Age=0/);            // the cookie is cleared
    expect(await env.DB.prepare(`SELECT COUNT(*) AS n FROM sessions WHERE id = ?1`).bind(id).first<{ n: number }>()).toEqual({ n: 0 });

    // The orders page is no more welcoming.
    const again = await (await app.request("/orders", { headers: { Cookie: `sid=${id}` } }, env));
    expect([302, 403]).toContain(again.status);                                       // gone: sent to sign in
  });

  it("renders the price list with items, prices and stock for a public shop", async () => {
    await sync(push({ store: { ...push().store, senderPolicy: "anyone" } }));
    const r = await app.request("/", {}, env);
    expect(r.status).toBe(200);
    const html = await r.text();
    expect(html).toContain("Widget");
    expect(html).toContain("1,100,000 ISK");
    expect(html).toContain("2 available now");   // 3 in stock, 1 reserved
    expect(html).toContain("not for sale");      // Gadget carries no price
    expect(html).toContain("Sign in with EVE");
  });

  it("quotes a price with its cents, as the app sends it", async () => {
    const cheap = { ...catalogue, hash: "cents", sections: [{ name: "Composites", items: [
      { typeId: 2003, name: "Fiber", typeName: "Fiber", unitPrice: 2_412.5, inStock: 0, inBuild: 0, reserved: 0 },
      { typeId: 2004, name: "Oxidizer", typeName: "Oxidizer", unitPrice: 2_400, inStock: 0, inBuild: 0, reserved: 0 },
    ] }] };
    await sync(push({ store: { ...push().store, senderPolicy: "anyone" }, catalogue: cheap }));
    const html = await (await app.request("/", {}, env)).text();
    expect(html).toContain("2,412.5 ISK");           // not 2,413: the price is the app's, to the cent
    expect(html).toContain("2,400 ISK");             // and a whole price stays whole
    await sync(push({ store: { ...push().store, senderPolicy: "anyone" } }));   // back as the other tests expect it
  });

  it("lets a signed-in buyer order from the page, see it waiting, and withdraw it", async () => {
    await sync(push({ store: { ...push().store, senderPolicy: "anyone" } }));
    const s = await signedIn();
    const home = await (await app.request("/", { headers: { Cookie: s.cookie } }, env)).text();
    expect(home).toContain(buyer.name);
    expect(home).toContain('name="_csrf" value="tok"');

    const placed = await app.request("/orders", {
      method: "POST", headers: { Cookie: s.cookie },
      body: new URLSearchParams({ _csrf: s.csrf, typeId: "2001", units: "2" }),
    }, env);
    expect(placed.status).toBe(302);
    expect(placed.headers.get("Location")).toBe("/orders");
    const flashCookie = (placed.headers.get("Set-Cookie") ?? "").split(";")[0];
    expect(flashCookie).toMatch(/^flash=/);

    const html = await (await app.request("/orders", { headers: { Cookie: `${s.cookie}; ${flashCookie}` } }, env)).text();
    expect(html).toContain("Order sent to the store");
    expect(html).toContain("2 × Widget");
    expect(html).toContain("2,200,000 ISK");
    expect(html).toContain("not confirmed yet");
    const id = /\/web-orders\/([a-z0-9]+)\/cancel/.exec(html)?.[1];
    expect(id).toBeDefined();

    const withdrawn = await app.request(`/web-orders/${id}/cancel`, {
      method: "POST", headers: { Cookie: s.cookie }, body: new URLSearchParams({ _csrf: s.csrf }),
    }, env);
    expect(withdrawn.status).toBe(302);
    const row = await env.DB.prepare(`SELECT state FROM web_orders WHERE id = ?1`).bind(id).first<{ state: string }>();
    expect(row?.state).toBe("cancelled");
    const after = await (await app.request("/orders", { headers: { Cookie: s.cookie } }, env)).text();
    expect(after).toContain("Withdrawn");
    expect(after).toContain('id="cancel"');   // the confirmation the Cancel buttons open

  });

  it("asks about EVE mail only when the store has a mailbox, and carries the answer to the store", async () => {
    await sync(push({ store: { ...push().store, senderPolicy: "anyone" } }));
    const s = await signedIn();
    const post = (body: Record<string, string>) => app.request("/orders", {
      method: "POST", headers: { Cookie: s.cookie },
      body: new URLSearchParams({ _csrf: s.csrf, typeId: "2001", units: "1", ...body }),
    }, env);
    expect((await post({ mailUpdatesAsked: "1" })).status).toBe(302);                     // asked, box unticked
    expect((await post({ mailUpdatesAsked: "1", mailUpdates: "1" })).status).toBe(302);   // asked, ticked
    expect((await post({})).status).toBe(302);                                            // never asked
    const r = await (await sync(push({ store: { ...push().store, senderPolicy: "anyone" } }))).json<SyncResponse>();
    const mine = r.events.filter((e) => e.kind === "order" && e.buyer.id === buyer.characterId).slice(-3);
    expect(mine.map((e) => e.mailUpdates)).toEqual([false, true, true]);

    const plain = await (await app.request("/", { headers: { Cookie: s.cookie } }, env)).text();
    expect(plain).toContain('id="confirm"');
    expect(plain).not.toContain('name="mailUpdatesAsked"');   // no mailbox on this store
    await sync(push({ store: { ...push().store, senderPolicy: "anyone", characterName: "Some Pilot", mailUpdates: true } }));
    const withBox = await (await app.request("/", { headers: { Cookie: s.cookie } }, env)).text();
    expect(withBox).toContain('name="mailUpdatesAsked"');
  });

  it("holds a buyer to the store's purchase limit", async () => {
    const limited = { ...push().store, senderPolicy: "anyone" as const, limit: { units: 1, scope: "type" as const, period: "all" as const, count: 1 } };
    const wider = { ...catalogue, sections: [{ name: "Hulls", items: [
      ...catalogue.sections[0].items,
      { typeId: 2003, name: "Gizmo", typeName: "Gizmo", unitPrice: 5, inStock: 9, inBuild: 0, reserved: 0 },
    ] }] };
    await sync(push({ store: limited, catalogue: wider, orders: [
      { id: 77, ref: "FIRST1", buyerId: buyer.characterId, buyerType: "character", typeId: 2001, units: 1, totalPrice: 1_100_000, status: "completed", createdAt: "2026-01-01T00:00:00Z" },
    ] }));
    const s = await signedIn();
    const home = await (await app.request("/", { headers: { Cookie: s.cookie } }, env)).text();
    expect(home).toContain("limits each buyer to 1 unit of each item ever");
    expect(home).toContain("Limit reached");                       // Widget: one already, none left
    expect(home).toContain('name="units" class="fixed"');          // Gizmo: still open, box fixed at 1
    expect(home).toContain("You have not ordered any yet");        // said in the dialog for Gizmo

    const over = await app.request("/orders", { method: "POST", headers: { Cookie: s.cookie }, body: new URLSearchParams({ _csrf: s.csrf, typeId: "2001", units: "1" }) }, env);
    expect(over.status).toBe(302);
    expect(over.headers.get("Location")).toBe("/");                 // refused, back to the list
    expect(over.headers.get("Set-Cookie") ?? "").toContain("flash=");

    // The whole store, a thousand units in thirty days: everything open, boxes capped at what is left.
    await sync(push({ store: { ...limited, limit: { units: 1000, scope: "store", period: "days", count: 30 } }, catalogue: wider }));
    const wide = await (await app.request("/", { headers: { Cookie: s.cookie } }, env)).text();
    expect(wide).not.toContain("Limit reached");
    expect(wide).toMatch(/name="units" min="1" max="\d+"/);
    expect(wide).toContain("1,000 units from this store per 30 days");
  });

  it("shows the owner's words as HTML, tidied", async () => {
    await sync(push({ store: { ...push().store, senderPolicy: "anyone", blurb: "Hello <b>there</b>\nsecond line<script>alert(1)</script>\n\n<u>Next" } }));
    const home = await (await app.request("/", {}, env)).text();
    expect(home).toContain('<div class="panel blurb"><p>Hello <b>there</b>\nsecond line</p><p><u>Next</u></p></div>');
    expect(home).not.toContain("<script>alert");
  });

  it("holds the banner the app sends, shows it above the price list, and drops it when the store has none", async () => {
    const png = base64Decode(PNG_DOT);
    const sha = await sha256Hex(png);
    const first = (await (await sync(push())).json()) as SyncResponse;
    expect(first.bannerSha256).toBe("");

    expect((await app.request(BANNER_PATH, { method: "PUT", body: "{}" }, env)).status).toBe(401);
    expect((await signed(BANNER_PATH, "PUT", { sha256: "0".repeat(64), contentType: "image/png", data: PNG_DOT })).status).toBe(400);
    expect((await signed(BANNER_PATH, "PUT", { sha256: sha, contentType: "text/html", data: PNG_DOT })).status).toBe(415);
    expect((await signed(BANNER_PATH, "PUT", { sha256: sha, contentType: "image/png", data: "A".repeat(1_333_336) })).status).toBe(413);
    expect((await signed(BANNER_PATH, "PUT", { sha256: sha, contentType: "image/png", data: PNG_DOT })).status).toBe(200);

    const withBanner = { ...push().store, senderPolicy: "anyone" as const, banner: { sha256: sha, contentType: "image/png" } };
    const second = (await (await sync(push({ store: withBanner }))).json()) as SyncResponse;
    expect(second.bannerSha256).toBe(sha);

    const img = await app.request(`/banner?v=${sha}`, {}, env);
    expect(img.status).toBe(200);
    expect(img.headers.get("Content-Type")).toBe("image/png");
    expect(img.headers.get("Cache-Control")).toContain("immutable");
    expect(new Uint8Array(await img.arrayBuffer())).toEqual(png);
    expect((await app.request("/banner", { headers: { "If-None-Match": `"${sha}"` } }, env)).status).toBe(304);
    const home = await (await app.request("/", {}, env)).text();
    expect(home).toContain('class="banner"');
    expect(home).toContain(`src="/banner?v=${sha}"`);

    // A push that says nothing about it (an older app) leaves it; null takes it down.
    expect(((await (await sync(push({ store: { ...withBanner, banner: undefined } }))).json()) as SyncResponse).bannerSha256).toBe(sha);
    expect(((await (await sync(push({ store: { ...withBanner, banner: null } }))).json()) as SyncResponse).bannerSha256).toBe("");
    expect((await app.request("/banner", {}, env)).status).toBe(404);
    expect(await (await app.request("/", {}, env)).text()).not.toContain('class="banner"');
  });

  it("offers the themes the app lists as a dropdown, and keeps the buyer's pick", async () => {
    const themes = [
      { key: "blue-dark",  name: "Blue (dark)",  base: "dark"  as const, tokens: { "surface-base": "#121a26" } },
      { key: "blue-light", name: "Blue (light)", base: "light" as const, tokens: { "surface-base": "#dfe6ee" } },
      { key: "pink-dark",  name: "Pink (dark)",  base: "dark"  as const, tokens: { "surface-base": "#1c1218" } },
    ];
    await sync(push({ store: { ...push().store, senderPolicy: "anyone", theme: { ...push().store.theme, key: "blue-dark", themes } } }));
    const home = await (await app.request("/", {}, env)).text();
    expect(home).toContain('<select name="to"');
    expect(home).toContain('<option value="pink-dark">Pink (dark)</option>');
    expect(home).toContain("--surface-base: #121a26");
    expect(home).toContain("prefers-color-scheme: light");      // the family's light partner, until the buyer picks

    const r = await app.request("/theme", { method: "POST", body: new URLSearchParams({ to: "pink-dark" }) }, env);
    expect(r.headers.get("Set-Cookie") ?? "").toContain("theme=pink-dark");
    const picked = await (await app.request("/", { headers: { Cookie: "theme=pink-dark" } }, env)).text();
    expect(picked).toContain("--surface-base: #1c1218");
    expect(picked).toContain('data-theme="pink-dark"');
    expect(picked).not.toContain("prefers-color-scheme");
    const refused = await app.request("/theme", { method: "POST", body: new URLSearchParams({ to: "beige-dark" }) }, env);
    expect(refused.headers.get("Set-Cookie") ?? "").not.toContain("theme=");
  });

  it("remembers a signed-in buyer's theme without the cookie", async () => {
    const themes = [
      { key: "blue-dark", name: "Blue (dark)", base: "dark" as const, tokens: { "surface-base": "#121a26" } },
      { key: "pink-dark", name: "Pink (dark)", base: "dark" as const, tokens: { "surface-base": "#1c1218" } },
    ];
    await sync(push({ store: { ...push().store, senderPolicy: "anyone", theme: { ...push().store.theme, key: "blue-dark", themes } } }));
    const s = await signedIn();
    await app.request("/theme", { method: "POST", headers: { Cookie: s.cookie }, body: new URLSearchParams({ to: "pink-dark" }) }, env);
    const back = await (await app.request("/", { headers: { Cookie: s.cookie } }, env)).text();   // the session, no theme cookie
    expect(back).toContain('data-theme="pink-dark"');
    expect(await (await app.request("/", {}, env)).text()).toContain('data-theme="blue-dark"');  // a stranger's browser: the store's own
  });

  it("still offers an older app's dark and light pair", async () => {
    await sync(push({ store: { ...push().store, senderPolicy: "anyone" } }));
    const home = await (await app.request("/", {}, env)).text();
    expect(home).toContain('<option value="dark" selected="">Dark</option>');
    expect(home).toContain('<option value="light">Light</option>');
  });

  it("raises a visit when a buyer comes back after a while, and only for an app that asks", async () => {
    await sync(push());
    const s = await signedIn();
    const page = async (path: string) => {
      const ctx = createExecutionContext();
      await app.request(path, { headers: { Cookie: s.cookie } }, env, ctx);
      await waitOnExecutionContext(ctx);
    };
    await page("/");                                   // a fresh session turning a page is not a visit
    await env.DB.prepare(`UPDATE sessions SET last_seen_at = ?2 WHERE id = ?1`)
      .bind(s.cookie.slice("sid=".length), new Date(Date.now() - 2 * 3_600_000).toISOString()).run();
    await page("/");                                   // two hours away: this one is
    await page("/orders");                             // straight after: the same visit

    const quiet = await (await sync(push())).json<SyncResponse>();
    expect(quiet.events.filter((e) => e.kind === "visit")).toHaveLength(0);
    const told = await (await sync(push({ visits: true }))).json<SyncResponse>();
    const visits = told.events.filter((e) => e.kind === "visit");
    expect(visits).toHaveLength(1);
    expect(visits[0].buyer.id).toBe(buyer.characterId);
    expect(visits[0].awayMinutes).toBeGreaterThanOrEqual(119);
  });

  it("writes the store row and the allow-list only when they changed", async () => {
    await sync(push());
    const old = "2020-01-01T00:00:00.000Z";
    await env.DB.prepare(`UPDATE store SET pushed_at = ?1 WHERE id = 1`).bind(old).run();
    // The same push again: the row is stale, so it is freshened.
    await sync(push());
    const first = await env.DB.prepare(`SELECT pushed_at FROM store WHERE id = 1`).first<{ pushed_at: string }>();
    expect(first!.pushed_at).not.toBe(old);
    // And again: fresh and unchanged, so left alone — the same pushed_at down to the millisecond.
    await new Promise((r) => setTimeout(r, 5));
    await sync(push());
    const second = await env.DB.prepare(`SELECT pushed_at FROM store WHERE id = 1`).first<{ pushed_at: string }>();
    expect(second!.pushed_at).toBe(first!.pushed_at);
    // A changed catalogue is written at once, fresh or not.
    await sync(push({ catalogue: { ...catalogue, hash: "changed" } }));
    const third = await env.DB.prepare(`SELECT pushed_at, catalogue_hash FROM store WHERE id = 1`).first<{ pushed_at: string; catalogue_hash: string }>();
    expect(third!.catalogue_hash).toBe("changed");
    expect(third!.pushed_at).not.toBe(first!.pushed_at);

    // The allow-list is replaced when the list the app sends differs.
    await sync(push({ catalogue: { ...catalogue, hash: "changed" }, store: { ...push().store, allowed: [{ id: 2118000001, kind: "character", name: "Some Buyer" }, { id: 98000001, kind: "corporation", name: "Some Corp" }] } }));
    const rows = (await env.DB.prepare(`SELECT id FROM allowed ORDER BY id`).all<{ id: number }>()).results.map((r) => r.id);
    expect(rows).toEqual([98000001, 2118000001]);
  });

  it("asks for a resend only from an app that has pushed orders before", async () => {
    await ensureSchema(env.DB);
    await env.DB.prepare(`DELETE FROM orders`).run();   // rows other tests pushed: this one is about an empty book
    const first = await (await sync(push())).json<SyncResponse>();
    const gen = first.generation;
    // An older app says nothing about its ledger: taken at its word, as before.
    expect((await (await sync(push({ generation: gen }))).json<SyncResponse>()).needsFullOrders).toBe(true);
    // A store with no orders at all: nothing to resend, no loop.
    expect((await (await sync(push({ generation: gen, pushedOrders: 0 }))).json<SyncResponse>()).needsFullOrders).toBe(false);
    // An app that did push orders the site no longer holds: resend.
    expect((await (await sync(push({ generation: gen, pushedOrders: 3 }))).json<SyncResponse>()).needsFullOrders).toBe(true);
  });

  it("refuses a form whose token is not the session's", async () => {
    const s = await signedIn();
    const r = await app.request("/orders", {
      method: "POST", headers: { Cookie: s.cookie }, body: new URLSearchParams({ _csrf: "wrong", typeId: "2001", units: "1" }),
    }, env);
    expect(r.status).toBe(403);
  });
});

describe("listings: a tab each, and offers to sell to the store", () => {
  async function signedIn(): Promise<{ cookie: string; csrf: string }> {
    await ensureSchema(env.DB);
    const ts = new Date().toISOString();
    const id = "test-session-" + Math.random().toString(36).slice(2);
    await env.DB.prepare(
      `INSERT INTO sessions (id, character_id, name, corp_id, alliance_id, csrf, created_at, expires_at, last_seen_at)
       VALUES (?1, ?2, ?3, ?4, NULL, 'tok', ?5, ?6, ?5)`,
    ).bind(id, buyer.characterId, buyer.name, buyer.corporationId, ts, new Date(Date.now() + 3_600_000).toISOString()).run();
    return { cookie: `sid=${id}`, csrf: "tok" };
  }

  // The store buys these; Widget it both sells (on the Sell listing) and buys.
  const wanted = {
    // Counts switched ON, as no app sends them for a Buy listing: the page must not show them anyway.
    hash: "buy1", asOf: "2026-09-19T20:00:00Z",
    showInStock: true, showInBuild: true, showReserved: true, showCompletionDate: false, colourByState: false,
    sections: [{ name: "Wanted", items: [
      { typeId: 3001, name: "Ore Thing", typeName: "Ore Thing", unitPrice: 50_000, inStock: 9, inBuild: 0, reserved: 0 },
      { typeId: 2001, name: "Widget", typeName: "Widget", unitPrice: 900_000, inStock: 0, inBuild: 0, reserved: 0 },
      { typeId: 2003, name: "Sprocket", typeName: "Sprocket", unitPrice: 40_000, inStock: 0, inBuild: 0, reserved: 0 },
    ] }],
  };
  // The Sell listing: the shared catalogue, and Sprocket, which only these tests order or offer.
  const selling = { ...catalogue, hash: "sell2", sections: [{ name: "Hulls", items: [
    ...catalogue.sections[0].items,
    { typeId: 2003, name: "Sprocket", typeName: "Sprocket", groupName: "Parts", unitPrice: 55_000, inStock: 10, inBuild: 0, reserved: 0 },
  ] }] };
  const receiver = { id: 98000009, kind: "corporation", name: "Receiving Corp" };
  const storeWith = (more: object = {}) => ({ ...push().store, senderPolicy: "anyone" as const, buyAssignee: receiver, ...more });
  const two = (over: Partial<SyncRequest> = {}) => push({
    store: storeWith(),
    listings: [{ id: 11, title: "Hulls", side: "sell", catalogue: selling }, { id: 12, title: "", side: "buy", catalogue: wanted }],
    ...over,
  });
  const post = (cookie: string, fields: Record<string, string>) => app.request("/orders", {
    method: "POST", headers: { Cookie: cookie }, body: new URLSearchParams({ _csrf: "tok", ...fields }),
  }, env);
  const webOrders = async () => (await env.DB.prepare(`SELECT COUNT(*) AS n FROM web_orders`).first<{ n: number }>())!.n;

  it("shows the first listing with tabs to the others, and a Buy listing as prices only", async () => {
    await sync(two());
    const home = await (await app.request("/", {}, env)).text();
    expect(home).toContain('class="tabs"');
    expect(home).toContain('href="/?list=12"');
    expect(home).toContain(">Hulls<");
    expect(home).toContain("We buy");             // the untitled Buy listing's tab
    expect(home).toContain(">Availability<");     // the Sell listing, counted as before

    const buy = await (await app.request("/?list=12", {}, env)).text();
    expect(buy).toContain("We pay");
    expect(buy).toContain("50,000 ISK");
    expect(buy).toContain("Receiving Corp");
    expect(buy).not.toContain("available now");   // nothing counted on a Buy listing
    expect(buy).not.toContain("In stock");
    expect(buy).toContain("Sign in with EVE to offer items");
  });

  it("an older app's push is one listing, with no tabs", async () => {
    await sync(push({ store: storeWith() }));
    const home = await (await app.request("/", {}, env)).text();
    expect(home).not.toContain('class="tabs"');
    expect(home).toContain(">Availability<");
  });

  it("takes an offer: the event says buy and names the listing, holds no stock, and is no purchase", async () => {
    // With an earlier offer of three Sprockets already booked: no purchase either.
    const booked = { id: 81, ref: "OF0", buyerId: buyer.characterId, buyerType: "character", typeId: 2003, units: 3, totalPrice: 120_000,
                     status: "pending", createdAt: new Date().toISOString(), side: "buy", postingId: 12 };
    const limited = () => two({ store: storeWith({ limit: { units: 1, scope: "type", period: "all", count: 1 } }), orders: [booked] });
    await sync(limited());
    const s = await signedIn();
    const buyTab = await (await app.request("/?list=12", { headers: { Cookie: s.cookie } }, env)).text();
    expect(buyTab).toContain('name="postingId" value="12"');
    expect(buyTab).toContain("Confirm your offer");
    expect(buyTab).not.toContain("Limit reached");
    const page = async () => await (await app.request("/", { headers: { Cookie: s.cookie } }, env)).text();
    expect(await page()).toContain("10 available now");   // Sprocket

    const offered = await post(s.cookie, { typeId: "2003", units: "5", postingId: "12" });
    expect(offered.headers.get("Location")).toBe("/orders");
    const ev = (await (await sync(limited())).json<SyncResponse>()).events.filter((e) => e.kind === "order").at(-1);
    expect(ev?.side).toBe("buy");
    expect(ev?.lines).toEqual([{ typeId: 2003, units: 5, unitPrice: 40_000, postingId: 12 }]);

    // The Sprockets offered come in: the Sell tab still shows the ten on the shelf, and the limit
    // of one per item still has its one left.
    const sprocket = /Sprocket[\s\S]*?<\/tr>/.exec(await page())?.[0] ?? "";
    expect(sprocket).toContain("10 available now");
    expect(sprocket).not.toContain("Limit reached");
    const ordered = await post(s.cookie, { typeId: "2003", units: "1", postingId: "11" });
    expect(ordered.headers.get("Location")).toBe("/orders");
    const order = (await (await sync(limited())).json<SyncResponse>()).events.filter((e) => e.kind === "order").at(-1);
    expect(order?.side).toBeUndefined();
    expect(order?.lines).toEqual([{ typeId: 2003, units: 1, unitPrice: 55_000, postingId: 11 }]);
    // An order does count: the one Sprocket bought uses the limit the five offered never touched.
    expect(/Sprocket[\s\S]*?<\/tr>/.exec(await page())?.[0]).toContain("Limit reached");
  });

  it("refuses an offer of what the Buy listing does not list, and any offer when nobody receives the contracts", async () => {
    await sync(two());
    const s = await signedIn();
    const before = await webOrders();
    const r = await post(s.cookie, { typeId: "2002", units: "1", postingId: "12" });   // Gadget: on the Sell list only
    expect(r.headers.get("Location")).toBe("/?list=12");
    expect(await webOrders()).toBe(before);

    await sync(two({ store: storeWith({ buyAssignee: null }) }));
    const closed = await post(s.cookie, { typeId: "3001", units: "1", postingId: "12" });
    expect(closed.headers.get("Location")).toBe("/?list=12");
    expect(await webOrders()).toBe(before);
    const page = await (await app.request("/?list=12", { headers: { Cookie: s.cookie } }, env)).text();
    expect(page).toContain("not taking offers");
    expect(page).not.toContain('<form class="order"');
  });

  it("follows an offer on My orders: the contract to make, the contract received, paid", async () => {
    const row = { id: 70, ref: "OF1", buyerId: buyer.characterId, buyerType: "character", typeId: 3001, typeName: "Ore Thing",
                  units: 10, totalPrice: 500_000, status: "pending", createdAt: "2026-09-19T00:00:00Z", side: "buy", postingId: 12 };
    await sync(two({ orders: [row] }));
    const s = await signedIn();
    const read = async () => await (await app.request("/orders", { headers: { Cookie: s.cookie } }, env)).text();
    let html = await read();
    expect(html).toContain("Make an Item Exchange contract to Receiving Corp, asking 500,000 ISK");
    expect(html).toContain("You sell");
    const flag = /\/orders\/70\/cancel"[^>]*data-contract="(\d)"/;

    await sync(two({ orders: [{ ...row, fulfilment: "contract", contractId: 555, contractedPrice: 600_000 }] }));
    html = await read();
    expect(html).toContain("Contract 555 asks 600,000 ISK against 500,000 ISK agreed");
    expect(flag.exec(html)?.[1]).toBe("0");   // their contract, not the store's to withdraw

    await sync(two({ orders: [{ ...row, fulfilment: "contract", contractId: 555, contractedPrice: 500_000 }] }));
    expect(await read()).toContain("Contract 555 received");

    await sync(two({ orders: [{ ...row, status: "completed", fulfilment: "contract", contractId: 555 }] }));
    expect(await read()).toContain(">Paid<");
  });

  it("takes an offer's expected contract date, only a real one, and shows it on My orders", async () => {
    await sync(two());
    const s = await signedIn();
    const buyTab = await (await app.request("/?list=12", { headers: { Cookie: s.cookie } }, env)).text();
    expect(buyTab).toContain('<input type="date" name="expectedDate" value=""');
    expect(buyTab).toContain("Expected contract date (optional)");
    const sellTab = await (await app.request("/?list=11", { headers: { Cookie: s.cookie } }, env)).text();
    expect(sellTab).not.toContain('name="expectedDate"');   // an order to buy has no contract of the buyer's to date

    const soon = new Date(Date.now() + 3 * 86_400_000).toISOString().slice(0, 10);
    for (const expectedDate of [soon, "", "2020-01-01", "2026-02-30", "soon"])
      await post(s.cookie, { typeId: "2003", units: "1", postingId: "12", expectedDate });
    await post(s.cookie, { typeId: "2003", units: "1", postingId: "11", expectedDate: soon });
    const events = (await (await sync(two())).json<SyncResponse>()).events.filter((e) => e.kind === "order").slice(-6);
    expect(events.map((e) => e.expectedDate)).toEqual([soon, undefined, undefined, undefined, undefined, undefined]);

    // Waiting: the seller's own date. Booked: whatever date the store's order carries.
    const read = async () => await (await app.request("/orders", { headers: { Cookie: s.cookie } }, env)).text();
    expect((await read()).split(`Contract expected ${soon}`).length - 1).toBe(1);
    const row = { id: 71, ref: "OF2", buyerId: buyer.characterId, buyerType: "character", typeId: 2003, typeName: "Sprocket",
                  units: 1, totalPrice: 40_000, status: "pending", createdAt: "2026-09-19T00:00:00Z", side: "buy", postingId: 12,
                  estimatedDate: "2026-12-01" };
    // An order on the Sell side shows its own expected date the same way, under its state.
    const bought = { ...row, id: 72, ref: "OR3", side: undefined, postingId: 11, totalPrice: 55_000,
                     fulfilment: "stock", estimatedDate: "2026-12-02" };
    await sync(two({ orders: [row, bought] }));
    let html = await read();
    expect(html).toContain("Contract expected 2026-12-01");
    expect(html).toMatch(/>In stock<\/span>\s*<span class="when">Expected 2026-12-02<\/span>/);
    await sync(two({ orders: [{ ...row, status: "completed" }, { ...bought, status: "completed" }] }));
    html = await read();
    expect(html).not.toContain("Contract expected 2026-12-01");
    expect(html).not.toContain("Expected 2026-12-02");
  });

  it("says where contracts are made when the store names a place: above the Buy listing, in the offer dialog, on My orders", async () => {
    const at = { id: 1035466617946, name: "Perimeter - Tranquility Trading Tower" };
    const row = { id: 71, ref: "OF2", buyerId: buyer.characterId, buyerType: "character", typeId: 3001, typeName: "Ore Thing",
                  units: 2, totalPrice: 100_000, status: "pending", createdAt: "2026-09-19T00:00:00Z", side: "buy", postingId: 12 };
    await sync(two({ store: storeWith({ buyLocation: at }), orders: [row] }));
    const s = await signedIn();
    const page = async (path: string) => await (await app.request(path, { headers: { Cookie: s.cookie } }, env)).text();

    const buy = await page("/?list=12");
    // Once above the list, once in the dialog's note.
    expect(buy.split("Create all contracts at Perimeter - Tranquility Trading Tower.").length - 1).toBe(2);
    expect(await page("/orders")).toContain(
      "Make an Item Exchange contract to Receiving Corp at Perimeter - Tranquility Trading Tower, asking 100,000 ISK");
    // The Sell listing says nothing about it.
    expect(await page("/?list=11")).not.toContain("Create all contracts at");

    // Named no longer: as before.
    await sync(two({ orders: [row] }));
    expect(await page("/?list=12")).not.toContain("Create all contracts at");
    expect(await page("/orders")).toContain("Make an Item Exchange contract to Receiving Corp, asking 100,000 ISK");
  });

  it("names every place contracts may be made as alternatives, an older app's one as before, and follows a changed list", async () => {
    const a = { id: 1035000000001, name: "Alpha Hub - Market Tower" };
    const b = { id: 60000002, name: "Beta VII - Moon 2 - Trade Station" };
    const c = { id: 1035000000003, name: "Gamma Keepstar" };
    const row = { id: 73, ref: "OF3", buyerId: buyer.characterId, buyerType: "character", typeId: 3001, typeName: "Ore Thing",
                  units: 1, totalPrice: 50_000, status: "pending", createdAt: "2026-09-19T00:00:00Z", side: "buy", postingId: 12 };
    const s = await signedIn();
    const page = async (path: string) => await (await app.request(path, { headers: { Cookie: s.cookie } }, env)).text();

    // Two places: one sentence, above the list and in the offer dialog; and on My orders.
    await sync(two({ store: storeWith({ buyLocation: a, buyLocations: [a, b] }), orders: [row] }));
    let buy = await page("/?list=12");
    expect(buy.split("Create each contract at Alpha Hub - Market Tower or Beta VII - Moon 2 - Trade Station.").length - 1).toBe(2);
    expect(buy).not.toContain("Create all contracts at");
    expect(await page("/orders")).toContain(
      "Make an Item Exchange contract to Receiving Corp at Alpha Hub - Market Tower or Beta VII - Moon 2 - Trade Station, asking 50,000 ISK");

    // An older app sends only buyLocation: that one place, worded as it always was. The store row
    // changed and nothing else did, so this also shows the site wrote it.
    await sync(two({ store: storeWith({ buyLocation: b }), orders: [row] }));
    buy = await page("/?list=12");
    expect(buy.split("Create all contracts at Beta VII - Moon 2 - Trade Station.").length - 1).toBe(2);
    expect(buy).not.toContain("Alpha Hub");

    // Three places: a list above the Buy listing, the language's "A, B, or C" in the dialog.
    await sync(two({ store: storeWith({ buyLocation: a, buyLocations: [a, b, c] }), orders: [row] }));
    buy = await page("/?list=12");
    expect(buy).toContain("Create each contract at any one of these:");
    expect(buy).toContain('<ul class="places"><li>Alpha Hub - Market Tower</li><li>Beta VII - Moon 2 - Trade Station</li><li>Gamma Keepstar</li></ul>');
    expect(buy).toContain("Create each contract at Alpha Hub - Market Tower, Beta VII - Moon 2 - Trade Station, or Gamma Keepstar.");
    expect(await page("/orders")).toContain("at Alpha Hub - Market Tower, Beta VII - Moon 2 - Trade Station, or Gamma Keepstar, asking 50,000 ISK");
  });

  // ── What a Buy listing still needs ────────────────────────────────────────
  // Each test its own item types: offers stay in the shared database from one test to the next.

  const needItem = (typeId: number, name: string, need?: { needed: number; wanted: number; onHand: number; inBuild: number; onOrder: number }) =>
    ({ typeId, name, typeName: name, unitPrice: 1_000, inStock: 0, inBuild: 0, reserved: 0, ...(need ? { need } : {}) });
  /** A Buy listing that tracks need; a fresh hash each time, so the site writes it. */
  const needy = (items: ReturnType<typeof needItem>[], showNeed = true) => ({
    hash: "need-" + Math.random().toString(36).slice(2), asOf: "2026-09-19T20:00:00Z",
    showInStock: true, showInBuild: true, showReserved: true, showCompletionDate: false, colourByState: false, showNeed,
    sections: [{ name: "Wanted for builds", items }],
  });
  const withNeeds = (cat: ReturnType<typeof needy>, over: Partial<SyncRequest> = {}) => two({
    listings: [{ id: 11, title: "Hulls", side: "sell", catalogue: selling }, { id: 14, title: "Needs", side: "buy", catalogue: cat }],
    ...over,
  });
  /** The row of the page that shows this item. */
  const rowOf = (page: string, name: string) => page.split("<tr").find((r) => r.includes(`<div>${name}</div>`)) ?? "";
  const flashOf = (r: Response) => JSON.parse(decodeURIComponent(/flash=([^;]+)/.exec(r.headers.get("Set-Cookie") ?? "")?.[1] ?? "{}")).text;
  /** A row's need columns as text: Total Need, On Hand, In Build, On Order, Remaining. */
  const needCells = (row: string) => [...row.matchAll(/<td class="num (?:optional|need)">([\s\S]*?)<\/td>/g)]
    .map((m) => m[1].replace(/<[^>]+>/g, "").trim());
  const needHeadings = [">Total Need<", ">On Hand<", ">In Build<", ">On Order<", ">Remaining<"];

  it("shows what a Buy listing still needs: a column each, a bar of what is covered, and no offers once nothing is", async () => {
    await sync(withNeeds(needy([
      needItem(4101, "Need Full", { needed: 100, wanted: 100, onHand: 0, inBuild: 0, onOrder: 0 }),
      needItem(4102, "Need Part", { needed: 30, wanted: 120, onHand: 50, inBuild: 25, onOrder: 15 }),
      needItem(4103, "Need None", { needed: 0, wanted: 40, onHand: 40, inBuild: 0, onOrder: 0 }),
      needItem(4104, "Need Unknown"),
    ])));
    const s = await signedIn();
    const page = await (await app.request("/?list=14", { headers: { Cookie: s.cookie } }, env)).text();
    for (const heading of needHeadings) expect(page).toContain(heading);
    expect(page).toContain("the bar shows how much");
    expect(page).not.toContain("In stock");           // the store's stock columns stay hidden on a Buy tab

    const full = rowOf(page, "Need Full");
    expect(needCells(full)).toEqual(["100", "0", "0", "0", "100"]);
    expect(full).toContain('aria-valuenow="0"');
    expect(full).toContain('style="width:0%"');
    expect(full).toContain('max="100"');

    const part = rowOf(page, "Need Part");
    expect(part).toContain('role="progressbar"');
    expect(part).toContain('aria-valuemax="120"');
    expect(part).toContain('aria-valuenow="90"');
    expect(part).toContain('aria-valuetext="90 of 120 covered"');
    expect(part).toContain('style="width:75%"');
    expect(needCells(part)).toEqual(["120", "50", "25", "15", "30"]);
    expect(part).not.toContain("title=");                    // the columns say it all; no hover breakdown
    expect(part).toContain('max="30"');
    expect(part).toContain('data-need="We still need 30 units."');
    expect(page).toContain('data-f="need"');

    const none = rowOf(page, "Need None");
    expect(none).toContain('class="ineligible"');
    expect(none).toContain("No longer needed");               // where the offer button would be
    expect(needCells(none)).toEqual(["40", "40", "0", "0", "0"]);
    expect(none).not.toContain('<form class="order"');
    expect(none).toContain('style="width:100%"');

    // An item the app sends no need for: nothing to show, nothing capped.
    const unknown = rowOf(page, "Need Unknown");
    expect(needCells(unknown)).toEqual(["—", "—", "—", "—", "—"]);
    expect(unknown).not.toContain("progressbar");
    expect(unknown).toContain('max="2147483647"');            // a full stack
    expect(unknown).not.toContain("data-need");

    // Nothing of it on the Sell tab.
    const sell = await (await app.request("/?list=11", { headers: { Cookie: s.cookie } }, env)).text();
    for (const heading of needHeadings) expect(sell).not.toContain(heading);
    // Signed out, with no offer column: the row is still dimmed, and says why under Remaining.
    const out = rowOf(await (await app.request("/?list=14", {}, env)).text(), "Need None");
    expect(out).toContain('class="ineligible"');
    expect(needCells(out)).toEqual(["40", "40", "0", "0", "No longer needed"]);
  });

  it("caps offers at the need when it is not shown, and says how many only when refusing", async () => {
    await sync(withNeeds(needy([
      needItem(4111, "Hidden Some", { needed: 5, wanted: 20, onHand: 10, inBuild: 5, onOrder: 0 }),
      needItem(4112, "Hidden Done", { needed: 0, wanted: 20, onHand: 20, inBuild: 0, onOrder: 0 }),
    ], false)));
    const s = await signedIn();
    const page = await (await app.request("/?list=14", { headers: { Cookie: s.cookie } }, env)).text();
    for (const heading of needHeadings) expect(page).not.toContain(heading);
    expect(page).not.toContain("progressbar");
    expect(page).not.toContain("data-need");
    const some = rowOf(page, "Hidden Some");
    expect(some).toContain('max="2147483647"');              // the number is not given away
    const done = rowOf(page, "Hidden Done");
    expect(done).toContain('class="ineligible"');
    expect(done).toContain("No longer needed");
    expect(done).not.toContain('<form class="order"');

    const before = await webOrders();
    const over = await post(s.cookie, { typeId: "4111", units: "6", postingId: "14" });
    expect(over.headers.get("Location")).toBe("/?list=14");
    expect(flashOf(over)).toBe("The store needs only 5 more units of that item.");
    expect(await webOrders()).toBe(before);

    const zero = await post(s.cookie, { typeId: "4112", units: "1", postingId: "14" });
    expect(zero.headers.get("Location")).toBe("/?list=14");
    expect(flashOf(zero)).toBe("The store no longer needs that item.");
    expect(await webOrders()).toBe(before);

    // Exactly what is left is taken; after it, nothing more is.
    const exact = await post(s.cookie, { typeId: "4111", units: "5", postingId: "14" });
    expect(exact.headers.get("Location")).toBe("/orders");
    expect(await webOrders()).toBe(before + 1);
    const after = await post(s.cookie, { typeId: "4111", units: "1", postingId: "14" });
    expect(after.headers.get("Location")).toBe("/?list=14");
    expect(flashOf(after)).toBe("The store no longer needs that item.");
    expect(rowOf(await (await app.request("/?list=14", { headers: { Cookie: s.cookie } }, env)).text(), "Hidden Some")).toContain('class="ineligible"');
  });

  it("takes unanswered offers off the need, and not ones the app has booked", async () => {
    const need = { needed: 10, wanted: 10, onHand: 0, inBuild: 0, onOrder: 0 };
    await sync(withNeeds(needy([needItem(4121, "Counted Thing", need)])));
    const s = await signedIn();
    const page = async () => rowOf(await (await app.request("/?list=14", { headers: { Cookie: s.cookie } }, env)).text(), "Counted Thing");
    expect(await page()).toContain('max="10"');

    expect((await post(s.cookie, { typeId: "4121", units: "4", postingId: "14" })).headers.get("Location")).toBe("/orders");
    let row = await page();
    expect(row).toContain('max="6"');
    expect(needCells(row)).toEqual(["10", "0", "0", "4", "6"]);   // On Order counts the offer still waiting
    expect(row).toContain('aria-valuenow="4"');
    expect(flashOf(await post(s.cookie, { typeId: "4121", units: "7", postingId: "14" }))).toBe("The store needs only 6 more units of that item.");

    // The app books it: its push names the web order, and its need now counts the four on order.
    const web = await env.DB.prepare(`SELECT id FROM web_orders WHERE state = 'submitted' AND lines_json LIKE '%"typeId":4121%'`).first<{ id: string }>();
    const booked = { id: 9121, ref: "NEED1", webOrderId: web!.id, buyerId: buyer.characterId, buyerType: "character", typeId: 4121, units: 4,
                     totalPrice: 4_000, status: "pending", createdAt: new Date().toISOString(), side: "buy", postingId: 14 };
    await sync(withNeeds(needy([needItem(4121, "Counted Thing", { ...need, needed: 6, onOrder: 4 })]), { orders: [booked] }));
    row = await page();
    expect(row).toContain('max="6"');                         // not 2: the booked four are in the need already
    expect(needCells(row)).toEqual(["10", "0", "0", "4", "6"]);   // the same four, now the app's: not counted twice
    expect((await post(s.cookie, { typeId: "4121", units: "6", postingId: "14" })).headers.get("Location")).toBe("/orders");
  });

  it("refuses over the need when called directly, and leaves items without one uncapped", async () => {
    const listing = { id: 14, title: "Needs", side: "buy", catalogue: needy([
      needItem(4131, "Direct Need", { needed: 3, wanted: 9, onHand: 6, inBuild: 0, onOrder: 0 }),
      needItem(4132, "Direct Free"),
    ]) };
    const over = await placeOrder(env.DB, buyer, listing, 4131, 4, "", true);
    expect(over).toEqual({ ok: false, reason: { key: "overNeed", args: { n: 3 } } });
    expect((await placeOrder(env.DB, buyer, listing, 4131, 3, "", true)).ok).toBe(true);
    expect(await placeOrder(env.DB, buyer, listing, 4131, 1, "", true)).toEqual({ ok: false, reason: { key: "notNeeded" } });
    // Uncapped up to a full stack, and not one more.
    expect((await placeOrder(env.DB, buyer, listing, 4132, 2_147_483_647, "", true)).ok).toBe(true);
    expect(await placeOrder(env.DB, buyer, listing, 4132, 2_147_483_648, "", true))
      .toEqual({ ok: false, reason: { key: "tooMany", args: { max: 2_147_483_647 } } });
    // The same need on another listing is that listing's own.
    expect((await placeOrder(env.DB, buyer, { ...listing, id: 15 }, 4131, 3, "", true)).ok).toBe(true);
  });
});

describe("how long a sign-in lasts", () => {
  const DAY = 86_400_000;
  const inDays = (days: number) => new Date(Date.now() + days * DAY).toISOString();
  afterEach(() => { vi.restoreAllMocks(); });

  /** EVE's answer about the character, or no answer. Counts the times it is asked. */
  function eve(answer: { corporation_id: number; alliance_id?: number } | null) {
    return vi.spyOn(globalThis, "fetch").mockImplementation(async () =>
      answer ? Response.json([{ character_id: buyer.characterId, ...answer }]) : new Response("down", { status: 503 }));
  }

  async function session(lastSeen: number, expires: number): Promise<string> {
    await ensureSchema(env.DB);
    const id = "test-lasting-" + Math.random().toString(36).slice(2);
    await env.DB.prepare(
      `INSERT INTO sessions (id, character_id, name, corp_id, alliance_id, csrf, created_at, expires_at, last_seen_at)
       VALUES (?1, ?2, ?3, ?4, NULL, 'tok', ?5, ?6, ?5)`,
    ).bind(id, buyer.characterId, buyer.name, buyer.corporationId, inDays(lastSeen), inDays(expires)).run();
    return id;
  }
  const visit = async (id: string) => {
    const ctx = createExecutionContext();
    const r = await app.request("/", { headers: { Cookie: `sid=${id}` } }, env, ctx);
    await waitOnExecutionContext(ctx);
    return r;
  };
  const kept = (id: string) => env.DB.prepare(`SELECT corp_id, alliance_id, expires_at FROM sessions WHERE id = ?1`).bind(id)
    .first<{ corp_id: number; alliance_id: number | null; expires_at: string }>();
  const daysLeft = async (id: string) => Math.round((Date.parse((await kept(id))!.expires_at) - Date.now()) / DAY);

  it("starts again with a visit, once a day, and one from before 0.3.1 is kept", async () => {
    await sync(push({ store: { ...push().store, senderPolicy: "anyone" } }));
    const asked = eve({ corporation_id: 98000777, alliance_id: 99000777 });
    const id = await session(-3, 2);                    // of the old 14 days, two are left
    const r = await visit(id);
    expect(r.status).toBe(200);
    expect(r.headers.get("Set-Cookie")).toContain(`sid=${id}; Max-Age=${60 * 86_400}`);
    expect(await daysLeft(id)).toBe(60);
    expect(await kept(id)).toMatchObject({ corp_id: 98000777, alliance_id: 99000777 });

    // Later the same day: seen again, and nothing asked.
    await env.DB.prepare(`UPDATE sessions SET last_seen_at = ?2 WHERE id = ?1`).bind(id, inDays(-0.5)).run();
    expect((await visit(id)).headers.get("Set-Cookie") ?? "").not.toContain("sid=");
    expect(asked).toHaveBeenCalledTimes(1);
  });

  it("ends for somebody who has left the corporation a list store lets in", async () => {
    await sync(push());
    await env.DB.prepare(`DELETE FROM allowed`).run();
    await env.DB.prepare(`INSERT INTO allowed (kind, id, name) VALUES ('corporation', ?1, 'Theirs')`).bind(buyer.corporationId).run();
    const stays = await session(-2, 30), leaves = await session(-2, 30);
    eve({ corporation_id: buyer.corporationId });
    expect((await visit(stays)).status).toBe(200);
    vi.restoreAllMocks();
    eve({ corporation_id: 98000999 });
    const r = await visit(leaves);
    expect(r.status).toBe(403);
    expect(await kept(leaves)).toBeNull();
    expect((r.headers.get("Set-Cookie") ?? "").split(/,\s*(?=sid=)/).pop()).toMatch(/^sid=;/);     // the last word is that it is gone
  });

  it("is not renewed while EVE is down, nor asked about on every page", async () => {
    await sync(push({ store: { ...push().store, senderPolicy: "anyone" } }));
    const asked = eve(null);
    const id = await session(-2, 5);
    expect((await visit(id)).status).toBe(200);
    expect(await daysLeft(id)).toBe(5);
    expect(await kept(id)).toMatchObject({ corp_id: buyer.corporationId });
    await visit(id);
    expect(asked).toHaveBeenCalledTimes(1);
  });

  it("is over after its end", async () => {
    const asked = eve({ corporation_id: 1 });
    const id = await session(-61, -1);
    expect((await visit(id)).headers.get("Set-Cookie")).toMatch(/sid=;/);
    expect(asked).not.toHaveBeenCalled();
  });
});
