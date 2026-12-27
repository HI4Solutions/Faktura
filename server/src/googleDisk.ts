// Google Disk: OAuth med scope drive.file (bare filer appen selv lager, og mapper
// brukeren velger i Google Picker), kryptert refresh token (Cloud KMS) og kopi av
// fakturaene. En bruker kan koble flere Google-kontoer (privat og jobb), og hver organisasjon
// kopieres til sin egen konto og sin egen mappe: rett i mappen brukeren har valgt for
// organisasjonen, eller i «Admin Konsoll/<organisasjon>/<år>/» (0141_disk_per_organisasjon.sql).
import { Hono, type Context } from "hono";
import { createHmac, randomBytes, timingSafeEqual } from "node:crypto";
import { dekrypter, krypter } from "./kryptering.js";
import { z } from "zod";
import { appUrler, appUrlFra } from "./appadresse.js";
import { config } from "./config.js";
import { alle, en, somBruker, somSystem, type Db } from "./db.js";
import { ApiFeil } from "./feil.js";
import { ikkePaa } from "./funksjoner.js";
import { leggIKo } from "./tjenester.js";

// drive.file gir bare tilgang til filer appen selv lager; e-post viser hvilken konto som er koblet.
const SCOPE = "openid email https://www.googleapis.com/auth/drive.file";
const ROTMAPPE = "Admin Konsoll";
// Google sender brukeren tilbake til domenet brukeren startet fra (appadresse.ts). Adressen må stå
// under «Authorized redirect URIs» på OAuth-klienten, for hvert av appens domener.
const redirectUri = (appUrl: string) => `${appUrl}/api/offentlig/google/callback`;

export const diskKonfigurert = () =>
  Boolean(config.googleClientId && config.googleClientSecret && config.googleClientSecret !== "ikke-satt");

// --- Signert state, så callbacken vet hvilken bruker og organisasjon det gjelder ---
// org: organisasjonen som skal kopieres til kontoen som kobles til (valgfritt).
export function signerState(data: { bruker: string; adresse?: string; org?: string }, naa = Date.now()): string {
  const kropp = Buffer.from(JSON.stringify({ ...data, n: randomBytes(8).toString("hex"), exp: naa + 10 * 60_000 })).toString("base64url");
  const sig = createHmac("sha256", config.googleClientSecret ?? "").update(kropp).digest("base64url");
  return `${kropp}.${sig}`;
}

// adresse: domenet brukeren startet fra, når det er et av appens; ellers hoveddomenet.
export function lesState(state: string, naa = Date.now()): { bruker: string; adresse: string; org?: string } {
  const [kropp, sig] = state.split(".");
  if (!kropp || !sig) throw new ApiFeil(400, "Ugyldig state");
  const forventet = createHmac("sha256", config.googleClientSecret ?? "").update(kropp).digest();
  const mottatt = Buffer.from(sig, "base64url");
  if (mottatt.length !== forventet.length || !timingSafeEqual(mottatt, forventet)) throw new ApiFeil(400, "Ugyldig state");
  const d = JSON.parse(Buffer.from(kropp, "base64url").toString());
  if (d.exp < naa) throw new ApiFeil(400, "Koblingen tok for lang tid. Prøv igjen.");
  return {
    bruker: d.bruker,
    adresse: typeof d.adresse === "string" && appUrler().includes(d.adresse) ? d.adresse : config.appUrl,
    ...(typeof d.org === "string" ? { org: d.org } : {}),
  };
}

// Kryptering med Cloud KMS ligger i kryptering.ts (felles med push-varsler).
export { krypter, dekrypter, settKryptering } from "./kryptering.js";

// --- Google-kall ------------------------------------------------------------
export let googleFetch: typeof fetch = (...a) => fetch(...a);
export function settGoogleFetch(f: typeof fetch) {
  googleFetch = f;
}

async function tokenKall(parametre: Record<string, string>) {
  const r = await googleFetch("https://oauth2.googleapis.com/token", {
    method: "POST",
    headers: { "content-type": "application/x-www-form-urlencoded" },
    body: new URLSearchParams({ client_id: config.googleClientId!, client_secret: config.googleClientSecret!, ...parametre }),
  });
  const d: any = await r.json().catch(() => ({}));
  if (!r.ok) {
    const tekst = [d.error, d.error_description].filter(Boolean).join(": ") || String(r.status);
    throw Object.assign(new Error(`Google token: ${tekst}`), { token: true, status: r.status, kode: d.error });
  }
  return d as { access_token: string; refresh_token?: string; id_token?: string };
}

