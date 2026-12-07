import { scopedThreadKey, scopeThreadRef } from "@t3tools/client-runtime/environment";
import type { EnvironmentThreadShell } from "@t3tools/client-runtime/state/models";
import { groupIconFallbacks } from "@t3tools/client-runtime/state/project-grouping";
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
import { useQuietThreadShells } from "../state/entities";
import { buildThreadRouteParams } from "../threadRoutes";
import { useUiStateStore } from "../uiStateStore";
import { ProjectFavicon } from "./ProjectFavicon";
import { resolveSidebarFolderDot, resolveThreadLastVisitedAt } from "./Sidebar.logic";
import { FOLDER_DOT_CLASS_NAME, FOLDER_DOT_LABEL } from "./sidebar/SidebarProjectFolderHeader";

const CLOSED_PROJECT_TABS_KEY = "t3code:project-tabs:closed-at";
const ClosedProjectTabs = Schema.Record(Schema.String, Schema.String);

// A project you visited within this window has a tab, until you close it.
const RECENT_VISIT_WINDOW_MS = 3 * 24 * 60 * 60 * 1000;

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

type VisitedThread = Omit<EnvironmentThreadShell, "lastVisitedAt"> & {
  lastVisitedAt: string | undefined;
};

interface ProjectTab {
  key: string;
  group: SidebarProjectSnapshot;
  dot: ProjectDot | null;
  target: VisitedThread | null;
}

function threadRank(thread: VisitedThread): number {
  const dot = resolveSidebarFolderDot([thread]);
  return dot === null ? 4 : DOT_PRIORITY[dot];
}

function pickTargetThread(threads: readonly VisitedThread[]): VisitedThread | null {
  let best: VisitedThread | null = null;
  let bestRank = Number.POSITIVE_INFINITY;
  for (const thread of threads) {
    const rank = threadRank(thread);
    const recency = thread.lastVisitedAt ?? thread.updatedAt;
    const bestRecency = best === null ? "" : (best.lastVisitedAt ?? best.updatedAt);
    if (rank < bestRank || (rank === bestRank && recency > bestRecency)) {
      best = thread;
      bestRank = rank;
    }
  }
  return best;
}

function latestVisit(threads: readonly VisitedThread[]): string | null {
  let latest: string | null = null;
  for (const thread of threads) {
    if (thread.lastVisitedAt && (latest === null || thread.lastVisitedAt > latest)) {
      latest = thread.lastVisitedAt;
    }
  }
  return latest;
}

/**
 * One tab per project you work in, with the same status dot as the sidebar folders. A project
 * you visited recently has a tab until you close it; a visit after that opens it again. A project
 * with a thread that needs you, failed or finished unread gets a tab even when you closed it.
 */
export function ProjectTabs(props: { activeProjectRef: ScopedProjectRef | null }) {
  const gt = useGT();
  const m = useMessages();
  const navigate = useNavigate();
  const groups = useSidebarProjectGroups();
  const threads = useQuietThreadShells();
  const localLastVisitedAtById = useUiStateStore((state) => state.threadLastVisitedAtById);
  const nowMinute = useNowMinute();
  const [closedAtByKey, setClosedAtByKey] = useLocalStorage(
    CLOSED_PROJECT_TABS_KEY,
    {} as Readonly<Record<string, string>>,
    ClosedProjectTabs,
  );
  const recentCutoff = new Date(
    Date.parse(`${nowMinute}:00Z`) - RECENT_VISIT_WINDOW_MS,
  ).toISOString();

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
  for (const thread of threads) {
    if (thread.archivedAt !== null || thread.deletedAt !== null) continue;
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
    const dot = groupThreads.length === 0 ? null : resolveSidebarFolderDot(groupThreads);
    const visitedAt = latestVisit(groupThreads);
    const closedAt = closedAtByKey[group.projectKey] ?? "";
    const visible =
      group.projectKey === activeKey ||
      (visitedAt !== null && visitedAt > recentCutoff && visitedAt > closedAt) ||
      (dot !== null && STICKY_DOTS.has(dot));
    if (!visible) continue;
    tabs.push({ key: group.projectKey, group, dot, target: pickTargetThread(groupThreads) });
  }

  // A fixed order keeps each tab where you last saw it; the sidebar order moves with activity.
  tabs.sort((a, b) => a.group.displayName.localeCompare(b.group.displayName));

  // One tab switches nowhere; the bar shows from two projects on.
  if (tabs.length < 2) return null;

  const openTab = (tab: ProjectTab) => {
    if (tab.target === null) return;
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
        return (
          <div
            key={tab.key}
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
              {tab.dot ? (
                <span
                  className={cn(
                    "size-1.5 shrink-0 rounded-full",
                    FOLDER_DOT_CLASS_NAME[tab.dot],
                    tab.dot === "working" && "motion-safe:animate-pulse",
                  )}
                >
                  <span className="sr-only">{m(FOLDER_DOT_LABEL[tab.dot])}</span>
                </span>
              ) : null}
            </button>
            {active ? null : (
              <button
                type="button"
                aria-label={gt`Close ${{ project: tab.group.displayName }} tab`}
                onClick={() => closeTab(tab.key)}
                className="mr-1 hidden size-4 shrink-0 items-center justify-center rounded-sm text-muted-foreground outline-none group-hover/project-tab:flex hover:bg-accent hover:text-foreground focus-visible:flex focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-ring"
              >
                <XIcon aria-hidden className="size-3" />
              </button>
            )}
          </div>
        );
      })}
    </nav>
  );
}
