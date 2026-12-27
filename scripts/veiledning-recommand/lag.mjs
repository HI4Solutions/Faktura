// Lager veiledningen «EHF med Recommand» (landingsside/veiledninger/recommand-ehf.pdf):
// skjermbilder av Admin Konsoll med eksempeldata (appen fra web/, med et falskt API og uten
// innlogging), satt inn i veiledning.html, som skrives ut til PDF med Chromium.
// Kjør: node scripts/veiledning-recommand/lag.mjs   (etter npm ci i web/; mangler Chromium: npx playwright install chromium i web/)
import { createRequire } from "node:module";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";

const HER = fileURLToPath(new URL(".", import.meta.url));
const ROT = join(HER, "..", "..");
const WEB = join(ROT, "web");
const req = createRequire(join(WEB, "package.json"));
const { createServer } = await import(pathToFileURL(req.resolve("vite")).href);
const { chromium } = req("playwright");
const UT = join(ROT, "landingsside", "veiledninger", "recommand-ehf.pdf");
const BILDER = await mkdtemp(join(tmpdir(), "veiledning-"));

// Innloggingen (Firebase) byttes ut med en som alltid er logget inn.
const STUB_AUTH = `
const bruker = { uid: "u1", email: "kari@eksempel.no", emailVerified: true, displayName: "Kari Nordmann", getIdToken: async () => "t", reload: async () => {} };
export const getAuth = () => ({ currentUser: bruker, languageCode: "no" });
export const onIdTokenChanged = (a, cb) => { setTimeout(() => cb(bruker), 0); return () => {}; };
export const signOut = async () => {};
const ingen = async () => { throw new Error("ikke i veiledningen"); };
export const updateProfile = ingen, applyActionCode = ingen, createUserWithEmailAndPassword = ingen, getMultiFactorResolver = ingen,
  sendEmailVerification = ingen, sendPasswordResetEmail = ingen, signInWithCustomToken = ingen, signInWithEmailAndPassword = ingen;
export const multiFactor = () => ({ enrolledFactors: [] });
export const TotpMultiFactorGenerator = {};
`;

// Eksempeldata: Eksempel AS (org.nr. 123 456 785, et nummer som ikke er i bruk) og leverandører
// som ikke finnes.
const dag = (n) => new Date(Date.now() + n * 864e5).toISOString().slice(0, 10);
const ORGNR = "123456785";
const org = {
  id: "o1", type: "foretak", navn: "Eksempel AS", orgnr: ORGNR, verifisering: "verifisert", rolle: "eier", direkte_medlem: true, personal: false, ansatt_id: null,
  funksjoner: ["faktura", "ehf", "gjentakende", "paaminnelser", "bank", "rapporter"], moduler: ["faktura"], avtaler_godtatt: true,
};
const meg = { bruker: { id: "u1", epost: "kari@eksempel.no", navn: "Kari Nordmann", status: "godkjent" }, mfa: true, plattformadmin: false, organisasjoner: [org] };
const rad = (id, leverandor, nr, belop, forfall, x = {}) => ({
  id, type: "faktura", leverandor, leverandor_orgnr: null, fakturanummer: nr, fakturadato: dag(-9), forfallsdato: forfall, valuta: "NOK", belop,
  kid: null, kontonr: null, mottatt: new Date(Date.now() - 36e5).toISOString(), ny: false, betalt: null, har_pdf: true, vedlegg: 0, ...x,
});
const fakturaer = [
  rad("f1", "Kontorvarer Eksempel AS", "2027-118", 1250, dag(14), { ny: true }),
  rad("f2", "Renhold Eksempel AS", "5521", 8437.5, dag(-3), { ny: true }),
  rad("f3", "Nett Eksempel AS", "INV-0091", 699, dag(20)),
  rad("f4", "Kontorvarer Eksempel AS", "2027-097", 312, null, { type: "kreditnota" }),
  rad("f5", "Regnskap Eksempel AS", "3301", 4500, dag(-30), { betalt: dag(-28) }),
];
const ehf = (x = {}) => ({
  tilkoblet: true, leverandor: "recommand", nokkel_id: "eksempel", selskap: "Eksempel AS", orgnr: ORGNR, verifisert: true, tar_imot: true, sender: true,
  mottak: true, mottak_status: "aktiv", mottak_feil: null, siste_feil: null, oppdatert: new Date().toISOString(), ...x,
});

