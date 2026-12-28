-- KI-tilkoblinger for flere organisasjoner (MCP, 0144_mcp.sql): på samtykkesiden krysser brukeren av for
-- de organisasjonene assistenten skal få tilgang til, eller alle, og godkjenner én tilkobling (ett
-- token) for dem. Organisasjonene står i oauth_tilkobling_organisasjoner. Eier og administrator i en
-- organisasjon ser de andres tilkoblinger til den og kan ta organisasjonen ut av en; tilkoblingen
-- virker videre i de andre organisasjonene, og er det ingen igjen, kobles den fra. Brukeren som koblet
-- til, kobler fra hele. Tilkoblingene som finnes, gjelder organisasjonen de ble godkjent for, som før.
-- Revisjonsloggen har en linje for hver organisasjon (lagt til og tatt ut), så den står i loggen til
-- hver av dem.

-- ---------------------------------------------------------------------------
-- Organisasjonene til tilkoblingene
-- ---------------------------------------------------------------------------

create table faktura.oauth_tilkobling_organisasjoner (
  tilkobling_id uuid not null references faktura.oauth_tilkoblinger (id) on delete cascade,
  org_id        uuid not null references faktura.organisasjoner (id) on delete cascade,
  opprettet     timestamptz not null default now(),
  fjernet_at    timestamptz, -- tatt ut av tilkoblingen, eller tilkoblingen er koblet fra
  fjernet_av    uuid references faktura.brukere (id) on delete set null,
  primary key (tilkobling_id, org_id)
);
create index oauth_tilkobling_organisasjoner_org_idx on faktura.oauth_tilkobling_organisasjoner (org_id);
alter table faktura.oauth_tilkobling_organisasjoner enable row level security;

-- Tilkoblingene som finnes, gjelder organisasjonen de ble godkjent for (de frakoblede også, for
-- innsynet).
insert into faktura.oauth_tilkobling_organisasjoner (tilkobling_id, org_id, opprettet, fjernet_at, fjernet_av)
select t.id, t.org_id, t.opprettet, t.trukket_at, t.trukket_av from faktura.oauth_tilkoblinger t;

-- Om den innloggede brukeren er eier eller administrator i en av organisasjonene tilkoblingen gjelder
-- eller har gjeldt: navnet på assistenten står i revisjonsloggen, også etter at organisasjonen er tatt
-- ut av tilkoblingen.
create function faktura.oauth_administrerer(_tilkobling uuid) returns boolean
language sql stable security definer set search_path = '' as $$
  select exists (select 1 from faktura.oauth_tilkobling_organisasjoner l
                  where l.tilkobling_id = _tilkobling and faktura.kan(l.org_id, 'admin'))
$$;

-- Tilkoblingen har ikke lenger én organisasjon (indeksen og tilgangen til kolonnen går med den).
drop policy oauth_tilkoblinger_les on faktura.oauth_tilkoblinger;
drop trigger oauth_tilkoblinger_revisjon on faktura.oauth_tilkoblinger;
alter table faktura.oauth_tilkoblinger drop column org_id;
-- Navnet på assistenten, for revisjonsloggen (de andre kolonnene leses med funksjonene under).
create policy oauth_tilkoblinger_les on faktura.oauth_tilkoblinger for select
  using (bruker_id = faktura.bruker_id() or faktura.oauth_administrerer(id));

-- Koden har organisasjonene brukeren krysset av for.
alter table faktura.oauth_koder add column org_ider uuid[];
update faktura.oauth_koder set org_ider = array[org_id];
alter table faktura.oauth_koder alter column org_ider set not null;
alter table faktura.oauth_koder add constraint oauth_koder_org_ider_check check (cardinality(org_ider) between 1 and 100);
alter table faktura.oauth_koder drop column org_id;

-- Når tilkoblingen kobles fra, er den heller ikke lenger med i organisasjonene (det står i loggen til
-- hver av dem).
create function faktura.oauth_tilkobling_trukket() returns trigger
language plpgsql security definer set search_path = '' as $$
begin
  update faktura.oauth_tilkobling_organisasjoner l set fjernet_at = new.trukket_at, fjernet_av = new.trukket_av
   where l.tilkobling_id = new.id and l.fjernet_at is null;
  return null;
