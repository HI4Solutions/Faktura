-- 0150_innkommende_kreditering.sql
-- Kreditnotaene under Fakturaer → Innkommende kobles til fakturaene de krediterer, så en faktura som
-- er kreditert, ikke står som ubetalt (innkommendeRuter.ts, docs/ehf.md «Kreditnotaer»).
--
-- Når en kreditnota kommer inn, kobles den av seg selv til fakturaen den viser til (BillingReference
-- i EHF-fila, lagret i krediterer): samme leverandør, samme valuta og samme fakturanummer. Kommer
-- kreditnotaen før fakturaen, kobles den når fakturaen kommer. Er hele fakturaen kreditert, er den
-- kreditert og ikke ubetalt lenger; er en del kreditert, står resten igjen å betale. Viser
-- kreditnotaen til flere fakturaer, fordeles den på dem i rekkefølgen den viser til dem.
--
-- Treffer det ikke (kreditnotaen viser ikke til fakturaen, eller viser feil), kobler de som kan
-- registrere betalinger, kreditnotaen til fakturaen selv, eller fjerner en kobling som er feil. Da
-- kobles ikke den kreditnotaen av seg selv igjen. Kreditnotaene som kom før denne migreringen, kobles
-- nederst.

alter table faktura.innkommende_fakturaer add column kobling_endret boolean not null default false;
comment on column faktura.innkommende_fakturaer.kobling_endret is
  'Kreditnota: koblingene er endret for hånd, så den kobles ikke av seg selv lenger';

-- Hvor mye av kreditnotaen som krediterer hver faktura.
create table faktura.innkommende_krediteringer (
  id uuid primary key default gen_random_uuid(),
  org_id uuid not null references faktura.organisasjoner(id) on delete cascade,
  kreditnota_id uuid not null references faktura.innkommende_fakturaer(id) on delete cascade,
  faktura_id uuid not null references faktura.innkommende_fakturaer(id) on delete cascade,
  belop numeric(14,2) not null check (belop > 0),
  automatisk boolean not null default false,  -- koblet av seg selv (ellers for hånd, av opprettet_av)
  opprettet timestamptz not null default now(),
  opprettet_av uuid references faktura.brukere(id) on delete set null,
  unique (kreditnota_id, faktura_id),
  check (kreditnota_id <> faktura_id)
);
create index innkommende_krediteringer_faktura_idx on faktura.innkommende_krediteringer (faktura_id);

alter table faktura.innkommende_krediteringer enable row level security;
create policy innkommende_krediteringer_les on faktura.innkommende_krediteringer for select using (faktura.kan(org_id, 'les'));
create policy innkommende_krediteringer_system on faktura.innkommende_krediteringer for select using (faktura.er_system());
grant select on faktura.innkommende_krediteringer to faktura_app, faktura_system;

-- Revisjonsloggen viser hvem som koblet og fjernet (uten bruker: koblet av seg selv).
create trigger innkommende_krediteringer_revisjon after insert or update or delete on faktura.innkommende_krediteringer
  for each row execute function faktura.revider();

-- Kan kreditnotaen kreditere fakturaen? Samme organisasjon og valuta, og samme leverandør: samme
-- organisasjonsnummer når begge har det, ellers samme Peppol-adresse, ellers samme navn.
create function faktura.innkommende_kan_kobles(_k faktura.innkommende_fakturaer, _f faktura.innkommende_fakturaer) returns boolean
language sql immutable set search_path = '' as $$
  select _k.type = 'kreditnota' and _f.type = 'faktura' and _k.org_id = _f.org_id and _k.valuta = _f.valuta
     and coalesce(_k.leverandor_orgnr = _f.leverandor_orgnr, _k.avsender = _f.avsender,
                  lower(btrim(_k.leverandor)) = lower(btrim(_f.leverandor)), false);
$$;
revoke execute on function faktura.innkommende_kan_kobles(faktura.innkommende_fakturaer, faktura.innkommende_fakturaer) from public;
grant execute on function faktura.innkommende_kan_kobles(faktura.innkommende_fakturaer, faktura.innkommende_fakturaer) to faktura_app, faktura_system;

-- Fakturanummeret slik det sammenlignes: uten mellomrom, og store og små bokstaver likt.
create function faktura.innkommende_nr(_nr text) returns text
language sql immutable set search_path = '' as $$
  select nullif(lower(regexp_replace(coalesce(_nr, ''), '\s+', '', 'g')), '');
$$;

-- Det som ikke er kreditert av fakturaen, og det som ikke er koblet av kreditnotaen (en kreditnota
-- med negativt beløp krediterer like fullt). Brukerne ser bare koblingene i sine egne organisasjoner.
create function faktura.innkommende_apen(_f faktura.innkommende_fakturaer) returns numeric
language sql stable set search_path = '' as $$
  select _f.belop - coalesce((select sum(k.belop) from faktura.innkommende_krediteringer k where k.faktura_id = _f.id), 0);
