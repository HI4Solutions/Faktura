-- 0144_mcp.sql
-- KI-assistenter (MCP, docs/mcp.md): brukeren kobler sin egen KI-assistent (Claude, ChatGPT og andre
-- som kan MCP) til én organisasjon i Admin Konsoll. Assistenten registrerer seg selv (OAuth 2.0
-- Dynamic Client Registration, RFC 7591), brukeren logger inn og godkjenner i appen (/koble-til), og
-- assistenten får en kode den bytter mot tokener (OAuth 2.1 med PKCE, server/src/oauth.ts). Med
-- tokenet bruker den verktøyene i /api/mcp (server/src/mcp.ts) som brukeren selv: RLS og faktura.kan
-- gjelder som i appen, og tilgangene brukeren godkjente, avgjør hvilke verktøy den har:
--
--   faktura:les     fakturaene, kundene, produktene, nøkkeltallene og rapportene i Faktura (alltid med)
--   faktura:utkast  lage fakturautkast og kunder (utkastene sendes ikke; brukeren sender dem i appen)
--   rapporter:les   rapportene i de andre modulene (Personal, Lønn og Regnskap) brukeren selv ser
--
-- Bare SHA-256 av kodene, tokenene og klienthemmelighetene lagres. Tabellene er stengt for API-et;
-- alt går gjennom funksjonene under. Brukeren ser og kobler fra sine egne tilkoblinger, og eier og
-- administrator gjør det samme for tilkoblingene i organisasjonen. Revisjonsloggen viser hvilken
-- tilkobling som gjorde en endring.

-- ---------------------------------------------------------------------------
-- Klientene (assistentene som har registrert seg)
-- ---------------------------------------------------------------------------

