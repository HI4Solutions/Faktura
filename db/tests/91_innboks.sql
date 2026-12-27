-- Innboksen for plattformen (0132_innboks.sql, 0140_innboks_arkiv_svar.sql, 0142_innboks_flere.sql,
-- 0143_innboks_videresend.sql): webhooken i API-et lagrer e-posten Resend melder, workeren varsler én
-- gang og lagrer innholdet og vedleggene, og plattformadministratoren (betrodd) leser, merker,
-- arkiverer, svarer, videresender og sletter, én og én eller flere på én gang. Tabellene er stengt;
-- alt går gjennom funksjonene.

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
select id as u from faktura.registrer_bruker('uid-innboks-admin', 'Admin-Innboks@test.no', 'Innboks Admin', true) \gset
select id as ubekreftet from faktura.registrer_bruker('uid-innboks-ubekreftet', 'ubekreftet-innboks@test.no', null, false) \gset

-- Webhooken (API-et): e-posten lagres, og den samme e-posten igjen gir den samme raden.
select faktura.motta_innboks_epost('re_innboks_1', now() - interval '1 hour', 'Kari Kunde <kari@example.com>',
  array['post@adminkonsoll.no'], null, 'Spørsmål om faktura', '<abc@example.com>') as r \gset
select (:'r'::jsonb)->>'id' as e1 \gset
select test.er((:'r'::jsonb)->>'ny', 'true', 'ny e-post');
select test.er((:'r'::jsonb)->>'hentet', 'false', 'ikke hentet ennå');
select test.er(faktura.motta_innboks_epost('re_innboks_1', now(), 'x', null, null, 'annet', null)->>'id', :'e1', 'den samme raden');
select test.er(faktura.motta_innboks_epost('re_innboks_1', now(), 'x', null, null, 'annet', null)->>'ny', 'false', 'ikke ny');
select test.feiler($$select faktura.motta_innboks_epost(' ', now(), 'x', null, null, null, null)$$, 'FA400');
select faktura.motta_innboks_epost('re_innboks_2', now() - interval '13 months', '', null, null, null, null)->>'id' as gammel \gset

-- API-et kommer ikke til tabellene eller workerens funksjoner.
select test.feiler($$select * from faktura.innboks$$, '42501');
select test.feiler($$select * from faktura.innboks_vedlegg$$, '42501');
select test.feiler($$select * from faktura.innboks_svar$$, '42501');
select test.feiler(format('select faktura.ta_innboks_til_henting(%L)', :'e1'), '42501');
select test.feiler(format('select faktura.lagre_innboks_innhold(%L, null, null, null, null, null)', :'e1'), '42501');
select test.feiler($$select faktura.brukere_med_epost(array['admin-innboks@test.no'])$$, '42501');
select test.feiler($$select faktura.slett_gammel_innboks()$$, '42501');

-- Uten «betrodd» (plattformadministratoren, sjekket av API-et): ingen tilgang.
select set_config('app.bruker_id', :'u', false);
select test.feiler($$select faktura.admin_innboks()$$, 'FA403');
select test.feiler($$select faktura.innboks_uleste()$$, 'FA403');
select test.feiler(format('select faktura.admin_innboks_epost(%L)', :'e1'), 'FA403');
select test.feiler(format('select faktura.marker_innboks(%L, true)', :'e1'), 'FA403');
select test.feiler(format('select faktura.slett_innboks(%L)', :'e1'), 'FA403');
select test.feiler(format('select faktura.bestill_innboks_henting(%L)', :'e1'), 'FA403');
select test.feiler($$select faktura.admin_innboks(true)$$, 'FA403');
select test.feiler(format('select faktura.arkiver_innboks(%L, true)', :'e1'), 'FA403');
select test.feiler(format($$select faktura.lagre_innboks_svar(gen_random_uuid(), %L, array['x@example.com'], null, 'Re', 'x', null)$$, :'e1'), 'FA403');
select test.feiler(format($$select faktura.lagre_innboks_videresending(gen_random_uuid(), %L, array['x@example.com'], null, 'Fwd', '', null, null)$$, :'e1'), 'FA403');
select test.feiler(format($$select faktura.behandle_innboks(array[%L]::uuid[], 'slett')$$, :'e1'), 'FA403');

