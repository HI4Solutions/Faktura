-- 0138_startnummer.sql
-- Startnummeret settes i appen (Innstillinger → Faktura → Fakturaoppsett), for den som fortsetter
-- nummerserien fra et annet system. Det huskes, så serien ikke går tilbake til 1 når den eneste
-- fakturaen (for eksempel en prøve) slettes. Uten startnummer er alt som før.
alter table faktura.nummerserier
  add column startnummer bigint not null default 1 check (startnummer > 0);

-- Kan settes til første faktura er utstedt. Raden låses først, så en faktura som utstedes samtidig,
-- er med i sjekken. KID-en har plass til sju sifre i fakturanummeret (faktura.kid), så serien
-- starter høyst på 9 000 000.
create or replace function faktura.sett_startnummer(_org uuid, _neste_fakturanummer bigint)
returns void
language plpgsql security definer set search_path = '' as $$
begin
  perform faktura.krev(_org, 'admin');
  if _neste_fakturanummer is null or _neste_fakturanummer not between 1 and 9000000 then
    raise exception 'Startnummeret må være mellom 1 og 9 000 000' using errcode = 'FA400';
  end if;
  perform 1 from faktura.nummerserier where org_id = _org for update;
  if exists (select 1 from faktura.fakturaer where org_id = _org and fakturanummer is not null) then
    raise exception 'Nummerserien kan ikke endres etter at første faktura er utstedt' using errcode = 'FA409';
  end if;
  update faktura.nummerserier
     set neste_fakturanummer = _neste_fakturanummer, startnummer = _neste_fakturanummer
   where org_id = _org;
end $$;

-- Som i 0014_slett_faktura.sql, men serien går ikke under startnummeret.
create or replace function faktura.slett_faktura(_org uuid, _faktura uuid, _grunn text)
returns uuid[]
language plpgsql security definer set search_path = '' as $$
declare
  f faktura.fakturaer;
  ider uuid[];
  neste bigint;
begin
  perform faktura.krev(_org, 'admin');
  if coalesce(btrim(_grunn), '') = '' then
    raise exception 'Oppgi hvorfor fakturaen slettes' using errcode = 'FA400';
  end if;

  select * into f from faktura.fakturaer where id = _faktura and org_id = _org for update;
  if not found then raise exception 'Fant ikke fakturaen' using errcode = 'FA404'; end if;
  if f.type = 'kreditnota' then
    raise exception 'Slett den opprinnelige fakturaen; kreditnotaen slettes sammen med den.' using errcode = 'FA409';
  end if;

  select array_agg(id) into ider from faktura.fakturaer
   where org_id = _org and (id = _faktura or kreditnota_for = _faktura);

  insert into faktura.revisjonslogg (org_id, bruker_id, handling, tabell, rad_id, endring)
  select _org, faktura.bruker_id(), 'SLETTET', 'fakturaer', x.id,
         jsonb_build_object('grunn', btrim(_grunn), 'type', x.type, 'fakturanummer', x.fakturanummer,
                            'sum_inkl_mva', x.sum_inkl_mva, 'kunde', x.kunde, 'pdf_sti', x.pdf_sti)
    from faktura.fakturaer x where x.id = any(ider);

  delete from faktura.eposter where faktura_id = any(ider)
     or purring_id in (select id from faktura.purringer where faktura_id = any(ider));
  delete from faktura.purringer where faktura_id = any(ider);
  delete from faktura.betalinger where faktura_id = any(ider);
  -- Kreditnotaenes linjer peker på fakturaens linjer; alt slettes i samme setning.
  perform pg_catalog.set_config('faktura.sletter', 'on', true);
  delete from faktura.fakturaer where id = any(ider);
  perform pg_catalog.set_config('faktura.sletter', 'off', true);

  -- Var dette de siste numrene i serien, fortsetter serien fra det høyeste som er igjen, men ikke
  -- fra et lavere nummer enn startnummeret.
  select greatest(coalesce(max(f2.fakturanummer), 0) + 1,
                  (select s.startnummer from faktura.nummerserier s where s.org_id = _org))
    into neste from faktura.fakturaer f2 where f2.org_id = _org;
  update faktura.nummerserier set neste_fakturanummer = neste
   where org_id = _org and neste_fakturanummer > neste;

  return ider;
end $$;
