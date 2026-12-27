-- 0137_api_nokler.sql
-- Andre systemer kan fakturere gjennom Admin Konsoll (docs/api.md). Eieren eller administratoren
-- lager en nøkkel under Innstillinger → Faktura → Andre systemer, og det andre systemet bruker den mot
-- /api/v1 (server/src/apiV1.ts): lage, sende og kreditere fakturaer, og registrere betaling.
--
-- Nøkkelen er sin egen identitet, ikke en bruker: app.api_nokkel i transaksjonen (somNokkel i
-- db.ts), slik app.bruker_id er det for brukerne. faktura.kan gir den bare det faktureringen
-- trenger (les, skriv, utsted og bokfor), og bare i organisasjonen den hører til. En nøkkel på avveie
-- kan altså ikke endre kontonummeret eller andre innstillinger, se ansatte, lønn eller regnskap,
-- eller lage nye nøkler. Den virker ikke lenger når den er trukket tilbake, eller når organisasjonen
-- er stengt.
--
-- Bare SHA-256 av nøkkelen lagres. Selve nøkkelen lages i API-et og vises én gang.

create table faktura.api_nokler (
  id           uuid primary key default gen_random_uuid(),
  org_id       uuid not null references faktura.organisasjoner (id) on delete cascade,
  navn         text not null check (char_length(btrim(navn)) between 1 and 100),
  starter_med  text not null check (char_length(starter_med) between 4 and 12), -- så nøkkelen kan kjennes igjen
  nokkel_hash  bytea not null unique check (octet_length(nokkel_hash) = 32),
  opprettet    timestamptz not null default now(),
  opprettet_av uuid references faktura.brukere (id) on delete set null,
  sist_brukt   timestamptz,
  trukket_at   timestamptz,
  trukket_av   uuid references faktura.brukere (id) on delete set null
);
create index api_nokler_org_idx on faktura.api_nokler (org_id, opprettet desc);

alter table faktura.api_nokler enable row level security;
-- Eier og administrator ser nøklene, men ikke hashen. De lages, brukes og trekkes tilbake bare med
-- funksjonene under.
create policy api_nokler_les on faktura.api_nokler for select using (faktura.kan(org_id, 'admin'));
grant select (id, org_id, navn, starter_med, opprettet, opprettet_av, sist_brukt, trukket_at, trukket_av)
  on faktura.api_nokler to faktura_app;

-- ---------------------------------------------------------------------------
-- Tilgangen
-- ---------------------------------------------------------------------------

-- Nøkkelen transaksjonen gjelder (null for brukerne og workeren).
create function faktura.api_nokkel() returns uuid
language sql stable set search_path = '' as $$
  select nullif(current_setting('app.api_nokkel', true), '')::uuid
$$;

-- Organisasjonen nøkkelen gir tilgang til. Tom når den er trukket tilbake eller organisasjonen er stengt.
create function faktura.nokkel_org() returns uuid
language sql stable security definer set search_path = '' as $$
  select n.org_id
    from faktura.api_nokler n
    join faktura.organisasjoner o on o.id = n.org_id
   where n.id = faktura.api_nokkel() and n.trukket_at is null and o.slettet_at is null
$$;

revoke all on function faktura.api_nokkel() from public;
revoke all on function faktura.nokkel_org() from public;
grant execute on function faktura.api_nokkel() to faktura_app;
grant execute on function faktura.nokkel_org() to faktura_app;

-- Som i 0111, og nøklene.
create or replace function faktura.kan(_org uuid, _handling text) returns boolean
language plpgsql stable security definer set search_path = '' as $$
declare
  r text;
  m text[];
  k text;
  p boolean;
