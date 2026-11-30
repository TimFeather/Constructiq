/**
 * ScheduleUpdateService — Single Source of Truth for all schedule mutations.
 *
 * ALL task edits that affect scheduling MUST go through this service.
 * No component may call Task.update() directly for
 * date/duration/dependency/constraint/progress changes.
 *
 * Pipeline for every mutation:
 *   1. Merge the change into the in-memory task list
 *   2. Run the full schedule engine (CPM + rollup) with the project calendar
 *   3. Compute all patches (every task whose dates/duration changed)
 *   4. Persist: the edited task directly, the cascade in ONE bulk round trip
 *   5. Write the audit trail (task_change_log): the direct edit rows carry
 *      changed_by; engine-cascaded rows carry changed_by = null and
 *      trigger_task_id = the task whose edit kicked off the recalc — this is
 *      how a PM answers "why did this task move" months later
 *   6. Return the updated task list and scheduled map for UI refresh
 */

import { runScheduleEngine, wouldCreateCycle } from './scheduling/scheduleEngine.js';
import { validateLink } from './scheduling/dependencyGraph.js';
import { validateCalendar } from './scheduling/calendarEngine.js';
import { normalizeDuration } from './scheduling/duration.js';
import { Task, TaskChangeLog } from '@/api/entities';
import { bulkUpdateSchedule, setTaskDependencies } from '@/api/programmeData';

/** Fields whose changes are recorded in the audit trail. */
const LOGGED_FIELDS = [
  'start_date', 'end_date', 'duration', 'percent_complete',
  'actual_start', 'actual_finish', 'constraint', 'predecessors',
  'name', 'assignees',
];

function serialize(value) {
  if (value === null || value === undefined) return null;
  if (typeof value === 'object') return JSON.stringify(value);
  return String(value);
}

/** Build change-log rows for the directly edited task. */
function directChangeRows(task, changes, userId) {
  const rows = [];
  for (const field of LOGGED_FIELDS) {
    if (!(field in changes)) continue;
    const oldVal = serialize(task[field]);
    const newVal = serialize(changes[field]);
    if (oldVal === newVal) continue;
    rows.push({
      task_id: task.id,
      project_id: task.project_id,
      field_changed: field,
      old_value: oldVal,
      new_value: newVal,
      changed_by: userId || null,
      trigger_task_id: null,
    });
  }
  return rows;
}

/** Build change-log rows for engine-cascaded date shifts. */
function cascadeChangeRows(patches, taskMap, triggerTaskId) {
  const rows = [];
  for (const p of patches) {
    if (p.id === triggerTaskId) continue;
    const task = taskMap.get(p.id);
    if (!task) continue;
    for (const field of ['start_date', 'end_date']) {
      if (serialize(task[field]) === serialize(p[field])) continue;
      rows.push({
        task_id: p.id,
        project_id: task.project_id,
        field_changed: field,
        old_value: serialize(task[field]),
        new_value: serialize(p[field]),
        changed_by: null,             // system-cascaded
        trigger_task_id: triggerTaskId,
      });
    }
  }
  return rows;
}

/** Best-effort audit write — a log failure must never break the schedule save. */
async function writeChangeLog(rows) {
  if (!rows.length) return;
  try {
    await TaskChangeLog.bulkCreate(rows);
  } catch (err) {
    console.warn('task_change_log write failed (schedule save unaffected):', err.message);
  }
}

/**
 * A published programme's dates are frozen for everyone but admins (the
 * tasks_programme_lock trigger, migration 012), but progress can still be
 * recorded against it. Callers pass `lockedProjectIds` (see
 * lockedProjectIdsFor) so the service never attempts a date write the
 * database will reject.
 */
export const SCHEDULE_LOCKED_MESSAGE =
  'This programme is published and locked, so its dates can’t change. Ask an admin to unpublish it.';

