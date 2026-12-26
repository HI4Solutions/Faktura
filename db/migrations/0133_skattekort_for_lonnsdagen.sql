-- 0133_skattekort_for_lonnsdagen.sql
-- Endringene i skattekortene hentes den 1., 10. og 20. i måneden, og også tre dager før
-- lønnsdagen når en lønnskjøring ikke er godkjent, så nye skattekort kommer med i lønnen
-- (server/src/skattekort.ts, docs/skattekort.md). Den daglige jobben legger hentingen i kø.
--
-- skattekort_henting: dagen workeren sist la endringene i kø for organisasjonen. Før lønnsdagen
-- legges de i kø bare når de ikke er lagt i kø siden tre dager før lønnsdagen: én gang før hver
-- lønnsdag, og blir den morgenen hoppet over, en av de neste morgenene fram til lønnsdagen. Bare
-- workeren ser og skriver tabellen.

create table faktura.skattekort_henting (
  org_id uuid primary key references faktura.organisasjoner(id) on delete cascade,
  planlagt date not null
);
alter table faktura.skattekort_henting enable row level security;
create policy skattekort_henting_system on faktura.skattekort_henting for all using (faktura.er_system()) with check (faktura.er_system());
grant select, insert, update on faktura.skattekort_henting to faktura_system;
