namespace WebView2Smoke;

/// <summary>
/// Browser-side rendered contrast audit. It samples the actual computed colors,
/// composites translucent backgrounds over their ancestors, applies inherited
/// opacity, and returns text and interactive-boundary contrast ratios. This is
/// deliberately executed inside the WebView2 page, not calculated from CSS
/// tokens alone.
/// </summary>
internal static class ContrastAudit
{
    public const string Script = """
        (() => {
          const page = [10, 13, 18, 1];
          const textSelectors = [
            '.shell-header .brand h1',
            '.shell-header .brand-sub',
            '.header-field',
            '.header-field span',
            '.status-chip',
            '.kpi-label',
            '.kpi-value',
            '.view-state',
            '.view-state__action',
            '.log-tail .filter-field > span',
            '.log-tail .filter-field input',
            '.log-tail .filter-field select',
            '.log-tail button',
            '.log-tail .log-header span',
            '.log-tail .cell--time',
            '.log-tail .cell--component',
            '.log-tail .cell--trace',
            '.log-tail .cell--message',
            '.dockview-theme-nai .dv-tab',
            '.dockview-theme-nai .dv-tab.dv-active-tab',
            '.panel-toolbar button',
            '.health-panel dt',
            '.health-panel dd',
            '.health-panel .block h2',
            '.storage-panel dt',
            '.storage-panel .metric-label',
            '.components-panel .component-name',
            '.host-panel dt',
            '.host-panel .metric-label',
            '.query-footer'
          ];
          const controlSelectors = [
            '.log-tail button',
            '.log-tail input',
            '.log-tail select',
            '.shell-header .workspace-actions button',
            '.panel-toolbar button',
            '.view-state',
            '.ticker-chip'
          ];

          function parse(value) {
            if (!value || value === 'transparent') return [0, 0, 0, 0];
            const match = value.match(/rgba?\(([^)]+)\)/);
            if (!match) return [0, 0, 0, 1];
            const parts = match[1].split(/[ ,/]+/).filter(Boolean).map(Number);
            return [parts[0], parts[1], parts[2], parts.length > 3 ? parts[3] : 1];
          }

          function blend(fg, bg) {
            const a = fg[3] ?? 1;
            return [
              fg[0] * a + bg[0] * (1 - a),
              fg[1] * a + bg[1] * (1 - a),
              fg[2] * a + bg[2] * (1 - a),
              1,
            ];
          }

          function backgroundOf(el) {
            const layers = [];
            let node = el;
            while (node) {
              const color = parse(getComputedStyle(node).backgroundColor);
              if (color[3] > 0) layers.push(color);
              node = node.parentElement;
            }
            let result = page;
            for (let index = layers.length - 1; index >= 0; index -= 1) result = blend(layers[index], result);
            return result;
          }

          function opacityOf(el) {
            let opacity = 1;
            let node = el;
            while (node) {
              const value = Number(getComputedStyle(node).opacity);
              if (Number.isFinite(value)) opacity *= value;
              node = node.parentElement;
            }
            return opacity;
          }

          function luminance(color) {
            const channels = color.slice(0, 3).map((channel) => {
              const value = channel / 255;
              return value <= 0.04045 ? value / 12.92 : Math.pow((value + 0.055) / 1.055, 2.4);
            });
            return 0.2126 * channels[0] + 0.7152 * channels[1] + 0.0722 * channels[2];
          }

          function ratio(a, b) {
            const first = luminance(a);
            const second = luminance(b);
            return (Math.max(first, second) + 0.05) / (Math.min(first, second) + 0.05);
          }

          function rounded(value) {
            return Math.round(value * 100) / 100;
          }

          function describe(el) {
            return {
              tag: el.tagName.toLowerCase(),
              cls: typeof el.className === 'string' ? el.className : '',
              text: (el.textContent || '').trim().replace(/\s+/g, ' ').slice(0, 80),
            };
          }

          const samples = [];
          for (const selector of textSelectors) {
            for (const el of Array.from(document.querySelectorAll(selector)).slice(0, 4)) {
              const style = getComputedStyle(el);
              if (style.display === 'none' || style.visibility === 'hidden') continue;
              const text = (el.textContent || '').trim();
              if (!text) continue;
              const bg = backgroundOf(el);
              const opacity = opacityOf(el);
              const color = parse(style.color);
              const fg = blend([color[0], color[1], color[2], color[3] * opacity], bg);
              const fontSize = Number.parseFloat(style.fontSize) || 12;
              const fontWeight = Number.parseInt(style.fontWeight, 10) || 400;
              const large = fontSize >= 24 || (fontSize >= 18.66 && fontWeight >= 700);
              const required = large ? 3 : 4.5;
              const measured = ratio(fg, bg);
              samples.push({
                selector,
                ...describe(el),
                color: style.color,
                background: bg.map((value) => Math.round(value)),
                effectiveForeground: fg.map((value) => Math.round(value)),
                opacity: rounded(opacity),
                fontSize: style.fontSize,
                fontWeight: style.fontWeight,
                ratio: rounded(measured),
                required,
                pass: measured + 0.005 >= required,
              });
            }
          }

          const controls = [];
          for (const selector of controlSelectors) {
            for (const el of Array.from(document.querySelectorAll(selector)).slice(0, 4)) {
              const style = getComputedStyle(el);
              if (style.display === 'none' || style.visibility === 'hidden') continue;
              if (style.borderStyle === 'none' || style.borderStyle === 'hidden') continue;
              const width = Number.parseFloat(style.borderTopWidth) || 0;
              if (width <= 0) continue;
              const bg = backgroundOf(el);
              const border = parse(style.borderTopColor);
              if (border[3] <= 0) continue;
              const measured = ratio(blend(border, bg), bg);
              controls.push({
                selector,
                ...describe(el),
                borderColor: style.borderTopColor,
                background: bg.map((value) => Math.round(value)),
                borderWidth: style.borderTopWidth,
                ratio: rounded(measured),
                required: 3,
                pass: measured + 0.005 >= 3,
              });
            }
          }

          return { page: page.slice(0, 3), samples, controls };
        })()
        """;
}