end $$;
create trigger oauth_tilkoblinger_trukket after update of trukket_at on faktura.oauth_tilkoblinger
  for each row when (old.trukket_at is null and new.trukket_at is not null)
  execute function faktura.oauth_tilkobling_trukket();

-- ---------------------------------------------------------------------------
-- Revisjonsloggen: en linje for hver organisasjon
-- ---------------------------------------------------------------------------

-- Som i 0144, med organisasjonene til tilkoblingene i stedet for tilkoblingene: linjen står på
-- organisasjonen og tilkoblingen (rad_id og mcp_tilkobling). En organisasjon som legges til, står på
-- brukeren som godkjente (tokenene hentes uten innlogget bruker), med assistenten og tilgangene.
create or replace function faktura.revider() returns trigger
language plpgsql security definer set search_path = '' as $$
declare
  ny jsonb := case when tg_op <> 'DELETE' then to_jsonb(new) end;
  gammel jsonb := case when tg_op <> 'INSERT' then to_jsonb(old) end;
  rad jsonb := coalesce(ny, gammel);
  endring jsonb;
  tl faktura.oauth_tilkoblinger;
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
  if tg_table_name = 'oauth_tilkobling_organisasjoner' then
    select * into tl from faktura.oauth_tilkoblinger t where t.id = (rad ->> 'tilkobling_id')::uuid;
    if tg_op = 'INSERT' then
      endring := endring || jsonb_build_object('klient_navn', tl.klient_navn, 'tilganger', to_jsonb(tl.tilganger));
    end if;
  end if;
  insert into faktura.revisjonslogg (org_id, bruker_id, api_nokkel, mcp_tilkobling, handling, tabell, rad_id, endring)
  values (
    case when tg_table_name = 'organisasjoner' then (rad ->> 'id')::uuid else (rad ->> 'org_id')::uuid end,
    coalesce(faktura.bruker_id(),
             case when tg_table_name = 'oauth_tilkobling_organisasjoner' and tg_op = 'INSERT' then tl.bruker_id end),
    faktura.api_nokkel(),
    coalesce(faktura.mcp_tilkobling(),
             case when tg_table_name = 'oauth_tilkobling_organisasjoner' then tl.id end),
    tg_op,
    tg_table_name,
    case when rad ? 'id' then (rad ->> 'id')::uuid
         when tg_table_name = 'oauth_tilkobling_organisasjoner' then tl.id end,
    -- Krypterte hemmeligheter skal aldri havne i loggen.
    endring - 'hemmelighet_kryptert' - 'nokkel_hash'
  );
  return null;
end $$;

-- At tilkoblingen er brukt (sist_brukt), logges ikke.
create trigger oauth_tilkobling_organisasjoner_revisjon after insert or update of fjernet_at on faktura.oauth_tilkobling_organisasjoner
  for each row execute function faktura.revider();

-- ---------------------------------------------------------------------------
-- Godkjenningen: én eller flere organisasjoner
-- ---------------------------------------------------------------------------

drop function faktura.oauth_lag_kode(bytea, text, uuid, text[], text, text, text);

-- Brukeren godkjenner (samtykkesiden, innlogget): koden til klienten, for organisasjonene brukeren
-- krysset av for (1 til 100), som brukeren kan lese i og har Faktura slått på. Å lage utkast krever at
-- brukeren kan lage fakturaer i minst én av dem; verktøyene sier fra i de andre. Høyst 20 tilkoblinger
-- som virker, per bruker.
create function faktura.oauth_lag_kode(_kode_hash bytea, _klient text, _org_ider uuid[], _tilganger text[], _ressurs text,
                                       _tilbakeadresse text, _utfordring text) returns void
language plpgsql security definer set search_path = '' as $$
declare
  _adresser text[];
  _orger uuid[] := (select array_agg(distinct o order by o) from unnest(_org_ider) o where o is not null);
  _org uuid;
