// Innstillingen for EHF: organisasjonen bruker den felles kontoen (MedInnova AS' konto hos Recommand,
// ehfFelles.ts), eller kobler til sin egen konto hos Recommand med nøkkel-ID og hemmelighet (Basic
// auth). En egen nøkkel sjekkes mot Recommand med en gang, og selskapet med organisasjonens org.nr.
// må finnes på kontoen. Hemmeligheten krypteres med Cloud KMS; API-et kan bare kryptere, så den
// leses aldri tilbake herfra. På den felles kontoen melder workeren organisasjonen inn, og en som
// kan signere for den, tar ID-sjekken hos Recommand.
//
// Organisasjonen velger om den sender fakturaene som EHF (sender, standard på), tar imot EHF fra
// leverandørene (mottak, standard av), eller begge deler. Mottak meldes inn hos Recommand av
// workeren (ehfMottak.ts, endreEhfMottak), som kan dekryptere nøkkelen.
import { Hono, type Context } from "hono";
import { z } from "zod";
import { alle, en, somBetrodd, somBruker, type Db } from "./db.js";
import { ApiFeil } from "./feil.js";
import { krevMfa } from "./auth.js";
import { krypter } from "./kryptering.js";
import { finnSelskap, listSelskaper, RecommandFeil } from "./recommand.js";
import { leggIKo } from "./tjenester.js";

const orgId = (c: Context) => z.string().uuid().parse(c.req.param("org"));
const bruk = <T>(c: Context, fn: (db: Db) => Promise<T>) => somBruker<T>(c.get("bruker").id, fn);

// Det appen viser om koblingen (aldri hemmeligheten).
const status = (r: any) =>
  r
    ? {
        tilkoblet: r.status === "aktiv",
        // felles: den felles kontoen; egen: organisasjonens egen konto hos Recommand.
        konto: r.konfig?.konto === "felles" ? "felles" : "egen",
        // Den felles kontoen: registrerer, id_sjekk (lenken til ID-sjekken), klar eller feil.
        felles_status: r.konfig?.konto === "felles" ? (r.konfig?.felles_status ?? "registrerer") : null,
        felles_feil: r.konfig?.felles_feil ?? null,
        id_sjekk_url: r.konfig?.konto === "felles" ? (r.konfig?.id_sjekk_url ?? null) : null,
        leverandor: r.konfig?.leverandor ?? null,
        nokkel_id: r.konfig?.nokkel_id ?? null,
        selskap: r.konfig?.selskap_navn ?? null,
        orgnr: r.konfig?.orgnr ?? null,
        verifisert: r.konfig?.verifisert ?? null,
        tar_imot: r.konfig?.tar_imot ?? null,
        sender: r.konfig?.sender !== false,
        mottak: r.konfig?.mottak === true,
        // venter: workeren melder mottaket inn hos Recommand; feil: det gikk ikke (mottak_feil).
        mottak_status: r.konfig?.mottak_status ?? null,
        mottak_feil: r.konfig?.mottak_feil ?? null,
        mottak_fra: r.konfig?.mottak_fra ?? null,
        siste_feil: r.siste_feil,
        koblet: r.opprettet,
        oppdatert: r.oppdatert,
      }
    : { tilkoblet: false, konto: null };

// Tar organisasjonen imot EHF på den felles kontoen, meldes selskapet ut av mottaket der når den
// går over til en egen konto eller kobler fra (ehfFelles.ts, forlatEhfFelles).
const forlat = async (orgId: string, for_: any) => {
  if (for_?.konfig?.konto === "felles" && for_.konfig.selskap_id) await leggIKo({ type: "ehf-felles-forlat", org_id: orgId, selskap_id: for_.konfig.selskap_id });
};

const hent = (db: Db, org: string) =>
  en(db, "select status, konfig, siste_feil, opprettet, oppdatert from faktura.integrasjoner where org_id = $1 and type = 'peppol'", [org]);

