import { describe, it, expect, vi, beforeEach } from 'vitest';

vi.mock('@/api/entities', () => ({
  Task: { update: vi.fn(async () => ({})) },
  TaskChangeLog: { bulkCreate: vi.fn(async rows => rows) },
}));
vi.mock('@/api/programmeData', () => ({
  bulkUpdateSchedule: vi.fn(async patches => patches.length),
  setTaskDependencies: vi.fn(async () => 0),
}));

import { Task, TaskChangeLog } from '@/api/entities';
import { bulkUpdateSchedule, setTaskDependencies } from '@/api/programmeData';
import {
  applyScheduleUpdate,
  updateTaskDuration,
  updateTaskDependency,
  updateTaskProgress,
  updateTaskFull,
  lockedProjectIdsFor,
  SCHEDULE_LOCKED_MESSAGE,
} from '../scheduleUpdateService.js';

const CAL = { type: '5day', holidays: [], shutdowns: [] };

function makeTasks() {
  // A: Mon 5 Jan - Fri 9 Jan (5d); B follows FS: Mon 12 - Tue 13 (2d)
  return [
    {
      id: 'A', project_id: 'p1', name: 'A', parent_id: null,
      start_date: '2026-01-05', end_date: '2026-01-09', duration: 5,
      predecessors: [], percent_complete: 0, actual_start: null, actual_finish: null, constraint: null,
    },
    {
      id: 'B', project_id: 'p1', name: 'B', parent_id: null,
      start_date: '2026-01-12', end_date: '2026-01-13', duration: 2,
      predecessors: [{ predecessor_id: 'A', type: 'FS', lag_hours: 0, is_elapsed: false }],
      percent_complete: 0, actual_start: null, actual_finish: null, constraint: null,
    },
  ];
}

const OPTS = { userId: 'user-1', projectStart: '2026-01-05', calendar: CAL, dataDate: null };

beforeEach(() => {
  vi.clearAllMocks();
});

describe('applyScheduleUpdate', () => {
  it('persists the direct edit and cascades successors in one bulk call', async () => {
    const tasks = makeTasks();
    const { patches } = await updateTaskDuration('A', 7, tasks, OPTS);

    // A extended to 7d -> EF Tue 13 Jan; B pushed to Wed 14 - Thu 15
    const bPatch = patches.find(p => p.id === 'B');
    expect(bPatch.start_date).toBe('2026-01-14');
    expect(bPatch.end_date).toBe('2026-01-15');

    // Direct task saved via Task.update, cascade via ONE bulk call
    expect(Task.update).toHaveBeenCalledTimes(1);
    expect(Task.update.mock.calls[0][0]).toBe('A');
    expect(Task.update.mock.calls[0][1].duration).toBe(7);
    expect(bulkUpdateSchedule).toHaveBeenCalledTimes(1);
    expect(bulkUpdateSchedule.mock.calls[0][0].map(p => p.id)).toEqual(['B']);
  });

  it('writes the audit trail: direct rows carry changed_by, cascades carry trigger_task_id', async () => {
    const tasks = makeTasks();
    await updateTaskDuration('A', 7, tasks, OPTS);

    expect(TaskChangeLog.bulkCreate).toHaveBeenCalledTimes(1);
    const rows = TaskChangeLog.bulkCreate.mock.calls[0][0];

    const direct = rows.filter(r => r.task_id === 'A');
    expect(direct.some(r => r.field_changed === 'duration' && r.changed_by === 'user-1' && r.trigger_task_id === null)).toBe(true);

    const cascaded = rows.filter(r => r.task_id === 'B');
    expect(cascaded.length).toBeGreaterThan(0);
    for (const row of cascaded) {
      expect(row.changed_by).toBeNull();
      expect(row.trigger_task_id).toBe('A');
    }
  });

  it('maps constraint onto constraint_data and routes predecessors to setTaskDependencies', async () => {
    const tasks = makeTasks();
    const preds = [{ predecessor_id: 'A', type: 'SS', lag_hours: 8, is_elapsed: false }];
    await applyScheduleUpdate('B', {
      predecessors: preds,
      constraint: { type: 'SNET', date: '2026-01-06' },
    }, tasks, OPTS);

    expect(setTaskDependencies).toHaveBeenCalledWith('B', 'p1', preds);
    const payload = Task.update.mock.calls[0][1];
    expect(payload.constraint_data).toEqual({ type: 'SNET', date: '2026-01-06' });
    expect(payload.constraint).toBeUndefined();
    expect(payload.predecessors).toBeUndefined();
  });
});

