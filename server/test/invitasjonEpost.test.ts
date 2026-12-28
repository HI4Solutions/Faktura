// Invitasjonen på e-post (0148_invitasjon_epost.sql, invitasjonEpost.ts): eieren eller
// administratoren sender invitasjonen fra Innstillinger → Brukere, workeren sender den fra Admin
// Konsoll med knappen og lenken, statusen fra Resend følger e-posten, og lista viser invitasjonene som
// ikke er tatt imot. Å sende på nytt gir en ny lenke (den forrige e-posten sendes ikke hvis den ikke
// er sendt ennå), og en invitasjon kan trekkes tilbake. Lenken alene virker som før.
import { beforeAll, describe, expect, it } from "vitest";
import { createHmac } from "node:crypto";
import { lagApi } from "../src/api.js";
import { config } from "../src/config.js";
import { invitasjonsEpost, sendInvitasjonsepost } from "../src/invitasjonEpost.js";
import { settEpost, settLokalOppgavekjorer, type EpostMelding, type Oppgave } from "../src/tjenester.js";

const innhold = {
  org: "Eksempel AS",
  rolle: "fakturerer",
  tilgangsrolle: null,
  invitertAv: "Eva Eier",
  invitertAvEpost: "eva@eksempel.no",
  til: "kari@eksempel.no",
  lenke: "https://app.eksempel.no/invitasjon/abc123",
  utloper: "2027-01-04T10:00:00Z",
};

describe("e-posten med invitasjonen", () => {
  it("har organisasjonen, rollen, hvem som inviterte, knappen og lenken, og når den utløper", () => {
    const e = invitasjonsEpost(innhold);
    expect(e.emne).toBe("Du er invitert til Eksempel AS i Admin Konsoll");
    expect(e.fraNavn).toBe("Eksempel AS via Admin Konsoll");
    expect(e.tekst).toContain("Eva Eier har invitert deg til Eksempel AS i Admin Konsoll, med rollen Fakturerer.");
    expect(e.tekst).toContain("lager du en med denne e-postadressen (kari@eksempel.no)");
    expect(e.tekst).toContain(`\n${innhold.lenke}\n`);
    expect(e.tekst).toContain("Invitasjonen gjelder til 4. januar 2027.");
    expect(e.tekst).toContain("Spørsmål om invitasjonen kan du stille Eva Eier ved å svare på denne e-posten.");
    expect(e.html).toContain(`href="${innhold.lenke}"`);
    expect(e.html).toContain("Ta imot invitasjonen</a>");
  });

  it("tar bare med navnet når det ser ut som et navn, og ellers adressen", () => {
    expect(invitasjonsEpost({ ...innhold, invitertAv: "Åse-Marie O'Neil" }).tekst).toContain("Åse-Marie O'Neil har invitert deg");
    expect(invitasjonsEpost({ ...innhold, invitertAv: "https://svindel.example/logg-inn" }).tekst).toContain("eva@eksempel.no har invitert deg");
    expect(invitasjonsEpost({ ...innhold, invitertAv: "<b>Ola</b>" }).html).not.toContain("<b>Ola");
    // Uten noen å svare til: ingen linje om å svare.
    const uten = invitasjonsEpost({ ...innhold, invitertAv: null, invitertAvEpost: null });
    expect(uten.tekst).toContain("Du er invitert til Eksempel AS i Admin Konsoll");
    expect(uten.tekst).not.toContain("svare på denne e-posten");
  });

  it("de egne rollene med navnet, og organisasjonsnavnet uten kontrolltegn og tegn som deler adressefeltet", () => {
    expect(invitasjonsEpost({ ...innhold, rolle: "tilpasset", tilgangsrolle: "Daglig leder" }).tekst).toContain("med rollen Daglig leder.");
    const e = invitasjonsEpost({ ...innhold, org: "Bygg & Anlegg, avd.\r\nOslo <AS>" });
    expect(e.emne).toBe("Du er invitert til Bygg & Anlegg, avd. Oslo <AS> i Admin Konsoll");
    expect(e.fraNavn).toBe("Bygg & Anlegg avd. Oslo AS via Admin Konsoll");
    expect(e.html).toContain("Bygg &amp; Anlegg, avd. Oslo &lt;AS&gt;");
    expect(invitasjonsEpost({ ...innhold, org: "x".repeat(300) }).emne.length).toBeLessThan(160);
  });
});

