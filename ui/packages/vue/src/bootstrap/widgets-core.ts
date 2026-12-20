import {
  Fragment,
  computed,
  defineComponent,
  h,
  onBeforeUnmount,
  onMounted,
  ref,
  watch,
  type PropType,
  type VNodeChild,
} from 'vue';
import type {
  ContentVariant,
  DialogPresentation,
  SemanticTone,
} from '@portloom/client-core';
import type {
  KpiMetricView,
  ResolvedLinkItem,
  ResolvedNavItem,
  ToastMessage,
} from '../widget-kit.js';
import { parseFaqMarkdown, renderSafeMarkdown } from './markdown.js';
import { bsButtonClass, bsTone } from './tone.js';

export const BsBadge = defineComponent({
  name: 'BsBadge',
  props: {
    label: {
      type: String,
      required: true,
    },
    tone: {
      type: String as PropType<SemanticTone>,
      required: true,
    },
  },
  setup(props) {
    return () =>
      h(
        'span',
        {
          class: `badge rounded-pill text-bg-${bsTone(props.tone)}`,
          'data-pl-tone': props.tone,
        },
        props.label,
      );
  },
});

export const BsButton = defineComponent({
  name: 'BsButton',
  props: {
    label: {
      type: String,
      required: true,
    },
    tone: {
      type: String as PropType<SemanticTone>,
      required: true,
    },
    variant: {
      type: String as PropType<'solid' | 'outline' | 'link'>,
      required: true,
    },
    type: {
      type: String as PropType<'button' | 'submit'>,
      required: true,
    },
    disabled: {
      type: Boolean,
      default: false,
    },
    loading: {
      type: Boolean,
      default: false,
    },
    shortcut: {
      type: String,
      default: undefined,
    },
    blockedReason: {
      type: String,
      default: undefined,
    },
    operationId: {
      type: String,
      default: undefined,
    },
    confirmRole: {
      type: String as PropType<'accept' | 'dismiss'>,
      default: undefined,
    },
    onClick: {
      type: Function as PropType<() => void>,
      default: undefined,
    },
  },
  setup(props) {
    const handleClick = () => {
      if (props.type !== 'submit') {
        props.onClick?.();
      }
    };

    return () =>
      h(
        'button',
        {
          type: props.type,
          class: bsButtonClass(props.tone, props.variant),
          disabled: props.disabled || props.loading,
          title: props.blockedReason || undefined,
          'data-pl-operation': props.operationId || undefined,
          'data-pl-tone': props.tone,
          'data-pl-confirm': props.confirmRole || undefined,
          'data-pl-blocked-reason': props.blockedReason || undefined,
          onClick: handleClick,
        },
        [
          props.loading
            ? h('span', {
                class: 'spinner-border spinner-border-sm me-2',
                role: 'status',
                'aria-hidden': 'true',
              })
            : null,
          props.label,
          props.shortcut ? h('kbd', { class: 'ms-2 pl-jq-kbd' }, props.shortcut) : null,
          props.blockedReason
            ? h('span', { class: 'ms-2 small fw-normal' }, `· ${props.blockedReason}`)
            : null,
        ],
      );
  },
});