/** Fields the publish lock freezes, as far as the service can change them. */
const LOCKED_FIELDS = ['start_date', 'end_date', 'duration', 'predecessors', 'constraint'];

function isScheduleLocked(task, options) {
  return !!options?.lockedProjectIds?.has(task.project_id);
}

/**
 * Project ids whose schedule is locked for this user: every published
 * programme, unless the user is an admin.
 *
 * @param {Map<string, Object>|undefined} programmesByProject - project_id → programmes row
 * @param {boolean} isAdmin
 * @returns {Set<string>}
 */
export function lockedProjectIdsFor(programmesByProject, isAdmin) {
  if (isAdmin || !programmesByProject) return new Set();
  const ids = new Set();
  for (const p of programmesByProject.values()) {
    if (p?.status === 'published') ids.add(p.project_id);
  }
  return ids;
}

/**
 * Map service-level changes onto DB columns for the direct task update.
 * - `constraint` is an engine-side alias for the constraint_data column
 * - `predecessors` is persisted to task_dependencies rows, not the tasks table
 */
function toDbPayload(changes) {
  const payload = { ...changes };
  if ('constraint' in payload) {
    payload.constraint_data = payload.constraint;
    delete payload.constraint;
  }
  delete payload.predecessors;
  return payload;
}

/**
 * Core update pipeline.
 * Merges `changes` into `allTasks`, runs the engine, persists all patches.
 *
 * @param {string} taskId   - The task being directly edited
 * @param {Object} changes  - Fields being changed on that task (engine-shape:
 *                            may include `constraint` and `predecessors`)
 * @param {Array}  allTasks - Full current task list (engine-shape, from
 *                            fetchProgrammeTasks)
 * @param {Object} [options]
 *   userId       - auth user id for the audit trail
 *   projectStart - fallback anchor date (yyyy-MM-dd)
 *   calendar     - working calendar (from calendarForProgramme)
 *   dataDate     - programme data date (yyyy-MM-dd or null)
 *   criticalToleranceDays - flag tasks critical when float ≤ this many days
 *   lockedProjectIds - Set of project ids whose dates this user can't change
 * @returns {Promise<{ patches: Array, scheduledMap: Map, mergedTasks: Array }>}
 */
export async function applyScheduleUpdate(taskId, changes, allTasks, options = {}) {
  const { userId = null, projectStart, calendar, dataDate, criticalToleranceDays = 0 } = options;
  const task = allTasks.find(t => t.id === taskId);
  if (!task) throw new Error(`Task ${taskId} not found`);
  // A cascade rewrites dates, which the lock rejects — fail before any write.
  if (isScheduleLocked(task, options)) throw new Error(SCHEDULE_LOCKED_MESSAGE);

  // 1. Merge change into task list
  const mergedTasks = allTasks.map(t =>
    t.id === taskId ? { ...t, ...changes } : t
  );
  const taskMap = new Map(allTasks.map(t => [t.id, t]));

  // 2. Run full schedule engine
  const scheduledMap = runScheduleEngine(mergedTasks, projectStart, calendar, { dataDate, criticalToleranceDays });

  // 3. Compute all patches — every task whose stored dates differ from computed
  const patches = [];
  for (const t of mergedTasks) {
    const resolved = scheduledMap.get(t.id);
    if (!resolved) continue;
    const hasDateChange = resolved.startStr !== t.start_date || resolved.finishStr !== t.end_date;
    const hasDurChange = resolved.durationDays !== t.duration;
    if (hasDateChange || hasDurChange) {
      patches.push({
        id: t.id,
        start_date: resolved.startStr,
        end_date: resolved.finishStr,
        duration: resolved.durationDays,
      });
    }
  }

  // 4. Persist the direct edit (all its fields + any engine-resolved dates)
  const directPatch = patches.find(p => p.id === taskId);
  const directChanges = directPatch
    ? { ...changes, start_date: directPatch.start_date, end_date: directPatch.end_date, duration: directPatch.duration }
    : { ...changes };

  if ('predecessors' in changes) {
    await setTaskDependencies(taskId, task.project_id, changes.predecessors);
  }
  const dbPayload = toDbPayload(directChanges);
  if (Object.keys(dbPayload).length) {
    await Task.update(taskId, dbPayload);
  }

  // 5. Persist the cascade in one bulk round trip
  const cascadePatches = patches.filter(p => p.id !== taskId);
  if (cascadePatches.length) {
    await bulkUpdateSchedule(cascadePatches);
  }

  // 6. Audit trail
  await writeChangeLog([
    ...directChangeRows(task, directChanges, userId),
    ...cascadeChangeRows(patches, taskMap, taskId),
  ]);

  return { patches, scheduledMap, mergedTasks };
}

