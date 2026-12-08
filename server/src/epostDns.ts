// E-post fra domenet (docs/domene.md): DKIM-nøkkelen fra Resend, DMARC-oppføringen og MX for
// avsenderdomenet, slått opp i DNS fra API-et og vist under Plattform → Drift. Uten DMARC består
// e-posten DKIM og SPF, men Outlook og Hotmail kan ikke knytte det til avsenderen: de viser «We
// can't verify this email came from the sender» og legger den ofte i søppelposten. Uten MX tar
// domenet ikke imot e-post, så svar og DMARC-rapporter kommer ikke frem.
import { resolveMx, resolveTxt } from "node:dns/promises";

type Oppslag = (navn: string) => Promise<string[][]>;
type MxOppslag = (navn: string) => Promise<{ exchange: string; priority: number }[]>;
let slaOpp: Oppslag = resolveTxt;
let slaOppMx: MxOppslag = resolveMx;
// For testene: DNS byttet ut.
export function settDnsOppslag(fn: Oppslag, mx: MxOppslag = resolveMx) {
  slaOpp = fn;
  slaOppMx = mx;
}

export type Domenesjekk = {
  domene: string;
  adresse: string;
  dkim: { ok: boolean; navn: string; feil: string | null };
  dmarc: { ok: boolean; navn: string; verdi: string | null; alle: string[]; policy: string | null; feil: string | null; forslag: string };
  mx: { ok: boolean; navn: string; verdier: string[]; null_mx: boolean; feil: string | null };
};

// Et oppslag med tidsfrist. Et navn uten oppføringer gir null; andre feil (tidsavbrudd, DNS svarer
// ikke) kommer med som feil.
async function oppslag<T>(fn: () => Promise<T>): Promise<{ svar: T | null; feil: string | null }> {
  let tid: ReturnType<typeof setTimeout> | undefined;
  try {
    const svar = await Promise.race([
      fn(),
      new Promise<never>((_, nei) => {
        tid = setTimeout(() => nei(new Error("DNS svarte ikke innen 5 sekunder")), 5000);
      }),
    ]);
    return { svar, feil: null };
  } catch (e) {
    const kode = (e as { code?: string }).code;
    if (kode === "ENOTFOUND" || kode === "ENODATA") return { svar: null, feil: null };
    return { svar: null, feil: (e as Error).message || "Oppslaget feilet" };
  } finally {
    clearTimeout(tid);
  }
}

// TXT-oppføringene for et navn (delene i hver satt sammen).
async function txt(navn: string): Promise<{ verdier: string[]; feil: string | null }> {
  const r = await oppslag(() => slaOpp(navn));
  return { verdier: (r.svar ?? []).map((deler) => deler.join("")), feil: r.feil };
}

// MX for domenet, laveste prioritet først. «0 .» (null MX, RFC 7505) betyr at domenet ikke tar imot
// e-post; Node gir da en tom exchange. Ingen MX regnes også som feil: da prøver avsendere domenets
// egen adresse, og den går som regel til nettsiden, ikke til en e-posttjeneste.
async function mx(domene: string): Promise<Domenesjekk["mx"]> {
  const r = await oppslag(() => slaOppMx(domene));
  const poster = [...(r.svar ?? [])].sort((a, b) => a.priority - b.priority);
  const nullMx = poster.some((p) => p.exchange === "" || p.exchange === ".");
  return {
    ok: poster.length > 0 && !nullMx,
    navn: domene,
    verdier: poster.map((p) => `${p.priority} ${p.exchange || "."}`),
    null_mx: nullMx,
    feil: r.feil,
  };
}

// DKIM: nøkkelen Resend signerer med (resend._domainkey). DMARC: én oppføring som begynner med
// v=DMARC1 og har en policy (p=none, quarantine eller reject); flere oppføringer er det samme som
// ingen (RFC 7489, 6.6.3), og alle viser hvilke som står der. Forslaget er oppføringen i
// docs/domene.md, med rapportene til avsenderadressen.
export async function sjekkEpostdomene(adresse: string): Promise<Domenesjekk> {
  const domene = (adresse.split("@")[1] ?? adresse).toLowerCase();
  const dkimNavn = `resend._domainkey.${domene}`;
  const dmarcNavn = `_dmarc.${domene}`;
  const [dkim, dmarc, mottak] = await Promise.all([txt(dkimNavn), txt(dmarcNavn), mx(domene)]);
  const dmarcer = dmarc.verdier.filter((v) => /^\s*v=DMARC1\s*(;|$)/i.test(v)).map((v) => v.trim());
  const verdi = dmarcer.length === 1 ? dmarcer[0]! : null;
  const policy = verdi?.match(/(?:^|;)\s*p\s*=\s*(none|quarantine|reject)\s*(?:;|$)/i)?.[1]?.toLowerCase() ?? null;
  return {
    domene,
    adresse,
    dkim: { ok: dkim.verdier.some((v) => /(^|;)\s*p=[A-Za-z0-9+/]/.test(v)), navn: dkimNavn, feil: dkim.feil },
    dmarc: {
      ok: Boolean(policy),
      navn: dmarcNavn,
      verdi: verdi ?? (dmarcer.length > 1 ? `${dmarcer.length} DMARC-oppføringer (det skal bare være én)` : null),
      alle: dmarcer,
      policy,
      feil: dmarc.feil,
      forslag: `v=DMARC1; p=none; rua=mailto:${adresse}; adkim=r; aspf=r`,
    },
    mx: mottak,
  };
}

// Avsenderadressen og reserveadressen (config.epostAvsender og epostAvsenderReserve), ett domene
// én gang.
export async function sjekkEpostdomener(adresser: (string | undefined | null)[]): Promise<Domenesjekk[]> {
  const unike = new Map<string, string>();
  for (const a of adresser) {
    if (!a) continue;
    const d = (a.split("@")[1] ?? a).toLowerCase();
    if (!unike.has(d)) unike.set(d, a);
  }
  return Promise.all([...unike.values()].map(sjekkEpostdomene));
}