begin
  if faktura.bruker_id() is null then raise exception 'Ingen tilgang' using errcode = 'FA403'; end if;
  select k.tilbakeadresser into _adresser from faktura.oauth_klienter k where k.id = _klient;
  if not found then raise exception 'Ukjent klient' using errcode = 'FA400'; end if;
  if not faktura.oauth_uten_port(_tilbakeadresse) = any (select faktura.oauth_uten_port(a) from unnest(_adresser) a) then
    raise exception 'Tilbakeadressen er ikke registrert for klienten' using errcode = 'FA400';
  end if;
  if _tilganger is null or not (_tilganger <@ array['faktura:les', 'faktura:utkast', 'rapporter:les'] and 'faktura:les' = any (_tilganger)) then
    raise exception 'Ugyldige tilganger' using errcode = 'FA400';
  end if;
  if _orger is null then raise exception 'Velg minst én organisasjon' using errcode = 'FA400'; end if;
  if cardinality(_orger) > 100 then raise exception 'Velg høyst 100 organisasjoner' using errcode = 'FA400'; end if;
  foreach _org in array _orger loop
    perform faktura.krev(_org, 'les');
    if not faktura.har_funksjon(_org, 'faktura') then
      raise exception 'Faktura er ikke slått på for %', (select o.navn from faktura.organisasjoner o where o.id = _org)
        using errcode = 'FA403';
    end if;
  end loop;
  if 'faktura:utkast' = any (_tilganger) and not exists (select 1 from unnest(_orger) o where faktura.kan(o, 'skriv')) then
    raise exception 'Du kan ikke lage fakturaer i noen av organisasjonene' using errcode = 'FA403';
  end if;
  if (select count(*) from faktura.oauth_tilkoblinger t
       where t.bruker_id = faktura.bruker_id() and faktura.oauth_aktiv(t.id)) >= 20 then
    raise exception 'Du har 20 KI-assistenter koblet til. Koble fra en av dem først.' using errcode = 'FA409';
  end if;
  delete from faktura.oauth_koder where utloper < now() - interval '1 day';
  insert into faktura.oauth_koder (kode_hash, klient_id, bruker_id, org_ider, tilganger, ressurs, tilbakeadresse, utfordring, utloper)
  values (_kode_hash, _klient, faktura.bruker_id(), _orger, (select array_agg(distinct t order by t) from unnest(_tilganger) t),
          _ressurs, _tilbakeadresse, _utfordring, now() + interval '10 minutes');
end $$;

-- ---------------------------------------------------------------------------
-- Tokenene (token-endepunktet og MCP-endepunktet, uten innlogget bruker)
-- ---------------------------------------------------------------------------

-- Som i 0144, og tilkoblingen må gjelde minst én organisasjon som er åpen: en der alle organisasjonene
-- er tatt ut eller slettet, virker ikke, vises ikke og teller ikke med i grensen på 20.
create or replace function faktura.oauth_aktiv(_tilkobling uuid) returns boolean
language sql stable security definer set search_path = '' as $$
  select exists (
    select 1
      from faktura.oauth_tilkoblinger t
      join faktura.oauth_tokener k on k.tilkobling_id = t.id
     where t.id = _tilkobling and t.trukket_at is null and k.utloper > now()
       and (k.type = 'tilgang' or k.brukt_at is null)
  ) and exists (
    select 1
      from faktura.oauth_tilkobling_organisasjoner l join faktura.organisasjoner o on o.id = l.org_id
     where l.tilkobling_id = _tilkobling and l.fjernet_at is null and o.slettet_at is null
  )
$$;

-- Som i 0144, med organisasjonene: tilkoblingen gjelder dem som ikke er stengt siden godkjenningen.
create or replace function faktura.oauth_bytt_kode(_kode_hash bytea, _klient text, _tilbakeadresse text, _utfordring text,
                                                   _ressurs text, _tilgang_hash bytea, _fornyelse_hash bytea)
returns table (tilkobling_id uuid, tilganger text[])
language plpgsql security definer set search_path = '' as $$
declare
  kd faktura.oauth_koder;
  _id uuid;
  _orger uuid[];
