-- KI-assistentene sender (0149_mcp_sending.sql): tilgangen faktura:send krever faktura:utkast og at
-- brukeren kan sende fakturaer i minst én av organisasjonene. Hver utsending telles i samme
-- transaksjon: bare fra en tilkobling med faktura:send, i en organisasjon den gjelder, og høyst 100
-- ganger det siste døgnet.

\set QUIET on
\set ON_ERROR_STOP on

create schema test;
grant usage on schema test to public;
create function test.er(_faktisk anycompatible, _forventet anycompatible, _hva text) returns void language plpgsql as $$
begin
  if _faktisk is distinct from _forventet then
    raise exception 'FEIL %: fikk %, forventet %', _hva, _faktisk, _forventet;
  end if;
end $$;
create function test.feiler(_sql text, _kode text) returns void language plpgsql as $$
begin
  begin
    execute _sql;
  exception when others then
    if sqlstate = _kode then return; end if;
    raise exception 'Forventet % men fikk % (%) fra: %', _kode, sqlstate, sqlerrm, _sql;
  end;
  raise exception 'Forventet feil % fra: %', _kode, _sql;
end $$;
create function test.utfordring(_v text) returns text language sql immutable as $$
  select rtrim(translate(encode(sha256(convert_to(_v, 'UTF8')), 'base64'), '+/', '-_'), '=')
$$;
-- Godkjenner og bytter koden for brukeren, og gir tilkoblingen.
create function test.koble_til(_bruker uuid, _orger uuid[], _tilganger text[], _nr int) returns uuid language plpgsql as $$
declare
  _id uuid;
begin
  perform set_config('app.bruker_id', _bruker::text, false);
  perform faktura.oauth_lag_kode(sha256(convert_to('send-' || _nr, 'UTF8')), 'akk_SSSSSSSSSSSSSSSSSSSSSS', _orger, _tilganger,
    'https://app.test/api/mcp', 'https://claude.ai/api/mcp/auth_callback', test.utfordring('v'));
  perform set_config('app.bruker_id', '', false);
  select b.tilkobling_id into _id
    from faktura.oauth_bytt_kode(sha256(convert_to('send-' || _nr, 'UTF8')), 'akk_SSSSSSSSSSSSSSSSSSSSSS',
                                 'https://claude.ai/api/mcp/auth_callback', test.utfordring('v'), null,
                                 sha256(convert_to('send-t-' || _nr, 'UTF8')), sha256(convert_to('send-f-' || _nr, 'UTF8'))) b;
  return _id;
end $$;
-- En utsending som brukeren, fra tilkoblingen (som mcp.ts gjør i transaksjonen med utsendingen).
create function test.send(_bruker uuid, _tilkobling uuid, _org uuid) returns void language plpgsql as $$
begin
  perform set_config('app.bruker_id', _bruker::text, true);
  perform set_config('app.mcp_tilkobling', coalesce(_tilkobling::text, ''), true);
  perform faktura.mcp_utsending(_org, 'faktura', gen_random_uuid());
end $$;
grant execute on all functions in schema test to public;

\c :api
select id as u_eier from faktura.registrer_bruker('uid-send-eier', 'send-eier@test.no', 'Siv Sender') \gset
select id as u_regn from faktura.registrer_bruker('uid-send-regn', 'send-regn@test.no', 'Rune Regnskap') \gset
\c :migrator
update faktura.brukere set status = 'godkjent' where id in (:'u_eier', :'u_regn');
\c :api

select set_config('app.bruker_id', :'u_eier', false);
select id as org_a from faktura.opprett_organisasjon('Sender AS', '315900018') \gset
select id as org_b from faktura.opprett_organisasjon('Andre Sender AS', '315900026') \gset
select faktura.inviter_medlem(:'org_a', 'send-regn@test.no', 'regnskap') as lenke \gset
select set_config('app.bruker_id', :'u_regn', false);
select faktura.aksepter_invitasjon(:'lenke');
select set_config('app.bruker_id', '', false);
select faktura.oauth_registrer_klient('akk_SSSSSSSSSSSSSSSSSSSSSS', 'Sendeassistent', null, array['https://claude.ai/api/mcp/auth_callback'], 'none', null);

-- ---------------------------------------------------------------------------
-- Tilgangen
-- ---------------------------------------------------------------------------
\set kl 'akk_SSSSSSSSSSSSSSSSSSSSSS'
\set cb 'https://claude.ai/api/mcp/auth_callback'
\set res 'https://app.test/api/mcp'
select test.utfordring('v') as u1 \gset

-- Sende uten å kunne lage utkast: nei. Regnskapsføreren kan ikke sende fakturaer.
select set_config('app.bruker_id', :'u_eier', false);
select test.feiler(format($$select faktura.oauth_lag_kode(sha256('s0'), %L, array[%L]::uuid[], array['faktura:les', 'faktura:send'], %L, %L, %L)$$, :'kl', :'org_a', :'res', :'cb', :'u1'), 'FA400');
select test.feiler(format($$select faktura.oauth_lag_kode(sha256('s0'), %L, array[%L]::uuid[], array['faktura:les', 'faktura:sende'], %L, %L, %L)$$, :'kl', :'org_a', :'res', :'cb', :'u1'), 'FA400');
select set_config('app.bruker_id', :'u_regn', false);
select test.feiler(format($$select faktura.oauth_lag_kode(sha256('s0'), %L, array[%L]::uuid[], array['faktura:les', 'faktura:utkast', 'faktura:send'], %L, %L, %L)$$, :'kl', :'org_a', :'res', :'cb', :'u1'), 'FA403');
select set_config('app.bruker_id', '', false);

