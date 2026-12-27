-- 0139_ehf_mottak.sql
-- Mottak av EHF: leverandørfakturaer og kreditnotaer som kommer over Peppol til organisasjonens egen
-- konto hos Recommand, havner under Fakturaer → Innkommende. Organisasjonen velger selv om den
-- sender EHF, tar imot EHF, eller begge deler (konfig i faktura.integrasjoner, type 'peppol':
-- sender og mottak). Workeren ser etter nye dokumenter hos Recommand hvert tiende minutt for dem som
-- tar imot, lagrer EHF-fila, PDF-en og vedleggene i fakturabøtta, merker dokumentet som lest hos
-- Recommand og varsler brukerne på e-post og med push (server/src/ehfMottak.ts).

update faktura.funksjoner
   set beskrivelse = 'Sende og ta imot fakturaer som EHF (elektronisk faktura) gjennom Peppol, og slå opp om kundene kan ta imot'
 where kode = 'ehf';

create table faktura.innkommende_fakturaer (
  id uuid primary key default gen_random_uuid(),
  org_id uuid not null references faktura.organisasjoner(id) on delete cascade,
  dokument_id text not null check (btrim(dokument_id) <> ''),  -- Recommands id for dokumentet
  type text not null check (type in ('faktura', 'kreditnota')),
  avsender text,                         -- Peppol-adressen til avsenderen, f.eks. 0192:974760673
  leverandor text not null,
  leverandor_orgnr text,
  fakturanummer text,
  fakturadato date,
  forfallsdato date,
  valuta text not null default 'NOK',
  belop numeric(14,2) not null default 0,  -- å betale (med mva); kreditnota: beløpet som krediteres
  mva numeric(14,2),
  kid text,
  kontonr text,                          -- kontoen det skal betales til (kontonummer eller IBAN)
  bic text,
  referanse text,                        -- kjøpers referanse (BuyerReference)
  bestillingsnummer text,                -- PurchaseOrderReference
  merknad text,
  krediterer text,                       -- kreditnota: fakturanummeret den krediterer
  linjer jsonb not null default '[]',    -- [{beskrivelse, antall, enhet, pris, belop, mva_sats}]
  vedlegg jsonb not null default '[]',   -- [{navn, type, storrelse, sti}] (fakturabøtta)
  xml_sti text,                          -- EHF-fila (fakturabøtta)
  pdf_sti text,                          -- PDF-en (fakturabøtta)
  -- vedlagt: PDF-en leverandøren la ved; recommand: laget av Recommand; laget: laget av appen
  pdf_kilde text check (pdf_kilde in ('vedlagt', 'recommand', 'laget')),
  mottatt timestamptz not null,          -- da Recommand tok imot dokumentet
  hentet timestamptz not null default now(),
  sett timestamptz,                      -- første gang noen åpnet den (til da er den ny)
  sett_av uuid references faktura.brukere(id) on delete set null,
  betalt date,                           -- markert som betalt (fakturaer)
  betalt_av uuid references faktura.brukere(id) on delete set null,
  varslet boolean not null default false,
  unique (org_id, dokument_id)
);
create index innkommende_fakturaer_org_idx on faktura.innkommende_fakturaer (org_id, mottatt desc);

alter table faktura.innkommende_fakturaer enable row level security;
create policy innkommende_les on faktura.innkommende_fakturaer for select using (faktura.kan(org_id, 'les'));
create policy innkommende_system on faktura.innkommende_fakturaer for all using (faktura.er_system()) with check (faktura.er_system());
grant select on faktura.innkommende_fakturaer to faktura_app;
grant select, insert, update (varslet, pdf_sti, pdf_kilde, vedlegg, xml_sti) on faktura.innkommende_fakturaer to faktura_system;

create trigger innkommende_fakturaer_org_id before update on faktura.innkommende_fakturaer
  for each row execute function faktura.org_id_uendret();

-- Når workeren sist så etter nye dokumenter for organisasjonen (og om det gikk).
create table faktura.ehf_mottak (
  org_id uuid primary key references faktura.organisasjoner(id) on delete cascade,
  forsokt timestamptz,
  hentet timestamptz,
  siste_feil text
);
alter table faktura.ehf_mottak enable row level security;
create policy ehf_mottak_system on faktura.ehf_mottak for all using (faktura.er_system()) with check (faktura.er_system());
grant select, insert, update on faktura.ehf_mottak to faktura_system;

-- Tar organisasjonen imot EHF i appen (valgt under Innstillinger → Faktura → EHF)?
create function faktura.tar_imot_ehf(_org uuid) returns boolean
language sql stable security definer set search_path = '' as $$
  select exists (
    select 1 from faktura.integrasjoner i
     where i.org_id = _org and i.type = 'peppol' and i.status = 'aktiv'
       and coalesce((i.konfig ->> 'mottak')::boolean, false) and faktura.har_funksjon(i.org_id, 'ehf')
  );
$$;

-- Hvert minutt (workeren): organisasjonene som tar imot EHF og ikke er sjekket de siste ti minuttene.
-- To samtidige kjøringer tar ikke den samme organisasjonen.
create function faktura.planlegg_ehf_mottak(_naa timestamptz, _mellomrom interval default interval '10 minutes') returns setof uuid
language sql security definer set search_path = '' as $$
  insert into faktura.ehf_mottak (org_id, forsokt)
  select i.org_id, _naa from faktura.integrasjoner i
   where i.type = 'peppol' and faktura.tar_imot_ehf(i.org_id)
  on conflict (org_id) do update set forsokt = excluded.forsokt
   where faktura.ehf_mottak.forsokt is null or faktura.ehf_mottak.forsokt <= excluded.forsokt - _mellomrom
  returning org_id;
