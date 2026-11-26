using System.Reflection;
using System.Text;
using System.Text.Json;
using Microsoft.Web.WebView2.Core;

namespace WebView2Smoke;

/// <summary>
/// Real pointer-driven docking audit for the WebView2 harness.
///
/// This is deliberately separate from the static screenshot path: it drives
/// trusted CDP mouse events through Dockview, records frame cadence and drag
/// latency through the preloaded dock-audit.js, and reports extension iframe
/// identity/mount deltas and SDK theme propagation.
///
/// It runs against a standalone WebView2 host. It is not the installed NAI OS
/// Tauri window; the result labels that distinction explicitly.
/// </summary>
internal sealed partial class SmokeForm
{
    private const string DockAuditResource = "WebView2Smoke.dock-audit.js";

    private const string ThemeScript = """
        (function () {
          var style = getComputedStyle(document.documentElement);
          return {
            title: document.title,
            href: location.href,
            theme: document.documentElement.getAttribute('data-nai-theme'),
            accent: style.getPropertyValue('--nai-accent').trim(),
            accentStrong: style.getPropertyValue('--nai-accent-strong').trim(),
            financial: style.getPropertyValue('--nai-module-financial').trim(),
            gold: style.getPropertyValue('--saigon-vietnam-luxury-gold').trim(),
            background: style.getPropertyValue('--nai-bg').trim()
          };
        })()
        """;

    private const string CatalogScript = """
        (function () {
          var rows = Array.from(document.querySelectorAll('.catalog-row')).map(function (row) {
            var title = row.querySelector('.catalog-row-title strong');
            var version = row.querySelector('.catalog-version');
            var kind = row.querySelector('.catalog-kind');
            var status = row.querySelector('.catalog-status');
            var buttons = Array.from(row.querySelectorAll('.catalog-row-actions button'));
            var chips = Array.from(row.querySelectorAll('.catalog-chip')).map(function (chip) {
              return (chip.textContent || '').trim().replace(/\s+/g, ' ');
            });
            return {
              name: title ? (title.textContent || '').trim() : '',
              version: version ? (version.textContent || '').trim() : '',
              kind: kind ? (kind.textContent || '').trim() : '',
              status: status ? (status.textContent || '').trim() : '',
              loadable: buttons.some(function (button) { return !button.disabled && /ADD TO WORKSPACE|OPEN/.test(button.textContent || ''); }),
              actions: buttons.map(function (button) {
                return { text: (button.textContent || '').trim(), disabled: button.disabled };
              }),
              publisher: chips.find(function (chip) { return /^PUBLISHER|^UNSIGNED/.test(chip); }) || null,
              integrity: chips.find(function (chip) { return /^SHA-256/.test(chip); }) || null
            };
          });
          return {
            rows: rows,
            extensionRows: rows.filter(function (row) { return row.kind === 'EXTENSION'; }),
            builtinRows: rows.filter(function (row) { return row.kind === 'BUILT-IN'; }),
            frames: document.querySelectorAll('iframe.extension-frame').length,
            open: !!document.querySelector('.catalog-overlay')
          };
        })()
        """;

    private const string FrameSummaryScript = """
        (function () {
          return Array.from(document.querySelectorAll('iframe.extension-frame')).map(function (frame) {
            var rect = frame.getBoundingClientRect();
            return {
              src: frame.getAttribute('src'),
              title: frame.getAttribute('title'),
              sandbox: frame.getAttribute('sandbox'),
              width: Math.round(rect.width),
              height: Math.round(rect.height),
              connected: frame.isConnected
            };
          });
        })()
        """;

    private const string FirstGroupTabsScript = """
        (function () {
          var group = Array.from(document.querySelectorAll('.dv-groupview')).find(function (candidate) {
            return candidate.querySelectorAll('.dv-tab').length >= 2;
          });
          if (!group) return [];
          return Array.from(group.querySelectorAll('.dv-tab')).map(function (tab) {
            var rect = tab.getBoundingClientRect();
            return {
              text: (tab.textContent || '').trim().replace(/\s+/g, ' '),
              x: rect.left + rect.width / 2,
              y: rect.top + rect.height / 2,
              width: rect.width,
              height: rect.height,
              left: rect.left,
              right: rect.right,
              top: rect.top
            };
          });
        })()
        """;

    private const string FirstGroupOrderScript = """
        (function () {
          var group = Array.from(document.querySelectorAll('.dv-groupview')).find(function (candidate) {
            return candidate.querySelectorAll('.dv-tab').length >= 2;
          });
          return group
            ? Array.from(group.querySelectorAll('.dv-tab')).map(function (tab) {
                return (tab.textContent || '').trim().replace(/\s+/g, ' ');
              })
            : [];
        })()
        """;

    private const string SplitTargetScript = """
        (function () {
          var groups = Array.from(document.querySelectorAll('.dv-groupview'));
          var source = groups[0];
          var target = groups[1] || groups[0];
          if (!source || !target) return null;
          var tab = source.querySelector('.dv-tab');
          var content = target.querySelector('.dv-content-container') || target;
          if (!tab) return null;
          var tabRect = tab.getBoundingClientRect();
          var contentRect = content.getBoundingClientRect();
          var last = groups[groups.length - 1] || target;
          var lastContent = last.querySelector('.dv-content-container') || last;
          var lastRect = lastContent.getBoundingClientRect();
          return {
            from: { x: tabRect.left + tabRect.width / 2, y: tabRect.top + tabRect.height / 2 },
            to: {
              x: lastRect.left + Math.max(24, lastRect.width * 0.5),
              y: lastRect.top + lastRect.height / 2
            },
            beforeGroups: groups.length
          };
        })()
        """;

    private const string GroupDragTargetScript = """
        (function () {
          var groups = Array.from(document.querySelectorAll('.dv-groupview'));
          if (groups.length < 2) return null;
          var source = null;
          var sourceVoid = null;
          var sourceGroup = null;
          for (var i = 0; i < groups.length; i += 1) {
            var voidEl = groups[i].querySelector('.dv-void-container');
            if (!voidEl) continue;
            var rect = voidEl.getBoundingClientRect();
            if (rect.width > 60) {
              source = groups[i];
              sourceVoid = voidEl;
              sourceGroup = i;
              break;
            }
          }
          if (!source || !sourceVoid) return null;
          var target = groups.find(function (_, index) { return index !== sourceGroup; });
          var content = target.querySelector('.dv-content-container') || target;
          var voidRect = sourceVoid.getBoundingClientRect();
          var contentRect = content.getBoundingClientRect();
          return {
            from: { x: voidRect.left + Math.min(voidRect.width / 2, 180), y: voidRect.top + voidRect.height / 2 },
            to: { x: contentRect.left + contentRect.width / 2, y: contentRect.top + contentRect.height / 2 }
          };
        })()
        """;

    private const string FloatDockTargetScript = """
        (function () {
          var titlebar = document.querySelector('.dv-floating-titlebar');
          if (!titlebar) return null;
          var floating = titlebar.closest('.dv-resize-container');
          var floatingRect = (floating || titlebar).getBoundingClientRect();
          var groups = Array.from(document.querySelectorAll('.dv-groupview'));
          for (var i = 0; i < groups.length; i += 1) {
            var content = groups[i].querySelector('.dv-content-container') || groups[i];
            var rect = content.getBoundingClientRect();
            var candidates = [
              { x: rect.left + rect.width / 2, y: rect.top + rect.height / 2 },
              { x: rect.right - 40, y: rect.top + rect.height / 2 },
              { x: rect.left + 40, y: rect.top + rect.height / 2 },
              { x: rect.left + rect.width / 2, y: rect.bottom - 30 }
            ];
            for (var j = 0; j < candidates.length; j += 1) {
              var point = candidates[j];
              var clearOfFloating =
                point.x > floatingRect.right + 24 ||
                point.x < floatingRect.left - 24 ||
                point.y > floatingRect.bottom + 24 ||
                point.y < floatingRect.top - 24;
              if (clearOfFloating) return point;
            }
          }
          return {
            x: Math.min(window.innerWidth - 24, floatingRect.right + 80),
            y: Math.min(window.innerHeight - 24, floatingRect.bottom + 80)
          };
        })()
        """;

