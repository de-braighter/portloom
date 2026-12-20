import type { SemanticTone } from '@portloom/client-core';

export function bsTone(tone: SemanticTone | undefined): string {
  switch (tone) {
    case 'primary':
      return 'primary';
    case 'info':
      return 'info';
    case 'success':
      return 'success';
    case 'warning':
      return 'warning';
    case 'danger':
      return 'danger';
    case 'neutral':
    default:
      return 'secondary';
  }
}

export function bsButtonClass(
  tone: SemanticTone | undefined,
  variant: 'solid' | 'outline' | 'link',
): string {
  const mapped = bsTone(tone);
  if (variant === 'link') {
    return 'btn btn-link';
  }
  if (variant === 'outline') {
    return `btn btn-outline-${mapped}`;
  }
  return `btn btn-${mapped}`;
}