$$;
revoke execute on function faktura.planlegg_ehf_mottak(timestamptz, interval) from public;
grant execute on function faktura.planlegg_ehf_mottak(timestamptz, interval) to faktura_system;

-- «Se etter nye» i appen: høyst én gang i minuttet. Sann: hentingen skal legges i kø nå.
create function faktura.bestill_ehf_mottak(_org uuid) returns boolean
language plpgsql security definer set search_path = '' as $$
begin
  if not faktura.kan(_org, 'les') then
    raise exception 'Ingen tilgang' using errcode = 'FA403';
  end if;
  if not faktura.tar_imot_ehf(_org) then
    raise exception 'Mottak av EHF er ikke slått på. Slå det på under Innstillinger → Faktura → EHF.' using errcode = 'FA409';
  end if;
  insert into faktura.ehf_mottak (org_id, forsokt) values (_org, now())
  on conflict (org_id) do update set forsokt = excluded.forsokt
   where faktura.ehf_mottak.forsokt is null or faktura.ehf_mottak.forsokt < now() - interval '1 minute';
  return found;
end $$;
revoke execute on function faktura.bestill_ehf_mottak(uuid) from public;
grant execute on function faktura.bestill_ehf_mottak(uuid) to faktura_app;

-- Når workeren sist så etter nye (vist under Fakturaer → Innkommende og Innstillinger → EHF).
create function faktura.ehf_mottak_status(_org uuid) returns jsonb
language sql stable security definer set search_path = '' as $$
  select jsonb_build_object('forsokt', m.forsokt, 'hentet', m.hentet, 'feil', m.siste_feil)
    from faktura.ehf_mottak m where m.org_id = _org and faktura.kan(_org, 'les');
$$;
revoke execute on function faktura.ehf_mottak_status(uuid) from public;
grant execute on function faktura.ehf_mottak_status(uuid) to faktura_app;

-- Åpnet: første gang noen åpner fakturaen, er den ikke ny lenger.
create function faktura.innkommende_sett(_id uuid) returns void
language plpgsql security definer set search_path = '' as $$
declare
  _org uuid;
begin
  select org_id into _org from faktura.innkommende_fakturaer where id = _id;
  if _org is null or not faktura.kan(_org, 'les') then
    raise exception 'Fant ikke fakturaen' using errcode = 'FA404';
  end if;
  update faktura.innkommende_fakturaer set sett = now(), sett_av = faktura.bruker_id() where id = _id and sett is null;
end $$;
revoke execute on function faktura.innkommende_sett(uuid) from public;
grant execute on function faktura.innkommende_sett(uuid) to faktura_app;

-- Betalt (datoen), eller ikke betalt likevel (null): de som kan registrere betalinger.
create function faktura.innkommende_betalt(_id uuid, _dato date) returns void
language plpgsql security definer set search_path = '' as $$
declare
  _org uuid;
  _type text;
begin
  select org_id, type into _org, _type from faktura.innkommende_fakturaer where id = _id;
  if _org is null or not faktura.kan(_org, 'les') then
    raise exception 'Fant ikke fakturaen' using errcode = 'FA404';
  end if;
  if not faktura.kan(_org, 'bokfor') then
    raise exception 'Ingen tilgang' using errcode = 'FA403';
  end if;
  if _type <> 'faktura' then
    raise exception 'En kreditnota skal ikke betales' using errcode = 'FA400';
  end if;
  if _dato is not null and _dato > (now() at time zone 'Europe/Oslo')::date then
    raise exception 'Betalingsdatoen kan ikke være fram i tid' using errcode = 'FA400';
  end if;
  update faktura.innkommende_fakturaer
     set betalt = _dato, betalt_av = case when _dato is null then null else faktura.bruker_id() end,
         sett = coalesce(sett, now()), sett_av = coalesce(sett_av, faktura.bruker_id())
   where id = _id;
end $$;
revoke execute on function faktura.innkommende_betalt(uuid, date) from public;
grant execute on function faktura.innkommende_betalt(uuid, date) to faktura_app;

-- Hvem som får e-post om en ny innkommende faktura: medlemmene som kan registrere betalinger (eier,
-- administrator, fakturerer, regnskap, og en egen rolle med Faktura eller Regnskap), med en
-- e-postadresse som ikke er kjent som ubekreftet.
create function faktura.innkommende_mottakere(_org uuid) returns table (bruker_id uuid, epost text, navn text)
language sql stable security definer set search_path = '' as $$
  select b.id, b.epost, b.navn from faktura.medlemmer m join faktura.brukere b on b.id = m.bruker_id
   where m.org_id = _org and b.epost_bekreftet is not false
     and (m.rolle in ('eier', 'admin', 'fakturerer', 'regnskap')
          or (m.rolle = 'tilpasset' and (faktura.tilpasset_har(m.org_id, m.bruker_id, 'faktura') or faktura.tilpasset_har(m.org_id, m.bruker_id, 'regnskap'))))
   order by m.rolle = 'eier' desc, b.epost;
$$;
revoke execute on function faktura.innkommende_mottakere(uuid) from public;
grant execute on function faktura.innkommende_mottakere(uuid) to faktura_system;