$$;
create function faktura.innkommende_ukoblet(_k faktura.innkommende_fakturaer) returns numeric
language sql stable set search_path = '' as $$
  select abs(_k.belop) - coalesce((select sum(x.belop) from faktura.innkommende_krediteringer x where x.kreditnota_id = _k.id), 0);
$$;
revoke execute on function faktura.innkommende_nr(text), faktura.innkommende_apen(faktura.innkommende_fakturaer),
  faktura.innkommende_ukoblet(faktura.innkommende_fakturaer) from public;
grant execute on function faktura.innkommende_nr(text), faktura.innkommende_apen(faktura.innkommende_fakturaer),
  faktura.innkommende_ukoblet(faktura.innkommende_fakturaer) to faktura_app, faktura_system;

-- Kobler en kreditnota eller faktura som nettopp har kommet inn (triggeren under). Kreditnotaen:
-- til fakturaene den viser til, i den rekkefølgen, så langt den rekker. Fakturaen: med kreditnotaene
-- som viser til den og ikke er koblet helt, den eldste først. Den samme fakturaen to ganger (sendt
-- på nytt): den som ikke er betalt, ellers den eldste. Gjør ingenting med kreditnotaer som er koblet
-- for hånd, og ingenting to ganger.
create function faktura.innkommende_koble_auto(_id uuid) returns void
language plpgsql security definer set search_path = '' as $$
declare
  r faktura.innkommende_fakturaer;
  m record;
  _ref text;
  _rest numeric;
  _b numeric;
begin
  select * into r from faktura.innkommende_fakturaer where id = _id;
  if r.id is null then return; end if;
  perform pg_advisory_xact_lock(hashtextextended('innkommende_kreditering:' || r.org_id::text, 0));

  if r.type = 'kreditnota' then
    if r.kobling_endret or r.krediterer is null then return; end if;
    _rest := faktura.innkommende_ukoblet(r);
    foreach _ref in array regexp_split_to_array(r.krediterer, '\s*,\s*') loop
      exit when _rest <= 0;
      continue when faktura.innkommende_nr(_ref) is null;
      select f.id, faktura.innkommende_apen(f) as apen into m
        from faktura.innkommende_fakturaer f
       where f.org_id = r.org_id and f.type = 'faktura' and faktura.innkommende_nr(f.fakturanummer) = faktura.innkommende_nr(_ref)
         and faktura.innkommende_kan_kobles(r, f) and faktura.innkommende_apen(f) > 0
         and not exists (select 1 from faktura.innkommende_krediteringer x where x.kreditnota_id = r.id and x.faktura_id = f.id)
       order by f.betalt is null desc, f.mottatt, f.id
       limit 1;
      continue when not found;
      _b := least(_rest, m.apen);
      insert into faktura.innkommende_krediteringer (org_id, kreditnota_id, faktura_id, belop, automatisk)
      values (r.org_id, r.id, m.id, _b, true);
      _rest := _rest - _b;
    end loop;

  elsif r.type = 'faktura' then
    if faktura.innkommende_nr(r.fakturanummer) is null then return; end if;
    _rest := faktura.innkommende_apen(r);
    for m in
      select k.id, faktura.innkommende_ukoblet(k) as ukoblet
        from faktura.innkommende_fakturaer k
       where k.org_id = r.org_id and k.type = 'kreditnota' and not k.kobling_endret and k.krediterer is not null
         and faktura.innkommende_kan_kobles(k, r) and faktura.innkommende_ukoblet(k) > 0
         and faktura.innkommende_nr(r.fakturanummer) in (select faktura.innkommende_nr(x) from regexp_split_to_table(k.krediterer, '\s*,\s*') x)
         and not exists (select 1 from faktura.innkommende_krediteringer x where x.kreditnota_id = k.id and x.faktura_id = r.id)
       order by k.mottatt, k.id
    loop
      exit when _rest <= 0;
      _b := least(_rest, m.ukoblet);
      insert into faktura.innkommende_krediteringer (org_id, kreditnota_id, faktura_id, belop, automatisk)
      values (r.org_id, m.id, r.id, _b, true);
      _rest := _rest - _b;
    end loop;
  end if;
end $$;
revoke execute on function faktura.innkommende_koble_auto(uuid) from public;

create function faktura.innkommende_koble_ny() returns trigger
language plpgsql security definer set search_path = '' as $$
begin
  perform faktura.innkommende_koble_auto(new.id);
  return null;
end $$;
create trigger innkommende_fakturaer_koble after insert on faktura.innkommende_fakturaer
  for each row execute function faktura.innkommende_koble_ny();

