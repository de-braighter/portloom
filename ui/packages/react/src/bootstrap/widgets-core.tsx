import { useEffect, useMemo, useRef, type MouseEvent } from 'react';
import type {
  BadgeWidgetProps,
  ButtonWidgetProps,
  ContentWidgetProps,
  DialogWidgetProps,
  KpiWidgetProps,
  NavWidgetProps,
  ShellWidgetProps,
  ToastWidgetProps,
} from '../widget-kit.js';
import { parseFaqMarkdown, renderSafeMarkdown } from './markdown.js';
import { bsButtonClass, bsTone } from './tone.js';

export function BsBadge({ label, tone }: BadgeWidgetProps) {
  return (
    <span className={`badge rounded-pill text-bg-${bsTone(tone)}`} data-pl-tone={tone}>
      {label}
    </span>
  );
}

export function BsButton({
  label,
  tone,
  variant,
  type,
  disabled,
  loading,
  shortcut,
  blockedReason,
  operationId,
  confirmRole,
  onClick,
}: ButtonWidgetProps) {
  const handleClick = () => {
    if (type !== 'submit') {
      onClick?.();
    }
  };

  return (
    <button
      type={type}
      className={bsButtonClass(tone, variant)}
      disabled={disabled || loading}
      title={blockedReason || undefined}
      data-pl-operation={operationId || undefined}
      data-pl-tone={tone}
      data-pl-confirm={confirmRole || undefined}
      data-pl-blocked-reason={blockedReason || undefined}
      onClick={handleClick}
    >
      {loading && (
        <span
          className="spinner-border spinner-border-sm me-2"
          role="status"
          aria-hidden="true"
        />
      )}
      {label}
      {shortcut && <kbd className="ms-2 pl-jq-kbd">{shortcut}</kbd>}
      {blockedReason && <span className="ms-2 small fw-normal">· {blockedReason}</span>}
    </button>
  );
}

export function BsDialog({
  open,
  dialogId,
  dialogRole = 'dialog',
  title,
  presentation,
  children,
  onClose,
}: DialogWidgetProps) {
  const dialogRef = useRef<HTMLDialogElement | null>(null);
  const onCloseRef = useRef(onClose);
  onCloseRef.current = onClose;

  useEffect(() => {
    const el = dialogRef.current;
    if (!el) {
      return;
    }
    const handleCancel = (event: Event) => {
      event.preventDefault();
      onCloseRef.current();
    };
    el.addEventListener('cancel', handleCancel);
    return () => {
      el.removeEventListener('cancel', handleCancel);
    };
  }, []);

  useEffect(() => {
    const el = dialogRef.current;
    if (!el) {
      return;
    }
    if (open) {
      if (!el.open) {
        if (typeof el.showModal === 'function') {
          el.showModal();
        } else {
          el.setAttribute('open', '');
        }
      }
    } else if (el.open) {
      if (typeof el.close === 'function') {
        el.close();
      } else {
        el.removeAttribute('open');
      }
    }
  }, [open]);

  const handleBackdropClick = (event: MouseEvent<HTMLDialogElement>) => {
    if (event.target === dialogRef.current) {
      onClose();
    }
  };

  return (
    <dialog
      ref={dialogRef}
      className={`pl-bs-dialog${presentation === 'drawer' ? ' pl-bs-drawer' : ''}`}
      data-pl-dialog={dialogId || 'modal'}
      role={dialogRole}
      aria-label={title || 'Dialog'}
      onClick={handleBackdropClick}
    >
      <div className="d-flex align-items-center justify-content-between px-4 py-3 border-bottom">
        <h2 className="h5 mb-0 fw-semibold">{title || 'Dialog'}</h2>
        <button
          type="button"
          className="btn-close"
          aria-label="Close"
          onClick={onClose}
        />
      </div>
      <div className="p-4">{children}</div>
    </dialog>
  );
}

