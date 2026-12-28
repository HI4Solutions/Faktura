variable "project_id" {
  description = "GCP-prosjektet plattformen kjører i."
  type        = string
}

variable "region" {
  description = "Region for alle regionale ressurser. europe-north1 er Finland, europe-north2 er Stockholm."
  type        = string
  default     = "europe-north1"
}

variable "github_repo" {
  description = "GitHub-repoet som får rulle ut (eier/navn)."
  type        = string
  default     = "HI4Solutions/Faktura"
}

variable "db_tier" {
  description = "Maskintype for Cloud SQL. Start lite og skaler opp."
  type        = string
  default     = "db-custom-1-3840"
}

variable "db_ha" {
  description = "Høy tilgjengelighet (regional) for Cloud SQL. Anbefalt i produksjon med betalende kunder."
  type        = bool
  default     = false
}

variable "faktura_retention_days" {
  description = "Hvor lenge PDF-er av utstedte fakturaer ikke kan slettes. Bokføringsloven: 5 år etter regnskapsårets slutt, altså opptil 6 år."
  type        = number
  default     = 2192
}

variable "faktura_retention_locked" {
  description = "Lås oppbevaringsregelen permanent. KAN IKKE ANGRES – slå på først når alt er testet."
  type        = bool
  default     = false
}

variable "app_domains" {
  description = "Andre domener den samme appen svarer på fullt ut (innlogging, passkeys og tilbakeadressene fra banken, Altinn og Google), f.eks. det nye domenet før det blir hoveddomenet. Se docs/domene.md."
  type        = list(string)
  default     = []
}

variable "gamle_domener" {
  description = "Domener appen er flyttet fra. De virker fortsatt, men appen viser en melding om den nye adressen (hoveddomenet)."
  type        = list(string)
  default     = []
}

variable "domene_omdirigeringer" {
  description = "Domener som bare sender videre (301) til et annet domene, med samme sti: { fra = til }."
  type        = map(string)
  default     = { "www.adminkonsoll.no" = "adminkonsoll.no" }
}

variable "alert_email" {
  description = "E-postadresse for driftsvarsler. Tom = ingen varsler."
  type        = string
  default     = ""
}

variable "epostvarsler" {
  description = "Om installasjonen sender varsler på e-post: driftsvarslene fra Cloud Monitoring (til ALERT_EMAIL, ellers ADMIN_EPOSTER) og e-postene appen sender til plattformadministratorene (nye kontoer, verifisering og slettede organisasjoner). Av på testflaten (miljo/test.tfvars), så det som skjer der, ikke kommer i innboksen til produksjon."
  type        = bool
  default     = true
}

variable "placeholder_image" {
  description = "Startbilde for Cloud Run før første utrulling fra CI. CI bytter bildet; Terraform rører det ikke etterpå."
  type        = string
  default     = "us-docker.pkg.dev/cloudrun/container/hello"
}

variable "jobs_region" {
  description = "Region for Cloud Tasks og Cloud Scheduler, som ikke finnes i europe-north1. Holdes i EU."
  type        = string
  default     = "europe-west1"
}

variable "app_domain" {
  description = "Hoveddomenet: nettappen og API-et (/api/**) svarer her, og lenkene i e-post og varsler peker hit. Se docs/domene.md."
  type        = string
  default     = "adminkonsoll.no"
}

variable "nettsted_domene" {
  description = "Domenet til nettstedet (landingsside/: landingssiden og de juridiske sidene). Det ligger på standardsiden i Firebase Hosting; appens domener ligger på appens egen side. Så lenge app_domain er det samme domenet (før appen flytter til sitt eget), har standardsiden appen. Passkeys hører til dette domenet når appen ligger på et underdomene av det. Tom = ikke noe eget domene. Se docs/domene.md."
  type        = string
  default     = "adminkonsoll.no"
}

