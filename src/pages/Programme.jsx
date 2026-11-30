import React, { useState, useEffect, useRef, useCallback, useMemo } from 'react';
import { Project, Task } from '@/api/entities';
import { programmeTasksQuery, fetchProgramme, upsertProgramme, bulkUpdateTaskWbs, publishProgramme, unpublishProgramme, companyCalendarQuery, fetchCompanyCalendar, updateCompanyCalendar } from '@/api/programmeData';
import { invokeFunction } from '@/api/supabaseClient';
import { isClosedStatus } from '@/api/projectStatus';
import { useQuery, useQueryClient } from '@tanstack/react-query';
import { format } from 'date-fns';
import { useAuth } from '@/lib/AuthContext';
import { Button } from '@/components/ui/button';
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from '@/components/ui/select';
import { Dialog, DialogContent, DialogHeader, DialogTitle, DialogFooter } from '@/components/ui/dialog';
import { Input } from '@/components/ui/input';
import { Label } from '@/components/ui/label';
import { Badge } from '@/components/ui/badge';
import {
  AlertDialog, AlertDialogAction, AlertDialogCancel, AlertDialogContent,
  AlertDialogDescription, AlertDialogHeader, AlertDialogTitle,
} from '@/components/ui/alert-dialog';
import {
  PanelLeftClose, PanelLeftOpen, Upload, Printer, ZoomIn, ZoomOut,
  Trash2, Target, Calendar, LayoutDashboard, CalendarDays,
  ChevronsDownUp, ChevronsUpDown, Download, Plus, Lock, Unlock, Send, MoreHorizontal, HardHat,
} from 'lucide-react';
import {
  DropdownMenu, DropdownMenuContent, DropdownMenuItem, DropdownMenuSeparator, DropdownMenuTrigger,
} from '@/components/ui/dropdown-menu';
import { Tabs, TabsContent, TabsList, TabsTrigger } from '@/components/ui/tabs';
import { useToast } from '@/components/ui/use-toast';
import PageHeader from '@/components/shared/PageHeader';
import { Link } from 'react-router-dom';
import TaskList from '@/components/programme/TaskList';
import MobileTaskList from '@/components/programme/MobileTaskList';
import GanttChart from '@/components/programme/GanttChart';
import TaskProgressPanel from '@/components/programme/TaskProgressPanel';
import ProgrammeHealth from '@/components/programme/ProgrammeHealth';
import LookAhead from '@/components/programme/LookAhead';
import ProgressModal from '@/components/programme/ProgressModal';
import { parseXML, parseMPX, parseExcelCSV, parseMspdiResources } from '@/lib/scheduleImportParsers';
import { computeImportDiff, isUpdateImport } from '@/lib/scheduleImportDiff';
import { matchResources, needsReview, resolveAssignees, buildResourceMap } from '@/lib/scheduleImportResources';
import { executeFreshImport, executeUpdateImport } from '@/lib/scheduleImportService';
import { parseMspdiCalendar, compareImportCalendar } from '@/lib/scheduleImportCalendar';
import { downloadMspdi, downloadProgrammeExcel } from '@/lib/scheduleExport';
import ImportDiffDialog from '@/components/programme/ImportDiffDialog';
import ImportCalendarWarning from '@/components/programme/ImportCalendarWarning';
import ImportResourcesDialog from '@/components/programme/ImportResourcesDialog';
import AddTaskDialog from '@/components/programme/AddTaskDialog';
import AssignSubsDialog from '@/components/programme/AssignSubsDialog';
import ScheduleSettingsPopover from '@/components/programme/ScheduleSettingsPopover';
import BaselineManager from '@/components/programme/BaselineManager';
import { buildBaselineMap } from '@/lib/scheduling/baselineEngine';
import { TaskBaselineItem } from '@/api/entities';
import { runScheduleEngine, runScheduleEngineByProject, calendarForProgramme } from '@/lib/scheduling/scheduleEngine';
import { countWorkingDays } from '@/lib/scheduling/calendarEngine';
import { updateTaskStartDate, updateTaskDuration, updateTaskDependency, updateTaskFull, updateTaskProgress, lockedProjectIdsFor } from '@/lib/scheduleUpdateService';
import { createTaskInline } from '@/lib/programme/createTask';
import { indentTask, outdentTask } from '@/lib/wbsUtils';
import { programmesByProjectQuery } from '@/api/programmeData';
import { canEdit, canImport, canExport } from '@/lib/permissions';
import { getVisibleTasks } from '@/lib/programme/visibleTasks';
import { upcomingAssignedTasks } from '@/lib/programme/assignees';
import { bulkOperationState } from '@/lib/bulkOperationState';
import { retry429 } from '@/lib/retry429';
import TaskInlineEditor from '@/components/programme/TaskInlineEditor';
import { exportProgrammePdf, programmePdfBase64 } from '@/lib/programme/pdfExport';
import { useIsMobile } from '@/hooks/use-mobile';

const ZOOM_LEVELS = ['year', 'quarter', 'month', 'week', 'day'];
const DELETE_CHUNK = 150;
// Resend's ceiling is 40MB post-base64; Supabase does not document an edge-function
// request-body limit, so stay well clear of both. A real programme is 300–600KB.
const MAX_ATTACHMENT_B64 = 8 * 1024 * 1024;
const IMPORT_STAGES = ['Reading file', 'Parsing schedule', 'Creating tasks', 'Linking dependencies', 'Building hierarchy', 'Finalising'];

