-- A routing requirement describes installed classes. Graph wiring, weights and
-- references remain the responsibility of the existing profile and preflight checks.
create function director_comfy_requirements(plan jsonb) returns jsonb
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
      else false end) then return unknown; end if;
  elsif h3_count <> 1 or (boundary->>'h3NodeId') is distinct from h3_id then return unknown;
  elsif graph->h3_id->>'class_type'='MiniMaxH3ImageToVideo' then
    if mode is null or mode not in ('refmod-i2v','i2va-i2v','fl2va-i2v') then return unknown; end if;
  elsif mode is not null and mode <> 'r2v-2stage-veda' then return unknown;
  end if;
  return jsonb_build_object('version',1,'classes',classes);
end
$$;

create function director_stamp_comfy_requirements() returns trigger language plpgsql as $$
begin
  new.required_capabilities := coalesce(new.required_capabilities,'{}') ||
    jsonb_build_object('comfyInventory',director_comfy_requirements(new.plan_json));
  return new;
end
$$;
create trigger jobs_comfy_inventory_sync before insert or update of plan_json,adapter_id,required_capabilities on jobs
  for each row when (new.adapter_id='comfyui') execute function director_stamp_comfy_requirements();
-- Include earlier failed and active jobs that could be retried later, without
-- changing their approved plans, attempt history or job state.
update jobs set required_capabilities=required_capabilities where adapter_id='comfyui' and state not in ('cancelled','succeeded');

create function director_route_status(adapter text, req jsonb, caps jsonb, node_status text, heartbeat_at timestamptz)
returns text language plpgsql stable as $$
declare
  need jsonb := req->'comfyInventory';
  inv jsonb := caps->'comfyInventory';
  observed text := inv->>'checkedAt';
  observation_time timestamptz;
begin
  if node_status is distinct from 'online' then return 'offline'; end if;
  if adapter is distinct from 'comfyui' then
    return case when caps @> req then 'compatible' else 'missing_capabilities' end;
  end if;
  if need->'version' is distinct from '1'::jsonb or jsonb_typeof(need->'classes') is distinct from 'array' or need->'classes'='[]' then return 'requirements_unknown'; end if;
  if heartbeat_at is null or heartbeat_at not between statement_timestamp()-interval '45 seconds' and statement_timestamp()+interval '5 seconds' then return 'offline'; end if;
  if inv->'version' is distinct from '1'::jsonb or jsonb_typeof(inv->'probeId') is distinct from 'string' or btrim(inv->>'probeId')=''
     or jsonb_typeof(inv->'backendId') is distinct from 'string' or btrim(inv->>'backendId')=''
     or jsonb_typeof(inv->'classes') is distinct from 'array' or inv->'classes'='[]' then return 'inventory_unknown'; end if;
  if exists(select from jsonb_array_elements(inv->'classes') c where jsonb_typeof(c)<>'string' or c='""') then return 'inventory_unknown'; end if;
  if observed is null or observed !~ '^[0-9]{4}-[0-9]{2}-[0-9]{2}T[0-9]{2}:[0-9]{2}:[0-9]{2}([.][0-9]+)?(Z|[+-][0-9]{2}:[0-9]{2})$'
     or not pg_input_is_valid(observed,'timestamptz') then return 'inventory_unknown'; end if;
  observation_time := observed::timestamptz;
  if observation_time not between statement_timestamp()-interval '45 seconds' and statement_timestamp()+interval '5 seconds' then return 'inventory_stale'; end if;
  return case when caps @> req then 'compatible' else 'missing_capabilities' end;
end
$$;
