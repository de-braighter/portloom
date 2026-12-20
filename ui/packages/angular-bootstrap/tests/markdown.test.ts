import '@angular/compiler';
import { describe, expect, it } from 'vitest';
import { bsButtonClass, bsTone, parseFaqMarkdown, renderSafeMarkdown } from '@portloom/angular-bootstrap';

describe('@portloom/angular-bootstrap helpers', () => {
  it('maps semantic tones to Bootstrap 5 contextual tokens', () => {
    expect(bsTone('neutral')).toBe('secondary');
    expect(bsTone('danger')).toBe('danger');
    expect(bsButtonClass('success', 'solid')).toBe('btn btn-success');
    expect(bsButtonClass('neutral', 'outline')).toBe('btn btn-outline-secondary');
  });

  it('escapes raw HTML and strips unsafe links in Markdown', () => {
    const html = renderSafeMarkdown('# Title\n\n<script>alert(1)</script> **bold** [bad](javascript:alert(1)) [ok](/help)');
    expect(html).not.toContain('<script>');
    expect(html).toContain('&lt;script&gt;');
    expect(html).toContain('<strong>bold</strong>');
    expect(html).not.toContain('javascript:');
    expect(html).toContain('href="/help"');
  });

  it('parses FAQ sections into question/answer entries', () => {
    const entries = parseFaqMarkdown('## First?\nAnswer one.\n\n## Second?\n- Bullet A\n- Bullet B');
    expect(entries).toHaveLength(2);
    expect(entries[0]?.question).toBe('First?');
    expect(entries[0]?.answerHtml).toContain('Answer one.');
    expect(entries[1]?.answerHtml).toContain('<li');
  });
});
