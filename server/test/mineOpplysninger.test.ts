// Brukeren laster ned opplysningene om kontoen sin (GET /api/meg/opplysninger,
// 0135_mine_opplysninger.sql): en JSON-fil som lastes ned, ikke mellomlagres, har bare brukerens
// egne opplysninger, og kan lastes ned også mens kontoen venter på godkjenning.
import { describe, expect, it } from "vitest";
import { lagApi } from "../src/api.js";

describe.skipIf(!process.env.DATABASE_URL)("last ned opplysningene mine", () => {
  const app = lagApi();
  const eva = "Bearer test:uid-mo-eva:mo-eva@server.test:mfa:Eva%20Eier";
  const vera = "Bearer test:uid-mo-vera:mo-vera@server.test:mfa:Vera%20Venter:venter";

  const hent = (hvem?: string) => app.request("/api/meg/opplysninger", { headers: hvem ? { authorization: hvem } : {} });

  it("kommer som en fil med kontoen, organisasjonene og avtalene", async () => {
    const org = await app.request("/api/organisasjoner", {
      method: "POST",
      headers: { authorization: eva, "content-type": "application/json" },
      body: JSON.stringify({ navn: "Mine Opplysninger AS", orgnr: "315000025" }),
    });
    expect(org.status).toBe(201);
    const r = await hent(eva);
    expect(r.status).toBe(200);
    expect(r.headers.get("content-type")).toBe("application/octet-stream");
    expect(r.headers.get("content-disposition")).toMatch(/^attachment; filename="admin-konsoll-opplysningene-mine-\d{4}-\d{2}-\d{2}\.json"$/);
    expect(r.headers.get("cache-control")).toBe("no-store");
    const d = JSON.parse(await r.text());
    expect(d.konto).toMatchObject({ epost: "mo-eva@server.test", navn: "Eva Eier", status: "godkjent" });
    expect(d.organisasjoner).toEqual([expect.objectContaining({ navn: "Mine Opplysninger AS", orgnr: "315000025", rolle: "eier" })]);
    expect(d.om).toContain("MedInnova AS");
  });

  it("også mens kontoen venter på godkjenning, og bare med brukerens egne opplysninger", async () => {
    const r = await hent(vera);
    expect(r.status).toBe(200);
    const tekst = await r.text();
    const d = JSON.parse(tekst);
    expect(d.konto).toMatchObject({ epost: "mo-vera@server.test", status: "venter" });
    expect(d.organisasjoner).toEqual([]);
    expect(tekst).not.toContain("mo-eva");
  });

  it("krever innlogging", async () => {
    expect((await hent()).status).toBe(401);
  });
});