begin
  select * into kd from faktura.oauth_koder k where k.kode_hash = _kode_hash for update;
  if not found then return; end if;
  if kd.brukt_at is not null then
    update faktura.oauth_tilkoblinger t set trukket_at = now() where t.id = kd.tilkobling_id and t.trukket_at is null;
    delete from faktura.oauth_tokener k where k.tilkobling_id = kd.tilkobling_id;
    return;
  end if;
  -- Et mislykket forsøk bruker opp koden, så verifikatoren ikke kan gjettes.
  update faktura.oauth_koder k set brukt_at = now() where k.kode_hash = _kode_hash;
  if kd.utloper < now() or kd.klient_id <> _klient or kd.tilbakeadresse <> _tilbakeadresse
     or kd.utfordring <> _utfordring or (_ressurs is not null and _ressurs <> kd.ressurs) then
    return;
  end if;
  select array_agg(o.id order by o.id) into _orger
    from faktura.organisasjoner o where o.id = any (kd.org_ider) and o.slettet_at is null;
  if _orger is null then return; end if;
  insert into faktura.oauth_tilkoblinger (bruker_id, klient_id, klient_navn, tilganger, ressurs)
  select kd.bruker_id, kd.klient_id, k.navn, kd.tilganger, kd.ressurs
    from faktura.oauth_klienter k where k.id = kd.klient_id
  returning id into _id;
  insert into faktura.oauth_tilkobling_organisasjoner (tilkobling_id, org_id)
  select _id, o from unnest(_orger) o;
  update faktura.oauth_koder k set tilkobling_id = _id where k.kode_hash = _kode_hash;
  insert into faktura.oauth_tokener (hash, tilkobling_id, type, utloper)
  values (_tilgang_hash, _id, 'tilgang', now() + interval '1 hour'),
         (_fornyelse_hash, _id, 'fornyelse', now() + interval '60 days');
  update faktura.oauth_klienter k set sist_brukt = now() where k.id = kd.klient_id;
  return query select _id, kd.tilganger;
end $$;

-- Som i 0144: ingen rad også når tilkoblingen ikke lenger gjelder noen organisasjon som er åpen.
create or replace function faktura.oauth_forny(_fornyelse_hash bytea, _klient text, _tilgang_hash bytea, _ny_fornyelse_hash bytea)
returns table (tilkobling_id uuid, tilganger text[])
language plpgsql security definer set search_path = '' as $$
declare
  tk faktura.oauth_tokener;
  tl faktura.oauth_tilkoblinger;
begin
  select * into tk from faktura.oauth_tokener k where k.hash = _fornyelse_hash and k.type = 'fornyelse' for update;
  if not found then return; end if;
  select * into tl from faktura.oauth_tilkoblinger t where t.id = tk.tilkobling_id for update;
  if tl.klient_id <> _klient then return; end if;
  if tk.brukt_at is not null then
    update faktura.oauth_tilkoblinger t set trukket_at = now() where t.id = tl.id and t.trukket_at is null;
    delete from faktura.oauth_tokener k where k.tilkobling_id = tl.id;
    return;
  end if;
  if tk.utloper < now() or tl.trukket_at is not null
     or not exists (select 1 from faktura.oauth_tilkobling_organisasjoner l join faktura.organisasjoner o on o.id = l.org_id
                     where l.tilkobling_id = tl.id and l.fjernet_at is null and o.slettet_at is null) then
    return;
  end if;
  update faktura.oauth_tokener k set brukt_at = now() where k.hash = _fornyelse_hash;
  delete from faktura.oauth_tokener k
   where k.tilkobling_id = tl.id and (k.utloper < now() or k.brukt_at < now() - interval '7 days');
  insert into faktura.oauth_tokener (hash, tilkobling_id, type, utloper)
  values (_tilgang_hash, tl.id, 'tilgang', now() + interval '1 hour'),
         (_ny_fornyelse_hash, tl.id, 'fornyelse', now() + interval '60 days');
  update faktura.oauth_klienter k set sist_brukt = now() where k.id = tl.klient_id;
  return query select tl.id, tl.tilganger;
end $$;

drop function faktura.oauth_bruk_token(bytea);

