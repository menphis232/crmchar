import { Injectable, signal } from '@angular/core';
import { HttpClient, HttpContext } from '@angular/common/http';
import { Router } from '@angular/router';
import { tap } from 'rxjs/operators';
import { environment } from '../../environments/environment';
import { AiTraining, User } from '../models';
import { OneSignalService } from './onesignal.service';
import { SKIP_ERROR_TOAST } from './error.interceptor';

const TOKEN_KEY = 'tramites_token';
const USER_KEY = 'tramites_user';
const IMPERSONATOR_TOKEN_KEY = 'tramites_impersonator_token';
const IMPERSONATOR_USER_KEY = 'tramites_impersonator_user';
const COOKIE_MAX_AGE_SEC = 60 * 60 * 24 * 30; // 30 días
const REFRESH_THRESHOLD_MS = 1000 * 60 * 60 * 24 * 20; // renovar si quedan < 20 días

function readCookie(name: string): string | null {
  if (typeof document === 'undefined') return null;
  const prefix = `${name}=`;
  const parts = document.cookie.split(';');
  for (const part of parts) {
    const trimmed = part.trim();
    if (trimmed.startsWith(prefix)) {
      return decodeURIComponent(trimmed.slice(prefix.length));
    }
  }
  return null;
}

function writeCookie(name: string, value: string, maxAgeSec: number) {
  if (typeof document === 'undefined') return;
  const secure = typeof location !== 'undefined' && location.protocol === 'https:' ? '; Secure' : '';
  document.cookie = `${name}=${encodeURIComponent(value)}; Max-Age=${maxAgeSec}; Path=/; SameSite=Lax${secure}`;
}

export function clearPersistedSession() {
  try {
    localStorage.removeItem(TOKEN_KEY);
    localStorage.removeItem(USER_KEY);
  } catch { /* ignore */ }
  writeCookie(TOKEN_KEY, '', 0);
}

export function readPersistedToken(): string | null {
  try {
    const fromLs = localStorage.getItem(TOKEN_KEY);
    if (fromLs) return fromLs;
  } catch { /* ignore */ }
  const fromCookie = readCookie(TOKEN_KEY);
  if (fromCookie) {
    try { localStorage.setItem(TOKEN_KEY, fromCookie); } catch { /* ignore */ }
  }
  return fromCookie;
}

function decodeJwtPayload(token: string): any | null {
  try {
    return JSON.parse(atob(token.split('.')[1].replace(/-/g, '+').replace(/_/g, '/')));
  } catch {
    return null;
  }
}

@Injectable({ providedIn: 'root' })
export class AuthService {
  readonly user = signal<User | null>(this.loadUser());
  readonly isLoggedIn = signal(false);
  readonly isImpersonating = signal(!!this.loadImpersonatorBackup());

  constructor(
    private http: HttpClient,
    private router: Router,
    private oneSignal: OneSignalService,
  ) {
    // Si el JWT ya expiró, limpiar almacenamiento para que el login no rebote al panel
    const valid = this.hasValidSession();
    this.isLoggedIn.set(valid);
    if (valid) {
      this.refreshSessionIfNeeded();
    }
  }

  /** true solo si hay token y aún no venció (evita "logueado" fantasma). */
  hasValidSession(): boolean {
    const token = this.getToken();
    if (!token) return false;
    if (this.isJwtExpired(token)) {
      this.clearSessionLocal();
      return false;
    }
    if (!this.user()) {
      const recovered = this.userFromToken(token);
      if (recovered) this.user.set(recovered);
    }
    return true;
  }

  private isJwtExpired(token: string): boolean {
    const payload = decodeJwtPayload(token);
    if (!payload) return true;
    if (!payload?.exp) return false;
    // margen 30s por reloj del cliente
    return payload.exp * 1000 <= Date.now() + 30_000;
  }

  private userFromToken(token: string): User | null {
    const p = decodeJwtPayload(token);
    if (!p?.id || !p?.role) return null;
    return {
      id: p.id,
      email: p.email || '',
      role: p.role,
      name: p.name || '',
      parent_id: p.parent_id ?? null,
      permissions: p.permissions,
      status: p.status,
      profile_type: p.profile_type ?? null,
      phone: p.phone ?? null,
    } as User;
  }

