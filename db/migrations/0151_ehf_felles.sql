-- 0151_ehf_felles.sql
-- Felles EHF-konto (server/src/ehfFelles.ts, docs/ehf.md): organisasjonene kan sende og ta imot EHF
-- gjennom MedInnova AS' konto hos Recommand i stedet for å lage en egen. Hver organisasjon blir et
-- eget selskap på kontoen, med sitt eget org.nr. Daglig leder, styreleder eller en annen som kan
-- signere for organisasjonen (etter Enhetsregisteret) tar ID-sjekken hos Recommand én gang, som
-- Peppol-reglene krever. Deretter sender og tar workeren imot med plattformens nøkkel.
--
-- Koblingen står i faktura.integrasjoner (type peppol) som før, med konfig.konto = 'felles' og uten
-- egen hemmelighet. konfig.felles_status er registrerer (workeren melder organisasjonen inn),
-- id_sjekk (venter på ID-sjekken), klar eller feil (konfig.felles_feil).
--
-- Plattformens nøkkel står i faktura.ehf_felles, kryptert med Cloud KMS: API-et kan bare kryptere,
-- og bare workeren kan lese den. Hver EHF som sendes eller tas imot gjennom den felles kontoen,
-- telles i faktura.ehf_felles_bruk, med kvoten i måneden og prisen over kvoten. Tabellene er
-- stengt: alt går gjennom funksjonene under.

create table faktura.ehf_felles (
  id boolean primary key default true check (id),
  nokkel_id text,                         -- nøkkel-ID-en hos Recommand (ikke hemmelig)
  nokkel_kryptert bytea,                  -- hemmeligheten, kryptert med Cloud KMS
  lagt_inn timestamptz,
  lagt_inn_av uuid references faktura.brukere (id) on delete set null,
  kvote int not null default 50 check (kvote >= 0),                                -- EHF i måneden uten tillegg, sendt og mottatt til sammen
  pris_over_kvote numeric(10, 2) not null default 3 check (pris_over_kvote >= 0), -- kroner per EHF over kvoten
  siste_feil text,                        -- fra workeren når Recommand ikke godtar nøkkelen
  siste_feil_tid timestamptz,
  constraint ehf_felles_nokkel check ((nokkel_kryptert is null) = (lagt_inn is null) and (nokkel_id is null) = (lagt_inn is null))
);
alter table faktura.ehf_felles enable row level security;
revoke all on faktura.ehf_felles from public, faktura_app, faktura_system;
insert into faktura.ehf_felles default values;

-- Én rad per dokument hos Recommand, så et dokument telles én gang selv om oppgaven kjøres på nytt.
create table faktura.ehf_felles_bruk (
  dokument_id text primary key,
  org_id uuid not null references faktura.organisasjoner (id) on delete cascade,
  retning text not null check (retning in ('ut', 'inn')),
  tid timestamptz not null default now()
);
create index ehf_felles_bruk_org on faktura.ehf_felles_bruk (org_id, tid);
alter table faktura.ehf_felles_bruk enable row level security;
revoke all on faktura.ehf_felles_bruk from public, faktura_app, faktura_system;

-- Et org.nr. kan bare brukes av én organisasjon på den felles kontoen, og et selskap hos Recommand
-- hører til én organisasjon: ellers ville flere fått fakturaene til selskapet.
create unique index integrasjoner_ehf_felles_orgnr on faktura.integrasjoner ((konfig ->> 'orgnr'))
  where type = 'peppol' and konfig ->> 'konto' = 'felles';
create unique index integrasjoner_ehf_felles_selskap on faktura.integrasjoner ((konfig ->> 'selskap_id'))
  where type = 'peppol' and konfig ->> 'konto' = 'felles';

-- Kan organisasjonene velge den felles kontoen (er nøkkelen lagt inn)?
create function faktura.ehf_felles_tilgjengelig() returns boolean
language sql stable security definer set search_path = '' as $$
  select exists (select 1 from faktura.ehf_felles where lagt_inn is not null);
