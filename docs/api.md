# API for andre systemer (`/api/v1`)

Et annet system kan lage, sende, kreditere og følge opp fakturaer gjennom en organisasjon i Admin
Konsoll. Fakturaene får neste nummer i organisasjonens serie, og PDF-en, e-posten, EHF-en,
purringene og bankavstemmingen er de samme som for fakturaene som lages i appen. MedSide er det
første systemet som bruker det.

Skal serien fortsette fra det andre systemet, settes nummeret på den første fakturaen under
Innstillinger → Faktura → Fakturaoppsett før noe er sendt. Etterpå kan det ikke endres.

Koden: `server/src/apiV1.ts` (API-et), `server/src/apiNokler.ts` (nøklene),
`db/migrations/0137_api_nokler.sql` og `web/src/sider/ApiNokler.tsx`.

## Nøkkelen

- Eier og administrator lager nøkler under **Innstillinger → Faktura → Andre systemer**, og de trekkes
  tilbake samme sted. Å lage en krever totrinnsbekreftelse.
- Nøkkelen vises én gang. Databasen har SHA-256 av den og de åtte første tegnene.
- Nøkkelen er sin egen identitet (`app.api_nokkel` i transaksjonen), ikke en bruker. I databasen får
  den lese, skrive, utstede og registrere betalinger i sin egen organisasjon. Den får ikke det som
  krever medlemskap, administrator, personal eller regnskap.
- API-et viser bare fakturaene som er laget med det, og kreditnotaene på dem.
- Revisjonsloggen viser hvilken nøkkel som gjorde hva.
- Nøkkelen slutter å virke når den trekkes tilbake, når organisasjonen avsluttes, og når Faktura er
  slått av.
- En organisasjon kan ha ti nøkler som virker.

Nøkkelen sendes slik, og bare fra en server:

```
Authorization: Bearer ak_…
```

## Generelt

- Adressen er `https://app.adminkonsoll.no/api/v1`. Kroppen er JSON og høyst 512 kB.
- Ukjente felter gir 400, så en skrivefeil ikke går ubemerket forbi.
- Beløp er i kroner med høyst to desimaler, og antall har høyst tre. Datoer er `ÅÅÅÅ-MM-DD`.
- Feil er `{ "error": "…" }` på norsk.

| Status | Betyr |
|---|---|
| 400 | Noe i forespørselen er feil. Den hjelper det ikke å sende på nytt. |
| 401 | Nøkkelen er ugyldig eller trukket tilbake. |
| 403 | Faktura er slått av, eller organisasjonen er sperret. |
| 404 | Fakturaen finnes ikke, eller er ikke laget med API-et. |
| 409 | ID-en er brukt på noe annet, summen stemmer ikke, eller fakturaen er alt kreditert. |
| 413 | Forespørselen er for stor. |
| 429 | Grensen for nye organisasjoner er nådd (antall eller beløp per måned). |

### Et nytt forsøk gir aldri noe nytt

Alt som lager noe, har en ID fra det andre systemet: `ekstern_id` på fakturaer og kreditnotaer, og
`ekstern_ref` på betalinger og refusjoner. Kommer den samme ID-en igjen, blir svaret det som alt er
laget, med 200 i stedet for 201. Er svaret uteblitt, sendes derfor samme forespørsel på nytt. Er
fakturaen ikke sendt ennå, legges den i kø igjen med samme oppgave-ID, så kunden får den én gang.

## Endepunktene