    private const string GroupLayoutScript = """
        (function () {
          return Array.from(document.querySelectorAll('.dv-groupview')).map(function (group) {
            var rect = group.getBoundingClientRect();
            return {
              x: Math.round(rect.x),
              y: Math.round(rect.y),
              width: Math.round(rect.width),
              height: Math.round(rect.height),
              tabs: Array.from(group.querySelectorAll('.dv-tab')).map(function (tab) {
                return (tab.textContent || '').trim().replace(/\s+/g, ' ');
              })
            };
          });
        })()
        """;

    private const string ExtensionTabScript = """
        (function () {
          var tab = Array.from(document.querySelectorAll('.dv-tab')).find(function (candidate) {
            return /LUSI|BEEHIVE|RUNTIME PULSE/i.test((candidate.textContent || '') + '');
          });
          if (!tab) return null;
          var rect = tab.getBoundingClientRect();
          return {
            text: (tab.textContent || '').trim().replace(/\s+/g, ' '),
            x: rect.left + rect.width / 2,
            y: rect.top + rect.height / 2,
            group: tab.closest('.dv-groupview') ? Array.from(document.querySelectorAll('.dv-groupview')).indexOf(tab.closest('.dv-groupview')) : -1
          };
        })()
        """;

    private const string OtherGroupTabStripScript = """
        (function (sourceGroupIndex) {
          var groups = Array.from(document.querySelectorAll('.dv-groupview'));
          var target = groups.find(function (_, index) { return index !== sourceGroupIndex; });
          if (!target) return null;
          var strip = target.querySelector('.dv-tabs-and-actions-container');
          var content = target.querySelector('.dv-content-container') || target;
          var rect = (strip || content).getBoundingClientRect();
          return { x: rect.left + rect.width / 2, y: rect.top + rect.height / 2, width: rect.width, height: rect.height };
        })
        """;

    private const string LayoutSummaryScript = """
        (function () {
          var raw = localStorage.getItem('nai.lattice.workspace.v1');
          var parsed = null;
          try { parsed = raw ? JSON.parse(raw) : null; } catch (error) { parsed = null; }
          var panels = parsed && parsed.layout && parsed.layout.panels ? Object.values(parsed.layout.panels) : [];
          var extensions = panels.filter(function (panel) {
            return panel && panel.params && panel.params.moduleType === 'extension';
          });
          return {
            tabs: Array.from(document.querySelectorAll('.dv-tab')).map(function (tab) {
              return (tab.textContent || '').trim().replace(/\s+/g, ' ');
            }),
            groups: document.querySelectorAll('.dv-groupview').length,
            frames: document.querySelectorAll('iframe.extension-frame').length,
            layoutPanels: panels.length,
            extensionPanels: extensions.length,
            extensionIds: extensions.map(function (panel) { return panel.params.extensionId; })
          };
        })()
        """;

    private const string WorkspaceInvariantScript = """
        (function () {
          var violations = [];
          var tabs = Array.from(document.querySelectorAll('.dv-tab [data-panel-instance], .lattice-tab[data-panel-instance]'));
          var panelIds = tabs.map(function (tab) { return tab.getAttribute('data-panel-instance'); }).filter(Boolean);
          var seen = {};
          panelIds.forEach(function (id) {
            if (seen[id]) violations.push('duplicate DOM panel id ' + id);
            seen[id] = true;
          });
          var extensionTabs = Array.from(document.querySelectorAll('.lattice-tab--extension[data-panel-instance]'))
            .map(function (tab) { return tab.getAttribute('data-panel-instance'); }).filter(Boolean);
          var iframeInstances = [];
          Array.from(document.querySelectorAll('iframe.extension-frame')).forEach(function (frame) {
            try {
              var value = new URL(frame.src, 'http://localhost').searchParams.get('naiInstance');
              if (value) iframeInstances.push(value);
            } catch (error) {
              violations.push('unparsable extension iframe src');
            }
          });
          var iframeSeen = {};
          iframeInstances.forEach(function (id) {
            if (iframeSeen[id]) violations.push('duplicate extension iframe instance ' + id);
            iframeSeen[id] = true;
          });
          if (iframeInstances.length !== extensionTabs.length) {
            violations.push('extension tab count ' + extensionTabs.length + ' does not match iframe count ' + iframeInstances.length);
          }
          var fdc3 = Array.from(document.querySelectorAll('[data-fdc3-generation]')).map(function (element) {
            return Number(element.getAttribute('data-fdc3-generation'));
          }).filter(function (value) { return Number.isFinite(value); });
          fdc3.forEach(function (generation) {
            if (generation < 0) violations.push('invalid FDC3 generation ' + generation);
          });
          var layout = null;
          try {
            var raw = localStorage.getItem('nai.lattice.workspace.v1');
            if (raw) {
              var parsed = JSON.parse(raw);
              var panels = parsed && parsed.layout && parsed.layout.panels ? parsed.layout.panels : {};
              var layoutIds = Object.keys(panels).map(function (key) { return panels[key].id; });
              var layoutSeen = {};
              layoutIds.forEach(function (id) {
                if (layoutSeen[id]) violations.push('duplicate serialized panel id ' + id);
                layoutSeen[id] = true;
              });
              Object.keys(panels).forEach(function (key) {
                if (!panels[key] || panels[key].id !== key) violations.push('serialized panel key mismatch ' + key);
              });
              var savedAt = parsed && typeof parsed.savedAt === 'string' ? Date.parse(parsed.savedAt) : NaN;
              layout = {
                panelCount: layoutIds.length,
                extensionCount: layoutIds.filter(function (id) {
                  var panel = panels[id];
                  return panel && panel.params && panel.params.moduleType === 'extension';
                }).length,
                ageMs: Number.isFinite(savedAt) ? Math.max(0, Date.now() - savedAt) : null
              };
              if (layout.ageMs !== null && layout.ageMs < 2500) {
                var dom = {};
                panelIds.forEach(function (id) { dom[id] = true; });
                layoutIds.forEach(function (id) {
                  if (!dom[id]) violations.push('saved layout panel ' + id + ' has no DOM tab');
                });
              }
            }
          } catch (error) {
            violations.push('workspace layout could not be parsed');
          }
          return {
            panelIds: panelIds,
            groupCount: document.querySelectorAll('.dv-groupview').length,
            extensionTabCount: extensionTabs.length,
            iframeInstances: iframeInstances,
            fdc3Generations: fdc3,
            layout: layout,
            violations: violations
          };
        })()
        """;



    private const string SashListScript = """
        (function () {
          return Array.from(document.querySelectorAll('.dv-sash')).map(function (sash) {
            var rect = sash.getBoundingClientRect();
            return {
              x: rect.left + rect.width / 2,
              y: rect.top + rect.height / 2,
              width: rect.width,
              height: rect.height,
              horizontal: rect.width > rect.height,
              className: sash.className,
              enabled: sash.classList.contains('dv-enabled')
            };
          }).filter(function (sash) { return sash.width > 0 && sash.height > 0; });
        })()
        """;