describe('updateTaskDependency', () => {
  it('rejects circular dependencies with a clear error and writes nothing', async () => {
    const tasks = makeTasks();
    // A <- B exists; adding B as predecessor of A closes the loop
    await expect(
      updateTaskDependency('A', [{ predecessor_id: 'B', type: 'FS', lag_hours: 0 }], tasks, OPTS)
    ).rejects.toThrow(/Circular dependency/);
    expect(Task.update).not.toHaveBeenCalled();
    expect(setTaskDependencies).not.toHaveBeenCalled();
  });

  it('rejects self-links', async () => {
    const tasks = makeTasks();
    await expect(
      updateTaskDependency('A', [{ predecessor_id: 'A', type: 'FS', lag_hours: 0 }], tasks, OPTS)
    ).rejects.toThrow(/cannot depend on itself/);
  });

  it('rejects linking a task to its own parent summary', async () => {
    const tasks = makeTasks();
    tasks.push({
      id: 'S', project_id: 'p1', name: 'Summary', parent_id: null,
      start_date: '2026-01-05', end_date: '2026-01-13', duration: 7,
      predecessors: [], percent_complete: 0, actual_start: null, actual_finish: null, constraint: null,
    });
    tasks.find(t => t.id === 'A').parent_id = 'S';

    await expect(
      updateTaskDependency('A', [{ predecessor_id: 'S', type: 'FS', lag_hours: 0 }], tasks, OPTS)
    ).rejects.toThrow(/summary task/);
    expect(Task.update).not.toHaveBeenCalled();
  });
});

/** Run `fn` with "today" pinned to a local date (yyyy-MM-dd). */
async function onDay(day, fn) {
  vi.useFakeTimers({ toFake: ['Date'] });
  vi.setSystemTime(new Date(`${day}T10:00:00`));
  try {
    return await fn();
  } finally {
    vi.useRealTimers();
  }
}