export default function Programme() {
  const { user } = useAuth();
  const isAdmin = user?.role === 'admin';
  const isMobile = useIsMobile();
  const { toast } = useToast();

  const urlParams = new URLSearchParams(window.location.search);
  const projectFromUrl = urlParams.get('project') || 'all';

  const [selectedProjectId, setSelectedProjectId] = useState(projectFromUrl);
  // Phones open on Look Ahead (the field view); same 768px breakpoint as useIsMobile.
  const [activeTab, setActiveTab] = useState(() => (window.matchMedia('(max-width: 767px)').matches ? 'lookahead' : 'gantt'));
  const [taskListCollapsed, setTaskListCollapsed] = useState(false);
  const [zoom, setZoom] = useState('week');
  const [selectedTask, setSelectedTask] = useState(null);

  // Expand/collapse state — shared source of truth for TaskList + GanttChart
  const [expandedIds, setExpandedIds] = useState(new Set());
  const [editingTask, setEditingTask] = useState(null);

  // Import state
  const [showImportDialog, setShowImportDialog] = useState(false);
  const [mppFile, setMppFile] = useState(null);
  const [importProgress, setImportProgress] = useState(null); // { stage, pct, statusText, error }
  // Update-import review: { diff, fileName, calendarWarning } — shown before committing a re-import
  const [pendingImport, setPendingImport] = useState(null);
  // Fresh import held for confirmation: { parsedTasks, warning, fileName } — the file's
  // MS Project calendar disagrees with CIQ's, so some dates won't match MS Project
  const [pendingCalendarImport, setPendingCalendarImport] = useState(null);
  // MS Project resources that need a person picked before import:
  // { parsedTasks, resources, matches, calendarWarning, fileName }
  const [pendingResourceImport, setPendingResourceImport] = useState(null);
  // Saving an "Add as shutdown" from the import calendar warning
  const [addingShutdown, setAddingShutdown] = useState(false);

  // Delete state
  const [showDeleteConfirm, setShowDeleteConfirm] = useState(false);
  const [deleteProgress, setDeleteProgress] = useState(null); // { pct, statusText, done, error }

  const [showCriticalPath, setShowCriticalPath] = useState(false); // critical-only filter
  const [showAddTask, setShowAddTask] = useState(false);
  const [showAssignSubs, setShowAssignSubs] = useState(false);
  // A just-created task for the task table to scroll to, select and flash
  const [revealTaskId, setRevealTaskId] = useState(null);
  // The task under the table's grid cursor — Add Task defaults to its group
  const cursorTaskRef = useRef(null);
  const [selectedBaselineId, setSelectedBaselineId] = useState(null); // baseline overlay
  const [isExportingPdf, setIsExportingPdf] = useState(false);

  const queryClient = useQueryClient();
  const taskScrollRef = useRef(null);
  const ganttScrollRef = useRef(null);
  const isSyncing = useRef(false);
  const [hoveredTaskId, setHoveredTaskId] = useState(null);

  const syncScroll = useCallback((source, target) => {
    if (!source || !target || isSyncing.current) return;
    isSyncing.current = true;
    target.scrollTop = source.scrollTop;
    requestAnimationFrame(() => { isSyncing.current = false; });
  }, []);

  const onToggleExpand = useCallback((id) => {
    setExpandedIds(prev => {
      const next = new Set(prev);
      if (next.has(id)) next.delete(id); else next.add(id);
      return next;
    });
  }, []);

  // ─── Data fetching ───────────────────────────────────────────────────────────
  const { data: allProjectsRaw = [], isLoading: isLoadingProjects } = useQuery({
    queryKey: ['projects'],
    queryFn: () => Project.list('-created_at', 100),
  });

  const accessibleProjects = isAdmin
    ? allProjectsRaw
    : allProjectsRaw.filter(p => p.team?.some(m => m.user_email === user?.email));

  // Finished projects drop off the selector and the All Projects view. One opened
  // directly (?project= from its project page) still loads until you switch away.
  const projects = accessibleProjects.filter(p =>
    !isClosedStatus(p.status) || p.id === selectedProjectId
  );

  const projectIds = new Set(projects.map(p => p.id));

  const { data: allTasks = [] } = useQuery(programmeTasksQuery(selectedProjectId));

  // Programme row: data date + working calendar for the selected project
  const { data: programme = null } = useQuery({
    queryKey: ['programme', selectedProjectId],
    queryFn: () => fetchProgramme(selectedProjectId),
    enabled: selectedProjectId !== 'all',
  });

  // All programmes (calendar/data date per project) — used for the cross-project
  // view and by Look Ahead's quick-progress cascade (which needs each task's
  // own-project calendar regardless of the current project filter).
  const { data: programmesByProject } = useQuery(programmesByProjectQuery());
  // Shutdowns/holidays for every programme — goes to every calendarForProgramme call
  const { data: companyCalendar } = useQuery(companyCalendarQuery());

  // Baseline overlay: items for the selected baseline
  const { data: baselineItems = [] } = useQuery({
    queryKey: ['baselineItems', selectedBaselineId],
    queryFn: () => TaskBaselineItem.filter({ baseline_id: selectedBaselineId }),
    enabled: !!selectedBaselineId,
  });
  const baselineMap = useMemo(
    () => (selectedBaselineId && baselineItems.length ? buildBaselineMap(baselineItems) : null),
    [selectedBaselineId, baselineItems]
  );

  // Baseline selection is per-project — clear it when switching
  useEffect(() => { setSelectedBaselineId(null); }, [selectedProjectId]);

  // Realtime task refresh every 30s (replaces Base44 subscribe)
  useEffect(() => {
    const interval = setInterval(() => {
      if (!bulkOperationState.active) {
        queryClient.invalidateQueries({ queryKey: ['tasks'] });
      }
    }, 30000);
    return () => clearInterval(interval);
  }, [queryClient]);

  const accessibleTasks = allTasks.filter(t => projectIds.has(t.project_id));
  const tasks = selectedProjectId === 'all'
    ? accessibleTasks
    : accessibleTasks.filter(t => t.project_id === selectedProjectId);

  const expandAll = useCallback(() => {
    setExpandedIds(new Set(tasks.map(t => t.id)));
  }, [tasks]);

  const collapseAll = useCallback(() => {
    setExpandedIds(new Set());
  }, []);

  // Seed expandedIds once per project, as soon as its tasks arrive (expand root tasks).
  // Must wait for the fetch — on a cold load tasks is [] at mount, and an imported
  // programme with a single project-summary root would otherwise open as one collapsed row.
  const seededProjectRef = useRef(null);
  useEffect(() => {
    if (tasks.length === 0 || seededProjectRef.current === selectedProjectId) return;
    seededProjectRef.current = selectedProjectId;
    setExpandedIds(new Set(tasks.filter(t => !t.parent_id).map(t => t.id)));
  }, [selectedProjectId, tasks]);

  // ─── Single visible task list — shared by TaskList + GanttChart ─────────────
  const visibleTasks = useMemo(() => getVisibleTasks(tasks, expandedIds), [tasks, expandedIds]);

  // ─── Schedule engine ─────────────────────────────────────────────────────────
  const projectStart = useMemo(() => tasks.reduce((min, t) => {
    if (!t.start_date) return min;
    return !min || t.start_date < min ? t.start_date : min;
  }, null), [tasks]);

  const scheduledMap = useMemo(() => {
    if (!tasks.length) return new Map();
    if (selectedProjectId === 'all') {
      return runScheduleEngineByProject(tasks, programmesByProject || new Map(), companyCalendar);
    }
    const calendar = calendarForProgramme(programme, tasks, companyCalendar);
    return runScheduleEngine(tasks, projectStart, calendar, {
      dataDate: programme?.data_date || null,
      criticalToleranceDays: programme?.critical_slack_tolerance_days || 0,
    });
  }, [tasks, projectStart, programme, programmesByProject, companyCalendar, selectedProjectId]);

  // Projects whose dates this user can't change (published, non-admin). Per
  // task's project, so the All Projects view honours each programme's lock.
  const lockedProjectIds = useMemo(() => {
    const ids = lockedProjectIdsFor(programmesByProject, isAdmin);
    if (!isAdmin && selectedProjectId !== 'all' && programme?.status === 'published') ids.add(selectedProjectId);
    return ids;
  }, [programmesByProject, isAdmin, selectedProjectId, programme?.status]);

  // Context every schedule mutation needs (audit user, calendar, data date, lock)
  const scheduleOptions = useMemo(() => ({
    userId: user?.id || null,
    projectStart,
    calendar: selectedProjectId !== 'all' ? calendarForProgramme(programme, tasks, companyCalendar) : undefined,
    dataDate: selectedProjectId !== 'all' ? (programme?.data_date || null) : null,
    criticalToleranceDays: selectedProjectId !== 'all' ? (programme?.critical_slack_tolerance_days || 0) : 0,
    lockedProjectIds,
    // Where each task is drawn now (per project in All Projects), so ticking
    // a task off records the dates the Gantt shows
    scheduledMap,
  }), [user?.id, projectStart, programme, companyCalendar, tasks, selectedProjectId, lockedProjectIds, scheduledMap]);

  // Publish freezes the schedule for non-admins; admin can always edit/unpublish.
  const programmeLocked = programme?.status === 'published';
  const lockedForMe = programmeLocked && !isAdmin;
  const programmeEditable = canEdit(user, 'programme') && selectedProjectId !== 'all' && !lockedForMe;
  const canDeleteTasks = ['admin', 'pricing', 'internal'].includes(user?.role) && !lockedForMe;
  const taskEditable = canEdit(user, 'programme') && !lockedForMe;
  // Publishing freezes dates, not progress: the progress panel stays open to
  // anyone who can edit the programme (the service saves it without a cascade).
  const progressEditable = canEdit(user, 'programme');
  const canImportExport = canImport(user, 'programme') && canExport(user, 'programme');
  const canPublish = ['admin', 'internal', 'pricing'].includes(user?.role) && selectedProjectId !== 'all';
  // Assignees aren't schedule fields, so the publish lock doesn't stop this
  const selectedTeam = projects.find(p => p.id === selectedProjectId)?.team || [];
  const canAssignSubs = canEdit(user, 'programme') && selectedProjectId !== 'all' && tasks.length > 0
    && selectedTeam.some(m => m.role === 'Subcontractor');

  const [isLocking, setIsLocking] = useState(false);
  const [isNotifying, setIsNotifying] = useState(false);
  // { reason: 'no_tasks' | 'too_large' | 'failed', detail? } — drives the
  // "send without PDF?" confirm when the attachment can't be produced.
  const [pdfIssue, setPdfIssue] = useState(null);

  // Lock the schedule — freezes dates/hierarchy/dependencies for non-admins.
  // No email is sent; use Publish to notify the team of an update.
  const handleLock = useCallback(async () => {
    if (!selectedProjectId || selectedProjectId === 'all') return;
    setIsLocking(true);
    try {
      await publishProgramme(selectedProjectId);
      queryClient.invalidateQueries({ queryKey: ['programme', selectedProjectId] });
      queryClient.invalidateQueries({ queryKey: ['programmes'] });
      toast({ title: 'Programme locked', description: 'The schedule is frozen — unlock it to make changes.', duration: 3500 });
    } catch (e) {
      toast({ title: 'Lock failed', description: e.message, variant: 'destructive' });
    } finally {
      setIsLocking(false);
    }
  }, [selectedProjectId, queryClient, toast]);

  // Unlock the schedule for editing. Admin only.
  const handleUnlock = useCallback(async () => {
    if (!selectedProjectId || selectedProjectId === 'all') return;
    setIsLocking(true);
    try {
      await unpublishProgramme(selectedProjectId);
      queryClient.invalidateQueries({ queryKey: ['programme', selectedProjectId] });
      queryClient.invalidateQueries({ queryKey: ['programmes'] });
      toast({ title: 'Programme unlocked', description: 'The schedule is open for editing.', duration: 3500 });
    } catch (e) {
      toast({ title: 'Unlock failed', description: e.message, variant: 'destructive' });
    } finally {
      setIsLocking(false);
    }
  }, [selectedProjectId, queryClient, toast]);

  // Publish = notify every team member & subcontractor, with the programme PDF
  // attached. Defined below handlePrint, alongside buildPublishPdf/sendPublishNotification —
  // it needs selectedProjectName, which isn't in scope yet at this point in the file.

  // ─── Authoring handlers (Gantt drag + editors → scheduling service) ──────────
  const afterScheduleChange = useCallback((patchCount) => {
    queryClient.invalidateQueries({ queryKey: ['tasks'] });
    if (patchCount > 1) {
      toast({ title: 'Schedule updated', description: `${patchCount - 1} downstream task${patchCount === 2 ? '' : 's'} rescheduled.`, duration: 3500 });
    }
  }, [queryClient, toast]);

  const handleMoveTask = useCallback(async (taskId, newStartDate) => {
    try {
      const { patches } = await updateTaskStartDate(taskId, newStartDate, tasks, scheduleOptions);
      afterScheduleChange(patches.length);
    } catch (e) {
      toast({ title: 'Reschedule failed', description: e.message, variant: 'destructive' });
    }
  }, [tasks, scheduleOptions, afterScheduleChange, toast]);

  const handleResizeTask = useCallback(async (taskId, newDuration) => {
    try {
      const { patches } = await updateTaskDuration(taskId, newDuration, tasks, scheduleOptions);
      afterScheduleChange(patches.length);
    } catch (e) {
      toast({ title: 'Duration change failed', description: e.message, variant: 'destructive' });
    }
  }, [tasks, scheduleOptions, afterScheduleChange, toast]);

  const handleCreateDependency = useCallback(async ({ predecessorId, successorId, type, lagDays }) => {
    const successor = tasks.find(t => t.id === successorId);
    if (!successor) return;
    const existing = (successor.predecessors || []).filter(p => (p.predecessor_id || p.task_id) !== predecessorId);
    const preds = [...existing, {
      predecessor_id: predecessorId,
      type,
      lag_days: lagDays || 0,
      lag_hours: (lagDays || 0) * 8,
      is_elapsed: false,
    }];
    try {
      const { patches } = await updateTaskDependency(successorId, preds, tasks, scheduleOptions);
      afterScheduleChange(patches.length);
    } catch (e) {
      toast({ title: 'Link rejected', description: e.message, variant: 'destructive' });
    }
  }, [tasks, scheduleOptions, afterScheduleChange, toast]);

  // Predecessors cell in the table — replaces the whole predecessor set for a task.
  const handlePredecessorsCommit = useCallback(async (taskId, preds) => {
    try {
      const { patches } = await updateTaskDependency(taskId, preds, tasks, scheduleOptions);
      afterScheduleChange(patches.length);
    } catch (e) {
      toast({ title: 'Link rejected', description: e.message, variant: 'destructive' });
    }
  }, [tasks, scheduleOptions, afterScheduleChange, toast]);

  // Name cell in the table — non-scheduling field, fast path (no cascade).
  const handleNameCommit = useCallback(async (taskId, name) => {
    try {
      const { patches } = await updateTaskFull(taskId, { name }, tasks, scheduleOptions);
      afterScheduleChange(patches.length);
    } catch (e) {
      toast({ title: 'Rename failed', description: e.message, variant: 'destructive' });
    }
  }, [tasks, scheduleOptions, afterScheduleChange, toast]);

  // % cell in the table.
  const handleProgressCommit = useCallback(async (taskId, pct) => {
    try {
      const { patches } = await updateTaskProgress(taskId, pct, tasks, scheduleOptions);
      afterScheduleChange(patches.length);
    } catch (e) {
      toast({ title: 'Progress update failed', description: e.message, variant: 'destructive' });
    }
  }, [tasks, scheduleOptions, afterScheduleChange, toast]);

  // Show a just-created task: open every group above it and hand it to the
  // task table, which scrolls to it once the refetch brings it in.
  const revealTask = useCallback((created) => {
    if (!created?.id) return;
    const byId = new Map(tasks.map(t => [t.id, t]));
    const ancestorIds = [];
    for (let id = created.parent_id; id && byId.has(id) && !ancestorIds.includes(id); id = byId.get(id).parent_id) {
      ancestorIds.push(id);
    }
    if (ancestorIds.length) {
      setExpandedIds(prev => {
        const next = new Set(prev);
        ancestorIds.forEach(id => next.add(id));
        return next;
      });
    }
    setActiveTab('gantt');
    setTaskListCollapsed(false);
    setRevealTaskId(created.id);
  }, [tasks]);

  // "Add task…" ghost row at the bottom of the table — root-level, appended last.
  const handleCreateInline = useCallback(async (name) => {
    try {
      await createTaskInline({ projectId: selectedProjectId, name, tasks, scheduleOptions });
      queryClient.invalidateQueries({ queryKey: ['tasks'] });
    } catch (e) {
      toast({ title: 'Could not add task', description: e.message, variant: 'destructive' });
    }
  }, [selectedProjectId, tasks, scheduleOptions, queryClient, toast]);

  // Persist indent/outdent patches ({ id, parent_id?, level?, sort_order?, wbs? }).
  // Hierarchy fields go through chunked Task.update; wbs renumbers go through the
  // bulk RPC. No engine run needed — rollups recompute client-side after refetch.
  const handleHierarchyChange = useCallback(async (patches) => {
    if (!patches?.length) return;
    const wbsPatches = patches.filter(p => p.wbs !== undefined).map(p => ({ id: p.id, wbs: p.wbs }));
    const hierarchyPatches = patches
      .map(({ id, parent_id, level, sort_order }) => {
        const fields = {};
        if (parent_id !== undefined) fields.parent_id = parent_id;
        if (level !== undefined) fields.level = level;
        if (sort_order !== undefined) fields.sort_order = sort_order;
        return Object.keys(fields).length ? { id, ...fields } : null;
      })
      .filter(Boolean);

    bulkOperationState.active = true;
    try {
      const CHUNK = 20;
      for (let i = 0; i < hierarchyPatches.length; i += CHUNK) {
        await Promise.all(
          hierarchyPatches.slice(i, i + CHUNK).map(({ id, ...fields }) => Task.update(id, fields))
        );
      }
      if (wbsPatches.length) await bulkUpdateTaskWbs(wbsPatches);
      await queryClient.invalidateQueries({ queryKey: ['tasks'] });
    } finally {
      bulkOperationState.active = false;
    }
  }, [queryClient]);

  // Right-click / keyboard row actions: indent, outdent, insert beside a row,
  // convert to milestone. Delete is handled locally in TaskList (existing
  // leaf-only mutation).
  const handleTaskAction = useCallback(async (action, task) => {
    if (!task) return;
    try {
      if (action === 'indent') {
        const patches = indentTask(task.id, tasks);
        if (!patches.length) { toast({ title: "Can't indent further", duration: 2000 }); return; }
        await handleHierarchyChange(patches);
      } else if (action === 'outdent') {
        const patches = outdentTask(task.id, tasks);
        if (!patches.length) { toast({ title: "Can't outdent further", duration: 2000 }); return; }
        await handleHierarchyChange(patches);
        setExpandedIds(prev => new Set(prev).add(task.id));
      } else if (action === 'insert-above' || action === 'insert-below') {
        const created = await createTaskInline({
          projectId: selectedProjectId, name: 'New Task', tasks, scheduleOptions,
          anchor: { task, position: action === 'insert-above' ? 'above' : 'below' },
        });
        queryClient.invalidateQueries({ queryKey: ['tasks'] });
        revealTask(created);
      } else if (action === 'convert-milestone') {
        const { patches } = await updateTaskFull(task.id, { is_milestone: true, duration: 0 }, tasks, scheduleOptions);
        afterScheduleChange(patches.length);
      }
    } catch (e) {
      toast({ title: 'Action failed', description: e.message, variant: 'destructive' });
    }
  }, [tasks, scheduleOptions, handleHierarchyChange, selectedProjectId, queryClient, toast, afterScheduleChange, revealTask]);

  // Overall project span in working days (first start → last finish), for the
  // TaskList title bar — matches MS Project's summary-duration convention.
  const totalWorkingDays = useMemo(() => {
    if (selectedProjectId === 'all' || !scheduledMap.size) return null;
    let minStart = null, maxFinish = null;
    scheduledMap.forEach(r => {
      if (r.earlyStart && (!minStart || r.earlyStart < minStart)) minStart = r.earlyStart;
      if (r.earlyFinish && (!maxFinish || r.earlyFinish > maxFinish)) maxFinish = r.earlyFinish;
    });
    if (!minStart || !maxFinish) return null;
    const calendar = calendarForProgramme(programme, tasks, companyCalendar);
    const dayAfterFinish = new Date(maxFinish);
    dayAfterFinish.setDate(dayAfterFinish.getDate() + 1);
    return countWorkingDays(minStart, dayAfterFinish, calendar);
  }, [scheduledMap, programme, companyCalendar, tasks, selectedProjectId]);

  const projectsById = useMemo(() => new Map(projects.map(p => [p.id, p.name])), [projects]);

  const criticalTaskCount = useMemo(() => {
    let count = 0;
    scheduledMap.forEach(r => { if (r.isCritical) count++; });
    return count;
  }, [scheduledMap]);

  // ─── Import with progress ────────────────────────────────────────────────────
  const setStage = (stageIdx, pct, detail = '') => {
    setImportProgress({
      stage: stageIdx + 1,
      stageOf: IMPORT_STAGES.length,
      pct,
      statusText: `${IMPORT_STAGES[stageIdx]}${detail ? ` — ${detail}` : ''}`,
      error: null,
    });
  };

  // CIQ schedules on its own calendar (NZ holidays + company and programme
  // shutdowns), not the file's — find where they disagree so the import can
  // warn before writing anything. The warning keeps the file's side
  // (`recheck`) so it can be run again after a close-down is added as a shutdown.
  const compareWithProgramme = (mspCalendar, parsedTasks, prog, company) => {
    const warning = compareImportCalendar(
      parsedTasks,
      mspCalendar,
      calendarForProgramme(prog, parsedTasks, company),
      { region: prog?.calendar?.region, dataDate: prog?.data_date || null, company },
    );
    return warning && { ...warning, recheck: { mspCalendar, parsedTasks } };
  };

  // A failed check must never block the import.
  const checkImportCalendar = (text, parsedTasks) => {
    try {
      return compareWithProgramme(parseMspdiCalendar(text), parsedTasks, programme, companyCalendar);
    } catch (err) {
      console.warn('import calendar check failed:', err.message);
      return null;
    }
  };

  // "Add as shutdown" in the calendar warning: save that close-down to the
  // company-wide shutdowns (scope 'company', admins) or this programme's
  // (scope 'programme'), as Schedule settings would, then hand the re-checked
  // warning to `applyWarning` — null once the calendars agree.
  const addImportShutdown = async (warning, range, scope, applyWarning) => {
    if (!warning?.recheck || !range?.shutdown) return;
    const { mspCalendar, parsedTasks } = warning.recheck;
    const forAll = scope === 'company';

    setAddingShutdown(true);
    let prog;
    let company;
    try {
      // Build on what's saved now rather than what this screen loaded, so a
      // shutdown added elsewhere in the meantime isn't overwritten
      [prog, company] = await Promise.all([fetchProgramme(selectedProjectId), fetchCompanyCalendar()]);
      if (forAll) {
        company = { ...company, shutdowns: [...company.shutdowns, range.shutdown] };
        await updateCompanyCalendar(company);
      } else {
        const calendar = { ...(prog?.calendar || {}), shutdowns: [...(prog?.calendar?.shutdowns || []), range.shutdown] };
        await upsertProgramme(selectedProjectId, { calendar });
        prog = { ...(prog || {}), calendar };
      }
    } catch (err) {
      toast({ title: 'Shutdown not added', description: err.message, variant: 'destructive' });
      return;
    } finally {
      setAddingShutdown(false);
    }
    if (forAll) {
      queryClient.invalidateQueries({ queryKey: ['company_calendar'] });
    } else {
      queryClient.invalidateQueries({ queryKey: ['programme'] });
      queryClient.invalidateQueries({ queryKey: ['programmes'] });
    }

    const day = (d) => format(new Date(`${d}T00:00:00`), 'd MMM yyyy');
    toast({
      title: forAll ? 'Shutdown added for all programmes' : 'Shutdown added',
      description: `${day(range.shutdown.start)} – ${day(range.shutdown.end)} is now in ${forAll ? 'every programme’s' : 'this programme’s'} schedule settings.`,
      duration: 4000,
    });

    try {
      applyWarning(compareWithProgramme(mspCalendar, parsedTasks, prog, company));
    } catch (err) {
      console.warn('import calendar re-check failed:', err.message);
      applyWarning(null);
    }
  };

  // Which "Add as shutdown" buttons this user gets on the import warning
  const shutdownScopes = [
    ...(isAdmin ? ['company'] : []),
    ...(programmeEditable ? ['programme'] : []),
  ];

  // Resources assigned to at least one task. Like the calendar check, a failed
  // read must never block the import; tasks then simply come in unassigned.
  const readImportResources = (text) => {
    try {
      return parseMspdiResources(text).filter(r => r.taskCount > 0);
    } catch (err) {
      console.warn('import resource read failed:', err.message);
      return [];
    }
  };

  const applyResourceChoices = (parsedTasks, resources, choices, team) => ({
    parsedTasks: resolveAssignees(parsedTasks, resources, choices, team),
    resourceMap: buildResourceMap(programme?.resource_map, resources, choices),
  });

  // Remember resource choices so the next import of this programme doesn't ask again
  const saveResourceMap = async (resourceMap) => {
    if (!resourceMap) return;
    try {
      await upsertProgramme(selectedProjectId, { resource_map: resourceMap });
      queryClient.invalidateQueries({ queryKey: ['programme', selectedProjectId] });
    } catch (err) {
      console.warn('resource map save failed:', err.message);
      toast({ title: 'Resource choices not saved', description: 'The import worked, but you’ll be asked to match resources again next time.' });
    }
  };

  // After resources are resolved: diff review for a re-import, the calendar
  // warning for a fresh one, or straight to commit.
  const continueImport = async (parsedTasks, { isXml, calendarWarning, fileName, resourceMap }) => {
    // Update-vs-append: an XML re-import into a programme that already has
    // MS Project UIDs goes through a diff + confirmation screen instead of
    // blindly appending duplicates.
    if (isXml && isUpdateImport(tasks)) {
      const diff = computeImportDiff(parsedTasks, tasks);
      setImportProgress(null);
      setPendingImport({ diff, fileName, calendarWarning, resourceMap });
      return;
    }

    if (calendarWarning) {
      setImportProgress(null);
      setPendingCalendarImport({ parsedTasks, warning: calendarWarning, fileName, resourceMap });
      return;
    }

    await commitFreshImport(parsedTasks, resourceMap);
  };

  const commitFreshImport = async (parsedTasks, resourceMap = null) => {
    const createdCount = await executeFreshImport(parsedTasks, selectedProjectId, setStage);
    await saveResourceMap(resourceMap);

    setImportProgress(p => ({ ...p, pct: 100, statusText: 'Import complete!' }));

    setTimeout(async () => {
      setImportProgress(null);
      setMppFile(null);
      await queryClient.refetchQueries({ queryKey: ['tasks'] });
      toast({ title: `Schedule imported`, description: `${createdCount} tasks loaded successfully.`, duration: 4000 });
    }, 1200);
  };

  const handleMPPUpload = async () => {
    if (!canImport(user, 'programme')) return;
    if (!mppFile || !selectedProjectId || selectedProjectId === 'all') return;
    setShowImportDialog(false);

    setImportProgress({ stage: 1, stageOf: 6, pct: 2, statusText: 'Reading file…', error: null });
    // Import started
    bulkOperationState.active = true;

    try {
      // Stage 1: read file
      const ext = mppFile.name.split('.').pop().toLowerCase();
      let text;
      if (ext === 'xml' || ext === 'mpx') text = await mppFile.text();
      setStage(0, 10);

      // Stage 2: parse
      setStage(1, 18);
      let parsedTasks = [];
      if (ext === 'xml') parsedTasks = parseXML(text, selectedProjectId);
      else if (ext === 'mpx') parsedTasks = parseMPX(text, selectedProjectId);
      else if (ext === 'xlsx' || ext === 'xls' || ext === 'csv') parsedTasks = await parseExcelCSV(mppFile, selectedProjectId);
      setStage(1, 25, `${parsedTasks.length} tasks found`);

      if (!parsedTasks.length) {
        setImportProgress(null);
        setMppFile(null);
        return;
      }

      const isXml = ext === 'xml';
      const fileName = mppFile.name;
      const calendarWarning = isXml ? checkImportCalendar(text, parsedTasks) : null;

      // MS Project resources → assignees. Saved and exact matches apply
      // silently; the Resources step only opens if one needs a decision.
      const resources = isXml ? readImportResources(text) : [];
      if (resources.length) {
        const team = projects.find(p => p.id === selectedProjectId)?.team || [];
        const matches = matchResources(resources, team, programme?.resource_map);
        if (matches.some(needsReview)) {
          setImportProgress(null);
          setPendingResourceImport({ parsedTasks, resources, matches, calendarWarning, fileName });
          return;
        }
        const choices = new Map(matches.map(m => [m.resource.uid, m.choice]));
        const resolved = applyResourceChoices(parsedTasks, resources, choices, team);
        await continueImport(resolved.parsedTasks, { isXml, calendarWarning, fileName, resourceMap: resolved.resourceMap });
        return;
      }

      await continueImport(parsedTasks, { isXml, calendarWarning, fileName, resourceMap: null });

    } catch (error) {
      setImportProgress(p => ({ ...p, error: error.message || 'Import failed. Please check the file and try again.' }));
    } finally {
      bulkOperationState.active = false;
    }
  };

  // Commit a fresh import held back by the calendar warning
  const handleConfirmCalendarImport = async () => {
    const pending = pendingCalendarImport;
    setPendingCalendarImport(null);
    if (!pending) return;

    setStage(1, 25, `${pending.parsedTasks.length} tasks found`);
    bulkOperationState.active = true;
    try {
      await commitFreshImport(pending.parsedTasks, pending.resourceMap);
    } catch (error) {
      setImportProgress(p => ({ ...(p || {}), error: error.message || 'Import failed. Please check the file and try again.' }));
    } finally {
      bulkOperationState.active = false;
    }
  };

  // Resume an import held back by the Resources step
  const handleConfirmResourceImport = async (choices) => {
    const pending = pendingResourceImport;
    setPendingResourceImport(null);
    if (!pending) return;

    const team = projects.find(p => p.id === selectedProjectId)?.team || [];
    const resolved = applyResourceChoices(pending.parsedTasks, pending.resources, choices, team);
    bulkOperationState.active = true;
    try {
      await continueImport(resolved.parsedTasks, {
        isXml: true,
        calendarWarning: pending.calendarWarning,
        fileName: pending.fileName,
        resourceMap: resolved.resourceMap,
      });
    } catch (error) {
      setImportProgress(p => ({ ...(p || {}), error: error.message || 'Import failed. Please check the file and try again.' }));
    } finally {
      bulkOperationState.active = false;
    }
  };

  // Commit a reviewed update-import (from the diff dialog)
  const handleConfirmUpdateImport = async () => {
    const pending = pendingImport;
    setPendingImport(null);
    if (!pending) return;

    bulkOperationState.active = true;
    try {
      const { createdCount, updatedCount } = await executeUpdateImport(
        pending.diff, selectedProjectId, tasks, user?.id, setStage
      );
      await saveResourceMap(pending.resourceMap);
      setImportProgress(p => ({ ...p, pct: 100, statusText: 'Update complete!' }));
      setTimeout(async () => {
        setImportProgress(null);
        setMppFile(null);
        await queryClient.refetchQueries({ queryKey: ['tasks'] });
        toast({
          title: 'Programme updated',
          description: `${createdCount} tasks added, ${updatedCount} updated. ${pending.diff.missing.length ? `${pending.diff.missing.length} tasks missing from the file were kept.` : ''}`,
          duration: 5000,
        });
      }, 800);
    } catch (error) {
      setImportProgress(p => ({ ...(p || {}), error: error.message || 'Update import failed.' }));
    } finally {
      bulkOperationState.active = false;
    }
  };

  // ─── Export ──────────────────────────────────────────────────────────────────
  const selectedProjectName = projects.find(p => p.id === selectedProjectId)?.name || 'programme';

  const handleExportMspdi = () => {
    const calendar = calendarForProgramme(programme, tasks, companyCalendar);
    downloadMspdi(tasks, programme, {
      projectName: selectedProjectName,
      holidays: calendar.holidays,
    });
    toast({ title: 'Exported', description: 'MS Project XML downloaded — opens via File → Open in Microsoft Project.', duration: 4000 });
  };

  // ─── Print (multi-page vector PDF, MS Project "fit to 1 page wide") ────────
  // Prints what's on screen: the visible rows (collapsed groups stay
  // collapsed) and the Critical toggle's red highlighting.
  const handlePrint = useCallback((paper) => {
    setIsExportingPdf(true);
    // Defer to next tick so the disabled/spinner state paints before the
    // synchronous (and, for large schedules, non-trivial) PDF draw loop runs.
    setTimeout(() => {
      try {
        exportProgrammePdf({
          tasks,
          visibleTasks,
          scheduledMap,
          programme,
          projectName: selectedProjectName,
          baselineMap,
          highlightCritical: showCriticalPath,
          paper,
        });
      } catch (err) {
        toast({ title: 'PDF export failed', description: err.message, variant: 'destructive' });
      } finally {
        setIsExportingPdf(false);
      }
    }, 0);
  }, [tasks, visibleTasks, scheduledMap, programme, selectedProjectName, baselineMap, showCriticalPath, toast]);

  // Build the publish attachment: always A3 landscape. Deliberately NOT the
  // on-screen view: the emailed programme is every task, expanded, with no
  // critical highlighting, whatever happens to be collapsed or toggled on the
  // publisher's screen.
  // Wrapped in setTimeout so the disabled/spinner state paints before the
  // synchronous draw loop blocks the main thread (same reason as handlePrint).
  const buildPublishPdf = useCallback(() => new Promise((resolve) => {
    setTimeout(() => {
      try {
        resolve({ ok: true, pdf: programmePdfBase64({
          tasks,
          scheduledMap,
          programme,
          projectName: selectedProjectName,
          baselineMap,
          paper: 'a3',
        }) });
      } catch (err) {
        resolve({ ok: false, error: err });
      }
    }, 0);
  }), [tasks, scheduledMap, programme, selectedProjectName, baselineMap]);

  // The actual notify call. `pdf` null → link-only email (existing behaviour).
  const sendPublishNotification = useCallback(async (pdf) => {
    setIsNotifying(true);
    try {
      const { data } = await invokeFunction('notifyProgrammePublished', {
        projectId: selectedProjectId,
        ...(pdf ? { pdfBase64: pdf.base64, pdfFilename: pdf.filename } : {}),
        // Each assignee's next 3 weeks, on the engine's dates (it runs here, not in the function)
        upcomingTasks: upcomingAssignedTasks(tasks, scheduledMap),
      });
      const sent = data?.sent ?? 0;
      const failed = data?.failed ?? 0;
      toast({
        title: 'Update published',
        description: sent > 0
          ? `Notified ${sent} team member${sent === 1 ? '' : 's'} & subcontractor(s)`
            + `${pdf ? ' with the programme PDF attached' : ' (no PDF attached)'}.`
            + `${failed ? ` ${failed} failed — check Settings → Emails.` : ''}`
          : 'No team members with an email address to notify.',
        duration: failed ? 6000 : 3500,
      });
    } catch (e) {
      toast({ title: 'Publish failed', description: e.message, variant: 'destructive' });
    } finally {
      setIsNotifying(false);
    }
  }, [selectedProjectId, tasks, scheduledMap, toast]);

  // Publish = notify every team member & subcontractor, with the programme PDF
  // attached. Does not change the lock state — lock the schedule first.
  const handlePublish = useCallback(async () => {
    if (!selectedProjectId || selectedProjectId === 'all') return;
    setIsNotifying(true);
    const result = await buildPublishPdf();

    if (!result.ok) {
      setIsNotifying(false);
      setPdfIssue({ reason: 'failed', detail: result.error?.message || 'Unknown error' });
      return;
    }
    if (!result.pdf) {
      setIsNotifying(false);
      setPdfIssue({ reason: 'no_tasks' });
      return;
    }
    if (result.pdf.base64.length > MAX_ATTACHMENT_B64) {
      setIsNotifying(false);
      setPdfIssue({ reason: 'too_large', detail: `${(result.pdf.bytes / 1024 / 1024).toFixed(1)} MB` });
      return;
    }
    await sendPublishNotification(result.pdf);
  }, [selectedProjectId, buildPublishPdf, sendPublishNotification]);

  const handleExportExcel = () => {
    downloadProgrammeExcel(tasks, scheduledMap, selectedProjectName);
    toast({ title: 'Exported', description: 'Excel programme downloaded.', duration: 3000 });
  };

  // ─── Sequential delete with exponential backoff ──────────────────────────────
  const handleDeleteAllTasks = async () => {
    if (!selectedProjectId || selectedProjectId === 'all') return;
    if (importProgress) return;
    setShowDeleteConfirm(false);

    setDeleteProgress({ pct: 0, statusText: 'Fetching task list…', done: false, error: null });

    bulkOperationState.active = true;
    try {
      const freshTasks = await Task.filter(
        { project_id: selectedProjectId }, 'sort_order', 5000
      );
      const allIds = freshTasks.map(t => t.id);
      const total = allIds.length;

      if (total === 0) {
        setDeleteProgress(null);
        toast({ title: 'Nothing to delete', description: 'No tasks found for this project.' });
        return;
      }

      setDeleteProgress({ pct: 0, statusText: `0 / ${total} tasks deleted`, done: false, error: null });

      let deleted = 0;
      let failedIds = [];
      const DELETE_CONCURRENT = 30;

      // Pass 1: concurrent batches with retry429
      for (let i = 0; i < allIds.length; i += DELETE_CONCURRENT) {
        const batch = allIds.slice(i, i + DELETE_CONCURRENT);
        const results = await Promise.allSettled(batch.map(id => retry429(() => Task.delete(id))));
        results.forEach((r, idx) => {
          if (r.status === 'fulfilled') deleted++;
          else failedIds.push(batch[idx]);
        });
        const pct = Math.round((deleted / total) * 80);
        setDeleteProgress({ pct, statusText: `${deleted} / ${total} deleted`, done: false, error: null });
      }

      // Pass 2: retry remaining failures sequentially
      for (let attempt = 0; attempt < 2 && failedIds.length > 0; attempt++) {
        await new Promise(r => setTimeout(r, 1500 * (attempt + 1)));
        setDeleteProgress(p => ({ ...p, pct: 82, statusText: `Retrying ${failedIds.length} failed…` }));
        const retrying = [...failedIds];
        failedIds = [];
        for (const id of retrying) {
          try {
            await retry429(() => Task.delete(id));
            deleted++;
          } catch {
            failedIds.push(id);
          }
        }
      }

      // Verify
      setDeleteProgress(p => ({ ...p, pct: 88, statusText: 'Verifying…' }));
      await new Promise(r => setTimeout(r, 400));
      const remaining = await Task.filter({ project_id: selectedProjectId }, 'sort_order', 1);

      if (remaining.length > 0 || failedIds.length > 0) {
        const msg = failedIds.length > 0
          ? `${failedIds.length} of ${total} tasks could not be deleted. Please try again.`
          : `Deletion incomplete — tasks still remain. Please try again.`;
        setDeleteProgress(p => ({ ...p, pct: 88, error: msg }));
        await queryClient.refetchQueries({ queryKey: ['tasks'] });
        return;
      }

      // Wait for API quota recovery before allowing next operation
      setDeleteProgress(p => ({ ...p, pct: 95, statusText: 'Waiting for API recovery…' }));
      await new Promise(r => setTimeout(r, 15000));

      await queryClient.refetchQueries({ queryKey: ['tasks'] });
      setDeleteProgress(p => ({ ...p, pct: 100, statusText: `${total} tasks deleted`, done: true }));
      setTimeout(() => {
        setDeleteProgress(null);
        toast({ title: 'Programme deleted', description: `${total} tasks removed successfully.`, duration: 4000 });
      }, 1200);

    } catch (error) {
      setDeleteProgress(p => ({ ...p, error: error.message || 'Delete failed. Please try again.' }));
    } finally {
      bulkOperationState.active = false;
    }
  };

  const cycleZoom = (direction) => {
    const idx = ZOOM_LEVELS.indexOf(zoom);
    const newIdx = direction === 'in' ? Math.min(idx + 1, ZOOM_LEVELS.length - 1) : Math.max(idx - 1, 0);
    setZoom(ZOOM_LEVELS[newIdx]);
  };

  if (!isLoadingProjects && projects.length === 0) {
    return (
      <div className="flex flex-col items-center justify-center h-96 gap-4 text-center">
        <div className="w-16 h-16 rounded-full bg-muted flex items-center justify-center">
          <Calendar className="w-8 h-8 text-muted-foreground" />
        </div>
        <div>
          <h3 className="font-semibold text-lg mb-1">{accessibleProjects.length ? 'No active projects' : 'No projects yet'}</h3>
          <p className="text-muted-foreground text-sm max-w-sm">
            {accessibleProjects.length
              ? 'All your projects are complete or archived. Open one from the Projects page to view its programme.'
              : 'You need to be part of a project before you can view its programme.'}
          </p>
        </div>
        <Button asChild><Link to="/projects">Go to Projects</Link></Button>
      </div>
    );
  }

  return (
    // Below lg the chrome is the top bar, main's top padding and the bottom tab bar (+ safe area).
    <div className="h-[calc(100dvh-9rem-env(safe-area-inset-bottom,0px))] lg:h-[calc(100vh-8rem)] flex flex-col">
      <PageHeader
        title="Programme"
        description={isMobile ? undefined : 'View schedule, track progress and monitor health'}
        actions={
          // On phones only the project picker, Critical and a "More" menu show; the
          // rest of the toolbar sits in hidden md:contents groups (desktop order kept).
          <div className="flex items-center gap-2 flex-wrap w-full md:w-auto">
            <Select value={selectedProjectId} onValueChange={setSelectedProjectId}>
              <SelectTrigger className="flex-1 min-w-0 md:flex-none md:w-44"><SelectValue placeholder="All Projects" /></SelectTrigger>
              <SelectContent>
                <SelectItem value="all">All Projects</SelectItem>
                {projects.map(p => <SelectItem key={p.id} value={p.id}>{p.name}</SelectItem>)}
              </SelectContent>
            </Select>

            {selectedProjectId !== 'all' && programmeLocked && (
              <Badge variant="outline" className="gap-1 border-amber-400 text-amber-700 bg-amber-50">
                <Lock className="w-3 h-3" /> Locked
              </Badge>
            )}

            {projects.find(p => p.id === selectedProjectId)?.status === 'On Hold' && (
              <Badge variant="outline" className="border-amber-400 text-amber-700 bg-amber-50">On Hold</Badge>
            )}

            <div className="hidden md:contents">
            {canPublish && !programmeLocked && (
              <Button variant="outline" size="sm" onClick={handleLock} disabled={isLocking || tasks.length === 0}
                className="gap-1.5 text-xs h-9" title="Freeze the schedule so no changes can be made">
                <Lock className="w-3.5 h-3.5" /> Lock
              </Button>
            )}
            {isAdmin && programmeLocked && selectedProjectId !== 'all' && (
              <Button variant="outline" size="sm" onClick={handleUnlock} disabled={isLocking}
                className="gap-1.5 text-xs h-9" title="Unlock the schedule for editing">
                <Unlock className="w-3.5 h-3.5" /> Unlock
              </Button>
            )}
            {canPublish && programmeLocked && (
              <Button variant="default" size="sm" onClick={handlePublish} disabled={isNotifying}
                className="gap-1.5 text-xs h-9" title="Email the team & subcontractors the programme PDF">
                <Send className="w-3.5 h-3.5" /> {isNotifying ? 'Publishing…' : 'Publish'}
              </Button>
            )}

            {programmeEditable && (
              <Button variant="outline" size="sm" onClick={() => setShowAddTask(true)} className="gap-1.5 text-xs h-9">
                <Plus className="w-3.5 h-3.5" /> Add Task
              </Button>
            )}
            {canAssignSubs && (
              <Button variant="outline" size="sm" onClick={() => setShowAssignSubs(true)} className="gap-1.5 text-xs h-9"
                title="Put the project's subcontractors on unassigned tasks by trade">
                <HardHat className="w-3.5 h-3.5" /> Assign Subs
              </Button>
            )}
            </div>
            <Button
              variant={showCriticalPath ? 'destructive' : 'outline'} size="sm"
              onClick={() => setShowCriticalPath(v => !v)}
              title="Highlight the critical path in red"
              className="gap-1.5 text-xs h-9">
              <Target className="w-3.5 h-3.5" /> Critical{criticalTaskCount > 0 ? ` (${criticalTaskCount})` : ''}
            </Button>
            <div className="hidden md:contents">
            {programmeEditable && (
              <ScheduleSettingsPopover
                projectId={selectedProjectId}
                programme={programme}
                companyCalendar={companyCalendar}
                canEditCompany={isAdmin}
                tasks={tasks}
              />
            )}
            {programmeEditable && (
              <BaselineManager
                projectId={selectedProjectId}
                tasks={tasks}
                scheduledMap={scheduledMap}
                selectedBaselineId={selectedBaselineId}
                onSelectBaseline={setSelectedBaselineId}
                canDelete={['admin', 'pricing'].includes(user?.role)}
              />
            )}
            <Button variant="outline" size="sm" onClick={expandAll} title="Expand all" className="gap-1.5 text-xs h-9"><ChevronsUpDown className="w-3.5 h-3.5" />Expand All</Button>
            <Button variant="outline" size="sm" onClick={collapseAll} title="Collapse all" className="gap-1.5 text-xs h-9"><ChevronsDownUp className="w-3.5 h-3.5" />Collapse</Button>
            <Button variant="outline" size="icon" onClick={() => cycleZoom('out')} title={`Zoom out (${zoom})`}><ZoomOut className="w-4 h-4" /></Button>
            <Button variant="outline" size="icon" onClick={() => cycleZoom('in')} title={`Zoom in (${zoom})`}><ZoomIn className="w-4 h-4" /></Button>
            <DropdownMenu>
              <DropdownMenuTrigger asChild>
                <Button variant="outline" size="icon" disabled={isExportingPdf || selectedProjectId === 'all' || tasks.length === 0} title="Print to PDF"><Printer className={`w-4 h-4 ${isExportingPdf ? 'animate-pulse' : ''}`} /></Button>
              </DropdownMenuTrigger>
              <DropdownMenuContent align="end">
                <DropdownMenuItem onClick={() => handlePrint('a4')}>PDF — A4 landscape</DropdownMenuItem>
                <DropdownMenuItem onClick={() => handlePrint('a3')}>PDF — A3 landscape</DropdownMenuItem>
              </DropdownMenuContent>
            </DropdownMenu>
            {canImportExport && (
              <DropdownMenu>
                <DropdownMenuTrigger asChild>
                  <Button variant="outline" size="sm" className="gap-1.5 text-xs h-9"
                    disabled={selectedProjectId === 'all' || tasks.length === 0}
                    title={selectedProjectId === 'all' ? 'Select a project to export' : 'Export programme'}>
                    <Download className="w-3.5 h-3.5" /> Export
                  </Button>
                </DropdownMenuTrigger>
                <DropdownMenuContent align="end">
                  <DropdownMenuItem onClick={handleExportMspdi}>MS Project XML (.xml)</DropdownMenuItem>
                  <DropdownMenuItem onClick={handleExportExcel}>Excel (.xlsx)</DropdownMenuItem>
                </DropdownMenuContent>
              </DropdownMenu>
            )}
            {canImportExport && (
              <Button onClick={() => { if (selectedProjectId === 'all' && projects[0]?.id) setSelectedProjectId(projects[0].id); setShowImportDialog(true); }} disabled={!!deleteProgress} className="gap-2"><Upload className="w-4 h-4" /> Import</Button>
            )}
            {canDeleteTasks && (
              <Button variant="destructive" size="icon"
                onClick={() => setShowDeleteConfirm(true)}
                disabled={!selectedProjectId || selectedProjectId === 'all' || tasks.length === 0 || !!importProgress}
                title="Delete all tasks">
                <Trash2 className="w-4 h-4" />
              </Button>
            )}
            </div>

            {/* Phones: the toolbar actions above, in one menu. Schedule settings and
                baselines stay desktop-only (planning tools, not site tools). */}
            <div className="md:hidden">
              <DropdownMenu>
                <DropdownMenuTrigger asChild>
                  <Button variant="outline" size="icon" aria-label="More actions"><MoreHorizontal className="w-4 h-4" /></Button>
                </DropdownMenuTrigger>
                <DropdownMenuContent align="end" className="w-56">
                  {programmeEditable && (
                    <DropdownMenuItem onClick={() => setShowAddTask(true)}><Plus className="w-4 h-4 mr-2" /> Add task</DropdownMenuItem>
                  )}
                  {canAssignSubs && (
                    <DropdownMenuItem onClick={() => setShowAssignSubs(true)}><HardHat className="w-4 h-4 mr-2" /> Assign subs to tasks</DropdownMenuItem>
                  )}
                  {canPublish && !programmeLocked && (
                    <DropdownMenuItem onClick={handleLock} disabled={isLocking || tasks.length === 0}><Lock className="w-4 h-4 mr-2" /> Lock programme</DropdownMenuItem>
                  )}
                  {isAdmin && programmeLocked && selectedProjectId !== 'all' && (
                    <DropdownMenuItem onClick={handleUnlock} disabled={isLocking}><Unlock className="w-4 h-4 mr-2" /> Unlock programme</DropdownMenuItem>
                  )}
                  {canPublish && programmeLocked && (
                    <DropdownMenuItem onClick={handlePublish} disabled={isNotifying}><Send className="w-4 h-4 mr-2" /> {isNotifying ? 'Publishing…' : 'Publish to team'}</DropdownMenuItem>
                  )}
                  <DropdownMenuSeparator />
                  <DropdownMenuItem onClick={() => handlePrint('a4')} disabled={isExportingPdf || selectedProjectId === 'all' || tasks.length === 0}>
                    <Printer className="w-4 h-4 mr-2" /> PDF — A4 landscape
                  </DropdownMenuItem>
                  <DropdownMenuItem onClick={() => handlePrint('a3')} disabled={isExportingPdf || selectedProjectId === 'all' || tasks.length === 0}>
                    <Printer className="w-4 h-4 mr-2" /> PDF — A3 landscape
                  </DropdownMenuItem>
                  {canImportExport && (
                    <>
                      <DropdownMenuItem onClick={handleExportMspdi} disabled={selectedProjectId === 'all' || tasks.length === 0}>
                        <Download className="w-4 h-4 mr-2" /> Export MS Project XML
                      </DropdownMenuItem>
                      <DropdownMenuItem onClick={handleExportExcel} disabled={selectedProjectId === 'all' || tasks.length === 0}>
                        <Download className="w-4 h-4 mr-2" /> Export Excel
                      </DropdownMenuItem>
                      <DropdownMenuItem
                        onClick={() => { if (selectedProjectId === 'all' && projects[0]?.id) setSelectedProjectId(projects[0].id); setShowImportDialog(true); }}
                        disabled={!!deleteProgress}>
                        <Upload className="w-4 h-4 mr-2" /> Import
                      </DropdownMenuItem>
                    </>
                  )}
                  {canDeleteTasks && (
                    <>
                      <DropdownMenuSeparator />
                      <DropdownMenuItem
                        onClick={() => setShowDeleteConfirm(true)}
                        disabled={!selectedProjectId || selectedProjectId === 'all' || tasks.length === 0 || !!importProgress}
                        className="text-destructive focus:text-destructive">
                        <Trash2 className="w-4 h-4 mr-2" /> Delete all tasks
                      </DropdownMenuItem>
                    </>
                  )}
                </DropdownMenuContent>
              </DropdownMenu>
            </div>
          </div>
        }
      />

      <Tabs value={activeTab} onValueChange={setActiveTab} className="flex-1 flex flex-col overflow-hidden">
        {isMobile && activeTab === 'gantt' && (
          <div className="flex items-center gap-2 py-2 border-b bg-muted/20 overflow-x-auto flex-shrink-0">
            <Button size="sm" variant="outline" onClick={expandAll} className="flex-shrink-0 h-8 text-xs gap-1"><ChevronsUpDown className="w-3 h-3" /> Expand All</Button>
            <Button size="sm" variant="outline" onClick={collapseAll} className="flex-shrink-0 h-8 text-xs gap-1"><ChevronsDownUp className="w-3 h-3" /> Collapse</Button>
          </div>
        )}
        <div className="overflow-x-auto flex-shrink-0"><TabsList className="flex w-max">
          <TabsTrigger value="gantt">Gantt Chart</TabsTrigger>
          <TabsTrigger value="lookahead" className="gap-1.5"><CalendarDays className="w-3.5 h-3.5" /> Look Ahead</TabsTrigger>
          <TabsTrigger value="health" className="gap-1.5"><LayoutDashboard className="w-3.5 h-3.5" /> Health</TabsTrigger>
        </TabsList></div>

        {/* ── Gantt ── */}
        <TabsContent value="gantt" className="flex-1 flex border rounded-lg overflow-hidden bg-card">
          {isMobile ? (
            <div className="flex-1 overflow-hidden">
              <MobileTaskList
                tasks={tasks}
                visibleTasks={visibleTasks}
                scheduledMap={scheduledMap}
                expandedIds={expandedIds}
                onToggleExpand={onToggleExpand}
                onTaskClick={setSelectedTask}
                totalWorkingDays={totalWorkingDays}
                showCritical={showCriticalPath}
              />
            </div>
          ) : (
            <>
              <button onClick={() => setTaskListCollapsed(!taskListCollapsed)}
                className="flex items-center justify-center w-8 bg-muted/30 hover:bg-muted transition-colors border-r flex-shrink-0"
                title={taskListCollapsed ? 'Show task list' : 'Hide task list'}>
                {taskListCollapsed ? <PanelLeftOpen className="w-4 h-4 text-muted-foreground" /> : <PanelLeftClose className="w-4 h-4 text-muted-foreground" />}
              </button>

              {!taskListCollapsed && (
                <div className="w-[672px] xl:w-[772px] flex-shrink-0 overflow-hidden">
                  <TaskList
                    tasks={tasks}
                    visibleTasks={visibleTasks}
                    scheduledMap={scheduledMap}
                    expandedIds={expandedIds}
                    onToggleExpand={onToggleExpand}
                    onTaskClick={setSelectedTask}
                    onEditTask={taskEditable ? setEditingTask : undefined}
                    canDeleteTasks={canDeleteTasks}
                    baselineMap={baselineMap}
                    hoveredTaskId={hoveredTaskId}
                    onHoverTask={setHoveredTaskId}
                    onNameCommit={handleNameCommit}
                    onDurationCommit={handleResizeTask}
                    onStartCommit={handleMoveTask}
                    onPredecessorsCommit={handlePredecessorsCommit}
                    onProgressCommit={handleProgressCommit}
                    onCreateTask={handleCreateInline}
                    onTaskAction={handleTaskAction}
                    editable={programmeEditable}
                    totalWorkingDays={totalWorkingDays}
                    showCritical={showCriticalPath}
                    revealTaskId={revealTaskId}
                    onRevealed={() => setRevealTaskId(null)}
                    onCursorTaskChange={(task) => { cursorTaskRef.current = task; }}
                    scrollRef={taskScrollRef}
                    onScroll={() => {
                      if (taskScrollRef.current && ganttScrollRef.current) {
                        syncScroll(taskScrollRef.current, ganttScrollRef.current);
                      }
                    }}
                  />
                </div>
              )}

              <GanttChart
                tasks={tasks}
                visibleTasks={visibleTasks}
                scheduledMap={scheduledMap}
                zoom={zoom}
                scrollRef={ganttScrollRef}
                onScroll={() => {
                  if (taskScrollRef.current && ganttScrollRef.current) {
                    syncScroll(ganttScrollRef.current, taskScrollRef.current);
                  }
                }}
                baselineMap={baselineMap}
                onTaskClick={setSelectedTask}
                editable={programmeEditable && !isMobile}
                dataDate={selectedProjectId !== 'all' ? (programme?.data_date || null) : null}
                criticalOnly={showCriticalPath}
                onMoveTask={handleMoveTask}
                onResizeTask={handleResizeTask}
                onCreateDependency={handleCreateDependency}
                hoveredTaskId={hoveredTaskId}
                onHoverTask={setHoveredTaskId}
              />
            </>
          )}
        </TabsContent>

        <TabsContent value="lookahead" className="flex-1 overflow-hidden border rounded-lg bg-card">
          <LookAhead
            tasks={tasks}
            scheduledMap={scheduledMap}
            allTasks={allTasks}
            programmesByProject={programmesByProject}
            canUpdateProgress={canEdit(user, 'programme')}
            projectsById={projectsById}
            showProject={selectedProjectId === 'all'}
          />
        </TabsContent>

        <TabsContent value="health" className="flex-1 overflow-hidden border rounded-lg bg-card">
          <ProgrammeHealth tasks={tasks} scheduledMap={scheduledMap} baselineMap={baselineMap} />
        </TabsContent>
      </Tabs>

      {/* Inline task editor */}
      <TaskInlineEditor
        task={editingTask}
        tasks={tasks}
        team={projects.find(p => p.id === editingTask?.project_id)?.team || []}
        scheduleOptions={scheduleOptions}
        editable={programmeEditable}
        open={!!editingTask}
        onOpenChange={open => { if (!open) setEditingTask(null); }}
      />

      {/* Progress tracking panel */}
      <TaskProgressPanel
        task={selectedTask}
        tasks={tasks}
        scheduledMap={scheduledMap}
        scheduleOptions={scheduleOptions}
        editable={progressEditable}
        open={!!selectedTask}
        onOpenChange={open => { if (!open) setSelectedTask(null); }}
        onEdit={taskEditable ? (t) => { setSelectedTask(null); setEditingTask(t); } : undefined}
      />

      {/* Add task */}
      <AddTaskDialog
        open={showAddTask}
        onOpenChange={setShowAddTask}
        projectId={selectedProjectId}
        tasks={tasks}
        scheduleOptions={scheduleOptions}
        getAnchorTask={() => cursorTaskRef.current}
        onCreated={revealTask}
      />

      {showAssignSubs && (
        <AssignSubsDialog
          projectId={selectedProjectId}
          team={selectedTeam}
          tasks={tasks}
          userId={user?.id || null}
          onClose={() => setShowAssignSubs(false)}
        />
      )}

      {/* MS Project resources → team members (before the diff / calendar steps) */}
      <ImportResourcesDialog
        open={!!pendingResourceImport}
        matches={pendingResourceImport?.matches || []}
        team={projects.find(p => p.id === selectedProjectId)?.team || []}
        fileName={pendingResourceImport?.fileName || ''}
        onConfirm={handleConfirmResourceImport}
        onCancel={() => { setPendingResourceImport(null); setMppFile(null); }}
      />

      {/* Update-import review (diff before commit) */}
      <ImportDiffDialog
        open={!!pendingImport}
        onOpenChange={open => { if (!open) setPendingImport(null); }}
        diff={pendingImport?.diff || null}
        fileName={pendingImport?.fileName || ''}
        calendarWarning={pendingImport?.calendarWarning || null}
        shutdownScopes={shutdownScopes}
        onAddShutdown={(range, scope) => addImportShutdown(
          pendingImport?.calendarWarning, range, scope,
          (warning) => setPendingImport(p => p && { ...p, calendarWarning: warning }),
        )}
        addingShutdown={addingShutdown}
        onConfirm={handleConfirmUpdateImport}
        onCancel={() => { setPendingImport(null); setMppFile(null); }}
      />

      {/* Fresh import: the file's MS Project calendar disagrees with CIQ's */}
      <AlertDialog
        open={!!pendingCalendarImport}
        onOpenChange={(open) => { if (!open) { setPendingCalendarImport(null); setMppFile(null); } }}
      >
        <AlertDialogContent className="sm:max-w-xl">
          <AlertDialogHeader>
            <AlertDialogTitle>
              {pendingCalendarImport && !pendingCalendarImport.warning
                ? 'Dates now match MS Project'
                : <>Some dates won&rsquo;t match MS Project</>}
            </AlertDialogTitle>
            <AlertDialogDescription>
              <span className="font-medium text-foreground">{pendingCalendarImport?.fileName}</span> is ready
              to import
              {pendingCalendarImport && !pendingCalendarImport.warning
                ? <>. Its close-down is now in the schedule settings, so CIQ&rsquo;s dates line up with MS Project&rsquo;s.</>
                : <>, but CIQ&rsquo;s calendar moves some of its dates.</>}
            </AlertDialogDescription>
          </AlertDialogHeader>
          <div className="max-h-[50vh] overflow-y-auto">
            <ImportCalendarWarning
              warning={pendingCalendarImport?.warning}
              shutdownScopes={shutdownScopes}
              onAddShutdown={(range, scope) => addImportShutdown(
                pendingCalendarImport?.warning, range, scope,
                (warning) => setPendingCalendarImport(p => p && { ...p, warning }),
              )}
              addingShutdown={addingShutdown}
            />
          </div>
          <AlertDialogAction onClick={handleConfirmCalendarImport} disabled={addingShutdown}>
            {pendingCalendarImport && !pendingCalendarImport.warning ? 'Import' : 'Import anyway'}
          </AlertDialogAction>
          <AlertDialogCancel>Cancel</AlertDialogCancel>
        </AlertDialogContent>
      </AlertDialog>

      {/* Import progress modal */}
      <ProgressModal
        open={!!importProgress}
        title="Importing Programme"
        stage={importProgress?.stage}
        stageOf={importProgress?.stageOf}
        pct={importProgress?.pct || 0}
        statusText={importProgress?.statusText}
        error={importProgress?.error}
        onRetry={() => { setImportProgress(null); setShowImportDialog(true); }}
        onClose={() => { setImportProgress(null); setMppFile(null); }}
      />

      {/* Delete progress modal */}
      <ProgressModal
        open={!!deleteProgress}
        title="Deleting Programme"
        pct={deleteProgress?.pct || 0}
        statusText={deleteProgress?.statusText}
        error={deleteProgress?.error}
        onClose={() => setDeleteProgress(null)}
      />

      {/* Delete confirm */}
      <AlertDialog open={showDeleteConfirm} onOpenChange={setShowDeleteConfirm}>
        <AlertDialogContent>
          <AlertDialogHeader>
            <AlertDialogTitle>Delete all tasks?</AlertDialogTitle>
            <AlertDialogDescription>
              This will permanently delete all {tasks.length} task{tasks.length !== 1 ? 's' : ''} in this project. This cannot be undone.
            </AlertDialogDescription>
          </AlertDialogHeader>
          <AlertDialogAction onClick={handleDeleteAllTasks} className="bg-destructive text-destructive-foreground hover:bg-destructive/90">
            Delete All
          </AlertDialogAction>
          <AlertDialogCancel>Cancel</AlertDialogCancel>
        </AlertDialogContent>
      </AlertDialog>

      {/* Publish: the programme PDF could not be attached */}
      <AlertDialog open={!!pdfIssue} onOpenChange={(open) => !open && setPdfIssue(null)}>
        <AlertDialogContent>
          <AlertDialogHeader>
            <AlertDialogTitle>Send without the programme PDF?</AlertDialogTitle>
            <AlertDialogDescription>
              {pdfIssue?.reason === 'no_tasks' && 'This programme has no tasks, so there is nothing to put in a PDF. '}
              {pdfIssue?.reason === 'too_large' && `The programme PDF is ${pdfIssue.detail}, which is too large to email. `}
              {pdfIssue?.reason === 'failed' && `The programme PDF could not be generated (${pdfIssue.detail}). `}
              The notification can still go out with the “Log in to View Programme” link instead.
            </AlertDialogDescription>
          </AlertDialogHeader>
          <AlertDialogAction onClick={() => sendPublishNotification(null)}>
            Send without PDF
          </AlertDialogAction>
          <AlertDialogCancel>Cancel</AlertDialogCancel>
        </AlertDialogContent>
      </AlertDialog>

      {/* Import dialog */}
      <Dialog open={showImportDialog} onOpenChange={setShowImportDialog}>
        <DialogContent className="sm:max-w-lg">
          <DialogHeader><DialogTitle>Import Schedule</DialogTitle></DialogHeader>
          <div className="space-y-4">
            <p className="text-sm text-muted-foreground">
              Import from MS Project or Excel. Re-importing an updated XML file into an existing
              programme shows a review screen — existing tasks are updated by their MS Project ID,
              new ones added, and nothing is deleted.
            </p>
            <div className="grid grid-cols-3 gap-2 text-xs">
              <div className="rounded-md border p-2.5 space-y-1"><p className="font-semibold">XML (recommended)</p><p className="text-muted-foreground">File → Save As → XML Format</p></div>
              <div className="rounded-md border p-2.5 space-y-1"><p className="font-semibold">Excel / CSV</p><p className="text-muted-foreground">Name, Start, End, Duration, WBS, %</p></div>
              <div className="rounded-md border p-2.5 space-y-1"><p className="font-semibold">MPX</p><p className="text-muted-foreground">File → Save As → MPX</p></div>
            </div>
            <div>
              <Label>Select Project *</Label>
              <Select value={selectedProjectId !== 'all' ? selectedProjectId : (projects[0]?.id || '')} onValueChange={setSelectedProjectId}>
                <SelectTrigger><SelectValue placeholder="Select project" /></SelectTrigger>
                <SelectContent>{projects.map(p => <SelectItem key={p.id} value={p.id}>{p.name}</SelectItem>)}</SelectContent>
              </Select>
            </div>
            <div>
              <Label>Schedule File *</Label>
              <Input type="file" accept=".xml,.mpx,.xlsx,.xls,.csv" onChange={e => setMppFile(e.target.files?.[0] || null)} />
              {mppFile && <p className="text-xs text-muted-foreground mt-1">Selected: {mppFile.name}</p>}
            </div>
          </div>
          <DialogFooter>
            <Button variant="outline" onClick={() => { setShowImportDialog(false); setMppFile(null); }}>Cancel</Button>
            <Button onClick={handleMPPUpload} disabled={!mppFile || !selectedProjectId || selectedProjectId === 'all'}>
              Import Schedule
            </Button>
          </DialogFooter>
        </DialogContent>
      </Dialog>

    </div>
  );
}