-- MCP-endepunktet slår opp tilgangstokenet: tilkoblingen med organisasjonene den gjelder (etter navnet).
-- Ingen rad: ugyldig, utløpt eller koblet fra, kontoen er ikke godkjent, eller ingen av
-- organisasjonene er åpne. Om brukeren fortsatt kan lese i hver av dem, sjekkes ved hvert kall.
create function faktura.oauth_bruk_token(_hash bytea)
returns table (tilkobling_id uuid, bruker_id uuid, org_ider uuid[], tilganger text[], klient_navn text, ressurs text)
language plpgsql security definer set search_path = '' as $$
begin
  update faktura.oauth_tilkoblinger t set sist_brukt = now()
    from faktura.oauth_tokener k
   where k.hash = _hash and k.type = 'tilgang' and k.utloper > now() and t.id = k.tilkobling_id and t.trukket_at is null
     and (t.sist_brukt is null or t.sist_brukt < now() - interval '1 minute');
  return query
    select t.id, t.bruker_id, x.org_ider, t.tilganger, t.klient_navn, t.ressurs
      from faktura.oauth_tokener k
      join faktura.oauth_tilkoblinger t on t.id = k.tilkobling_id
      join faktura.brukere b on b.id = t.bruker_id
      cross join lateral (
        select array_agg(l.org_id order by o.navn, l.org_id) as org_ider
          from faktura.oauth_tilkobling_organisasjoner l join faktura.organisasjoner o on o.id = l.org_id
         where l.tilkobling_id = t.id and l.fjernet_at is null and o.slettet_at is null) x
     where k.hash = _hash and k.type = 'tilgang' and k.utloper > now()
       and t.trukket_at is null and b.status = 'godkjent' and x.org_ider is not null;
end $$;

-- ---------------------------------------------------------------------------
-- Tilkoblingene i appen (innlogget)
-- ---------------------------------------------------------------------------

drop function faktura.oauth_tilkoblinger_liste();

-- Tilkoblingene som virker, med organisasjonene brukeren kan se: alle for brukerens egne, og for de
-- andres dem der brukeren er eier eller administrator (de andre organisasjonene er ikke deres sak).
create function faktura.oauth_tilkoblinger_liste()
returns table (id uuid, bruker_navn text, bruker_epost text, egen boolean, klient_navn text, tilganger text[],
               opprettet timestamptz, sist_brukt timestamptz, organisasjoner jsonb)
language sql stable security definer set search_path = '' as $$
  select t.id, b.navn, b.epost, t.bruker_id = faktura.bruker_id(), t.klient_navn, t.tilganger, t.opprettet, t.sist_brukt,
         x.organisasjoner
    from faktura.oauth_tilkoblinger t
    join faktura.brukere b on b.id = t.bruker_id
    cross join lateral (
      select jsonb_agg(jsonb_build_object('id', o.id, 'navn', o.navn) order by o.navn, o.id) as organisasjoner
        from faktura.oauth_tilkobling_organisasjoner l join faktura.organisasjoner o on o.id = l.org_id
       where l.tilkobling_id = t.id and l.fjernet_at is null and o.slettet_at is null
         and (t.bruker_id = faktura.bruker_id() or faktura.kan(l.org_id, 'admin'))) x
   where faktura.bruker_id() is not null and t.trukket_at is null and x.organisasjoner is not null
     and faktura.oauth_aktiv(t.id)
   order by t.opprettet desc
$$;

-- Koble fra: brukeren kobler fra sin egen tilkobling, i alle organisasjonene. Eier og administrator tar
-- organisasjonene sine ut av en annens; tilkoblingen virker videre i de andre, og er det ingen igjen,
-- kobles den fra. Trygg å kalle flere ganger.
create or replace function faktura.oauth_trekk(_id uuid) returns void
language plpgsql security definer set search_path = '' as $$
declare
  tl faktura.oauth_tilkoblinger;
begin
  select * into tl from faktura.oauth_tilkoblinger t where t.id = _id for update;
  if not found or faktura.bruker_id() is null
     or not (tl.bruker_id = faktura.bruker_id() or faktura.oauth_administrerer(_id)) then
    raise exception 'Fant ikke tilkoblingen' using errcode = 'FA404';
  end if;
  if tl.bruker_id is distinct from faktura.bruker_id() then
    update faktura.oauth_tilkobling_organisasjoner l set fjernet_at = now(), fjernet_av = faktura.bruker_id()
     where l.tilkobling_id = _id and l.fjernet_at is null and faktura.kan(l.org_id, 'admin');
    if exists (select 1 from faktura.oauth_tilkobling_organisasjoner l join faktura.organisasjoner o on o.id = l.org_id
                where l.tilkobling_id = _id and l.fjernet_at is null and o.slettet_at is null) then
      return;
    end if;
  end if;
  update faktura.oauth_tilkoblinger t set trukket_at = now(), trukket_av = faktura.bruker_id()
   where t.id = _id and t.trukket_at is null;
  delete from faktura.oauth_tokener k where k.tilkobling_id = _id;
