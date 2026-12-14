// Small shared pieces of the Factory screens: sections, muted text, load states, form fields and
// relative times.

import { Field, FieldDescription, FieldLabel, Spinner } from '@nrvo/ui';
import { LoadErrorAlert } from '@nrvo/ui/patterns';
import { type ReactNode, useEffect, useState } from 'react';
import { errorMessage, isMissing } from './api.ts';

export const Muted = ({ children }: { children: ReactNode }) => (
  <p className="text-sm text-si-muted">{children}</p>
);

/** A one-line error under a form or row action. */
export const ErrorText = ({ error }: { error: unknown }) =>
  error ? (
    <p role="alert" className="text-sm text-destructive">
      {errorMessage(error)}
    </p>
  ) : null;

export function Section({
  title,
  children,
  action,
}: {
  title: ReactNode;
  children: ReactNode;
  action?: ReactNode;
}) {
  return (
    <section className="flex flex-col gap-3">
      <div className="flex flex-wrap items-center gap-2">
        <h2 className="text-lg font-semibold">{title}</h2>
        {action}
      </div>
      {children}
    </section>
  );
}

export function Loading({ label = 'Loading…' }: { label?: string }) {
  return (
    <p role="status" className="flex items-center gap-2 text-sm text-si-muted">
      <Spinner aria-hidden="true" /> {label}
    </p>
  );
}

/** The block-level failure of a query: what failed, why, and Try again unless it can't help. */
export function LoadError({
  what,
  query,
}: {
  what: string;
  query: { error: unknown; refetch: () => unknown; isFetching: boolean };
}) {
  const missing = isMissing(query.error);
  return (
    <div role="alert">
      <LoadErrorAlert
        title={`Couldn't load ${what}`}
        missing={missing}
        onRetry={missing ? undefined : () => void query.refetch()}
        retrying={query.isFetching}
      >
        {errorMessage(query.error)}
      </LoadErrorAlert>
    </div>
  );
}

/** A labelled form control with an optional hint. */
export function LabeledField({
  id,
  label,
  hint,
  className,
  children,
}: {
  id: string;
  label: string;
  hint?: ReactNode;
  className?: string;
  children: ReactNode;
}) {
  return (
    <Field className={className}>
      <FieldLabel htmlFor={id}>{label}</FieldLabel>
      {children}
      {hint && <FieldDescription id={`${id}-hint`}>{hint}</FieldDescription>}
    </Field>
  );
}

export const when = (iso: string) =>
  new Date(iso).toLocaleString(undefined, { dateStyle: 'medium', timeStyle: 'short' });

/** An orchestrator silent this long is offline (the board's banner, Setup's status). */
export const ORCHESTRATOR_STALE_MS = 2 * 60_000;

/** Milliseconds since `iso` (Infinity for null: never seen). */
export const ageMs = (iso: string | null, now: number) =>
  iso ? now - Date.parse(iso) : Number.POSITIVE_INFINITY;

/** "just now", "4 min ago", "3 h ago", "2 d ago". */
export function ago(iso: string, now: number): string {
  const min = Math.floor(ageMs(iso, now) / 60_000);
  if (min < 1) return 'just now';
  if (min < 60) return `${min} min ago`;
  const h = Math.floor(min / 60);
  if (h < 48) return `${h} h ago`;
  return `${Math.floor(h / 24)} d ago`;
}

/** The current time, ticking every `ms` so ages and staleness warnings stay true. */
export function useNow(ms = 30_000): number {
  const [now, setNow] = useState(() => Date.now());
  useEffect(() => {
    const t = setInterval(() => setNow(Date.now()), ms);
    return () => clearInterval(t);
  }, [ms]);
  return now;
}

/** The browser tab and history entry name the screen: "<what> · Factory". */
export function useDocumentTitle(what: string | undefined) {
  useEffect(() => {
    if (!what) return;
    document.title = `${what} · Factory`;
  }, [what]);
}