-- Koble for hånd: en kreditnota og en faktura (i hvilken som helst rekkefølge), med beløpet (uten:
-- så mye som går, det minste av det som ikke er koblet av kreditnotaen og ikke kreditert av
-- fakturaen). De som kan registrere betalinger. Gir beløpet.
create function faktura.innkommende_koble(_id uuid, _med uuid, _belop numeric default null) returns numeric
language plpgsql security definer set search_path = '' as $$
declare
  a faktura.innkommende_fakturaer;
  b faktura.innkommende_fakturaer;
  k faktura.innkommende_fakturaer;
  f faktura.innkommende_fakturaer;
  _maks numeric;
  _b numeric;
begin
  select * into a from faktura.innkommende_fakturaer where id = _id;
  select * into b from faktura.innkommende_fakturaer where id = _med;
  if a.id is null or b.id is null or a.org_id <> b.org_id or not faktura.kan(a.org_id, 'les') then
    raise exception 'Fant ikke fakturaen' using errcode = 'FA404';
  end if;
  if not faktura.kan(a.org_id, 'bokfor') then
    raise exception 'Ingen tilgang' using errcode = 'FA403';
  end if;
  if a.type = b.type then
    raise exception 'En kreditnota kobles til en faktura' using errcode = 'FA400';
  end if;
  if a.type = 'kreditnota' then k := a; f := b; else k := b; f := a; end if;
  if not faktura.innkommende_kan_kobles(k, f) then
    raise exception 'Kreditnotaen og fakturaen er ikke fra samme leverandør, eller har ulik valuta' using errcode = 'FA400';
  end if;
  perform pg_advisory_xact_lock(hashtextextended('innkommende_kreditering:' || k.org_id::text, 0));
  if exists (select 1 from faktura.innkommende_krediteringer x where x.kreditnota_id = k.id and x.faktura_id = f.id) then
    raise exception 'Kreditnotaen er allerede koblet til fakturaen' using errcode = 'FA409';
  end if;
  if faktura.innkommende_ukoblet(k) <= 0 then
    raise exception 'Hele kreditnotaen er allerede koblet til fakturaer' using errcode = 'FA409';
  end if;
  if faktura.innkommende_apen(f) <= 0 then
    raise exception 'Fakturaen er allerede kreditert i sin helhet' using errcode = 'FA409';
  end if;
  _maks := least(faktura.innkommende_ukoblet(k), faktura.innkommende_apen(f));
  _b := coalesce(round(_belop, 2), _maks);
  if _b <= 0 or _b > _maks then
    raise exception 'Beløpet må være over 0 og høyst %', replace(to_char(_maks, 'FM999999999990.00'), '.', ',') using errcode = 'FA400';
  end if;
  insert into faktura.innkommende_krediteringer (org_id, kreditnota_id, faktura_id, belop, automatisk, opprettet_av)
  values (k.org_id, k.id, f.id, _b, false, faktura.bruker_id());
  update faktura.innkommende_fakturaer set kobling_endret = true where id = k.id;
  return _b;
end $$;
revoke execute on function faktura.innkommende_koble(uuid, uuid, numeric) from public;
grant execute on function faktura.innkommende_koble(uuid, uuid, numeric) to faktura_app;

-- Fjern en kobling som er feil (i hvilken som helst rekkefølge). De som kan registrere betalinger.
create function faktura.innkommende_fjern_kobling(_id uuid, _med uuid) returns void
language plpgsql security definer set search_path = '' as $$
declare
  _org uuid;
  _k uuid;
begin
  select org_id into _org from faktura.innkommende_fakturaer where id = _id;
  if _org is null or not faktura.kan(_org, 'les') then
    raise exception 'Fant ikke fakturaen' using errcode = 'FA404';
  end if;
  if not faktura.kan(_org, 'bokfor') then
    raise exception 'Ingen tilgang' using errcode = 'FA403';
  end if;
  perform pg_advisory_xact_lock(hashtextextended('innkommende_kreditering:' || _org::text, 0));
  delete from faktura.innkommende_krediteringer
   where org_id = _org and ((kreditnota_id = _id and faktura_id = _med) or (kreditnota_id = _med and faktura_id = _id))
  returning kreditnota_id into _k;
  if _k is null then
    raise exception 'Fant ikke koblingen' using errcode = 'FA404';
  end if;
  update faktura.innkommende_fakturaer set kobling_endret = true where id = _k;
end $$;
revoke execute on function faktura.innkommende_fjern_kobling(uuid, uuid) from public;
grant execute on function faktura.innkommende_fjern_kobling(uuid, uuid) to faktura_app;

-- Kreditnotaene som kom før denne migreringen.
do $$
declare
  r record;
begin
  for r in select id from faktura.innkommende_fakturaer where type = 'kreditnota' order by org_id, mottatt, id loop
    perform faktura.innkommende_koble_auto(r.id);
  end loop;
end $$;