/**
 * Update a task's duration and cascade all successors.
 */
export async function updateTaskDuration(taskId, newDuration, allTasks, options) {
  return applyScheduleUpdate(
    taskId,
    { duration: normalizeDuration(newDuration) },
    allTasks,
    options
  );
}

/**
 * Update a task's start date and cascade all successors.
 * Setting a start date directly = user intent that the task not start
 * before that date, so it becomes an SNET constraint.
 */
export async function updateTaskStartDate(taskId, newStartDate, allTasks, options) {
  const changes = {
    start_date: newStartDate,
    constraint: { type: 'SNET', date: newStartDate },
  };
  return applyScheduleUpdate(taskId, changes, allTasks, options);
}

/**
 * Update a task's dependencies/predecessors and cascade.
 * Rejects (throws) any link that would create a circular dependency.
 */
export async function updateTaskDependency(taskId, predecessors, allTasks, options) {
  const tasksWithNewDep = allTasks.map(t =>
    t.id === taskId ? { ...t, predecessors } : t
  );
  const taskName = allTasks.find(t => t.id === taskId)?.name || taskId;

  for (const pred of predecessors) {
    const pid = pred.predecessor_id || pred.task_id;
    const existingPredecessors = predecessors.filter(p => p !== pred);
    const result = validateLink(tasksWithNewDep, pid, taskId, existingPredecessors);
    if (result.ok) continue;

    const predName = allTasks.find(t => t.id === pid)?.name || pid;
    switch (result.reason) {
      case 'self':
        throw new Error('A task cannot depend on itself.');
      case 'missing-task':
        throw new Error('Predecessor task not found.');
      case 'link-to-ancestor':
        throw new Error(`"${predName}" is a summary task that contains "${taskName}" — a task cannot depend on its own summary.`);
      case 'link-to-descendant':
        throw new Error(`"${predName}" is inside "${taskName}" — a summary cannot depend on its own subtask.`);
      case 'duplicate':
        throw new Error(`"${taskName}" is already linked to "${predName}".`);
      case 'cycle':
        throw new Error(`Circular dependency: "${taskName}" already leads to "${predName}" — this link would create a loop.`);
      default:
        throw new Error('Invalid dependency link.');
    }
  }

  return applyScheduleUpdate(taskId, { predecessors }, allTasks, options);
}

/**
 * Update a task's scheduling constraint and cascade.
 */
export async function updateTaskConstraint(taskId, constraint, allTasks, options) {
  return applyScheduleUpdate(taskId, { constraint }, allTasks, options);
}

function localTodayStr() {
  const d = new Date();
  return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')}`;
}

/**
 * The dates a task is drawn at right now — what "as planned" means when a
 * progress update backfills its actual dates. Uses the caller's schedule when
 * given (the Programme page's map, built per project), else runs the engine.
 * Stored dates are only the fallback: on a published programme they can lag
 * what the Gantt shows, and backfilling from them would move the task.
 *
 * @returns {{ start: string|null, finish: string|null }}
 */
