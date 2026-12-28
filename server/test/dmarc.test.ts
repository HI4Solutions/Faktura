// DMARC-rapportene (dmarc.ts): emnet, utpakkingen (zip og gzip), XML-leseren, rapporten og summene
// for Plattform → Drift → E-post. Vedleggene kommer utenfra, så testene har også filer som er laget
// for å skade: zip-bomber, XXE, «billion laughs», feil sjekksum og XML som er laget for å være treg.
// Rapportene er oppdiktede (adressene er fra dokumentasjonsnettene 192.0.2.0/24, 198.51.100.0/24 og
// 203.0.113.0/24).
import { crc32, deflateRawSync, gzipSync } from "node:zlib";
import { describe, expect, it } from "vitest";
import {
  DAGER_FOR_STRENGERE,
  dmarcOversikt,
  erDmarcEmne,
  erVaartDomene,
  finnRapport,
  lesRapport,
  lesXml,
  MAKS_RADER,
  MAKS_XML,
  pakkUt,
  type DmarcSummer,
} from "../src/dmarc.js";

const DOMENER = ["adminkonsoll.no", "hi4.no"];

const post = (ip: string, antall: number, dkim: string, spf: string, ekstra = "") => `
  <record>
    <row>
      <source_ip>${ip}</source_ip>
      <count>${antall}</count>
      <policy_evaluated><disposition>none</disposition><dkim>${dkim}</dkim><spf>${spf}</spf>${ekstra}</policy_evaluated>
    </row>
    <identifiers><header_from>adminkonsoll.no</header_from></identifiers>
    <auth_results>
      <dkim><domain>adminkonsoll.no</domain><result>${dkim}</result><selector>resend</selector></dkim>
      <spf><domain>rsend.adminkonsoll.no</domain><result>${spf}</result></spf>
    </auth_results>
  </record>`;

const rapport = ({ domene = "adminkonsoll.no", poster = post("192.0.2.10", 3, "pass", "pass"), id = "rapport-1", topp = '<?xml version="1.0" encoding="UTF-8" ?>' } = {}) =>
  `${topp}
<feedback>
  <version>1.0</version>
  <report_metadata>
    <org_name>eksempel-mottaker.test</org_name>
    <email>dmarc@eksempel-mottaker.test</email>
    <report_id>${id}</report_id>
    <date_range><begin>1797724800</begin><end>1797811199</end></date_range>
  </report_metadata>
  <policy_published>
    <domain>${domene}</domain>
    <adkim>r</adkim><aspf>r</aspf><p>none</p><sp>none</sp><pct>100</pct><np>none</np>
  </policy_published>
  ${poster}
</feedback>`;

// En zip-fil med filene, pakket (8) eller lagret (0). descriptor: størrelsene står ikke i det
// lokale hodet, men i en «data descriptor» etter dataene (slik mange programmer lager zip).
type ZipFil = { navn: string; data: Buffer; metode?: number; flagg?: number; crc?: number; storrelse?: number; descriptor?: boolean };
function lagZip(filer: ZipFil[]): Buffer {
  const lokale: Buffer[] = [];
  const katalog: Buffer[] = [];
  let pos = 0;
  for (const f of filer) {
    const metode = f.metode ?? 8;
    const pakket = metode === 8 ? deflateRawSync(f.data) : f.data;
    const crc = f.crc ?? crc32(f.data);
    const storrelse = f.storrelse ?? f.data.length;
    const navn = Buffer.from(f.navn, "latin1");
    const flagg = (f.flagg ?? 0) | (f.descriptor ? 8 : 0);
    const lokal = Buffer.alloc(30);
    lokal.writeUInt32LE(0x04034b50, 0);
    lokal.writeUInt16LE(20, 4);
    lokal.writeUInt16LE(flagg, 6);
    lokal.writeUInt16LE(metode, 8);
    lokal.writeUInt32LE(f.descriptor ? 0 : crc, 14);
    lokal.writeUInt32LE(f.descriptor ? 0 : pakket.length, 18);
    lokal.writeUInt32LE(f.descriptor ? 0 : storrelse, 22);
    lokal.writeUInt16LE(navn.length, 26);
    const deler = [lokal, navn, pakket];
    if (f.descriptor) {
      const d = Buffer.alloc(16);
      d.writeUInt32LE(0x08074b50, 0);
      d.writeUInt32LE(crc, 4);
      d.writeUInt32LE(pakket.length, 8);
      d.writeUInt32LE(storrelse, 12);
      deler.push(d);
    }
    const k = Buffer.alloc(46);
    k.writeUInt32LE(0x02014b50, 0);
    k.writeUInt16LE(20, 4);
    k.writeUInt16LE(20, 6);
    k.writeUInt16LE(flagg, 8);
    k.writeUInt16LE(metode, 10);
    k.writeUInt32LE(crc, 16);
    k.writeUInt32LE(pakket.length, 20);
    k.writeUInt32LE(storrelse, 24);
    k.writeUInt16LE(navn.length, 28);
    k.writeUInt32LE(pos, 42);
    katalog.push(k, navn);
    const lokalt = Buffer.concat(deler);
    lokale.push(lokalt);
    pos += lokalt.length;
  }
  const kat = Buffer.concat(katalog);
  const eocd = Buffer.alloc(22);
  eocd.writeUInt32LE(0x06054b50, 0);
  eocd.writeUInt16LE(filer.length, 8);
  eocd.writeUInt16LE(filer.length, 10);
  eocd.writeUInt32LE(kat.length, 12);
  eocd.writeUInt32LE(pos, 16);
  return Buffer.concat([...lokale, kat, eocd]);
}
const feil = (fn: () => unknown) => {
  try {
    fn();
  } catch (e) {
    return (e as Error).message;
  }
  return null;
};

