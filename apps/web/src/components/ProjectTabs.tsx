import { scopedThreadKey, scopeThreadRef } from "@t3tools/client-runtime/environment";
import type { EnvironmentThreadShell } from "@t3tools/client-runtime/state/models";
import { groupIconFallbacks } from "@t3tools/client-runtime/state/project-grouping";
import { filterVisibleThreadListThreads } from "@t3tools/client-runtime/state/thread-list";
import { effectiveSnoozed } from "@t3tools/client-runtime/state/thread-settled";
import type { ScopedProjectRef } from "@t3tools/contracts";
import { useNavigate } from "@tanstack/react-router";
import * as Schema from "effect/Schema";
import { useGT, useMessages } from "gt-react";
import { XIcon } from "lucide-react";

import { cn } from "~/lib/utils";
import { useLocalStorage } from "../hooks/useLocalStorage";
import { useNowMinute } from "../hooks/useNowMinute";
import { useSidebarProjectGroups } from "../hooks/useSidebarProjectGroups";
import type { SidebarProjectSnapshot } from "../sidebarProjectGrouping";
import { useDelegatedUnderParent, useQuietThreadShells } from "../state/entities";
import { buildThreadRouteParams } from "../threadRoutes";
import { useUiStateStore } from "../uiStateStore";
import { ProjectFavicon } from "./ProjectFavicon";
import { resolveSidebarFolderDot, resolveThreadLastVisitedAt } from "./Sidebar.logic";
import { FOLDER_DOT_CLASS_NAME, FOLDER_DOT_LABEL } from "./sidebar/SidebarProjectFolderHeader";

const CLOSED_PROJECT_TABS_KEY = "t3code:project-tabs:closed-at";
const ClosedProjectTabs = Schema.Record(Schema.String, Schema.String);

// A project you sent a message in within this window has a tab, until you close it.
const RECENT_WORK_WINDOW_MS = 3 * 24 * 60 * 60 * 1000;

type ProjectDot = NonNullable<ReturnType<typeof resolveSidebarFolderDot>>;

// Which thread a tab opens first: the one that needs you, then a failure, then unread work.
const DOT_PRIORITY: Record<ProjectDot, number> = {
  attention: 0,
  failed: 1,
  unread: 2,
  working: 3,
};

// A project in one of these states gets a tab even after you closed it.
const STICKY_DOTS: ReadonlySet<ProjectDot> = new Set(["attention", "failed", "unread"]);
const DOTS_BY_PRIORITY: readonly ProjectDot[] = ["attention", "failed", "unread", "working"];

type VisitedThread = Omit<EnvironmentThreadShell, "lastVisitedAt"> & {
  lastVisitedAt: string | undefined;
};

interface ProjectTab {
  key: string;
  group: SidebarProjectSnapshot;
  // Every state a thread in the project is in, most urgent first, so a finished agent does not
  // hide one that is still working.
  dots: ProjectDot[];
  // Its status keeps it open, so closing it would do nothing.
  sticky: boolean;
  target: VisitedThread | null;
}

function threadDot(thread: VisitedThread): ProjectDot | null {
  const dot = resolveSidebarFolderDot([thread]);
  // A run that waits on a thread it delegated to is still working; the sidebar row says Waiting.
  if (dot === null && thread.runtime?.status === "running" && thread.blockedOnThreadWait === true) {
    return "working";
  }
  return dot;
}

function threadRank(thread: VisitedThread): number {
  const dot = threadDot(thread);
  return dot === null ? 4 : DOT_PRIORITY[dot];
}

function projectDots(threads: readonly VisitedThread[]): ProjectDot[] {
  const present = new Set(threads.map(threadDot));
  return DOTS_BY_PRIORITY.filter((dot) => present.has(dot));
}

