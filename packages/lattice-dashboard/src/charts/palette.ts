/**
 * Canvas-safe chart palette.
 *
 * ECharts cannot resolve CSS variables inside canvas, so these getters read
 * the live appearance state instead. When a chart option is produced inside a
 * Vue computed, reading these getters subscribes it to theme changes and the
 * chart re-renders with the new Saigon series without a reload.
 */
import { appearanceController } from '../theme/appearance';
import { DEFAULT_SEMANTIC, hexToRgba } from '../theme/saigon';


function semantic() {
  return appearanceController.settings.value.semantic;
}

export const CHART_COLORS = {
  get accent(): string {
    return semantic().accent;
  },
  get accentStrong(): string {
    return semantic().accentStrong;
  },
  get ok(): string {
    return semantic().ok;
  },
  get warn(): string {
    return semantic().warn;
  },
  get bad(): string {
    return semantic().bad;
  },
  get muted(): string {
    return semantic().muted;
  },
  get dim(): string {
    return semantic().dim;
  },
  get grid(): string {
    return semantic().line;
  },
  get track(): string {
    return '#182322';
  },
  get countBar(): string {
    return hexToRgba(semantic().accent, 0.3);
  },
  get fg(): string {
    return semantic().foreground;
  },
  get panel(): string {
    return semantic().panel;
  },
  get series(): readonly string[] {
    return appearanceController.settings.value.chartSeries;
  },
} as const;

export const CHART_TEXT_STYLE = {
  get color(): string {
    return appearanceController.settings.value.semantic.muted;
  },
  fontFamily:
    '"Cascadia Mono", "Cascadia Code", Consolas, "SFMono-Regular", Menlo, ui-monospace, monospace',
  fontSize: 10,
} as const;

/** Defaults for tests and non-reactive consumers. */
export const DEFAULT_CHART_COLORS = {
  accent: DEFAULT_SEMANTIC.accent,
  warn: DEFAULT_SEMANTIC.warn,
  bad: DEFAULT_SEMANTIC.bad,
  foreground: DEFAULT_SEMANTIC.foreground,
  line: DEFAULT_SEMANTIC.line,
} as const;
