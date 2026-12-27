import { describe, expect, it, beforeAll } from "vitest";
import { config } from "../src/config.js";
import { lagApi } from "../src/api.js";
import { lesState, settGoogleFetch, settKryptering, signerState, slettFraDisk, synkOrganisasjon } from "../src/googleDisk.js";
import { pdfFilnavn } from "../src/dokument.js";
import { settLokalOppgavekjorer, type Oppgave } from "../src/tjenester.js";

const c = config as any;

describe("Google Disk – state", () => {
  beforeAll(() => {
    c.googleClientId = "klient";
    c.googleClientSecret = "hemmelig";
  });
  it("signert state kan leses, men ikke forfalskes eller brukes etter utløp", () => {
    const s = signerState({ bruker: "b1" });
    expect(lesState(s)).toEqual({ bruker: "b1", adresse: config.appUrl });
    const falsk = Buffer.from(JSON.stringify({ bruker: "annen", exp: Date.now() + 60000 })).toString("base64url");
    expect(() => lesState(`${falsk}.${s.split(".")[1]}`)).toThrow();
    expect(() => lesState(`${s.split(".")[0]}.feil`)).toThrow();
    expect(() => lesState(s, Date.now() + 11 * 60_000)).toThrow();
    // Organisasjonen som skal til kontoen, følger med.
    expect(lesState(signerState({ bruker: "b1", org: "o1" }))).toEqual({ bruker: "b1", adresse: config.appUrl, org: "o1" });
  });
});