const hemmelighet = "whsec_" + Buffer.from("invitasjon-hemmelighet-32-byte!!").toString("base64");
function signer(id: string, ts: string, kropp: string) {
  const sig = createHmac("sha256", Buffer.from(hemmelighet.slice(6), "base64")).update(`${id}.${ts}.${kropp}`).digest("base64");
  return `v1,${sig}`;
}

describe.skipIf(!process.env.DATABASE_URL)("invitasjonen på e-post", () => {
  const app = lagApi();
  const ko: Oppgave[] = [];
  const sendt: EpostMelding[] = [];
  const ider: string[] = [];
  let koFeiler: string | null = null;
  let epostFeiler: string | null = null;
  const eva = "Bearer test:uid-invs-eva:eva.invs@server.test:mfa:Eva%20Eier";
  const kari = "Bearer test:uid-invs-kari:kari.invs@server.test:mfa:Kari%20Nordmann";
  let org = "";

  const kall = async (m: string, sti: string, k?: unknown, hvem = eva) => {
    const r = await app.request(sti, {
      method: m,
      headers: { authorization: hvem, "content-type": "application/json" },
      body: k === undefined ? undefined : JSON.stringify(k),
    });
    return { status: r.status, data: (await r.json().catch(() => null)) as any };
  };
  type Jobb = Extract<Oppgave, { type: "invitasjon-epost" }>;
  const jobber = () => ko.filter((o): o is Jobb => o.type === "invitasjon-epost");
  const send = (o: Jobb) => sendInvitasjonsepost({ ...o, oppgave_id: `oppgave-${o.epost_id}` });
  const liste = async () => (await kall("GET", `/api/org/${org}/invitasjoner`)).data as any[];
  const finn = async (epost: string) => (await liste()).find((i) => i.epost === epost);
  const token = (lenke: string) => lenke.split("/").pop()!;
  const hendelse = async (type: string, data: Record<string, unknown>) => {
    const kropp = JSON.stringify({ type, data });
    const ts = String(Math.floor(Date.now() / 1000));
    const id = `msg_${Math.random().toString(36).slice(2)}`;
    const r = await app.request("/api/offentlig/resend", {
      method: "POST",
      body: kropp,
      headers: { "svix-id": id, "svix-timestamp": ts, "svix-signature": signer(id, ts, kropp) },
    });
    expect(r.status).toBe(200);
  };

  beforeAll(async () => {
    settLokalOppgavekjorer(async (o) => {
      if (koFeiler) throw new Error(koFeiler);
      ko.push(o);
    });
    settEpost({
      async send(m) {
        if (epostFeiler) throw new Error(epostFeiler);
        sendt.push(m);
        ider.push(`re_invs_${sendt.length}_${Math.random().toString(36).slice(2)}`);
        return { id: ider.at(-1)! };
      },
    });
    (config as { resendWebhookHemmelighet?: string }).resendWebhookHemmelighet = hemmelighet;
    org = (await kall("POST", "/api/organisasjoner", { navn: "Invitasjon Server AS", orgnr: "316000126" })).data.id;
  });

  it("«Send invitasjon» lager invitasjonen og legger e-posten i køen, med lenken i svaret", async () => {
    const r = await kall("POST", `/api/org/${org}/invitasjoner`, { epost: "Kari.Invs@server.test", rolle: "regnskap", send_epost: true });
    expect(r.status).toBe(201);
    expect(r.data).toMatchObject({ sendt_til: "kari.invs@server.test" });
    expect(r.data.lenke).toMatch(new RegExp(`^${config.appUrl}/invitasjon/[0-9a-f]{64}$`));
    expect(jobber()).toHaveLength(1);
    expect(jobber()[0]!.token).toBe(token(r.data.lenke));
    const i = await finn("kari.invs@server.test");
    expect(i).toMatchObject({ id: r.data.id, rolle: "regnskap", invitert_av: "Eva Eier", utlopt: false, siste_epost: { status: "venter", antall: 1 } });
    // Lenken alene, som før: ingen e-post.
    const l = await kall("POST", `/api/org/${org}/invitasjoner`, { epost: "per.invs@server.test", rolle: "les" });
    expect(l.status).toBe(201);
    expect(l.data).toMatchObject({ sendt_til: null });
    expect(jobber()).toHaveLength(1);
    expect(await finn("per.invs@server.test")).toMatchObject({ siste_epost: null });
  });

  it("workeren sender e-posten fra Admin Konsoll, én gang, og svar går til den som inviterte", async () => {
    const o = jobber()[0]!;
    await send(o);
    expect(sendt).toHaveLength(1);
    const e = sendt[0]!;
    expect(e).toMatchObject({
      fraNavn: "Invitasjon Server AS via Admin Konsoll",
      til: ["kari.invs@server.test"],
      svarTil: "eva.invs@server.test",
      emne: "Du er invitert til Invitasjon Server AS i Admin Konsoll",
      idempotensnokkel: `invitasjon-${o.epost_id}`,
    });
    const lenke = `${config.appUrl}/invitasjon/${o.token}`;
    expect(e.tekst).toContain("Eva Eier har invitert deg til Invitasjon Server AS i Admin Konsoll, med rollen Regnskap.");
    expect(e.tekst).toContain(lenke);
    expect(e.html).toContain(`href="${lenke}"`);
    // Kjøres oppgaven igjen (Cloud Tasks prøver på nytt), sendes den ikke en gang til.
    await send(o);
    expect(sendt).toHaveLength(1);
    expect((await finn("kari.invs@server.test")).siste_epost).toMatchObject({ status: "sendt" });
    // Statusen fra Resend.
    await hendelse("email.delivered", { email_id: ider[0] });
    expect((await finn("kari.invs@server.test")).siste_epost).toMatchObject({ status: "levert" });
    await hendelse("email.bounced", { email_id: ider[0], bounce: { message: "Mailbox does not exist" } });
    expect((await finn("kari.invs@server.test")).siste_epost).toMatchObject({ status: "sprett", detaljer: "Mailbox does not exist" });
  });

  it("send på nytt: ikke samme minutt, men lenken alene kan sendes, og da gjelder bare den nyeste lenken", async () => {
    const k = await finn("kari.invs@server.test");
    const igjen = await kall("POST", `/api/org/${org}/invitasjoner/${k.id}/send`);
    expect(igjen.status).toBe(429);
    expect(igjen.data.error).toBe("Invitasjonen ble sendt for under ett minutt siden. Vent litt før du sender den på nytt.");

    const p = await finn("per.invs@server.test");
    const r1 = await kall("POST", `/api/org/${org}/invitasjoner/${p.id}/send`);
    expect(r1.status).toBe(200);
    expect(r1.data.sendt_til).toBe("per.invs@server.test");
    const j1 = jobber().at(-1)!;
    expect(j1.token).toBe(token(r1.data.lenke));
    // Resend er nede: e-posten feiler (Cloud Tasks prøver igjen), og den kan sendes på nytt med en gang.
    epostFeiler = "Resend: 503";
    await expect(send(j1)).rejects.toThrow("Resend: 503");
    epostFeiler = null;
    expect((await finn("per.invs@server.test")).siste_epost).toMatchObject({ status: "feilet", detaljer: "Resend: 503" });
    const r2 = await kall("POST", `/api/org/${org}/invitasjoner/${p.id}/send`);
    expect(r2.status).toBe(200);
    const j2 = jobber().at(-1)!;
    expect(j2.token).not.toBe(j1.token);
    // Det nye forsøket på den forrige e-posten sender ikke den gamle lenken.
    const før = sendt.length;
    await send(j1);
    expect(sendt).toHaveLength(før);
    await send(j2);
    expect(sendt).toHaveLength(før + 1);
    expect(sendt.at(-1)!.tekst).toContain(token(r2.data.lenke));
    expect((await finn("per.invs@server.test")).siste_epost).toMatchObject({ status: "sendt", antall: 2 });
  });

  it("tatt imot: ute av lista; den inviterte er medlem, og kan ikke inviteres eller se invitasjonene", async () => {
    const k = await finn("kari.invs@server.test");
    // Kari tar imot med lenken fra e-posten.
    expect((await kall("POST", "/api/invitasjoner/aksepter", { token: jobber()[0]!.token }, kari)).status).toBe(200);
    expect(await finn("kari.invs@server.test")).toBeUndefined();
    expect((await kall("POST", `/api/org/${org}/invitasjoner/${k.id}/send`)).status).toBe(404);
    const igjen = await kall("POST", `/api/org/${org}/invitasjoner`, { epost: "kari.invs@server.test", rolle: "les", send_epost: true });
    expect(igjen.status).toBe(409);
    expect(igjen.data.error).toBe("kari.invs@server.test er alt med i organisasjonen");
    // Regnskap er ikke administrator.
    expect((await kall("GET", `/api/org/${org}/invitasjoner`, undefined, kari)).status).toBe(403);
    expect((await kall("POST", `/api/org/${org}/invitasjoner`, { epost: "x.invs@server.test", rolle: "les", send_epost: true }, kari)).status).toBe(403);
    expect((await kall("DELETE", `/api/org/${org}/invitasjoner/${(await finn("per.invs@server.test")).id}`, undefined, kari)).status).toBe(403);
  });

  it("trekk tilbake: lenken virker ikke, og e-posten som venter, sendes ikke", async () => {
    const r = await kall("POST", `/api/org/${org}/invitasjoner`, { epost: "ola.invs@server.test", rolle: "fakturerer", send_epost: true });
    const j = jobber().at(-1)!;
    expect((await kall("DELETE", `/api/org/${org}/invitasjoner/${r.data.id}`)).status).toBe(204);
    expect(await finn("ola.invs@server.test")).toBeUndefined();
    expect((await kall("DELETE", `/api/org/${org}/invitasjoner/${r.data.id}`)).status).toBe(404);
    const før = sendt.length;
    await send(j);
    expect(sendt).toHaveLength(før);
    const ola = "Bearer test:uid-invs-ola:ola.invs@server.test:mfa:Ola%20Nordmann";
    expect((await kall("POST", "/api/invitasjoner/aksepter", { token: j.token }, ola)).status).toBe(404);
  });

  it("kommer e-posten ikke i køen, får den som inviterte beskjed, og lista viser det", async () => {
    koFeiler = "Cloud Tasks: UNAVAILABLE";
    const r = await kall("POST", `/api/org/${org}/invitasjoner`, { epost: "siri.invs@server.test", rolle: "les", send_epost: true });
    koFeiler = null;
    expect(r.status).toBe(502);
    expect(r.data.error).toBe("Invitasjonen er laget, men e-posten kom ikke av gårde. Prøv «Send på nytt» om litt.");
    const s = await finn("siri.invs@server.test");
    expect(s.siste_epost).toMatchObject({ status: "feilet", detaljer: "Kom ikke i kø: Cloud Tasks: UNAVAILABLE" });
    // Den som feilet, teller ikke i minuttet.
    expect((await kall("POST", `/api/org/${org}/invitasjoner/${s.id}/send`)).status).toBe(200);
  });
});