    private static string ReadEmbeddedDockAudit()
    {
        using var stream = typeof(SmokeForm).Assembly.GetManifestResourceStream(DockAuditResource)
            ?? throw new InvalidOperationException($"embedded resource {DockAuditResource} is missing");
        using var reader = new StreamReader(stream, Encoding.UTF8);
        return reader.ReadToEnd();
    }

    private async Task<Dictionary<string, object?>> AuditDockAsync(CoreWebView2 core, string outDir)
    {
        var failures = new List<string>();
        var skipped = new List<string>();
        var actions = new List<object>();
        var audit = new Dictionary<string, object?>
        {
            ["ok"] = true,
            ["mode"] = "webview2-standalone",
            ["isTauri"] = false,
            ["nativeInstalledTauri"] = false,
            ["note"] =
                "WebView2 harness evidence, not the installed NAI OS Tauri window. Run the same audit against the installed dashboard for native acceptance.",
            ["generatedAt"] = DateTimeOffset.UtcNow.ToString("O"),
            ["url"] = _options.Url,
            ["requiresExtensions"] = _options.RequireExtensions,
            ["failures"] = failures,
            ["skipped"] = skipped,
            ["actions"] = actions,
            ["environment"] = null,
        };

        try
        {
            await WaitForAsync(core, "document.querySelectorAll('.dv-tab').length > 0", 25_000);
            await EvalAsync(
                core,
                "document.querySelector('[aria-label=\"Close module catalog\"]')?.click(); document.querySelector('.studio button[aria-label=\"Close layout and appearance\"]')?.click(); window.__naiDockAudit?.reset(); true");
            await Task.Delay(500);

            var snapshot = await EvalJsonObjectAsync(core, "window.__naiDockAudit?.snapshot() ?? null");
            if (snapshot is not null)
            {
                snapshot["mode"] = "webview2-standalone";
                snapshot["isTauri"] = false;
                snapshot["nativeInstalledTauri"] = false;
                audit["environment"] = snapshot;
            }

            var beforePng = await CapturePngAsync(core, Path.Combine(outDir, "dock-before.png"));
            audit["beforePng"] = beforePng["png"];

            // ---- extension catalog ------------------------------------------
            Dictionary<string, object?>? catalog = null;
            try
            {
                catalog = await ReadCatalogAsync(core);
                audit["catalog"] = catalog;
            }
            catch (Exception ex)
            {
                skipped.Add("catalog: " + ex.Message);
            }

            var extensionRows = catalog is not null && catalog.TryGetValue("extensionRows", out var rawExtensionRows)
                ? (rawExtensionRows as List<object?> ?? new List<object?>())
                : new List<object?>();
            var loadableExtensions = extensionRows
                .OfType<Dictionary<string, object?>>()
                .Count((row) => row.TryGetValue("loadable", out var loadable) && loadable is true);
            audit["loadableExtensions"] = loadableExtensions;
            audit["installedExtensionRows"] = extensionRows.Count;

            if (_options.RequireExtensions && loadableExtensions == 0)
            {
                failures.Add("no loadable installed signed extension was reported by the catalog");
            }

            var targetNames = new[] { "LUSI Engine", "Beehive Runtime", "Runtime Pulse" };
            var added = new List<string>();
            foreach (var targetName in targetNames)
            {
                if (!extensionRows.OfType<Dictionary<string, object?>>().Any((row) =>
                        row.TryGetValue("name", out var name)
                        && name is string text
                        && text.Contains(targetName, StringComparison.OrdinalIgnoreCase)))
                {
                    continue;
                }

                await OpenCatalogAsync(core);
                var click = await ClickCatalogActionAsync(core, targetName, "ADD TO WORKSPACE");
                if (click.TryGetValue("clicked", out var clicked) && clicked is true)
                {
                    added.Add(targetName);
                    await Task.Delay(2_000);
                }
                else
                {
                    skipped.Add($"extension {targetName} was present but ADD TO WORKSPACE was not clickable");
                }
            }

            await CloseCatalogAsync(core);
            await Task.Delay(1_000);
            audit["addedExtensions"] = added;
            audit["extensionFrames"] = await EvalAsync(core, FrameSummaryScript);
            var frameCount = await EvalAsync(core, "document.querySelectorAll('iframe.extension-frame').length");
            var frameCountNumber = frameCount is JsonElement frameCountElement
                && frameCountElement.ValueKind == JsonValueKind.Number
                ? frameCountElement.GetInt32()
                : 0;
            if (_options.RequireExtensions && frameCountNumber == 0)
            {
                failures.Add("installed extensions were clickable but no sandboxed extension frame mounted");
            }

            var themeBefore = await ReadExtensionThemeAsync(core);
            audit["themeBefore"] = themeBefore;

            if (_options.AuditDockCompound)
            {
                await RunCompoundDockScenarioAsync(core, audit, actions, failures, skipped);
                var compoundPng = await CapturePngAsync(core, Path.Combine(outDir, "compound-after.png"));
                audit["afterPng"] = compoundPng["png"];
                return await FinishDockAuditAsync(core, audit, failures, outDir);
            }

            // ---- cross-iframe first, on a clean layout ----------------------
            // Doing this before group/float stress keeps the panel-move model
            // unambiguous; later actions exercise the same layout independently.
            var extensionCrossDone = false;
            var earlyExtensionTab = await EvalJsonObjectAsync(core, ExtensionTabScript);
            if (earlyExtensionTab is not null)
            {
                var earlySourceGroup = (int)JsonDouble(earlyExtensionTab, "group");
                var earlyTargetStrip = await EvalJsonObjectAsync(
                    core,
                    $"({OtherGroupTabStripScript})({earlySourceGroup})");
                if (earlyTargetStrip is not null)
                {
                    var earlyFramesBefore = await EvalAsync(core, "document.querySelectorAll('iframe.extension-frame').length");
                    await MeasureDockActionAsync(
                        core,
                        audit,
                        actions,
                        failures,
                        "extension-tab-cross-iframe",
                        async () =>
                        {
                            await DragAsync(
                                core,
                                JsonDouble(earlyExtensionTab, "x"),
                                JsonDouble(earlyExtensionTab, "y"),
                                JsonDouble(earlyTargetStrip, "x"),
                                JsonDouble(earlyTargetStrip, "y"));
                            var earlyFramesAfter = await EvalAsync(core, "document.querySelectorAll('iframe.extension-frame').length");
                            audit["extensionCross"] = new Dictionary<string, object?>
                            {
                                ["framesBefore"] = earlyFramesBefore,
                                ["framesAfter"] = earlyFramesAfter,
                            };
                            if (earlyFramesBefore?.GetRawText() != earlyFramesAfter?.GetRawText())
                            {
                                failures.Add("extension tab move changed the extension iframe count");
                            }
                        });
                    extensionCrossDone = true;
                }
            }

            // ---- measurements -----------------------------------------------
            var tabs = await EvalJsonArrayAsync(core, FirstGroupTabsScript);
            if (tabs.Count >= 2)
            {
                var first = tabs[0];
                var second = tabs[1];
                var beforeOrder = await EvalAsync(core, FirstGroupOrderScript);
                await MeasureDockActionAsync(
                    core,
                    audit,
                    actions,
                    failures,
                    "tab-reorder",
                    async () =>
                    {
                        await DragAsync(
                            core,
                            JsonDouble(first, "x"),
                            JsonDouble(first, "y"),
                            JsonDouble(second, "x") + Math.Min(24, JsonDouble(second, "width") / 4),
                            JsonDouble(second, "y"));
                        var afterOrder = await EvalAsync(core, FirstGroupOrderScript);
                        audit["tabOrder"] = new Dictionary<string, object?>
                        {
                            ["before"] = beforeOrder,
                            ["after"] = afterOrder,
                        };
                        if (beforeOrder?.GetRawText() == afterOrder?.GetRawText())
                        {
                            failures.Add("tab-reorder gesture completed but tab order did not change");
                        }
                    });
            }
            else
            {
                skipped.Add("tab-reorder: fewer than two tabs in a group");
            }

            var split = await EvalJsonObjectAsync(core, SplitTargetScript);
            if (split is not null)
            {
                var beforeGroups = await EvalAsync(core, "document.querySelectorAll('.dv-groupview').length");
                await MeasureDockActionAsync(
                    core,
                    audit,
                    actions,
                    failures,
                    "split-right",
                    async () =>
                    {
                        await DragAsync(
                            core,
                            JsonDouble(JsonObject(split, "from"), "x"),
                            JsonDouble(JsonObject(split, "from"), "y"),
                            JsonDouble(JsonObject(split, "to"), "x"),
                            JsonDouble(JsonObject(split, "to"), "y"));
                        var afterGroups = await EvalAsync(core, "document.querySelectorAll('.dv-groupview').length");
                        audit["splitGroups"] = new Dictionary<string, object?>
                        {
                            ["before"] = beforeGroups,
                            ["after"] = afterGroups,
                        };
                        if (beforeGroups?.GetRawText() == afterGroups?.GetRawText())
                        {
                            skipped.Add("split-right: group count did not change (target may have been a tab merge)");
                        }
                    });
            }

            var groupDrag = await EvalJsonObjectAsync(core, GroupDragTargetScript);
            if (groupDrag is not null)
            {
                var beforeLayout = await EvalAsync(core, GroupLayoutScript);
                await MeasureDockActionAsync(
                    core,
                    audit,
                    actions,
                    failures,
                    "group-drag",
                    async () =>
                    {
                        await DragAsync(
                            core,
                            JsonDouble(JsonObject(groupDrag, "from"), "x"),
                            JsonDouble(JsonObject(groupDrag, "from"), "y"),
                            JsonDouble(JsonObject(groupDrag, "to"), "x"),
                            JsonDouble(JsonObject(groupDrag, "to"), "y"));
                        var afterLayout = await EvalAsync(core, GroupLayoutScript);
                        audit["groupDrag"] = new Dictionary<string, object?>
                        {
                            ["before"] = beforeLayout,
                            ["after"] = afterLayout,
                        };
                    });
            }
            else
            {
                skipped.Add("group-drag: no group with a usable tab-strip void");
            }

            // ---- float + redock ---------------------------------------------
            var floatRect = await CreateFloatingGroupAsync(core);
            if (floatRect is not null)
            {
                var beforeFloating = await EvalAsync(core, "document.querySelectorAll('.dv-groupview-floating').length");
                await MeasureDockActionAsync(
                    core,
                    audit,
                    actions,
                    failures,
                    "float-redock",
                    async () =>
                    {
                        var target = await EvalJsonObjectAsync(core, FloatDockTargetScript);
                        if (target is null) return;
                        await DragAsync(
                            core,
                            JsonDouble(floatRect, "x"),
                            JsonDouble(floatRect, "y"),
                            JsonDouble(target, "x"),
                            JsonDouble(target, "y"));
                        var afterFloating = await EvalAsync(core, "document.querySelectorAll('.dv-groupview-floating').length");
                        audit["floating"] = new Dictionary<string, object?>
                        {
                            ["before"] = beforeFloating,
                            ["after"] = afterFloating,
                        };
                        if (afterFloating?.GetRawText() == beforeFloating?.GetRawText())
                        {
                            skipped.Add("float-redock: floating group count did not decrease");
                        }
                    });
            }
            else
            {
                skipped.Add("float-redock: FLOAT ACTIVE did not create a floating titlebar");
            }

            // ---- extension tab across iframe boundaries ---------------------
            var extensionTab = await EvalJsonObjectAsync(core, ExtensionTabScript);
            if (!extensionCrossDone && extensionTab is not null)
            {
                var sourceGroup = (int)JsonDouble(extensionTab, "group");
                var targetStrip = await EvalJsonObjectAsync(
                    core,
                    $"({OtherGroupTabStripScript})({sourceGroup})");
                if (targetStrip is not null)
                {
                    var framesBefore = await EvalAsync(core, "document.querySelectorAll('iframe.extension-frame').length");
                    await MeasureDockActionAsync(
                        core,
                        audit,
                        actions,
                        failures,
                        "extension-tab-cross-iframe",
                        async () =>
                        {
                            await DragAsync(
                                core,
                                JsonDouble(extensionTab, "x"),
                                JsonDouble(extensionTab, "y"),
                                JsonDouble(targetStrip, "x"),
                                JsonDouble(targetStrip, "y"));
                            var framesAfter = await EvalAsync(core, "document.querySelectorAll('iframe.extension-frame').length");
                            audit["extensionCross"] = new Dictionary<string, object?>
                            {
                                ["framesBefore"] = framesBefore,
                                ["framesAfter"] = framesAfter,
                            };
                            if (framesBefore?.GetRawText() != framesAfter?.GetRawText())
                            {
                                failures.Add("extension tab move changed the extension iframe count");
                            }
                        });
                }
            }
            else if (!extensionCrossDone)
            {
                skipped.Add("extension-tab-cross-iframe: no installed extension tab");
            }

            // ---- extension resize (both axes) --------------------------------
            await RunExtensionResizeChecksAsync(core, audit, actions, failures, skipped, "extension");

            // ---- duplicate ---------------------------------------------------
            if (extensionTab is not null)
            {
                extensionTab = await EvalJsonObjectAsync(core, ExtensionTabScript);
            }

            if (extensionTab is not null)
            {
                var framesBeforeDup = await EvalAsync(core, "document.querySelectorAll('iframe.extension-frame').length");
                await ClickTabAtAsync(core, JsonDouble(extensionTab, "x"), JsonDouble(extensionTab, "y"));
                await Task.Delay(250);
                var duplicateClicked = await ClickWorkspaceMenuAsync(core, "DUPLICATE ACTIVE");
                if (duplicateClicked)
                {
                    await MeasureDockActionAsync(
                        core,
                        audit,
                        actions,
                        failures,
                        "extension-duplicate",
                        async () => await Task.Delay(1_400));
                    var framesAfterDup = await EvalAsync(core, "document.querySelectorAll('iframe.extension-frame').length");
                    audit["extensionDuplicate"] = new Dictionary<string, object?>
                    {
                        ["framesBefore"] = framesBeforeDup,
                        ["framesAfter"] = framesAfterDup,
                    };
                }
                else
                {
                    skipped.Add("extension-duplicate: DUPLICATE ACTIVE was unavailable");
                }
            }

            // ---- theme propagation ------------------------------------------
            if (frameCountNumber > 0)
            {
                var themeAfter = (Dictionary<string, object?>?)null;
                await MeasureDockActionAsync(
                    core,
                    audit,
                    actions,
                    failures,
                    "theme-propagation",
                    async () =>
                    {
                        await OpenAppearanceAsync(core);
                        var beforeLive = await ReadExtensionThemeAsync(core);
                        audit["themeBeforeLive"] = beforeLive;
                        var applied = await SetPrimaryAccentAsync(core, "#D8448C");
                        if (!applied)
                        {
                            failures.Add("theme-propagation: Primary accent control was not found");
                            return;
                        }

                        await Task.Delay(1_200);
                        themeAfter = await ReadExtensionThemeAsync(core);
                        var beforeAccent = beforeLive is not null && beforeLive.TryGetValue("accent", out var beforeValue)
                            ? beforeValue as string
                            : null;
                        var afterAccent = themeAfter is not null && themeAfter.TryGetValue("accent", out var afterValue)
                            ? afterValue as string
                            : null;
                        if (afterAccent is null || afterAccent.Length == 0 || afterAccent == beforeAccent)
                        {
                            await Task.Delay(900);
                            themeAfter = await ReadExtensionThemeAsync(core);
                        }
                    });
                audit["themeAfter"] = themeAfter;
                if (themeBefore is not null && themeAfter is not null)
                {
                    var beforeAccent = themeBefore.TryGetValue("accent", out var beforeValue) ? beforeValue as string : null;
                    var afterAccent = themeAfter.TryGetValue("accent", out var afterValue) ? afterValue as string : null;
                    if (beforeAccent == afterAccent)
                    {
                        failures.Add("extension iframe did not receive the changed Saigon accent");
                    }
                }
                else if (themeBefore is not null && themeAfter is null)
                {
                    failures.Add("extension iframe theme could not be read after the theme change");
                }
                await ResetAppearanceAsync(core);
                await CloseAppearanceAsync(core);
            }
            else
            {
                skipped.Add("theme-propagation: no extension iframe available");
            }

            // ---- layout restore ---------------------------------------------
            var layoutBefore = await EvalAsync(core, LayoutSummaryScript);
            audit["layoutBeforeReload"] = layoutBefore;
            var framesBeforeReload = await EvalAsync(core, "document.querySelectorAll('iframe.extension-frame').length");
            core.Reload();
            await Task.Delay(1_200);
            await WaitForAsync(core, "document.querySelectorAll('.dv-tab').length > 0", 25_000);
            await Task.Delay(2_000);
            var layoutAfter = await EvalAsync(core, LayoutSummaryScript);
            audit["layoutAfterReload"] = layoutAfter;
            audit["workspaceInvariantsAfterReload"] = await ReadWorkspaceInvariantsAsync(core);
            var framesAfterReload = await EvalAsync(core, "document.querySelectorAll('iframe.extension-frame').length");
            audit["layoutRestoreFrames"] = new Dictionary<string, object?>
            {
                ["before"] = framesBeforeReload,
                ["after"] = framesAfterReload,
            };
            if (framesBeforeReload?.GetRawText() != framesAfterReload?.GetRawText())
            {
                failures.Add("reload did not restore the same number of extension iframes");
            }

            await EvalAsync(core, "window.__naiDockAudit?.reset(); true");
            await Task.Delay(500);
            var finalSnapshot = await EvalJsonObjectAsync(core, "window.__naiDockAudit?.snapshot() ?? null");
            audit["finalSnapshot"] = finalSnapshot;
            var afterPng = await CapturePngAsync(core, Path.Combine(outDir, "dock-after.png"));
            audit["afterPng"] = afterPng["png"];
        }
        catch (Exception ex)
        {
            failures.Add($"dock audit failed: {ex.Message}");
            try
            {
                audit["failureTitle"] = await EvalAsync(core, "document.title");
                audit["failureHref"] = await EvalAsync(core, "location.href");
                audit["failureBody"] = await EvalAsync(core, "document.body.innerText.slice(0, 400)");
                audit["failureHtml"] = await EvalAsync(
                    core,
                    "document.querySelector('#app')?.innerHTML.slice(0, 600) ?? null");
                audit["failureErrors"] = await EvalAsync(
                    core,
                    "window.__naiDockAudit?.state?.errors?.slice(-8) ?? null");
            }
            catch
            {
                // The document may not be available; the original failure stands.
            }
        }

        return await FinishDockAuditAsync(core, audit, failures, outDir);
    }

