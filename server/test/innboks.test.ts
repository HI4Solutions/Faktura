// Innboksen for plattformen (innboks.ts): e-post til domenet kommer fra Resend (hendelsen
// email.received), lagres, plattformadministratorene får push-varsel, og de leser den under
// Plattform → Innboks. Resend er byttet ut med en etterligning (fetch), og jobbene i køen kjøres
// av testen selv, så den ser hva som legges i køen og hva som skjer når Resend feiler. DMARC-rapportene
// (dmarc.ts) leses når e-posten er hentet.
import { createHmac } from "node:crypto";
import { gzipSync } from "node:zlib";
import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { lagApi } from "../src/api.js";
import { config } from "../src/config.js";
import { avsendernavn, htmlSomTekst, lagSvar, lagVideresending, MAKS_SITAT, MAKS_VIDERESENDT, meldingsId } from "../src/innboks.js";
import { settKryptering } from "../src/kryptering.js";
import { settPushSender } from "../src/push.js";
import { resendEpost, settEpost, settLokalOppgavekjorer, type EpostMelding, type Oppgave } from "../src/tjenester.js";
import { kjorOppgave, lagWorker } from "../src/worker.js";

const hemmelighet = "whsec_" + Buffer.from("innboks-hemmelighet-32-byte-lang").toString("base64");
const signer = (id: string, ts: string, kropp: string) =>
  `v1,${createHmac("sha256", Buffer.from(hemmelighet.slice(6), "base64")).update(`${id}.${ts}.${kropp}`).digest("base64")}`;

describe("avsendernavnet i varselet", () => {
  it("er navnet, eller adressen uten navn", () => {
    expect(avsendernavn("Kari Kunde <kari@example.com>")).toBe("Kari Kunde");
    expect(avsendernavn('"Nordmann, Ola" <ola@example.com>')).toBe("Nordmann, Ola");
    expect(avsendernavn("<ola@example.com>")).toBe("ola@example.com");
    expect(avsendernavn("ola@example.com")).toBe("ola@example.com");
    expect(avsendernavn(" ")).toBe("ukjent avsender");
  });
});

describe("svaret fra innboksen", () => {
  const original = {
    fra: "Kari Kunde <kari@example.com>",
    mottatt: "2026-12-26 09:00:00.123456+00",
    tekst: "Hei!\r\n\r\nKan dere sende <fakturaen> på nytt?",
    meldings_id: "<abc@example.com>",
  };
  const id = "11111111-1111-4111-8111-111111111111";

  it("siterer e-posten under svaret, i samme tråd, med svaradressen til innboksen", () => {
    const m = lagSvar({ id, original, til: ["kari@example.com"], kopi: [], emne: "Re: Faktura", tekst: "Hei Kari!\nDen kommer i dag." });
    expect(m).toMatchObject({
      fraNavn: "Admin Konsoll",
      til: ["kari@example.com"],
      kopi: [],
      svarTil: config.kontaktEpost,
      emne: "Re: Faktura",
      headers: { "In-Reply-To": "<abc@example.com>", References: "<abc@example.com>" },
      idempotensnokkel: `innboks-svar-${id}`,
    });
    // Norsk tid (vintertid: UTC + 1).
    expect(m.tekst).toBe("Hei Kari!\nDen kommer i dag.\n\n26.12.2026 kl. 10:00 skrev Kari Kunde <kari@example.com>:\n> Hei!\n>\n> Kan dere sende <fakturaen> på nytt?\n");
    expect(m.html).toContain("<div>Hei Kari!<br>Den kommer i dag.</div>");
    expect(m.html).toContain("26.12.2026 kl. 10:00 skrev Kari Kunde &lt;kari@example.com&gt;:");
    expect(m.html).toContain("Hei!<br><br>Kan dere sende &lt;fakturaen&gt; på nytt?");
    expect(m.html).not.toContain("<fakturaen>");
  });

  it("uten tekst i e-posten: bare svaret; uten Message-ID: ingen trådhoder", () => {
    const m = lagSvar({ id, original: { ...original, tekst: null, meldings_id: null }, til: ["a@example.com"], kopi: ["b@example.com"], emne: "Re: x", tekst: "Takk!" });
    expect(m.tekst).toBe("Takk!\n");
    expect(m.html).not.toContain("blockquote");
    expect(m.headers).toBeUndefined();
    expect(m.kopi).toEqual(["b@example.com"]);
  });

  it("lange e-poster siteres bare delvis", () => {
    const m = lagSvar({ id, original: { ...original, tekst: "a".repeat(MAKS_SITAT + 10) }, til: ["a@example.com"], kopi: [], emne: "Re", tekst: "Ok" });
    expect(m.tekst).toContain(`> ${"a".repeat(MAKS_SITAT)}\n> […]\n`);
    expect(m.tekst).not.toContain("a".repeat(MAKS_SITAT + 1));
  });

  it("Message-ID-en: med klammer, og aldri noe annet enn en Message-ID", () => {
    expect(meldingsId("<abc@example.com>")).toBe("<abc@example.com>");
    expect(meldingsId(" abc@example.com ")).toBe("<abc@example.com>");
    expect(meldingsId("<abc@example.com>\r\nBcc: x@example.com")).toBeNull();
    expect(meldingsId("uten-krollalfa")).toBeNull();
    expect(meldingsId("<æøå@example.com>")).toBeNull();
    expect(meldingsId(null)).toBeNull();
  });
});

