# EHF (Peppol)

Hver organisasjon sender og tar imot EHF gjennom sin egen konto hos Recommand (aksesspunktet), ikke
gjennom en felles konto for plattformen. Organisasjonen velger under Innstillinger → Faktura → EHF om
den **sender** fakturaene som EHF, **tar imot** EHF fra leverandørene, eller **begge deler**. Noen tar
bare imot, noen bare sender, og noen gjør begge deler; alle kan bruke appen.

EHF er en funksjon per organisasjon (`ehf`, Plattform → Organisasjoner), og krever organisasjonsnummer
(Peppol-adressen er `0192:<org.nr.>`).

## Veiledningen

Veiledningen steg for steg, med illustrasjoner, ligger på nettstedet som PDF:
`/veiledninger/recommand-ehf.pdf` (lenket fra Innstillinger → Faktura → EHF). Den viser kontoen,
selskapet og verifiseringen hos Recommand, API-nøkkelen med tillatelsene, og hva som legges inn i Admin
Konsoll. Dere skal ikke lime inn noen adresse hos Recommand: appen henter dokumentene selv.

Kilden er `scripts/veiledning-recommand/veiledning.html`. Skjermbildene av appen tas med eksempeldata,
og PDF-en skrives ut med Chromium:

```bash
cd web && npm ci && cd ..
node scripts/veiledning-recommand/lag.mjs   # lager landingsside/veiledninger/recommand-ehf.pdf
```

`scripts/publiser-hosting.sh` legger `veiledninger/` ut sammen med nettstedet.

## Koble til Recommand

1. Organisasjonen lager en konto hos Recommand, legger inn selskapet med samme organisasjonsnummer og
   får det verifisert.
2. Den lager en API-nøkkel med tillatelsene `exchange.companies.read`, `exchange.companies.write`,
   `exchange.documents.read`, `exchange.documents.send` og `exchange.documents.mark_as_read`.
3. Nøkkel-ID-en og hemmeligheten legges inn under Innstillinger → Faktura → EHF, med valget sende, ta
   imot eller begge deler.

API-et sjekker nøkkelen mot Recommand med en gang, og selskapet med organisasjonens org.nr. må finnes
på kontoen. Hemmeligheten krypteres med Cloud KMS (`integrasjoner`, type `peppol`; valgene i
`konfig.sender` og `konfig.mottak`). API-et kan bare kryptere; bare workeren dekrypterer og bruker
nøkkelen (`server/src/ehfRuter.ts`).

## Sende EHF

Kunder som kan ta imot EHF, slås opp i Peppol (`kunder.ehf`, se [arkitektur.md](arkitektur.md)).
Sender organisasjonen EHF, går fakturaen dit som EHF gjennom kontoen hos Recommand; kommer den ikke
fram, sender workeren den på e-post i stedet. Hver sending står i `ehf_sendinger` med status (levert,
venter, feilet) (`server/src/ehfSending.ts`).

## Ta imot EHF

Leverandørfakturaer og kreditnotaer som kommer over Peppol, havner under **Fakturaer → Innkommende**,
ikke i regnskapet. Slik går det:

1. Når mottak slås på, melder workeren selskapet inn som mottaker i Peppol-katalogen hos Recommand
   (`endreEhfMottak`), og slår det av igjen når mottak slås av. Statusen (venter, aktiv, feil) og en
   eventuell feil vises under EHF i innstillingene. Mangler nøkkelen `exchange.companies.write`, står
   det der hva som må gjøres. Recommand melder selskapet inn først når det er verifisert.
2. Workeren ser etter nye dokumenter hos Recommand hvert tiende minutt for organisasjonene som tar
   imot (`planleggEhfMottak` fra minuttjobben), og når noen trykker «Se etter nye» under Innkommende.
