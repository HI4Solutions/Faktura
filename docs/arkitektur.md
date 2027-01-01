# Arkitektur

## Oversikt

```
 Nettapp (React)            Kundeportal            Åpent API / webhooks
 Firebase Hosting               │                         │
        │  /api/**              │                         │
        └──────────────► Cloud Run: faktura-api ◄─────────┘
                         (Identity Platform-token / API-nøkkel)
                            │        │         │
               Cloud SQL ◄──┘   Cloud Tasks   Cloud Storage (signerte URL-er)
               Postgres 16       «utsending»
               (privat IP)          │
                   ▲                ▼
                   └──── Cloud Run: faktura-worker ◄── Cloud Scheduler (gjenta, utboks, bank)
                         PDF · e-post · gjentakelser
                         utboks → Pub/Sub «hendelser» → google-disk / regnskap / webhooks
                                                         └─► dead-letter + varsel
```

| Behov | Tjeneste |
|---|---|
| Database | Cloud SQL for PostgreSQL 16, privat IP, IAM-innlogging, PITR |
| API og bakgrunnsjobber | Cloud Run (api, worker) og Cloud Run job (migrate) |
| Innlogging | Identity Platform: e-post og passord, e-postbekreftelse, TOTP-MFA |
| Filer | Cloud Storage: `fakturaer` med versjonering og oppbevaringsregel, `filer` for logo og vedlegg |
| Køer og hendelser | Cloud Tasks (utsending med gjentatte forsøk), Pub/Sub (integrasjoner). Cloud Tasks og Scheduler ligger i europe-west1, som er nærmeste region med disse tjenestene. API-et legger oppgavene på `WORKER_URL`; workeren, som ikke kan få sin egen adresse fra Terraform, bruker adressen Cloud Scheduler, Cloud Tasks og Pub/Sub kaller den på (`settWorkerAdresse` i `tjenester.ts`). En oppgave som ikke kan legges i kø i produksjon, logges som ERROR. Fakturaer der utsendingen aldri ble kjørt (utstedt, ikke sendt og uten PDF, mer enn ti minutter etter utstedelsen), er merket «Ikke sendt» i fakturalisten og sendes på nytt flere om gangen (`POST /fakturaer/send-flere`) |
| Planlagte jobber | Cloud Scheduler med OIDC-token mot workeren |
| Hemmeligheter | Secret Manager. Cloud KMS krypterer OAuth- og integrasjonstokens |
| Bygg og utrulling | GitHub Actions med Workload Identity Federation, Artifact Registry, Terraform. To installasjoner, hver i sitt prosjekt: testflaten (`hi4-faktura-test`, app.test.adminkonsoll.no med nettstedet på test.adminkonsoll.no, Skatteetatens, Altinns og NAVs testmiljøer) og produksjon (`hi4-faktura-prod`, adminkonsoll.no). Utrullingen går til testflaten først og så til produksjon, med godkjenning når miljøet «produksjon» i GitHub krever det ([miljoer.md](miljoer.md)) |
| Overvåking | Cloud Logging, oppetidssjekk og varsler i Cloud Monitoring: API-et svarer ikke, hendelser i dead-letter-køen, og feil i loggen (ERROR eller høyere fra API-et eller workeren, høyst ett varsel i timen for samme slags feil og 20 i døgnet). Varslene går til `ALERT_EMAIL`, ellers til plattformadministratorene (`ADMIN_EPOSTER`); en adresse på `adminkonsoll.no` tas imot av Resend og kommer i Plattform → Innboks. Testflaten sender ingen varsler på e-post (`epostvarsler = false` i `miljo/test.tfvars`), heller ikke e-postene til plattformadministratorene: den har de samme adressene som produksjon |
| E-post | Resend (EU) bak et eget grensesnitt. Google har ingen transaksjonell e-posttjeneste |
| AI | Gemini på Vertex AI i EU (europe-west3, Frankfurt): fakturautkast fra tekst og tale, forslag på innbetalinger. Tjenestekontoene har `roles/aiplatform.user`, uten nøkler |

## Datamodell

Alle data hører til en organisasjon (`org_id`). Brukere er uavhengige av
organisasjoner og kobles via `medlemmer` med en rolle.

- `organisasjoner`: foretak eller regnskapsbyrå. Selgeropplysninger, kontonummer,
  standard frist og gebyr, KID, verifiseringsstatus og grenser
- `nummerserier`: neste fakturanummer og kundenummer per organisasjon, låst med radlås.
  Startnummeret settes under Innstillinger → Faktura → Fakturaoppsett til første faktura er utstedt,
  og serien går ikke under det når fakturaer slettes (0138_startnummer.sql)
- `medlemmer`, `invitasjoner`: brukere og roller
- `brukere.status`: en ny konto venter (`venter`) til plattformadministratoren har godkjent
  den (`godkjent`) eller avvist den (`avvist`, med begrunnelse). Når e-postadressen er
  bekreftet og navnet skrevet inn, går forespørselen på e-post til administratorene (én gang,
  `varslet_at`), og de godkjenner eller avviser i Plattform → Plattformoversikt; brukeren får
  e-post om utfallet. Til da slipper API-et bare gjennom `/meg` og invitasjoner
  (`server/src/kontoer.ts`), og appen viser bare at kontoen venter (eller begrunnelsen for
  avslaget). Den som tar imot en invitasjon fra en organisasjon (sendt til e-postadressen
  sin), godkjennes da; organisasjonen går god for den. Plattformadministratorene og de som
  hadde konto fra før, er godkjent (`0043_kontogodkjenning.sql`)
- Invitasjonen er godkjenningen (`0146_invitasjon_godkjenner.sql`): en eier eller administrator
  som inviterer noen til organisasjonen (Innstillinger → Brukere, eller en ansatt fra Personal),
  godkjenner kontoen. Så lenge en invitasjon til e-postadressen venter (ikke tatt imot, ikke
  utløpt), får plattformadministratorene ingen e-post om kontoen (`meld_konto`), og den står ikke
  blant kontoene som venter (`admin_kontoer_venter`). Den som lager kontoen fra lenken i
  invitasjonen, skriver bare navnet, e-postadressen og passordet (ikke person eller organisasjon og
  ikke moduler). Når adressen er bekreftet, ser den inviterte invitasjonene sine på venteskjermen
  (`GET /api/invitasjoner`, `mine_invitasjoner`, bare med bekreftet adresse) og tar imot én med
  «Ta imot» (`POST /api/invitasjoner/aksepter` med `id`, `aksepter_min_invitasjon`), uten lenken,
  som ofte blir borte når adressen bekreftes i en ny fane. Å ta imot en invitasjon man alt har tatt
  imot (to ganger, eller i to faner), gir organisasjonen tilbake i stedet for en feil, så lenge man
  er med i den. Utløper invitasjonen før den er tatt imot, er kontoen som andre nye kontoer: den
  meldes og venter på plattformadministratoren
- Invitasjonen på e-post (`0148_invitasjon_epost.sql`, `server/src/invitasjonEpost.ts`): under
  Innstillinger → Brukere sender eieren eller administratoren invitasjonen med «Send invitasjon»
  (`POST /api/org/:id/invitasjoner` med `send_epost`, `inviter_paa_epost`). Workeren sender den fra
  Admin Konsoll gjennom Resend (oppgaven `invitasjon-epost`), med organisasjonen, rollen, hvem som
  inviterte og en knapp som tar den imot; svar går til den som inviterte. Lenken lagres ikke (bare
  hashen): den går i oppgaven og tilbake i svaret, så den kan sendes på annen måte også. «Lag bare
  lenken» lager lenken uten e-post, som før. E-postene spores som de andre (`invitasjonseposter`;
  levert, sprett og klage fra Resend i `oppdater_epoststatus`). Under Brukere står invitasjonene som
  ikke er tatt imot (også de som er utløpt den siste måneden), med hvordan det gikk med den siste
  e-posten (`GET /api/org/:id/invitasjoner`, `org_invitasjoner`). «Send på nytt» gir en ny lenke som
  gjelder sju nye dager; den forrige slutter å virke, og en e-post med den som ikke er sendt ennå,
  sendes ikke (`send_invitasjon_igjen`). «Trekk tilbake» sletter invitasjonen med e-postene
  (`trekk_invitasjon`). Grensene: én e-post i minuttet og fem i døgnet per invitasjon, og 100 i
  døgnet per organisasjon. Er adressen alt med i organisasjonen, sendes ingenting. Den inviterte ser
  e-postene i innsynet sitt (`mine_opplysninger`). Ansatte inviteres som før fra ansattkortet
- `brukere.godkjent_orgnr`: én godkjenning (`0128_en_godkjenning.sql`). Når
  plattformadministratoren godkjenner en konto som er registrert som organisasjon
  (`registrert_som`, `oppgitt_orgnr`), går den god for organisasjonen også: nummeret lagres her,
  og organisasjonen brukeren lager med det (eller legger det inn på senere), er verifisert med en
  gang (`verifisert_metode = 'kontogodkjenning'`), uten grensene for nye organisasjoner. Før måtte
  brukeren verifisere den etterpå, ofte med en ny, manuell godkjenning. Administratoren kan ta bort
  haken «Legg inn og verifiser organisasjonen samtidig»; da gjelder den vanlige verifiseringen.
  Kontoer som er godkjent ved en invitasjon, og nummer som alt er verifisert hos en annen
  organisasjon, får det ikke. Kontoer som var godkjent som organisasjon før endringen, fikk det
  samme da migreringen ble kjørt
- Organisasjonen ved godkjenningen (`0129_organisasjon_ved_godkjenning.sql`): API-et lager
  organisasjonen for brukeren i samme transaksjon som godkjenningen
  (`opprett_godkjent_organisasjon`), med navnet og adressen fra Enhetsregisteret, brukeren som eier
  og funksjonene i brukerens moduler, verifisert. Brukeren skriver ikke inn organisasjonsnummeret
  på nytt, men godtar bruksvilkårene og databehandleravtalen første gang appen åpnes. Svarer ikke
  registeret, brukes navnet fra registreringen, og adressen legges inn senere. Er nummeret alt
  verifisert hos en annen organisasjon, eller foretaket konkurs, under avvikling eller slettet, lages
  ingen, og administratoren får vite hvorfor; da er skjemaet med nummeret fylt inn der som før. Et
  foretak som er konkurs, under avvikling eller slettet, godkjennes heller ikke med kontoen, så den
  vanlige verifiseringen gjelder, som ikke godtar det
- `brukere.epost_bekreftet` og `epostbekreftelser`: lenken som bekrefter e-postadressen til en
  ny konto. Identity Platform sendte den før selv, fra sin egen avsender
  (noreply@<prosjekt>.firebaseapp.com), og hos noen kom den ikke fram eller havnet i
  søppelposten. Nå lager API-et koden med firebase-admin (`generateEmailVerificationLink`;
  API-ets tjenestekonto har `roles/firebaseauth.admin`), og workeren sender lenken
  (`/bekreft-epost?kode=…`) fra Admin Konsoll gjennom Resend, med status fra webhooken (levert,
  sprett, klage) som de andre e-postene. Siden i appen bekrefter adressen (`applyActionCode`),
  og skjermen som venter på bekreftelsen, går videre av seg selv når lenken er åpnet, også på
  en annen enhet. Den første lenken går rett fra registreringen; brukeren kan be om nye (høyst
  én i minuttet og åtte i døgnet, `POST /api/meg/bekreftelse`). Får ikke serveren sendt den,
  ber appen Identity Platform sende den som før. `registrer_bruker` husker fra tokenet om
  adressen er bekreftet (et eldre token gjør den ikke ubekreftet igjen). Plattformadministratoren
  ser under Plattform → Plattformoversikt om en ny konto har bekreftet adressen og hvordan det gikk
  med den siste lenken, og kan sende en ny eller bekrefte adressen for brukeren (også i
  Identity Platform; hvem og når lagres) når hen vet at den er riktig
- «Sikre kontoen» (del 3 av registreringen, `web/src/sider/SikreKonto.tsx`): når e-postadressen er
  bekreftet, ber appen brukeren legge til en passkey (anbefalt) eller slå på autentiseringsappen
  (TOTP i Identity Platform) med en gang, før venteskjermen og appen. En ny passkey logger brukeren
  inn med den med en gang: API-et svarer med et Firebase custom token med kravet `passkey`, som
  teller som totrinn (`server/src/passkey.ts`), så ingen trenger å logge ut og inn igjen.
  Passkey-rutene er åpne for kontoer som venter på godkjenning (`APNE` i `server/src/kontoer.ts`).
  Steget kommer for alle uten passkey som virker på adressen, eller autentiseringsapp, også eldre
  kontoer og de inviterte, til de har lagt til en av dem eller valgt «Gjør det senere» (huskes på
  enheten). Det samme ligger under Innstillinger → Min konto → Innlogging
  (`0105_epostbekreftelse.sql`, `server/src/epostbekreftelse.ts`)
- `brukere.slettet_at` og statusen `slettet`: brukeren sletter sin egen konto under Innstillinger →
  Min konto → Slett kontoen (og mens kontoen venter på godkjenning), og bekrefter med
  e-postadressen sin (`DELETE /api/meg`, `slett_min_konto`). Den som er eneste eier av en
  organisasjon, må gi eierrollen til en annen eller slette organisasjonen først. Medlemskapene,
  passkeys, push-abonnementene og varselvalgene, Google Disk-koblingene, modulene, de leste
  beskjedene, e-postbekreftelsene og invitasjonene som ikke er tatt imot, slettes, KI-assistentene
  kobles fra (tokenene og kodene slettes), og brukeren
  slettes i Identity Platform i samme transaksjon (feiler det, er ingenting endret). Raden i
  `brukere` anonymiseres i stedet for å slettes («Slettet bruker», en adresse på `slettet.invalid`),
  fordi fakturaer, bilag, lønn og revisjonsloggen viser til den. Ansattkortet blir stående uten
  innloggingen, og en ny innlogging med samme adresse blir en ny konto. Innloggingssiden sier fra
  at kontoen er slettet (`0123_slett_konto.sql`, `server/src/slettKonto.ts`, `web/src/slettKonto.tsx`)
- Opplysningene om kontoen: brukeren laster dem ned som en JSON-fil under Innstillinger → Min konto
  → Opplysningene mine (og mens kontoen venter på godkjenning), for innsyn og dataportabilitet
  (personvernforordningen art. 15 og 20) i det vi er behandlingsansvarlig for: det samme som
  `slett_min_konto` sletter eller anonymiserer, hvilke organisasjoner som har et ansattkort koblet
  til kontoen, og KI-assistentene brukeren har koblet til (uten tokenene). Det organisasjonene har registrert (ansattkortet, timene, lønnen), hører til dem, og
  hemmeligheter (nøklene til push-varslene og Google Disk, passkey-nøkkelen, lenkene i
  invitasjonene) er ikke med (`GET /api/meg/opplysninger`, `0135_mine_opplysninger.sql`,
  `web/src/mineOpplysninger.tsx`)
- `brukere.registrert_som`, `oppgitt_orgnr` og `oppgitt_orgnavn`: under «Opprett konto» velger den
  nye brukeren om den registrerer seg som person (uten organisasjonsnummer, og da bare Faktura)
  eller organisasjon (med organisasjonsnummeret), og skriver alltid inn sitt eget navn.
  Organisasjonsnummeret kontrolleres (kontrollsifferet) og slås opp i Enhetsregisteret mens det
  skrives (det åpne `/api/brreg/:orgnr`); et nummer som ikke finnes der, eller et foretak som er
  konkurs, under avvikling eller slettet, stopper skjemaet, mens et register som ikke svarer, ikke
  gjør det. Valget lagres rett fra registreringen med navnet og modulene (`PATCH /api/meg`,
  `velg_registrering`, bare mens kontoen venter), med navnet API-et slår opp i Enhetsregisteret
  (uten navn når registeret ikke svarer). En person får Faktura. Valget står i e-posten til
  administratorene («Registrert som organisasjon: …, org.nr. …»), i lista over kontoer som venter
  (`admin_kontoer_venter`) og på venteskjermen, der det kan endres til kontoen er godkjent.
  Organisasjonen lages fortsatt av brukeren etter godkjenningen, men den første er fylt ut fra
  valget: en person blir privatperson med sitt eget navn, en organisasjon foretak med
  organisasjonsnummeret (navnet og adressen fra Enhetsregisteret); brukeren sjekker opplysningene,
  godtar vilkårene og trykker «Opprett». Kontoer fra før og de inviterte har ikke noe valg (null).
  Valget fjernes når kontoen slettes (`0126_registrering.sql`, `web/src/registrering.tsx`)
- `moduler` og `bruker_moduler`: plattformens moduler, Faktura, Personal, Lønn og Regnskap
  (`0110_moduler.sql`; Bemanning ble delt i Personal og Lønn), og hvilke en bruker har bedt om
  eller fått. Hver funksjon (`funksjoner.modul`) hører til en modul, og hver modul har en kjerne
  (`moduler.kjerne`), funksjonen den står og faller med: `faktura` (fakturaene, kundene og
  produktene, som nå kan slås av), `ansatte`, `lonn` og `regnskap`. Lønn bygger på Personal
  (`moduler.krever`), og velger man Lønn, følger Personal med. `faktura.har_modul(org, modul)`
  sier om organisasjonen har modulen (kjernen er på, og modulen den bygger på), og
  `org_modulliste` gir lista appen får (`mine_organisasjoner.moduler`). Den som lager en konto, krysser av for modulene den trenger (lagres rett fra
  registreringen, også før e-postadressen er bekreftet, eller på venteskjermen), og
  forespørselen til administratorene går først når navn og moduler er på plass, med modulene i
  e-posten. Administratoren godkjenner med de modulene eller andre (Plattform → Plattformoversikt),
  og etter godkjenningen er det bare administratoren som endrer dem. Organisasjonene brukeren
  lager, får bare funksjonene i modulene (av standarden for nye organisasjoner), og med
  Personal er ansatte og timer slått på fra start. Brukere uten moduler (fra før, eller
  godkjent av en invitasjon uten å ha valgt) får standarden som før. En ny modul er en rad i
  `moduler` og funksjonene dens; da kommer den med i registreringen, forespørselen,
  godkjenningen og administrasjonen uten flere endringer (`0044_moduler.sql`,
  `/api/offentlig/moduler`)
- `org_tilgang`: regnskapsbyrå ↔ klient (les eller bokfør), alltid med klientens samtykke
- `kunder`, `produkter`, `gjentakelser`. `kunder.ehf`: om kunden kan motta EHF-faktura, slått
  opp i PEPPOL slik aksesspunktene gjør det (`peppol.ts`): SML-en i DNS (NAPTR) gir SMP-en,
  og SMP-en spørres direkte om dokumenttypen (BIS Billing 3), ellers leses tjenestelisten.
  DNS-en i Cloud Run svarer ikke på NAPTR-oppslag, så da spørres Google og Cloudflare (DNS
  over HTTPS), og finner ingen av dem SMP-en, spørres ELMA direkte. Nei bare når både DNS
  og ELMA sier det. Sjekkes med en gang org.nr. er skrevet inn i kundeskjemaet
  (`/api/peppol/:orgnr`, svaret huskes en time), når kunden lagres, med «Sjekk nå», og av
  workeren: kunder som aldri er sjekket (importerte, nytt org.nr. eller feilet oppslag) hvert
  minutt, alle hver 30. dag. Admin → Drift har «Test EHF-oppslag», som viser hvert steg
- `paaminnelser`: påminnelser om fakturaer man lager selv (når beløpet varierer og en
  gjentakende faktura ikke passer): hver måned, kvartal, år, uke eller én gang, på et
  klokkeslett. Workeren tar dem hvert minutt (`ta_paaminnelser` flytter hver til neste dato
  før varselet sendes, så ingen sendes to ganger) og sender push-varsel til den som lagde
  dem eller alle som kan fakturere, og e-post om det er valgt. Varselet åpner en kort side
  (`/paaminnelser/<id>`) med kunden og produktene fylt inn: brukeren skriver inn beløpet og
  sender fakturaen derfra. Kortet kan også få flere linjer, periode (med hurtigvalg for
  forrige og denne måneden, kvartalet eller året), rabatt i prosent eller kroner,
  referanser, melding til kunden, vedlegg, datoer og fakturagebyr. Det fulle skjemaet
  (kopimottakere, gjentakelse) åpnes med alt som er skrevet. Påminnelsen husker kontoen og
  avsenderen fakturaen skal ha (`konto_id`, `avsender`, null er organisasjonens standard;
  `0107_paaminnelse_konto.sql`), slik gjentakelsene gjør: produkter med fast konto eller
  avsender velger dem når de legges til, og siden for påminnelsen og det fulle skjemaet
  starter med det påminnelsen har (det kan byttes der). En konto som slettes, gir
  standardkontoen igjen. `PUT /fakturaer/:id` lar kontoen og avsenderen stå når de ikke er
  med, så et utkast som lagres på nytt, ikke går tilbake til standardkontoen
- `fakturaer`, `faktura_linjer`, `betalinger`
- Makstak (`0049_makstak.sql`): en avtale om at kunden aldri faktureres mer enn et beløp å
  betale (inkl. mva) på én faktura, f.eks. en lege som betaler for flere produkter, men aldri
  mer enn 70 000 kr. Alle produktene står på fakturaen, og er summen over makstaket, får den
  et fratrekk ned til makstaket: egne linjer (`faktura_linjer.makstak`, antall −1 så prisen
  ikke er negativ i EHF), én per mva-sats, fordelt etter hvor mye satsen utgjør av summen.
  0 % tar øreavrundingen når den er stor nok; ellers kan summen bli ett øre under, aldri
  over (`makstak_fordel`). Fratrekket blir linjer når fakturaen utstedes; for utkast regnes
  det for visning (`makstak_fratrekk`, `utkast_sum`, PDF-forhåndsvisningen), og appen regner
  det likt i nettleseren (`makstakFratrekk`, testet mot databasen). Makstaket kan stå på
  kunden (`kunder.makstak`): nye fakturaer, flere på én gang og gjentakelser får det når
  `makstak` er utelatt i API-et, og det kan fjernes (`null`) eller endres per faktura.
  Endres kundens makstak, følger utkast og gjentakelser som hadde det gamle, med. Delvis
  kreditering regner fratrekket på nytt for det som står igjen, og kreditnotaen tar med
  forskjellen (blir den 0 kr, avvises den); full kreditering tar alt tilbake. Makstaket
  låses ved utstedelse, og en kreditnota har aldri makstak
- `vedlegg`: filer på fakturaer (PDF, bilder, CSV og regneark, typene EHF godtar).
  Lastes opp før utkastet lagres, låses ved utstedelse, og workeren legger en kopi i
  `fakturaer`-bøtta når fakturaen sendes. Filer etter slettede vedlegg ryddes daglig
- `disk_koblinger` og `disk_organisasjoner`: Google Disk. En bruker kobler én eller flere
  Google-kontoer (privat og jobb; refresh token KMS-kryptert, bare workeren dekrypterer) og velger
  for hver organisasjon om fakturaene kopieres, til hvilken konto og til hvilken mappe: en mappe
  brukeren velger i Google Picker (fakturaene rett i den), eller «Admin Konsoll/<organisasjon>/<år>».
  Er tilgangen borte, står feilen på kontoen, som må kobles til på nytt; virker ikke mappen, står
  den på organisasjonen, og bare den venter. Mapper appen har laget og som er slettet, lages på nytt
  (`0011_disk_per_bruker.sql`, `0141_disk_per_organisasjon.sql`, `server/src/googleDisk.ts`)
- `integrasjoner`: regnskapssystemer, bank, Peppol. Tokens er KMS-kryptert.
  EHF sendes gjennom den felles kontoen hos Recommand eller organisasjonens egen konto (type
  `peppol`, `konfig.konto` er `felles` eller `egen`): API-et sjekker nøkkelen og krypterer
  hemmeligheten, bare workeren dekrypterer og sender