$$;

-- Plattformadministratoren: alt unntatt hemmeligheten, organisasjonene på kontoen og bruken per
-- organisasjon og måned (de siste _maaneder månedene, med dagens kvote og pris).
create function faktura.admin_ehf_felles(_maaneder int default 6) returns jsonb
language plpgsql stable security definer set search_path = '' as $$
declare
  _fra timestamptz := (date_trunc('month', now() at time zone 'Europe/Oslo')
                       - make_interval(months => least(greatest(coalesce(_maaneder, 6), 1), 36) - 1)) at time zone 'Europe/Oslo';
begin
  if not faktura.er_betrodd() then raise exception 'Ingen tilgang' using errcode = 'FA403'; end if;
  return (
    select jsonb_build_object(
      'nokkel', case when e.lagt_inn is null then null else jsonb_build_object(
        'nokkel_id', e.nokkel_id, 'lagt_inn', e.lagt_inn, 'lagt_inn_av', b.navn) end,
      'kvote', e.kvote,
      'pris_over_kvote', e.pris_over_kvote,
      'siste_feil', e.siste_feil,
      'siste_feil_tid', e.siste_feil_tid,
      'organisasjoner', coalesce((
        select jsonb_agg(jsonb_build_object(
                 'org_id', o.id, 'navn', o.navn, 'orgnr', i.konfig ->> 'orgnr',
                 'status', coalesce(i.konfig ->> 'felles_status', 'registrerer'),
                 'feil', i.konfig ->> 'felles_feil',
                 'sender', coalesce((i.konfig ->> 'sender')::boolean, true),
                 'mottak', coalesce((i.konfig ->> 'mottak')::boolean, false),
                 'valgt', i.konfig ->> 'felles_fra')
               order by o.navn)
          from faktura.integrasjoner i
          join faktura.organisasjoner o on o.id = i.org_id
         where i.type = 'peppol' and i.konfig ->> 'konto' = 'felles'), '[]'::jsonb),
      'bruk', coalesce((
        select jsonb_agg(jsonb_build_object(
                 'maaned', to_char(x.maaned, 'YYYY-MM'), 'org_id', x.org_id, 'navn', o.navn,
                 'ut', x.ut, 'inn', x.inn,
                 'over_kvote', greatest(x.ut + x.inn - e.kvote, 0),
                 'belop', greatest(x.ut + x.inn - e.kvote, 0) * e.pris_over_kvote)
               order by x.maaned desc, o.navn)
          from (select date_trunc('month', u.tid at time zone 'Europe/Oslo') as maaned, u.org_id,
                       count(*) filter (where u.retning = 'ut') as ut,
                       count(*) filter (where u.retning = 'inn') as inn
                  from faktura.ehf_felles_bruk u
                 where u.tid >= _fra
                 group by 1, 2) x
          join faktura.organisasjoner o on o.id = x.org_id), '[]'::jsonb))
    from faktura.ehf_felles e
    left join faktura.brukere b on b.id = e.lagt_inn_av);
end $$;

-- API-et lagrer nøkkelen (kryptert) når Recommand har godtatt den.
-- Organisasjonene som fikk feil fordi Recommand ikke godtok den forrige nøkkelen
-- (konfig.felles_feil_nokkel), settes tilbake til «registrerer» og returneres, så API-et kan melde
-- dem inn på nytt.
create function faktura.sett_ehf_felles_nokkel(_nokkel_id text, _kryptert bytea) returns setof uuid
language plpgsql security definer set search_path = '' as $$
begin
  if not faktura.er_betrodd() then raise exception 'Ingen tilgang' using errcode = 'FA403'; end if;
  if coalesce(trim(_nokkel_id), '') = '' or _kryptert is null then raise exception 'Nøkkelen mangler' using errcode = 'FA400'; end if;
  update faktura.ehf_felles
     set nokkel_id = trim(_nokkel_id), nokkel_kryptert = _kryptert, lagt_inn = now(), lagt_inn_av = faktura.bruker_id(),
         siste_feil = null, siste_feil_tid = null;
  return query
    update faktura.integrasjoner i
       set konfig = i.konfig || '{"felles_status": "registrerer", "felles_feil": null, "felles_feil_nokkel": null}'::jsonb
     where i.type = 'peppol' and i.status = 'aktiv' and i.konfig ->> 'konto' = 'felles'
       and i.konfig ->> 'felles_status' = 'feil' and i.konfig ->> 'felles_feil_nokkel' = 'true'
    returning i.org_id;