export function ehfRuter() {
  const r = new Hono();

  // Med om den felles kontoen kan velges, og bruken denne måneden på den. Venter ID-sjekken, ser
  // workeren etter hos Recommand høyst én gang i minuttet mens siden er åpen.
  r.get("/ehf", async (c) => {
    const d = await bruk(c, async (db) => {
      const rad = await hent(db, orgId(c));
      const felles = rad?.konfig?.konto === "felles";
      return {
        rad,
        tilgjengelig: (await en<{ t: boolean }>(db, "select faktura.ehf_felles_tilgjengelig() as t"))!.t,
        forbruk: felles ? (await en(db, "select faktura.ehf_bruk_maaned($1) as b", [orgId(c)]))!.b : null,
        sjekk: felles && rad.konfig.felles_status === "id_sjekk" ? (await en<{ ok: boolean }>(db, "select faktura.bestill_ehf_felles_sjekk($1) as ok", [orgId(c)]))!.ok : false,
      };
    });
    if (d.sjekk) await leggIKo({ type: "ehf-felles-sjekk", org_id: orgId(c) });
    return c.json({ ...status(d.rad), felles_tilgjengelig: d.tilgjengelig, bruk: d.forbruk });
  });

  // Den felles kontoen: { sender?, mottak? } (standard begge). Organisasjonen trenger org.nr. og
  // adresse. Tar den egne kontoen imot EHF, slås mottaket av der først, så ikke to kontoer tar imot for
  // samme org.nr. Kalles igjen etter en feil for å prøve på nytt.
  r.post("/ehf/felles", async (c) => {
    krevMfa(c);
    const b = z.object({ sender: z.boolean().optional(), mottak: z.boolean().optional() }).parse(await c.req.json().catch(() => ({})));
    const { rad, for_ } = await bruk(c, async (db) => {
      await db.query("select faktura.krev($1, 'admin')", [orgId(c)]);
      if (!(await en<{ t: boolean }>(db, "select faktura.ehf_felles_tilgjengelig() as t"))!.t)
        throw new ApiFeil(409, "Den felles EHF-kontoen er ikke satt opp ennå. Bruk en egen konto hos Recommand så lenge.");
      const o = await en(db, "select orgnr, adresse, postnr, poststed from faktura.organisasjoner where id = $1", [orgId(c)]);
      if (!o?.orgnr) throw new ApiFeil(400, "Legg inn organisasjonsnummeret under Innstillinger først. EHF sendes fra det.");
      if (!o.adresse || !o.postnr || !o.poststed) throw new ApiFeil(400, "Legg inn adressen under Innstillinger først. Recommand trenger den når organisasjonen meldes inn.");
      const for_ = await hent(db, orgId(c));
      const felles = for_?.konfig?.konto === "felles";
      if (for_ && !felles && (for_.konfig?.mottak === true || for_.konfig?.tar_imot === true))
        throw new ApiFeil(
          409,
          "Den egne Recommand-kontoen tar imot EHF. Slå av «Ta imot EHF» først (eller slå av mottaket i Recommand), så ikke to kontoer tar imot for samme org.nr. Bytt så til den felles kontoen.",
        );
      const sender = b.sender ?? (felles ? for_.konfig.sender !== false : true);
      const mottak = b.mottak ?? (felles ? for_.konfig.mottak === true : true);
      if (!sender && !mottak) throw new ApiFeil(400, "Velg å sende, ta imot eller begge deler.");
      const samme = felles && for_.konfig.orgnr === o.orgnr;
      const konfig = {
        leverandor: "recommand",
        konto: "felles",
        orgnr: o.orgnr,
        sender,
        mottak,
        ...(mottak ? { mottak_fra: (samme && for_.konfig.mottak_fra) || new Date().toISOString() } : {}),
        // Selskapet på den felles kontoen brukes igjen (samme org.nr.).
        ...(samme && for_.konfig.selskap_id ? { selskap_id: for_.konfig.selskap_id, selskap_navn: for_.konfig.selskap_navn } : {}),
        felles_status: "registrerer",
        felles_fra: (samme && for_.konfig.felles_fra) || new Date().toISOString(),
      };
      try {
        const n = await db.query(
          "update faktura.integrasjoner set status = 'aktiv', konfig = $2, hemmelighet_kryptert = null, siste_feil = null where org_id = $1 and type = 'peppol'",
          [orgId(c), JSON.stringify(konfig)],
        );
        if (!n.rowCount)
          await db.query("insert into faktura.integrasjoner (org_id, type, status, konfig, koblet_av) values ($1, 'peppol', 'aktiv', $2, faktura.bruker_id())", [
            orgId(c),
            JSON.stringify(konfig),
          ]);
      } catch (e) {
        if ((e as { code?: string }).code === "23505")
          throw new ApiFeil(409, `Org.nr. ${o.orgnr} brukes allerede av en annen organisasjon på den felles EHF-kontoen. Ta kontakt med oss, så finner vi ut av det.`);
        throw e;
      }
      return { rad: await hent(db, orgId(c)), for_ };
    });
    if (for_?.konfig?.konto === "felles" && for_.konfig.orgnr !== rad.konfig.orgnr) await forlat(orgId(c), for_);
    await leggIKo({ type: "ehf-felles-registrer", org_id: orgId(c) });
    return c.json(status(rad));
  });

  // En ny lenke til ID-sjekken (den forrige er brukt eller har gått ut).
  r.post("/ehf/felles/id-sjekk", async (c) => {
    krevMfa(c);
    const rad = await bruk(c, async (db) => {
      await db.query("select faktura.krev($1, 'admin')", [orgId(c)]);
      const n = await db.query(
        `update faktura.integrasjoner set konfig = konfig || '{"felles_status": "registrerer", "id_sjekk_url": null, "felles_feil": null, "felles_feil_nokkel": null}'::jsonb
          where org_id = $1 and type = 'peppol' and status = 'aktiv' and konfig ->> 'konto' = 'felles' and konfig ->> 'felles_status' in ('id_sjekk', 'feil')`,
        [orgId(c)],
      );
      if (!n.rowCount) throw new ApiFeil(409, "Organisasjonen venter ikke på ID-sjekken på den felles kontoen");
      return hent(db, orgId(c));
    });
    await leggIKo({ type: "ehf-felles-id-sjekk", org_id: orgId(c) });
    return c.json(status(rad));
  });

  r.put("/ehf", async (c) => {
    krevMfa(c);
    const b = z
      .object({ nokkel_id: z.string().trim().min(3, "Mangler nøkkel-ID").max(200), hemmelighet: z.string().trim().min(8, "Mangler hemmeligheten").max(500) })
      .parse(await c.req.json().catch(() => ({})));
    const { orgnr, for_ } = await bruk(c, async (db) => {
      await db.query("select faktura.krev($1, 'admin')", [orgId(c)]);
      return {
        orgnr: (await en(db, "select orgnr from faktura.organisasjoner where id = $1", [orgId(c)]))?.orgnr as string | null,
        for_: await hent(db, orgId(c)),
      };
    });
    if (!orgnr) throw new ApiFeil(400, "Legg inn organisasjonsnummeret under Innstillinger først. EHF sendes fra det.");

    let selskap;
    try {
      selskap = await finnSelskap({ nokkelId: b.nokkel_id, hemmelighet: b.hemmelighet }, orgnr);
    } catch (e) {
      const f = e as RecommandFeil;
      if (f.status === 401 || f.status === 403)
        throw new ApiFeil(400, "Recommand godtok ikke nøkkelen. Sjekk at du har limt inn nøkkel-ID og hemmelighet fra en nøkkel med Basic auth.");
      if (f.status === 0) throw new ApiFeil(503, "Fikk ikke kontakt med Recommand. Prøv igjen om litt.");
      throw new ApiFeil(502, `Recommand svarte med en feil: ${f.message}`);
    }
    if (!selskap)
      throw new ApiFeil(
        400,
        `Fant ikke selskapet med org.nr. ${orgnr} på Recommand-kontoen. Legg det inn hos Recommand med identifikatoren 0192:${orgnr}, eller bruk en nøkkel fra riktig konto.`,
      );

    const kryptert = await krypter(b.hemmelighet);
    // Valgene for sending og mottak står når nøkkelen byttes. Med mottak meldes det inn på nytt med
    // den nye nøkkelen (samme selskap: ingen endring hos Recommand). Fra den felles kontoen meldes
    // selskapet der ut av mottaket (forlat).
    const mottak = for_?.konfig?.mottak === true;
    const konfig = {
      ...(for_?.konfig?.sender === false ? { sender: false } : {}),
      ...(mottak ? { mottak: true, mottak_fra: for_!.konfig.mottak_fra ?? new Date().toISOString(), mottak_status: "venter" } : {}),
      leverandor: "recommand",
      nokkel_id: b.nokkel_id,
      selskap_id: selskap.id,
      selskap_navn: selskap.name,
      orgnr,
      verifisert: selskap.isVerified,
      tar_imot: selskap.isSmpRecipient,
    };
    // Ikke «on conflict … excluded»: API-et har ikke lov til å lese den krypterte kolonnen.
    const rad = await bruk(c, async (db) => {
      const r = await db.query(
        "update faktura.integrasjoner set status = 'aktiv', konfig = $2, hemmelighet_kryptert = $3, siste_feil = null where org_id = $1 and type = 'peppol'",
        [orgId(c), JSON.stringify(konfig), kryptert],
      );
      if (!r.rowCount)
        await db.query(
          "insert into faktura.integrasjoner (org_id, type, status, konfig, hemmelighet_kryptert, koblet_av) values ($1, 'peppol', 'aktiv', $2, $3, faktura.bruker_id())",
          [orgId(c), JSON.stringify(konfig), kryptert],
        );
      return hent(db, orgId(c));
    });
    await forlat(orgId(c), for_);
    if (mottak) await leggIKo({ type: "ehf-mottak-endre", org_id: orgId(c) });
    return c.json(status(rad));
  });

  // Sende og ta imot: { sender?, mottak? }. Minst ett av dem må være på. Mottak meldes inn eller ut
  // hos Recommand av workeren; til det er gjort, er mottak_status «venter».
  r.patch("/ehf", async (c) => {
    krevMfa(c);
    const b = z.object({ sender: z.boolean().optional(), mottak: z.boolean().optional() }).parse(await c.req.json().catch(() => ({})));
    const { rad, endret } = await bruk(c, async (db) => {
      await db.query("select faktura.krev($1, 'admin')", [orgId(c)]);
      const for_ = await hent(db, orgId(c));
      if (!for_) throw new ApiFeil(409, "Koble til Recommand først");
      const sender = b.sender ?? for_.konfig?.sender !== false;
      const mottak = b.mottak ?? for_.konfig?.mottak === true;
      if (!sender && !mottak) throw new ApiFeil(400, "Velg å sende, ta imot eller begge deler. Vil du ikke bruke EHF, kobler du fra Recommand.");
      const endret = mottak !== (for_.konfig?.mottak === true);
      const nytt: Record<string, unknown> = { sender, mottak };
      if (endret) {
        nytt.mottak_status = "venter";
        nytt.mottak_feil = null;
        if (mottak) nytt.mottak_fra = new Date().toISOString();
      }
      await db.query("update faktura.integrasjoner set konfig = konfig || $2::jsonb where org_id = $1 and type = 'peppol'", [orgId(c), JSON.stringify(nytt)]);
      return { rad: await hent(db, orgId(c)), endret };
    });
    if (endret) await leggIKo({ type: "ehf-mottak-endre", org_id: orgId(c) });
    return c.json(status(rad));
  });

  // Prøv å melde inn mottaket på nytt etter en feil (for eksempel en nøkkel uten lov til å endre
  // selskapet, som er byttet).
  r.post("/ehf/mottak", async (c) => {
    krevMfa(c);
    await bruk(c, async (db) => {
      await db.query("select faktura.krev($1, 'admin')", [orgId(c)]);
      const n = await db.query(
        "update faktura.integrasjoner set konfig = konfig || '{\"mottak_status\": \"venter\", \"mottak_feil\": null}'::jsonb where org_id = $1 and type = 'peppol' and status = 'aktiv'",
        [orgId(c)],
      );
      if (!n.rowCount) throw new ApiFeil(409, "Koble til Recommand først");
    });
    await leggIKo({ type: "ehf-mottak-endre", org_id: orgId(c) });
    return c.json(status(await bruk(c, (db) => hent(db, orgId(c)))));
  });

  r.delete("/ehf", async (c) => {
    const for_ = await bruk(c, async (db) => {
      await db.query("select faktura.krev($1, 'admin')", [orgId(c)]);
      const for_ = await hent(db, orgId(c));
      await db.query("delete from faktura.integrasjoner where org_id = $1 and type = 'peppol'", [orgId(c)]);
      return for_;
    });
    if (!for_) throw new ApiFeil(404, "EHF-sending er ikke koblet til");
    await forlat(orgId(c), for_);
    return c.body(null, 204);
  });

  return r;
}

