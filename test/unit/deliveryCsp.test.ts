import { describe, expect, it } from 'vitest';
import { contentSecurityPolicy } from '../../src/app/modules/delivery/delivery.route';

describe('delivery content security policy', () => {
  it('keeps PDFs unsandboxed (built-in viewer)', () => {
    expect(contentSecurityPolicy('pdf')).toBe("default-src 'none'");
  });
  it.each(['m4a', 'mp4', 'jpg'])('lets %s load its own media but stays sandboxed', ext => {
    const csp = contentSecurityPolicy(ext);
    expect(csp).toContain("media-src 'self'");
    expect(csp).toContain("img-src 'self'");
    expect(csp).toContain('sandbox');
    expect(csp).not.toContain('script-src');
  });
});