3. For hvert nye dokument hentes EHF-fila og innholdet Recommand har tolket. PDF-en lagres i
   fakturabøtta: den leverandøren la ved, ellers den Recommand lager, ellers en appen lager selv
   (`innkommendePdf.ts`), og de andre vedleggene ved siden av (inntil 25 MB per vedlegg og 60 MB i
   alt). Så lagres fakturaen (`innkommende_fakturaer`), og dokumentet merkes som lest hos Recommand.
   Svar på fakturaer organisasjonen selv har sendt, og ukjente dokumenttyper merkes som lest og
   hoppes over.
4. Brukerne som kan registrere betalinger, får én e-post (til adressen de er registrert med) og et
   push-varsel om det som kom i samme henting.

Feiler et dokument, hoppes det over og prøves igjen neste gang (det er ikke merket som lest): filene og
raden tåler å bli lagret to ganger, og varselet sendes bare én gang.

I appen er en innkommende faktura **ny** til noen har åpnet den; da lyser merket på fanen Innkommende og
på Fakturaer i menyen. Lista har filtrene Alle, Ubetalte, Betalte og Kreditnotaer, og hver faktura har
et merke for betalingen (Ubetalt, Forfalt, Betalt, Kreditert eller Kreditnota). Fakturaen åpnes med
PDF-en, linjene, betalingsopplysningene (kontonummer og KID), vedleggene og EHF-fila. De som kan
registrere betalinger, merker den som betalt (og angrer).

### Kreditnotaer

En kreditnota kobles av seg selv til fakturaen den krediterer, så fakturaen ikke står som ubetalt
(`0150_innkommende_kreditering.sql`):

- Kreditnotaen viser til fakturaen med fakturanummeret (BillingReference i EHF-fila, «Krediterer
  faktura» i appen). Den kobles til fakturaen med det nummeret fra **samme leverandør** (samme
  organisasjonsnummer når begge har det, ellers samme Peppol-adresse, ellers samme navn) og i samme
  valuta. Mellomrom og store og små bokstaver i nummeret teller ikke.
- Kommer kreditnotaen før fakturaen, kobles den når fakturaen kommer.
- Kreditnotaen krediterer så mye som er igjen av fakturaen. Er hele fakturaen kreditert, er den
  **Kreditert** og ikke ubetalt lenger (heller ikke i tellingen på fanen og i menyen). Er en del
  kreditert, er den **Delvis kreditert**, og «Å betale» er det som står igjen. Viser kreditnotaen til
  flere fakturaer, fordeles den på dem i den rekkefølgen den viser til dem.
- Finnes den samme fakturaen to ganger (sendt på nytt), kobles kreditnotaen til den som ikke er
  betalt, ellers den eldste.
- E-posten om det nye sier hvilken faktura kreditnotaen krediterer, og hvor mye av en faktura som er
  kreditert.

Traff det ikke (kreditnotaen viser feil faktura, eller ingen), kobler de som kan registrere betalinger,
kreditnotaen til fakturaen selv i detaljene (velg fakturaen eller kreditnotaen og beløpet; uten beløp
så mye som går), og fjerner en kobling som er feil. Da kobles ikke den kreditnotaen av seg selv
lenger. En kreditnota som ikke er koblet til noe, har merket **Ikke koblet**. Revisjonsloggen viser
hvem som koblet og fjernet (`innkommende_krediteringer`); det som ble koblet av seg selv, har ingen
bruker. Kreditnotaene som kom før dette, ble koblet da migreringen ble kjørt.

Alle som kan lese organisasjonens fakturaer, ser de innkommende og koblingene (RLS:
`kan(org_id, 'les')`); bare workeren skriver dem, og betalingen og koblingene endres gjennom funksjoner
som krever retten til å registrere betalinger (`0139_ehf_mottak.sql`, `0150_innkommende_kreditering.sql`,
`server/src/ehfMottak.ts`, `server/src/innkommendeRuter.ts`, `web/src/sider/Innkommende.tsx`).