describe('updateTaskProgress', () => {
  it('takes the fast path (no cascade) for an on-time completion', async () => {
    // A is planned to finish Fri 9 Jan; ticked off that day
    await onDay('2026-01-09', () => updateTaskProgress('A', 100, makeTasks(), OPTS));
    expect(bulkUpdateSchedule).not.toHaveBeenCalled();
    expect(Task.update).toHaveBeenCalledTimes(1);
    expect(Task.update.mock.calls[0][1].percent_complete).toBe(100);
    expect(Task.update.mock.calls[0][1].actual_finish).toBe('2026-01-09');
  });

  it('a task ticked off after its planned finish keeps that finish and moves nothing', async () => {
    // A planned to finish Fri 9 Jan; the tick comes in on Tue 20 Jan
    const { patches, scheduledMap } = await onDay('2026-01-20', () => updateTaskProgress('A', 100, makeTasks(), OPTS));

    const payload = Task.update.mock.calls[0][1];
    expect(payload.actual_start).toBe('2026-01-05');
    expect(payload.actual_finish).toBe('2026-01-09'); // planned finish, not the tick day
    expect(patches).toEqual([]);
    expect(bulkUpdateSchedule).not.toHaveBeenCalled();
    expect([scheduledMap.get('B').startStr, scheduledMap.get('B').finishStr]).toEqual(['2026-01-12', '2026-01-13']);
  });

  it('records where the task is drawn, not stale stored dates', async () => {
    // A predecessor Z pushes A to Mon 12 - Fri 16 Jan and B to Mon 19 - Tue 20,
    // but their stored dates are still the old 5-9 Jan / 12-13 Jan (published,
    // so the cascade was never saved).
    const tasks = makeTasks();
    tasks.unshift({
      id: 'Z', project_id: 'p1', name: 'Z', parent_id: null,
      start_date: '2026-01-05', end_date: '2026-01-09', duration: 5,
      predecessors: [], percent_complete: 0, actual_start: null, actual_finish: null, constraint: null,
    });
    tasks.find(t => t.id === 'A').predecessors = [{ predecessor_id: 'Z', type: 'FS', lag_hours: 0, is_elapsed: false }];
    const LOCKED = { ...OPTS, lockedProjectIds: new Set(['p1']) };

    const { scheduledMap } = await onDay('2026-01-27', () => updateTaskProgress('A', 100, tasks, LOCKED));

    const payload = Task.update.mock.calls[0][1];
    expect([payload.actual_start, payload.actual_finish]).toEqual(['2026-01-12', '2026-01-16']);
    expect(scheduledMap.get('B').startStr).toBe('2026-01-19'); // where it was drawn before the tick
  });

  it('uses the caller\'s schedule for the planned dates when given one', async () => {
    const scheduledMap = new Map([['A', { startStr: '2026-01-06', finishStr: '2026-01-12' }]]);
    await onDay('2026-01-20', () => updateTaskProgress('A', 100, makeTasks(), { ...OPTS, scheduledMap }));
    const payload = Task.update.mock.calls[0][1];
    expect([payload.actual_start, payload.actual_finish]).toEqual(['2026-01-06', '2026-01-12']);
  });

  it('an early finish still pulls the successors in', async () => {
    // A planned to finish Fri 9 Jan, done Wed 7 Jan
    await onDay('2026-01-07', () => updateTaskProgress('A', 100, makeTasks(), OPTS));
    expect(Task.update.mock.calls[0][1].actual_finish).toBe('2026-01-07');
    expect(bulkUpdateSchedule).toHaveBeenCalled();
    const b = bulkUpdateSchedule.mock.calls[0][0].find(p => p.id === 'B');
    expect(b.start_date).toBe('2026-01-08');
  });

  it('backfills actual_start from the planned start on first progress', async () => {
    const tasks = makeTasks();
    await updateTaskProgress('A', 25, tasks, OPTS);
    const payload = Task.update.mock.calls[0][1];
    expect(payload.percent_complete).toBe(25);
    expect(payload.actual_start).toBe('2026-01-05'); // planned start, not today
  });

  it('cascades when un-completing a task (actual_finish cleared unpins the finish)', async () => {
    const tasks = makeTasks();
    // A finished early on Wed 7 Jan; B was cascaded in behind it.
    tasks[0].percent_complete = 100;
    tasks[0].actual_start = '2026-01-05';
    tasks[0].actual_finish = '2026-01-07';
    tasks[0].end_date = '2026-01-07';
    tasks[1].start_date = '2026-01-08';
    tasks[1].end_date = '2026-01-09';

    await updateTaskProgress('A', 50, tasks, OPTS);

    // Un-pinning A pushes its computed finish back to Fri 9 Jan -> B must move
    const payload = Task.update.mock.calls[0][1];
    expect(payload.actual_finish).toBeNull();
    expect(bulkUpdateSchedule).toHaveBeenCalled();
    const patched = bulkUpdateSchedule.mock.calls[0][0];
    expect(patched.some(p => p.id === 'B')).toBe(true);
  });
});