describe("emnet i en DMARC-rapport", () => {
  it("kjennes igjen på «Report Domain: … Submitter: …» (RFC 7489)", () => {
    expect(erDmarcEmne("Report domain: adminkonsoll.no Submitter: google.com Report-ID: 4821937465019283746")).toBe(true);
    expect(erDmarcEmne("Report Domain: adminkonsoll.no Submitter: protection.outlook.com Report-ID: <abc@example.com>")).toBe(true);
    expect(erDmarcEmne("[Preview] Report Domain: adminkonsoll.no Submitter: eksempel.test Report-ID: 1")).toBe(true);
    expect(erDmarcEmne("Spørsmål om faktura")).toBe(false);
    expect(erDmarcEmne("Report domain: adminkonsoll.no")).toBe(false);
    expect(erDmarcEmne("")).toBe(false);
    expect(erDmarcEmne(null)).toBe(false);
  });
});

describe("rapporten", () => {
  const forventet = {
    rapportor: "eksempel-mottaker.test",
    rapportor_epost: "dmarc@eksempel-mottaker.test",
    rapport_id: "rapport-1",
    domene: "adminkonsoll.no",
    fra: 1797724800,
    til: 1797811199,
    regel: { p: "none", sp: "none", np: "none", adkim: "r", aspf: "r", pct: 100 },
    rader: [
      {
        ip: "192.0.2.10",
        antall: 3,
        disposisjon: "none",
        dkim: "pass",
        spf: "pass",
        header_from: "adminkonsoll.no",
        envelope_from: "",
        dkim_resultater: [{ domene: "adminkonsoll.no", selektor: "resend", resultat: "pass" }],
        spf_resultater: [{ domene: "rsend.adminkonsoll.no", resultat: "pass" }],
        grunner: [],
      },
    ],
  };

  it("leses fra XML, gzip og zip (pakket, lagret og med data descriptor)", () => {
    const xml = Buffer.from(rapport());
    expect(lesRapport(xml, DOMENER)).toEqual(forventet);
    expect(lesRapport(gzipSync(xml), DOMENER)).toEqual(forventet);
    expect(lesRapport(lagZip([{ navn: "eksempel-mottaker.test!adminkonsoll.no!1797724800!1797811199.xml", data: xml }]), DOMENER)).toEqual(forventet);
    expect(lesRapport(lagZip([{ navn: "rapport.XML", data: xml, metode: 0 }]), DOMENER)).toEqual(forventet);
    expect(lesRapport(lagZip([{ navn: "rapport.xml", data: xml, descriptor: true }]), DOMENER)).toEqual(forventet);
    // Andre filer i zip-fila hoppes over; den første XML-fila er rapporten.
    expect(lesRapport(lagZip([{ navn: "les-meg.txt", data: Buffer.from("hei") }, { navn: "mappe/rapport.xml", data: xml }]), DOMENER)).toEqual(forventet);
  });

  it("med flere rader, grunnene, avsenderen i konvolutten og resultatene som ikke er pass", () => {
    const poster =
      post("192.0.2.10", 5, "pass", "fail") +
      post("203.0.113.5", 2, "fail", "softfail", "<reason><type>forwarded</type><comment>videresendt</comment></reason>").replace(
        "</header_from>",
        "</header_from><envelope_from>Eksempel.test</envelope_from>",
      );
    const r = lesRapport(Buffer.from(rapport({ poster })), DOMENER);
    expect(r.rader.map((x) => [x.ip, x.antall, x.dkim, x.spf, x.envelope_from])).toEqual([
      ["192.0.2.10", 5, "pass", "fail", ""],
      ["203.0.113.5", 2, "fail", "fail", "eksempel.test"],
    ]);
    expect(r.rader[1]!.grunner).toEqual([{ type: "forwarded", kommentar: "videresendt" }]);
    expect(r.rader[1]!.spf_resultater).toEqual([{ domene: "rsend.adminkonsoll.no", resultat: "softfail" }]);
  });

  it("gjelder bare domenene appen sender fra (også underdomener), aldri et toppdomene", () => {
    expect(feil(() => lesRapport(Buffer.from(rapport({ domene: "example.com" })), DOMENER))).toBe("Rapporten gjelder et annet domene (example.com)");
    expect(lesRapport(Buffer.from(rapport({ domene: "Mail.AdminKonsoll.no" })), DOMENER).domene).toBe("mail.adminkonsoll.no");
    expect(erVaartDomene("adminkonsoll.no", ["adminkonsoll.no"])).toBe(true);
    expect(erVaartDomene("mail.adminkonsoll.no", ["adminkonsoll.no"])).toBe(true);
    expect(erVaartDomene("adminkonsoll.no", ["mail.adminkonsoll.no"])).toBe(true);
    expect(erVaartDomene("no", ["adminkonsoll.no"])).toBe(false);
    expect(erVaartDomene("evil-adminkonsoll.no", ["adminkonsoll.no"])).toBe(false);
    expect(erVaartDomene("adminkonsoll.no.example.com", ["adminkonsoll.no"])).toBe(false);
  });

  it("mangler noe, eller er det ikke en DMARC-rapport, leses den ikke", () => {
    expect(feil(() => lesRapport(Buffer.from("<html><body>hei</body></html>"), DOMENER))).toBe("Vedlegget er ikke en DMARC-rapport");
    expect(feil(() => lesRapport(Buffer.from(rapport().replace("<report_id>rapport-1</report_id>", "")), DOMENER))).toBe(
      "Rapporten mangler rapportøren, id-en eller domenet",
    );
    expect(feil(() => lesRapport(Buffer.from(rapport().replace("<begin>1797724800</begin>", "<begin>i går</begin>")), DOMENER))).toBe("Rapporten har ikke perioden");
    expect(feil(() => lesRapport(Buffer.from(rapport().replace("<begin>1797724800</begin>", "<begin>1797811199999</begin>")), DOMENER))).toBe("Rapporten har ikke perioden");
    expect(feil(() => lesRapport(Buffer.from(rapport({ poster: post("192.0.2.1", -1, "pass", "pass") })), DOMENER))).toBe("Rapporten har ikke antallet");
    expect(feil(() => lesRapport(Buffer.from(rapport({ poster: post("192.0.2.1", 1, "pass", "pass").repeat(MAKS_RADER + 1) })), DOMENER))).toBe("Rapporten har for mange rader");
    expect(lesRapport(Buffer.from(rapport({ poster: "" })), DOMENER).rader).toEqual([]);
  });

  it("tegnene: navngitte og tall, ukjente står som de står, uten NUL-tegn, og med prefiks for navnerommet", () => {
    const xml = rapport()
      .replace("<org_name>eksempel-mottaker.test</org_name>", "<org_name>Eksempel &amp; S&#248;nn &#x41;S &ukjent; &#0;\u0000</org_name>")
      .replace("<feedback>", '<d:feedback xmlns:d="urn:ietf:params:xml:ns:dmarc-2.0" ekstra=\'a > b\'>')
      .replace("</feedback>", "</d:feedback>")
      .replace("<version>1.0</version>", "<!-- kommentar <feedback> --><version><![CDATA[1.0 <x>]]></version>");
    expect(lesRapport(Buffer.from(`\uFEFF${xml}`), DOMENER).rapportor).toBe("Eksempel & Sønn AS &ukjent; &#0;");
  });

  it("lange tekster kortes inn uten å dele et tegn i to (en halv emoji er ugyldig JSON for Postgres)", () => {
    const navn = `${"a".repeat(254)}😀 og mer`;
    const r = lesRapport(Buffer.from(rapport().replace("<org_name>eksempel-mottaker.test</org_name>", `<org_name>${navn}</org_name>`)), DOMENER);
    expect(r.rapportor).toBe("a".repeat(254));
    expect(JSON.stringify(r.rapportor)).not.toMatch(/\\ud83d/);
    const kort = lesRapport(Buffer.from(rapport().replace("<org_name>eksempel-mottaker.test</org_name>", `<org_name>${"a".repeat(253)}😀</org_name>`)), DOMENER);
    expect(kort.rapportor).toBe(`${"a".repeat(253)}😀`);
  });
});