function plannedDates(task, allTasks, options = {}) {
  const map = options.scheduledMap || runScheduleEngine(allTasks, options.projectStart, options.calendar, {
    dataDate: options.dataDate, criticalToleranceDays: options.criticalToleranceDays || 0,
  });
  const resolved = map.get(task.id);
  return { start: resolved?.startStr || task.start_date, finish: resolved?.finishStr || task.end_date };
}

/** Whether a % update will backfill an actual date, and so needs the planned dates. */
function needsPlannedDates(task, percent_complete) {
  return (percent_complete > 0 && !task.actual_start) || (percent_complete >= 100 && !task.actual_finish);
}

/**
 * The progress fields a % update writes: backfilled actual start, set/cleared
 * actual finish. `planned` is where the task is drawn now (plannedDates).
 */
function progressChanges(task, percent_complete, planned = { start: task.start_date, finish: task.end_date }) {
  const todayStr = localTodayStr();

  const changes = { percent_complete };
  if (percent_complete > 0 && !task.actual_start) {
    // Backfill: assume the task started as planned (progress is usually
    // logged mid-task, not the moment work began). Only use today when the
    // planned start hasn't arrived yet (work genuinely started early).
    changes.actual_start = planned.start && planned.start <= todayStr
      ? planned.start
      : todayStr;
  }
  if (percent_complete >= 100 && !task.actual_finish) {
    // Ticked off after its planned finish: assume it finished as planned and
    // only the update is late. Stamping today would stretch the bar to today
    // and push every task after it. A finish that really was late is entered
    // as the actual finish date in the progress panel. On or before the
    // planned finish it's today, so an early finish still pulls work in.
    let finish = planned.finish && planned.finish < todayStr ? planned.finish : todayStr;
    const started = changes.actual_start || task.actual_start;
    if (started && finish < started) finish = started;
    changes.actual_finish = finish;
  }
  if (percent_complete < 100 && task.actual_finish) {
    changes.actual_finish = null; // un-completing a task clears its finish
  }
  return changes;
}

/**
 * Update percent complete and actual dates.
 *
 * Pure percent bumps don't move other tasks (fast path: direct save), and
 * neither does ticking off a task late: it's recorded as finishing on its
 * planned finish. An actual date that differs from where the task is drawn —
 * an early finish, or work started early — reruns the engine so its
 * successors move with it.
 */
export async function updateTaskProgress(taskId, percent_complete, allTasks, options = {}) {
  const task = allTasks.find(t => t.id === taskId);
  if (!task) throw new Error(`Task ${taskId} not found`);

  const planned = needsPlannedDates(task, percent_complete)
    ? plannedDates(task, allTasks, options)
    : { start: task.start_date, finish: task.end_date };
  const changes = progressChanges(task, percent_complete, planned);

  const finishSlipped = percent_complete >= 100
    && (changes.actual_finish || task.actual_finish)
    && (changes.actual_finish || task.actual_finish) !== planned.finish;
  const startSlipped = changes.actual_start && changes.actual_start !== planned.start;
  // Un-completing clears actual_finish, which unpins the task — its computed
  // finish (and every successor) can move, so the cascade must run.
  const uncompleted = 'actual_finish' in changes && changes.actual_finish === null;

  // On a locked programme only the progress fields are saved. The Gantt still
  // shows the slip: the engine pins the task to its actual dates and moves its
  // successors every time it draws. Their stored dates catch up on the next
  // admin save.
  if ((finishSlipped || startSlipped || uncompleted) && !isScheduleLocked(task, options)) {
    // Real slip (or early finish): cascade through the network
    return applyScheduleUpdate(taskId, changes, allTasks, options);
  }

  // Fast path — no cascade, but log the progress change
  await Task.update(taskId, changes);
  await writeChangeLog(directChangeRows(task, changes, options.userId));

  const mergedTasks = allTasks.map(t => (t.id === taskId ? { ...t, ...changes } : t));
  const scheduledMap = runScheduleEngine(mergedTasks, options.projectStart, options.calendar, { dataDate: options.dataDate, criticalToleranceDays: options.criticalToleranceDays || 0 });
  return { patches: [], scheduledMap, mergedTasks };
}

