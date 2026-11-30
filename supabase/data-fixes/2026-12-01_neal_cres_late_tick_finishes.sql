-- KO - Neal Cres: correct the actual finish dates stamped by late ticks
-- Written 2026-12-01. Run once in the Supabase SQL editor.
--
-- On 25 and 27 Nov 2026 the site manager ticked off 72 tasks after their
-- planned finish. The app recorded each one as finishing on the day it was
-- ticked, which stretched those bars and moved the tasks after them. This puts
-- each actual finish back to the task's planned finish (where the Gantt drew it
-- just before the tick), the same date the fixed app now records for a late tick.
--
-- Only actual_finish changes. Planned dates, % complete and actual starts are
-- untouched, so the published-programme lock is not tripped.
-- Each row only updates if it still holds the stamped date, so a task changed
-- since then is skipped, and running this twice does nothing the second time.
-- Every corrected task gets a task_change_log row (changed by Tim), so its
-- history shows the correction.
--
-- Expected result: tasks_fixed = 72, history_rows = 72.
-- Not covered: tasks ticked done EARLY or before the task ahead of them was
-- finished (27 Nov) - those need the site manager to confirm first.

begin;

with fix(task_id, stamped_finish, planned_finish) as (
  values
    ('9e420133-777f-4623-a56c-f60e5fe773b1'::uuid, '2026-11-25'::date, '2026-11-02'::date), -- 1.2.7 Surveyor 2nd Visit - Mark out drainage, connection points
    ('6fae6f0e-a0e7-4cc0-9a84-6bc49887b742'::uuid, '2026-11-25'::date, '2026-11-10'::date), -- 1.2.9 Engineer Civil Stormwater Inspection
    ('2080ba8e-4db1-4804-ba36-104aecb98d76'::uuid, '2026-11-25'::date, '2026-11-11'::date), -- 1.2.10 Backfilling of Service Trench in Compacted Layers
    ('81060282-57cf-4f57-973a-ceba0f78de0f'::uuid, '2026-11-25'::date, '2026-11-12'::date), -- 1.2.11.1 Cut & prep to height
    ('63a088c0-ba12-4852-8234-caee7274afcf'::uuid, '2026-11-25'::date, '2026-11-02'::date), -- 1.3.1 Surveyor 2nd Visit - Mark out drainage, connection points, manholes, retaining walls & Foundation Set-outs
    ('f5ab5284-680a-48a7-b009-9c0fb35a1d4f'::uuid, '2026-11-25'::date, '2026-11-03'::date), -- 1.3.2 Demo of Perimeter Fences
    ('00809b18-2264-40d5-afcc-53fce1ecb375'::uuid, '2026-11-25'::date, '2026-11-17'::date), -- 1.3.3 Perimeter Fences and Replacement
    ('a857e667-bc0b-4e77-a949-02e38abad10e'::uuid, '2026-11-25'::date, '2026-10-15'::date), -- 1.4.1.1 Profiles & set out
    ('9cd73f21-4d85-46f1-9e32-aca60a4c2702'::uuid, '2026-11-25'::date, '2026-10-27'::date), -- 1.4.1.5 Sand blinding
    ('def3e513-9523-4a81-88a9-9863778a2de4'::uuid, '2026-11-25'::date, '2026-10-27'::date), -- 1.4.1.6 Box foundation
    ('edb2921c-43df-4f44-bb18-5eb0549c6532'::uuid, '2026-11-25'::date, '2026-10-27'::date), -- 1.4.1.7 Install DPM
    ('65c661cc-6a9f-4613-83bc-71bdfcf46c19'::uuid, '2026-11-25'::date, '2026-10-28'::date), -- 1.4.1.8 Poly pods install
    ('d71aae04-2e67-417a-9cc4-c804feb25fd6'::uuid, '2026-11-25'::date, '2026-10-29'::date), -- 1.4.1.9 Install steel for foundation beams
    ('02718b6c-1c1d-48e9-acf5-ba070e55bec2'::uuid, '2026-11-25'::date, '2026-10-30'::date), -- 1.4.1.10 Consentium pre-pour inspection
    ('9e143268-cdde-46d4-9dd2-47bf8515f3cb'::uuid, '2026-11-25'::date, '2026-10-30'::date), -- 1.4.1.11 Structural engineer pre-pour inspection/Survey cert inspection
    ('5b80e5e4-2768-4098-ace2-f55641eae463'::uuid, '2026-11-25'::date, '2026-11-02'::date), -- 1.4.1.12 Foundation/Slab pour
    ('660f7246-af64-4f28-9177-1b622b3aa431'::uuid, '2026-11-25'::date, '2026-11-02'::date), -- 1.4.1.13 Strip Boxing
    ('7104ce90-6d6f-4918-8a4d-6cc525b49457'::uuid, '2026-11-27'::date, '2026-11-26'::date), -- 1.4.2.2 Install site bottom plate - Erect ground floor framing + Intertenancy Wall
    ('84471c17-0f00-4716-bca6-d4d71576ae2c'::uuid, '2026-11-25'::date, '2026-11-02'::date), -- 1.5.1.5 Sand blinding
    ('f3689857-ff87-43d3-8674-366b3150c85b'::uuid, '2026-11-25'::date, '2026-11-02'::date), -- 1.5.1.6 Box foundation
    ('2b8e2bf9-73c3-405a-957a-52f1bd4d882c'::uuid, '2026-11-25'::date, '2026-11-03'::date), -- 1.5.1.7 Poly pods install
    ('15e46256-2140-4281-8503-3fb08792444c'::uuid, '2026-11-25'::date, '2026-11-03'::date), -- 1.5.1.8 Install DPM
    ('4c275b7b-5569-426b-bffe-65105f1da508'::uuid, '2026-11-25'::date, '2026-11-04'::date), -- 1.5.1.9 Install steel for foundation beams & Piles
    ('beded349-293c-457c-86c6-ed6504d3dc93'::uuid, '2026-11-25'::date, '2026-11-04'::date), -- 1.5.1.10 Consentium pre-pour inspection
    ('efe7d2d1-254b-45c0-af17-38421d19f42c'::uuid, '2026-11-25'::date, '2026-11-04'::date), -- 1.5.1.11 Structural engineer pre-pour inspection/Survey cert inspection
    ('5ab51dcc-0ec7-4cba-8cc5-373648482312'::uuid, '2026-11-25'::date, '2026-11-09'::date), -- 1.5.1.12 Foundation/Slab pour
    ('8e9e9918-b5ab-44d6-babc-2de4baeecbbf'::uuid, '2026-11-25'::date, '2026-11-10'::date), -- 1.5.1.13 Strip Boxing
    ('8e7bbb13-b168-4573-b808-bfb115496410'::uuid, '2026-11-25'::date, '2026-11-11'::date), -- 1.5.2.1 Frame delivery
    ('d335888f-7d68-415b-8b7e-d33e229fd379'::uuid, '2026-11-25'::date, '2026-11-12'::date), -- 1.5.2.2 Install site bottom plate - Erect ground floor framing + Intertenancy Wall
    ('0b52e1c2-bc6b-4be7-8798-d17135b0127b'::uuid, '2026-11-25'::date, '2026-11-13'::date), -- 1.5.2.3 Plumb, straighten & fix first floor wall framing
    ('b6fb17e5-4148-481c-a2bf-d2b1c688622d'::uuid, '2026-11-25'::date, '2026-11-13'::date), -- 1.5.2.4 Scaffolding -first lift
    ('e042e2e3-0739-4da7-ac9a-e4f87a97afd0'::uuid, '2026-11-25'::date, '2026-11-17'::date), -- 1.5.2.5 Midfloor Construction
    ('89e40db3-b61f-43bb-a7eb-fe5ff686c65a'::uuid, '2026-11-25'::date, '2026-11-18'::date), -- 1.5.2.6 Flooring
    ('41a10e59-2a44-4117-b1ff-6299dcada1e2'::uuid, '2026-11-25'::date, '2026-11-20'::date), -- 1.5.2.7 Erect first level frames
    ('4eb5f8ee-70b8-4cec-bc34-7848520fedfb'::uuid, '2026-11-27'::date, '2026-11-23'::date), -- 1.5.2.8 Plumb, straighten & fix second floor wall framing
    ('43b64d85-7caa-4799-9b1b-f34d97a6b869'::uuid, '2026-11-27'::date, '2026-11-23'::date), -- 1.5.2.9 Scaffold- final lift including roof edge protection
    ('50604a96-caa8-4590-889f-7a7615044cf2'::uuid, '2026-11-27'::date, '2026-11-23'::date), -- 1.5.2.10 Install safety nets
    ('df7a95a1-340c-4dd5-bd73-b2d9d6d70240'::uuid, '2026-11-27'::date, '2026-11-23'::date), -- 1.5.2.11 Truss Delivery
    ('51d886f7-e2ad-4238-ac45-13a93aa50c79'::uuid, '2026-11-27'::date, '2026-11-25'::date), -- 1.5.2.12 Install Truss +Purlins +Bracing
    ('bed4a193-95e1-4c43-b5fa-29bd3a2b8696'::uuid, '2026-11-27'::date, '2026-11-25'::date), -- 1.5.2.13 Consentium-Framing Inspection
    ('2e0978b9-6183-44d4-b972-2cb8683e7058'::uuid, '2026-11-25'::date, '2026-10-27'::date), -- 1.6.1.5 Sand blinding
    ('69f2787d-caf3-4ef8-b67d-f23393efb946'::uuid, '2026-11-25'::date, '2026-10-27'::date), -- 1.6.1.6 Box foundation
    ('fdabbba1-8b63-4223-a499-31c6991b3a56'::uuid, '2026-11-25'::date, '2026-10-28'::date), -- 1.6.1.7 Install DPM
    ('233befde-7707-499d-a304-8839021979d8'::uuid, '2026-11-25'::date, '2026-10-28'::date), -- 1.6.1.8 Install poly pods
    ('fbd9e985-1864-4956-a8c7-72af134f957f'::uuid, '2026-11-25'::date, '2026-10-29'::date), -- 1.6.1.9 Install steel for foundation beams
    ('bf351360-c686-4f94-a14b-8aa251f62eab'::uuid, '2026-11-25'::date, '2026-10-30'::date), -- 1.6.1.10 Install Mesh
    ('f5c6ece4-ad04-4da6-b58b-c6a0b34f8741'::uuid, '2026-11-25'::date, '2026-10-30'::date), -- 1.6.1.11 Consentium pre-pour inspection
    ('57971b41-1604-45e8-972d-52339c5d977d'::uuid, '2026-11-25'::date, '2026-10-30'::date), -- 1.6.1.12 Structural engineer pre-pour inspection/survey cert inspection
    ('2a3496f3-bd9e-4263-b577-7f06a8476c78'::uuid, '2026-11-25'::date, '2026-11-02'::date), -- 1.6.1.13 Foundation/Slab pour
    ('29e901e4-98be-407b-abb3-2fead15b7239'::uuid, '2026-11-25'::date, '2026-11-03'::date), -- 1.6.1.14 Strip Boxing
    ('a6a68145-463d-4b0d-b631-10de8bd28307'::uuid, '2026-11-25'::date, '2026-11-02'::date), -- 1.6.1.15 Saw cuts to slab
    ('8471f03a-d941-459f-9988-de619b5c516a'::uuid, '2026-11-27'::date, '2026-11-23'::date), -- 1.6.2.1 Frame delivery
    ('7b7f6c2c-9f5f-496f-8646-f8ec229a69c2'::uuid, '2026-11-27'::date, '2026-11-25'::date), -- 1.6.2.2 Plumb, straighten & fix first floor wall framing
    ('ca72c7d5-cf0b-4e30-8408-08afabc61907'::uuid, '2026-11-27'::date, '2026-11-26'::date), -- 1.6.2.3 Scaffolding & Safety nets
    ('e484bf42-5390-4da1-90e0-9bd1a123b5b6'::uuid, '2026-11-27'::date, '2026-11-26'::date), -- 1.6.2.4 Truss Delivery & Set out
    ('1e4528bf-0532-4761-8e1c-72241ec1d877'::uuid, '2026-11-25'::date, '2026-11-02'::date), -- 1.7.1.5 Sand blinding
    ('15733183-b9dd-4407-8807-28d0af80bf81'::uuid, '2026-11-25'::date, '2026-11-03'::date), -- 1.7.1.6 Box foundation
    ('69f9580d-c22f-45ce-ba3f-d117f710f75c'::uuid, '2026-11-25'::date, '2026-11-03'::date), -- 1.7.1.7 Install DPM
    ('09ef9b5c-d059-4dfc-8ac6-b75740e4f110'::uuid, '2026-11-25'::date, '2026-11-04'::date), -- 1.7.1.8 Install poly pods
    ('3ef998db-ef10-4a00-8a9a-9f14cf8effa8'::uuid, '2026-11-25'::date, '2026-11-06'::date), -- 1.7.1.9 Install steel for foundation beams
    ('5689ac7b-e07b-4673-99e1-ead2381ccd49'::uuid, '2026-11-25'::date, '2026-11-06'::date), -- 1.7.1.10 Consentium pre-pour inspection
    ('c0e5f1a0-c6fc-4e8c-817a-ed03a6e3ebe9'::uuid, '2026-11-25'::date, '2026-11-06'::date), -- 1.7.1.11 Structural engineer pre-pour inspection/survey cert inspection
    ('67862dea-3dc1-431c-89fa-b374e41070aa'::uuid, '2026-11-25'::date, '2026-11-09'::date), -- 1.7.1.12 Foundation/Slab pour
    ('1aa943a7-fc83-4c12-a0e1-6bb5656514b8'::uuid, '2026-11-25'::date, '2026-11-10'::date), -- 1.7.1.13 Strip Boxing
    ('78dabc9b-9003-45a0-a82f-2d262549f7bf'::uuid, '2026-11-25'::date, '2026-11-10'::date), -- 1.7.1.14 Saw cuts to slab
    ('316ad901-cb37-4ca0-81df-a8b0771de948'::uuid, '2026-11-27'::date, '2026-11-11'::date), -- 1.7.2.1 Frame delivery
    ('b98dfe38-4c57-414f-8495-32ccb1efb5a0'::uuid, '2026-11-27'::date, '2026-11-13'::date), -- 1.7.2.2 Plumb, straighten & fix first floor wall framing
    ('218fac65-74ae-4c3c-bbbb-bb25a4783878'::uuid, '2026-11-27'::date, '2026-11-16'::date), -- 1.7.2.3 Scaffolding & Safety nets
    ('5c1655d6-e73b-46b8-bd99-98acc0c55880'::uuid, '2026-11-27'::date, '2026-11-16'::date), -- 1.7.2.4 Truss Delivery & Set out
    ('41377660-fe3f-4c10-93e1-c83fc726f1cb'::uuid, '2026-11-27'::date, '2026-11-23'::date), -- 1.7.2.5 Install Truss +Purlins +Bracing
    ('99e3b255-f8a1-4993-af5e-56a6e8abb7c7'::uuid, '2026-11-27'::date, '2026-11-23'::date), -- 1.7.2.6 Consentium-Framing Inspection
    ('b819ed6d-fc1f-4272-914a-d07466ad3bee'::uuid, '2026-11-27'::date, '2026-11-26'::date)  -- 1.7.3.1 Roof cladding
),
upd as (
  update public.tasks t
     set actual_finish = f.planned_finish
    from fix f
   where t.id = f.task_id
     and t.project_id = '2e89f7e9-72c1-460e-89a0-4bb671bde311'
     and t.percent_complete >= 100
     and t.actual_finish = f.stamped_finish
  returning t.id, t.project_id, f.stamped_finish, f.planned_finish
),
logged as (
  insert into public.task_change_log
    (task_id, project_id, field_changed, old_value, new_value, changed_by, trigger_task_id)
  select id, project_id, 'actual_finish', stamped_finish::text, planned_finish::text,
         'beecf33b-b2ea-4c8a-972b-43a9e748ab74'::uuid, null
    from upd
  returning 1
)
select (select count(*) from upd)    as tasks_fixed,
       (select count(*) from logged) as history_rows;

commit;
