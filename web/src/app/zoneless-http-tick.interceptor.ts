import { ApplicationRef, inject } from '@angular/core';
import { HttpInterceptorFn } from '@angular/common/http';
import { finalize } from 'rxjs';

/**
 * Zoneless compatibility shim.
 *
 * Under zone.js, every HttpClient callback ran inside the Angular zone, so
 * state mutated in `subscribe` handlers was rendered automatically. In
 * zoneless mode those mutations no longer schedule change detection. This
 * interceptor runs one app-wide tick after each HTTP response settles
 * (after the subscriber's next/error handler has executed), restoring the
 * zone-era rendering behavior for all HTTP-driven state.
 *
 * Component-local async work that is NOT HTTP-driven (timers, sockets,
 * promises) still needs explicit signals / markForCheck.
 */
export const zonelessHttpTickInterceptor: HttpInterceptorFn = (req, next) => {
  const appRef = inject(ApplicationRef);
  return next(req).pipe(finalize(() => appRef.tick()));
};
