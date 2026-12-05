alter table jobs add column director_created_catalog boolean not null default false;

update jobs j
set director_created_catalog = true
from (
  select distinct on (idempotency_key) id
  from jobs
  where plan_json ? 'directorFields'
    and jsonb_typeof(plan_json->'directorFields') = 'object'
    and btrim(plan_json#>>'{directorFields,idempotencyKey}') = idempotency_key
    and idempotency_key <> ''
    and nullif(plan_json#>>'{directorFields,projectId}','') is null
    and nullif(plan_json#>>'{directorFields,sceneId}','') is null
    and nullif(plan_json#>>'{directorFields,shotId}','') is null
  order by idempotency_key, created_at, id
) earliest
where j.id = earliest.id;

create unique index jobs_director_created_catalog_idempotency_key_idx on jobs(idempotency_key) where director_created_catalog;
