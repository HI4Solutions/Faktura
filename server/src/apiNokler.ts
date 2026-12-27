// Nøkler for andre systemer (0137_api_nokler.sql, docs/api.md): eieren eller administratoren lager en
// nøkkel under Innstillinger → Faktura → Andre systemer, og det andre systemet bruker den mot /api/v1
// (apiV1.ts). Nøkkelen vises bare når den lages; databasen har SHA-256 av den.
import { createHash, randomBytes } from "node:crypto";
import { Hono, type Context } from "hono";
import { z } from "zod";
import { krevMfa } from "./auth.js";
import { alle, en, somBruker } from "./db.js";

const NOKKEL = /^ak_[A-Za-z0-9_-]{43}$/;
export const lagNokkel = () => `ak_${randomBytes(32).toString("base64url")}`;
export const erNokkel = (s: string) => NOKKEL.test(s);
export const hashNokkel = (nokkel: string) => createHash("sha256").update(nokkel).digest();

const nokkelSkjema = z.object({
  navn: z.string().trim().min(1, "Skriv hvilket system nøkkelen er til").max(100, "Navnet kan ha høyst 100 tegn"),
});

// For organisasjonen (monteres under /api/org/:org/api-nokler).
export function nokkelRuter() {
  const app = new Hono();
  const org = (c: Context) => z.string().uuid().parse(c.req.param("org"));

  app.get("/", async (c) =>
    c.json(
      await somBruker(c.get("bruker").id, async (db) => {
        await db.query("select faktura.krev($1, 'admin')", [org(c)]);
        return alle(
          db,
          "select id, navn, starter_med, opprettet, sist_brukt from faktura.api_nokler where org_id = $1 and trukket_at is null order by opprettet desc",
          [org(c)],
        );
      }),
    ),
  );

  app.post("/", async (c) => {
    krevMfa(c);
    const { navn } = nokkelSkjema.parse(await c.req.json().catch(() => ({})));
    const nokkel = lagNokkel();
    const id = await somBruker(c.get("bruker").id, async (db) =>
      (await en<{ id: string }>(db, "select faktura.lag_api_nokkel($1, $2, $3, $4) as id", [org(c), navn, nokkel.slice(0, 8), hashNokkel(nokkel)]))!.id,
    );
    c.header("cache-control", "no-store");
    return c.json({ id, navn, nokkel }, 201);
  });

  app.post("/:id/trekk", async (c) => {
    const id = z.string().uuid().parse(c.req.param("id"));
    await somBruker(c.get("bruker").id, (db) => db.query("select faktura.trekk_api_nokkel($1, $2)", [org(c), id]));
    return c.json({ ok: true });
  });

  return app;
}