variable "epost_avsender" {
  description = "Avsenderadressen for e-post fra appen (fakturaer, bekreftelser, varsler). Domenet må være verifisert i Resend; ellers sendes e-posten fra reserveadressen (EPOST_AVSENDER_RESERVE, faktura@hi4.no). På fakturaene settes selgerens navn foran, og svar går til selgeren."
  type        = string
  default     = "post@adminkonsoll.no"
}

variable "kommer_snart" {
  description = "Modulene som ikke er lansert ennå i denne installasjonen (kodene i faktura.moduler, f.eks. [\"regnskap\"]). De er skjult: appen og plattformadministrasjonen viser dem ikke, ingen kan velge eller gis dem, og funksjonene deres er av for alle organisasjonene (dataene blir liggende). Settes i miljo/<miljø>.tfvars."
  type        = list(string)
  default     = []
  validation {
    condition     = alltrue([for k in var.kommer_snart : can(regex("^[a-z_]{2,30}$", k))])
    error_message = "kommer_snart skal være modulkoder, f.eks. [\"regnskap\"]."
  }
}

variable "admin_eposter" {
  description = "Plattformadministratorer, kommaseparerte e-postadresser. Settes med GitHub-variabelen ADMIN_EPOSTER. Tom = ingen."
  type        = string
  default     = ""
}

variable "google_oauth_client_id" {
  description = "Klient-ID for Google OAuth (Google Disk). Settes med GitHub-variabelen GOOGLE_OAUTH_CLIENT_ID. Hemmeligheten ligger i Secret Manager."
  type        = string
  default     = ""
}

variable "ai_aktiv" {
  description = "AI-funksjonene (Gemini på Vertex AI): fakturautkast fra tekst og tale, og forslag på innbetalinger. Settes med GitHub-variabelen AI_AKTIV."
  type        = bool
  default     = true
}

variable "ai_region" {
  description = "Region for Gemini på Vertex AI. europe-west3 er Frankfurt; «eu» er EU-multiregionen. Settes med GitHub-variabelen AI_REGION."
  type        = string
  default     = "europe-west3"
}

variable "ai_modell" {
  description = "Gemini-modellen. Settes med GitHub-variabelen AI_MODELL."
  type        = string
  default     = "gemini-3.5-flash"
}

variable "ai_grense" {
  description = "Høyst så mange AI-forespørsler per organisasjon per måned (tak på kostnaden). Settes med GitHub-variabelen AI_GRENSE."
  type        = number
  default     = 1000
}

# Skattekort fra Skatteetaten (docs/skattekort.md). Leverandøren (Medinnova AS) har én
# Maskinporten-klient og ett system i Altinns systemregister.
variable "skatteetaten_miljo" {
  description = "test (Maskinporten-test, Altinn TT02 og Skatteetatens testmiljø) eller prod. Settes med GitHub-variabelen SKATTEETATEN_MILJO."
  type        = string
  default     = "test"
  validation {
    condition     = contains(["test", "prod"], var.skatteetaten_miljo)
    error_message = "skatteetaten_miljo må være test eller prod."
  }
}

variable "maskinporten_klient_id" {
  description = "Klient-ID-en (integrasjons-ID) til Maskinporten-klienten. Tom = skattekortfunksjonen er skjult. Settes med GitHub-variabelen MASKINPORTEN_KLIENT_ID."
  type        = string
  default     = ""
}

variable "amelding_innsending" {
  description = "A-meldingen sendes til Skatteetatens API (Medinnova AS har fått scopet skatteetaten:innrapporteringamelding), og systemet i Altinn ber om tilgangspakken «A-ordningen». Settes med GitHub-variabelen AMELDING_INNSENDING (true)."
  type        = bool
  default     = false
}

variable "nav_sykepenger" {
  description = "Sykmeldingene og forespørslene om inntektsmelding hentes fra NAV, og inntektsmeldingen sendes (Medinnova AS har lagt scopet nav:helseytelser/sykepenger på Maskinporten-klienten), og systemet i Altinn ber om tilgangspakken «Lønn med personopplysninger av særlig kategori». Settes med GitHub-variabelen NAV_SYKEPENGER (true)."
  type        = bool
  default     = false
}