| | |
|---|---|
| `GET /konto` | Organisasjonen nøkkelen hører til: ID, navn, org.nr., kontonummer, mva, KID, grensene, neste fakturanummer, purring og EHF |
| `POST /forhandsvisning` | PDF-en slik kunden vil se den. Tar det samme som `POST /fakturaer`, og lagrer ingenting |
| `POST /fakturaer` | Lager, utsteder og sender fakturaen |
| `GET /fakturaer` | Fakturaene i nummerrekkefølge |
| `GET /fakturaer/:id` | Én faktura |
| `GET /fakturaer/:id/pdf` | PDF-en |
| `POST /fakturaer/:id/send` | Sender på nytt, til en ny e-postadresse hvis den er med |
| `POST /fakturaer/:id/krediter` | Krediterer det som er igjen av fakturaen. Svaret har kreditnotaen i `faktura` og fakturaen i `kreditert` |
| `POST /fakturaer/:id/betalinger` | Registrerer en betaling |
| `POST /fakturaer/:id/refusjoner` | Registrerer en refusjon |

### Lage en faktura

```json
{
  "ekstern_id": "ordre-1024",
  "kunde": {
    "ekstern_id": "kunde-77",
    "type": "firma",
    "navn": "Eksempel Legesenter AS",
    "orgnr": "313516504",
    "epost": "faktura@example.com",
    "adresse": "Storgata 1",
    "postnr": "0155",
    "poststed": "Oslo"
  },
  "fakturadato": "2026-12-28",
  "forfallsdato": "2027-01-11",
  "linjer": [
    { "beskrivelse": "Abonnement januar", "antall": 1, "enhet": "mnd", "enhetspris": 990, "mva_sats": 25 }
  ],
  "sum_inkl_mva": 1237.5
}
```

Org.nummeret er testbedriften (`docs/miljoer.md`), så eksempelet ikke treffer en ekte bedrift.

Svaret er `{ "faktura": { … }, "lagt_i_ko": true }`.

- `sum_inkl_mva` er en kontroll. Regner Admin Konsoll seg fram til en annen sum, for eksempel fordi
  organisasjonen ikke er mva-registrert, lages ingen faktura, og svaret er 409 med begge summene.
- `send: false` utsteder uten å sende.
- Uten `fakturadato` brukes dagens dato, og uten `forfallsdato` organisasjonens standard.
- Valgfritt: `periode_fra`, `periode_til`, `deres_referanse`, `var_referanse`, `kommentar` (på
  fakturaen) og `notat` (internt).
- `lagt_i_ko: false` betyr at fakturaen er utstedt, men ikke lagt i kø for sending. Den samme
  forespørselen en gang til legger den i kø.

**Kunden** finnes med `ekstern_id`. Finnes den ikke, brukes den ene kunden som har samme
organisasjonsnummer og ikke er koblet fra før (for kunder uten organisasjonsnummer: samme e-post og
type). Er det ingen eller flere, lages en ny. Det som er sendt med, skrives inn på kunden. Felter som
ikke er med, står som de er, men adressen byttes samlet. Notater, makstak og referanser som er lagt
inn i appen, røres ikke.

**Sendingen** er som i appen: EHF når organisasjonen sender EHF (den felles kontoen når ID-sjekken er
godkjent, eller en egen konto hos Recommand) og kunden kan ta imot, ellers e-post. `utsending` på fakturaen viser hvordan den gikk og hvordan det går med leveringen.

### Følge med på fakturaene

Betalinger fra banken, purringer, kreditnotaer og sletting skjer også i appen. Det andre systemet
henter derfor hele lista og sammenligner:

```
GET /fakturaer?antall=100&etter=0
GET /fakturaer?antall=100&etter=<siste fakturanummer>   (så lenge «flere» er true)
```

- `betalinger`, `refusjon_belop`, `kreditert_belop` og `status` (`utstedt`, `betalt`, `kreditert`) er
  det som gjelder nå. En betaling som er angret, er borte fra lista.
- Kreditnotaer som er laget i appen på en faktura fra API-et, er med uten `ekstern_id`. De kan gjelde
  deler av fakturaen.
- En faktura som ikke lenger er i lista, er slettet i appen.
- `GET /fakturaer?ekstern_id=…` finner én, for eksempel når svaret på `POST /fakturaer` uteble.