/**
 * The duration that pushes a task's finish out by `extraDays` working days.
 *
 * Usually that's duration + extraDays. But once the programme has a data date,
 * an in-progress task finishes at data date + ceil(duration × (1 − %)) whole
 * days (see criticalPath.js), so the duration is scaled to add `extraDays` of
 * REMAINING work instead — whole days only on that path, so ½ counts as 1.
 *
 * @param {Object} task
 * @param {number} extraDays - working days to add (> 0)
 * @param {{ percent?: number, dataDate?: string|null }} [opts] - % being saved alongside
 */
export function extendedDuration(task, extraDays, { percent = task.percent_complete || 0, dataDate = null } = {}) {
  const duration = Number(task.duration) || 1;
  if (!(dataDate && percent > 0 && percent < 100)) return normalizeDuration(duration + extraDays);

  // Same expression the engine uses, so the result lands exactly on target
  const remaining = (d) => Math.max(1, Math.ceil(d * (1 - percent / 100)));
  const target = remaining(duration) + Math.ceil(extraDays);
  const step = (d, by) => Math.round((d + by) * 100) / 100;
  let next = Math.floor((target / (1 - percent / 100)) * 100) / 100;
  while (remaining(next) > target) next = step(next, -0.01);
  while (remaining(next) < target) next = step(next, 0.01);
  return next;
}

/**
 * Changes for a field update from site: the % complete, plus extra working
 * days when the task needs more time. `planned` is where the task is drawn
 * now (defaults to its stored dates).
 */
export function fieldUpdateChanges(task, { percent_complete, extraDays = 0 }, { dataDate = null, planned } = {}) {
  const changes = progressChanges(task, percent_complete, planned);
  if (extraDays > 0) {
    changes.duration = extendedDuration(task, extraDays, { percent: percent_complete, dataDate });
  }
  return changes;
}

/**
 * What a field update would do, without saving: the task's resulting
 * duration and finish date.
 *
 * @returns {{ duration: number, finishStr: string|null }}
 */
export function previewFieldUpdate(taskId, update, allTasks, options = {}) {
  const task = allTasks.find(t => t.id === taskId);
  if (!task) throw new Error(`Task ${taskId} not found`);
  const changes = fieldUpdateChanges(task, update, withPlanned(task, update, allTasks, options));
  const mergedTasks = allTasks.map(t => (t.id === taskId ? { ...t, ...changes } : t));
  const scheduledMap = runScheduleEngine(mergedTasks, options.projectStart, options.calendar, { dataDate: options.dataDate, criticalToleranceDays: options.criticalToleranceDays || 0 });
  return { duration: changes.duration ?? task.duration, finishStr: scheduledMap.get(taskId)?.finishStr || null };
}

/**
 * Save a field update that adds days: progress and the longer duration go
 * through ONE engine run, so the slip cascades once with one audit trail.
 */
export async function extendTask(taskId, update, allTasks, options = {}) {
  const task = allTasks.find(t => t.id === taskId);
  if (!task) throw new Error(`Task ${taskId} not found`);
  return applyScheduleUpdate(taskId, fieldUpdateChanges(task, update, withPlanned(task, update, allTasks, options)), allTasks, options);
}

/** fieldUpdateChanges options with the task's drawn dates, when a backfill needs them. */
function withPlanned(task, update, allTasks, options) {
  return needsPlannedDates(task, update.percent_complete)
    ? { ...options, planned: plannedDates(task, allTasks, options) }
    : options;
}

/**
 * Full task save (from the editor panel) — handles all field types.
 * Detects which scheduling-relevant fields changed and runs cascade.
 */