-- Workeren: varsler bare første gang, og lagrer innholdet og vedleggene.
\c :worker
select test.er(faktura.ta_innboks_til_henting(:'e1')->>'varsle', 'true', 'første gang: varsle');
select test.er(faktura.ta_innboks_til_henting(:'e1')->>'varsle', 'false', 'så ikke igjen');
select test.er(faktura.ta_innboks_til_henting(:'e1')->>'resend_id', 're_innboks_1', 'id-en i Resend');
select test.er(faktura.ta_innboks_til_henting(gen_random_uuid()), null::jsonb, 'slettet: ingenting å hente');
-- Bare bekreftede adresser, uansett store og små bokstaver.
select test.er((select array_agg(x) from faktura.brukere_med_epost(array['ADMIN-innboks@test.no ', 'ubekreftet-innboks@test.no', 'ingen@test.no']) x),
  array[:'u'::uuid], 'plattformadministratorene');
select test.er((select count(*) from faktura.brukere_med_epost('{}')), 0::bigint, 'ingen adresser: ingen');
-- En feil først (innholdet står), så innholdet.
select faktura.lagre_innboks_innhold(:'e1', 'ignoreres', null, null, null, 'Resend-nøkkelen kan bare sende');
\c :api
select set_config('app.bruker_id', :'u', false);
select set_config('app.betrodd', 'on', false);
select test.er(faktura.admin_innboks_epost(:'e1')->>'hentefeil', 'Resend-nøkkelen kan bare sende', 'feilen');
select test.er(faktura.admin_innboks_epost(:'e1')->>'tekst', null, 'ingen tekst ved feil');
select test.er(faktura.motta_innboks_epost('re_innboks_1', now(), 'x', null, null, null, null)->>'hentet', 'true', 'gitt opp: ikke i køen igjen');
\c :worker
select faktura.lagre_innboks_innhold(:'e1', E'Hei!\n\nKan dere   sende fakturaen på nytt?', '<p>Hei!</p>',
  array['kopi@example.com'], array['svar@example.com'], null);
select faktura.lagre_innboks_vedlegg(:'e1', 'att_1', 'faktura.pdf', 'application/pdf', 4, false, '\x25504446');
select faktura.lagre_innboks_vedlegg(:'e1', 'att_2', 'logo.png', 'image/png', 3, true, null);
select faktura.lagre_innboks_vedlegg(:'e1', 'att_3', 'stor.zip', '', 20000000, false, null);
-- Den samme igjen uten data: dataene som er lagret, står.
select faktura.lagre_innboks_vedlegg(:'e1', 'att_1', 'faktura.pdf', 'application/pdf', 4, false, null);
select test.feiler(format($$select faktura.lagre_innboks_vedlegg(%L, 'att_4', 'x', 'x', 1, false, decode(repeat('00', 10485761), 'hex'))$$, :'e1'), '23514');

