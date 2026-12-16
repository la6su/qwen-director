-- 030: требования к инвентарю для пути workbench 'solar-blocking'.
--
-- Blocker : функция 026 director_comfy_requirements для любого плана с
-- boundary.workbenchKind вне четырёх[image] веток возвращала {"version":0},
-- поэтому solar-blocking job штамповался неизвестными требованиями, а
-- PgJobRepository.approve отклонял его с COMFY_REQUIREMENTS_UNKNOWN.
--
-- Это определение полностью повторяет логику 026 для всех остальных путей и
-- добавляет одну ветку 'solar-blocking': требуются ключевые классы графа,
-- включая пару Steppe-апскейлеров. Строки и файлы старых миграций не меняются;
-- триггер director_stamp_comfy_requirements (026) вызывает ту же функцию,
-- которая здесь заменяется через CREATE OR REPLACE (сигнатура не меняется).
--
-- Повторное применение безопасно: runner применяет файл ровно один раз,
-- а CREATE OR REPLACE идемпотентен.

create or replace function director_comfy_requirements(plan jsonb) returns jsonb
language plpgsql immutable as $$
declare
  graph jsonb := plan #> '{workflowProfile,graph}';
  boundary jsonb := plan #> '{workflowProfile,boundary}';
  kind text := boundary->>'workbenchKind';
  mode text := boundary->>'mode';
  unknown constant jsonb := '{"version":0,"classes":[]}';
  classes text[];
  h3_count integer;
  h3_id text;
begin
  if jsonb_typeof(graph) is distinct from 'object' or graph = '{}' then return unknown; end if;
  if exists (select from jsonb_each(graph) n where jsonb_typeof(n.value->'class_type') is distinct from 'string'
             or btrim(n.value->>'class_type')='') then return unknown; end if;
  select array_agg(distinct c order by c), count(*) filter (where h3), min(key) filter (where h3)
    into classes,h3_count,h3_id
    from (select key,value->>'class_type' c,value->>'class_type' in ('MiniMaxH3ImageToVideo','MiniMaxH3ReferenceToVideo') h3 from jsonb_each(graph)) nodes;
  if kind is not null then
    if h3_count <> 0 or mode is not null then return unknown; end if;
    if not (case
      when kind in ('actor','scene','prop','layout') then classes @> array['LoadImage','SaveImage']
      when kind='refmod-create' then classes @> array['H3RefModCreateFromFolder','VAELoader']
      when kind='image-edit' then classes @> array['TextEncodeQwenImage21','LoadImage','SaveImageAdvanced']
      when kind='image-generate' then classes @> array['TextEncodeQwenImage21','EmptyLatentImage','KSampler','SaveImageAdvanced']
      when kind='solar-blocking' then classes @> array['UNETLoader','SolarRendererLoraLoader','LoraLoaderModelOnly','CLIPLoader','VAELoader','LoadVideo','LoadImage','SolarRendererConditioning','SolarRendererModel','SteppeLoadUpscaler','SteppeUpscaleLatent','SaveVideo']
      else false end) then return unknown; end if;
  elsif h3_count <> 1 or (boundary->>'h3NodeId') is distinct from h3_id then return unknown;
  elsif graph->h3_id->>'class_type'='MiniMaxH3ImageToVideo' then
    if mode is null or mode not in ('refmod-i2v','i2va-i2v','fl2va-i2v') then return unknown; end if;
  elsif mode is not null and mode <> 'r2v-2stage-veda' then return unknown;
  end if;
  return jsonb_build_object('version',1,'classes',classes);
end
$$;