variable "krav_og_frister" {
  description = "Krav og betalinger og frister hentes fra Skatteetaten til fanen «Skatteetaten» under Regnskap (Medinnova AS har lagt scopene skatteetaten:kravogbetalinger og skatteetaten:frister på Maskinporten-klienten), og systemet i Altinn ber om tilgangspakken «Krav, betalinger og utlegg». Settes med GitHub-variabelen KRAV_OG_FRISTER (true)."
  type        = bool
  default     = false
}

variable "trekkpaalegg" {
  description = "Trekkpåleggene hentes fra Skatteetaten til fanen «Trekkpålegg» under Lønn og trekkes i lønnskjøringen (Medinnova AS har fått scopet skatteetaten:trekkpaalegg på Maskinporten-klienten), og systemet i Altinn ber om ressursen «Informasjon om trekkpålegg». På i testmiljøet (miljo/test.tfvars); i produksjon med GitHub-variabelen TREKKPAALEGG (true)."
  type        = bool
  default     = false
}

variable "aarsregnskap_innsending" {
  description = "Årsregnskapet sendes til signering i Altinn (Brønnøysundregistrenes app for årsregnskapet; Medinnova AS har lagt scopene altinn:instances.read og altinn:instances.write på Maskinporten-klienten), og systemet i Altinn ber om tilgangspakken «Regnskap og økonomirapportering». Settes med GitHub-variabelen AARSREGNSKAP_INNSENDING (true)."
  type        = bool
  default     = false
}

variable "mva_innsending" {
  description = "Mva-meldingen sendes til Skatteetaten fra appen: den som sender, logger inn i ID-porten, og meldingen valideres hos Skatteetaten og sendes gjennom Skatteetatens app i Altinn. Vises når ID-porten-klienten er satt opp (idporten_klient_id, med scopene skatteetaten:mvameldingvalidering, altinn:instances.read og altinn:instances.write). På i testmiljøet (miljo/test.tfvars); i produksjon med GitHub-variabelen MVA_INNSENDING (true)."
  type        = bool
  default     = false
}

variable "idporten_klient_id" {
  description = "Klient-ID-en til ID-porten-integrasjonen (API-klient i Digdirs selvbetjening) som den som sender mva-meldingen, logger inn med. Settes med GitHub-variabelen IDPORTEN_KLIENT_ID."
  type        = string
  default     = ""
}

variable "idporten_nokkel_id" {
  description = "Nøkkel-ID-en (kid) til nøkkelen på ID-porten-klienten (private_key_jwt). Tom når klienten logger inn med klienthemmeligheten. Settes med GitHub-variabelen IDPORTEN_NOKKEL_ID."
  type        = string
  default     = ""
}

variable "maskinporten_nokkel_id" {
  description = "Nøkkel-ID-en (kid) til nøkkelen på Maskinporten-klienten. Settes med GitHub-variabelen MASKINPORTEN_NOKKEL_ID."
  type        = string
  default     = ""
}

variable "leverandor_orgnr" {
  description = "Organisasjonsnummeret til leverandøren av løsningen (eier Maskinporten-klienten og systemet i Altinn). Settes med GitHub-variabelen LEVERANDOR_ORGNR."
  type        = string
  default     = "936564046"
}

variable "altinn_systemnavn" {
  description = "Navnet kundene ser i Altinn når de godkjenner tilgangen. Settes med GitHub-variabelen ALTINN_SYSTEMNAVN."
  type        = string
  default     = "Admin Konsoll"
}

variable "altinn_system_id" {
  description = "System-ID-en i Altinns systemregister (tom = <leverandor_orgnr>_lonn). Settes med GitHub-variabelen ALTINN_SYSTEM_ID."
  type        = string
  default     = ""
}
