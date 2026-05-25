import { describe, it, expect } from 'vitest';
import { resolveFont, resolveThemeFonts, listFontCatalog } from './font-catalog';

describe('resolveFont', () => {
  it('resolves a known Google font case-insensitively and trims quotes', () => {
    expect(resolveFont('  "playfair display" ')?.family).toBe('Playfair Display');
    expect(resolveFont('Playfair Display')?.source).toBe('google');
  });

  it('resolves a Fontshare font by family or slug', () => {
    expect(resolveFont('General Sans')?.source).toBe('fontshare');
    expect(resolveFont('general-sans')?.family).toBe('General Sans');
  });

  it('returns undefined for unknown / empty names', () => {
    expect(resolveFont('omnes-pro')).toBeUndefined();
    expect(resolveFont('')).toBeUndefined();
    expect(resolveFont(null)).toBeUndefined();
  });
});

describe('resolveThemeFonts', () => {
  it('marks a renderable Google font and builds the Google stylesheet', () => {
    const r = resolveThemeFonts({ headingFont: 'Playfair Display', bodyFont: 'Inter' });
    expect(r.heading).toMatchObject({ renderable: true, family: 'Playfair Display', source: 'google' });
    expect(r.heading?.cssFamily).toBe('"Playfair Display", serif');
    expect(r.body?.cssFamily).toBe('"Inter", sans-serif');
    expect(r.stylesheets).toHaveLength(1);
    expect(r.stylesheets[0]).toContain('fonts.googleapis.com');
    expect(r.stylesheets[0]).toContain('Playfair%20Display:wght@400;500;600;700');
  });

  it('marks an unrenderable font honestly without a stylesheet', () => {
    const r = resolveThemeFonts({ headingFont: 'Omnes Pro', bodyFont: 'Inter' });
    expect(r.heading).toEqual({
      requested: 'Omnes Pro',
      renderable: false,
      family: null,
      source: null,
      cssFamily: null,
    });
    // Only Inter (the renderable one) drives a stylesheet.
    expect(r.stylesheets).toHaveLength(1);
    expect(r.stylesheets[0]).toContain('Inter');
  });

  it('builds a Fontshare stylesheet with slug + comma weights', () => {
    const r = resolveThemeFonts({ headingFont: 'Clash Display', bodyFont: 'General Sans' });
    expect(r.stylesheets).toHaveLength(1);
    expect(r.stylesheets[0]).toBe(
      'https://api.fontshare.com/v2/css?f[]=clash-display@400,500,600,700&f[]=general-sans@400,500,600,700&display=swap',
    );
  });

  it('emits one stylesheet per source when mixing Google + Fontshare', () => {
    const r = resolveThemeFonts({ headingFont: 'Sentient', bodyFont: 'Lato' });
    expect(r.stylesheets).toHaveLength(2);
    expect(r.stylesheets.some((s) => s.includes('api.fontshare.com'))).toBe(true);
    expect(r.stylesheets.some((s) => s.includes('fonts.googleapis.com'))).toBe(true);
  });

  it('de-dupes when heading and body are the same family', () => {
    const r = resolveThemeFonts({ headingFont: 'Inter', bodyFont: 'Inter' });
    expect(r.stylesheets).toHaveLength(1);
    expect((r.stylesheets[0].match(/family=/g) ?? []).length).toBe(1);
  });

  it('falls back to the legacy fontFamily field for the heading', () => {
    const r = resolveThemeFonts({ fontFamily: 'Lora' });
    expect(r.heading?.family).toBe('Lora');
  });

  it('returns empty verdict for an empty theme', () => {
    const r = resolveThemeFonts({});
    expect(r).toEqual({ heading: null, body: null, stylesheets: [] });
  });
});

describe('listFontCatalog', () => {
  it('exposes families with source + category and includes the Fontshare set', () => {
    const catalog = listFontCatalog();
    expect(catalog.length).toBeGreaterThan(100);
    expect(catalog.every((f) => f.family && f.source && f.category)).toBe(true);
    expect(catalog.some((f) => f.source === 'fontshare' && f.family === 'General Sans')).toBe(true);
  });
});