  /** Renueva el JWT en segundo plano (sliding session) para que no caduque mientras el usuario usa la app. */
  private refreshSessionIfNeeded() {
    if (this.isImpersonating()) return;
    const token = this.getToken();
    if (!token) return;
    const payload = decodeJwtPayload(token);
    if (!payload?.exp || payload?.impersonatedBy) return;

    const remainingMs = payload.exp * 1000 - Date.now();
    const missingCachedUser = !localStorage.getItem(USER_KEY);
    if (remainingMs > REFRESH_THRESHOLD_MS && !missingCachedUser) return;

    this.http.post<{ token: string; user: User }>(
      `${environment.apiUrl}/auth/refresh`,
      {},
      { context: new HttpContext().set(SKIP_ERROR_TOAST, true) },
    ).subscribe({
      next: (res) => {
        if (res?.token && res?.user) {
          this.setSession(res.token, res.user);
        }
      },
      error: () => { /* fallo temporal de red: mantener sesión actual */ },
    });
  }

  private clearSessionLocal() {
    clearPersistedSession();
    this.clearImpersonatorBackup();
    this.user.set(null);
    this.isLoggedIn.set(false);
    this.isImpersonating.set(false);
  }

  login(email: string, password: string) {
    // Quitar token muerto antes de intentar login (authInterceptor no debe mandar Bearer viejo)
    if (!this.hasValidSession()) {
      this.clearSessionLocal();
    }
    return this.http.post<{ token: string; user: User }>(`${environment.apiUrl}/auth/login`, {
      email: String(email || '').trim(),
      password,
    }).pipe(
      tap(res => this.setSession(res.token, res.user))
    );
  }

  /** Entrada con link mágico de un solo uso (cliente). */
  magicLogin(token: string) {
    return this.http.post<{ token: string; user: User }>(`${environment.apiUrl}/auth/magic-login/${token}`, {}).pipe(
      tap(res => this.setSession(res.token, res.user))
    );
  }

  forgotPassword(email: string) {
    return this.http.post<{ success: boolean }>(`${environment.apiUrl}/auth/forgot-password`, { email });
  }

  register(data: {
    email: string;
    password: string;
    role: string;
    name?: string;
    firstName?: string;
    lastName?: string;
    companyName?: string;
    phone?: string;
    acceptTerms?: boolean;
    acceptPrivacy?: boolean;
  }) {
    return this.http.post<{
      token?: string;
      user?: User;
      requirePayment?: boolean;
      checkoutUrl?: string;
      error?: string;
    }>(`${environment.apiUrl}/auth/register`, data).pipe(
      tap(res => {
        if (!res.requirePayment && res.token && res.user) {
          this.setSession(res.token, res.user);
        } else if (res.requirePayment && !res.checkoutUrl && res.token && res.user) {
          // Cuenta creada pero Stripe falló: entrar al panel bloqueado para poder pagar.
          this.setSession(res.token, res.user);
        }
      })
    );
  }

  logout() {
    const target = this.loginPathAfterLogout();
    this.clearSessionLocal();
    this.oneSignal.syncUser(null);
    this.router.navigate([target]);
  }

  /** Entra al panel de cliente/perito conservando la sesión del gestor para poder volver. */
  startImpersonation(token: string, user: User) {
    const currentToken = this.getToken();
    const currentUser = this.user();
    if (currentToken && currentUser && !['cliente', 'perito'].includes(currentUser.role)) {
      localStorage.setItem(IMPERSONATOR_TOKEN_KEY, currentToken);
      localStorage.setItem(IMPERSONATOR_USER_KEY, JSON.stringify(currentUser));
    }
    this.setSession(token, { ...user, needsLegalAcceptance: false });
    this.isImpersonating.set(true);
    this.router.navigateByUrl(this.panelPathByRole(user.role) || '/panel/cliente');
  }

  /** Restaura la sesión del gestor y vuelve a su panel. */
  stopImpersonation() {
    const backup = this.loadImpersonatorBackup();
    this.clearImpersonatorBackup();
    this.isImpersonating.set(false);
    if (!backup) {
      this.logout();
      return;
    }
    this.setSession(backup.token, backup.user);
    const path = this.panelPathByRole(backup.user.role) || '/panel/gestor';
    this.router.navigateByUrl(path);
  }

  /** Login contextual al cerrar sesión desde un panel específico. */
  private loginPathAfterLogout(): string {
    const path = this.router.url.split('?')[0];
    if (path.startsWith('/panel/concesionaria')) return '/login/concesionaria';
    if (path.startsWith('/panel/gestor')) return '/login/gestor';
    if (path.startsWith('/panel/perito')) return '/login/gestor';
    if (path.startsWith('/panel/cliente')) return '/login/cliente';
    return '/login/cliente';
  }

  getToken(): string | null {
    return readPersistedToken();
  }