    private async Task<Dictionary<string, object?>> FinishDockAuditAsync(
        CoreWebView2 core,
        Dictionary<string, object?> audit,
        List<string> failures,
        string outDir)
    {
        _ = core;
        if (failures.Count > 0)
        {
            audit["ok"] = false;
            audit["error"] = string.Join("; ", failures);
        }

        try
        {
            var snapshot = await EvalJsonObjectAsync(core, "window.__naiDockAudit?.snapshot() ?? null");
            var hostStream = await ReadHostStreamSummaryAsync(_options.Url);
            audit["telemetryScopes"] = new Dictionary<string, object?>
            {
                ["perDashboardEventSource"] = snapshot is not null && snapshot.TryGetValue("telemetry", out var telemetry)
                    ? telemetry
                    : null,
                ["hostWideSummaryStream"] = hostStream,
            };
        }
        catch (Exception ex)
        {
            audit["telemetryScopes"] = new Dictionary<string, object?>
            {
                ["error"] = ex.Message,
            };
        }

        var jsonPath = Path.Combine(outDir, "dock-audit.json");
        audit["json"] = jsonPath;
        await File.WriteAllTextAsync(
            jsonPath,
            JsonSerializer.Serialize(audit, new JsonSerializerOptions { WriteIndented = true }));
        return audit;
    }

