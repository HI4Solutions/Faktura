-- Publisering til produksjon (0131_publisering.sql): GitHub-nøkkelen lagres kryptert, og bare
-- workeren kan lese den. Plattformadministratoren (betrodd) ser resten, og bare én publisering
-- pågår om gangen. Tabellen er stengt for både API-et og workeren; alt går gjennom funksjonene.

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
select id as u from faktura.registrer_bruker('uid-publisering-admin', 'admin-publisering@test.no') \gset
select set_config('app.bruker_id', :'u', false);

-- Uten «betrodd» (plattformadministratoren, sjekket av API-et): ingen tilgang.
select test.feiler($$select faktura.admin_publisering()$$, 'FA403');
select test.feiler($$select faktura.sett_publisering_nokkel('\x01', 'konto', null)$$, 'FA403');
select test.feiler($$select faktura.start_publisering(gen_random_uuid(), 1, null)$$, 'FA403');
select test.feiler($$select faktura.bestill_publiseringsstatus(10)$$, 'FA403');
-- Tabellen er stengt, og workerens funksjoner kan API-et ikke kalle.
select test.feiler($$select * from faktura.publisering$$, '42501');
select test.feiler($$select faktura.publisering_for_worker()$$, '42501');
select test.feiler($$select faktura.lagre_publiseringsstatus('{}', null)$$, '42501');
select test.feiler($$select faktura.endre_publisering(gen_random_uuid(), '{}')$$, '42501');

select set_config('app.betrodd', 'on', false);
select test.feiler($$select * from faktura.publisering$$, '42501');
select test.er(faktura.admin_publisering()->'nokkel', 'null'::jsonb, 'ingen nøkkel ennå');
select test.feiler($$select faktura.start_publisering(gen_random_uuid(), 1, null)$$, 'FA400');
select test.er(faktura.bestill_publiseringsstatus(10), false, 'ingen status uten nøkkel');

-- Nøkkelen lagres kryptert (av API-et); administratoren ser kontoen og utløpet, aldri nøkkelen.
select faktura.sett_publisering_nokkel('\x0102'::bytea, 'testkonto', '2027-12-25T00:00:00Z');
select test.er(faktura.admin_publisering()->'nokkel'->>'github_bruker', 'testkonto', 'kontoen');
select test.er((faktura.admin_publisering()->'nokkel'->>'utloper')::timestamptz, '2027-12-25T00:00:00Z'::timestamptz, 'utløpet');
select test.er((faktura.admin_publisering()->'nokkel') ? 'nokkel_kryptert', false, 'nøkkelen er ikke med');
select test.er(faktura.admin_publisering()::text like '%0102%', false, 'heller ikke innholdet');

-- Ny status fra GitHub høyst hvert 10. sekund.
select test.er(faktura.bestill_publiseringsstatus(10), true, 'første bestilling');
select test.er(faktura.bestill_publiseringsstatus(10), false, 'ikke igjen med en gang');

-- Én publisering om gangen, med hvem som startet den.
select test.feiler($$select faktura.start_publisering(gen_random_uuid(), null, null)$$, 'FA400');
select test.er(faktura.start_publisering('00000000-0000-0000-0000-000000000001', 101, 201), true, 'starter');
select test.er(faktura.start_publisering('00000000-0000-0000-0000-000000000002', 102, null), false, 'ikke to samtidig');
select test.er(faktura.admin_publisering()->'handling'->>'status', 'startet', 'startet');
select test.er((faktura.admin_publisering()->'handling'->'utrulling'->>'kjoring')::bigint, 101::bigint, 'utrullingen');
select test.er((faktura.admin_publisering()->'handling'->'infrastruktur'->>'kjoring')::bigint, 201::bigint, 'infrastrukturen');
select test.er(faktura.admin_publisering()->'handling'->>'bruker_id', :'u', 'hvem som startet');

-- Workeren leser nøkkelen og skriver statusen og hvordan publiseringen går.
\c :worker
select test.er((select nokkel_kryptert from faktura.publisering_for_worker()), '\x0102'::bytea, 'workeren leser nøkkelen');
select test.feiler($$select * from faktura.publisering$$, '42501');
select faktura.lagre_publiseringsstatus('{"klar": null}', null);
select faktura.endre_publisering('00000000-0000-0000-0000-000000000002', '{"status": "godkjent"}');
select test.er((select handling->>'status' from faktura.publisering_for_worker()), 'startet', 'en annen publisering endrer ingenting');
select faktura.endre_publisering('00000000-0000-0000-0000-000000000001', '{"status": "feilet", "melding": "Testfeil"}');
\c :migrator
update faktura.publisering set status_tid = now() - interval '1 hour';
\c :worker
select faktura.lagre_publiseringsstatus(null, 'GitHub svarte ikke');

\c :api
select set_config('app.bruker_id', :'u', false);
select set_config('app.betrodd', 'on', false);
select test.er(faktura.admin_publisering()->'status', '{"klar": null}'::jsonb, 'statusen står når GitHub feiler');
select test.er(faktura.admin_publisering()->>'status_feil', 'GitHub svarte ikke', 'feilen');
select test.er((faktura.admin_publisering()->>'status_tid')::timestamptz < now() - interval '59 minutes', true, 'tidspunktet er for statusen, ikke for feilen');
select test.er(faktura.admin_publisering()->'handling'->>'melding', 'Testfeil', 'meldingen');
-- Den forrige feilet: en ny kan starte.
select test.er(faktura.start_publisering('00000000-0000-0000-0000-000000000003', 103, null), true, 'ny etter den som feilet');
select test.er(faktura.start_publisering('00000000-0000-0000-0000-000000000004', 104, null), false, 'ikke mens den nye venter');

-- Workeren tok aldri fatt på den (oppgaven kom ikke fram): etter 2 minutter kan en ny starte.
\c :migrator
update faktura.publisering set handling = jsonb_set(handling, '{startet}', to_jsonb(now() - interval '3 minutes'));
\c :api
select set_config('app.bruker_id', :'u', false);
select set_config('app.betrodd', 'on', false);
select test.er(faktura.start_publisering('00000000-0000-0000-0000-000000000005', 105, null), true, 'ny når den forrige aldri startet');
-- Én som pågår (workeren har tatt fatt på den), står i 30 minutter.
\c :worker
select faktura.endre_publisering('00000000-0000-0000-0000-000000000005', '{"status": "pagar"}');
\c :migrator
update faktura.publisering set handling = jsonb_set(handling, '{startet}', to_jsonb(now() - interval '10 minutes'));
\c :api
select set_config('app.bruker_id', :'u', false);
select set_config('app.betrodd', 'on', false);
select test.er(faktura.start_publisering('00000000-0000-0000-0000-000000000006', 106, null), false, 'ikke mens den pågår');

-- Nøkkelen fjernes, og statusen med den.
select faktura.fjern_publisering_nokkel();
select test.er(faktura.admin_publisering()->'nokkel', 'null'::jsonb, 'nøkkelen er borte');
select test.er(faktura.admin_publisering()->'status', 'null'::jsonb, 'statusen er borte');

\c :worker
select test.er((select nokkel_kryptert from faktura.publisering_for_worker()), null::bytea, 'workeren har ingen nøkkel');

\c :migrator
update faktura.publisering set handling = null;
drop schema test cascade;
\echo '  ok'