- `ehf_felles` og `ehf_felles_bruk`: den felles EHF-kontoen (MedInnova AS' konto hos Recommand):
  plattformens nøkkel, kvoten og prisen over den, og hver EHF som er sendt og tatt imot på den.
  Hver organisasjon er et eget selskap på kontoen og tar ID-sjekken hos Recommand én gang
  (`0151_ehf_felles.sql`, `server/src/ehfFelles.ts`, [ehf.md](ehf.md#den-felles-kontoen))
- `ehf_sendinger`: hver EHF-sending med status (levert, venter, feilet). Kommer den ikke
  fram, sender workeren e-post i stedet
- `innkommende_fakturaer` og `ehf_mottak`: EHF-fakturaene og kreditnotaene leverandørene sender
  til organisasjoner som tar imot EHF (valget sende, ta imot eller begge under Innstillinger →
  Faktura → EHF). Workeren ser etter nye hos Recommand hvert tiende minutt, lagrer EHF-fila,
  PDF-en og vedleggene i fakturabøtta, merker dokumentet som lest hos Recommand og sender e-post
  og push til dem som kan registrere betalinger. De ligger under Fakturaer → Innkommende, med
  merke på det som er nytt (til noen har åpnet det) og på det som ikke er betalt. Bare workeren
  skriver dem (`0139_ehf_mottak.sql`, `server/src/ehfMottak.ts`, [ehf.md](ehf.md))
- `innkommende_krediteringer`: hvor mye hver innkommende kreditnota krediterer av fakturaene. En
  trigger kobler kreditnotaen til fakturaen den viser til (samme leverandør, valuta og
  fakturanummer) når den ene eller den andre kommer inn, så en faktura som er kreditert i sin
  helhet, ikke står som ubetalt. De som kan registrere betalinger, kobler og fjerner for hånd
  gjennom funksjoner (`0150_innkommende_kreditering.sql`, [ehf.md](ehf.md) «Kreditnotaer»)
- `banktransaksjoner`: innbetalinger lest fra organisasjonens egne bankkontoer gjennom open
  banking (Enable Banking, type `bank` i `integrasjoner`: egen applikasjon per organisasjon,
  privat nøkkel KMS-kryptert, bare workeren bruker den). Workeren henter på faste tider hver
  dag (`HENTETIDER` i `bank.ts`, kl. 07, 12 og 18 norsk tid, innenfor PSD2-grensen på fire
  hentinger i døgnet uten brukeren; «Hent nå» kommer i tillegg). Hver hentetid tas én gang per
  bank (atomisk, også med flere instanser), og en som ble gått glipp av, tas igjen før neste.
  Appen viser hentetidene, neste henting og når det sist ble hentet, med «Hent innbetalinger
  nå» i samme boks. Når appen åpnes eller kommer fram igjen (Innbetalinger, fakturaene,
  oversikten), henter den med brukeren til stede (`POST …/bank/hent` med `apnet`: høyst hvert
  kvarter, og bare for dem som kan registrere betalinger), og den første hentingen etter BankID
  skjer også med brukeren til stede. IP-adressen og nettleseren (PSU-headerne) sendes bare da
  og ved «Hent nå», aldri fra de faste hentetidene. Innbetalinger som bare er reservert i banken
  (ikke bokført ennå; DNB bokfører innbetalinger fra andre banker gjerne morgenen etter, derfor
  er den første hentetiden kl. 07), registreres ikke, men lagres for seg (`reserverte_innbetalinger`,
  se under). Innbetalingene kobles til fakturaer (`finnFaktura`): KID-en (også i meldingen),
  fakturanummeret i meldingen med riktig beløp eller fra kunden selv, og riktig beløp fra kunden
  selv (sikkert navn, på den eldste ubetalte) registreres med en gang (`koble_banktransaksjon`);
  det som nesten stemmer, blir forslag, og resten uavklart. Et tall eller beløp som ikke passer
  med noen faktura, blir ikke et forslag. Forslagene appen har laget, sjekkes på nytt ved hver
  henting (`sjekkForslagene`): det som nå er sikkert, registreres, og det som ikke lenger passer,
  blir uavklart; forslag brukeren selv ba AI-en om (`behandlet_av`, 0134), røres ikke. Uten
  KID-avtale med banken. Innbetalinger fra før startdatoen
  (`organisasjoner.bank_fra`, som standard dagen organisasjonen ble opprettet) hentes ikke,
  og `rydd_banktransaksjoner` fjerner de som er hentet (automatisk registrerte angres)
- `bankkoblinger`: én rad per bank (f.eks. DNB og Storebrand) på samme applikasjon, med egen
  BankID-innlogging, eget samtykke (økt og utløpsdato) og egen henting. Alle kontoene i økten
  lagres, men bare de som er lagt inn i Admin Konsoll (organisasjonens kontonummer og
  `kontoer`) vises og leses, hver fra sin egen dato. Appen legger til og fjerner banker;
  workeren lager BankID-adressen, fullfører økten og henter, og appen venter på svaret ved
  å spørre etter statusen
- `reserverte_innbetalinger`: innbetalinger som er reservert i banken, men ikke bokført ennå,
  med fakturaen de trolig gjelder (samme regler som over). Hver henting fra en konto erstatter
  kontoens reserverte med det banken sender nå, så de som blir bokført (og da registreres som
  vanlig) eller slettet i banken, forsvinner. Uten reserverte i svaret, og med brukeren til
  stede, spør appen etter dem for seg (`transaction_status=PDNG`); aldri på de faste
  hentetidene, der det ville brukt av grensen på fire hentinger i døgnet. Appen viser dem under
  Innbetalinger («Reservert i banken»), på fakturaen («Betaling reservert») og i oversikten, og
  den automatiske betalingspåminnelsen venter mens en reservert innbetaling trolig gjelder
  fakturaen. De registreres aldri som betaling: en reservasjon kan ennå endres eller slettes.
  Bare ventende penger inn (PDNG) regnes med. Betalinger fra kontoen som ligger klare i banken
  (forfallsregisteret og faste betalinger), sender noen banker som ventende kreditt. De holdes
  utenfor: de er datert fram i tid, sendt fra kontoen selv eller går til en annen konto, eller de
  er planlagte (SCHD) eller holdte (HOLD), og et negativt beløp er alltid penger ut
  (`erReservertInn` i `enableBanking.ts`)
- `bankhentinger`: hver henting fra en bank (`loggHenting` i `bank.ts`): hvorfor (de faste
  hentetidene, «Hent nå», appen åpnet eller etter BankID), hva banken sendte (transaksjonene,
  innbetalingene som er bokført og de som ikke er det ennå, den nyeste bokføringsdatoen), hva
  som ble nytt, eller feilen. Logges også til Cloud Logging («Henting fra banken»). Appen viser
  de siste under «Siste hentinger» på Innbetalinger, så det går an å se hva de automatiske
  hentingene får fra banken. Bare workeren skriver, og de siste 200 per organisasjon beholdes
  (`rydd_bankhentinger`)
- `ai_bruk`: AI-forespørsler og tokens per organisasjon, måned og funksjon. Hver organisasjon
  har et tak per måned (`AI_GRENSE`), og en administrator kan slå AI av
  (`organisasjoner.ai_aktiv`). Tale skrives først ned (`…/ai/faktura/tale`,
  `…/ai/assistent/tale`): Gemini skriver ned ordrett og sier fra når det ikke er tale i
  opptaket, og brukeren ser (og kan rette) teksten før den sendes; appen sender heller ikke
  opptak der den ikke hørte noe. Fakturautkast: teksten sendes til Gemini
  sammen med kundene og produktene (med korte id-er, så modellen bare kan velge fra
  registrene), og svaret (JSON etter et fast skjema) sjekkes før skjemaet fylles ut; ingenting
  lagres. Innbetalinger reglene ikke fant noen faktura for, får et forslag fra Gemini når den
  er rimelig sikker og beløpet, betaleren eller fakturanummeret også stemmer (`rimelig` i
  `bank.ts`; passer ingen faktura, spørres den ikke). Brukeren kan be om et forslag selv
  (`foresla_banktransaksjon`); et som ikke passer, vises da som usikkert. Forslag registreres
  aldri uten at en person bekrefter. AI-assistenten (knappen på alle sider; man velger å snakke eller skrive) tar
  kommandoer som tekst: Gemini velger handling og fyller ut feltene, serveren slår opp og
  svarer (betalinger, utestående, hvem som jobber og er borte, vakter, timer, feriedager), og
  alt som endrer noe (sende faktura eller utkast, registrere betaling, purre; melde fravær og
  sette inn vikarer, legge inn og publisere vakter, plassere på tavla og lagre rulleringen,
  føre, levere og godkjenne timer, søke om og svare på overføring av ferie) blir forslag som
  appen utfører med de vanlige rutene og brukerens tilgang når brukeren bekrefter. Hva
  assistenten kan, følger brukeren (`GET …/ai/assistent/status`): fakturadelen for dem som har
  tilgang til fakturaene, og personaldelen når ansatte og timer er slått på (vakter, tavle,
  fravær og ferie med Vaktplan), for dem som ser de ansatte og for den som selv er ansatt (også
  rollen `ansatt`, som melder seg syk, tar ledige vakter, fører og leverer timene sine, søker
  om å overføre ferie og spør om sitt eget). Hver kombinasjon har sitt eget faste svarskjema,
  og assistenten er åpen for alle medlemmer (`ai_krev`). Lønnsslipper (PDF eller
  bilde, gjerne mange i én PDF) leses til opplysningene om de ansatte (`…/ai/lonnsslipp`,
  funksjonen `lonnsslipp`, bare eier og administrator): navn, adresse, fødselsnummer,
  kontonummer, stilling, stillingsprosent, lønn, faste tillegg og andre opplysninger lønnen
  trenger (skattetrekk, feriepenger, pensjon, som havner i notatet). Fødselsnummer og
  kontonummer med feil kontrollsiffer tas ut og sies fra om; svaret er rader til importen av
  ansatte (forhåndsvisningen før noe lagres) eller fyller ut skjemaet for én ansatt, og fila
  lagres ikke. Avviser Gemini svarskjemaet
  (400, eller 500 for innviklede skjemaer), prøver serveren én gang til uten det, med
  skjemaet i systemteksten; svaret tilpasses skjemaet og sjekkes som ellers. Plattform-
  administratorene ser svaret fra Google i feilmeldingene, og «Test AI» på adminsiden prøver
  de samme forespørslene som fakturautkast og assistenten, og tale til tekst med et stille
  opptak (der AI-en ikke skal finne noen tale)
- `lonn_oppsett`, `ansatte`, `timeforinger`: ansatte og timer, slått på per organisasjon
  (Innstillinger → Personal). Ansattregisteret har personalia, ansettelse og lønn.
  Lista over de ansatte kan sorteres etter hver kolonne (nr., navn, stilling, stillingsprosent,
  faste dager, lønn, ansatt fra og rolle): trykk på overskriften, og en gang til for motsatt vei;
  på mobil velges det i «Sorter» (`web/src/sortering.tsx`). Navnet sorteres etter etternavnet,
  med norsk alfabet (Æ, Ø, Å sist, og «Aa» som Å), tall som tall, og lønnen etter beløpet med
  månedslønn før timelønn; tomme felt står sist begge veier. Valget huskes på enheten.
  Fødselsnummeret krypteres med KMS i API-et, som ikke kan lese det igjen (bare workeren kan,
  til lønn og a-melding senere); revisjonsloggen sier bare at det er registrert eller endret.
  Hver person kan ha en rolle som organisasjonen lager selv, med det navnet rollen faktisk har
  (f.eks. lege eller sekretær; `ansattgrupper`, se under). Ikke alle i registeret er ansatt: en
  rolle kan være for dem som ikke er ansatt (`ansattgrupper.ikke_ansatt`, f.eks. leger på et
  legekontor som er aksjonærer eller selvstendige), og `ansatte.arbeidstaker` følger rollen
  (triggere når personen får en annen rolle, når rollen endres og når den slettes; API-et kan
  ikke sette det selv). De som ikke er ansatt, er med i vaktplanen, på tavla (om rollen er med
  der), i bemanningskalenderen og i fraværet, men ikke i feriebanken (`feriebank`), ekstratimene eller
  arbeidsmiljølovens advarsler (der sjekkes bare overlapp og at de er aktive), og appen viser
  ikke lønn, fødselsnummer eller kontonummer for dem. Det er rollen som vises («Lege»), ikke
  «eier eller aksjonær» (tilknytningen per person fra 0054 er erstattet av rollene i 0056).
  Faste tillegg på lønnen (`ansatt_tillegg`: f.eks. funksjonstillegg per måned eller
  fagbrevtillegg per time, eventuelt for en periode) ligger på den ansatte og vises som lønnen
  (eier, administrator, regnskap og den ansatte selv); lønnskjøringen tar dem med (se under), og
  a-meldingen skal få dem som faste tillegg. Ansatte kan importeres fra lønnssystemet eller et regneark, som kunder
  og produkter (Excel eller CSV, kolonnene kjennes igjen; «Etternavn, Fornavn», norske datoer,
  prosent og årslønn tolkes): samme e-post, eller samme navn når e-posten mangler, er samme
  ansatt, fødselsnumrene krypteres før lagringen, og et fast tillegg i fila legges til eller
  oppdaterer tillegget med samme navn, og rollen i fila (f.eks. «Lege») er rollen med det navnet,
  eller en ny (`POST /ansatte/importer`, krever Import og personal).
  Kunder kan hentes inn som rollehavere (Roller → «Hent fra kunder», `POST /ansatte/fra-kunder`,
  `0058_kunder_som_rollehavere.sql`; f.eks. legene på et legekontor, som kontoret fakturerer): de
  valgte kundene legges inn med en rolle og «med fra»-dato, med navnet (foreslått fra kunden, og
  kan rettes før det hentes), e-posten, telefonen og adressen fra kunden, og personen kobles til
  kunden (`ansatte.kunde_id`, bare innenfor organisasjonen; slettes kunden, står personen uten
  kobling). En kunde som er hentet inn, hoppes over neste gang. Finnes personen alt blant de
  aktive (samme e-post, ellers samme navn; appen viser hvem før det hentes), kobles den til kunden
  og får rollen, og det som mangler av e-post, telefon og adresse, fylles ut fra kunden.
  Ansattkortet viser kunden (med lenke til kundelista) og kan fjerne koblingen.
  Enklere å legge inn ansatte (`0113_ansatte_enklere.sql`, `docs/ansatte.md`): «Ny ansatt» i tre
  steg; den ansatte kan fylle ut fødselsnummer, kontonummer, adresse og nærmeste pårørende selv
  fra Min side (`ansatt_utfylling`, med fødselsnummeret kryptert), og lederen godkjenner eller
  avviser (`godkjenn_utfylling`, `avvis_utfylling`; ingenting skrives på den ansatte før det).
  De ansatte kan også hentes fra a-ordningen (avstemmingsrapporten fra Skatteetaten, med
  systembrukeren og tilgangspakken «A-ordningen»; `aordning_import`, der fødselsnumrene ligger
  kryptert i en kolonne bare workeren leser), og arbeidsforholdID-en fra det forrige
  lønnssystemet (`ansatte.arbeidsforhold_id`) brukes i a-meldingen, så arbeidsforholdet
  fortsetter. Lista og ansattkortet sier hva som mangler før lønnen (`web/src/ansattMangler.ts`),
  og yrkeskoden søkes opp i SSBs yrkeskatalog (`server/src/yrkeskoder.ts`).
  En ansatt kan få egen innlogging: invitasjonen (`inviter_ansatt`) gir rollen `ansatt` og
  kobler brukeren til ansattkortet, og er e-posten alt med i organisasjonen, kobles den med
  en gang. Timene føres med fra og til (over midnatt går fint) og pause, eller som antall
  timer. Den ansatte leverer uka (`lever_timer`), eier eller administrator godkjenner eller
  avviser med en grunn (`godkjenn_timer`, `avvis_timer`), og begge får push-varsel. Status
  endres bare gjennom funksjonene, og leverte timer er låst for den ansatte. Overtiden regnes
  ut per uke (`arbeidstid.ts`): timene over grensen per dag, så timene over grensen per uke av
  resten, med tillegg (arbeidsmiljøloven: 9 og 40 timer, minst 40 %; grensene kan endres for
  tariffavtaler). Føringer merket som overtid teller i sin helhet med sitt tillegg, og
  ordinære timer over avtalt arbeidstid er merarbeid. Føringer uten overtid
  (`timeforinger.uten_overtid`, `0069_ekstratimer_uten_overtid.sql`: ekstra timer etter
  avtale, f.eks. fleksitid) er aldri overtid og regnes ikke med i grensene; de lønnes med
  timelønnen, eller med timesatsen som «Ekstratimer (uten overtid)» for dem med fastlønn
- `vakter`: vaktplanen. Eier og administrator planlegger vakter per dag og ansatt (fra–til,
  pause, oppgave og notat); vaktene er utkast til de publiseres (`publiser_vakter`), og da
  får hver ansatt én push-melding om sine nye vakter. Endringer i og fjerning av publiserte
  vakter varsles til dem det gjelder. De aktive ansatte ser hele den publiserte planen (se
  «De ansatte ser planen» under). En vakt uten ansatt er ledig: aktive ansatte ser
  publiserte ledige vakter og kan ta en (`ta_vakt`: raden låses, så den første får den;
  ikke passerte vakter, og ikke om den overlapper en av deres egne), og eier og administrator
  får beskjed. En uke kan kopieres til neste (eller flere uker) som utkast, uten dobbeltvakter
  og uten ansatte som har sluttet. Mens man planlegger, viser appen advarsler etter
  arbeidsmiljøloven (`vaktregler.ts`): under 11 timer hvile mellom arbeidsdagene (delte vakter
  samme dag er én arbeidsdag), under 35 timer sammenhengende fri i uka, overtid per dag og
  uke etter grensene i oppsettet, overlappende vakter og vakter utenfor ansettelsen. Timene
  kan føres fra vakten (`timeforinger.vakt_id`), og timelisten og godkjenningen viser hvor
  mange timer som var planlagt. Vaktplanen vises per dag, uke eller måned (`?visning=dag`,
  `uke` eller `maaned`): dagen som en tidslinje rolle for rolle (vaktene og de faste dagene som
  streker, hvem som har vakt ledig og hvem som er borte; trykk på en strek åpner vakten, og på en
  tom linje legges en vakt inn, og «Tavla for dagen» åpner tavla), uka rolle for rolle (på PC
  rollen over personene i tabellen, i rollenes rekkefølge; på mobil og nettbrett står rollene side
  om side i hver dag, f.eks. sekretærene i én kolonne og legene i den neste, med kanten på
  vaktene i rollens farge), og måneden som bemanningskalenderen (se under;
  kalenderen er ikke en egen fane lenger, og gamle lenker med `fane=kalender` går til måneden).
  Trykk på en dato i måneden åpner dagen. «Publiser» gjelder dagen eller uka som vises. Over
  planen velges hvilke roller som vises («Vis: Alle | Sekretærer | Leger | Uten rolle»,
  `Rollevalg` i `Roller.tsx`): det samme valget gjelder dagen, uka og måneden, og tellingene (på
  jobb, mangler vikar) følger det, mens ledige vakter (uten rolle), advarslene, «Publiser» og
  «Kopier uka» gjelder alle. Valget huskes på enheten per organisasjon (`localStorage`) og
  endrer bare visningen
- Turnus (`0106_turnus.sql`, `server/src/turnus.ts`, `server/src/turnusplan.ts`,
  `web/src/sider/Turnus.tsx`): dag-, kveld- og nattevakter i den samme vaktplanen, for dem som
  går i turnus. `vakttyper` har navn, kode (1–3 bokstaver eller tall, f.eks. D, K og N, unik i
  organisasjonen uansett store og små bokstaver), fra–til (over midnatt går fint), pause og
  farge; en type som ikke er i bruk lenger, kan ikke velges til nye vakter, men vaktene som har
  den, står. En vakt kan ha en vakttype (`vakter.vakttype_id`): tidene hentes fra typen når vakten
  lages uten tider eller typen byttes uten at tidene endres (triggeren `vakter_av_vakttype`), og
  vakten kan likevel få andre tider. En ledig vakt kan være for én rolle (`vakter.rolle_id`), og
  da kan bare de med rollen ta den (`ta_vakt`). Bemanningsbehovet (`vakttype_behov`) står per
  vakttype og ukedag, for alle roller eller per rolle (behovet per rolle kommer i tillegg), og
  helligdagene bemannes som søndager. `ansatt_vakttyper` er hvem som er med i turnusen og hvilke
  vakttyper de kan gå, og `turnus_regler` reglene (under). Alt lese- og skrivebeskyttes som
  vaktplanen (RLS: `plan` for å lese, `personal` for å endre). Visningen «Turnus»
  (`?visning=turnus&turnus=<mandag>&uker=1–8`) viser de ansatte rolle for rolle mot dagene, med
  koden for vakten i fargen til typen, fraværet (andre ser bare «F», som ellers), utkast med
  stiplet kant og en prikk ved advarsler, timene planlagt mot avtalt, og nederst de ledige vaktene
  og bemanningen mot behovet per vakttype. En rute fylles ved å trykke på den eller (på PC) skrive
  koden; Delete fjerner og pilene flytter. De ansatte ser den publiserte turnusen, uten
  bemanningsradene. «Turnus for» viser turnusen til én person i stedet (`PersonTurnus.tsx`,
  `?person=<id>`, eller `alle`): kalenderen uke for uke med vakten hver dag, fraværet og de faste
  dagene, og under vakten forkortelsene til dem som er på jobb samtidig (vakter eller faste dager som
  overlapper minst en time, også over midnatt). Trykk på en dag viser hvem som går sammen med
  personen, de andre vaktene den dagen og hvem som er borte. De ansatte velger bare mellom sin egen
  turnus («Min turnus», standard, også fra «Mine vakter») og hele turnusen, ikke kollegaenes
  kalendere (en annen id i adressen gir deres egen); de ser bare det publiserte, og andres fravær
  som «F». Eier og administrator ser alle som standard, velger hvem som helst («Turnus for», og et
  navn i dagen åpner kalenderen til den personen) og kan endre vakten fra dagen. Oppsettet (vakttyper, behov,
  hvem går hva og regler) ligger i visningen, og
  «Legg inn dag, kveld og natt» lager tre vanlige vakttyper å begynne med. Automatisk turnus
  (`POST /turnus/forslag`, `planlegg` i `turnusplan.ts`, en ren funksjon) fordeler de ansatte på
  plassene for en periode på høyst 13 uker, uansett hvilke ukedager de pleier å jobbe: dag for
  dag, som en tilordning med lavest samlet kostnad (den ungarske metoden, som rulleringen på
  tavla). Behovet en dag er det som står igjen når vaktene som finnes (også ledige), er trukket
  fra. Faste regler, som aldri brytes (plassen blir heller stående åpen): ansatt og ikke borte,
  vakttypen og rollen, én vakt per døgn, minst `hvile` timer mellom vaktene (11), høyst
  `dager_paa_rad` dager og `netter_paa_rad` nattevakter på rad, høyst hver `helg`-te helg, den
  ukentlige grensen og 35 timer sammenhengende fri i uka (arbeidsmiljøloven § 10-8; ikke for dem
  som ikke er arbeidstakere), og ikke mer enn den avtalte arbeidstiden i uka og i perioden, med
  vaktene som står der fra før og fraværet trukket fra (så turnusen ikke blir ekstratimer i
  lønnen). Den som ligger mest bak det avtalte, får plassen; ellers går vaktene helst i blokker
  av samme type, helgen holdes samlet, nattevakter og helger fordeles jevnt etter
  stillingsstørrelse, og dagvakt rett etter nattevakter unngås. Tilkallingsvikarer (uten avtalt
  arbeidstid) brukes bare når ingen andre kan. Det som ikke kan fylles, vises med grunnen (f.eks.
  «for lite hvile» eller «jobber helg for ofte») og kan bli ledige vakter for rollen. Forslaget
  vises før det legges inn som utkast (`POST /turnus/kjoringer`, `turnus_kjoringer`): en ny
  kjøring erstatter utkastene fra de forrige i perioden, og en kjøring kan angres
  (`DELETE /turnus/kjoringer/:id`). Vakter som er publisert eller endret for hånd (da settes
  `turnus_id` til null), står. Vaktene publiseres som før, med varsler. AI-assistenten kan legge
  inn vakter med vakttype («nattevakt til Ola på fredag»), og rapporten «Turnus»
  (`personal.turnus`) viser vaktene og timene per ansatt og vakttype for en periode, med helger,
  helligdager, det som ikke er publisert og de ledige vaktene
- `vaktbytter` (`0060_vaktbytte.sql`, `server/src/vaktbytte.ts`): den ansatte gir bort en
  publisert vakt eller en fast arbeidsdag (den blir en vakt med de samme tidene,
  `vakt_fra_plan`), til en bestemt kollega eller til alle med samme rolle (uten rolle: alle), eller
  bytter den mot en vakt eller fast dag en kollega har. Kollegaene er de aktive med innlogging og
  samme rolle (`vaktbytte_kollega`); åpne tilbud står blant de ledige vaktene deres. Kollegaen tar
  vakten (et åpent tilbud: den første får den, raden låses), bytter eller sier nei takk, og kan
  angre mens byttet venter. `lonn_oppsett.vaktbytte`: `godkjenning` (standard: eier eller
  administrator godkjenner eller avviser med en grunn, og ser advarslene etter
  arbeidsmiljøloven byttet gir de to), `fritt` (gjennom med en gang) eller `av`. Alt sjekkes
  når tilbudet lages, når kollegaen svarer og når byttet gjøres (`vaktbytte_utfor`): vakten har
  ikke begynt, den som gir den bort, er ikke borte og har ikke vikar (vakten står for
  sykepengene, og lederen setter inn vikar), og den som tar den, er aktiv, ansatt den dagen, ikke
  borte og har ingen annen vakt eller fast dag som overlapper (`vaktbytte_hindring`; om
  kollegaer sies bare «annen vakt» eller at de ikke kan, siden fraværet er skjult). Når byttet går
  gjennom, flyttes vakten (ved bytte begge), en fast dag samme dag hos den som får vakten blir en
  vakt først, og plassene på tavla følger med (`vaktbytte_tavle`: plassene i fasene vakten
  dekker, og den faste oppgaven, som for en vikar). Den som gir bort en vakt på en fast
  arbeidsdag, får fri den dagen (`arbeidsplan_fri`), så den faste dagen ikke kommer tilbake; ved
  et bytte flyttes timene i planen til dagen de fikk igjen (`byttet_til`), så byttet ikke blir
  ekstratimer. Endrer lederen dag, tid eller ansatt på en vakt med et åpent tilbud, er tilbudet
  utgått; et tilbud som ikke er besvart når vakten begynner, vises som utgått. De to, kollegaene
  (åpne tilbud) og eier og administrator (til godkjenning) får push-varsler (`vakter`). Den
  ansatte ser byttene de er med i og de åpne tilbudene fra kolleger (`vaktbytte_liste`), eier,
  administrator og regnskap alle; alt annet går gjennom funksjonene.
  Eier og administrator gir bort eller bytter en vakt eller fast arbeidsdag rett fra vaktplanen
  (`0072_vaktbytte_leder.sql`, «Bytt eller gi bort» i vaktskjemaet,
  `GET /vaktbytter/leder/muligheter` og `POST /vaktbytter/leder`): uten godkjenning og uansett
  innstillingen, med alle aktive i organisasjonen (også med en annen rolle eller uten innlogging),
  og også vakter som ikke er publisert. `leder_bytt_vakt` lagrer byttet som godkjent
  (`av_leder`, «Gitt bort»/«Byttet» av lederen i lista) og gjør det med `vaktbytte_utfor`, med de
  samme sjekkene; vakter med førte timer byttes ikke. Med `forhandsvis` gjøres byttet og rulles
  tilbake (savepoint), så lederen ser de nye advarslene etter arbeidsmiljøloven før det
  bekreftes. De to får beskjed når en av vaktene er publisert.
  Fridagen (`0074_vaktbytte_fridag.sql`): gir den ansatte bort en fast arbeidsdag (eller vakten på
  en fast arbeidsdag) uten å få en vakt igjen, og får fri den dagen (`gir_fridag`), velger de hva
  fridagen tas fra (`vaktbytter.fri`, når `lonn_oppsett.vaktbytte_fridag` er på, som er
  standard): en feriedag, timer fra timebanken (timene vakten var på, `fri_timer`) eller betalt
  fravær med en grunn (`fri_grunn`); med timelønn også fri uten lønn (standard for dem), med
  fastlønn må den tas fra noe. `sjekk_fridag` sjekker at feriedagene og timene finnes, og det
  som er valgt i bytter som venter, regnes som brukt (`ferie_i_vaktbytter`, og
  `timebank_saldo.sokt`); `vaktbytte_fridag` gir appen valgene med saldoene. Ferie, timebanken og
  betalt fravær er fravær lederen ellers registrerer, så et slikt bytte må alltid godkjennes av
  eier eller administrator (også med `fritt`), og når det går gjennom, registrerer
  `vaktbytte_utfor` fraværet (ferie, avspasering med timene, eller permisjon med lønn) og
  lagrer det på byttet (`fravaer_id`). Valget ser bare den som ga bort vakten, og eier og
  administrator (`ser_fravaertype`; ikke kollegaen, ikke regnskap og ikke revisjonsloggen for
  andre); lederen får det i varselet (`vaktbytte_fri`, som system). Lederen kan også velge
  fridagen (eller ikke noe fravær) når de gir bort en ansatts faste arbeidsdag i vaktplanen, og
  da registreres fraværet med en gang
- `fravaer`: sykdom, sykt barn, ferie, permisjon, kurs og annet fravær per ansatt (fra og med, til
  og med). Permisjon kan være med lønn (`betalt`, med timene: med timelønn lønnes de i
  lønnskjøringen som «Permisjon med lønn», med fastlønn går lønnen som vanlig). Eier og administrator registrerer alt; den ansatte melder selv sykdom (fra og med
  i går) og kan bare endre sluttdatoen på den etterpå. Melder den ansatte seg syk, får eier og
  administrator varsel med hvor mange vakter som trenger vikar; registrerer leder fravær, får
  den ansatte beskjed. Den som er borte, tas ut av ressursene: vaktene er merket med fraværet,
  teller ikke i advarslene eller som planlagt arbeid, og står som «mangler vikar». Fravær er
  helseopplysninger: bare eier, administrator, regnskap og den ansatte selv ser det. Hva slags
  fravær det er (syk, sykt barn, ferie, permisjon, kurs, annet) og notatet ser bare eier og
  administrator, som registrerer og følger opp fraværet, og den ansatte selv. Alle andre (f.eks.
  regnskap) ser bare at den ansatte har fravær («F») i fraværslista, vaktplanen, på tavla og i
  bemanningskalenderen, og fraværet står ikke i revisjonsloggen for dem
  (`faktura.fravaer_type`, `0047_fravaer_skjult.sql`)
- Egenmelding (`0071_egenmelding.sql`, `server/src/fravaer.ts`, «Meld deg syk» og «Send
  egenmelding» under Mine vakter): den ansatte sender egenmelding for egen sykdom eller sykt barn
  når sykdommen meldes, eller etterpå for sykdom de siste 16 dagene, og bekrefter erklæringen
  (og svarer på om fraværet har sammenheng med arbeidet); eier og administrator får varsel.
  `fravaer.dokumentasjon` er egenmelding (med `egenmeldt` og `egenmeldt_av`) eller sykmelding
  (legeerklæring for sykt barn), som lederen registrerer, også en egenmelding på papir. Den
  ansatte kan ikke endre eller fjerne dokumentasjonen etterpå. Databasen sjekker reglene
  (`faktura.fravaer_egenmelding`): egen sykdom inntil 3 kalenderdager på rad og 4 ganger i
  løpet av 12 måneder, etter to måneder i jobben (folketrygdloven § 8-24); arbeidsgiveren kan
  gi mer under Innstillinger → Personal → Ferie og egenmelding (`lonn_oppsett.egenmelding_dager`,
  `egenmelding_ganger`, `egenmelding_dager_aar`, f.eks. IA-ordningen med 8 dager per gang og 24
  dager i løpet av 12 måneder), aldri mindre: lovens regler gjelder alltid. Sykt barn: inntil 3
  dager på rad (`egenmelding_barn_dager`), og telles ikke med i de fire gangene. Fravær med
  egenmelding som henger sammen (dagen etter), er samme tilfelle
  (`faktura.egenmelding_tilfeller`, `faktura.egenmelding_brukt`). Dokumentasjonen følger typen:
  bare eier, administrator og den ansatte selv ser den. Rapporten «Sykefravær og egenmeldinger»
  ligger i rapportmodulen
- Feriebank (`0050_feriebank.sql`, `ferie.ts`, siden «Ferie»): feriedagene hver ansatt har i
  ferieåret (kalenderåret), hva som er avviklet (til og med i dag) og planlagt, og hva som er
  igjen. Avviklet og planlagt regnes av fraværet med typen ferie (`ferie_saldo`), så banken
  justeres av seg selv når ferie registreres, endres eller slettes. Dagene telles i den
  ansattes arbeidsdager: dagene i den faste arbeidsplanen som gjelder den dagen (ellers mandag
  til fredag), uten helligdagene (`helligdager`, påsken regnes ut). Retten er
  `lonn_oppsett.ferie_dager` (standard 25, fem uker) regnet om etter dagene i uka den ansatte
  jobber, med en uke ekstra fra året den ansatte fyller 60 og én uke for den som begynner
  etter 30. september (ferieloven § 5), eller `ansatte.ferie_dager` når den er satt. Den
  ansatte søker om å overføre dager til neste år (`ferie_overforinger`, fra i år eller i
  fjor); eier og administrator får varsel, godkjenner eller avslår, og den ansatte får svar.
  Godkjente dager trekkes fra i året de overføres fra og legges til året etter, og ingen kan
  overføre mer enn det som er igjen. Fraværsskjemaet og ansattkortet viser hva som er igjen.
  Som fraværstypen ser bare eier, administrator og den ansatte selv feriebanken
- Timebank (`0073_timebank.sql`, `timebank.ts`, fanen «Timebank» under Timer): timer den ansatte
  har jobbet mer enn avtalt, og som tas ut som fri senere. Den slås på per organisasjon
  (`lonn_oppsett.timebank`, `faktura.timebank_paa`). Inn: godkjente timeføringer merket «til
  timebanken» (`timeforinger.timebank`), bare overtid eller ekstratimer uten overtid (databasen
  avviser vanlige timer); levert og ikke godkjent vises som «venter på godkjenning». Ut:
  avspasering i hele dager er fravær med typen `avspasering` og timene den tar fra banken
  (`fravaer.timer`; foreslått av de planlagte timene, vakter og faste dager, ellers en vanlig
  arbeidsdag per dag, `avspasering_forslag`), og noen timer en dag er en post i
  `timebank_poster` med typen `avspasering`. Eier og administrator kan også justere banken
  (`justering`, pluss eller minus med en grunn, f.eks. en dag for jobb på en fridag, i timer
  eller dager) og betale ut timer (`utbetaling`). Saldoen regnes av dataene, ikke lagret
  (`timebank_saldo`, `timebank`): inn minus avspasert og utbetalt, pluss justert, og vises også
  i dager (avtalt arbeidstid per uke delt på dagene i den faste planen, ellers fem; `dag_timer`).
  Den ansatte søker om avspasering (`avspasering_soknader`, `sok_avspasering`): hele dager eller
  noen timer én dag, fra en uke tilbake og høyst tre måneder, ikke mer enn saldoen minus det som
  er søkt om fra før, og ikke over annet fravær. Eier og administrator får varsel og godkjenner
  (timene kan endres, og `behandle_avspasering` lager fraværet eller posten) eller avslår med
  en grunn; den ansatte får svar og kan trekke søknaden mens den venter. Avspaseringen avtales,
  så den gjelder først når den er godkjent. Lønnskjøringen lønner ikke timene som settes i
  banken, men overtidstillegget for dem utbetales med en egen linje (arbeidsmiljøloven § 10-6
  tolvte ledd: overtid kan avspaseres etter skriftlig avtale, tillegget betales likevel). Med
  timelønn lønnes avspaseringen i perioden den tas ut («Avspasering fra timebanken», fordelt på
  virkedagene), og med fastlønn går lønnen som vanlig. Utbetalinger lønnes i neste vanlige
  kjøring med timelønnen eller timesatsen («Utbetalt fra timebanken»), og merkes med
  `lonnskjoring_id` når kjøringen godkjennes (`lonnsslipper.timebank_poster`); de kan da ikke
  endres eller slettes før kjøringen åpnes igjen, og en lønnet føring kan ikke settes i eller
  tas ut av banken.
  Eier, administrator og regnskap ser saldoene med verdien (saldoen ganger timelønnen eller
  timesatsen, uten feriepenger og arbeidsgiveravgift), den ansatte sin egen, og søknadene ser
  bare eier, administrator og den ansatte selv. Rapporten «Timebank» ligger i rapportmodulen
  og kan sendes til regnskapsføreren hver måned
- `vakter.vikar_for`: en vikar settes inn som en egen vakt med samme tid og oppgave som vakten
  til den som er borte (den beholder sin). Vikarvakten publiseres med en gang med varsel til
  vikaren, tar over plassene på tavla, og kopieres ikke til neste uke. Vikaren kan være en ny
  ansatt (tilkalling, timelønn) lagt inn fra skjemaet
- `tavle_faser`, `tavle_oppgaver`, `tavle_behov` og `tavle_plasseringer`: tavla
  (ressursfordelingen). Organisasjonen lager selv fasene (radene, f.eks. forvakt, mellomvakt
  og senvakt eller før og etter lunsj, med tidsrom) og oppgavene (kolonnene, f.eks. telefon,
  resepsjon og lab), med hvor mange som trengs i hver oppgave, eventuelt forskjellig per fase.
  Ressursene en dag er de som har vakt i vaktplanen eller fast arbeidsdag etter
  arbeidsplanen, og hver hører til fasene vakten overlapper (en hel fast dag hører til alle). Eier og administrator plasserer dem i oppgavene (én oppgave per ansatt og fase;
  dra og slipp på PC, trykk på mobil) og kan kopiere plassene fra en annen dag. Den som er
  borte, kan ikke plasseres, og plassene den har, teller ikke. En rolle kan stå utenfor tavla
  (`ansattgrupper.tavle`, `0057_rolle_tavle.sql`; f.eks. legene, mens sekretærene fordeles): de
  med rollen står ikke der, rulleringen og kopieringen tar dem ikke med, og de kan ikke plasseres
  (databasen lager ikke plassen, og API-et sier fra). Når rollen tas ut av tavla, eller personen
  får en slik rolle, fjernes plassene deres fra i dag av; i vaktplanen, bemanningskalenderen og
  fraværet er de med som før. Regnskap ser tavla, og den ansatte ser sine egne plasser under
  Mine vakter
- Norske helligdager (`server/src/helligdager.ts`, `web/src/helligdager.ts` og
  `faktura.helligdager` i databasen, likt regnet): 1. nyttårsdag, skjærtorsdag, langfredag,
  1. og 2. påskedag, 1. mai, 17. mai, Kristi himmelfartsdag, 1. og 2. pinsedag og 1. og 2.
  juledag (påsken etter den gregorianske kalenderen). De faste arbeidsdagene gjelder ikke da,
  så de er ikke med i bemanningen, på tavla, i rulleringen eller som planlagt arbeid;
  feriebanken teller dem ikke som feriedager. Bemanningskalenderen viser dem med rød dato og
  navn, uten å varsle om behovet, og vaktplanen, timene og tavla viser navnet på dagen
- Rullering på tavla (`server/src/rullering.ts`, `POST /tavle/rullering`): de som er på jobb
  i en periode (høyst 31 dager), fordeles på oppgavene så alle får gjøre alt etter tur. Hver
  dag og fase for seg, i rekkefølge: behovet fylles først (én i hver oppgave før noen får to,
  og mangler det folk, i oppgavenes rekkefølge), resten går jevnt til oppgavene uten behov
  (har alle behov, står resten uten oppgave), og behov 0 betyr ingen. Hvem som får hva, er
  en tilordning med lavest samlet kostnad (den ungarske metoden): andelen av plassene den
  ansatte har hatt i oppgaven de siste åtte ukene (de nyeste teller mest, halvert hver
  annen uke), helst ikke det samme som forrige arbeidsdag, og en annen oppgave enn i fasene
  før samme dag; faser som overlapper i tid, gir samme oppgave (valgfritt: samme oppgave
  hele dagen). Plassene rulleringen setter, er merket (`tavle_plasseringer.rullert`) og
  byttes ut når den kjøres igjen for de samme dagene, mens plassene satt for hånd står og
  teller med (en plass som flyttes for hånd, er ikke lenger rullert); med `behold: false`
  fordeles også de. `tavle_utelatt`: hvem rulleringen ikke setter i en oppgave (uten rad
  kan alle; uten noen oppgave er den ansatte utenfor rulleringen), styrt i oppsettet av
  tavla; for hånd kan alle plasseres. `tavle_fast_oppgave` (`0059_tavle_fast_oppgave.sql`): en
  ansatt kan ha en fast oppgave (f.eks. laben), valgt i oppsettet av tavla eller ved å trykke på
  navnet. Rulleringen setter dem alltid der, i alle fasene de er på jobb og oppgaven trengs (også
  når behovet er dekket; der den ikke trengs, står de uten plass), og de rulleres ikke. Uten en
  plass i fasen står de der likevel, på tavla («Fast»), i «Mine vakter» og for AI-assistenten
  (regnet ut i API-et, `fastePlasser`, og ikke lagret); en plass satt for hånd en dag står foran,
  og en vikar tar over plassen. En rolle som tas ut av tavla, tar også den faste oppgaven. Appen viser et forslag (dagene med fasene og
  oppgavene, behovet som mangler og fordelingen per ansatt) før det lagres
- `arbeidsplaner` og `arbeidsplan_dager`: den faste arbeidsplanen til en ansatt, lagt inn i
  ansattskjemaet ved stillingsprosenten: ukedagene den ansatte jobber, med klokkeslett (og
  pause) eller som hel dag (en femtedel av arbeidstiden i full stilling, vanligvis 7,5 timer),
  gjeldende fra en dato. En endring blir en ny plan fra en dato, så tidligere måneder beholder
  planen som gjaldt da; en plan uten dager betyr ingen faste dager fra da. En fast dag er en
  dag i planen uten vakt (en vakt samme dag gjelder i stedet) og ikke en helligdag (da har den
  ansatte fri, og timene en vakt gir den dagen, er ekstra), og den vises i
  bemanningskalenderen, vaktplanen, på tavla og i timelisten (med «Før timer»), og teller som
  planlagt arbeid. Vikar for en fast dag gir en vakt etter planen (`POST /vakter/fra-plan`) som
  vikaren dekker. En fast dag som er gitt bort i et vaktbytte, gjelder ikke (`arbeidsplan_fri`).
  En hel dag (det vanligste) står bare med navnet, uten «hel dag» eller klokkeslett, i
  vaktplanen, på tavla, i kalenderen, i timelista og hos AI-assistenten.
  Ekstratimer (`server/src/arbeidsplan.ts`): med plan timene utover planen den dagen (en dag
  med fri har ingen timer i planen, og timene fra en fast dag som er byttet, er flyttet til
  dagen den ansatte fikk igjen); uten plan timene utover avtalt arbeidstid i uka (alle timene
  for tilkallingsvikarer); vakter den ansatte er borte fra, teller ikke. En dag med førte timer
  (levert eller godkjent) regnes etter dem i stedet for vaktene (`beregnBemanning` med `forte`,
  det som faktisk er jobbet), i vaktplanen, kalenderen og rapporten. Rapporten over
  ekstratimer per ansatt i en periode tas ut som PDF eller CSV (`/ekstratimer.pdf|.csv`)
- Bemanningsdataene registreres ett sted og brukes overalt: stillingsprosenten, arbeidstiden og
  de faste dagene ligger på den ansatte (`ansatte`, `arbeidsplaner`), og fraværet og ferien i
  `fravaer`. De vises i vaktplanen, på tavla, i bemanningskalenderen, i timelista og i
  ansattkortet, og kan endres fra alle: «Registrer fravær» og «Arbeidstid og faste dager» åpner
  de samme skjemaene som i ansattkortet (fra en vakt, en plass på tavla, en dag eller et navn i
  kalenderen og en ansatts uke i timelista), og ansattkortet viser fraværet og ferien til den
  ansatte. Stillingsprosenten følger de faste dagene når de endres (timene i uka av arbeidstiden
  i full stilling), og kan endres etterpå. `lonn_oppsett.full_stilling` er organisasjonens
  arbeidstid i full stilling (vanligvis 37,5), som nye ansatte får (`0048_full_stilling.sql`)
- `lonn_oppsett.helg` (`0064_helg.sql`): åpent i helgene (standard: ja). Eier og administrator
  slår det av under Innstillinger → Personal → Arbeidstid og overtid når de har stengt lørdag og søndag; alle i
  organisasjonen får det i `mine_organisasjoner.helg` (`/api/meg`). Med stengt helg viser
  vaktplanen (dagen, uka og måneden), tavla, timeføringen (timelista og ukeoversikten) og de
  faste arbeidsdagene bare mandag–fredag, ukevelgeren viser «5.–9. okt.», og dag for dag (i
  vaktplanen og på tavla) hopper over helgen; «i dag» på en lørdag eller søndag er mandagen etter.
  Lørdag og søndag vises likevel når noen har vakt, fast dag eller timer da, så ingenting blir
  borte, og en vakt som legges på en lørdag, får en merknad. Med åpen helg viser måneden alle
  dagene (før bare helgedager med vakter). AI-assistenten legger perioder («hele neste uke») på
  mandag–fredag (dagene brukeren sier, gjelder likevel), og hopper over tomme helgedager når den
  forteller hvem som jobber
- `lonn_oppsett.bursdag_varsel` og `ansatte.bursdag_varsel`: bursdagsvarsler. Eier og
  administrator slår dem på under Innstillinger → Personal → Bursdager (de ansatte har ikke tilgang
  dit) og velger push-varsel, e-post eller begge. Når en aktiv ansatt har bursdag (fødselsdatoen
  på ansattkortet; 29. februar feires 28. februar i år som ikke er skuddår), får alle de andre i
  organisasjonen beskjed kl. 08 norsk tid: medlemmene og de aktive ansatte, også dem uten
  innlogging når det går på e-post, men ikke den som har bursdag (`bursdager_i_dag`,
  `bursdag_mottakere`). Workeren tar det i hjerteslaget hvert minutt (`server/src/bursdager.ts`),
  én gang per ansatt og dag, og e-posten går til hver mottaker for seg. En ansatt kan unntas i
  ansattkortet, og hver bruker kan slå av push om bursdager for seg selv (varseltypen
  `bursdag`). Varselet sier ikke alderen (`0045_bursdager.sql`)
- Klokkeslett skrives og vises med 24-timersklokke (tt:mm) overalt i appen, også på enheter
  med engelsk språk, der nettleserens eget klokkeslettfelt ville vist AM og PM. Feltet
  (`Klokkeslett` i `web/src/uke.tsx`) tar også «730», «7.30» og «1530» og retter dem til 07:30
  og 15:30
- Personalmodulen på mobil (Ansatte, Vaktplan, Timer, Ferie, Lønn, Beskjeder og Sjekklister; `main[data-modul="personal"]` i
  `web/src/styles.css`) er tettere enn resten av appen, så det blir mindre å rulle: mindre knapper,
  felt og rader (fortsatt 16 px tekst i feltene, så iPhone ikke zoomer), vaktplanen én dag om
  gangen med en dagvelger (ukedagene med hvor mange som er på jobb, og «!» når en vakt mangler
  vikar; samme ukedag når uka byttes), navnene på tavla ved siden av hverandre under oppgaven,
  og forklaringen i vaktplanen for måneden i «Forklaring». PC og fakturadelen er som før
- `ansattgrupper` og `ansatte.gruppe_id`: rollene (i appen «Roller»; f.eks. lege og sekretær),
  med hvor mange som trengs på jobb per dag, om de med rollen er ansatt (`ikke_ansatt`), og om
  de er med på tavla (`tavle`, se over).
  Rollene settes opp under Ansatte → Roller og i vaktplanen for måneden, og velges (eller lages,
  «+ Ny rolle») i ansattskjemaet; de hører til «Ansatte og timer», ikke bare vaktplanen.
  Bemanningskalenderen (månedsvisningen i vaktplanen, `web/src/sider/Bemanning.tsx`; fra de faste
  arbeidsplanene, vaktene og fraværet) viser måneden med datoene nedover og folkene bortover,
  rolle for rolle: på jobb (✓), fri (–),
  fravær (for eier og administrator Fe ferie, S syk, SB sykt barn, P permisjon, K kurs, A
  annet; for andre bare F) eller ekstratimer, nederst ekstratimene i måneden per ansatt,
  og til høyre hvor mange med hver rolle som er på jobb mot behovet, vakter uten vikar og
  ledige vakter. Så kan f.eks. legene ses opp mot sekretærene, også leger som ikke er ansatt.
  Timene de ansatte har ført (`/vakter` gir `forte`: levert og godkjent, og radtilgangen gir en
  ansatt bare sine egne), står i uka, dagen og måneden når de ikke er som planlagt (`fortAvvik` i
  `web/src/sider/Vakter.tsx`: andre tider, flere eller færre timer, eller en dag uten vakt eller
  fast dag), og den som har ført timer en dag, er på jobb.
  Roller kan lages fra stillingene, og kunder hentes inn som rollehavere (se over).
  AI-assistenten svarer med det samme når man spør hvem som jobber («Lege 6 av 7 (mangler 1),
  Sekretær 4 av 4»)
- `ansatte.forkortelse` (`0061_forkortelser.sql`): en kort forkortelse for hver person, brukt der
  plassen er liten (kolonnene i vaktplanen for måneden). Den lages
  av navnet når den mangler (`ny_forkortelse`: forbokstavene i fornavn og etternavn, så to
  bokstaver fra etternavnet eller fornavnet, så et tall; «KN», «KNO», «KAN», «KN2»), er unik i
  organisasjonen uten hensyn til store og små bokstaver, og kan endres i ansattskjemaet (1–6
  tegn: bokstaver, tall og bindestrek). Tømmes den, lages en ny; de som fantes, fikk en da
  kolonnen kom
- `beskjeder` og `beskjed_lest` (`0062_beskjeder.sql`, `server/src/beskjeder.ts`, siden
  «Beskjeder»): alle i organisasjonen kan legge en beskjed til én eller flere roller (f.eks.
  legene) eller til alle, eventuelt med push-varsel (varseltypen `beskjed`) til de aktive med
  rollene, eller til alle medlemmene, men ikke til den som skrev den. En beskjed til roller ses
  av de aktive med rollene, av den som skrev den, og av eier, administrator og regnskap (som ser
  de ansatte; `ser_beskjed`); en beskjed til alle ses av alle i organisasjonen. Navnet til den
  som skrev den, kommer fra ansattregisteret (ellers fra innloggingen), og beskjeden kan ikke
  endres; den som skrev den, og eier og administrator, kan slette den. `beskjed_lest` har når
  hver bruker sist så beskjedene: nye er andres beskjeder etter det, høyst 14 dager gamle. De
  står merket på siden, og tallet på dem står i menyen (på mobil ved Personal i bunnmenyen, ellers
  som en prikk på «Meny»); siden henter nye beskjeder hvert minutt mens den er åpen
- Sjekklister (`0114_sjekklister.sql`, `server/src/sjekklister.ts`, `web/src/sider/Sjekklister.tsx`,
  funksjonen `sjekklister` i Personal; se `docs/sjekklister.md`): administrator (`personal`) lager
  `sjekklister` med `sjekkliste_punkter` som gjøres daglig, ukentlig, månedlig eller ved behov, av
  alle eller av rollene (`ansattgrupper`) som har dem (`kan_gjore_sjekkliste`; administrator kan
  alltid). De faste har én `sjekkliste_utfyllinger` per periode (dagen, uka fra mandag eller
  måneden; `sjekkliste_periode`, unik indeks), ved behov én per gang. `sjekkliste_svar` er
  «ok» eller «avvik» med kommentar (påkrevd), med teksten på punktet slik den var; «Alt
  normalt» gir «ok» på resten, og en fullført utfylling kan ikke endres. Avvikene går som
  varsel (varseltypen `sjekklister`) til eier, administrator og egne roller med Personal når
  utfyllingen fullføres, og administrator lukker dem med tiltaket; den som meldte avviket, får
  varsel. Alt skrives gjennom funksjoner i databasen (security definer) som sjekker tilgangen, og
  tabellene kan bare leses: de som ser personalet (`personal_les`), ser alt, de andre sjekklistene
  de gjør og sine egne svar. Lista over sjekklistene sier om forrige periode ble gjort
  (`sjekkliste_forrige`; daglig med stengt i helgene er det hverdagen før), og oversiktene viser
  det som skal gjøres (den ansatte) og åpne avvik og sjekklister som ikke ble gjort (lederen).
  Rapportene `personal.sjekklister` og `personal.sjekkliste_avvik` ligger i rapportmodulen
- `funksjoner` og `org_funksjoner`: hvilke funksjoner hver organisasjon har tilgang til
  (fakturaene, EHF, bank, AI, gjentakende fakturaer, flere fakturaer, påminnelser, rapporter,
  import, Google Disk, ansatte og timer, vaktplan og bemanning, sjekklister, lønn, regnskap;
  vaktplanen, sjekklistene og lønnen bygger på ansatte og timer, og fakturafunksjonene som EHF og
  påminnelsene på fakturaene), gruppert i modulene Faktura, Personal, Lønn og Regnskap. Plattformadministratoren
  slår modulene av og på med kjernen og funksjonene under hver i detaljene for organisasjonen
  (Plattform → Organisasjoner), og velger standarden for nye organisasjoner nederst samme sted; de
  som fantes da funksjonene kom, beholdt alt. Banken, AI og importen virker uten Faktura (regnskapet
  bruker banken). API-et avviser rutene
  til en funksjon organisasjonen ikke har (`server/src/funksjoner.ts`, med svaret husket et
  halvt minutt), bakgrunnsjobbene hopper over organisasjonen (bankhenting, gjentakende
  fakturaer, EHF-sending, som da går på e-post, påminnelser og Google Disk), og appen
  skjuler det som ikke er slått på (`mine_organisasjoner.funksjoner`)
- Uten organisasjonsnummer (`0119_uten_orgnr.sql`): en privatperson (type `privatperson`), og
  et foretak som ikke har lagt inn nummeret, har bare fakturaene: funksjonene i Faktura uten
  EHF (`funksjoner.uten_orgnr`; Peppol krever organisasjonsnummer). Personal, Lønn, Regnskap og
  EHF krever organisasjonsnummer. Regelen ligger i `har_funksjon`, så appen, API-et
  (`funksjoner.ts` svarer «… krever organisasjonsnummer. Legg det inn under Innstillinger →
  Organisasjon.»), modulene og bakgrunnsjobbene følger den, og det som er slått på, virker
  straks nummeret er lagt inn. I appen velger man mellom Foretak, Privatperson og Regnskapsbyrå
  når organisasjonen lages; foretak og regnskapsbyrå må ha et gyldig organisasjonsnummer (slås
  opp i Enhetsregisteret), privatpersonen ikke. Får en privatperson organisasjonsnummer senere
  (f.eks. et enkeltpersonforetak), legges det inn under Innstillinger → Organisasjon
  (`POST /api/org/:org/orgnr`, `faktura.legg_inn_orgnr`, bare eier og administrator, én gang):
  navnet, adressen og mva-registreringen hentes fra Enhetsregisteret, privatpersonen blir
  foretak (typen kan ellers ikke endres), og for et enkeltpersonforetak blir personens navn
  innehaver, så fakturaene fortsatt kan sendes i det navnet. Uten organisasjonsnummer kan
  ingen være verifisert (`sett_verifisering`), så grensen på 20 fakturaer og 50 000 kr per
  måned gjelder; menypunktet «Verifiser organisasjon» vises først når nummeret er lagt inn.
  Plattformadministratoren ser «krever org.nr.» ved det som ikke virker for organisasjonen.
  Oppslaget i Enhetsregisteret for skjemaene (`/api/brreg/:orgnr`) bruker testmiljøet for
  testbedriftene (nummer som begynner på 2 eller 3); verifiseringen bruker alltid det ekte
  registeret
- Menyen i appen har ett punkt for fakturaene: Fakturaer har fanene Alle, Utkast, Ubetalt,
  Betalt, Kreditert, Gjentakende og Innbetalinger (`web/src/fakturameny.tsx`). Gjentakende og
  Innbetalinger har de samme adressene som før (`/gjentakende`, `/innbetalinger`), og
  «Fakturaer» er valgt i menyen på alle tre. Lista kan også filtreres fra en lenke: bare de
  forfalte under Ubetalt (`?status=utstedt&forfalt=1`) og fakturaene og kreditnotaene med
  fakturadato i én måned, uten utkastene (`?maaned=ÅÅÅÅ-MM`). Filteret vises som en brikke under
  fanene, og et trykk på brikken eller en annen fane tar det bort. Kortene på oversikten,
  «Til oppfølging» og varselet om flere forfalte fakturaer lenker dit.
  Innstillingene har faner med underfaner (`?fane=&del=`, `Innstillinger.tsx`): Organisasjon
  (opplysningene, brukerne, rollene, regnskapsføreren eller klientene, og sletting for eieren),
  Faktura (fakturaoppsettet, logoen, betaling og purring, kontonumrene, banken og EHF), Personal
  (arbeidstid og overtid, ferie og egenmelding, vaktbytte, timebanken og bursdagene), Lønn
  (lønnsoppsettet, betalingsfila og bokføringen), Min konto
  (innloggingen, Google Disk, KI-tilkoblingene, opplysningene og slettingen) og App (appen og varslene). Organisasjon, Faktura, Personal og
  Lønn er bare for eier og administrator, og bare når modulene er på. Hver del lagrer bare sine
  felt (`PATCH /org/:id` tar imot deler av organisasjonen), og det som ikke er lagret, blir med
  mellom underfanene. Gamle lenker og varsler (`?fane=betaling`, `?fane=ehf`, `?fane=brukere` og
  `?fane=personal#lonn`, `#afp`) går til fanen og underfanen der delen er nå (`nyAdresse`).
  Skattekortene og oppsettet for a-meldingen er flyttet til Lønn, der de brukes: koblingen til
  Skatteetaten og hentingen på Lønn → Skattekort (med skattekortene til de ansatte), og
  virksomheten, pensjonsleverandøren og de andre virksomhetene på Lønn → A-melding
  (`LonnAmeldingOppsett.tsx`, `?oppsett=1`). De gamle adressene (`?fane=lonn&del=skattekort`,
  `&del=amelding`, `?fane=skattekort`, `#skattekort`, `#amelding`) går dit (`flyttetTilLonn`)
- Sidemenyen (`App.tsx`) har fast bredde og samme oppbygning på alle sider. Den har modulene:
  Oversikt øverst, forsiden for hver rolle (se under), Faktura (Fakturaer, Kunder og Produkter),
  Personal (Ansatte, Vaktplan, Timer eller «Timer og ferie», Beskjeder og
  Sjekklister), Lønn (fanene på Lønn: Lønnskjøringer, A-melding, Skattekort, Sykepenger, Årsoversikt,
  Reiser og Mine lønnsslipper), Regnskap (delene av Regnskap, som `?fane=` på `/regnskap`, i gruppene Daglig:
  Bilag, Utgifter og Bank; Skatt og avgift: Mva og Skatteetaten; Avslutning: Saldobalanse,
  Periodiseringer og Årsoppgjør; Eiendeler og kontoer: Anleggsmidler, Saldoavskrivninger og
  Kontoer) og Rapporter, og nederst Konto (Innstillinger, Verifiser organisasjon for eier og
  administrator, og Installer appen). En modul med én side er en vanlig lenke. En modul med flere
  sider foldes ut med et trykk, og sidene står da rett under den, uten ikon og med en strek ned
  fra modulen (siden man er på, er markert på streken); et trykk til folder den sammen. Bare
  modulen man trykker på, endres, så den blir stående der den er, og flere kan være foldet ut.
  Modulen man går inn i, foldes ut av seg selv; folder man den sammen, står den sånn til man går
  til en annen modul. Hvilke som er foldet ut, huskes på enheten (`sidemeny`, `useUtfoldet` i
  `meny.tsx`), og blir lista for lang, ruller den, med siden man går til, synlig. Fanene på
  Regnskap vises ikke på siden mens sidene står foldet ut i menyen.
  Tallet på nye beskjeder står ved modulen og siden. Lista ruller, og bunnen (utseendet, navnet,
  tannhjulet for Plattform for plattformadministratoren, se under, og «Logg ut») står fast. Utseendet er én knapp (`TemaBryter.tsx`): hvert trykk bytter mellom
  systemets, lyst og mørkt utseende, først til det motsatte av det systemet viser, så til det
  samme og så til systemet igjen (`nesteTema`, `tema.ts`), så de to første trykkene alltid endrer
  utseendet. Ikonet viser valget, og på PC står navnet ved. På mobil står knappen i toppfeltet ved
  «Logg ut». Alle tre valgene står også under Innstillinger → App. Det rollen og modulene ikke
  gir tilgang til, er ikke med. De ansatte har
  sin egen meny (under Roller). Et regnskapsbyrå har Klienter i stedet for Oversikt og ikke
  Faktura.
- Menyen på mobil (`web/src/meny.tsx`, under 861 px) har de samme modulene og sidene, men ingen
  sidemeny. Bunnmenyen står fast og er den samme på alle sider: Oversikt, opptil tre snarveier og
  «Meny». Snarveiene er modulene, de tre første i menyen, eller de brukeren velger under «Tilpass
  bunnmenyen» i menyarket (lagret på enheten per organisasjon, `bunnmeny:<org>`, i menyens
  rekkefølge). Har organisasjonen bare én modul med flere sider, er snarveiene sidene i den: med
  bare Faktura Fakturaer, plussen for ny faktura og Kunder, som før (da er knappene for ny kunde
  og ny faktura skjult på Oversikt, ellers vises de der). En modul i bunnmenyen åpner siden man
  sist var på i den, modulen man er i, viser sidene sine i et ark, og står siden ikke i
  bunnmenyen, er «Meny» markert. «Meny» og logoen øverst åpner menyarket (en `dialog` nederst på
  skjermen): organisasjonen (bytt eller lag en ny), «Finn en side» (søk i navnet på sidene og
  modulene, uten aksenter og med æ, ø og å som ae, o og a; Enter åpner det første treffet), alle
  modulene og Konto som rader, og navnet og «Logg ut» nederst. Radene er lukket til man trykker
  på dem, og da vises sidene med navn i to kolonner under (gruppene i Regnskap som overskrifter);
  én er åpen om gangen, så arket er kort og ikke må rulles. Modulen man er i, er markert, og
  tallet på nye beskjeder står på raden mens den er lukket. Arket er så høyt som innholdet, men
  like høyt hele tiden mens man søker, så søkefeltet står over tastaturet. Det lukkes med
  krysset, Escape, et trykk utenfor, når man velger en side, eller ved å dra det ned.
- På den ytre skjermen på iPhone Duo (sammenbrettet) legger iOS Dynamic Island, statuslinjen og
  fanelinjene til appene i en kolonne til høyre (Apples «Designing for iPhone Duo»). Åpnet fra
  hjemskjermen står hovedmenyen der som en dock, loddrett under klokken, i stedet for bunnmenyen
  (`web/src/hovedmeny.tsx`, «iPhone Duo» i `styles.css`). Ingen API sier hvilken skjerm det er, og
  brukeragenten brukes ikke, så vinduet avgjør: et skript rett etter viewport-taggen i
  `web/index.html` setter `data-dock` på `<html>` før siden tegnes og ved hver resize, når appen er
  åpnet fra hjemskjermen, skjermen står, det er plass til en side på 320–560 px ved siden av en
  kolonne på 84 px, og enten bare høyre side er utenfor det trygge området eller vinduet er bredt
  (bredde/høyde minst 0,66; vanlige iPhoner er under 0,6, den ytre skjermen omtrent 0,69). I Safari
  har Safari kolonnen selv (siden får 382 av 466 punkter), og der står bunnmenyen som før. Begge
  menyene lages av de samme dataene, og CSS velger hvilken som vises. Docken har bare ikonene
  (navnet er skjult tekst og `title`), fanen man er på er fylt med aksentfargen, og er fanene for
  mange, ruller lista, og fanen man er på rulles fram i den (med `scrollTop`, ikke
  `scrollIntoView`, så siden står stille). Øverst i docken står, som i andre apper der, en rund
  knapp tilbake til forrige side og «Ny faktura» (for dem som kan lage fakturaer; i docken står
  plussen ikke blant fanene). Tilbake-knappen kommer bare når det er en side i appen å gå tilbake
  til: React Router teller sidene i `history.state` (`idx`), så den kommer ikke etter en
  videresending (sider som erstattes) eller når man kommer tilbake fra banken eller ID-porten.
  Plassen til den står også uten den, så knappene og fanene ikke flytter seg under fingeren, og
  fanene står i en pille midt i plassen under. Kolonnen har samme bakgrunn som appen, i lyst og
  mørkt utseende; toppfeltet, innholdet, bannerne, AI-knappen og arkene holder seg til venstre for
  den, og den skrives ikke ut. Testet i Chromium med Playwright (`web/test/dokk.test.mjs`,
  `npm test` i `web/` og i CI): docken på 466 × 678 med det trygge området 84 px fra høyre
  (`Emulation.setSafeAreaInsetsOverride`) og `navigator.standalone`, tilbake-knappen (også etter
  en videresending) og «Ny faktura», og bunnmenyen i Safari
  (382 × 618), liggende, på den indre skjermen (669 × 902), på iPhone 17 Pro (402 × 812) og med to
  vinduer side om side (385 × 609). Ikke prøvd på en ekte iPhone Duo ennå: holder iOS nettapper
  utenfor kolonnen, blir siden for smal, og bunnmenyen står som før.
- Android (Samsung og andre), i nettleseren og som installert app (`web/src/styles.css`, `tema.ts`):
  - Reglene for feilen i iOS 26 (det som står fast nederst, plasseres fra toppen med `100lvh`)
    gjelder bare på iOS (`@supports (-webkit-touch-callout: none)`, som bare Safari på iPhone og
    iPad har). På Android ligger statuslinjen utenfor siden, og `100lvh` kan være mer enn det som
    vises, så der står det som vanlig med `bottom`.
  - Bunnmenyen følger Chromes veiledning for kant til kant (Chrome 135 og nyere, med
    `viewport-fit=cover`). Stripa Chrome viser over navigasjonslinja nederst, går bort når man
    ruller. Menyen har derfor fast høyde etter den største verdien (`safe-area-max-inset-bottom`)
    og flyttes med `bottom`; høyden endres ikke mens man ruller. Uten den største verdien (iOS, og
    Android uten kant til kant) er den som før.
  - Statuslinjen (`theme-color`, også i installert app på Android) har samme farge som toppen av
    siden: papir i lyst utseende, `--meny-bg` (`#070b18`) i mørkt, og nattblå på låseskjermen.
  - `color-scheme` er `only light` eller `only dark`, så mørk modus i Samsung Internet og «Mørke
    nettsteder» i Chrome ikke farger om siden; appen har sitt eget mørke utseende.
  - Smale skjermer:
    - De fleste Galaxy-telefonene er 360–412 px brede, og Galaxy Z Fold sammenbrettet er 344 px.
      Med større tekst i Android zoomer Chrome siden, så den blir enda smalere (296 px med 130 %
      på en Galaxy S24).
    - Opptil 420 px står knappene ved en faktura i lista (registrer betaling og kopier) over
      hverandre, og forfallsdatoen går på en ny linje i stedet for å kuttes.
    - Under 360 px står feltene i skjemaene under hverandre, så datoer og org.nr. får plass.
  - Prøvd i Chromium med Playwright, med størrelsene til Galaxy-telefonene, i nettleseren og som
    installert app, og med navigasjonslinja (48 px) og stripa nederst (med og uten). Ikke prøvd på
    en ekte Samsung-telefon ennå.
- Arkene nederst på skjermen på mobil (menyarket, dialogene og AI-assistenten) kan dras ned for å
  lukkes, som grepet øverst viser (`web/src/draNed.ts`): arket følger fingeren og bakgrunnen
  blekner (`--dra`), og slippes det en tredel ned (høyst 150 px) eller med fart nedover, glir det
  ut og lukkes; ellers glir det tilbake. Menyarket kan dras fra hvor som helst (lista bare når den
  er rullet helt opp, ellers ruller den), dialogene og assistenten bare i toppen, så et skjema
  ikke lukkes når man ruller i det. Bare med berøring, og bare der dialogen er et ark.
- Hver har sin egen oversikt, satt sammen av de samme delene (`OversiktDeler.tsx`: hilsenen,
  nøkkeltallene, som lenker til siden de hører til, og «Til oppfølging» med én linje per ting som
  venter). Hvert kort henter sitt fra de samme rutene som sidene, så et kort som er tregt eller
  feiler, ikke stopper resten:
  - Organisasjonen (`Oversikt.tsx`, eier, administrator og de andre rollene utenom de ansatte):
    nøkkeltallene for fakturaene (Utestående åpner Ubetalt, Forfalt de forfalte, Fakturert denne
    måneden fakturaene fra måneden og Utkast utkastene), «Til oppfølging» (forfalte fakturaer, utkast som kan sendes,
    timer som venter på godkjenning, vaktbytter, søknader om å overføre ferie og om
    avspasering, vakter uten ansatt de neste sju dagene, lønnskjøringer som ikke er godkjent, og
    punktene i månedsavslutningen for forrige måned som ikke er i orden), «I dag» (hvem som er
    på jobb og borte, og vaktene uten ansatt), fakturert per måned, det som forfaller snart og de
    siste fakturaene. Det rollen og funksjonene ikke gir tilgang til, hentes ikke.
  - Den ansatte (`AnsattOversikt.tsx`): neste vakt, timene denne uka med status, ferien som er
    igjen og timebanken (eller de ledige vaktene), de neste vaktene, «Venter på deg» (vakter
    kollegaer vil gi deg eller bytte med deg, avviste timer, ledige vakter, nye beskjeder og
    søknaden om å overføre ferie), beskjedene og den siste lønnsslippen, og knappene «Meld deg
    syk» og «Send ekstra timer». Adresser den ansatte ikke har, går hit.
  - Plattformadministratoren (`/admin`, Plattformoversikt): det som venter (kontoer og
    organisasjoner til godkjenning, driftsproblemer), nøkkeltallene (organisasjoner, brukere,
    fakturaer, integrasjoner og ansatte), funksjonene i bruk modul for modul (hvor mange
    organisasjoner som har hver) og de nyeste organisasjonene (`admin_oversikt()`,
    `0109_plattformoversikt.sql`). En plattformadministrator uten organisasjon kommer rett hit
    og kan lage en organisasjon fra velgeren.

  På smale skjermer står «Til oppfølging» først når noe venter.
- Plattform (plattformadministratorene, GitHub-variabelen `ADMIN_EPOSTER`) står ikke i menyen.
  Plattformadministratoren har et tannhjul ved navnet sitt (nederst i sidemenyen på PC, i
  toppfeltet på mobil og nederst i menyarket), med tallet for uleste e-poster i innboksen, og det
  åpner Plattform med fanene Plattformoversikt, Organisasjoner, Drift og Innboks. Plattformoversikt: se over (antallet som venter på
  godkjenning, står på fanen). Organisasjoner: alle organisasjonene med brukerne under
  organisasjonen de er med i (søket finner også en bruker), detaljer med behandling,
  funksjonene, brukerne (moduler, passkeys og de andre organisasjonene de er med i), bruk,
  integrasjoner, logg og sletting, og nederst brukere uten organisasjon, funksjonene for nye
  organisasjoner og de slettede. Drift: e-post, EHF, AI, trekktabellene, banker og utboksen. Gamle lenker til
  Venter, Funksjoner og Brukere går til Plattformoversikt og Organisasjoner
- `avtaler` og `avtalegodkjenninger`: bruksvilkårene og databehandleravtalen på nettstedet
  (`landingsside/vilkar.html` og `databehandleravtale.html`). `avtaler` har versjonen som gjelder,
  og en ny versjon legges inn med en migrering samtidig med at dokumentet endres (servertesten
  `avtaler.test.ts` sjekker at versjonen og datoen står i dokumentene). Den som oppretter en
  organisasjon, krysser av for at organisasjonen godtar dem (`POST /api/organisasjoner` med
  `avtaler`), og hver godkjenning lagres med versjonene, hvem og når (`godta_avtaler`; bare eier og
  administrator, og bare versjonene som gjelder). `mine_organisasjoner.avtaler_godtatt` sier om
  versjonene som gjelder nå, er godtatt. Er de ikke det (organisasjoner fra før, eller en ny
  versjon), må eier eller administrator godta dem før appen åpnes (siden sier fra når det er nye
  versjoner av noe organisasjonen har godtatt før); de andre ser en melding på oversikten.
  Godkjenningene står under Innstillinger → Organisasjon → Avtaler. Versjon 1.1 gjelder fra
  26.12.2026 (`0122_avtaler.sql`, `0136_avtaler_1_1.sql`, `server/src/avtaler.ts`,
  `web/src/avtaler.tsx`)
- `slettede_organisasjoner` og `organisasjoner.slettet_at`: sletting av organisasjoner. Eieren
  (Innstillinger → Organisasjon) eller plattformadministratoren (detaljene under Plattform → Organisasjoner)
  sletter, alltid med en grunn, og bekrefter med navnet; eieren må ha totrinnsinnlogging. Uten
  utstedte fakturaer eller kreditnotaer slettes alt med en gang (kunder, produkter, utkast,
  ansatte, timer, vaktplan, revisjonsloggen, og filene ryddes av workeren). Utstedte fakturaer
  er regnskapsmateriale som skal oppbevares i fem år etter regnskapsårets slutt (bokføringsloven
  § 13), og er låst; da stenges organisasjonen i stedet: medlemmer, regnskapsførertilgang og
  invitasjoner fjernes, utkast slettes, gjentakelser, påminnelser og automatisk purring
  stoppes, og `har_funksjon` er av, så bakgrunnsjobbene hopper over den. Den kobles også fra
  Skatteetaten, Altinn og NAV, som «Koble fra» (`skattekort_tilgang` slettes, 0118), så ingen
  henting av skattekort, sykmeldinger, krav eller frister går for den. Fakturaene, kundene og
  betalingene blir liggende til `oppbevares_til` (31.12. fem år etter det siste av fakturaene,
  lønnskjøringene og bilagene). Morgenjobben i workeren sletter så organisasjonen helt
  (`slett_utlopt_materiale`, `server/src/oppbevaring.ts`, 0124): fakturaene, bilagene, lønnen, de
  ansatte og alt annet, revisjonsloggen og utboksen. Låsene på bokført materiale slipper gjennom
  slettingen når organisasjonen er stengt og oppbevaringstiden er ute (`materiale_kan_slettes`).
  Raden i `slettede_organisasjoner` blir stående med `materiale_slettet_at`, men uten navnet og
  e-postadressen til den som slettet (og uten navnet når det var en privatperson). Etterpå slettes
  filene i Cloud Storage under organisasjonens mapper (`<org>/` i begge bøttene og
  `amelding/<org>/`), med alle versjonene; holder fakturabøttas oppbevaringsregel (seks år fra hver
  fil ble laget) fortsatt på noen, prøves det igjen neste morgen til `filer_slettet_at` er satt. Det
  gjelder også organisasjonene som ble slettet helt med en gang. Databasetesten
  `99_slett_utlopt.sql` stenger og sletter til slutt alle organisasjonene de andre testene har laget,
  og sjekker at ingen rad med `org_id` blir igjen. Hver sletting logges med grunnen, også når alt er
  borte, og vises under Plattform → Organisasjoner → Slettede organisasjoner. Sletter
  eieren, får plattformadministratorene e-post med grunnen; sletter plattformadministratoren,
  får eierne det (`0046_slett_organisasjon.sql`, `server/src/slettOrg.ts`)
- `lonnskjoringer`, `lonnsslipper`, `lonnslinjer` (`0065_lonn.sql`, `server/src/lonn.ts`,
  `server/src/lonnsberegning.ts`, `server/src/lonnsarter.ts`, siden «Lønn»): lønnskjøringen
  (funksjonen «Lønn», som bygger på ansatte og timer). Eier og administrator lager en kjøring
  for en måned (én vanlig per måned, og ekstra kjøringer, f.eks. for en bonus), og API-et regner
  ut en lønnsslipp for hver ansatt (`arbeidstaker`) med linjer etter lønnsartene: fastlønn for
  arbeidsdagene den ansatte er ansatt (og aktiv), timelønn, merarbeid og overtid fra de godkjente
  timene som ikke er lønnet (for hver uke det som er godkjent i alt minus det som er lønnet før,
  så overtiden regnes på hele uka; en uke hører til måneden den begynner i), faste tillegg per
  måned (for dagene) og per time, sykepenger i arbeidsgiverperioden (16 kalenderdager, etter fire
  ukers ansettelse) og omsorgsdager for sykt barn (10 i året) for dem med timelønn, med de
  planlagte timene (vakter og faste dager), og feriepenger for i fjor med trekk i lønn for ferie
  (årslønn / 260 per feriedag) for dem med fastlønn i juni (eller når det krysses av), og
  sluttoppgjør med feriepengene for den som slutter i måneden. Skattetrekket følger skattekortet
  på den ansatte (`ansatte.skattekort`, `skatt_tabell`, `skatt_prosent`, `skatt_frikort`,
  `skattekort_aar`): tabelltrekk etter Skatteetatens trekktabeller (`trekktabeller`, månedstabellene
  for lønn, som plattformadministratoren laster inn fra tekstfila under Plattform → Drift;
  `trekktabell_last`), halvt trekk i november eller desember, ikke tabelltrekk av feriepenger i
  ferieåret, og prosentsatsen i ekstra kjøringer og når tabellene for året mangler (med merknad);
  prosenttrekk; frikort til beløpet er brukt opp i året, deretter 50 %; og 50 % uten skattekort.
  OTP (`lonn_oppsett.otp_prosent`, minst 2 % opp til 12 G i året), opptjente feriepenger
  (`feriepenger_prosent`, 10,2 eller 12 %, og 2,3 % av inntil 6 G det året den ansatte fyller 60)
  og arbeidsgiveravgift per sone (`aga_sone`; i sone 1a redusert sats til den sparte avgiften i
  året når 850 000 kr) regnes på hver slipp, og satsene (G fra 1. mai) står i
  `lonnsberegning.ts`. Utbetalingsdatoen er lønnsdagen (`lonnsdag`) eller virkedagen før, og
  kjøringen viser fristene: skattetrekket til Skatteetaten første virkedag etter utbetalingen (fra
  2026) og arbeidsgiveravgiften den 15. annenhver måned. Linjene kan endres (en utregnet linje
  blir da manuell og regnes ikke ut på nytt; «Angre» gjør den utregnet igjen), fjernes og legges
  til, og skattetrekket kan settes for hånd; en ny utregning beholder det. Det som bør sjekkes
  (mangler skattekort, kontonummer eller lønn, frikortet brukt opp, syk etter arbeidsgiverperioden
  osv.), står som merknader på slippen. Når kjøringen godkjennes (`lonn_godkjenn`), regnes den ut
  på nytt, kontonummeret lagres på slippene, timene merkes som lønnet
  (`timeforinger.lonnskjoring_id`; lønnede timer kan ikke endres, avvises eller slettes), og
  kjøringen låses (`lonn_laast`); de ansatte med innlogging får varsel (varseltypen `lonn`) og ser
  lønnsslippen under «Lønnsslipper», med tallene hittil i år, også som PDF
  (`server/src/lonnsslippPdf.ts`). En godkjent kjøring kan åpnes igjen (`lonn_gjenapne`), og
  lastes ned som CSV (til regnskapet og nettbanken). Tall fra et tidligere lønnssystem per ansatt
  og år (`lonn_inngaende`: feriepengegrunnlag og utbetalte feriepenger for opptjeningsåret,
  trekkpliktig lønn og forskuddstrekk i året) tas med i feriepengene, frikortet og tallene hittil
  i år. Kjøringene ses av eier, administrator og regnskap; en ansatt ser bare sine egne slipper i
  godkjente kjøringer (`min_lonnsslipp`). En ansatt med lønnsslipper i godkjente kjøringer kan
  ikke slettes, og en organisasjon med godkjente kjøringer stenges i stedet for å slettes
  (oppbevares fem år etter siste utbetaling)
- Betalingsfila (`0076_lonn_betalingsfil.sql`, `server/src/betalingsfil.ts`): en godkjent kjøring
  lastes ned som ISO 20022-betalingsfil (pain.001.001.03, som alle norske banker tar imot, eller
  .09 under Innstillinger → Lønn → Betalingsfil) og lastes opp og godkjennes i nettbanken. Én betaling
  med alle de ansatte: lønn (`CtgyPurp` SALA, så bare dem med lønnstilgang i nettbanken ser
  beløpene), samlet bokført, på utbetalingsdatoen, fra lønnskontoen (`lonn_oppsett.lonnskonto`,
  ellers organisasjonens kontonummer) i banken med BIC-en i oppsettet (`bank_bic`). Hver ansatt
  med noe til utbetaling får nettolønnen til kontonummeret sitt (fra godkjenningen, ellers det på
  den ansatte nå; et ugyldig eller manglende kontonummer stopper fila med navnene).
  Meldings-ID-en er den samme for samme godkjenning, så banken avviser en fil som lastes opp to
  ganger. `lonn_betalingsfil` merker kjøringen (når, av hvem og hvor mange ganger; for de som
  ser lønnen), og appen advarer før fila lastes ned igjen. Fila valideres mot ISO-skjemaene i
  testene (`server/test/xsd`)
- Årsoversikten (`0075_lonn_aarsoversikt.sql`, `server/src/lonnAarsoversikt.ts`,
  `server/src/aarsoversiktPdf.ts`, `web/src/sider/LonnAar.tsx`): sammenstillingsoppgaven
  arbeidsgiveren skal gi hver ansatt innen 31. januar. Tallene er de godkjente kjøringene med
  utbetaling i året: lønnen gruppert etter beskrivelsen i a-meldingen (`AMELDING_NAVN` i
  `lonnsarter.ts`), forskuddstrekket, utgiftene og trekkene etter skatt, det som er utbetalt,
  feriepengegrunnlaget og opptjente feriepenger, OTP, tallene fra et tidligere lønnssystem og
  hver utbetaling. Den ansatte ser sin egen under «Lønnsslipper» (radtilgangen gir bare egne
  slipper fra godkjente kjøringer), også som PDF; eier, administrator og regnskap ser de ansatte i
  året under fanen «Årsoversikt» og laster ned én eller alle i én PDF. Den daglige jobben varsler
  de ansatte med innlogging fra 10. januar, når ingen kjøring for året står som utkast (senest
  25. januar), én gang (`lonn_aarsoversikt_varslet`, `aarsoversikt_klar`); eier og administrator
  kan varsle dem igjen. Trekktabellene: den daglige jobben sender plattformadministratorene
  (`ADMIN_EPOSTER`) e-post på mandager fra 10. desember om tabellene for neste år og i januar
  om årets, så lenge de mangler og en organisasjon med lønn har en ansatt med tabelltrekk
  (`trekktabeller_mangler`, `server/src/trekktabeller.ts`); Plattform → Drift viser det også
- Eget regnskap: `bilag`, `posteringer` og `bilagserier` (`0078_lonn_bokforing.sql`,
  `server/src/lonnBokforing.ts`, `server/src/lonnBokforingRuter.ts`, `web/src/sider/LonnBokforing.tsx`).
  Grunnlaget for regnskapsmodulen (plattformen kobles ikke til andre regnskapssystemer): bilag i
  nummerserier per år (serie L for lønn, med `neste_bilagsnummer`), med posteringer på
  kontonumre (positivt i debet, negativt i kredit) som må gå i null (utsatt kontroll ved commit).
  Ingen skriver, endrer eller sletter bilag direkte; de føres med funksjonene, og en feil rettes
  med et nytt bilag som reverserer det gamle (`reverser_bilag`: samme dato, motsatte beløp,
  `reverserer` og `reversert_av`), som bokføringsloven krever. Bilagene blir stående om kilden
  slettes. Lønnen er første kilde: når en kjøring godkjennes, regner API-et ut lønnsbilaget
  (`lagLonnsbilag`, i øre så det går i null) og fører det i samme transaksjon (`bokfor_lonn`, eier
  og administrator, ett gjeldende bilag per kjøring); `lonn_gjenapne` reverserer det. Bilaget har
  lønnen (5000), utgiftsgodtgjørelsen (7790), forskuddstrekket (2600), andre trekk (2690),
  nettolønnen til skyldig lønn (2930) eller bank (1920), arbeidsgiveravgiften (5400/2770),
  feriepengene (avsatt hver måned med avgiften, 5020/2940 og 5405/2785, og utbetalingen tatt fra
  avsetningen; eller kostnadsført når de utbetales) og eventuelt OTP (5945/2990); kontoene kan
  endres (`lonn_oppsett.bokforing_*`). Kjøringer godkjent før bokføringen kom, bokføres fra
  kjøringen. Rapporten «Lønnsbilag» viser bilagene (også til regnskapsføreren når kjøringen
  godkjennes). Lønnsbilagene ser de som ser lønnen. Refusjonene fra NAV er den andre kilden
  (`kilde` nav_refusjon, `0085_nav_refusjon.sql`). Fakturaene og innbetalingene
  (`0089_regnskap_salg.sql`, `server/src/salgBokforing.ts`, `docs/regnskap.md`) bokføres av seg
  selv, som en avstemming som kan kjøres når som helst: workeren (`/jobber/utboks`, hvert minutt)
  og visningen av bilagene og saldobalansen fører det som mangler (`bokfor_salg`: serie F for
  fakturaer og kreditnotaer på fakturadatoen, serie B for innbetalinger og refusjoner på
  betalingsdatoen, ett gjeldende bilag per kilde) og reverserer bilagene for det som er slettet
  eller er fra før startdatoen (`reverser_salg`; `regnskap_oppsett.salg_fra`). Posteringene
  regnes i API-et (kundefordringen, salget og avgiften per sats med mva-koden i
  `posteringer.mva_kode`, og purregebyret av det som er betalt utover), og databasen kontrollerer
  dem. `reverser_bilag` tar med mva-kodene. Utgiftene (`0090_utgifter.sql`, `server/src/utgifter.ts`,
  `server/src/aiUtgift.ts`, `server/src/utgiftVurdering.ts`, `web/src/sider/RegnskapUtgifter.tsx`):
  leverandørfakturaer og kvitteringer i `utgifter` og `utgift_linjer`. Fila lagres i filer-bøtta og
  kopieres til fakturabøtta når utgiften bokføres; AI (funksjonen «utgift» i kvoten) fyller ut
  kladden, og reglene velger kontoen (lært per leverandør og kategori), fradraget og behandlingen.
  Statusen, bilagene og arkivet settes bare av funksjonene `bokfor_utgift` (serie U, kilde utgift),
  `koble_utgift` (anleggsmiddelet eller periodiseringen, ført med `bokfor_anlegg` eller
  `bokfor_periodisering` i samme transaksjon), `betal_utgift` (kilde utgift_betaling),
  `angre_utgift` og `arkiver_utgift`; en bokført utgift endres og slettes ikke (trigger).
  `bokfor_anlegg`, `bokfor_periodisering` og `bokfor_manuelt` tar med mva-koden på posteringene.
  Banken (`0091_bankposter.sql`, `server/src/bankAvstemming.ts`, `server/src/regnskapBank.ts`,
  `web/src/sider/RegnskapBank.tsx`): alle de bokførte transaksjonene på de egne kontoene, inn og ut,
  lagres i `bankposter` i de samme hentingene som innbetalingene (bare systemet skriver dem; med en
  tidligere `date_from` i samme kall når startdatoen `regnskap_oppsett.bank_fra` er før det som er
  hentet, `bankpost_kontoer.hentet_fra`, høyst 89 dager tilbake), og saldoen i banken når brukeren
  er til stede (bakgrunnsjobbene sender aldri PSU-hoder). API-et har ingen systemtilkobling i
  produksjon, så avstemmingen går i workeren: hvert minutt etter bokføringen av salget, og etter
  hver henting (`avstemBankForAlle`). Reglene (`vurder`) gir et utfall (føres, forslag, uavklart
  eller vent), og `utfor` gjennomfører det med databasefunksjonene `avstem_bankpost` (kobler til et
  bilag med resten på bankkontoen, `bilag_bankrest`), `bokfor_bankpost` (serie B, kilde bank, med
  motposten for en overføring), `avstem_overforing` (to poster på samme konto i regnskapet,
  `par_id`) og `betal_utgift`; `sett_bankpost` lagrer forslaget. `apne_bankpost` angrer (reverserer
  bilaget i serie B), og en post brukeren har angret, får `auto = false` og føres ikke av seg selv
  igjen. Triggeren `bilag_reversert_bankposter` slipper postene når bilaget de er koblet til,
  reverseres (en utgift som angres, en lønnskjøring som åpnes igjen), så de vurderes på nytt. Det
  brukeren har lært, står i `bankregler` (retningen og motpartens kontonummer eller navn).
  Rapportene «Bankavstemming» og «Bankposter» (`server/src/bankRapporter.ts`). Månedsavslutningen
  (`0092_maanedsavslutning.sql`, `server/src/maanedsavslutning.ts`) går i workerens hjerteslag fra
  kl. 08: for organisasjonene med regnskapet og `regnskap_oppsett.maaned_auto` uten rad i
  `maanedsavslutninger` for forrige måned bokføres avskrivningene og periodiseringene
  (`bokforAvskrivninger`, `bokforPeriodiseringer`, som systemet, med en advisory-lås per organisasjon;
  de unike indeksene på hendelsene og postene hindrer dobbel bokføring), sjekklisten (`maanedsstatus`)
  lagres i raden (bare workeren skriver) og varsles (`regnskap`). `maaned_fra` settes første gang;
  forslag fra før den stopper bokføringen (`sperret`). En organisasjon som feiler, prøves igjen etter
  en time. Når ingen gjenstår, planlegges månedsrapportene (`planleggMaanedsrapporter`).
  Mva-meldingen (`0093_mva.sql`, `server/src/mva.ts`, `web/src/sider/RegnskapMva.tsx`): `beregnMva`
  regner linjene for en termin (`regnskap_oppsett.mva_termin`) fra posteringene i bilagene datert i
  terminen (uten oppgjørsbilagene): grunnlaget fra grunnlagslinjene med `mva_kode` (for kjøp fra
  utlandet fra den beregnede avgiften), avgiften fra avgiftskontoene (rollene i `REGNSKAPSKONTOER`;
  uten kode gjelder kontoens), etter Skatteetatens forretningsregler. Terminlengden for et år er den
  som er brukt i `mva_terminer` (bokført oppgjør eller levert), ellers innstillingen (`terminType`). Oppgjøret føres med `bokfor_mva_oppgjor` (serie V, kilde mva, `kilde_id` er
  raden i `mva_terminer`; et gjeldende oppgjør reverseres først, så det er ett per termin) og angres
  med `angre_mva_oppgjor`; `mva_terminer` har også når meldingen ble levert og beløpet. Workeren
  fører oppgjøret i månedsavslutningen (`bokforOppgjorTil`), og bankreglene matcher betalingen og
  tilbakebetalingen mot 2740 (saldoen eller oppgjøret for en termin, `mvaOppgjor`).
  Mva-meldingen til Skatteetaten (`0125_mva_innsending.sql`, `server/src/mvaInnsending.ts`,
  `server/src/idporten.ts`, `server/src/mvaMeldingXml.ts`, `server/src/mvaMerknader.ts`,
  `docs/mva-innsending.md`): den som sender, logger inn i ID-porten (autorisasjonskode med PKCE og
  nonce, `prompt=login`, nivå betydelig; Skatteetaten tar ikke imot mva-meldingen med systembruker).
  API-et fryser meldingen (XML etter Skatteetatens XSD, validert i testene; merknadene for linjer med
  motsatt fortegn fra kodelisten) i `mva_innsendinger` og gir adressen til ID-porten; tilbake på
  `/mva/idporten` gir appen koden til API-et, som sjekker state mot raden og brukeren og legger
  `mva-send` i kø. Workeren tar raden én gang (`steg is null`), bytter koden (private_key_jwt eller
  klienthemmeligheten, bare workeren har dem), sjekker ID-tokenet mot ID-portens nøkler, validerer hos
  Skatteetaten (ugyldig stopper), bytter tokenet til et Altinn-token og sender gjennom
  Skatteetatens app (`skd/mva-melding-innsending-*`: instansen, konvolutten, meldingen og
  `process/next` to ganger), og merker terminen som levert (`mva_terminer`). Etterpå henter
  `mva-tilbakemelding` betalingsinformasjonen og tilbakemeldingen (kvitteringen som PDF) med
  Altinn-tokenet (KMS-kryptert, bare workeren dekrypterer) så lenge det varer; hjerteslaget rydder
  (`ryddMvaInnsendinger`). Ingen nye forsøk av seg selv (koden brukes én gang); uvisst om meldingen
  kom fram, sjekkes instansen. Av til `MVA_INNSENDING` og `IDPORTEN_KLIENT_ID` er satt (på i
  testmiljøet).
  Årsoppgjøret og periodelåsen (`0094_aarsoppgjor.sql`, `server/src/aarsoppgjor.ts`,
  `web/src/sider/RegnskapAarsoppgjor.tsx`): `regnskap_oppsett.laast_til` håndheves av triggeren
  `bilag_periodelas` (før innsetting i `bilag`): et bilag med dato til og med låsen får den første åpne
  dagen, og havner det i et nytt år, gis nummeret tilbake til serien for det gamle året og bilaget får
  et nytt. Det gjelder alle kildene, så ingen av funksjonene som fører bilag, trenger å vite om låsen;
  API-et avviser manuelle bilag i en låst periode (`krevAapenPeriode`). Årsoppgjøret føres med
  `bokfor_aarsoppgjor` (serie Å, kilde aarsoppgjor, `kilde_id` er raden i `aarsoppgjor` med skatten og
  utbyttet; ett gjeldende per år) og angres med `angre_aarsoppgjor`; begge avviser et låst år.
  Skatteberegningen (`0121_skatteberegning.sql`, `server/src/skatteberegning.ts`): forslaget til
  betalbar og utsatt skatt regnes når årsoppgjøret vises, år for år fra det første året med
  resultatposter (så fremførbart underskudd og andre midlertidige forskjeller følger med): resultatet
  før skatt, de permanente forskjellene fra kontoene uten fradrag og de skattefrie kontoene i NS 4102
  (og fritaksmetoden), de midlertidige forskjellene for driftsmidlene (bokført verdi i
  anleggsregisteret minus saldoen i saldoskjemaet, og gevinst- og tapskontoen), skattesatsen for
  året, og det brukeren legger inn (`aarsoppgjor.skatteberegning`). `aarsoppgjor.utsatt_skatt` er
  den utsatte skatten 31.12 som årsoppgjøret fører (negativ: utsatt skattefordel; null: føres ikke):
  endringen mot saldoene før årsoppgjøret går til 8320 mot 2120 og 1070 (rollene
  `endring_utsatt_skatt`, `utsatt_skatt` og `utsatt_skattefordel`). Rapporten
  `regnskap.skatteberegning`.
  SAF-T Regnskap (`server/src/saft.ts`, `GET /regnskap/saft?aar=`): filen bygges fra bilagene og
  posteringene til og med året (saldoene), med kunden fra fakturaen eller innbetalingen og
  leverandøren fra utgiften bilaget kommer fra, grupperingen fra næringsspesifikasjonen
  (`gruppering`) og mva-informasjonen fordelt på grunnlagslinjene. Testen validerer den mot XSD-ene i
  `server/test/saft` med xmllint (installert i CI). Samme gruppering gir rapporten med grunnlaget for
  næringsspesifikasjonen (`server/src/naeringsspesifikasjon.ts`, med navnene på postene fra
  Skatteetatens liste).
  Mva-justeringen for kapitalvarer (`0095_mva_justering.sql`, `server/src/mvaJustering.ts`,
  `web/src/sider/RegnskapMvaJustering.tsx`): kapitalvaren står på anleggsmiddelet (`mva_inngaende`,
  `mva_fradrag`, `mva_felles` og `mva_bruk` med egen prosent per år; låst etter salg av
  `anleggsmidler_foer`), og fellesprosenten for et år i `mva_justeringer` (null: regnet fra
  omsetningen med mva-kode i bilagene). `aarsjustering` regner kapitalvarene i perioden for et år, og
  justeringen føres med `bokfor_mva_justering` (serie V, kilde mva_justering; `kilde_id` er raden i
  `mva_justeringer` for året eller anleggsmiddelet for den samlede justeringen ved salg; ett gjeldende,
  linjene per kapitalvare i `mva_justeringslinjer`) og angres med `angre_mva_justering`; et låst år
  avvises, og `reverser_anlegg` reverserer den samlede justeringen med salget. `beregnMva` legger
  posteringene på avgiftskontoene i justeringsbilagene på en egen linje (kode 1, spesifikasjon
  «justering»), og månedsavslutningen fører justeringen for året (`bokforJusteringTil`) før
  mva-oppgjøret.
- A-meldingen (`0077_amelding.sql`, `server/src/amelding.ts`, `server/src/ameldingInnsending.ts`,
  `server/src/ameldingRuter.ts`, `web/src/sider/LonnAmelding.tsx`, `docs/amelding.md`): format
  2.3, for hver måned. Grunnlaget er de godkjente kjøringene med utbetaling i måneden (lønnen
  etter beskrivelsen i a-meldingen, forskuddstrekket per person og per utbetalingsdato, og
  arbeidsgiveravgiften per sone og sats, med OTP-premien for seg) og arbeidsforholdene som er
  aktive i måneden, også uten lønn. Arbeidsforholdet står på den ansatte (`yrkeskode`,
  `arbeidsforhold_type`, `arbeidstidsordning`, `aarsak_sluttdato`; `siste_lonnsendring` og
  `siste_stillingsendring` settes av triggeren `ansatt_endringsdatoer`), virksomheten
  (underenheten) og pensjonsinnretningen i `lonn_oppsett`. Kontrollen (`kontroller`) stopper
  meldingen når fødselsnummer, yrkeskode, virksomhet eller pensjonsinnretning mangler, og
  advarer om utkast, sluttdato uten årsak og permisjon over 14 dager. Eier og administrator
  bestiller (`bestill_amelding`, med totrinn): en ny melding erstatter den siste som er levert
  for måneden (`erstatter`), og en måned som venter, får ikke en ny. Bare workeren skriver
  `ameldinger` og leser fødselsnumrene: den lager fila (XML i bøtta, lenke i fem minutter) eller
  sender JSON-en til Skatteetatens API med en idempotensnøkkel, og henter tilbakemeldingen fra
  Dialogporten og Skatteetaten (første gang etter to minutter, så sjeldnere; hjerteslaget tar
  dem som ikke er sjekket på en halvtime i en uke). Status: lages, klar, levert (fila er merket
  som lastet opp, `amelding_levert`), sendt, mottatt, avvist eller feil; eier og administrator
  får varsel. Innsendingen er av til `AMELDING_INNSENDING` er satt; da ber systemet i Altinn også
  om tilgangspakken «A-ordningen», og kunder som er koblet til, utvider tilgangen med en
  endringsforespørsel (`be_om_utvidet_tilgang`, `skattekort_tilgang.pakker` og `endring_*`)
- Sykepenger og NAV (`0079_nav_sykepenger.sql`, `server/src/navSykepenger.ts`,
  `server/src/navInntektsmelding.ts`, `server/src/navRuter.ts`, `web/src/sider/LonnSykepenger.tsx`,
  `docs/nav.md`): NAVs API for sykepenger (sykepenger-im-lps-api) med systembruker i Altinn
  (tilgangspakken «Lønn med personopplysninger av særlig kategori») og et eget Maskinporten-token
  med scopet `nav:helseytelser/sykepenger`. Hjerteslaget legger organisasjonene som har tilgang og
  virksomhet, i kø hver time (`nav_henting` per type og virksomhet, fra siste løpenummer). Bare
  workeren dekrypterer fødselsnumrene og kobler sykmeldingene og forespørslene til de ansatte;
  fødselsnummeret lagres ikke. En sykmelding (`nav_sykmeldinger`) gir sykefravær for dagene som
  ikke alt er registrert: egenmeldingsdagene før den som egenmelding, og periodene som sykmelding
  med graden når den er gradert (`fravaer.sykmeldingsgrad` 1–99, `fravaer.nav_sykmelding`);
  avventende sykmelding, behandlingsdager og reisetilskudd blir merknader. NAVs forespørsler om
  inntektsmelding (`nav_forespoersler`: AKTIV, BESVART eller FORKASTET) hentes med inntekten i
  a-ordningen de tre månedene før inntektsdatoen (`/v1/inntekt`), og statusen på dem som venter,
  sjekkes. Forslaget til inntektsmelding (`forslagTilInntektsmelding`) har arbeidsgiverperioden
  (de første 16 dagene i sykefraværstilfellet, fra NAVs perioder og fraværet i appen; uten fire
  uker i jobben med redusert lønn og begrunnelsen), månedsinntekten (snittet i a-ordningen, ellers
  fra de godkjente lønnskjøringene uten overtid, bonus og feriepenger), endringsårsaker appen ser
  (lønns- og stillingsendring, nyansatt, ferie, sykefravær, permisjon) og refusjonen når
  arbeidsgiveren betaler lønnen under sykdom (`lonn_oppsett.sykepenger_refusjon`), med stopp når
  den ansatte slutter. Skjemaet (`inntektsmeldingSkjema`) følger NAVs regler, og forespørselen
  kontrolleres (det NAV ber om). Eier og administrator sender (`bestill_inntektsmelding`: ikke
  mens en sendes eller NAV kontrollerer den, og ikke når forespørselen er trukket tilbake);
  workeren henter forespørselen på nytt, sender som ny eller korrigering (NAV kjenner igjen en
  som er sendt før), og henter statusen (sendt, godkjent eller avvist med årsaken). Lønnen under
  sykdom etter arbeidsgiverperioden: forskutterer arbeidsgiveren, går fastlønnen som vanlig og
  timelønte får de planlagte timene (`sykepenger_nav`); ellers trekkes fastlønnen for virkedagene
  (`trekk_sykdom`). Gradert sykmelding gir den sykmeldte delen av timene i arbeidsgiverperioden.
  Rapporten «Sykepenger og refusjon» (`lonn.sykepenger`) har dagene i og etter
  arbeidsgiverperioden og den beregnede refusjonen. Henting og innsending er av til
  `NAV_SYKEPENGER` er satt; da ber systemet i Altinn også om tilgangspakken «Lønn med
  personopplysninger av særlig kategori», og kunder som er koblet til, utvider tilgangen som for
  a-meldingen
- Krav, betalinger og frister fra Skatteetaten (`0112_skatteetaten_krav.sql`,
  `server/src/skatteetatenKrav.ts`, `server/src/skatteetatenRuter.ts`,
  `server/src/skatteetatenRapporter.ts`, `web/src/sider/RegnskapSkatteetaten.tsx`,
  `docs/skatteetaten-krav.md`): Krav og betalinger API (åpne krav med forfall og
  betalingsinformasjon, innbetalinger og utbetalinger det siste året) og Frister API, med
  systembrukeren i Altinn (tilgangspakken «Krav, betalinger og utlegg», rettighetspakken
  `regnskapssystem`) og hvert sitt Maskinporten-token (`skatteetaten:kravogbetalinger` og
  `skatteetaten:frister`). Hjerteslaget legger organisasjonene med tilgangspakken og Regnskap i kø
  når de ikke er hentet ennå og hver mandag fra kl. 06 (`skatteetaten_krav.forsokt`); «Hent nå» høyst
  én gang i minuttet. Svarene tolkes og lagres for seg (krav og frister, med feilen fra siste
  forsøk); ingen krav eller frister (KB-007, KB-009, FRI-007) er et tomt svar. Fanen
  «Skatteetaten» under Regnskap, «Til oppfølging» på Oversikt, og rapportene
  `regnskap.skatteetaten_krav`, `regnskap.skatteetaten_frister` og
  `regnskap.skatteetaten_betalinger` (bare når hentingen er på, `Rapportdef.aktiv`). Av til
  `KRAV_OG_FRISTER` er satt; da ber systemet i Altinn også om tilgangspakken, og kunder som er
  koblet til, utvider tilgangen som for a-meldingen
- Trekkpålegg fra Skatteetaten (`0127_trekkpaalegg.sql`, `server/src/trekkpaalegg.ts`,
  `server/src/trekkpaaleggRuter.ts`, `server/src/trekkpaaleggRapporter.ts`,
  `web/src/sider/LonnTrekkpaalegg.tsx`, `docs/trekkpaalegg.md`): Trekkpålegg API (siste versjon av
  alle påleggene) med systembrukeren i Altinn og scopet `skatteetaten:trekkpaalegg`. Altinn får
  ressursen «Informasjon om trekkpålegg» som enkeltrettighet (`rights` og `requiredRights`;
  `tilAltinn` i `server/src/altinn.ts`), ved siden av tilgangspakkene. Hjerteslaget legger
  organisasjonene med ressursen og Lønn i kø når de ikke er hentet ennå, den 1., 10. og 20. i
  måneden fra kl. 06, og fra kl. 06 tre dager før lønnsdagen for en lønnskjøring som ikke er
  godkjent (`trekkpaalegg_henting.forsokt`). Hvert pålegg lagres med siste versjon;
  skyldneren kobles til den ansatte med fødselsnummeret (bare fødselsdatoen lagres), og
  `faktura.koble_trekkpaalegg` lager det faste trekket (`lonnstrekk.paalegg_id`, uten beløp og
  prosent). Lønnskjøringen trekker
  perioden som gjelder på utbetalingsdatoen (`gjeldendePeriode` og `paaleggstrekk` i
  `server/src/lonnstrekk.ts`): prosenten ved hver utbetaling, beløpet én gang i måneden. Fanen
  «Trekkpålegg» under Lønn, varseltypen `trekkpaalegg` og rapporten `lonn.trekkpaalegg`. Av til
  `TREKKPAALEGG` er satt (på i testmiljøet)
- Årsregnskapet til Brønnøysundregistrene (`0120_aarsregnskap.sql`, `server/src/aarsregnskap.ts`,
  `server/src/aarsregnskapXml.ts`, `server/src/aarsregnskapInnsending.ts`,
  `server/src/aarsregnskapPdf.ts`, `web/src/sider/RegnskapAarsregnskap.tsx`,
  `docs/aarsregnskap.md`): oppstillingen for små foretak (resultatregnskapet og balansen med
  fjoråret, postene i underskjemaet med kontointervallene i NS 4102, `RESULTAT` og `BALANSE`) regnes
  fra `kontosummer` i årsoppgjøret og avrundes til hele kroner med øreavrundingen mot annen
  egenkapital. Det brukeren fyller ut (fastsettelsen, revisjonen, notene og fjorårstall for hånd),
  ligger i `aarsregnskap.opplysninger`, én rad per år; antall årsverk foreslås av `aarsverk` (security
  definer, så Regnskap ser tallet uten personaldataene). Hovedskjemaet (1266/51820) og underskjemaet
  (758/51980) valideres mot XSD-ene i testene. Innsendingen: `aarsregnskap-send` lager instansen i
  Altinn-appen `brg/aarsregnskap-vanlig-202406` med systembrukeren (tilgangspakken «Regnskap og
  økonomirapportering», Maskinporten-tokenet byttet til et Altinn-token), laster opp skjemaene,
  validerer og låser for signering (`process/next` confirm; ikke når det skal revideres);
  `aarsregnskap-tilbake` låser opp (reject); hjerteslaget sjekker de som venter på signering
  (`aarsregnskap-status`: hvert kvarter det første døgnet, så hver sjette time i 90 dager) til
  instansen er avsluttet (levert). Regnskap kan be om og utvide tilgangen i Altinn uten Lønn
  (`be_om_altinntilgang_regnskap`, `be_om_utvidet_tilgang_regnskap`). Rapporten
  `regnskap.aarsregnskap`. Av til `AARSREGNSKAP_INNSENDING` er satt; da ber systemet i Altinn også
  om tilgangspakken
- Lønns- og stillingsendringer (`0080_lonnsendringer.sql`, `server/src/lonnsendringer.ts`,
  `web/src/sider/Lonnsendringer.tsx`): lønnen og stillingsprosenten har en historikk
  (`lonnsendringer`). Hver endring gjelder fra en dato og har bare feltene som endres (lønnstypen,
  månedslønnen, timelønnen og stillingsprosenten); det som gjelder en dag, er det siste som er satt
  for hvert felt, og før den første raden gjelder den første (`lonn_gjeldende`). Endringer slettes
  ikke, men merkes som slettet, så lønnskjøringen ser hva som var kjent da en kjøring ble
  godkjent. Den første raden kommer når den ansatte legges inn (og fra før for dem som fantes).
  Feltene på `ansatte` er det som gjelder i dag: en endring på den ansatte (skjemaet, importen,
  AI-assistenten) blir en endring fra i dag eller fra datoen API-et setter (`lonn_gjelder_fra` og
  `lonn_grunn` i PATCH, som `faktura.lonn_gjelder_fra` og `faktura.lonn_grunn`); fram i tid endres
  feltene når dagen kommer (workeren hver morgen, `aktiver_lonnsendringer`), og tilbake i tid
  gjelder en senere endring av samme felt fortsatt. Før den ansatte har begynt, rettes lønnen den
  ansatte begynner med. Eier og administrator legger inn og fjerner endringer (`ny_lonnsendring`,
  `slett_lonnsendring`; den første kan ikke fjernes); de som ser lønnen og den ansatte selv leser
  historikken. Lønnskjøringen: fastlønnen deles når lønnen endres i måneden (andelen av
  arbeidsdagene, én linje per del), timene får lønnen og stillingen som gjelder fra uka begynner,
  og resten (timebank, tillegg, sykdom, ferietrekk) det som gjelder ved månedsslutt. Etterbetalingen
  for en måned med en godkjent ordinær kjøring (de siste 24 månedene) er forskjellen mellom lønnen
  med endringene som gjelder nå og med dem som var kjent da kjøringen ble godkjent, minus det som
  alt er etterbetalt for måneden i andre kjøringer: fastlønnen regnes på nytt, timelønnen for timene
  som ble lønnet (satsen hver dag), og overtid og merarbeid med satsen ved månedsslutt
  (`etterbetaling`, `etterbetaling_time` og `etterbetaling_overtid`; negativ som trekk). Linjene har
  opptjeningsperioden (`lonnslinjer.opptjent_fra` og `opptjent_til`), som a-meldingen tar med
  (`startdatoOpptjeningsperiode`); kjøringer godkjent før historikken kom, får en merknad i stedet.
  A-meldingen tar stillingsprosenten og datoene for siste lønns- og stillingsendring fra
  historikken ved månedsslutt (`lonn_endringsdatoer`). Rapporten «Lønns- og stillingsendringer»
  (`lonn.endringer`) viser endringene som gjelder fra perioden, med lønnen før og etter
- Trekk i lønnen (`0082_lonnstrekk.sql`, `server/src/lonnstrekk.ts`, `server/src/lonnstrekkRuter.ts`,
  `server/src/lonnBetalinger.ts`, `web/src/sider/LonnsTrekk.tsx`, `web/src/sider/LonnBetalinger.tsx`):
  faste trekk per ansatt (`lonnstrekk`: samordnet utleggstrekk, utleggstrekk for skattekrav, andre
  utleggstrekk, bidragstrekk, fagforeningskontingent, forskudd og annet), som et beløp per kjøring
  eller en prosent av bruttolønnen, fra og til en dato og eventuelt til en sum er trukket, med
  mottaker, kontonummer og KID eller melding. De som ser lønnen og den ansatte selv ser dem; eier og
  administrator endrer, og et trekk som er brukt i en godkjent kjøring, avsluttes i stedet for å
  slettes. Den ordinære kjøringen legger inn fagforeningskontingenten først (lønnsarten
  `fagforening` gjør grunnlaget for forskuddstrekket mindre med høyst en tolvdel av det årlige
  fradraget, `fagforeningsfradrag`), og de andre etter forskuddstrekket i rekkefølgen dekningsloven
  gir (bidrag, utlegg, forskudd, annet), aldri mer enn nettolønnen som er igjen; pålegg i hele
  kroner. Linjene har nøkkelen `trekk:<id>`, så en linje som er endret eller fjernet for hånd,
  gjelder, og det som er trukket summeres fra godkjente kjøringer. Betalingene
  (`hentBetalinger`): nettolønnen på lønnsdagen, og forskuddstrekket (til
  `lonn_oppsett.skatt_kontonr` med KID-en for måneden, `lonnskjoringer.forskuddstrekk_kid`, som
  kan settes også når kjøringen er godkjent, `sett_forskuddstrekk_kid`) og trekkene med
  kontonummer første virkedag etter, som en egen betaling i betalingsfila (KID som SCOR, ellers
  meldingen). A-meldingen: fagforeningskontingenten som `fradrag`, utleggstrekkene til
  Skatteetaten som `utleggstrekk` (`utleggstrekkSamordnet` og `utleggstrekkSkatt`, med datoen for
  trekket) med `sumUtleggstrekk`, og forskuddstrekket med beskrivelsen `ordinaert`. Lønnsbilaget
  fører påleggstrekk (2610), bidragstrekk (2620) og forskudd til ansatte (1570, også forskudd som
  utbetales med lønnsarten `forskudd_utbetalt`) på egne kontoer. Rapporten «Trekk og betalinger»
  (`lonn.trekk`) har betalingene med mottaker, KID og frist
- Naturalytelser og reiser (`0083_naturalytelser_reiser.sql`, `server/src/naturalytelser.ts`,
  `server/src/naturalytelserRuter.ts`, `server/src/reise.ts`, `server/src/reiseRuter.ts`,
  `web/src/sider/LonnNaturalytelser.tsx`, `web/src/sider/LonnReiser.tsx`): faste naturalytelser per
  ansatt (`naturalytelser`: fri bil med listepris, registreringsnummer eller bilpool, dato for
  første registrering og yrkeskjøring over 40 000 km; elektronisk kommunikasjon; forsikring;
  rentefordel med lånet og renten; fri bolig; annet), som den ordinære kjøringen tar med for hver
  måned de gjelder (lønnsartene `natural_*`, nøkkelen `natural:<id>`): trekk- og avgiftspliktige,
  men ikke utbetalt (`lonnsslipper.naturalytelser`). Fri bil er 30 % av listeprisen opp til
  innslagspunktet (`BIL_INNSLAG`) og 20 % over, 75 % for biler eldre enn tre år eller med mye
  yrkeskjøring; elektronisk kommunikasjon sjablongen; rentefordelen lånet ganger normrenten
  (`NORMRENTE`, oppdateres når Skatteetaten setter den) minus renten. Linjen for fri bil har
  listeprisen og registreringsnummeret i `lonnslinjer.tillegg` (tilleggsinformasjonen `bilOgBaat`
  i a-meldingen). Reiseregningene (`reiseregninger`) lages og endres bare gjennom funksjonene
  `lagre_reiseregning`, `send_reiseregning`, `godkjenn_reiseregning`, `avvis_reiseregning`,
  `apne_reiseregning` og `slett_reiseregning`: den ansatte fører og sender sine egne, eier og
  administrator fører for en ansatt, godkjenner (med beregningen som lagres), avviser med en grunn
  eller åpner en som ikke er utbetalt (varsel til eier og administrator når en sendes, og til den
  ansatte når den er godkjent eller avvist; varseltypen `reiser`). Beregningen (`beregnReise`): kost per døgn fra avreisen
  (dagsreise 6–12 og over 12 timer), måltidene som er dekket (frokost 20 %, lunsj 30 %, middag
  50 %), nattillegg, kilometergodtgjørelse med passasjer-, skogsvei- og tilhengertillegg og andre
  kjøretøy, og utlegg etter regning, etter statens satser eller de trekkfrie
  (`lonn_oppsett.reise_satser`; `REISESATSER` per år); innenfor de trekkfrie satsene er
  trekkfri utgiftsgodtgjørelse (med antall), resten trekkpliktig, og alt når vilkårene ikke er
  oppfylt. Det trekkfrie regnes per døgn (Skatteetaten: måltidstrekket og det som er over
  satsen, regnes per døgn), så det som er over den trekkfrie satsen et døgn, er trekkpliktig
  selv om et annet døgn er under. Statens særavtale innenlands (§ 9 d): tiden ut over hele døgn får
  satsen for 6–12 timer (397 kr i 2026) eller for over 12 timer uten overnatting (736 kr), ikke
  døgnsatsen; en reise med overnatting som er kortere enn et døgn, får døgnsatsen når den er over
  12 timer. Statens særavtale utenfor Norge (§ 8): satsen for landet per døgn, 50 % av den for
  6–12 timer og hele fra 12 timer (dagsreisen og tiden ut over hele døgn), og 25 % lavere fra det
  29. døgnet; de trekkfrie satsene er de samme som i Norge. Kompensasjonstillegget i statens
  avtale for reiser utenfor Norge (674 kr per døgn over 12 timer i 2026, skattepliktig) er ikke
  med; legg det inn som et tillegg på lønnen der det avtales. Rentefordelen bruker normrenten for
  tomånedersperioden (`NORMRENTE`), og slippen minner om det når perioden ikke er lagt inn. Hver kjøring den ansatte er med i, tar med de godkjente som ikke er utbetalt (nøkkelen
  `reise:<id>:<linje>`, `lonnsslipper.reiseregninger`), og `lonn_godkjenn` merker dem som
  utbetalt (`lonnskjoring_id`), og avviser kjøringen når en er endret, utbetalt i en annen kjøring
  eller godkjent på nytt etter at slippen ble regnet ut. A-meldingen: `fordel` naturalytelse og
  utgiftsgodtgjoerelse med beskrivelsene for dem. Lønnsbilaget: kilometergodtgjørelse (7100),
  diett og nattillegg (7150), utlegg (7140), og naturalytelsene (5280) mot motkontoen (5290).
  Rapportene «Reiser og godtgjørelser» (`lonn.reiser`) og «Naturalytelser» (`lonn.naturalytelser`)
- Permisjon og permittering (`0084_permisjon_permittering.sql`, `server/src/permisjoner.ts`,
  `server/src/permitteringsvarselPdf.ts`, fraværsskjemaet i `web/src/sider/Fravaer.tsx`): en
  permisjon på fraværet har arten den rapporteres med i a-meldingen (`permisjon_art`: annen,
  lovfestet, foreldre, utdanning lovfestet og ikke lovfestet, militær, og permittering), prosenten
  av stillingen (`prosent`, 1–99; null er 100 %), om sluttdatoen er ukjent (`slutt_ukjent`: til-datoen
  er foreløpig), og for permitteringen datoen varselet ble gitt (`varslet`) og den siste dagen med
  lønnsplikt (`lonnsplikt_til`; standard de 15 første arbeidsdagene, `lonnspliktSlutt`). En
  permisjon kan vare i tre år. Delvis permisjon (`prosent` satt) gjør ikke den ansatte borte:
  `fravaer_type`, `fravaer_plan` (vaktplanen, tavla og bemanningskalenderen) og oppslagene om
  hvem som er borte, tar den ikke med, og den kan overlappe annet fravær (men ikke en annen
  permisjon). Den ordinære kjøringen trekker fastlønnen for arbeidsdagene i permisjon uten lønn og
  for permitteringen etter lønnsplikten (`trekk_permisjon` og `trekk_permittering`, nøkkelen
  `permisjon:<id>`; månedslønnen den dagen ganger prosenten delt på arbeidsdagene i måneden), og
  lønner de planlagte timene i lønnspliktperioden for den med timelønn (`lonnsplikt`); et trekk
  for permisjon lagt inn for hånd erstatter det som regnes ut. A-meldingen: permisjon over 14
  dager og all permittering som `<permisjon>` på arbeidsforholdet hver måned den varer
  (startdato, sluttdato når den er kjent eller permisjonen slutter i måneden, prosent, id-en til
  fraværet som `permisjonId` og beskrivelsen; elementet `<permittering>` i 2.3 er utsatt), og
  kontrollen stopper meldingen når arten mangler. Inntektsmeldingen til NAV foreslår
  endringsårsaken «Permittering». Eier og administrator lager varselet om permittering som PDF
  (`GET /fravaer/:id/permitteringsvarsel`). Rapporten «Permisjoner og permitteringer»
  (`lonn.permisjoner`, bare eier og administrator, som fraværet)
- Permittering, reglene (Lønn K4, `server/src/permisjoner.ts`, `server/src/fravaer.ts`,
  `server/src/lonn.ts`, `server/src/amelding.ts`): lønnsplikten foreslås som 15 arbeidsdager med de
  permitterte timene summert (`lonnspliktDager`: 30 arbeidsdager ved 50 %). Arbeidsdagene er dagene
  den ansatte ellers skulle ha jobbet, for perioden løper ikke på dager den ansatte uansett ville
  hatt fri: ukedagene i den faste arbeidsplanen som gjelder når permitteringen begynner
  (`planUkedager` i `fravaer.ts`; skjemaet bruker planen som gjelder i dag), ellers mandag–fredag, og
  ikke helligdager. Uten lønnsplikt bare når permitteringen skyldes brann, ulykke eller
  naturomstendigheter (permitteringslønnsloven § 3; da fjernes avkrysningen). Fritaksperioden
  (`fritaksperiode`): dagene etter lønnsplikten i alle permitteringene til den ansatte teller, i
  rekkefølge, til 26 uker (182 dager) i løpet av de siste 18 månedene (`maanederFor`); den første
  dagen etter er `lonnsplikt_igjen` for permitteringen. Lønnskjøringen henter permitteringene de
  siste 19 månedene, og `permisjonslinjer` trekker ikke lønnen fra den dagen (med timelønn lønnes de
  planlagte timene, som i lønnspliktperioden), med merknad. Når en permittering lagres, får svaret
  `merknader`: når fritaksperioden blir brukt opp, og meldingen til NAV når minst 10 ansatte
  permitteres med start innen 30 dager (arbeidsmarkedsloven § 8); a-meldingens kontroll minner om
  meldingen når minst 10 permitteringer begynner i måneden. Avviket for en permisjon uten art har
  `fravaer_id`, så arten kan velges rett fra a-meldingen (eldre permisjoner registrert før arten kom).
  Rapporten «Permisjoner og permitteringer» har «Lønnsplikt igjen fra». Arbeidsgiverperiode II
  (lønnsplikt på nytt midt i permitteringen) gjelder ikke nå og er ikke laget; den har vært innført
  ved forskrift i krisetider. 14-dagersvarselet vises i skjemaet
- Frilansere, oppdragstakere og styremedlemmer (`0096_frilans.sql`, `server/src/lonnsberegning.ts`,
  `server/src/lonn.ts`): arbeidsforholdet `frilanserOppdragstakerHonorarPersonerMm` gir honorar i
  stedet for lønn (`erFrilanser`). `ansatte.honorar_art` (honorar eller styrehonorar) er
  lønnsarten honoraret får: fastlønnslinjene blir fast honorar (`somHonorar`), timene med
  timelønn honorar for alle timene uten overtid og timebank (`honorarTimer`), og de faste
  tilleggene og etterbetalingen honorar (`SOM_HONORAR`); sykdom, permisjon, timebank og
  ferietrekk regnes ikke. Lønnsartene `honorar` og `styrehonorar` er trekk- og avgiftspliktige,
  men ikke med i feriepengene og OTP, og har prosenttrekk: med tabellkort trekkes de etter
  prosentsatsen, som tillegget for den ekstra ferieuka (`prosenttrekk` på lønnsarten). A-meldingen
  har dem som `honorarAkkordProsentProvisjon` og `styrehonorarOgGodtgjoerelseVerv`, og
  arbeidsforholdet bare i månedene med utbetaling, uten sluttårsak (yrket kreves). Lønnsbilaget:
  honorar (5390) og styrehonorar (5330)
- OTP-medlemskapet (`0097_otp_medlemskap.sql`, `server/src/lonnsberegning.ts`, `server/src/amelding.ts`):
  arbeidstakere er med fra 13-årsdagen (eller første dag), til sluttdatoen, og med
  `lonn_oppsett.otp_unntak_75` til og med dagen før 75-årsdagen (`otpMedlemskap`; innskuddspensjonsloven
  § 4-2). `summer` regner OTP bare når den ansatte er med på utbetalingsdatoen (`otpMedlem`), med
  merknad ellers; OTP-grunnlaget vises likevel. `ansatte.otp_innmeldt` og `otp_utmeldt` er datoene
  den ansatte ble meldt inn og ut hos pensjonsleverandøren (ut ikke før inn, `ansatte_otp_utmeldt`).
  A-meldingens kontroll gir advarsel for den som er med i måneden uten å være meldt inn, og for den
  som er meldt inn og er med til og med en dag i måneden (slutter eller fyller 75) uten å være meldt
  ut. Rapporten «OTP» (`lonn.otp`) har datoene
- AFP og OU (`0098_afp.sql`, `server/src/lonnsberegning.ts`, `server/src/lonn.ts`, `server/src/afpPremier.ts`,
  Lønn → AFP i `web/src/sider/LonnAfp.tsx`). Med `lonn_oppsett.afp` setter `summer` AFP-grunnlaget på
  slippen til den avgiftspliktige kontantlønnen (`afpLonn`: lønnsarter av typen lønn som er trekk- og
  avgiftspliktige, også feriepenger, bonus og sluttvederlag) for de ansatte som er 13–61 år i året
  (`afpAlder`; ikke frilansere), og AFP-premien til `afpPremie`: satsen av lønnen i året mellom 1 og
  7,1 G (`snittG`, gjennomsnittlig G med fire måneder før og åtte etter 1. mai) med slippen, minus
  den uten. Lønnen før i året regner `lonn.ts` av linjene i de godkjente kjøringene (så den er riktig
  også når AFP slås på i løpet av året), med den trekkpliktige lønnen fra et tidligere lønnssystem.
  OU-premien er `ou_premie` ganger stillingsprosenten ganger andelen av måneden (bare den ordinære
  kjøringen). Premiene lagres på slippen (`afp_grunnlag`, `afp`, `ou`) og er ikke med i
  arbeidsgiveravgiften der: avgiftsplikten følger innbetalingen av premien. `faktura.afp_premier` er
  betalingene av fakturaene (dato, kvartal, AFP- og OU-premien, avgiftssatsen og avgiften, regnet
  med sonen og fribeløpet i sone 1a); `registrer_afp_premie` fører bilaget i serie L (kilde
  `afp_premie`: påløpt premie med `bokforing_afp`, ellers kostnaden, mot banken, og avgiften mot
  skyldig arbeidsgiveravgift), `slett_afp_premie` reverserer det. A-meldingen legger AFP-premien
  som er betalt i måneden til i `tilskuddOgPremieTilPensjon` og summen av avgiften
  (`avgiftsgrunnlag` med premiene), også uten lønn i måneden, og gir advarsel i andre og tredje
  måned i et kvartal når premien for forrige kvartal er avsatt uten registrert betaling.
  Avstemmingen tar med avgiften av premiene og bilagene for dem. Lønnsbilaget fører avsetningen
  (`afp` 5942, `ou` 5941 mot `paalopt_afp` 2989) når `bokforing_afp` er valgt. Rapporten «AFP og OU»
  (`lonn.afp`). Lønnsarten `sluttvederlag` (a-meldingen: `sluttvederlag`) er trekk- og
  avgiftspliktig og trekkes etter prosentsatsen med tabellkort, uten feriepenger og OTP.
  `lonnskontoer_gyldige` godtar nå også kontoene for honorar og styrehonorar (manglet i 0096)
- Dødsfall, konkurs og lønnsgaranti (Lønn K5, `0099_dodsfall.sql`, `server/src/ansatte.ts`,
  `server/src/lonn.ts`, `server/src/lonnsberegning.ts`, `server/src/amelding.ts`,
  `server/src/lonnsgaranti.ts`). `ansatte.dodsdato` registreres i ansattskjemaet («Registrer
  dødsfall»): serveren setter sluttdatoen til dødsdatoen og sluttårsaken til
  `arbeidstakerHarSagtOppSelv` (det Skatteetaten sier skal brukes), og `ansatte_dodsdato` sier at de
  er like. Lønnskjøringen merker slippene som utbetales etter dødsdatoen (`lonnsslipper.etter_dodsfall`,
  `Trekkgrunnlag.etterDodsfall`): `summer` trekker ikke skatt og regner ikke arbeidsgiveravgift, OTP
  eller AFP, med merknad om at kontonummeret skal være dødsboets. Sluttoppgjøret med feriepengene
  kommer i kjøringen for dødsmåneden, eller i den første ordinære kjøringen etter (innen et år,
  `dodForPerioden`) når kjøringen for dødsmåneden alt var godkjent; da er den døde med i kjøringen
  bare for feriepengene som ikke er utbetalt. A-meldingen rapporterer lønnsartene av typen lønn på en
  slik slipp som `loennEtterDoedsfall` (ikke trekk- og avgiftspliktig). Rapporten «Lønnskrav ved
  konkurs» (`lonn.lonnsgaranti`, periode der til-datoen er fristdagen) har lønnen i de godkjente
  kjøringene med utbetaling i perioden, feriepengene opptjent i fristdagens år og året før minus det
  som er utbetalt (også fra et tidligere lønnssystem), og om kravet er over 2 G (G på fristdagen);
  frilansere og oppdragstakere er ikke med. Etterlønn etter dødsfall (tariff, ikke lov) er ikke laget
- Kildeskatt på lønn (Lønn K6, `0100_kildeskatt.sql`, `server/src/lonnsberegning.ts`,
  `server/src/skattekort.ts`, `server/src/kildeskatt.ts`). `ansatte.kildeskatt` sier at den ansatte er
  på kildeskatteordningen for utenlandske arbeidstakere (PAYE): workeren setter det fra skattekortet
  fra Skatteetaten (tilleggsopplysningen `kildeskattPaaLoenn`), og det kan krysses av i skjemaet
  sammen med et prosenttrekk som er registrert for hånd. Med prosenttrekk og flagget
  (`erKildeskatt`) trekker `summer` satsen av all trekkpliktig lønn, også feriepengene, uten
  fradraget for fagforeningskontingent og uten halv skatt (trekkmetoden «Kildeskatt på lønn 25 %»).
  Når den trekkpliktige lønnen i året (`frikortBrukt`, også fra et tidligere lønnssystem) med slippen
  er over grensen for ordningen (`kildeskattGrense`: 725 050 kr i 2026, fastsettes hvert år), får
  slippen merknad om at den ansatte skal ha nytt skattekort. A-meldingen har ordinært forskuddstrekk
  og de vanlige beskrivelsene (det finnes ikke egne for kildeskatt på lønn). Rapporten «Kildeskatt på
  lønn» (`lonn.kildeskatt`, år) har satsen, lønnen og trekket i året og grensen
- Flere virksomheter og soner (Lønn K7, `0101_virksomheter.sql`, `server/src/virksomheter.ts`,
  `server/src/lonn.ts`, `server/src/amelding.ts`, `server/src/afpPremier.ts`, `server/src/navSykepenger.ts`).
  Hovedvirksomheten er den i lønnsoppsettet (`virksomhet_orgnr`, `aga_sone`); `faktura.virksomheter`
  er de andre underenhetene i foretaket med sonen for arbeidsgiveravgift (`/lonn/virksomheter`, eier
  og administrator endrer; en virksomhet med ansatte slettes ikke). `ansatte.virksomhet_id` er
  virksomheten den ansatte jobber i (null: hovedvirksomheten). Lønnskjøringen regner avgiften med
  sonen til virksomheten (`arbeidsgiveravgiftSoner`), med fribeløpet i sone 1a felles for foretaket
  (`fribelopBrukt` teller bare slipper og premier i sone 1a), og lagrer virksomheten og sonen på
  slippen (`lonnsslipper.virksomhet_orgnr`, `aga_sone`; eldre slipper: lønnsoppsettet). A-meldingen
  har én `virksomhet` per underenhet (`virksomheterI`, hovedvirksomheten først): inntektsmottakerne
  med lønnen der (fra slippene) og arbeidsforholdet der lønnen er utbetalt (ellers der den ansatte
  jobber nå), og avgiftsgrunnlaget per sone og sats (`avgiftsgrunnlag` grupperer på sonen på
  slippen). Summene i betalingsinformasjonen er for hele foretaket, og AFP-premien rapporteres på
  hovedvirksomheten med sonen der (lagret på premien). Henting av sykmeldinger og forespørsler fra
  NAV gjelder alle virksomhetene. Rapporten «Arbeidsgiveravgift per virksomhet og sone»
  (`lonn.aga_soner`, termin)
- Yrkesskader (Lønn K8, `0102_yrkesskader.sql`, `server/src/yrkesskader.ts`, `web/src/sider/Yrkesskader.tsx`
  fra Ansatte → Yrkesskader). Yrkesskadeforsikringen (selskapet og polisenummeret) står i
  lønnsoppsettet (`yrkesskade_selskap`, `yrkesskade_polise`, `PUT /yrkesskader/forsikring`).
  `faktura.yrkesskader` er registeret over personskadene under arbeidet (arbeidsmiljøloven § 5-1):
  den ansatte, dato og klokkeslett, arbeidsulykke eller yrkessykdom, stedet, hva som skjedde, skaden,
  om den er alvorlig (dødsfall eller alvorlig personskade) og førte til fravær, tiltakene, og datoene
  den ble meldt til NAV og forsikringen og varslet til Arbeidstilsynet og politiet. `oppgaver` sier
  hva som gjenstår: Arbeidstilsynet og politiet straks ved alvorlig skade (§ 5-2), skademeldingen
  til NAV (så snart som mulig, også ved tvil) og meldingen til forsikringen. Bare eier og
  administrator (helseopplysninger, som fraværet; RLS og revisjonsloggen). En ansatt med skader i
  registeret slettes ikke. Rapporten «Skaderegister (yrkesskader)» (`personal.yrkesskader`, år)
- Avstemmingen av lønnen og refusjonene fra NAV (`0085_nav_refusjon.sql`, `server/src/avstemming.ts`,
  `server/src/navRefusjon.ts`, Lønn → Sykepenger i `web/src/sider/LonnSykepenger.tsx`).
  Avstemmingen regner for hver måned ut tre tall for forskuddstrekket og arbeidsgiveravgiften
  (`hentMaaned`): det lønnskjøringene gir i a-meldingen nå (de godkjente kjøringene med
  utbetaling i måneden, regnet som i meldingen, og eksakt fra slippene), det som står i
  oppsummeringene til a-meldingene som gjelder for måneden (levert, sendt eller mottatt, og ikke
  erstattet; flere som gjelder, legges sammen som i a-ordningen, og en nullstilling har ikke noe
  innhold, `0117_amelding_nullstilling.sql`), og det som er bokført i lønnsbilagene i måneden (kontoene for forskuddstrekk og
  skyldig arbeidsgiveravgift i lønnsoppsettet). Avvikene (`avvik`) sier hva som bør gjøres: a-meldingen er
  ikke levert (ennå, med fristen), den stemmer ikke med lønnskjøringene (1 kr eller mer; da lages en
  ny som erstatter den forrige), flere a-meldinger gjelder (rapportert dobbelt: nullstill den som
  ikke skal gjelde), a-meldingen er nullstilt med lønn i måneden, lønnen er ikke bokført eller
  bokføringen stemmer ikke (1 øre eller mer), eller det er bokført lønn uten kjøringer. Månedene
  under Lønn → A-melding merkes «Lønnen er endret» (`endret`) når forskuddstrekket eller antallet
  med lønn ikke er det samme som i meldingen som gjelder, «Rapportert dobbelt» (`dobbelt`) og
  «Nullstilt» (`nullstilt`). Rapportene «Avstemming per termin» (`lonn.avstemming`,
  månedene i terminen) og «Årsavstemming» (`lonn.avstemming_aar`: lønnen etter beskrivelsen,
  forskuddstrekket, avgiften og feriepengene som er opptjent, med månedene som ikke er levert
  eller ikke stemmer), for dem som ser lønnen. Refusjonene fra NAV (`nav_refusjoner`: sykepenger,
  omsorgspenger, foreldrepenger, svangerskapspenger, pleiepenger eller annet, med datoen pengene
  kom, beløpet, perioden og den ansatte) registreres av eier og administrator
  (`registrer_nav_refusjon`), som bokfører dem med et bilag i serie L (bank mot kontoen for
  refusjon fra NAV, standard 5800, uten navnet); en refusjon som slettes (`slett_nav_refusjon`),
  reverseres. Sykepenger er helseopplysninger: refusjonene, rapporten «Refusjoner fra NAV»
  (`lonn.nav_refusjoner`) og revisjonsloggen for dem ser bare eier og administrator, mens bilaget
  står i regnskapet som lønnsbilagene. Sykepengerapporten viser det som er mottatt
- Regnskapsmodulen, anleggsmidlene (`0086_regnskap_anlegg.sql`, `server/src/anlegg.ts`,
  `server/src/saldo.ts`, `server/src/regnskapRuter.ts`, `server/src/regnskapRapporter.ts`,
  `web/src/sider/Regnskap.tsx`, `docs/regnskap.md`): funksjonen og modulen «Regnskap», og handlingen
  `regnskap` i `faktura.kan` (eier, administrator og regnskap). `anleggsmidler` har kategorien,
  kostprisen, restverdien, levetiden i måneder, måneden avskrivningen begynner, balanse- og
  avskrivningskontoen, den skattemessige behandlingen (saldogruppe a–j, lineært eller ingen, med
  egen kostpris og sats), det som er avskrevet i et annet system før (til og med en måned), og
  avgangen (settes av bokføringen). Avskrivningsplanen regnes i API-et (`avskrivningsplan`, i øre):
  lineært ned til restverdien, det som står igjen delt på månedene som er igjen, så nedskrivning,
  reversering og ny levetid gjelder framover. Bokføringen går gjennom `bokfor_anlegg` (bilag i serie A,
  kilde anlegg, posteringene regnet ut av API-et) med hendelsene i `anleggshendelser` (anskaffelse,
  avskrivning per måned, nedskrivning, reversering og avgang); databasen kontrollerer at bilaget
  går i null, at avskrivningene kommer i rekkefølge og ikke før det som er ført før, at verdien ikke
  blir negativ, at avgangen tar ut den bokførte verdien, og at nedskrivning av goodwill ikke
  reverseres. `reverser_anlegg` reverserer det siste bilaget for et anleggsmiddel (med motsatte
  beløp), og hendelsene gjelder ikke lenger. Kategorien, kostprisen, datoene og kontoen kan ikke
  endres når noe er bokført (trigger), og et anleggsmiddel med bilag slettes ikke. Månedsavslutningen
  (`/regnskap/avskrivninger`) fører et bilag per måned for det som mangler. Saldoavskrivningene
  (`saldoskjema`) regnes år for år fra registeret, `regnskap_oppsett` (det første året og
  inngående saldoer) og `saldo_satser` (lavere sats for et år og en gruppe). Rapportene
  «Anleggsregister», «Avskrivningsplan», «Avskrivninger og avganger» og «Saldoskjema»
  (`regnskap.*`, tilgangen regnskap). En organisasjon med bilag stenges i stedet for å slettes
  (`slett_organisasjon`), og regnskapsmaterialet oppbevares i fem år
- Regnskapsmodulen, bilagene og periodiseringene (`0087_regnskap_bilag.sql`,
  `server/src/periodisering.ts`, `server/src/hovedbok.ts`, `server/src/regnskapBilagRuter.ts`,
  `server/src/kontoplan.ts`, `web/src/sider/RegnskapBilag.tsx`, `RegnskapPeriodiseringer.tsx` og
  `RegnskapAvslutning.tsx`): `periodiseringer` (type, beløp, den første måneden, antallet måneder,
  resultat- og balansekontoen, og starten for forskudd: ingen, flytt eller motkonto) og
  `periodiseringsposter` (starten og månedene som er bokført, med bilaget). Fordelingen regnes i
  API-et (likt i øre, det som står igjen på månedene som er igjen). `bokfor_periodisering` fører
  bilaget (serie P, kilde periodisering) og kontrollerer at det går i null, at starten bare er for
  forskudd, er hele beløpet, bare én gang og før månedene, at månedene er innenfor og kommer i
  rekkefølge, og at det som er fordelt ikke blir mer enn beløpet; `reverser_periodisering` tar det
  siste først. Det som ikke kan endres når noe er bokført, stoppes av en trigger. Manuelle bilag
  (serie M, kilde manuell) går gjennom `bokfor_manuelt` (minst to linjer, i null) og
  `reverser_manuelt`. `/regnskap/bilag` viser bilagene fra alle kildene og reverserer med
  funksjonen for kilden (lønn og refusjoner der de kommer fra); `/regnskap/saldobalanse` og
  `/regnskap/hovedbok` regnes fra posteringene (balansekontoene fra starten, resultatkontoene fra
  1. januar, og resultatet fra tidligere år på egen linje); `/regnskap/maanedsavslutning` bokfører
  avskrivningene og periodiseringene som mangler, samlet. Bilagene for anleggsmidlene,
  periodiseringene og de manuelle bilagene ser de som ser regnskapet (`bilag_les`)
- Lønnen går av seg selv (`0088_lonn_automatikk.sql`, `server/src/lonnAutomatikk.ts`,
  `server/src/lonn.ts`): triggere på det lønnen regnes ut fra (`ansatte`, `ansatt_tillegg`,
  `lonnstrekk`, `naturalytelser`, `reiseregninger`, `timeforinger`, `fravaer`, `timebank_poster`,
  `vakter`, `arbeidsplaner`, `arbeidsplan_dager`, `arbeidsplan_fri`, `lonnsendringer`,
  `lonn_inngaende`, `lonn_oppsett`, statusen på `lonnskjoringer` og `trekktabeller`) skriver én rad
  per organisasjon og transaksjon i `lonn_endringer` (transaksjons-id-en, så samtidige endringer
  aldri venter på hverandre). Utregningen (`beregnKjoring`) lagrer først øyeblikksbildet
  (`lonn_beregnes`, `pg_current_snapshot()`) i `lonnskjoring_beregning`, i samme transaksjon som
  slippene; et utkast er utdatert (`lonn_utdatert`) når det finnes en endring som ikke var synlig i
  det. Utkastene som er utdatert, regnes ut på nytt når de vises (for den som kan endre lønnen; ellers
  vises det som sist ble regnet ut) og av workeren hvert minutt (`oppdaterLonnsutkast`). Hver
  morgen lager workeren den ordinære kjøringen for måneden (`lonnskjoringer.automatisk`) når
  organisasjonen har kjørt lønn de siste tre månedene, har ansatte i arbeid og ikke har slått det av
  (`lonn_oppsett.auto_kjoring`), med varsel til eier og administrator; regner ut utkastene som ikke
  er regnet ut det siste døgnet; minner på kjøringen som ikke er godkjent tre dager før lønnsdagen
  (én gang, `paaminnet`; trekkpåleggene og endringene i skattekortene hentes samme morgen); og
  rydder endringene alle utkastene har sett (`rydd_lonn_endringer`).
  Kjøringen viser når den sist ble regnet ut, og timene i måneden som er levert og ikke godkjent
  (eller ført og ikke levert). En kjøring regnes alltid ut på nytt når den godkjennes
- `skattekort_tilgang`, `altinn_system` og skattekortet på `ansatte` (`0068_skattekort_fra_skatteetaten.sql`,
  `server/src/skattekort.ts`, `server/src/altinn.ts`, `server/src/maskinporten.ts`,
  `docs/skattekort.md`): skattekort fra Skatteetaten («Skattekort til arbeidsgiver») med
  systembruker i Altinn. Leverandøren (Medinnova AS) har én Maskinporten-klient og ett system i
  Altinns systemregister (tilgangspakken «Lønn»), som plattformadministratoren registrerer under
  Plattform → Drift (`altinn_system`). Eier og administrator ber om tilgang
  (`be_om_skattekorttilgang`, med totrinn); workeren lager forespørselen i Altinn, og daglig
  leder godkjenner den (`skattekort_tilgang`: venter, ny, godkjent, avslått, avvist, utløpt
  eller feil). Hjerteslaget sjekker forespørsler som venter (hvert andre minutt den første timen,
  så hver halvtime). Med godkjent tilgang henter workeren et token for organisasjonens
  systembruker, bestiller skattekortene til de ansatte med fødselsnummer (høyst 1000 om gangen)
  og henter svaret (204 til det er klart; ellers i en ny oppgave). Skattekortet lagres på den
  ansatte med alle trekkodene (`skattekort_trekk`), svaret (`skattekort_resultat`),
  tilleggsopplysningene og hvor det kom fra (`skattekort_kilde`: manuell eller skatteetaten);
  lønnskjøringen bruker trekket for lønn fra hovedarbeidsgiver, eller fra biarbeidsgiver når
  den ansatte er merket slik (`biarbeidsgiver`, regnes om når valget endres). Uten skattekort
  trekkes 50 %, uten trekkplikt er det frikort uten beløpsgrense. Den 1., 10. og 20. i måneden
  hentes endringene, og de som mangler skattekortet for året (eller ikke er hentet på en uke); et
  skattekort for et tidligere år erstatter aldri et nyere. Endringene hentes også tre dager før
  lønnsdagen for en lønnskjøring som ikke er godkjent (`skattekort_henting.planlagt`,
  `0133_skattekort_for_lonnsdagen.sql`: én gang, og blir morgenen hoppet over, en av de neste
  fram til lønnsdagen)
- Rapportmodulen (`0070_rapportmodul.sql`, `server/src/rapportmodul.ts`, siden «Rapporter»):
  én side for rapportene fra alle modulene, med en fane per modul (Faktura, Personal, Lønn og
  de som kommer) og Utsending. Hver modul melder inn rapportene sine (`Rapportdef` i
  `RAPPORTER`: id `modul.navn`, funksjonen og tilgangen rapporten krever, valgene periode,
  termin, år eller ingen, og en funksjon som gir kolonnene og radene); visningen, summene,
  CSV (semikolon, BOM, norske desimaler) og PDF (liggende med mange kolonner) er felles. Lista
  viser bare rapportene organisasjonen har funksjonen til og brukeren har tilgang til
  (fakturarapportene for alle med lesetilgang, timer, timebank, ansatte, sjekklister og lønn for eier,
  administrator og regnskap, fravær, feriebank, permisjoner, sykepenger og refusjonene fra NAV for eier og administrator). Faktura: kundereskontro, mva per
  termin, salg per måned, fakturajournal (med alle kolonnene fra den gamle eksporten) og
  innbetalinger (`server/src/rapporter.ts`). Personal: timer per ansatt (ordinære, overtid uke
  for uke, merarbeid og uten overtid), timeliste, fravær, feriebank, timebank, ekstratimer og
  ansatte (`server/src/personalRapporter.ts`), og sjekklistene (også de faste som ikke ble gjort)
  og avvikene fra dem (`server/src/sjekklisteRapporter.ts`). Lønn, fra de godkjente kjøringene: lønnsjournal, sum
  per lønnsart (grunnlaget for bokføringen), skattetrekk og arbeidsgiveravgift per termin med
  fristene, feriepengeliste, årsoversikt, OTP, lønns- og stillingsendringer, trekk og betalinger, reiser og
  godtgjørelser, naturalytelser og permisjoner og permitteringer (`server/src/lonnRapporter.ts`),
  sykepenger og refusjon (`server/src/sykepengerRapporter.ts`), avstemming per termin,
  årsavstemming og refusjoner fra NAV (`server/src/avstemming.ts`). Regnskap: saldobalanse,
  hovedbok, bilagsjournal, anleggsregister, avskrivningsplan, avskrivninger og avganger,
  saldoskjema og periodiseringer (`server/src/regnskapRapporter.ts`), leverandørgjeld og utgifter
  (`server/src/utgiftRapporter.ts`), bankavstemming og bankposter (`server/src/bankRapporter.ts`) og
  månedsavslutning (`server/src/maanedsavslutning.ts`).
  `rapport_oppsett`: regnskapsføreren (høyst 10 adresser), om lønnsjournalen og summen per
  lønnsart skal sendes når en lønnskjøring godkjennes, og månedsrapportene som sendes den 1.
  for forrige måned, etter månedsavslutningen (fra kl. 08; terminrapporter når terminen er slutt,
  årsrapporter i januar). Bare eier og
  administrator endrer det, med totrinn, og nye mottakere gir hendelsen
  `organisasjon.rapportmottakere_endret`, som sender e-post til alle eierne (mottakerne får
  lønn og personopplysninger). Rapportene sendes av workeren (oppgaven `rapport-send`) som PDF
  og CSV på e-post, med svar til den som sendte; det som er sendt, logges i
  `rapport_utsendinger` (bare workeren skriver), og måneden månedsrapportene er lagt i kø for,
  står i `rapport_maanedsutsendinger`, så hver måned sendes én gang
- `utboks`: hendelser skrevet i samme transaksjon, publisert til Pub/Sub
- `innboks` og `innboks_vedlegg`: e-posten til domenet (`post@adminkonsoll.no`), som Resend tar imot
  og sender som hendelsen `email.received` til webhooken. API-et lagrer avsenderen, mottakerne og
  emnet, og workeren (oppgaven `innboks-hent`) varsler plattformadministratorene med push og henter
  innholdet og vedleggene (inntil 10 MB hvert) fra Resend. Plattformadministratorene leser den under
  Plattform → Innboks; html-en vises i en sandkasse uten skript og bilder fra nettet. De arkiverer og
  sletter e-posten med knappene i lista, krysser av for flere og merker dem som lest eller ulest,
  arkiverer eller sletter dem på én gang (`behandle_innboks`), og svarer eller videresender rett fra
  e-posten (`innboks_svar`: svarene, sendt gjennom Resend med e-posten sitert og i samme tråd, og
  videresendingene, med egen tekst over e-posten og vedleggene som er valgt; én gang per id).
  Slettes etter 12 måneder. Bare funksjonene når tabellene, og funksjonene for
  plattformadministratorene krever en betrodd forespørsel (`0132_innboks.sql`,
  `0140_innboks_arkiv_svar.sql`, `0142_innboks_flere.sql`, `0143_innboks_videresend.sql`,
  `server/src/innboks.ts`, [domene.md](domene.md))
- `dmarc_rapporter`: DMARC-rapportene fra mottakerne (Gmail, Outlook og andre), som kommer til
  innboksen. Workeren kjenner dem igjen på emnet, leser vedlegget (XML, zip eller gzip, med grenser
  for størrelsen og uten DOCTYPE og ENTITY) og lagrer rapporten én gang per rapportør og id. Der alt
  besto, arkiveres e-posten uten varsel; består noe ikke, blir den liggende i innboksen, og
  plattformadministratorene får varselet «DMARC: noe besto ikke». Resultatet vises under Plattform →
  Drift → E-post. Slettes 12 måneder etter perioden rapporten gjelder. Bare funksjonene når tabellen,
  og visningen krever en betrodd forespørsel (`0147_dmarc_rapporter.sql`, `server/src/dmarc.ts`,
  [domene.md](domene.md), «DMARC-rapportene»)
- `revisjonslogg`: alle endringer og regnskapsføreres oppslag. Loggen for de ansatte, lønnen,
  lønnshistorikken, trekkene, naturalytelsene, reiseregningene, a-meldingene og lønnsbilagene er bare
  for dem som ser lønnen, loggen for anleggsmidlene, periodiseringene og regnskapsoppsettet for dem
  som ser regnskapet, og loggen for fraværet, inntektsmeldingene og refusjonene fra NAV bare for
  eier og administrator (`0081_revisjonslogg_lonn.sql`, `0083_naturalytelser_reiser.sql`,
  `0085_nav_refusjon.sql`, `0086_regnskap_anlegg.sql`, `0087_regnskap_bilag.sql`)

### Roller

| Handling | eier | admin | fakturerer | regnskap | les | ansatt |
|---|:-:|:-:|:-:|:-:|:-:|:-:|
| Lese fakturadata (kunder, fakturaer, innbetalinger, rapporter) | ✓ | ✓ | ✓ | ✓ | ✓ | |
| Kunder, produkter, utkast, gjentakelser | ✓ | ✓ | ✓ | | | |
| Utstede, sende, kreditere | ✓ | ✓ | ✓ | | | |
| Registrere betaling og refusjon | ✓ | ✓ | ✓ | ✓ | | |
| Innstillinger, kontonummer, medlemmer, integrasjoner, regnskapsfører | ✓ | ✓ | | | | |
| Se ansatte, hele vaktplanen (også utkast), tavla, fraværet og alle timer | ✓ | ✓ | | ✓ | | |
| Se den publiserte vaktplanen (dag, uke og måned) og tavla (kollegaenes fravær bare som «F») | ✓ | ✓ | ✓¹ | ✓ | ✓¹ | ✓² |
| Endre ansatte, gi innlogging, planlegge og publisere vakter, gi bort og bytte vakter for de ansatte, sette inn vikarer, styre tavla, registrere fravær, godkjenne og avvise timer | ✓ | ✓ | | | | |
| Se egne vakter og plasser og ta ledige, melde seg syk, føre og levere egne timer | ✓¹ | ✓¹ | ✓¹ | ✓¹ | ✓¹ | ✓ |
| Legge beskjeder til rollene eller alle, og se dem som er til en selv | ✓ | ✓ | ✓ | ✓ | ✓ | ✓ |
| Se alle beskjedene | ✓ | ✓ | | ✓ | | |
| Slette andres beskjeder | ✓ | ✓ | | | | |
| Se lønnskjøringene og alle lønnsslippene, og laste ned betalingsfila | ✓ | ✓ | | ✓ | | |
| Lage, endre, godkjenne og åpne lønnskjøringer, skattekort og tall fra tidligere lønnssystem | ✓ | ✓ | | | | |
| Se lønnshistorikken (lønns- og stillingsendringene) til de ansatte | ✓ | ✓ | | ✓ | | |
| Legge inn og fjerne lønns- og stillingsendringer med datoen de gjelder fra | ✓ | ✓ | | | | |
| Se de faste trekkene i lønnen og betalingene fra en kjøring | ✓ | ✓ | | ✓ | | |
| Legge inn, endre og avslutte faste trekk, og KID-en for forskuddstrekket | ✓ | ✓ | | | | |
| Se egne faste trekk | ✓¹ | ✓¹ | ✓¹ | ✓¹ | ✓¹ | ✓ |
| Se naturalytelsene og alle reiseregningene | ✓ | ✓ | | ✓ | | |
| Legge inn, endre og avslutte naturalytelser; føre reiseregninger for de ansatte, godkjenne, avvise og åpne dem | ✓ | ✓ | | | | |
| Se egne naturalytelser; føre, sende, rette og slette egne reiseregninger (ikke godkjente) | ✓¹ | ✓¹ | ✓¹ | ✓¹ | ✓¹ | ✓ |
| Se lønnsbilagene | ✓ | ✓ | | ✓ | | |
| Endre kontoene for lønnsbilaget, og bokføre en kjøring som ble godkjent før bokføringen kom | ✓ | ✓ | | | | |
| Se a-meldingene (månedene, grunnlaget og avvikene) | ✓ | ✓ | | ✓ | | |
| Lage og sende a-meldingen, laste ned fila og merke den som lastet opp | ✓ | ✓ | | | | |
| Se sykmeldingene og forespørslene fra NAV, sende inntektsmeldingen og rapporten «Sykepenger og refusjon» | ✓ | ✓ | | | | |
| Se egne sykmeldinger fra NAV | ✓¹ | ✓¹ | ✓¹ | ✓¹ | ✓¹ | ✓ |
| Se egne lønnsslipper og egen årsoversikt (godkjente kjøringer) | ✓¹ | ✓¹ | ✓¹ | ✓¹ | ✓¹ | ✓ |
| Se årsoversiktene til alle, og laste dem ned | ✓ | ✓ | | ✓ | | |
| Varsle de ansatte om årsoversikten | ✓ | ✓ | | | | |
| Se timebanken til alle, med verdien | ✓ | ✓ | | ✓ | | |
| Godkjenne og registrere avspasering, justere timebanken og betale ut timer fra den | ✓ | ✓ | | | | |
| Se egen timebank og søke om avspasering | ✓¹ | ✓¹ | ✓¹ | ✓¹ | ✓¹ | ✓ |
| Rapporter: fakturarapportene | ✓ | ✓ | ✓ | ✓ | ✓ | |
| Rapporter: timer, timebank, ansatte og lønn | ✓ | ✓ | | ✓ | | |
| Rapporter: fravær og feriebank | ✓ | ✓ | | | | |
| Sende rapporter og endre utsendingen til regnskapsføreren | ✓ | ✓ | | | | |
| Regnskap: bilagene, manuelle bilag og reversering, saldobalansen og hovedboken, anleggsmidlene og bokføringen av dem (anskaffelse, avskrivninger, nedskrivning, salg og utrangering), periodiseringene, månedsavslutningen, saldoavskrivningene, kontoene og rapportene | ✓ | ✓ | | ✓ | | |

¹ Når brukeren også er koblet til et ansattkort (eieren kan for eksempel føre egne timer).
² Så lenge den ansatte er aktiv (ikke etter at de har sluttet).

#### Egne roller

Eier og administrator lager rollene bedriften trenger (`0111_tilgangsroller.sql`, Innstillinger →
Organisasjon → Roller), f.eks. Daglig leder, Økonomiansvarlig, Personalansvarlig og
Lønnsansvarlig, og krysser av for modulene hver rolle gir. Brukeren får da rollen `tilpasset`
med rollen sin (`medlemmer.tilgangsrolle_id`), ved invitasjonen eller senere under Brukere.
`faktura.kan` slår opp modulene (`rollemoduler`) og gir:

| Modul | Gir |
|---|---|
| Faktura | det fakturereren kan: lese, skrive, utstede og bokføre fakturadataene |
| Personal | det eier og administrator kan med de ansatte, vaktplanen, timene, fraværet og timebanken |
| Lønn | det eier og administrator kan med lønnen, og Personal (lønnssiden bruker personaldataene) |
| Regnskap | regnskapet, og bokføre betalinger; se fakturaene og (i regnskapet) lønnsbilagene |

Innstillingene, brukerne, rollene, banken og utsendingen av rapportene er alltid bare for eier og
administrator, og en rolle uten moduler er som rollen `ansatt`. En modul som ikke er på for
organisasjonen, kan ikke gis (en rolle som har den fra før, beholder den, men den virker ikke før
modulen er på igjen). En rolle kan ikke slettes mens noen har den eller er invitert med den.

Lønnsdataene og personaldataene har de samme radreglene (`personal`, `personal_les`), så API-et
forteller databasen hvilken modul forespørselen gjelder: rutene under `/lonn`, `/skattekort`,
`/amelding`, `/nav` og `/reiser` (og lønnsrapportene) setter `app.modul` til `lonn`, og rutene
under `/regnskap` (og regnskapsrapportene) til `regnskap` (`modulKontekst` i `db.ts` og `modulFor`
i `funksjoner.ts`). Med Lønn gir `personal` da tilgang i lønnsrutene, og med Personal i de andre;
rapportlista spør per rapport med modulen den hører til (`kan_i_modul`). Varslene går til dem som
har modulen (`tilpasset_har`): timene og fraværet med Personal, lønnen, a-meldingen og NAV med
Lønn, månedsavslutningen med Regnskap og fakturaene med Faktura. En egen rolle rangeres mellom
fakturerer og regnskap (`rolle_rang`), og i et regnskapsbyrå gir den klientene bare med Regnskap.
Appen leser modulene fra `mine_organisasjoner` (`moduler`, `tilgangsrolle` og `rollemoduler`) og
viser menyen, oversikten og innstillingene etter dem (`konto.tsx`: `kanPersonal`, `kanLonn`,
`kanSeRegnskap` osv.).

En regnskapsfører med tilgangen «bokfør» får rollen `regnskap` hos klienten. Med
tilgangen «les» får regnskapsføreren rollen `les`. Tilgangen kan ha utløpsdato, og
begge parter kan trekke den. Byråets ansatte med rollen `ansatt` får ikke tilgang til
klientene.

Rollen `ansatt` ser bare organisasjonens navn, sitt eget medlemskap, sitt eget ansattkort,
den publiserte vaktplanen og tavla (se under), vaktbyttene de er med i og
de åpne tilbudene fra kolleger med samme rolle (`vaktbytte_liste`), sitt eget fravær (med typen),
sine egne timer, sin egen timebank og sine søknader om avspasering, og beskjedene til rollen sin
og til alle (`ser_beskjed`; `faktura.kan(org,
'medlem')`, `faktura.kan(org, 'plan')`, `faktura.er_meg` og `faktura.min_ansatt`), aldri
fakturadata, andre medlemmer, kollegaenes ansattkort, lønn, timer, timebank, notater og typen fravær,
utkast i vaktplanen eller revisjonsloggen. Varsler til hele organisasjonen og
Google Disk-kopier går ikke til ansatte. Sidemenyen deres (`App.tsx`) har Oversikt øverst (deres
egen forside, `AnsattOversikt.tsx`) og det som ellers ligger i faner på sidene, som egne punkter i
grupper (modulene i sidemenyen, med sidene foldet ut under dem):

- Vakter: Kalender (`/vakter?fane=plan&visning=turnus`, med turnusen deres som standard og hele
  kalenderen), Mine vakter, Ledige vakter, Bytte vakter (bare når vaktbytte er slått på,
  `mine_organisasjoner.vaktbytte`, `0108_meny_vaktbytte.sql`) og Tavle. Kalenderen og tavla er
  ikke med for en som har sluttet (`ser_planen`).
- Timer og fravær: Timer (`/timer`), Send ekstra timer (`/timer?send=1`: skjemaet åpnes for i
  dag, og timene leveres til godkjenning når de er sendt, så lederen får varsel), Timebank (når
  den er slått på), Registrer fravær (`/fravaer?ny=1`, `MittFravaerSide` i `Fravaer.tsx`: «Meld
  deg syk» åpnes med en gang, med egenmelding, og fraværet det siste året står under) og Ferie.
- Lønn: Lønnsslipper (`/lonn?fane=mine`) og Reiser (`/lonn?fane=reiser`).
- Meg: Min side (`/meg`, `MinSide.tsx`: personalia, ansettelsen, lønnen med faste tillegg og
  skattekortet, feriebanken og inntekten med lønnsslippene og årsoversikten, fra
  `/ansatte/meg`; bare lesing) og Beskjeder (med tallet på de nye).

Gruppene er kategorier som foldes ut og sammen, som for de andre, og Innstillinger (Min konto og App)
ligger under Konto nederst. Punktet for siden og fanen man står på, er valgt, og fanene på sidene er
der fortsatt. Bunnmenyen på mobil har Oversikt, Kalender, Ekstra
timer og Fravær, og resten under «Meny» (menyarket i `meny.tsx`, med en prikk når det er nye
beskjeder).

Eier og administrator har Timer og Ferie som ett punkt, «Timer og ferie» (`timerOgFerie` i
`konto.tsx`): Ferie er siste fane på Timer og åpner `/ferie`, som har de samme fanene
(`TimerFaner` i `Timer.tsx`).

De ansatte ser planen (`0063_ansatte_ser_planen.sql`): `faktura.kan(org, 'plan')` er eier,
administrator og regnskap, og de aktive ansatte med innlogging (`min_ansatt`; ikke etter at de har
sluttet, og ikke den som bare fakturerer). De ser de publiserte vaktene (ikke utkast), de faste
arbeidsdagene og dagene gitt bort i et vaktbytte, plassene på tavla og den faste oppgaven, og
rollene med behovet (radsikkerheten i `vakter`, `arbeidsplaner`, `arbeidsplan_dager`,
`arbeidsplan_fri`, `tavle_plasseringer`, `tavle_fast_oppgave` og `ansattgrupper`). Fraværet og
ansattregisteret er låst som før; planen leser dem gjennom to view: `fravaer_plan` (hvem som er
borte når, med typen og notatet bare for dem som ser dem, ellers «fravaer») og `ansatte_plan`
(navn, forkortelse, rolle, ansettelsesperioden og om de er ansatt; stillingen, stillingsprosenten
og ansettelsestypen bare for dem som ser de ansatte og for den ansatte selv). Viewene leser
tabellene som eieren, så det er where-leddet i dem som avgjør hvem som ser hvem. API-et gir de
ansatte personene i planen fra `/kolleger` (ikke `/ansatte`), notatet på en kollegas vakt er tomt,
og advarslene, timene per uke og ekstratimene får bare de som ser de ansatte.
`mine_organisasjoner.ser_planen` forteller appen om kalenderen og tavla skal vises (fanene). AI-assistenten åpner vaktplanen, måneden og tavla også for de ansatte
(`kan.plan`).

### Sikkerhet i databasen

- API-et setter `SET LOCAL app.bruker_id` i hver transaksjon. RLS-policyene bruker
  `faktura.kan(org_id, handling)`. Appen sjekker tilgang selv i tillegg.
- Kolonnerettigheter: appen kan ikke sette status, nummer, summer, KID eller kopiene av
  selger og kunde. Det gjør bare funksjonene `utsted`, `krediter`, `registrer_betaling`
  og `registrer_refusjon`.
- En utstedt faktura, linjene og vedleggene dens er låst med triggere, også for tabelleieren.
- Workeren logger inn som medlem av `faktura_system` og ser alle organisasjoner.
- Endring av kontonummer gir hendelsen `organisasjon.kontonr_endret`. Workeren varsler
  alle eiere på e-post.
- Andre systemer kommer inn med en nøkkel (`/api/v1`, [api.md](api.md)). Da setter API-et
  `app.api_nokkel` i stedet for en bruker, og `faktura.kan` gir bare `les`, `skriv`, `utsted` og
  `bokfor` i nøkkelens egen organisasjon (`0137_api_nokler.sql`). Nøkkelen er lagret som SHA-256.
- KI-assistentene brukeren kobler til (MCP, `/api/mcp`, [mcp.md](mcp.md)), kommer inn med et token
  fra OAuth. De går som brukeren (`app.bruker_id`, med de samme RLS-reglene), i én av
  organisasjonene tilkoblingen gjelder om gangen (argumentet `organisasjon` når den gjelder flere),
  og API-et setter `app.mcp_tilkobling`, så revisjonsloggen viser hvilken tilkobling som gjorde
  endringen. Med `faktura:utkast` lager og endrer verktøyene kunder, produkter og utkast. Bare med
  `faktura:send` sender de til kundene (de samme funksjonene i databasen og den samme køen som appen),
  og hver utsending telles av `faktura.mcp_utsending`: høyst 100 i døgnet per tilkobling
  (`0149_mcp_sending.sql`). Tokenene og kodene er lagret som SHA-256 (`0144_mcp.sql`), og
  organisasjonene til tilkoblingene står i `oauth_tilkobling_organisasjoner`
  (`0145_mcp_flere_organisasjoner.sql`).

### Misbruksvern uten BankID

Nye organisasjoner har status `ny`, og grensen er 20 fakturaer og 50 000 kr per måned.
Workeren verifiserer organisasjonen med `faktura.sett_verifisering` etter én av disse
kontrollene:

1. organisasjonsnummeret slås opp i Enhetsregisteret, og foretaket er aktivt
2. brukerens bekreftede e-postadresse er nøyaktig den som står på foretaket i
   Enhetsregisteret (også Gmail o.l.), **eller**
3. e-postdomenet til brukeren samsvarer med foretakets domene, **eller**
4. en kode sendes til e-postadressen som er registrert i Enhetsregisteret, **eller**
5. en administrator godkjenner manuelt, **eller**
6. plattformadministratoren godkjente kontoen med organisasjonen brukeren registrerte seg med
   (`brukere.godkjent_orgnr`, `0128_en_godkjenning.sql`): den er verifisert når den lages.

Rollene i Brreg (daglig leder, styreleder, innehaver, deltakere, kontaktperson o.l.) slås
opp samtidig. Står navnet brukeren oppgir som en rolleinnehaver, får brukeren beskjed om det,
det kommer med i forespørselen om manuell godkjenning, og adminsiden viser rollene med treff
på medlemmenes navn. Navnet alene verifiserer ikke, siden det kan skrives av hvem som helst;
helt automatisk verifisering av personer krever BankID (bekreftet navn og fødselsdato mot
rollene i Brreg).

Adminsiden viser ikke hvor mye organisasjonene fakturerer for (ingen beløp, heller ikke
utestående), bare hvor mange fakturaer de har sendt, og hvor mange av dem som gikk på e-post
og som EHF (`0042_admin_uten_belop.sql`).

Et organisasjonsnummer kan bare være verifisert hos én organisasjon. Andre grenser:
maks fem uverifiserte organisasjoner per bruker, reCAPTCHA Enterprise ved registrering,
og hastighetsgrenser i API-et. Verifiseringen krever organisasjonsnummer, så en privatperson
blir værende på grensene for nye organisasjoner (og har bare Faktura, `0119_uten_orgnr.sql`).

### Kontaktskjemaet på nettstedet

Forsiden på nettstedet (`landingsside/index.html`, del 8) har et kontaktskjema som sendes til
`POST /api/offentlig/kontakt` (`kontakt.ts`, uten innlogging). `nettsted.js` sender JSON og får
JSON tilbake; uten skript sendes det som et vanlig skjema, og nettleseren sendes tilbake til
forsiden med svaret (`#kontakt-sendt` eller `#kontakt-feil`). Henvendelsen legges i køen som
e-post (oppgaven `epost`) til `KONTAKT_EPOST` (standard `post@adminkonsoll.no`) med avsenderen
som svaradresse. Ingenting lagres i databasen, og innholdet logges ikke. Et skjult felt som bare
roboter fyller ut (de får et vanlig svar, men ingenting sendes), og en grense på fem henvendelser
i timen per IP-adresse og 100 i timen i alt (per instans), hindrer at skjemaet brukes til å fylle
innboksen.

## Forbedringer fra MedSide-modulen

- Delvis kreditering per linje. Originalen blir `kreditert` først når alt er kreditert.
- Inaktive kunder faktureres ikke fra gjentakelser, og gjentakelsen slås av.
- Intervallene måned, kvartal og år. Forfallsdagen holdes (31.01 → 28.02 → 31.03).
- Bankimport er idempotent: samme `ekstern_ref` registreres bare én gang.
- PDF-er bygges med flere sider (HTML → PDF i workeren).

## Veikart

1. **Grunnmur** (ferdig): skjema, RLS, regler, tester, Terraform, CI/CD
2. **Fakturering**: API, worker (PDF, e-post via Cloud Tasks), nettapp med kunder,
   produkter, utkast, utstedelse, kreditnota, betaling og refusjon
3. **Tillit**: Brønnøysund-oppslag, verifiseringsflyt, MFA påkrevd for utstedelse og
   kontonummer, reCAPTCHA, varsling ved endring av kontonummer
4. **Regnskapsfører og Google Disk**: byrå-dashboard, invitasjoner, Drive (`drive.file`)
   med kopi av PDF-er i `Fakturaer/ÅÅÅÅ/`
5. **Gjentakende fakturaer og kundeportal**
6. **Penger inn og eget regnskap**: bank via aggregator (KID-matching), OCR-fil, purring,
   og vår egen regnskapsmodul (ingen kobling til andre regnskapssystemer): kontoplan per
   organisasjon, hovedbok med bilagene fra fakturaene, innbetalingene og lønnen (grunnlaget,
   `bilag` og `posteringer`, er på plass med lønnsbilagene), saldobalanse, resultat og
   balanse, mva-melding, årsoppgjør, åpent API, webhooks og SAF-T
7. **EHF/Peppol** via aksesspunkt, betalingslenker (Vipps/Stripe Connect) og
   abonnementer for plattformens egne kunder
8. ~~**Passkeys**~~ Ferdig: WebAuthn i API-et, nøkler i Postgres, innlogging via Firebase custom token med kravet `passkey` (teller som totrinn)
9. **Ansatte og lønn**, i steg:
   1. ~~Ansatte og timer~~ Ferdig: ansattregister, egen innlogging for ansatte, timeføring
      med overtid og merarbeid, levering og godkjenning med push-varsler
   2. ~~Vaktplan~~ Ferdig: vakter per uke og ansatt med publisering og varsler, ledige vakter
      som de ansatte tar, vaktbytte mellom kolleger med samme rolle (med eller uten
      godkjenning), kopiering av uker, advarsler etter arbeidsmiljøloven, og timer
      ført fra vakten. Tavle (ressursfordeling i egne faser og oppgaver med behov, og
      rullering som fordeler de ansatte etter tur),
      fravær (sykdom meldt av den ansatte, ferie, permisjon og kurs), vikarer,
      bemanningskalender med de ansatte i grupper mot behovet, faste arbeidsdager per
      ansatt og rapport over ekstratimer (PDF og CSV)
   3. ~~Lønnskjøring~~ Ferdig: lønnsarter, skattetrekk etter skattekortet (tabell med
      Skatteetatens trekktabeller, prosent eller frikort), feriepenger og ferietrekk, OTP,
      arbeidsgiveravgift per sone, sykepenger i arbeidsgiverperioden, sluttoppgjør,
      godkjenning med låsing og lønnsslipp som PDF
   4. Rapportering: ~~lønnsbilag i eget regnskap~~ (ferdig: serie L, reverseres når kjøringen åpnes
      igjen), ~~a-melding~~ (ferdig: fil til opplasting på skatteetaten.no, og innsending
      til Skatteetatens API med systembruker når tilgangen er gitt), ~~oversikt over skattetrekk og
      arbeidsgiveravgift, feriepengeliste og årsoversikt for den ansatte~~ (ferdig). ~~Skattekort fra
      Skatteetaten~~ Ferdig (systembruker i Altinn; slås på når Maskinporten er satt opp).
      OTP rapporteres i a-meldingen med pensjonsinnretningens organisasjonsnummer
   5. Utbetaling: ~~betalingsfil (pain.001) til nettbanken~~ (ferdig), direkte bankintegrasjon senere