  private setSession(token: string, user: User) {
    try {
      localStorage.setItem(TOKEN_KEY, token);
      localStorage.setItem(USER_KEY, JSON.stringify(user));
    } catch { /* ignore */ }
    writeCookie(TOKEN_KEY, token, COOKIE_MAX_AGE_SEC);
    this.user.set(user);
    this.isLoggedIn.set(true);
    this.oneSignal.syncUser(user.id, user.role);
  }

  private loadUser(): User | null {
    try {
      const raw = localStorage.getItem(USER_KEY);
      if (raw) return JSON.parse(raw);
    } catch { /* ignore */ }
    const token = readPersistedToken();
    return token ? this.userFromToken(token) : null;
  }

  /** Ruta del panel según el rol de sesión. Nunca debe devolver /login si hay sesión. */
  panelPathByRole(role?: string | null): string | null {
    const r = role ?? this.user()?.role;
    if (r === 'gestor') return '/panel/gestor';
    if (r === 'concesionaria') return '/panel/concesionaria';
    if (r === 'admin' || r === 'super_admin') return '/panel/admin';
    if (r === 'cliente') return '/panel/cliente';
    if (r === 'perito') return '/panel/perito';
    return null;
  }

  redirectByRole() {
    const path = this.panelPathByRole();
    this.router.navigate([path || '/']);
  }

  updateMe(data: { name?: string; avatar_url?: string | null; logo_url?: string; pdf_settings?: any; google_analytics_id?: string; stripe_secret_key?: string; stripe_public_key?: string; stripe_price_id?: string; stripe_price_id_gestor?: string; mp_access_token?: string; mp_public_key?: string; ai_provider?: string; ai_api_key?: string; page_builder_config?: any; chatbot_bg_color?: string; chatbot_btn_color?: string; chatbot_text_color?: string; panel_assistant_enabled?: boolean; panel_assistant_name?: string; panel_assistant_position?: string; panel_assistant_bg_color?: string; panel_assistant_btn_color?: string; panel_assistant_text_color?: string; panel_assistant_font?: string; panel_assistant_prompt?: string | null; ai_training?: AiTraining | null; chat_ai_auto_reply_enabled?: boolean; chat_ai_inactivity_minutes?: number; description?: string | null; phone?: string | null; profile_type?: 'fisica' | 'moral' | null; address?: string | null; map_embed_url?: string | null; crm_stages?: any[]; circulation_settings?: { restrictionDay: string | null }; }) {
    return this.http.patch<{ user: User }>(`${environment.apiUrl}/auth/me`, data).pipe(
      tap(res => {
        const token = this.getToken();
        if (token) this.setSession(token, res.user);
      })
    );
  }

  changeEmail(email: string, currentPassword: string) {
    return this.http.patch<{ token: string; user: User }>(`${environment.apiUrl}/auth/change-email`, {
      email,
      currentPassword,
    }).pipe(
      tap(res => this.setSession(res.token, res.user)),
    );
  }

  getMe() {
    return this.http.get<{ user: User }>(`${environment.apiUrl}/auth/me`).pipe(
      tap(res => {
        const token = this.getToken();
        if (token) this.setSession(token, res.user);
      })
    );
  }

  acceptLegal(acceptTerms: boolean, acceptPrivacy: boolean) {
    return this.http.post<{ ok: boolean; user: User }>(`${environment.apiUrl}/auth/accept-legal`, {
      acceptTerms,
      acceptPrivacy,
    }).pipe(
      tap((res) => {
        const token = this.getToken();
        const current = this.user();
        if (token && current) {
          this.setSession(token, {
            ...current,
            ...res.user,
            needsLegalAcceptance: false,
            terms_accepted_at: res.user.terms_accepted_at || new Date().toISOString(),
            privacy_accepted_at: res.user.privacy_accepted_at || new Date().toISOString(),
          });
        }
      }),
    );
  }

  needsLegalAcceptance(): boolean {
    if (this.isImpersonating()) return false;
    const u = this.user();
    if (!u) return false;
    if (typeof u.needsLegalAcceptance === 'boolean') return u.needsLegalAcceptance;
    return !u.terms_accepted_at || !u.privacy_accepted_at;
  }

  private loadImpersonatorBackup(): { token: string; user: User } | null {
    try {
      const token = localStorage.getItem(IMPERSONATOR_TOKEN_KEY);
      const raw = localStorage.getItem(IMPERSONATOR_USER_KEY);
      if (!token || !raw) return null;
      return { token, user: JSON.parse(raw) as User };
    } catch {
      return null;
    }
  }

  private clearImpersonatorBackup() {
    localStorage.removeItem(IMPERSONATOR_TOKEN_KEY);
    localStorage.removeItem(IMPERSONATOR_USER_KEY);
  }
}
