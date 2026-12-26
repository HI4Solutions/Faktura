-- 0136_avtaler_1_1.sql
-- Versjon 1.1 av bruksvilkårene og databehandleravtalen (landingsside/vilkar.html og
-- databehandleravtale.html, 26.12.2026): MedInnova AS med adressen, modulene uten Regnskap,
-- avtaleinngåelsen, mislighold (ny § 13 i bruksvilkårene), slettingen, kategoriene av
-- personopplysninger og sikkerhetstiltakene, slik tjenesten virker i dag.
--
-- Organisasjonene har godtatt 1.0, så avtaler_godtatt blir usann til en eier eller administrator
-- godtar 1.1 i appen. Godkjenningene av 1.0 blir liggende.
update faktura.avtaler set versjon = '1.1', oppdatert = '2026-12-26'
 where type in ('vilkar', 'databehandleravtale');