export function BsToast({ toasts, onDismiss }: ToastWidgetProps) {
  if (toasts.length === 0) {
    return null;
  }
  return (
    <div
      className="toast-container position-fixed bottom-0 end-0 p-3"
      style={{ zIndex: 1090 }}
    >
      {toasts.map((toast) => (
        <div
          key={toast.id}
          className={`toast show align-items-center border-0 shadow mb-2 text-bg-${bsTone(toast.tone)}`}
          role={toast.tone === 'danger' ? 'alert' : 'status'}
          data-pl-toast-key={toast.key || undefined}
          data-pl-tone={toast.tone}
          aria-live="polite"
        >
          <div className="d-flex">
            <div className="toast-body">{toast.message}</div>
            <button
              type="button"
              className="btn-close btn-close-white me-2 m-auto"
              aria-label="Dismiss"
              onClick={() => onDismiss(toast.id)}
            />
          </div>
        </div>
      ))}
    </div>
  );
}

export function BsNav({
  items,
  authenticated,
  actorLabel,
  brandLabel,
  onNavigate,
  onLogout,
}: NavWidgetProps) {
  return (
    <nav className="d-flex flex-column h-100 p-3 text-white" aria-label="Primary navigation">
      <div className="d-flex align-items-center gap-2 mb-4 px-2">
        <span className="badge text-bg-info text-dark fw-bold">PL</span>
        <span className="fs-5 fw-semibold">{brandLabel || 'Portloom'}</span>
      </div>
      <ul className="nav nav-pills flex-column gap-1 mb-auto">
        {items.map((item) => (
          <li key={item.label} className="nav-item">
            {item.to && (
              <button
                type="button"
                className={`nav-link w-100 text-start border-0${item.active ? ' active' : ' text-light'}`}
                data-pl-nav={item.to}
                aria-current={item.active ? 'page' : undefined}
                onClick={() => onNavigate(item.to!)}
              >
                {item.label}
              </button>
            )}
          </li>
        ))}
      </ul>
      <div className="border-top border-secondary pt-3 mt-3 px-2">
        {authenticated ? (
          <>
            <div className="small text-light mb-2 text-truncate">
              {actorLabel || 'Signed in'}
            </div>
            <button
              type="button"
              className="btn btn-outline-light btn-sm w-100"
              data-pl-action="logout"
              onClick={onLogout}
            >
              Sign out
            </button>
          </>
        ) : (
          <button
            type="button"
            className="btn btn-outline-info btn-sm w-100"
            data-pl-nav="/login"
            onClick={() => onNavigate('/login')}
          >
            Sign in
          </button>
        )}
      </div>
    </nav>
  );
}