end $$;

-- ---------------------------------------------------------------------------
-- Innsyn (0144): tilkoblingene med organisasjonene. Ellers som før. Når kontoen slettes, kobles
-- tilkoblingene fra som før (slett_min_konto), og organisasjonene følger med (oauth_tilkoblinger_trukket).
-- ---------------------------------------------------------------------------

create or replace function faktura.mine_opplysninger() returns jsonb
language plpgsql stable security definer set search_path = '' as $$
declare
  _b faktura.brukere;
begin
  select * into _b from faktura.brukere where id = faktura.bruker_id() and status <> 'slettet';
  if not found then raise exception 'Ikke innlogget' using errcode = 'FA403'; end if;
  return jsonb_build_object(
    'om', 'Opplysningene Admin Konsoll (MedInnova AS) har lagret om kontoen din. Det organisasjonene har '
          || 'registrert om deg, for eksempel ansattkortet, timene og lønnen, hører til dem: be organisasjonen om '
          || 'innsyn i det. Henvendelser du har sendt til post@adminkonsoll.no, får du ved å skrive dit. Passordet '
          || 'ligger bare som hash i innloggingstjenesten og er ikke med.',
    'laget', now(),
    'konto', jsonb_build_object(
      'epost', _b.epost, 'navn', _b.navn, 'opprettet', _b.opprettet, 'oppdatert', _b.oppdatert,
      'status', _b.status, 'behandlet', _b.behandlet_at, 'avvist_grunn', _b.avvist_grunn,
      'epost_bekreftet', _b.epost_bekreftet, 'epost_bekreftet_at', _b.epost_bekreftet_at,
      'registrert_som', _b.registrert_som, 'oppgitt_orgnr', _b.oppgitt_orgnr, 'oppgitt_orgnavn', _b.oppgitt_orgnavn),
    'moduler', coalesce((select jsonb_agg(m.modul order by m.modul) from faktura.bruker_moduler m where m.bruker_id = _b.id), '[]'::jsonb),
    'organisasjoner', coalesce((
      select jsonb_agg(jsonb_build_object('navn', o.navn, 'orgnr', o.orgnr, 'rolle', m.rolle, 'medlem_fra', m.opprettet) order by o.navn)
        from faktura.medlemmer m join faktura.organisasjoner o on o.id = m.org_id
       where m.bruker_id = _b.id), '[]'::jsonb),
    'avtaler_godtatt', coalesce((
      select jsonb_agg(jsonb_build_object('organisasjon', o.navn, 'bruksvilkar', g.vilkar_versjon,
                                          'databehandleravtale', g.databehandleravtale_versjon, 'godtatt', g.godtatt_at)
                       order by g.godtatt_at)
        from faktura.avtalegodkjenninger g join faktura.organisasjoner o on o.id = g.org_id
       where g.godtatt_av = _b.id), '[]'::jsonb),
    'passkeys', coalesce((
      select jsonb_agg(jsonb_build_object('navn', p.navn, 'enhetstype', p.enhetstype, 'sikkerhetskopiert', p.sikkerhetskopiert,
                                          'domene', p.rp_id, 'opprettet', p.opprettet, 'sist_brukt', p.sist_brukt)
                       order by p.opprettet)
        from faktura.passkeys p where p.bruker_id = _b.id), '[]'::jsonb),
    'push_varsler', jsonb_build_object(
      'enheter', coalesce((
        select jsonb_agg(jsonb_build_object('enhet', a.enhet, 'opprettet', a.opprettet, 'sist_sendt', a.sist_sendt) order by a.opprettet)
          from faktura.push_abonnementer a where a.bruker_id = _b.id), '[]'::jsonb),
      'valg', (select v.valg from faktura.push_valg v where v.bruker_id = _b.id)),
    -- Google-kontoene, og organisasjonene som kopieres til hver av dem (mappenavnene, ikke id-ene).
    'google_disk', coalesce((
      select jsonb_agg(jsonb_build_object(
               'google_epost', k.google_epost, 'status', k.status, 'opprettet', k.opprettet, 'oppdatert', k.oppdatert,
               'organisasjoner', coalesce((
                 select jsonb_agg(jsonb_build_object('organisasjon', o.navn, 'kopierer', d.aktiv,
                                                     'mappe', coalesce(d.valgt_mappe_navn, 'Admin Konsoll'),
                                                     'rett_i_mappen', d.valgt_mappe is not null, 'sist_kopiert', d.sist_kopiert)
                                  order by o.navn)
                   from faktura.disk_organisasjoner d join faktura.organisasjoner o on o.id = d.org_id
                  where d.kobling_id = k.id), '[]'::jsonb))
             order by k.opprettet)
        from faktura.disk_koblinger k where k.bruker_id = _b.id), '[]'::jsonb),
    'invitasjoner', coalesce((
      select jsonb_agg(jsonb_build_object('organisasjon', o.navn, 'rolle', i.rolle, 'sendt', i.opprettet,
                                          'utloper', i.utloper, 'tatt_imot', i.akseptert_at)
                       order by i.opprettet)
        from faktura.invitasjoner i join faktura.organisasjoner o on o.id = i.org_id
       where i.akseptert_av = _b.id or (i.akseptert_at is null and lower(i.epost) = lower(_b.epost))), '[]'::jsonb),
    'epostbekreftelser', coalesce((
      select jsonb_agg(jsonb_build_object('til', e.til, 'status', e.status, 'sendt', e.opprettet, 'siste_hendelse', e.siste_hendelse_at)
                       order by e.opprettet)
        from faktura.epostbekreftelser e where e.bruker_id = _b.id), '[]'::jsonb),
    'beskjeder_lest', coalesce((
      select jsonb_agg(jsonb_build_object('organisasjon', o.navn, 'lest', l.lest) order by o.navn)
        from faktura.beskjed_lest l join faktura.organisasjoner o on o.id = l.org_id
       where l.bruker_id = _b.id), '[]'::jsonb),
    'ansattkort', coalesce((
      select jsonb_agg(jsonb_build_object('organisasjon', o.navn, 'orgnr', o.orgnr) order by o.navn)
        from faktura.ansatte a join faktura.organisasjoner o on o.id = a.org_id
       where a.bruker_id = _b.id), '[]'::jsonb),
    -- KI-assistentene brukeren har koblet til (MCP), også de som er koblet fra, med organisasjonene
    -- (når de ble lagt til og tatt ut). Tokenene er ikke med.
    'ki_tilkoblinger', coalesce((
      select jsonb_agg(jsonb_build_object(
               'assistent', t.klient_navn, 'tilganger', to_jsonb(t.tilganger),
               'organisasjoner', coalesce((
                 select jsonb_agg(jsonb_build_object('navn', o.navn, 'lagt_til', l.opprettet, 'fjernet', l.fjernet_at)
                                  order by o.navn, o.id)
                   from faktura.oauth_tilkobling_organisasjoner l join faktura.organisasjoner o on o.id = l.org_id
                  where l.tilkobling_id = t.id), '[]'::jsonb),
               'koblet_til', t.opprettet, 'sist_brukt', t.sist_brukt, 'koblet_fra', t.trukket_at)
             order by t.opprettet)
        from faktura.oauth_tilkoblinger t
       where t.bruker_id = _b.id), '[]'::jsonb)
  );
end $$;

-- ---------------------------------------------------------------------------
-- Tilgangen til funksjonene
-- ---------------------------------------------------------------------------

revoke all on function faktura.oauth_administrerer(uuid) from public;
revoke all on function faktura.oauth_tilkobling_trukket() from public;
revoke all on function faktura.oauth_lag_kode(bytea, text, uuid[], text[], text, text, text) from public;
revoke all on function faktura.oauth_bruk_token(bytea) from public;
revoke all on function faktura.oauth_tilkoblinger_liste() from public;

-- Regelen for hvem som ser navnet på assistenten (oauth_tilkoblinger_les) kjøres som brukeren.
grant execute on function faktura.oauth_administrerer(uuid) to faktura_app;
grant execute on function faktura.oauth_lag_kode(bytea, text, uuid[], text[], text, text, text) to faktura_app;
grant execute on function faktura.oauth_bruk_token(bytea) to faktura_app;
grant execute on function faktura.oauth_tilkoblinger_liste() to faktura_app;