-- Eieren godkjenner alle tilgangene: de står sortert på tilkoblingen.
select test.koble_til(:'u_eier', array[:'org_a']::uuid[], array['faktura:send', 'faktura:les', 'faktura:utkast', 'rapporter:les'], 1) as t_send \gset
select test.er((select array_to_string(tilganger, ',') from faktura.oauth_bruk_token(sha256(convert_to('send-t-1', 'UTF8')))),
               'faktura:les,faktura:send,faktura:utkast,rapporter:les', 'tilgangene');
select test.koble_til(:'u_eier', array[:'org_a']::uuid[], array['faktura:les', 'faktura:utkast'], 2) as t_utkast \gset
-- Også med en organisasjon der brukeren ikke kan sende, så lenge hun kan i én av dem.
select test.koble_til(:'u_eier', array[:'org_a', :'org_b']::uuid[], array['faktura:les', 'faktura:utkast', 'faktura:send'], 3) as t_begge \gset

-- Tabellen godtar ikke sending uten utkast (eller en ukjent tilgang) heller.
\c :migrator
select test.feiler(format($$update faktura.oauth_tilkoblinger set tilganger = array['faktura:les', 'faktura:send'] where id = %L$$, :'t_send'), '23514');
select test.feiler(format($$update faktura.oauth_tilkoblinger set tilganger = array['faktura:les', 'faktura:alt'] where id = %L$$, :'t_send'), '23514');
\c :api

-- ---------------------------------------------------------------------------
-- Utsendingene
-- ---------------------------------------------------------------------------

-- Bare fra en assistent, med faktura:send, som brukeren som koblet den til, og i en organisasjon
-- tilkoblingen gjelder.
select test.feiler(format($$select test.send(%L, null, %L)$$, :'u_eier', :'org_a'), 'FA403');
select test.feiler(format($$select test.send(%L, %L, %L)$$, :'u_eier', :'t_utkast', :'org_a'), 'FA403');
select test.feiler(format($$select test.send(%L, %L, %L)$$, :'u_regn', :'t_send', :'org_a'), 'FA403');
select test.feiler(format($$select test.send(%L, %L, %L)$$, :'u_eier', :'t_send', :'org_b'), 'FA403');
select test.send(:'u_eier', :'t_send', :'org_a');
select test.send(:'u_eier', :'t_begge', :'org_b');

-- Tabellen er stengt.
select test.feiler('select * from faktura.mcp_utsendinger', '42501');
select test.feiler(format($$insert into faktura.mcp_utsendinger (tilkobling_id, org_id, type, ref_id) values (%L, %L, 'faktura', gen_random_uuid())$$, :'t_send', :'org_a'), '42501');

-- Grensen: 100 det siste døgnet per tilkobling. De eldre teller ikke, og etter en uke slettes de.
\c :migrator
insert into faktura.mcp_utsendinger (tilkobling_id, org_id, type, ref_id)
select :'t_send', :'org_a', 'purring', gen_random_uuid() from generate_series(1, 98);
insert into faktura.mcp_utsendinger (tilkobling_id, org_id, type, ref_id, tid)
select :'t_send', :'org_a', 'faktura', gen_random_uuid(), now() - interval '25 hours' from generate_series(1, 5);
insert into faktura.mcp_utsendinger (tilkobling_id, org_id, type, ref_id, tid)
values (:'t_send', :'org_a', 'faktura', gen_random_uuid(), now() - interval '8 days');
\c :api
select test.send(:'u_eier', :'t_send', :'org_a');
select test.feiler(format($$select test.send(%L, %L, %L)$$, :'u_eier', :'t_send', :'org_a'), 'FA429');
-- En annen tilkobling har sin egen grense.
select test.send(:'u_eier', :'t_begge', :'org_a');
\c :migrator
select test.er((select count(*)::int from faktura.mcp_utsendinger where tilkobling_id = :'t_send'), 105, 'den over en uke gammel er slettet');
select test.er((select count(*)::int from faktura.mcp_utsendinger where tilkobling_id = :'t_send' and tid > now() - interval '24 hours'), 100, 'hundre det siste døgnet');
-- Feiler utsendingen, telles den ikke.
update faktura.mcp_utsendinger set tid = now() - interval '25 hours' where id in (select id from faktura.mcp_utsendinger where tilkobling_id = :'t_send' order by id limit 1);
\c :api
begin;
select test.send(:'u_eier', :'t_send', :'org_a');
rollback;
select test.send(:'u_eier', :'t_send', :'org_a');
select test.feiler(format($$select test.send(%L, %L, %L)$$, :'u_eier', :'t_send', :'org_a'), 'FA429');

-- Organisasjonen tatt ut av tilkoblingen (av eieren av den, 0145), eller tilkoblingen koblet fra: nei.
\c :migrator
update faktura.oauth_tilkobling_organisasjoner set fjernet_at = now() where tilkobling_id = :'t_begge' and org_id = :'org_b';
\c :api
select test.feiler(format($$select test.send(%L, %L, %L)$$, :'u_eier', :'t_begge', :'org_b'), 'FA403');
select test.send(:'u_eier', :'t_begge', :'org_a');
select set_config('app.bruker_id', :'u_eier', false);
select faktura.oauth_trekk(:'t_begge');
select set_config('app.bruker_id', '', false);
select test.feiler(format($$select test.send(%L, %L, %L)$$, :'u_eier', :'t_begge', :'org_a'), 'FA403');

\c :migrator
drop schema test cascade;