export function BsShell({
  shell,
  pageKey,
  pageState,
  title,
  stepper,
  nav,
  showcase,
  main,
  overlays,
  slotNames,
  renderSlot,
}: ShellWidgetProps) {
  const stepperNode = stepper ? (
    <nav className="d-flex flex-wrap gap-2 mb-3" aria-label="Wizard steps" data-pl-stepper="true">
      {stepper.items.map((item) => (
        <button
          key={item.state}
          type="button"
          className={`btn btn-sm ${item.active ? 'btn-primary' : 'btn-outline-secondary'}`}
          disabled={!item.enabled}
          aria-current={item.active ? 'step' : undefined}
          data-pl-step={item.state}
          onClick={() => stepper.onSelectState(item.state)}
        >
          {item.badge && <span className="me-1 fw-bold">{item.badge}</span>}
          {item.label}
        </button>
      ))}
    </nav>
  ) : null;
  const hasSlot = (name: string) => Boolean(slotNames?.includes(name));
  const hasLeft = hasSlot('leftRail');
  const hasRight = hasSlot('rightGate');
  const studioMainColClass =
    hasLeft && hasRight
      ? 'col-12 col-xl-6'
      : hasLeft || hasRight
        ? 'col-12 col-xl-9'
        : 'col-12';

  let body;
  if (shell === 'split-showcase') {
    body = (
      <div className="container-fluid p-0 min-vh-100">
        <div className="row g-0 min-vh-100">
          <aside
            className="col-lg-7 pl-bs-showcase p-4 p-lg-5 d-flex flex-column justify-content-center"
            aria-label="Showcase"
          >
            <div className="mx-auto" style={{ maxWidth: '42rem', width: '100%' }}>
              {showcase}
            </div>
          </aside>
          <main
            className="col-lg-5 bg-body d-flex flex-column justify-content-center p-4 p-lg-5"
            data-pl-page={pageKey || undefined}
            data-pl-state={pageState || undefined}
          >
            <div className="mx-auto" style={{ maxWidth: '26rem', width: '100%' }}>
              {main}
            </div>
          </main>
        </div>
      </div>
    );
  } else if (shell === 'centered-card') {
    body = (
      <div className="min-vh-100 bg-body-tertiary d-flex align-items-center justify-content-center p-4">
        <main
          className="card shadow-sm border-0"
          style={{ maxWidth: '32rem', width: '100%' }}
          data-pl-page={pageKey || undefined}
          data-pl-state={pageState || undefined}
        >
          <div className="card-body p-4 p-lg-5">{main}</div>
        </main>
      </div>
    );
  } else if (shell === 'public-content') {
    body = (
      <div className="min-vh-100 bg-body-tertiary">
        <main
          className="container py-5"
          style={{ maxWidth: '56rem' }}
          data-pl-page={pageKey || undefined}
          data-pl-state={pageState || undefined}
        >
          <div className="bg-body rounded-4 shadow-sm p-4 p-lg-5">{main}</div>
        </main>
      </div>
    );
  } else if (shell === 'fullscreen') {
    body = (
      <main
        className="min-vh-100 w-100"
        data-pl-page={pageKey || undefined}
        data-pl-state={pageState || undefined}
      >
        {main}
      </main>
    );
  } else if (shell === 'studio-workbench' || shell === 'custom.studio-workbench') {
    body = (
      <div className="d-flex flex-column min-vh-100" data-pl-shell="studio-workbench">
        <div className="pl-bs-studio-navstrip" aria-label="Workspace navigation bar">
          {nav}
        </div>
        <div
          className="container-fluid px-3 px-xl-4 pt-3 pb-4 flex-grow-1 d-flex flex-column gap-4"
          style={{ maxWidth: '1540px' }}
        >
          <header className="pl-jq-topbar-pill px-3 px-md-4 py-2 mx-auto w-100 d-flex flex-wrap align-items-center justify-content-between gap-3">
            <div className="d-flex align-items-center gap-2">
              <span className="pl-jq-orb" aria-hidden="true" />
              {title && <h1 className="h6 fw-bold mb-0 tracking-tight">{title}</h1>}
            </div>
            {hasSlot('topbar') && renderSlot && (
              <div
                className="d-flex flex-wrap align-items-center gap-2 ms-auto"
                data-pl-slot="topbar"
              >
                {renderSlot('topbar')}
              </div>
            )}
          </header>

          <div className="row g-4 align-items-start flex-grow-1">
            {hasLeft && renderSlot && (
              <aside
                className="col-12 col-xl-3 d-flex flex-column gap-3"
                data-pl-slot="leftRail"
                aria-label="Left rail"
              >
                {renderSlot('leftRail')}
              </aside>
            )}
            <main
              className={`${studioMainColClass} d-flex flex-column gap-3`}
              data-pl-slot="main"
              data-pl-page={pageKey || undefined}
              data-pl-state={pageState || undefined}
            >
              {main}
            </main>
            {hasRight && renderSlot && (
              <aside
                className="col-12 col-xl-3 d-flex flex-column gap-3"
                data-pl-slot="rightGate"
                aria-label="Right inspector"
              >
                {renderSlot('rightGate')}
              </aside>
            )}
          </div>

          {hasSlot('footer') && renderSlot && (
            <footer
              className="mx-auto w-100"
              style={{ maxWidth: '54rem' }}
              data-pl-slot="footer"
            >
              {renderSlot('footer')}
            </footer>
          )}
        </div>
      </div>
    );
  } else {
    body = (
      <div className="d-flex flex-column flex-lg-row min-vh-100 bg-body-tertiary">
        <aside className="pl-bs-sidebar flex-shrink-0" aria-label="Workspace sidebar">
          {nav}
        </aside>
        <main
          className="flex-grow-1 p-4 p-lg-5 overflow-auto"
          data-pl-page={pageKey || undefined}
          data-pl-state={pageState || undefined}
        >
          {title && (
            <header className="d-flex align-items-center justify-content-between mb-4">
              <h1 className="h3 fw-bold mb-0">{title}</h1>
            </header>
          )}
          {stepperNode}
          <div className="d-flex flex-column gap-4">{main}</div>
        </main>
      </div>
    );
  }

  return (
    <>
      {body}
      {overlays}
    </>
  );
}

