import { useEffect, useMemo, useState } from "react";
import {
  Check,
  Clock,
  ExternalLink,
  Minimize2,
  Pause,
  Play,
  RotateCcw,
  Square,
  X,
} from "lucide-react";
import { useCreateResource, useResourceList, useUpdateResource } from "../../lib/api";
import type { GenericRow } from "../../lib/api";
import { useClientNames } from "../../lib/client-picker";
import { useBusinessProfile } from "../../lib/business";
import { useSession } from "../../lib/session";
import { readStorage, writeStorage } from "../../lib/storage";
import { isFlatRateProject } from "../../../shared/time-rates";
import { timerMinuteSeconds } from "../../../shared/time-entry-times";
import { ClientPicker } from "../client-picker";
import { useToast } from "../toast";

const STORAGE_KEY = "freshbos:timer:v2";
const LEGACY_STORAGE_KEY = "fb:floating-timer:v1";
const OPEN_EVENT = "freshbos:open-timer";

type StoredTimerState = {
  open: boolean;
  minimized: boolean;
  running: boolean;
  elapsedSec: number;
  startedAtMs: number | null;
  clientSourceId: string;
  projectSourceId: string;
  serviceSourceId: string;
  note: string;
  billable: boolean;
  /** "Apply to retainer" when the client or project has one (FreshBooks' timer checkbox). */
  applyToRetainer: boolean;
  /** Resuming a logged entry ("Resume Timer on [Day]"): logging adds to it instead of a new one. */
  resumeEntryId: string | null;
  resumeLabel: string;
};

/** What "Start Timer" on a logged entry fills the timer with. */
export type TimerPreset = {
  clientSourceId?: string;
  projectSourceId?: string;
  serviceSourceId?: string;
  note?: string;
  billable?: boolean;
  /** Resume this entry: the timer starts from its logged time. */
  resumeEntryId?: string;
  resumeLabel?: string;
  elapsedSec?: number;
};

const DEFAULT_STATE: StoredTimerState = {
  open: false,
  minimized: false,
  running: false,
  elapsedSec: 0,
  startedAtMs: null,
  clientSourceId: "",
  projectSourceId: "",
  serviceSourceId: "",
  note: "",
  // No client yet: internal time is Non-Billable (FreshBooks).
  billable: false,
  applyToRetainer: true,
  resumeEntryId: null,
  resumeLabel: "",
};

function loadTimerState(): StoredTimerState {
  const raw = readStorage(STORAGE_KEY, LEGACY_STORAGE_KEY);
  if (!raw) return DEFAULT_STATE;
  try {
    const parsed = JSON.parse(raw) as Partial<StoredTimerState> & { serviceName?: string };
    const { serviceName: _legacyServiceName, ...rest } = parsed;
    return { ...DEFAULT_STATE, ...rest };
  } catch {
    return DEFAULT_STATE;
  }
}

/** Seconds accumulated by a running segment, folded into elapsedSec when the timer stops. */
function runningDelta(state: StoredTimerState, now = Date.now()): number {
  return state.running && state.startedAtMs
    ? Math.max(0, Math.floor((now - state.startedAtMs) / 1000))
    : 0;
}

/** Stop the timer without losing the running segment. */
function pauseState(prev: StoredTimerState): StoredTimerState {
  return {
    ...prev,
    running: false,
    elapsedSec: prev.elapsedSec + runningDelta(prev),
    startedAtMs: null,
  };
}