export const BsDialog = defineComponent({
  name: 'BsDialog',
  props: {
    open: {
      type: Boolean,
      default: false,
    },
    dialogId: {
      type: String,
      default: undefined,
    },
    dialogRole: {
      type: String as PropType<'dialog' | 'alertdialog'>,
      default: 'dialog',
    },
    title: {
      type: String,
      default: undefined,
    },
    presentation: {
      type: String as PropType<DialogPresentation>,
      default: 'modal',
    },
    onClose: {
      type: Function as PropType<() => void>,
      required: true,
    },
  },
  setup(props, { slots }) {
    const dialogRef = ref<HTMLDialogElement | null>(null);

    const syncOpenState = (shouldOpen: boolean) => {
      const el = dialogRef.value;
      if (!el) {
        return;
      }
      if (shouldOpen) {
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
    };

    const handleCancel = (event: Event) => {
      event.preventDefault();
      props.onClose();
    };

    onMounted(() => {
      dialogRef.value?.addEventListener('cancel', handleCancel);
      syncOpenState(props.open);
    });

    watch(
      () => props.open,
      (isOpen) => {
        syncOpenState(isOpen);
      },
    );

    onBeforeUnmount(() => {
      const el = dialogRef.value;
      if (el) {
        el.removeEventListener('cancel', handleCancel);
        if (el.open) {
          if (typeof el.close === 'function') {
            el.close();
          } else {
            el.removeAttribute('open');
          }
        }
      }
    });

    const handleBackdropClick = (event: MouseEvent) => {
      if (event.target === dialogRef.value) {
        props.onClose();
      }
    };

    return () =>
      h(
        'dialog',
        {
          ref: dialogRef,
          class: `pl-bs-dialog${props.presentation === 'drawer' ? ' pl-bs-drawer' : ''}`,
          'data-pl-dialog': props.dialogId || 'modal',
          role: props.dialogRole,
          'aria-label': props.title || 'Dialog',
          onClick: handleBackdropClick,
        },
        [
          h(
            'div',
            {
              class: 'd-flex align-items-center justify-content-between px-4 py-3 border-bottom',
            },
            [
              h('h2', { class: 'h5 mb-0 fw-semibold' }, props.title || 'Dialog'),
              h('button', {
                type: 'button',
                class: 'btn-close',
                'aria-label': 'Close',
                onClick: () => props.onClose(),
              }),
            ],
          ),
          h('div', { class: 'p-4' }, slots.default?.()),
        ],
      );
  },
});

export const BsToast = defineComponent({
  name: 'BsToast',
  props: {
    toasts: {
      type: Array as PropType<ToastMessage[]>,
      required: true,
    },
    onDismiss: {
      type: Function as PropType<(id: string) => void>,
      required: true,
    },
  },
  setup(props) {
    return () => {
      if (props.toasts.length === 0) {
        return null;
      }
      return h(
        'div',
        {
          class: 'toast-container position-fixed bottom-0 end-0 p-3',
          style: { zIndex: 1090 },
        },
        props.toasts.map((toast) =>
          h(
            'div',
            {
              key: toast.id,
              class: `toast show align-items-center border-0 shadow mb-2 text-bg-${bsTone(toast.tone)}`,
              role: toast.tone === 'danger' ? 'alert' : 'status',
              'data-pl-toast-key': toast.key || undefined,
              'data-pl-tone': toast.tone,
              'aria-live': 'polite',
            },
            [
              h('div', { class: 'd-flex' }, [
                h('div', { class: 'toast-body' }, toast.message),
                h('button', {
                  type: 'button',
                  class: 'btn-close btn-close-white me-2 m-auto',
                  'aria-label': 'Dismiss',
                  onClick: () => props.onDismiss(toast.id),
                }),
              ]),
            ],
          ),
        ),
      );
    };
  },
});

export const BsNav = defineComponent({
  name: 'BsNav',
  props: {
    items: {
      type: Array as PropType<ResolvedNavItem[]>,
      required: true,
    },
    authenticated: {
      type: Boolean,
      required: true,
    },
    actorLabel: {
      type: String,
      default: undefined,
    },
    brandLabel: {
      type: String,
      default: undefined,
    },
    onNavigate: {
      type: Function as PropType<(route: string) => void>,
      required: true,
    },
    onLogout: {
      type: Function as PropType<() => void>,
      required: true,
    },
  },
  setup(props) {
    return () =>
      h(
        'nav',
        {
          class: 'd-flex flex-column h-100 p-3 text-white',
          'aria-label': 'Primary navigation',
        },
        [
          h('div', { class: 'd-flex align-items-center gap-2 mb-4 px-2' }, [
            h('span', { class: 'badge text-bg-info text-dark fw-bold' }, 'PL'),
            h('span', { class: 'fs-5 fw-semibold' }, props.brandLabel || 'Portloom'),
          ]),
          h(
            'ul',
            { class: 'nav nav-pills flex-column gap-1 mb-auto' },
            props.items.map((item) =>
              h('li', { key: item.label, class: 'nav-item' }, [
                item.to
                  ? h(
                      'button',
                      {
                        type: 'button',
                        class: `nav-link w-100 text-start border-0${item.active ? ' active' : ' text-light'}`,
                        'data-pl-nav': item.to,
                        'aria-current': item.active ? 'page' : undefined,
                        onClick: () => props.onNavigate(item.to!),
                      },
                      item.label,
                    )
                  : null,
              ]),
            ),
          ),
          h('div', { class: 'border-top border-secondary pt-3 mt-3 px-2' }, [
            props.authenticated
              ? h(Fragment, null, [
                  h(
                    'div',
                    { class: 'small text-light mb-2 text-truncate' },
                    props.actorLabel || 'Signed in',
                  ),
                  h(
                    'button',
                    {
                      type: 'button',
                      class: 'btn btn-outline-light btn-sm w-100',
                      'data-pl-action': 'logout',
                      onClick: () => props.onLogout(),
                    },
                    'Sign out',
                  ),
                ])
              : h(
                  'button',
                  {
                    type: 'button',
                    class: 'btn btn-outline-info btn-sm w-100',
                    'data-pl-nav': '/login',
                    onClick: () => props.onNavigate('/login'),
                  },
                  'Sign in',
                ),
          ]),
        ],
      );
  },
});

export const BsShell = defineComponent({
  name: 'BsShell',
  props: {
    shell: {
      type: String,
      required: true,
    },
    pageKey: {
      type: String,
      default: undefined,
    },
    pageState: {
      type: String,
      default: undefined,
    },
    title: {
      type: String,
      default: undefined,
    },
    slotNames: {
      type: Array as PropType<string[]>,
      default: undefined,
    },
    renderSlot: {
      type: Function as PropType<(slotName: string) => VNodeChild>,
      default: undefined,
    },
  },
  setup(props, { slots }) {
    const hasSlot = (name: string) => Boolean(props.slotNames?.includes(name));

    return () => {
      const mainContent = slots.main ? slots.main() : slots.default?.();
      const navContent = slots.nav?.();
      const showcaseContent = slots.showcase?.();
      const overlaysContent = slots.overlays?.();

      const hasLeft = hasSlot('leftRail');
      const hasRight = hasSlot('rightGate');
      const studioMainColClass =
        hasLeft && hasRight
          ? 'col-12 col-xl-6'
          : hasLeft || hasRight
            ? 'col-12 col-xl-9'
            : 'col-12';

      let body;
      if (props.shell === 'split-showcase') {
        body = h('div', { class: 'container-fluid p-0 min-vh-100' }, [
          h('div', { class: 'row g-0 min-vh-100' }, [
            h(
              'aside',
              {
                class: 'col-lg-7 pl-bs-showcase p-4 p-lg-5 d-flex flex-column justify-content-center',
                'aria-label': 'Showcase',
              },
              [h('div', { class: 'mx-auto', style: { maxWidth: '42rem', width: '100%' } }, showcaseContent)],
            ),
            h(
              'main',
              {
                class: 'col-lg-5 bg-body d-flex flex-column justify-content-center p-4 p-lg-5',
                'data-pl-page': props.pageKey || undefined,
                'data-pl-state': props.pageState || undefined,
              },
              [h('div', { class: 'mx-auto', style: { maxWidth: '26rem', width: '100%' } }, mainContent)],
            ),
          ]),
        ]);
      } else if (props.shell === 'centered-card') {
        body = h(
          'div',
          {
            class: 'min-vh-100 bg-body-tertiary d-flex align-items-center justify-content-center p-4',
          },
          [
            h(
              'main',
              {
                class: 'card shadow-sm border-0',
                style: { maxWidth: '32rem', width: '100%' },
                'data-pl-page': props.pageKey || undefined,
                'data-pl-state': props.pageState || undefined,
              },
              [h('div', { class: 'card-body p-4 p-lg-5' }, mainContent)],
            ),
          ],
        );
      } else if (props.shell === 'public-content') {
        body = h('div', { class: 'min-vh-100 bg-body-tertiary' }, [
          h(
            'main',
            {
              class: 'container py-5',
              style: { maxWidth: '56rem' },
              'data-pl-page': props.pageKey || undefined,
              'data-pl-state': props.pageState || undefined,
            },
            [h('div', { class: 'bg-body rounded-4 shadow-sm p-4 p-lg-5' }, mainContent)],
          ),
        ]);
      } else if (props.shell === 'fullscreen') {
        body = h(
          'main',
          {
            class: 'min-vh-100 w-100',
            'data-pl-page': props.pageKey || undefined,
            'data-pl-state': props.pageState || undefined,
          },
          mainContent,
        );
      } else if (props.shell === 'studio-workbench' || props.shell === 'custom.studio-workbench') {
        body = h(
          'div',
          {
            class: 'd-flex flex-column min-vh-100',
            'data-pl-shell': 'studio-workbench',
          },
          [
            h(
              'div',
              { class: 'pl-bs-studio-navstrip', 'aria-label': 'Workspace navigation bar' },
              navContent,
            ),
            h(
              'div',
              {
                class: 'container-fluid px-3 px-xl-4 pt-3 pb-4 flex-grow-1 d-flex flex-column gap-4',
                style: { maxWidth: '1540px' },
              },
              [
                h(
                  'header',
                  {
                    class:
                      'pl-jq-topbar-pill px-3 px-md-4 py-2 mx-auto w-100 d-flex flex-wrap align-items-center justify-content-between gap-3',
                  },
                  [
                    h('div', { class: 'd-flex align-items-center gap-2' }, [
                      h('span', { class: 'pl-jq-orb', 'aria-hidden': 'true' }),
                      props.title ? h('h1', { class: 'h6 fw-bold mb-0 tracking-tight' }, props.title) : null,
                    ]),
                    hasSlot('topbar') && props.renderSlot
                      ? h(
                          'div',
                          {
                            class: 'd-flex flex-wrap align-items-center gap-2 ms-auto',
                            'data-pl-slot': 'topbar',
                          },
                          [props.renderSlot('topbar')],
                        )
                      : null,
                  ],
                ),
                h('div', { class: 'row g-4 align-items-start flex-grow-1' }, [
                  hasLeft && props.renderSlot
                    ? h(
                        'aside',
                        {
                          class: 'col-12 col-xl-3 d-flex flex-column gap-3',
                          'data-pl-slot': 'leftRail',
                          'aria-label': 'Left rail',
                        },
                        [props.renderSlot('leftRail')],
                      )
                    : null,
                  h(
                    'main',
                    {
                      class: `${studioMainColClass} d-flex flex-column gap-3`,
                      'data-pl-slot': 'main',
                      'data-pl-page': props.pageKey || undefined,
                      'data-pl-state': props.pageState || undefined,
                    },
                    mainContent,
                  ),
                  hasRight && props.renderSlot
                    ? h(
                        'aside',
                        {
                          class: 'col-12 col-xl-3 d-flex flex-column gap-3',
                          'data-pl-slot': 'rightGate',
                          'aria-label': 'Right inspector',
                        },
                        [props.renderSlot('rightGate')],
                      )
                    : null,
                ]),
                hasSlot('footer') && props.renderSlot
                  ? h(
                      'footer',
                      {
                        class: 'mx-auto w-100',
                        style: { maxWidth: '54rem' },
                        'data-pl-slot': 'footer',
                      },
                      [props.renderSlot('footer')],
                    )
                  : null,
              ],
            ),
          ],
        );
      } else {
        body = h('div', { class: 'd-flex flex-column flex-lg-row min-vh-100 bg-body-tertiary' }, [
          h(
            'aside',
            { class: 'pl-bs-sidebar flex-shrink-0', 'aria-label': 'Workspace sidebar' },
            navContent,
          ),
          h(
            'main',
            {
              class: 'flex-grow-1 p-4 p-lg-5 overflow-auto',
              'data-pl-page': props.pageKey || undefined,
              'data-pl-state': props.pageState || undefined,
            },
            [
              props.title
                ? h(
                    'header',
                    { class: 'd-flex align-items-center justify-content-between mb-4' },
                    [h('h1', { class: 'h3 fw-bold mb-0' }, props.title)],
                  )
                : null,
              h('div', { class: 'd-flex flex-column gap-4' }, mainContent),
            ],
          ),
        ]);
      }

      return h(Fragment, null, [body, overlaysContent]);
    };
  },
});

export const BsContent = defineComponent({
  name: 'BsContent',
  props: {
    variant: {
      type: String as PropType<ContentVariant>,
      required: true,
    },
    title: {
      type: String,
      default: undefined,
    },
    subtitle: {
      type: String,
      default: undefined,
    },
    tone: {
      type: String as PropType<SemanticTone>,
      default: 'info',
    },
    media: {
      type: String,
      default: undefined,
    },
    markdown: {
      type: String,
      default: undefined,
    },
    text: {
      type: String,
      default: undefined,
    },
    links: {
      type: Array as PropType<ResolvedLinkItem[]>,
      default: undefined,
    },
    onNavigate: {
      type: Function as PropType<(route: string) => void>,
      default: undefined,
    },
    onOpenDialog: {
      type: Function as PropType<(dialogKey: string) => void>,
      default: undefined,
    },
  },
  setup(props) {
    const proseHtml = computed(() => renderSafeMarkdown(props.markdown ?? props.text));
    const faqEntries = computed(() => parseFaqMarkdown(props.markdown));

    return () => {
      if (props.variant === 'hero') {
        return h('section', { class: 'mb-4' }, [
          props.media
            ? h('img', {
                src: props.media,
                alt: props.title || '',
                class: 'img-fluid rounded-3 mb-4',
                style: { maxHeight: '220px' },
              })
            : null,
          props.title ? h('h1', { class: 'display-6 fw-bold mb-2' }, props.title) : null,
          props.subtitle ? h('p', { class: 'lead text-body-secondary mb-0' }, props.subtitle) : null,
        ]);
      }

      if (props.variant === 'prose') {
        return h('article', {
          class: 'pl-bs-prose',
          innerHTML: proseHtml.value,
        });
      }

      if (props.variant === 'callout') {
        return h('div', { class: `alert alert-${bsTone(props.tone)} mb-3`, role: 'alert' }, [
          props.title ? h('div', { class: 'fw-semibold mb-1' }, props.title) : null,
          h('div', null, props.text),
        ]);
      }

      if (props.variant === 'faq') {
        return h(
          'section',
          { class: 'd-flex flex-column gap-2 my-3' },
          faqEntries.value.map((entry) =>
            h(
              'details',
              { key: entry.question, class: 'pl-bs-faq border rounded-3 bg-body px-3 py-2' },
              [
                h('summary', { class: 'fw-semibold py-1' }, entry.question),
                h('div', {
                  class: 'pt-2 text-body-secondary',
                  innerHTML: entry.answerHtml,
                }),
              ],
            ),
          ),
        );
      }

      return h(
        'nav',
        { class: 'd-flex flex-wrap gap-3 mt-3 pt-3 border-top', 'aria-label': 'Related links' },
        (props.links ?? []).map((link) => {
          if (link.externalHref) {
            return h(
              'a',
              {
                key: link.label,
                href: link.externalHref,
                target: '_blank',
                rel: 'noopener noreferrer',
                class: 'link-primary small',
              },
              link.label,
            );
          }
          if (link.openDialog) {
            return h(
              'button',
              {
                key: link.label,
                type: 'button',
                class: 'btn btn-link btn-sm p-0',
                onClick: () => props.onOpenDialog?.(link.openDialog!),
              },
              link.label,
            );
          }
          if (link.to) {
            return h(
              'button',
              {
                key: link.label,
                type: 'button',
                class: 'btn btn-link btn-sm p-0',
                'data-pl-nav': link.to,
                onClick: () => props.onNavigate?.(link.to!),
              },
              link.label,
            );
          }
          return null;
        }),
      );
    };
  },
});

export const BsKpi = defineComponent({
  name: 'BsKpi',
  props: {
    title: {
      type: String,
      default: undefined,
    },
    metrics: {
      type: Array as PropType<KpiMetricView[]>,
      required: true,
    },
  },
  setup(props) {
    return () =>
      h('section', null, [
        props.title ? h('h2', { class: 'h5 fw-semibold mb-3' }, props.title) : null,
        h(
          'div',
          { class: 'row g-3' },
          props.metrics.map((metric) =>
            h('div', { key: metric.label, class: 'col-12 col-sm-6 col-xl-3' }, [
              h('div', { class: 'card border-0 shadow-sm h-100' }, [
                h('div', { class: 'card-body' }, [
                  h('div', { class: 'small text-body-secondary mb-1' }, metric.label),
                  h('div', { class: 'fs-4 fw-bold' }, metric.value),
                  metric.subtitle
                    ? h('div', { class: 'small text-body-secondary mt-1' }, metric.subtitle)
                    : null,
                ]),
              ]),
            ]),
          ),
        ),
      ]);
  },
});