begin
  if faktura.er_system() then return true; end if;
  -- Et annet system: bare faktureringen, i sin egen organisasjon. (Innstillingen leses rett her og
  -- ikke med api_nokkel(): funksjonen kjøres for hver rad i listene.)
  if coalesce(current_setting('app.api_nokkel', true), '') <> '' then
    return coalesce(_handling in ('les', 'skriv', 'utsted', 'bokfor') and _org = faktura.nokkel_org(), false);
  end if;
  if faktura.bruker_id() is null or _org is null then return false; end if;
  r := faktura.rolle(_org);
  if r is null then return false; end if;
  if r = 'tilpasset' then
    m := coalesce(faktura.rollemoduler(_org), '{}');
    k := coalesce(current_setting('app.modul', true), '');
    -- Personaldataene: Lønn i lønnsrutene, ellers Personal.
    p := case when k = 'lonn' then 'lonn' = any (m) else 'personal' = any (m) end;
    return case _handling
      when 'les'          then 'faktura' = any (m) or 'regnskap' = any (m) or (k = 'lonn' and 'lonn' = any (m))
      when 'skriv'        then 'faktura' = any (m)
      when 'utsted'       then 'faktura' = any (m)
      when 'bokfor'       then 'faktura' = any (m) or 'regnskap' = any (m)
      when 'regnskap'     then 'regnskap' = any (m)
      when 'personal'     then p
      when 'personal_les' then p or (k = 'regnskap' and 'regnskap' = any (m))
      when 'plan'         then p or faktura.min_ansatt(_org) is not null
      when 'medlem'       then true
      else false  -- admin og eier
    end;
  end if;
  return case _handling
    when 'les'          then r <> 'ansatt'
    when 'skriv'        then r in ('eier', 'admin', 'fakturerer')
    when 'utsted'       then r in ('eier', 'admin', 'fakturerer')
    when 'bokfor'       then r in ('eier', 'admin', 'fakturerer', 'regnskap')
    when 'admin'        then r in ('eier', 'admin')
    when 'eier'         then r = 'eier'
    when 'personal'     then r in ('eier', 'admin')
    when 'personal_les' then r in ('eier', 'admin', 'regnskap')
    when 'regnskap'     then r in ('eier', 'admin', 'regnskap')
    when 'plan'         then r in ('eier', 'admin', 'regnskap') or faktura.min_ansatt(_org) is not null
    when 'medlem'       then true
    else false
  end;
end $$;

-- Nøkkelen leser sin egen organisasjon (navnet, kontonummeret og fakturaoppsettet). Den er ikke
-- medlem, så beskjedene, tavlen og sjekklistene er stengt for den.
alter policy organisasjoner_les on faktura.organisasjoner
  using (faktura.kan(id, 'medlem') or id = faktura.nokkel_org());

-- ---------------------------------------------------------------------------
-- Revisjonsloggen: hvilken nøkkel som gjorde endringen
-- ---------------------------------------------------------------------------

-- Uten fremmednøkkel: loggen skal ikke hindre at noe slettes.
alter table faktura.revisjonslogg add column api_nokkel uuid;

-- Som i 0068, med nøkkelen. Hashen av en nøkkel hører heller ikke hjemme i loggen.
create or replace function faktura.revider() returns trigger
language plpgsql security definer set search_path = '' as $$
declare
  ny jsonb := case when tg_op <> 'DELETE' then to_jsonb(new) end;
  gammel jsonb := case when tg_op <> 'INSERT' then to_jsonb(old) end;
  rad jsonb := coalesce(ny, gammel);
  endring jsonb;
begin
  if tg_op = 'UPDATE' then
    select jsonb_object_agg(n.key, jsonb_build_object('fra', gammel -> n.key, 'til', n.value))
      into endring
      from jsonb_each(ny) n
     where n.value is distinct from gammel -> n.key and n.key not in ('oppdatert', 'ehf_sjekket', 'har_fnr', 'skattekort_hentet');
    if endring is null then return null; end if;
  else
    endring := rad - 'har_fnr';
  end if;
  if endring ? 'fnr_kryptert' then
    endring := (endring - 'fnr_kryptert') || case
      when tg_op = 'UPDATE' then jsonb_build_object('fodselsnummer', 'endret')
      when jsonb_typeof(endring -> 'fnr_kryptert') <> 'null' then jsonb_build_object('fodselsnummer', 'registrert')
      else '{}'::jsonb end;
  end if;
  insert into faktura.revisjonslogg (org_id, bruker_id, api_nokkel, handling, tabell, rad_id, endring)
  values (
    case when tg_table_name = 'organisasjoner' then (rad ->> 'id')::uuid else (rad ->> 'org_id')::uuid end,
    faktura.bruker_id(),
    faktura.api_nokkel(),
    tg_op,
    tg_table_name,
    case when rad ? 'id' then (rad ->> 'id')::uuid end,
    -- Krypterte hemmeligheter skal aldri havne i loggen.
    endring - 'hemmelighet_kryptert' - 'nokkel_hash'
  );
  return null;
