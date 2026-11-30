-- KO - 26 Plowman Cres: undo the date shifts from late ticks on 25 Nov 2026
-- Written 2026-12-01. Run once in the Supabase SQL editor.
--
-- On 25 Nov tasks in two units' foundations were ticked off after their planned
-- finish. The app recorded each as finishing that day, and because the person
-- ticking was an admin, it also SAVED the moved dates: the ticked tasks were
-- stretched to 25 Nov and the tasks after them pushed to 25 Nov - 3 Dec.
-- This puts the 21 affected tasks back where the fixed app would have left
-- them: ticked tasks finish on their planned finish, and planned dates return to
-- their values before 25 Nov. Overall completion stays 15 Mar 2027.
--
-- The unticked Unit 1.7 foundation tasks (1.7.1.3 - 1.7.1.9) go back to 10-17 Nov,
-- so they will show as overdue until they're ticked off or re-planned.
--
-- The programme is published, and its lock only lets admins change planned dates.
-- The SQL editor isn't signed in as anyone, so this transaction acts as Tim
-- (admin) - set_config(..., true) lasts only until commit.
-- Each task only updates if all five dates still match what they were when this
-- was written, so a task changed since then is skipped, and running this twice
-- does nothing the second time. Every changed field gets a task_change_log row
-- (changed by Tim), so the task history shows the correction.
--
-- Expected result: tasks_fixed = 21, history_rows = 58.

begin;

select set_config('request.jwt.claims',
  '{"sub":"beecf33b-b2ea-4c8a-972b-43a9e748ab74","role":"authenticated"}', true);