// Plattform → EHF (under /api/admin, bare plattformadministratorene): nøkkelen til den felles kontoen
// (MedInnova AS' konto hos Recommand), kvoten og prisen over den, organisasjonene på kontoen og
// bruken per måned. Nøkkelen sjekkes mot Recommand før den krypteres og lagres.
export function ehfFellesAdminRuter() {
  const r = new Hono();

  r.get("/ehf-felles", async (c) => {
    const maaneder = z.coerce.number().int().min(1).max(36).catch(6).parse(c.req.query("maaneder"));
    return c.json((await somBetrodd(c.get("bruker").id, (db) => en<{ d: unknown }>(db, "select faktura.admin_ehf_felles($1) as d", [maaneder])))!.d);
  });

  r.put("/ehf-felles/nokkel", async (c) => {
    const b = z
      .object({ nokkel_id: z.string().trim().min(3, "Mangler nøkkel-ID").max(200), hemmelighet: z.string().trim().min(8, "Mangler hemmeligheten").max(500) })
      .parse(await c.req.json().catch(() => ({})));
    let selskaper: number;
    try {
      selskaper = (await listSelskaper({ nokkelId: b.nokkel_id, hemmelighet: b.hemmelighet })).length;
    } catch (e) {
      const f = e as RecommandFeil;
      if (f.status === 401) throw new ApiFeil(400, "Recommand godtok ikke nøkkelen. Sjekk at du har limt inn nøkkel-ID og hemmelighet fra en nøkkel med Basic auth.");
      if (f.status === 403) throw new ApiFeil(400, "Nøkkelen mangler tilgang. Lag en nøkkel med full tilgang hos Recommand (selskaper, dokumenter og sending).");
      if (f.status === 0) throw new ApiFeil(503, "Fikk ikke kontakt med Recommand. Prøv igjen om litt.");
      throw new ApiFeil(502, `Recommand svarte med en feil: ${f.message}`);
    }
    const kryptert = await krypter(b.hemmelighet);
    // De som fikk feil fordi den forrige nøkkelen ble avvist, meldes inn på nytt.
    const paaNytt = await somBetrodd(c.get("bruker").id, (db) =>
      alle<{ org_id: string }>(db, "select faktura.sett_ehf_felles_nokkel($1, $2) as org_id", [b.nokkel_id, kryptert]),
    );
    for (const o of paaNytt) await leggIKo({ type: "ehf-felles-registrer", org_id: o.org_id });
    return c.json({ ok: true, selskaper, meldes_inn: paaNytt.length });
  });

  r.delete("/ehf-felles/nokkel", async (c) => {
    await somBetrodd(c.get("bruker").id, (db) => db.query("select faktura.fjern_ehf_felles_nokkel()"));
    return c.json({ ok: true });
  });

  // { kvote, pris_over_kvote }: EHF i måneden uten tillegg (sendt og mottatt), og kroner per EHF over.
  r.put("/ehf-felles/pris", async (c) => {
    const b = z.object({ kvote: z.number().int().min(0).max(100000), pris_over_kvote: z.number().min(0).max(1000) }).parse(await c.req.json().catch(() => ({})));
    await somBetrodd(c.get("bruker").id, (db) => db.query("select faktura.sett_ehf_felles_pris($1, $2)", [b.kvote, b.pris_over_kvote]));
    return c.json({ ok: true });
  });

  return r;
}