-- Plattformadministratoren.
\c :api
select set_config('app.bruker_id', :'u', false);
select set_config('app.betrodd', 'on', false);
select test.er((faktura.admin_innboks()->>'totalt')::int, 2, 'to e-poster');
select test.er(faktura.innboks_uleste(), 2, 'to uleste');
select test.er(faktura.admin_innboks()->'eposter'->0->>'id', :'e1', 'den nyeste først');
select test.er(faktura.admin_innboks()->'eposter'->0->>'utdrag', 'Hei! Kan dere sende fakturaen på nytt?', 'utdraget');
select test.er((faktura.admin_innboks()->'eposter'->0->>'vedlegg')::int, 2, 'vedleggene (ikke bildet i e-posten)');
select test.er(faktura.admin_innboks()->'eposter'->1->>'fra', '(ukjent avsender)', 'uten avsender');
select faktura.admin_innboks_epost(:'e1') as e \gset
select test.er((:'e'::jsonb)->>'html', '<p>Hei!</p>', 'html-en');
select test.er((:'e'::jsonb)->>'hentefeil', null, 'feilen er borte');
select test.er((:'e'::jsonb)->'kopi', '["kopi@example.com"]'::jsonb, 'kopi');
select test.er((:'e'::jsonb)->'svar_til', '["svar@example.com"]'::jsonb, 'svar til');
select test.er(jsonb_array_length((:'e'::jsonb)->'vedlegg'), 3, 'tre vedlegg');
select test.er((:'e'::jsonb)->'vedlegg'->0->>'filnavn', 'faktura.pdf', 'vedleggene først, så bildene');
select test.er((:'e'::jsonb)->'vedlegg'->1->>'type', 'application/octet-stream', 'ukjent type');
select test.er((:'e'::jsonb)->'vedlegg'->1->>'lagret', 'false', 'for stort til å lagres');
select (:'e'::jsonb)->'vedlegg'->0->>'id' as v1 \gset
select (:'e'::jsonb)->'vedlegg'->1->>'id' as v3 \gset
select test.er((select data from faktura.admin_innboks_vedlegg(:'e1', :'v1')), '\x25504446'::bytea, 'vedlegget');
select test.feiler(format('select * from faktura.admin_innboks_vedlegg(%L, %L)', :'e1', :'v3'), 'FA404');
select test.feiler(format('select * from faktura.admin_innboks_vedlegg(%L, %L)', :'gammel', :'v1'), 'FA404');

-- Lest, ulest og lest igjen: den første som leste, står.
select faktura.marker_innboks(:'e1', true);
select test.er(faktura.innboks_uleste(), 1, 'én ulest');
select test.er(faktura.admin_innboks_epost(:'e1')->>'lest_av', 'Innboks Admin', 'lest av');
select faktura.marker_innboks(:'e1', false);
select test.er(faktura.admin_innboks_epost(:'e1')->>'lest', null, 'ulest igjen');
select test.er(faktura.admin_innboks_epost(:'e1')->>'lest_av', null, 'ingen har lest');
select faktura.marker_innboks(:'e1', true);
select test.feiler(format('select faktura.marker_innboks(%L, true)', gen_random_uuid()), 'FA404');
select faktura.bestill_innboks_henting(:'e1');

-- Arkivert: ute av innboksen og tallet i menyen, og lest; ligger under «Arkiv». Så tilbake igjen.
select test.er(faktura.innboks_uleste(), 1, 'én ulest før arkiveringen');
select faktura.arkiver_innboks(:'gammel', true);
select test.er(faktura.innboks_uleste(), 0, 'arkivert: ikke i tallet i menyen');
select test.er((faktura.admin_innboks()->>'totalt')::int, 1, 'én i innboksen');
select test.er(faktura.admin_innboks()->'eposter'->0->>'id', :'e1', 'den arkiverte er ikke i innboksen');
select test.er(jsonb_array_length(faktura.admin_innboks()->'eposter'), 1, 'bare den ene');
select test.er(faktura.admin_innboks()->'antall', '{"innboks": 1, "uleste": 0, "arkiv": 1}'::jsonb, 'tallene for fanene');
select test.er((faktura.admin_innboks(true)->>'totalt')::int, 1, 'én i arkivet');
select test.er(faktura.admin_innboks(true)->'eposter'->0->>'id', :'gammel', 'den arkiverte');
select test.er(faktura.admin_innboks(true)->'eposter'->0->>'arkivert', 'true', 'merket arkivert');
select test.er(faktura.admin_innboks_epost(:'gammel')->>'lest_av', 'Innboks Admin', 'arkivert er lest');
select test.er(faktura.admin_innboks_epost(:'gammel')->>'arkivert' is not null, true, 'når den ble arkivert');
-- Ulest i arkivet telles ikke i menyen, men står som ulest der.
select faktura.marker_innboks(:'gammel', false);
select test.er(faktura.innboks_uleste(), 0, 'ulest i arkivet telles ikke');
select test.er((faktura.admin_innboks(true)->>'uleste')::int, 1, 'ulest i arkivet');
select faktura.arkiver_innboks(:'gammel', false);
select test.er(faktura.innboks_uleste(), 1, 'tilbake i innboksen: ulest');
select test.er(faktura.admin_innboks_epost(:'gammel')->>'arkivert', null, 'ikke arkivert');
select test.er((faktura.admin_innboks()->>'totalt')::int, 2, 'to i innboksen igjen');
select test.er((faktura.admin_innboks(true)->>'totalt')::int, 0, 'arkivet er tomt');
select test.feiler(format('select faktura.arkiver_innboks(%L, true)', gen_random_uuid()), 'FA404');

