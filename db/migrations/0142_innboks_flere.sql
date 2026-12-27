-- 0142_innboks_flere.sql
-- Innboksen for plattformen (0132_innboks.sql, 0140_innboks_arkiv_svar.sql): plattformadministratoren
-- krysser av for flere e-poster i lista og merker dem som lest eller ulest, arkiverer dem, flytter dem
-- tilbake til innboksen eller sletter dem, alle på én gang.
--
-- Det samme som for én e-post (marker_innboks, arkiver_innboks og slett_innboks), men e-post som er
-- borte (slettet av en annen plattformadministrator i mellomtiden), hoppes over i stedet for å gi
-- feil. Svaret er hvor mange av de valgte som ble endret eller slettet. Lista viser de nyeste 300, så
-- «Velg alle» er aldri mer enn 300; høyst 500 om gangen.

create function faktura.behandle_innboks(_ider uuid[], _handling text) returns int
language plpgsql security definer set search_path = '' as $$
declare
  _antall int := 0;
begin
  if not faktura.er_betrodd() then raise exception 'Ingen tilgang' using errcode = 'FA403'; end if;
  if coalesce(cardinality(_ider), 0) > 500 then
    raise exception 'Velg høyst 500 e-poster om gangen' using errcode = 'FA400';
  end if;
  case _handling
    -- Lest: den første som leste, står.
    when 'lest' then
      update faktura.innboks
         set lest = coalesce(lest, now()),
             lest_av = coalesce(lest_av, faktura.bruker_id())
       where id = any(_ider);
      get diagnostics _antall = row_count;
    when 'ulest' then
      update faktura.innboks set lest = null, lest_av = null where id = any(_ider);
      get diagnostics _antall = row_count;
    -- Arkivert er også lest.
    when 'arkiver' then
      update faktura.innboks
         set arkivert = coalesce(arkivert, now()),
             lest = coalesce(lest, now()),
             lest_av = case when lest is null then faktura.bruker_id() else lest_av end
       where id = any(_ider);
      get diagnostics _antall = row_count;
    when 'tilbake' then
      update faktura.innboks set arkivert = null where id = any(_ider);
      get diagnostics _antall = row_count;
    -- Vedleggene og svarene slettes med e-posten.
    when 'slett' then
      delete from faktura.innboks where id = any(_ider);
      get diagnostics _antall = row_count;
    else
      raise exception 'Ukjent handling for innboksen: %', coalesce(_handling, '(ingen)') using errcode = 'FA400';
  end case;
  return _antall;
end $$;

revoke all on function faktura.behandle_innboks(uuid[], text) from public;
grant execute on function faktura.behandle_innboks(uuid[], text) to faktura_app;