end $$;

-- At nøkkelen er brukt (sist_brukt), logges ikke her.
create trigger api_nokler_revisjon after insert or delete or update of navn, trukket_at on faktura.api_nokler
  for each row execute function faktura.revider();

-- ---------------------------------------------------------------------------
-- Lage, trekke tilbake og bruke en nøkkel
-- ---------------------------------------------------------------------------

create function faktura.lag_api_nokkel(_org uuid, _navn text, _starter_med text, _hash bytea) returns uuid
language plpgsql security definer set search_path = '' as $$
declare
  _id uuid;
begin
  perform faktura.krev(_org, 'admin');
  if not faktura.har_funksjon(_org, 'faktura') then
    raise exception 'Faktura er ikke slått på for organisasjonen' using errcode = 'FA403';
  end if;
  -- Låser organisasjonen, så to samtidige ikke kommer over grensen sammen.
  perform 1 from faktura.organisasjoner where id = _org for update;
  if (select count(*) from faktura.api_nokler where org_id = _org and trukket_at is null) >= 10 then
    raise exception 'Organisasjonen har allerede 10 nøkler i bruk. Trekk tilbake en av dem først.' using errcode = 'FA409';
  end if;
  insert into faktura.api_nokler (org_id, navn, starter_med, nokkel_hash, opprettet_av)
  values (_org, btrim(_navn), _starter_med, _hash, faktura.bruker_id())
  returning id into _id;
  return _id;
end $$;

-- Trygg å kalle flere ganger. Raden blir stående, så loggen kan vise hvilken nøkkel som ble brukt.
create function faktura.trekk_api_nokkel(_org uuid, _id uuid) returns void
language plpgsql security definer set search_path = '' as $$
begin
  perform faktura.krev(_org, 'admin');
  update faktura.api_nokler set trukket_at = now(), trukket_av = faktura.bruker_id()
   where id = _id and org_id = _org and trukket_at is null;
  if not found and not exists (select 1 from faktura.api_nokler where id = _id and org_id = _org) then
    raise exception 'Fant ikke nøkkelen' using errcode = 'FA404';
  end if;
end $$;

-- API-et slår opp nøkkelen i forespørselen (hashen av den). Ingen rad: nøkkelen finnes ikke, er
-- trukket tilbake, eller organisasjonen er stengt.
create function faktura.bruk_api_nokkel(_hash bytea) returns table (nokkel_id uuid, org_id uuid, navn text, har_faktura boolean)
language plpgsql security definer set search_path = '' as $$
begin
  update faktura.api_nokler n set sist_brukt = now()
   where n.nokkel_hash = _hash and n.trukket_at is null
     and (n.sist_brukt is null or n.sist_brukt < now() - interval '1 minute');
  return query
    select n.id, n.org_id, n.navn, faktura.har_funksjon(n.org_id, 'faktura')
      from faktura.api_nokler n
      join faktura.organisasjoner o on o.id = n.org_id
     where n.nokkel_hash = _hash and n.trukket_at is null and o.slettet_at is null;
end $$;

revoke all on function faktura.lag_api_nokkel(uuid, text, text, bytea) from public;
revoke all on function faktura.trekk_api_nokkel(uuid, uuid) from public;
revoke all on function faktura.bruk_api_nokkel(bytea) from public;
grant execute on function faktura.lag_api_nokkel(uuid, text, text, bytea) to faktura_app;
grant execute on function faktura.trekk_api_nokkel(uuid, uuid) to faktura_app;
grant execute on function faktura.bruk_api_nokkel(bytea) to faktura_app;

-- ---------------------------------------------------------------------------
-- ID-en i det andre systemet
-- ---------------------------------------------------------------------------

-- Samme ID to ganger er samme kunde og samme faktura: et nytt forsøk etter et brudd på linjen lager
-- ikke en faktura til.
alter table faktura.kunder add column ekstern_id text
  constraint kunder_ekstern_id_check check (char_length(ekstern_id) between 1 and 100);
alter table faktura.fakturaer add column ekstern_id text
  constraint fakturaer_ekstern_id_check check (char_length(ekstern_id) between 1 and 100);