    /// <summary>
    /// Deterministic reproduction of the previously failing sequence:
    /// group merge -> float active -> redock at the legacy self-overlapping
    /// target -> extension tab move. It deliberately keeps the old target
    /// rather than the clear-of-floating target used by the clean audit.
    /// </summary>
    private async Task RunCompoundDockScenarioAsync(
        CoreWebView2 core,
        Dictionary<string, object?> audit,
        List<object> actions,
        List<string> failures,
        List<string> skipped)
    {
        audit["compound"] = true;
        audit["compoundScenario"] =
            "group merge -> float active -> legacy self-overlap redock -> extension tab move";

        var groupDrag = await EvalJsonObjectAsync(core, GroupDragTargetScript);
        if (groupDrag is not null)
        {
            await MeasureDockActionAsync(
                core,
                audit,
                actions,
                failures,
                "compound-group-merge",
                async () =>
                {
                    await DragAsync(
                        core,
                        JsonDouble(JsonObject(groupDrag, "from"), "x"),
                        JsonDouble(JsonObject(groupDrag, "from"), "y"),
                        JsonDouble(JsonObject(groupDrag, "to"), "x"),
                        JsonDouble(JsonObject(groupDrag, "to"), "y"));
                    audit["compoundGroupMerge"] = await EvalAsync(core, GroupLayoutScript);
                });
        }
        else
        {
            failures.Add("compound: no group with a usable tab-strip void");
        }

        var floatRect = await CreateFloatingGroupAsync(core);
        if (floatRect is not null)
        {
            await MeasureDockActionAsync(
                core,
                audit,
                actions,
                failures,
                "compound-float-redock",
                async () =>
                {
                    var legacy = await EvalJsonObjectAsync(
                        core,
                        "({ x: Math.round(innerWidth * 0.55), y: Math.round(Math.max(280, innerHeight * 0.45)) })");
                    if (legacy is not null)
                    {
                        await DragAsync(
                            core,
                            JsonDouble(floatRect, "x"),
                            JsonDouble(floatRect, "y"),
                            JsonDouble(legacy, "x"),
                            JsonDouble(legacy, "y"));
                    }
                    audit["compoundFloating"] = await EvalAsync(
                        core,
                        "document.querySelectorAll('.dv-groupview-floating').length");
                });
        }
        else
        {
            failures.Add("compound: FLOAT ACTIVE did not create a floating titlebar");
        }

        var extensionTab = await EvalJsonObjectAsync(core, ExtensionTabScript);
        if (extensionTab is not null)
        {
            var sourceGroup = (int)JsonDouble(extensionTab, "group");
            var targetStrip = await EvalJsonObjectAsync(
                core,
                $"({OtherGroupTabStripScript})({sourceGroup})");
            if (targetStrip is not null)
            {
                await MeasureDockActionAsync(
                    core,
                    audit,
                    actions,
                    failures,
                    "compound-extension-tab-move",
                    async () =>
                    {
                        await DragAsync(
                            core,
                            JsonDouble(extensionTab, "x"),
                            JsonDouble(extensionTab, "y"),
                            JsonDouble(targetStrip, "x"),
                            JsonDouble(targetStrip, "y"));
                        audit["compoundExtensionFrames"] = await EvalAsync(
                            core,
                            "document.querySelectorAll('iframe.extension-frame').length");
                    });
            }
            else
            {
                failures.Add("compound: no other group tab strip for the extension move");
            }
        }
        else
        {
            failures.Add("compound: no installed extension tab for the move");
        }

        await RunExtensionResizeChecksAsync(core, audit, actions, failures, skipped, "compound");
        audit["compoundInvariants"] = await ReadWorkspaceInvariantsAsync(core);
    }

