import { HttpInterceptorFn } from '@angular/common/http';
import { clearPersistedSession, readPersistedToken } from './auth.service';

function isJwtExpired(token: string): boolean {
  try {
    const payload = JSON.parse(atob(token.split('.')[1].replace(/-/g, '+').replace(/_/g, '/')));
    if (!payload?.exp) return false;
    return payload.exp * 1000 <= Date.now() + 30_000;
  } catch {
    return true;
  }
}

export const authInterceptor: HttpInterceptorFn = (req, next) => {
  const token = readPersistedToken();
  // No mandar Bearer vencido (rompe UX de re-login y contamina /auth/login)
  if (token && !isJwtExpired(token)) {
    req = req.clone({ setHeaders: { Authorization: `Bearer ${token}` } });
  } else if (token) {
    clearPersistedSession();
  }
  return next(req);
};