-- Svaret (sendt gjennom Resend av API-et): lagres én gang, og står på e-posten og i lista.
select gen_random_uuid() as s1 \gset
select test.er(faktura.lagre_innboks_svar(:'s1', :'e1', array['svar@example.com'], null, 'Re: Spørsmål om faktura',
  'Hei! Den kommer i dag.', 're_svar_1'), true, 'svaret er lagret');
select test.er(faktura.lagre_innboks_svar(:'s1', :'e1', array['svar@example.com'], null, 'Re: Spørsmål om faktura',
  'Hei! Den kommer i dag.', 're_svar_1'), false, 'det samme svaret igjen');
select faktura.admin_innboks_epost(:'e1')->'svar' as svar \gset
select test.er(jsonb_array_length(:'svar'::jsonb), 1, 'ett svar');
select test.er((:'svar'::jsonb)->0->>'id', :'s1', 'svaret');
select test.er((:'svar'::jsonb)->0->>'sendt_av', 'Innboks Admin', 'sendt av');
select test.er((:'svar'::jsonb)->0->'til', '["svar@example.com"]'::jsonb, 'til');
select test.er((:'svar'::jsonb)->0->'kopi', '[]'::jsonb, 'uten kopi');
select test.er((:'svar'::jsonb)->0->>'tekst', 'Hei! Den kommer i dag.', 'teksten');
select test.er(faktura.admin_innboks()->'eposter'->0->>'besvart', 'true', 'besvart i lista');
select test.er(faktura.admin_innboks()->'eposter'->1->>'besvart', 'false', 'den andre er ikke besvart');
select test.feiler(format($$select faktura.lagre_innboks_svar(gen_random_uuid(), %L, array['x@example.com'], null, 'Re', 'x', null)$$, gen_random_uuid()), 'FA404');
select test.feiler(format($$select faktura.lagre_innboks_svar(gen_random_uuid(), %L, '{}', null, 'Re', 'x', null)$$, :'e1'), '23514');
select test.feiler(format($$select faktura.lagre_innboks_svar(gen_random_uuid(), %L, array['x@example.com'], null, 'Re', '', null)$$, :'e1'), '23514');

-- Videresendingen (sendt gjennom Resend av API-et): lagres én gang, sammen med svarene, med
-- vedleggene som ble med. Teksten kan være tom (bare e-posten sendes videre).
select gen_random_uuid() as v1 \gset
select test.er(faktura.lagre_innboks_videresending(:'v1', :'e1', array['kollega@example.com'], array['leder@example.com'],
  'Fwd: Spørsmål om faktura', '', array['faktura.pdf'], 're_videre_1'), true, 'videresendingen er lagret');
select test.er(faktura.lagre_innboks_videresending(:'v1', :'e1', array['kollega@example.com'], null,
  'Fwd: Spørsmål om faktura', '', null, 're_videre_1'), false, 'den samme videresendingen igjen');