describe("videresendingen fra innboksen", () => {
  const original = {
    fra: "Kari Kunde <kari@example.com>",
    til: ["post@adminkonsoll.no"],
    kopi: ["kopi@example.com"],
    mottatt: "2026-12-26 09:00:00.123456+00",
    emne: "Spørsmål om faktura",
    tekst: "Hei!\r\n\r\nKan dere sende <fakturaen> på nytt?",
    html: "<p>Ikke denne</p>",
  };
  const id = "22222222-2222-4222-8222-222222222222";
  const vedlegg = [{ filnavn: "faktura.pdf", type: "application/pdf", data: Buffer.from("%PDF-") }];

  it("egen tekst over e-posten, med avsender, dato, emne og mottakere, og vedleggene som er valgt", () => {
    const m = lagVideresending({ id, original, til: ["kollega@example.com"], kopi: ["leder@example.com"], emne: "Fwd: Spørsmål om faktura", tekst: "Kan du ta denne?\r\nTakk!\n\n", vedlegg });
    expect(m).toMatchObject({
      fraNavn: "Admin Konsoll",
      til: ["kollega@example.com"],
      kopi: ["leder@example.com"],
      svarTil: config.kontaktEpost,
      emne: "Fwd: Spørsmål om faktura",
      vedlegg,
      idempotensnokkel: `innboks-videresending-${id}`,
    });
    // Ny for mottakeren: ikke i tråden til e-posten.
    expect(m.headers).toBeUndefined();
    // Norsk tid (vintertid: UTC + 1). Teksten i e-posten, ikke html-en, når den har tekst.
    expect(m.tekst).toBe(
      "Kan du ta denne?\nTakk!\n\n---------- Videresendt e-post ----------\nFra: Kari Kunde <kari@example.com>\nDato: 26.12.2026 kl. 10:00\n" +
        "Emne: Spørsmål om faktura\nTil: post@adminkonsoll.no\nKopi: kopi@example.com\n\nHei!\n\nKan dere sende <fakturaen> på nytt?\n",
    );
    expect(m.html).toContain("<div>Kan du ta denne?<br>Takk!</div>");
    expect(m.html).toContain("---------- Videresendt e-post ----------<br>Fra: Kari Kunde &lt;kari@example.com&gt;<br>Dato: 26.12.2026 kl. 10:00<br>");
    expect(m.html).toContain("Hei!<br><br>Kan dere sende &lt;fakturaen&gt; på nytt?");
    expect(m.html).not.toContain("<fakturaen>");
    expect(m.html).not.toContain("Ikke denne");
  });

  it("uten egen tekst: bare e-posten; uten tekst i e-posten: html-en som tekst; uten vedlegg: ingen", () => {
    const m = lagVideresending({
      id,
      original: { ...original, til: [], kopi: [], emne: "", tekst: " ", html: "<p>Hei &amp; takk!</p><p>Mvh<br>Kari</p>" },
      til: ["kollega@example.com"],
      kopi: [],
      emne: "Fwd:",
      tekst: " \n ",
      vedlegg: [],
    });
    expect(m.tekst).toBe("---------- Videresendt e-post ----------\nFra: Kari Kunde <kari@example.com>\nDato: 26.12.2026 kl. 10:00\nEmne: (uten emne)\n\nHei & takk!\n\nMvh\nKari\n");
    expect(m.html).toMatch(/^<div style="[^"]*"><p style="margin:0 0 12px;/);
    expect(m.html).toContain("Hei &amp; takk!<br><br>Mvh<br>Kari");
    expect(m.vedlegg).toBeUndefined();
    // Uten tekst og html: bare hodet.
    expect(lagVideresending({ id, original: { ...original, tekst: null, html: null }, til: ["a@example.com"], kopi: [], emne: "Fwd", tekst: "", vedlegg: [] }).tekst).toMatch(/Kopi: kopi@example\.com\n$/);
  });

  it("lange e-poster videresendes bare delvis", () => {
    const m = lagVideresending({ id, original: { ...original, tekst: "a".repeat(MAKS_VIDERESENDT + 10) }, til: ["a@example.com"], kopi: [], emne: "Fwd", tekst: "", vedlegg: [] });
    expect(m.tekst).toContain(`\n${"a".repeat(MAKS_VIDERESENDT)}\n[…]\n`);
    expect(m.tekst).not.toContain("a".repeat(MAKS_VIDERESENDT + 1));
  });
});

describe("html som tekst (videresending av e-post uten tekstdel)", () => {
  it("uten hodet, stilene, skriptene og kommentarene, med linjeskift og tegnene tilbake", () => {
    const html =
      '<!DOCTYPE html><html><head><title>Nyhetsbrev</title><style>p { color: red }</style></head><body>' +
      '<!-- skjult --><script type="text/javascript">alert("x")</script><h1>Hei,\n  Kari</h1>' +
      "<p>Fakturaen&nbsp;er sendt &mdash; &laquo;fint&raquo; &#229;&#xF8; &#128512; &ukjent; &#0; &#xD800;</p>" +
      "<table><tr><td>Beløp</td><td>1&nbsp;250,00</td></tr><tr><td>Forfall</td><td>10.01.2027</td></tr></table>" +
      '<ul><li>En</li><li>To</li></ul><div>Mvh<br/>Admin Konsoll</div><a href="https://example.com">Lenke</a></body></html>';
    expect(htmlSomTekst(html)).toBe(
      "Hei, Kari\n\nFakturaen er sendt — «fint» åø 😀 &ukjent; &#0; &#xD800;\n\nBeløp 1 250,00\nForfall 10.01.2027\n\n• En\n• To\n\nMvh\nAdmin Konsoll\nLenke",
    );
  });

  it("en blokk eller tagg som aldri lukkes, tar resten; store bokstaver går like bra", () => {
    expect(htmlSomTekst("<P>Synlig</P><STYLE type=x>skjult")).toBe("Synlig");
    expect(htmlSomTekst("Før<!-- aldri lukket <p>Etter</p>")).toBe("Før");
    expect(htmlSomTekst("<p>Tekst <b")).toBe("Tekst <b");
    expect(htmlSomTekst("")).toBe("");
  });

  it("bruker kort tid også på html som er laget for å være treg", () => {
    const start = Date.now();
    for (const html of [
      "<".repeat(200_000),
      "<style".repeat(50_000),
      "<!--".repeat(50_000),
      "<br".repeat(100_000),
      "</p ".repeat(100_000),
      "</td>".repeat(100_000) + "x",
      " ".repeat(200_000) + "x",
      "&#".repeat(100_000),
      "&nbsp;".repeat(100_000) + "\n x",
      `<p>${"a ".repeat(500_000)}</p>`,
    ]) htmlSomTekst(html);
    expect(Date.now() - start).toBeLessThan(3000);
  });
});

type Vedlegg = { id: string; filename: string | null; content_type: string; size: number; content_disposition: string | null; content_id: string | null };
type Epost = { from: string; to: string[]; cc: string[] | null; reply_to: string[] | null; subject: string; text: string | null; html: string | null; attachments: Vedlegg[] };

// Etterligningen av Resend: e-postene som har kommet, filene bak vedleggsadressene, og en feil
// Resend svarer med (alt annet er et kall testen ikke ventet).
function lagResend() {
  const eposter = new Map<string, Epost>();
  const filer = new Map<string, Buffer>();
  const kall: string[] = [];
  const s = { eposter, filer, kall, feil: null as null | { status: number; name: string; message: string } };
  const json = (status: number, data: unknown) => new Response(JSON.stringify(data), { status, headers: { "content-type": "application/json" } });
  const fetch = async (inn: RequestInfo | URL) => {
    const url = new URL(typeof inn === "string" ? inn : inn instanceof URL ? inn.href : inn.url);
    kall.push(url.pathname);
    if (url.hostname === "api.resend.com") {
      if (s.feil) return json(s.feil.status, { statusCode: s.feil.status, name: s.feil.name, message: s.feil.message });
      const vedlegg = url.pathname.match(/^\/emails\/receiving\/([^/]+)\/attachments\/([^/]+)$/);
      if (vedlegg) {
        const v = eposter.get(vedlegg[1])?.attachments.find((a) => a.id === vedlegg[2]);
        if (!v) return json(404, { statusCode: 404, name: "not_found", message: "Attachment not found" });
        return json(200, { object: "attachment", ...v, download_url: `https://filer.resend.test/${v.id}`, expires_at: "2026-12-26T12:00:00Z" });
      }
      const epost = url.pathname.match(/^\/emails\/receiving\/([^/]+)$/);
      if (epost) {
        const e = eposter.get(epost[1]);
        if (!e) return json(404, { statusCode: 404, name: "not_found", message: "Email not found" });
        return json(200, { object: "email", id: epost[1], created_at: "2026-12-26 09:00:00.000000+00", bcc: null, received_for: e.to, headers: null, message_id: "<m@example.com>", ...e });
      }
    }
    if (url.hostname === "filer.resend.test") {
      const b = filer.get(url.pathname.slice(1));
      return b ? new Response(new Uint8Array(b)) : new Response("finnes ikke", { status: 404 });
    }
    throw new Error(`Uventet kall i testen: ${url.href}`);
  };
  return Object.assign(s, { fetch });
}