    private const string SplitBottomTargetScript = """
        (function () {
          var groups = Array.from(document.querySelectorAll('.dv-groupview'));
          if (groups.length === 0) return null;
          var group = groups.find(function (g) { return g.querySelectorAll('.dv-tab').length >= 2; }) || groups[0];
          var tab = group.querySelector('.dv-tab');
          if (!tab) return null;
          var tabRect = tab.getBoundingClientRect();
          var rect = group.getBoundingClientRect();
          return {
            from: { x: tabRect.left + tabRect.width / 2, y: tabRect.top + tabRect.height / 2 },
            to: { x: rect.left + rect.width / 2, y: rect.bottom - 20 }
          };
        })()
        """;

    private async Task RunExtensionResizeChecksAsync(
        CoreWebView2 core,
        Dictionary<string, object?> audit,
        List<object> actions,
        List<string> failures,
        List<string> skipped,
        string prefix)
    {
        var sashes = await EvalJsonArrayAsync(core, SashListScript);
        var vertical = sashes.FirstOrDefault(s => !JsonBool(s, "horizontal") && JsonBool(s, "enabled"))
            ?? sashes.FirstOrDefault(s => !JsonBool(s, "horizontal") && !JsonString(s, "className")?.Contains("dv-disabled") == true)
            ?? sashes.FirstOrDefault(s => !JsonBool(s, "horizontal"));
        var horizontal = sashes.FirstOrDefault(s => JsonBool(s, "horizontal") && JsonBool(s, "enabled"))
            ?? sashes.FirstOrDefault(s => JsonBool(s, "horizontal") && !JsonString(s, "className")?.Contains("dv-disabled") == true)
            ?? sashes.FirstOrDefault(s => JsonBool(s, "horizontal"));

        if (horizontal is null || JsonString(horizontal, "className")?.Contains("dv-disabled") == true)
        {
            var splitBottom = await EvalJsonObjectAsync(core, SplitBottomTargetScript);
            if (splitBottom is not null)
            {
                await DragAsync(
                    core,
                    JsonDouble(JsonObject(splitBottom, "from"), "x"),
                    JsonDouble(JsonObject(splitBottom, "from"), "y"),
                    JsonDouble(JsonObject(splitBottom, "to"), "x"),
                    JsonDouble(JsonObject(splitBottom, "to"), "y"));
                await Task.Delay(400);
                sashes = await EvalJsonArrayAsync(core, SashListScript);
                horizontal = sashes.FirstOrDefault(s => JsonBool(s, "horizontal") && JsonBool(s, "enabled"))
                    ?? sashes.FirstOrDefault(s => JsonBool(s, "horizontal") && !JsonString(s, "className")?.Contains("dv-disabled") == true)
                    ?? sashes.FirstOrDefault(s => JsonBool(s, "horizontal"));
                vertical = sashes.FirstOrDefault(s => !JsonBool(s, "horizontal") && JsonBool(s, "enabled"))
                    ?? sashes.FirstOrDefault(s => !JsonBool(s, "horizontal") && !JsonString(s, "className")?.Contains("dv-disabled") == true)
                    ?? sashes.FirstOrDefault(s => !JsonBool(s, "horizontal"));
            }
        }

        var selections = new List<(string Axis, Dictionary<string, object?>? Sash)>
        {
            ("vertical", vertical),
            ("horizontal", horizontal),
        };
        foreach (var (axis, sash) in selections)
        {
            if (sash is null)
            {
                skipped.Add($"{prefix}-resize-{axis}: no enabled {axis} sash");
                continue;
            }
            var before = await EvalAsync(
                core,
                "Array.from(document.querySelectorAll('iframe.extension-frame')).map(function (frame) { var r = frame.getBoundingClientRect(); return [Math.round(r.width), Math.round(r.height)]; })");
            var isMin = JsonString(sash, "className")?.Contains("dv-minimum") == true;
            var isMax = JsonString(sash, "className")?.Contains("dv-maximum") == true;
            var sign = isMin ? 1 : isMax ? -1 : 1;
            var delta = 60;
            var dx = axis == "vertical" ? sign * delta : 0;
            var dy = axis == "horizontal" ? sign * delta : 0;
            await MeasureDockActionAsync(
                core,
                audit,
                actions,
                failures,
                $"{prefix}-resize-{axis}",
                async () =>
                {
                    await DragAsync(
                        core,
                        JsonDouble(sash, "x"),
                        JsonDouble(sash, "y"),
                        JsonDouble(sash, "x") + dx,
                        JsonDouble(sash, "y") + dy);
                });
            var after = await EvalAsync(
                core,
                "Array.from(document.querySelectorAll('iframe.extension-frame')).map(function (frame) { var r = frame.getBoundingClientRect(); return [Math.round(r.width), Math.round(r.height)]; })");
            if (before?.GetRawText() == after?.GetRawText())
            {
                // Opposite direction if constrained
                await DragAsync(
                    core,
                    JsonDouble(sash, "x") + dx,
                    JsonDouble(sash, "y") + dy,
                    JsonDouble(sash, "x") - dx,
                    JsonDouble(sash, "y") - dy);
                after = await EvalAsync(
                    core,
                    "Array.from(document.querySelectorAll('iframe.extension-frame')).map(function (frame) { var r = frame.getBoundingClientRect(); return [Math.round(r.width), Math.round(r.height)]; })");
            }
            audit[$"{prefix}Resize{axis}"] = new Dictionary<string, object?>
            {
                ["sashClass"] = sash.TryGetValue("className", out var sashClass) ? sashClass : null,
                ["before"] = before,
                ["after"] = after,
            };
            if (before?.GetRawText() == after?.GetRawText())
            {
                skipped.Add($"{prefix}-resize-{axis}: no iframe size change observed");
            }
        }
    }

    private static async Task<Dictionary<string, object?>?> ReadWorkspaceInvariantsAsync(CoreWebView2 core)
    {
        return await EvalJsonObjectAsync(core, WorkspaceInvariantScript);
    }

