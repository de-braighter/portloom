import { getPathValue, interpolateTemplate, type BinaryPayload, type Reaction } from '@portloom/client-core';

export type I18nTranslator = (key: string, params?: Record<string, unknown>) => string;
export type MarkdownContentLoader = (markdownRef: string) => string | Promise<string>;
export type EffectHookFn = (
  response: unknown,
  context: Record<string, unknown>,
) => void | Promise<void>;

export interface ReactionContext {
  pageContext: Record<string, unknown>;
  returnUrl?: string;
  i18n: I18nTranslator;
  effectHooks?: Record<string, EffectHookFn>;
  establishSession: (payload: unknown) => void;
  clearSession: () => void;
  refreshData: () => void;
  setState: (stateName: string) => void;
  openDialog: (dialogKey: string) => void;
  closeDialog: () => void;
  showToast: (message: string, tone: NonNullable<Reaction['toastTone']>, key?: string) => void;
  navigate: (targetRoute: string) => void;
  copyToClipboard?: (text: string) => void | Promise<void>;
  downloadFile?: (bytes: Uint8Array, contentType: string, filename: string) => void | Promise<void>;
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
    const value = dataPath.startsWith('$')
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

function resolveReactionString(
  reaction: Reaction,
  responseData: unknown,
  pageContext: Record<string, unknown>,
): string {
  if (reaction.valueTemplate) {
    const mergedContext =
      responseData && typeof responseData === 'object' && !Array.isArray(responseData)
        ? { ...pageContext, ...(responseData as Record<string, unknown>), $response: responseData }
        : { ...pageContext, $response: responseData };
    return interpolateTemplate(reaction.valueTemplate, mergedContext);
  }
  if (reaction.valueFrom) {
    const resolved = reaction.valueFrom.startsWith('$')
      ? getPathValue(pageContext, reaction.valueFrom)
      : (getPathValue(responseData, reaction.valueFrom) ?? getPathValue(pageContext, reaction.valueFrom));
    return resolved !== undefined && resolved !== null ? String(resolved) : '';
  }
  return typeof responseData === 'string' ? responseData : '';
}

function decodeBase64ToBytes(base64: string): Uint8Array {
  if (typeof globalThis.atob === 'function') {
    const binary = globalThis.atob(base64);
    const bytes = new Uint8Array(binary.length);
    for (let index = 0; index < binary.length; index += 1) {
      bytes[index] = binary.charCodeAt(index);
    }
    return bytes;
  }
  return Uint8Array.from(Buffer.from(base64, 'base64'));
}

function extractBinaryDownload(
  responseData: unknown,
  fallbackFilename?: string,
): BinaryPayload | undefined {
  if (!responseData || typeof responseData !== 'object') {
    return undefined;
  }
  const record = responseData as Record<string, unknown>;
  if (record.blobBytes instanceof Uint8Array) {
    return {
      blobBytes: record.blobBytes,
      contentType: typeof record.contentType === 'string' ? record.contentType : 'application/octet-stream',
      filename:
        (typeof record.filename === 'string' && record.filename) ||
        fallbackFilename ||
        'download.bin',
    };
  }
  if (typeof record.base64 === 'string') {
    return {
      blobBytes: decodeBase64ToBytes(record.base64),
      contentType: typeof record.contentType === 'string' ? record.contentType : 'application/octet-stream',
      filename:
        (typeof record.filename === 'string' && record.filename) ||
        fallbackFilename ||
        'download.bin',
    };
  }
  return undefined;
}

function triggerBrowserFileDownload(payload: BinaryPayload): void {
  if (
    typeof globalThis.document?.createElement !== 'function' ||
    typeof globalThis.URL?.createObjectURL !== 'function'
  ) {
    return;
  }
  const copy = new Uint8Array(payload.blobBytes.byteLength);
  copy.set(payload.blobBytes);
  const blob = new Blob([copy], { type: payload.contentType });
  const objectUrl = globalThis.URL.createObjectURL(blob);
  const anchor = globalThis.document.createElement('a');
  anchor.href = objectUrl;
  anchor.download = payload.filename ?? 'download.bin';
  anchor.style.display = 'none';
  globalThis.document.body?.appendChild(anchor);
  anchor.click();
  anchor.remove();
  setTimeout(() => {
    globalThis.URL.revokeObjectURL?.(objectUrl);
  }, 250);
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
    case 'copy-to-clipboard': {
      const text = resolveReactionString(reaction, responseData, ctx.pageContext);
      if (ctx.copyToClipboard) {
        await ctx.copyToClipboard(text);
      } else if (typeof globalThis.navigator?.clipboard?.writeText === 'function') {
        try {
          await globalThis.navigator.clipboard.writeText(text);
        } catch {
          // Clipboard permission denied in headless/non-secure contexts is non-fatal.
        }
      }
      break;
    }
    case 'download-file': {
      const binary = extractBinaryDownload(responseData, reaction.filename);
      if (binary) {
        if (ctx.downloadFile) {
          await ctx.downloadFile(
            binary.blobBytes,
            binary.contentType,
            binary.filename ?? 'download.bin',
          );
        } else {
          triggerBrowserFileDownload(binary);
        }
      }
      break;
    }
    case 'custom-hook': {
      const fn = reaction.effectHook ? ctx.effectHooks?.[reaction.effectHook] : undefined;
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
