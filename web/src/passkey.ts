import { browserSupportsWebAuthn, startAuthentication, startRegistration, WebAuthnAbortService } from "@simplewebauthn/browser";
import { signInWithCustomToken } from "firebase/auth";
import { hentAuth } from "./firebase";
import { api, ApiFeil } from "./api";

export const stotterPasskey = () => browserSupportsWebAuthn();

// SimpleWebAuthn avbryter forrige passkey-forespørsel når en ny starter, også når den
// forrige for lengst er ferdig. I WebKit (Safari og alle nettlesere på iPhone) settes den
// nye forespørselen da i kø til avbrytingen er gjort, og den mister trykket som startet den:
// iPhone viser ingenting, og et nytt trykk hjelper ikke. Derfor glemmes den forrige her
// uten å avbrytes, før og etter hver forespørsel. Kall fn med en gang i trykket.
export async function utenAvbrudd<T>(fn: () => Promise<T>): Promise<T> {
  const tjeneste = WebAuthnAbortService as unknown as { controller?: AbortController };
  tjeneste.controller = undefined;
  try {
    return await fn();
  } finally {
    tjeneste.controller = undefined;
  }
}

async function offentlig(sti: string, kropp?: unknown) {
  const r = await fetch(`/api/offentlig/passkey${sti}`, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify(kropp ?? {}),
    signal: typeof AbortSignal.timeout === "function" ? AbortSignal.timeout(20_000) : undefined, // henger ikke for alltid
  });
  const data = await r.json().catch(() => ({}));
  if (!r.ok) throw new ApiFeil(r.status, data.error ?? `Feil ${r.status}`);
  return data;
}

// Avbrutt av brukeren er ikke en feil som skal vises.
export const erAvbrutt = (e: unknown) => (e as Error)?.name === "AbortError";

// Forklaring på feil fra nettleserens passkey-dialog. NotAllowedError kommer både når
// brukeren avbryter, når tiden går ut, og når nettleseren blokkerer passkeys på siden.
export function passkeyFeil(e: unknown): string {
  const navn = (e as Error)?.name;
  const melding = (e as Error)?.message ?? "";
  if (navn === "NotAllowedError")
    return "Passkey ble avbrutt eller ikke tillatt. Fikk du ikke opp noe vindu, sjekk at adresselinjen viser hengelås og ikke «Ikke sikker» (start nettleseren på nytt om nødvendig), og at enheten har skjermlås, Face ID, Touch ID eller Windows Hello slått på. En passkey virker bare på adressen den ble laget på.";
  if (navn === "InvalidStateError") return "Denne enheten har allerede en passkey for kontoen din.";
  if (navn === "SecurityError") return `Nettleseren godtok ikke domenet for passkey (${melding}). Bruk https://adminkonsoll.no.`;
  if (navn === "NotSupportedError") return "Enheten eller nettleseren støtter ikke passkeys.";
  if (navn === "AbortError") return "Passkey ble avbrutt. Trykk på knappen for å prøve igjen.";
  if (navn === "TimeoutError") return "Fikk ikke svar fra Admin Konsoll i tide. Sjekk nettet og prøv igjen.";
  if (navn === "TypeError" && /fetch|load failed|network/i.test(melding)) return "Fikk ikke kontakt med Admin Konsoll. Sjekk nettet og prøv igjen.";
  return melding || "Noe gikk galt med passkey.";
}

// En forespørsel som venter fra før (Chrome avviser en ny mens vinduet er oppe): ikke en feil.
export const venterAllerede = (e: unknown) => /pending/i.test((e as Error)?.message ?? "");

// Utfordringen fra serveren hentes på forhånd (den er gyldig i fem minutter), så trykket på
// «Logg inn med passkey» kan åpne passkey-vinduet med en gang. Må den hentes etter trykket,
// kan Safari og iPhone miste trykket og la være å vise vinduet.
type Utfordring = { utfordring_id: string; valg: any; hentet: number };
const FERSK = 4 * 60_000;
let forberedt: Utfordring | null = null;
let henter: Promise<Utfordring> | null = null;
const fersk = (u: Utfordring | null) => (u && Date.now() - u.hentet < FERSK ? u : null);

export function forberedPasskey(): Promise<Utfordring> {
  const u = fersk(forberedt);
  if (u) return Promise.resolve(u);
  henter ??= offentlig("/start")
    .then((s) => (forberedt = { ...s, hentet: Date.now() }))
    .finally(() => {
      henter = null;
    });
  return henter;
}

// Kall den rett fra trykket: med en utfordring som er hentet på forhånd, startes passkey-
// vinduet før noe annet ventes på. Hver utfordring brukes bare én gang.
export async function loggInnMedPasskey() {
  const klar = fersk(forberedt);
  forberedt = null;
  const start = klar ?? (await offentlig("/start"));
  try {
    const svar = await utenAvbrudd(() => startAuthentication({ optionsJSON: start.valg }));
    const { token } = await offentlig("/fullfor", { utfordring_id: start.utfordring_id, svar });
    await signInWithCustomToken(await hentAuth(), token);
  } catch (e) {
    // Klar til neste forsøk.
    void forberedPasskey().catch(() => undefined);
    throw e;
  }
}

// Legger til en passkey for kontoen. Serveren logger inn med den med en gang (tokenet med kravet
// «passkey»), så innloggingen regnes som totrinnsbekreftelse uten å logge ut og inn igjen. Går
// det ikke, er passkeyen lagt til likevel, og den brukes neste gang.
export async function leggTilPasskey(navn: string) {
  const start = await api("POST", "/passkeys/registrering/start");
  const svar = await utenAvbrudd(() => startRegistration({ optionsJSON: start.valg }));
  const ny = await api("POST", "/passkeys/registrering/fullfor", { utfordring_id: start.utfordring_id, svar, navn });
  if (ny?.token) await signInWithCustomToken(await hentAuth(), ny.token).catch((e) => console.error("Innloggingen med den nye passkeyen feilet", e));
  return ny;
}

export function foreslattNavn() {
  const ua = navigator.userAgent;
  if (/iPhone|iPad/.test(ua)) return "iPhone/iPad";
  if (/Mac/.test(ua)) return "Mac";
  if (/Android/.test(ua)) return "Android";
  if (/Windows/.test(ua)) return "Windows";
  return "Passkey";
}
