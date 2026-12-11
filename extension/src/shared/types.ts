export type BrowserName = "chrome" | "firefox" | "safari";

export type FocusMode = "study_blocks" | "strict_study" | "always" | "off";

export type DomainCategory = "study" | "research" | "reference" | "distraction" | "neutral";

export interface ExtensionSettings {
  relayUrl: string;
  relayToken: string;
  mode: FocusMode;
  blockYTShorts: boolean;
  blockYouTubeAll: boolean;
  customBlocklist: string[];
  customAllowlist: string[];
  ignoredDomains: string[];
  pauseUntilMs: number;
  syncEnabled: boolean;
}

export const DEFAULT_RELAY_URL = "http://localhost:8000";

export const DEFAULT_SETTINGS: ExtensionSettings = {
  relayUrl: DEFAULT_RELAY_URL,
  relayToken: "",
  mode: "study_blocks",
  blockYTShorts: true,
  blockYouTubeAll: false,
  customBlocklist: [],
  customAllowlist: [],
  ignoredDomains: [],
  pauseUntilMs: 0,
  syncEnabled: true,
};

export interface ActiveBypass {
  domain: string;
  expiresAtMs: number;
  reason: string;
}

export interface RelayBlock {
  id: string;
  title: string;
  bucket: string;
  start: string;
  end: string;
  task_id?: string;
  remaining_min?: number;
  starts_in_min?: number;
}

export interface SubtimerSummary {
  id: string;
  label: string;
  elapsed_sec: number;
  started_at?: string;
  state: string;
}

export interface RelayTimer {
  state: string;
  bucket?: string;
  task_id?: string;
  block_id?: string;
  planned_min?: number;
  elapsed_sec: number;
  started_at?: string;
  active_subtimer_id?: string;
  subtimers?: SubtimerSummary[];
}

export interface RelayTask {
  id: string;
  course: string;
  title: string;
  due_at?: string;
  remaining_min: number;
}

export type ExtensionTimerAction = "start" | "pause" | "resume" | "stop";

export interface CreateExtensionTaskPayload {
  title: string;
  course?: string;
  description?: string;
  do_today?: boolean;
  estimated_minutes?: number;
}

export interface CreateExtensionTaskResponse {
  task?: RelayTask;
}

export interface ExtensionTimerControlPayload {
  action: ExtensionTimerAction;
  task_id?: string;
  bucket?: string;
  block_id?: string;
  minutes?: number;
}

export interface ExtensionTimerControlResponse {
  timer?: RelayTimer;
}

export interface ActiveTabInfoResponse {
  ok: true;
  title: string;
  url: string;
}

export interface BrowserFocusConfig {
  mode: FocusMode;
  blocklist: string[];
  allowlist: string[];
  block_yt_shorts: boolean;
  block_youtube_all: boolean;
  updated_at?: string;
}

export interface DomainInsightItem {
  domain: string;
  minutes: number;
  category?: DomainCategory;
  blocked?: number;
}

export interface BrowserInsights {
  today_study_min: number;
  today_distraction_min: number;
  today_neutral_min: number;
  today_focus_score: number | null;
  week_study_min: number;
  week_distraction_min: number;
  week_focus_score: number | null;
  blocked_today: number;
  blocked_week: number;
  bypasses_today: number;
  bypasses_week: number;
  top_study_domains: DomainInsightItem[];
  top_distraction_domains: DomainInsightItem[];
  peak_focus_hours: number[];
  peak_distraction_hours: number[];
  hourly_study_min: number[];
  hourly_distraction_min: number[];
  insights: string[];
}

export interface RelayStatusSnapshot {
  server_time: string;
  active_block: RelayBlock | null;
  next_block: RelayBlock | null;
  timer: RelayTimer;
  should_focus: boolean;
  top_tasks: RelayTask[];
  today_progress: { done_blocks: number; total_blocks: number; logged_min: number };
  focus_config?: BrowserFocusConfig;
  insights?: BrowserInsights;
}

export interface PopupStateResponse {
  ok: true;
  browser: BrowserName;
  settings: ExtensionSettings;
  relay: RelayStatusSnapshot | null;
  focusActiveNow: boolean;
  activeTabDomain: string | null;
  activeTabCategory: DomainCategory | null;
  todayInsights: BrowserInsights;
  activeBypasses: ActiveBypass[];
  lastBlockedDomain: string | null;
  lastSyncAtMs: number;
  lastSyncError: string;
  incognitoTab?: boolean;
  error?: string;
}

export type ExtMessage =
  | { type: "GET_STATE"; tabId?: number; includeToken?: boolean }
  | { type: "GET_ACTIVE_TAB" }
  | { type: "ADD_TASK"; payload: CreateExtensionTaskPayload }
  | { type: "CONTROL_TIMER"; payload: ExtensionTimerControlPayload }
  | { type: "UPDATE_SETTINGS"; patch: Partial<ExtensionSettings> }
  | { type: "SET_MODE"; mode: FocusMode }
  | { type: "PAUSE_GUARD"; minutes: number }
  | { type: "QUICK_DOMAIN_ACTION"; domain: string; action: "block" | "allow" | "reset" }
  | { type: "GRANT_BYPASS"; domain: string; minutes: number; reason: string }
  | { type: "SYNC_NOW" }
  | { type: "TEST_CONNECTION"; relayUrl: string; relayToken: string }
  | { type: "CLEAR_LOCAL_DATA" };

export interface DomainUsageStat {
  category: DomainCategory;
  seconds: number;
  visits: number;
  blocked: number;
}

export interface BrowserBypassLog {
  at: string;
  domain: string;
  reason: string;
  min: number;
  browser?: BrowserName;
}

export interface BrowserUsageDay {
  date: string;
  by_domain: Record<string, DomainUsageStat>;
  hourly_study_sec?: Record<string, number>;
  hourly_dist_sec?: Record<string, number>;
  blocked_attempts: number;
  bypasses: number;
  bypass_logs?: BrowserBypassLog[];
}

export interface ActiveSession {
  tabId: number;
  windowId?: number;
  domain: string;
  category: DomainCategory;
  startedAtMs: number;
  lastTickMs: number;
}

export interface PendingDeltas {
  date: string;
  deltas: Record<string, DomainUsageStat>;
  hourly_study_sec: Record<string, number>;
  hourly_dist_sec: Record<string, number>;
  blocked_attempts: number;
  bypasses: number;
  bypass_logs: BrowserBypassLog[];
}

export interface TestConnectionResponse {
  ok: true;
  relay: RelayStatusSnapshot;
  latencyMs: number;
}

export interface ErrorResponse {
  ok: false;
  error: string;
}