-- Tilbakeadressen koden sendes til: https, et program på maskinen (http til localhost, RFC 8252) eller
-- et eget skjema for et program (f.eks. cursor://), men ikke skjemaer en nettleser kjører selv. Uten
-- fragment (#), som RFC 6749 krever.
create function faktura.oauth_gyldig_tilbakeadresse(_a text) returns boolean
language sql immutable set search_path = '' as $$
  select _a is not null and char_length(_a) <= 500 and _a !~ '[[:space:]#]' and (
    _a ~ '^https://[A-Za-z0-9.-]+(:[0-9]{1,5})?([/?]|$)'
    or _a ~ '^http://(localhost|127\.0\.0\.1|\[::1\])(:[0-9]{1,5})?([/?]|$)'
    or (_a ~ '^[a-z][a-z0-9+.-]*:/' and _a !~* '^(https?|javascript|data|file|vbscript|about|blob|ftp|wss?):')
  )
$$;

-- Programmer på maskinen velger porten når de starter, så den teller ikke for http til maskinen selv
-- (RFC 8252, 7.3): adressen uten porten.
create function faktura.oauth_uten_port(_a text) returns text
language sql immutable set search_path = '' as $$
  select regexp_replace(_a, '^(http://(localhost|127\.0\.0\.1|\[::1\])):[0-9]{1,5}', '\1')
$$;

create function faktura.oauth_gyldige_tilbakeadresser(_a text[]) returns boolean
language sql immutable set search_path = '' as $$
  select cardinality(_a) between 1 and 10 and coalesce(bool_and(faktura.oauth_gyldig_tilbakeadresse(x)), false)
    from unnest(_a) x
$$;

create table faktura.oauth_klienter (
  id               text primary key check (id ~ '^akk_[A-Za-z0-9_-]{22}$'),
  navn             text not null check (char_length(btrim(navn)) between 1 and 100),
  nettside         text check (char_length(nettside) <= 500 and nettside ~ '^https://'),
  tilbakeadresser  text[] not null check (faktura.oauth_gyldige_tilbakeadresser(tilbakeadresser)),
  -- Hvordan klienten viser hvem den er når den henter tokener (RFC 7591): uten hemmelighet (none,
  -- med PKCE) eller med hemmeligheten i kroppen eller i Authorization (Basic).
  autentisering    text not null check (autentisering in ('none', 'client_secret_post', 'client_secret_basic')),
  hemmelighet_hash bytea check (octet_length(hemmelighet_hash) = 32),
  opprettet        timestamptz not null default now(),
  sist_brukt       timestamptz,
  check ((autentisering = 'none') = (hemmelighet_hash is null))
);
create index oauth_klienter_opprettet_idx on faktura.oauth_klienter (opprettet);
alter table faktura.oauth_klienter enable row level security;

-- ---------------------------------------------------------------------------
-- Tilkoblingene, kodene og tokenene
-- ---------------------------------------------------------------------------

create table faktura.oauth_tilkoblinger (
  id          uuid primary key default gen_random_uuid(),
  org_id      uuid not null references faktura.organisasjoner (id) on delete cascade,
  bruker_id   uuid not null references faktura.brukere (id) on delete cascade,
  klient_id   text not null references faktura.oauth_klienter (id) on delete cascade,
  klient_navn text not null, -- navnet brukeren godkjente
  tilganger   text[] not null check (tilganger <@ array['faktura:les', 'faktura:utkast', 'rapporter:les']
                                     and 'faktura:les' = any (tilganger)),
  ressurs     text not null, -- adressen til MCP-serveren tokenene gjelder (RFC 8707)
  opprettet   timestamptz not null default now(),
  sist_brukt  timestamptz,
  trukket_at  timestamptz,
  trukket_av  uuid references faktura.brukere (id) on delete set null
);
create index oauth_tilkoblinger_bruker_idx on faktura.oauth_tilkoblinger (bruker_id, opprettet desc);
create index oauth_tilkoblinger_org_idx on faktura.oauth_tilkoblinger (org_id, opprettet desc);
alter table faktura.oauth_tilkoblinger enable row level security;
-- Navnet på assistenten, for revisjonsloggen (de andre kolonnene leses med funksjonene under).
create policy oauth_tilkoblinger_les on faktura.oauth_tilkoblinger for select
  using (bruker_id = faktura.bruker_id() or faktura.kan(org_id, 'admin'));
grant select (id, org_id, bruker_id, klient_navn) on faktura.oauth_tilkoblinger to faktura_app;

-- Koden assistenten får etter godkjenningen: gyldig i ti minutter og bare én gang, til samme klient og
-- tilbakeadresse, med verifikatoren til utfordringen (PKCE, S256).
create table faktura.oauth_koder (
  kode_hash      bytea primary key check (octet_length(kode_hash) = 32),
  klient_id      text not null references faktura.oauth_klienter (id) on delete cascade,
  bruker_id      uuid not null references faktura.brukere (id) on delete cascade,
  org_id         uuid not null references faktura.organisasjoner (id) on delete cascade,
  tilganger      text[] not null,
  ressurs        text not null,
  tilbakeadresse text not null,
  utfordring     text not null check (utfordring ~ '^[A-Za-z0-9_-]{43}$'),
  utloper        timestamptz not null,
  brukt_at       timestamptz,
  tilkobling_id  uuid -- tilkoblingen koden ga (så en ny bruk av koden kobler den fra)
);
create index oauth_koder_utloper_idx on faktura.oauth_koder (utloper);
alter table faktura.oauth_koder enable row level security;

-- Tilgangstokenet varer en time. Fornyelsestokenet varer 60 dager og byttes hver gang det brukes; brukes
-- et som er byttet før, kan det være stjålet, og tilkoblingen kobles fra.
create table faktura.oauth_tokener (
  hash          bytea primary key check (octet_length(hash) = 32),
  tilkobling_id uuid not null references faktura.oauth_tilkoblinger (id) on delete cascade,
  type          text not null check (type in ('tilgang', 'fornyelse')),
  utloper       timestamptz not null,
  brukt_at      timestamptz -- fornyelsen: da den ble byttet mot nye tokener
);
create index oauth_tokener_tilkobling_idx on faktura.oauth_tokener (tilkobling_id);
alter table faktura.oauth_tokener enable row level security;

-- En tilkobling virker så lenge den ikke er koblet fra og har et token som ikke er utløpt.
create function faktura.oauth_aktiv(_tilkobling uuid) returns boolean
language sql stable security definer set search_path = '' as $$
  select exists (
    select 1
      from faktura.oauth_tilkoblinger t
      join faktura.oauth_tokener k on k.tilkobling_id = t.id
     where t.id = _tilkobling and t.trukket_at is null and k.utloper > now()
       and (k.type = 'tilgang' or k.brukt_at is null)
  )
$$;

-- ---------------------------------------------------------------------------
-- Revisjonsloggen: hvilken tilkobling som gjorde endringen
-- ---------------------------------------------------------------------------

-- Tilkoblingen transaksjonen gjelder (somAssistent i db.ts), null ellers.
create function faktura.mcp_tilkobling() returns uuid
language sql stable set search_path = '' as $$
  select nullif(current_setting('app.mcp_tilkobling', true), '')::uuid
$$;
revoke all on function faktura.mcp_tilkobling() from public;
grant execute on function faktura.mcp_tilkobling() to faktura_app;

-- Uten fremmednøkkel: loggen skal ikke hindre at noe slettes.
alter table faktura.revisjonslogg add column mcp_tilkobling uuid;

-- Som i 0137, med tilkoblingen. En ny tilkobling lages når assistenten henter tokenene (uten
-- innlogget bruker), så den står på brukeren som godkjente den.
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
  insert into faktura.revisjonslogg (org_id, bruker_id, api_nokkel, mcp_tilkobling, handling, tabell, rad_id, endring)
  values (
    case when tg_table_name = 'organisasjoner' then (rad ->> 'id')::uuid else (rad ->> 'org_id')::uuid end,
    coalesce(faktura.bruker_id(),
             case when tg_table_name = 'oauth_tilkoblinger' and tg_op = 'INSERT' then (rad ->> 'bruker_id')::uuid end),
    faktura.api_nokkel(),
    coalesce(faktura.mcp_tilkobling(),
             case when tg_table_name = 'oauth_tilkoblinger' then (rad ->> 'id')::uuid end),
    tg_op,
    tg_table_name,
    case when rad ? 'id' then (rad ->> 'id')::uuid end,
    -- Krypterte hemmeligheter skal aldri havne i loggen.
    endring - 'hemmelighet_kryptert' - 'nokkel_hash'
  );
  return null;
end $$;

-- At tilkoblingen er brukt (sist_brukt), logges ikke.
create trigger oauth_tilkoblinger_revisjon after insert or update of trukket_at on faktura.oauth_tilkoblinger
  for each row execute function faktura.revider();

-- ---------------------------------------------------------------------------
-- Registrering og godkjenning
-- ---------------------------------------------------------------------------

-- Hvem som helst kan registrere en klient (RFC 7591); brukeren avgjør om den får tilgang. API-et
-- begrenser antallet per IP-adresse, og her er et tak for alle til sammen.
create function faktura.oauth_registrer_klient(_id text, _navn text, _nettside text, _tilbakeadresser text[],
                                               _autentisering text, _hemmelighet_hash bytea) returns void
language plpgsql security definer set search_path = '' as $$
begin
  if not faktura.oauth_gyldige_tilbakeadresser(_tilbakeadresser) then
    raise exception 'Ugyldig tilbakeadresse' using errcode = 'FA400';
  end if;
  if (select count(*) from faktura.oauth_klienter where opprettet > now() - interval '1 hour') >= 1000 then
    raise exception 'For mange nye klienter akkurat nå. Prøv igjen senere.' using errcode = 'FA429';
  end if;
  -- Klienter som ikke er brukt etter et døgn, slettes (assistenten registrerer seg på nytt).
  delete from faktura.oauth_klienter k
   where k.sist_brukt is null and k.opprettet < now() - interval '1 day'
     and not exists (select 1 from faktura.oauth_koder d where d.klient_id = k.id)
     and not exists (select 1 from faktura.oauth_tilkoblinger t where t.klient_id = k.id);
  insert into faktura.oauth_klienter (id, navn, nettside, tilbakeadresser, autentisering, hemmelighet_hash)
  values (_id, btrim(_navn), _nettside, _tilbakeadresser, _autentisering, _hemmelighet_hash);
end $$;

-- Klienten, for samtykkesiden og tokenene (uten hashen av hemmeligheten).
create function faktura.oauth_klient(_id text)
returns table (navn text, nettside text, tilbakeadresser text[], autentisering text)
language sql stable security definer set search_path = '' as $$
  select k.navn, k.nettside, k.tilbakeadresser, k.autentisering from faktura.oauth_klienter k where k.id = _id
$$;

-- Stemmer hemmeligheten (hashen av den) for klienten?
create function faktura.oauth_sjekk_hemmelighet(_id text, _hemmelighet_hash bytea) returns boolean
language sql stable security definer set search_path = '' as $$
  select coalesce((select k.hemmelighet_hash = _hemmelighet_hash from faktura.oauth_klienter k where k.id = _id), false)
$$;

-- Brukeren godkjenner (samtykkesiden, innlogget): koden til klienten, for én organisasjon brukeren kan
-- lese i, med Faktura slått på. Å lage utkast krever at brukeren selv kan lage fakturaer.
create function faktura.oauth_lag_kode(_kode_hash bytea, _klient text, _org uuid, _tilganger text[], _ressurs text,
                                       _tilbakeadresse text, _utfordring text) returns void
language plpgsql security definer set search_path = '' as $$
declare
  _adresser text[];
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
  perform faktura.krev(_org, 'les');
  if not faktura.har_funksjon(_org, 'faktura') then
    raise exception 'Faktura er ikke slått på for organisasjonen' using errcode = 'FA403';
  end if;
  if 'faktura:utkast' = any (_tilganger) and not faktura.kan(_org, 'skriv') then
    raise exception 'Du kan ikke lage fakturaer i organisasjonen' using errcode = 'FA403';
  end if;
  if (select count(*) from faktura.oauth_tilkoblinger t
       where t.bruker_id = faktura.bruker_id() and t.org_id = _org and faktura.oauth_aktiv(t.id)) >= 20 then
    raise exception 'Du har 20 KI-assistenter koblet til organisasjonen. Koble fra en av dem først.' using errcode = 'FA409';
  end if;
  delete from faktura.oauth_koder where utloper < now() - interval '1 day';
  insert into faktura.oauth_koder (kode_hash, klient_id, bruker_id, org_id, tilganger, ressurs, tilbakeadresse, utfordring, utloper)
  values (_kode_hash, _klient, faktura.bruker_id(), _org, (select array_agg(distinct t order by t) from unnest(_tilganger) t),
          _ressurs, _tilbakeadresse, _utfordring, now() + interval '10 minutes');
end $$;

-- ---------------------------------------------------------------------------
-- Tokenene (token-endepunktet, uten innlogget bruker)
-- ---------------------------------------------------------------------------

-- Koden byttes mot tokener (API-et lager dem og sender hashene). Ingen rad: koden er ugyldig, utløpt,
-- brukt, til en annen klient eller tilbakeadresse, eller verifikatoren stemmer ikke (invalid_grant).
-- En kode som brukes igjen, kobler fra tilkoblingen den ga (RFC 6749, 4.1.2).
create function faktura.oauth_bytt_kode(_kode_hash bytea, _klient text, _tilbakeadresse text, _utfordring text,
                                        _ressurs text, _tilgang_hash bytea, _fornyelse_hash bytea)
returns table (tilkobling_id uuid, tilganger text[])
language plpgsql security definer set search_path = '' as $$
declare
  kd faktura.oauth_koder;
  _id uuid;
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
     or kd.utfordring <> _utfordring or (_ressurs is not null and _ressurs <> kd.ressurs)
     or exists (select 1 from faktura.organisasjoner o where o.id = kd.org_id and o.slettet_at is not null) then
    return;
  end if;
  insert into faktura.oauth_tilkoblinger (org_id, bruker_id, klient_id, klient_navn, tilganger, ressurs)
  select kd.org_id, kd.bruker_id, kd.klient_id, k.navn, kd.tilganger, kd.ressurs
    from faktura.oauth_klienter k where k.id = kd.klient_id
  returning id into _id;
  update faktura.oauth_koder k set tilkobling_id = _id where k.kode_hash = _kode_hash;
  insert into faktura.oauth_tokener (hash, tilkobling_id, type, utloper)
  values (_tilgang_hash, _id, 'tilgang', now() + interval '1 hour'),
         (_fornyelse_hash, _id, 'fornyelse', now() + interval '60 days');
  update faktura.oauth_klienter k set sist_brukt = now() where k.id = kd.klient_id;
  return query select _id, kd.tilganger;
end $$;

-- Fornyelsestokenet byttes mot nye tokener. Ingen rad: ugyldig, utløpt, koblet fra eller til en annen
-- klient (invalid_grant). Et fornyelsestoken som er byttet før, kobler fra tilkoblingen.
create function faktura.oauth_forny(_fornyelse_hash bytea, _klient text, _tilgang_hash bytea, _ny_fornyelse_hash bytea)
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
     or exists (select 1 from faktura.organisasjoner o where o.id = tl.org_id and o.slettet_at is not null) then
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

-- MCP-endepunktet slår opp tilgangstokenet. Ingen rad: ugyldig, utløpt eller koblet fra, eller
-- organisasjonen er stengt eller kontoen ikke godkjent.
create function faktura.oauth_bruk_token(_hash bytea)
returns table (tilkobling_id uuid, bruker_id uuid, org_id uuid, tilganger text[], klient_navn text, ressurs text)
language plpgsql security definer set search_path = '' as $$
begin
  update faktura.oauth_tilkoblinger t set sist_brukt = now()
    from faktura.oauth_tokener k
   where k.hash = _hash and k.type = 'tilgang' and k.utloper > now() and t.id = k.tilkobling_id and t.trukket_at is null
     and (t.sist_brukt is null or t.sist_brukt < now() - interval '1 minute');
  return query
    select t.id, t.bruker_id, t.org_id, t.tilganger, t.klient_navn, t.ressurs
      from faktura.oauth_tokener k
      join faktura.oauth_tilkoblinger t on t.id = k.tilkobling_id
      join faktura.organisasjoner o on o.id = t.org_id
      join faktura.brukere b on b.id = t.bruker_id
     where k.hash = _hash and k.type = 'tilgang' and k.utloper > now()
       and t.trukket_at is null and o.slettet_at is null and b.status = 'godkjent';
end $$;

-- Klienten trekker tilbake et token (RFC 7009): hele tilkoblingen kobles fra. Ukjente tokener og
-- tokener til andre klienter gjør ingenting (svaret er det samme).
create function faktura.oauth_tilbakekall(_hash bytea, _klient text) returns void
language plpgsql security definer set search_path = '' as $$
declare
  _id uuid;
begin
  select t.id into _id
    from faktura.oauth_tokener k join faktura.oauth_tilkoblinger t on t.id = k.tilkobling_id
   where k.hash = _hash and t.klient_id = _klient;
  if _id is null then return; end if;
  update faktura.oauth_tilkoblinger t set trukket_at = now() where t.id = _id and t.trukket_at is null;
  delete from faktura.oauth_tokener k where k.tilkobling_id = _id;
end $$;

-- ---------------------------------------------------------------------------
-- Tilkoblingene i appen (innlogget)
-- ---------------------------------------------------------------------------

-- Tilkoblingene som virker: brukerens egne, og alle i organisasjonene der brukeren er eier eller
-- administrator.
create function faktura.oauth_tilkoblinger_liste()
returns table (id uuid, org_id uuid, org_navn text, bruker_navn text, bruker_epost text, egen boolean, klient_navn text,
               tilganger text[], opprettet timestamptz, sist_brukt timestamptz)
language sql stable security definer set search_path = '' as $$
  select t.id, t.org_id, o.navn, b.navn, b.epost, t.bruker_id = faktura.bruker_id(), t.klient_navn, t.tilganger,
         t.opprettet, t.sist_brukt
    from faktura.oauth_tilkoblinger t
    join faktura.organisasjoner o on o.id = t.org_id
    join faktura.brukere b on b.id = t.bruker_id
   where faktura.bruker_id() is not null and t.trukket_at is null and o.slettet_at is null
     and (t.bruker_id = faktura.bruker_id() or faktura.kan(t.org_id, 'admin'))
     and faktura.oauth_aktiv(t.id)
   order by t.opprettet desc
$$;

-- Koble fra: brukerens egen tilkobling, eller en i organisasjonen for eier og administrator. Trygg å
-- kalle flere ganger.
create function faktura.oauth_trekk(_id uuid) returns void
language plpgsql security definer set search_path = '' as $$
declare
  tl faktura.oauth_tilkoblinger;
begin
  select * into tl from faktura.oauth_tilkoblinger t where t.id = _id;
  if not found or faktura.bruker_id() is null
     or not (tl.bruker_id = faktura.bruker_id() or faktura.kan(tl.org_id, 'admin')) then
    raise exception 'Fant ikke tilkoblingen' using errcode = 'FA404';
  end if;
  update faktura.oauth_tilkoblinger t set trukket_at = now(), trukket_av = faktura.bruker_id()
   where t.id = _id and t.trukket_at is null;
  delete from faktura.oauth_tokener k where k.tilkobling_id = _id;
end $$;

-- ---------------------------------------------------------------------------
-- Innsyn og sletting av kontoen (0135, 0141 og 0126): tilkoblingene er med i opplysningene, og
-- de kobles fra når kontoen slettes. Ellers som før.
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
    -- KI-assistentene brukeren har koblet til (MCP), også de som er koblet fra. Tokenene er ikke med.
    'ki_tilkoblinger', coalesce((
      select jsonb_agg(jsonb_build_object('assistent', t.klient_navn, 'organisasjon', o.navn, 'tilganger', to_jsonb(t.tilganger),
                                          'koblet_til', t.opprettet, 'sist_brukt', t.sist_brukt, 'koblet_fra', t.trukket_at)
                       order by t.opprettet)
        from faktura.oauth_tilkoblinger t join faktura.organisasjoner o on o.id = t.org_id
       where t.bruker_id = _b.id), '[]'::jsonb)
  );
end $$;

create or replace function faktura.slett_min_konto() returns void
language plpgsql security definer set search_path = '' as $$
declare
  _meg faktura.brukere;
  _eneste text;
begin
  select * into _meg from faktura.brukere where id = faktura.bruker_id() and status <> 'slettet';
  if not found then raise exception 'Ikke innlogget' using errcode = 'FA403'; end if;

  select string_agg(o.navn, ', ' order by o.navn) into _eneste
    from faktura.medlemmer m join faktura.organisasjoner o on o.id = m.org_id
   where m.bruker_id = _meg.id and m.rolle = 'eier' and o.slettet_at is null
     and not exists (select 1 from faktura.medlemmer a
                      where a.org_id = m.org_id and a.rolle = 'eier' and a.bruker_id <> _meg.id);
  if _eneste is not null then
    raise exception 'Du er eneste eier av %. Gi eierrollen til en annen, eller slett organisasjonen først.', _eneste
      using errcode = 'FA409';
  end if;

  delete from faktura.medlemmer where bruker_id = _meg.id;
  update faktura.ansatte set bruker_id = null where bruker_id = _meg.id;
  delete from faktura.invitasjoner where akseptert_at is null and lower(epost) = lower(_meg.epost);
  delete from faktura.passkey_utfordringer where bruker_id = _meg.id;
  delete from faktura.passkeys where bruker_id = _meg.id;
  delete from faktura.push_abonnementer where bruker_id = _meg.id;
  delete from faktura.push_valg where bruker_id = _meg.id;
  delete from faktura.disk_koblinger where bruker_id = _meg.id;
  delete from faktura.bruker_moduler where bruker_id = _meg.id;
  delete from faktura.beskjed_lest where bruker_id = _meg.id;
  delete from faktura.epostbekreftelser where bruker_id = _meg.id;
  -- KI-assistentene kobles fra (det står i revisjonsloggen), og tokenene og kodene slettes.
  update faktura.oauth_tilkoblinger set trukket_at = now(), trukket_av = _meg.id where bruker_id = _meg.id and trukket_at is null;
  delete from faktura.oauth_tokener t using faktura.oauth_tilkoblinger k where k.id = t.tilkobling_id and k.bruker_id = _meg.id;
  delete from faktura.oauth_koder where bruker_id = _meg.id;

  -- «Slettet bruker» vises der kontoen står som den som laget eller godkjente noe.
  update faktura.brukere
     set ekstern_id = 'slettet:' || id, epost = 'slettet-' || id || '@slettet.invalid', navn = 'Slettet bruker',
         status = 'slettet', slettet_at = now(), epost_bekreftet = false, avvist_grunn = null,
         registrert_som = null, oppgitt_orgnr = null, oppgitt_orgnavn = null
   where id = _meg.id;
end $$;

-- ---------------------------------------------------------------------------
-- Tilgangen til funksjonene
-- ---------------------------------------------------------------------------

revoke all on function faktura.oauth_gyldig_tilbakeadresse(text) from public;
revoke all on function faktura.oauth_gyldige_tilbakeadresser(text[]) from public;
revoke all on function faktura.oauth_uten_port(text) from public;
revoke all on function faktura.oauth_aktiv(uuid) from public;
revoke all on function faktura.oauth_registrer_klient(text, text, text, text[], text, bytea) from public;
revoke all on function faktura.oauth_klient(text) from public;
revoke all on function faktura.oauth_sjekk_hemmelighet(text, bytea) from public;
revoke all on function faktura.oauth_lag_kode(bytea, text, uuid, text[], text, text, text) from public;
revoke all on function faktura.oauth_bytt_kode(bytea, text, text, text, text, bytea, bytea) from public;
revoke all on function faktura.oauth_forny(bytea, text, bytea, bytea) from public;
revoke all on function faktura.oauth_bruk_token(bytea) from public;
revoke all on function faktura.oauth_tilbakekall(bytea, text) from public;
revoke all on function faktura.oauth_tilkoblinger_liste() from public;
revoke all on function faktura.oauth_trekk(uuid) from public;

grant execute on function faktura.oauth_gyldig_tilbakeadresse(text) to faktura_app;
grant execute on function faktura.oauth_gyldige_tilbakeadresser(text[]) to faktura_app;
grant execute on function faktura.oauth_uten_port(text) to faktura_app;
grant execute on function faktura.oauth_registrer_klient(text, text, text, text[], text, bytea) to faktura_app;
grant execute on function faktura.oauth_klient(text) to faktura_app;
grant execute on function faktura.oauth_sjekk_hemmelighet(text, bytea) to faktura_app;
grant execute on function faktura.oauth_lag_kode(bytea, text, uuid, text[], text, text, text) to faktura_app;
grant execute on function faktura.oauth_bytt_kode(bytea, text, text, text, text, bytea, bytea) to faktura_app;
grant execute on function faktura.oauth_forny(bytea, text, bytea, bytea) to faktura_app;
grant execute on function faktura.oauth_bruk_token(bytea) to faktura_app;
grant execute on function faktura.oauth_tilbakekall(bytea, text) to faktura_app;
grant execute on function faktura.oauth_tilkoblinger_liste() to faktura_app;
grant execute on function faktura.oauth_trekk(uuid) to faktura_app;
