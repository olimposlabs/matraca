import type { CSSProperties } from 'react';
import type { Organization } from './auth';

export type Branding = {
  displayName: string;
  primary: string;
  background: string;
  surface: string;
  text: string;
  muted: string;
  font: 'sans' | 'serif';
  creditSingular: string;
  creditPlural: string;
  logoKey?: string;
};

export const defaults: Omit<Branding, 'displayName'> = {
  primary: '#b8442b', background: '#faf8f2', surface: '#ffffff', text: '#1f2925', muted: '#59665f',
  font: 'sans', creditSingular: 'crédito', creditPlural: 'créditos',
};
export const hexColor = /^#[0-9a-f]{6}$/i;

export function brandDisplayName(org: Organization | null): string {
  return typeof org?.branding.displayName === 'string' && org.branding.displayName.trim() ? org.branding.displayName : org?.name ?? 'Matraca';
}

export function readBranding(org: Organization): Branding {
  const raw = org.branding;
  const color = (key: 'primary' | 'background' | 'surface' | 'text' | 'muted') => typeof raw[key] === 'string' && hexColor.test(raw[key]) ? raw[key] : defaults[key];
  return {
    displayName: brandDisplayName(org), primary: color('primary'), background: color('background'), surface: color('surface'), text: color('text'), muted: color('muted'),
    font: raw.font === 'serif' ? 'serif' : 'sans',
    creditSingular: typeof raw.creditSingular === 'string' ? raw.creditSingular : defaults.creditSingular,
    creditPlural: typeof raw.creditPlural === 'string' ? raw.creditPlural : defaults.creditPlural,
    ...(typeof raw.logoKey === 'string' && raw.logoKey ? { logoKey: raw.logoKey } : {}),
  };
}

export function organizationTheme(org: Organization | null): CSSProperties {
  if (!org) return {};
  return brandingTheme(readBranding(org));
}

export function prefersLightWordmark(org: Organization | null): boolean {
  const background = org ? readBranding(org).background : defaults.background;
  return contrast('#ffffff', background) > contrast('#252c28', background);
}

export function brandingTheme(branding: Branding): CSSProperties {
  const color = (value: string, fallback: string) => hexColor.test(value) ? value : fallback;
  const primary = color(branding.primary, defaults.primary);
  const background = color(branding.background, defaults.background);
  return {
    '--color-background': color(branding.background, defaults.background),
    '--color-surface': color(branding.surface, defaults.surface),
    '--color-ink': color(branding.text, defaults.text),
    '--color-muted': color(branding.muted, defaults.muted),
    '--color-primary': primary,
    '--color-accent-text': contrast(primary, background) >= 4.5 ? primary : color(branding.text, defaults.text),
    '--color-primary-hover': `color-mix(in srgb, ${color(branding.primary, defaults.primary)}, black 15%)`,
    '--color-line': `color-mix(in srgb, ${color(branding.text, defaults.text)} 16%, ${color(branding.background, defaults.background)})`,
    '--font-family': branding.font === 'serif' ? "Georgia, 'Times New Roman', serif" : "-apple-system, BlinkMacSystemFont, 'Segoe UI', sans-serif",
  } as CSSProperties;
}

function luminance(hex: string): number {
  const linear = [1, 3, 5].map(offset => {
    const value = parseInt(hex.slice(offset, offset + 2), 16) / 255;
    return value <= .04045 ? value / 12.92 : ((value + .055) / 1.055) ** 2.4;
  });
  return linear[0] * .2126 + linear[1] * .7152 + linear[2] * .0722;
}

export function contrast(a: string, b: string): number {
  const first = luminance(a);
  const second = luminance(b);
  return (Math.max(first, second) + .05) / (Math.min(first, second) + .05);
}