describe("filer som er laget for å skade", () => {
  const xml = Buffer.from(rapport());

  it("zip-bomber og gzip-bomber stopper ved grensen", () => {
    const nuller = Buffer.alloc(MAKS_XML + 1024 * 1024);
    expect(feil(() => pakkUt(gzipSync(nuller)))).toBe("Rapporten er for stor utpakket");
    // Størrelsen i katalogen er sann, eller lyver.
    expect(feil(() => pakkUt(lagZip([{ navn: "bombe.xml", data: nuller }])))).toBe("Rapporten er for stor utpakket");
    expect(feil(() => pakkUt(lagZip([{ navn: "bombe.xml", data: nuller, storrelse: 100 }])))).toBe("Rapporten er for stor utpakket");
    expect(feil(() => pakkUt(Buffer.concat([xml, Buffer.alloc(MAKS_XML)])))).toBe("Rapporten er for stor");
  });

  it("ødelagte, krypterte og ukjente zip-filer leses ikke", () => {
    const zip = lagZip([{ navn: "rapport.xml", data: xml }]);
    expect(feil(() => pakkUt(lagZip([{ navn: "rapport.xml", data: xml, crc: 1 }])))).toBe("Zip-fila er ødelagt");
    expect(feil(() => pakkUt(lagZip([{ navn: "rapport.xml", data: xml, storrelse: xml.length - 1 }])))).toBe("Zip-fila er ødelagt");
    expect(feil(() => pakkUt(zip.subarray(0, zip.length - 30)))).toBe("Zip-fila er ødelagt");
    expect(feil(() => pakkUt(zip.subarray(0, 40)))).toBe("Zip-fila er ødelagt");
    expect(feil(() => pakkUt(lagZip([{ navn: "rapport.xml", data: xml, flagg: 1 }])))).toBe("Zip-fila er kryptert");
    expect(feil(() => pakkUt(lagZip([{ navn: "rapport.xml", data: xml, metode: 12 }])))).toBe("Zip-fila er pakket på en måte som ikke leses");
    expect(feil(() => pakkUt(lagZip([{ navn: "rapport.txt", data: xml }])))).toBe("Fant ingen rapport (XML) i zip-fila");
    expect(feil(() => pakkUt(lagZip([{ navn: "rapport.xml", data: xml, storrelse: 0xffffffff }])))).toBe("Zip64 leses ikke");
    // Den sentrale katalogen peker utenfor fila.
    const skadet = Buffer.from(zip);
    skadet.writeUInt32LE(0x7fffffff, skadet.length - 6);
    expect(feil(() => pakkUt(skadet))).toBe("Zip-fila er ødelagt");
    // Ødelagt gzip.
    expect(feil(() => pakkUt(Buffer.from([0x1f, 0x8b, 8, 0, 1, 2, 3, 4, 5, 6, 7])))).toBe("Rapporten kunne ikke pakkes ut");
  });

  it("DOCTYPE og ENTITY leses ikke (XXE og «billion laughs»)", () => {
    const xxe = '<?xml version="1.0"?><!DOCTYPE feedback [<!ENTITY xxe SYSTEM "file:///etc/passwd">]><feedback><report_metadata><org_name>&xxe;</org_name></report_metadata></feedback>';
    expect(feil(() => lesRapport(Buffer.from(xxe), DOMENER))).toBe("XML med DOCTYPE eller ENTITY leses ikke");
    const latter = '<!DOCTYPE lol [<!ENTITY lol "lol"><!ENTITY lol2 "&lol;&lol;&lol;&lol;&lol;&lol;&lol;&lol;&lol;&lol;">]><feedback>&lol2;</feedback>';
    expect(feil(() => lesXml(latter))).toBe("XML med DOCTYPE eller ENTITY leses ikke");
  });

  it("ugyldig XML, for dyp og med for mange elementer", () => {
    expect(feil(() => lesXml("<a><b></a></b>"))).toBe("XML-en er ugyldig");
    expect(feil(() => lesXml("<a></a><b></b>"))).toBe("XML-en er ugyldig");
    expect(feil(() => lesXml("tekst<a></a>"))).toBe("XML-en er ugyldig");
    expect(feil(() => lesXml("<a></a>tekst"))).toBe("XML-en er ugyldig");
    expect(feil(() => lesXml("<a><!-- aldri lukket</a>"))).toBe("XML-en er ugyldig");
    expect(feil(() => lesXml('<a x="aldri lukket></a>'))).toBe("XML-en er ugyldig");
    expect(feil(() => lesXml("<a>"))).toBe("XML-en er ugyldig");
    expect(feil(() => lesXml(""))).toBe("XML-en er ugyldig");
    expect(feil(() => lesXml("<a>< b></a>"))).toBe("XML-en er ugyldig");
    expect(feil(() => lesXml("<1a></1a>"))).toBe("XML-en er ugyldig");
    expect(feil(() => lesXml("<a>".repeat(33) + "</a>".repeat(33)))).toBe("XML-en er for dyp");
    expect(lesXml("<a>".repeat(32) + "</a>".repeat(32)).navn).toBe("a");
    expect(feil(() => lesXml(`<a>${"<b/>".repeat(200_000)}</a>`))).toBe("Rapporten har for mange elementer");
    expect(lesXml("<a><b/><c>x</c></a>")).toEqual({ navn: "a", tekst: "", barn: [{ navn: "b", tekst: "", barn: [] }, { navn: "c", tekst: "x", barn: [] }] });
  });

  it("bruker kort tid også på XML som er laget for å være treg", () => {
    const start = Date.now();
    for (const x of [
      "<".repeat(1_000_000),
      "<a".repeat(500_000),
      '<a x="'.repeat(300_000),
      "<?".repeat(500_000),
      "<!--".repeat(300_000),
      "<![CDATA[".repeat(200_000),
      `<a>${"&#".repeat(500_000)}</a>`,
      `<a>${"&amp;".repeat(500_000)}</a>`,
      `<a>${" ".repeat(2_000_000)}</a>`,
      `<a>${"<b>x</b>".repeat(150_000)}</a>`,
    ])
      feil(() => lesXml(x));
    expect(Date.now() - start).toBeLessThan(5000);
  });

  it("finnRapport tar den første som kan leses, og fanger alle feil", () => {
    const god = { filnavn: "rapport.xml.gz", type: "application/gzip", innhold: gzipSync(xml) };
    const pdf = { filnavn: "faktura.pdf", type: "application/pdf", innhold: Buffer.from("%PDF-1.7") };
    expect(finnRapport([pdf, god], DOMENER)).toEqual({ rapport: expect.objectContaining({ rapport_id: "rapport-1" }) });
    expect(finnRapport([pdf], DOMENER)).toEqual({ feil: "XML-en er ugyldig" });
    expect(finnRapport([], DOMENER)).toEqual({ feil: "E-posten har ingen rapport som vedlegg" });
    expect(finnRapport([{ filnavn: null, type: "x", innhold: null as unknown as Buffer }], DOMENER)).toEqual({ feil: "Rapporten kunne ikke leses" });
  });
});