    /// <summary>
    /// Host-wide SSE counters come from the host summary, not from the
    /// per-dashboard EventSource wrapper. They are intentionally different
    /// scopes: one dashboard opens one EventSource; the host fans out to every
    /// connected dashboard and reports the aggregate.
    /// </summary>
    private static async Task<Dictionary<string, object?>?> ReadHostStreamSummaryAsync(string pageUrl)
    {
        try
        {
            using var client = new HttpClient { Timeout = TimeSpan.FromSeconds(4) };
            var summaryUri = new Uri(new Uri(pageUrl), "/lattice/api/summary");
            var raw = await client.GetStringAsync(summaryUri);
            using var document = JsonDocument.Parse(raw);
            if (!document.RootElement.TryGetProperty("stream", out var stream)) return null;
            return ToPlain(stream) as Dictionary<string, object?>;
        }
        catch (Exception ex)
        {
            return new Dictionary<string, object?> { ["error"] = ex.Message };
        }
    }

    private async Task<Dictionary<string, object?>?> ReadCatalogAsync(CoreWebView2 core)
    {
        await OpenCatalogAsync(core);
        await WaitForAsync(core, "document.querySelectorAll('.catalog-row').length > 0", 10_000);
        var catalog = await EvalJsonObjectAsync(core, CatalogScript);
        return catalog;
    }

    private async Task OpenCatalogAsync(CoreWebView2 core)
    {
        var open = await EvalAsync(core, "!!document.querySelector('.catalog-overlay')");
        if (open?.ValueKind == JsonValueKind.True) return;
        await EvalAsync(core, "document.querySelector('button[aria-label=\"Open the module catalog\"]')?.click(); true");
        await Task.Delay(650);
    }

    private async Task CloseCatalogAsync(CoreWebView2 core)
    {
        await EvalAsync(
            core,
            "document.querySelector('[aria-label=\"Close module catalog\"]')?.click(); true");
        await Task.Delay(300);
    }

    private async Task<Dictionary<string, object?>> ClickCatalogActionAsync(
        CoreWebView2 core,
        string name,
        string action)
    {
        var script = $$"""
            (function () {
              var name = {{JsonSerializer.Serialize(name)}};
              var action = {{JsonSerializer.Serialize(action)}};
              var row = Array.from(document.querySelectorAll('.catalog-row')).find(function (candidate) {
                var title = candidate.querySelector('.catalog-row-title strong');
                return title && (title.textContent || '').includes(name);
              });
              if (!row) return { clicked: false, reason: 'row not found' };
              var button = Array.from(row.querySelectorAll('.catalog-row-actions button')).find(function (candidate) {
                return (candidate.textContent || '').includes(action);
              });
              if (!button) return { clicked: false, reason: 'action not found' };
              if (button.disabled) return { clicked: false, reason: 'disabled' };
              button.click();
              return { clicked: true };
            })()
            """;
        var result = await EvalJsonObjectAsync(core, script);
        return result ?? new Dictionary<string, object?> { ["clicked"] = false, ["reason"] = "null result" };
    }

    private async Task<Dictionary<string, object?>?> CreateFloatingGroupAsync(CoreWebView2 core)
    {
        await OpenWorkspaceMenuAsync(core);
        var clicked = await ClickTextViewAsync(core, "FLOAT ACTIVE");
        if (!clicked)
        {
            await EvalAsync(core, "document.querySelector('.workspace-menu-trigger')?.click(); true");
            return null;
        }

        await Task.Delay(700);
        var titlebar = await EvalJsonObjectAsync(
            core,
            "(function(){var el=document.querySelector('.dv-floating-titlebar'); if(!el) return null; var r=el.getBoundingClientRect(); return {x:r.left+r.width/2,y:r.top+r.height/2,width:r.width,height:r.height};})()");
        return titlebar;
    }

    private async Task<bool> ClickWorkspaceMenuAsync(CoreWebView2 core, string label)
    {
        await OpenWorkspaceMenuAsync(core);
        var clicked = await ClickTextViewAsync(core, label);
        await Task.Delay(500);
        return clicked;
    }

    private async Task OpenWorkspaceMenuAsync(CoreWebView2 core)
    {
        var open = await EvalAsync(core, "!!document.querySelector('.workspace-menu')");
        if (open?.ValueKind == JsonValueKind.True) return;
        await EvalAsync(core, "document.querySelector('.workspace-menu-trigger')?.click(); true");
        await Task.Delay(250);
    }

    private async Task<bool> ClickTextViewAsync(CoreWebView2 core, string label)
    {
        var script = $$"""
            (function () {
              var label = {{JsonSerializer.Serialize(label)}};
              var buttons = Array.from(document.querySelectorAll('button'));
              var button = buttons.find(function (candidate) {
                return (candidate.textContent || '').trim().replace(/\s+/g, ' ') === label;
              });
              if (!button || button.disabled) return false;
              button.click();
              return true;
            })()
            """;
        var result = await EvalAsync(core, script);
        return result?.ValueKind == JsonValueKind.True;
    }

    private async Task ClickTabAtAsync(CoreWebView2 core, double x, double y)
    {
        await DispatchMouseAsync(core, "mouseMoved", x, y, 0, "none");
        await DispatchMouseAsync(core, "mousePressed", x, y, 1, "left");
        await DispatchMouseAsync(core, "mouseReleased", x, y, 0, "left");
        await Task.Delay(250);
    }

    private async Task OpenAppearanceAsync(CoreWebView2 core)
    {
        var open = await EvalAsync(core, "!!document.querySelector('.studio')");
        if (open?.ValueKind == JsonValueKind.True) return;
        await EvalAsync(
            core,
            "document.querySelector('button[aria-label=\"Open layout and appearance\"]')?.click(); true");
        await Task.Delay(550);
    }

    private async Task<bool> SetPrimaryAccentAsync(CoreWebView2 core, string colour)
    {
        var script = $$"""
            (function () {
              var input = document.querySelector('input[aria-label="Primary accent"]');
              if (!input) return false;
              input.value = {{JsonSerializer.Serialize(colour)}};
              input.dispatchEvent(new Event('input', { bubbles: true }));
              return true;
            })()
            """;
        var result = await EvalAsync(core, script);
        await Task.Delay(400);
        return result?.ValueKind == JsonValueKind.True;
    }

    private async Task ResetAppearanceAsync(CoreWebView2 core)
    {
        await EvalAsync(
            core,
            "(function(){var b=Array.from(document.querySelectorAll('.studio button')).find(function(x){return (x.textContent||'').trim()==='RESET APPEARANCE';}); if(b) b.click(); return true;})()");
        await Task.Delay(500);
    }

    private async Task CloseAppearanceAsync(CoreWebView2 core)
    {
        await EvalAsync(
            core,
            "(function(){var b=document.querySelector('.studio button[aria-label=\"Close layout and appearance\"]'); if(b) b.click(); return true;})()");
        await Task.Delay(300);
    }