/** Wall-clock date-time (YYYY-MM-DDTHH:mm:ss, no offset) in the given IANA timezone. */
function localDateTime(timeZone: string, now = new Date()): string {
  try {
    const parts = new Intl.DateTimeFormat("en-CA", {
      timeZone,
      year: "numeric",
      month: "2-digit",
      day: "2-digit",
      hour: "2-digit",
      minute: "2-digit",
      second: "2-digit",
      hourCycle: "h23",
    }).formatToParts(now);
    const get = (t: string) => parts.find((p) => p.type === t)?.value ?? "00";
    return `${get("year")}-${get("month")}-${get("day")}T${get("hour")}:${get("minute")}:${get("second")}`;
  } catch {
    const d = now;
    const pad = (n: number) => String(n).padStart(2, "0");
    return `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}T${pad(d.getHours())}:${pad(d.getMinutes())}:${pad(d.getSeconds())}`;
  }
}

function projectClientId(p: GenericRow): string {
  const raw = (p.rawJson ?? {}) as Record<string, unknown>;
  return String(p.clientSourceId ?? raw.client_id ?? "");
}

export function formatHMS(totalSeconds: number): string {
  const sec = Math.max(0, Math.floor(totalSeconds));
  const h = Math.floor(sec / 3600);
  const m = Math.floor((sec % 3600) / 60);
  const s = sec % 60;
  return `${String(h).padStart(2, "0")}:${String(m).padStart(2, "0")}:${String(s).padStart(2, "0")}`;
}

/**
 * Trigger opening and optionally starting the persistent bottom-right timer from anywhere. A preset
 * fills it from a logged entry ("Start Timer Today" / "Resume Timer on [Day]").
 */
export function openFloatingTimer(autoStart = false, preset?: TimerPreset) {
  if (typeof window === "undefined") return;
  window.dispatchEvent(new CustomEvent(OPEN_EVENT, { detail: { autoStart, preset } }));
}

/** "HH:MM" for a timestamp, in the browser's clock (the time input's). */
function clockOf(ms: number): string {
  const d = new Date(ms);
  return `${String(d.getHours()).padStart(2, "0")}:${String(d.getMinutes()).padStart(2, "0")}`;
}

const NEW = "__new__";

/**
 * Persistent bottom-right floating timer widget:
 * Live `00:00:00` counter, Client/Project/Service picker, Note, Start/Pause, and Log Time CTA.
 */