end $$;

-- Uten nøkkel sender organisasjonene på den felles kontoen fakturaene på e-post, og tar ikke imot.
create function faktura.fjern_ehf_felles_nokkel() returns void
language plpgsql security definer set search_path = '' as $$
begin
  if not faktura.er_betrodd() then raise exception 'Ingen tilgang' using errcode = 'FA403'; end if;
  update faktura.ehf_felles
     set nokkel_id = null, nokkel_kryptert = null, lagt_inn = null, lagt_inn_av = null, siste_feil = null, siste_feil_tid = null;
end $$;

-- Kvoten (EHF i måneden uten tillegg) og prisen per EHF over den.
create function faktura.sett_ehf_felles_pris(_kvote int, _pris numeric) returns void
language plpgsql security definer set search_path = '' as $$
begin
  if not faktura.er_betrodd() then raise exception 'Ingen tilgang' using errcode = 'FA403'; end if;
  if _kvote is null or _kvote < 0 or _kvote > 100000 then
    raise exception 'Kvoten må være mellom 0 og 100 000 EHF i måneden' using errcode = 'FA400';
  end if;
  if _pris is null or _pris < 0 or _pris > 1000 then
    raise exception 'Prisen må være mellom 0 og 1 000 kr per EHF' using errcode = 'FA400';
  end if;
  update faktura.ehf_felles set kvote = _kvote, pris_over_kvote = round(_pris, 2);
end $$;

-- Workeren: nøkkelen.
create function faktura.ehf_felles_for_worker(out nokkel_id text, out nokkel_kryptert bytea)
language plpgsql stable security definer set search_path = '' as $$
begin
  if not faktura.er_system() then raise exception 'Ingen tilgang' using errcode = 'FA403'; end if;
  select e.nokkel_id, e.nokkel_kryptert into nokkel_id, nokkel_kryptert from faktura.ehf_felles e;
end $$;

-- Workeren: Recommand godtok ikke nøkkelen (eller null: den virker igjen).
create function faktura.ehf_felles_feil(_feil text) returns void
language plpgsql security definer set search_path = '' as $$
begin
  if not faktura.er_system() then raise exception 'Ingen tilgang' using errcode = 'FA403'; end if;
  update faktura.ehf_felles
     set siste_feil = _feil, siste_feil_tid = case when _feil is null then null else now() end
   where lagt_inn is not null;
end $$;

-- Workeren: en EHF sendt (ut) eller tatt imot (inn) gjennom den felles kontoen.
create function faktura.registrer_ehf_felles_bruk(_org uuid, _dokument_id text, _retning text) returns void
language plpgsql security definer set search_path = '' as $$
begin
  if not faktura.er_system() then raise exception 'Ingen tilgang' using errcode = 'FA403'; end if;
  insert into faktura.ehf_felles_bruk (dokument_id, org_id, retning) values (_dokument_id, _org, _retning)
  on conflict (dokument_id) do nothing;
end $$;

-- Organisasjonens bruk denne måneden (vist under Innstillinger → EHF), med kvoten og prisen.
create function faktura.ehf_bruk_maaned(_org uuid) returns jsonb
language plpgsql stable security definer set search_path = '' as $$
declare
  _start timestamptz := date_trunc('month', now() at time zone 'Europe/Oslo') at time zone 'Europe/Oslo';