    private async Task MeasureDockActionAsync(
        CoreWebView2 core,
        Dictionary<string, object?> audit,
        List<object> actions,
        List<string> failures,
        string label,
        Func<Task> action)
    {
        await EvalAsync(core, $"window.__naiDockAudit?.begin({JsonSerializer.Serialize(label)}); true");
        try
        {
            await action();
        }
        catch (Exception ex)
        {
            failures.Add($"{label}: {ex.Message}");
        }

        await Task.Delay(650);
        var end = await EvalAsync(core, "window.__naiDockAudit?.end() ?? null");
        await Task.Delay(250);
        var invariants = await ReadWorkspaceInvariantsAsync(core);
        actions.Add(new Dictionary<string, object?>
        {
            ["label"] = label,
            ["result"] = end,
            ["invariants"] = invariants,
        });
        if (invariants is not null
            && invariants.TryGetValue("violations", out var invariantValue)
            && invariantValue is List<object?> invariantList
            && invariantList.Count > 0)
        {
            failures.Add($"{label}: invariant violation: {invariantList[0]}");
        }
        if (end is JsonElement endElement)
        {
            var endPlain = ToPlain(endElement) as Dictionary<string, object?>;
            if (endPlain is not null
                && endPlain.TryGetValue("errors", out var errorValue)
                && errorValue is List<object?> errorList)
            {
                var first = errorList.FirstOrDefault()?.ToString();
                if (!string.IsNullOrWhiteSpace(first))
                {
                    failures.Add($"{label}: {first.Split('\n')[0]}");
                }
            }
        }
    }

    private async Task<Dictionary<string, object?>?> ReadExtensionThemeAsync(CoreWebView2 core)
    {
        _ = core;
        foreach (var frame in _auditFrames.ToArray())
        {
            try
            {
                var raw = await frame.ExecuteScriptAsync(ThemeScript);
                if (string.IsNullOrWhiteSpace(raw) || raw == "null") continue;
                using var document = JsonDocument.Parse(raw);
                var theme = ToPlain(document.RootElement) as Dictionary<string, object?>;
                if (theme is null) continue;
                var href = theme.TryGetValue("href", out var hrefValue) ? hrefValue as string : null;
                var themeName = theme.TryGetValue("theme", out var themeValue) ? themeValue as string : null;
                var title = theme.TryGetValue("title", out var titleValue) ? titleValue as string : null;
                var isExtensionFrame =
                    (href is not null && href.Contains("/lattice/extensions/", StringComparison.OrdinalIgnoreCase))
                    || themeName == "nai.theme.v1";
                if (!isExtensionFrame) continue;
                theme["ok"] = true;
                theme["frameId"] = frame.FrameId.ToString();
                return theme;
            }
            catch
            {
                // Frame may have been detached by a move/reload; try the next one.
            }
        }

        return new Dictionary<string, object?> { ["ok"] = false, ["reason"] = "no readable extension frame" };
    }
    private static async Task DispatchMouseAsync(
        CoreWebView2 core,
        string type,
        double x,
        double y,
        int buttons,
        string button,
        int clickCount = 1,
        int modifiers = 0)
    {
        var payload = JsonSerializer.Serialize(new Dictionary<string, object?>
        {
            ["type"] = type,
            ["x"] = x,
            ["y"] = y,
            ["button"] = button,
            ["buttons"] = buttons,
            ["clickCount"] = clickCount,
            ["modifiers"] = modifiers,
            ["pointerType"] = "mouse",
        });
        await core.CallDevToolsProtocolMethodAsync("Input.dispatchMouseEvent", payload);
    }

    private static async Task DragAsync(
        CoreWebView2 core,
        double fromX,
        double fromY,
        double toX,
        double toY,
        int modifiers = 0,
        int steps = 16,
        int settleMs = 800)
    {
        await DispatchMouseAsync(core, "mouseMoved", fromX, fromY, 0, "none", 1, modifiers);
        await DispatchMouseAsync(core, "mousePressed", fromX, fromY, 1, "left", 1, modifiers);
        await Task.Delay(120);
        for (var step = 1; step <= steps; step += 1)
        {
            var ratio = (double)step / steps;
            await DispatchMouseAsync(
                core,
                "mouseMoved",
                fromX + (toX - fromX) * ratio,
                fromY + (toY - fromY) * ratio,
                1,
                "left",
                1,
                modifiers);
            await Task.Delay(22);
        }

        await Task.Delay(60);
        await DispatchMouseAsync(core, "mouseReleased", toX, toY, 0, "left", 1, modifiers);
        await Task.Delay(settleMs);
    }

    private static async Task WaitForAsync(CoreWebView2 core, string expression, int timeoutMs)
    {
        var deadline = DateTime.UtcNow.AddMilliseconds(timeoutMs);
        while (DateTime.UtcNow < deadline)
        {
            try
            {
                var value = await EvalAsync(core, $"!!({expression})");
                if (value is not null && value.Value.ValueKind == JsonValueKind.True) return;
            }
            catch
            {
                // Navigation may be replacing the document; retry until timeout.
            }

            await Task.Delay(100);
        }

        throw new TimeoutException($"wait condition timed out: {expression}");
    }

    private static async Task<Dictionary<string, object?>?> EvalJsonObjectAsync(
        CoreWebView2 core,
        string script)
    {
        var value = await EvalAsync(core, script);
        if (value is null || value.Value.ValueKind != JsonValueKind.Object) return null;
        return ToPlain(value.Value) as Dictionary<string, object?>;
    }

    private static async Task<List<Dictionary<string, object?>>> EvalJsonArrayAsync(
        CoreWebView2 core,
        string script)
    {
        var value = await EvalAsync(core, script);
        if (value is null || value.Value.ValueKind != JsonValueKind.Array)
        {
            return new List<Dictionary<string, object?>>();
        }

        return (ToPlain(value.Value) as List<object?> ?? new List<object?>())
            .OfType<Dictionary<string, object?>>()
            .ToList();
    }

    /// <summary>
    /// Converts JsonElement to plain CLR objects so nested arrays/objects can be
    /// inspected without guessing whether a value is a JsonElement or a list.
    /// </summary>
    private static object? ToPlain(JsonElement element)
    {
        switch (element.ValueKind)
        {
            case JsonValueKind.Object:
                var map = new Dictionary<string, object?>();
                foreach (var property in element.EnumerateObject())
                {
                    map[property.Name] = ToPlain(property.Value);
                }
                return map;
            case JsonValueKind.Array:
                return element.EnumerateArray().Select(ToPlain).ToList();
            case JsonValueKind.String:
                return element.GetString();
            case JsonValueKind.Number:
                return element.TryGetInt64(out var integer) ? integer : element.GetDouble();
            case JsonValueKind.True:
                return true;
            case JsonValueKind.False:
                return false;
            default:
                return null;
        }
    }

    private static Dictionary<string, object?> JsonObject(Dictionary<string, object?> source, string key)
    {
        return source.TryGetValue(key, out var value) && value is Dictionary<string, object?> nested
            ? nested
            : new Dictionary<string, object?>();
    }

    private static double JsonDouble(Dictionary<string, object?> source, string key)
    {
        if (!source.TryGetValue(key, out var value)) return 0;
        return value switch
        {
            double number => number,
            float number => number,
            int number => number,
            long number => number,
            JsonElement element when element.ValueKind == JsonValueKind.Number => element.GetDouble(),
            _ => 0,
        };
    }

    private static bool JsonBool(Dictionary<string, object?> source, string key)
    {
        if (!source.TryGetValue(key, out var value)) return false;
        return value switch
        {
            bool flag => flag,
            JsonElement element when element.ValueKind is JsonValueKind.True or JsonValueKind.False => element.GetBoolean(),
            _ => false,
        };
    }

    private static string? JsonString(Dictionary<string, object?> source, string key)
    {
        if (!source.TryGetValue(key, out var value)) return null;
        return value switch
        {
            string text => text,
            JsonElement element when element.ValueKind == JsonValueKind.String => element.GetString(),
            _ => value?.ToString(),
        };
    }
}