// When you last sent a message in the thread. `lastVisitedAt` is a read watermark (the thread's
// last change when you saw it), not the time you opened it, so it cannot say what you work in.
function lastWorkedAt(thread: VisitedThread): string {
  return thread.latestUserAuthoredMessageAt ?? thread.latestUserMessageAt ?? "";
}

function pickTargetThread(threads: readonly VisitedThread[]): VisitedThread | null {
  let best: VisitedThread | null = null;
  let bestRank = Number.POSITIVE_INFINITY;
  for (const thread of threads) {
    const rank = threadRank(thread);
    const later =
      best !== null &&
      (lastWorkedAt(thread) > lastWorkedAt(best) ||
        (lastWorkedAt(thread) === lastWorkedAt(best) && thread.updatedAt > best.updatedAt));
    if (best === null || rank < bestRank || (rank === bestRank && later)) {
      best = thread;
      bestRank = rank;
    }
  }
  return best;
}

/**
 * One tab per project you work in, with a status dot per state its threads are in. A project
 * you sent a message in recently has a tab until you close it; a new message opens it again. A
 * project with a thread that needs you, failed or finished unread gets a tab even when closed.
 * Like the sidebar folders, only listed threads count: no subagents, settled or snoozed threads.
 */
export function ProjectTabs(props: { activeProjectRef: ScopedProjectRef | null }) {
  const gt = useGT();
  const m = useMessages();
  const navigate = useNavigate();
  const groups = useSidebarProjectGroups();
  const threads = useQuietThreadShells();
  const delegatedUnderParent = useDelegatedUnderParent();
  const localLastVisitedAtById = useUiStateStore((state) => state.threadLastVisitedAtById);
  const setSidebarProjectScopeKeys = useUiStateStore((state) => state.setSidebarProjectScopeKeys);
  const nowMinute = useNowMinute();
  const [closedAtByKey, setClosedAtByKey] = useLocalStorage(
    CLOSED_PROJECT_TABS_KEY,
    {} as Readonly<Record<string, string>>,
    ClosedProjectTabs,
  );
  const nowMs = Date.parse(`${nowMinute}:00Z`);
  const now = new Date(nowMs).toISOString();
  const recentCutoff = new Date(nowMs - RECENT_WORK_WINDOW_MS).toISOString();

  const { activeProjectRef } = props;
  const activeKey =
    activeProjectRef === null
      ? null
      : (groups.find((group) =>
          group.memberProjectRefs.some(
            (ref) =>
              ref.environmentId === activeProjectRef.environmentId &&
              ref.projectId === activeProjectRef.projectId,
          ),
        )?.projectKey ?? null);

  const threadsByProject = new Map<string, VisitedThread[]>();
  for (const thread of filterVisibleThreadListThreads(threads, { delegatedUnderParent })) {
    if (thread.deletedAt !== null || thread.settledOverride === "settled") continue;
    if (effectiveSnoozed(thread, { now })) continue;
    const projectRefKey = `${thread.environmentId}:${thread.projectId}`;
    const visited: VisitedThread = {
      ...thread,
      lastVisitedAt: resolveThreadLastVisitedAt(
        thread.lastVisitedAt,
        localLastVisitedAtById[scopedThreadKey(scopeThreadRef(thread.environmentId, thread.id))],
      ),
    };
    const list = threadsByProject.get(projectRefKey);
    if (list) list.push(visited);
    else threadsByProject.set(projectRefKey, [visited]);
  }

  const tabs: ProjectTab[] = [];
  for (const group of groups) {
    if (group.archived) continue;
    const groupThreads = group.memberProjectRefs.flatMap(
      (ref) => threadsByProject.get(`${ref.environmentId}:${ref.projectId}`) ?? [],
    );
    const dots = projectDots(groupThreads);
    const workedAt = groupThreads.reduce(
      (latest, thread) => (lastWorkedAt(thread) > latest ? lastWorkedAt(thread) : latest),
      "",
    );
    const closedAt = closedAtByKey[group.projectKey] ?? "";
    const sticky = dots.some((dot) => STICKY_DOTS.has(dot));
    const visible =
      group.projectKey === activeKey || (workedAt > recentCutoff && workedAt > closedAt) || sticky;
    if (!visible) continue;
    tabs.push({
      key: group.projectKey,
      group,
      dots,
      sticky,
      target: pickTargetThread(groupThreads),
    });
  }

  // A fixed order keeps each tab where you last saw it; the sidebar order moves with activity.
  tabs.sort((a, b) => a.group.displayName.localeCompare(b.group.displayName));

  // One tab switches nowhere; the bar shows from two projects on.
  if (tabs.length < 2) return null;

  // A tab also filters the sidebar to its project, as picking it in the sidebar's project menu does.
  const openTab = (tab: ProjectTab) => {
    if (tab.target === null) return;
    setSidebarProjectScopeKeys([tab.key]);
    void navigate({
      to: "/$environmentId/$threadId",
      params: buildThreadRouteParams(scopeThreadRef(tab.target.environmentId, tab.target.id)),
    });
  };

  const closeTab = (key: string) => {
    setClosedAtByKey((closed) => ({ ...closed, [key]: new Date().toISOString() }));
  };

  return (
    <nav
      aria-label={gt`Project tabs`}
      data-project-tabs=""
      className="flex h-9 shrink-0 items-center gap-1 overflow-x-auto border-b border-border/60 bg-background px-3 [scrollbar-width:none] sm:px-5"
    >
      {tabs.map((tab) => {
        const active = tab.key === activeKey;
        const closable = !active && !tab.sticky;
        return (
          <div
            key={tab.key}
            // Blocks the middle button's autoscroll and keeps focus where it was.
            onMouseDown={(event) => {
              if (event.button === 1) event.preventDefault();
            }}
            onAuxClick={(event) => {
              if (event.button !== 1) return;
              event.preventDefault();
              if (closable) closeTab(tab.key);
            }}
            className={cn(
              "group/project-tab flex h-7 max-w-56 shrink-0 items-center rounded-md text-xs",
              active
                ? "bg-accent text-foreground"
                : "text-muted-foreground hover:bg-accent/60 hover:text-foreground",
            )}
          >
            <button
              type="button"
              aria-current={active ? "page" : undefined}
              disabled={tab.target === null}
              onClick={() => openTab(tab)}
              className="flex h-full min-w-0 cursor-pointer items-center gap-2 rounded-md px-2.5 outline-none focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-ring disabled:cursor-default"
            >
              <ProjectFavicon
                project={tab.group}
                fallbackProjects={groupIconFallbacks(tab.group.memberProjects, tab.group)}
                className="size-3.5 shrink-0"
              />
              <span className="min-w-0 truncate font-medium">{tab.group.displayName}</span>
              {tab.dots.length > 0 ? (
                <span className="flex shrink-0 items-center gap-1">
                  {tab.dots.map((dot) => (
                    <span
                      key={dot}
                      className={cn(
                        "size-1.5 rounded-full",
                        FOLDER_DOT_CLASS_NAME[dot],
                        dot === "working" && "motion-safe:animate-pulse",
                      )}
                    >
                      <span className="sr-only">{m(FOLDER_DOT_LABEL[dot])}</span>
                    </span>
                  ))}
                </span>
              ) : null}
            </button>
            {closable ? (
              <button
                type="button"
                aria-label={gt`Close ${{ project: tab.group.displayName }} tab`}
                onClick={() => closeTab(tab.key)}
                className="mr-1 flex size-4 shrink-0 items-center justify-center rounded-sm text-muted-foreground opacity-0 outline-none group-hover/project-tab:opacity-100 hover:bg-accent hover:text-foreground focus-visible:opacity-100 focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-ring pointer-coarse:opacity-100"
              >
                <XIcon aria-hidden className="size-3" />
              </button>
            ) : null}
          </div>
        );
      })}
    </nav>
  );
}
