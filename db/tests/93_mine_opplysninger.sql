-- Brukeren laster ned opplysningene om kontoen sin (0135_mine_opplysninger.sql): bare sine egne,
-- uten hemmelighetene (nøklene til push-varslene og Google Disk, passkey-nøkkelen og lenkene i
-- invitasjonene), og bare når kontoen finnes.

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
grant execute on all functions in schema test to public;

\c :api
select id as u_k from faktura.registrer_bruker('uid-innsyn-kari', 'innsyn-kari@test.no', 'Kari Innsyn') \gset
select id as u_p from faktura.registrer_bruker('uid-innsyn-per', 'innsyn-per@test.no', 'Per Annen') \gset
select set_config('app.bruker_id', :'u_k', false);
select id as org from faktura.opprett_organisasjon('Innsyn AS', '315000009') \gset
select faktura.godta_avtaler(:'org', '1.1', '1.1');
-- Per inviterer Kari til sin organisasjon; invitasjonen er ikke tatt imot.
select set_config('app.bruker_id', :'u_p', false);
select id as org_p from faktura.opprett_organisasjon('Per Annen AS', '315000017') \gset
select faktura.inviter_medlem(:'org_p', 'INNSYN-KARI@test.no', 'fakturerer') as lenke \gset

\c :migrator
insert into faktura.passkeys (id, bruker_id, offentlig_nokkel, teller, navn, rp_id)
values ('passkey-kari', :'u_k', '\xdeadbeef', 0, 'Karis telefon', 'adminkonsoll.no');
insert into faktura.push_abonnementer (bruker_id, endpoint, p256dh, auth, enhet)
values (:'u_k', 'https://push.test/hemmelig-endepunkt', repeat('hemmeligPnokkel', 6), 'hemmeligAuth1234', 'iPhone');
insert into faktura.disk_koblinger (bruker_id, google_epost, status, hemmelighet_kryptert, rotmappe)
values (:'u_k', 'kari@gmail.test', 'aktiv', '\xc0ffee', 'mappe-id-hemmelig') returning id as disk \gset
insert into faktura.disk_organisasjoner (bruker_id, org_id, kobling_id, valgt_mappe, valgt_mappe_navn)
values (:'u_k', :'org', :'disk', 'valgt-mappe-hemmelig', 'Regnskap');

\c :api
select set_config('app.bruker_id', :'u_k', false);
select faktura.mine_opplysninger() as d \gset
select test.er((:'d'::jsonb #>> '{konto,epost}'), 'innsyn-kari@test.no', 'e-postadressen');
select test.er((:'d'::jsonb #>> '{konto,navn}'), 'Kari Innsyn', 'navnet');
select test.er((select string_agg(x ->> 'navn' || ':' || (x ->> 'rolle'), ',') from jsonb_array_elements(:'d'::jsonb -> 'organisasjoner') x),
               'Innsyn AS:eier', 'bare hennes organisasjon, med rollen');
select test.er((:'d'::jsonb #>> '{avtaler_godtatt,0,databehandleravtale}'), '1.1', 'avtalene hun godtok');
select test.er((:'d'::jsonb #>> '{passkeys,0,navn}'), 'Karis telefon', 'passkeyen');
select test.er((:'d'::jsonb #>> '{push_varsler,enheter,0,enhet}'), 'iPhone', 'enheten med push-varsler');
select test.er((:'d'::jsonb #>> '{google_disk,0,google_epost}'), 'kari@gmail.test', 'Google Disk-kontoen');
select test.er((:'d'::jsonb #>> '{google_disk,0,organisasjoner,0,organisasjon}') || ' → ' || (:'d'::jsonb #>> '{google_disk,0,organisasjoner,0,mappe}'),
               'Innsyn AS → Regnskap', 'organisasjonen og mappen den kopieres til');
select test.er((:'d'::jsonb #>> '{invitasjoner,0,organisasjon}'), 'Per Annen AS', 'invitasjonen til adressen hennes');
select test.er((:'d'::jsonb -> 'ansattkort'), '[]'::jsonb, 'ingen ansattkort');
-- Hemmelighetene er ikke med.
select test.er(position('hemmelig' in :'d') + position('deadbeef' in :'d') + position('c0ffee' in :'d') + position(:'lenke' in :'d'), 0,
               'ingen nøkler, endepunkter eller lenker');

-- Per får bare sine egne.
select set_config('app.bruker_id', :'u_p', false);
select faktura.mine_opplysninger() as d \gset
select test.er((:'d'::jsonb #>> '{konto,epost}'), 'innsyn-per@test.no', 'Pers konto');
select test.er(position('innsyn-kari' in :'d') + position('Karis telefon' in :'d'), 0, 'ingenting av Karis');

-- Uten innlogging, og for en slettet konto: ingenting.
select set_config('app.bruker_id', '', false);
select test.feiler('select faktura.mine_opplysninger()', 'FA403');
\c :migrator
update faktura.brukere set status = 'slettet' where id = :'u_k';
\c :api
select set_config('app.bruker_id', :'u_k', false);
select test.feiler('select faktura.mine_opplysninger()', 'FA403');

\c :migrator
drop schema test cascade;
\echo '  ok'