export function BsContent({
  variant,
  title,
  subtitle,
  tone = 'info',
  media,
  markdown,
  text,
  links,
  onNavigate,
  onOpenDialog,
}: ContentWidgetProps) {
  const proseHtml = useMemo(
    () => renderSafeMarkdown(markdown ?? text),
    [markdown, text],
  );
  const faqEntries = useMemo(() => parseFaqMarkdown(markdown), [markdown]);

  if (variant === 'hero') {
    return (
      <section className="mb-4">
        {media && (
          <img
            src={media}
            alt={title || ''}
            className="img-fluid rounded-3 mb-4"
            style={{ maxHeight: '220px' }}
          />
        )}
        {title && <h1 className="display-6 fw-bold mb-2">{title}</h1>}
        {subtitle && <p className="lead text-body-secondary mb-0">{subtitle}</p>}
      </section>
    );
  }

  if (variant === 'prose') {
    return (
      <article
        className="pl-bs-prose"
        dangerouslySetInnerHTML={{ __html: proseHtml }}
      />
    );
  }

  if (variant === 'callout') {
    return (
      <div className={`alert alert-${bsTone(tone)} mb-3`} role="alert">
        {title && <div className="fw-semibold mb-1">{title}</div>}
        <div>{text}</div>
      </div>
    );
  }

  if (variant === 'faq') {
    return (
      <section className="d-flex flex-column gap-2 my-3">
        {faqEntries.map((entry) => (
          <details
            key={entry.question}
            className="pl-bs-faq border rounded-3 bg-body px-3 py-2"
          >
            <summary className="fw-semibold py-1">{entry.question}</summary>
            <div
              className="pt-2 text-body-secondary"
              dangerouslySetInnerHTML={{ __html: entry.answerHtml }}
            />
          </details>
        ))}
      </section>
    );
  }

  return (
    <nav className="d-flex flex-wrap gap-3 mt-3 pt-3 border-top" aria-label="Related links">
      {(links ?? []).map((link) => {
        if (link.externalHref) {
          return (
            <a
              key={link.label}
              href={link.externalHref}
              target="_blank"
              rel="noopener noreferrer"
              className="link-primary small"
            >
              {link.label}
            </a>
          );
        }
        if (link.openDialog) {
          return (
            <button
              key={link.label}
              type="button"
              className="btn btn-link btn-sm p-0"
              onClick={() => onOpenDialog?.(link.openDialog!)}
            >
              {link.label}
            </button>
          );
        }
        if (link.to) {
          return (
            <button
              key={link.label}
              type="button"
              className="btn btn-link btn-sm p-0"
              data-pl-nav={link.to}
              onClick={() => onNavigate?.(link.to!)}
            >
              {link.label}
            </button>
          );
        }
        return null;
      })}
    </nav>
  );
}

export function BsKpi({ title, metrics }: KpiWidgetProps) {
  return (
    <section>
      {title && <h2 className="h5 fw-semibold mb-3">{title}</h2>}
      <div className="row g-3">
        {metrics.map((metric) => (
          <div key={metric.label} className="col-12 col-sm-6 col-xl-3">
            <div className="card border-0 shadow-sm h-100">
              <div className="card-body">
                <div className="small text-body-secondary mb-1">{metric.label}</div>
                <div className="fs-4 fw-bold">{metric.value}</div>
                {metric.subtitle && (
                  <div className="small text-body-secondary mt-1">{metric.subtitle}</div>
                )}
              </div>
            </div>
          </div>
        ))}
      </div>
    </section>
  );
}