select faktura.admin_innboks_epost(:'e1')->'svar' as svar \gset
select test.er(jsonb_array_length(:'svar'::jsonb), 2, 'svaret og videresendingen');
select test.er((:'svar'::jsonb)->0->>'type', 'svar', 'først svaret');
select test.er((:'svar'::jsonb)->0->'vedlegg', '[]'::jsonb, 'svaret uten vedlegg');
select test.er((:'svar'::jsonb)->1->>'id', :'v1', 'så videresendingen');
select test.er((:'svar'::jsonb)->1->>'type', 'videresending', 'typen');
select test.er((:'svar'::jsonb)->1->'til', '["kollega@example.com"]'::jsonb, 'til');
select test.er((:'svar'::jsonb)->1->'kopi', '["leder@example.com"]'::jsonb, 'kopi');
select test.er((:'svar'::jsonb)->1->>'tekst', '', 'uten egen tekst');
select test.er((:'svar'::jsonb)->1->'vedlegg', '["faktura.pdf"]'::jsonb, 'vedlegget som ble med');
select test.er((:'svar'::jsonb)->1->>'sendt_av', 'Innboks Admin', 'videresendt av');
select test.er(faktura.admin_innboks()->'eposter'->0->>'videresendt', 'true', 'videresendt i lista');
select test.er(faktura.admin_innboks()->'eposter'->0->>'besvart', 'true', 'fortsatt besvart');
select test.er(faktura.admin_innboks()->'eposter'->1->>'videresendt', 'false', 'den andre er ikke videresendt');
-- Bare videresendt er ikke besvart.
select test.er(faktura.lagre_innboks_videresending(gen_random_uuid(), :'gammel', array['kollega@example.com'], null, 'Fwd',
  'Se under.', null, null), true, 'den andre er videresendt');
select test.er(faktura.admin_innboks()->'eposter'->1->>'videresendt', 'true', 'videresendt');
select test.er(faktura.admin_innboks()->'eposter'->1->>'besvart', 'false', 'men ikke besvart');
select test.feiler(format($$select faktura.lagre_innboks_videresending(gen_random_uuid(), %L, array['x@example.com'], null, 'Fwd', '', null, null)$$, gen_random_uuid()), 'FA404');
select test.feiler(format($$select faktura.lagre_innboks_videresending(gen_random_uuid(), %L, '{}', null, 'Fwd', '', null, null)$$, :'e1'), '23514');
select test.feiler(format($$select faktura.lagre_innboks_videresending(gen_random_uuid(), %L, array['x@example.com'], null, 'Fwd', repeat('x', 100001), null, null)$$, :'e1'), '23514');
select test.feiler(format($$select faktura.lagre_innboks_videresending(gen_random_uuid(), %L, array['x@example.com'], null, 'Fwd', '', array_fill('a.pdf'::text, array[51]), null)$$, :'e1'), '23514');

-- Den daglige jobben sletter det som er eldre enn 12 måneder, med vedleggene.
\c :worker
select test.er(faktura.slett_gammel_innboks(), 1, 'den gamle');
select test.er(faktura.slett_gammel_innboks(), 0, 'ikke flere');
\c :api
select set_config('app.bruker_id', :'u', false);
select set_config('app.betrodd', 'on', false);
select test.er((faktura.admin_innboks()->>'totalt')::int, 1, 'én igjen');
select faktura.slett_innboks(:'e1');
select test.er((faktura.admin_innboks()->>'totalt')::int, 0, 'slettet');
select test.feiler(format('select faktura.slett_innboks(%L)', :'e1'), 'FA404');