describe.skipIf(!process.env.DATABASE_URL)("Google Disk – kontoene og organisasjonene", () => {
  const app = lagApi();
  const token = "Bearer test:uid-disk:disk@server.test:mfa";
  const annen = "Bearer test:uid-disk2:disk2@server.test:mfa";
  const ko: Oppgave[] = [];
  // Google-kontoen brukeren velger hos Google (e-postadressen i id_token).
  let googleKonto = "privat@gmail.com";
  const idToken = () => `x.${Buffer.from(JSON.stringify({ email: googleKonto })).toString("base64url")}.y`;
  const kobleTil = async (t: string, valg?: unknown) => {
    const url = new URL((await kall("POST", "/api/disk/start", t, valg)).data.url);
    const cb = await app.request(`/api/offentlig/google/callback?code=abc&state=${encodeURIComponent(url.searchParams.get("state")!)}`);
    return { url, til: cb.headers.get("location") ?? "" };
  };

  const kall = async (m: string, sti: string, t: string, k?: unknown) => {
    const r = await app.request(sti, { method: m, headers: { authorization: t, "content-type": "application/json" }, body: k === undefined ? undefined : JSON.stringify(k) });
    return { status: r.status, data: r.status === 204 ? null : ((await r.json()) as any) };
  };

  beforeAll(() => {
    c.googleClientId = "klient";
    c.googleClientSecret = "hemmelig";
    settKryptering(async (t) => Buffer.from(`kryptert:${t}`), async (b) => b.toString().replace("kryptert:", ""));
    settLokalOppgavekjorer(async (o) => {
      ko.push(o);
    });
    settGoogleFetch((async (url: string | URL | Request) => {
      const u = String(url);
      if (u.includes("oauth2.googleapis.com/token")) return Response.json({ access_token: "at", refresh_token: "rt", id_token: idToken() });
      if (u.includes("/drive/v3/files")) return Response.json({ id: "rotmappe-1" });
      return new Response("{}", { status: 404 });
    }) as typeof fetch);
  });

  it("kobler Google-kontoer og gir hver organisasjon sin konto og mappe", async () => {
    const org1 = (await kall("POST", "/api/organisasjoner", token, { navn: "Disk AS", orgnr: "811000345" })).data.id;
    const org2 = (await kall("POST", "/api/organisasjoner", token, { navn: "Annen AS", orgnr: "811000353" })).data.id;
    const fremmed = (await kall("POST", "/api/organisasjoner", annen, { navn: "Fremmed AS", orgnr: "811000361" })).data.id;

    expect((await kall("PUT", `/api/disk/organisasjoner/${org1}`, token, { aktiv: true })).status).toBe(409); // ikke koblet ennå
    expect((await kall("POST", "/api/disk/start", token, { org: fremmed })).status).toBe(403);

    // Den første kontoen får organisasjonene brukeren er medlem av.
    const forste = await kobleTil(token);
    expect(forste.url.searchParams.get("scope")).toContain("https://www.googleapis.com/auth/drive.file");
    expect(forste.til).toContain("disk=ok");
    let status = (await kall("GET", "/api/disk", token)).data;
    expect(status.kontoer).toMatchObject([{ google_epost: "privat@gmail.com", status: "aktiv" }]);
    const privat = status.kontoer[0].id;
    expect(status.organisasjoner.filter((o: any) => o.aktiv).map((o: any) => o.id).sort()).toEqual([org1, org2].sort());
    expect(status.organisasjoner.find((o: any) => o.id === org1)).toMatchObject({ konto: privat, mappe: null, feil: null });
    // Eldre fakturaer synkes for hver organisasjon.
    expect(ko.filter((o) => o.type === "disk-synk")).toHaveLength(2);

    expect((await kall("PUT", `/api/disk/organisasjoner/${org2}`, token, { aktiv: false })).data.aktiv).toBe(false);
    expect((await kall("PUT", `/api/disk/organisasjoner/${fremmed}`, token, { aktiv: true })).status).toBe(403);

    // Egen mappe for én organisasjon (Google Picker).
    c.googlePickerNokkel = "nokkel";
    c.googleProsjektnummer = "123";
    expect((await kall("GET", "/api/disk", token)).data.velger).toEqual({ klientId: "klient", nokkel: "nokkel", appId: "123" });
    expect((await kall("PUT", `/api/disk/organisasjoner/${org1}/mappe`, token, { id: "../../ugyldig", navn: "x" })).status).toBe(400);
    expect((await kall("PUT", `/api/disk/organisasjoner/${org1}/mappe`, annen, { id: "mappe-fra-picker1", navn: "Regnskap" })).status).toBe(409);
    ko.length = 0;
    expect((await kall("PUT", `/api/disk/organisasjoner/${org1}/mappe`, token, { id: "mappe-fra-picker1", navn: "Regnskap" })).data).toEqual({ mappe: "Regnskap" });
    status = (await kall("GET", "/api/disk", token)).data;
    expect(status.organisasjoner.find((o: any) => o.id === org1)).toMatchObject({ mappe: "Regnskap" });
    expect(status.organisasjoner.find((o: any) => o.id === org2)).toMatchObject({ mappe: null, aktiv: false });
    // Fakturaene kopieres på nytt til den nye mappen; den som er slått av, kopieres ikke.
    expect(ko).toEqual([expect.objectContaining({ type: "disk-synk", org_id: org1 })]);
    ko.length = 0;
    expect((await kall("PUT", `/api/disk/organisasjoner/${org2}/mappe`, token, { id: "mappe-fra-picker2", navn: "Annen" })).status).toBe(200);
    expect(ko).toEqual([]);

    // En jobbkonto for den andre organisasjonen, rett fra organisasjonen.
    googleKonto = "kari@jobb.no";
    expect((await kobleTil(token, { org: org2 })).til).toContain("disk=ok");
    status = (await kall("GET", "/api/disk", token)).data;
    expect(status.kontoer.map((k: any) => k.google_epost)).toEqual(["privat@gmail.com", "kari@jobb.no"]);
    const jobb = status.kontoer[1].id;
    // Slått på igjen, på jobbkontoen, i standardmappen der (mappen i den private kontoen gjelder ikke).
    expect(status.organisasjoner.find((o: any) => o.id === org2)).toMatchObject({ aktiv: true, konto: jobb, mappe: null });
    expect(status.organisasjoner.find((o: any) => o.id === org1)).toMatchObject({ aktiv: true, konto: privat, mappe: "Regnskap" });
    expect(ko.at(-1)).toMatchObject({ type: "disk-synk", org_id: org2 });

    // Samme konto koblet til på nytt: ingen ny konto, og Google foreslår kontoen.
    googleKonto = "Privat@Gmail.com";
    const igjen = await kobleTil(token, { konto: privat });
    expect(igjen.url.searchParams.get("login_hint")).toBe("privat@gmail.com");
    expect(igjen.til).toContain("disk=ok");
    expect((await kall("GET", "/api/disk", token)).data.kontoer).toHaveLength(2);
    // En konto til uten organisasjon: velges for organisasjonene i appen.
    googleKonto = "tredje@gmail.com";
    expect((await kobleTil(token)).til).toContain("disk=konto");
    const tredje = (await kall("GET", "/api/disk", token)).data.kontoer[2].id;

    // Flytt organisasjonen til en annen konto: standardmappen der.
    expect((await kall("PUT", `/api/disk/organisasjoner/${org1}`, token, { aktiv: true, konto: tredje })).data).toEqual({ aktiv: true, konto: tredje });
    expect((await kall("GET", "/api/disk", token)).data.organisasjoner.find((o: any) => o.id === org1)).toMatchObject({ konto: tredje, mappe: null });
    expect((await kall("PUT", `/api/disk/organisasjoner/${org1}`, token, { aktiv: true, konto: crypto.randomUUID() })).status).toBe(404);
    expect((await kall("POST", "/api/disk/start", token, { konto: crypto.randomUUID() })).status).toBe(404);

    // Den andre brukeren ser ingen av kontoene og kan ikke koble dem fra.
    expect((await kall("GET", "/api/disk", annen)).data.kontoer).toEqual([]);
    expect((await kall("DELETE", `/api/disk/kontoer/${jobb}`, annen)).status).toBe(404);

    // Kobles jobbkontoen fra, slutter organisasjonen på den å kopieres; de andre fortsetter.
    expect((await kall("DELETE", `/api/disk/kontoer/${jobb}`, token)).status).toBe(204);
    status = (await kall("GET", "/api/disk", token)).data;
    expect(status.kontoer.map((k: any) => k.google_epost)).toEqual(["privat@gmail.com", "tredje@gmail.com"]);
    expect(status.organisasjoner.find((o: any) => o.id === org2)).toMatchObject({ aktiv: false, konto: null });
    expect(status.organisasjoner.find((o: any) => o.id === org1)).toMatchObject({ aktiv: true, konto: tredje });

    expect((await kall("DELETE", "/api/disk", token)).status).toBe(204);
    expect((await kall("GET", "/api/disk", token)).data.kontoer).toEqual([]);
    expect((await kall("DELETE", "/api/disk", token)).status).toBe(404);
    googleKonto = "privat@gmail.com";
  });

  it("legger fakturaene rett i mappen brukeren valgte", async () => {
    const t = "Bearer test:uid-disk3:disk3@server.test:mfa";
    const opplastet: any[] = [];
    const lagtIPapirkurv: string[] = [];
    let funnet = false;
    settGoogleFetch((async (url: string | URL | Request, init?: RequestInit) => {
      const u = String(url);
      if (u.includes("oauth2.googleapis.com/token")) return Response.json({ access_token: "at", refresh_token: "rt", id_token: idToken() });
      if (u.includes("/upload/drive/v3/files")) {
        const kropp = Buffer.from(init!.body as Uint8Array).toString("latin1");
        opplastet.push(JSON.parse(kropp.split("\r\n")[3]));
        return Response.json({ id: "fil" });
      }
      if (init?.method === "PATCH") {
        lagtIPapirkurv.push(u.split("/files/")[1].split("?")[0]);
        return Response.json({ id: "fil" });
      }
      if (u.includes("/drive/v3/files?") && (init?.method ?? "GET") === "GET") return Response.json({ files: funnet ? [{ id: "fil" }] : [] });
      if (u.includes("/drive/v3/files")) return Response.json({ id: "ny-mappe" });
      return new Response("{}", { status: 404 });
    }) as typeof fetch);

    const org = (await kall("POST", "/api/organisasjoner", t, { navn: "Flat AS", orgnr: "811000388" })).data.id;
    await kall("PATCH", `/api/org/${org}`, t, { kontonr: "86011117947", epost: "post@flat.no" });
    const kunde = (await kall("POST", `/api/org/${org}/kunder`, t, { navn: "Kunde", epost: "k@kunde.no" })).data.id;
    const f = await kall("POST", `/api/org/${org}/fakturaer`, t, {
      kunde_id: kunde,
      linjer: [{ beskrivelse: "Arbeid", antall: 1, enhet: "stk", enhetspris: 100, mva_sats: 25 }],
    });
    expect((await kall("POST", `/api/org/${org}/fakturaer/${f.data.id}/utsted`, t, { send_epost: false })).status).toBe(200);

    await kobleTil(t);
    expect((await kall("PUT", `/api/disk/organisasjoner/${org}/mappe`, t, { id: "valgt-mappe-123", navn: "Regnskap" })).status).toBe(200);

    const brukerId = (await kall("GET", "/api/meg", t)).data.bruker.id;
    await synkOrganisasjon(brukerId, org, async () => ({ data: new Uint8Array([1]) }), pdfFilnavn);
    expect(opplastet).toEqual([{ name: "Faktura-1.pdf", parents: ["valgt-mappe-123"], appProperties: { faktura_id: f.data.id } }]);

    // Allerede kopiert: ingen ny opplasting.
    funnet = true;
    await synkOrganisasjon(brukerId, org, async () => ({ data: new Uint8Array([1]) }), pdfFilnavn);
    expect(opplastet).toHaveLength(1);

    // Slettet testfaktura: kopien legges i papirkurven.
    const s = await kall("POST", `/api/org/${org}/fakturaer/${f.data.id}/slett`, t, { grunn: "Testfaktura" });
    expect(s.status).toBe(200);
    await slettFraDisk(org, s.data.slettet, pdfFilnavn);
    expect(lagtIPapirkurv).toEqual(["fil"]);
  });

  it("en mappe som ikke virker, stopper bare organisasjonen; en tilgang som er borte, stopper kontoen", async () => {
    const t = "Bearer test:uid-disk4:disk4@server.test:mfa";
    const opplastet: any[] = [];
    let tilgangBorte = false;
    let klientFeil = false;
    let grense = false;
    settGoogleFetch((async (url: string | URL | Request, init?: RequestInit) => {
      const u = decodeURIComponent(String(url));
      if (u.includes("oauth2.googleapis.com/token")) {
        if (tilgangBorte) return Response.json({ error: "invalid_grant", error_description: "Token has been expired or revoked." }, { status: 400 });
        if (klientFeil) return Response.json({ error: "invalid_client", error_description: "Unauthorized" }, { status: 401 });
      }
      if (grense && u.includes("/drive/v3/files")) {
        return Response.json({ error: { message: "User Rate Limit Exceeded", errors: [{ reason: "userRateLimitExceeded" }] } }, { status: 403 });
      }
      if (u.includes("oauth2.googleapis.com/token")) {
        return Response.json({ access_token: "at", refresh_token: "rt", id_token: idToken() });
      }
      if (u.includes("mappe-borte")) return Response.json({ error: { message: "File not found: mappe-borte." } }, { status: 404 });
      if (u.includes("/upload/drive/v3/files")) {
        opplastet.push(JSON.parse(Buffer.from(init!.body as Uint8Array).toString("latin1").split("\r\n")[3]));
        return Response.json({ id: "fil" });
      }
      if (u.includes("/drive/v3/files?") && (init?.method ?? "GET") === "GET") return Response.json({ files: [] });
      if (u.includes("/drive/v3/files")) return Response.json({ id: `mappe-${Math.random().toString(36).slice(2, 8)}` });
      return new Response("{}", { status: 404 });
    }) as typeof fetch);

    const lagOrg = async (navn: string, orgnr: string) => {
      const org = (await kall("POST", "/api/organisasjoner", t, { navn, orgnr })).data.id;
      await kall("PATCH", `/api/org/${org}`, t, { kontonr: "86011117947", epost: "post@eksempel.no" });
      const kunde = (await kall("POST", `/api/org/${org}/kunder`, t, { navn: "Kunde", epost: "k@kunde.no" })).data.id;
      const f = await kall("POST", `/api/org/${org}/fakturaer`, t, {
        kunde_id: kunde,
        linjer: [{ beskrivelse: "Arbeid", antall: 1, enhet: "stk", enhetspris: 100, mva_sats: 25 }],
      });
      expect((await kall("POST", `/api/org/${org}/fakturaer/${f.data.id}/utsted`, t, { send_epost: false })).status).toBe(200);
      return org;
    };
    const orgA = await lagOrg("Mappe Borte AS", "811000396");
    const orgB = await lagOrg("Standard AS", "811000418");
    await kobleTil(t);
    await kall("PUT", `/api/disk/organisasjoner/${orgA}/mappe`, t, { id: "mappe-borte-123", navn: "Slettet mappe" });
    const brukerId = (await kall("GET", "/api/meg", t)).data.bruker.id;
    const pdf = async () => ({ data: new Uint8Array([1]) });

    await synkOrganisasjon(brukerId, orgA, pdf, pdfFilnavn);
    await synkOrganisasjon(brukerId, orgB, pdf, pdfFilnavn);
    let status = (await kall("GET", "/api/disk", t)).data;
    expect(status.organisasjoner.find((o: any) => o.id === orgA).feil).toMatch(/^Finner ikke mappen i Google Disk/);
    expect(status.organisasjoner.find((o: any) => o.id === orgB).feil).toBeNull();
    expect(status.kontoer[0]).toMatchObject({ status: "aktiv", siste_feil: null });
    // Den andre organisasjonen ble kopiert til «Admin Konsoll/Standard AS/<år>».
    expect(opplastet).toHaveLength(1);
    expect(opplastet[0].name).toBe("Faktura-1.pdf");

    // Standardmappen i stedet: feilen er borte, og fakturaene kopieres.
    expect((await kall("PUT", `/api/disk/organisasjoner/${orgA}/mappe`, t, { standard: true })).data).toEqual({ mappe: null });
    expect((await kall("GET", "/api/disk", t)).data.organisasjoner.find((o: any) => o.id === orgA)).toMatchObject({ feil: null, mappe: null });
    await synkOrganisasjon(brukerId, orgA, pdf, pdfFilnavn);
    expect(opplastet).toHaveLength(2);

    // Grensen for antall kall hos Google: prøves igjen, ingen feil merkes.
    grense = true;
    await expect(synkOrganisasjon(brukerId, orgB, pdf, pdfFilnavn)).rejects.toThrow(/Rate Limit/);
    grense = false;
    // Feil med plattformens OAuth-klient: gjelder alle, merkes ikke på kontoen, prøves igjen.
    klientFeil = true;
    await expect(synkOrganisasjon(brukerId, orgB, pdf, pdfFilnavn)).rejects.toThrow(/invalid_client/);
    klientFeil = false;
    status = (await kall("GET", "/api/disk", t)).data;
    expect(status.kontoer[0].status).toBe("aktiv");
    expect(status.organisasjoner.find((o: any) => o.id === orgB).feil).toBeNull();

    // Tilgangen trukket tilbake hos Google: kontoen får feil og må kobles til på nytt.
    tilgangBorte = true;
    await synkOrganisasjon(brukerId, orgB, pdf, pdfFilnavn);
    status = (await kall("GET", "/api/disk", t)).data;
    expect(status.kontoer[0].status).toBe("feil");
    expect(status.kontoer[0].siste_feil).toContain("invalid_grant");
    tilgangBorte = false;
    await kobleTil(t, { konto: status.kontoer[0].id });
    expect((await kall("GET", "/api/disk", t)).data.kontoer[0]).toMatchObject({ status: "aktiv", siste_feil: null });
  });

  it("forfalsket state avvises", async () => {
    expect((await app.request(`/api/offentlig/google/callback?code=abc&state=falsk.state`)).status).toBe(400);
  });
});