async function drive(token: string, sti: string, init: RequestInit = {}) {
  const r = await googleFetch(`https://www.googleapis.com${sti}`, { ...init, headers: { authorization: `Bearer ${token}`, ...(init.headers ?? {}) } });
  const d: any = await r.json().catch(() => ({}));
  if (!r.ok) throw Object.assign(new Error(`Google Disk: ${d.error?.message ?? r.status}`), { status: r.status, kode: d.error?.errors?.[0]?.reason });
  return d;
}

// Mappenavn kan ikke inneholde skråstrek på Disk; resten er greit.
const mappenavn = (navn: string) => navn.replace(/[\\/]/g, "-").trim() || "Uten navn";

async function lagMappe(token: string, navn: string, forelder?: string): Promise<string> {
  const d = await drive(token, "/drive/v3/files?fields=id&supportsAllDrives=true", {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ name: navn, mimeType: "application/vnd.google-apps.folder", ...(forelder ? { parents: [forelder] } : {}) }),
  });
  return d.id;
}

const q = (s: string) => s.replace(/\\/g, "\\\\").replace(/'/g, "\\'");

async function finnFil(token: string, navn: string, forelder: string): Promise<string | null> {
  const d = await drive(token, `/drive/v3/files?fields=files(id)&supportsAllDrives=true&includeItemsFromAllDrives=true&q=${encodeURIComponent(`name='${q(navn)}' and '${forelder}' in parents and trashed=false`)}`);
  return d.files?.[0]?.id ?? null;
}

// Fakturaen merkes med id-en sin, så samme faktura ikke kopieres to ganger.
async function finnFaktura(token: string, fakturaId: string, forelder: string): Promise<boolean> {
  const sok = `appProperties has { key='faktura_id' and value='${q(fakturaId)}' } and '${forelder}' in parents and trashed=false`;
  const d = await drive(token, `/drive/v3/files?fields=files(id)&supportsAllDrives=true&includeItemsFromAllDrives=true&q=${encodeURIComponent(sok)}`);
  return Boolean(d.files?.length);
}

async function lastOpp(token: string, navn: string, forelder: string, data: Uint8Array, fakturaId: string): Promise<string> {
  const grense = `faktura${randomBytes(8).toString("hex")}`;
  const kropp = Buffer.concat([
    Buffer.from(`--${grense}\r\nContent-Type: application/json; charset=UTF-8\r\n\r\n${JSON.stringify({ name: navn, parents: [forelder], appProperties: { faktura_id: fakturaId } })}\r\n`),
    Buffer.from(`--${grense}\r\nContent-Type: application/pdf\r\n\r\n`),
    Buffer.from(data),
    Buffer.from(`\r\n--${grense}--`),
  ]);
  const d = await drive(token, "/upload/drive/v3/files?uploadType=multipart&fields=id&supportsAllDrives=true", {
    method: "POST",
    headers: { "content-type": `multipart/related; boundary=${grense}` },
    body: kropp,
  });
  return d.id;
}

// --- API-ruter (per bruker, monteres under /api/disk) ---------------------------

// Kan brukeren kopiere organisasjonen (lesetilgang, og Google Disk slått på for den)?
async function sjekkOrganisasjon(db: Db, org: string, aktiv = true) {
  if (!(await en(db, "select faktura.kan($1, 'les') as k", [org]))!.k) throw new ApiFeil(403, "Ingen tilgang");
  if (aktiv && !(await en(db, "select faktura.har_funksjon($1, 'google_disk') as k", [org]))!.k) throw ikkePaa("google_disk");
}

const Mappevalg = z.union([
  z.object({ id: z.string().regex(/^[\w-]{10,200}$/), navn: z.string().trim().min(1).max(200) }),
  z.object({ standard: z.literal(true) }),
]);

export function diskRuter() {
  const r = new Hono();
  const orgParam = (c: Context) => z.string().uuid().parse(c.req.param("org"));

  r.get("/", async (c) => {
    const b = c.get("bruker");
    return c.json(
      await somBruker(b.id, async (db) => ({
        tilgjengelig: diskKonfigurert(),
        // Oppsett for Google Picker i nettleseren (offentlige verdier).
        velger:
          config.googlePickerNokkel && config.googleProsjektnummer && diskKonfigurert()
            ? { klientId: config.googleClientId, nokkel: config.googlePickerNokkel, appId: config.googleProsjektnummer }
            : null,
        // Google-kontoene brukeren har koblet til.
        kontoer: await alle(
          db,
          "select id, google_epost, status, siste_feil, opprettet from faktura.disk_koblinger where bruker_id = faktura.bruker_id() order by opprettet, id",
        ),
        // Organisasjonene: kopieres de, til hvilken konto (konto) og hvilken mappe (mappe: den
        // brukeren valgte, null: «Admin Konsoll/<organisasjon>/<år>»), og feilen hvis mappen ikke virker.
        organisasjoner: await alle(
          db,
          `select o.id, o.navn, o.direkte_medlem, coalesce(d.aktiv, false) as aktiv, d.kobling_id as konto,
                  d.valgt_mappe_navn as mappe, d.feil, d.sist_kopiert
             from faktura.mine_organisasjoner o
             left join faktura.disk_organisasjoner d on d.org_id = o.id and d.bruker_id = faktura.bruker_id()
            where o.rolle is distinct from 'ansatt' and 'google_disk' = any(o.funksjoner)
            order by o.direkte_medlem desc, o.navn`,
        ),
      })),
    );
  });

  // Koble til en Google-konto: { org } for å kopiere den organisasjonen til kontoen, { konto } for å
  // koble til en konto på nytt (Google foreslår den kontoen).
  r.post("/start", async (c) => {
    if (!diskKonfigurert()) throw new ApiFeil(503, "Google Disk er ikke satt opp på plattformen ennå");
    const valg = z
      .object({ org: z.string().uuid().optional(), konto: z.string().uuid().optional() })
      .parse(await c.req.json().catch(() => ({})));
    const b = c.get("bruker");
    const hint = await somBruker(b.id, async (db) => {
      if (valg.org) await sjekkOrganisasjon(db, valg.org);
      if (!valg.konto) return null;
      const k = await en<{ google_epost: string | null }>(db, "select google_epost from faktura.disk_koblinger where id = $1 and bruker_id = faktura.bruker_id()", [
        valg.konto,
      ]);
      if (!k) throw new ApiFeil(404, "Finner ikke Google-kontoen");
      return k.google_epost;
    });
    const adresse = appUrlFra(c);
    const url = new URL("https://accounts.google.com/o/oauth2/v2/auth");
    url.search = new URLSearchParams({
      client_id: config.googleClientId!,
      redirect_uri: redirectUri(adresse),
      response_type: "code",
      scope: SCOPE,
      access_type: "offline",
      prompt: "consent select_account",
      ...(hint ? { login_hint: hint } : {}),
      state: signerState({ bruker: b.id, adresse, ...(valg.org ? { org: valg.org } : {}) }),
    }).toString();
    return c.json({ url: url.toString() });
  });

  // Slå kopieringen av og på for en organisasjon, og velg Google-kontoen den skal til (konto; uten:
  // den den har, ellers den første). Byttes kontoen, brukes standardmappen i den nye kontoen til en
  // annen mappe er valgt (mappen i den gamle kontoen er ikke nødvendigvis delt med den nye).
  r.put("/organisasjoner/:org", async (c) => {
    const org = orgParam(c);
    const valg = z.object({ aktiv: z.boolean(), konto: z.string().uuid().optional() }).parse(await c.req.json());
    const b = c.get("bruker");
    const konto = await somBruker(b.id, async (db) => {
      const kontoer = await alle<{ id: string }>(db, "select id from faktura.disk_koblinger where bruker_id = faktura.bruker_id() order by opprettet, id");
      if (!kontoer.length) throw new ApiFeil(409, "Koble til Google Disk først");
      await sjekkOrganisasjon(db, org, valg.aktiv);
      if (valg.konto && !kontoer.some((k) => k.id === valg.konto)) throw new ApiFeil(404, "Finner ikke Google-kontoen");
      const naa = await en<{ kobling_id: string }>(db, "select kobling_id from faktura.disk_organisasjoner where bruker_id = faktura.bruker_id() and org_id = $1", [org]);
      const ny = valg.konto ?? naa?.kobling_id ?? kontoer[0].id;
      if (!naa) {
        await db.query("insert into faktura.disk_organisasjoner (bruker_id, org_id, kobling_id, aktiv) values (faktura.bruker_id(), $1, $2, $3)", [org, ny, valg.aktiv]);
      } else if (naa.kobling_id !== ny) {
        await db.query(
          `update faktura.disk_organisasjoner set aktiv = $2, kobling_id = $3, valgt_mappe = null, valgt_mappe_navn = null, mappe = null,
                  aarsmapper = '{}', feil = null
            where bruker_id = faktura.bruker_id() and org_id = $1`,
          [org, valg.aktiv, ny],
        );
      } else {
        // Slått på igjen: prøv på nytt, også etter en feil.
        await db.query("update faktura.disk_organisasjoner set aktiv = $2, feil = null where bruker_id = faktura.bruker_id() and org_id = $1", [org, valg.aktiv]);
      }
      return ny;
    });
    if (valg.aktiv) await leggIKo({ type: "disk-synk", bruker_id: b.id, org_id: org });
    return c.json({ aktiv: valg.aktiv, konto });
  });

  // Mappen for organisasjonen: { id, navn } fra Google Picker i nettleseren (fakturaene legges rett
  // i mappen), eller { standard: true } for «Admin Konsoll/<organisasjon>/<år>». Picker gir appen
  // tilgang til mappen selv med drive.file. API-et kan ikke dekryptere Google-tilgangen, så workeren
  // oppdager en mappe som ikke virker, ved neste kopiering, og da står feilen på organisasjonen.
  // Fakturaene kopieres på nytt til den nye mappen (de som alt ligger der, hoppes over).
  r.put("/organisasjoner/:org/mappe", async (c) => {
    const org = orgParam(c);
    const valg = Mappevalg.parse(await c.req.json());
    const mappe = "id" in valg ? valg : { id: null, navn: null };
    const b = c.get("bruker");
    const d = await somBruker(b.id, (db) =>
      en<{ aktiv: boolean }>(
        db,
        `update faktura.disk_organisasjoner set valgt_mappe = $2, valgt_mappe_navn = $3, mappe = null, aarsmapper = '{}', feil = null
          where bruker_id = faktura.bruker_id() and org_id = $1 returning aktiv`,
        [org, mappe.id, mappe.navn],
      ),
    );
    if (!d) throw new ApiFeil(409, "Slå på kopieringen for organisasjonen først");
    if (d.aktiv) await leggIKo({ type: "disk-synk", bruker_id: b.id, org_id: org });
    return c.json({ mappe: mappe.navn });
  });

  // Koble fra én Google-konto: organisasjonene som ble kopiert dit, slutter å kopieres.
  r.delete("/kontoer/:id", async (c) => {
    const id = z.string().uuid().parse(c.req.param("id"));
    const rad = await somBruker(c.get("bruker").id, (db) =>
      en(db, "delete from faktura.disk_koblinger where id = $1 and bruker_id = faktura.bruker_id() returning id", [id]),
    );
    if (!rad) throw new ApiFeil(404, "Finner ikke Google-kontoen");
    return c.body(null, 204);
  });

  // Koble fra alle Google-kontoene.
  r.delete("/", async (c) => {
    const rader = await somBruker(c.get("bruker").id, (db) =>
      alle(db, "delete from faktura.disk_koblinger where bruker_id = faktura.bruker_id() returning id"),
    );
    if (!rader.length) throw new ApiFeil(404, "Google Disk er ikke koblet til");
    return c.body(null, 204);
  });

  return r;
}

// Google sender brukeren hit etter samtykke (monteres under /api/offentlig/google). Er kontoen
// koblet til fra før (samme e-postadresse), får koblingen den nye tilgangen, og mappene finnes på
// nytt ved neste kopiering (de kan være slettet). Den første kontoen får organisasjonene brukeren
// er direkte medlem av; en organisasjon i state kopieres til kontoen som ble koblet til.
export function googleCallback() {
  const r = new Hono();
  r.get("/callback", async (c) => {
    let state: ReturnType<typeof lesState> | null = null;
    try {
      state = lesState(c.req.query("state") ?? "");
    } catch (e) {
      if (!c.req.query("error")) throw e;
    }
    const tilbake = (status: string) => c.redirect(`${state?.adresse ?? config.appUrl}/innstillinger?disk=${status}`);
    if (c.req.query("error") || !state) return tilbake("avbrutt");
    const { bruker, adresse, org } = state;
    const kode = c.req.query("code");
    if (!kode) return tilbake("feil");
    try {
      const t = await tokenKall({ code: kode, grant_type: "authorization_code", redirect_uri: redirectUri(adresse) });
      if (!t.refresh_token) return tilbake("mangler-tilgang");
      let googleEpost: string | null = null;
      try {
        googleEpost = t.id_token ? JSON.parse(Buffer.from(t.id_token.split(".")[1], "base64url").toString()).email ?? null : null;
      } catch {
        googleEpost = null;
      }
      const kryptert = await krypter(t.refresh_token);
      const { orgs, status } = await somBruker(bruker, async (db) => {
        const forste = !(await en(db, "select 1 from faktura.disk_koblinger where bruker_id = faktura.bruker_id() limit 1"));
        const fra = googleEpost
          ? await en<{ id: string }>(db, "select id from faktura.disk_koblinger where bruker_id = faktura.bruker_id() and lower(google_epost) = lower($1)", [
              googleEpost,
            ])
          : null;
        let kobling: string;
        if (fra) {
          kobling = fra.id;
          await db.query("update faktura.disk_koblinger set hemmelighet_kryptert = $2, status = 'aktiv', siste_feil = null, rotmappe = null where id = $1", [
            kobling,
            kryptert,
          ]);
          await db.query("update faktura.disk_organisasjoner set mappe = null, aarsmapper = '{}', feil = null where kobling_id = $1", [kobling]);
        } else {
          kobling = (await en<{ id: string }>(
            db,
            "insert into faktura.disk_koblinger (bruker_id, google_epost, hemmelighet_kryptert) values (faktura.bruker_id(), $1, $2) returning id",
            [googleEpost, kryptert],
          ))!.id;
        }
        if (org) {
          await sjekkOrganisasjon(db, org);
          await db.query(
            `insert into faktura.disk_organisasjoner (bruker_id, org_id, kobling_id) values (faktura.bruker_id(), $1, $2)
             on conflict (bruker_id, org_id) do update set aktiv = true, kobling_id = excluded.kobling_id, mappe = null, aarsmapper = '{}', feil = null,
               valgt_mappe = case when faktura.disk_organisasjoner.kobling_id = excluded.kobling_id then faktura.disk_organisasjoner.valgt_mappe end,
               valgt_mappe_navn = case when faktura.disk_organisasjoner.kobling_id = excluded.kobling_id then faktura.disk_organisasjoner.valgt_mappe_navn end`,
            [org, kobling],
          );
        } else if (forste) {
          // Start med organisasjonene brukeren er direkte medlem av.
          await db.query(
            `insert into faktura.disk_organisasjoner (bruker_id, org_id, kobling_id)
             select faktura.bruker_id(), m.org_id, $1 from faktura.medlemmer m
              where m.bruker_id = faktura.bruker_id() and m.rolle <> 'ansatt' and faktura.har_funksjon(m.org_id, 'google_disk')
                and (m.rolle <> 'tilpasset' or faktura.tilpasset_har(m.org_id, m.bruker_id, 'faktura'))
             on conflict (bruker_id, org_id) do nothing`,
            [kobling],
          );
        }
        const orgs = await alle<{ id: string }>(db, "select org_id as id from faktura.disk_organisasjoner where kobling_id = $1 and aktiv", [kobling]);
        // «konto»: en konto til, som ingen organisasjon bruker ennå (velges for organisasjonene i appen).
        return { orgs, status: orgs.length || forste || fra ? "ok" : "konto" };
      });
      for (const o of orgs) await leggIKo({ type: "disk-synk", bruker_id: bruker, org_id: o.id });
      return tilbake(status);
    } catch (e) {
      console.error(JSON.stringify({ severity: "ERROR", message: "Google Disk-kobling feilet", feil: (e as Error).message }));
      return tilbake("feil");
    }
  });
  return r;
}

// --- Worker: kopier PDF-er til brukernes Disk ------------------------------------

type HentPdf = (db: Db, f: any) => Promise<{ data: Uint8Array }>;
type Filnavn = (f: any) => string;

// Feilene fra Google: tilgangen til kontoen er borte (den må kobles til på nytt), mappen til
// organisasjonen virker ikke (velg mappen på nytt), eller noe midlertidig (prøves igjen). Feil med
// plattformens egen OAuth-klient (invalid_client) gjelder alle og merkes ikke på kontoene, og
// grensene for antall kall gir 403 med en av grunnene under og er midlertidige.
const statusFra = (e: unknown) => (e as { status?: number }).status ?? 0;
const kodeFra = (e: unknown) => (e as { kode?: string }).kode ?? "";
const GRENSER = ["rateLimitExceeded", "userRateLimitExceeded", "dailyLimitExceeded", "sharingRateLimitExceeded"];
const tilgangsfeil = (e: unknown) =>
  (e as { token?: boolean }).token ? ["invalid_grant", "unauthorized_client"].includes(kodeFra(e)) : statusFra(e) === 401;
const mappefeil = (e: unknown) => !(e as { token?: boolean }).token && [403, 404].includes(statusFra(e)) && !GRENSER.includes(kodeFra(e));

type Tilgang = { kobling: string; token: string; rotmappe: string | null };

// Ny tilgang (access token) for Google-kontoen. null: koblingen er borte eller har feil.
async function tilgangFor(db: Db, kobling: string): Promise<Tilgang | null> {
  const k = await en(db, "select rotmappe, hemmelighet_kryptert from faktura.disk_koblinger where id = $1 and status = 'aktiv'", [kobling]);
  if (!k) return null;
  const { access_token } = await tokenKall({ refresh_token: await dekrypter(k.hemmelighet_kryptert), grant_type: "refresh_token" });
  return { kobling, token: access_token, rotmappe: k.rotmappe };
}

// «Admin Konsoll» øverst i kontoen (standardmappen). Er den ikke lagret (ny kobling, eller koblet
// til på nytt), brukes den appen har laget fra før, ellers lages en ny.
async function rotmappeFor(db: Db, t: Tilgang): Promise<string> {
  if (t.rotmappe) return t.rotmappe;
  const ny = (await finnFil(t.token, ROTMAPPE, "root")) ?? (await lagMappe(t.token, ROTMAPPE));
  await db.query("update faktura.disk_koblinger set rotmappe = $2 where id = $1 and rotmappe is null", [t.kobling, ny]);
  t.rotmappe = (await en(db, "select rotmappe from faktura.disk_koblinger where id = $1", [t.kobling]))!.rotmappe;
  return t.rotmappe!;
}

async function mappeFor(db: Db, d: any, t: Tilgang, orgNavn: string, aar: string): Promise<string> {
  let orgMappe: string = d.mappe;
  if (!orgMappe) {
    const rot = await rotmappeFor(db, t);
    const navn = mappenavn(orgNavn);
    orgMappe = (await finnFil(t.token, navn, rot)) ?? (await lagMappe(t.token, navn, rot));
    await db.query("update faktura.disk_organisasjoner set mappe = $3 where bruker_id = $1 and org_id = $2", [d.bruker_id, d.org_id, orgMappe]);
    d.mappe = orgMappe;
  }
  if (d.aarsmapper?.[aar]) return d.aarsmapper[aar];
  const id = (await finnFil(t.token, aar, orgMappe)) ?? (await lagMappe(t.token, aar, orgMappe));
  await db.query(
    "update faktura.disk_organisasjoner set aarsmapper = aarsmapper || jsonb_build_object($3::text, $4::text) where bruker_id = $1 and org_id = $2",
    [d.bruker_id, d.org_id, aar, id],
  );
  d.aarsmapper = { ...(d.aarsmapper ?? {}), [aar]: id };
  return id;
}

async function glemMapper(db: Db, d: any, t: Tilgang) {
  await db.query("update faktura.disk_organisasjoner set mappe = null, aarsmapper = '{}' where bruker_id = $1 and org_id = $2", [d.bruker_id, d.org_id]);
  d.mappe = null;
  d.aarsmapper = {};
  if (t.rotmappe) await db.query("update faktura.disk_koblinger set rotmappe = null where id = $1 and rotmappe = $2", [t.kobling, t.rotmappe]);
  t.rotmappe = null;
}

async function kopierEn(db: Db, d: any, t: Tilgang, f: any, orgNavn: string, hentPdf: HentPdf, filnavn: Filnavn) {
  let mappe: string;
  let navn = filnavn(f);
  if (!d.valgt_mappe) {
    const aar = String(f.fakturadato).slice(0, 4);
    try {
      mappe = await mappeFor(db, d, t, orgNavn, aar);
      // Eldre kopier har ikke faktura-id på seg; da holder det at navnet finnes i mappen.
      if (await finnFil(t.token, navn, mappe)) return;
    } catch (e) {
      // En av mappene appen har laget, er slettet: finn dem (eller lag dem) på nytt, én gang.
      if (statusFra(e) !== 404) throw e;
      await glemMapper(db, d, t);
      mappe = await mappeFor(db, d, t, orgNavn, aar);
      if (await finnFil(t.token, navn, mappe)) return;
    }
  } else {
    // Rett i mappen brukeren valgte for organisasjonen. Bruker flere organisasjoner samme mappe,
    // får filnavnet organisasjonen med, så fakturanumrene ikke blandes.
    mappe = d.valgt_mappe;
    const flere = await en(db, "select count(*) > 1 as flere from faktura.disk_organisasjoner where bruker_id = $1 and aktiv and valgt_mappe = $2", [
      d.bruker_id,
      mappe,
    ]);
    if (flere!.flere) navn = navn.replace(/\.pdf$/, ` - ${mappenavn(orgNavn)}.pdf`);
  }
  if (await finnFaktura(t.token, f.id, mappe)) return; // allerede kopiert (Pub/Sub kan levere to ganger)
  const linjer = await alle(db, "select * from faktura.faktura_linjer where faktura_id = $1 order by rekke", [f.id]);
  const { data } = await hentPdf(db, { ...f, linjer });
  await lastOpp(t.token, navn, mappe, data, f.id);
}

// En feil som ikke går over av seg selv, merkes: på kontoen (tilgangen) eller på organisasjonen
// (mappen), så kopieringen venter til brukeren har rettet den. true: midlertidig, prøv igjen.
async function merkFeil(db: Db, d: { bruker_id: string; org_id: string; kobling_id: string }, e: unknown): Promise<boolean> {
  const melding = (e as Error).message;
  if (tilgangsfeil(e)) {
    await db.query("update faktura.disk_koblinger set status = 'feil', siste_feil = $2 where id = $1", [d.kobling_id, melding]);
  } else if (mappefeil(e)) {
    const feil =
      statusFra(e) === 404
        ? "Finner ikke mappen i Google Disk. Den kan være slettet, eller valgt med en annen Google-konto."
        : `Google Disk tillot ikke kopieringen (${melding.replace(/^Google Disk: /, "")}).`;
    await db.query("update faktura.disk_organisasjoner set feil = $3 where bruker_id = $1 and org_id = $2", [d.bruker_id, d.org_id, feil]);
  } else return true;
  return false;
}

// Ny faktura: kopier til alle brukere som har valgt organisasjonen. En feil hos én
// bruker stopper ikke de andre; midlertidige feil kastes til slutt så Pub/Sub prøver igjen.
export async function kopierTilDisk(fakturaId: string, hentPdf: HentPdf, filnavn: Filnavn) {
  if (!diskKonfigurert()) return;
  const midlertidige: unknown[] = [];
  await somSystem(async (db) => {
    const f = await en(db, "select * from faktura.fakturaer where id = $1", [fakturaId]);
    if (!f || f.status === "utkast") return;
    const org = await en(db, "select navn from faktura.organisasjoner where id = $1", [f.org_id]);
    const mottakere = await alle(
      db,
      `select d.* from faktura.disk_organisasjoner d join faktura.disk_koblinger k on k.id = d.kobling_id
        where d.org_id = $1 and d.aktiv and d.feil is null and k.status = 'aktiv' and faktura.har_funksjon(d.org_id, 'google_disk')`,
      [f.org_id],
    );
    for (const d of mottakere) {
      if (!(await en(db, "select faktura.bruker_kan_lese($1, $2) as k", [d.bruker_id, d.org_id]))!.k) {
        await db.query("update faktura.disk_organisasjoner set aktiv = false where bruker_id = $1 and org_id = $2", [d.bruker_id, d.org_id]);
        continue;
      }
      try {
        const tilgang = await tilgangFor(db, d.kobling_id);
        if (!tilgang) continue;
        await kopierEn(db, d, tilgang, f, org.navn, hentPdf, filnavn);
        await db.query("update faktura.disk_organisasjoner set sist_kopiert = now() where bruker_id = $1 and org_id = $2", [d.bruker_id, d.org_id]);
      } catch (e) {
        if (await merkFeil(db, d, e)) midlertidige.push(e);
      }
    }
  });
  if (midlertidige.length) throw midlertidige[0];
}

// Når en bruker slår på en organisasjon: kopier alle fakturaer som allerede er sendt.
export async function synkOrganisasjon(brukerId: string, orgId: string, hentPdf: HentPdf, filnavn: Filnavn) {
  if (!diskKonfigurert()) return;
  await somSystem(async (db) => {
    const d = await en(db, "select * from faktura.disk_organisasjoner where bruker_id = $1 and org_id = $2 and aktiv and faktura.har_funksjon(org_id, 'google_disk')", [
      brukerId,
      orgId,
    ]);
    if (!d) return;
    if (!(await en(db, "select faktura.bruker_kan_lese($1, $2) as k", [brukerId, orgId]))!.k) return;
    const org = await en(db, "select navn from faktura.organisasjoner where id = $1", [orgId]);
    try {
      const tilgang = await tilgangFor(db, d.kobling_id);
      if (!tilgang) return;
      const fakturaer = await alle(db, "select * from faktura.fakturaer where org_id = $1 and status <> 'utkast' order by fakturadato, fakturanummer", [orgId]);
      for (const f of fakturaer) await kopierEn(db, d, tilgang, f, org.navn, hentPdf, filnavn);
      await db.query("update faktura.disk_organisasjoner set sist_kopiert = now() where bruker_id = $1 and org_id = $2", [brukerId, orgId]);
    } catch (e) {
      if (await merkFeil(db, d, e)) throw e;
    }
  });
}

// Slettede (test)fakturaer: legg kopiene i papirkurven hos alle brukere som har
// organisasjonen koblet, i Google-kontoen organisasjonen kopieres til. Kopier merket med
// faktura-id finnes overalt; eldre kopier uten merke finnes på filnavn i mappene appen selv
// har laget eller fått valgt.
export async function slettFraDisk(orgId: string, fakturaIder: string[], filnavn: Filnavn) {
  if (!diskKonfigurert() || !fakturaIder.length) return;
  const midlertidige: unknown[] = [];
  await somSystem(async (db) => {
    const slettede = await alle(
      db,
      `select rad_id as id, endring ->> 'type' as type, (endring ->> 'fakturanummer')::bigint as fakturanummer
         from faktura.revisjonslogg where org_id = $1 and handling = 'SLETTET' and rad_id = any($2)`,
      [orgId, fakturaIder],
    );
    const org = await en(db, "select navn from faktura.organisasjoner where id = $1", [orgId]);
    const brukere = await alle(
      db,
      `select d.* from faktura.disk_organisasjoner d join faktura.disk_koblinger k on k.id = d.kobling_id
        where d.org_id = $1 and k.status = 'aktiv'`,
      [orgId],
    );
    for (const d of brukere) {
      try {
        const tilgang = await tilgangFor(db, d.kobling_id);
        if (!tilgang) continue;
        const mapper = [tilgang.rotmappe, d.valgt_mappe, d.mappe, ...Object.values(d.aarsmapper ?? {})].filter(Boolean) as string[];
        const filer = new Set<string>();
        for (const f of slettede) {
          const sok = `appProperties has { key='faktura_id' and value='${q(f.id)}' } and trashed=false`;
          const merket = await drive(tilgang.token, `/drive/v3/files?fields=files(id)&supportsAllDrives=true&includeItemsFromAllDrives=true&q=${encodeURIComponent(sok)}`);
          for (const x of merket.files ?? []) filer.add(x.id);
          const navn = filnavn(f);
          const navnene = [navn, navn.replace(/\.pdf$/, ` - ${mappenavn(org?.navn ?? "")}.pdf`)];
          for (const mappe of mapper) {
            const sokNavn = `(${navnene.map((n) => `name='${q(n)}'`).join(" or ")}) and '${mappe}' in parents and trashed=false`;
            const funnet = await drive(tilgang.token, `/drive/v3/files?fields=files(id,appProperties)&supportsAllDrives=true&includeItemsFromAllDrives=true&q=${encodeURIComponent(sokNavn)}`);
            for (const x of funnet.files ?? []) if (!x.appProperties?.faktura_id) filer.add(x.id);
          }
        }
        for (const id of filer) {
          await drive(tilgang.token, `/drive/v3/files/${id}?supportsAllDrives=true&fields=id`, {
            method: "PATCH",
            headers: { "content-type": "application/json" },
            body: JSON.stringify({ trashed: true }),
          });
        }
      } catch (e) {
        if (tilgangsfeil(e) || mappefeil(e))
          console.error(JSON.stringify({ severity: "WARNING", message: "Kunne ikke fjerne slettet faktura fra Disk", feil: (e as Error).message }));
        else midlertidige.push(e);
      }
    }
  });
  if (midlertidige.length) throw midlertidige[0];
}
