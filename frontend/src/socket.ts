import { io, type Socket } from 'socket.io-client';

export type ShellType = 'powershell' | 'pwsh' | 'cmd' | 'wsl';

export interface SessionSummary {
  sessionId: string;
  shell: ShellType;
  executable: string;
  cwd: string;
  pid: number;
  cols: number;
  rows: number;
  createdAt: string;
  lastActivityAt: string;
  status: 'running' | 'exited' | 'error' | 'closed';
  exitCode: number | null;
  exitSignal: number | null;
  errorMessage: string | null;
  rendererConnected: boolean;
  browserClientCount: number;
  playwrightRendererConnected: boolean;
  outputSeq: number;
  pendingApprovalCount: number;
}

export type ReplayEvent =
  | { type: 'data'; data: string }
  | { type: 'resize'; cols: number; rows: number };

export interface PendingApproval {
  id: string;
  sessionId: string;
  command: string;
  reason: string;
  createdAt: string;
}

export interface AttachResponse {
  ok: boolean;
  session?: SessionSummary;
  replayEvents?: ReplayEvent[];
  pendingApprovals?: PendingApproval[];
  error?: { code: string; message: string };
}

export function getAuthToken(): string | undefined {
  const win = window as unknown as { __TB_AUTH_TOKEN__?: string };
  if (win.__TB_AUTH_TOKEN__) return win.__TB_AUTH_TOKEN__;
  const stored = window.localStorage.getItem('terminalbridge_auth_token');
  return stored || undefined;
}

export function createTerminalSocket(): Socket {
  const token = getAuthToken();
  return io({
    transports: ['websocket', 'polling'],
    auth: token ? { token } : undefined,
    reconnection: true,
    reconnectionDelay: 500,
    reconnectionDelayMax: 4000,
  });
}

export async function apiRequest<T>(path: string, init: RequestInit = {}): Promise<T> {
  const token = getAuthToken();
  const headers = new Headers(init.headers);
  if (!headers.has('Content-Type') && init.body) {
    headers.set('Content-Type', 'application/json');
  }
  if (token) {
    headers.set('Authorization', `Bearer ${token}`);
  }

  const response = await fetch(path, {
    ...init,
    headers,
  });

  const data = await response.json();
  if (!response.ok) {
    const msg = data?.error?.message || `HTTP ${response.status}`;
    throw new Error(msg);
  }
  return data as T;
}
