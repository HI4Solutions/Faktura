// Kontogodkjenning: en ny konto kommer ikke inn før plattformadministratoren har godkjent den.
// Den nye brukeren velger modulene sine (Faktura, Personal, Lønn, Regnskap) ved registreringen, og
// administratorene får e-post med modulene når e-posten er bekreftet, navnet skrevet inn og
// modulene valgt. De godkjenner med modulene (eller andre), og brukeren får e-post om utfallet.
// Organisasjonene brukeren lager etterpå, får bare funksjonene i modulene. En invitasjon fra en
// organisasjon godkjenner kontoen, og mens den venter, får administratorene ingen e-post om kontoen.
import { beforeAll, describe, expect, it } from "vitest";
import { lagApi } from "../src/api.js";
import { config } from "../src/config.js";
import { settLokalOppgavekjorer, type Oppgave } from "../src/tjenester.js";
import { settBrreg } from "../src/verifisering.js";
import type { Enhet } from "../src/brreg.js";

describe.skipIf(!process.env.DATABASE_URL)("kontogodkjenning", () => {
  const app = lagApi();
  const ko: Oppgave[] = [];
  const admin = "Bearer test:uid-konto-admin:konto-admin@server.test:mfa";
  // Nye brukere som venter (tokenet har «venter»).
  const nina = "Bearer test:uid-konto-nina:nina.konto@server.test:mfa::venter";
  const per = "Bearer test:uid-konto-per:per.konto@server.test:mfa:Per%20Pedersen:venter";
  const ivar = "Bearer test:uid-konto-ivar:ivar.konto@server.test:mfa:Ivar%20Invitert:venter";
  // Rett fra registreringen: e-postadressen er ikke bekreftet ennå, og så er den det.
  const unni = "Bearer test:uid-konto-unni:unni.konto@server.test:mfa:Unni%20Ung:venter:ubekreftet";
  const unniBekreftet = "Bearer test:uid-konto-unni:unni.konto@server.test:mfa:Unni%20Ung:venter";
  const eier = "Bearer test:uid-konto-eier:eier.konto@server.test:mfa";
  // Registrerer seg som organisasjon og som person (0126_registrering.sql).
  const olga = "Bearer test:uid-konto-olga:olga.konto@server.test:mfa:Olga%20Org:venter";
  const pia = "Bearer test:uid-konto-pia:pia.konto@server.test:mfa:Pia%20Person:venter";
  const rune = "Bearer test:uid-konto-rune:rune.konto@server.test:mfa:Rune%20Register:venter";
  // Ber om en modul som er skjult her (KOMMER_SNART).
  const sven = "Bearer test:uid-konto-sven:sven.konto@server.test:mfa:Sven%20Snart:venter";
  // Registrerer seg der e-postvarslene er av (testflaten, EPOSTVARSLER=0).
  const tea = "Bearer test:uid-konto-tea:tea.konto@server.test:mfa:Tea%20Testflate:venter";
  // Invitert før hun lager kontoen (0146_invitasjon_godkjenner.sql): først rett fra registreringen,
  // så med adressen bekreftet. Otto har en annen adresse.
  const kariUbekreftet = "Bearer test:uid-konto-kari:kari.konto@server.test:mfa:Kari%20Invitert:venter:ubekreftet";
  const kari = "Bearer test:uid-konto-kari:kari.konto@server.test:mfa:Kari%20Invitert:venter";
  const otto = "Bearer test:uid-konto-otto:otto.konto@server.test:mfa:Otto%20Annen:venter";

  const kall = async (m: string, sti: string, hvem: string | null, k?: unknown) => {
    const r = await app.request(sti, {
      method: m,
      headers: { ...(hvem ? { authorization: hvem } : {}), "content-type": "application/json" },
      body: k === undefined ? undefined : JSON.stringify(k),
    });
    return { status: r.status, data: (await r.json().catch(() => null)) as any, headers: r.headers };
  };
  // Enhetsregisteret: ett foretak; de andre numrene finnes ikke.
  const brregTest = async (nr: string): Promise<Enhet> => {
    if (nr !== "315000300") throw Object.assign(new Error("Fant ikke organisasjonsnummeret i Enhetsregisteret"), { status: 404 });
    return { orgnr: nr, navn: "Registrering Test AS", adresse: "Testveien 1", postnr: "0150", poststed: "OSLO" } as Enhet;
  };
  const eposter = (til: string) => ko.filter((o): o is Extract<Oppgave, { type: "epost" }> => o.type === "epost" && o.til.includes(til));
  const tilAdmin = (om: string) => eposter("konto-admin@server.test").filter((e) => e.tekst.includes(om));

  beforeAll(() => {
    settLokalOppgavekjorer(async (o) => {
      ko.push(o);
    });
    config.adminEposter.push("konto-admin@server.test");
    settBrreg(brregTest);
  });

  it("modulene kan hentes uten innlogging", async () => {
    const r = await kall("GET", "/api/offentlig/moduler", null);
    expect(r.status).toBe(200);
    expect(r.data.map((m: any) => m.kode)).toEqual(["faktura", "personal", "lonn", "regnskap"]);
    expect(r.data[1]).toMatchObject({ navn: "Personal", beskrivelse: expect.stringContaining("vaktplan") });
    expect(r.data[2]).toMatchObject({ navn: "Lønn", krever: "personal" });
    expect(r.headers.get("cache-control")).toContain("max-age");
  });

  it("en modul som ikke er lansert her (KOMMER_SNART), er skjult: ikke i lista eller administrasjonen, og ingen kan velge den", async () => {
    const for_ = [...config.skjulteModuler];
    config.skjulteModuler.splice(0, config.skjulteModuler.length, "regnskap");
    try {
      const moduler = (await kall("GET", "/api/offentlig/moduler", null)).data;
      expect(moduler.map((m: any) => m.kode)).toEqual(["faktura", "personal", "lonn"]);
      const r = await kall("PATCH", "/api/meg", sven, { moduler: ["faktura", "regnskap"] });
      expect(r.status).toBe(400);
      expect(r.data.error).toBe("Ukjent modul");
      expect((await kall("GET", "/api/meg", sven)).data.bruker.moduler).toEqual([]);
      expect(tilAdmin("sven.konto@server.test")).toHaveLength(0);
      expect((await kall("PATCH", "/api/meg", sven, { moduler: ["faktura"] })).data).toMatchObject({ moduler: ["faktura"] });
      expect(tilAdmin("sven.konto@server.test").map((x) => x.tekst)).toEqual([expect.stringContaining("Moduler: Faktura")]);
      // Plattformadministratoren kan heller ikke gi den, og ser den ikke i funksjonene.
      const id = (await kall("GET", "/api/admin/kontoer", admin)).data.find((v: any) => v.epost === "sven.konto@server.test").id;
      const nei = await kall("POST", `/api/admin/brukere/${id}/godkjenning`, admin, { godkjent: true, moduler: ["faktura", "regnskap"] });
      expect(nei.status).toBe(400);
      expect(nei.data.error).toBe("Ukjent modul");
      const f = (await kall("GET", "/api/admin/funksjoner", admin)).data;
      expect(f.moduler.map((m: any) => m.kode)).toEqual(["faktura", "personal", "lonn"]);
      expect(f.funksjoner.map((x: any) => x.kode)).not.toContain("regnskap");
      expect(f.funksjoner.map((x: any) => x.kode)).toContain("lonn");
      expect(f.organisasjoner.length).toBeGreaterThan(0);
      expect(f.organisasjoner.some((o: any) => o.aktive.includes("regnskap"))).toBe(false);
      const o = (await kall("GET", "/api/admin/organisasjoner", admin)).data[0];
      const detaljer = (await kall("GET", `/api/admin/organisasjoner/${o.id}`, admin)).data;
      expect(detaljer.funksjoner.map((x: any) => x.kode)).not.toContain("regnskap");
      expect(detaljer.funksjoner.map((x: any) => x.kode)).toContain("faktura");
      const g = await kall("POST", `/api/admin/brukere/${id}/godkjenning`, admin, { godkjent: true, moduler: ["faktura"] });
      expect(g.data).toMatchObject({ status: "godkjent", moduler: ["Faktura"] });
    } finally {
      config.skjulteModuler.splice(0, config.skjulteModuler.length, ...for_);
    }
  });

  it("en ny konto venter, ser ingen organisasjoner og slipper ikke inn i resten", async () => {
    const meg = (await kall("GET", "/api/meg", nina)).data;
    expect(meg.bruker).toMatchObject({ epost: "nina.konto@server.test", status: "venter", moduler: [] });
    expect(meg.organisasjoner).toEqual([]);
    const r = await kall("POST", "/api/organisasjoner", nina, { navn: "Ninas firma AS", orgnr: "811000469" });
    expect(r.status).toBe(403);
    expect(r.data.error).toBe("Kontoen venter på godkjenning fra Admin Konsoll");
    expect((await kall("GET", "/api/kpi", nina)).status).toBe(403);
    expect(tilAdmin("nina.konto@server.test")).toHaveLength(0);
  });

  it("administratorene får e-post med modulene én gang når navn og moduler er på plass", async () => {
    // Navnet alene er ikke nok.
    expect((await kall("PATCH", "/api/meg", nina, { navn: "Nina Nilsen" })).data).toMatchObject({ navn: "Nina Nilsen", status: "venter", moduler: [] });
    expect(tilAdmin("nina.konto@server.test")).toHaveLength(0);
    // Modulene må finnes, og minst én.
    expect((await kall("PATCH", "/api/meg", nina, { moduler: [] })).status).toBe(400);
    expect((await kall("PATCH", "/api/meg", nina, { moduler: ["finnes_ikke"] })).data.error).toBe("Ukjent modul");
    expect((await kall("PATCH", "/api/meg", nina, {})).status).toBe(400);
    expect((await kall("PATCH", "/api/meg", nina, { moduler: ["personal", "faktura"] })).data).toMatchObject({ moduler: ["faktura", "personal"] });
    await kall("GET", "/api/meg", nina);
    const e = tilAdmin("nina.konto@server.test");
    expect(e).toHaveLength(1);
    expect(e[0]!.emne).toBe("Ny konto venter på godkjenning: Nina Nilsen");
    expect(e[0]!.tekst).toContain("Moduler: Faktura og Personal");
    expect(e[0]!.tekst).toContain(`Godkjenn eller avvis den på ${config.appUrl}/admin`);
    // Med navnet fra innloggingen går e-posten når modulene er valgt.
    await kall("GET", "/api/meg", per);
    expect(tilAdmin("per.konto@server.test")).toHaveLength(0);
    // Lønn bygger på Personal, som kommer med.
    await kall("PATCH", "/api/meg", per, { moduler: ["lonn"] });
    expect(tilAdmin("per.konto@server.test").map((x) => x.tekst)).toEqual([expect.stringContaining("Moduler: Personal og Lønn")]);
  });

  it("testflaten (e-postvarslene av) sender ikke forespørselen til administratorene", async () => {
    config.epostvarsler = false;
    try {
      expect((await kall("PATCH", "/api/meg", tea, { moduler: ["faktura"] })).data).toMatchObject({ navn: "Tea Testflate", status: "venter" });
      await kall("GET", "/api/meg", tea);
      expect(tilAdmin("tea.konto@server.test")).toHaveLength(0);
    } finally {
      config.epostvarsler = true;
    }
    // Kontoen venter som før, og forespørselen går når varslene er på.
    await kall("GET", "/api/meg", tea);
    expect(tilAdmin("tea.konto@server.test").map((x) => x.emne)).toEqual(["Ny konto venter på godkjenning: Tea Testflate"]);
  });

  it("modulene lagres rett fra registreringen, og forespørselen går når e-postadressen er bekreftet", async () => {
    expect((await kall("POST", "/api/organisasjoner", unni, { navn: "Unnis firma AS", orgnr: "811000477" })).data.error).toBe("Bekreft e-postadressen din først");
    expect((await kall("PATCH", "/api/meg", unni, { navn: "Unni Ung", moduler: ["faktura"] })).data).toMatchObject({ moduler: ["faktura"] });
    expect(tilAdmin("unni.konto@server.test")).toHaveLength(0);
    await kall("GET", "/api/meg", unniBekreftet);
    expect(tilAdmin("unni.konto@server.test").map((x) => x.tekst)).toEqual([expect.stringContaining("Moduler: Faktura")]);
  });

  it("den nye brukeren registrerer seg som organisasjon med organisasjonsnummeret, eller som person", async () => {
    // Organisasjon krever et gyldig organisasjonsnummer.
    expect((await kall("PATCH", "/api/meg", olga, { registrert_som: "organisasjon" })).data.error).toBe("Skriv inn organisasjonsnummeret");
    expect((await kall("PATCH", "/api/meg", olga, { registrert_som: "organisasjon", orgnr: "12345" })).data.error).toBe("Ugyldig organisasjonsnummer");
    expect((await kall("PATCH", "/api/meg", olga, { registrert_som: "organisasjon", orgnr: "315000301" })).data.error).toBe("Ugyldig organisasjonsnummer");
    expect((await kall("PATCH", "/api/meg", olga, { registrert_som: "firma", orgnr: "315000300" })).status).toBe(400);
    // Rett fra registreringen: navnet, modulene og organisasjonen (med mellomrom i nummeret), og
    // navnet i Enhetsregisteret slås opp.
    const r = await kall("PATCH", "/api/meg", olga, { navn: "Olga Org", moduler: ["faktura", "personal"], registrert_som: "organisasjon", orgnr: "315 000 300" });
    expect(r.data).toMatchObject({ navn: "Olga Org", registrert_som: "organisasjon", oppgitt_orgnr: "315000300", oppgitt_orgnavn: "Registrering Test AS" });
    expect((await kall("GET", "/api/meg", olga)).data.bruker).toMatchObject({ registrert_som: "organisasjon", oppgitt_orgnr: "315000300" });
    // Forespørselen til administratorene sier hvilken organisasjon det gjelder.
    const e = tilAdmin("olga.konto@server.test");
    expect(e).toHaveLength(1);
    expect(e[0]!.emne).toBe("Ny konto venter på godkjenning: Olga Org (Registrering Test AS)");
    expect(e[0]!.tekst).toContain("Registrert som organisasjon: Registrering Test AS, org.nr. 315 000 300\nModuler: Faktura og Personal");

    // Som person: uten organisasjonsnummer, også om appen sender et.
    expect(
      (await kall("PATCH", "/api/meg", pia, { navn: "Pia Person", moduler: ["faktura"], registrert_som: "person", orgnr: "315000300" })).data,
    ).toMatchObject({ registrert_som: "person", oppgitt_orgnr: null, oppgitt_orgnavn: null });
    expect(tilAdmin("pia.konto@server.test").map((x) => x.tekst)).toEqual([expect.stringContaining("Registrert som person (uten organisasjonsnummer)")]);
    expect(tilAdmin("pia.konto@server.test")[0]!.emne).toBe("Ny konto venter på godkjenning: Pia Person");

    // Finnes ikke nummeret i Enhetsregisteret (eller svarer det ikke), lagres det uten navn, og
    // administratorene får vite det. Valget kan endres mens kontoen venter.
    expect((await kall("PATCH", "/api/meg", rune, { registrert_som: "person" })).data).toMatchObject({ registrert_som: "person" });
    expect((await kall("PATCH", "/api/meg", rune, { moduler: ["faktura"], registrert_som: "organisasjon", orgnr: "315000319" })).data).toMatchObject({
      registrert_som: "organisasjon",
      oppgitt_orgnr: "315000319",
      oppgitt_orgnavn: null,
    });
    expect(tilAdmin("rune.konto@server.test")[0]!.tekst).toContain("Registrert som organisasjon: org.nr. 315 000 319 (navnet kunne ikke slås opp i Enhetsregisteret)");

    // Plattformadministratoren ser det blant kontoene som venter; en konto uten valg har null.
    const venter = (await kall("GET", "/api/admin/kontoer", admin)).data;
    expect(venter.find((v: any) => v.epost === "olga.konto@server.test")).toMatchObject({
      registrert_som: "organisasjon",
      oppgitt_orgnr: "315000300",
      oppgitt_orgnavn: "Registrering Test AS",
    });
    expect(venter.find((v: any) => v.epost === "pia.konto@server.test")).toMatchObject({ registrert_som: "person", oppgitt_orgnr: null });
    expect(venter.find((v: any) => v.epost === "nina.konto@server.test")).toMatchObject({ registrert_som: null });

    // Etter godkjenningen endres det ikke; organisasjonen er lagt inn for brukeren (under).
    const id = venter.find((v: any) => v.epost === "olga.konto@server.test").id;
    expect((await kall("POST", `/api/admin/brukere/${id}/godkjenning`, admin, { godkjent: true })).data).toMatchObject({
      status: "godkjent",
      godkjent_orgnr: "315000300",
      organisasjon: { navn: "Registrering Test AS", orgnr: "315000300" },
      organisasjon_merknad: null,
    });
    expect((await kall("PATCH", "/api/meg", olga, { registrert_som: "person" })).data.error).toBe("Kontoen er alt behandlet");
    expect((await kall("GET", "/api/meg", olga)).data.bruker).toMatchObject({ status: "godkjent", registrert_som: "organisasjon", oppgitt_orgnr: "315000300" });
  });

  it("én godkjenning: organisasjonen kontoen ble godkjent med, legges inn for brukeren, verifisert", async () => {
    // Forespørselen sa det, og e-posten til brukeren sier det samme.
    expect(tilAdmin("olga.konto@server.test")[0]!.tekst).toContain("Godkjenner du kontoen, legges organisasjonen inn for brukeren, ferdig verifisert");
    expect(tilAdmin("pia.konto@server.test")[0]!.tekst).not.toContain("verifisert");
    const e = eposter("olga.konto@server.test").at(-1)!;
    expect(e.emne).toBe("Kontoen din i Admin Konsoll er godkjent");
    expect(e.tekst).toContain("Registrering Test AS (org.nr. 315 000 300) er lagt inn for deg og er verifisert.");
    // Olga skriver ikke inn nummeret på nytt: hun er eier av organisasjonen, med navnet og adressen
    // fra Enhetsregisteret og modulene hun ba om, verifisert med en gang og uten grensene for nye
    // organisasjoner. Appen ber henne bare godta vilkårene.
    const meg = (await kall("GET", "/api/meg", olga)).data;
    expect(meg.organisasjoner).toHaveLength(1);
    const o = meg.organisasjoner[0];
    expect(o).toMatchObject({ navn: "Registrering Test AS", orgnr: "315000300", type: "foretak", verifisering: "verifisert", rolle: "eier", avtaler_godtatt: false });
    expect(o.moduler).toEqual(["faktura", "personal"]);
    expect(o.funksjoner).toContain("ansatte");
    const org = (await kall("GET", `/api/org/${o.id}`, olga)).data;
    expect(org).toMatchObject({
      adresse: "Testveien 1",
      postnr: "0150",
      poststed: "OSLO",
      verifisert_metode: "kontogodkjenning",
      maks_fakturaer_mnd: null,
      maks_belop_mnd: null,
    });
    expect((await kall("GET", `/api/org/${o.id}/verifisering`, olga)).data).toMatchObject({ verifisering: "verifisert", verifisert_metode: "kontogodkjenning" });
    expect((await kall("POST", `/api/org/${o.id}/avtaler`, olga, { vilkar: "1.1", databehandleravtale: "1.1" })).status).toBe(201);
    expect((await kall("GET", "/api/meg", olga)).data.organisasjoner[0]).toMatchObject({ id: o.id, avtaler_godtatt: true });
    // Plattformadministratoren ser hvordan den ble verifisert, og hvem den ble laget for.
    expect((await kall("GET", "/api/admin/organisasjoner", admin)).data.find((x: any) => x.id === o.id)).toMatchObject({
      verifisering: "verifisert",
      verifisert_metode: "kontogodkjenning",
    });
  });

  it("organisasjonen legges ikke inn på nytt når nummeret alt er verifisert, og uten adressen når registeret ikke svarer", async () => {
    const ny = async (hvem: string, navn: string, orgnr: string) => {
      expect((await kall("PATCH", "/api/meg", hvem, { navn, moduler: ["faktura"], registrert_som: "organisasjon", orgnr })).status).toBe(200);
      return (await kall("GET", "/api/admin/kontoer", admin)).data.find((v: any) => v.navn === navn).id as string;
    };
    // Det samme nummeret som Olga: hennes organisasjon er verifisert, så den nye må inviteres.
    const tone = "Bearer test:uid-konto-tone:tone.konto@server.test:mfa:Tone%20To:venter";
    const r = await kall("POST", `/api/admin/brukere/${await ny(tone, "Tone To", "315000300")}/godkjenning`, admin, { godkjent: true });
    expect(r.data).toMatchObject({ status: "godkjent", organisasjon: null, organisasjon_merknad: expect.stringContaining("er alt verifisert i Admin Konsoll") });
    expect(eposter("tone.konto@server.test").at(-1)!.tekst).toContain("Organisasjonsnummeret 315 000 300 er alt i bruk i Admin Konsoll.");
    expect((await kall("GET", "/api/meg", tone)).data.organisasjoner).toEqual([]);

    // Enhetsregisteret svarer ved registreringen, men ikke ved godkjenningen: navnet fra
    // registreringen, uten adressen, og administratoren får vite det.
    const brreg = (nr: string) => ({ orgnr: nr, navn: "Registeret Borte AS", adresse: "Borteveien 2", postnr: "5003", poststed: "BERGEN" }) as Enhet;
    settBrreg(async (nr) => brreg(nr));
    const trond = "Bearer test:uid-konto-trond:trond.konto@server.test:mfa:Trond%20Tre:venter";
    const id = await ny(trond, "Trond Tre", "315000327");
    settBrreg(async () => {
      throw Object.assign(new Error("Enhetsregisteret svarer ikke"), { status: 502 });
    });
    try {
      const g = await kall("POST", `/api/admin/brukere/${id}/godkjenning`, admin, { godkjent: true });
      expect(g.data).toMatchObject({ organisasjon: { navn: "Registeret Borte AS", orgnr: "315000327" }, organisasjon_merknad: expect.stringContaining("adressen mangler") });
      const org = (await kall("GET", `/api/org/${g.data.organisasjon.id}`, trond)).data;
      expect(org).toMatchObject({ navn: "Registeret Borte AS", adresse: null, postnr: null, verifisering: "verifisert", mva_registrert: false });
    } finally {
      settBrreg(brregTest);
    }

    // Et foretak som er konkurs, legges ikke inn.
    settBrreg(async (nr) => ({ ...brreg(nr), navn: "Konkurs AS", konkurs: true }));
    try {
      const una = "Bearer test:uid-konto-una:una.konto@server.test:mfa:Una%20Fire:venter";
      const g = await kall("POST", `/api/admin/brukere/${await ny(una, "Una Fire", "315000335")}/godkjenning`, admin, { godkjent: true });
      // Nummeret godkjennes heller ikke: lager brukeren organisasjonen selv, gjelder den vanlige
      // verifiseringen, som ikke godtar et foretak som er konkurs.
      expect(g.data).toMatchObject({ status: "godkjent", godkjent_orgnr: null, organisasjon: null, organisasjon_merknad: expect.stringContaining("konkurs") });
      expect((await kall("GET", "/api/meg", una)).data.organisasjoner).toEqual([]);
      expect(eposter("una.konto@server.test").at(-1)!.tekst).not.toContain("org.nr.");
    } finally {
      settBrreg(brregTest);
    }
  });

  it("administratoren kan godkjenne kontoen uten organisasjonen; da gjelder den vanlige verifiseringen", async () => {
    const id = (await kall("GET", "/api/admin/kontoer", admin)).data.find((v: any) => v.epost === "rune.konto@server.test").id;
    expect((await kall("POST", `/api/admin/brukere/${id}/godkjenning`, admin, { godkjent: true, verifiser_org: false })).data).toMatchObject({
      status: "godkjent",
      godkjent_orgnr: null,
    });
    expect(eposter("rune.konto@server.test").at(-1)!.tekst).not.toContain("godkjent samtidig");
    const org = (await kall("POST", "/api/organisasjoner", rune, { navn: "Rune Register AS", orgnr: "315000319" })).data;
    expect(org).toMatchObject({ verifisering: "ny", maks_fakturaer_mnd: 20 });
    expect((await kall("POST", `/api/admin/brukere/${id}/godkjenning`, admin, { godkjent: true, verifiser_org: "ja" })).status).toBe(400);
  });

  it("bare plattformadministratoren ser og godkjenner kontoene, med modulene", async () => {
    expect((await kall("GET", "/api/admin/kontoer", nina)).status).toBe(403);
    const venter = (await kall("GET", "/api/admin/kontoer", admin)).data;
    expect(venter.map((v: any) => v.epost)).toEqual(expect.arrayContaining(["nina.konto@server.test", "per.konto@server.test"]));
    expect(venter.find((v: any) => v.epost === "nina.konto@server.test").moduler).toEqual(["faktura", "personal"]);
    expect((await kall("GET", "/api/admin/brukere", admin)).data.find((b: any) => b.epost === "nina.konto@server.test")).toMatchObject({ status: "venter" });
    const id = venter.find((v: any) => v.epost === "nina.konto@server.test").id;
    expect((await kall("POST", `/api/admin/brukere/${id}/godkjenning`, nina, { godkjent: true })).status).toBe(403);
    expect((await kall("POST", `/api/admin/brukere/${id}/godkjenning`, admin, { godkjent: true, moduler: [] })).status).toBe(400);
    // Administratoren godkjenner bare Faktura.
    const r = await kall("POST", `/api/admin/brukere/${id}/godkjenning`, admin, { godkjent: true, moduler: ["faktura"] });
    expect(r.data).toMatchObject({ status: "godkjent", moduler: ["Faktura"] });
    const e = eposter("nina.konto@server.test").at(-1)!;
    expect(e.emne).toBe("Kontoen din i Admin Konsoll er godkjent");
    expect(e.tekst).toContain("Hei Nina,");
    expect(e.tekst).toContain("godkjent med Faktura");
    expect((await kall("GET", "/api/admin/brukere", admin)).data.find((b: any) => b.id === id)).toMatchObject({ status: "godkjent", moduler: ["faktura"] });
    // Nå kommer Nina inn, og organisasjonen hennes får bare funksjonene i Faktura.
    const meg = (await kall("GET", "/api/meg", nina)).data;
    expect(meg.bruker).toMatchObject({ status: "godkjent", moduler: ["faktura"] });
    // Modulene endres ikke av brukeren etter godkjenningen.
    expect((await kall("PATCH", "/api/meg", nina, { moduler: ["personal"] })).data.error).toBe("Kontoen er alt behandlet");
    const org = (await kall("POST", "/api/organisasjoner", nina, { navn: "Ninas firma AS", orgnr: "811000485" })).data;
    expect(org.id).toBeTruthy();
    const funksjoner = (await kall("GET", "/api/meg", nina)).data.organisasjoner.find((o: any) => o.id === org.id).funksjoner;
    expect(funksjoner).toContain("bank");
    expect(funksjoner).not.toContain("ansatte");
    expect(funksjoner).not.toContain("vaktplan");
    expect((await kall("GET", `/api/org/${org.id}/ansatte`, nina)).status).toBe(403);
  });

  it("en avvist konto kommer ikke inn, og får vite hvorfor", async () => {
    const id = (await kall("GET", "/api/admin/kontoer", admin)).data.find((v: any) => v.epost === "per.konto@server.test").id;
    expect((await kall("POST", `/api/admin/brukere/${id}/godkjenning`, admin, { godkjent: false, grunn: "Ukjent foretak" })).data).toMatchObject({
      status: "avvist",
      avvist_grunn: "Ukjent foretak",
    });
    expect(eposter("per.konto@server.test").at(-1)!.tekst).toContain("Begrunnelse: Ukjent foretak");
    expect((await kall("GET", "/api/meg", per)).data.bruker).toMatchObject({ status: "avvist", avvist_grunn: "Ukjent foretak" });
    expect((await kall("POST", "/api/organisasjoner", per, { navn: "Pers firma AS", orgnr: "811000493" })).data.error).toBe("Kontoen er ikke godkjent");
  });

  it("en invitasjon fra en organisasjon godkjenner kontoen", async () => {
    const org = (await kall("POST", "/api/organisasjoner", eier, { navn: "Invitasjon Konto AS", orgnr: "811000507" })).data.id;
    const inv = (await kall("POST", `/api/org/${org}/invitasjoner`, eier, { epost: "ivar.konto@server.test", rolle: "fakturerer" })).data;
    const token = String(inv.lenke ?? inv.token ?? "").split("/").pop();
    expect((await kall("GET", "/api/meg", ivar)).data.bruker.status).toBe("venter");
    expect((await kall("POST", "/api/invitasjoner/aksepter", ivar, { token })).data.org_id).toBe(org);
    const meg = (await kall("GET", "/api/meg", ivar)).data;
    expect(meg.bruker.status).toBe("godkjent");
    expect(meg.organisasjoner.map((o: any) => o.id)).toContain(org);
  });

  it("invitasjonen er godkjenningen: ingen e-post til administratorene, ikke blant dem som venter, og den inviterte tar imot uten lenken", async () => {
    const org = (await kall("POST", "/api/organisasjoner", eier, { navn: "Invitert Rett AS" })).data.id;
    expect(org).toEqual(expect.any(String));
    expect((await kall("POST", `/api/org/${org}/invitasjoner`, eier, { epost: "Kari.Konto@server.test", rolle: "regnskap" })).status).toBe(201);
    // Rett fra registreringen (adressen er ikke bekreftet): ingen invitasjoner å se.
    expect((await kall("PATCH", "/api/meg", kariUbekreftet, { navn: "Kari Invitert", moduler: ["faktura"] })).status).toBe(200);
    expect((await kall("GET", "/api/invitasjoner", kariUbekreftet)).data).toEqual([]);
    // Bekreftet: ingen e-post til administratorene, og ikke blant dem som venter.
    expect((await kall("GET", "/api/meg", kari)).data.bruker.status).toBe("venter");
    expect(tilAdmin("kari.konto@server.test")).toHaveLength(0);
    expect((await kall("GET", "/api/admin/kontoer", admin)).data.map((v: any) => v.epost)).not.toContain("kari.konto@server.test");
    const inv = (await kall("GET", "/api/invitasjoner", kari)).data;
    expect(inv).toEqual([expect.objectContaining({ org: "Invitert Rett AS", rolle: "regnskap", tilgangsrolle: null, invitert_av: "eier.konto@server.test" })]);
    // En annen kan ikke ta imot den, og id-en må være en id.
    const annen = await kall("POST", "/api/invitasjoner/aksepter", otto, { id: inv[0].id });
    expect(annen.status).toBe(404);
    expect(annen.data.error).toBe("Invitasjonen er ugyldig eller utløpt");
    expect((await kall("POST", "/api/invitasjoner/aksepter", kari, { id: "ikke-en-id" })).status).toBe(400);
    // Kari tar imot uten lenken, og er inne med en gang.
    expect((await kall("POST", "/api/invitasjoner/aksepter", kari, { id: inv[0].id })).data.org_id).toBe(org);
    const meg = (await kall("GET", "/api/meg", kari)).data;
    expect(meg.bruker.status).toBe("godkjent");
    expect(meg.organisasjoner.map((o: any) => o.id)).toContain(org);
    expect((await kall("GET", "/api/invitasjoner", kari)).data).toEqual([]);
    expect(tilAdmin("kari.konto@server.test")).toHaveLength(0);
  });

  it("plattformadministratoren og brukere fra før trenger ingen godkjenning", async () => {
    expect((await kall("GET", "/api/meg", admin)).data.bruker.status).toBe("godkjent");
    expect((await kall("GET", "/api/meg", eier)).data.bruker.status).toBe("godkjent");
  });
});