export async function updateTaskFull(taskId, newData, allTasks, options = {}) {
  const task = allTasks.find(t => t.id === taskId);
  if (!task) throw new Error(`Task ${taskId} not found`);

  const scheduleFields = ['start_date', 'end_date', 'duration', 'predecessors', 'constraint', 'percent_complete', 'actual_start', 'actual_finish'];
  const changed = (f) => f in newData && JSON.stringify(task[f] ?? null) !== JSON.stringify(newData[f] ?? null);
  const hasScheduleChange = scheduleFields.some(changed);
  const locked = isScheduleLocked(task, options);

  // Locked: progress and notes save directly (no cascade); dates can't change.
  if (locked && LOCKED_FIELDS.some(changed)) throw new Error(SCHEDULE_LOCKED_MESSAGE);

  if (hasScheduleChange && !locked) {
    return applyScheduleUpdate(taskId, newData, allTasks, options);
  }

  // Only non-scheduling fields changed — direct save, no cascade
  await Task.update(taskId, toDbPayload(newData));
  await writeChangeLog(directChangeRows(task, newData, options.userId));
  const mergedTasks = allTasks.map(t => (t.id === taskId ? { ...t, ...newData } : t));
  const scheduledMap = runScheduleEngine(mergedTasks, options.projectStart, options.calendar, { dataDate: options.dataDate, criticalToleranceDays: options.criticalToleranceDays || 0 });
  return { patches: [], scheduledMap, mergedTasks };
}

/**
 * Validate schedule integrity across a task list.
 * Returns { valid: boolean, errors: string[] }
 */
export function validateScheduleIntegrity(tasks, calendar) {
  const errors = [];
  const taskMap = new Map(tasks.map(t => [t.id, t]));

  if (calendar) {
    for (const problem of validateCalendar(calendar)) {
      errors.push(problem);
    }
  }

  for (const task of tasks) {
    // Negative duration (0 = milestone; fractions like 0.5d are valid)
    if (!task.is_milestone && task.duration < 0) {
      errors.push(`Task "${task.name}" has invalid duration: ${task.duration}`);
    }

    // Invalid date range
    if (task.start_date && task.end_date && task.start_date > task.end_date) {
      errors.push(`Task "${task.name}" has start after end: ${task.start_date} > ${task.end_date}`);
    }

    // Missing predecessors
    for (const pred of (task.predecessors || [])) {
      const pid = pred.predecessor_id || pred.task_id;
      if (pid && !taskMap.has(pid)) {
        errors.push(`Task "${task.name}" references missing predecessor ID: ${pid}`);
      }
    }

    // Circular dependency check
    for (const pred of (task.predecessors || [])) {
      const pid = pred.predecessor_id || pred.task_id;
      if (!pid) continue;
      if (wouldCreateCycle(tasks, pid, task.id)) {
        errors.push(`Circular dependency detected involving task "${task.name}"`);
        break;
      }
    }

    // Hierarchy-aware link checks (ancestor/descendant links, duplicates)
    const taskPreds = task.predecessors || [];
    for (const pred of taskPreds) {
      const pid = pred.predecessor_id || pred.task_id;
      if (!pid || !taskMap.has(pid)) continue;
      const existingPredecessors = taskPreds.filter(p => p !== pred);
      const result = validateLink(tasks, pid, task.id, existingPredecessors);
      if (result.ok) continue;
      const predName = taskMap.get(pid)?.name || pid;
      if (result.reason === 'link-to-ancestor' || result.reason === 'link-to-descendant') {
        errors.push(`Task "${task.name}" is linked to its own summary/subtask "${predName}"`);
      } else if (result.reason === 'duplicate') {
        errors.push(`Task "${task.name}" has duplicate link to "${predName}"`);
      }
    }
  }

  // Orphan summary tasks (parent_id set but parent doesn't exist)
  for (const task of tasks) {
    if (task.parent_id && !taskMap.has(task.parent_id)) {
      errors.push(`Task "${task.name}" has orphan parent_id: ${task.parent_id}`);
    }
  }

  return { valid: errors.length === 0, errors };
}