export function FloatingTimer({ popout = false }: { popout?: boolean } = {}) {
  const toast = useToast();
  const [state, setState] = useState<StoredTimerState>(loadTimerState);
  const [nowMs, setNowMs] = useState(() => Date.now());
  /** Inline "+ New client / project / service" (FreshBooks creates them from the timer). */
  const [creating, setCreating] = useState<"client" | "project" | "service" | null>(null);
  const [newName, setNewName] = useState("");

  const { timezone, timeEntryFormat } = useBusinessProfile();
  // Settings → Time Tracking → Start and end times: the timer has an editable start and no Pause.
  const startEndMode = timeEntryFormat === "startEnd";

  // Only load pickers while the timer panel is actually visible.
  const listsEnabled = popout || (state.open && !state.minimized);
  const { data: projects } = useResourceList<GenericRow>("projects", undefined, {
    enabled: listsEnabled,
  });
  const { data: services } = useResourceList<GenericRow>("services", undefined, {
    enabled: listsEnabled,
  });
  const { data: retainers } = useResourceList<GenericRow>("retainers", undefined, {
    enabled: listsEnabled,
  });
  const createTimeEntry = useCreateResource("timeEntries");
  const updateTimeEntry = useUpdateResource("timeEntries");
  const createClient = useCreateResource<{ sourceId: string }>("clients");
  const createProject = useCreateResource<{ sourceId: string }>("projects");
  const createService = useCreateResource<{ sourceId: string }>("services");

  // The chosen client's name (the clients are searched on the server, #492).
  const selectedProject = (projects ?? []).find((p) => p.sourceId === state.projectSourceId);
  const cMap = useClientNames([
    state.clientSourceId,
    selectedProject ? projectClientId(selectedProject) : null,
  ]);

  const visibleProjects = useMemo(
    () =>
      (projects ?? []).filter(
        (p) => !state.clientSourceId || projectClientId(p) === state.clientSourceId,
      ),
    [projects, state.clientSourceId],
  );

  // A project that moved to another client (#682): the timer shows, and logs, its client now.
  const movedClient =
    selectedProject && projectClientId(selectedProject) !== state.clientSourceId
      ? projectClientId(selectedProject)
      : null;
  useEffect(() => {
    if (movedClient) setState((prev) => ({ ...prev, clientSourceId: movedClient }));
  }, [movedClient]);

  // Persist state changes
  useEffect(() => {
    writeStorage(STORAGE_KEY, JSON.stringify(state));
  }, [state]);

  // One timer across tabs: another tab starting, pausing or logging it updates this one, so two
  // tabs never each keep their own running timer and log the same time twice (#275).
  useEffect(() => {
    const onStorage = (e: StorageEvent) => {
      if (e.key !== STORAGE_KEY) return;
      setState(loadTimerState());
    };
    window.addEventListener("storage", onStorage);
    return () => window.removeEventListener("storage", onStorage);
  }, []);

  // Listen for the global open-timer event
  useEffect(() => {
    const handler = (e: Event) => {
      const detail = (e as CustomEvent<{ autoStart?: boolean; preset?: TimerPreset }>).detail;
      const preset = detail?.preset;
      if (preset) {
        const busy = loadTimerState();
        if (busy.running || busy.elapsedSec > 0) {
          toast("The timer already has time on it. Log or reset it first.", "error");
          setState((prev) => ({ ...prev, open: true, minimized: false }));
          return;
        }
      }
      setState((prev) => {
        const base = preset
          ? {
              ...prev,
              clientSourceId: preset.clientSourceId ?? "",
              projectSourceId: preset.projectSourceId ?? "",
              serviceSourceId: preset.serviceSourceId ?? "",
              note: preset.note ?? "",
              billable: preset.billable ?? prev.billable,
              applyToRetainer: true,
              resumeEntryId: preset.resumeEntryId ?? null,
              resumeLabel: preset.resumeLabel ?? "",
              elapsedSec: preset.elapsedSec ?? 0,
              running: false,
              startedAtMs: null,
            }
          : prev;
        const shouldStart = detail?.autoStart && !base.running;
        return {
          ...base,
          open: true,
          minimized: false,
          running: shouldStart ? true : base.running,
          startedAtMs: shouldStart ? Date.now() : base.startedAtMs,
        };
      });
    };
    window.addEventListener(OPEN_EVENT, handler);
    return () => window.removeEventListener(OPEN_EVENT, handler);
  }, [toast]);

  // Tick every second while running
  useEffect(() => {
    if (!state.running) return;
    const id = window.setInterval(() => setNowMs(Date.now()), 500);
    return () => window.clearInterval(id);
  }, [state.running]);

  const liveSeconds = state.elapsedSec + runningDelta(state, nowMs);

  const toggleRun = () => {
    setState((prev) =>
      prev.running ? pauseState(prev) : { ...prev, running: true, startedAtMs: Date.now() },
    );
  };

  const resetTimer = () => {
    setState((prev) => ({
      ...prev,
      running: false,
      elapsedSec: 0,
      startedAtMs: null,
      resumeEntryId: null,
      resumeLabel: "",
    }));
  };

  /** Start and End Time mode: the start time can be typed (today, in this browser's clock). */
  const setStartClock = (hhmm: string) => {
    const m = /^(\d{1,2}):(\d{2})$/.exec(hhmm);
    if (!m) return;
    const d = new Date();
    d.setHours(Number(m[1]), Number(m[2]), 0, 0);
    if (d.getTime() > Date.now()) return;
    setState((prev) => ({ ...prev, running: true, elapsedSec: 0, startedAtMs: d.getTime() }));
  };

  /** The retainer this time draws down (same rule as the server), or null: hides the checkbox. */
  const retainerFor = (clientId: string, projectId: string): GenericRow | null => {
    const today = localDateTime(timezone).slice(0, 10);
    const live = (r: GenericRow | undefined) =>
      r &&
      Number((r as Record<string, unknown>).visibilityState ?? 0) === 0 &&
      String(r.status ?? "active").toLowerCase() === "active" &&
      (!r.startDate || String(r.startDate).slice(0, 10) <= today);
    const all = retainers ?? [];
    const project = projectId ? (projects ?? []).find((p) => p.sourceId === projectId) : undefined;
    if (project) {
      const rid = String((project as Record<string, unknown>).retainerId ?? "");
      const r = rid ? all.find((x) => x.sourceId === rid) : undefined;
      return live(r) ? r! : null;
    }
    if (!clientId) return null;
    return all.find((r) => String(r.clientSourceId ?? "") === clientId && live(r)) ?? null;
  };

  /** FreshBooks: internal time (no client) and flat-rate projects start Non-Billable. */
  const defaultBillable = (clientId: string, projectId: string): boolean => {
    const project = projectId ? (projects ?? []).find((p) => p.sourceId === projectId) : undefined;
    if (project && isFlatRateProject(project as { projectType?: string | null })) return false;
    return Boolean(clientId || (project ? projectClientId(project) : ""));
  };

  const createInline = async () => {
    const name = newName.trim();
    if (!name || !creating) return;
    try {
      if (creating === "client") {
        const res = await createClient.mutateAsync({ organization: name });
        setState((prev) => ({
          ...prev,
          clientSourceId: res.data.sourceId,
          projectSourceId: "",
          billable: true,
        }));
      } else if (creating === "project") {
        const res = await createProject.mutateAsync({
          title: name,
          clientSourceId: state.clientSourceId || null,
          projectType: "hourly_rate",
        });
        setState((prev) => ({
          ...prev,
          projectSourceId: res.data.sourceId,
          billable: defaultBillable(prev.clientSourceId, ""),
        }));
      } else {
        const res = await createService.mutateAsync({ name, billable: true });
        setState((prev) => ({ ...prev, serviceSourceId: res.data.sourceId }));
      }
      toast(`Created ${creating} “${name}”`, "success");
      setCreating(null);
      setNewName("");
    } catch (err) {
      toast(`Couldn't create the ${creating}: ${(err as Error).message}`, "error");
    }
  };

  const popOut = () => {
    const w = window.open(
      "/timer",
      "freshbos-timer",
      "popup=yes,width=380,height=560,resizable=yes,scrollbars=yes",
    );
    if (!w) {
      toast("Your browser blocked the pop-out window. Allow pop-ups for this site.", "error");
      return;
    }
    // The pop-out shows the same timer (shared through storage); hide this one.
    setState((prev) => ({ ...prev, open: false }));
  };

  const handleLogTime = async () => {
    const tracked = state.elapsedSec + runningDelta(state);
    if (tracked <= 0) return;
    // FreshBooks' timer logs whole minutes (nearest minute, at least one).
    const duration = timerMinuteSeconds(tracked);
    const done = () =>
      setState((prev) => ({
        ...prev,
        running: false,
        elapsedSec: 0,
        startedAtMs: null,
        note: "",
        resumeEntryId: null,
        resumeLabel: "",
      }));
    if (state.resumeEntryId) {
      try {
        await updateTimeEntry.mutateAsync({
          sourceId: state.resumeEntryId,
          body: { duration, note: state.note },
        });
        toast(`Updated the entry to ${formatHMS(duration)}`, "success");
        done();
      } catch (err) {
        toast(`Failed to log time: ${(err as Error).message}`, "error");
      }
      return;
    }
    const project = (projects ?? []).find((p) => p.sourceId === state.projectSourceId);
    // The project's client wins: it may have moved to another client since the timer started (#682).
    const clientSourceId = (project ? projectClientId(project) : "") || state.clientSourceId;
    const clientName = clientSourceId ? cMap.get(clientSourceId) : undefined;
    const service = (services ?? []).find((s) => s.sourceId === state.serviceSourceId);
    const serviceName = service?.title ?? "";
    const startedAt = localDateTime(timezone, new Date(Date.now() - tracked * 1000));
    const retainer = state.billable ? retainerFor(clientSourceId, state.projectSourceId) : null;

    try {
      await createTimeEntry.mutateAsync({
        title: state.note || serviceName || "Time entry",
        clientSourceId: clientSourceId || null,
        projectSourceId: state.projectSourceId || null,
        serviceSourceId: state.serviceSourceId || null,
        status: state.billable ? "unbilled" : "non-billable",
        duration,
        note: state.note,
        billable: state.billable,
        ...(retainer ? { applyToRetainer: state.applyToRetainer } : {}),
        isLogged: true,
        startedAt,
        issueDate: startedAt.slice(0, 10),
        rawJson: {
          duration,
          note: state.note,
          billable: state.billable,
          service_name: serviceName || undefined,
          client_name: clientName,
          local_started_at: startedAt,
          is_logged: true,
        },
      });
      toast(`Logged ${formatHMS(duration)} to Time Tracking`, "success");
      done();
    } catch (err) {
      toast(`Failed to log time: ${(err as Error).message}`, "error");
    }
  };

  if (!state.open && !popout) return null;

  if (state.minimized && !popout) {
    return (
      <button
        type="button"
        className="ui-floating-timer-pill"
        onClick={() => setState((prev) => ({ ...prev, minimized: false }))}
        title="Expand Timer"
      >
        <Clock size={15} style={{ color: state.running ? "#4ade80" : "#94a3b8" }} />
        <span style={{ fontVariantNumeric: "tabular-nums" }}>{formatHMS(liveSeconds)}</span>
      </button>
    );
  }

  return (
    <aside
      className={popout ? "ui-floating-timer ui-floating-timer-popout" : "ui-floating-timer"}
      aria-label="Time Tracking Timer"
    >
      <div
        style={{
          background: "var(--sidebar)",
          color: "#fff",
          padding: "10px 14px",
          display: "flex",
          alignItems: "center",
          justifyContent: "space-between",
        }}
      >
        <div
          style={{ display: "flex", alignItems: "center", gap: 8, fontWeight: 700, fontSize: 13.5 }}
        >
          <Clock size={16} />
          <span>Timer</span>
        </div>
        <div
          style={{
            display: popout ? "none" : "flex",
            alignItems: "center",
            gap: 6,
          }}
        >
          <button
            type="button"
            style={{
              background: "transparent",
              border: 0,
              color: "#fff",
              cursor: "pointer",
              padding: 2,
            }}
            title="Pop out the timer into its own window"
            aria-label="Pop out timer"
            onClick={popOut}
          >
            <ExternalLink size={14} />
          </button>
          <button
            type="button"
            style={{
              background: "transparent",
              border: 0,
              color: "#fff",
              cursor: "pointer",
              padding: 2,
            }}
            title="Minimize"
            onClick={() => setState((prev) => ({ ...prev, minimized: true }))}
          >
            <Minimize2 size={14} />
          </button>
          <button
            type="button"
            style={{
              background: "transparent",
              border: 0,
              color: "#fff",
              cursor: "pointer",
              padding: 2,
            }}
            title="Close timer (tracked time is kept)"
            onClick={() => setState((prev) => ({ ...pauseState(prev), open: false }))}
          >
            <X size={15} />
          </button>
        </div>
      </div>

      <div style={{ padding: 14, display: "flex", flexDirection: "column", gap: 10 }}>
        {/* Big Clock Readout + Controls */}
        <div
          style={{
            display: "flex",
            alignItems: "center",
            justifyContent: "space-between",
            background: "var(--surface-subtle)",
            border: "1px solid var(--border)",
            borderRadius: 8,
            padding: "10px 12px",
          }}
        >
          <div
            style={{
              fontSize: 26,
              fontWeight: 800,
              color: "var(--ui-navy)",
              fontVariantNumeric: "tabular-nums",
              letterSpacing: "-0.02em",
            }}
          >
            {formatHMS(liveSeconds)}
          </div>
          <div style={{ display: "flex", gap: 6 }}>
            <button
              type="button"
              className="btn sm"
              onClick={resetTimer}
              title="Reset Timer"
              disabled={liveSeconds === 0 && !state.running}
            >
              <RotateCcw size={14} />
            </button>
            {startEndMode && state.running ? (
              // Start and End Time mode has no Pause: stopping logs the time from start to now.
              <button
                type="button"
                className="btn sm"
                onClick={handleLogTime}
                disabled={createTimeEntry.isPending || updateTimeEntry.isPending}
              >
                <Square size={13} /> Stop
              </button>
            ) : (
              <button
                type="button"
                className={`btn sm ${state.running ? "" : "primary"}`}
                onClick={toggleRun}
              >
                {state.running ? (
                  <>
                    <Pause size={14} /> Pause
                  </>
                ) : (
                  <>
                    <Play size={14} /> {state.elapsedSec > 0 ? "Resume" : "Start"}
                  </>
                )}
              </button>
            )}
          </div>
        </div>

        {state.resumeEntryId ? (
          <p className="muted" style={{ margin: 0, fontSize: 12.5 }}>
            Resuming the entry on {state.resumeLabel || "its day"}: logging updates it.
          </p>
        ) : null}

        {startEndMode && !state.resumeEntryId ? (
          <div className="field">
            <label htmlFor="timer-start-time">Start time</label>
            <input
              id="timer-start-time"
              type="time"
              className="input"
              value={state.startedAtMs ? clockOf(state.startedAtMs) : ""}
              onChange={(e) => setStartClock(e.target.value)}
            />
          </div>
        ) : null}

        {/* Client / Project Picker */}
        <div className="field">
          <label>Client</label>
          <ClientPicker
            ariaLabel="Client"
            value={state.clientSourceId}
            placeholder="Select a client…"
            options={[{ value: "", label: "No client" }]}
            createLabel="New Client"
            onCreate={() => {
              setCreating("client");
              setNewName("");
            }}
            onChange={(v) => {
              setState((prev) => {
                const keepProject = (projects ?? []).some(
                  (p) => p.sourceId === prev.projectSourceId && (!v || projectClientId(p) === v),
                );
                const projectSourceId = keepProject ? prev.projectSourceId : "";
                return {
                  ...prev,
                  clientSourceId: v,
                  projectSourceId,
                  billable: defaultBillable(v, projectSourceId),
                };
              });
            }}
          />
        </div>

        {creating ? (
          <div className="field">
            <label htmlFor="timer-new-name">
              New {creating} {creating === "client" ? "(company or name)" : "name"}
            </label>
            <div style={{ display: "flex", gap: 6 }}>
              <input
                id="timer-new-name"
                className="input"
                autoFocus
                value={newName}
                onChange={(e) => setNewName(e.target.value)}
                onKeyDown={(e) => {
                  if (e.key === "Enter") void createInline();
                  if (e.key === "Escape") setCreating(null);
                }}
              />
              <button
                type="button"
                className="btn primary sm"
                onClick={() => void createInline()}
                disabled={!newName.trim()}
              >
                Add
              </button>
              <button type="button" className="btn sm" onClick={() => setCreating(null)}>
                Cancel
              </button>
            </div>
          </div>
        ) : null}

        <div
          style={{ display: "grid", gridTemplateColumns: "minmax(0, 1fr) minmax(0, 1fr)", gap: 8 }}
        >
          <div className="field">
            <label htmlFor="timer-project">Project</label>
            <select
              id="timer-project"
              className="select"
              value={state.projectSourceId}
              onChange={(e) => {
                const pid = e.target.value;
                if (pid === NEW) {
                  setCreating("project");
                  setNewName("");
                  return;
                }
                // Choosing a project fills in its client.
                const project = (projects ?? []).find((p) => p.sourceId === pid);
                const cid = project ? projectClientId(project) : "";
                setState((prev) => ({
                  ...prev,
                  projectSourceId: pid,
                  clientSourceId: cid || prev.clientSourceId,
                  billable: defaultBillable(cid || prev.clientSourceId, pid),
                }));
              }}
            >
              <option value="">Internal / None</option>
              {visibleProjects.map((p) => (
                <option key={p.sourceId} value={p.sourceId}>
                  {p.title || p.sourceId}
                </option>
              ))}
              <option value={NEW}>+ New Project</option>
            </select>
          </div>

          <div className="field">
            <label htmlFor="timer-service">Service</label>
            <select
              id="timer-service"
              className="select"
              value={state.serviceSourceId}
              onChange={(e) => {
                const sid = e.target.value;
                if (sid === NEW) {
                  setCreating("service");
                  setNewName("");
                  return;
                }
                setState((prev) => ({ ...prev, serviceSourceId: sid }));
              }}
            >
              <option value="">{(services ?? []).length ? "No service" : "No services yet"}</option>
              {(services ?? []).map((s) => (
                <option key={s.sourceId} value={s.sourceId}>
                  {s.title ?? s.sourceId}
                </option>
              ))}
              <option value={NEW}>+ New Service</option>
            </select>
          </div>
        </div>

        <div className="field">
          <label htmlFor="timer-note">Note</label>
          <input
            id="timer-note"
            className="input"
            placeholder="What are you working on?"
            value={state.note}
            onChange={(e) => setState((prev) => ({ ...prev, note: e.target.value }))}
          />
        </div>

        <div
          style={{
            display: "flex",
            alignItems: "center",
            justifyContent: "space-between",
            marginTop: 2,
          }}
        >
          <label
            style={{
              display: "inline-flex",
              alignItems: "center",
              gap: 6,
              fontSize: 13,
              cursor: "pointer",
            }}
          >
            <input
              type="checkbox"
              className="ui-checkbox"
              checked={state.billable}
              onChange={(e) => setState((prev) => ({ ...prev, billable: e.target.checked }))}
            />
            <span>Billable</span>
          </label>
          {state.billable && retainerFor(state.clientSourceId, state.projectSourceId) ? (
            <label
              style={{
                display: "inline-flex",
                alignItems: "center",
                gap: 6,
                fontSize: 13,
                cursor: "pointer",
              }}
              title="Draws down the client's retainer hours instead of billing this time hourly"
            >
              <input
                type="checkbox"
                className="ui-checkbox"
                checked={state.applyToRetainer}
                onChange={(e) =>
                  setState((prev) => ({ ...prev, applyToRetainer: e.target.checked }))
                }
              />
              <span>Apply to retainer</span>
            </label>
          ) : null}

          <button
            type="button"
            className="btn primary sm"
            onClick={handleLogTime}
            disabled={createTimeEntry.isPending || updateTimeEntry.isPending || liveSeconds <= 0}
            title={liveSeconds <= 0 ? "Start the timer to track time" : undefined}
          >
            <Check size={14} /> Log Time
          </button>
        </div>
      </div>
    </aside>
  );
}

/** The timer's pop-out window (/timer): the same timer, shared with the app's tabs via storage. */
export function TimerPopoutPage() {
  const allowed = useSession().state?.permissions.modules.timeTracking === true;
  if (!allowed)
    return (
      <p className="muted" style={{ padding: 20 }}>
        Your role doesn't include Time Tracking.
      </p>
    );
  return <FloatingTimer popout />;
}