function svar(sti, variant) {
  if (sti === "/meg") return meg;
  if (sti === "/org/o1/innkommende/antall") return { alle: 5, nye: 2, ubetalte: 3, forfalte: 1, mottak: true };
  if (sti === "/org/o1/innkommende")
    return { fakturaer, nye: 2, ubetalte: 3, forfalte: 1, mottak: { tilkoblet: true, paa: true, hentet: new Date(Date.now() - 4 * 6e4).toISOString(), feil: null }, kan_betale: true };
  if (sti === "/org/o1/ehf") return variant === "ny" ? { tilkoblet: false } : ehf();
  if (sti === "/org/o1") return { ...org, kontonr: "12345678903" };
  return undefined;
}

const server = await createServer({
  root: WEB, configFile: join(WEB, "vite.config.ts"), logLevel: "error", server: { host: "127.0.0.1", port: 0, hmr: false },
  plugins: [{
    name: "uten-innlogging", enforce: "pre",
    resolveId: (id) => (id === "firebase/auth" || id === "firebase/app" ? "\0" + id : undefined),
    load: (id) => (id === "\0firebase/auth" ? STUB_AUTH : id === "\0firebase/app" ? "export const initializeApp = () => ({});" : undefined),
  }],
});
await server.listen();
const url = server.resolvedUrls.local[0];
const nettleser = await chromium.launch();

// element: det som skal være med; til: et element lenger ned der bildet slutter (uten tom plass under).
async function bilde(navn, sti, { variant = "", element = ".innhold", til = null, w = 1180, h = 900, gjor = null } = {}) {
  const k = await nettleser.newContext({ viewport: { width: w, height: h }, deviceScaleFactor: 2, locale: "nb-NO", timezoneId: "Europe/Oslo" });
  await k.addInitScript(() => (localStorage.setItem("faktura.tema", "lys"), localStorage.setItem("faktura.org", "o1")));
  const p = await k.newPage();
  p.on("pageerror", (e) => console.log("Feil på siden:", navn, e.message));
  await p.route("**/__/firebase/init.json", (r) => r.fulfill({ json: {} }));
  await p.route("**/api/**", (r) => {
    const d = svar(new URL(r.request().url()).pathname.replace(/^\/api/, ""), variant);
    return d === undefined ? r.fulfill({ status: 404, json: { error: "-" } }) : r.fulfill({ json: d });
  });
  await p.goto(url + sti.replace(/^\//, ""));
  await p.locator(element).first().waitFor();
  await p.waitForTimeout(700);
  if (gjor) await gjor(p);
  await p.evaluate(() => {
    document.querySelector(".bannere")?.remove();
    document.querySelectorAll("*").forEach((e) => (e.style.animation = "none"));
  });
  const boks = await p.locator(element).first().boundingBox();
  const slutt = til ? await p.locator(til).first().boundingBox() : null;
  const clip = slutt ? { ...boks, height: slutt.y + slutt.height + 24 - boks.y } : boks;
  await p.screenshot({ path: join(BILDER, `${navn}.png`), clip });
  await k.close();
}

await bilde("koble-til", "/innstillinger?fane=faktura&del=ehf", {
  variant: "ny",
  element: ".innhold .kort",
  gjor: async (p) => {
    await p.getByRole("button", { name: "Koble til Recommand" }).click();
    const felt = p.locator(".ehf-skjema input");
    await felt.nth(0).fill("eksempel-nokkel-id");
    await felt.nth(1).fill("eksempel-hemmelighet");
  },
});
await bilde("valgene", "/innstillinger?fane=faktura&del=ehf", { element: ".innhold .kort" });
await bilde("innkommende", "/innkommende", { element: ".innhold", til: ".innhold .kort.tabell" });
await server.close();

// Veiledningen med skjermbildene, skrevet ut til PDF.
const side = await (await nettleser.newContext()).newPage();
await side.goto(pathToFileURL(join(HER, "veiledning.html")).href + `?bilder=${encodeURIComponent(pathToFileURL(BILDER).href)}`);
await side.evaluate(() => document.fonts.ready);
await side.waitForFunction(() => [...document.images].every((i) => i.complete && i.naturalWidth > 0));
await side.pdf({
  path: UT,
  format: "A4",
  printBackground: true,
  displayHeaderFooter: true,
  headerTemplate: "<span></span>",
  footerTemplate:
    '<div style="width:100%;font:8px Helvetica,Arial,sans-serif;color:#6b7591;padding:0 16mm;display:flex;justify-content:space-between">' +
    '<span>Admin Konsoll · EHF med Recommand</span><span><span class="pageNumber"></span> av <span class="totalPages"></span></span></div>',
  margin: { top: "14mm", bottom: "16mm", left: "0", right: "0" },
});
await nettleser.close();
await rm(BILDER, { recursive: true, force: true });
console.log(`Lagret ${UT}`);