begin
  if not faktura.kan(_org, 'les') then raise exception 'Ingen tilgang' using errcode = 'FA403'; end if;
  return (
    select jsonb_build_object(
      'maaned', to_char(now() at time zone 'Europe/Oslo', 'YYYY-MM'),
      'ut', (select count(*) from faktura.ehf_felles_bruk u where u.org_id = _org and u.retning = 'ut' and u.tid >= _start),
      'inn', (select count(*) from faktura.ehf_felles_bruk u where u.org_id = _org and u.retning = 'inn' and u.tid >= _start),
      'kvote', e.kvote,
      'pris_over_kvote', e.pris_over_kvote)
    from faktura.ehf_felles e);
end $$;

-- Hvert minutt (workeren): organisasjonene som venter på ID-sjekken, høyst hvert _mellomrom, og én
-- gang i døgnet når de har ventet i over en uke. To samtidige kjøringer tar ikke den samme.
create function faktura.planlegg_ehf_felles(_naa timestamptz, _mellomrom interval default interval '10 minutes') returns setof uuid
language plpgsql security definer set search_path = '' as $$
begin
  if not faktura.er_system() then raise exception 'Ingen tilgang' using errcode = 'FA403'; end if;
  return query
    update faktura.integrasjoner i
       set konfig = i.konfig || jsonb_build_object('felles_sjekket', _naa)
     where i.type = 'peppol' and i.status = 'aktiv'
       and i.konfig ->> 'konto' = 'felles' and i.konfig ->> 'felles_status' = 'id_sjekk'
       and (i.konfig ->> 'felles_sjekket' is null
            or (i.konfig ->> 'felles_sjekket')::timestamptz <= _naa - case
                 when (i.konfig ->> 'felles_fra')::timestamptz < _naa - interval '7 days' then interval '1 day'
                 else _mellomrom end)
    returning i.org_id;
end $$;

-- Mens Innstillinger → EHF er åpen og ID-sjekken venter: se etter hos Recommand høyst én gang i
-- minuttet. Sann: sjekken skal legges i kø nå.
create function faktura.bestill_ehf_felles_sjekk(_org uuid) returns boolean
language plpgsql security definer set search_path = '' as $$
begin
  if not faktura.kan(_org, 'les') then raise exception 'Ingen tilgang' using errcode = 'FA403'; end if;
  update faktura.integrasjoner i
     set konfig = i.konfig || jsonb_build_object('felles_sjekket', now())
   where i.org_id = _org and i.type = 'peppol' and i.status = 'aktiv'
     and i.konfig ->> 'konto' = 'felles' and i.konfig ->> 'felles_status' = 'id_sjekk'
     and (i.konfig ->> 'felles_sjekket' is null or (i.konfig ->> 'felles_sjekket')::timestamptz < now() - interval '1 minute');
  return found;
end $$;

revoke all on function faktura.ehf_felles_tilgjengelig(), faktura.admin_ehf_felles(int), faktura.sett_ehf_felles_nokkel(text, bytea),
  faktura.fjern_ehf_felles_nokkel(), faktura.sett_ehf_felles_pris(int, numeric), faktura.ehf_felles_for_worker(),
  faktura.ehf_felles_feil(text), faktura.registrer_ehf_felles_bruk(uuid, text, text), faktura.ehf_bruk_maaned(uuid),
  faktura.planlegg_ehf_felles(timestamptz, interval), faktura.bestill_ehf_felles_sjekk(uuid) from public;
grant execute on function faktura.ehf_felles_tilgjengelig(), faktura.admin_ehf_felles(int), faktura.sett_ehf_felles_nokkel(text, bytea),
  faktura.fjern_ehf_felles_nokkel(), faktura.sett_ehf_felles_pris(int, numeric), faktura.ehf_bruk_maaned(uuid),
  faktura.bestill_ehf_felles_sjekk(uuid) to faktura_app;
grant execute on function faktura.ehf_felles_tilgjengelig(), faktura.ehf_felles_for_worker(), faktura.ehf_felles_feil(text),
  faktura.registrer_ehf_felles_bruk(uuid, text, text), faktura.planlegg_ehf_felles(timestamptz, interval) to faktura_system;
