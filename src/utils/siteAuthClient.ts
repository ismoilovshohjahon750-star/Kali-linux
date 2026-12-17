const SESSION_STORAGE_KEY = 'win8_site_session_token';

function readStoredToken(): string | null {
  try {
    if (typeof window === 'undefined' || !window.sessionStorage) return null;
    const saved = window.sessionStorage.getItem(SESSION_STORAGE_KEY);
    return saved && saved.trim() ? saved.trim() : null;
  } catch {
    return null;
  }
}

function writeStoredToken(token: string | null): void {
  try {
    if (typeof window === 'undefined' || !window.sessionStorage) return;
    if (token) {
      window.sessionStorage.setItem(SESSION_STORAGE_KEY, token);
    } else {
      window.sessionStorage.removeItem(SESSION_STORAGE_KEY);
    }
  } catch {
    // ignore storage errors in restricted iframes
  }
}

let currentAuthToken: string | null = readStoredToken();
let unauthorizedHandler: (() => void) | null = null;

export function setSiteAuthToken(token: string | null): void {
  currentAuthToken = token;
  writeStoredToken(token);
}

export function getSiteAuthToken(): string | null {
  return currentAuthToken;
}

export function setOnUnauthorized(handler: (() => void) | null): void {
  unauthorizedHandler = handler;
}

export async function authFetch(
  input: RequestInfo | URL,
  init: RequestInit = {},
): Promise<Response> {
  const headers = new Headers(init.headers || undefined);
  if (currentAuthToken && !headers.has('Authorization')) {
    headers.set('Authorization', `Bearer ${currentAuthToken}`);
  }
  const response = await fetch(input, {
    ...init,
    headers,
  });
  if (response.status === 401 && currentAuthToken) {
    unauthorizedHandler?.();
  }
  return response;
}