// Published programme, non-admin: the DB lock (migration 012) rejects any
// date change, so the service must save progress without the cascade.
describe('locked (published) programme', () => {
  const LOCKED = { ...OPTS, lockedProjectIds: new Set(['p1']) };

  it('saves a late completion as progress only — no date writes, no cascade', async () => {
    const tasks = makeTasks();
    // Planned finish 2026-01-09; completing today is a finish slip
    const { patches } = await updateTaskProgress('A', 100, tasks, LOCKED);

    expect(patches).toEqual([]);
    expect(bulkUpdateSchedule).not.toHaveBeenCalled();
    expect(Task.update).toHaveBeenCalledTimes(1);
    const payload = Task.update.mock.calls[0][1];
    expect(payload.percent_complete).toBe(100);
    expect(payload.actual_finish).toBeTruthy();
    for (const field of ['start_date', 'end_date', 'duration']) expect(payload).not.toHaveProperty(field);
  });

  it('a late tick leaves the successors where they were', async () => {
    const tasks = makeTasks();
    const { scheduledMap } = await updateTaskProgress('A', 100, tasks, LOCKED);
    // A is recorded as finishing on its planned 9 Jan, so B stays at 12 Jan
    expect(scheduledMap.get('B').startStr).toBe('2026-01-12');
  });

  it('un-completing saves without a cascade too', async () => {
    const tasks = makeTasks();
    tasks[0].percent_complete = 100;
    tasks[0].actual_start = '2026-01-05';
    tasks[0].actual_finish = '2026-01-07';
    await updateTaskProgress('A', 50, tasks, LOCKED);
    expect(bulkUpdateSchedule).not.toHaveBeenCalled();
    expect(Task.update.mock.calls[0][1].actual_finish).toBeNull();
  });

  it('only locks the listed projects', async () => {
    const tasks = makeTasks();
    tasks[0].percent_complete = 100;
    tasks[0].actual_start = '2026-01-05';
    tasks[0].actual_finish = '2026-01-07';
    tasks[1].start_date = '2026-01-08'; // B was cascaded in behind the early finish
    tasks[1].end_date = '2026-01-09';
    // Un-completing cascades B back out when the project isn't locked
    await updateTaskProgress('A', 50, tasks, { ...OPTS, lockedProjectIds: new Set(['other']) });
    expect(bulkUpdateSchedule).toHaveBeenCalled();
  });

  it('refuses date edits with a clear message before writing anything', async () => {
    const tasks = makeTasks();
    await expect(updateTaskDuration('A', 7, tasks, LOCKED)).rejects.toThrow(SCHEDULE_LOCKED_MESSAGE);
    expect(Task.update).not.toHaveBeenCalled();
    expect(bulkUpdateSchedule).not.toHaveBeenCalled();
  });

  it('updateTaskFull saves progress and notes directly, no cascade', async () => {
    const tasks = makeTasks();
    const { patches, scheduledMap } = await updateTaskFull('A', {
      percent_complete: 100, actual_start: '2026-01-05', actual_finish: '2026-01-14', status_notes: 'Done',
    }, tasks, LOCKED);
    expect(patches).toEqual([]);
    // An entered late finish still shows the slip: B follows A's Wed 14 Jan finish
    expect(scheduledMap.get('B').startStr).toBe('2026-01-15');
    expect(bulkUpdateSchedule).not.toHaveBeenCalled();
    expect(Task.update).toHaveBeenCalledTimes(1);
    expect(Task.update.mock.calls[0][1]).toEqual({
      percent_complete: 100, actual_start: '2026-01-05', actual_finish: '2026-01-14', status_notes: 'Done',
    });
  });

  it('updateTaskFull refuses a date change', async () => {
    const tasks = makeTasks();
    await expect(updateTaskFull('A', { duration: 9 }, tasks, LOCKED)).rejects.toThrow(SCHEDULE_LOCKED_MESSAGE);
    expect(Task.update).not.toHaveBeenCalled();
  });
});

describe('lockedProjectIdsFor', () => {
  const programmes = new Map([
    ['p1', { project_id: 'p1', status: 'published' }],
    ['p2', { project_id: 'p2', status: 'draft' }],
  ]);

  it('lists published programmes for non-admins', () => {
    expect([...lockedProjectIdsFor(programmes, false)]).toEqual(['p1']);
  });

  it('locks nothing for admins or before programmes load', () => {
    expect(lockedProjectIdsFor(programmes, true).size).toBe(0);
    expect(lockedProjectIdsFor(undefined, false).size).toBe(0);
  });
});