-- Flere på én gang (avkrysset i lista): lest, ulest, arkiver, tilbake og slett. Svaret er hvor mange
-- som ble endret; e-post som er borte, hoppes over.
select faktura.motta_innboks_epost('re_innboks_3', now() - interval '3 minutes', 'a@example.com', null, null, 'Én', null)->>'id' as f1 \gset
select faktura.motta_innboks_epost('re_innboks_4', now() - interval '2 minutes', 'b@example.com', null, null, 'To', null)->>'id' as f2 \gset
select faktura.motta_innboks_epost('re_innboks_5', now() - interval '1 minute', 'c@example.com', null, null, 'Tre', null)->>'id' as f3 \gset
select test.er(faktura.innboks_uleste(), 3, 'tre nye, uleste');
select test.er(faktura.behandle_innboks(array[:'f1', :'f2']::uuid[], 'lest'), 2, 'to merket som lest');
select test.er(faktura.innboks_uleste(), 1, 'én ulest igjen');
select test.er(faktura.admin_innboks_epost(:'f1')->>'lest_av', 'Innboks Admin', 'lest av');
select faktura.admin_innboks_epost(:'f1')->>'lest' as f1_lest \gset
select test.er(faktura.behandle_innboks(array[:'f1', :'f3']::uuid[], 'lest'), 2, 'lest igjen, og en ny');
select test.er(faktura.admin_innboks_epost(:'f1')->>'lest', :'f1_lest', 'den første lesingen står');
select test.er(faktura.innboks_uleste(), 0, 'alle lest');
select test.er(faktura.behandle_innboks(array[:'f1', :'f2', :'f3']::uuid[], 'ulest'), 3, 'tre merket som ulest');
select test.er(faktura.innboks_uleste(), 3, 'tre uleste igjen');
select test.er(faktura.admin_innboks_epost(:'f1')->>'lest_av', null, 'ingen har lest');
-- Arkivert er også lest; de andre står.
select test.er(faktura.behandle_innboks(array[:'f2', :'f3']::uuid[], 'arkiver'), 2, 'to arkivert');
select test.er(faktura.admin_innboks()->'antall', '{"innboks": 1, "uleste": 1, "arkiv": 2}'::jsonb, 'tallene for fanene etter arkiveringen');
select test.er((faktura.admin_innboks(true)->>'uleste')::int, 0, 'de arkiverte er lest');
select test.er(faktura.admin_innboks_epost(:'f2')->>'lest_av', 'Innboks Admin', 'arkivert er lest av');
select test.er(faktura.admin_innboks_epost(:'f1')->>'arkivert', null, 'den som ikke var valgt, står i innboksen');
select test.er(faktura.behandle_innboks(array[:'f2']::uuid[], 'tilbake'), 1, 'én tilbake til innboksen');
select test.er(faktura.admin_innboks()->'antall', '{"innboks": 2, "uleste": 1, "arkiv": 1}'::jsonb, 'tallene for fanene etter flyttingen');
select test.er(faktura.admin_innboks_epost(:'f2')->>'lest' is not null, true, 'tilbake: fortsatt lest');
-- Slett: en som er borte, og en som står to ganger, telles ikke.
select test.er(faktura.behandle_innboks(array[:'f1', :'f3', :'f3', gen_random_uuid()::text]::uuid[], 'slett'), 2, 'to slettet');
select test.er((faktura.admin_innboks()->>'totalt')::int, 1, 'én igjen i innboksen');
select test.er(faktura.admin_innboks()->'eposter'->0->>'id', :'f2', 'den som ikke var valgt');
select test.er((faktura.admin_innboks(true)->>'totalt')::int, 0, 'den arkiverte er slettet');
select test.er(faktura.behandle_innboks(array[:'f1']::uuid[], 'lest'), 0, 'borte: ingenting å endre');
select test.er(faktura.behandle_innboks('{}', 'ulest'), 0, 'ingen valgt');
select test.feiler(format($$select faktura.behandle_innboks(array[%L]::uuid[], 'flytt')$$, :'f2'), 'FA400');
select test.feiler(format($$select faktura.behandle_innboks(array[%L]::uuid[], null)$$, :'f2'), 'FA400');
select test.feiler($$select faktura.behandle_innboks(array_fill(gen_random_uuid(), array[501]), 'lest')$$, 'FA400');
select test.er(faktura.behandle_innboks(array_fill(:'f2'::uuid, array[500]), 'slett'), 1, '500 er lov');
select test.er((faktura.admin_innboks()->>'totalt')::int, 0, 'tomt igjen');

\c :migrator
select test.er((select count(*) from faktura.innboks_vedlegg where epost_id = :'e1'), 0::bigint, 'vedleggene er borte med e-posten');
select test.er((select count(*) from faktura.innboks_svar where epost_id = :'e1'), 0::bigint, 'svarene er borte med e-posten');
drop schema test cascade;
\echo '  ok'