describe("forslaget om å stramme inn regelen (Plattform → Drift → E-post)", () => {
  // Summene regnes ut i databasen (admin_dmarc, testet i db/tests/91_innboks.sql).
  const summer = (domene: Partial<DmarcSummer["domener"][number]> = {}): DmarcSummer => ({
    dager: 30,
    rapporter: 14,
    antall: 28,
    bestatt: 28,
    rapportorer: ["eksempel-mottaker.test"],
    siste_feil: null,
    domener: [
      { domene: "adminkonsoll.no", regel: { p: "none" }, rapporter: 14, antall: 28, bestatt: 28, fra: "2026-12-14T00:00:00+00:00", til: "2026-12-27T23:59:59+00:00", dager_med_rapporter: DAGER_FOR_STRENGERE, ...domene },
    ],
    kilder: [],
    siste: [],
  });
  const kan = (d: Partial<DmarcSummer["domener"][number]> = {}) => dmarcOversikt(summer(d)).domener[0]!.kan_strammes;

  it("når alt har bestått med p=none i rapportene for minst så mange døgn", () => {
    expect(kan()).toBe(true);
    expect(dmarcOversikt(summer())).toMatchObject({ dager: 30, rapporter: 14, rapportorer: ["eksempel-mottaker.test"], domener: [{ domene: "adminkonsoll.no", kan_strammes: true }] });
    expect(kan({ dager_med_rapporter: DAGER_FOR_STRENGERE - 1 })).toBe(false);
    expect(kan({ bestatt: 27 })).toBe(false);
    expect(kan({ antall: 0, bestatt: 0 })).toBe(false);
    expect(kan({ regel: { p: "quarantine" } })).toBe(false);
    expect(kan({ regel: {} })).toBe(false);
  });
});
