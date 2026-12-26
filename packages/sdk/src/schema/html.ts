/** The theme an `html` element's drawing gets as CSS variables; `both` holds in either theme. */
export const htmlTheme = {
  both: {
    '--s1': '4px',
    '--s2': '8px',
    '--s3': '12px',
    '--s4': '16px',
    '--s5': '20px',
    '--s6': '24px',
    '--s8': '32px',
    '--s12': '48px',
    '--s16': '64px',
    '--s24': '96px',
    '--tint-red': 'oklch(0.66 0.13 25)',
    '--tint-orange': 'oklch(0.72 0.12 55)',
    '--tint-amber': 'oklch(0.78 0.12 85)',
    '--tint-green': 'oklch(0.7 0.11 150)',
    '--tint-teal': 'oklch(0.7 0.09 195)',
    '--tint-blue': 'oklch(0.66 0.11 250)',
    '--tint-violet': 'oklch(0.64 0.12 295)',
    '--tint-pink': 'oklch(0.7 0.12 350)',
  },
  light: {
    '--bg': '#efeff2',
    '--card': '#fff',
    '--fill': '#eeeef1',
    '--line': '#e3e3e8',
    '--ink': '#303036',
    '--ink-2': '#636369',
    '--solid': '#3a3a40',
    '--on-solid': '#fff',
    '--accent': '#0a6ed8',
    '--on-accent': '#fff',
    '--red': '#c8202e',
    '--on-red': '#fff',
  },
  dark: {
    '--bg': '#111113',
    '--card': '#1d1d20',
    '--fill': '#2a2a2e',
    '--line': '#2c2c31',
    '--ink': '#e0e0e5',
    '--ink-2': '#b4b4bc',
    '--solid': '#c8c8ce',
    '--on-solid': '#1d1d20',
    '--accent': '#70b4ff',
    '--on-accent': '#111113',
    '--red': '#ff8b82',
    '--on-red': '#111113',
  },
} as const;
export interface HtmlPageOptions {
  /** The dark theme: `data-theme="dark"` on the root, which `light-dark()` follows too. */
  dark?: boolean;
  /** Body text at the size of phones and tablets (16px) instead of desktops (14px). */
  touch?: boolean;
  /** The URL (or `data:` URL) of the Inter font file; without it the system's font stands in. */
  font?: string;
}
const vars = (values: Record<string, string>) =>
  Object.entries(values)
    .map(([name, value]) => `${name}:${value};`)
    .join('');
/**
 * The whole page an `html` element's drawing is shown in, to render and check one before sending
 * it: 350px wide on a phone, 672px on a desktop, as tall as the drawing. Its policy lets nothing
 * run or load but that font and `data:` images. The app sanitizes the drawing first (no links,
 * forms, scripts, `<use>` or `<foreignObject>`); this does not.
 */
export function htmlPage(html: string, { dark, touch, font }: HtmlPageOptions = {}): string {
  const policy = [
    "default-src 'none'",
    "style-src 'unsafe-inline'",
    'img-src data:',
    ...(font ? [`font-src ${font.startsWith('data:') ? 'data:' : font}`] : []),
    "base-uri 'none'",
    "form-action 'none'",
  ].join('; ');
  const css = [
    ...(font
      ? [
          `@font-face{font-family:'Herald Inter';src:url('${font}');font-weight:100 900;font-display:block}`,
        ]
      : []),
    `:root{color-scheme:light;${vars(htmlTheme.both)}${vars(htmlTheme.light)}}`,
    `:root[data-theme=dark]{color-scheme:dark;${vars(htmlTheme.dark)}}`,
    '*,::before,::after{box-sizing:border-box}',
    // The page is as tall as the drawing, so heights that fill a window mean nothing.
    'html,body{height:auto!important;min-height:0!important}',
    `body{margin:0;color:var(--ink);font:400 ${touch ? '16px/24px' : '14px/20px'} 'Herald Inter',-apple-system,BlinkMacSystemFont,'Segoe UI',Roboto,sans-serif;letter-spacing:-0.01em;font-synthesis:none;overflow-wrap:break-word;-webkit-font-smoothing:antialiased;-webkit-text-size-adjust:100%;text-size-adjust:100%}`,
    'b,strong{font-weight:600}',
    '@media (prefers-reduced-motion:reduce){*,::before,::after{animation:none!important;transition:none!important}}',
  ].join('\n');
  return `<!doctype html>
<html lang="en" data-theme="${dark ? 'dark' : 'light'}">
<head>
<meta http-equiv="Content-Security-Policy" content="${policy}">
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<style>
${css}
</style>
</head>
<body>${html}</body>
</html>`;
}