with fix(task_id,
         cur_start, cur_end, cur_duration, cur_actual_start, cur_actual_finish,
         new_start, new_end, new_duration, new_actual_start, new_actual_finish) as (
  values
    ('de61820c-3fda-40f5-9fd6-ce9fc88a474d'::uuid, '2026-11-11'::date, '2026-11-25'::date, 11::numeric, null::date, null::date,   '2026-11-11'::date, '2026-11-18'::date, 6::numeric, null::date, null::date), -- 1.6.1 FOUNDATION ESTABLISHMENT
    ('ee7a786d-9b4f-411d-ae49-65fda1481511'::uuid, '2026-11-11'::date, '2026-11-25'::date, 0.5::numeric, '2026-11-11'::date, '2026-11-25'::date,   '2026-11-11'::date, '2026-11-11'::date, 0.5::numeric, '2026-11-11'::date, '2026-11-11'::date), -- 1.6.1.1 Profiles & set out
    ('50e3e5f1-0dd6-4e42-adde-14d2bd4eca59'::uuid, '2026-11-25'::date, '2026-11-25'::date, 0.5::numeric, '2026-11-25'::date, '2026-11-25'::date,   '2026-11-11'::date, '2026-11-11'::date, 0.5::numeric, '2026-11-11'::date, '2026-11-11'::date), -- 1.6.1.2 Sand blinding
    ('f12098a6-6ef1-418d-a5a8-040476c7359b'::uuid, '2026-11-11'::date, '2026-11-25'::date, 1::numeric, '2026-11-11'::date, '2026-11-25'::date,   '2026-11-11'::date, '2026-11-11'::date, 1::numeric, '2026-11-11'::date, '2026-11-11'::date), -- 1.6.1.3 Box foundation
    ('aaf0aa03-f917-438e-8f56-68b497584fb6'::uuid, '2026-11-25'::date, '2026-11-25'::date, 0.5::numeric, '2026-11-25'::date, '2026-11-25'::date,   '2026-11-12'::date, '2026-11-12'::date, 0.5::numeric, '2026-11-12'::date, '2026-11-12'::date), -- 1.6.1.4 Install DPM
    ('84cc5f4b-ea3d-40c7-a627-92f4c04a6d5e'::uuid, '2026-11-25'::date, '2026-11-25'::date, 1::numeric, '2026-11-25'::date, '2026-11-25'::date,   '2026-11-12'::date, '2026-11-13'::date, 1::numeric, '2026-11-12'::date, '2026-11-13'::date), -- 1.6.1.5 Install steel for foundation and piles
    ('a295e082-3db7-44cb-816e-6b1ad402c7fd'::uuid, '2026-11-25'::date, '2026-11-25'::date, 1::numeric, '2026-11-25'::date, '2026-11-25'::date,   '2026-11-13'::date, '2026-11-16'::date, 1::numeric, '2026-11-13'::date, '2026-11-16'::date), -- 1.6.1.6 Install Mesh
    ('fa930a8c-201f-49ac-bf29-7b1da0429570'::uuid, '2026-11-25'::date, '2026-11-25'::date, 0.5::numeric, '2026-11-25'::date, '2026-11-25'::date,   '2026-11-16'::date, '2026-11-16'::date, 0.5::numeric, '2026-11-16'::date, '2026-11-16'::date), -- 1.6.1.7 Consentium pre-pour inspection
    ('4fbc9782-190d-49bb-bb07-5d57e75839bd'::uuid, '2026-11-25'::date, '2026-11-25'::date, 0.5::numeric, '2026-11-25'::date, '2026-11-25'::date,   '2026-11-16'::date, '2026-11-16'::date, 0.5::numeric, '2026-11-16'::date, '2026-11-16'::date), -- 1.6.1.8 Structural engineer pre-pour inspection/survey cert inspection
    ('03999e91-0fc9-42e7-b0d5-072c6b9166bf'::uuid, '2026-11-25'::date, '2026-11-25'::date, 1::numeric, '2026-11-25'::date, '2026-11-25'::date,   '2026-11-17'::date, '2026-11-17'::date, 1::numeric, '2026-11-17'::date, '2026-11-17'::date), -- 1.6.1.9 Foundation/Slab pour
    ('ecec6ff3-a643-4362-9455-77db79b62a9c'::uuid, '2026-11-25'::date, '2026-11-25'::date, 0.5::numeric, '2026-11-25'::date, '2026-11-25'::date,   '2026-11-18'::date, '2026-11-18'::date, 0.5::numeric, '2026-11-18'::date, '2026-11-18'::date), -- 1.6.1.10 Strip Boxing
    ('0fe7f1f1-fa27-4808-ab27-aa069f532f29'::uuid, '2026-11-25'::date, '2026-11-25'::date, 0.5::numeric, null::date, null::date,   '2026-11-17'::date, '2026-11-17'::date, 0.5::numeric, null::date, null::date), -- 1.6.1.11 Saw cuts to slab
    ('d0091b46-1475-49a6-bc5c-27f441651343'::uuid, '2026-11-06'::date, '2026-12-03'::date, 20::numeric, null::date, null::date,   '2026-11-06'::date, '2026-11-17'::date, 8::numeric, null::date, null::date), -- 1.7.1 FOUNDATION ESTABLISHMENT
    ('96ee96e8-cc04-4e53-ab48-bdf0ac9d1213'::uuid, '2026-11-09'::date, '2026-11-25'::date, 1::numeric, '2026-11-09'::date, '2026-11-25'::date,   '2026-11-09'::date, '2026-11-09'::date, 1::numeric, '2026-11-09'::date, '2026-11-09'::date), -- 1.7.1.2 Boxing
    ('2fb0e540-2f71-4c31-93fa-22d8b067f466'::uuid, '2026-11-26'::date, '2026-11-26'::date, 1::numeric, null::date, null::date,   '2026-11-10'::date, '2026-11-10'::date, 1::numeric, null::date, null::date), -- 1.7.1.3 Sand blinding and laying DPC
    ('6e6d9394-fcea-4d67-8f8a-ccd58c63efea'::uuid, '2026-11-27'::date, '2026-11-27'::date, 1::numeric, null::date, null::date,   '2026-11-11'::date, '2026-11-11'::date, 1::numeric, null::date, null::date), -- 1.7.1.4 Install steel for foundation beams & Piles
    ('bc4f30e6-af28-4712-8baf-95e369155808'::uuid, '2026-11-30'::date, '2026-11-30'::date, 0.5::numeric, null::date, null::date,   '2026-11-12'::date, '2026-11-12'::date, 0.5::numeric, null::date, null::date), -- 1.7.1.5 Consentium pre-pour inspection
    ('c9a12ffa-2c8c-4701-bfa3-c5cc19e3b6ff'::uuid, '2026-11-30'::date, '2026-11-30'::date, 0.5::numeric, null::date, null::date,   '2026-11-12'::date, '2026-11-12'::date, 0.5::numeric, null::date, null::date), -- 1.7.1.6 Structural engineer pre-pour inspection/Survey cert inspection
    ('45944bf9-d446-46a1-9d2d-29432a923610'::uuid, '2026-11-30'::date, '2026-12-01'::date, 1::numeric, null::date, null::date,   '2026-11-12'::date, '2026-11-13'::date, 1::numeric, null::date, null::date), -- 1.7.1.7 Foundation/Slab pour
    ('3af3d56c-8bfc-4039-b4bd-bc52f82a8b99'::uuid, '2026-12-01'::date, '2026-12-01'::date, 0.5::numeric, null::date, null::date,   '2026-11-13'::date, '2026-11-13'::date, 0.5::numeric, null::date, null::date), -- 1.7.1.8 Strip Boxing
    ('35f2e823-769a-4e6b-9fa3-67ba8a6e29d1'::uuid, '2026-12-01'::date, '2026-12-03'::date, 2::numeric, null::date, null::date,   '2026-11-13'::date, '2026-11-17'::date, 2::numeric, null::date, null::date)  -- 1.7.1.9 Block foundation IT wall
),
upd as (
  update public.tasks t
     set start_date    = f.new_start,
         end_date      = f.new_end,
         duration      = f.new_duration,
         actual_start  = f.new_actual_start,
         actual_finish = f.new_actual_finish
    from fix f
   where t.id = f.task_id
     and t.project_id = '853e7e34-ceb8-4024-813c-3aa5ca952a6b'
     and t.start_date    is not distinct from f.cur_start
     and t.end_date      is not distinct from f.cur_end
     and t.duration      is not distinct from f.cur_duration
     and t.actual_start  is not distinct from f.cur_actual_start
     and t.actual_finish is not distinct from f.cur_actual_finish
  returning t.id, t.project_id, f.*
),
logged as (
  insert into public.task_change_log
    (task_id, project_id, field_changed, old_value, new_value, changed_by, trigger_task_id)
  select u.id, u.project_id, c.field, c.old_value, c.new_value,
         'beecf33b-b2ea-4c8a-972b-43a9e748ab74'::uuid, null
    from upd u
    cross join lateral (values
      ('start_date',    u.cur_start::text,         u.new_start::text),
      ('end_date',      u.cur_end::text,           u.new_end::text),
      ('duration',      u.cur_duration::text,      u.new_duration::text),
      ('actual_start',  u.cur_actual_start::text,  u.new_actual_start::text),
      ('actual_finish', u.cur_actual_finish::text, u.new_actual_finish::text)
    ) as c(field, old_value, new_value)
   where c.old_value is distinct from c.new_value
  returning 1
)
select (select count(*) from upd)    as tasks_fixed,
       (select count(*) from logged) as history_rows;

commit;