create unique index kunder_ekstern_id_idx on faktura.kunder (org_id, ekstern_id) where ekstern_id is not null;
create unique index fakturaer_ekstern_id_idx on faktura.fakturaer (org_id, ekstern_id) where ekstern_id is not null;
grant insert (ekstern_id), update (ekstern_id) on faktura.kunder to faktura_app;
grant insert (ekstern_id) on faktura.fakturaer to faktura_app;

-- Låser organisasjonen til nøkkelen før kunden og fakturaen skrives. Utstedelsen låser den uansett
-- (nummerserien). Har to samtidige fakturaer da hver sin svake lås fra fremmednøklene, venter de på
-- hverandre, og databasen avbryter den ene.
create function faktura.las_nokkel_org() returns void
language plpgsql security definer set search_path = '' as $$
begin
  perform 1 from faktura.organisasjoner where id = faktura.nokkel_org() for update;
end $$;
revoke all on function faktura.las_nokkel_org() from public;
grant execute on function faktura.las_nokkel_org() to faktura_app;

-- Kreditnota med ID-en fra det andre systemet: hele det som gjenstår på fakturaen.
create function faktura.krediter_ekstern(_id uuid, _ekstern_id text) returns faktura.fakturaer
language plpgsql security definer set search_path = '' as $$
declare
  kn faktura.fakturaer;
begin
  -- Fakturaen låses før organisasjonen, som når betalingene registreres.
  perform 1 from faktura.fakturaer where id = _id for update;
  perform faktura.las_nokkel_org();
  kn := faktura.krediter(_id);  -- sjekker tilgangen
  update faktura.fakturaer set ekstern_id = _ekstern_id where id = kn.id returning * into kn;
  return kn;
end $$;
revoke all on function faktura.krediter_ekstern(uuid, text) from public;
grant execute on function faktura.krediter_ekstern(uuid, text) to faktura_app;

-- Refusjon med kilde og referanse, som betalingene (0002): samme referanse to ganger er samme refusjon.
drop function faktura.registrer_refusjon(uuid, numeric, date, text);
create function faktura.registrer_refusjon(_id uuid, _belop numeric, _dato date, _notat text default null,
                                           _kilde text default 'manuell', _ekstern_ref text default null)
returns faktura.fakturaer language plpgsql security definer set search_path = '' as $$
declare
  f faktura.fakturaer;
  betalt numeric(14,2);
begin
  select * into f from faktura.fakturaer where id = _id for update;
  if not found then raise exception 'Fant ikke fakturaen' using errcode = 'FA404'; end if;
  perform faktura.krev(f.org_id, 'bokfor');

  if _ekstern_ref is not null and exists (
       select 1 from faktura.betalinger
        where org_id = f.org_id and kilde = _kilde and ekstern_ref = _ekstern_ref) then
    return f;
  end if;

  if f.type <> 'faktura' or f.status = 'utkast' then
    raise exception 'Refusjon kan bare registreres på en utstedt faktura' using errcode = 'FA409';
  end if;
  if _belop is null or _belop <= 0 then
    raise exception 'Beløpet må være over 0' using errcode = 'FA400';
  end if;
  if _dato is null or _dato > faktura.i_dag() then
    raise exception 'Refusjonsdatoen kan ikke være fram i tid' using errcode = 'FA400';
  end if;

  select coalesce(sum(belop), 0) into betalt
    from faktura.betalinger where faktura_id = _id and type = 'betaling';
  if round(_belop, 2) > betalt - f.refusjon_belop then
    raise exception 'Kan ikke refundere mer enn % kr', betalt - f.refusjon_belop using errcode = 'FA400';
  end if;

  insert into faktura.betalinger (org_id, faktura_id, type, belop, betalt_dato, notat, kilde, ekstern_ref, registrert_av)
  values (f.org_id, _id, 'refusjon', -round(_belop, 2), _dato, _notat, _kilde, _ekstern_ref, faktura.bruker_id());

  update faktura.fakturaer set refusjon_belop = refusjon_belop + round(_belop, 2)
   where id = _id
  returning * into f;
  return f;
end $$;
revoke all on function faktura.registrer_refusjon(uuid, numeric, date, text, text, text) from public;
grant execute on function faktura.registrer_refusjon(uuid, numeric, date, text, text, text) to faktura_app;
