export type SplitDir = 'right' | 'down' | 'auto';
export type TileKind = 'empty' | 'web' | 'app' | 'android';
export type TileStatus = 'idle' | 'loading' | 'launching' | 'ready' | 'error';
export interface TileState {
  id: string;
  label: string;
  kind: TileKind;
  title: string;
  url: string;
  status: TileStatus;
  error: string;
  canBack: boolean;
  canForward: boolean;
  hint?: { near?: string | null; dir: SplitDir };
}
export interface AgentState {
  id: string;
  name: string;
  hint?: { near?: string | null; dir: SplitDir };
  profileId: string;
  tileLabel: string;
  queue?: { id: string; prompt: string }[];
}
export interface WorkspaceState { id: string; name: string; folder: string | null; agents: AgentState[]; tiles: TileState[] }
export interface FolderFile { name: string; path: string }
export interface Profile {
  id: string; name: string; baseUrl: string; model: string;
  hasApiKey: boolean; inputPrice: number; outputPrice: number;
}
export interface Settings extends Omit<Profile, 'id' | 'name'> {
  profileId: string; profileName: string; profiles: Profile[];
  maxSteps: number; requestTimeout: number; observationInterval: number; reconnectAttempts: number;
  encryptionAvailable: boolean; historyDays: number; smartWait: boolean; restoreSession: boolean;
  observationMode: 'smart' | 'text' | 'vision';
  androidSerial: string;
}
export interface SettingsInput extends Settings { apiKey?: string; clearApiKey?: boolean }
export type TaskStatus = 'running' | 'paused' | 'waiting_input' | 'stopping' | 'completed' | 'failed' | 'stopped' | 'limited' | 'interrupted';
export interface TaskEvent { id: string; at: string; kind: string; title: string; detail: string; image?: string }
export interface PlanStep { title: string; status: 'pending' | 'in_progress' | 'completed' }
export interface TaskActivity { kind: 'waiting' | 'condition' | 'reconnecting'; title: string; detail: string; until?: number; seconds?: number; attempt?: number; total?: number; exhausted?: boolean }
export interface Task {
  id: string;
  workspaceId: string;
  workspace: string;
  agentId?: string;
  agentName?: string;
  prompt: string;
  status: TaskStatus;
  model: string;
  steps: number;
  toolCalls: number;
  usage?: {
    inputTokens: number; outputTokens: number; screenshots: number; textReads?: number; elapsedMs: number; estimatedCost?: number;
    requests?: number; sentImages?: number; captures?: number; domReads?: number; axNames?: number;
    uiaReads?: number; androidReads?: number; ocrReads?: number; verifiedFields?: number;
  };
  plan?: PlanStep[];
  planNote?: string;
  activity?: TaskActivity;
  createdAt: string;
  finishedAt?: string;
  question?: string;
  events: TaskEvent[];
  result: string;
  error: string;
}
export interface AppEntry { name: string; id: string; android: boolean }
export interface DesktopWindow { hwnd: string; title: string; process: string }
export interface Rect { x: number; y: number; width: number; height: number }
export type OpenTarget = { kind: 'web'; url: string } | { kind: 'app'; id: string; name: string; android: boolean } | { kind: 'window'; hwnd: string } | { kind: 'file'; path: string };
export interface Bootstrap { settings: Settings; version: string; workspaces: WorkspaceState[]; activeId: string; sessions: Record<string, Task[]>; drafts: Record<string, string> }
export interface ConnectionResult { message: string; latency: number; vision: boolean }
export type CocoEvent =
  | { type: 'workspaces'; workspaces: WorkspaceState[] }
  | { type: 'task'; wsId: string; agentId?: string; task: Task; event?: TaskEvent }
  | { type: 'agent-reset'; wsId: string; agentId: string }
  | { type: 'settings'; settings: Settings }
  | { type: 'sessions-cleared'; agentIds: string[] }
  | { type: 'history-removed'; ids: string[] }
  | { type: 'reveal'; wsId: string; tileId: string }
  | { type: 'focus'; wsId: string; tileId: string }
  | { type: 'notice'; message: string; error?: boolean };
export type Result<T> = { ok: true; data: T } | { ok: false; error: string };
export interface CocoAPI {
  bootstrap(): Promise<Result<Bootstrap>>;
  getSettings(profileId: string): Promise<Result<Settings>>;
  removeProfile(profileId: string): Promise<Result<Settings>>;
  saveSettings(input: SettingsInput): Promise<Result<Settings>>;
  testConnection(input: SettingsInput, vision: boolean): Promise<Result<ConnectionResult>>;
  historyList(): Promise<Result<Task[]>>;
  historyGet(id: string): Promise<Result<Task | null>>;
  deleteHistory(id: string): Promise<Result<void>>;
  clearHistory(): Promise<Result<void>>;
  exportHistory(id?: string): Promise<Result<string | null>>;
  createWorkspace(): Promise<Result<string>>;
  closeWorkspace(id: string): Promise<Result<string>>;
  renameWorkspace(id: string, name: string): Promise<Result<void>>;
  activateWorkspace(id: string): Promise<Result<void>>;
  layout(wsId: string, rects: Record<string, Rect | null>): void;
  addTile(wsId: string, hint?: { near?: string | null; dir?: SplitDir }): Promise<Result<string>>;
  openTile(wsId: string, tileId: string, target: OpenTarget): Promise<Result<void>>;
  closeTile(wsId: string, tileId: string): Promise<Result<void>>;
  navTile(wsId: string, tileId: string, action: 'back' | 'forward' | 'reload' | 'url', url?: string): Promise<Result<void>>;
  focusTile(wsId: string, tileId: string): Promise<Result<void>>;
  chooseFolder(wsId: string): Promise<Result<string | null>>;
  clearFolder(wsId: string): Promise<Result<void>>;
  folderFiles(wsId: string, query?: string): Promise<Result<FolderFile[]>>;
  revealFolder(wsId: string): Promise<Result<void>>;
  apps(refresh?: boolean): Promise<Result<AppEntry[]>>;
  windows(): Promise<Result<DesktopWindow[]>>;
  addAgent(wsId: string, hint?: { near?: string | null; dir?: SplitDir }): Promise<Result<string>>;
  closeAgent(wsId: string, agentId: string): Promise<Result<void>>;
  configureAgent(wsId: string, agentId: string, input: Pick<AgentState, 'tileLabel' | 'profileId'>): Promise<Result<void>>;
  saveDraft(agentId: string, text: string): Promise<Result<void>>;
  enqueueTask(wsId: string, agentId: string, prompt: string): Promise<Result<void>>;
  cancelQueuedTask(wsId: string, agentId: string, id: string): Promise<Result<void>>;
  send(wsId: string, text: string, agentId?: string): Promise<Result<Task>>;
  pause(wsId: string, agentId?: string): Promise<Result<Task>>;
  resume(wsId: string, agentId?: string): Promise<Result<Task>>;
  stop(wsId: string, agentId?: string): Promise<Result<Task>>;
  answer(wsId: string, text: string, agentId?: string): Promise<Result<Task>>;
  reset(wsId: string, agentId?: string): Promise<Result<void>>;
  windowAction(action: 'minimize' | 'maximize' | 'close'): Promise<Result<void>>;
  onEvent(callback: (event: CocoEvent) => void): () => void;
}
declare global { interface Window { coco?: CocoAPI } }
