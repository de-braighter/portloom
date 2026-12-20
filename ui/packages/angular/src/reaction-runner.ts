import { getPathValue, type Reaction } from '@portloom/client-core';
import type { CustomHookRegistry, I18nTranslator } from './runtime.js';

export interface ReactionContext {
  pageContext: Record<string, unknown>;
  returnUrl?: string;
  i18n: I18nTranslator;
  customHooks: CustomHookRegistry;
  establishSession: (payload: unknown) => void;
  clearSession: () => void;
  refreshData: () => void;
  setState: (stateName: string) => void;
  openDialog: (dialogKey: string) => void;
  closeDialog: () => void;
  showToast: (message: string, tone: NonNullable<Reaction['toastTone']>, key?: string) => void;
  navigate: (targetRoute: string) => void;
}

export function resolveRouteTemplate(
  routeTemplate: string,
  params: Record<string, string> | undefined,
  responseData: unknown,
  pageContext: Record<string, unknown>,
): string {
  if (!params) {
    return routeTemplate;
  }
  let resolved = routeTemplate;
  for (const [paramName, dataPath] of Object.entries(params)) {
    const value =
      dataPath.startsWith('$')
        ? getPathValue(pageContext, dataPath)
        : (getPathValue(responseData, dataPath) ?? getPathValue(pageContext, dataPath));
    if (value !== undefined && value !== null) {
      resolved = resolved.replace(`:${paramName}`, encodeURIComponent(String(value)));
    }
  }
  return resolved;
}

function isSafeInternalRoute(url: string | undefined): url is string {
  return Boolean(url && url.startsWith('/') && !url.startsWith('//'));
}

export async function executeReaction(
  reaction: Reaction | undefined,
  responseData: unknown,
  ctx: ReactionContext,
): Promise<void> {
  if (!reaction) {
    return;
  }

  if (reaction.switchOn && reaction.cases) {
    const discriminator = getPathValue(responseData, reaction.switchOn);
    const key = discriminator !== undefined && discriminator !== null ? String(discriminator) : '';
    const branch = reaction.cases[key];
    if (branch) {
      await executeReaction(branch, responseData, ctx);
    }
    return;
  }

  switch (reaction.effect) {
    case 'establish-session':
      ctx.establishSession(responseData);
      break;
    case 'clear-session':
      ctx.clearSession();
      break;
    case 'refresh-data':
      ctx.refreshData();
      break;
    case 'close-dialog':
      ctx.closeDialog();
      break;
    case 'custom-hook': {
      const fn = reaction.effectHook ? ctx.customHooks.effects?.[reaction.effectHook] : undefined;
      if (fn) {
        await fn(responseData, ctx.pageContext);
      }
      break;
    }
    default:
      break;
  }

  if (reaction.setState) {
    ctx.setState(reaction.setState);
  }

  if (reaction.openDialog) {
    ctx.openDialog(reaction.openDialog);
  }

  if (reaction.toastKey) {
    ctx.showToast(ctx.i18n(reaction.toastKey), reaction.toastTone ?? 'success', reaction.toastKey);
  }

  if (reaction.navigate) {
    if (reaction.navigate.toReturnUrlOr) {
      const target = isSafeInternalRoute(ctx.returnUrl)
        ? ctx.returnUrl
        : reaction.navigate.toReturnUrlOr;
      ctx.navigate(target);
    } else if (reaction.navigate.to) {
      const target = resolveRouteTemplate(
        reaction.navigate.to,
        reaction.navigate.params,
        responseData,
        ctx.pageContext,
      );
      ctx.navigate(target);
    }
  }
}