describe.skipIf(!process.env.DATABASE_URL)("innboksen for plattformen", () => {
  const app = lagApi();
  const worker = lagWorker();
  const admin = "Bearer test:uid-innboks-admin:innboks-admin@server.test:mfa";
  const vanlig = "Bearer test:uid-innboks-vanlig:innboks-vanlig@server.test:mfa";
  const ko: (Oppgave & { oppgave_id: string })[] = [];
  const sendt: { endpoint: string; innhold: { tittel: string; tekst: string; url: string; tag?: string } }[] = [];
  const enhet = { admin: "", vanlig: "" };
  let resend: ReturnType<typeof lagResend>;
  // Unikt for kjøringen: testen kan kjøres igjen mot den samme databasen.
  const k = Date.now().toString(36);

  const kall = async (m: string, sti: string, hvem: string, k?: unknown) => {
    const r = await app.request(sti, { method: m, headers: { authorization: hvem, "content-type": "application/json" }, body: k === undefined ? undefined : JSON.stringify(k) });
    const type = r.headers.get("content-type") ?? "";
    return { status: r.status, headers: r.headers, data: type.includes("json") ? ((await r.json()) as any) : Buffer.from(await r.arrayBuffer()) };
  };
  let nr = 0;
  const webhook = async (data: Record<string, unknown>) => {
    const kropp = JSON.stringify({ type: "email.received", created_at: "2026-12-26T09:00:01.000Z", data });
    const ts = String(Math.floor(Date.now() / 1000));
    const id = `msg_innboks_${++nr}`;
    return app.request("/api/offentlig/resend", { method: "POST", body: kropp, headers: { "svix-id": id, "svix-timestamp": ts, "svix-signature": signer(id, ts, kropp) } });
  };
  const melding = (id: string, e: Epost) => ({
    email_id: id,
    created_at: "2026-12-26T09:00:00.000Z",
    from: e.from,
    to: e.to,
    cc: e.cc ?? [],
    bcc: [],
    received_for: e.to,
    message_id: "<m@example.com>",
    subject: e.subject,
    attachments: e.attachments.map(({ size: _, ...v }) => v),
  });
  const kjorKo = async () => {
    while (ko.length) await kjorOppgave(ko.shift()!);
  };
  const finn = async (resendEmne: string) => (await kall("GET", "/api/admin/innboks", admin)).data.eposter.find((e: any) => e.emne === resendEmne);
  const tilAdmin = () => sendt.filter((s) => s.endpoint === enhet.admin);

  beforeAll(async () => {
    if (!config.adminEposter.includes("innboks-admin@server.test")) config.adminEposter.push("innboks-admin@server.test");
    (config as { resendWebhookHemmelighet?: string }).resendWebhookHemmelighet = hemmelighet;
    (config as { resendNokkel?: string }).resendNokkel = "re_test_innboks";
    settKryptering(
      async (t) => Buffer.from(`kryptert:${t}`),
      async (b) => b.toString().replace(/^kryptert:/, ""),
    );
    settLokalOppgavekjorer(async (o) => void ko.push(o));
    settPushSender(async (a, innhold) => {
      sendt.push({ endpoint: a.endpoint, innhold: JSON.parse(innhold) });
      return {};
    });
    // Plattformadministratoren og en vanlig bruker har hver sin enhet med push-varsler.
    for (const [hvem, token] of [["admin", admin], ["vanlig", vanlig]] as const) {
      // VAPID-nøkkelen lages første gang; enhetene fra en tidligere kjøring fjernes.
      for (const a of (await kall("GET", "/api/push", token)).data.abonnementer) await kall("DELETE", `/api/push/abonnement/${a.id}`, token);
      enhet[hvem] = `https://fcm.googleapis.com/fcm/send/innboks-${hvem}-${Date.now()}`;
      const r = await kall("POST", "/api/push/abonnement", token, { endpoint: enhet[hvem], p256dh: "B".repeat(87), auth: "a".repeat(22), enhet: hvem });
      expect(r.status).toBe(201);
    }
  });
  beforeEach(() => {
    resend = lagResend();
    vi.stubGlobal("fetch", resend.fetch);
    ko.length = 0;
    sendt.length = 0;
  });
  afterEach(() => {
    vi.unstubAllGlobals();
  });

  it("tar imot e-posten, varsler plattformadministratoren én gang og henter innholdet og vedleggene", async () => {
    const e: Epost = {
      from: "Kari Kunde <kari@example.com>",
      to: ["post@adminkonsoll.no"],
      cc: ["kopi@example.com"],
      reply_to: ["svar@example.com"],
      subject: `Spørsmål om faktura ${k}`,
      text: "Hei!\n\nKan dere sende   fakturaen på nytt?",
      html: '<p>Hei!</p><img src="data:image/png;base64,iVBORw0KGgo=" alt="logo">',
      attachments: [
        { id: "att_pdf", filename: "faktura.pdf", content_type: "application/pdf", size: 5, content_disposition: "attachment", content_id: null },
        { id: "att_logo", filename: "logo.png", content_type: "image/png", size: 8, content_disposition: "inline", content_id: "logo" },
        { id: "att_stor", filename: "stor.zip", content_type: "application/zip", size: 11 * 1024 * 1024, content_disposition: "attachment", content_id: null },
      ],
    };
    resend.eposter.set(`re_${k}_1`, e);
    resend.filer.set("att_pdf", Buffer.from("%PDF-"));

    // Resend sender hendelsen to ganger før workeren har hentet e-posten: én e-post, to hentinger.
    expect((await webhook(melding(`re_${k}_1`, e))).status).toBe(200);
    expect((await webhook(melding(`re_${k}_1`, e))).status).toBe(200);
    expect(ko).toHaveLength(2);
    expect(ko[0]).toMatchObject({ type: "innboks-hent", varsle: expect.arrayContaining(["innboks-admin@server.test"]) });
    await kjorKo();
    // Bare plattformadministratoren, og bare én gang.
    expect(sendt.map((s) => s.endpoint)).toEqual([enhet.admin]);
    expect(sendt[0].innhold).toMatchObject({ tittel: "E-post fra Kari Kunde", tekst: `Spørsmål om faktura ${k}` });
    expect(sendt[0].innhold.url).toMatch(/^\/admin\?fane=innboks&epost=[0-9a-f-]{36}$/);
    // Bildet i e-posten står i html-en, og vedlegget over grensen lastes ikke ned.
    expect(resend.kall.filter((k) => k.includes("/attachments/"))).toEqual([`/emails/receiving/re_${k}_1/attachments/att_pdf`, `/emails/receiving/re_${k}_1/attachments/att_pdf`]);
    // Etter hentingen: hendelsen igjen gir ingen ny henting.
    expect((await webhook(melding(`re_${k}_1`, e))).status).toBe(200);
    expect(ko).toHaveLength(0);

    // Bare plattformadministratoren kommer til innboksen.
    expect((await kall("GET", "/api/admin/innboks", vanlig)).status).toBe(403);
    expect((await kall("GET", "/api/admin/innboks/uleste", vanlig)).status).toBe(403);
    const i = await finn(`Spørsmål om faktura ${k}`);
    expect(i).toMatchObject({ fra: "Kari Kunde <kari@example.com>", til: ["post@adminkonsoll.no"], lest: false, vedlegg: 2, hentet: true, hentefeil: null });
    expect(i.utdrag).toBe("Hei! Kan dere sende fakturaen på nytt?");
    const uleste = (await kall("GET", "/api/admin/innboks/uleste", admin)).data.uleste;
    expect(uleste).toBeGreaterThanOrEqual(1);

    // Åpnet: lest.
    const epost = (await kall("GET", `/api/admin/innboks/${i.id}`, admin)).data;
    expect(epost).toMatchObject({ tekst: e.text, html: e.html, kopi: ["kopi@example.com"], svar_til: ["svar@example.com"], hentefeil: null });
    expect(epost.lest).toBeTruthy();
    expect(epost.vedlegg).toMatchObject([
      { filnavn: "faktura.pdf", type: "application/pdf", storrelse: 5, innebygd: false, lagret: true },
      { filnavn: "stor.zip", storrelse: 11 * 1024 * 1024, innebygd: false, lagret: false },
      { filnavn: "logo.png", innebygd: true, lagret: false },
    ]);
    expect((await kall("GET", "/api/admin/innboks/uleste", admin)).data.uleste).toBe(uleste - 1);

    // Vedlegget lastes ned som fil, aldri som noe nettleseren viser.
    const fil = await kall("GET", `/api/admin/innboks/${i.id}/vedlegg/${epost.vedlegg[0].id}`, admin);
    expect(fil.status).toBe(200);
    expect(fil.data.toString()).toBe("%PDF-");
    expect(fil.headers.get("content-type")).toBe("application/octet-stream");
    expect(fil.headers.get("content-disposition")).toBe(`attachment; filename="faktura.pdf"; filename*=UTF-8''faktura.pdf`);
    expect(fil.headers.get("x-content-type-options")).toBe("nosniff");
    expect((await kall("GET", `/api/admin/innboks/${i.id}/vedlegg/${epost.vedlegg[1].id}`, admin)).status).toBe(404);
    expect((await kall("GET", `/api/admin/innboks/${i.id}/vedlegg/${epost.vedlegg[0].id}`, vanlig)).status).toBe(403);

    // Ulest igjen, og slettet.
    expect((await kall("PUT", `/api/admin/innboks/${i.id}/lest`, admin, { lest: false })).status).toBe(200);
    expect((await kall("GET", "/api/admin/innboks/uleste", admin)).data.uleste).toBe(uleste);
    expect((await kall("DELETE", `/api/admin/innboks/${i.id}`, vanlig)).status).toBe(403);
    expect((await kall("DELETE", `/api/admin/innboks/${i.id}`, admin)).status).toBe(204);
    expect((await kall("GET", `/api/admin/innboks/${i.id}`, admin)).status).toBe(404);
    expect((await kall("GET", "/api/admin/innboks/ikke-en-id", admin)).status).toBe(400);
  });

  it("en nøkkel som bare kan sende: feilen står i innboksen, og «Hent på nytt» henter når nøkkelen er byttet", async () => {
    const e: Epost = { from: "ola@example.com", to: ["post@adminkonsoll.no"], cc: null, reply_to: null, subject: `Uten tilgang ${k}`, text: "Teksten", html: null, attachments: [] };
    resend.feil = { status: 401, name: "restricted_api_key", message: "This API key is restricted to only send emails" };
    await webhook(melding(`re_${k}_2`, e));
    await kjorKo();
    expect(tilAdmin()).toHaveLength(1); // varselet går uansett
    const i = await finn(`Uten tilgang ${k}`);
    expect(i).toMatchObject({ fra: "ola@example.com", hentet: false });
    expect(i.hentefeil).toMatch(/full tilgang/);
    // Hendelsen igjen: ingen ny henting (feilen går ikke over av seg selv).
    await webhook(melding(`re_${k}_2`, e));
    expect(ko).toHaveLength(0);

    // Ny nøkkel: «Hent på nytt». Ikke noe nytt varsel.
    resend.feil = null;
    resend.eposter.set(`re_${k}_2`, e);
    expect((await kall("POST", `/api/admin/innboks/${i.id}/hent`, vanlig)).status).toBe(403);
    expect((await kall("POST", `/api/admin/innboks/${i.id}/hent`, admin)).status).toBe(202);
    expect(ko).toMatchObject([{ type: "innboks-hent", id: i.id }]);
    await kjorKo();
    expect(tilAdmin()).toHaveLength(1);
    expect(await finn(`Uten tilgang ${k}`)).toMatchObject({ hentet: true, hentefeil: null, utdrag: "Teksten" });
  });

  it("svarer ikke Resend, prøves hentingen igjen; varselet går med en gang og bare én gang", async () => {
    const e: Epost = { from: "Per <per@example.com>", to: ["post@adminkonsoll.no"], cc: null, reply_to: null, subject: "", text: "Hei", html: null, attachments: [] };
    resend.feil = { status: 500, name: "internal_server_error", message: "Noe gikk galt" };
    await webhook(melding(`re_${k}_3`, e));
    const jobb = ko.shift()!;
    await expect(kjorOppgave(jobb)).rejects.toThrow(/Resend svarte ikke/);
    expect(tilAdmin().map((s) => s.innhold)).toMatchObject([{ tittel: "E-post fra Per", tekst: "(uten emne)" }]);
    // Cloud Tasks prøver den samme jobben igjen.
    resend.feil = null;
    resend.eposter.set(`re_${k}_3`, e);
    await kjorOppgave(jobb);
    expect(tilAdmin()).toHaveLength(1);
    expect((await kall("GET", "/api/admin/innboks", admin)).data.eposter.find((x: any) => x.id === (jobb as { id: string }).id)).toMatchObject({ emne: "", hentet: true });
  });

  it("varselet kan slås av, og bare plattformadministratoren ser valget", async () => {
    expect((await kall("PUT", "/api/push/valg", admin, { innboks: true })).status).toBe(200);
    expect((await kall("GET", "/api/push", admin)).data).toMatchObject({ typer: { innboks: expect.any(String) }, valg: { innboks: true } });
    const hos = (await kall("GET", "/api/push", vanlig)).data;
    expect(hos.typer.innboks).toBeUndefined();
    expect(hos.valg.innboks).toBeUndefined();
    expect((await kall("PUT", "/api/push/valg", vanlig, { innboks: false })).status).toBe(400);
    expect((await kall("PUT", "/api/push/valg", admin, { innboks: false })).status).toBe(200);
    const e: Epost = { from: "x@example.com", to: ["post@adminkonsoll.no"], cc: null, reply_to: null, subject: `Uten varsel ${k}`, text: "x", html: null, attachments: [] };
    resend.eposter.set(`re_${k}_4`, e);
    await webhook(melding(`re_${k}_4`, e));
    await kjorKo();
    expect(tilAdmin()).toHaveLength(0);
    expect((await finn(`Uten varsel ${k}`)).hentet).toBe(true);
    expect((await kall("PUT", "/api/push/valg", admin, { innboks: true })).status).toBe(200);
  });

  it("arkiverer og flytter tilbake, og svarer rett fra e-posten (én gang, også når svaret sendes igjen)", async () => {
    const e: Epost = {
      from: "Kari Kunde <kari@example.com>",
      to: ["post@adminkonsoll.no"],
      cc: null,
      reply_to: ["svar@example.com"],
      subject: `Arkiv og svar ${k}`,
      text: "Hei!\nNår kommer fakturaen?",
      html: null,
      attachments: [],
    };
    resend.eposter.set(`re_${k}_5`, e);
    await webhook(melding(`re_${k}_5`, e));
    await kjorKo();
    const i = await finn(`Arkiv og svar ${k}`);
    expect(i).toMatchObject({ lest: false, arkivert: false, besvart: false });
    const uleste = (await kall("GET", "/api/admin/innboks/uleste", admin)).data.uleste;

    // Arkivert: lest, ute av innboksen og tallet i menyen, og i arkivet.
    expect((await kall("PUT", `/api/admin/innboks/${i.id}/arkivert`, vanlig, { arkivert: true })).status).toBe(403);
    expect((await kall("PUT", `/api/admin/innboks/${i.id}/arkivert`, admin, { arkivert: true })).status).toBe(200);
    expect(await finn(`Arkiv og svar ${k}`)).toBeUndefined();
    expect((await kall("GET", "/api/admin/innboks/uleste", admin)).data.uleste).toBe(uleste - 1);
    const arkiv = (await kall("GET", "/api/admin/innboks?vis=arkiv", admin)).data;
    expect(arkiv.eposter.find((x: any) => x.id === i.id)).toMatchObject({ arkivert: true, lest: true });
    expect(arkiv.antall.arkiv).toBeGreaterThanOrEqual(1);
    expect(arkiv.totalt).toBe(arkiv.antall.arkiv);
    // Tilbake til innboksen (lest).
    expect((await kall("PUT", `/api/admin/innboks/${i.id}/arkivert`, admin, { arkivert: false })).status).toBe(200);
    expect(await finn(`Arkiv og svar ${k}`)).toMatchObject({ arkivert: false, lest: true });
    expect((await kall("PUT", `/api/admin/innboks/${i.id}/arkivert`, admin, { arkivert: "ja" })).status).toBe(400);

    // Svaret: gjennom e-posttjenesten (etterlignet), med sitatet, i samme tråd.
    const sendte: EpostMelding[] = [];
    let feil: Error | null = null;
    settEpost({
      async send(m) {
        if (feil) throw feil;
        sendte.push(m);
        return { id: `re_svar_${sendte.length}` };
      },
    });
    try {
      const detalj = (await kall("GET", `/api/admin/innboks/${i.id}`, admin)).data;
      expect(detalj).toMatchObject({ svar: [], svar_fra: config.epostAvsender, meldings_id: "<m@example.com>" });
      const svarId = crypto.randomUUID();
      const svar = { id: svarId, til: ["svar@example.com"], kopi: ["kollega@example.com"], emne: `Re: Arkiv og svar ${k}`, tekst: "Hei Kari!\r\nDen kommer i dag.\n\n" };
      expect((await kall("POST", `/api/admin/innboks/${i.id}/svar`, vanlig, svar)).status).toBe(403);
      expect(await kall("POST", `/api/admin/innboks/${i.id}/svar`, admin, { ...svar, til: ["ikke en adresse"] })).toMatchObject({ status: 400, data: { error: "Ugyldig e-postadresse" } });
      expect(await kall("POST", `/api/admin/innboks/${i.id}/svar`, admin, { ...svar, tekst: " \n " })).toMatchObject({ status: 400, data: { error: "Skriv svaret" } });
      expect(await kall("POST", `/api/admin/innboks/${i.id}/svar`, admin, { ...svar, til: [] })).toMatchObject({ status: 400, data: { error: "Skriv hvem svaret skal til" } });
      expect((await kall("POST", `/api/admin/innboks/${crypto.randomUUID()}/svar`, admin, svar)).status).toBe(404);
      expect(sendte).toHaveLength(0);

      expect(await kall("POST", `/api/admin/innboks/${i.id}/svar`, admin, svar)).toMatchObject({ status: 201, data: { ok: true, ny: true } });
      expect(sendte).toHaveLength(1);
      expect(sendte[0]).toMatchObject({
        fraNavn: "Admin Konsoll",
        til: ["svar@example.com"],
        kopi: ["kollega@example.com"],
        svarTil: config.kontaktEpost,
        emne: `Re: Arkiv og svar ${k}`,
        headers: { "In-Reply-To": "<m@example.com>", References: "<m@example.com>" },
        idempotensnokkel: `innboks-svar-${svarId}`,
      });
      expect(sendte[0].tekst).toMatch(/^Hei Kari!\nDen kommer i dag\.\n\n\d\d\.\d\d\.\d{4} kl\. \d\d:\d\d skrev Kari Kunde <kari@example\.com>:\n> Hei!\n> Når kommer fakturaen\?\n$/);

      // Det samme svaret igjen (et nytt forsøk fra appen): ikke sendt to ganger.
      expect(await kall("POST", `/api/admin/innboks/${i.id}/svar`, admin, svar)).toMatchObject({ status: 200, data: { ok: true, ny: false } });
      expect(sendte).toHaveLength(1);

      // Står på e-posten og i lista.
      const etter = (await kall("GET", `/api/admin/innboks/${i.id}`, admin)).data;
      expect(etter.svar).toMatchObject([
        { id: svarId, type: "svar", til: ["svar@example.com"], kopi: ["kollega@example.com"], emne: `Re: Arkiv og svar ${k}`, tekst: "Hei Kari!\nDen kommer i dag.", vedlegg: [] },
      ]);
      expect(await finn(`Arkiv og svar ${k}`)).toMatchObject({ besvart: true, videresendt: false });

      // Feiler sendingen, lagres ingenting, og feilen vises.
      feil = new Error("Resend: The hi4.no domain is not verified.");
      expect(await kall("POST", `/api/admin/innboks/${i.id}/svar`, admin, { ...svar, id: crypto.randomUUID() })).toMatchObject({
        status: 502,
        data: { error: "Svaret ble ikke sendt: Resend: The hi4.no domain is not verified." },
      });
      expect((await kall("GET", `/api/admin/innboks/${i.id}`, admin)).data.svar).toHaveLength(1);
    } finally {
      settEpost(resendEpost);
    }

    // Slettet med svarene.
    expect((await kall("DELETE", `/api/admin/innboks/${i.id}`, admin)).status).toBe(204);
    expect((await kall("PUT", `/api/admin/innboks/${i.id}/arkivert`, admin, { arkivert: true })).status).toBe(404);
  });

  it("videresender e-posten med egen tekst og vedleggene som er valgt (én gang, også når den sendes igjen)", async () => {
    const e: Epost = {
      from: "Kari Kunde <kari@example.com>",
      to: ["post@adminkonsoll.no"],
      cc: null,
      reply_to: null,
      subject: `Videresend ${k}`,
      text: "Hei!\nVedlagt er fakturaen.",
      html: null,
      attachments: [
        { id: "att_vpdf", filename: "faktura.pdf", content_type: "application/pdf", size: 5, content_disposition: "attachment", content_id: null },
        { id: "att_vstor", filename: "stor.zip", content_type: "application/zip", size: 11 * 1024 * 1024, content_disposition: "attachment", content_id: null },
      ],
    };
    resend.eposter.set(`re_${k}_7`, e);
    resend.filer.set("att_vpdf", Buffer.from("%PDF-"));
    await webhook(melding(`re_${k}_7`, e));
    await kjorKo();
    const i = await finn(`Videresend ${k}`);
    expect(i).toMatchObject({ besvart: false, videresendt: false });
    const [pdf, stor] = (await kall("GET", `/api/admin/innboks/${i.id}`, admin)).data.vedlegg;
    expect(pdf).toMatchObject({ filnavn: "faktura.pdf", lagret: true });
    expect(stor).toMatchObject({ filnavn: "stor.zip", lagret: false });

    const sendte: EpostMelding[] = [];
    let feil: Error | null = null;
    settEpost({
      async send(m) {
        if (feil) throw feil;
        sendte.push(m);
        return { id: `re_videre_${sendte.length}` };
      },
    });
    try {
      const vId = crypto.randomUUID();
      const v = { id: vId, til: ["kollega@example.com"], emne: `Fwd: Videresend ${k}`, tekst: "Kan du se på denne?\r\n", vedlegg: [pdf.id] };
      const sti = `/api/admin/innboks/${i.id}/videresend`;
      expect((await kall("POST", sti, vanlig, v)).status).toBe(403);
      expect(await kall("POST", sti, admin, { ...v, til: [] })).toMatchObject({ status: 400, data: { error: "Skriv hvem e-posten skal videresendes til" } });
      expect(await kall("POST", sti, admin, { ...v, til: ["ikke en adresse"] })).toMatchObject({ status: 400, data: { error: "Ugyldig e-postadresse" } });
      expect(await kall("POST", sti, admin, { ...v, emne: " \n" })).toMatchObject({ status: 400, data: { error: "Skriv et emne" } });
      expect((await kall("POST", sti, admin, { ...v, vedlegg: ["ikke-en-id"] })).status).toBe(400);
      // Et vedlegg som ikke er lagret (for stort), eller som ikke hører til e-posten, sendes ikke.
      expect((await kall("POST", sti, admin, { ...v, vedlegg: [stor.id] })).status).toBe(404);
      expect((await kall("POST", sti, admin, { ...v, vedlegg: [crypto.randomUUID()] })).status).toBe(404);
      expect((await kall("POST", `/api/admin/innboks/${crypto.randomUUID()}/videresend`, admin, v)).status).toBe(404);
      expect(sendte).toHaveLength(0);

      expect(await kall("POST", sti, admin, v)).toMatchObject({ status: 201, data: { ok: true, ny: true } });
      expect(sendte).toHaveLength(1);
      expect(sendte[0]).toMatchObject({
        fraNavn: "Admin Konsoll",
        til: ["kollega@example.com"],
        kopi: [],
        svarTil: config.kontaktEpost,
        emne: `Fwd: Videresend ${k}`,
        idempotensnokkel: `innboks-videresending-${vId}`,
      });
      expect(sendte[0].headers).toBeUndefined();
      expect(sendte[0].vedlegg).toHaveLength(1);
      expect(sendte[0].vedlegg![0]).toMatchObject({ filnavn: "faktura.pdf", type: "application/pdf" });
      expect(Buffer.from(sendte[0].vedlegg![0].data).toString()).toBe("%PDF-");
      expect(sendte[0].tekst).toMatch(
        new RegExp(
          `^Kan du se på denne\\?\\n\\n---------- Videresendt e-post ----------\\nFra: Kari Kunde <kari@example\\.com>\\n` +
            `Dato: \\d\\d\\.\\d\\d\\.\\d{4} kl\\. \\d\\d:\\d\\d\\nEmne: Videresend ${k}\\nTil: post@adminkonsoll\\.no\\n\\nHei!\\nVedlagt er fakturaen\\.\\n$`,
        ),
      );

      // Den samme igjen (et nytt forsøk fra appen): ikke sendt to ganger.
      expect(await kall("POST", sti, admin, v)).toMatchObject({ status: 200, data: { ok: true, ny: false } });
      expect(sendte).toHaveLength(1);

      // Uten egen tekst og uten vedlegg.
      const tom = { id: crypto.randomUUID(), til: ["leder@example.com"], kopi: ["kollega@example.com"], emne: `Fwd: Videresend ${k}` };
      expect(await kall("POST", sti, admin, tom)).toMatchObject({ status: 201, data: { ok: true, ny: true } });
      expect(sendte[1].tekst).toMatch(/^---------- Videresendt e-post ----------\n/);
      expect(sendte[1].vedlegg).toBeUndefined();

      // Står på e-posten (sammen med svarene) og i lista: videresendt, men ikke besvart.
      expect((await kall("GET", `/api/admin/innboks/${i.id}`, admin)).data.svar).toMatchObject([
        { id: vId, type: "videresending", til: ["kollega@example.com"], kopi: [], emne: `Fwd: Videresend ${k}`, tekst: "Kan du se på denne?", vedlegg: ["faktura.pdf"] },
        { id: tom.id, type: "videresending", til: ["leder@example.com"], kopi: ["kollega@example.com"], tekst: "", vedlegg: [] },
      ]);
      expect(await finn(`Videresend ${k}`)).toMatchObject({ videresendt: true, besvart: false });

      // Feiler sendingen, lagres ingenting, og feilen vises.
      feil = new Error("Resend: Attachment too large.");
      expect(await kall("POST", sti, admin, { ...v, id: crypto.randomUUID() })).toMatchObject({
        status: 502,
        data: { error: "E-posten ble ikke videresendt: Resend: Attachment too large." },
      });
      expect((await kall("GET", `/api/admin/innboks/${i.id}`, admin)).data.svar).toHaveLength(2);
    } finally {
      settEpost(resendEpost);
    }
    expect((await kall("DELETE", `/api/admin/innboks/${i.id}`, admin)).status).toBe(204);
  });

  it("flere på én gang: merker de valgte som lest og ulest, arkiverer, flytter tilbake og sletter dem", async () => {
    const emner = ["én", "to", "tre"].map((n) => `Flere ${n} ${k}`);
    for (const [n, emne] of emner.entries()) {
      const e: Epost = { from: "Kari Kunde <kari@example.com>", to: ["post@adminkonsoll.no"], cc: null, reply_to: null, subject: emne, text: "Hei!", html: null, attachments: [] };
      resend.eposter.set(`re_${k}_flere_${n}`, e);
      await webhook(melding(`re_${k}_flere_${n}`, e));
    }
    await kjorKo();
    const [a, b, c] = await Promise.all(emner.map(finn));
    const ider: string[] = [a.id, b.id, c.id];
    const flere = (hvem: string, kropp: unknown) => kall("POST", "/api/admin/innboks/flere", hvem, kropp);
    const uleste = async () => (await kall("GET", "/api/admin/innboks/uleste", admin)).data.uleste as number;
    const forst = await uleste();

    expect((await flere(vanlig, { ider, handling: "lest" })).status).toBe(403);
    expect(await flere(admin, { ider: [], handling: "lest" })).toMatchObject({ status: 400, data: { error: "Velg minst én e-post" } });
    expect((await flere(admin, { ider: ["ikke-en-id"], handling: "lest" })).status).toBe(400);
    expect((await flere(admin, { ider, handling: "flytt" })).status).toBe(400);
    const forMange = Array.from({ length: 501 }, () => crypto.randomUUID());
    expect(await flere(admin, { ider: forMange, handling: "lest" })).toMatchObject({ status: 400, data: { error: "Velg høyst 500 e-poster om gangen" } });
    expect(await uleste()).toBe(forst);

    // Lest og ulest.
    expect(await flere(admin, { ider: [a.id, b.id], handling: "lest" })).toMatchObject({ status: 200, data: { antall: 2 } });
    expect(await uleste()).toBe(forst - 2);
    expect(await finn(emner[0])).toMatchObject({ lest: true });
    expect(await finn(emner[2])).toMatchObject({ lest: false });
    expect(await flere(admin, { ider, handling: "ulest" })).toMatchObject({ status: 200, data: { antall: 3 } });
    expect(await uleste()).toBe(forst);

    // Arkivert er også lest; så tilbake til innboksen.
    expect(await flere(admin, { ider: [b.id, c.id], handling: "arkiver" })).toMatchObject({ status: 200, data: { antall: 2 } });
    expect(await uleste()).toBe(forst - 2);
    expect(await finn(emner[1])).toBeUndefined();
    const arkiv = (await kall("GET", "/api/admin/innboks?vis=arkiv", admin)).data.eposter;
    expect(arkiv.find((e: any) => e.id === b.id)).toMatchObject({ arkivert: true, lest: true });
    expect(await flere(admin, { ider: [b.id], handling: "tilbake" })).toMatchObject({ status: 200, data: { antall: 1 } });
    expect(await finn(emner[1])).toMatchObject({ arkivert: false, lest: true });

    // Slett, også den i arkivet; en som ikke finnes, hoppes over.
    expect(await flere(admin, { ider: [...ider, crypto.randomUUID()], handling: "slett" })).toMatchObject({ status: 200, data: { antall: 3 } });
    for (const emne of emner) expect(await finn(emne)).toBeUndefined();
    expect((await kall("GET", "/api/admin/innboks?vis=arkiv", admin)).data.eposter.find((e: any) => e.id === c.id)).toBeUndefined();
    expect(await uleste()).toBe(forst - 3);
    expect(await flere(admin, { ider, handling: "lest" })).toMatchObject({ status: 200, data: { antall: 0 } });
  });

  // Køruta til workeren (Cloud Tasks): uten bruker_ider i skjemaet gikk et varsel til én bruker til
  // alle (lønnsslippen, vakten og beskjeden til eierne og administratorene i stedet for den ansatte).
  it("køruta for varsler tar med mottakerne", async () => {
    const vanligId = (await kall("GET", "/api/meg", vanlig)).data.bruker.id;
    const post = (varsel: Record<string, unknown>) =>
      worker.request("/oppgaver/varsel", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ varsel: { hendelse: "test", tittel: "Bare til deg", tekst: "Test", url: "/", ...varsel }, oppgave_id: "x" }),
      });
    expect((await post({ bruker_ider: [vanligId] })).status).toBe(200);
    expect(sendt.map((s) => s.endpoint)).toEqual([enhet.vanlig]);
    sendt.length = 0;
    expect((await post({ eposter: ["INNBOKS-admin@server.test"] })).status).toBe(200);
    expect(sendt.map((s) => s.endpoint)).toEqual([enhet.admin]);
    sendt.length = 0;
    expect((await post({ eposter: [] })).status).toBe(200);
    expect(sendt).toEqual([]);
  });

  // DMARC-rapportene (dmarc.ts): en rapport om dagen fra hver mottaker, som vedlegg (XML, gzip eller zip).
  const dmarcXml = (id: string, poster: [string, number, string, string][]) => {
    const til = Math.floor(Date.now() / 1000) - 3600;
    const rader = poster
      .map(
        ([ip, antall, dkim, spf]) =>
          `<record><row><source_ip>${ip}</source_ip><count>${antall}</count><policy_evaluated><disposition>none</disposition><dkim>${dkim}</dkim>` +
          `<spf>${spf}</spf></policy_evaluated></row><identifiers><header_from>adminkonsoll.no</header_from></identifiers>` +
          `<auth_results><dkim><domain>adminkonsoll.no</domain><result>${dkim}</result><selector>resend</selector></dkim></auth_results></record>`,
      )
      .join("");
    return (
      `<?xml version="1.0" encoding="UTF-8"?><feedback><report_metadata><org_name>eksempel-mottaker.test</org_name>` +
      `<email>dmarc@eksempel-mottaker.test</email><report_id>${id}</report_id><date_range><begin>${til - 86399}</begin><end>${til}</end></date_range>` +
      `</report_metadata><policy_published><domain>adminkonsoll.no</domain><p>none</p><pct>100</pct></policy_published>${rader}</feedback>`
    );
  };
  const dmarcEpost = (nr: number, id: string, vedlegg: Buffer): Epost => {
    resend.filer.set(`att_dmarc_${k}_${nr}`, vedlegg);
    return {
      from: "DMARC <dmarc@eksempel-mottaker.test>",
      to: ["post@adminkonsoll.no"],
      cc: null,
      reply_to: null,
      subject: `Report domain: adminkonsoll.no Submitter: eksempel-mottaker.test Report-ID: ${id}`,
      text: "Vedlagt er DMARC-rapporten.",
      html: null,
      attachments: [
        { id: `att_dmarc_${k}_${nr}`, filename: `eksempel-mottaker.test!adminkonsoll.no!${id}.xml.gz`, content_type: "application/gzip", size: vedlegg.length, content_disposition: "attachment", content_id: null },
      ],
    };
  };
  const motta = async (nr: number, e: Epost) => {
    resend.eposter.set(`re_${k}_dmarc_${nr}`, e);
    expect((await webhook(melding(`re_${k}_dmarc_${nr}`, e))).status).toBe(200);
    await kjorKo();
  };
  const arkivert = async (emne: string) => (await kall("GET", "/api/admin/innboks?vis=arkiv", admin)).data.eposter.find((x: any) => x.emne === emne);

  it("en DMARC-rapport der alt besto, arkiveres og regnes som lest, uten varsel", async () => {
    const id = `${k}-alt-bestod`;
    const e = dmarcEpost(1, id, gzipSync(dmarcXml(id, [["192.0.2.10", 3, "pass", "pass"]])));
    await motta(1, e);
    expect(tilAdmin()).toHaveLength(0);
    expect(await finn(e.subject)).toBeUndefined();
    expect(await arkivert(e.subject)).toMatchObject({ arkivert: true, lest: true, hentet: true });
    const o = (await kall("GET", "/api/admin/dmarc", admin)).data;
    expect(o.dager).toBe(30);
    expect(o.siste.find((r: any) => r.rapport_id === id)).toMatchObject({ rapportor: "eksempel-mottaker.test", domene: "adminkonsoll.no", antall: 3, bestatt: 3 });
    // Bare plattformadministratoren ser rapportene.
    expect((await kall("GET", "/api/admin/dmarc", vanlig)).status).toBe(403);
  });

  it("en DMARC-rapport der noe ikke besto, blir liggende i innboksen med et eget varsel; den samme rapporten igjen arkiveres", async () => {
    const id = `${k}-noe-feilet`;
    const xml = Buffer.from(dmarcXml(id, [["192.0.2.10", 4, "pass", "fail"], ["203.0.113.5", 3, "fail", "fail"]]));
    const e = dmarcEpost(2, id, xml);
    await motta(2, e);
    expect(tilAdmin().map((s) => s.innhold)).toEqual([
      expect.objectContaining({
        tittel: "DMARC: noe besto ikke",
        tekst: expect.stringMatching(/^3 av 7 e-poster fra adminkonsoll\.no besto ikke DMARC hos eksempel-mottaker\.test \(\d\d\.\d\d\.\d{4}\)\.$/),
        url: "/admin?fane=drift",
      }),
    ]);
    expect(await finn(e.subject)).toMatchObject({ arkivert: false, lest: false, hentet: true });
    const o = (await kall("GET", "/api/admin/dmarc?dager=7", admin)).data;
    expect(o.dager).toBe(7);
    expect(o.siste.find((r: any) => r.rapport_id === id)).toMatchObject({ antall: 7, bestatt: 4 });
    expect(o.kilder.find((x: any) => x.ip === "203.0.113.5")).toMatchObject({ bestatt: 0, dkim: 0, spf: 0 });
    expect(o.siste_feil).not.toBeNull();
    // Varselet er et eget valg for plattformadministratoren.
    expect((await kall("GET", "/api/push", admin)).data.typer.dmarc).toBe("DMARC-rapporter der noe ikke besto (Plattform → Drift → E-post)");
    expect((await kall("GET", "/api/push", vanlig)).data.typer.dmarc).toBeUndefined();

    // Mottakeren sender den samme rapporten igjen: den lagres ikke på nytt, ingen nytt varsel, og e-posten arkiveres.
    sendt.length = 0;
    const igjen = { ...dmarcEpost(3, id, xml), subject: `${e.subject} (igjen)` };
    await motta(3, igjen);
    expect(tilAdmin()).toHaveLength(0);
    expect(await arkivert(igjen.subject)).toMatchObject({ arkivert: true, lest: true });
    expect((await kall("GET", "/api/admin/dmarc?dager=7", admin)).data.siste.filter((r: any) => r.rapport_id === id)).toHaveLength(1);
    expect(await finn(e.subject)).toMatchObject({ arkivert: false });
  });

  it("en DMARC-rapport som ikke kan leses (eller ikke kan hentes), er en vanlig e-post med det vanlige varselet", async () => {
    const e = dmarcEpost(4, `${k}-ulesbar`, Buffer.from("ikke en rapport"));
    await motta(4, e);
    expect(tilAdmin().map((s) => s.innhold)).toEqual([expect.objectContaining({ tittel: "E-post fra DMARC", tekst: e.subject })]);
    expect(await finn(e.subject)).toMatchObject({ arkivert: false, lest: false, hentet: true });

    // Uten Resend kan rapporten ikke hentes: det vanlige varselet.
    sendt.length = 0;
    const uten = dmarcEpost(5, `${k}-uten-resend`, Buffer.from("x"));
    (config as { resendNokkel?: string }).resendNokkel = "ikke-satt";
    try {
      await motta(5, uten);
    } finally {
      (config as { resendNokkel?: string }).resendNokkel = "re_test_innboks";
    }
    expect(tilAdmin().map((s) => s.innhold)).toEqual([expect.objectContaining({ tittel: "E-post fra DMARC", tekst: uten.subject })]);
    expect(await finn(uten.subject)).toMatchObject({ arkivert: false, hentet: false });
  });
});
